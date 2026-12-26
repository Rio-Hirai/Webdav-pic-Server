const { test: base, expect } = require("@playwright/test");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");

const test = base.extend({
  settingsServer: async ({}, use, info) => {
    const repo = path.resolve(__dirname, "..");
    const directory = info.outputPath("settings-server");
    const archive = path.join(directory, "archive");
    const configFile = path.join(directory, "config.json");
    await fs.mkdir(archive, { recursive: true });
    await Promise.all([
      fs.cp(path.join(repo, ".core"), path.join(directory, ".core"), { recursive: true }),
      fs.cp(path.join(repo, "public"), path.join(directory, "public"), { recursive: true }),
      fs.writeFile(configFile, JSON.stringify({
        PORT: 0,
        ROOT_PATH: archive,
        DEFAULT_QUALITY: 65,
        PHOTO_SIZE: 671,
        CACHE_TTL_MS: 60_125,
        CACHE_MIN_SIZE: 1025,
        PRELOAD_CONCURRENCY: 24,
        WEBP_REDUCTION_EFFORT: 3,
        MAGICK_PATH: "file-magick",
      })),
    ]);

    const child = spawn(process.execPath, [
      "--localstorage-file=" + path.join(directory, "local-storage"),
      "-e",
      'require("./.core/webdav").startWebDAV(null, (server) => process.send(server.address().port));',
    ], {
      cwd: directory,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: process.env.PATH,
        NODE_PATH: path.join(repo, "node_modules"),
        WEBDAV_LISTEN_HOST: "127.0.0.1",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      windowsHide: true,
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    try {
      const port = await new Promise((resolve, reject) => {
        child.once("message", resolve);
        child.once("error", reject);
        child.once("close", (code) => reject(new Error(`Settings fixture exited (${code})\n${errors}`)));
      });
      await use({ url: `http://127.0.0.1:${port}`, archive, configFile });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  },
});

async function openSettings(page, server) {
  await page.goto(server.url + "/setting");
  await expect(page.locator("#settingsForm")).not.toHaveAttribute("inert");
}

test("フォームの範囲をサーバーと揃え、保存した確定値と並行変更を再表示する", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const quality = page.locator("#DEFAULT_QUALITY");
  const photoSize = page.locator("#PHOTO_SIZE");
  const cacheTTL = page.locator("#CACHE_TTL_MS");
  const cacheMinSize = page.locator("#CACHE_MIN_SIZE");
  for (const key of ["MAGICK_PATH", "RATE_LIMIT_QUEUE_SIZE", "STACK_MAX_SIZE", "STACK_PROCESSING_DELAY_MS"]) {
    await expect(page.locator("#" + key)).toHaveCount(0);
    const response = await page.request.post(settingsServer.url + "/setting/save", { data: { [key]: "1" } });
    expect(response.status()).toBe(400);
  }
  const save = page.locator("#btnSaveFixed");

  await expect(quality).toHaveAttribute("min", "10");
  await expect(quality).toHaveValue("65");
  await expect(photoSize).toHaveValue("671");
  await expect(cacheTTL).toHaveAttribute("min", "60");
  await expect(cacheTTL).toHaveAttribute("max", "86400");
  await expect(cacheTTL).toHaveValue("60.125");
  await expect(cacheMinSize).toHaveValue("1.0009765625");
  await expect(page.locator("#PRELOAD_CONCURRENCY")).toHaveValue("24");
  await cacheTTL.fill("59");
  await save.click();
  await expect(page.locator("#statusPopupContainer")).toContainText("キャッシュ有効期限の入力を確認");
  await expect(cacheTTL).toBeFocused();
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8")).CACHE_TTL_MS).toBe(60_125);

  const apiResult = await page.request.post(settingsServer.url + "/setting/save", {
    data: { DEFAULT_QUALITY: 5, PHOTO_SIZE: 777 },
  });
  expect(apiResult.status()).toBe(200);
  expect(await apiResult.text()).toBe("OK");
  await cacheTTL.fill("61.125");
  await save.click();
  await expect(cacheTTL).toHaveValue("61.125");
  await expect(photoSize).toHaveValue("777");
  await expect(quality).toHaveValue("65");
  await expect(save).toBeDisabled();
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8"))).toMatchObject({
    DEFAULT_QUALITY: 65,
    PHOTO_SIZE: 777,
    CACHE_TTL_MS: 61_125,
    CACHE_MIN_SIZE: 1025,
    PRELOAD_CONCURRENCY: 24,
    MAGICK_PATH: "file-magick",
  });
});

