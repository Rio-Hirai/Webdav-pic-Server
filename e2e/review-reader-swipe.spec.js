const assets = require('./helpers/review-assets');
const { test, expect } = require("@playwright/test");
const path = require("path");

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function mockReview(page, axis = "vertical") {
  const dirs = Array.from({ length: 35 }, (_, i) => ({
    name: `作品 ${i}`, path: `library/${i}`, readable: true,
  }));
  await page.route(/^https?:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) {
      return route.fulfill({ path: path.join(__dirname, "..", assets[url.pathname]) });
    }
    if (url.pathname === "/review/api/browse") {
      const work = url.searchParams.get("path") === "library/20";
      return route.fulfill({ json: work
        ? {
            path: "library/20", name: "作品 20", parent: "library", dirs: [], readable: true,
            images: Array.from({ length: 4 }, (_, i) => ({
              name: `${i}.svg`, url: `/swipe-fixture/${i}.svg`,
            })),
          }
        : { path: "library", name: "一覧", parent: "", dirs, images: [] },
      });
    }
    if (url.pathname.startsWith("/swipe-fixture/")) {
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="500"><rect width="100%" height="100%" fill="#819baa"/></svg>',
      });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  await page.addInitScript((value) => localStorage.setItem("review.scrollAxis", value), axis);
}

// 実際のタッチ入力で、ブラウザー標準のスクロールとの競合も検証する。
async function touchDrag(page, x = 150, y = 260) {
  const session = await page.context().newCDPSession(page);
  const point = (dx, dy) => ({ id: 1, x: x + dx, y: y + dy });
  const send = (type, touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  return {
    start: () => send("touchStart", [point(0, 0)]),
    move: async (dx, dy) => {
      for (let i = 1; i <= 5; i++) {
        await send("touchMove", [point(Math.round(dx * i / 5), Math.round(dy * i / 5))]);
      }
    },
    secondFinger: (dy) => send("touchStart", [point(0, dy), { id: 2, x: x + 70, y: y + dy }]),
    end: () => send("touchEnd", []),
    cancel: () => send("touchCancel", []),
  };
}

for (const axis of ["vertical", "horizontal"]) {
  test(`一覧へ戻るボタンはスマホの縦横で右上、PC幅で左上に表示する (${axis})`, async ({ page }) => {
    await mockReview(page, axis);
    await page.goto("/review#path=library");
    const work = page.getByRole("link", { name: "作品 20" });
    await work.tap();
    const back = page.getByRole("button", { name: "一覧へ", exact: true });
    await expect(back).toBeVisible();
    await expect(back).toHaveText("");
    await expect(back.locator("use")).toHaveAttribute("href", "#i-back");
    await expect(page.locator("#btnBack")).toHaveText("");
    await expect(page.locator("#btnBack use")).toHaveAttribute("href", "#i-back");
    await page.setViewportSize({ width: 1280, height: 900 });
    expect((await back.boundingBox()).x).toBeLessThan(24);

    for (const [width, height] of [[844, 390], [390, 844], [320, 568]]) {
      await page.setViewportSize({ width, height });
      const button = await back.boundingBox();
      const settings = await page.locator("#btnReaderSettings").boundingBox();
      expect(button.y).toBeGreaterThanOrEqual(0);
      expect(button.y).toBeLessThan(20);
      expect(button.width).toBeGreaterThanOrEqual(44);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(settings.x + settings.width).toBeLessThan(button.x);
      expect(button.x + button.width).toBeLessThanOrEqual(width);
      expect(button.x + button.width).toBeGreaterThan(width - 24);
    }
    await back.tap();
    await expect(work).toBeVisible();
  });
}

test("縦読みの先頭で画像が追従し、短いスワイプでは戻り、長いスワイプを離すと元の一覧へ戻る", async ({ page }) => {
  await mockReview(page);
  const listUrl = "/review#path=library&q=作品&sort=name-desc";
  await page.goto(listUrl);
  const work = page.getByRole("link", { name: "作品 20" });
  await work.scrollIntoViewIfNeeded();
  // tap が要素をスクロールしてから発火する場合も、遷移直前の座標と比べる。
  await work.evaluate((link) => {
    link.addEventListener("click", () => { window.browseScrollAtOpen = window.scrollY; }, { once: true });
  });
  await work.tap();
  const scrollY = await page.evaluate(() => window.browseScrollAtOpen);
  expect(scrollY).toBeGreaterThan(300);

  const reader = page.locator("#readerView");
  const stage = page.locator("#readerStage");
  await expect(page.locator('.page[data-index="0"] .is-loaded img')).toBeInViewport();
  const drag = await touchDrag(page);
  await drag.start();
  await drag.move(4, 70);
  await expect(stage).toHaveCSS("translate", "0px 52.5px");
  await drag.end();
  await expect(stage).toHaveCSS("translate", "none");
  await expect(reader).toBeVisible();
  await expect(page.locator("#readerBar")).toBeVisible();

  await drag.start();
  await drag.move(8, 160);
  await expect(stage).toHaveCSS("translate", "0px 120px");
  await expect(reader).toBeVisible();
  await drag.end();
  await expect(reader).toBeHidden();
  await expect(page).toHaveURL(listUrl);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollY);
});

