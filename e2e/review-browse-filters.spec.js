// 実際の一覧APIロジックとUIを一時フォルダで検証。稼働サーバー・実データは不要。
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

async function serve(page, { maxList = 1280, delayQuery = "" } = {}) {
  const assets = {
    "/review": "public/review.html",
    "/review/js/review.js": "public/js/review.js",
    "/review/js/review-load-queue.js": "public/js/review-load-queue.js",
    "/review/css/review.css": "public/css/review.css",
  };
  const requests = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (assets[url.pathname]) {
      return route.fulfill({ path: path.join(__dirname, "..", assets[url.pathname]) });
    }
    if (url.pathname === "/review/api/browse") {
      requests.push(url);
      const query = url.searchParams.get("q") || "";
      const json = await browseDirectory({
        rootPath: root,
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
