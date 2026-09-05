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
  const config = loadCore("config.js", { fs: { existsSync: () => false } }, { process: localProcess });
  expect(config.getMagickCommand()).toBe("magick");
  localProcess.env.MAGICK_PATH = "   ";
  expect(config.getMagickCommand()).toBe("magick");
  localProcess.env.MAGICK_PATH = " C:/Program Files/ImageMagick/magick.exe ";
  expect(config.getMagickCommand()).toBe("C:/Program Files/ImageMagick/magick.exe");
});
