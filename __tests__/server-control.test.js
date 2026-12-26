const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const execute = promisify(execFile);
const source = path.join(__dirname, "..");
const host = "127.0.0.1";
const scripts = require("../package.json").scripts;

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.listen(0, host, resolve).once("error", reject));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("運用コマンド", () => {
  let fixture;
  let options;
  let nodeArgs;
  let children;
  let responses;

  beforeEach(() => {
    fixture = fs.mkdtempSync(path.join(os.tmpdir(), "webdav-control-"));
    children = [];
    responses = [];
    // 画像配信とプレビューが共有する画質テンプレートも起動時に読み込む。
    for (const entry of ["main.js", ".core", "public/js/image-templates.js", "scripts/server-control.js", "scripts/server-lifecycle.js"]) {
      const target = path.join(fixture, entry);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(path.join(source, entry), target, { recursive: true });
    }
    for (const entry of ["tmp", "archive", "cache"]) fs.mkdirSync(path.join(fixture, entry));
    fs.writeFileSync(path.join(fixture, "archive", "sample.txt"), "sample");
    // 実運用の固定キャッシュパスを初期化する前に一時ディレクトリへ差し替える。
    fs.writeFileSync(path.join(fixture, "cache-fixture.cjs"), [
      'const path = require("node:path");',
      'require("./.core/cache").initializeCacheSystem = () => path.join(__dirname, "cache");',
    ].join("\n"));
    fs.writeFileSync(path.join(fixture, "restart-fixture.cjs"), [
      'const lifecycle = require("./scripts/server-lifecycle");',
      'const { createRestartSchedule, trackServer } = lifecycle;',
      'lifecycle.createRestartSchedule = (options) => createRestartSchedule({',
      '  ...options, notice: 2200, interval: 100, now: () => Date.parse("2026-11-21T03:00:00+09:00"),',
      '});',
      'lifecycle.trackServer = (server) => trackServer(server, Number(process.env.FIXTURE_GRACE_MS));',
    ].join("\n"));
    const temp = path.join(fixture, "tmp");
    options = {
      cwd: fixture,
      env: {
        ...process.env,
        TMP: temp, TEMP: temp, TMPDIR: temp,
        NODE_OPTIONS: "",
        NODE_PATH: path.join(source, "node_modules"),
        WEBDAV_LISTEN_HOST: host,
        SSL_CERT_PATH: "", SSL_KEY_PATH: "",
      },
      windowsHide: true,
    };
    nodeArgs = [`--localstorage-file=${path.join(fixture, "storage")}`];
  });

  afterEach(async () => {
    for (const response of responses) response.destroy();
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(children.map(({ exited }) => exited));
    const resolved = path.resolve(fixture);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
        !path.basename(resolved).startsWith("webdav-control-")) {
      throw new Error(`Refusing to remove unexpected fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { force: true, recursive: true });
  });

  function setConfig(port, overrides = {}) {
    fs.writeFileSync(path.join(fixture, "config.json"), JSON.stringify({
      PORT: port,
      ROOT_PATH: path.join(fixture, "archive"),
      RESTART_ENABLED: false,
      PRELOAD_ENABLED: false,
      IMAGE_CONVERSION_ENABLED: false,
      ...overrides,
    }));
  }

  function start(args) {
    const child = spawn(process.execPath, [...nodeArgs, ...args], {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const exited = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const item = { child, exited, output: () => output };
    children.push(item);
    return item;
  }

  function cli(command) {
    const [node, script, operation] = command.split(" ");
    expect(node).toBe("node");
    return execute(process.execPath, [...nodeArgs, script, operation], { ...options, timeout: 12000 });
  }

  function startWebdav(command = scripts.start, graceMs) {
    const [node, script] = command.split(" ");
    expect(node).toBe("node");
    const args = ["--require", "./cache-fixture.cjs"];
    if (graceMs) {
      options.env.FIXTURE_GRACE_MS = String(graceMs);
      args.push("--require", "./restart-fixture.cjs");
    }
    return start([...args, script]);
  }

  function get(port, filename) {
    return new Promise((resolve, reject) => {
      const request = http.get({ host, port, path: `/${filename}`, agent: false, headers: {
        Connection: "keep-alive",
      }, signal: AbortSignal.timeout(10_000) }, (response) => {
        response.on("error", () => {});
        responses.push(response);
        resolve(response);
      });
      request.once("error", reject);
    });
  }

  async function countBytes(response) {
    let size = 0;
    for await (const chunk of response) size += chunk.length;
    return size;
  }

  async function startLargeTransfer(port) {
    const filename = "transfer.bin";
    const size = 32 * 1024 ** 2;
    const fullPath = path.join(fixture, "archive", filename);
    fs.writeFileSync(fullPath, "");
    fs.truncateSync(fullPath, size);
    const response = await get(port, filename);
    expect(response.statusCode).toBe(200);
    expect(Number(response.headers["content-length"])).toBe(size);
    return { response, size };
  }

  async function startUnrelated(port) {
    const item = start(["-e", `require("node:net").createServer((socket) => {
        socket.on("error", () => {});
        socket.end("unrelated");
      })
      .listen(${port}, ${JSON.stringify(host)}, () => console.log("ready"))`]);
    await waitUntil(() => item.output().includes("ready"), item);
    return item;
  }

  async function waitUntil(check, item) {
    const deadline = Date.now() + 5000;
    do {
      if (await check()) return;
      if (item.child.exitCode !== null || item.child.signalCode !== null) break;
      await delay(75);
    } while (Date.now() < deadline);
    throw new Error(`PID ${item.child.pid} の起動を確認できません: ${item.output()}`);
  }

  async function waitForWebdav(item) {
    await waitUntil(async () => {
      try {
        const { stdout } = await cli(scripts.status);
        return stdout.includes(`PID ${item.child.pid}`);
      } catch (error) {
        if (error.stderr?.includes("使用中")) return false;
        throw error;
      }
    }, item);
  }

  async function unrelatedResponse(port) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, host);
      socket.setTimeout(1500, () => socket.destroy(new Error("接続タイムアウト")));
      socket.once("error", reject);
      let response = "";
      socket.on("data", (chunk) => { response += chunk; });
      socket.once("end", () => resolve(response));
    });
  }

  test("転送直後の通常停止でも統計を保存する", async () => {
    const port = await unusedPort();
    setConfig(port, { IMAGE_CONVERSION_ENABLED: true });
    await require("sharp")({ create: { width: 32, height: 32, channels: 3, background: "blue" } })
      .png().toFile(path.join(fixture, "archive", "page.png"));
    const item = startWebdav();
    await waitForWebdav(item);
    const response = await get(port, "page.png");
    expect(response.statusCode).toBe(200);
    expect(await countBytes(response)).toBeGreaterThan(0);
    await cli(scripts.stop);
    expect((await item.exited).code).toBe(0);
    const stats = JSON.parse(fs.readFileSync(path.join(fixture, "logs", "stats.json"), "utf8"));
    expect(stats.categories.image.requests).toBe(1);
  }, 15000);

  test("設定と実待受を表示し、ポート変更時も対象だけを再起動する", async () => {
    const firstPort = await unusedPort();
    const unrelatedPort = await unusedPort();
    const unrelated = await startUnrelated(unrelatedPort);
    setConfig(firstPort);
    const first = startWebdav();
    await waitForWebdav(first);

    const newPort = await unusedPort();
    setConfig(newPort);
    const { stdout } = await cli(scripts.monitor);
    expect(stdout).toContain(`PID ${first.child.pid}`);
    expect(stdout).toContain(`待受ポート: ${firstPort}`);
    expect(stdout).toContain(`設定ポート: ${newPort}`);
    expect(stdout).toContain("RSS:");

    const [prepare, launch] = scripts.restart.split(" && ");
    await cli(prepare);
    await expect(first.exited).resolves.toEqual({ code: 0, signal: null });
    const replacement = startWebdav(launch);
    await waitForWebdav(replacement);
    expect((await cli(scripts["health:check"])).stdout).toContain(`待受ポート: ${newPort}`);
    expect(replacement.child.pid).not.toBe(first.child.pid);
    expect(await unrelatedResponse(unrelatedPort)).toBe("unrelated");
    expect(unrelated.child.exitCode).toBeNull();

    expect(scripts.stopall).toBe(scripts.stop);
    expect(scripts["stop:all"]).toBe(scripts.stop);

    await cli(prepare);
    await expect(replacement.exited).resolves.toEqual({ code: 0, signal: null });
    const samePortRestart = startWebdav(launch);
    await waitForWebdav(samePortRestart);
    expect((await cli(scripts.status)).stdout).toContain(`待受ポート: ${newPort}`);

    await cli(scripts.stopall);
    await expect(samePortRestart.exited).resolves.toEqual({ code: 0, signal: null });
    expect((await cli(scripts.status)).stdout).toContain("停止中");
    await expect(cli(scripts["health:check"])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("停止中"),
    });
    expect(await unrelatedResponse(unrelatedPort)).toBe("unrelated");
  }, 20000);

  test("設定ポートの別サービスを停止せず、状態確認と再起動を拒否する", async () => {
    const port = await unusedPort();
    const unrelated = await startUnrelated(port);
    setConfig(port);
    expect(await unrelatedResponse(port)).toBe("unrelated");
    for (const name of ["status", "stop", "restart"]) {
      const command = scripts[name].split(" && ")[0];
      const result = await cli(command).catch((error) => error);
      expect({ name, code: result.code, stderr: result.stderr }).toEqual({
        name, code: 1, stderr: expect.stringContaining("使用中"),
      });
    }
    expect(unrelated.child.exitCode).toBeNull();
    expect(await unrelatedResponse(port)).toBe("unrelated");
  }, 15000);

  test("変更先が占有されている間は既存WebDAVも停止しない", async () => {
    const currentPort = await unusedPort();
    const occupiedPort = await unusedPort();
    const unrelated = await startUnrelated(occupiedPort);
    setConfig(currentPort);
    const webdav = startWebdav();
    await waitForWebdav(webdav);

    setConfig(occupiedPort);
    await expect(cli(scripts.restart.split(" && ")[0])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("使用中"),
    });
    expect((await cli(scripts.status)).stdout).toContain(`PID ${webdav.child.pid}`);
    expect(unrelated.child.exitCode).toBeNull();
    expect(await unrelatedResponse(occupiedPort)).toBe("unrelated");
    await cli(scripts.stop);
  }, 15000);

  test("設定値が空でも確認済みのWebDAVを停止できる", async () => {
    setConfig(0);
    const webdav = startWebdav();
    await waitForWebdav(webdav);
    expect((await cli(scripts.status)).stdout).toMatch(/待受ポート: [1-9][0-9]* \(設定ポート: 0\)/);

    setConfig("");
    expect((await cli(scripts.status)).stdout).toContain("設定ポート: 無効");
    await expect(cli(scripts.restart.split(" && ")[0])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("無効"),
    });
    expect(webdav.child.exitCode).toBeNull();
    await cli(scripts.stop);
    await expect(webdav.exited).resolves.toEqual({ code: 0, signal: null });
  }, 15000);

  test("設定が壊れた場合も手動・計画再起動は現在の待受を維持する", async () => {
    const port = await unusedPort();
    setConfig(port, { RESTART_ENABLED: true, RESTART_TIME: "03:00" });
    const webdav = startWebdav(scripts.start, 2500);
    await waitForWebdav(webdav);
    fs.writeFileSync(path.join(fixture, "config.json"), "{");
    const prepare = scripts.restart.split(" && ")[0];
    await expect(cli(prepare)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("config.json") });
    await waitUntil(() => webdav.output().includes("[再起動見送り]"), webdav);
    setConfig(port, { SSL_CERT_PATH: "missing.pem" });
    await expect(cli(prepare)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("TLS") });
    await expect(countBytes(await get(port, "sample.txt"))).resolves.toBe(6);
    await cli(scripts.stop);
  }, 15000);

  test("計画再起動は受付停止後も転送を完了し、同じPIDのまま新しいポートで待ち受ける", async () => {
    const port = await unusedPort();
    const nextPort = await unusedPort();
    setConfig(port, { RESTART_ENABLED: true, RESTART_TIME: "03:00" });
    const webdav = startWebdav(scripts.start, 6500);
    await waitForWebdav(webdav);
    await waitUntil(() => webdav.output().includes("[再起動予告]"), webdav);
    const { response, size } = await startLargeTransfer(port);
    setConfig(nextPort);

    await waitUntil(() => webdav.output().includes("[再起動実行]"), webdav);
    await expect(get(port, "sample.txt")).rejects.toHaveProperty("code", "ECONNREFUSED");
    expect((await cli(scripts.status)).stdout).toContain(`再起動中 PID ${webdav.child.pid}`);
    await expect(cli(scripts["health:check"])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("再起動中"),
    });
    expect(response.complete).toBe(false);
    // 転送の完了待ち中にファイルが壊れても、検証済みの設定で待受を復元する。
    fs.writeFileSync(path.join(fixture, "config.json"), "{");
    await expect(countBytes(response)).resolves.toBe(size);

    await waitUntil(async () => (await cli(scripts.status)).stdout.includes(
      `稼働中 PID ${webdav.child.pid}, 待受ポート: ${nextPort}`), webdav);
    await expect(countBytes(await get(nextPort, "sample.txt"))).resolves.toBe(6);
    setConfig(nextPort);
    expect(webdav.output()).toContain("[再起動機能] 無効");
    expect(webdav.output().match(/\[再起動予告\]/g)).toHaveLength(1);
    const [registry] = fs.readdirSync(path.join(fixture, "tmp"));
    expect(fs.readdirSync(path.join(fixture, "tmp", registry))).toHaveLength(1);
    await cli(scripts.stop);
    await expect(webdav.exited).resolves.toEqual({ code: 0, signal: null });
  }, 20000);

  test("計画再起動での転送待機は期限付きで、待機中の停止要求を優先する", async () => {
    const port = await unusedPort();
    setConfig(port, { RESTART_ENABLED: true, RESTART_TIME: "03:00" });
    const webdav = startWebdav(scripts.start, 2600);
    await waitForWebdav(webdav);
    const { response } = await startLargeTransfer(port);

    await waitUntil(() => webdav.output().includes("[再起動実行]"), webdav);
    await cli(scripts.stop);
    await expect(webdav.exited).resolves.toEqual({ code: 0, signal: null });
    expect(webdav.output()).toContain("転送待機期限");
    expect(webdav.output().match(/WebDAV 起動:/g)).toHaveLength(1);
    await expect(countBytes(response)).rejects.toHaveProperty("code", "ECONNRESET");
  }, 15000);

  test("ポート競合で実際のWebDAVプロセスが異常終了する", async () => {
    const port = await unusedPort();
    const unrelated = await startUnrelated(port);
    setConfig(port);
    const webdav = startWebdav();

    await expect(webdav.exited).resolves.toEqual({ code: 1, signal: null });
    expect(webdav.output()).toContain(`ポート ${port} は既に使用されています`);
    expect(await unrelatedResponse(port)).toBe("unrelated");
  }, 8000);

  test("再待受でポートが競合した場合も監視側に異常終了を伝える", async () => {
    const port = await unusedPort();
    const occupiedPort = await unusedPort();
    const unrelated = await startUnrelated(occupiedPort);
    setConfig(port, { RESTART_ENABLED: true, RESTART_TIME: "03:00" });
    const webdav = startWebdav(scripts.start, 2500);
    await waitForWebdav(webdav);
    setConfig(occupiedPort);

    await expect(webdav.exited).resolves.toEqual({ code: 1, signal: null });
    expect(webdav.output()).toContain(`[再起動実行]`);
    expect(webdav.output()).toContain(`ポート ${occupiedPort} は既に使用されています`);
    expect(await unrelatedResponse(occupiedPort)).toBe("unrelated");
  }, 10000);
});
