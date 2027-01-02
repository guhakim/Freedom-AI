'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { installMocks, freshHandler, mockReq, mockRes } = require('./helpers/mockBackend');
const { srcKeyOf } = require('../lib/room-view');

const ROOT = path.join(__dirname, '..');
const api = name => path.join(ROOT, 'api', `${name}.js`);
const kvKey = roomId => `fa:room:${roomId}`;
const VERCEL_LIMIT = 4_500_000;
const PREFIX = 'data:image/jpeg;base64,';
const img = (id, chars, fill = 'A') => ({ id, src: PREFIX + fill.repeat(chars), x: 1, y: 2, w: 100, h: 100, z: 3 });
const board = images => ({ strokes: [], notes: [{ id: 'n1', text: '메모' }], images, shapes: [], todos: {}, createdBy: 'o@x.com' });
const get = async query => {
  const res = mockRes();
  await freshHandler(api('room'))(mockReq({ method: 'GET', query }), res);
  return res;
};
const act = async action => {
  const res = mockRes();
  await freshHandler(api('action'))(mockReq({ body: { roomId: 'big', userId: 'u1', action } }), res);
  return res;
};

// 회귀 테스트: 이미지를 전부 한 응답에 담아서, 사진이 많은 보드는 Vercel의 4.5MB 응답 한도를
// 넘어 아예 열리지 않았다.
test('a board with many images opens within the response limit and every image can still be fetched', async () => {
  const { kv } = installMocks();
  const images = Array.from({ length: 12 }, (_, i) => img(`i${i}`, 600_000));
  await kv.set(kvKey('big'), board(images));

  const join = mockRes();
  await freshHandler(api('join'))(mockReq({ body: { roomId: 'big', clientId: 'client1' } }), join);
  const room = await get({ roomId: 'big' });

  for (const [label, body, state] of [['join', join.body, join.body.state], ['room', room.body, room.body]]) {
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < VERCEL_LIMIT, `${label} 응답이 한도를 넘는다`);
    assert.equal(state.images.length, 12, `${label}: 빠진 이미지도 자리는 있어야 한다`);
    assert.equal(state.notes.length, 1);
    assert.ok(state.images[0].src, `${label}: 들어가는 만큼은 바로 보낸다`);
    const late = state.images.filter(i => !i.src);
    assert.ok(late.length > 0);
    for (const i of late) {
      assert.deepEqual([i.srcOmitted, i.x, i.y, i.w, i.z], [true, 1, 2, 100, 3]);
      const one = await get({ roomId: 'big', imageId: i.id });
      assert.equal(one.body.image.src, images.find(o => o.id === i.id).src);
      assert.equal(i.srcKey, srcKeyOf(one.body.image.src));
    }
    assert.equal(state.createdBy, undefined);
  }
});

test('a small board is sent whole, exactly as before', async () => {
  const { kv } = installMocks();
  await kv.set(kvKey('big'), board([img('i1', 100), img('i2', 100)]));
  const { body } = await get({ roomId: 'big' });
  assert.deepEqual(body.images, [img('i1', 100), img('i2', 100)]);
});

test('single-image fetch answers 404 for a missing image and obeys private-room access', async () => {
  const { kv } = installMocks();
  await kv.set(kvKey('big'), board([img('i1', 100)]));
  assert.equal((await get({ roomId: 'big', imageId: 'nope' })).statusCode, 404);
  await kv.set(`${kvKey('big')}:members`, ['o@x.com']);
  const denied = await get({ roomId: 'big', imageId: 'i1' });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.image, undefined);
});

// 저장소가 받는 요청은 10MB까지다. 넘으면 그 방의 모든 저장이 실패하므로 그 전에 거절하고 알린다.
test('images are refused with a reason before the board outgrows the storage limit, and other edits still work', async () => {
  const { kv } = installMocks();
  await kv.set(kvKey('big'), board(Array.from({ length: 5 }, (_, i) => img(`i${i}`, 1_550_000))));

  assert.equal((await act({ type: 'image_add', image: img('over', 900_000) })).body.rejected, 'image_storage_full');
  assert.equal((await act({ type: 'image_update', imageId: 'i0', src: PREFIX + 'B'.repeat(1_950_000) })).body.rejected, 'image_storage_full');
  assert.equal((await kv.get(kvKey('big'))).images.length, 5);

  assert.deepEqual((await act({ type: 'image_add', image: img('fits', 1000) })).body, { ok: true });
  assert.deepEqual((await act({ type: 'note_add', note: { id: 'n2' } })).body, { ok: true });
  assert.deepEqual((await act({ type: 'image_update', imageId: 'i0', src: PREFIX + 'B'.repeat(1000) })).body, { ok: true });
});

test('app.html computes the same image key as the server', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  const line = html.split('\n').find(l => l.startsWith('function srcKeyOf('));
  assert.ok(line, 'app.html에서 srcKeyOf()를 찾지 못했다');
  const src = img('x', 5000).src;
  assert.equal(vm.runInNewContext(`${line}; srcKeyOf(${JSON.stringify(src)})`), srcKeyOf(src));
});

// 배경 제거는 브라우저 안에서만 처리한다 — 서버로 되돌아가거나, CSP가 모델 주소를 막으면 깨진다.
test('background removal runs in the browser worker, whose CSP allows the pinned library and models', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');
  const worker = fs.readFileSync(path.join(ROOT, 'bg-worker.js'), 'utf8');
  const rule = require('../vercel.json').headers.find(h => h.source === '/bg-worker.js');
  const csp = rule.headers.find(h => h.key === 'Content-Security-Policy').value;
  assert.ok(html.includes("new Worker('bg-worker.js', { type: 'module' })"));
  assert.ok(!html.includes('/remove-bg'));
  // app.html의 CSP는 data: 주소 요청을 막는다 — 이미지를 푸는 일은 워커가 해야 한다
  assert.ok(html.includes('postMessage({ id, src, light })'));
  assert.match(csp, /connect-src[^;]* data:/);
  assert.match(worker, /cdn\.jsdelivr\.net\/npm\/@huggingface\/transformers@\d+\.\d+\.\d+'/);
  assert.match(csp, /script-src[^;]*https:\/\/cdn\.jsdelivr\.net[^;]*'wasm-unsafe-eval'/);
  assert.match(csp, /connect-src[^;]*https:\/\/huggingface\.co/);
});
