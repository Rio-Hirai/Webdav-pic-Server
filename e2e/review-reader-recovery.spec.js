const assets = require('./helpers/review-assets');
const { test, expect } = require('@playwright/test');
const path = require('path');
const sharp = require('sharp');
const http = require('node:http');
const fs = require('node:fs');

const TOTAL = 480;

const listing = {
  path: 'reader-recovery', name: '復旧テスト', parent: '', dirs: [], readable: true,
  imageCount: TOTAL,
  images: Array.from({ length: TOTAL }, (_, i) => ({ name: `${i}.png`, url: `/reader-recovery/${i}.png` })),
};

async function mockReader(page, { axis, direction = 'rtl', fit = 'width', resume = 0, failures = 0, delayed = [] }) {
  const image = await sharp({
    create: { width: 160, height: 240, channels: 3, background: '#819baa' },
  }).png().toBuffer();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const requests = new Map();
  await page.route(/^https?:\/\//, async route => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) return route.fulfill({ path: path.join(__dirname, '..', assets[url.pathname]) });
    if (url.pathname === '/review/api/browse') return route.fulfill({ json: listing });
    const match = url.pathname.match(/^\/reader-recovery\/(\d+)\.png$/);
    if (!match) return route.fulfill({ status: 404, body: '' });
    const index = Number(match[1]);
    const attempt = (requests.get(index) || 0) + 1;
    requests.set(index, attempt);
    if (delayed.includes(index)) await gate;
    if (index === 0 && attempt <= failures) return route.fulfill({ status: 503, body: '' });
    return route.fulfill({ contentType: 'image/png', body: image });
  });
  await page.addInitScript(({ axis, direction, fit, resume }) => {
    localStorage.setItem('review.scrollAxis', axis);
    localStorage.setItem('review.pageFit', fit);
    localStorage.setItem('review.readingDirection', direction);
    if (localStorage.getItem('review.progress.reader-recovery') === null) {
      localStorage.setItem('review.progress.reader-recovery', String(resume));
    }
  }, { axis, direction, fit, resume });
  await page.goto('/review#mode=read&path=reader-recovery');
  return { requests, release };
}

async function visibleImage(page, index) {
  await expect.poll(() => page.locator(`.page[data-index="${index}"] img`).evaluateAll(imgs => {
    if (!imgs[0]?.complete || !imgs[0].naturalWidth) return false;
    const image = imgs[0].getBoundingClientRect();
    const stage = document.getElementById('readerStage').getBoundingClientRect();
    const barBottom = document.getElementById('readerBar').getBoundingClientRect().bottom;
    return image.top < innerHeight && image.bottom > barBottom &&
      image.left < stage.right && image.right > stage.left;
  })).toBe(true);
}

// ブラウザのスクロールバー操作と同じ、ページ途中への一度のスクロール。
async function scrollToPageOffset(page, axis, direction, index) {
  await page.evaluate(({ axis, direction, index }) => {
    const stage = document.getElementById('readerStage');
    const pages = document.getElementById('pages');
    const bounds = pages.getBoundingClientRect();
    if (axis === 'vertical') {
      const gap = parseFloat(getComputedStyle(pages).rowGap);
      const pageHeight = Math.round(pages.clientWidth * 1.5);
      window.scrollTo(0, bounds.top + window.scrollY + (pageHeight + gap) * index + 100);
    } else {
      const edge = direction === 'rtl' ? 'right' : 'left';
      const start = stage.scrollLeft + bounds[edge] - stage.getBoundingClientRect()[edge];
      stage.scrollLeft = start + (direction === 'rtl' ? -1 : 1) * (stage.clientWidth * index + 100);
    }
  }, { axis, direction, index });
}

