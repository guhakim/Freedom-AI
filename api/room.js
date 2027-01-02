'use strict';
const { isValidRoomId, checkAccess } = require('../lib/auth');
const { publicRoomState } = require('../lib/room-view');

async function getKv() {
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) return null;
  try { return require('@vercel/kv').kv; } catch { return null; }
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).end();
  const roomId = req.query?.roomId;
  const email  = req.query?.email;
  if (!isValidRoomId(roomId)) return res.status(400).json({ error: 'roomId required' });

  try {
    const kv = await getKv();
    if (!(await checkAccess(kv, req, roomId, email))) return res.status(403).json({ error: 'access_denied' });
    const state = (kv && process.env.KV_REST_API_URL)
      ? await kv.get(`fa:room:${roomId}`)
      : null;
    // 이미지 한 장만 — 보드가 커서 src가 빠진 이미지나, 방금 추가·변경된 이미지를 받아 갈 때 쓴다
    const imageId = req.query?.imageId;
    if (imageId !== undefined) {
      const image = (state?.images || []).find(i => i.id === imageId);
      return image ? res.json({ image }) : res.status(404).json({ error: 'image_not_found' });
    }
    res.json(publicRoomState(state));
  } catch (e) {
    console.error('room', e);
    res.status(500).json({ error: 'server_error' });
  }
};
