// 実際の一覧APIロジックとUIを一時フォルダで検証。稼働サーバー・実データは不要。
const assets = require('./helpers/review-assets');
const { test, expect } = require("@playwright/test");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { browseDirectory, clearBrowseCache } = require("../.core/review");

let root;
test.beforeEach(() => {
  clearBrowseCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), "review-filters-e2e-"));
  for (const [name, date] of [
    ["作品2", "2024-01-01"], ["作品10", "2025-02-01"], ["ＡＢＣ作品", "2023-01-01"],
  ]) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "01.jpg"), "fixture");
    fs.utimesSync(dir, new Date(date), new Date(date));
  }
});
test.afterEach(() => {
  clearBrowseCache();
  const resolved = path.resolve(root);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith("review-filters-e2e-")) {
    throw new Error(`Unexpected fixture path: ${resolved}`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
});

async function serve(page, { maxList = 1280, delayQuery = "", rootPath = root } = {}) {
  const requests = [];
  await page.route(/^https?:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) {
      return route.fulfill({ path: path.join(__dirname, "..", assets[url.pathname]) });
    }
    if (url.pathname === "/review/api/browse") {
      requests.push(url);
      const query = url.searchParams.get("q") || "";
      const json = await browseDirectory({
        rootPath,
        relPath: url.searchParams.get("path") || "",
        query,
        sort: url.searchParams.get("sort") || "name-asc",
        includeCovers: url.searchParams.get("thumbs") === "1",
        maxList,
      });
      if (delayQuery && query === delayQuery) await new Promise((resolve) => setTimeout(resolve, 400));
      return route.fulfill({ json });
    }
    if (url.pathname.endsWith(".jpg")) {
      return route.fulfill({ contentType: "image/svg+xml", body:
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="480"><rect width="320" height="480" fill="#b8a990"/></svg>' });
    }
    return route.fulfill({ status: 404, body: "" });
  });
  return requests;
}

const titles = (page) => page.locator("#dirGrid a[data-path] .card-title");
async function search(page, query) {
  await page.getByLabel("フォルダ名を検索", { exact: true }).fill(query);
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await expect(page.locator("#loadingOverlay")).toBeHidden();
}

test("ダークモードでも画像名を読めて、直下画像を開くときは表紙を探索しない", async ({ page }) => {
  fs.writeFileSync(path.join(root, "直下.jpg"), "fixture");
  await page.addInitScript(() => {
    localStorage.setItem("review.thumbs", "1");
    localStorage.setItem("settings_theme", "dark");
  });
  const requests = await serve(page);
  await page.goto("/review#path=&q=作品2");
  const name = page.locator(".image-card .card-title");
  await expect(name).toHaveText("直下.jpg");
  await expect(name).toHaveCSS("color", await page.locator("body").evaluate(el => getComputedStyle(el).color));
  expect(requests.at(-1).searchParams.get("thumbs")).toBe("1");
  await page.locator(".read-inline").click();
  await expect(page.locator("#readerProgress")).toHaveText("1 / 1");
  expect(requests.at(-1).searchParams.has("thumbs")).toBe(false);
  await page.locator("#btnCloseReader").click();
  await expect(name).toBeVisible();
  expect(requests.at(-1).searchParams.get("thumbs")).toBe("1");
});

test("失敗したフォルダ名を表示して再試行と親への移動ができる", async ({ page }) => {
  fs.mkdirSync(path.join(root, "作品2", "巻1"));
  await serve(page);
  await page.goto("/review");
  const failOnce = () => page.route("**/review/api/browse?*", route =>
    route.fulfill({ status: 404, json: { error: "not_found" } }), { times: 1 });
  const folder = page.locator('#dirGrid a[data-path="作品2"]');
  await expect(folder).toBeVisible();
  await failOnce();
  await folder.click();
  await expect(page.locator("#browseStatus")).toContainText("作品2");
  await expect(page.locator("#crumbs")).toContainText("作品2");
  await expect(page).toHaveTitle(/作品2/);
  await page.getByRole("button", { name: "再試行" }).click();
  await expect(titles(page)).toHaveText(["巻1"]);
  await failOnce();
  await titles(page).first().click();
  await page.getByRole("button", { name: "親フォルダへ" }).click();
  await expect(titles(page)).toHaveText(["巻1"]);
  await expect(page.locator("#browseStatus")).toBeEmpty();
});

test("検索・自然順・更新日順を適用し、クリアで全件に戻す", async ({ page }) => {
  const requests = await serve(page);
  await page.goto("/review");
  await expect(titles(page)).toHaveText(["ＡＢＣ作品", "作品2", "作品10"]);
  await search(page, "abc");
  await expect(titles(page)).toHaveText(["ＡＢＣ作品"]);
  await expect(page.locator("#browseStatus")).toContainText("1 件");
  await page.getByRole("button", { name: "クリア", exact: true }).click();
  await expect(titles(page)).toHaveCount(3);
  for (const [sort, expected] of [
    ["name-desc", ["作品10", "作品2", "ＡＢＣ作品"]],
    ["mtime-desc", ["作品10", "作品2", "ＡＢＣ作品"]],
    ["mtime-asc", ["ＡＢＣ作品", "作品2", "作品10"]],
    ["name-asc", ["ＡＢＣ作品", "作品2", "作品10"]],
  ]) {
    const button = page.locator(sort.startsWith("name-") ? "#browseSortName" : "#browseSortDate");
    await button.click();
    await expect.poll(() => requests.at(-1)?.searchParams.get("sort")).toBe(sort);
    await expect(page.locator("#loadingOverlay")).toBeHidden();
    await expect(titles(page)).toHaveText(expected);
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toContainText(sort.endsWith("-asc") ? "↑" : "↓");
    await expect(page.locator('#browseSort button[aria-pressed="true"]')).toHaveCount(1);
  }
  await page.locator("#browseSortDate").click();
  await expect(page.locator(".modified-date")).toHaveCount(3);
  await search(page, '<img src=x onerror="alert(1)">');
  await expect(titles(page)).toHaveCount(0);
  await expect(page.locator("#browseStatus")).toContainText("一致するフォルダがありません");
  await expect(page.locator("#browseStatus img")).toHaveCount(0);
});

test("上限を超えたフォルダも検索でき、段階描画に古い一覧が残らない", async ({ page }) => {
  for (let i = 0; i < 185; i++) fs.mkdirSync(path.join(root, `追加${i}`));
  await serve(page, { maxList: 100 });
  await page.goto("/review");
  await expect(titles(page)).toHaveCount(100);
  await expect(page.locator("#browseStatus")).toContainText("全 188 件");
  await search(page, "追加184");
  await expect(titles(page)).toHaveText(["追加184"]);
  await page.getByRole("button", { name: "クリア", exact: true }).click();
  await expect(titles(page)).toHaveCount(100);
});

test("読書から戻ると検索・ソートが復元され、再読込でも維持する", async ({ page }) => {
  await serve(page);
  await page.goto("/review#path=&q=作品&sort=mtime-desc");
  await expect(titles(page)).toHaveText(["作品10", "作品2", "ＡＢＣ作品"]);
  await page.locator('a[data-path="作品10"]').click();
  await expect(page.locator("#readerView")).toBeVisible();
  await expect(page.locator("#browseFilters")).toBeHidden();
  await page.locator("#btnCloseReader").click();
  await expect(page.locator("#browseView")).toBeVisible();
  await expect(page.locator("#browseQuery")).toHaveValue("作品");
  await expect(page.locator("#browseSortDate")).toHaveText("日付 ↓");
  await expect(page.locator("#browseSortDate")).toHaveAttribute("aria-pressed", "true");
  await expect(titles(page)).toHaveText(["作品10", "作品2", "ＡＢＣ作品"]);
  await page.reload();
  await expect(page.locator("#browseQuery")).toHaveValue("作品");
  await expect(page.locator("#browseSortDate")).toHaveText("日付 ↓");
  await expect(titles(page)).toHaveText(["作品10", "作品2", "ＡＢＣ作品"]);
});

test("Enterで検索し、子フォルダでは検索を解除して並び順を引き継ぐ", async ({ page }) => {
  fs.mkdirSync(path.join(root, "作品2", "巻1"));
  await serve(page);
  await page.goto("/review#path=&sort=name-desc");
  await expect(titles(page)).toHaveCount(3);
  await page.locator("#browseQuery").fill("作品2");
  await page.locator("#browseQuery").press("Enter");
  await expect(titles(page)).toHaveText(["作品2"]);
  await page.locator('a[data-path="作品2"]').click();
  await expect(titles(page)).toHaveText(["巻1"]);
  await expect(page.locator("#browseQuery")).toHaveValue("");
  await expect(page.locator("#browseSortName")).toHaveText("名前 ↓");
  await page.goBack();
  await expect(page.locator("#browseQuery")).toHaveValue("作品2");
  await expect(titles(page)).toHaveText(["作品2"]);
});

test("混在フォルダの検索0件でも一覧と直下画像への導線を維持する", async ({ page }) => {
  fs.writeFileSync(path.join(root, "01.jpg"), "fixture");
  await serve(page);
  await page.goto("/review");
  await expect(titles(page)).toHaveCount(3);
  await search(page, "存在しない");
  await expect(page.locator("#browseView")).toBeVisible();
  await expect(page.locator("#browseStatus")).toContainText("一致するフォルダがありません");
  await page.getByRole("button", { name: "直下の画像 1 枚を読む" }).click();
  await expect(page.locator("#readerProgress")).toHaveText("1 / 1");
});

test("混在フォルダから読んだ後は検索・ソート・位置を保って元の一覧に戻る", async ({ page }) => {
  const mixed = path.join(root, "混在");
  fs.mkdirSync(mixed);
  fs.writeFileSync(path.join(mixed, "01.jpg"), "fixture");
  for (let i = 1; i <= 100; i++) fs.mkdirSync(path.join(mixed, `対象${i}`));
  fs.mkdirSync(path.join(mixed, "未分類"));
  await serve(page);
  const browseHash = `#${new URLSearchParams({ path: "混在", q: "対象", sort: "name-desc" })}`;
  await page.goto(`/review${browseHash}`);
  await expect(titles(page)).toHaveCount(100);
  const read = page.getByRole("button", { name: "直下の画像 1 枚を読む" });
  await read.scrollIntoViewIfNeeded();
  const savedY = await page.evaluate(() => window.scrollY);
  expect(savedY).toBeGreaterThan(400);
  await read.click();
  await expect(page.locator("#readerView")).toBeVisible();
  await page.locator("#btnCloseReader").click();
  await expect(titles(page)).toHaveCount(100);
  await expect(titles(page).first()).toHaveText("対象100");
  await expect(page.locator("#browseQuery")).toHaveValue("対象");
  await expect(page.locator("#browseSortName")).toHaveText("名前 ↓");
  expect(new URL(page.url()).hash).toBe(browseHash);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(savedY);
});

test("別サイトの履歴から葉へ直接入ったときは一覧へで親フォルダを開く", async ({ page }) => {
  const leaf = path.join(root, "カテゴリ", "作品1");
  fs.mkdirSync(leaf, { recursive: true });
  fs.writeFileSync(path.join(leaf, "01.jpg"), "fixture");
  await serve(page);
  await page.route("http://outside.test/before-review", (route) => route.fulfill({
    contentType: "text/html",
    body: "Outside review",
  }));
  await page.goto("http://outside.test/before-review");
  await page.goto(`/review#${new URLSearchParams({ path: "カテゴリ/作品1" })}`);
  await expect(page.locator("#readerView")).toBeVisible();
  await page.locator("#btnCloseReader").click();
  await expect(titles(page)).toHaveText(["作品1"]);
  expect(new URLSearchParams(new URL(page.url()).hash.slice(1)).get("path")).toBe("カテゴリ");
});

test("再訪した子一覧は先頭から始まり、段階描画中のスクロールを保持する", async ({ page }) => {
  const folder = path.join(root, "巻一覧");
  fs.mkdirSync(folder);
  for (let i = 1; i <= 181; i++) fs.mkdirSync(path.join(folder, `巻${i}`));
  await serve(page);
  await page.goto("/review");
  const link = page.locator('#dirGrid a[data-path="巻一覧"]');
  await link.click();
  await expect(titles(page)).toHaveCount(181);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(4000);
  await page.goBack();
  await expect(link).toBeVisible();

  const scrollAfterFirstChunk = () => page.evaluate(() => {
    const grid = document.getElementById("dirGrid");
    window.initialChildScroll = new Promise((resolve) => {
      const observer = new MutationObserver(() => {
        if (grid.querySelectorAll("a[data-path]").length !== 80) return;
        observer.disconnect();
        const before = window.scrollY;
        window.scrollTo(0, 420);
        resolve(before);
      });
      observer.observe(grid, { childList: true });
    });
  });
  await scrollAfterFirstChunk();
  await link.click();
  expect(await page.evaluate(() => window.initialChildScroll)).toBe(0);
  await expect(titles(page)).toHaveCount(181);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(420);

  // 履歴の「進む」では保存位置へ復元する。描画途中で動かした位置を優先する。
  const savedY = await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    return window.scrollY;
  });
  await page.goBack();
  await expect(link).toBeVisible();
  await scrollAfterFirstChunk();
  await page.goForward();
  const partialRestoreY = await page.evaluate(() => window.initialChildScroll);
  expect(partialRestoreY).toBeGreaterThan(420);
  expect(partialRestoreY).toBeLessThan(savedY);
  await expect(titles(page)).toHaveCount(181);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(420);
});