test('縦読みで画像の到着と表示範囲の入れ替えが連続スクロールを止めない', async ({ page }) => {
  // 幅を奇数にして、予約時も読み込み後も高さが 586.5px のページを使う。
  await page.setViewportSize({ width: 391, height: 844 });
  await mockReader(page, { axis: 'vertical' });
  await visibleImage(page, 0);
  await page.evaluate(() => {
    const scrollTo = window.scrollTo.bind(window);
    window.readerScrollWrites = [];
    window.scrollTo = (...args) => {
      window.readerScrollWrites.push(window.scrollY);
      scrollTo(...args);
    };
    scrollTo({ top: 18000, behavior: 'smooth' });
  });
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(18000);
  await visibleImage(page, 30);
  await expect(page.locator('.page-spacer[data-pos="top"]')).toHaveCount(1);
  expect(await page.evaluate(() => window.readerScrollWrites)).toEqual([]);
});

for (const [axis, direction] of [['vertical', 'rtl'], ['horizontal', 'rtl'], ['horizontal', 'ltr']]) {
  test(`仮想範囲を越える一度のスクロールで対象ページを表示する (${axis}/${direction})`, async ({ page }) => {
    await mockReader(page, { axis, direction });
    await visibleImage(page, 0);
    for (const index of [380, 28, 479, 0]) {
      await scrollToPageOffset(page, axis, direction, index);
      await expect(page.locator('#readerProgress')).toHaveText(`${index + 1} / ${TOTAL}`);
      await visibleImage(page, index);
      const offset = await page.locator(`.page[data-index="${index}"]`).evaluate((figure, axis) => {
        const bounds = figure.getBoundingClientRect();
        if (axis === 'vertical') return -bounds.top;
        const stage = document.getElementById('readerStage');
        const stageBounds = stage.getBoundingClientRect();
        return getComputedStyle(stage).direction === 'rtl'
          ? bounds.right - stageBounds.right : stageBounds.left - bounds.left;
      }, axis);
      expect(Math.abs(offset - 100)).toBeLessThan(3);
      expect(await page.locator('.page').count()).toBeLessThanOrEqual(33);
    }
  });

  test(`再開直後に手動スクロールしても遅れて元へ戻らない (${axis}/${direction})`, async ({ page }) => {
    const fixture = await mockReader(page, { axis, direction, resume: 180, delayed: [179, 180, 181] });
    try {
      await expect(page.locator('#readerProgress')).toHaveText(`181 / ${TOTAL}`);
      await expect.poll(() => fixture.requests.has(180)).toBe(true);
      await expect(page.locator('.page[data-index="180"]')).toBeInViewport({ ratio: 0.4 });
      await page.mouse.move(180, 180);
      await page.mouse.wheel(0, 3 * (axis === 'vertical' ? 1400 : 1280));
      await expect.poll(async () => Number((await page.locator('#readerProgress').textContent()).split(' / ')[0])).toBeGreaterThan(182);
      const progress = await page.locator('#readerProgress').textContent();
      // 旧復帰タイマーの発火時刻を越え、さらに遅延画像が届いた後も確認する。
      await page.waitForTimeout(1250);
      await expect(page.locator('#readerProgress')).toHaveText(progress);
      fixture.release();
      await expect(page.locator('.page[data-index="180"] img')).toHaveCount(1);
      await expect(page.locator('#readerProgress')).toHaveText(progress);
    } finally {
      fixture.release();
    }
  });
}

test('画像の失敗を仮想化後も表示し、再試行が失敗した後も復旧できる', async ({ page }) => {
  const fixture = await mockReader(page, { axis: 'horizontal', failures: 2 });
  const first = page.locator('.page[data-index="0"]');
  const retry = first.getByRole('button', { name: /再試行/ });
  await expect(first.getByText('読み込み失敗')).toBeVisible();
  await page.keyboard.press('End');
  await expect(first).toHaveCount(0);
  await page.keyboard.press('Home');
  await expect(retry).toBeVisible();
  expect(fixture.requests.get(0)).toBe(1);
  // クリック時のフォーカスはブラウザで異なるため、キーボードで再試行する。
  await retry.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => fixture.requests.get(0)).toBe(2);
  await expect(retry).toBeEnabled();
  await expect(retry).toBeFocused();
  await page.keyboard.press('Enter');
  await visibleImage(page, 0);
  await expect(retry).toHaveCount(0);
  await expect(page.locator('#readerProgress')).toHaveText(`1 / ${TOTAL}`);
  expect(fixture.requests.get(0)).toBe(3);
});

