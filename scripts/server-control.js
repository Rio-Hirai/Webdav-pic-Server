const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { validateRestartSettings } = require("../.core/server-tls");
const { graceMs } = require("./server-lifecycle");

const loopback = "127.0.0.1";
const entry = fs.realpathSync(path.join(__dirname, "..", "main.js"));
const installation = crypto.createHash("sha256").update(entry).digest("hex");
const uid = os.userInfo().uid;
const registry = path.join(os.tmpdir(), `webdav-pc-server-${uid}-${installation}`);
const requestTimeout = 1500;
const exitTimeout = graceMs + 10000;
const activeStates = new Set(["listening", "restarting", "stopping"]);

function privateRegistry() {
  fs.mkdirSync(registry, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(registry);
  if (!stat.isDirectory() || (uid !== -1 && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw new Error("運用情報の保存先を安全に使用できません。");
  }
  return registry;
}

function signature(token, ...parts) {
  return crypto.createHmac("sha256", Buffer.from(token, "hex")).update(parts.join(":")).digest("hex");
}

function matchesSignature(actual, expected) {
  return typeof actual === "string" && /^[0-9a-f]{64}$/.test(actual) &&
    crypto.timingSafeEqual(Buffer.from(actual, "hex"), Buffer.from(expected, "hex"));
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options);
  });
}

async function registerServer({ getStatus, onStop }) {
  const token = crypto.randomBytes(32).toString("hex");
  const filename = path.join(privateRegistry(), `${process.pid}-${crypto.randomUUID()}.json`);
  const control = http.createServer({
    headersTimeout: requestTimeout,
    requestTimeout,
    connectionsCheckingInterval: requestTimeout,
  }, (request, response) => {
    const nonce = request.headers["x-webdav-nonce"];
    const operation = request.url;
    const validOperation = (request.method === "GET" && operation === "/status") ||
      (request.method === "POST" && operation === "/stop");
    if (!validOperation || typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce) ||
        !matchesSignature(request.headers["x-webdav-proof"], signature(token, "request", operation, nonce))) {
      response.writeHead(404, { Connection: "close" }).end();
      return;
    }

    const { port, state } = getStatus();
    const cpu = process.cpuUsage();
    response.writeHead(200, {
      Connection: "close",
      "X-WebDAV-Proof": signature(token, "response", installation, process.pid, port, state, operation, nonce),
      "X-WebDAV-Port": port,
      "X-WebDAV-State": state,
      "X-WebDAV-CPU": cpu.user + cpu.system,
      "X-WebDAV-RSS": process.memoryUsage.rss(),
    });
    if (operation === "/stop") {
      // 応答を送信してから、この待受を所有するプロセス自身が受付停止を開始する。
      response.end(onStop);
    } else {
      response.end();
    }
  });
  control.setTimeout(requestTimeout, (socket) => socket.destroy());
  await listen(control, { host: loopback, port: 0, exclusive: true });
  control.unref();

  const record = {
    entry,
    pid: process.pid,
    controlPort: control.address().port,
    token,
  };
  const temporaryFile = `${filename}.tmp`;
  try {
    fs.writeFileSync(temporaryFile, JSON.stringify(record), { mode: 0o600, flag: "wx" });
    fs.renameSync(temporaryFile, filename);
  } catch (error) {
    fs.rmSync(temporaryFile, { force: true });
    throw error;
  }
  process.once("exit", () => {
    try {
      fs.rmSync(filename, { force: true });
    } catch {
      // 次の運用コマンドが、応答しない登録を回収する。
    }
  });
}

function isPort(value) {
  return Number.isInteger(value) && value > 0 && value <= 65535;
}

function records() {
  const directory = privateRegistry();
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((item) => {
    const match = /^(\d+)-[0-9a-f-]{36}\.json$/.exec(item.name);
    if (!item.isFile() || !match) return [];
    const filename = path.join(directory, item.name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(filename, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    if (record?.entry !== entry || record.pid !== Number(match[1]) || record.pid <= 0 ||
        (record.port !== undefined && !isPort(record.port)) || !isPort(record.controlPort) || typeof record.token !== "string" ||
        !/^[0-9a-f]{64}$/.test(record.token)) {
      throw new Error("運用情報の起動先・PID・ポートを確認できません。");
    }
    return [{ ...record, filename }];
  });
}

function controlRequest(record, operation) {
  const nonce = crypto.randomBytes(16).toString("hex");
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: loopback,
      port: record.controlPort,
      method: operation === "/stop" ? "POST" : "GET",
      path: operation,
      agent: false,
      headers: {
        "X-WebDAV-Nonce": nonce,
        "X-WebDAV-Proof": signature(record.token, "request", operation, nonce),
      },
      signal: AbortSignal.timeout(requestTimeout),
    }, (response) => {
      // 旧バージョンの稼働中プロセスは、登録時のポートを署名対象にしている。
      const legacy = record.port !== undefined;
      const port = legacy ? record.port : Number(response.headers["x-webdav-port"]);
      const state = legacy ? "listening" : response.headers["x-webdav-state"];
      const signedStatus = legacy ? [port] : [port, state];
      const expected = signature(record.token, "response", installation, record.pid, ...signedStatus, operation, nonce);
      const verified = response.statusCode === 200 && isPort(port) && activeStates.has(state) &&
        matchesSignature(response.headers["x-webdav-proof"], expected);
      response.on("end", () => resolve(verified ? { port, state, headers: response.headers } : null));
      response.on("error", reject);
      response.resume();
    });
    request.on("error", (error) => {
      if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") resolve(null);
      else reject(error);
    });
    request.end();
  });
}