test("画像テンプレートは圧縮欄を切り替え、保存や再読込後も確定値と一致するものを示す", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const selected = page.locator('#IMAGE_TEMPLATE [aria-pressed="true"]');
  await expect(selected).toHaveCount(0);
  const mode = page.locator("#IMAGE_MODE");
  const fastEffort = page.locator("#WEBP_EFFORT_FAST");
  const balancedEffort = page.locator("#WEBP_EFFORT");
  const save = page.locator("#btnSaveFixed");
  await expect(balancedEffort).toBeVisible();
  await expect(fastEffort).toBeHidden();
  await expect(page.locator("#WEBP_REDUCTION_EFFORT")).toHaveCount(0);
  const rejected = await page.request.post(settingsServer.url + "/setting/save", {
    data: { WEBP_REDUCTION_EFFORT: 0 },
  });
  expect(rejected.status()).toBe(400);

  await page.locator('[data-template="small"]').click();
  await expect(mode).toHaveValue("1");
  await expect(page.locator("#PHOTO_SIZE_VAL")).toHaveValue("720");
  await expect(page.locator("#DEFAULT_QUALITY_VAL")).toHaveValue("30");
  await expect(fastEffort).toBeVisible();
  await expect(balancedEffort).toBeHidden();
  await save.click();
  await expect(page.locator("#status")).toHaveText("保存しました");
  await expect(selected).toHaveAttribute("data-template", "small");
  await expect(mode).toHaveValue("1");
  await expect(fastEffort).toBeVisible();
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8"))).toMatchObject({
    IMAGE_MODE: 1, PHOTO_SIZE: 720, DEFAULT_QUALITY: 30, WEBP_REDUCTION_EFFORT: 3,
  });

  await page.locator('[data-template="large"]').click();
  await expect(mode).toHaveValue("3");
  await expect(fastEffort).toBeHidden();
  await expect(balancedEffort).toBeHidden();
  await page.locator("#btnLoadFixed").click();
  await page.locator("#closeChanges").click();
  await expect(selected).toHaveAttribute("data-template", "large");
  await page.locator("#btnLoadFixed").click();
  await page.locator("#confirmChanges").click();
  await expect(selected).toHaveAttribute("data-template", "small");
  await expect(mode).toHaveValue("1");
  await expect(fastEffort).toBeVisible();
  await expect(save).toBeDisabled();
});

test("ポートとルートの保存済み差分を再読込後も表示する", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const notice = page.locator("#restartNotice");
  const port = page.locator("#PORT");
  const root = page.locator("#ROOT_PATH");
  const save = page.locator("#btnSaveFixed");
  await expect(notice).toBeHidden();

  const nextRoot = path.join(settingsServer.archive, "next");
  await port.fill("1902");
  await root.fill(nextRoot);
  await save.click();
  await expect(notice).toHaveText(/再起動後に反映.*待ち受けポート番号、ルートパス/);
  await page.locator("#btnLoadFixed").click();
  await expect(page.locator("#settingsForm")).not.toHaveAttribute("inert");
  await expect(port).toHaveValue("1902");
  await expect(root).toHaveValue(nextRoot);
  await expect(notice).toBeVisible();

  await port.fill("0");
  await root.fill(settingsServer.archive);
  await expect(port).toHaveValue("0");
  await save.click();
  await expect(notice).toBeHidden();
  await expect(save).toBeDisabled();
});