test("遅い旧検索の応答は新しいURLの結果を上書きしない", async ({ page }) => {
  const requests = await serve(page, { delayQuery: "作品2" });
  await page.goto("/review");
  await expect(titles(page)).toHaveCount(3);
  await page.locator("#browseQuery").fill("作品2");
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await expect.poll(() => requests.at(-1)?.searchParams.get("q")).toBe("作品2");
  await page.evaluate(() => { location.hash = "path=&q=作品10"; });
  await expect(titles(page)).toHaveText(["作品10"]);
  await page.waitForTimeout(500); // 旧応答の到着後にも最新一覧を保持すること。
  await expect(titles(page)).toHaveText(["作品10"]);
});

for (const [theme, width] of [["light", 320], ["dark", 390]]) {
  test(`スマホの操作欄を低く保ち、長い作品名を全幅で表示する ${width}px`, async ({ page }, testInfo) => {
    const name = "とても長い作品名でも最後まで読めることを確認するための冒険物語 第123巻";
    fs.mkdirSync(path.join(root, name));
    await page.setViewportSize({ width, height: 740 });
    await page.addInitScript((value) => localStorage.setItem("settings_theme", value), theme);
    await serve(page);
    await page.goto("/review#path=&sort=mtime-desc");
    const row = page.locator("#dirGrid a[data-path]").filter({ hasText: name });
    await expect(row).toBeVisible();
    await expect(page.locator("#btnBack")).toBeHidden();
    await expect(page.getByRole("checkbox", { name: "サムネイル" })).toBeVisible();
    await expect(page.locator(".toggle-label")).toBeVisible();
    const form = await page.locator("#browseFilters").boundingBox();
    expect(form.height).toBeLessThanOrEqual(120);
    for (const control of ["#browseQuery", "#browseSortName", "#browseSortDate", "#browseClear", '#browseFilters button[type="submit"]']) {
      expect((await page.locator(control).boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    const title = await row.locator(".card-title").boundingBox();
    const bounds = await row.boundingBox();
    const date = await row.locator(".modified-date").boundingBox();
    expect(title.width).toBeGreaterThan(bounds.width - 32);
    expect(date.y).toBeGreaterThanOrEqual(title.y + title.height);
    const textBounds = await row.locator(".card-title").evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return { text: range.getBoundingClientRect().height, box: el.getBoundingClientRect().height };
    });
    expect(textBounds.text).toBeLessThanOrEqual(textBounds.box);
    await expect(row.getByText("フォルダ", { exact: true })).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("compact-list.png"), fullPage: true, animations: "disabled" });
    await search(page, "冒険物語");
    await expect(titles(page)).toHaveText([name]);
    await page.locator("#browseSortName").click();
    await expect(page.locator("#loadingOverlay")).toBeHidden();
    await expect(titles(page)).toHaveText([name]);
    await page.getByRole("button", { name: "クリア", exact: true }).click();
    await expect(titles(page)).toHaveCount(4);
    await page.locator("#thumbsToggle").check();
    await expect(page.locator("#dirGrid a.card")).toHaveCount(4);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const [theme, width] of [["light", 1280], ["dark", 390]]) {
  test(`${theme}・幅${width}pxで検索操作が収まりサムネイル切替でも条件を維持する`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript((value) => localStorage.setItem("settings_theme", value), theme);
    await serve(page);
    await page.goto("/review#path=&q=作品&sort=mtime-desc");
    await expect(titles(page)).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`browse-list-${theme}.png`), fullPage: true, animations: "disabled" });
    await page.locator("#thumbsToggle").check();
    await expect(page.locator("#dirGrid a.card")).toHaveCount(3);
    await expect(titles(page)).toHaveText(["作品10", "作品2", "ＡＢＣ作品"]);
    await expect(page.locator("#browseQuery")).toHaveValue("作品");
    await expect(page.getByRole("button", { name: "検索", exact: true })).toBeInViewport();
    await expect(page.locator("#browseSort")).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`browse-${theme}.png`), fullPage: true, animations: "disabled" });
  });
}

