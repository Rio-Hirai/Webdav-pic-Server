const stats = require("../.core/stats");
const fs = require("fs");

// モック設定
jest.mock("fs");
jest.mock("../.core/config", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  getImageConversionEnabled: () => true,
  getCompressionEnabled: () => true,
}));

describe("Stats System (統計システム)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    
    // stats.jsonのモック
    fs.readFileSync = jest.fn(() => JSON.stringify({
      since: new Date().toISOString(),
      totals: { requests: 0, savedBytes: 0 },
      categories: { image: {}, text: {} },
    }));
    fs.promises = {
      mkdir: jest.fn(() => Promise.resolve()),
      writeFile: jest.fn(() => Promise.resolve()),
    };
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("recordImageTransfer関数が存在すること", () => {
    expect(typeof stats.recordImageTransfer).toBe("function");
  });

  test("recordTextCompression関数が存在すること", () => {
    expect(typeof stats.recordTextCompression).toBe("function");
  });

  test("getStatsSnapshot関数が存在すること", () => {
    expect(typeof stats.getStatsSnapshot).toBe("function");
  });

  test("停止時は進行中の保存を待って未集計の転送も書き込む", async () => {
    const before = stats.getStatsSnapshot().totals.requests;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    fs.promises.writeFile.mockReturnValueOnce(gate);
    const record = () => stats.recordImageTransfer({ originalBytes: 90, optimizedBytes: 50 });
    record();
    await jest.advanceTimersByTimeAsync(2100);
    expect(fs.promises.writeFile).toHaveBeenCalledTimes(1);
    record();
    const stopped = stats.flushStats();
    await Promise.resolve();
    expect(fs.promises.writeFile).toHaveBeenCalledTimes(1);
    release();
    await stopped;
    expect(fs.promises.writeFile).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.promises.writeFile.mock.calls[1][1]).totals.requests).toBe(before + 2);
  });

  test("画像転送統計を記録できること", () => {
    stats.recordImageTransfer({
      originalBytes: 1000,
      optimizedBytes: 500,
      cacheHit: false,
    });

    // 非同期処理を待機
    jest.advanceTimersByTime(3000);

    const snapshot = stats.getStatsSnapshot();
    expect(snapshot).toBeDefined();
    expect(snapshot.totals).toBeDefined();
  });

  test("テキスト圧縮統計を記録できること", () => {
    stats.recordTextCompression({
      originalBytes: 2000,
      optimizedBytes: 800,
    });

    // 非同期処理を待機
    jest.advanceTimersByTime(3000);

    const snapshot = stats.getStatsSnapshot();
    expect(snapshot).toBeDefined();
  });

  test("同じ画像の部分取得を複数回行っても実転送量だけを別集計する", () => {
    const before = stats.getStatsSnapshot();
    for (const bytes of [40, 60]) {
      stats.recordImageTransfer({ originalBytes: 1000, optimizedBytes: bytes, cacheHit: true, partial: true });
    }
    jest.advanceTimersByTime(3000);
    const after = stats.getStatsSnapshot();
    expect(after.totals.requests).toBe(before.totals.requests + 2);
    expect(after.totals.partialRequests).toBe(before.totals.partialRequests + 2);
    expect(after.totals.partialBytes).toBe(before.totals.partialBytes + 100);
    expect(after.totals.originalBytes).toBe(before.totals.originalBytes);
    expect(after.totals.optimizedBytes).toBe(before.totals.optimizedBytes);
    expect(after.totals.savedBytes).toBe(before.totals.savedBytes);
    expect(after.categories.image.cacheHits).toBe(before.categories.image.cacheHits + 2);
    expect(after.categories.image.partialBytes).toBe(before.categories.image.partialBytes + 100);
  });
});
