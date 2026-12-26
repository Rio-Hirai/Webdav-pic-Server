const { test, expect } = require('@playwright/test');
const path = require('node:path');
const assets = require('./helpers/review-assets');
const { setReaderOption } = require('./helpers/reader-settings');
const sharp = require('sharp');

// 同じ1枚から切り出す。別々にWebP圧縮しても、中央を横切る輪郭が残る。
const landscape = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="720">
  <rect width="960" height="720" fill="#f9e5ba"/>
  <circle cx="489" cy="229" r="143" fill="#df6b42"/>
  <path fill="#ffe9ba" d="M20 146L593 119L770 163H296ZM350 204L819 167L655 205Z"/>
  <path fill="#829e95" d="M0 284L87 175L282 367L430 273L614 393L815 213L960 301V720H0Z"/>
  <path fill="#245467" d="M0 345L126 265L357 440L772 273L960 230V720H0Z"/>
  <path fill="#142e43" d="M0 380L371 474L712 373L960 378V720H0Z"/>
  <path fill="#57a098" d="M0 480H960V720H0Z"/>
  <path fill="#fbd293" d="M422 480H540L580 496H331L558 507L423 516L607 541L315 556L593 580L364 615L768 672L250 650L465 610L297 574L472 548L379 523L532 511L283 495Z"/>
  <path fill="#142e43" d="M0 454L250 511L105 568L396 691L749 634L870 502L960 474V720H0Z"/>
</svg>`);

async function makePair(input = landscape) {
  return Promise.all([0, 480].map(left => sharp(input)
    .extract({ left, top: 0, width: 480, height: 720 }).webp({ quality: 65 }).toBuffer()));
}

async function openBook(page, { direction = 'rtl', axis = 'vertical', mode = 'scroll', index = 1,
  total = 6, first = 1, names, pair, failTail = false } = {}) {
  const halves = pair || await makePair();
  const plain = await sharp({ create: { width: 480, height: 720, channels: 3, background: '#ecebe6' } }).png().toBuffer();
  const requests = [];
  const images = Array.from({ length: total }, (_, i) => ({
    name: names?.[i - first] || `${i}.webp`, url: `/test-page/${i}.webp`,
  }));
  await page.route(/^https?:\/\//, async route => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) return route.fulfill({ path: path.join(__dirname, '..', assets[url.pathname]) });
    if (url.pathname === '/review/api/browse') return route.fulfill({ json: {
      path: 'book', name: '湖の記憶', parent: '', dirs: [], readable: true, imageCount: total, images,
    } });
    const match = /^\/test-page\/(\d+)\.webp$/.exec(url.pathname);
    if (!match) return route.fulfill({ status: 404, body: '' });
    const n = Number(match[1]);
    const template = url.searchParams.get('template');
    requests.push({ n, template });
    if (failTail && n === first + 1 && template && !url.searchParams.has('_reviewRetry')) {
      return route.fulfill({ status: 503, body: '' });
    }
    const half = halves[direction === 'rtl' ? first + 1 - n : n - first];
    return route.fulfill({ contentType: half ? 'image/webp' : 'image/png', body: half || plain });
  });
  await page.addInitScript(({ axis, mode, direction }) => {
    localStorage.setItem('review.scrollAxis', axis);
    localStorage.setItem('review.horizontalMode', mode);
    localStorage.setItem('review.readingDirection', direction);
  }, { axis, mode, direction });
  await page.goto('/review#mode=read&path=book&i=' + index);
  return requests;
}

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

for (const [axis, mode, direction] of [
  ['vertical', 'scroll', 'rtl'], ['horizontal', 'scroll', 'ltr'], ['horizontal', 'paged', 'rtl'],
]) {
  test(`見開きを絵の向きで結合し、元のページ番号で前後に移動する（${axis}/${mode}/${direction}）`, async ({ page }, testInfo) => {
    await openBook(page, { axis, mode, direction, index: 2 });
    const progress = page.locator('#readerProgress');
    const sheet = page.locator('.spread-sheet');
    await expect(progress).toHaveText('2–3 / 6');
    await expect(sheet).toHaveAttribute('dir', direction);
    await expect(sheet.locator('img')).toHaveCount(2);
    await expect(page.locator('.page[data-index="2"]')).toBeHidden();
    const checkLayout = async () => {
      const [a, b] = await sheet.locator('img').evaluateAll(images => images.map(img => img.getBoundingClientRect().toJSON()));
      const [left, right] = direction === 'rtl' ? [b, a] : [a, b];
      expect(Math.abs(left.right - right.left)).toBeLessThan(1);
      expect(Math.abs(left.y - right.y)).toBeLessThan(1);
      expect(left.width / left.height).toBeCloseTo(2 / 3, 2);
      expect(left.width).toBeGreaterThan(100);
      expect(left.x).toBeGreaterThanOrEqual(-1);
      expect(right.right).toBeLessThanOrEqual(page.viewportSize().width + 1);
      expect(left.y).toBeGreaterThanOrEqual(-2);
      expect(left.bottom).toBeLessThanOrEqual(page.viewportSize().height + 1);
    };
    await expect(checkLayout).toPass({ timeout: 3000 });
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(async () => {
      expect((await sheet.boundingBox()).height).toBeGreaterThan(300);
      await checkLayout();
    }).toPass({ timeout: 3000 });
    await page.screenshot({ path: testInfo.outputPath('spread.png') });
    await page.locator('#seekNext').tap();
    await expect(progress).toHaveText('4 / 6');
    await page.locator('#seekPrev').tap();
    await expect(progress).toHaveText('2–3 / 6');
    await page.keyboard.press('k');
    await expect(progress).toHaveText('1 / 6');
    await page.keyboard.press('j');
    await expect(progress).toHaveText('2–3 / 6');
    await page.keyboard.press('j');
    await expect(progress).toHaveText('4 / 6');
  });
}

test('結合のオン・オフでページと読込済み画像を保持し、設定が再読込後も残る', async ({ page }) => {
  const requests = await openBook(page);
  const sheet = page.locator('.spread-sheet');
  await expect(sheet).toBeVisible();
  const originals = await sheet.locator('img').evaluateAll(list => list.map(el => el.src));
  await page.locator('#btnReaderSettings').tap();
  await page.locator('#readerSpreads').uncheck();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('#readerProgress')).toHaveText('2 / 6');
  for (let i = 0; i < 2; i++) {
    await expect(page.locator(`.page[data-index="${1 + i}"] img`)).toHaveAttribute('src', originals[i]);
  }
  await page.locator('#readerSpreads').check();
  await expect(sheet).toBeVisible();
  expect(requests.filter(({ n }) => n === 1 || n === 2)).toHaveLength(2);
  await page.locator('#readerSpreads').uncheck();
  await page.reload();
  await expect(page.locator('.page[data-index="2"] img')).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator('#readerSpreads')).not.toBeChecked();
});

test('見開きの後半だけ画質変更に失敗しても、分けて再試行してから再結合できる', async ({ page }) => {
  await openBook(page, { failTail: true });
  await expect(page.locator('.spread-sheet')).toBeVisible();
  await page.locator('#btnReaderSettings').click();
  await page.locator('#readerQuality').selectOption('medium');
  await page.locator('#btnCloseReaderSettings').click();
  const retry = page.locator('.page[data-index="2"] .page-load-error button');
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.locator('.spread-sheet')).toBeVisible();
  await expect(page.locator('[data-quality="medium"] .spread-sheet img')).toHaveCount(2);
  await expect(page.locator('.page[data-index="2"] .page-slot')).toHaveAttribute('data-quality', 'medium');
});

test('末尾の見開きは仮想範囲を往復しても1組で、開き方向や合わせ方を変えても絵は反転しない', async ({ page }) => {
  await openBook(page, { total: 120, first: 118, index: 119 });
  const progress = page.locator('#readerProgress');
  await expect(progress).toHaveText('119–120 / 120');
  await expect(page.locator('#seekNext')).toBeDisabled();
  await page.keyboard.press('Home');
  await expect(progress).toHaveText('1 / 120');
  await expect(page.locator('.spread-sheet')).toHaveCount(0);
  await page.keyboard.press('End');
  await expect(progress).toHaveText('119–120 / 120');
  await setReaderOption(page, 'readerScrollAxis', 'horizontal');
  await setReaderOption(page, 'readerDirection', 'ltr');
  await setReaderOption(page, 'readerPageFit', 'height');
  await expect(page.locator('.spread-sheet')).toHaveAttribute('dir', 'rtl');
  await expect(progress).toHaveText('119–120 / 120');
  await expect(page.locator('.spread-sheet')).toBeInViewport();
});

test('モノクロの線が境界をまたぐ見開きを、低画質の左右別圧縮でも判定できる', async ({ page }) => {
  const ink = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="960" height="720">
    <rect width="960" height="720" fill="white"/>
    <g fill="none" stroke="#151515" stroke-width="4">
      <ellipse cx="511" cy="315" rx="218" ry="231"/>
      <path d="M150 345Q455 88 628 261T915 162M130 380L718 291M0 582L953 704"/>
      <path d="M320 714L590 506L738 718M390 716L539 544"/>
    </g><path d="M112 512L664 406L712 436L326 503Z" fill="black"/>
  </svg>`);
  const halves = await Promise.all([0, 480].map(left => sharp(ink)
    .extract({ left, top: 0, width: 480, height: 720 }).webp({ quality: 10 }).toBuffer()));
  await openBook(page, { pair: halves });
  await expect(page.locator('.spread-sheet')).toHaveAttribute('dir', 'rtl');
});