test("画像だけの書庫直下でも一覧に戻って読み直せる", async ({ page }) => {
  await serve(page, { rootPath: path.join(root, "作品2") });
  await page.goto("/review");
  await expect(page.locator("#readerView")).toBeVisible();
  await page.locator("#btnCloseReader").click();
  await expect(page.locator("#browseView")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "直下の画像 1 枚を読む" }).click();
  await expect(page.locator("#readerView")).toBeVisible();
  await page.locator("#btnCloseReader").click();
  await expect(page.locator("#browseView")).toBeVisible();
});

function addVolumes() {
  for (const name of ["第1巻", "第2巻", "第10巻", "別作品 第3巻", "資料"]) {
    const dir = path.join(root, "旅の記録", name);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 5; i++) fs.writeFileSync(path.join(dir, i + ".jpg"), "fixture");
  }
}

test("最近読んだ作品から続きへ戻り、履歴だけを個別削除・停止・全削除できる", async ({ page }, testInfo) => {
  addVolumes();
  await page.setViewportSize({ width: 320, height: 680 });
  await page.addInitScript(() => localStorage.setItem("settings_theme", "dark"));
  const requests = await serve(page);
  await page.goto("/review#mode=read&path=旅の記録/第2巻");
  const progress = page.locator("#readerProgress");
  await expect(progress).toHaveText("1 / 5");
  await page.keyboard.press("j");
  await expect(progress).toHaveText("2 / 5");
  await page.goto("/review#path=");
  const summary = page.locator("#recentReads summary");
  await summary.click();
  const rows = page.locator("#recentList li");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText(["旅の記録 / 第2巻"]);
  await expect(rows.locator("small")).toContainText("2 / 5 ページ");
  await expect(rows.locator("small")).toHaveText(/\d+:\d\d/);
  expect(requests).toHaveLength(2);
  await page.locator('#dirGrid a[data-path="作品2"]').click();
  await expect(progress).toHaveText("1 / 1");
  await page.locator("#btnCloseReader").click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("作品2");
  await page.screenshot({ path: testInfo.outputPath("recent.png") });
  await rows.last().locator("a").click();
  await expect(progress).toHaveText("2 / 5");
  await page.keyboard.press("j");
  await expect(progress).toHaveText("3 / 5");
  await page.locator("#btnCloseReader").click();
  await expect(rows.first()).toContainText("3 / 5 ページ");
  await rows.first().getByRole("button").click();
  await expect(rows).toHaveCount(1);
  await page.locator("#recentEnabled").uncheck();
  await page.reload();
  await summary.click();
  await expect(page.locator("#recentEnabled")).not.toBeChecked();
  await page.goto("/review#mode=read&path=旅の記録/第2巻");
  await expect(progress).toHaveText("3 / 5");
  await page.goto("/review#path=");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("作品2");
  await page.locator("#recentEnabled").check();
  page.once("dialog", dialog => dialog.dismiss());
  await page.locator("#recentClear").click();
  await expect(rows).toHaveCount(1);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#recentClear").click();
  await expect(rows).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#recentCount")).toHaveText("0件");
  expect(await page.evaluate(() => localStorage.getItem("review.progress.旅の記録/第2巻"))).toBe("2");
});

