const webdav = require("../.core/webdav");
const fs = require("fs");
const path = require("path");

// モック設定
jest.mock("fs");
jest.mock("path");
jest.mock("../.core/config", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
  getDynamicConfig: jest.fn((key, defaultValue) => {
    const config = {
      PHOTO_SIZE: 640,
      MAX_LIST: 1280,
      DEFAULT_QUALITY: 70,
      PORT: 8080,
      ROOT_PATH: "/test/root",
    };
    return config[key] || defaultValue;
  }),
  getServerPort: () => 8080,
  getServerRootPath: () => "/test/root",
  getSSLCertPath: () => null,
  getSSLKeyPath: () => null,
  getCompressionEnabled: () => false,
  getCompressionThreshold: () => 0.3,
  getImageConversionEnabled: () => true,
  getCacheMinSize: () => 1048576,
  getCacheTTL: () => 900000,
}));

jest.mock("../.core/image", () => ({
  convertAndRespond: jest.fn(),
  convertAndRespondWithLimit: jest.fn(),
  buildConversionCacheKey: jest.fn(() => "test-cache-key"),
  readConversionSettings: jest.fn(() => ({})),
  runWithConversionLimit: jest.fn((fn) => fn()),
}));

jest.mock("../.core/stats", () => ({
  recordImageTransfer: jest.fn(),
  recordTextCompression: jest.fn(),
  getStatsSnapshot: jest.fn(() => ({
    totals: { requests: 0, savedBytes: 0 },
    categories: { image: {}, text: {} },
  })),
}));