test("縦読みの途中では下スワイプで前のページへスクロールできる", async ({ page }) => {
  await mockReview(page);
  await page.goto("/review#mode=read&path=library%2F20&i=1");
  await expect(page.locator('.page[data-index="1"] .is-loaded img')).toBeInViewport();
  const before = await page.evaluate(() => window.scrollY);
  expect(before).toBeGreaterThan(300);
  const drag = await touchDrag(page);
  await drag.start();
  await drag.move(0, 180);
  await drag.end();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(before - 80);
  await expect(page.locator("#readerView")).toBeVisible();
  await expect(page.locator("#readerBar")).toBeVisible();
});

test("横読みでは横スワイプでページを送り、途中から下スワイプで閉じられる", async ({ page }) => {
  await mockReview(page, "horizontal");
  await page.goto("/review#mode=read&path=library%2F20&i=0");
  await expect(page.locator('.page[data-index="0"] .is-loaded img')).toBeInViewport();
  const stage = page.locator("#readerStage");
  const drag = await touchDrag(page);
  await drag.start();
  await drag.move(200, 20);
  await drag.end();
  await expect.poll(() => stage.evaluate((el) => el.scrollLeft)).toBeLessThan(-100);
  await expect(page.locator("#readerView")).toBeVisible();
  await expect(page.locator("#readerBar")).toBeVisible();
  await page.keyboard.press("End");
  await expect(page.locator('.page[data-index="3"] .is-loaded img')).toBeInViewport();
  await drag.start();
  await drag.move(0, 165);
  await drag.end();
  await expect(page.locator("#readerView")).toBeHidden();
  await expect(page.locator("#browseView")).toBeVisible();
});

test("横読みではキャンセル不可のタッチ移動にも追従し、横にスクロールした場合は閉じない", async ({ page }) => {
  await mockReview(page, "horizontal");
  await page.goto("/review#mode=read&path=library%2F20&i=1");
  const image = page.locator('.page[data-index="1"] .is-loaded img');
  const stage = page.locator("#readerStage");
  await expect(image).toBeInViewport();

  // ネイティブスクロールをキャンセルできない touchmove が届く場合を再現する。
  function touch(type, y) {
    const point = { identifier: 1, clientX: 150, clientY: y };
    return image.dispatchEvent(type, {
      bubbles: true, cancelable: false,
      touches: type === "touchend" ? [] : [point], changedTouches: [point],
    });
  }

  await touch("touchstart", 260);
  await touch("touchmove", 420);
  await expect(stage).toHaveCSS("translate", "0px 120px");
  await stage.evaluate((el) => { el.scrollLeft -= 60; });
  await touch("touchend", 420);
  await expect(stage).toHaveCSS("translate", "none");
  await expect(page.locator("#readerView")).toBeVisible();

  await touch("touchstart", 260);
  await touch("touchmove", 420);
  await expect(stage).toHaveCSS("translate", "0px 120px");
  await touch("touchend", 420);
  await expect(page.locator("#browseView")).toBeVisible();
});

test("タッチのキャンセルや二本指操作では閉じずに画像が元の位置に戻る", async ({ page }) => {
  await mockReview(page);
  await page.goto("/review#mode=read&path=library%2F20");
  await expect(page.locator('.page[data-index="0"] .is-loaded img')).toBeInViewport();
  const stage = page.locator("#readerStage");
  const drag = await touchDrag(page);
  for (const interrupt of [
    drag.cancel,
    async () => { await drag.secondFinger(160); await drag.end(); },
  ]) {
    await drag.start();
    await drag.move(0, 160);
    await expect(stage).toHaveCSS("translate", "0px 120px");
    await interrupt();
    await expect(stage).toHaveCSS("translate", "none");
    await expect(page.locator("#readerView")).toBeVisible();
    await expect(page.locator("#readerBar")).toBeVisible();
  }
});

