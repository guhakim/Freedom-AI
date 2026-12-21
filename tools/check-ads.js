// 광고 위치 검사: 광고는 모든 페이지에서 본문이 끝난 뒤, 푸터 바로 위에만 둔다.
// 실행: node tools/check-ads.js  (어긋난 페이지가 있으면 실패로 끝난다)
const fs = require('fs');
const path = require('path');

// 광고 자리 표시. <head>의 애드센스 스크립트 주소는 광고 자리가 아니라서 걸리지 않는다.
const AD = /kakao_ad_area|data-ad-unit|<ins\b[^>]*adsbygoogle|PartnersCoupang|ads-partners\.coupang\.com/;

// 줄 번호가 어긋나지 않게 줄바꿈만 남기고 지운다
const blank = (s) => s.replace(/[^\n]/g, ' ');

function check(source) {
  const html = source.replace(/<!--[\s\S]*?-->|<style\b[\s\S]*?<\/style>/gi, blank);
  const first = html.search(AD);
  if (first < 0) return { ads: false };

  const line = html.slice(0, first).split('\n').length;
  const footer = html.search(/<footer\b/i);
  if (footer < 0) return { ads: true, line, error: '푸터가 없는 페이지에 광고가 있습니다' };
  if (first > footer) return { ads: true, line, error: '광고가 푸터 아래에 있습니다' };
  if (AD.test(html.slice(footer))) return { ads: true, line, error: '푸터 안이나 아래에도 광고가 있습니다' };

  // 첫 광고부터 푸터까지는 광고뿐이어야 한다. 글·그림·구역이 끼어 있으면 본문 중간이라는 뜻이다.
  const start = html.lastIndexOf('<', first);
  const between = html.slice(start, footer)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<p class="coupang-disclosure">[\s\S]*?<\/p>/gi, '');
  const hasContent = /<\/?(main|section|article|h[1-6]|img|svg|video|iframe|form|button)\b/i.test(between)
    || between.replace(/<[^>]*>/g, '').trim() !== '';
  return { ads: true, line, error: hasContent ? '광고와 푸터 사이에 본문이 있습니다' : null };
}

function htmlFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith('.') || e.name === 'node_modules') return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? htmlFiles(p) : e.name.endsWith('.html') ? [p] : [];
  });
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  let withAds = 0;
  let failed = 0;
  for (const file of htmlFiles(root)) {
    const r = check(fs.readFileSync(file, 'utf8'));
    if (r.ads) withAds++;
    if (r.error) {
      failed++;
      console.error(`✗ ${path.relative(root, file)}:${r.line} ${r.error}`);
    }
  }
  if (failed) {
    console.error(`\n${failed}개 페이지의 광고 위치가 잘못됐습니다. 광고는 푸터 바로 위로 옮겨 주세요.`);
    process.exit(1);
  }
  console.log(`✓ 광고가 있는 ${withAds}개 페이지 모두 광고가 푸터 바로 위에만 있습니다.`);
}

module.exports = { check };
