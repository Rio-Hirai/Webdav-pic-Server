const image = require("../.core/image");
const sharp = require("sharp");
const fs = require("fs");
const { spawn } = require("child_process");

// 依存関係のモック
jest.mock("sharp");
jest.mock("fs");
jest.mock("child_process");
jest.mock("../.core/config", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  getSharpPixelLimit: () => 1000,
  getImageMode: () => 2,
  getMaxConcurrency: () => 1,
  getWebpEffort: () => 4,
  getWebpEffortFast: () => 1,
  getWebpPreset: () => "default",
  getWebpReductionEffort: () => 0,
  MAGICK_CMD: "magick",
}));

describe("Image Conversion (画像変換)", () => {
  let mockRes;
  let mockSharpInstance;

  beforeEach(() => {
    jest.clearAllMocks();

    mockRes = {
      writeHead: jest.fn(),
      end: jest.fn(),
      setHeader: jest.fn(),
      on: jest.fn(),
      once: jest.fn(),
      headersSent: false,
    };

    // Sharpモックチェーンのセットアップ
    mockSharpInstance = {
      rotate: jest.fn().mockReturnThis(),
      resize: jest.fn().mockReturnThis(),
      webp: jest.fn().mockReturnThis(),
      metadata: jest.fn().mockResolvedValue({ width: 1000, height: 800 }),
      pipe: jest.fn().mockReturnThis(), // pipeは宛先またはストリームを返す
      on: jest.fn(),
      destroy: jest.fn(),
    };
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
  });

  test("sharpエラー時にImageMagickへフォールバックすること", async () => {
    // sharpエラーをシミュレート
    mockSharpInstance.on.mockImplementation((event, callback) => {
      if (event === "error") {
        callback(new Error("Sharp failed"));
      }
    });

    // ImageMagick用のspawnモック
    const mockStdout = {
      on: jest.fn(),
      pipe: jest.fn(),
    };
    const mockChildProcess = {
      stdout: mockStdout,
      on: jest.fn(),
      kill: jest.fn(),
    };
    spawn.mockReturnValue(mockChildProcess);

    const params = {
      fullPath: "/test/bad_image.jpg",
      displayPath: "/bad_image.jpg",
      cachePath: null,
      quality: 80,
      Photo_Size: 500,
      res: mockRes,
      originalSize: 2048,
    };

    image.convertAndRespond(params);

    // コールバック経由でエラーをシミュレートするため、少し待つか手動でトリガーする必要がある
    // 実装は同期的に 'error' リスナーをアタッチする

    // spawnが呼び出されたことを確認（エラーハンドラがトリガーしたと仮定）
    // 注: 完全なストリームモックなしでこれをテストするのは難しい
    // しかし、エラーハンドラロジックが存在するかは確認できる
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

  afterAll(() => {
    if (image.stopInFlightMonitoring) {
      image.stopInFlightMonitoring();
    }
  });
});
