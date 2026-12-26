const assets = require('./helpers/review-assets');
const { setReaderOption, togglePageFit } = require('./helpers/reader-settings');
const { test, expect } = require('@playwright/test');
const path = require('path');
const sharp = require('sharp');

// 実サーバー・実作品を変更せず、読み込み順と縦横比を制御する。
async function mockReader(page, { total = 120, axis = 'horizontal', fit = 'height', direction = 'rtl', delayed = [], portraitHeight = 2400 } = {}) {
  const portrait = await sharp({ create: { width: 1600, height: portraitHeight, channels: 3, background: '#819baa' } }).png().toBuffer();
  const landscape = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#aab981' } }).png().toBuffer();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = new Set(delayed);
  const requested = new Set();
  await page.route(/^https?:\/\//, async route => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) return route.fulfill({ path: path.join(__dirname, '..', assets[url.pathname]) });
    if (url.pathname === '/review/api/browse') return route.fulfill({ json: {
      path: 'fit-fixture', name: '合わせ方検証', parent: '', dirs: [], readable: true,
      imageCount: total, images: Array.from({ length: total }, (_, i) => ({ name: `${i}.png`, url: `/fit-fixture/${i}.png` })),
    } });
    const match = url.pathname.match(/^\/fit-fixture\/(\d+)\.png$/);
    if (match) {
      const index = Number(match[1]);
      requested.add(index);
      if (pending.has(index)) await gate;
      return route.fulfill({ contentType: 'image/png', body: index === 0 ? landscape : portrait });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await page.addInitScript(({ axis, fit, direction }) => {
    if (localStorage.getItem('review.scrollAxis') === null) localStorage.setItem('review.scrollAxis', axis);
    if (localStorage.getItem('review.pageFit') === null) localStorage.setItem('review.pageFit', fit);
    if (localStorage.getItem('review.readingDirection') === null) localStorage.setItem('review.readingDirection', direction);
  }, { axis, fit, direction });
  return { release, requested };
}

async function loaded(page, index) {
  await expect.poll(() => page.locator(`.page[data-index="${index}"] img`).evaluateAll(
    imgs => imgs.length === 1 && imgs[0].complete && imgs[0].naturalWidth > 0
  )).toBe(true);
}

async function rightOffset(page, index) {
  return page.locator(`.page[data-index="${index}"]`).evaluate(el => {
    const stage = document.getElementById('readerStage');
    const edge = getComputedStyle(stage).direction === 'rtl' ? 'right' : 'left';
    return el.getBoundingClientRect()[edge] - stage.getBoundingClientRect()[edge];
  });
}

test.use({ viewport: { width: 1280, height: 900 }, launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

for (const [axis, direction, name] of [
  ['vertical', 'rtl', '縦読み'],
  ['horizontal', 'rtl', '右開き'],
  ['horizontal', 'ltr', '左開き'],
]) {
  test(`ページバーで読み方向に沿って移動でき、メニューの開閉で作品が動かない（${name}）`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockReader(page, { axis, direction, fit: 'width' });
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    const image = page.locator('.page[data-index="40"] img');
    const bounds = await image.boundingBox();
    const seek = page.locator('#readerSeek');
    const slider = page.locator('#seekSlider');
    const prev = page.locator('#seekPrev');
    const next = page.locator('#seekNext');
    const progress = page.locator('#readerProgress');
    await expect(slider).toHaveValue('41');
    await expect(slider).toHaveAttribute('aria-orientation', axis);
    await expect(seek).toHaveAttribute('dir', axis === 'vertical' ? 'ltr' : direction);
    await page.mouse.click(190, 320);
    await expect(seek).toBeHidden();
    expect(await image.boundingBox()).toEqual(bounds);
    await page.mouse.click(190, 320);
    await expect(seek).toBeVisible();
    expect(await image.boundingBox()).toEqual(bounds);
    await next.click();
    await expect(progress).toHaveText('42 / 120');
    await prev.click();
    await expect(slider).toHaveValue('41');
    const box = await slider.boundingBox();
    const vertical = axis === 'vertical';
    expect(box.height > box.width).toBe(vertical);
    const start = vertical ? [box.x + box.width / 2, box.y + 2] :
      [direction === 'rtl' ? box.x + box.width - 2 : box.x + 2, box.y + box.height / 2];
    const end = vertical ? [box.x + box.width / 2, box.y + box.height - 2] :
      [direction === 'rtl' ? box.x + 2 : box.x + box.width - 2, box.y + box.height / 2];
    async function checkVerticalJump(index) {
      if (!vertical) return;
      await expect(page.locator('#readerBar')).toBeHidden();
      await expect(seek).toBeHidden();
      await loaded(page, index);
      const target = page.locator(`.page[data-index="${index}"] img`);
      await expect.poll(async () => Math.abs((await target.boundingBox()).y)).toBeLessThan(3);
      await page.mouse.click(190, 180);
      await expect(seek).toBeVisible();
    }
    await page.mouse.click(...start);
    await expect(progress).toHaveText('1 / 120');
    await checkVerticalJump(0);
    await expect(prev).toBeDisabled();
    await page.mouse.down();
    await page.mouse.move(...end, { steps: 4 });
    await page.mouse.move(...start, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator('#seekPreview')).toBeHidden();
    await expect(progress).toHaveText('1 / 120');
    await page.mouse.down();
    await page.mouse.move(...end, { steps: 6 });
    await expect(page.locator('#seekPreview')).toHaveText('120 / 120');
    await expect(progress).toHaveText('1 / 120');
    await page.mouse.up();
    await expect(page.locator('#seekPreview')).toBeHidden();
    await expect(progress).toHaveText('120 / 120');
    await checkVerticalJump(119);
    await expect(next).toBeDisabled();
    await loaded(page, 119);
    await prev.click();
    await expect(slider).toHaveValue('119');
    await slider.press(vertical ? 'ArrowDown' : direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
    await expect(slider).toHaveValue('120');
  });
}

test('ページバーは読書中の開き方向・縦横・ページ送りの変更に追従する', async ({ page }) => {
  await mockReader(page);
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  const slider = page.locator('#seekSlider');
  await setReaderOption(page, 'readerHorizontalMode', 'paged');
  await expect(slider).toHaveCSS('direction', 'rtl');
  await setReaderOption(page, 'readerDirection', 'ltr');
  await expect(slider).toHaveCSS('direction', 'ltr');
  await page.locator('#seekNext').click();
  await expect(slider).toHaveValue('42');
  await setReaderOption(page, 'readerScrollAxis', 'vertical');
  await expect(slider).toHaveAttribute('aria-orientation', 'vertical');
  await expect(slider).toHaveValue('42');
  await page.keyboard.press('k');
  await expect(slider).toHaveValue('41');
});

test('画質は現在ページ付近だけを更新し、古い応答を捨て、再読込後も選択を保つ', async ({ page }) => {
  await mockReader(page, { axis: 'vertical', fit: 'width' });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const queries = [];
  await page.route('**/fit-fixture/*.png*', async route => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get('template');
    queries.push([url.pathname, q]);
    if (q === 'smallest') await gate;
    return route.fallback();
  });
  const slot = page.locator('.page[data-index="40"] .page-slot');
  const img = slot.locator('img');
  const select = page.locator('#readerQuality');
  try {
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    expect(queries.every(([, q]) => q === null)).toBe(true);
    await page.evaluate(() => window.scrollBy(0, 125));
    await page.locator('#btnReaderSettings').click();
    const before = await img.getAttribute('src');
    const bounds = await img.boundingBox();
    await expect(select.locator('option')).toHaveText(['サーバー設定', '最小', '軽量', '標準', '高画質', '最高画質']);
    await select.selectOption('smallest');
    await expect(page.locator('#readerQualityHint')).toContainText('640 px');
    await expect(page.locator('#qualityStatus')).toContainText('変更しています');
    await expect.poll(() => queries.some(([file, q]) => file.endsWith('/40.png') && q === 'smallest')).toBe(true);
    await expect(img).toHaveAttribute('src', before);
    await select.selectOption('hq');
    await expect(page.locator('#readerQualityHint')).toContainText('2400 px');
    await expect(slot).toHaveAttribute('data-quality', 'hq');
    await expect(img).not.toHaveAttribute('src', before);
    release();
    await expect(page.locator('#qualityStatus')).toBeEmpty();
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    expect(await img.boundingBox()).toEqual(bounds);
    const changed = queries.filter(([, q]) => q === 'hq').map(([name]) => name);
    expect(changed).toContain('/fit-fixture/40.png');
    expect(changed.length).toBeLessThan(8);
    await page.locator('#btnCloseReaderSettings').click();
    await page.keyboard.press('End');
    await expect(page.locator('.page[data-index="119"] .page-slot')).toHaveAttribute('data-quality', 'hq');
    queries.length = 0;
    await page.reload();
    await loaded(page, 119);
    await expect(select).toHaveValue('hq');
    expect(queries).toContainEqual(['/fit-fixture/119.png', 'hq']);
    await page.locator('#btnReaderSettings').click();
    await select.selectOption('');
    await expect(page.locator('.page[data-index="119"] .page-slot')).toHaveAttribute('data-quality', '');
    expect(queries).toContainEqual(['/fit-fixture/119.png', null]);
  } finally { release(); }
});

test('画質の再変換に失敗しても元の画像と位置を保ち、同じ画質で再試行できる', async ({ page }) => {
  await mockReader(page, { axis: 'horizontal' });
  let failed = false;
  await page.route('**/fit-fixture/40.png*', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('template') === 'large' && !failed) {
      failed = true;
      return route.fulfill({ status: 503, body: '' });
    }
    return route.fallback();
  });
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  const slot = page.locator('.page[data-index="40"] .page-slot');
  const img = slot.locator('img');
  const before = await img.getAttribute('src');
  const bounds = await img.boundingBox();
  await page.locator('#btnReaderSettings').click();
  await page.locator('#readerQuality').selectOption('large');
  await expect(page.locator('#qualityStatus')).toContainText('再試行');
  await page.locator('#btnCloseReaderSettings').click();
  await expect(slot.locator('.page-load-error')).toContainText('前の画像');
  await expect(img).toHaveAttribute('src', before);
  expect(await img.boundingBox()).toEqual(bounds);
  await slot.locator('button').click();
  await expect(slot).toHaveAttribute('data-quality', 'large');
  await expect(img).not.toHaveAttribute('src', before);
  await expect(slot.locator('.page-load-error')).toHaveCount(0);
  await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
  expect(await img.boundingBox()).toEqual(bounds);
});

for (const direction of ['rtl', 'ltr']) {
test(`横読み縦幅合わせは未読幅を予約し、先行画像の到着後も現在ページを保つ (${direction})`, async ({ page }) => {
  const fixture = await mockReader(page, { direction, delayed: [0, 1, 2] });
  try {
    await page.goto('/review#mode=read&path=fit-fixture&i=0');
    await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
    await expect.poll(() => page.locator('.page').evaluateAll(pages =>
      pages.length > 0 && pages.every(p => p.getBoundingClientRect().width > 100)
    )).toBe(true);
    // 遅延させる画像は、画面付近にある間にリクエストが始まるまで待つ。
    await expect.poll(() => fixture.requested.has(0)).toBe(true);
    for (let index = 1; index <= 4; index++) {
      await page.keyboard.press('j');
      if (index < 3) await expect.poll(() => fixture.requested.has(index)).toBe(true);
    }
    await loaded(page, 4);
    await expect(page.locator('#readerProgress')).toHaveText('5 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 4))).toBeLessThan(3);
    await page.evaluate(() => {
      window.fitAnchorImage = document.querySelector('.page[data-index="4"] img');
    });
    fixture.release();
    await loaded(page, 0);
    await loaded(page, 1);
    await loaded(page, 2);
    await expect.poll(async () => Math.abs(await rightOffset(page, 4))).toBeLessThan(3);
    await expect(page.locator('#readerProgress')).toHaveText('5 / 120');
    expect(await page.evaluate(() => window.fitAnchorImage === document.querySelector('.page[data-index="4"] img'))).toBe(true);
    await page.keyboard.press('j');
    await loaded(page, 5);
    await expect(page.locator('#readerProgress')).toHaveText('6 / 120');
  } finally {
    fixture.release();
  }
});
}

test('横読み縦幅合わせで仮想化境界を往復してもページを飛ばさない', async ({ page }) => {
  await mockReader(page);
  await page.goto('/review#mode=read&path=fit-fixture&i=16');
  await loaded(page, 16);
  await expect(page.locator('#readerProgress')).toHaveText('17 / 120');
  const indices = [
    ...Array.from({ length: 25 }, (_, i) => i + 17),
    ...Array.from({ length: 26 }, (_, i) => 40 - i),
  ];
  let previous = 16;
  for (const index of indices) {
    await page.keyboard.press(index > previous ? 'j' : 'k');
    await loaded(page, index);
    await expect(page.locator('#readerProgress')).toHaveText(`${index + 1} / 120`);
    await expect.poll(async () => Math.abs(await rightOffset(page, index))).toBeLessThan(3);
    previous = index;
  }
  expect(await page.locator('.page').count()).toBeLessThanOrEqual(33);
});

test('横幅から縦幅へ切り替えた未読ページにも幅を予約する', async ({ page }) => {
  const fixture = await mockReader(page, { fit: 'width', delayed: [0, 1, 2] });
  try {
    await page.goto('/review#mode=read&path=fit-fixture&i=0');
    await togglePageFit(page);
    await expect(page.locator('body')).toHaveClass(/is-reader-fit-height/);
    await expect.poll(() => page.locator('.page').evaluateAll(pages =>
      pages.length > 0 && pages.every(p => p.getBoundingClientRect().width > 100)
    )).toBe(true);
    fixture.release();
    await loaded(page, 0);
    await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 0))).toBeLessThan(3);
  } finally { fixture.release(); }
});