for (const mode of ["vertical", "horizontal", "paged"]) {
  test(`前巻・次巻は絞り込みや並び順に依存せず、巻をまたいでも元の一覧に戻れる (${mode})`, async ({ page }, testInfo) => {
    addVolumes();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(mode => {
      localStorage.setItem("review.scrollAxis", mode === "vertical" ? "vertical" : "horizontal");
      localStorage.setItem("review.horizontalMode", mode === "paged" ? "paged" : "scroll");
    }, mode);
    const requests = await serve(page);
    await page.goto("/review#path=旅の記録&q=第2巻&sort=name-desc");
    const origin = page.url();
    await expect(titles(page)).toHaveText(["第2巻"]);
    await titles(page).click();
    const progress = page.locator("#readerProgress");
    await expect(progress).toHaveText("1 / 5");
    await page.keyboard.press("End");
    await expect(progress).toHaveText("5 / 5");
    if (mode === "paged") await page.mouse.click(30, 400);
    else await page.locator("#btnReaderFinish").click();
    const next = page.locator("#btnNextVolume");
    const previous = page.locator("#btnPrevVolume");
    await expect(next).toHaveText(/次巻\s+第10巻/);
    await expect(previous).toHaveText(/前巻\s+第1巻/);
    expect(requests.at(-1).searchParams.has("thumbs")).toBe(false);
    await page.screenshot({ path: testInfo.outputPath("finish.png") });
    await next.click();
    await expect(page.locator("#readerTitle")).toHaveText("第10巻");
    await expect(progress).toHaveText("1 / 5");
    await progress.click();
    await expect(previous).toHaveText(/前巻\s+第2巻/);
    await expect(next).toBeHidden();
    await previous.click();
    await expect(page.locator("#readerTitle")).toHaveText("第2巻");
    await expect(page.locator('.page[data-index="4"] img')).toBeInViewport();
    await expect(progress).toHaveText("5 / 5");
    // WebKit の locator.click() による固定バーの中央寄せを避け、画面上の位置を押す。
    const rect = await progress.boundingBox();
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await expect(page.locator("#readerPageJumpValue")).toHaveText("5 / 5");
    await page.getByRole("button", { name: "一覧に戻る" }).click();
    await expect(page).toHaveURL(origin);
    await expect(titles(page)).toHaveText(["第2巻"]);
  });
}

