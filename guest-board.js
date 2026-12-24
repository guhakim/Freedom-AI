// 게스트 보드(방) ID 규칙 — app.html과 테스트가 같이 쓴다.
//
// 예전에는 게스트가 프로젝트 이름 칸에 입력한 값이 그대로 roomId가 됐다. 그래서
// "test"·"민수" 같은 흔한 이름을 넣으면, 같은 이름으로 이미 만들어져 있는 다른 게스트나
// 로그인 사용자의 보드(fa:room:test)가 그대로 열렸다.
//
// 이제 게스트가 입력한 이름은 화면에 보여줄 표시 이름(참가자 이름)으로만 쓰고,
// 게스트가 새로 만드는 보드는 충돌할 수 없는 무작위 ID를 쓴다.
// 다른 사람과 같은 보드를 여는 것은 공유 링크(?room=<방 ID>)로 명시적으로 들어온 경우뿐이다.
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

  // opts.typedName : 게스트가 프로젝트 이름 칸에 입력한 이름 (표시 이름으로만 사용)
  // opts.urlRoom   : 주소의 ?room= 값 (공유 링크로 명시적으로 초대받은 방)
  // opts.cryptoObj : 테스트에서 난수를 고정할 때만 넘긴다.
  function resolve(opts) {
    const o = opts || {};
    const displayName = String(o.typedName || '').trim().slice(0, ROOM_ID_MAX);
    const linked = typeof o.urlRoom === 'string' ? o.urlRoom.slice(0, ROOM_ID_MAX) : '';
    if (linked) return { roomId: linked, displayName, fromLink: true };
    return { roomId: newRoomId(o.cryptoObj), displayName, fromLink: false };
  }

  return { ROOM_ID_MAX, newRoomId, resolve };
});
