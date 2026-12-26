const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { createRequire } = require("module");
const { EventEmitter } = require("events");
const { PassThrough } = require("stream");

// config.json と環境変数を VM 内に閉じ込め、実運用設定と子プロセスに触れない。
function loadCore(name, dependencies, extra = {}) {
  const filename = path.resolve(__dirname, "..", ".core", name);
  const actualRequire = createRequire(filename);
  const record = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module: record,
    exports: record.exports,
    __dirname: path.dirname(filename),
    require: (id) => Object.hasOwn(dependencies, id) ? dependencies[id] : actualRequire(id),
    process: { env: {} },
    console: { log() {}, error() {} },
    global: {},
    ...extra,
  }, { filename });
  return record.exports;
}

test("config.json の初回読込と再読込では定義済みの設定だけを環境に反映する", () => {
  const localProcess = { env: { CUSTOM_FLAG: "from environment" } };
  let contents = JSON.stringify({
    DEFAULT_QUALITY: 80, SSL_CERT_PATH: "certificate.pem",
    WEBDAV_WRITE_ENABLED: true, CUSTOM_FLAG: "from file",
  });
  const config = loadCore("config.js", {
    fs: { existsSync: () => true, readFileSync: () => contents },
  }, { process: localProcess });
  expect(localProcess.env).toEqual({
    DEFAULT_QUALITY: "80", SSL_CERT_PATH: "certificate.pem",
    WEBDAV_WRITE_ENABLED: "true", CUSTOM_FLAG: "from environment",
  });

  contents = JSON.stringify({
    DEFAULT_QUALITY: 85, SSL_CERT_PATH: "new-certificate.pem",
    CUSTOM_FLAG: "updated file value", OTHER_CUSTOM_FLAG: "new file value",
  });
  config.loadConfig();
  expect(config.getDynamicConfig("DEFAULT_QUALITY", 70)).toBe(85);
  expect(config.getSSLCertPath()).toBe("new-certificate.pem");
  expect(localProcess.env.CUSTOM_FLAG).toBe("from environment");
  expect(localProcess.env.OTHER_CUSTOM_FLAG).toBeUndefined();
});

test("壊れた設定は起動時に拒否し、稼働中は直前の TLS 設定を保持する", () => {
  let contents = JSON.stringify({ SSL_CERT_PATH: "certificate.pem", SSL_KEY_PATH: "private.pem" });
  const config = loadCore("config.js", { fs: { readFileSync: () => contents } });
  contents = '{"SSL_CERT_PATH":';
  expect(() => config.loadConfig({ failOnError: true })).toThrow("config.json");
  expect(() => config.loadConfig()).not.toThrow();
  expect(config.getSSLCertPath()).toBe("certificate.pem");
  expect(config.getSSLKeyPath()).toBe("private.pem");
});

test("設定キー削除とファイル消失で起動時の環境値または既定値に戻る", () => {
  const process = { env: { MAX_CONCURRENCY: "6", MAGICK_PATH: "startup-magick" } };
  let contents = JSON.stringify({
    MAX_CONCURRENCY: 12,
    SHARP_MEMORY_LIMIT: 8192,
    RATE_LIMIT_REQUESTS: 100,
    MAGICK_PATH: "file-magick",
    MAX_ACTIVE_REQUESTS: 21,
  });
  const config = loadCore("config.js", {
    fs: {
      readFileSync() {
        if (contents !== undefined) return contents;
        throw Object.assign(new Error("Missing config fixture"), { code: "ENOENT" });
      },
    },
  }, { process });

  expect(config.getMaxConcurrency()).toBe(12);
  expect(config.getSharpMemoryLimit()).toBe(8192);
  expect(config.getRateLimitRequests()).toBe(100);
  expect(config.getMagickCommand()).toBe("file-magick");
  expect(config.getMaxActiveRequests()).toBe(21);

  contents = JSON.stringify({ SHARP_MEMORY_LIMIT: 8192 });
  expect(config.loadConfig()).toEqual({ sharpConfigChanged: true });
  expect(config.getMaxConcurrency()).toBe(6);
  expect(config.getRateLimitRequests()).toBe(50);
  expect(config.getMagickCommand()).toBe("startup-magick");
  expect(config.getMaxActiveRequests()).toBe(10);
  expect(process.env.RATE_LIMIT_REQUESTS).toBeUndefined();
  expect(config.loadConfig()).toEqual({ sharpConfigChanged: false });

  contents = undefined;
  expect(config.loadConfig()).toEqual({ sharpConfigChanged: true });
  expect(config.getSharpMemoryLimit()).toBe(256);
  expect(process.env.SHARP_MEMORY_LIMIT).toBeUndefined();
  expect(config.loadConfig()).toEqual({ sharpConfigChanged: false });
});