test("移動先に画像がないときと巻移動を中断したときは元のページを保持する", async ({ page }) => {
  addVolumes();
  fs.mkdirSync(path.join(root, "旅の記録", "第3巻"));
  await serve(page);
  await page.goto("/review#mode=read&path=旅の記録/第2巻&i=2");
  await page.locator("#readerProgress").click();
  await page.locator("#btnNextVolume").click();
  await expect(page.locator("#readerVolumeStatus")).toContainText("読める画像がありません");
  const previous = page.locator("#btnPrevVolume");
  await expect(previous).toBeEnabled();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route("**/review/api/browse?*", async route => {
    await gate;
    await route.fallback();
  });
  await previous.click();
  await expect(previous).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.locator("#readerPageJumpDialog")).toBeHidden();
  release();
  await page.keyboard.press("j");
  await expect(page.locator("#readerProgress")).toHaveText("4 / 5");
  await expect(page.locator("#readerTitle")).toHaveText("第2巻");
});

test("本棚は名前順でも日付順でも装飾アイコンを表示せず、検索と一覧のキーボード操作を続けられる", async ({ page }) => {
  fs.mkdirSync(path.join(root, "一般コミック", "シリーズ"), { recursive: true });
  const requests = await serve(page);
  await page.goto("/review");
  const shelf = page.locator('#dirGrid a[data-path="一般コミック"]');
  await expect(shelf).toBeVisible();
  await expect(page.locator("#dirGrid svg, #dirGrid img")).toHaveCount(0);
  await page.locator("#browseSortDate").click();
  await expect(shelf.locator(".modified-date")).toBeVisible();
  await expect(page.locator("#dirGrid svg, #dirGrid img")).toHaveCount(0);
  await page.locator("#browseSortName").click();
  await expect(shelf.locator(".modified-date")).toHaveCount(0);
  expect(requests[0].searchParams.has("thumbs")).toBe(false);
  await page.keyboard.press("/");
  const query = page.locator("#browseQuery");
  await expect(query).toBeFocused();
  await query.fill("コミック");
  await query.press("Enter");
  await expect(titles(page)).toHaveText(["一般コミック"]);
  await shelf.press("Enter");
  await expect(titles(page)).toHaveText(["シリーズ"]);
  await page.goBack();
  await expect(shelf).toBeFocused();
  await expect(shelf).toHaveAttribute("data-returned", "");
  await page.keyboard.press("/");
  await query.press("Escape");
  await expect(titles(page)).toHaveCount(4);
  await expect(query).toHaveValue("");
});

