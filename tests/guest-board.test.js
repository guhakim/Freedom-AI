'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { installMocks, freshHandler, mockReq, mockRes } = require('./helpers/mockBackend');
const { isValidRoomId } = require('../lib/auth');
const { ROOM_ID_MAX, newRoomId, resolve } = require('../guest-board');

const api = name => path.join(__dirname, '..', 'api', `${name}.js`);
const kvKey = roomId => `fa:room:${roomId}`;

// 회귀 테스트: 예전에는 게스트가 프로젝트 이름 칸에 입력한 값("test"·"민수" 등)이 그대로
// roomId가 되어, 같은 이름으로 이미 있던 다른 사람의 보드(fa:room:test)가 그대로 열렸다.
// 이제 게스트가 입력한 이름은 표시 이름으로만 쓰고, 방 ID는 매번 새 무작위 ID를 만든다.
test('two guests who type the same common name "test" get different room IDs, never the name itself', () => {
  const cryptoLike = { randomUUID: () => '11111111-2222-4333-8444-555555555555' };
  const a = resolve({ typedName: 'test', cryptoObj: cryptoLike });
  const b = resolve({ typedName: 'test', cryptoObj: { randomUUID: () => '99999999-8888-4777-8666-000000000000' } });

  assert.equal(a.displayName, 'test');
  assert.equal(b.displayName, 'test');
  assert.equal(a.fromLink, false);
  assert.equal(b.fromLink, false);
  assert.notEqual(a.roomId, b.roomId, '같은 이름을 넣은 두 게스트가 같은 방 ID를 받으면 안 된다');
  assert.notEqual(a.roomId, 'test', '입력한 이름이 방 ID가 되면 안 된다');
  assert.notEqual(b.roomId, 'test');
  assert.ok(isValidRoomId(a.roomId));
  assert.ok(isValidRoomId(b.roomId));
  assert.ok(a.roomId.length <= ROOM_ID_MAX);

  // 실제 난수로 여러 번 만들어도 모두 서로 다르고 방 ID 규칙을 지켜야 한다
  const seen = new Set();
  for (let i = 0; i < 300; i++) {
    const { roomId } = resolve({ typedName: 'test' });
    assert.ok(isValidRoomId(roomId), `유효하지 않은 방 ID: ${roomId}`);
    assert.match(roomId, /^g[0-9a-f]{31}$/);
    assert.ok(!seen.has(roomId), '무작위 방 ID가 겹쳤다');
    seen.add(roomId);
  }
});

// 두 게스트가 같은 이름을 넣어도 실제 보드가 완전히 분리되는지 — 방 입장·액션 API까지
// 이어서 확인한다. 기존에 "test"라는 이름으로 로그인 사용자가 쓰던 보드가 있어도
// 게스트의 보드는 비어 있고, 그 기존 보드를 건드리지 않아야 한다.
test('two guests typing "test" open separate empty boards and never touch an existing named board', async () => {
  const { kv } = installMocks();
  const JOIN = api('join');
  const ACTION = api('action');

  // 로그인 사용자가 예전부터 "test"라는 이름으로 쓰던 보드
  await kv.set(kvKey('test'), {
    strokes: [], images: [], shapes: [], todos: {},
    notes: [{ id: 'owners-note', x: 0, y: 0, w: 160, h: 130, text: '남의 보드 내용', userId: 'owner1' }],
    createdBy: 'owner@x.com',
  });

  // 게스트 A: 이름 "test" 입력 → 무작위 방 ID로 입장
  const a = resolve({ typedName: 'test' });
  const joinA = mockRes();
  await freshHandler(JOIN)(mockReq({ body: { roomId: a.roomId, name: a.displayName, email: '' } }), joinA);
  assert.equal(joinA.statusCode, 200);
  assert.deepEqual(joinA.body.state.notes, [], '게스트 A는 빈 보드로 시작해야 한다');

  // 게스트 A가 포스트잇을 하나 쓴다
  const actA = mockRes();
  await freshHandler(ACTION)(mockReq({ body: {
    roomId: a.roomId, userId: 'guestA1', email: '', isGuest: true,
    action: { type: 'note_add', note: { id: 'noteA', x: 10, y: 10, text: 'A의 메모' } },
  } }), actA);
  assert.equal(actA.statusCode, 200);

  // 게스트 B: 같은 이름 "test" 입력 → 다른 무작위 방 ID, 빈 보드
  const b = resolve({ typedName: 'test' });
  assert.notEqual(a.roomId, b.roomId);
  const joinB = mockRes();
  await freshHandler(JOIN)(mockReq({ body: { roomId: b.roomId, name: b.displayName, email: '' } }), joinB);
  assert.equal(joinB.statusCode, 200);
  assert.deepEqual(joinB.body.state.notes, [], '게스트 B는 게스트 A의 메모가 보이면 안 된다');

  // 게스트 B가 쓴 내용도 게스트 A의 보드와 섞이지 않는다
  const actB = mockRes();
  await freshHandler(ACTION)(mockReq({ body: {
    roomId: b.roomId, userId: 'guestB1', email: '', isGuest: true,
    action: { type: 'note_add', note: { id: 'noteB', x: 20, y: 20, text: 'B의 메모' } },
  } }), actB);
  assert.equal(actB.statusCode, 200);

  const joinA2 = mockRes();
  await freshHandler(JOIN)(mockReq({ body: { roomId: a.roomId, name: a.displayName, email: '' } }), joinA2);
  assert.deepEqual(joinA2.body.state.notes.map(n => n.id), ['noteA']);

  // 기존 로그인 사용자의 "test" 보드는 그대로다
  const named = await kv.get(kvKey('test'));
  assert.deepEqual(named.notes.map(n => n.id), ['owners-note']);
  assert.equal(named.createdBy, 'owner@x.com');
  assert.equal(named._guest, undefined, '기존 보드에 게스트 만료 표시가 붙으면 안 된다');
});

