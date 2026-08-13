/**
 * 大量フォルダ一覧の段階描画スモーク。
 * 先頭チャンクが表示され、その後件数が増えることを確認する。
 * 前提: PLAYWRIGHT_BASE_URL（既定 http://127.0.0.1:8080）でサーバー起動済み。
 */
const { test, expect } = require("@playwright/test");

test.describe("作品プレビュー browse chunk render", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("多数フォルダ一覧は先頭から描画され件数が増える", async ({ page }) => {
    await page.goto("/review");

    const rootLinks = page.locator("#dirGrid a.list-row, #dirGrid a.card");
    await expect(rootLinks.first()).toBeVisible({ timeout: 20_000 });

    const category = page
      .locator("#dirGrid a.list-row, #dirGrid a.card")
      .filter({ hasText: "一般コミック" })
      .first();
    await expect(category).toBeVisible({ timeout: 15_000 });
    await category.click();

    const links = page.locator("#dirGrid a.list-row, #dirGrid a.card");
    await expect(links.first()).toBeVisible({ timeout: 30_000 });

    // 先頭チャンクが見えた直後の件数を記録
    const firstCount = await links.count();
    expect(firstCount).toBeGreaterThan(0);

    // 段階描画完了（MAX_LIST 付近まで増える想定）
    await page.waitForFunction(
      (prev) => {
        const n = document.querySelectorAll(
          "#dirGrid a.list-row, #dirGrid a.card"
        ).length;
        return n >= Math.max(prev, 80);
      },
      firstCount,
      { timeout: 30_000 }
    );

    const laterCount = await links.count();
    expect(laterCount).toBeGreaterThanOrEqual(Math.min(firstCount, 80));

    const href = await links.first().getAttribute("href");
    expect(href).toMatch(/^#/);
  });
});