test("ピン留めした深い階層に本棚から移動し、フォルダがなくなっても解除できる", async ({ page }) => {
  const name = "特集 & 資料 #1";
  const folder = path.join(root, "一般コミック", name);
  fs.mkdirSync(folder, { recursive: true });
  await page.setViewportSize({ width: 320, height: 680 });
  await serve(page);
  await page.goto("/review#path=" + encodeURIComponent("一般コミック/" + name));
  const pin = page.locator("#pinFolder");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await page.locator("#brandLink").click();
  await page.reload();
  const shortcut = page.locator("#pinList a");
  await expect(shortcut).toHaveText("一般コミック / " + name);
  await shortcut.click();
  await expect(page.locator("#browseTitle")).toHaveText(name);
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await page.goBack();
  await expect(shortcut).toBeVisible();
  await page.route("**/review/api/browse?*", route =>
    route.fulfill({ status: 404, json: { error: "not_found" } }), { times: 1 });
  await shortcut.click();
  await expect(page.locator("#browseStatus")).toContainText("見つかりません");
  await page.goBack();
  await page.locator("#pinList button").click();
  await page.reload();
  await expect(titles(page)).toHaveCount(4);
  await expect(page.locator("#pins")).toBeHidden();
});

test("履歴を開かずに読みかけの巻を再開し、記録停止中や最終ページでは再開ボタンを隠す", async ({ page }) => {
  addVolumes();
  await page.setViewportSize({ width: 320, height: 660 });
  await serve(page);
  await page.goto("/review#mode=read&path=旅の記録/第2巻&i=2");
  await expect(page.locator("#readerSeries")).toHaveText("旅の記録");
  await expect(page.locator("#readerProgress")).toHaveText("3 / 5");
  await page.goto("/review#path=");
  const resume = page.locator("#resumeRead");
  await expect(resume).toBeVisible();
  await expect(page.locator("#recentPanel")).toBeHidden();
  await expect(page.locator("#topbar")).not.toContainText("旅の記録");
  const brand = await page.locator("#brandLink").boundingBox();
  expect((await resume.boundingBox()).x).toBeGreaterThanOrEqual(brand.x + brand.width);
  await page.locator("#recentReads summary").click();
  await page.locator("#recentEnabled").uncheck();
  await expect(resume).toBeHidden();
  await page.locator("#recentEnabled").check();
  await page.locator("#recentReads summary").click();
  await resume.click();
  await expect(page.locator("#readerView")).toBeVisible();
  await expect(page.locator("#readerProgress")).toHaveText("3 / 5");
  await page.keyboard.press("End");
  await expect(page.locator("#readerProgress")).toHaveText("5 / 5");
  await page.keyboard.press("Escape");
  await expect(titles(page)).toHaveCount(4);
  await expect(resume).toBeHidden();
});

test("長い混在一覧は先頭へ戻り、下まで移動せずに画像を読める", async ({ page }) => {
  const mixed = path.join(root, "混在");
  fs.mkdirSync(mixed);
  fs.writeFileSync(path.join(mixed, "表紙.jpg"), "fixture");
  for (let i = 0; i < 125; i++) fs.mkdirSync(path.join(mixed, "作品" + i));
  await serve(page);
  await page.goto("/review#path=混在");
  await expect(titles(page)).toHaveCount(125);
  await page.evaluate(() => window.scrollTo(0, 2300));
  await page.getByRole("button", { name: "一覧の先頭へ" }).click();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  await expect(page.locator("#jumpToImages")).toBeInViewport();
  await page.locator("#jumpToImages").click();
  await expect(page.locator("#readerProgress")).toHaveText("1 / 1");
  await page.locator("#btnCloseReader").click();
  await expect(titles(page)).toHaveCount(125);
});
