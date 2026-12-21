// 사이트 주소를 검색엔진에 알린다 (IndexNow — 네이버·Bing 등이 함께 받는다. 구글은 받지 않는다).
// 쓰는 법: 배포가 끝난 뒤 `node tools/indexnow.js`. 보내기 전에 확인만 하려면 `--dry-run`.
// 루트의 <32자리>.txt는 이 사이트 주인이 보냈다는 증명이라, 지우면 요청이 거절된다.
// 저장소가 공개라 이 키도 공개된다. 남이 써도 이 사이트 주소의 재방문을 요청하는 것밖에 못 하지만,
// 악용되면 파일 이름과 내용을 새 값으로 함께 바꾸면 된다.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const keyFile = fs.readdirSync(ROOT).find((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (!keyFile) throw new Error('IndexNow 키 파일(<32자리>.txt)이 루트에 없습니다');
const key = keyFile.slice(0, -4);
const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
const urlList = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
const { origin, host } = new URL(urlList[0]);

(async () => {
  console.log(`${host}: 주소 ${urlList.length}개`);
  if (process.argv.includes('--dry-run')) return console.log(urlList.join('\n'));
  const live = await fetch(`${origin}/${keyFile}`);
  if (!live.ok || (await live.text()).trim() !== key) throw new Error('키 파일이 아직 배포되지 않았습니다');
  // 네이버는 keyLocation을 함께 보내면 422로 거절한 적이 있어(2026-12-13) 직접, keyLocation 없이 보낸다.
  // 키 파일이 루트에 있으면 keyLocation은 생략해도 된다.
  for (const api of ['https://api.indexnow.org/indexnow', 'https://searchadvisor.naver.com/indexnow']) {
    const res = await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host, key, urlList }),
    });
    console.log(`${new URL(api).host}: 응답 ${res.status} ${await res.text()}`);   // 200 접수, 202 접수 후 키 확인 중
    if (!res.ok) process.exitCode = 1;
  }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