// 공유 링크(?room=<방 ID>)로 명시적으로 들어온 경우에는 예전처럼 그 방을 연다 —
// 기존 협업 공유 링크와 로그인 사용자 보드 흐름은 바뀌지 않는다.
test('an explicit ?room= share link still opens that exact room', async () => {
  const { kv } = installMocks();
  await kv.set(kvKey('test'), {
    strokes: [], images: [], shapes: [], todos: {},
    notes: [{ id: 'shared-note', x: 0, y: 0, w: 160, h: 130, text: '공유된 메모', userId: 'owner1' }],
  });
  await kv.set(kvKey('g' + 'a'.repeat(31)), { strokes: [], notes: [{ id: 'guest-shared' }], images: [], shapes: [] });

  // 로그인 사용자든 게스트든 ?room= 값은 그대로 방 ID가 된다
  const named = resolve({ urlRoom: 'test' });
  assert.equal(named.roomId, 'test');
  assert.equal(named.fromLink, true);

  const guestCode = 'g' + 'a'.repeat(31);
  const shared = resolve({ urlRoom: guestCode });
  assert.equal(shared.roomId, guestCode);
  assert.equal(shared.fromLink, true);

  // 이름을 함께 보내도 링크로 들어온 경우엔 링크의 방을 연다
  assert.equal(resolve({ typedName: '민수', urlRoom: guestCode }).roomId, guestCode);

  // 32자를 넘는 ?room= 값은 예전처럼 잘라서 연다
  assert.equal(resolve({ urlRoom: 'x'.repeat(40) }).roomId, 'x'.repeat(32));

  const joinRes = mockRes();
  await freshHandler(api('join'))(mockReq({ body: { roomId: named.roomId, name: '게스트', email: '' } }), joinRes);
  assert.equal(joinRes.statusCode, 200);
  assert.deepEqual(joinRes.body.state.notes.map(n => n.id), ['shared-note'], '공유 링크로는 기존 방 내용이 보여야 한다');
});

// app.html의 실제 getProjectName() 함수를 꺼내 최소한의 화면(DOM) 흉내와 함께 실행한다.
// 파일을 되돌리면(입력값을 그대로 roomId로 쓰면) 아래 테스트가 실패한다.
function extractGetProjectName() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');
  const start = html.indexOf('function getProjectName() {');
  const end = html.indexOf('\nconst GOOGLE_CLIENT_ID', start);
  assert.ok(start !== -1 && end > start, 'app.html에서 getProjectName()을 찾지 못했다');
  return html.slice(start, end);
}

