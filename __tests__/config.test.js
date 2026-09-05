const config = require("../.core/config");

// ロガーのモック
config.logger.warn = jest.fn();
config.logger.info = jest.fn();

describe("Config Validation (設定検証)", () => {
  const { getDynamicConfig } = config;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {}; // 環境変数をクリア
  });

  afterAll(() => {
    if (config.stopConfigMonitoring) {
      config.stopConfigMonitoring();
    }
  });

  test("環境変数が未定義の場合、デフォルト値を返すこと", () => {
    const val = getDynamicConfig("SOME_KEY", "default");
    expect(val).toBe("default");
  });

  test("数値を検証すること", () => {
    process.env.MAX_CONCURRENCY = "10";
    expect(getDynamicConfig("MAX_CONCURRENCY", 4)).toBe(10);

    process.env.MAX_CONCURRENCY = "abc";
    expect(getDynamicConfig("MAX_CONCURRENCY", 4)).toBe(4); // デフォルト値にフォールバック
    expect(config.logger.warn).toHaveBeenCalled();
  });

  test("数値の範囲を検証すること", () => {
    // MAX_CONCURRENCY の範囲は 1-32
    process.env.MAX_CONCURRENCY = "100";
    expect(getDynamicConfig("MAX_CONCURRENCY", 4)).toBe(4); // フォールバック

    process.env.MAX_CONCURRENCY = "0";
    expect(getDynamicConfig("MAX_CONCURRENCY", 4)).toBe(4); // フォールバック
  });

  test("真偽値を検証すること", () => {
    process.env.COMPRESSION_ENABLED = "true";
    expect(getDynamicConfig("COMPRESSION_ENABLED", false)).toBe(true);

    process.env.COMPRESSION_ENABLED = "false";
    expect(getDynamicConfig("COMPRESSION_ENABLED", true)).toBe(false);

    process.env.COMPRESSION_ENABLED = "invalid";
    expect(getDynamicConfig("COMPRESSION_ENABLED", true)).toBe(true); // フォールバック
  });

  test("浮動小数点値を検証すること", () => {
    process.env.COMPRESSION_THRESHOLD = "0.5";
    expect(getDynamicConfig("COMPRESSION_THRESHOLD", 0.1)).toBe(0.5);

    process.env.COMPRESSION_THRESHOLD = "1.5"; // > 1.0
    expect(getDynamicConfig("COMPRESSION_THRESHOLD", 0.1)).toBe(0.1); // フォールバック
  });

  /**
   * フィクスチャ: UI スライダー max=8192 / sysinfo 推奨上限=8192。
   * 8192 は有効。8193 と 15 は範囲外なのでデフォルト 256。
   */
  test("SHARP_MEMORY_LIMIT は 16-8192 を受け付け範囲外はデフォルトへ戻すこと", () => {
    process.env.SHARP_MEMORY_LIMIT = "8192";
    expect(getDynamicConfig("SHARP_MEMORY_LIMIT", 256)).toBe(8192);

    process.env.SHARP_MEMORY_LIMIT = "4096";
    expect(getDynamicConfig("SHARP_MEMORY_LIMIT", 256)).toBe(4096);

    process.env.SHARP_MEMORY_LIMIT = "16";
    expect(getDynamicConfig("SHARP_MEMORY_LIMIT", 256)).toBe(16);

    process.env.SHARP_MEMORY_LIMIT = "8193";
    expect(getDynamicConfig("SHARP_MEMORY_LIMIT", 256)).toBe(256);
    expect(config.logger.warn).toHaveBeenCalled();

    process.env.SHARP_MEMORY_LIMIT = "15";
    expect(getDynamicConfig("SHARP_MEMORY_LIMIT", 256)).toBe(256);
  });

  /**
   * フィクスチャ: 既存 MAX_CONCURRENCY=8 が正当。100 は 1-32 外なので 8 に戻す。
   * 既存も 99 ならハードコード既定 16。未知キーは維持。
   */
  test("sanitizeConfigForSave は範囲外を既存値、既存も不正なら既定へ戻すこと", () => {
    const { sanitizeConfigForSave } = config;

    const withPrevious = sanitizeConfigForSave(
      { MAX_CONCURRENCY: 100, DEFAULT_QUALITY: 10 },
      { MAX_CONCURRENCY: 8, DEFAULT_QUALITY: 10 }
    );
    expect(withPrevious.MAX_CONCURRENCY).toBe(8);
    expect(withPrevious.DEFAULT_QUALITY).toBe(10);

    const bothInvalid = sanitizeConfigForSave(
      { MAX_CONCURRENCY: 100 },
      { MAX_CONCURRENCY: 99 }
    );
    expect(bothInvalid.MAX_CONCURRENCY).toBe(16);

    const unknown = sanitizeConfigForSave({ CUSTOM_FLAG: "keep" }, {});
    expect(unknown.CUSTOM_FLAG).toBe("keep");
  });

  test.each([
    ["WEBP_EFFORT", "getWebpEffort", 1],
    ["WEBP_EFFORT_FAST", "getWebpEffortFast", 0],
  ])("%s は保存時と実行時の双方で0-6に制限すること", (key, getter, fallback) => {
    for (const valid of [0, 6]) {
      const saved = config.sanitizeConfigForSave({ [key]: valid }, { [key]: 4 });
      expect(saved[key]).toBe(valid);
      process.env[key] = String(saved[key]);
      expect(config[getter]()).toBe(valid);
    }
    for (const invalid of [-1, 7, 99, "invalid"]) {
      expect(config.sanitizeConfigForSave({ [key]: invalid }, { [key]: 4 })[key]).toBe(4);
      expect(config.sanitizeConfigForSave({ [key]: invalid }, { [key]: 99 })[key]).toBe(fallback);
      process.env[key] = String(invalid);
      expect(config[getter]()).toBe(fallback);
    }
  });
});