for (const axis of ["vertical", "horizontal"]) {
  test(`メニューのページバーをタップして指を離すと移動が確定する (${axis})`, async ({ page }) => {
    await mockReview(page, axis);
    await page.goto("/review#mode=read&path=library%2F20&i=1");
    const progress = page.locator("#readerProgress");
    await expect(progress).toHaveText("2 / 4");
    const slider = page.locator("#seekSlider");
    const box = await slider.boundingBox();
    // 横読みの既定は右開き。左端が最終ページ。
    const atEnd = axis === "vertical" ? { x: box.width / 2, y: box.height - 2 } : { x: 2, y: box.height / 2 };
    const atStart = { x: box.width - atEnd.x, y: box.height - atEnd.y };
    for (const [position, value] of [[atEnd, "4"], [atStart, "1"]]) {
      await slider.tap({ position });
      await expect(progress).toHaveText(value + " / 4");
      await expect(slider).toHaveValue(value);
      await expect(page.locator("#seekPreview")).toBeHidden();
      if (axis === "vertical") {
        await expect(page.locator("#readerBar")).toBeHidden();
        await expect(page.locator("#readerSeek")).toBeHidden();
        const image = page.locator(`.page[data-index="${Number(value) - 1}"] img`);
        await expect(image).toBeVisible();
        await expect.poll(async () => Math.abs((await image.boundingBox()).y)).toBeLessThan(3);
        await page.waitForTimeout(180);
        await page.touchscreen.tap(180, 320);
      }
      await expect(page.locator("#readerBar")).toBeVisible();
    }
  });

  test(`画像タップでメニューを切り替えても読書位置を保つ (${axis})`, async ({ page }) => {
    await mockReview(page, axis);
    await page.addInitScript(() => localStorage.setItem("review.pageFit", "height"));
    await page.goto("/review#mode=read&path=library%2F20&i=1");
    const bar = page.locator("#readerBar");
    const progress = page.locator("#readerProgress");
    const image = page.locator('.page[data-index="1"] .is-loaded img');
    await expect(image).toBeInViewport();
    await expect(progress).toHaveText("2 / 4");
    await page.evaluate((axis) => {
      if (axis === "vertical") window.scrollBy(0, 150);
      else document.getElementById("readerStage").scrollLeft -= 150;
    }, axis);

    const readingOffset = () => image.evaluate((img, axis) => {
      const bounds = img.getBoundingClientRect();
      if (axis === "vertical") {
        return -bounds.top / bounds.height;
      }
      return (bounds.right - document.getElementById("readerStage").getBoundingClientRect().right) / bounds.width;
    }, axis);
    const seek = page.locator("#readerSeek");
    await expect(seek).toBeVisible();
    const initialBounds = await image.boundingBox();
    const initialOffset = await readingOffset();
    expect(initialOffset).toBeGreaterThan(0.1);
    // フリック停止用のタッチと区別できるように、スクロールが落ち着いてからタップする。
    await page.waitForTimeout(150);
    await page.touchscreen.tap(190, 260);
    await expect(bar).toBeHidden();
    await expect(seek).toBeHidden();
    expect(await image.boundingBox()).toEqual(initialBounds);
    expect(Math.abs(await readingOffset() - initialOffset)).toBeLessThan(0.02);

    await page.waitForTimeout(150);
    await page.touchscreen.tap(190, 260);
    await expect(bar).toBeVisible();
    await expect(seek).toBeVisible();
    expect(await image.boundingBox()).toEqual(initialBounds);
    await expect(progress).toHaveText("2 / 4");
    expect(Math.abs(await readingOffset() - initialOffset)).toBeLessThan(0.02);
  });
}

test("失敗ページの背景でメニューを戻せて、再試行ボタンでは切り替わらない", async ({ page }) => {
  await mockReview(page, "horizontal");
  await page.route("**/swipe-fixture/1.svg*", route => route.fulfill({ status: 503, body: "" }));
  await page.goto("/review#mode=read&path=library%2F20");
  await expect(page.locator('.page[data-index="0"] img')).toBeInViewport();
  await page.waitForTimeout(150);
  await page.touchscreen.tap(190, 360);
  const bar = page.locator("#readerBar");
  await expect(bar).toBeHidden();
  await page.keyboard.press("j");
  const retry = page.getByRole("button", { name: "2ページの画像を再試行" });
  await expect(retry).toBeInViewport();
  await retry.tap();
  await expect(retry).toBeEnabled();
  await expect(bar).toBeHidden();
  await page.waitForTimeout(150);
  await page.touchscreen.tap(190, 160);
  await expect(bar).toBeVisible();
  await expect(page.locator("#readerProgress")).toHaveText("2 / 4");
});

