'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { installMocks, freshHandler, mockReq, mockRes, stubGoogleAuth } = require('./helpers/mockBackend');
const { isValidRoomId } = require('../lib/auth');
const { newProjectId, displayName, toRoomId, resolve } = require('../guest-board');

const api = name => path.join(__dirname, '..', 'api', `${name}.js`);
const kvKey = roomId => `fa:room:${roomId}`;

// 회귀 테스트: 로그인 사용자는 프로젝트 이름이 그대로 방 ID여서, 서로 모르는 두 사람이 똑같이
// "회의"라고 지으면 같은 보드가 열렸다.
test('two people naming a project the same get different, valid room IDs that still show the plain name', () => {
  const a = newProjectId('회의'), b = newProjectId('회의');
  assert.notEqual(a, b);
  for (const id of [a, b]) {
    assert.match(id, /^회의~[a-z0-9]{12}$/);
    assert.equal(displayName(id), '회의');
    assert.ok(isValidRoomId(id));
  }
});

test('a full 32-character name fits, and its room ID survives the URL and the Pusher channel limit', () => {
  const id = newProjectId('방'.repeat(32));
  assert.ok(isValidRoomId(id));
  assert.equal(displayName(id), '방'.repeat(32));
  // 무작위 부분이 잘리면 다른(빈) 방이 열린다
  assert.equal(toRoomId(id), id);
  assert.equal(resolve({ urlRoom: id }).roomId, id);
  // 채널 이름이 200자를 넘으면 pusher가 예외를 던져 실시간이 전부 멈춘다
  assert.ok(`presence-room-${Buffer.from(id).toString('base64url')}`.length <= 200);
});

test('older name-only projects keep working, and over-long IDs are still refused', () => {
  assert.equal(displayName('팀 회의'), '팀 회의');
  assert.equal(displayName('a~b'), 'a~b');
  assert.equal(toRoomId('팀 회의'), '팀 회의');
  assert.ok(isValidRoomId('팀 회의'));
  assert.ok(!isValidRoomId('x'.repeat(33)));
  assert.ok(!isValidRoomId('x'.repeat(33) + '~abcdefghijkm'));
  assert.ok(!isValidRoomId('x'.repeat(30) + '~ABCDEFGHIJKM'));
  assert.ok(!isValidRoomId('x'.repeat(30) + '~abcdefghijkm:members'));
});

test('boards with the same name stay separate through write, project list, rename and private switch', async () => {
  const { kv } = installMocks();
  const restore = stubGoogleAuth({ ta: 'a@x.com', tb: 'b@x.com' });
  const call = async (name, tok, email, body) => {
    const res = mockRes();
    await freshHandler(api(name))(mockReq({ headers: { authorization: `Bearer ${tok}` }, body: { email, ...body } }), res);
    return res;
  };
  try {
    const name = '가'.repeat(32);
    const a = newProjectId(name), b = newProjectId(name);
    for (const [tok, email, roomId] of [['ta', 'a@x.com', a], ['tb', 'b@x.com', b]]) {
      const res = await call('action', tok, email, { roomId, userId: 'u1', action: { type: 'note_add', note: { id: `note-${tok}` } } });
      assert.equal(res.statusCode, 200);
    }
    assert.deepEqual((await kv.get(kvKey(a))).notes.map(n => n.id), ['note-ta']);
    assert.deepEqual((await kv.get(kvKey(b))).notes.map(n => n.id), ['note-tb']);

    const list = await call('projects', 'ta', 'a@x.com', { projects: [a, '예전 프로젝트', 'x'.repeat(50)] });
    assert.deepEqual(list.body.projects, [a, '예전 프로젝트']);

    const renamed = newProjectId('새 이름');
    const ren = await call('rename-room', 'ta', 'a@x.com', { oldRoomId: a, newRoomId: renamed });
    assert.deepEqual(ren.body, { ok: true, migrated: true });
    assert.deepEqual((await kv.get(kvKey(renamed))).notes.map(n => n.id), ['note-ta']);

    const inv = await call('team', 'tb', 'b@x.com', { action: 'invite', roomId: b });
    assert.equal(inv.statusCode, 200);
    assert.ok(inv.body.token);
  } finally { restore(); }
});
