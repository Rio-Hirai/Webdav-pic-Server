const crypto = require("crypto");
const { EventEmitter } = require("events");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PassThrough, Writable } = require("stream");
const { finished } = require("stream/promises");
const { spawn } = require("child_process");
const sharp = require("sharp");
const { getImageMode } = require("../.core/config");
const { memoryCache } = require("../.core/memory-cache");
const { recordImageTransfer } = require("../.core/stats");
const image = require("../.core/image");

jest.mock("sharp", () => jest.fn());
jest.mock("child_process", () => ({ spawn: jest.fn() }));
jest.mock("../.core/config", () => ({
  logger: { info() {}, warn() {}, error() {} },
  getMagickCommand: () => "magick",
  getImageMode: jest.fn(() => 1),
  getSharpPixelLimit: () => 50_000_000,
  getMaxConcurrency: () => 1,
  getWebpEffort: () => 1,
  getWebpEffortFast: () => 0,
  getWebpPreset: () => "default",
  getWebpReductionEffort: () => 0,
}));
jest.mock("../.core/stats", () => ({ recordImageTransfer: jest.fn() }));
jest.mock("../.core/memory-cache", () => ({ memoryCache: { set: jest.fn(), get: jest.fn() } }));

function mockMagick() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.close = (code, signal = null) => {
    child.stderr.end();
    child.emit("close", code, signal);
  };
  child.started = new Promise((resolve) => {
    spawn.mockImplementationOnce((_command, _args, { signal }) => {
      child.signal = signal;
      const onAbort = () => {
        child.emit("error", signal.reason);
        child.stdout.destroy();
        child.close(null, "SIGTERM");
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("close", () => signal.removeEventListener("abort", onAbort));
      setImmediate(resolve);
      return child;
    });
  });
  return child;
}

function createResponse() {
  const chunks = [];
  let notifyFirstByte;
  const firstByte = new Promise((resolve) => {
    notifyFirstByte = resolve;
  });
  const res = new Writable({
    write(data, _encoding, callback) {
      res.headersSent = true;
      chunks.push(data);
      notifyFirstByte();
      callback();
    },
  });
  res.setHeader = jest.fn();
  res.writeHead = (statusCode, headers) => {
    res.statusCode = statusCode;
    res.headersSent = true;
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  };
  return { res, firstByte, body: () => Buffer.concat(chunks) };
}

const originalBytes = Buffer.from("mock HEIC input");
const webpBytes = Buffer.from("mock WebP output");
let fixtureRoot;
let fullPath;
let cachePath;

function convert(res, cache = cachePath, photoSize = null) {
  return image.convertAndRespondWithLimit({
    fullPath,
    displayPath: "/" + path.basename(fullPath),
    cachePath: cache,
    quality: 80,
    Photo_Size: photoSize,
    res,
    originalSize: originalBytes.length,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  getImageMode.mockReturnValue(1);
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-heic-"));
  fullPath = path.join(fixtureRoot, "input.heic");
  cachePath = path.join(fixtureRoot, "converted.webp");
  fs.writeFileSync(fullPath, originalBytes);
});

afterEach(() => {
  jest.restoreAllMocks();
  spawn.mockReset();
  sharp.mockReset();
  for (const name of fs.readdirSync(fixtureRoot)) {
    fs.unlinkSync(path.join(fixtureRoot, name));
  }
  fs.rmdirSync(fixtureRoot);
});

afterAll(() => image.stopInFlightMonitoring());

test("HEICのリサイズと圧縮に受付時の設定を使う", async () => {
  getImageMode.mockReturnValue(2);
  const child = mockMagick();
  const response = createResponse();
  const conversion = image.convertAndRespondWithLimit({
    fullPath,
    displayPath: "/input.heic",
    quality: 80,
    Photo_Size: 500,
    res: response.res,
    conversionSettings: {
      imageMode: 1,
      webpEffort: 2,
      webpPreset: "photo",
      webpReductionEffort: 3,
    },
  });
  await child.started;
  child.stdout.end(webpBytes);
  child.close(0);
  await conversion;

  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledWith("magick", [
    fullPath, "-resize", "500x", "-quality", "80",
    "-define", "webp:effort=2", "-define", "webp:preset=photo",
    "-define", "webp:reduction-effort=3", "-define", "webp:near-lossless=false", "webp:-",
  ], { signal: expect.any(AbortSignal) });
  expect(response.body()).toEqual(webpBytes);
});

test.each([
  [1, true],
  [1, false],
  [0, true],
])("終了コード %i・空出力で元画像を返す (キャッシュ %s)", async (code, useCache) => {
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res, useCache ? cachePath : null);
  await child.started;
  child.stdout.end();
  child.close(code);
  await conversion;

  expect(response.res.setHeader).toHaveBeenLastCalledWith("Content-Type", "image/heic");
  expect(response.body()).toEqual(originalBytes);
  expect(response.res.writableFinished).toBe(true);
  expect(recordImageTransfer).toHaveBeenCalledTimes(1);
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
});