for (const total of [1, 10, 120]) {
  test(`横読み縦幅合わせの末尾を右端に揃え、最後まで進捗を保存する (${total}枚)`, async ({ page }) => {
    await mockReader(page, { total });
    await page.goto('/review#mode=read&path=fit-fixture');
    await loaded(page, 0);
    await page.keyboard.press('End');
    await loaded(page, total - 1);
    await expect(page.locator('#readerProgress')).toHaveText(`${total} / ${total}`);
    await expect.poll(async () => Math.abs(await rightOffset(page, total - 1))).toBeLessThan(3);
    await page.keyboard.press('k');
    await expect(page.locator('#readerProgress')).toHaveText(`${Math.max(1, total - 1)} / ${total}`);
    await page.keyboard.press('j');
    await expect(page.locator('#readerProgress')).toHaveText(`${total} / ${total}`);
    await expect.poll(async () => Math.abs(await rightOffset(page, total - 1))).toBeLessThan(3);
    // 最後のページで合わせ方を往復しても、必要な末尾幅を更新する。
    await togglePageFit(page);
    await expect(page.locator('body')).not.toHaveClass(/is-reader-fit-height/);
    await expect(page.locator('#readerProgress')).toHaveText(`${total} / ${total}`);
    await togglePageFit(page);
    await expect(page.locator('body')).toHaveClass(/is-reader-fit-height/);
    await expect.poll(async () => Math.abs(await rightOffset(page, total - 1))).toBeLessThan(3);
    await page.reload();
    await loaded(page, total - 1);
    await expect(page.locator('#readerProgress')).toHaveText(`${total} / ${total}`);
  });
}

