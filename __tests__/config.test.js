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

  test("設定画面の許可LANはプライベートIPv4サブネットに限る", () => {
    expect(getDynamicConfig("SETTINGS_LAN_SUBNET")).toBe("");
    for (const subnet of ["192.168.3.0/24", "10.0.0.0/8", "172.16.0.0/12", "192.168.3.3/32"]) {
      process.env.SETTINGS_LAN_SUBNET = subnet;
      expect(getDynamicConfig("SETTINGS_LAN_SUBNET")).toBe(subnet);
    }
    for (const subnet of ["0.0.0.0/0", "203.0.113.0/24", "192.168.0.0/15", "10.0.0.0/7", "192.168.3.256/24", "192.168.3.0/33", "::1/128"]) {
      process.env.SETTINGS_LAN_SUBNET = subnet;
      expect(getDynamicConfig("SETTINGS_LAN_SUBNET")).toBe("");
    }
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
   * 既存も 99 ならハードコード既定 16。画面の管理対象外の既存値は保持する。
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

    const patch = sanitizeConfigForSave(
      { DEFAULT_QUALITY: 80, SSL_CERT_PATH: "other.pem", CUSTOM_FLAG: "other" },
      { SSL_CERT_PATH: "original.pem", CUSTOM_FLAG: "keep" }
    );
    expect(patch).toEqual({
      DEFAULT_QUALITY: 80,
      SSL_CERT_PATH: "original.pem",
      CUSTOM_FLAG: "keep",
    });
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

  test.each([
    ["DEFAULT_QUALITY", 10, 100],
    ["CACHE_TTL_MS", 60_000, 86_400_000],
    ["CACHE_MIN_SIZE", 1024, 104_857_600],
    ["RATE_LIMIT_WINDOW_MS", 1_000, 300_000],
    ["PORT", 0, 65_535],
  ])("%s はフォーム・保存・実行で同じ上下限を使う", (key, min, max) => {
    const { rules } = config.getSettingsState({}, config.getRestartConfig());
    expect(rules[key]).toMatchObject({ min, max });
    for (const value of [min, max]) {
      expect(config.sanitizeConfigForSave({ [key]: value })[key]).toBe(value);
      process.env[key] = String(value);
      expect(getDynamicConfig(key)).toBe(value);
    }
    for (const value of [min - 1, min + 0.5, max + 1]) {
      expect(config.sanitizeConfigForSave({ [key]: value }, { [key]: max })[key]).toBe(max);
      process.env[key] = String(value);
      expect(getDynamicConfig(key)).toBe(rules[key].default);
    }
  });

  test("圧縮閾値0と正規化済みの自動再起動時刻をそのまま実行時に使用する", () => {
    const saved = config.sanitizeConfigForSave({ COMPRESSION_THRESHOLD: 0, RESTART_TIME: "3:15" });
    expect(saved).toEqual({ COMPRESSION_THRESHOLD: 0, RESTART_TIME: "03:15" });
    process.env.COMPRESSION_THRESHOLD = String(saved.COMPRESSION_THRESHOLD);
    process.env.RESTART_TIME = "3:15";
    expect(config.getCompressionThreshold()).toBe(0);
    expect(config.getRestartConfig().RESTART_TIME).toBe("03:15");
  });
});
