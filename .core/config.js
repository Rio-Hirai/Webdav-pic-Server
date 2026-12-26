// === 設定管理モジュール ===
const fs = require("fs");
const path = require("path");
const { isIPv4 } = require("node:net");

/**
 * タイムスタンプ生成関数
 * ISO8601形式のUTCタイムスタンプを生成（ログ出力用）
 * @returns {string} ISO8601形式のタイムスタンプ
 */
function timestamp() {
  // 日本時間 (JST) の ISO 8601 形式で出力する
  // 例: 2025-09-21T14:03:05
  const dt = new Date();
  const formatted = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(dt);
  // Intl.DateTimeFormat with 'sv-SE' returns 'YYYY-MM-DD HH:mm:ss'
  return formatted.replace(" ", "T");
}

/**
 * ロガー実装
 * 構造化ログ出力のためのシンプルなロガー
 * - 全ログにISO8601タイムスタンプを付与
 * - レベル別の出力先分離（info/warn: stdout, error: stderr）
 * - child/flushメソッドは互換性のため空実装
 */
const logger = {
  info: (...args) => console.log(`[${timestamp()}] INFO: ${args.join(" ")}`), // infoはstdoutに出力
  warn: (...args) => console.log(`[${timestamp()}] WARN: ${args.join(" ")}`), // warnはstdoutに出力
  error: (...args) =>
    console.error(`[${timestamp()}] ERROR: ${args.join(" ")}`), // errorはstderrに出力
  child: () => logger, // 子ロガー（互換性のため）
  flush: () => {}, // フラッシュ（互換性のため）
};

// 初回の loadConfig と設定再読込の両方を、コマンド実行時に反映する。
function getMagickCommand() {
  return getDynamicConfig("MAGICK_PATH");
}

// 設定ファイル監視と動的設定更新機能
const CONFIG_FILE = path.join(__dirname, "..", "config.json");
const CONFIG_WATCH_INTERVAL = 10000; // 10秒間隔で設定ファイルを監視（より迅速な変更検出）

// 前回の設定値を保存するオブジェクト
let lastConfigValues = {};
const SHARP_CONFIG_KEYS = new Set(["MAX_CONCURRENCY", "SHARP_MEMORY_LIMIT", "SHARP_PIXEL_LIMIT"]);

const integer = (min, max = Number.MAX_SAFE_INTEGER, scale = 1) => ({
  type: "integer", min, max, scale,
});
const boolean = { type: "boolean" };
const text = { type: "string" };
const nonblank = { type: "string", pattern: ".*\\S.*" };

// 保存・実行時取得・画面の入力制約に共通で使う定義。単位は config.json に合わせる。
const EDITABLE_CONFIG = {
  COMPRESSION_ENABLED: { ...boolean, default: true },
  COMPRESSION_THRESHOLD: { type: "number", min: 0, max: 1, default: 0.3 },
  PORT: { ...integer(0, 65535), default: 1901 },
  ROOT_PATH: { ...nonblank, default: "Z:/書籍" },
  MAX_LIST: { ...integer(10, 10000), default: 1280 },
  IMAGE_CONVERSION_ENABLED: { ...boolean, default: true },
  PHOTO_SIZE: { ...integer(100, 8192), default: 1024 },
  DEFAULT_QUALITY: { ...integer(10, 100), default: 70 },
  IMAGE_MODE: { ...integer(1, 3), default: 2 },
  CACHE_TTL_MS: { ...integer(60000, 86400000, 1000), default: 5 * 60 * 1000 },
  CACHE_MIN_SIZE: { ...integer(1024, 104857600, 1024), default: 1024 * 1024 },
  MAX_CONCURRENCY: { ...integer(1, 32), default: 16 },
  SHARP_MEMORY_LIMIT: { ...integer(16, 8192), default: 256 },
  SHARP_PIXEL_LIMIT: { ...integer(1000000, 1000000000), default: 50000000 },
  WEBP_EFFORT: { ...integer(0, 6), default: 1 },
  WEBP_EFFORT_FAST: { ...integer(0, 6), default: 0 },
  WEBP_PRESET: {
    type: "string", values: ["default", "picture", "photo", "drawing", "icon", "text"],
    default: "default",
  },
  WEBP_DETAILED_ENABLED: { ...boolean, default: true },
  RATE_LIMIT_ENABLED: { ...boolean, default: true },
  RATE_LIMIT_REQUESTS: { ...integer(1, 1000), default: 50 },
  RATE_LIMIT_WINDOW_MS: { ...integer(1000, 300000, 1000), default: 60000 },
  EMERGENCY_DISABLE_RATE_LIMIT: { ...boolean, default: false },
  RESTART_ENABLED: { ...boolean, default: false },
  RESTART_TIME: {
    ...text, pattern: "([01]?[0-9]|2[0-3]):[0-5][0-9]", pad: 5, default: "12:10",
  },
  PRELOAD_ENABLED: { ...boolean, default: true },
  PRELOAD_MAX_FILES: { ...integer(1), default: 8 },
  PRELOAD_CONCURRENCY: { ...integer(1), default: 5 },
  MEMORY_CACHE_MAX_SIZE_MB: { ...integer(1), default: 512 },
};