function loadProjectName({ isGuest, search = '', guestName = '', projects = [] }) {
  const sub = { textContent: '', dataset: {} };
  const modal = { style: {}, querySelector: () => sub };
  const input = { value: '', placeholder: '', dataset: {}, focus() {} };
  const form = {
    onSubmit: null,
    addEventListener(type, fn) { if (type === 'submit') this.onSubmit = fn; },
    removeEventListener() { this.onSubmit = null; },
  };
  const elements = { 'project-modal': modal, 'project-input': input, 'project-form': form };
  const session = new Map();
  if (guestName) session.set('fa_guest_name:' + search.replace(/^\?room=/, ''), guestName);
  const state = { toasts: [], replaced: [], session, recentShown: 0 };
  const context = {
    isGuest,
    guestDisplayName: '',
    FreedomGuestBoard: require('../guest-board'),
    location: { search },
    URLSearchParams,
    sessionStorage: {
      getItem: k => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
    },
    document: { getElementById: id => elements[id] },
    history: { replaceState: (_s, _t, url) => state.replaced.push(url) },
    requestAnimationFrame: fn => fn(),
    tr: ko => ko,
    showToast: msg => state.toasts.push(msg),
    renderRecentProjects: () => { state.recentShown++; },
    saveRecentProject: id => { state.saved = id; },
    // app.html의 projectRoom()·projectIdForTitle()과 같은 규칙
    projectRoom: id => require('../guest-board').toRoomId(id),
    projectIdForTitle: title => projects.find(p => require('../guest-board').displayName(p) === title)
      || require('../guest-board').newProjectId(title),
  };
  vm.runInNewContext(
    extractGetProjectName() + '\n;globalThis.__getProjectName = getProjectName;',
    context);
  const promise = context.__getProjectName();
  const submit = value => {
    input.value = value;
    assert.equal(typeof form.onSubmit, 'function', '프로젝트 이름 입력칸 제출 핸들러가 없어졌다');
    form.onSubmit({ preventDefault() {} });
  };
  return { promise, submit, state, context, modal, sub, input, form };
}

test('two guests who type "test" in app.html get two different new board IDs (not the shared name)', async () => {
  const a = loadProjectName({ isGuest: true });
  a.submit('test');
  const ridA = await a.promise;

  const b = loadProjectName({ isGuest: true });
  b.submit('test');
  const ridB = await b.promise;

  assert.notEqual(ridA, ridB, '같은 이름을 넣은 두 게스트가 같은 보드를 열면 안 된다');
  assert.notEqual(ridA, 'test');
  assert.notEqual(ridB, 'test');
  assert.ok(isValidRoomId(ridA) && isValidRoomId(ridB));
  assert.equal(a.state.replaced[0], `?room=${encodeURIComponent(ridA)}`, '주소에 무작위 방 ID가 들어가야 한다');
  assert.equal(b.state.replaced[0], `?room=${encodeURIComponent(ridB)}`);
  assert.equal(a.context.guestDisplayName, 'test', '입력한 이름은 표시 이름으로만 남는다');
  assert.equal(a.state.session.get('fa_guest_name:' + ridA), 'test', '새로고침해도 표시 이름을 이어 쓰도록 세션에 남긴다');
  assert.match(a.sub.textContent, /게스트/, '게스트에게는 프로젝트 이름이 아니라 표시 이름 입력칸임을 안내한다');
  assert.equal(a.modal.style.display, 'none');
});

// 예전엔 로그인 사용자의 프로젝트 이름이 그대로 방 ID라, 남이 같은 이름을 쓰면 보드가 겹쳤다.
test('a signed-in user gets a new unique board for a new name, and their own board for a name already in their list', async () => {
  const again = loadProjectName({ isGuest: false, projects: ['팀 회의~abcdefghijkm', '예전 프로젝트'] });
  again.submit('팀 회의');
  assert.equal(await again.promise, '팀 회의~abcdefghijkm', '내 목록에 있는 이름이면 그 프로젝트를 연다');
  const legacy = loadProjectName({ isGuest: false, projects: ['예전 프로젝트'] });
  legacy.submit('예전 프로젝트');
  assert.equal(await legacy.promise, '예전 프로젝트', '이름만으로 만든 예전 프로젝트도 그대로 열린다');

  const u = loadProjectName({ isGuest: false });
  u.submit('팀 회의');
  const rid = await u.promise;
  assert.match(rid, /^팀 회의~[a-z0-9]{12}$/);
  assert.equal(u.state.saved, rid, '목록에도 방 ID가 저장돼야 다시 열 수 있다');
  assert.equal(u.state.replaced[0], `?room=${encodeURIComponent(rid)}`);
  assert.equal(u.state.recentShown, 1, '로그인 사용자는 최근 프로젝트 목록을 그대로 본다');
  assert.equal(u.context.guestDisplayName, '');
});