test("部分取得の件数と実転送量を表示し、既存の統計レスポンスも扱う", async ({ page, settingsServer }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let totals = { requests: 3, savedBytes: 1024, partialRequests: 2, partialBytes: 512 };
  await page.route("**/setting/stats", (route) => route.fulfill({ json: { totals } }));
  await openSettings(page, settingsServer);
  await expect(page.locator("#statsPartialRequests")).toHaveText("2件");
  await expect(page.locator("#statsPartialBytes")).toHaveText("転送 512 B");
  await expect(page.locator("#statsSavedBytes")).toHaveText("1.00 KB");
  totals = { requests: 3, savedBytes: 1024 };
  await page.locator("#statsRefresh").click();
  await expect(page.locator("#statsPartialRequests")).toHaveText("0件");
  await expect(page.locator("#statsPartialBytes")).toHaveText("転送 0 B");
});

test("保存後の再取得だけが失敗した場合は再読込で復帰する", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const stateRequest = "**/setting/state";
  await page.route(stateRequest, (route) => route.fulfill({ status: 500 }), { times: 1 });
  await page.locator("#MAX_LIST").fill("321");
  await page.locator("#btnSaveFixed").click();

  await expect(page.locator("#statusPopupContainer")).toContainText("保存済みの設定を取得できませんでした");
  await expect(page.locator("#btnSaveFixed")).toBeDisabled();
  await expect(page.locator("#settingsForm")).toHaveAttribute("inert", "");
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8")).MAX_LIST).toBe(321);

  await page.locator("#btnLoadFixed").click();
  await expect(page.locator("#MAX_LIST")).toHaveValue("321");
  await expect(page.locator("#settingsForm")).not.toHaveAttribute("inert");
});

test("数値入力・スライダー・変更一覧が連動し、戻した項目を送信しない", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const size = page.locator("#PHOTO_SIZE_VAL");
  const quality = page.locator("#DEFAULT_QUALITY");
  await size.fill("812");
  await expect(page.locator("#PHOTO_SIZE")).toHaveValue("812");
  await quality.press("ArrowRight");
  await expect(page.locator("#DEFAULT_QUALITY_VAL")).toHaveValue("66");
  const changes = page.locator("#showChanges");
  await expect(changes).toHaveText("未保存 2 件");
  await changes.press("Enter");
  await expect(page.locator("#closeChanges")).toBeFocused();
  await expect(page.locator("#changesList")).toContainText("671 px → 812 px");
  await page.keyboard.press("Tab");
  await expect(page.locator("#confirmChanges")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  const undo = page.getByRole("button", { name: "リサイズ基準を元に戻す" });
  await expect(undo).toBeFocused();
  expect(await undo.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(size).toHaveValue("671");
  await expect(page.locator("#changesList li")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(changes).toBeFocused();
  const request = page.waitForRequest("**/setting/save");
  await page.keyboard.press("Control+s");
  expect((await request).postDataJSON()).toEqual({ DEFAULT_QUALITY: 66 });
  await expect(page.locator("#status")).toHaveText("保存しました");
  await expect(changes).toBeHidden();
});

test("無効化する前に編集した子項目が不正なら、値を直すまで保存しない", async ({ page, settingsServer }) => {
  await openSettings(page, settingsServer);
  const quality = page.locator("#DEFAULT_QUALITY_VAL");
  await quality.fill("9");
  await page.locator("#IMAGE_CONVERSION_ENABLED").press("Space");
  await expect(quality).toBeHidden();
  await page.locator("#btnSaveFixed").click();
  await expect(quality).toBeFocused();
  await expect(quality).toHaveAttribute("aria-invalid", "true");
  await expect(page.locator("#statusPopupContainer")).toContainText("10〜100");
  await quality.selectText();
  await page.keyboard.type("75");
  await expect(quality).toHaveValue("75");
  await page.locator("#btnSaveFixed").click();
  await expect(page.locator("#status")).toHaveText("保存しました");
  await expect(quality).toBeHidden();
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8"))).toMatchObject({
    DEFAULT_QUALITY: 75, IMAGE_CONVERSION_ENABLED: false,
  });
});

