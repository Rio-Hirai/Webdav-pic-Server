/**
 * 作品プレビュー UI の見た目・操作を Playwright で検証する。
 * 前提: 対象サーバーが PLAYWRIGHT_BASE_URL（既定 http://127.0.0.1:8080）で起動済み。
 */
const { test, expect } = require("@playwright/test");

test.describe("作品プレビュー topbar", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("設定アイコンボタンが flex 中央揃えになっている", async ({ page }) => {
    await page.goto("/review");
    const settings = page.locator('a.icon-btn[href="/setting"]');
    await expect(settings).toBeVisible();

    const metrics = await settings.evaluate((el) => {
      const style = getComputedStyle(el);
      const btn = el.getBoundingClientRect();
      const glyph = el.querySelector(".icon-glyph");
      const g = glyph
        ? glyph.getBoundingClientRect()
        : el.getBoundingClientRect();
      return {
        display: style.display,
        alignItems: style.alignItems,
        justifyContent: style.justifyContent,
        btnCx: btn.left + btn.width / 2,
        btnCy: btn.top + btn.height / 2,
        glyphCx: g.left + g.width / 2,
        glyphCy: g.top + g.height / 2,
        btnW: btn.width,
        btnH: btn.height,
      };
    });

    expect(["inline-flex", "flex"]).toContain(metrics.display);
    expect(metrics.alignItems).toBe("center");
    expect(metrics.justifyContent).toBe("center");
    expect(Math.abs(metrics.btnCx - metrics.glyphCx)).toBeLessThan(2.5);
    expect(Math.abs(metrics.btnCy - metrics.glyphCy)).toBeLessThan(3.5);
    expect(metrics.btnW).toBeGreaterThan(30);
    expect(metrics.btnH).toBeGreaterThan(30);
  });

  test("スマホでブランド名が省略されず全文表示される", async ({ page }) => {
    await page.goto("/review");
    const brand = page.locator(".brand");
    await expect(brand).toBeVisible();
    await expect(brand).toHaveText("作品プレビュー");

    const info = await brand.evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        maxWidth: cs.maxWidth,
        overflow: cs.overflow,
        textOverflow: cs.textOverflow,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      };
    });
    expect(info.maxWidth === "none" || info.maxWidth === "0px").toBeTruthy();
    // 省略されていない（全文が描画幅に収まる）
    expect(info.scrollWidth).toBeLessThanOrEqual(info.clientWidth + 1);
  });

  test("操作アイコン群が画面右端寄りに配置されている", async ({ page }) => {
    await page.goto("/review");
    const gap = await page.evaluate(() => {
      const icons = document.querySelector(".topbar-icons");
      const r = icons.getBoundingClientRect();
      return window.innerWidth - r.right;
    });
    expect(gap).toBeLessThan(24);
    expect(gap).toBeGreaterThanOrEqual(0);
  });

  test("テーマ・戻る・設定が同一行のアイコン群に収まる", async ({ page }) => {
    await page.goto("/review");
    const firstDir = page.locator("#dirGrid a.list-row, #dirGrid a.card").first();
    await expect(firstDir).toBeVisible({ timeout: 15_000 });
    await firstDir.click();
    await page.waitForTimeout(400);

    const theme = page.locator("#themeToggle");
    const back = page.locator("#btnBack");
    const settings = page.locator('a.icon-btn[href="/setting"]');
    await expect(theme).toBeVisible();
    await expect(back).toBeVisible();
    await expect(settings).toBeVisible();

    const tops = await Promise.all(
      [theme, back, settings].map((loc) =>
        loc.evaluate((el) => el.getBoundingClientRect().top)
      )
    );
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(8);
  });
});