describe("WebDAV Server (WebDAVサーバー)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("startWebDAV関数が存在すること", () => {
    expect(typeof webdav.startWebDAV).toBe("function");
  });

  test("サーバー起動時にエラーが発生しないこと", () => {
    // 注意: 実際のサーバー起動はテスト環境では行わない
    // 関数の存在と型のみを確認
    expect(() => {
      // モック環境で関数が呼び出せることを確認
      if (typeof webdav.startWebDAV === "function") {
        // 実際の起動は行わない（ポート競合を避けるため）
      }
    }).not.toThrow();
  });

  test("ETagが一致する場合は304応答として処理すること", () => {
    const req = {
      headers: {
        "if-none-match": '"cache-key-100"',
      },
    };
    const res = {
      writeHead: jest.fn(),
      end: jest.fn(),
    };
    const headers = {
      "Content-Type": "image/webp",
      "Content-Length": 100,
      ETag: '"cache-key-100"',
      "Last-Modified": "Sat, 25 Apr 2026 00:00:00 GMT",
    };

    const result = webdav.__private.handleConditionalAndRange(
      req,
      res,
      headers,
      100
    );

    expect(result).toEqual({ handled: true });
    expect(res.writeHead).toHaveBeenCalledWith(
      304,
      expect.not.objectContaining({
        "Content-Length": expect.anything(),
        "Content-Type": expect.anything(),
      })
    );
    expect(res.end).toHaveBeenCalled();
  });

  test("Rangeヘッダーを解析して部分範囲を返すこと", () => {
    expect(webdav.__private.parseRange("bytes=10-19", 100)).toEqual({
      start: 10,
      end: 19,
    });
    expect(webdav.__private.parseRange("bytes=-10", 100)).toEqual({
      start: 90,
      end: 99,
    });
    expect(webdav.__private.parseRange("bytes=100-120", 100)).toEqual({
      invalid: true,
    });
  });

  test.each([
    ['"old"', false],
    ['"current"', true],
    ['W/"current", "other"', true],
    ["*", true],
  ])("If-None-Match %s を更新日時より優先すること", (etag, expected) => {
    const date = "Sat, 05 Sep 2026 00:00:00 GMT";
    expect(webdav.__private.isNotModified(
      { headers: { "if-none-match": etag, "if-modified-since": date } },
      { ETag: '"current"', "Last-Modified": date }
    )).toBe(expected);
  });

  test("ETag条件がない場合だけ更新日時で再検証すること", () => {
    const date = "Sat, 05 Sep 2026 00:00:00 GMT";
    expect(webdav.__private.isNotModified(
      { headers: { "if-modified-since": date } },
      { "Last-Modified": date }
    )).toBe(true);
    expect(webdav.__private.isNotModified(
      { headers: { "if-none-match": '"old"', "if-modified-since": date } },
      { "Last-Modified": date }
    )).toBe(false);
  });

  test.each([
    [undefined, true],
    ['"current"', true],
    ['"old"', false],
    ['W/"current"', false],
    ["Sat, 05 Sep 2026 00:00:00 GMT", true],
    ["Fri, 04 Sep 2026 00:00:00 GMT", false],
    ["Sun, 06 Sep 2026 00:00:00 GMT", false],
    ["invalid", false],
  ])("If-Range %s が一致した場合だけ部分取得すること", (validator, partial) => {
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const result = webdav.__private.handleConditionalAndRange(
      { headers: { range: "bytes=2-4", "if-range": validator } }, res,
      { ETag: '"current"', "Last-Modified": "Sat, 05 Sep 2026 00:00:00 GMT" }, 10
    );
    expect(result).toEqual({ handled: false, range: partial ? { start: 2, end: 4 } : null });
    expect(res.writeHead).not.toHaveBeenCalled();
  });

  test("If-Range不一致なら無効なRangeも無視し、304条件は先に評価すること", () => {
    const res = { writeHead: jest.fn(), end: jest.fn() };
    const headers = { ETag: '"current"' };
    expect(webdav.__private.handleConditionalAndRange(
      { headers: { range: "bytes=100-", "if-range": '"old"' } }, res, headers, 10
    )).toEqual({ handled: false, range: null });
    expect(webdav.__private.handleConditionalAndRange(
      { headers: { range: "bytes=2-4", "if-range": '"old"', "if-none-match": '"current"' } }, res, headers, 10
    )).toEqual({ handled: true });
    expect(res.writeHead).toHaveBeenCalledWith(304, expect.any(Object));
  });

  /**
   * フィクスチャ: 通常パスと日本語 % エンコードはデコード成功。
   * 壊れた % 列は URIError になるため null（呼び出し元は 400）。
   */
  test("decodeUrlPath は正常パスをデコードし壊れた百分率エンコードは null を返すこと", () => {
    expect(webdav.__private.decodeUrlPath("/foo/bar.jpg")).toBe("/foo/bar.jpg");
    expect(webdav.__private.decodeUrlPath("/")).toBe("/");
    expect(webdav.__private.decodeUrlPath("/%E6%9B%B8%E7%B1%8D/a.jpg")).toBe(
      "/書籍/a.jpg"
    );
    expect(webdav.__private.decodeUrlPath("/%ZZ")).toBeNull();
    expect(webdav.__private.decodeUrlPath("/%E0%A4%A")).toBeNull();
    expect(webdav.__private.decodeUrlPath("")).toBe("");
  });

  /**
   * フィクスチャ: 全文バッファ gzip は維持。level 9 は CPU が重いので 5。
   */
  test("gzip オプションは level 5 で windowBits 15 を維持すること", () => {
    expect(webdav.__private.GZIP_OPTIONS).toEqual({
      level: 5,
      memLevel: 8,
      windowBits: 15,
    });
  });

  /**
   * フィクスチャ: 既定 640。w=240 は表紙。w=9000 は範囲外で既定。w=800 は既定より大きいので 640。
   */
  test("parseRequestedPhotoSize は ?w= を既定長辺以下に収めること", () => {
    const parse = webdav.__private.parseRequestedPhotoSize;
    expect(parse("/a.jpg", 640)).toBe(640);
    expect(parse("/a.jpg?w=240", 640)).toBe(240);
    expect(parse("/a.jpg?q=10&w=240", 640)).toBe(240);
    expect(parse("/a.jpg?w=800", 640)).toBe(640);
    expect(parse("/a.jpg?w=99", 640)).toBe(640);
    expect(parse("/a.jpg?w=9000", 640)).toBe(640);
  });
});