test("起動エラーで元画像を返す", async () => {
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res);
  await child.started;
  child.emit("error", new Error("spawn ENOENT"));
  child.close(-1);
  await conversion;

  expect(response.body()).toEqual(originalBytes);
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
});

test("元画像も読めない場合はレスポンス送信前にエラーを返す", async () => {
  fs.unlinkSync(fullPath);
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res);
  const rejected = expect(conversion).rejects.toMatchObject({ code: "ENOENT" });
  await child.started;
  child.stdout.end();
  child.close(1);
  await rejected;

  expect(response.res.setHeader).not.toHaveBeenCalled();
  expect(response.body()).toHaveLength(0);
  expect(recordImageTransfer).not.toHaveBeenCalled();
  expect(fs.readdirSync(fixtureRoot)).toHaveLength(0);
});

test.each([true, false])("部分出力の失敗で応答を切断する (キャッシュ %s)", async (useCache) => {
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res, useCache ? cachePath : null);
  const rejected = expect(conversion).rejects.toThrow("ImageMagick exited with 1");
  await child.started;
  child.stdout.end(webpBytes.subarray(0, 5));
  await response.firstByte;
  expect(response.res.writableEnded).toBe(false);
  expect(fs.existsSync(cachePath)).toBe(false);
  child.close(1);
  await rejected;

  expect(response.res.setHeader).toHaveBeenLastCalledWith("Content-Type", "image/webp");
  expect(response.res.destroyed).toBe(true);
  expect(response.res.writableFinished).toBe(false);
  expect(response.body().toString()).toBe("mock ");
  expect(recordImageTransfer).not.toHaveBeenCalled();
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
});

test("子プロセス終了と書き込み完了の両方を待って公開する", async () => {
  const child = mockMagick();
  const response = createResponse();
  const realCreate = fs.createWriteStream;
  let releaseWrite;
  let notifyWrite;
  const waitingForWrite = new Promise((resolve) => {
    notifyWrite = resolve;
  });
  jest.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
    const file = realCreate(...args);
    const originalWrite = file._write.bind(file);
    file._write = (...writeArgs) => {
      releaseWrite = () => originalWrite(...writeArgs);
      notifyWrite();
    };
    return file;
  });
  const conversion = convert(response.res);
  try {
    await child.started;
    child.stdout.end(webpBytes);
    await Promise.all([response.firstByte, waitingForWrite]);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(response.res.writableEnded).toBe(false);

    child.close(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(response.res.writableEnded).toBe(false);
  } finally {
    releaseWrite?.();
  }
  await conversion;

  expect(response.body()).toEqual(webpBytes);
  expect(response.res.writableFinished).toBe(true);
  expect(fs.readFileSync(cachePath)).toEqual(webpBytes);
  expect(fs.readdirSync(fixtureRoot)).toHaveLength(2);
  expect(recordImageTransfer).toHaveBeenCalledTimes(1);
});

test("書き込みが終わっても子プロセスの終了まで同時リクエストを待機させる", async () => {
  const child = mockMagick();
  const response = createResponse();
  const waiter = createResponse();
  const realCreate = fs.createWriteStream;
  let fileFinished;
  jest.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
    const file = realCreate(...args);
    fileFinished = finished(file, { cleanup: true });
    return file;
  });

  const first = convert(response.res);
  const second = convert(waiter.res);
  await child.started;
  child.stdout.end(webpBytes);
  await Promise.all([response.firstByte, fileFinished]);
  expect(fs.existsSync(cachePath)).toBe(false);
  expect(response.res.writableEnded).toBe(false);
  expect(waiter.body()).toHaveLength(0);

  child.close(0);
  await Promise.all([first, second, finished(waiter.res, { cleanup: true })]);
  expect(fs.readFileSync(cachePath)).toEqual(webpBytes);
  expect(response.body()).toEqual(webpBytes);
  expect(waiter.body()).toEqual(webpBytes);
  expect(spawn).toHaveBeenCalledTimes(1);
});