function parseSettingsLanSubnet(value) {
  const [address, prefix, ...rest] = value.split("/");
  if (rest.length || !isIPv4(address) || !/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(prefix)) return null;

  const [first, second] = address.split(".").map(Number);
  const prefixLength = Number(prefix);
  const isPrivate = (first === 10 && prefixLength >= 8) ||
    (first === 172 && second >= 16 && second <= 31 && prefixLength >= 12) ||
    (first === 192 && second === 168 && prefixLength >= 16);
  return isPrivate ? { address, prefixLength } : null;
}

const FILE_ONLY_CONFIG = {
  MAGICK_PATH: { ...nonblank, trim: true, default: "magick" },
  WEBP_REDUCTION_EFFORT: { ...integer(0, 6), default: 0 }, // ImageMagick との互換用
  RATE_LIMIT_QUEUE_SIZE: { ...integer(10, 1000), default: 100 },
  STACK_MAX_SIZE: { ...integer(50, 500), default: 250 },
  STACK_PROCESSING_DELAY_MS: { ...integer(1, 100), default: 3 },
  SSL_CERT_PATH: { ...text, trim: true, default: "" },
  SSL_KEY_PATH: { ...text, trim: true, default: "" },
  WEBDAV_WRITE_ENABLED: { ...boolean, default: false },
  SETTINGS_LAN_SUBNET: {
    ...text, trim: true, default: "", validate: (value) => value === "" || parseSettingsLanSubnet(value) !== null,
  },
  MAX_ACTIVE_REQUESTS: integer(0),
  REQUEST_TIMEOUT_MS: integer(0),
  DROP_REQUESTS_WHEN_OVERLOADED: boolean,
  AGGRESSIVE_DROP_ENABLED: boolean,
  AGGRESSIVE_DROP_THRESHOLD: { type: "number", min: 0, max: 1 },
  AGGRESSIVE_DROP_WINDOW_MS: integer(0),
  EMERGENCY_RESET_ENABLED: boolean,
  EMERGENCY_RESET_THRESHOLD: { type: "number", min: 0, max: 1 },
  EMERGENCY_RESET_WINDOW_MS: integer(0),
};

const CONFIG_RULES = { ...EDITABLE_CONFIG, ...FILE_ONLY_CONFIG };

function normalizeConfigValue(rule, value) {
  if (value === undefined) return undefined;
  if (rule.type === "integer" || rule.type === "number") {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) {
      return undefined;
    }
    const number = Number(value);
    if (number < rule.min || number > rule.max) return undefined;
    if (rule.type === "integer" && !Number.isSafeInteger(number)) return undefined;
    return Number.isFinite(number) ? number : undefined;
  }
  if (rule.type === "boolean") {
    if (typeof value === "boolean") return value;
    if (typeof value !== "string") return undefined;
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
    return undefined;
  }

  if (typeof value !== "string") return undefined;
  const normalized = rule.trim ? value.trim() : value;
  if (rule.values && !rule.values.includes(normalized)) return undefined;
  if (rule.pattern && !new RegExp("^(?:" + rule.pattern + ")$").test(normalized)) {
    return undefined;
  }
  if (rule.validate && !rule.validate(normalized)) return undefined;
  return rule.pad ? normalized.padStart(rule.pad, "0") : normalized;
}

