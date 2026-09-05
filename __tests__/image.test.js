const image = require("../.core/image");
const sharp = require("sharp");
const fs = require("fs");
const { spawn } = require("child_process");
const { PassThrough, Writable } = require("stream");
const { EventEmitter } = require("events");

// 依存関係のモック
jest.mock("sharp");
jest.mock("fs");
jest.mock("child_process");
jest.mock("../.core/stats", () => ({ recordImageTransfer: jest.fn() }));
jest.mock("../.core/config", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  getSharpPixelLimit: () => 1000,
  getImageMode: () => 2,
  getMaxConcurrency: jest.fn(() => 1),
  getWebpEffort: () => 4,
  getWebpEffortFast: () => 1,
  getWebpPreset: () => "default",
  getWebpReductionEffort: () => 0,
  getDynamicConfig: (_key, defaultValue) => defaultValue,
  getMagickCommand: () => "magick",
}));

describe("Image Conversion (画像変換)", () => {
  let mockRes;
  let mockSharpInstance;

  beforeEach(() => {
    jest.clearAllMocks();

    mockRes = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    mockRes.setMaxListeners(20); // HTTPハンドラと同じリスナー上限
    mockRes.headersSent = false;
    mockRes.writeHead = jest.fn(() => { mockRes.headersSent = true; });
    mockRes.setHeader = jest.fn();

    // Sharpモックチェーンのセットアップ
    mockSharpInstance = Object.assign(new PassThrough(), {
      rotate: jest.fn().mockReturnThis(),
      resize: jest.fn().mockReturnThis(),
      webp: jest.fn().mockReturnThis(),
      metadata: jest.fn().mockResolvedValue({ width: 1000, height: 800 }),
    });
    sharp.mockReturnValue(mockSharpInstance);

    fs.createReadStream = jest.fn().mockReturnValue({
      pipe: jest.fn().mockReturnValue(mockSharpInstance), // sharpへのpipeはsharpインスタンスを返す
      on: jest.fn(),
      destroy: jest.fn(),
    });
  });

  test("通常の画像変換にsharpを使用すること", async () => {
    const params = {
      fullPath: "/test/image.jpg",
      displayPath: "/image.jpg",
      cachePath: null,
      quality: 80,
      Photo_Size: 500,
      res: mockRes,
      originalSize: 1024,
    };
    // 関数をトリガー
    const promise = image.convertAndRespond(params);

    // sharpが初期化されたことを確認
    expect(sharp).toHaveBeenCalledWith("/test/image.jpg", expect.any(Object));

    // 非同期ロジック（metadata）の進行を許可
    await new Promise((resolve) => setImmediate(resolve));

    // resizeが呼び出されたことを確認
    expect(mockSharpInstance.resize).toHaveBeenCalled();

    // webpが呼び出されたことを確認
    expect(mockSharpInstance.webp).toHaveBeenCalledWith(
      expect.objectContaining({
        quality: 80,
      })
    );
    mockSharpInstance.end(Buffer.from("converted-webp"));
    await promise;
    expect(mockRes.writableEnded).toBe(true);
  });

  test("sharpエラー時にImageMagickへフォールバックすること", async () => {
    // ImageMagick用のspawnモック
    const mockStdout = new PassThrough();
    const mockChildProcess = Object.assign(new EventEmitter(), {
      stdout: mockStdout,
      kill: jest.fn(),
    });
    spawn.mockReturnValue(mockChildProcess);

    const params = {
      fullPath: "/test/bad_image.jpg",
      displayPath: "/bad_image.jpg",
      cachePath: null,
      quality: 80,
      Photo_Size: null,
      res: mockRes,
      originalSize: 2048,
    };

    const promise = image.convertAndRespond(params);
    mockSharpInstance.emit("error", new Error("Sharp failed"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(spawn).toHaveBeenCalledWith("magick", [
      "/test/bad_image.jpg", "-quality", "80", "webp:-",
    ]);
    mockStdout.end(Buffer.from("fallback-webp"));
    await promise;
    expect(mockRes.writableEnded).toBe(true);
  });

  /**
   * フィクスチャ: 同一入力は同一ハッシュ。effort だけ変えるとキーが変わる。
   * これが無いと設定変更後もディスク上の古い WebP がヒットする。
   */
  test("変換キャッシュキーは mode/effort の差で変わること", () => {
    const base = {
      fullPath: "/a.jpg",
      photoSize: 640,
      quality: 10,
      mtimeMs: 1000,
      size: 2048,
      imageMode: 3,
      webpEffort: 6,
      webpPreset: "default",
      webpReductionEffort: 6,
    };
    const a = image.buildConversionCacheKey(base);
    const b = image.buildConversionCacheKey(base);
    expect(a).toBe(b);
    expect(a).toHaveLength(64);

    const c = image.buildConversionCacheKey({ ...base, webpEffort: 0 });
    expect(c).not.toBe(a);

    const d = image.buildConversionCacheKey({ ...base, imageMode: 1 });
    expect(d).not.toBe(a);
  });

  test("getSharpTimeoutMs は effort に比例し 5 秒より長いこと", () => {
    expect(image.getSharpTimeoutMs(0)).toBe(15000);
    expect(image.getSharpTimeoutMs(6)).toBe(75000);
    expect(image.getSharpTimeoutMs(6)).toBeGreaterThan(5000);
    expect(image.getSharpTimeoutMs(-1)).toBe(15000);
    expect(image.getSharpTimeoutMs(99)).toBe(75000);
  });

  /**
   * フィクスチャ: 2 チャンクを両出力へ複製。片側だけ読むと背圧で止まるので両方消費する。
   */
  test("teeReadable は同じデータを 2 本へ渡すこと", async () => {
    const { Readable } = require("stream");
    const source = Readable.from([Buffer.from("ab"), Buffer.from("cd")]);
    const { a, b } = image.teeReadable(source);
    const collect = (s) =>
      new Promise((resolve, reject) => {
        const chunks = [];
        s.on("data", (c) => chunks.push(c));
        s.on("end", () => resolve(Buffer.concat(chunks)));
        s.on("error", reject);
      });
    const [left, right] = await Promise.all([collect(a), collect(b)]);
    expect(left.toString()).toBe("abcd");
    expect(right.toString()).toBe("abcd");
  });

  test("runWithConversionLimit は渡した関数の戻り値を返すこと", async () => {
    await expect(image.runWithConversionLimit(async () => 7)).resolves.toBe(7);
  });

  test("reinitializeConcurrency は旧処理が残っている間に別の枠を作らないこと", async () => {
    const { getMaxConcurrency } = require("../.core/config");
    getMaxConcurrency.mockReturnValue(2);
    image.reinitializeConcurrency();
    const releases = [];
    let started = 0;
    const work = () => new Promise((resolve) => {
      started++;
      releases.push(resolve);
    });
    const first = image.runWithConversionLimit(work);
    const second = image.runWithConversionLimit(work);
    getMaxConcurrency.mockReturnValue(1);
    image.reinitializeConcurrency();
    const third = image.runWithConversionLimit(() => { started++; });
    try {
      expect(started).toBe(2);
      releases[0]();
      await first;
      expect(started).toBe(2);
      releases[1]();
      await Promise.all([second, third]);
      expect(started).toBe(3);
    } finally {
      releases.forEach((release) => release());
      await Promise.allSettled([first, second, third]);
    }
  });

  test("teeReadable は背圧中のキャッシュ出力が破棄されてもレスポンスを完送すること", async () => {
    const { Readable } = require("stream");
    const chunks = [Buffer.alloc(256 * 1024, 1), Buffer.alloc(256 * 1024, 2)];
    const source = Readable.from(chunks);
    const { a, b } = image.teeReadable(source);
    b.once("data", () => setImmediate(() => a.destroy()));
    const received = [];
    await new Promise((resolve, reject) => {
      b.on("data", (chunk) => received.push(chunk));
      b.once("end", resolve);
      b.once("error", reject);
    });
    expect(Buffer.concat(received)).toEqual(Buffer.concat(chunks));
  });

  afterAll(() => {
    if (image.stopInFlightMonitoring) {
      image.stopInFlightMonitoring();
    }
  });
});
