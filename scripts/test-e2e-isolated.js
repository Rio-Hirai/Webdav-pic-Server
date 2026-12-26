// Playwright の既存 spec を実書庫なしで実行する。単独の CLI として使う。
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

const root = path.resolve(__dirname, "..");

async function run() {
  const specs = process.argv.slice(2);
  for (const name of specs) {
    if (!/^[a-z0-9-]+$/.test(name) || !fs.existsSync(path.join(root, "e2e", name + ".spec.js"))) {
      throw new Error("e2e/ 配下の spec 名を拡張子なしで指定してください (例: review-topbar)");
    }
  }

  const results = path.join(fs.realpathSync(root), "test-results");
  fs.mkdirSync(results, { recursive: true });
  if (fs.realpathSync(results) !== results) throw new Error("test-results のリンク先は使用しません");
  const runDir = fs.mkdtempSync(path.join(results, "isolated-"));
  const output = path.join(runDir, "results");
  console.log("Playwright output:", output);
  const fixture = fs.mkdtempDisposableSync(path.join(runDir, "server-"));
  try {
    await testWithArchive(fixture.path, output, specs);
  } finally {
    fixture.remove();
  }
}

async function testWithArchive(fixture, output, specs) {
  const archive = path.join(fixture, "archive");
  // 80 件を超える一覧と、開いても読書に自動遷移しない作品フォルダ。
  for (let i = 1; i <= 120; i++) {
    fs.mkdirSync(path.join(archive, "一般コミック", "作品" + i, "第1巻"), { recursive: true });
  }
  for (const name of [".core", "public"]) {
    fs.cpSync(path.join(root, name), path.join(fixture, name), { recursive: true });
  }
  fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({
    PORT: 0, ROOT_PATH: archive, MAX_LIST: 200,
    SSL_CERT_PATH: "", SSL_KEY_PATH: "", SETTINGS_LAN_SUBNET: "",
    WEBDAV_WRITE_ENABLED: false, RATE_LIMIT_ENABLED: false, PRELOAD_ENABLED: false,
  }), { flag: "wx" });

  // config.js は require 時に process.env を更新する。テスト子プロセスの環境は先に分ける。
  const env = { ...process.env };
  const browsers = path.join(os.homedir(), "AppData", "Local", "ms-playwright");
  if (process.platform === "win32" && !env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(browsers)) {
    env.PLAYWRIGHT_BROWSERS_PATH = browsers;
  }
  process.env.WEBDAV_LISTEN_HOST = "127.0.0.1";
  delete process.env.WEBDAV_ADMIN_PASSWORD;
  // main.js を通すと運用キャッシュの掃除が始まるため、コピー側の HTTP 待受だけを使う。
  const { startWebDAV } = require(path.join(fixture, ".core", "webdav.js"));
  const server = await new Promise(resolve => startWebDAV(null, resolve));
  try {
    env.PLAYWRIGHT_BASE_URL = "http://127.0.0.1:" + server.address().port;
    const cli = path.join(root, "node_modules", "@playwright", "test", "cli.js");
    const child = spawn(process.execPath, [
      cli, "test", ...specs.map(name => "[/\\\\]" + name + "\\.spec\\.js$"),
      "--output", output, "--reporter=dot", "--workers=2",
    ], { cwd: root, env, stdio: "inherit", windowsHide: true });
    const [code] = await once(child, "close");
    process.exitCode = code ?? 1;
  } finally {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
