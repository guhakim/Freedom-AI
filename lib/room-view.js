'use strict';
// 방 상태를 클라이언트에 내려보낼 모양으로 정리한다 (api/join.js·api/room.js 공통).
//
// Vercel 함수의 응답은 4.5MB가 한도다. 이미지는 방 상태 안에 data URL로 들어 있어서, 사진이
// 많은 보드는 응답이 한도를 넘어 아예 열리지 않았다. 한도에 여유를 두고 앞에서부터 담다가,
// 넘치는 이미지는 src만 빼고(srcOmitted) 보낸다 — 클라이언트가 ?imageId=로 한 장씩 받아 간다.
const MAX_RESPONSE_BYTES = 3_500_000;

// 클라이언트가 이미 같은 이미지를 갖고 있는지 확인하는 값. app.html의 srcKeyOf()와 같아야 한다.
function srcKeyOf(src) {
  return `${src.length}-${src.slice(-24)}`;
}

function publicRoomState(stored, maxBytes = MAX_RESPONSE_BYTES) {
  const state = stored ? { ...stored } : { strokes: [], notes: [], images: [], shapes: [], todos: {} };
  // todos 기능 이전에 만들어진 방은 저장된 state에 todos 키가 없을 수 있다.
  if (!state.todos) state.todos = {};
  delete state.createdBy;    // 만든 사람 이메일은 방에 들어온 다른 사람에게 노출하지 않는다
  delete state.contributors; // 함께 쓴 사람들의 이메일도 마찬가지
  if (!Array.isArray(state.images) || !state.images.length) return state;

  const light = state.images.map(img => {
    if (typeof img?.src !== 'string') return img;
    const { src, ...rest } = img;
    return { ...rest, srcOmitted: true, srcKey: srcKeyOf(src) };
  });
  // src는 base64(ASCII)라 글자 수가 곧 바이트 수다
  let left = maxBytes - Buffer.byteLength(JSON.stringify({ ...state, images: light }));
  state.images = state.images.map((img, i) => {
    if (typeof img?.src !== 'string') return img;
    if (img.src.length > left) return light[i];
    left -= img.src.length;
    return img;
  });
  return state;
}

module.exports = { MAX_RESPONSE_BYTES, srcKeyOf, publicRoomState };