async function openPagedReader(page, direction) {
  await mockReview(page, "horizontal");
  await page.addInitScript(value => {
    localStorage.setItem("review.horizontalMode", "paged");
    localStorage.setItem("review.readingDirection", value);
  }, direction);
  await page.goto("/review#mode=read&path=library%2F20");
  await expect(page.locator('.page[data-index="0"] img')).toBeInViewport();
}

for (const [hand, x, direction] of [["right", 335, "rtl"], ["left", 55, "ltr"]]) {
  test(`片手操作は開き方向に依存せず、再読み込み後も親指側で前後に移動できる (${hand})`, async ({ page }, testInfo) => {
    await openPagedReader(page, direction);
    const progress = page.locator("#readerProgress");
    const settings = page.locator("#btnReaderSettings");
    const selected = page.locator(`input[name="readerTapMode"][value="${hand}"]`);
    await settings.tap();
    await expect(page.locator('input[name="readerTapMode"][value="standard"]')).toBeChecked();
    await selected.check();
    await page.screenshot({ path: testInfo.outputPath("hand.png") });
    await page.locator("#btnCloseReaderSettings").tap();
    await page.touchscreen.tap(x, 660);
    await expect(progress).toHaveText("2 / 4");
    await page.reload();
    await expect(progress).toHaveText("2 / 4");
    await settings.tap();
    await expect(selected).toBeChecked();
    await page.locator("#btnCloseReaderSettings").tap();
    await page.touchscreen.tap(x, 175);
    await expect(progress).toHaveText("1 / 4");
    await page.touchscreen.tap(195, 425);
    await expect(page.locator("#readerBar")).toBeHidden();
    await page.touchscreen.tap(x, 660);
    await expect(progress).toHaveText("2 / 4");
    await page.touchscreen.tap(195, 425);
    await expect(settings).toBeVisible();
    await page.keyboard.press(direction === "rtl" ? "ArrowLeft" : "ArrowRight");
    await expect(progress).toHaveText("3 / 4");
    await page.touchscreen.tap(x, 660);
    await expect(progress).toHaveText("4 / 4");
    await expect(page.locator("#readerPageJumpDialog")).not.toBeVisible();
    await page.touchscreen.tap(x, 660);
    await expect(page.locator("#readerPageJumpTitle")).toHaveText("読了");
    await page.getByRole("button", { name: "もう一度読む" }).tap();
    await expect(progress).toHaveText("1 / 4");
    await settings.tap();
    await page.locator('input[name="readerHorizontalMode"][value="scroll"]').check();
    await expect(page.locator("#readerTapGroup")).toBeHidden();
    await page.locator('input[name="readerHorizontalMode"][value="paged"]').check();
    await expect(selected).toBeChecked();
  });
}

test("ページ送りはキャンセル不可の横スワイプにも追従し、2本目の指で中断する", async ({ page }) => {
  await openPagedReader(page, "rtl");
  const stage = page.locator("#readerStage");
  const touch = (type, x, multi = false) => {
    const point = { identifier: 1, clientX: x, clientY: 350 };
    const touches = multi ? [point, { ...point, identifier: 2, clientY: 400 }] : [point];
    return stage.dispatchEvent(type, {
      bubbles: true, cancelable: false, changedTouches: [point],
      touches: type === "touchend" ? [] : touches,
    });
  };
  for (const multi of [true, false]) {
    await touch("touchstart", 60);
    await touch("touchmove", 260);
    await expect(page.locator("#pages")).toHaveCSS("translate", "200px");
    if (multi) await touch("touchstart", 260, true);
    await touch("touchend", 260);
    await expect(page.locator("#readerProgress")).toHaveText(multi ? "1 / 4" : "2 / 4");
    await expect(page.locator("#pages")).toHaveCSS("translate", "none");
  }
});

