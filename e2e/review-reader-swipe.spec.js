const { test, expect } = require("@playwright/test");
const path = require("path");

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

async function mockReview(page, axis = "vertical") {
  const assets = {
    "/review": "public/review.html",
    "/review/js/review.js": "public/js/review.js",
    "/review/js/review-load-queue.js": "public/js/review-load-queue.js",
    "/review/css/review.css": "public/css/review.css",
  };
  const dirs = Array.from({ length: 35 }, (_, i) => ({
    name: `作品 ${i}`, path: `library/${i}`, readable: true,
  }));
  await page.route("**/*", async (route) => {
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
        return (document.getElementById("readerBar").offsetHeight - bounds.top) / bounds.height;
      }
      return (bounds.right - document.getElementById("readerStage").getBoundingClientRect().right) / bounds.width;
    }, axis);
    const initialOffset = await readingOffset();
    expect(initialOffset).toBeGreaterThan(0.1);
    // フリック停止用のタッチと区別できるように、スクロールが落ち着いてからタップする。
    await page.waitForTimeout(150);
    await page.touchscreen.tap(190, 260);
    await expect(bar).toBeHidden();
    expect(Math.abs(await readingOffset() - initialOffset)).toBeLessThan(0.02);

    await page.waitForTimeout(150);
    await page.touchscreen.tap(190, 260);
    await expect(bar).toBeVisible();
    await expect(progress).toHaveText("2 / 4");
    expect(Math.abs(await readingOffset() - initialOffset)).toBeLessThan(0.02);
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
