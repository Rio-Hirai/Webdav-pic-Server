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

  test("受付時の変換設定を使い、処理開始時の動的設定を読み直さないこと", async () => {
    const conversionSettings = {
      imageMode: 1,
      webpEffort: 2,
      webpPreset: "photo",
      webpReductionEffort: 3,
      limitInputPixels: 10000,
    };
    const promise = image.convertAndRespond({
      fullPath: "/test/snapshot.jpg",
      quality: 80,
      Photo_Size: 500,
      res: mockRes,
      conversionSettings,
    });
    mockSharpInstance.end(Buffer.from("converted-webp"));
    await promise;

    expect(sharp).toHaveBeenCalledWith("/test/snapshot.jpg", { limitInputPixels: 10000 });
    expect(mockSharpInstance.rotate).not.toHaveBeenCalled();
    expect(mockSharpInstance.metadata).not.toHaveBeenCalled();
    expect(mockSharpInstance.resize).toHaveBeenCalledWith({ width: 500, withoutEnlargement: true });
    expect(mockSharpInstance.webp).toHaveBeenCalledWith({
      quality: 80, effort: 2, preset: "photo", nearLossless: false, smartSubsample: false, smartDeblock: false,
    });
  });

  test.each([
    { imageMode: 2, effort: 1, smartDeblock: false },
    { imageMode: 3, effort: 6, smartDeblock: true },
  ])("モード $imageMode は回転後の短辺を選び、品質を維持して設定した方法で圧縮する", async ({
    imageMode, effort, smartDeblock,
  }) => {
    mockSharpInstance.metadata.mockResolvedValue({
      width: 1000, height: 800, orientation: 6, autoOrient: { width: 800, height: 1000 },
    });
    const promise = image.convertAndRespond({
      fullPath: "/test/rotated.jpg",
      quality: 80,
      Photo_Size: 500,
      res: mockRes,
      conversionSettings: { imageMode, webpEffort: 1, webpPreset: "photo", limitInputPixels: 10_000 },
    });
    mockSharpInstance.end(Buffer.from("converted-webp"));
    await promise;

    expect(mockSharpInstance.rotate).toHaveBeenCalledTimes(1);
    expect(mockSharpInstance.resize).toHaveBeenCalledWith({ width: 500, withoutEnlargement: true });
    expect(mockSharpInstance.webp).toHaveBeenCalledWith({
      quality: 80, effort, preset: "photo", nearLossless: false, smartSubsample: true, smartDeblock,
    });
  });

  test("高圧縮モードの設定が実際の WebP エンコードに反映されること", async () => {
    const realSharp = jest.requireActual("sharp");
    const width = 256;
    const height = 192;
    const rows = Buffer.alloc(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        rows[y * width + x] = (x + y + 40 * ((x ^ y) & 7)) % 256;
      }
    }
    const compress = async (imageMode) => {
      const transformer = realSharp(rows, { raw: { width, height, channels: 1 } });
      await image.configureSharpTransformer(transformer, null, 70, {
        imageMode, webpEffort: 1, webpPreset: "default",
      });
      return transformer.toBuffer();
    };
    const [balanced, high] = await Promise.all([compress(2), compress(3)]);
    expect(high.equals(balanced)).toBe(false);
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
    ], { signal: expect.any(AbortSignal) });
    mockStdout.end(Buffer.from("fallback-webp"));
    mockChildProcess.emit("close", 0, null);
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
      imageMode: 2,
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

    const high = image.buildConversionCacheKey({ ...base, imageMode: 3 });
    expect(high).not.toBe(a);
    expect(image.buildConversionCacheKey({ ...base, imageMode: 3, webpEffort: 1 })).toBe(high);
    expect(image.buildConversionCacheKey({ ...base, webpReductionEffort: 0 })).toBe(a);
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

  test("HTTP は待機中の同じ事前変換を通常順へ繰り上げて結果を共有すること", async () => {
    const { promise: blocked, resolve: release } = Promise.withResolvers();
    const active = image.runWithConversionLimit(() => blocked);
    const starts = [];
    const unrelated = image.runWithConversionLimit(() => { starts.push("unrelated"); }, "unrelated");
    const preload = image.runWithConversionLimit(() => { starts.push("requested"); }, "requested");
    const earlier = image.runWithConversionLimit(() => { starts.push("earlier"); });
    const serveCached = jest.fn(() => {
      if (!starts.includes("requested")) return false;
      mockRes.end();
      return true;
    });
    const requested = image.convertAndRespondWithLimit({
      conversionCacheKey: "requested", res: mockRes, serveCached,
    });
    const later = image.runWithConversionLimit(() => { starts.push("later"); });
    release();
    await Promise.all([active, unrelated, preload, earlier, requested, later]);

    expect(starts).toEqual(["earlier", "requested", "later", "unrelated"]);
    expect(serveCached).toHaveBeenCalledTimes(1);
    expect(mockRes.writableEnded).toBe(true);
    expect(sharp).not.toHaveBeenCalled();
  });

  test("繰り上げた事前変換が失敗しても HTTP で変換し直せること", async () => {
    const { promise: blocked, resolve: release } = Promise.withResolvers();
    const active = image.runWithConversionLimit(() => blocked);
    const preload = image.runWithConversionLimit(() => {
      throw new Error("preload failed");
    }, "failed-preload");
    const preloadFailed = expect(preload).rejects.toThrow("preload failed");
    const requested = image.convertAndRespondWithLimit({
      fullPath: "/test/retry.jpg",
      quality: 80,
      conversionCacheKey: "failed-preload",
      res: mockRes,
      serveCached: () => false,
    });

    release();
    mockSharpInstance.end(Buffer.from("converted-webp"));
    await Promise.all([active, preloadFailed, requested]);

    expect(sharp).toHaveBeenCalledTimes(1);
    expect(mockRes.writableEnded).toBe(true);
  });

  test("変換枠を2つ使える場合に事前変換だけで両方を占有しないこと", async () => {
    const { getMaxConcurrency } = require("../.core/config");
    getMaxConcurrency.mockReturnValue(2);
    image.reinitializeConcurrency();
    const { promise: blocked, resolve: release } = Promise.withResolvers();
    const starts = [];
    const first = image.runWithConversionLimit(() => {
      starts.push("preload1");
      return blocked;
    }, "preload1");
    const second = image.runWithConversionLimit(() => { starts.push("preload2"); }, "preload2");
    const requested = image.runWithConversionLimit(() => { starts.push("requested"); });
    try {
      expect(starts).toEqual(["preload1", "requested"]);
    } finally {
      release();
      await Promise.allSettled([first, second, requested]);
      getMaxConcurrency.mockReturnValue(1);
      image.reinitializeConcurrency();
    }
    expect(starts).toEqual(["preload1", "requested", "preload2"]);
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
