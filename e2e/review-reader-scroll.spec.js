const assets = require('./helpers/review-assets');
const { setReaderOption, togglePageFit } = require('./helpers/reader-settings');
// 実データ・稼働サーバー不要。実際の UI と合成画像で仮想化境界を往復する。
const { test, expect } = require("@playwright/test");
const path = require("path");

async function mockReview(page, total = 120) {
  await page.route(/^https?:\/\//, async (route) => {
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

async function scrollAndCheck(page, index, total = 120, axis = "vertical") {
  // 切替前の DOM を保持し、表示範囲更新で画像が再生成されないことを確認。
  await expect(page.locator(`.page[data-index="${index}"]`)).toHaveCount(1);
  await page.evaluate(({ i, axis: scrollAxis }) => {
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
    if (scrollAxis === "horizontal") {
      const stage = document.getElementById("readerStage");
      const sl0 = stage.scrollLeft;
      const x0 = figure.getBoundingClientRect().left;
      stage.scrollLeft = sl0 + 16;
      // RTL の先頭で正向きの移動が 0 に丸められたら逆向きにも試す。
      if (stage.scrollLeft === sl0) stage.scrollLeft = sl0 - 16;
      const sign = Math.sign((figure.getBoundingClientRect().left - x0) / (stage.scrollLeft - sl0));
      stage.scrollLeft = sl0;
      // 右端揃えのあと、縦テストと同じく読み方向へ 2px 越える（右開きでは左へ）
      const want =
        stage.getBoundingClientRect().right -
        2 -
        figure.getBoundingClientRect().right;
      stage.scrollLeft = sl0 + sign * want;
    } else {
      window.scrollTo(0, figure.getBoundingClientRect().top + window.scrollY + 2);
    }
  }, { i: index, axis });
  await expect(page.locator("#readerProgress")).toHaveText(`${index + 1} / ${total}`);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const result = await page.evaluate(({ i, axis: scrollAxis }) => {
    const figure = document.querySelector(`.page[data-index="${i}"]`);
    const probe = window.scrollProbe;
    let offset = null;
    if (figure) {
      if (scrollAxis === "horizontal") {
        const stage = document.getElementById("readerStage");
        offset =
          figure.getBoundingClientRect().right - stage.getBoundingClientRect().right;
      } else {
        offset = figure.getBoundingClientRect().top;
      }
    }
    return {
      sameFigure: figure === probe.figure && probe.figure.isConnected,
      sameImage: !probe.img || figure?.querySelector("img") === probe.img,
      offset,
      count: document.querySelectorAll(".page").length,
    };
  }, { i: index, axis });
  expect(result.sameFigure, `page ${index}: figure must remain attached`).toBe(true);
  expect(result.sameImage, `page ${index}: decoded image must be retained`).toBe(true);
  // 未読画像が到着する前のウィンドウ更新でも、アンカー位置を保つ。
  if (axis === "horizontal") {
    await expect.poll(() => page.evaluate((i) => {
      const figure = document.querySelector(`.page[data-index="${i}"]`);
      const stage = document.getElementById("readerStage");
      if (!figure || !stage) return 9999;
      return Math.abs(
        figure.getBoundingClientRect().right -
          stage.getBoundingClientRect().right +
          2
      );
    }, index)).toBeLessThan(3);
  } else {
    expect(Math.abs(result.offset + 2), `page ${index}: viewport anchor`).toBeLessThan(3);
  }
  expect(result.count).toBeLessThanOrEqual(total > 80 ? 33 : total);
  await loaded(page, index);
  expect(await page.evaluate(() => {
    const probe = window.scrollProbe;
    return probe.figure.isConnected && !probe.detached &&
      (!probe.img || probe.figure.querySelector("img") === probe.img);
  })).toBe(true);
}

test("ページ指定で開いて読み進めた位置を再読込で復元する", async ({ page }) => {
  await mockReview(page);
  await page.goto("/review#mode=read&path=fixture&i=0");
  await loaded(page, 0);
  await page.keyboard.press("j");
  await expect(page.locator("#readerProgress")).toHaveText("2 / 120");
  await page.reload();
  await loaded(page, 1);
  await expect(page.locator("#readerProgress")).toHaveText("2 / 120");
});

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
    Math.abs(el.getBoundingClientRect().top)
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

test("既定は縦スクロールで、横に切り替えてキー送りできる", async ({ page }) => {
  await mockReview(page);
  await page.goto("/review#mode=read&path=fixture&i=0");
  await loaded(page, 1);
  await expect(page.locator("body")).not.toHaveClass(/is-reader-horizontal/);
  await expect(page.locator("#btnReaderSettings")).toBeVisible();
  await setReaderOption(page, 'readerScrollAxis', 'horizontal');
  await expect(page.locator("body")).toHaveClass(/is-reader-horizontal/);
  await expect.poll(() => page.evaluate(() => {
    const stage = document.getElementById("readerStage");
    const a = document.querySelector('.page[data-index="0"]');
    const b = document.querySelector('.page[data-index="1"]');
    if (!stage || !a || !b) return false;
    return stage.scrollWidth > stage.clientWidth &&
      a.getBoundingClientRect().left > b.getBoundingClientRect().right - 2 &&
      Math.abs(a.getBoundingClientRect().width - stage.clientWidth) < 2 &&
      Math.abs(b.getBoundingClientRect().width - stage.clientWidth) < 2;
  })).toBe(true);
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#readerProgress")).toHaveText("2 / 120");
  await loaded(page, 1);
  await expect.poll(() => page.locator('.page[data-index="1"]').evaluate((el) => {
    const stage = document.getElementById("readerStage");
    return Math.abs(el.getBoundingClientRect().right - stage.getBoundingClientRect().right);
  })).toBeLessThan(3);
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#readerProgress")).toHaveText("1 / 120");
});

test("横スクロール選択は再読込後も残る", async ({ page }) => {
  await mockReview(page);
  await page.addInitScript(() => localStorage.setItem("review.scrollAxis", "horizontal"));
  await page.goto("/review#mode=read&path=fixture&i=0");
  await loaded(page, 1);
  await expect(page.locator("body")).toHaveClass(/is-reader-horizontal/);
  await page.locator('#btnReaderSettings').click();
  await expect(page.locator('input[name="readerScrollAxis"][value="horizontal"]')).toBeChecked();
  await page.locator('#btnCloseReaderSettings').click();
});

test("既定は横幅合わせで、縦幅に切り替えて再読込後も残る", async ({ page }) => {
  await mockReview(page);
  await page.addInitScript(() => localStorage.setItem("review.scrollAxis", "horizontal"));
  await page.goto("/review#mode=read&path=fixture&i=0");
  await loaded(page, 1);
  await expect(page.locator("body")).not.toHaveClass(/is-reader-fit-height/);
  await expect(page.locator("#btnReaderSettings")).toBeVisible();
  await togglePageFit(page);
  await expect(page.locator("body")).toHaveClass(/is-reader-fit-height/);
  await page.locator('#btnReaderSettings').click();
  await expect(page.locator('input[name="readerPageFit"][value="height"]')).toBeChecked();
  await page.locator('#btnCloseReaderSettings').click();
  await page.reload();
  await loaded(page, 1);
  await expect(page.locator("body")).toHaveClass(/is-reader-fit-height/);
});

test("合わせ方切替で表示中の画像を保ち、隣ページとの隙間を開けない", async ({ page }) => {
  await mockReview(page);
  await page.addInitScript(() => localStorage.setItem("review.scrollAxis", "horizontal"));
  await page.goto("/review#mode=read&path=fixture&i=4");
  await loaded(page, 4);
  await expect(page.locator("#readerProgress")).toHaveText("5 / 120");
  const img = page.locator('.page[data-index="4"] img');
  await expect(img).toBeVisible();
  await togglePageFit(page);
  await expect(page.locator("body")).toHaveClass(/is-reader-fit-height/);
  await expect(page.locator("#readerProgress")).toHaveText("5 / 120");
  await expect(img).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const el = document.querySelector('.page[data-index="4"] img');
    return !!(el && el.isConnected && el.complete && el.naturalWidth > 0);
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => {
    const stage = document.getElementById("readerStage");
    const a = document.querySelector('.page[data-index="4"]');
    const b = document.querySelector('.page[data-index="5"]');
    if (!stage || !a || !b) return 9999;
    const imgA = a.querySelector("img");
    const imgB = b.querySelector("img");
    if (!imgA || !imgB) return 9999;
    const gap = Math.abs(
      imgA.getBoundingClientRect().left - imgB.getBoundingClientRect().right
    );
    const align = Math.abs(
      a.getBoundingClientRect().right - stage.getBoundingClientRect().right
    );
    return Math.max(gap, align);
  })).toBeLessThan(8);
  await togglePageFit(page);
  await expect(page.locator("body")).not.toHaveClass(/is-reader-fit-height/);
  await expect(page.locator("#readerProgress")).toHaveText("5 / 120");
  await expect.poll(() => page.evaluate(() => {
    const el = document.querySelector('.page[data-index="4"] img');
    return !!(el && el.isConnected && el.complete && el.naturalWidth > 0);
  })).toBe(true);
});