for (const axis of ['vertical', 'horizontal']) {
  test(`縦幅合わせは画面サイズ変更に追従して現在画像を保持する (${axis})`, async ({ page }) => {
    await mockReader(page, { axis });
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    await page.evaluate(() => { window.fitResizeImage = document.querySelector('.page[data-index="40"] img'); });
    for (const viewport of [
      { width: 1280, height: 600 },
      { width: 844, height: 390 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(viewport);
      await expect.poll(() => page.evaluate(() => {
        const img = document.querySelector('.page[data-index="40"] img');
        return img.getBoundingClientRect().height - innerHeight;
      })).toBeLessThanOrEqual(2);
      await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
      await expect.poll(() => page.evaluate(axis => {
        const figure = document.querySelector('.page[data-index="40"]');
        const stage = document.getElementById('readerStage');
        return Math.abs(axis === 'horizontal'
          ? figure.getBoundingClientRect().right - stage.getBoundingClientRect().right
          : figure.getBoundingClientRect().top);
      }, axis)).toBeLessThan(3);
      expect(await page.evaluate(() => window.fitResizeImage === document.querySelector('.page[data-index="40"] img'))).toBe(true);
    }
    if (axis === 'horizontal') {
      await page.keyboard.press('End');
      await loaded(page, 119);
      await page.setViewportSize({ width: 1280, height: 600 });
      await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
      await expect.poll(async () => Math.abs(await rightOffset(page, 119))).toBeLessThan(3);
    }
  });
}

for (const direction of ['rtl', 'ltr']) {
  test(`横読みの操作を切り替えても現在ページと元の合わせ方を保つ (${direction})`, async ({ page }, testInfo) => {
    await mockReader(page, { direction, fit: 'height' });
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    const progress = page.locator('#readerProgress');
    const mode = value => page.locator(`input[name="readerHorizontalMode"][value="${value}"]`);
    const checkPage = async index => {
      await expect(progress).toHaveText(`${index + 1} / 120`);
      await expect(page.locator(`.page[data-index="${index}"]`)).toBeInViewport({ ratio: 0.99 });
      await expect(page.locator(`.page[data-index="${index}"] img`)).toBeInViewport({ ratio: 0.99 });
      await expect.poll(() => page.locator(`.page[data-index="${index}"]`).evaluate(el =>
        Math.abs(el.getBoundingClientRect().width - document.getElementById('readerStage').clientWidth)
      )).toBeLessThan(1);
    };
    await page.locator('#btnReaderSettings').click();
    await expect(mode('scroll')).toBeChecked();
    await mode('paged').check();
    await expect(page.locator('#readerPageFitGroup')).toBeHidden();
    await page.locator('#btnCloseReaderSettings').click();
    await checkPage(40);
    await page.mouse.click(direction === 'rtl' ? 50 : 1230, 440);
    await checkPage(41);
    await page.mouse.wheel(0, 100);
    await page.mouse.wheel(0, 100);
    await checkPage(42);
    await page.keyboard.press(direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft');
    await checkPage(41);
    await page.keyboard.press('End');
    await page.keyboard.press('j');
    await checkPage(119);
    await page.setViewportSize({ width: 844, height: 390 });
    await checkPage(119);
    await page.keyboard.press('Home');
    await checkPage(0);
    await page.setViewportSize({ width: 320, height: 640 });
    await checkPage(0);
    await jumpToPage(page, 69);
    await checkPage(68);
    await page.reload();
    await checkPage(68);
    await page.locator('#btnReaderSettings').click();
    await expect(mode('paged')).toBeChecked();
    await page.screenshot({ path: testInfo.outputPath('paged-settings.png') });
    await page.locator('input[name="readerScrollAxis"][value="vertical"]').check();
    await expect(mode('paged')).toBeHidden();
    await expect(page.locator('input[name="readerPageFit"][value="height"]')).toBeChecked();
    await page.locator('input[name="readerScrollAxis"][value="horizontal"]').check();
    await expect(mode('paged')).toBeChecked();
    await mode('scroll').check();
    await page.locator('#btnCloseReaderSettings').click();
    await expect(page.locator('#readerStage')).toHaveCSS('overflow-x', 'auto');
    await expect(page.locator('body')).toHaveClass(/is-reader-fit-height/);
    await expect(progress).toHaveText('69 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 68))).toBeLessThan(3);
  });
}

test('表示設定モーダルに設定を集約し、スマホ幅でも保存とキーボード操作ができる', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockReader(page, { axis: 'vertical', fit: 'width' });
  await page.goto('/review#mode=read&path=fit-fixture&i=0');
  await loaded(page, 0);
  const dialog = page.locator('#readerSettingsDialog');
  await page.locator('#btnReaderSettings').click();
  await expect(dialog).toBeVisible();
  await expect(page.locator('input[name="readerScrollAxis"][value="vertical"]')).toBeChecked();
  await expect(page.locator('input[name="readerPageFit"][value="width"]')).toBeChecked();
  await expect(page.locator('input[name="readerDirection"][value="rtl"]')).toBeChecked();
  await expect(page.locator('input[name="readerDirection"][value="ltr"]')).toBeDisabled();
  await page.keyboard.press('j');
  await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
  await page.locator('input[name="readerScrollAxis"][value="horizontal"]').check();
  await page.locator('input[name="readerPageFit"][value="height"]').check();
  await page.locator('input[name="readerDirection"][value="ltr"]').check();
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('#readerView')).toBeVisible();
  await expect(page.locator('#btnReaderSettings')).toBeFocused();
  await page.reload();
  await loaded(page, 0);
  await page.locator('#btnReaderSettings').click();
  for (const [name, value] of [['readerScrollAxis', 'horizontal'], ['readerPageFit', 'height'], ['readerDirection', 'ltr']]) {
    await expect(page.locator(`input[name="${name}"][value="${value}"]`)).toBeChecked();
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const bounds = await dialog.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(320);
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    // Chromiumのnative dialogは周回時にブラウザUIへ移ることがある。
    // 背後のreaderボタンやリンクにフォーカスが漏れないことを確認する。
    expect(await dialog.evaluate(el =>
      document.activeElement === document.body || el.contains(document.activeElement)
    )).toBe(true);
  }
  await page.screenshot({ path: testInfo.outputPath('reader-mode-mobile.png') });
  await page.setViewportSize({ width: 640, height: 320 });
  await page.locator('#btnCloseReaderSettings').click();
  await expect(dialog).not.toBeVisible();
});

for (const fit of ['width', 'height']) {
for (const direction of ['rtl', 'ltr']) {
  test(`スマホ横向きでも横読みの画像が連続する (${direction}, ${fit})`, async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await mockReader(page, { fit, direction });
    await page.goto('/review#mode=read&path=fit-fixture&i=0');
    await loaded(page, 0);
    await loaded(page, 1);
    const gap = await page.evaluate(direction => {
      const first = document.querySelector('.page[data-index="0"] img').getBoundingClientRect();
      const second = document.querySelector('.page[data-index="1"] img').getBoundingClientRect();
      return direction === 'rtl' ? first.left - second.right : second.left - first.right;
    }, direction);
    expect(Math.abs(gap)).toBeLessThan(2);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
    if (fit === 'width') {
      await expect.poll(() => page.locator('.page[data-index="0"]').evaluate(el =>
        Math.abs(el.getBoundingClientRect().width - document.getElementById('readerStage').clientWidth)
      )).toBeLessThan(2);
    }
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
    await expect.poll(() => page.evaluate(direction => {
      const first = document.querySelector('.page[data-index="0"] img').getBoundingClientRect();
      const second = document.querySelector('.page[data-index="1"] img').getBoundingClientRect();
      return Math.abs(direction === 'rtl' ? first.left - second.right : second.left - first.right);
    }, direction)).toBeLessThan(2);
    await page.keyboard.press('j');
    await expect(page.locator('#readerProgress')).toHaveText('2 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 1))).toBeLessThan(3);
  });

  test(`開き方向に従って前後移動・仮想化・末尾・リサイズを維持する (${direction}, ${fit})`, async ({ page }) => {
    await mockReader(page, { direction, fit });
    await page.goto('/review#mode=read&path=fit-fixture&i=16');
    await loaded(page, 16);
    expect(await page.locator('#readerStage').evaluate(el => getComputedStyle(el).direction)).toBe(direction);
    expect(await page.locator('.page[data-index="16"]').evaluate(el =>
      el.getBoundingClientRect().left < el.nextElementSibling.getBoundingClientRect().left
    )).toBe(direction === 'ltr');
    for (const [key, indices] of [
      [direction === 'ltr' ? 'ArrowRight' : 'ArrowLeft', Array.from({ length: 25 }, (_, i) => i + 17)],
      [direction === 'ltr' ? 'ArrowLeft' : 'ArrowRight', Array.from({ length: 26 }, (_, i) => 40 - i)],
    ]) {
      for (const index of indices) {
        await page.keyboard.press(key);
        await loaded(page, index);
        await expect(page.locator('#readerProgress')).toHaveText(`${index + 1} / 120`);
        await expect.poll(async () => Math.abs(await rightOffset(page, index))).toBeLessThan(3);
      }
    }
    expect(await page.locator('.page').count()).toBeLessThanOrEqual(33);
    await page.keyboard.press('End');
    await loaded(page, 119);
    await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 119))).toBeLessThan(3);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(async () => Math.abs(await rightOffset(page, 119))).toBeLessThan(3);
    await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
    await page.keyboard.press('Home');
    await loaded(page, 0);
    await expect(page.locator('#readerProgress')).toHaveText('1 / 120');
    // 実スクロールイベントによる進捗更新も両方の開き方向で成立する。
    await page.locator('#readerStage').hover();
    const distance = await page.locator('.page[data-index="0"]').evaluate(el => el.getBoundingClientRect().width);
    await page.mouse.wheel(0, distance + 10);
    await expect(page.locator('#readerProgress')).toHaveText('2 / 120');
  });
}
}

