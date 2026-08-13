/**
 * 一覧スクロールの保存・復元を Playwright で検証する。
 * 前提: PLAYWRIGHT_BASE_URL（既定 http://127.0.0.1:8080）でサーバー起動済み。
 */
const { test, expect } = require("@playwright/test");

/** 現在のビューポート内にあるフォルダリンクをクリック（scroll-into-view で位置が壊れるのを防ぐ） */
async function clickVisibleFolder(page) {
  await page.evaluate(() => {
    const links = [
      ...document.querySelectorAll("#dirGrid a.list-row, #dirGrid a.card"),
    ];
    const hit = links.find((a) => {
      const r = a.getBoundingClientRect();
      return r.top >= 80 && r.top <= 700;
    });
    if (!hit) throw new Error("ビューポート内にフォルダがありません");
    hit.click();
  });
}

/**
 * 段階描画が落ち着き、スクロール可能な高さになるまで待つ。
 * 先頭チャンク直後に scrollTo すると高不足で scrollY=0 のままになるため。
 */
async function waitForBrowseListReady(
  page,
  { minCount = 40, minHeight = 2000 } = {}
) {
  await expect(
    page.locator("#dirGrid a.list-row, #dirGrid a.card").first()
  ).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForFunction(
    ({ minCount: mc, minHeight: mh }) => {
      const n = document.querySelectorAll(
        "#dirGrid a.list-row, #dirGrid a.card"
      ).length;
      const h = document.body.scrollHeight;
      const status = document.getElementById("browseStatus");
      const busy = status && /読み込み中/.test(status.textContent || "");
      return !busy && n >= mc && h >= mh;
    },
    { minCount, minHeight },
    { timeout: 30_000 }
  );
}

test.describe("作品プレビュー browse scroll", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("親一覧を下までスクロールしてから作品フォルダへ入っても先頭に戻る", async ({
    page,
  }) => {
    await page.goto("/review");

    const category = page
      .locator("#dirGrid a.list-row, #dirGrid a.card")
      .filter({ hasText: "一般コミック" })
      .first();
    await expect(category).toBeVisible({ timeout: 15_000 });
    await category.click();

    await waitForBrowseListReady(page);
    const workLinks = page.locator("#dirGrid a.list-row, #dirGrid a.card");
    const count = await workLinks.count();
    expect(count).toBeGreaterThan(5);

    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(200);
    const scrolledY = await page.evaluate(() => window.scrollY);
    expect(scrolledY).toBeGreaterThan(200);

    await clickVisibleFolder(page);
    await page.waitForTimeout(600);

    await expect(page.locator("#browseView")).toBeVisible();
    await expect(page.locator("#readerView")).toBeHidden();

    const y = await page.evaluate(() => window.scrollY);
    expect(y).toBeLessThan(40);
  });

  test("history.back で親一覧のスクロール位置を復元する", async ({ page }) => {
    await page.goto("/review");

    const category = page
      .locator("#dirGrid a.list-row, #dirGrid a.card")
      .filter({ hasText: "一般コミック" })
      .first();
    await expect(category).toBeVisible({ timeout: 15_000 });
    await category.click();

    await waitForBrowseListReady(page);

    // 段階描画完了後も稀にレイアウト確定前があるため、到達するまで scroll を繰り返す
    const savedY = await page.evaluate(async () => {
      for (let i = 0; i < 20; i++) {
        window.scrollTo(0, 1200);
        await new Promise((r) => requestAnimationFrame(r));
        if (window.scrollY >= 400) return window.scrollY;
      }
      return window.scrollY;
    });
    expect(savedY).toBeGreaterThan(400);

    await clickVisibleFolder(page);
    await page.waitForTimeout(500);
    await expect(page.locator("#browseView")).toBeVisible();
    const childY = await page.evaluate(() => window.scrollY);
    expect(childY).toBeLessThan(40);

    await page.goBack();
    await waitForBrowseListReady(page, { minCount: 40, minHeight: 1500 });
    await page.waitForTimeout(300);

    await expect(page.locator("#browseView")).toBeVisible();
    const restoredY = await page.evaluate(() => window.scrollY);
    expect(Math.abs(restoredY - savedY)).toBeLessThan(80);
  });
});