function validateConfigValue(key, value, defaultValue) {
  if (!Object.hasOwn(CONFIG_RULES, key)) return value;
  const normalized = normalizeConfigValue(CONFIG_RULES[key], value);
  if (normalized !== undefined) return normalized;
  logger.warn(`[設定値無効] ${key}: "${value}" → デフォルト値 ${defaultValue} を使用`);
  return defaultValue;
}

const STARTUP_ENV = Object.fromEntries(
  Object.keys(CONFIG_RULES).map((key) => [key, process.env[key]])
);
const RESTART_CONFIG_KEYS = [
  "PORT", "ROOT_PATH", "SSL_CERT_PATH", "SSL_KEY_PATH", "WEBDAV_WRITE_ENABLED",
  "RESTART_ENABLED", "RESTART_TIME", "SETTINGS_LAN_SUBNET",
];

function valueWithDefault(key, value) {
  const rule = CONFIG_RULES[key];
  return normalizeConfigValue(rule, value) ?? rule.default;
}

function getRestartConfig(values = process.env) {
  return Object.fromEntries(
    RESTART_CONFIG_KEYS.map((key) => [key, valueWithDefault(key, values[key])])
  );
}

function getSettingsState(fileConfig, restartConfig) {
  // 現在の process.env は直前に読み込んだファイルで上書き済みの可能性がある。
  // 省略されたキーは、次回の実行時読込と同じくプロセス起動時の環境値へ戻す。
  const nextValue = (key) => valueWithDefault(key, Object.hasOwn(fileConfig, key)
    ? String(fileConfig[key])
    : STARTUP_ENV[key]);
  const config = Object.fromEntries(
    Object.keys(EDITABLE_CONFIG).map((key) => [key, nextValue(key)])
  );
  const restartRequired = RESTART_CONFIG_KEYS.filter((key) => {
    const active = restartConfig[key];
    const saved = nextValue(key);
    if (active === saved) return false;
    if (key === "ROOT_PATH") return path.relative(active, saved) !== "";
    return true;
  });
  return { config, rules: EDITABLE_CONFIG, restartRequired };
}

function parseConfigObject(content) {
  const config = JSON.parse(content);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new SyntaxError("config.json must contain a JSON object");
  }
  return config;
}

function selectFileConfig(config) {
  return Object.fromEntries(
    Object.entries(config).filter(([key]) => Object.hasOwn(CONFIG_RULES, key))
  );
}

function isEditableConfigPatch(config) {
  return config !== null && typeof config === "object" && !Array.isArray(config) &&
    Object.entries(config).every(([key, value]) =>
      Object.hasOwn(EDITABLE_CONFIG, key) &&
      ["string", "number", "boolean"].includes(typeof value)
    );
}

function configValuesEquivalent(a, b) {
  if (a === b) return true;
  if (typeof a === "boolean" || typeof b === "boolean") {
    return String(a).toLowerCase() === String(b).toLowerCase();
  }
  if (
    (typeof a === "number" || typeof b === "number") &&
    a !== "" &&
    b !== "" &&
    !Number.isNaN(Number(a)) &&
    !Number.isNaN(Number(b))
  ) {
    return Number(a) === Number(b);
  }
  return String(a) === String(b);
}

/**
 * UI / API から来た設定を validateConfigValue で正規化する。
 * 不正値は previous（既存 config.json）を優先し、それも不正なら設定定義の既定値へ戻す。
 * HTTP 200 と本文 "OK" は変えない（呼び出し側の契約）。
 * @param {object} incoming
 * @param {object} [previous]
 * @returns {object}
 */