test("ディスクへの書き込みが失敗しても成功した変換結果を返す", async () => {
  const child = mockMagick();
  const response = createResponse();
  const realCreate = fs.createWriteStream;
  jest.spyOn(fs, "createWriteStream").mockImplementationOnce((...args) => {
    const file = realCreate(...args);
    file._write = (_chunk, _encoding, callback) => callback(new Error("ENOSPC"));
    return file;
  });
  const conversion = convert(response.res);
  await child.started;
  child.stdout.end(webpBytes);
  child.close(0);
  await conversion;

  expect(response.body()).toEqual(webpBytes);
  expect(response.res.writableFinished).toBe(true);
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
});

test.each([true, false])("切断で子プロセスを中止する (変換前の寸法取得 %s)", async (identify) => {
  if (identify) getImageMode.mockReturnValue(2);
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res, cachePath, identify ? 480 : null);
  await child.started;
  response.res.destroy();
  await conversion;

  expect(child.signal.aborted).toBe(true);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(response.body()).toHaveLength(0);
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
  expect(recordImageTransfer).not.toHaveBeenCalled();
});

test("部分出力後の切断で一時キャッシュを片付ける", async () => {
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res);
  await child.started;
  child.stdout.write(webpBytes);
  await response.firstByte;
  response.res.destroy();
  await conversion;

  expect(child.signal.aborted).toBe(true);
  expect(fs.readdirSync(fixtureRoot)).toEqual(["input.heic"]);
  expect(recordImageTransfer).not.toHaveBeenCalled();
});

test.each(["jpg", "heic", "HEIF"])("画像形式ごとの既存キャッシュキーの扱い (%s)", (extension) => {
  const parts = {
    fullPath: "/cover." + extension,
    photoSize: null,
    quality: 80,
    mtimeMs: 10,
    size: 20,
    imageMode: 1,
    webpEffort: 0,
    webpPreset: "default",
    webpReductionEffort: 0,
  };
  const legacy = crypto.createHash("sha256")
    .update(parts.fullPath + "|o|80|10|20|mode:1|effort:0|preset:default|reduce:0")
    .digest("hex");
  expect(image.buildConversionCacheKey(parts)).not.toBe(legacy);
});

