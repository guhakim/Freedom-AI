// 보드(방) ID 규칙 — app.html과 테스트가 같이 쓴다.
//
// 예전에는 게스트가 프로젝트 이름 칸에 입력한 값이 그대로 roomId가 됐다. 그래서
// "test"·"민수" 같은 흔한 이름을 넣으면, 같은 이름으로 이미 만들어져 있는 다른 게스트나
// 로그인 사용자의 보드(fa:room:test)가 그대로 열렸다.
//
// 이제 게스트가 입력한 이름은 화면에 보여줄 표시 이름(참가자 이름)으로만 쓰고,
// 게스트가 새로 만드는 보드는 충돌할 수 없는 무작위 ID를 쓴다.
// 다른 사람과 같은 보드를 여는 것은 공유 링크(?room=<방 ID>)로 명시적으로 들어온 경우뿐이다.
//
// 로그인 사용자도 같은 문제가 있었다 — 서로 모르는 두 사람이 똑같이 "회의"라고 지으면 같은 보드가
// 열렸다. 그래서 새 프로젝트의 방 ID는 "회의~k3f9x2ab7cde"처럼 이름 뒤에 무작위 12자를 붙인다.
// 화면에는 이름만 보여준다(displayName). 예전에 이름만으로 만든 보드의 ID는 그대로 유효하다.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FreedomGuestBoard = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // lib/auth.js의 MAX_ROOMID와 같아야 한다.
  const ROOM_ID_MAX = 32;

  function randomHex(byteCount, cryptoObj) {
    const bytes = new Uint8Array(byteCount);
    cryptoObj.getRandomValues(bytes);
    let out = '';
    for (const b of bytes) out += b.toString(16).padStart(2, '0');
    return out;
  }

  // 새 게스트 보드 ID: 'g' + 무작위 124비트(31자리 hex) = 32자.
  // 앞의 'g'는 게스트가 만든 방임을 구분하기 위한 표시이고, 나머지는 UUID와 같은
  // 암호학적 난수라서 두 사람이 같은 ID를 받을 일이 사실상 없다.
  // 문자는 [0-9a-f]뿐이라 roomId 금지 규칙(:members·:lock 접미사, 제어문자)에도 걸리지 않는다.
  function newRoomId(cryptoObj) {
    const c = cryptoObj || (typeof crypto !== 'undefined' ? crypto : null);
    let rand;
    if (c && typeof c.randomUUID === 'function') {
      rand = c.randomUUID().replace(/-/g, '').toLowerCase();
    } else if (c && typeof c.getRandomValues === 'function') {
      rand = randomHex(16, c);
    } else {
      // 아주 오래된 브라우저용 대체 경로 — 여기서 필요한 건 보안성이 아니라 충돌 방지다
      rand = '';
      while (rand.length < ROOM_ID_MAX) rand += Math.floor(Math.random() * 16).toString(16);
    }
    return ('g' + rand).slice(0, ROOM_ID_MAX);
  }

  // 무작위 12자(60비트) — 이름을 알아도 주소를 추측할 수 없을 만큼이면 된다.
  // 글자가 정확히 32개라 바이트의 아래 5비트를 그대로 써도 치우치지 않는다.
  const SUFFIX_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';
  // lib/auth.js의 PROJECT_ID와 같은 형식이어야 한다.
  const PROJECT_ID = new RegExp('^([^]{1,' + ROOM_ID_MAX + '})~([a-z0-9]{12})$');

  function newProjectId(name, cryptoObj) {
    const bytes = new Uint8Array(12);
    (cryptoObj || crypto).getRandomValues(bytes);
    let suffix = '';
    for (const b of bytes) suffix += SUFFIX_CHARS[b & 31];
    return String(name).trim().slice(0, ROOM_ID_MAX) + '~' + suffix;
  }

  // 방 ID에서 화면에 보여줄 프로젝트 이름만 꺼낸다
  function displayName(id) {
    const m = PROJECT_ID.exec(String(id));
    return m ? m[1] : String(id);
  }

  // 주소나 목록에 있던 값을 방 ID로 바꾼다. 무작위 부분이 잘려 다른 방이 되지 않게 한다.
  function toRoomId(value) {
    const s = String(value);
    return PROJECT_ID.test(s) ? s : s.slice(0, ROOM_ID_MAX);
  }

  // opts.typedName : 게스트가 프로젝트 이름 칸에 입력한 이름 (표시 이름으로만 사용)
  // opts.urlRoom   : 주소의 ?room= 값 (공유 링크로 명시적으로 초대받은 방)
  // opts.cryptoObj : 테스트에서 난수를 고정할 때만 넘긴다.
  function resolve(opts) {
    const o = opts || {};
    const displayName = String(o.typedName || '').trim().slice(0, ROOM_ID_MAX);
    const linked = typeof o.urlRoom === 'string' ? toRoomId(o.urlRoom) : '';
    if (linked) return { roomId: linked, displayName, fromLink: true };
    return { roomId: newRoomId(o.cryptoObj), displayName, fromLink: false };
  }

  return { ROOM_ID_MAX, newRoomId, newProjectId, displayName, toRoomId, resolve };
});