test('途中で開き方向を変更しても画像と現在ページを保持し、縦読みを経ても選択が残る', async ({ page }) => {
  await mockReader(page);
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  await page.evaluate(() => { window.directionImage = document.querySelector('.page[data-index="40"] img'); });
  for (const direction of ['ltr', 'rtl', 'ltr']) {
    await setReaderOption(page, 'readerDirection', direction);
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    await expect.poll(async () => Math.abs(await rightOffset(page, 40))).toBeLessThan(3);
    expect(await page.evaluate(() => window.directionImage === document.querySelector('.page[data-index="40"] img'))).toBe(true);
  }
  await setReaderOption(page, 'readerScrollAxis', 'vertical');
  await page.locator('#btnReaderSettings').click();
  await expect(page.locator('input[name="readerDirection"][value="ltr"]')).toBeChecked();
  await expect(page.locator('input[name="readerDirection"][value="ltr"]')).toBeDisabled();
  // 開き直すと WebKit で Playwright が固定バーを中央へスクロールすることがある。
  // 同じダイアログで縦読みの現在ページを確認してから横読みへ戻す。
  await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
  await page.locator('input[name="readerScrollAxis"][value="horizontal"]').check();
  await page.locator('#btnCloseReaderSettings').click();
  expect(await page.locator('#readerStage').evaluate(el => getComputedStyle(el).direction)).toBe('ltr');
  await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
  await page.reload();
  await loaded(page, 40);
  expect(await page.locator('#readerStage').evaluate(el => getComputedStyle(el).direction)).toBe('ltr');
  await expect.poll(async () => Math.abs(await rightOffset(page, 40))).toBeLessThan(3);
});