function sanitizeConfigForSave(incoming, previous) {
  const prev = previous && typeof previous === "object" ? previous : {};
  const sanitized = { ...prev };

  for (const [key, rawValue] of Object.entries(incoming || {})) {
    if (!Object.hasOwn(EDITABLE_CONFIG, key)) continue;
    const hardcoded = EDITABLE_CONFIG[key].default;

    let previousCandidate = hardcoded;
    if (Object.prototype.hasOwnProperty.call(prev, key)) {
      previousCandidate = validateConfigValue(key, prev[key], hardcoded);
    }

    const nextValue = validateConfigValue(key, rawValue, previousCandidate);
    sanitized[key] = nextValue;

    if (!configValuesEquivalent(rawValue, nextValue)) {
      logger.warn(
        `[設定保存] ${key}: ${JSON.stringify(rawValue)} → ${JSON.stringify(nextValue)}`
      );
    }
  }

  return sanitized;
}

/**
 * 動的設定読み込み関数
 * config.jsonから設定を読み込み、環境変数を動的に更新
 */
function getDynamicConfig(key, defaultValue = CONFIG_RULES[key]?.default) {
  const value = process.env[key];
  if (value === undefined) return defaultValue;

  // 設定値の検証を実行
  const validatedValue = validateConfigValue(key, value, defaultValue);

  // デバッグ用ログ（型変換の確認）- 初回のみ出力
  if (key === "SHARP_PIXEL_LIMIT" && !global.sharpPixelLimitLogged) {
    logger.info(
      `[設定デバッグ] ${key}: "${value}" (型: ${typeof value}) → ${validatedValue} (型: ${typeof validatedValue})`
    );
    global.sharpPixelLimitLogged = true;
  }

  return validatedValue;
}

// 未作成の設定ファイルは環境変数で起動する構成として扱う。
function readFileConfig() {
  try {
    return selectFileConfig(parseConfigObject(fs.readFileSync(CONFIG_FILE, "utf8")));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new Error("[設定読み込みエラー] config.json", { cause: error });
  }
}

function readRestartSettings() {
  const values = { ...STARTUP_ENV, ...readFileConfig() };
  if (values.PORT !== undefined && normalizeConfigValue(EDITABLE_CONFIG.PORT, values.PORT) === undefined) {
    throw new Error("設定ポートが無効です。");
  }
  return getRestartConfig(values);
}

/**
 * 設定ファイル読み込み関数
 * config.jsonから設定を読み込み、環境変数を動的に更新（差分のみログ出力）
 */
