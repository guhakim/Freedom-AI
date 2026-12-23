'use strict';
const express = require('express');
const {
  CF_MAX_INPUT_SIDE,
  cfRunUrl,
  imageSize,
  outputSize,
  buildTransformForm,
  extractImageDataUrl,
  cfErrorCodes,
} = require('./cf-transform');

const app = express();
// Render 프록시가 붙인 X-Forwarded-For의 마지막 값을 클라이언트 IP로 쓴다(req.ip). 예전엔 첫
// 번째 값을 써서, 요청마다 헤더를 바꿔 보내면 IP별 한도를 얼마든지 우회할 수 있었다.
app.set('trust proxy', 1);

// 이 앱 페이지에서 오는 요청만 받는다 (다른 사이트가 이 서버로 HF 할당량을 쓰지 못하게)
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://freedomai-app.vercel.app,http://localhost:3000,http://localhost:3001')
  .split(',').map(s => s.trim()).filter(Boolean);

// CORS는 body 파싱보다 먼저 — 그래야 본문이 너무 커서 거부될 때도 브라우저가 에러 응답을
// 읽을 수 있다 (안 그러면 원인 모를 "Failed to fetch"만 보였다)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'POST' && !ALLOWED_ORIGINS.includes(origin)) return res.status(403).json({ error: 'forbidden_origin' });
  next();
});
app.use(express.json({ limit: '15mb' }));

app.get('/', (req, res) => res.json({ ok: true, service: 'freedom-ai-hf-server' }));

// 상시 실행되는 서버라 인스턴스가 재사용되므로, KV 없이 메모리 안에서만
// 레이트리밋을 관리해도 충분하다 (Vercel 서버리스처럼 인스턴스가 매번 사라지지 않음).
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
// 원래 Vercel 함수들처럼 엔드포인트별로 독립된 한도를 준다(합쳐서 5개가 아니라 각각 5개).
const hitsByIpAndEndpoint = new Map();
// IP를 바꿔가며 보내는 경우까지 막기 위한 서버 전체 한도 (분당 HF 호출 수)
const GLOBAL_LIMIT_MAX = Number(process.env.GLOBAL_RATE_LIMIT || 60);
let globalHits = [];
function checkRateLimit(ip, endpoint) {
  const now = Date.now();
  globalHits = globalHits.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (globalHits.length >= GLOBAL_LIMIT_MAX) return false;
  const key = `${endpoint}:${ip}`;
  const hits = (hitsByIpAndEndpoint.get(key) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) { hitsByIpAndEndpoint.set(key, hits); return false; }
  hits.push(now); globalHits.push(now);
  hitsByIpAndEndpoint.set(key, hits);
  return true;
}
// 오래된 IP 기록을 주기적으로 지운다 (안 지우면 IP가 바뀔 때마다 메모리가 계속 늘었다)
setInterval(() => {
  const now = Date.now();
  for (const [k, hits] of hitsByIpAndEndpoint) {
    if (!hits.some(t => now - t < RATE_LIMIT_WINDOW_MS)) hitsByIpAndEndpoint.delete(k);
  }
}, RATE_LIMIT_WINDOW_MS).unref();
function clientIp(req) {
  return req.ip || 'unknown';
}
const HF_TIMEOUT_MS = 60 * 1000;
// Cloudflare FLUX.2 klein은 4단계로 빠르게 생성한다. 응답이 안 오면 오래 기다리지 않고 끊는다.
const CF_TIMEOUT_MS = 60 * 1000;
// Cloudflare Workers AI 무료 한도는 하루 10,000 Neurons(UTC 00:00 초기화).
// FLUX.2 [klein] 4B는 입력 512x512 타일 1장(5.37) + 출력 512x512 타일당 26.05 Neurons라
// 1024x1024 결과 1장이 약 110 Neurons → 하루 약 90회가 상한이다. 무료 한도를 넘겨 실패하지
// 않도록 서버 전체 AI 변환 횟수를 하루 80회(AI_DAILY_LIMIT)로 보수적으로 제한한다.
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT || 80);
let aiDaily = { day: '', count: 0 };
function checkAiDailyLimit() {
  const day = new Date().toISOString().slice(0, 10); // Cloudflare 한도와 같은 UTC 날짜
  if (aiDaily.day !== day) aiDaily = { day, count: 0 };
  if (aiDaily.count >= AI_DAILY_LIMIT) return false;
  aiDaily.count++;
  return true;
}
const VALID_IMAGE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const MAX_IMAGE_CHARS = 14 * 1024 * 1024;