for (const direction of ["rtl", "ltr"]) {
  test(`ページ送りで左右タップは1枚ずつ、中央はメニューを切り替える (${direction})`, async ({ page }) => {
    await openPagedReader(page, direction);
    const progress = page.locator("#readerProgress");
    const bar = page.locator("#readerBar");
    const next = direction === "rtl" ? 60 : 330;
    await page.touchscreen.tap(390 - next, 390);
    await expect(progress).toHaveText("1 / 4");
    await page.touchscreen.tap(next, 390);
    await expect(progress).toHaveText("2 / 4");
    await page.touchscreen.tap(195, 390);
    await expect(bar).toBeHidden();
    await page.touchscreen.tap(next, 390);
    await expect(progress).toHaveText("3 / 4");
    await expect(bar).toBeHidden();
    await page.touchscreen.tap(195, 390);
    await expect(bar).toBeVisible();
    await page.touchscreen.tap(390 - next, 390);
    await expect(progress).toHaveText("2 / 4");
    await expect(page.locator('.page[data-index="1"]')).toBeInViewport({ ratio: 0.99 });
  });

  test(`ページ送りは長いスワイプでも1枚だけ進み、短い移動とキャンセルは戻る (${direction})`, async ({ page }) => {
    await openPagedReader(page, direction);
    const sign = direction === "rtl" ? 1 : -1;
    const drag = await touchDrag(page, sign === 1 ? 45 : 345, 400);
    for (const [distance, cancel] of [[30, false], [180, true], [300, false]]) {
      await drag.start();
      await drag.move(sign * distance, 5);
      await expect(page.locator("#pages")).not.toHaveCSS("translate", "none");
      if (cancel) await drag.cancel();
      else await drag.end();
      const index = distance === 300 ? 1 : 0;
      await expect(page.locator("#readerProgress")).toHaveText(`${index + 1} / 4`);
      await expect(page.locator(`.page[data-index="${index}"]`)).toBeInViewport({ ratio: 0.99 });
    }
    const close = await touchDrag(page, 190, 290);
    await close.start();
    await close.move(3, 160);
    await close.end();
    await expect(page.locator("#browseView")).toBeVisible();
  });
}

for (const mode of ["scroll", "paged"]) {
  test(`横読みで2本指のピンチ拡大ができる (${mode})`, async ({ page }) => {
    await mockReview(page, "horizontal");
    await page.addInitScript(value => localStorage.setItem("review.horizontalMode", value), mode);
    await page.goto("/review#mode=read&path=library%2F20");
    await expect(page.locator('.page[data-index="0"] img')).toBeInViewport();
    const session = await page.context().newCDPSession(page);
    for (let d = 40; d <= 140; d += 10) {
      await session.send("Input.dispatchTouchEvent", {
        type: d === 40 ? "touchStart" : "touchMove",
        touchPoints: [{ x: 195 - d, y: 390, id: 1 }, { x: 195 + d, y: 390, id: 2 }],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(() => page.evaluate(() => visualViewport.scale)).toBeGreaterThan(1.1);
    if (mode === "paged") {
      await expect(page.locator("#readerStage")).toHaveCSS("touch-action", "auto");
      const initialLeft = await page.evaluate(() => visualViewport.offsetLeft);
      const pan = await touchDrag(page, 290, 500);
      await pan.start();
      await pan.move(-200, -50);
      await pan.end();
      await expect.poll(() => page.evaluate(() => visualViewport.offsetLeft)).toBeGreaterThan(initialLeft + 10);
    }
    await expect(page.locator("#readerProgress")).toHaveText("1 / 4");
  });
}

test("画像の長押し・指を戻すドラッグ・スクロール中のタップではメニューを切り替えない", async ({ page }) => {
  await mockReview(page, "horizontal");
  await page.goto("/review#mode=read&path=library%2F20");
  const image = page.locator('.page[data-index="0"] .is-loaded img');
  await expect(image).toBeInViewport();
  const bar = page.locator("#readerBar");
  const touch = (type, y) => {
    const point = { identifier: 1, clientX: 150, clientY: y };
    return image.dispatchEvent(type, {
      bubbles: true, cancelable: true,
      touches: type === "touchend" ? [] : [point], changedTouches: [point],
    });
  };
  await touch("touchstart", 260);
  await page.waitForTimeout(400);
  await touch("touchend", 260);
  await expect(bar).toBeVisible();

  await touch("touchstart", 260);
  await touch("touchmove", 290);
  await touch("touchmove", 260);
  await touch("touchend", 260);
  await expect(bar).toBeVisible();

  await touch("touchstart", 260);
  await page.locator("#readerStage").dispatchEvent("scroll");
  await touch("touchend", 260);
  await expect(bar).toBeVisible();

  await page.waitForTimeout(150);
  await page.touchscreen.tap(150, 260);
  await expect(bar).toBeHidden();
});

test("スマホ横向きのダークモードでも下スワイプで閉じられる", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await page.addInitScript(() => localStorage.setItem("settings_theme", "dark"));
  await mockReview(page, "horizontal");
  await page.goto("/review#mode=read&path=library%2F20");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('.page[data-index="0"] .is-loaded img')).toBeInViewport();
  const drag = await touchDrag(page, 750, 140);
  await drag.start();
  await drag.move(0, 145);
  await drag.end();
  await expect(page.locator("#browseView")).toBeVisible();
});