test("初回読込と保存の失敗を表示し、入力を保って再試行できる", async ({ page, settingsServer }) => {
  await page.route("**/setting/state", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(settingsServer.url + "/setting");
  const error = page.locator("#statusPopupContainer");
  await expect(error).toContainText("503");
  await expect(page.locator("#settingsForm")).toHaveAttribute("inert", "");
  await page.locator("#btnLoadFixed").click();
  await expect(page.locator("#settingsForm")).not.toHaveAttribute("inert");
  await expect(error).toBeHidden();
  await page.locator("#COMPRESSION_THRESHOLD_VAL").fill("0.325");
  await expect(page.locator("#COMPRESSION_THRESHOLD_hint")).toContainText("32.5%");
  await page.route("**/setting/save", (route) => route.fulfill({ status: 500 }), { times: 1 });
  await page.locator("#btnSaveFixed").click();
  await expect(error).toContainText("500");
  await expect(page.locator("#COMPRESSION_THRESHOLD_VAL")).toHaveValue("0.325");
  await page.locator("#showChanges").click();
  await page.locator("#confirmChanges").click();
  await expect(page.locator("#status")).toHaveText("保存しました");
  await expect(error).toBeHidden();
  expect(JSON.parse(await fs.readFile(settingsServer.configFile, "utf8")).COMPRESSION_THRESHOLD).toBe(0.325);
});

test("スマホ幅で各区分に移動し、テーマを保持して統計を安全に更新する", async ({ page, settingsServer }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route("**/setting/stats", (route) => route.fulfill({
    json: { totals: { savedBytes: 1024 }, categories: { "<b>test</b>": { requests: 2 } } },
  }));
  await openSettings(page, settingsServer);
  await expect(page.locator("#statusPopupContainer")).toBeHidden();
  await page.locator("#themeToggle").click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("#settingsForm")).not.toHaveAttribute("inert");
  for (const id of ["zip", "cache", "bolt", "server", "shield", "stats"]) {
    const link = page.locator('nav a[href="#' + id + '"]');
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "location");
    await expect(page.locator("#" + id + "-title")).toBeInViewport();
  }
  await expect(page.locator("#statsCategoryBody th")).toHaveText("<b>test</b>");
  await expect(page.locator("#statsCategoryBody b")).toHaveCount(0);
  await page.route("**/setting/stats", (route) => route.fulfill({ status: 503 }), { times: 1 });
  await page.locator("#statsRefresh").click();
  await expect(page.locator("#statsError")).toBeVisible();
  await page.locator("#statsRefresh").click();
  await expect(page.locator("#statsError")).toBeHidden();
  await expect(page.locator("#statsSavedBytes")).toHaveText("1.00 KB");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("統計の自動更新中も入力と選択範囲、スクロール位置を保つ", async ({ page, settingsServer }) => {
  await page.clock.install();
  let requests = 0;
  await page.route("**/setting/stats", (route) => route.fulfill({
    json: { totals: { requests: ++requests } },
  }));
  await openSettings(page, settingsServer);
  await expect(page.locator("#statsRequestCount")).toHaveText("1件");
  await page.locator('nav a[href="#server"]').click();
  const root = page.locator("#ROOT_PATH");
  await root.fill("D:/テスト用");
  await root.press("Shift+ArrowLeft");
  const selection = () => root.evaluate((el) => [el.selectionStart, el.selectionEnd, scrollY]);
  const before = await selection();
  await page.clock.fastForward(15000);
  await expect(page.locator("#statsRequestCount")).toHaveText("2件");
  await expect(root).toBeFocused();
  await expect(root).toHaveValue("D:/テスト用");
  expect(await selection()).toEqual(before);
  await expect(page.locator("#showChanges")).toHaveText("未保存 1 件");
});