describe.each(["初期化", "変換中"])("Sharp %sの失敗から ImageMagick へ切り替える", (phase) => {
  beforeEach(() => {
    const jpegPath = path.join(fixtureRoot, "input.jpg");
    fs.renameSync(fullPath, jpegPath);
    fullPath = jpegPath;
    if (phase === "初期化") {
      sharp.mockImplementation(() => { throw new Error("Sharp init failed"); });
    } else {
      sharp.mockImplementation(() => {
        const transform = new PassThrough();
        transform.webp = () => transform;
        setImmediate(() => {
          transform.emit("error", new Error("Sharp failed"));
          transform.emit("error", new Error("Sharp stream also failed"));
        });
        return transform;
      });
    }
  });

  test("正常終了した WebP を応答とディスク、メモリへ保存する", async () => {
    const child = mockMagick();
    const response = createResponse();
    const conversion = convert(response.res);
    await child.started;
    child.stdout.end(webpBytes);
    await response.firstByte;

    expect(fs.existsSync(cachePath)).toBe(false);
    expect(memoryCache.set).not.toHaveBeenCalled();
    expect(response.res.writableFinished).toBe(false);
    child.close(0);
    await conversion;

    expect(response.res.setHeader).toHaveBeenLastCalledWith("Content-Type", "image/webp");
    expect(response.res.writableFinished).toBe(true);
    expect(response.body()).toEqual(webpBytes);
    expect(fs.readFileSync(cachePath)).toEqual(webpBytes);
    expect(memoryCache.set).toHaveBeenCalledTimes(1);
    expect(memoryCache.set.mock.calls[0][2]).toEqual(webpBytes);
    expect(recordImageTransfer).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  test.each([[0, true], [1, false]])("終了コード %i で出力が空 (ディスクキャッシュ %s)", async (code, disk) => {
    const child = mockMagick();
    const response = createResponse();
    const end = jest.spyOn(response.res, "end");
    const conversion = convert(response.res, disk ? cachePath : null);
    const result = phase === "初期化" ? expect(conversion).rejects.toThrow("ImageMagick") : conversion;
    await child.started;
    child.stdout.end();
    child.close(code);
    await result;

    if (phase === "初期化") {
      expect(response.res.statusCode).toBe(415);
      expect(response.res.setHeader).toHaveBeenLastCalledWith("Content-Type", "text/plain; charset=utf-8");
      expect(response.body().toString()).toBe("Unsupported image format (sharp+magick error)");
      expect(recordImageTransfer).not.toHaveBeenCalled();
    } else {
      expect(response.res.setHeader).toHaveBeenLastCalledWith("Content-Type", "image/jpeg");
      expect(response.body()).toEqual(originalBytes);
      expect(recordImageTransfer).toHaveBeenCalledTimes(1);
    }
    expect(end).toHaveBeenCalledTimes(1);
    expect(response.res.writableFinished).toBe(true);
    expect(memoryCache.set).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixtureRoot)).toEqual(["input.jpg"]);
  });

  test("部分出力後の異常終了で応答を切断しキャッシュを破棄する", async () => {
    const child = mockMagick();
    const response = createResponse();
    const end = jest.spyOn(response.res, "end");
    const conversion = convert(response.res);
    const failure = expect(conversion).rejects.toThrow("ImageMagick exited with 1");
    await child.started;
    const partial = webpBytes.subarray(0, 5);
    child.stdout.end(partial);
    await response.firstByte;
    child.close(1);
    await failure;

    expect(response.res.destroyed).toBe(true);
    expect(end).not.toHaveBeenCalled();
    expect(response.body()).toEqual(partial);
    expect(memoryCache.set).not.toHaveBeenCalled();
    expect(recordImageTransfer).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixtureRoot)).toEqual(["input.jpg"]);
  });

  test("待機中のリクエストに失敗した変換の部分出力を再配信しない", async () => {
    const failedChild = mockMagick();
    const retryChild = mockMagick();
    const response = createResponse();
    const waiter = createResponse();
    const first = convert(response.res);
    const failure = expect(first).rejects.toThrow("ImageMagick exited with 1");
    const second = convert(waiter.res);
    await failedChild.started;
    failedChild.stdout.end(webpBytes.subarray(0, 5));
    await response.firstByte;
    expect(spawn).toHaveBeenCalledTimes(1);
    failedChild.close(1);

    await Promise.all([failure, retryChild.started]);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(waiter.body()).toHaveLength(0);
    retryChild.stdout.end(webpBytes);
    retryChild.close(0);
    await second;
    expect(waiter.body()).toEqual(webpBytes);
    expect(fs.readFileSync(cachePath)).toEqual(webpBytes);
    expect(memoryCache.set).toHaveBeenCalledTimes(1);
    expect(recordImageTransfer).toHaveBeenCalledTimes(1);
  });

  test("切断後は ImageMagick を停止しキャッシュを破棄する", async () => {
    const child = mockMagick();
    const response = createResponse();
    const conversion = convert(response.res);
    await child.started;
    child.stdout.write(webpBytes);
    await response.firstByte;
    response.res.destroy();
    await conversion;

    expect(child.signal.aborted).toBe(true);
    expect(response.res.writableEnded).toBe(false);
    expect(memoryCache.set).not.toHaveBeenCalled();
    expect(recordImageTransfer).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixtureRoot)).toEqual(["input.jpg"]);
  });
});

test("非HEICの元WebPが空の場合は、変換失敗を空のWebPで応答しない", async () => {
  fs.unlinkSync(fullPath);
  fullPath = path.join(fixtureRoot, "empty.webp");
  fs.writeFileSync(fullPath, "");
  const transform = new PassThrough();
  transform.webp = () => transform;
  sharp.mockReturnValueOnce(transform);
  const child = mockMagick();
  const response = createResponse();
  const conversion = convert(response.res);
  const failure = expect(conversion).rejects.toThrow("Original image is empty");
  setImmediate(() => transform.emit("error", new Error("Sharp failed")));
  await child.started;
  child.stdout.end();
  child.close(1);
  await failure;

  expect(response.res.setHeader).not.toHaveBeenCalled();
  expect(response.res.writableEnded).toBe(false);
  expect(recordImageTransfer).not.toHaveBeenCalled();
  expect(memoryCache.set).not.toHaveBeenCalled();
  expect(fs.readdirSync(fixtureRoot)).toEqual(["empty.webp"]);
});