test.describe("reader horizontal phone 390px", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("横読みの1ページ幅は画面幅に収まる", async ({ page }) => {
    await mockReview(page);
    await page.addInitScript(() => localStorage.setItem("review.scrollAxis", "horizontal"));
    await page.goto("/review#mode=read&path=fixture&i=0");
    await loaded(page, 0);
    await expect.poll(() => page.evaluate(() => {
      const stage = document.getElementById("readerStage");
      const fig = document.querySelector('.page[data-index="0"]');
      const img = fig && fig.querySelector("img");
      if (!stage || !fig || !img || !img.complete) return 9999;
      const sr = stage.getBoundingClientRect();
      const fr = fig.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      const widthErr = Math.abs(fr.width - stage.clientWidth);
      const imgOverflow = Math.max(0, ir.width - sr.width - 1, ir.height - sr.height - 1);
      return widthErr + imgOverflow;
    })).toBeLessThan(3);
  });

  test("縦幅合わせでは縦長ページが画面幅を超える", async ({ page }) => {
    await mockReview(page);
    await page.addInitScript(() => {
      localStorage.setItem("review.scrollAxis", "horizontal");
      localStorage.setItem("review.pageFit", "height");
    });
    await page.goto("/review#mode=read&path=fixture&i=1");
    await loaded(page, 1);
    await expect(page.locator("body")).toHaveClass(/is-reader-fit-height/);
    await expect.poll(() => page.evaluate(() => {
      const stage = document.getElementById("readerStage");
      const fig = document.querySelector('.page[data-index="1"]');
      const img = fig && fig.querySelector("img");
      if (!stage || !fig || !img || !img.complete) return 0;
      const sr = stage.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      const heightErr = Math.abs(ir.height - sr.height);
      const wider = ir.width > stage.clientWidth + 8 ? 1 : 0;
      return wider === 1 && heightErr < 8 ? 1 : 0;
    })).toBe(1);
  });
});

test.describe("reader horizontal scroll 1280px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });
  test("横方向の仮想化前進・後退で表示中の画像を保持する", async ({ page }) => {
    await mockReview(page);
    await page.addInitScript(() => localStorage.setItem("review.scrollAxis", "horizontal"));
    await page.goto("/review#mode=read&path=fixture&i=0");
    await loaded(page, 1);
    await expect.poll(() => page.evaluate(() => {
      const stage = document.getElementById("readerStage");
      const fig = document.querySelector('.page[data-index="0"]');
      if (!stage || !fig || stage.clientWidth < 400) return 9999;
      return Math.abs(
        fig.getBoundingClientRect().right - stage.getBoundingClientRect().right
      );
    })).toBeLessThan(8);
    const forward = Array.from({ length: 24 }, (_, i) => i + 1);
    const backward = Array.from({ length: 24 }, (_, i) => 23 - i);
    for (const index of [...forward, ...backward]) {
      await scrollAndCheck(page, index, 120, "horizontal");
    }
  });
});
