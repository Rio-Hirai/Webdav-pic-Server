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
    await page.waitForTimeout(500);

    const workLinks = page.locator("#dirGrid a.list-row, #dirGrid a.card");
    await expect(workLinks.first()).toBeVisible({ timeout: 15_000 });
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
    await page.waitForTimeout(500);

    await expect(
      page.locator("#dirGrid a.list-row, #dirGrid a.card").first()
    ).toBeVisible({ timeout: 15_000 });

    await page.evaluate(() => window.scrollTo(0, 1200));
    await page.waitForTimeout(200);
    const savedY = await page.evaluate(() => window.scrollY);
    expect(savedY).toBeGreaterThan(400);

    await clickVisibleFolder(page);
    await page.waitForTimeout(500);
    await expect(page.locator("#browseView")).toBeVisible();
    const childY = await page.evaluate(() => window.scrollY);
    expect(childY).toBeLessThan(40);

    await page.goBack();
    await page.waitForTimeout(800);

    await expect(page.locator("#browseView")).toBeVisible();
    const restoredY = await page.evaluate(() => window.scrollY);
    expect(Math.abs(restoredY - savedY)).toBeLessThan(80);
  });
});