async function findServer() {
  const running = [];
  for (const record of records()) {
    const stats = await controlRequest(record, "/status");
    if (stats) {
      running.push({ record, stats });
    } else {
      // 終了イベントを実行できなかった場合も、固有ファイルだけを回収する。
      fs.rmSync(record.filename, { force: true });
    }
  }
  if (running.length > 1) throw new Error("この起動先のサーバーが複数あります。停止対象を特定できません。");
  return running[0];
}

async function canBindPort(port, host) {
  const probe = net.createServer((socket) => socket.destroy());
  try {
    await listen(probe, { port, host, exclusive: true });
  } catch (error) {
    if (error.code === "EADDRINUSE" || error.code === "EACCES") return false;
    throw error;
  }
  await new Promise((resolve) => probe.close(resolve));
  return true;
}

async function hasListener(port, host) {
  const wildcard = !host || host === "0.0.0.0" || host === "::";
  const addresses = wildcard ? [loopback, "::1"] : [host];
  const isListening = (address) => new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    socket.setTimeout(500, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("close", () => resolve(false));
    socket.once("connect", () => {
      resolve(true);
      socket.end();
    });
    socket.resume();
  });
  return (await Promise.all(addresses.map(isListening))).some(Boolean);
}

async function waitForExit(record) {
  const deadline = Date.now() + exitTimeout;
  while (Date.now() < deadline) {
    if (!await controlRequest(record, "/status")) {
      fs.rmSync(record.filename, { force: true });
      return;
    }
    await delay(75);
  }
  throw new Error(`PID ${record.pid} の停止を確認できません。`);
}

async function run(operation) {
  const listenHost = process.env.WEBDAV_LISTEN_HOST || undefined;
  const { getDynamicConfig } = require("../.core/config");
  // 明示的に無効なポートでの再起動は、別ポートへの意図しない切替を避けるため拒否する。
  const configuredPort = operation === "prepare-restart"
    ? validateRestartSettings().settings.PORT
    : (process.env.PORT === undefined ? getDynamicConfig("PORT") : getDynamicConfig("PORT", null));
  const validPort = configuredPort === 0 || isPort(configuredPort);

  const server = await findServer();
  if (!validPort && (operation === "prepare-restart" || !server)) {
    throw new Error("設定ポートが無効です。");
  }
  const portLabel = `設定ポート: ${validPort ? configuredPort : "無効"}`;
  const portInUse = `${portLabel} は使用中です。対象のWebDAVサーバーを確認できません。`;
  if (!server) {
    const occupied = configuredPort !== 0 && (operation === "prepare-restart"
      ? !await canBindPort(configuredPort, listenHost)
      : await hasListener(configuredPort, listenHost));
    if (occupied) throw new Error(portInUse);
    if (operation === "health") throw new Error(`WebDAVサーバーは停止中です (${portLabel})。`);
    console.log(`WebDAVサーバーは停止中です (${portLabel})。`);
    return;
  }

  const { record, stats: { state, port, headers } } = server;
  if (operation === "status" || operation === "monitor" || operation === "health") {
    const status = state === "listening" ? "稼働中" : state === "restarting" ? "再起動中" : "停止処理中";
    if (operation === "health" && state !== "listening") {
      throw new Error(`WebDAVサーバーは${status}です (PID ${record.pid})。`);
    }
    const listenerLabel = state === "listening" ? "待受ポート" : "直前の待受ポート";
    console.log(`WebDAVサーバー${status} PID ${record.pid}, ${listenerLabel}: ${port} (${portLabel})`);
    if (operation === "monitor") {
      const cpuSeconds = (Number(headers["x-webdav-cpu"]) / 1e6).toFixed(2);
      const rssMiB = (Number(headers["x-webdav-rss"]) / 1024 ** 2).toFixed(1);
      console.log(`CPU時間: ${cpuSeconds} s, RSS: ${rssMiB} MiB`);
    }
    return;
  }

  if (operation === "prepare-restart" && configuredPort !== 0 && port !== configuredPort &&
      !await canBindPort(configuredPort, listenHost)) throw new Error(portInUse);
  if (!await controlRequest(record, "/stop")) throw new Error(`PID ${record.pid} への停止要求を確認できません。`);
  await waitForExit(record);
  console.log(`WebDAVサーバーを停止しました (PID ${record.pid}, 待受ポート: ${port})。`);
}

if (require.main === module) {
  const operation = process.argv[2];
  if (!["stop", "prepare-restart", "status", "monitor", "health"].includes(operation)) {
    console.error("使用法: server-control.js stop|prepare-restart|status|monitor|health");
    process.exitCode = 1;
  } else {
    run(operation).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { registerServer };