test('スマホ幅の縦読み・縦幅合わせでも失敗ページを再試行できる', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockReader(page, { axis: 'vertical', fit: 'height', failures: 1 });
  const first = page.locator('.page[data-index="0"]');
  const retry = first.getByRole('button', { name: /再試行/ });
  await expect(first.getByText('読み込み失敗')).toBeInViewport();
  await expect(retry).toBeInViewport();
  await retry.click();
  await visibleImage(page, 0);
  await expect(page.locator('#readerProgress')).toHaveText(`1 / ${TOTAL}`);
});

for (const fit of ['width', 'height']) {
  test(`スマホ縦読みの短い最終ページを保存し、再開できる (${fit})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockReader(page, { axis: 'vertical', fit });
    await visibleImage(page, 0);
    await page.keyboard.press('End');
    await visibleImage(page, TOTAL - 1);
    const offset = () => page.locator(`.page[data-index="${TOTAL - 1}"]`).evaluate(el =>
      Math.abs(el.getBoundingClientRect().top));
    await expect.poll(offset).toBeLessThan(4);
    await expect(page.locator('#readerProgress')).toHaveText(`${TOTAL} / ${TOTAL}`);
    await expect.poll(() => page.evaluate(() => localStorage.getItem('review.progress.reader-recovery')))
      .toBe(String(TOTAL - 1));
    await page.reload();
    await visibleImage(page, TOTAL - 1);
    await expect(page.locator('#readerProgress')).toHaveText(`${TOTAL} / ${TOTAL}`);
  });
}

test('旧ページ6件の応答を待たずに移動先を表示し、戻ると再取得する', async ({ page }) => {
  // route.fulfill では実際の HTTP 接続枠を消費せず、WebKit の中断漏れを検出できない。
  const pending = new Set();
  const image = await sharp({ create: { width: 160, height: 240, channels: 3, background: '#819baa' } }).png().toBuffer();
  let hold = true;
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const asset = assets[pathname];
    if (asset) {
      const type = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
      res.setHeader('Content-Type', type[path.extname(asset)]);
      return res.end(fs.readFileSync(path.join(__dirname, '..', asset)));
    }
    if (pathname === '/review/api/browse') {
      return res.end(JSON.stringify(searchParams.get('path') ? listing : { path: '', dirs: [], images: [] }));
    }
    if (!pathname.endsWith('.png')) return res.writeHead(404).end();
    if (hold && /^\/reader-recovery\/[0-5]\.png$/.test(pathname)) {
      pending.add(res);
      res.on('close', () => pending.delete(res));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(image);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    await page.addInitScript(() => localStorage.setItem('review.scrollAxis', 'horizontal'));
    await page.goto(`http://127.0.0.1:${server.address().port}/review#mode=read&path=reader-recovery`);
    const fillConnections = async () => {
      await expect.poll(() => pending.size).toBe(2);
      for (let i = 1; i <= 4; i++) {
        await page.keyboard.press('j');
        await expect.poll(() => pending.size).toBe(i + 2);
      }
    };
    await fillConnections();
    await page.keyboard.press('End');
    await visibleImage(page, TOTAL - 1);
    await expect.poll(() => pending.size).toBe(0);
    await expect(page.locator('.page-load-error')).toHaveCount(0);
    hold = false;
    await page.keyboard.press('Home');
    await visibleImage(page, 0);
    hold = true;
    await page.reload();
    await fillConnections();
    await page.locator('#btnCloseReader').click();
    await expect(page.locator('#browseView')).toBeVisible();
    await expect.poll(() => pending.size).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