test('a guest arriving through ?room= share link skips the modal and opens that room', async () => {
  const linked = loadProjectName({ isGuest: true, search: '?room=test', guestName: '민수' });
  assert.equal(await linked.promise, 'test');
  assert.notEqual(linked.modal.style.display, 'flex', '공유 링크 진입 시 이름 입력 모달을 띄우지 않는다');
  assert.equal(linked.context.guestDisplayName, '민수', '같은 탭에서 앞서 입력한 게스트 표시 이름을 이어 쓴다');
});

// app.html이 실제로 이 규칙을 쓰는지 — 파일을 되돌리면 실패한다.
test('app.html loads guest-board.js and routes guest input through it, not the typed name', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');

  assert.match(html, /<script src="guest-board\.js"><\/script>\s*<script>/,
    'app.html은 인라인 스크립트보다 먼저 guest-board.js를 불러와야 한다');
  assert.ok(html.includes('FreedomGuestBoard.resolve({ typedName: val })'),
    '게스트가 입력한 이름은 guest-board.js를 거쳐 무작위 방 ID로 바뀌어야 한다');
  assert.ok(html.includes('FreedomGuestBoard.resolve({ urlRoom })'),
    '?room= 공유 링크도 같은 규칙으로 방 ID를 정해야 한다');
  assert.ok(!html.includes('const rid = val.slice(0, 32);'),
    '입력한 이름을 그대로 방 ID로 쓰는 예전 코드가 남아 있으면 안 된다');
  assert.ok(html.includes('if (isGuest && guestDisplayName) userName = guestDisplayName;'),
    '게스트가 입력한 이름은 표시 이름으로만 쓰여야 한다');
});

// 게스트 입장 확인 문구는 "맛보기 체험용 + 계속 저장하려면 무료 로그인" 흐름으로 안내한다.
// (2026-12-24 PR #39의 "24시간 임시 저장" 문구를 이 흐름에 맞게 바꿨다.)
test('the guest entry confirm frames guest mode as a preview and points to free sign-in, in all three languages', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');

  assert.ok(html.includes('게스트는 맛보기 체험용이에요. 보드를 계속 저장해 쓰려면 무료 로그인해 주세요. 게스트로 체험해 볼까요?'),
    '한국어 확인 문구');
  assert.ok(html.includes('Guest mode is a quick preview. Sign in for free to keep saving your boards. Try it as a guest?'),
    '영어 확인 문구');
  assert.ok(html.includes('ゲストはお試し体験用です。ボードを保存して使い続けるには、無料でログインしてください。ゲストとして試しますか?'),
    '일본어 확인 문구');
  assert.ok(!html.includes('작업한 내용이 저장되지 않습니다'),
    '실제 동작과 다른 "저장되지 않습니다" 문구가 남아 있으면 안 된다');
  assert.ok(!html.includes('none of your work will be saved'),
    '영어 "not saved" 문구가 남아 있으면 안 된다');
  assert.ok(!html.includes('作業した内容は保存されません'),
    '일본어 "保存されません" 문구가 남아 있으면 안 된다');
});

// 게스트 보드 입장 직후 보이는 한 줄 안내 — 문구(한·영·일), 닫기, 무료 로그인 이동, 그리고
// 로그인 사용자에게는 절대 뜨지 않는지 app.html의 실제 함수를 꺼내 확인한다.
function extractGuestNoticeScript() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');
  const start = html.indexOf('const GUEST_NOTICE_DISMISSED_KEY');
  const endMarker = "document.getElementById('guest-notice-login')?.addEventListener('click', goToGuestLogin);";
  const end = html.indexOf(endMarker, start);
  assert.ok(start !== -1 && end > start, 'app.html에서 게스트 맛보기 안내 스크립트를 찾지 못했다');
  return html.slice(start, end + endMarker.length);
}

