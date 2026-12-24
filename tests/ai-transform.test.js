'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CF_MODEL,
  cfRunUrl,
  imageSize,
  outputSize,
  buildTransformForm,
  extractImageDataUrl,
  cfErrorCodes,
} = require('../hf-server/cf-transform');

// Cloudflare Workers AI FLUX.2 [klein] 4B 이미지 변환에 쓰는 순수 함수 검증.
// (공식 스펙은 hf-server/cf-transform.js 맨 위에 정리)

function pngHeader(w, h) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
function jpegHeader(w, h) {
  const app0 = Buffer.alloc(18);
  app0[0] = 0xff; app0[1] = 0xe0; app0.writeUInt16BE(16, 2);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff; sof[1] = 0xc0; sof.writeUInt16BE(17, 2);
  sof[4] = 8; sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

test('cfRunUrl points at the Cloudflare Workers AI REST endpoint for flux-2-klein-4b', () => {
  assert.equal(CF_MODEL, '@cf/black-forest-labs/flux-2-klein-4b');
  assert.equal(
    cfRunUrl('acc 123'),
    'https://api.cloudflare.com/client/v4/accounts/acc%20123/ai/run/@cf/black-forest-labs/flux-2-klein-4b'
  );
});

test('imageSize reads PNG, JPEG, WebP and GIF dimensions from headers without image libraries', () => {
  assert.deepEqual(imageSize(pngHeader(300, 200)), { width: 300, height: 200 });
  assert.deepEqual(imageSize(jpegHeader(400, 250)), { width: 400, height: 250 });
  assert.deepEqual(imageSize(Buffer.from('GIF89a\x40\x01\xf0\x00', 'binary')), { width: 320, height: 240 });

  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0); vp8x.write('WEBP', 8); vp8x.write('VP8X', 12);
  vp8x[24] = 99; vp8x[27] = 49;                     // width-1=99, height-1=49
  assert.deepEqual(imageSize(vp8x), { width: 100, height: 50 });

  const vp8 = Buffer.alloc(30);
  vp8.write('RIFF', 0); vp8.write('WEBP', 8); vp8.write('VP8 ', 12);
  vp8.writeUInt16LE(640, 26); vp8.writeUInt16LE(480, 28);
  assert.deepEqual(imageSize(vp8), { width: 640, height: 480 });

  const vp8l = Buffer.alloc(25);
  vp8l.write('RIFF', 0); vp8l.write('WEBP', 8); vp8l.write('VP8L', 12);
  vp8l.writeUInt32LE((255 | (127 << 14)) >>> 0, 21); // width-1=255, height-1=127
  assert.deepEqual(imageSize(vp8l), { width: 256, height: 128 });

  assert.equal(imageSize(Buffer.from('not an image at all')), null);
  assert.equal(imageSize(null), null);
});

test('outputSize keeps the aspect ratio, uses a 1024px long side and stays in the 256-1920 range', () => {
  assert.deepEqual(outputSize(400, 300), { width: 1024, height: 768 });
  assert.deepEqual(outputSize(300, 400), { width: 768, height: 1024 });
  assert.deepEqual(outputSize(511, 511), { width: 1024, height: 1024 });
  // 아주 길쭉한 이미지도 모델 허용 최소값 256 아래로 내려가지 않는다
  const tall = outputSize(20, 500);
  assert.equal(tall.height, 1024);
  assert.equal(tall.width, 256);
  // 크기를 모르면 기본 1024x1024
  assert.deepEqual(outputSize(null, null), { width: 1024, height: 1024 });
});

test('buildTransformForm sends prompt, input_image_0 file, width and height as multipart form data', async () => {
  const bytes = pngHeader(200, 100);
  const form = buildTransformForm({ mime: 'image/png', bytes, prompt: 'watercolor style', width: 1024, height: 512 });
  assert.ok(form instanceof FormData);
  assert.equal(form.get('prompt'), 'watercolor style');
  assert.equal(form.get('width'), '1024');
  assert.equal(form.get('height'), '512');
  const file = form.get('input_image_0');
  assert.ok(file instanceof Blob);
  assert.equal(file.type, 'image/png');
  assert.equal(file.name, 'input.png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
});

test('extractImageDataUrl wraps Cloudflare base64 output into the app data URL contract', () => {
  const pngB64 = 'iVBORw0KGgoAAAA';
  const jpgB64 = '/9j/4AAQSkZJRg==';
  assert.equal(extractImageDataUrl({ result: { image: pngB64 } }), `data:image/png;base64,${pngB64}`);
  assert.equal(extractImageDataUrl({ result: { image: jpgB64 } }), `data:image/jpeg;base64,${jpgB64}`);
  assert.equal(extractImageDataUrl({ result: { image: 'data:image/png;base64,AAA' } }), 'data:image/png;base64,AAA');
  assert.equal(extractImageDataUrl({ result: {} }), null);
  assert.equal(extractImageDataUrl({ success: false, errors: [{ code: 3036 }] }), null);
  assert.equal(extractImageDataUrl(null), null);
});

test('cfErrorCodes extracts numeric Cloudflare error codes for quota and capacity handling', () => {
  assert.deepEqual(cfErrorCodes({ errors: [{ code: 3036, message: 'daily limit' }] }), [3036]);
  assert.deepEqual(cfErrorCodes({ errors: [{ code: '3040' }, { message: 'x' }] }), [3040]);
  assert.deepEqual(cfErrorCodes({ success: true }), []);
  assert.deepEqual(cfErrorCodes(null), []);
});

test('hf-server /ai-transform uses Cloudflare env vars and answers not_configured when missing', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'hf-server', 'index.js'), 'utf8');
  assert.ok(server.includes('process.env.CF_ACCOUNT_ID'));
  assert.ok(server.includes('process.env.CF_API_TOKEN'));
  assert.ok(server.includes("error: 'not_configured'"));
  assert.ok(server.includes('cfRunUrl(CF_ACCOUNT_ID)'));
  assert.ok(!server.includes('router.huggingface.co/hf-inference/models/timbrooks/instruct-pix2pix'));
});

test('app.html shrinks the AI transform input under 512px before sending', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');
  assert.ok(html.includes('const AI_INPUT_MAX_SIDE = 511'));
  assert.ok(html.includes('const imageBase64 = await shrinkImageForAi(_aiTargetImg.src);'));
  assert.ok(html.includes("hfPost('/ai-transform', { imageBase64, prompt })"));
});
