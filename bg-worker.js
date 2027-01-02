// 배경 제거 AI — 방문자의 브라우저 안에서 돈다 (app.html의 removeBackgroundInBrowser가 부른다).
//
// 예전에는 Render 서버가 Hugging Face 추론 API를 불렀는데, 그 모델 제공이 끊겨 늘 502로 실패했다.
// 공개 모델을 브라우저에서 직접 돌리면 토큰·서버·하루 한도가 필요 없고, 사진이 밖으로 나가지 않는다.
// 계산이 몇 초 걸려서, 그동안 캔버스가 멈추지 않도록 Web Worker로 분리했다.
//
// 라이브러리와 모델은 버전을 고정한다 — 최신을 따라가면 어느 날 예고 없이 깨질 수 있다.
//   Transformers.js (Apache-2.0)
//   ormbg  (Apache-2.0) 사람·사물 모두 잘 자른다. GPU용 88MB, CPU용 44MB
//   MODNet (Apache-2.0) 인물 전용이지만 6.6MB로 가볍다. 휴대폰과 마지막 대안으로 쓴다
// 받은 파일은 브라우저가 캐시하므로 다음부터는 다시 받지 않는다.
// 접속하는 주소를 바꾸면 vercel.json의 /bg-worker.js CSP도 함께 고쳐야 한다.
const LIB_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';
const ORMBG  = { model: 'onnx-community/ormbg-ONNX', revision: '034e2d884afbab897e10e78fc5bb566b29533fd6' };
const MODNET = { model: 'Xenova/modnet', revision: 'fa2fa546052fba4c08921230a26cc69a333fca12' };

const ENGINES = {
  gpu:   { ...ORMBG,  device: 'webgpu', dtype: 'fp16',  sizeMB: 88 },
  cpu:   { ...ORMBG,  device: 'wasm',   dtype: 'uint8', sizeMB: 44 },
  light: { ...MODNET, device: 'wasm',   dtype: 'uint8', sizeMB: 7 },
};

let libPromise = null;
const pipes  = new Map(); // 엔진 이름 -> 준비된 파이프라인
const broken = new Set(); // 이 기기에서 실패한 엔진은 다시 시도하지 않는다

async function hasFastGpu() {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    return !!adapter?.features.has('shader-f16');
  } catch { return false; }
}

function loadLib() {
  libPromise ??= import(LIB_URL).then(lib => {
    lib.env.allowLocalModels = false;
    return lib;
  }).catch(e => { libPromise = null; throw e; }); // 잠깐 끊긴 것이면 다음에 다시 받는다
  return libPromise;
}

async function cutout(blob, light, onStatus) {
  const lib = await loadLib();
  const order = light ? ['light'] : [...(await hasFastGpu() ? ['gpu'] : []), 'cpu', 'light'];
  let lastError = new Error('no_engine');
  for (const name of order) {
    if (broken.has(name)) continue;
    const { model, sizeMB, ...opts } = ENGINES[name];
    try {
      if (!pipes.has(name)) {
        onStatus({ stage: 'loading', sizeMB });
        pipes.set(name, await lib.pipeline('background-removal', model, opts));
      }
      onStatus({ stage: 'running', slow: name === 'cpu' });
      const out = await pipes.get(name)(await lib.RawImage.fromBlob(blob));
      return Array.isArray(out) ? out[0] : out;
    } catch (e) {
      console.warn(`[bg-worker] ${name} failed:`, e);
      // 내려받다 끊긴 것일 수도 있으니, 모델이 준비된 뒤 계산에서 실패한 경우만 제외한다
      if (pipes.has(name)) { broken.add(name); pipes.delete(name); }
      lastError = e;
    }
  }
  throw lastError;
}

async function handle({ id, src, light }) {
  try {
    const blob = await (await fetch(src)).blob(); // src는 data URL이라 네트워크로 나가지 않는다
    const image = await cutout(blob, light, status => self.postMessage({ id, status }));
    const { data, width, height } = image;
    let sum = 0;
    for (let i = 3; i < data.length; i += 4) sum += data[i];
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
    self.postMessage({
      id, ok: true,
      blob: await canvas.convertToBlob({ type: 'image/png' }),
      coverage: sum / 255 / (width * height), // 남긴 면적 비율 (0~1)
    });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
}

// 한 번에 한 장씩 처리한다 — 동시에 돌리면 모델을 두 번 받거나 메모리가 넘칠 수 있다
let queue = Promise.resolve();
self.onmessage = e => { queue = queue.then(() => handle(e.data)); };