function loadGuestNotice({ isGuest, dismissed = false, search = '?room=g123abc' }) {
  const makeEl = () => {
    const classes = new Set();
    const handlers = {};
    return {
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        contains: c => classes.has(c),
      },
      handlers,
      addEventListener(type, fn) { handlers[type] = fn; },
    };
  };
  const els = { 'guest-notice': makeEl(), 'guest-notice-close': makeEl(), 'guest-notice-login': makeEl() };
  const session = new Map();
  if (dismissed) session.set('fa_guest_notice_dismissed', '1');
  const location = { pathname: '/app.html', search, href: '/app.html' + search };
  const context = {
    isGuest,
    sessionStorage: {
      getItem: k => (session.has(k) ? session.get(k) : null),
      setItem: (k, v) => session.set(k, String(v)),
    },
    document: { getElementById: id => els[id] || null },
    location,
  };
  vm.runInNewContext(extractGuestNoticeScript(), context);
  return { context, els, session, location };
}

test('the guest notice is shown only to guests, can be closed, and links to free sign-in', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');

  // 문구와 버튼이 한·영·일 모두 있다
  for (const s of [
    '게스트는 맛보기 체험용이에요. 보드를 계속 저장해 쓰려면 무료 로그인해 주세요.',
    'Guest mode is a quick preview. Sign in for free to keep saving your boards.',
    'ゲストはお試し体験用です。ボードを保存して使い続けるには、無料でログインしてください。',
  ]) assert.ok(html.includes(s), `게스트 안내 문구가 없음: ${s}`);
  assert.ok(html.includes('id="guest-notice-login"'), '무료 로그인 버튼');
  assert.ok(html.includes('id="guest-notice-close"'), '닫기 버튼');
  assert.ok(html.includes('showGuestNotice();'), '게스트 보드 입장 후 안내를 띄우는 호출');

  // 기본은 숨김(CSS)이라 로그인 사용자에게는 보이지 않는다
  const cssStart = html.indexOf('#guest-notice {');
  assert.ok(cssStart !== -1, '#guest-notice 스타일');
  const cssBlock = html.slice(cssStart, html.indexOf('}', cssStart));
  assert.ok(/display:\s*none/.test(cssBlock), '게스트 안내는 기본이 숨김이어야 한다');
  // left:50%만 두면 남은 폭이 화면 절반뿐이라 모바일에서 글자가 한 글자씩 꺾인다 — max-content로 늘리고 max-width로 제한
  assert.ok(/width:\s*max-content/.test(cssBlock), '게스트 안내는 내용 폭만큼 늘어나야 한다(width:max-content)');

  // 게스트: 보인다
  const guest = loadGuestNotice({ isGuest: true });
  assert.equal(guest.context.showGuestNotice(), true);
  assert.ok(guest.els['guest-notice'].classList.contains('show'));

  // 닫기: 숨기고 이 탭에서는 다시 띄우지 않는다
  guest.els['guest-notice-close'].handlers.click();
  assert.ok(!guest.els['guest-notice'].classList.contains('show'), '닫으면 사라져야 한다');
  assert.equal(guest.session.get('fa_guest_notice_dismissed'), '1');
  assert.equal(guest.context.showGuestNotice(), false, '닫은 뒤에는 다시 뜨지 않는다');

  // 무료 로그인 버튼: 지금 보던 보드 주소(?room=...)를 그대로 다시 열어 로그인 창을 띄운다
  guest.els['guest-notice-login'].handlers.click();
  assert.equal(guest.location.href, '/app.html?room=g123abc');

  // 로그인 사용자: isGuest가 거짓이면 showGuestNotice가 아무리 불려도 뜨지 않는다
  const signedIn = loadGuestNotice({ isGuest: false });
  assert.equal(signedIn.context.showGuestNotice(), false);
  assert.ok(!signedIn.els['guest-notice'].classList.contains('show'), '로그인 사용자에게는 게스트 안내가 뜨면 안 된다');

  // 게스트라도 이미 닫은 탭이면 다시 뜨지 않는다
  const dismissed = loadGuestNotice({ isGuest: true, dismissed: true });
  assert.equal(dismissed.context.showGuestNotice(), false);
  assert.ok(!dismissed.els['guest-notice'].classList.contains('show'));
});
