// 実データ・稼働サーバー不要。実際の UI と合成画像で仮想化境界を往復する。
const { test, expect } = require("@playwright/test");
const path = require("path");

async function mockReview(page, total = 120) {
  const assets = {
    "/review": "public/review.html",
    "/review/js/review.js": "public/js/review.js",
    "/review/js/review-load-queue.js": "public/js/review-load-queue.js",
    "/review/css/review.css": "public/css/review.css",
  };
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) {
      return route.fulfill({ path: path.join(__dirname, "..", assets[url.pathname]) });
    }
    if (url.pathname === "/review/api/browse") {
      return route.fulfill({ json: {
        path: "fixture", name: "スクロール検証", parent: "", dirs: [],
        readable: true, imageCount: total,
        images: Array.from({ length: total }, (_, i) => ({
          name: `${i}.svg`, url: `/fixture/${i}.svg`,
        })),
      } });
    }
    const match = url.pathname.match(/^\/fixture\/(\d+)\.svg$/);
    if (match) {
      const i = Number(match[1]);
      return route.fulfill({ contentType: "image/svg+xml", body:
        `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="${i % 3 === 0 ? 240 : 540}"><rect width="100%" height="100%" fill="hsl(${i * 37 % 360},60%,65%)"/><text x="40" y="100" font-size="40">Page ${i + 1}</text></svg>`,
      });
    }
    return route.fulfill({ status: 404, body: "" });
  });
}

async function loaded(page, index) {
  await expect.poll(() => page.locator(`.page[data-index="${index}"] img`).evaluateAll(
    (imgs) => imgs.length === 1 && imgs[0].complete && imgs[0].naturalWidth > 0
  )).toBe(true);
}

async function scrollAndCheck(page, index, total = 120) {
  // 切替前の DOM を保持し、表示範囲更新で画像が再生成されないことを確認。
  await expect(page.locator(`.page[data-index="${index}"]`)).toHaveCount(1);
  await page.evaluate((i) => {
    const figure = document.querySelector(`.page[data-index="${i}"]`);
    window.scrollProbe?.observer.disconnect();
    const probe = { figure, img: figure.querySelector("img"), detached: false };
    probe.observer = new MutationObserver((records) => {
      if (records.some((record) => [...record.removedNodes].some((node) =>
        node === figure || node.contains(figure)
      ))) probe.detached = true;
    });
    probe.observer.observe(document.getElementById("pages"), { childList: true });
    window.scrollProbe = probe;
    const bar = document.getElementById("readerBar").offsetHeight;
    window.scrollTo(0, figure.getBoundingClientRect().top + window.scrollY - bar + 2);
  }, index);
  await expect(page.locator("#readerProgress")).toHaveText(`${index + 1} / ${total}`);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const result = await page.evaluate((i) => {
    const figure = document.querySelector(`.page[data-index="${i}"]`);
    const probe = window.scrollProbe;
    return {
      sameFigure: figure === probe.figure && probe.figure.isConnected,
      sameImage: !probe.img || figure?.querySelector("img") === probe.img,
      offset: figure ? figure.getBoundingClientRect().top - document.getElementById("readerBar").offsetHeight : null,
      count: document.querySelectorAll(".page").length,
    };
  }, index);
  expect(result.sameFigure, `page ${index}: figure must remain attached`).toBe(true);
  expect(result.sameImage, `page ${index}: decoded image must be retained`).toBe(true);
  // 未読画像が到着する前のウィンドウ更新でも、アンカー位置を保つ。
  expect(Math.abs(result.offset + 2), `page ${index}: viewport anchor`).toBeLessThan(3);
  expect(result.count).toBeLessThanOrEqual(total > 80 ? 33 : total);
  await loaded(page, index);
  expect(await page.evaluate(() => {
    const probe = window.scrollProbe;
    return probe.figure.isConnected && !probe.detached &&
      (!probe.img || probe.figure.querySelector("img") === probe.img);
  })).toBe(true);
}

test("80枚の作品でも読み込み済み画像を保持する", async ({ page }) => {
  await mockReview(page, 80);
  await page.goto("/review#mode=read&path=fixture&i=0");
  await loaded(page, 1);
  await scrollAndCheck(page, 1, 80);
  await expect(page.locator(".page")).toHaveCount(80);
});

test("途中から再開してキーでページを送れる", async ({ page }) => {
  await mockReview(page);
  await page.goto("/review#mode=read&path=fixture&i=40");
  await loaded(page, 40);
  await expect(page.locator("#readerProgress")).toHaveText("41 / 120");
  await expect.poll(() => page.locator('.page[data-index="40"]').evaluate((el) =>
    Math.abs(el.getBoundingClientRect().top - document.getElementById("readerBar").offsetHeight)
  )).toBeLessThan(3);
  await page.keyboard.press("j");
  await expect(page.locator("#readerProgress")).toHaveText("42 / 120");
  await loaded(page, 41);
  await page.keyboard.press("k");
  await expect(page.locator("#readerProgress")).toHaveText("41 / 120");
  await expect(page.locator(".page")).toHaveCount(33);
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test.describe(`reader scroll ${viewport.width}px`, () => {
    test.use({ viewport });
    for (const theme of ["light", "dark"]) {
      test(`仮想化の前進・後退で表示中の画像を保持する (${theme})`, async ({ page }) => {
        await mockReview(page);
        await page.addInitScript((value) => localStorage.setItem("settings_theme", value), theme);
        await page.goto("/review#mode=read&path=fixture&i=0");
        await loaded(page, 1);
        // 先頭付近の連続切替、中央の上下スペーサー、読み戻しを通過する。
        const forward = Array.from({ length: 44 }, (_, i) => i + 1);
        const backward = Array.from({ length: 44 }, (_, i) => 43 - i);
        for (const index of [...forward, ...backward]) {
          await scrollAndCheck(page, index);
        }
      });
    }
  });
}