test('開き方向の保存値が不正なら従来の右開きで表示する', async ({ page }) => {
  await mockReader(page, { direction: 'invalid' });
  await page.goto('/review#mode=read&path=fit-fixture&i=1');
  await loaded(page, 1);
  expect(await page.locator('#readerStage').evaluate(el => getComputedStyle(el).direction)).toBe('rtl');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#readerProgress')).toHaveText('3 / 120');
});

test('表示設定を開いている間は背景の読書位置を動かさない', async ({ page }) => {
  await mockReader(page, { axis: 'vertical' });
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  await page.locator('#btnReaderSettings').click();
  const before = await page.evaluate(() => window.scrollY);
  await page.mouse.move(2, 2);
  await page.mouse.wheel(0, 500);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.scrollY)).toBe(before);
  await expect(page.locator('#readerSettingsDialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
});

test.describe('PCのスクロールバーがある縦読み', () => {
  for (const fit of ['width', 'height']) {
    test(`横読みから切り替えた後もホイールで連続して読める (${fit})`, async ({ page }) => {
      await mockReader(page, { fit });
      await page.addInitScript(() => {
        window.resizeProbe = [];
        visualViewport.addEventListener('resize', () => {
          window.resizeProbe.push([visualViewport.width, visualViewport.height, scrollY]);
          if (window.resizeProbe.length > 30) window.resizeProbe.shift();
        });
      });
      await page.goto('/review#mode=read&path=fit-fixture&i=40');
      await loaded(page, 40);
      await setReaderOption(page, 'readerScrollAxis', 'vertical');
      await page.mouse.move(300, 300);
      for (let i = 0; i < 10; i++) {
        const before = await page.evaluate(() => scrollY);
        await page.mouse.wheel(0, 300);
        await expect.poll(() => page.evaluate(() => scrollY), {
          message: `wheel ${i}: ${JSON.stringify(await page.evaluate(() => window.resizeProbe))}`,
        }).toBeGreaterThan(before + 250);
      }
    });
  }
});