app.post('/remove-bg', async (req, res) => {
  if (!checkRateLimit(clientIp(req), 'remove-bg')) {
    return res.status(429).json({ error: 'rate_limited', message: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' });
  }

  const { imageBase64 } = req.body || {};
  if (typeof imageBase64 !== 'string' || !imageBase64 || imageBase64.length > MAX_IMAGE_CHARS) return res.status(400).json({ error: 'imageBase64 required' });

  const match = VALID_IMAGE.exec(imageBase64);
  if (!match) return res.status(400).json({ error: 'invalid_image' });
  const [, mime, base64Data] = match;

  const HF_TOKEN = process.env.HF_TOKEN;
  if (!HF_TOKEN) return res.status(500).json({ error: 'HF_TOKEN not configured' });

  try {
    // 사람 인물 파싱 모델로 "배경"을 제외한 부위 마스크를 받아 클라이언트에서 합성한다
    // (api/remove-bg.js와 동일한 방식 — 자세한 배경 설명은 그 파일 주석 참고)
    const hfRes = await fetch(
      'https://router.huggingface.co/hf-inference/models/mattmdjaga/segformer_b2_clothes',
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${HF_TOKEN}`, 'Content-Type': mime },
        body: Buffer.from(base64Data, 'base64'),
        signal: AbortSignal.timeout(HF_TIMEOUT_MS),
      }
    );

    if (!hfRes.ok) {
      const errText = await hfRes.text();
      console.error('HF remove-bg error:', hfRes.status, errText);
      if (hfRes.status === 503) {
        return res.status(503).json({ error: 'model_loading', message: '모델 로딩 중입니다 (20-30초 후 다시 시도해주세요)' });
      }
      return res.status(502).json({ error: 'model_error' });
    }

    const contentType = hfRes.headers.get('content-type') || '';

    if (contentType.startsWith('image/')) {
      const buf = Buffer.from(await hfRes.arrayBuffer());
      return res.json({ imageBase64: `data:${contentType};base64,${buf.toString('base64')}` });
    }

    if (contentType.includes('application/json')) {
      const data = await hfRes.json();
      if (!Array.isArray(data) || !data.length) {
        console.error('remove-bg unexpected JSON shape:', JSON.stringify(data).slice(0, 300));
        return res.status(502).json({ error: 'unexpected_model_response' });
      }
      const masks = data
        .filter(d => d.label !== 'Background' && typeof d.mask === 'string')
        .map(d => `data:image/png;base64,${d.mask}`);
      if (!masks.length) return res.status(502).json({ error: 'no_subject_detected' });
      return res.json({ masks });
    }

    const raw = await hfRes.text();
    console.error('remove-bg unexpected content-type:', contentType, raw.slice(0, 200));
    return res.status(502).json({ error: 'unexpected_model_response' });

  } catch (e) {
    console.error('remove-bg error:', e);
    res.status(e.name === 'TimeoutError' ? 504 : 500).json({ error: e.name === 'TimeoutError' ? 'timeout' : 'server_error' });
  }
});

app.post('/ai-transform', async (req, res) => {
  if (!checkRateLimit(clientIp(req), 'ai-transform')) {
    return res.status(429).json({ error: 'rate_limited', message: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' });
  }

  const { imageBase64, prompt } = req.body || {};
  if (typeof imageBase64 !== 'string' || imageBase64.length > MAX_IMAGE_CHARS || !VALID_IMAGE.test(imageBase64)
      || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 500) {
    return res.status(400).json({ error: 'imageBase64 and prompt required' });
  }

  // Hugging Face instruct-pix2pix는 제공처가 사라져 늘 실패했다. Cloudflare Workers AI의
  // FLUX.2 [klein] 4B(무료 하루 10,000 Neurons)로 바꿨다. 자세한 스펙은 cf-transform.js 참고.
  const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
  const CF_API_TOKEN = process.env.CF_API_TOKEN;
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) return res.status(503).json({ error: 'not_configured' });

  const [, mime, base64Data] = VALID_IMAGE.exec(imageBase64);
  const bytes = Buffer.from(base64Data, 'base64');

  // 모델 제약: 입력 이미지는 가로·세로 모두 512px 미만이어야 한다. app.html도 보내기 전에
  // 511px 이하로 줄이지만, 예전 캐시 화면이나 다른 클라이언트가 큰 원본을 보내면 여기서 막는다.
  const size = imageSize(bytes);
  if (size && (size.width >= CF_MAX_INPUT_SIDE || size.height >= CF_MAX_INPUT_SIDE)) {
    return res.status(400).json({ error: 'image_too_large', message: `이미지는 가로·세로 모두 ${CF_MAX_INPUT_SIDE}px 미만이어야 합니다.` });
  }

  if (!checkAiDailyLimit()) {
    return res.status(429).json({ error: 'quota_exceeded', message: '오늘의 무료 AI 변환 한도를 모두 사용했습니다. 내일(UTC 00:00) 다시 시도해주세요.' });
  }

  try {
    // 공식 REST 스펙: multipart/form-data에 prompt, input_image_0(파일), width, height
    const out = outputSize(size && size.width, size && size.height);
    const form = buildTransformForm({ mime, bytes, prompt: prompt.trim(), width: out.width, height: out.height });
    const cfRes = await fetch(cfRunUrl(CF_ACCOUNT_ID), {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${CF_API_TOKEN}` },
      body: form,
      signal: AbortSignal.timeout(CF_TIMEOUT_MS),
    });

    const cfText = await cfRes.text();
    let cfData = null;
    try { cfData = JSON.parse(cfText); } catch {}
    const imageDataUrl = extractImageDataUrl(cfData);

    if (!cfRes.ok || !cfData || cfData.success === false || !imageDataUrl) {
      console.error('Cloudflare ai-transform error:', cfRes.status, cfText.slice(0, 500));
      const codes = cfErrorCodes(cfData);
      // 3036·4006: 무료 하루 10,000 Neurons 소진, 3040: 일시적 용량 부족
      if (cfRes.status === 429 && (codes.includes(3036) || codes.includes(4006))) {
        return res.status(429).json({ error: 'quota_exceeded', message: 'Cloudflare 무료 AI 한도를 모두 사용했습니다. 내일(UTC 00:00) 다시 시도해주세요.' });
      }
      if (cfRes.status === 429) {
        return res.status(429).json({ error: 'rate_limited', message: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' });
      }
      if (cfRes.status === 413 || codes.includes(3006)) {
        return res.status(400).json({ error: 'image_too_large' });
      }
      return res.status(502).json({ error: 'model_error' });
    }

    return res.json({ imageBase64: imageDataUrl });

  } catch (e) {
    console.error('Cloudflare AI transform error:', e);
    return res.status(e.name === 'TimeoutError' ? 504 : 500).json({ error: e.name === 'TimeoutError' ? 'timeout' : 'server_error' });
  }
});

// body 파싱 실패(너무 큼·깨진 JSON) 등도 HTML 스택트레이스 대신 JSON으로 응답
app.use((err, req, res, next) => {
  console.error('request error:', err.type || err.message);
  res.status(err.status || 500).json({ error: err.type || 'bad_request' });
});

if (require.main === module) {
  const PORT = process.env.PORT || 3001;
  app.listen(PORT, () => console.log(`freedom-ai-hf-server listening on ${PORT}`));
}

module.exports = { app };