test("再起動の要否は直近の環境値でなく起動時の構成と保存済みの構成を比較する", () => {
  const startup = { PORT: "1901", ROOT_PATH: path.resolve("archive"), SSL_CERT_PATH: "original.pem" };
  let contents = JSON.stringify({ ...startup, PORT: 1902, DEFAULT_QUALITY: 85 });
  const config = loadCore("config.js", {
    fs: { readFileSync: () => contents },
  }, { process: { env: { ...startup } } });
  const listening = config.getRestartConfig();

  const next = {
    ROOT_PATH: path.resolve("replacement"),
    SSL_CERT_PATH: "next.pem",
    DEFAULT_QUALITY: 87,
  };
  contents = JSON.stringify(next);
  config.loadConfig();
  const state = config.getSettingsState(next, listening);
  expect(state.config).toMatchObject({ PORT: 1901, ROOT_PATH: next.ROOT_PATH, DEFAULT_QUALITY: 87 });
  expect(state.config).not.toHaveProperty("SSL_CERT_PATH");
  expect(state.restartRequired).toEqual(["PORT", "ROOT_PATH", "SSL_CERT_PATH"]);
  expect(config.getSettingsState(next, config.getRestartConfig()).restartRequired).toEqual([]);
});

test("MAGICK_PATH の初回読込と再読込を identify・変換の双方へ反映すること", async () => {
  let configText = JSON.stringify({ MAGICK_PATH: "C:/first/magick.exe" });
  const config = loadCore("config.js", {
    fs: { existsSync: () => true, readFileSync: () => configText },
  });
  const spawn = jest.fn((_command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    if (args[0] === "identify") {
      process.nextTick(() => {
        child.stdout.end("100x200");
        child.emit("close", 0);
      });
    }
    return child;
  });
  const helper = loadCore("image-magick-helper.js", {
    "./config": config,
    child_process: { spawn },
  });
  const params = { fullPath: "C:/images/test.heic", Photo_Size: 640, quality: 70, isFast: false };
  await helper.spawnImageMagick({ ...params, useAdvancedOptions: true });
  expect(spawn.mock.calls.map(([command]) => command)).toEqual([
    "C:/first/magick.exe", "C:/first/magick.exe",
  ]);
  expect(spawn.mock.calls[0][1][0]).toBe("identify");
  expect(spawn.mock.calls[1][1].at(-1)).toBe("webp:-");

  configText = JSON.stringify({ MAGICK_PATH: "C:/second/magick.exe" });
  config.loadConfig();
  await helper.spawnImageMagick(params);
  expect(spawn.mock.calls.slice(2).map(([command]) => command)).toEqual([
    "C:/second/magick.exe", "C:/second/magick.exe",
  ]);
  expect(config.MAGICK_CMD).toBe("C:/second/magick.exe");
});

test("MAGICK_PATH は未設定・空文字なら既定コマンド、指定パスは前後の空白を除くこと", () => {
  const localProcess = { env: {} };
  const config = loadCore("config.js", {
    fs: { readFileSync() { throw Object.assign(new Error("Missing fixture"), { code: "ENOENT" }); } },
  }, { process: localProcess });
  expect(config.getMagickCommand()).toBe("magick");
  localProcess.env.MAGICK_PATH = "   ";
  expect(config.getMagickCommand()).toBe("magick");
  localProcess.env.MAGICK_PATH = " C:/Program Files/ImageMagick/magick.exe ";
  expect(config.getMagickCommand()).toBe("C:/Program Files/ImageMagick/magick.exe");
});