function loadConfig({ failOnError = false } = {}) {
  try {
    const saved = readFileConfig();
    if (saved !== undefined || Object.keys(lastConfigValues).length > 0) {
      const currentConfigValues = saved ?? {};

      let updatedCount = 0;
      let sharpConfigChanged = false;

      // 前回の設定値と比較して差分を検出
      for (const [key, rawValue] of Object.entries(currentConfigValues)) {
        // process.env には文字列として保存する必要があるが、JSONからは数値やbooleanが来るので文字列化
        const value = String(rawValue);

        // 値が変更された場合のみ更新
        if (lastConfigValues[key] !== value) {
          process.env[key] = value;

          if (lastConfigValues[key] !== undefined) {
            // 既存設定の変更
            logger.info(
              `[設定変更] ${key}: ${lastConfigValues[key]} → ${value}`
            );

            // 重要な設定変更の場合は追加情報を出力
            if (key === "DEFAULT_QUALITY") {
              logger.info(
                `[品質設定更新] 画像変換のデフォルト品質が ${value}% に変更されました`
              );
            } else if (key === "COMPRESSION_THRESHOLD") {
              logger.info(
                `[圧縮設定更新] 圧縮閾値が ${(parseFloat(value) * 100).toFixed(
                  1
                )}% に変更されました`
              );
            } else if (key === "COMPRESSION_ENABLED") {
              logger.info(
                `[圧縮設定更新] 圧縮機能が ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "PHOTO_SIZE") {
              logger.info(
                `[画像サイズ設定更新] 画像リサイズサイズが ${value}px に変更されました`
              );
            } else if (key === "MAX_LIST") {
              logger.info(
                `[リスト設定更新] 最大リスト数が ${value}件 に変更されました`
              );
            } else if (key === "CACHE_TTL_MS") {
              logger.info(
                `[キャッシュ設定更新] キャッシュ有効期間が ${Math.floor(
                  parseInt(value) / 1000
                )}秒 に変更されました`
              );
            } else if (key === "CACHE_MIN_SIZE") {
              logger.info(
                `[キャッシュ設定更新] キャッシュ最小サイズが ${Math.floor(
                  parseInt(value) / 1024
                )}KB に変更されました`
              );
            } else if (key === "MAX_CONCURRENCY") {
              logger.info(
                `[並列処理設定更新] 最大並列数が ${value} に変更されました`
              );
            } else if (key === "SHARP_MEMORY_LIMIT") {
              logger.info(
                `[Sharp設定更新] メモリキャッシュ制限が ${value}MB に変更されました`
              );
            } else if (key === "SHARP_PIXEL_LIMIT") {
              logger.info(
                `[Sharp設定更新] ピクセル制限が ${parseInt(
                  value
                ).toLocaleString()} に変更されました`
              );
            } else if (key === "RATE_LIMIT_ENABLED") {
              logger.info(
                `[レート制限設定更新] レート制限が ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "RATE_LIMIT_REQUESTS") {
              logger.info(
                `[レート制限設定更新] 1分間あたりのリクエスト数が ${value} に変更されました`
              );
            } else if (key === "RATE_LIMIT_WINDOW_MS") {
              logger.info(
                `[レート制限設定更新] 時間窓が ${value}ms に変更されました`
              );
            } else if (key === "RATE_LIMIT_QUEUE_SIZE") {
              logger.info(
                `[レート制限設定更新] キューサイズ制限が ${value} に変更されました`
              );
            } else if (key === "EMERGENCY_DISABLE_RATE_LIMIT") {
              logger.warn(
                `[緊急時設定更新] レート制限が ${
                  value === "true" ? "無効化" : "有効"
                } に変更されました`
              );
            } else if (key === "MAX_ACTIVE_REQUESTS") {
              logger.info(
                `[過負荷対策設定更新] 最大同時リクエスト数が ${value} に変更されました`
              );
            } else if (key === "REQUEST_TIMEOUT_MS") {
              logger.info(
                `[過負荷対策設定更新] リクエストタイムアウトが ${value}ms に変更されました`
              );
            } else if (key === "DROP_REQUESTS_WHEN_OVERLOADED") {
              logger.warn(
                `[過負荷対策設定更新] 過負荷時のリクエスト破棄が ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "AGGRESSIVE_DROP_ENABLED") {
              logger.warn(
                `[積極的破棄設定更新] 積極的破棄が ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "AGGRESSIVE_DROP_THRESHOLD") {
              logger.info(
                `[積極的破棄設定更新] 破棄閾値が ${value} リクエストに変更されました`
              );
            } else if (key === "AGGRESSIVE_DROP_WINDOW_MS") {
              logger.info(
                `[積極的破棄設定更新] 時間窓が ${value}ms に変更されました`
              );
            } else if (key === "EMERGENCY_RESET_ENABLED") {
              logger.warn(
                `[緊急リセット設定更新] 緊急リセットが ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "EMERGENCY_RESET_THRESHOLD") {
              logger.info(
                `[緊急リセット設定更新] リセット閾値が ${value} リクエストに変更されました`
              );
            } else if (key === "EMERGENCY_RESET_WINDOW_MS") {
              logger.info(
                `[緊急リセット設定更新] リセット時間窓が ${value}ms に変更されました`
              );
            } else if (key === "IMAGE_CONVERSION_ENABLED") {
              logger.info(
                `[画像変換設定更新] 画像変換機能が ${
                  value === "true" ? "有効" : "無効"
                } に変更されました`
              );
            } else if (key === "IMAGE_MODE") {
              logger.info(
                `[画像処理モード設定更新] 画像処理モードが ${value} に変更されました`
              );
            }
          } else {
            // 新規設定の追加
            logger.info(`[設定追加] ${key}=${value}`);
          }

          updatedCount++;

          // Sharp関連の設定変更検出
          if (SHARP_CONFIG_KEYS.has(key)) {
            sharpConfigChanged = true;
          }
        }
      }

      // 削除された設定を検出
      for (const [key, value] of Object.entries(lastConfigValues)) {
        if (currentConfigValues[key] === undefined) {
          const startupValue = STARTUP_ENV[key];
          if (startupValue === undefined) delete process.env[key];
          else process.env[key] = startupValue;
          logger.info(`[設定削除] ${key}=${value}`);
          updatedCount++;
          if (SHARP_CONFIG_KEYS.has(key)) sharpConfigChanged = true;
        }
      }

      // 前回の設定値を更新（型を文字列に合わせて保存）
      lastConfigValues = {};
      for (const [k, v] of Object.entries(currentConfigValues)) {
        lastConfigValues[k] = String(v);
      }

      // 変更があった場合のみサマリーログを出力
      if (updatedCount > 0) {
        logger.info(`[設定監視] ${updatedCount}個の設定を更新しました`);
      }

      return { sharpConfigChanged };
    }
  } catch (error) {
    if (failOnError) throw error;
    logger.warn(`[設定読み込みエラー] ${error.message}`);
  }

  return { sharpConfigChanged: false };
}

// 初期設定読み込み
loadConfig();

// 設定監視停止関数（互換性のため残す）
// 注: 設定ファイルの監視はmain.jsで実行されるため、このモジュールでは監視を開始しない
function stopConfigMonitoring() {
  // 監視はmain.jsで管理されるため、ここでは何もしない
  // 互換性のため関数は残す
}

// 圧縮機能の有効/無効制御（動的設定対応）
function getCompressionEnabled() {
  return getDynamicConfig("COMPRESSION_ENABLED");
}

function getCompressionThreshold() {
  return getDynamicConfig("COMPRESSION_THRESHOLD");
}

// 画像変換機能の有効/無効制御（動的設定対応）
function getImageConversionEnabled() {
  return getDynamicConfig("IMAGE_CONVERSION_ENABLED");
}

// 動的キャッシュ設定読み込み関数
const getCacheMinSize = () => getDynamicConfig("CACHE_MIN_SIZE");
const getCacheTTL = () => getDynamicConfig("CACHE_TTL_MS");

// メモリ管理設定読み込み関数
const getMaxConcurrency = () => getDynamicConfig("MAX_CONCURRENCY");
const getSharpMemoryLimit = () => getDynamicConfig("SHARP_MEMORY_LIMIT");
const getSharpPixelLimit = () => getDynamicConfig("SHARP_PIXEL_LIMIT");

// レート制限設定読み込み関数
const getRateLimitEnabled = () => getDynamicConfig("RATE_LIMIT_ENABLED");
const getRateLimitRequests = () => getDynamicConfig("RATE_LIMIT_REQUESTS");
const getRateLimitWindow = () => getDynamicConfig("RATE_LIMIT_WINDOW_MS");
const getRateLimitQueueSize = () => getDynamicConfig("RATE_LIMIT_QUEUE_SIZE");

// 過負荷対策設定読み込み関数
const getMaxActiveRequests = () => getDynamicConfig("MAX_ACTIVE_REQUESTS", 10); // 最大同時リクエスト数
const getRequestTimeout = () => getDynamicConfig("REQUEST_TIMEOUT_MS", 5000); // リクエストタイムアウト（ミリ秒）
const getDropRequestsWhenOverloaded = () =>
  getDynamicConfig("DROP_REQUESTS_WHEN_OVERLOADED", true); // 過負荷時のリクエスト破棄

// 積極的破棄設定読み込み関数
const getAggressiveDropEnabled = () =>
  getDynamicConfig("AGGRESSIVE_DROP_ENABLED", true); // 積極的破棄有効
const getAggressiveDropThreshold = () =>
  getDynamicConfig("AGGRESSIVE_DROP_THRESHOLD", 20); // 破棄閾値（リクエスト数）
const getAggressiveDropWindow = () =>
  getDynamicConfig("AGGRESSIVE_DROP_WINDOW_MS", 3000); // 時間窓（ミリ秒）

// 緊急リセット設定読み込み関数
const getEmergencyResetEnabled = () =>
  getDynamicConfig("EMERGENCY_RESET_ENABLED", true); // 緊急リセット有効
const getEmergencyResetThreshold = () =>
  getDynamicConfig("EMERGENCY_RESET_THRESHOLD", 15); // リセット閾値（リクエスト数）
const getEmergencyResetWindow = () =>
  getDynamicConfig("EMERGENCY_RESET_WINDOW_MS", 3000); // 時間窓（ミリ秒）

// サーバー設定読み込み関数
const getServerPort = () => getDynamicConfig("PORT");
const getServerRootPath = () => getDynamicConfig("ROOT_PATH");
const getSSLCertPath = () => getDynamicConfig("SSL_CERT_PATH");
const getSSLKeyPath = () => getDynamicConfig("SSL_KEY_PATH");

// 画像処理モードと WebP 設定
const getImageMode = () => getDynamicConfig("IMAGE_MODE");
const getWebpEffort = () => getDynamicConfig("WEBP_EFFORT");
const getWebpEffortFast = () => getDynamicConfig("WEBP_EFFORT_FAST");
const getWebpPreset = () => getDynamicConfig("WEBP_PRESET");
const getWebpReductionEffort = () => getDynamicConfig("WEBP_REDUCTION_EFFORT");

module.exports = {
  logger, // ロガー
  CONFIG_FILE,
  parseConfigObject,
  parseSettingsLanSubnet,
  selectFileConfig,
  isEditableConfigPatch,
  getRestartConfig,
  readRestartSettings,
  getSettingsState,
  getMagickCommand,
  get MAGICK_CMD() { return getMagickCommand(); }, // 既存のプロパティ参照との互換性
  getDynamicConfig, // 動的設定読み込み関数
  validateConfigValue, // 設定値検証
  sanitizeConfigForSave, // /setting/save 用の正規化
  loadConfig, // 設定ファイル読み込み関数
  stopConfigMonitoring, // 設定監視停止関数
  getCompressionEnabled, // 圧縮機能の有効/無効制御
  getCompressionThreshold, // 圧縮閾値
  getImageConversionEnabled, // 画像変換機能の有効/無効制御
  getCacheMinSize, // キャッシュ対象の最小ファイルサイズ
  getCacheTTL, // キャッシュファイルの有効期間
  getMaxConcurrency, // 最大並列処理数
  getSharpMemoryLimit, // Sharpメモリキャッシュ制限（MB）
  getSharpPixelLimit, // Sharpピクセル制限
  getRateLimitEnabled, // レート制限有効
  getRateLimitRequests, // 1分間あたりのリクエスト数
  getRateLimitWindow, // 時間窓（ミリ秒）
  getRateLimitQueueSize, // キューサイズ制限
  getMaxActiveRequests, // 最大同時リクエスト数
  getRequestTimeout, // リクエストタイムアウト（ミリ秒）
  getDropRequestsWhenOverloaded, // 過負荷時のリクエスト破棄
  getAggressiveDropEnabled, // 積極的破棄有効
  getAggressiveDropThreshold, // 破棄閾値（リクエスト数）
  getAggressiveDropWindow, // 時間窓（ミリ秒）
  getEmergencyResetEnabled, // 緊急リセット有効
  getEmergencyResetThreshold, // リセット閾値（リクエスト数）
  getEmergencyResetWindow, // 時間窓（ミリ秒）
  getServerPort, // サーバーポート
  getServerRootPath, // サーバールートパス
  getSSLCertPath, // SSL証明書パス
  getSSLKeyPath, // SSL秘密鍵パス
  getImageMode, // 画像処理モード
  getWebpEffort, // WebP effort 設定 (0-6)
  getWebpEffortFast, // WebP effort fast 設定 (0-6)
  getWebpPreset, // WebP preset 設定
  getWebpReductionEffort, // WebP reduction effort 設定
};