test('コマ枠や余白の位置が同じでも中身がつながらない通常ページは別々に表示する', async ({ page }) => {
  const pair = await Promise.all([100, 370].map(x => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="720">
    <rect width="480" height="720" fill="white"/>
    <path fill="none" stroke="black" stroke-width="5" d="M0 35H480M0 208H480M0 403H480M0 611H480"/>
    <circle cx="${x}" cy="300" r="80" fill="black"/>
  </svg>`)).webp().toBuffer()));
  await openBook(page, { pair });
  await expect(page.locator('.page[data-index="2"] img')).toBeVisible();
  await expect(page.locator('.page[data-index="1"] img')).toBeVisible();
  await expect(page.locator('.spread-sheet')).toHaveCount(0);
});

test('同じ絵が隣り合っただけでは結合しない', async ({ page }) => {
  const [left] = await makePair();
  await openBook(page, { pair: [left, left] });
  await expect(page.locator('.page[data-index="2"] img')).toBeVisible();
  await expect(page.locator('.page[data-index="1"] img')).toBeVisible();
  await expect(page.locator('.spread-sheet')).toHaveCount(0);
  await page.keyboard.press('j');
  await expect(page.locator('#readerProgress')).toHaveText('3 / 6');
});

test('余白がある画像も同じ番号に付いた明示的な左右のファイル名で結合できる', async ({ page }) => {
  await openBook(page, { pair: [], names: ['008_R.webp', '008_L.webp'] });
  await expect(page.locator('.spread-sheet')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('#readerProgress')).toHaveText('2–3 / 6');
});