test('縦読み切替前の遅延した位置復帰が手動スクロールを巻き戻さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await mockReader(page, { delayed: [39, 40, 41] });
  try {
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    await setReaderOption(page, 'readerScrollAxis', 'vertical');
    const offset = () => page.locator('.page[data-index="40"]').evaluate(el =>
      el.getBoundingClientRect().top
    );
    await page.mouse.move(200, 300);
    await page.mouse.wheel(0, 150);
    await expect.poll(offset).toBeLessThan(-140);
    const before = await offset();
    fixture.release();
    for (const index of [39, 40, 41]) await loaded(page, index);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(await offset() - before)).toBeLessThan(3);
  } finally { fixture.release(); }
});

for (const fit of ['width', 'height']) {
  test(`スマホのアドレスバー伸縮で縦読みの途中位置を戻さない (${fit})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockReader(page, { fit, portraitHeight: 4800 });
    await page.goto('/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    await setReaderOption(page, 'readerScrollAxis', 'vertical');
    await page.mouse.move(200, 300);
    await page.evaluate(() => { window.mobileScrollImage = document.querySelector('.page[data-index="40"] img'); });
    const offset = () => page.locator('.page[data-index="40"]').evaluate(el =>
      el.getBoundingClientRect().top
    );
    for (const height of [900, 844, 880, 844]) {
      const previous = await offset();
      await page.mouse.wheel(0, 50);
      await expect.poll(offset).toBeLessThan(previous - 40);
      const before = await offset();
      await page.setViewportSize({ width: 390, height });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await expect.poll(async () => Math.abs(await offset() - before)).toBeLessThan(3);
      await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    }
    const before = await offset();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('resize'));
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(await offset() - before)).toBeLessThan(3);
    // visualViewportだけが変わるブラウザも、レイアウトviewportのresizeと同様に扱う。
    await page.evaluate(() => {
      Object.defineProperty(visualViewport, 'height', { configurable: true, value: visualViewport.height - 40 });
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(await offset() - before)).toBeLessThan(3);
    await page.evaluate(() => {
      delete visualViewport.height;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(Math.abs(await offset() - before)).toBeLessThan(3);
    expect(await page.evaluate(() => window.mobileScrollImage === document.querySelector('.page[data-index="40"] img'))).toBe(true);
  });
}

async function jumpToPage(page, number) {
  await page.locator('#readerProgress').click();
  // 各レイアウトの移動経路を検証。実ポインター操作は別テストで確認する。
  await page.locator('#readerPageSlider').evaluate((slider, value) => {
    slider.value = String(value);
    slider.dispatchEvent(new Event('input', { bubbles: true }));
  }, number);
  await page.locator('#readerPageJumpForm button[type="submit"]').click();
  await expect(page.locator('#readerPageJumpDialog')).not.toBeVisible();
}

for (const axis of ['vertical', 'horizontal']) {
  for (const fit of ['width', 'height']) {
    for (const direction of axis === 'horizontal' ? ['rtl', 'ltr'] : ['rtl']) {
      test(`ページ番号から遠いページ・先頭・末尾へ移動して保存する (${axis}, ${fit}, ${direction})`, async ({ page }) => {
        await mockReader(page, { axis, fit, direction });
        await page.goto('/review#mode=read&path=fit-fixture');
        await loaded(page, 0);
        for (const number of [98, 1, 120]) {
          await jumpToPage(page, number);
          await loaded(page, number - 1);
          await expect(page.locator('#readerProgress')).toHaveText(`${number} / 120`);
          await expect(page.locator(`.page[data-index="${number - 1}"] img`)).toBeVisible();
          expect(await page.locator('.page').count()).toBeLessThanOrEqual(33);
          if (axis === 'horizontal') {
            await expect.poll(async () => Math.abs(await rightOffset(page, number - 1))).toBeLessThan(3);
          }
        }
        await page.reload();
        await loaded(page, 119);
        await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
      });
    }
  }
}

test('ページ移動は不正な番号を拒否し、入力中はページ送りをしない', async ({ page }) => {
  await mockReader(page);
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  await page.locator('#readerProgress').click();
  const input = page.locator('#readerPageNumber');
  const dialog = page.locator('#readerPageJumpDialog');
  await expect(page.locator('#readerPageSlider')).toBeFocused();
  await expect(input).not.toBeVisible();
  await page.locator('#readerPageDirectEntry summary').click();
  await expect(input).toHaveValue('41');
  for (const value of ['', '0', '121', '2.5']) {
    await input.fill(value);
    await page.locator('#readerPageJumpForm button[type="submit"]').click();
    await expect(dialog).toBeVisible();
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
  }
  await page.locator('#readerPageDirectEntry summary').click();
  await expect(input).toHaveValue('41');
  await page.locator('#readerPageJumpForm button[type="submit"]').click();
  await expect(dialog).not.toBeVisible();
  await page.locator('#readerProgress').click();
  await page.locator('#readerPageDirectEntry summary').click();
  await input.fill('7');
  await page.keyboard.press('ArrowUp');
  await expect(input).toHaveValue('8');
  await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
  await page.keyboard.press('Enter');
  await expect(dialog).not.toBeVisible();
  await loaded(page, 7);
  await expect(page.locator('#readerProgress')).toHaveText('8 / 120');
  await expect(page.locator('#readerProgress')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
  await expect(input).not.toBeVisible();
  await expect(page.locator('#readerPageSlider')).toBeFocused();
  await expect(input).toHaveValue('8');
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect(page.locator('#readerView')).toBeVisible();
  await expect(page.locator('#readerProgress')).toHaveText('8 / 120');
});

for (const direction of ['rtl', 'ltr']) {
test(`タップとスライダーで開き方向に沿ってページを選び、1ページずつ調整できる (${direction})`, async ({ browser }, testInfo) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await mockReader(page, { direction });
    await page.goto('http://127.0.0.1:8080/review#mode=read&path=fit-fixture&i=40');
    await loaded(page, 40);
    await page.locator('#readerProgress').tap();
    const slider = page.locator('#readerPageSlider');
    await expect(slider).toBeFocused();
    await expect(page.locator('#readerPageNumber')).not.toBeVisible();
    const box = await slider.boundingBox();
    const tapAt = x => slider.tap({ position: { x: direction === 'rtl' ? box.width - x : x, y: box.height / 2 } });
    await tapAt(box.width * 0.7);
    const selected = Number(await slider.inputValue());
    expect(selected).toBeGreaterThan(60);
    expect(selected).toBeLessThan(100);
    await expect(page.locator('#readerProgress')).toHaveText('41 / 120');
    await page.locator('#btnReaderPageForward').tap();
    await expect(slider).toHaveValue(String(selected + 1));
    await page.locator('#btnReaderPageBack').tap();
    await expect(slider).toHaveValue(String(selected));
    await page.screenshot({ path: testInfo.outputPath('page-slider-mobile.png') });
    await tapAt(1);
    await expect(slider).toHaveValue('1');
    await expect(page.locator('#btnReaderPageBack')).toBeDisabled();
    await tapAt(box.width - 1);
    await expect(slider).toHaveValue('120');
    await expect(page.locator('#btnReaderPageForward')).toBeDisabled();
    await page.locator('#readerPageJumpForm button[type="submit"]').tap();
    await loaded(page, 119);
    await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
  } finally { await context.close(); }
});
}

test('スマホ幅のページ移動モーダルを操作でき、閉じたらスクロールを再開できる', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await mockReader(page, { axis: 'vertical' });
  await page.goto('/review#mode=read&path=fit-fixture&i=40');
  await loaded(page, 40);
  await page.locator('#readerProgress').click();
  const dialog = page.locator('#readerPageJumpDialog');
  const box = await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('page-jump-mobile.png') });
  const before = await page.evaluate(() => scrollY);
  await page.mouse.move(2, 2);
  await page.mouse.wheel(0, 300);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => scrollY)).toBe(before);
  await page.locator('#btnCloseReaderPageJump').click();
  await expect(dialog).not.toBeVisible();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const afterClose = await page.evaluate(() => scrollY);
  await page.mouse.move(160, 300);
  await page.mouse.wheel(0, 100);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(afterClose + 90);
  await jumpToPage(page, 120);
  await loaded(page, 119);
  await expect(page.locator('#readerProgress')).toHaveText('120 / 120');
});
