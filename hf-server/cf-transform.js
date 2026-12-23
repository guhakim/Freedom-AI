'use strict';

// Cloudflare Workers AI의 FLUX.2 [klein] 4B 이미지 편집 모델 호출에 쓰는 순수 함수 모음.
// express 등 외부 패키지에 기대지 않아 테스트(tests/ai-transform.test.js)에서 바로 불러 쓸 수 있다.
//
// 공식 문서(2026-12-23 확인):
// - 모델 발표·REST 사용법: https://developers.cloudflare.com/changelog/post/2026-01-15-flux-2-klein-4b-workers-ai/
// - 모델 페이지: https://developers.cloudflare.com/workers-ai/models/flux-2-klein-4b/
// - 요금(무료 하루 10,000 Neurons): https://developers.cloudflare.com/workers-ai/platform/pricing/
// - 오류 코드: https://developers.cloudflare.com/workers-ai/platform/errors/
//
// 요청 형식: POST https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-2-klein-4b
//   Authorization: Bearer {API_TOKEN}
//   Content-Type: multipart/form-data (fetch가 FormData를 보고 boundary를 붙인다)
//   필드: prompt(필수), input_image_0(이미지 파일), width, height
// 응답: { success: true, result: { image: "<base64>" }, errors: [], messages: [] }
// 제약: 입력 이미지는 모두 512x512 보다 작아야 한다("smaller than 512x512"), 최대 4장(input_image_0~3).

const CF_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
// 문서: "All input images must be smaller than 512x512." → 가로·세로 모두 512 미만이어야 한다.
const CF_MAX_INPUT_SIDE = 512;
// 출력은 긴 변 1024px로 맞춘다. 512x512 타일 3~4장 → 1회 약 80~110 Neurons(하루 무료 10,000의 약 1%).
const CF_OUTPUT_LONG_SIDE = 1024;
const CF_MIN_OUTPUT_SIDE = 256;   // 모델 허용 범위 256~1920
const CF_MAX_OUTPUT_SIDE = 1920;

const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

function cfRunUrl(accountId) {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CF_MODEL}`;
}

// 바이트에서 원본 픽셀 크기를 읽는다(PNG·JPEG·WebP·GIF). 못 읽으면 null.
// 서버에 이미지 라이브러리(sharp 등)를 추가하지 않으려고 필요한 헤더만 직접 읽는다.
function imageSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return null;

  // PNG: 8바이트 시그니처 + IHDR(길이 4 + "IHDR" 4) 다음에 width(4), height(4)
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // JPEG: 0xFFD8로 시작. SOF0~SOF15(C4·C8·CC 제외) 마커 안에 height(2), width(2)
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xff) { i++; continue; } // 0xFF 채움 바이트
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      if (marker === 0xd9 || marker === 0xda) break; // 영상 끝/스캔 시작 전에 크기를 못 찾음
      const len = buf.readUInt16BE(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      if (len < 2) break;
      i += 2 + len;
    }
    return null;
  }

  // WebP: RIFF....WEBP + VP8X(확장) / VP8 (손실) / VP8L(무손실) 청크
  if (buf.length >= 16 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const kind = buf.toString('ascii', 12, 16);
    if (kind === 'VP8X' && buf.length >= 30) {
      return {
        width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
        height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
      };
    }
    if (kind === 'VP8 ' && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (kind === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return null;
  }

  // GIF: "GIF87a"/"GIF89a" 다음에 width(2, LE), height(2, LE)
  if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'GIF') {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }

  return null;
}

// 입력 이미지의 가로세로 비율을 지키면서 출력 크기를 정한다(긴 변 1024, 8의 배수, 256~1920).
// 크기를 모르면 기본 1024x1024.
function outputSize(width, height) {
  if (!width || !height) return { width: 1024, height: 1024 };
  const scale = CF_OUTPUT_LONG_SIDE / Math.max(width, height);
  const fit = (n) => Math.min(CF_MAX_OUTPUT_SIDE, Math.max(CF_MIN_OUTPUT_SIDE, Math.round(n / 8) * 8));
  return { width: fit(width * scale), height: fit(height * scale) };
}

// Cloudflare REST API는 JSON이 아니라 multipart/form-data를 받는다.
// 입력 이미지 필드 이름은 반드시 input_image_0 이어야 한다(공식 문서).
function buildTransformForm({ mime, bytes, prompt, width, height }) {
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', new Blob([bytes], { type: mime }), `input.${MIME_EXT[mime] || 'png'}`);
  form.append('width', String(width));
  form.append('height', String(height));
  return form;
}

// 응답 { success, result: { image: "<base64>" } } 를 app.html 계약 형식(data URL)으로 바꾼다.
// 모델 결과가 data: 접두사 없는 순수 base64라 앞 글자로 형식을 알아낸다.
function extractImageDataUrl(payload) {
  const image = payload && payload.result && payload.result.image;
  if (typeof image !== 'string' || !image) return null;
  if (image.startsWith('data:image/')) return image;
  const mime = image.startsWith('iVBORw0KGgo') ? 'image/png'
    : image.startsWith('/9j/') ? 'image/jpeg'
      : image.startsWith('UklGR') ? 'image/webp' : 'image/jpeg';
  return `data:${mime};base64,${image}`;
}

// Cloudflare 오류 응답의 errors[].code 목록. 3036·4006(무료 한도 소진), 3040(일시적 용량 부족), 3006(요청 너무 큼) 등.
function cfErrorCodes(payload) {
  if (!payload || !Array.isArray(payload.errors)) return [];
  return payload.errors.map((e) => Number(e && e.code)).filter(Number.isFinite);
}

module.exports = {
  CF_MODEL,
  CF_MAX_INPUT_SIDE,
  CF_OUTPUT_LONG_SIDE,
  cfRunUrl,
  imageSize,
  outputSize,
  buildTransformForm,
  extractImageDataUrl,
  cfErrorCodes,
};
