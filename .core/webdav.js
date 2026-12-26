// === WebDAVサーバーシステムモジュール ===
const fs = require("fs"); // ファイルシステム操作 - 同期/非同期ファイルI/O、ディレクトリ操作、opendirSync等のストリーミングAPI
const path = require("path"); // パス操作 - クロスプラットフォーム対応のパス解決、正規化、セキュリティチェック用
const http = require("http"); // HTTPサーバー - 低レベルHTTPサーバー実装、Keep-Alive、タイムアウト設定
const https = require("https"); // HTTPSサーバー - SSL/TLS暗号化通信対応
const { loadSSLOptions } = require("./server-tls");
const { BlockList, isIPv4 } = require("node:net");
const crypto = require("crypto"); // 暗号化・ハッシュ生成 - MD5/SHA256等のハッシュ関数、キャッシュキー生成用
const os = require("os"); // OS情報取得 - CPU数、メモリ情報、プラットフォーム判定、並列度最適化用
const stream = require("stream"); // ストリーム処理 - PassThrough、pipeline等のストリーム操作、メモリ効率化
const { promisify } = require("util"); // コールバック→Promise変換 - 非同期処理の統一化、pipelineのPromise化

// 外部ライブラリ
const webdav = require("webdav-server").v2; // WebDAVサーバー実装 - RFC4918準拠のWebDAVプロトコル、PROPFIND/PROPPATCH等
const { LRUCache } = require("lru-cache"); // LRUキャッシュ管理 - 最近使用されたエントリを優先保持、メモリ効率化

// 設定管理モジュール
const {
  logger, // ロギング機能 - ログ出力、ログレベル、ログファイル管理
  getDynamicConfig, // 動的設定取得 - 設定値の動的取得
  getCompressionEnabled, // 圧縮有効フラグ - 圧縮機能の有効/無効
  getCompressionThreshold, // 圧縮閾値 - 圧縮閾値
  getImageConversionEnabled, // 画像変換有効フラグ - 画像変換機能の有効/無効
  getCacheMinSize, // キャッシュ最小サイズ - キャッシュが有効なファイルサイズの最小値
  getCacheTTL, // キャッシュTTL - キャッシュの有効期限
  getRateLimitEnabled,
  getRateLimitRequests,
  getRateLimitWindow,
  CONFIG_FILE,
  loadConfig,
  getRestartConfig,
  getSettingsState,
  parseConfigObject,
  parseSettingsLanSubnet,
  selectFileConfig,
  isEditableConfigPatch,
  sanitizeConfigForSave, // /setting/save の検証
} = require("./config"); // 設定管理モジュール

// 画像変換モジュール
const {
  convertAndRespondWithLimit,
  buildConversionCacheKey,
  readConversionSettings,
} = require("./image"); // 画像変換モジュール
const imageTemplates = require("../public/js/image-templates");
const {
  recordImageTransfer,
  recordTextCompression,
  getStatsSnapshot,
} = require("./stats");

// メモリキャッシュモジュール
const { memoryCache } = require("./memory-cache");
const { scheduleImagePreload } = require("./image-preload");
const { getImageCachePath } = require("./cache");
const { getContentTypeFromPath } = require("./image-magick-helper");

// ブラウザ向け作品プレビュー（一覧 API のみ。画像本体は既存 WebDAV GET 変換経路を使用）
const { browseDirectory, clearBrowseCache } = require("./review");
const { IMAGE_EXTS } = require("./image-exts");
const { GZIP_OPTIONS, enableWebDavCompression } = require("./webdav-compression");
const { SafePhysicalFileSystem, isDavWriteStagingName } = require("./safe-dav-writes");
const { resolveUnderRoot } = require("./archive-path");
const { createRequestRateLimit } = require("./request-rate-limit");
const pLimit = require("./p-limit-compat");

const pipeline = promisify(stream.pipeline); // ストリーム処理 - PassThrough、pipeline等のストリーム操作、メモリ効率化

function normalizeETag(etag) {
  return String(etag || "").replace(/^W\//, "");
}

/**
 * リクエストパスを decodeURIComponent する。
 * 壊れた % 列は URIError になるため、例外にせず null を返す。
 * 呼び出し元は null のとき 400 を返す（async ハンドラの未処理 rejection 防止）。
 * @param {string} urlPath
 * @returns {string|null}
 */
function decodeUrlPath(urlPath) {
  try {
    return decodeURIComponent(String(urlPath || ""));
  } catch {
    return null;
  }
}

const DAV_READ_METHODS = ["GET", "HEAD", "OPTIONS", "PROPFIND"];
const ADMIN_CHALLENGE = 'Basic realm="WebDAV Admin", charset="UTF-8"';

function requestOrigin(req) {
  return URL.parse(`${req.socket.encrypted ? "https" : "http"}://${req.headers.host || ""}`);
}

function encodeDavPath(decodedPath) {
  const encoded = decodedPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return "/" + encoded + (encoded && decodedPath.endsWith("/") ? "/" : "");
}

function isSettingsLanConnection(req, subnet) {
  if (!subnet) return false;
  const local = (req.socket.localAddress || "").replace(/^::ffff:/, "");
  const peer = (req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const host = req.headers.host;
  return isIPv4(local) && isIPv4(peer) &&
    (host === local || host === `${local}:${req.socket.localPort}`) &&
    subnet.check(local) && subnet.check(peer);
}

function authorizeAdmin(req, res, credentialHash, {
  mutation = false, allowLocalWithoutPassword = false, settingsLanSubnet = null,
} = {}) {
  res.setHeader("Cache-Control", "no-store");
  const origin = requestOrigin(req);
  const address = req.socket.remoteAddress;
  const isLoopback = ["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(address);
  const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers.host || "");
  const localConnection = isLoopback && localHost;
  const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"]
    .some((header) => req.headers[header] !== undefined);
  const settingsWithoutPassword = allowLocalWithoutPassword && !forwarded &&
    ((localConnection && (!credentialHash || settingsLanSubnet)) || isSettingsLanConnection(req, settingsLanSubnet));
  if (!req.socket.encrypted && !localConnection && !settingsWithoutPassword) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Admin access over HTTP is limited to local connections allowed by the server. Use HTTPS for remote access.");
    return false;
  }
  if (mutation && (
    ["cross-site", "same-site"].includes(req.headers["sec-fetch-site"]) ||
    (req.headers.origin !== undefined && req.headers.origin !== origin?.origin)
  )) {
    res.writeHead(403);
    res.end("Forbidden");
    return false;
  }
  if (settingsWithoutPassword) return true;
  if (!credentialHash) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Set WEBDAV_ADMIN_PASSWORD in the server environment and restart the server. Then sign in as admin.");
    return false;
  }
  const encoded = /^Basic +([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization || "")?.[1];
  if (encoded) {
    const supplied = crypto.createHash("sha256").update(Buffer.from(encoded, "base64")).digest();
    if (crypto.timingSafeEqual(supplied, credentialHash)) return true;
  }
  res.writeHead(401, { "WWW-Authenticate": ADMIN_CHALLENGE });
  res.end("Admin authentication required.");
  return false;
}

async function readConfigFile() {
  try {
    return parseConfigObject(await fs.promises.readFile(CONFIG_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

async function writeConfigPatch(patch) {
  const sanitized = sanitizeConfigForSave(patch, await readConfigFile());
  const temporaryPath = `${CONFIG_FILE}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporaryPath, JSON.stringify(sanitized, null, 2), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await fs.promises.rename(temporaryPath, CONFIG_FILE);
  } catch (error) {
    await fs.promises.unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

/**
 * プレビュー表紙など ?w= で長辺 px を上書きする。
 * 欠落・範囲外は defaultSize。設定の PHOTO_SIZE より大きくしない（本文より粗い表紙用）。
 * @param {string} url
 * @param {number} defaultSize
 * @returns {number}
 */
function parseRequestedPhotoSize(url, defaultSize) {
  const cap =
    typeof defaultSize === "number" && defaultSize > 0 ? defaultSize : 8192;
  const m = String(url || "").match(/[?&]w=(\d+)/);
  if (!m) return defaultSize;
  const w = parseInt(m[1], 10);
  if (!Number.isFinite(w) || w < 100 || w > 8192) return defaultSize;
  return Math.min(w, cap);
}

function isNotModified(req, headers) {
  const etag = headers.ETag || headers.Etag;
  const ifNoneMatch = req.headers["if-none-match"];
  if (ifNoneMatch !== undefined) {
    const expected = normalizeETag(etag);
    const matches = String(ifNoneMatch)
      .split(",")
      .map((value) => normalizeETag(value.trim()))
      .some((value) => value === "*" || (Boolean(etag) && value === expected));
    // If-None-Match があれば日時条件を評価しない（不一致でも優先する）。
    return matches;
  }

  const lastModified = headers["Last-Modified"];
  const ifModifiedSince = req.headers["if-modified-since"];
  if (lastModified && ifModifiedSince) {
    const sinceTime = Date.parse(ifModifiedSince);
    const modifiedTime = Date.parse(lastModified);
    if (
      Number.isFinite(sinceTime) &&
      Number.isFinite(modifiedTime) &&
      modifiedTime <= sinceTime
    ) {
      return true;
    }
  }

  return false;
}

function sendNotModified(res, headers) {
  const responseHeaders = { ...headers };
  delete responseHeaders["Content-Length"];
  delete responseHeaders["Content-Type"];
  res.writeHead(304, responseHeaders);
  res.end();
}

function parseRange(rangeHeader, size) {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!match) return { invalid: true };

  let start;
  let end;
  if (match[1] === "" && match[2] === "") return { invalid: true };
  if (match[1] === "") {
    const suffixLength = Number(match[2]);
    if (!Number.isInteger(suffixLength) || suffixLength <= 0)
      return { invalid: true };
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start > end
    ) {
      return { invalid: true };
    }
  }

  if (start >= size) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

function handleConditionalAndRange(req, res, headers, size) {
  if (isNotModified(req, headers)) {
    sendNotModified(res, headers);
    return { handled: true };
  }

  if (req.method === "HEAD") return { handled: false, range: null };

  const ifRange = req.headers["if-range"];
  if (req.headers.range && ifRange !== undefined) {
    const validator = String(ifRange).trim();
    const etag = headers.ETag || headers.Etag;
    let matches;
    if (validator.startsWith('"') || validator.startsWith("W/")) {
      // If-Range は強い ETag の完全一致のみ認める。
      matches = validator.startsWith('"') && validator === etag;
    } else {
      const date = Date.parse(validator);
      matches = Number.isFinite(date) && date === Date.parse(headers["Last-Modified"]);
    }
    if (!matches) return { handled: false, range: null };
  }

  const range = parseRange(req.headers.range, size);
  if (range && range.invalid) {
    res.writeHead(416, {
      "Content-Range": `bytes */${size}`,
      "Accept-Ranges": "bytes",
    });
    res.end();
    return { handled: true };
  }

  return { handled: false, range };
}

function sendStoredImage(req, res, { file, data, size, contentType, etag, lastModified, originalBytes, cacheHit }) {
  const headers = {
    "Content-Type": contentType,
    "Content-Length": size,
    ETag: etag,
    "Accept-Ranges": "bytes",
  };
  if (lastModified) headers["Last-Modified"] = lastModified;
  const { handled, range } = handleConditionalAndRange(req, res, headers, size);
  if (handled) return;
  if (req.method === "HEAD") {
    res.writeHead(200, headers).end();
    return;
  }
  if (range) {
    headers["Content-Length"] = range.end - range.start + 1;
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
  }
  res.once("finish", () => recordImageTransfer({
    originalBytes,
    optimizedBytes: headers["Content-Length"],
    cacheHit,
    partial: Boolean(range),
  }));
  res.writeHead(range ? 206 : 200, headers);
  if (data) {
    res.end(range ? data.subarray(range.start, range.end + 1) : data);
  } else {
    const input = typeof file === "string"
      ? fs.createReadStream(file, range || undefined)
      : file.createReadStream(range || undefined);
    return pipeline(input, res).catch((error) => {
      if (!res.destroyed) res.destroy();
      if (error.code !== "ERR_STREAM_PREMATURE_CLOSE") logger.warn("[画像送信エラー]", error.message);
    });
  }
}

/**
 * WebDAVサーバー起動関数
 * config.jsonの設定でWebDAVサーバーとHTTPサーバーを起動して画像変換機能を提供
 *
 * @param {string|null} activeCacheDir - アクティブキャッシュディレクトリ
 */
function startWebDAV(activeCacheDir, onListening, prepared) {
  loadConfig({ failOnError: !prepared });
  const restartConfig = prepared?.settings ?? getRestartConfig();
  const { PORT, ROOT_PATH, WEBDAV_WRITE_ENABLED: writeEnabled } = restartConfig;
  const sslOptions = prepared ? prepared.sslOptions : loadSSLOptions(restartConfig.SSL_CERT_PATH, restartConfig.SSL_KEY_PATH);
  const useHTTPS = sslOptions !== null;
  const settingsLan = parseSettingsLanSubnet(restartConfig.SETTINGS_LAN_SUBNET);
  const settingsLanSubnet = settingsLan ? new BlockList() : null;
  settingsLanSubnet?.addSubnet(settingsLan.address, settingsLan.prefixLength);
  const retryAfter = createRequestRateLimit({
    enabled: () => getRateLimitEnabled() &&
      String(getDynamicConfig("EMERGENCY_DISABLE_RATE_LIMIT", false)).toLowerCase() !== "true",
    requests: getRateLimitRequests,
    windowMs: getRateLimitWindow,
  });
  const adminPassword = process.env.WEBDAV_ADMIN_PASSWORD;
  const adminCredentialHash = adminPassword
    ? crypto.createHash("sha256").update(`admin:${adminPassword}`).digest()
    : null;
  let saveTail = Promise.resolve();

  // 動的設定読み込み関数
  const getPhotoSize = () => getDynamicConfig("PHOTO_SIZE", 1024); // 写真サイズ - 写真サイズ
  const getMaxList = () => getDynamicConfig("MAX_LIST", 1280); // 最大リスト数 - 最大リスト数
  const getDefaultQuality = () => getDynamicConfig("DEFAULT_QUALITY", 70); // デフォルト品質 - デフォルト品質

  // 画像変換対象の拡張子は `.core/image-exts.js`（プレビュー列挙と同一）

  // 画像のファイル情報は毎回取得し、一覧のみを再利用する。
  const DIR_TTL = 60 * 1000;
  const dirCache = new LRUCache({
    max: 10000, // 最大10,000エントリ（ディレクトリリスト）- 大量画像フォルダでのメモリ不足を防ぐため削減
    ttl: DIR_TTL,
    updateAgeOnGet: false,
  });

  let cacheGeneration = 0;

  function invalidateFileSystemCaches(paths, recursive) {
    cacheGeneration++;
    clearBrowseCache();
    // Match aliases differing only in case on Windows without merging cache entries.
    const normalize = path.sep === "\\" ? (name) => name.toLowerCase() : (name) => name;
    const exact = new Set(paths.flatMap((name) => [normalize(name), normalize(path.dirname(name))]));
    const prefixes = recursive ? paths.map((name) => normalize(path.join(name, path.sep))) : [];
    for (const key of [...dirCache.keys()]) {
      const name = normalize(key);
      if (exact.has(name) || prefixes.some((prefix) => name.startsWith(prefix))) {
        dirCache.delete(key);
      }
    }
  }

  const origStatP = fs.promises.stat.bind(fs.promises);
  const propfindStatLimit = pLimit(4);
  const propfindStats = new WeakMap();

  function readPropfindStat(realPath, context) {
    let stats = propfindStats.get(context.request);
    if (!stats) {
      stats = new Map();
      propfindStats.set(context.request, stats);
    }
    let pending = stats.get(realPath);
    if (!pending) {
      pending = propfindStatLimit(() => {
        if (context.response.destroyed) return null;
        return origStatP(realPath).catch(() => null);
      });
      stats.set(realPath, pending);
    }
    return pending;
  }

  async function readDirCached(dir) {
    const limit = getMaxList();
    const cached = dirCache.get(dir);
    if (cached?.limit === limit) return cached.names;

    const generation = cacheGeneration;
    const names = [];
    const handle = await fs.promises.opendir(dir);
    for await (const entry of handle) {
      if (isDavWriteStagingName(entry.name)) continue;
      names.push(entry.name);
      if (names.length >= limit) break;
    }
    if (generation === cacheGeneration) dirCache.set(dir, { limit, names });
    return names;
  }

  /**
   * WebDAVサーバーインスタンスの作成
   * RFC4918準拠のWebDAVプロトコルを実装
   *
   * 技術的詳細:
   * - RFC4918準拠: HTTP拡張としてのWebDAVプロトコル実装
   * - 認証なし: 同一ネットワーク内での使用を前提とした簡易設定
   * - シリアライザー: カスタムシリアライザーは使用せず、標準実装を利用
   */
  const server = new webdav.WebDAVServer({
    requireAuthentification: false, // 認証なし（パブリックアクセス）
    autoLoad: { serializers: [] }, // カスタムシリアライザーは使用しない
    // ライブラリの絶対 URL は HTTP 固定。TLS 接続では同じオリジンへのパスを返す。
    respondWithPaths: useHTTPS,
  });

  /**
   * WebDAVリクエストの前処理ミドルウェア
   * セキュリティ向上のため、Depth: infinityのPROPFINDリクエストを拒否
   * 無限階層のディレクトリ探索を防ぎ、サーバー負荷を軽減
   *
   * 技術的詳細:
   * - PROPFIND: WebDAVのプロパティ取得リクエスト
   * - Depth: infinity: 全サブディレクトリの再帰的探索（危険）
   * - セキュリティ対策: DoS攻撃や意図しない負荷増加を防止
   */
  server.beforeRequest((ctx, next) => {
    if (!writeEnabled) {
      ctx.response.setHeader("Allow", DAV_READ_METHODS.join(", "));
      ctx.response.setHeader("DAV", "1");
    }
    if (ctx.request.method === "PROPFIND") {
      const depthHeader = ctx.request.headers["depth"]; // Depthヘッダー取得
      const depth =
        (Array.isArray(depthHeader) ? depthHeader[0] : depthHeader) || "1"; // デフォルトは"1"

      if (depth.toLowerCase() === "infinity") {
        ctx.setCode(403); // 403 Forbiddenを設定
        return ctx.response.end("Depth infinity is not supported."); // エラーメッセージを返す
      }
    }
    next(); // 次のミドルウェアに処理を委譲
  });
  const pendingDavInvalidations = new WeakMap();
  server.afterRequest((ctx, next) => {
    pendingDavInvalidations.get(ctx.request)?.();
    next();
  });

  /**
   * キャッシュ機能付きWebDAVファイルシステムクラス
   * webdav-serverのPhysicalFileSystemを拡張し、ディレクトリリストとファイル統計情報をキャッシュ化
   * 大量のファイルがあるディレクトリでのWebDAV操作を高速化
   */
  class CachedFileSystem extends SafePhysicalFileSystem {
    // 一覧は項目ごとに種類・サイズ・日時を要求する。同じ応答内では stat を共有する。
    getStatProperty(davPath, ctx, property, callback) {
      if (ctx.context.request?.method !== "PROPFIND") {
        return super.getStatProperty(davPath, ctx, property, callback);
      }
      readPropfindStat(this.getRealPath(davPath).realPath, ctx.context).then((stat) => {
        if (!stat) return callback(webdav.Errors.ResourceNotFound);
        callback(null, stat[property]);
      });
    }

    _type(davPath, ctx, callback) {
      if (ctx.context.request?.method !== "PROPFIND") {
        return super._type(davPath, ctx, callback);
      }
      readPropfindStat(this.getRealPath(davPath).realPath, ctx.context).then((stat) => {
        if (!stat) return callback(webdav.Errors.ResourceNotFound);
        callback(null, stat.isDirectory() ? webdav.ResourceType.Directory : webdav.ResourceType.File);
      });
    }

    _readDir(davPath, ctx, callback) {
      if (ctx.context.request?.method !== "PROPFIND") {
        return super._readDir(davPath, ctx, callback);
      }
      const { realPath } = this.getRealPath(davPath);
      readDirCached(path.resolve(realPath)).then(
        (names) => callback(null, names),
        () => callback(webdav.Errors.ResourceNotFound)
      );
    }
  }

  /**
   * WebDAVサーバーのファイルシステムマウント
   * キャッシュ機能付きファイルシステムをルートパス"/"にマウントし、HTTP/WebDAVハンドラを初期化する
   *
   */
  server.setFileSystem(
    "/",
    new CachedFileSystem(ROOT_PATH),
    (success) => {
      if (!success) {
        logger.error(`マウント失敗`);
        process.exit(1);
      }

      /**
       * HTTPサーバー関連の初期化
       * 注意: グローバルなfs関数の置き換えは副作用を避けるため削除
       * CachedFileSystemクラス内でラッパー関数を使用することで、グローバル変数の副作用を回避
       */

      // スタック処理システムでは複雑なin-flight管理は不要（順次処理のため）

      /**
       * Content-Type判定関数
       * ファイル拡張子に基づいて適切なMIMEタイプを返す
       *
       * @param {string} ext - ファイル拡張子
       * @returns {string} MIMEタイプ
       */
      const getContentType = (ext) => {
        const contentTypes = {
          // MIMEタイプ
          ".html": "text/html; charset=utf-8", // HTMLファイル
          ".htm": "text/html; charset=utf-8", // HTMLファイル
          ".css": "text/css; charset=utf-8", // CSSファイル
          ".js": "application/javascript; charset=utf-8", // JavaScriptファイル
          ".json": "application/json; charset=utf-8", // JSONファイル
          ".xml": "application/xml; charset=utf-8", // XMLファイル
          ".txt": "text/plain; charset=utf-8", // テキストファイル
          ".md": "text/markdown; charset=utf-8", // Markdownファイル
          ".svg": "image/svg+xml; charset=utf-8", // SVGファイル
          ".png": "image/png", // PNGファイル
          ".webp": "image/webp", // WebPファイル
        };
        return contentTypes[ext.toLowerCase()] || "application/octet-stream"; // MIMEタイプを返す
      };

      /**
       * HTTP/HTTPSサーバーの作成
       * 画像変換機能付きのHTTP/HTTPSサーバーを起動し、WebDAVリクエストと画像変換リクエストを処理
       *
       * 技術的詳細:
       * - ハイブリッド処理: WebDAVと画像変換の両方を単一サーバーで処理
       * - SSL/TLS対応: 証明書が設定されている場合はHTTPS、未設定の場合はHTTP
       * - 拡張子判定: 画像ファイルの自動検出と変換処理の分岐
       * - ストリーミング: 大容量ファイルの効率的な転送
       * - エラーハンドリング: 各処理段階での適切なエラー応答
       */
      const httpServer = (useHTTPS ? https : http).createServer(
        useHTTPS ? sslOptions : undefined,
        async (req, res) => {
          if (!httpServer.listening) {
            return res.writeHead(503, { Connection: "close" }).end("Service unavailable");
          }
          // EventEmitterメモリリーク防止
          res.setMaxListeners(20); // 最大リスナー数を20に設定
          const delay = retryAfter(req.socket.remoteAddress);
          if (delay > 0) {
            res.writeHead(429, { "Retry-After": delay, "Cache-Control": "no-store" });
            return res.end("Too many requests");
          }

          // シンプルな監視開始
          const requestId = Date.now(); // 簡単なリクエストID

          // IPアドレス取得
          const clientIP =
            req.connection.remoteAddress || // IPアドレス
            req.socket.remoteAddress || // IPアドレス
            (req.connection.socket
              ? req.connection.socket.remoteAddress // IPアドレス
              : null) ||
            req.headers["x-forwarded-for"]?.split(",")[0] || // IPアドレス
            "unknown";

          const urlPath = req.url.split("?")[0]; // クエリパラメータを削除
          const displayPath = req.method === "OPTIONS" && urlPath === "*" ? "/" : decodeUrlPath(urlPath);
          if (displayPath === null) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Bad request");
          }
          if (displayPath.split("/").some(isDavWriteStagingName)) return res.writeHead(404).end();
          const ext = path.extname(displayPath).toLowerCase(); // 拡張子を小文字化

          // --- アイコンファイルエンドポイント: /icons を提供 ---
          // 目的: favicon等のアイコンファイルを提供する
          if (
            req.method === "GET" && // GETメソッドの場合
            urlPath.startsWith("/icons/") // "/icons/"から始まる場合
          ) {
            const publicDir = path.join(__dirname, "..", "public"); // パスを結合
            const rel = urlPath.slice("/icons".length + 1); // "/icons/"を削除
            // パストラバーサル防止: ベースディレクトリ外への解決を拒否
            const iconsBase = path.resolve(publicDir, "icons");
            const filePath = path.resolve(iconsBase, rel);
            if (
              filePath !== iconsBase &&
              !filePath.startsWith(iconsBase + path.sep)
            ) {
              res.writeHead(403);
              return res.end("Forbidden");
            }
            try {
              const ext = path.extname(filePath); // ファイル拡張子を取得
              // テキストファイル（.js, .css, .html等）はUTF-8エンコーディングで読み込む
              const isTextFile = [
                ".js",
                ".css",
                ".html",
                ".htm",
                ".txt",
                ".json",
                ".svg",
                ".xml",
              ].includes(ext.toLowerCase());
              let data;
              if (isTextFile) {
                // テキストファイルはUTF-8で読み込んで、明示的にBufferに変換して送信
                const text = await fs.promises.readFile(filePath, "utf8");
                data = Buffer.from(text, "utf8");
              } else {
                // バイナリファイルはそのまま読み込む
                data = await fs.promises.readFile(filePath);
              }
              const contentType = getContentType(ext); // コンテントタイプ
              res.writeHead(200, { "Content-Type": contentType }); // コンテントタイプを設定
              return res.end(data); // ファイルデータを送信
            } catch (e) {
              // ファイル読み込みエラーの場合
              res.writeHead(404); // ステータスコードを404に設定
              return res.end("Not found"); // ファイルが見つからない場合はNot foundを送信
            }
          }

          // --- 作品プレビュー UI: /review ---
          // WebDAV / 画像変換経路とは独立したプレフィックス。
          // 画像バイト列は返さず、一覧 JSON と静的 HTML/JS/CSS のみ担当する。
          // ページ側は既存の ROOT 相対画像 URL を img で要求し、通常の GET 変換を利用する。
          try {
            const REVIEW_PREFIX = "/review";
            if (
              urlPath === REVIEW_PREFIX ||
              urlPath.startsWith(REVIEW_PREFIX + "/")
            ) {
              const publicDir = path.join(__dirname, "..", "public");
              const reviewStaticBase = path.resolve(publicDir);

              // GET /review/api/browse?path=...
              if (
                req.method === "GET" &&
                (urlPath === "/review/api/browse" ||
                  urlPath === "/review/api/browse/")
              ) {
                try {
                  const rawQuery = (req.url.split("?")[1] || "").replace(
                    /#.*$/,
                    ""
                  );
                  const params = new URLSearchParams(rawQuery);
                  const rel = params.get("path") || "";
                  if (rel.split(/[\\/]/).some(isDavWriteStagingName)) return res.writeHead(404).end();
                  const query = params.get("q") || "";
                  const sort = params.get("sort") || "name-asc";
                  // thumbs=1 のときだけ表紙探索（子 readdir）。既定はオフで軽量一覧。
                  const includeCovers =
                    params.get("thumbs") === "1" ||
                    params.get("thumbs") === "true";
                  const data = await browseDirectory({
                    rootPath: ROOT_PATH,
                    relPath: rel,
                    maxList: getMaxList(),
                    includeCovers,
                    query,
                    sort,
                  });
                  res.writeHead(200, {
                    "Content-Type": "application/json; charset=utf-8",
                    "Cache-Control": "no-store",
                  });
                  return res.end(JSON.stringify(data));
                } catch (e) {
                  const code = e && e.code;
                  if (code === "ACCESS_DENIED") {
                    res.writeHead(403, {
                      "Content-Type": "application/json; charset=utf-8",
                    });
                    return res.end(JSON.stringify({ error: "access_denied" }));
                  }
                  if (code === "NOT_FOUND" || code === "NOT_DIR") {
                    res.writeHead(404, {
                      "Content-Type": "application/json; charset=utf-8",
                    });
                    return res.end(JSON.stringify({ error: "not_found" }));
                  }
                  logger.warn("[review browse error]", e);
                  res.writeHead(500, {
                    "Content-Type": "application/json; charset=utf-8",
                  });
                  return res.end(JSON.stringify({ error: "browse_error" }));
                }
              }

              // GET /review または /review/ → HTML
              if (
                req.method === "GET" &&
                (urlPath === "/review" || urlPath === "/review/")
              ) {
                const filePath = path.join(publicDir, "review.html");
                try {
                  const data = await fs.promises.readFile(filePath, "utf8");
                  res.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                  });
                  return res.end(data);
                } catch (e) {
                  logger.warn("[review UI serve error]", e);
                  res.writeHead(500);
                  return res.end("Unable to load review UI");
                }
              }

              // /review/js|css/... 静的ファイル（API 以外）
              if (
                req.method === "GET" &&
                urlPath.startsWith(REVIEW_PREFIX + "/") &&
                !urlPath.startsWith(REVIEW_PREFIX + "/api/")
              ) {
                const rel = urlPath.slice(REVIEW_PREFIX.length + 1);
                const filePath = path.resolve(reviewStaticBase, rel);
                if (
                  filePath !== reviewStaticBase &&
                  !filePath.startsWith(reviewStaticBase + path.sep)
                ) {
                  res.writeHead(403);
                  return res.end("Forbidden");
                }
                try {
                  const fileExt = path.extname(filePath).toLowerCase();
                  const isTextFile = [
                    ".js",
                    ".css",
                    ".html",
                    ".htm",
                    ".txt",
                    ".json",
                    ".svg",
                    ".xml",
                  ].includes(fileExt);
                  let data;
                  if (isTextFile) {
                    const text = await fs.promises.readFile(filePath, "utf8");
                    data = Buffer.from(text, "utf8");
                  } else {
                    data = await fs.promises.readFile(filePath);
                  }
                  res.writeHead(200, {
                    "Content-Type": getContentType(fileExt),
                  });
                  return res.end(data);
                } catch (e) {
                  res.writeHead(404);
                  return res.end("Not found");
                }
              }

              res.writeHead(404);
              return res.end("Not found");
            }
          } catch (e) {
            // /review プレフィックス処理中の想定外エラー。WebDAV 本体へ落とさない。
            logger.warn("[review ui handler error]", e);
            if (!res.headersSent) {
              res.writeHead(500);
              return res.end("Review UI error");
            }
            return;
          }

          // --- 設定UIエンドポイント: /setting を提供 ---
          try {
            const SETTING_PREFIX = "/setting";
            if (urlPath === SETTING_PREFIX || urlPath.startsWith(SETTING_PREFIX + "/")) {
              if (!authorizeAdmin(req, res, adminCredentialHash, {
                mutation: req.method === "POST",
                allowLocalWithoutPassword: true,
                settingsLanSubnet,
              })) return;
              res.setHeader("X-Content-Type-Options", "nosniff");
              res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
              const publicDir = path.join(__dirname, "..", "public"); // パスを結合
              if (req.method === "GET" && /^\/setting\/state\/?$/.test(urlPath)) {
                const state = getSettingsState(await readConfigFile(), restartConfig);
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify(state));
              }

              // GET /setting/sysinfo -> システム情報を含むJSON（APIエンドポイントを先に処理）
              if (
                req.method === "GET" && // GETメソッドの場合
                (urlPath === "/setting/sysinfo" ||
                  urlPath === "/setting/sysinfo/") // "setting/sysinfo"または"setting/sysinfo/"の場合
              ) {
                try {
                  const cpuCount = os.cpus().length;
                  const totalMemory = os.totalmem();
                  const totalMemoryGB =
                    Math.round((totalMemory / (1024 * 1024 * 1024)) * 10) / 10;
                  const recommendedConcurrency = Math.max(
                    4,
                    Math.min(cpuCount, 32)
                  );
                  const recommendedMemory = Math.max(
                    256,
                    Math.min(Math.floor(totalMemoryGB * 1024 * 0.25), 8192)
                  );

                  const sysInfo = {
                    cpuCount,
                    totalMemoryGB,
                    recommendedConcurrency,
                    recommendedMemory,
                    maxConcurrency: 32, // 最大並列数の制限
                  };

                  res.writeHead(200, {
                    "Content-Type": "application/json; charset=utf-8",
                  });
                  return res.end(JSON.stringify(sysInfo));
                } catch (e) {
                  logger.warn("[sysinfo error]", e);
                  res.writeHead(500, {
                    "Content-Type": "application/json; charset=utf-8",
                  });
                  return res.end(JSON.stringify({ error: "sysinfo_error" }));
                }
              }

              // GET /setting/stats -> 統計情報
              if (
                req.method === "GET" &&
                (urlPath === "/setting/stats" || urlPath === "/setting/stats/")
              ) {
                try {
                  const snapshot = getStatsSnapshot();
                  res.writeHead(200, {
                    "Content-Type": "application/json; charset=utf-8",
                  });
                  return res.end(JSON.stringify(snapshot));
                } catch (e) {
                  logger.warn("[stats endpoint error]", e);
                  res.writeHead(500, {
                    "Content-Type": "application/json; charset=utf-8",
                  });
                  return res.end(JSON.stringify({ error: "stats_error" }));
                }
              }

              // public/settings.htmlからメインUIを提供
              if (
                req.method === "GET" && // GETメソッドの場合
                (urlPath === "/setting" || urlPath === "/setting/") // "setting"または"setting/"の場合
              ) {
                const filePath = path.join(publicDir, "settings.html"); // パスを結合
                try {
                  const data = await fs.promises.readFile(filePath, "utf8"); // ファイルデータを読み込む
                  res.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                  }); // コンテントタイプを設定
                  return res.end(data); // ファイルデータを送信
                } catch (e) {
                  // ファイル読み込みエラーの場合
                  logger.warn("[setting UI serve error]", e); // エラーログ
                  res.writeHead(500); // ステータスコードを500に設定
                  return res.end("Unable to load settings UI"); // 設定UIを読み込めない場合はUnable to load settings UIを送信
                }
              }

              // /setting/<path>下の静的ファイルを提供（APIパスを除く）
              if (
                req.method === "GET" && // GETメソッドの場合
                urlPath.startsWith(SETTING_PREFIX + "/") && // "setting/"から始まる場合
                !urlPath.startsWith(SETTING_PREFIX + "/data") && // "setting/data"から始まる場合
                !urlPath.startsWith(SETTING_PREFIX + "/save") // "setting/save"から始まる場合
              ) {
                const rel = urlPath.slice(SETTING_PREFIX.length + 1); // "setting/"を削除
                // パストラバーサル防止: ベースディレクトリ外への解決を拒否
                const settingBase = path.resolve(publicDir);
                const filePath = path.resolve(settingBase, rel);
                if (
                  filePath !== settingBase &&
                  !filePath.startsWith(settingBase + path.sep)
                ) {
                  res.writeHead(403);
                  return res.end("Forbidden");
                }
                try {
                  const ext = path.extname(filePath); // ファイル拡張子を取得
                  // テキストファイル（.js, .css, .html等）はUTF-8エンコーディングで読み込む
                  const isTextFile = [
                    ".js",
                    ".css",
                    ".html",
                    ".htm",
                    ".txt",
                    ".json",
                    ".svg",
                    ".xml",
                  ].includes(ext.toLowerCase());
                  let data;
                  if (isTextFile) {
                    // テキストファイルはUTF-8で読み込んで、明示的にBufferに変換して送信
                    const text = await fs.promises.readFile(filePath, "utf8");
                    data = Buffer.from(text, "utf8");
                  } else {
                    // バイナリファイルはそのまま読み込む
                    data = await fs.promises.readFile(filePath);
                  }
                  const contentType = getContentType(ext); // コンテントタイプ
                  res.writeHead(200, { "Content-Type": contentType }); // コンテントタイプを設定
                  return res.end(data); // ファイルデータを送信
                } catch (e) {
                  // ファイル読み込みエラーの場合
                  res.writeHead(404); // ステータスコードを404に設定
                  return res.end("Not found"); // ファイルが見つからない場合はNot foundを送信
                }
              }

              if (req.method === "GET" && /^\/setting\/data\/?$/.test(urlPath)) {
                const config = selectFileConfig(await readConfigFile());
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify(config));
              }

              if (req.method === "POST" && /^\/setting\/save\/?$/.test(urlPath)) {
                const contentType = req.headers["content-type"]?.split(";")[0].trim().toLowerCase();
                if (contentType !== "application/json") {
                  res.writeHead(415);
                  return res.end("Expected application/json");
                }

                const chunks = [];
                let bytes = 0;
                for await (const chunk of req.iterator({ destroyOnReturn: false })) {
                  bytes += chunk.length;
                  if (bytes > 1_000_000) {
                    res.writeHead(413, { Connection: "close" });
                    return res.end("Payload too large");
                  }
                  chunks.push(chunk);
                }

                let patch;
                try {
                  patch = parseConfigObject(Buffer.concat(chunks).toString("utf8"));
                } catch {
                  res.writeHead(400);
                  return res.end("Invalid configuration");
                }
                if (!isEditableConfigPatch(patch)) {
                  res.writeHead(400);
                  return res.end("Unknown, read-only or invalid setting");
                }

                const saved = saveTail.then(() => writeConfigPatch(patch));
                saveTail = saved.catch(() => {});
                await saved;
                res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
                return res.end("OK");
              }

              // 未対応の /setting パスは 404
              res.writeHead(404); // ステータスコードを404に設定
              return res.end("Not found"); // ファイルが見つからない場合はNot foundを送信
            }
          } catch (e) {
            logger.warn("[setting ui handler error]", e); // 設定UIハンドラーエラーログ
            if (res.destroyed || res.writableEnded) return;
            if (!res.headersSent) res.writeHead(500);
            return res.end("Internal error");
          }

          const isDavRead = DAV_READ_METHODS.includes(req.method);
          if (!isDavRead) {
            if (!writeEnabled) {
              res.writeHead(405, { Allow: DAV_READ_METHODS.join(", ") });
              return res.end("WebDAV is read-only.");
            }
            if (!authorizeAdmin(req, res, adminCredentialHash, { mutation: true })) return;
          }

          const fullPath = displayPath.startsWith("/") && resolveUnderRoot(ROOT_PATH, displayPath);
          if (!fullPath) {
            res.writeHead(403); // ステータスコードを403に設定
            return res.end("Access denied"); // アクセスが拒否された場合はAccess deniedを送信
          }

          let destinationFile;
          if (req.method === "COPY" || req.method === "MOVE") {
            const origin = requestOrigin(req)?.origin;
            const destination = req.headers.destination && URL.parse(req.headers.destination, origin);
            if (!destination || destination.origin !== origin || destination.search || destination.hash) {
              res.writeHead(400);
              return res.end("Invalid Destination");
            }
            const destinationPath = decodeUrlPath(destination.pathname);
            destinationFile = resolveUnderRoot(ROOT_PATH, destinationPath);
            if (!destinationFile || destinationPath.split("/").some(isDavWriteStagingName)) {
              res.writeHead(403);
              return res.end("Access denied");
            }
            req.headers.destination = encodeDavPath(destinationPath);
          }

          if (destinationFile || ["PUT", "DELETE", "MKCOL"].includes(req.method)) {
            const paths = req.method === "COPY" ? [destinationFile] : [fullPath];
            if (req.method === "MOVE") paths.push(destinationFile);
            const recursive = Boolean(destinationFile) || req.method === "DELETE";
            const invalidate = () => invalidateFileSystemCaches(paths, recursive);
            // Run at the end of DAV processing, including writes that partly succeed.
            pendingDavInvalidations.set(req, invalidate);
            res.once("close", () => {
              if (!res.writableFinished) invalidate();
            });
          }

          // PROPFINDリクエストの詳細ログ出力
          if (req.method === "PROPFIND") {
            let depth = req.headers["depth"]; // depthヘッダーを取得
            if (Array.isArray(depth)) depth = depth[0]; // depthが配列の場合は最初の要素を取得
            if (depth === undefined) depth = "(none)"; // depthが未定義の場合は"(none)"を設定
            // logger.info(`[PROPFIND] from=${req.connection.remoteAddress} path=${displayPath} depth=${depth}`); // PROPFINDログ
          }

          // logger.info(`${req.connection.remoteAddress} ${req.method} ${displayPath}`); // リクエストログ

          /**
           * 画像ファイルのGETリクエスト処理（並列処理）
           * 画像拡張子を持つファイルへのアクセス時に変換処理を直接実行
           */
          if ((req.method === "GET" || req.method === "HEAD") && IMAGE_EXTS.includes(ext)) {
            try {
              if (!getImageConversionEnabled()) {
                // 差し替え時もヘッダーと本文が同じファイルを参照するようにする。
                const original = await fs.promises.open(fullPath, "r").catch(() => null);
                if (!original) return res.writeHead(404).end("Not found");
                try {
                  const stat = await original.stat();
                  if (!stat.isFile()) return res.writeHead(404).end("Not found");
                  await sendStoredImage(req, res, {
                    file: original,
                    size: stat.size,
                    contentType: getContentTypeFromPath(fullPath),
                    etag: `"${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}-${stat.dev}-${stat.ino}"`,
                    lastModified: new Date(stat.mtimeMs).toUTCString(),
                    originalBytes: stat.size,
                    cacheHit: false,
                  });
                } finally {
                  await original.close();
                }
                return;
              }

              const stat = await origStatP(fullPath).catch(() => null);
              if (!stat?.isFile()) return res.writeHead(404).end("Not found");
              const requestedTemplates = new URLSearchParams(req.url.slice(urlPath.length)).getAll("template");
              const template = requestedTemplates.length === 1
                ? imageTemplates.find(({ id }) => id === requestedTemplates[0])
                : undefined;
              const qParam = req.url.match(/[?&]q=(\d+)/)?.[1];
              const quality = template?.quality ?? (qParam
                ? Math.min(Math.max(parseInt(qParam, 10), 30), 90)
                : getDefaultQuality());
              const photoSize = template?.size ?? parseRequestedPhotoSize(req.url, getPhotoSize());
              const conversionSettings = readConversionSettings(template?.mode);
              const key = buildConversionCacheKey({
                ...conversionSettings,
                fullPath,
                photoSize,
                quality,
                stat,
              });
              const folder = path.dirname(fullPath);
              const cachePath = getImageCachePath(activeCacheDir, key, stat.size, getCacheMinSize());

              const serveCached = async () => {
                const data = memoryCache.get(folder, key);
                const cached = !data && cachePath
                  ? await fs.promises.stat(cachePath).catch(() => null)
                  : null;
                const size = data?.length || (cached?.isFile() ? cached.size : 0);
                if (res.destroyed || res.writableEnded) return true;
                if (!size) return false;
                sendStoredImage(req, res, {
                  file: cachePath, data, size,
                  contentType: "image/webp",
                  etag: '"' + key + "-" + size + '"',
                  originalBytes: stat.size,
                  cacheHit: true,
                });
                return true;
              };

              // 本文の既定設定での GET だけが先読みを起動する。
              if (req.method === "GET" && !template && memoryCache.getPreloadEnabled() &&
                  photoSize === getPhotoSize() && quality === getDefaultQuality()) {
                res.once("finish", () => {
                  if (res.statusCode === 200) {
                    scheduleImagePreload(folder, activeCacheDir, photoSize, quality, path.basename(fullPath), conversionSettings)
                      .catch((error) => logger.warn("[事前変換]", error.message));
                  }
                });
              }

              if (await serveCached()) return;
              if (req.method === "HEAD") {
                // On a cache miss the encoded length and byte validator are unknown.
                return res.writeHead(200, { "Content-Type": "image/webp" }).end();
              }

              await convertAndRespondWithLimit({
                fullPath,
                displayPath,
                cachePath,
                quality,
                Photo_Size: photoSize,
                res,
                clientIP,
                originalSize: stat.size,
                conversionCacheKey: key,
                conversionSettings,
                serveCached,
              });
            } catch (error) {
              logger.warn("[画像応答エラー]", error.message);
              if (!res.headersSent && !res.destroyed && !res.writableEnded) {
                res.writeHead(500).end("Internal error");
              } else if (!res.writableEnded && !res.destroyed) {
                res.destroy();
              }
            }
            return;
          }

          /**
           * WebDAVリクエストの処理
           * 画像以外のファイルやディレクトリに対するWebDAV操作を処理
           */
          try {
            // 書庫の HTML 等を管理画面と同じオリジンで実行させない。
            res.setHeader("Content-Security-Policy", "sandbox");
            res.setHeader("X-Content-Type-Options", "nosniff");

            // レスポンスオブジェクトの型チェック（WebDAVサーバーとの互換性確保）
            if (typeof res.setHeader === "function") {
              res.setHeader("Connection", "Keep-Alive"); // 接続を保持
              res.setHeader("Keep-Alive", "timeout=120"); // 接続タイムアウトを120秒に設定
              res.setHeader("Accept-Ranges", "bytes"); // バイト単位での範囲リクエストを許可
              if (isDavRead) {
                res.setHeader("Cache-Control", "public, max-age=0, must-revalidate");
              }
            }

            enableWebDavCompression(req, res, getCompressionThreshold, recordTextCompression, getCompressionEnabled());

            // The HTTP layer has already applied access control. The DAV library uses its default user.
            delete req.headers.authorization;
            req.url = encodeDavPath(displayPath);
            server.executeRequest(req, res); // リクエストを実行
          } catch (e) {
            logger.error("WebDAV error", e); // WebDAVエラーログ
            if (!res.headersSent && typeof res.writeHead === "function") {
              // ヘッダーが書き込まれていない場合
              res.writeHead(500); // ステータスコードを500に設定
              res.end("WebDAV error"); // WebDAVエラーメッセージを送信
            } else if (typeof res.end === "function") {
              // endメソッドが存在する場合
              res.end(); // レスポンスを終了
            }
          } // エラーハンドリング
        }
      );

      /**
       * HTTPサーバーのタイムアウト設定
       * 長時間の接続やリクエストによるリソース枯渇を防ぐ
       *
       * 技術的詳細:
       * - ソケットタイムアウト: 非アクティブ接続の自動切断
       * - Keep-Aliveタイムアウト: 接続再利用の最大時間
       * - ヘッダータイムアウト: リクエストヘッダー受信の最大時間
       * - リソース保護: メモリリークとファイルディスクリプタ枯渇の防止
       */
      httpServer.setTimeout(60000); // タイムアウト時間を60秒に設定
      httpServer.keepAliveTimeout = 60000; // Keep-Aliveタイムアウト時間を60秒に設定
      httpServer.headersTimeout = 65000; // ヘッダータイムアウト時間を65秒に設定

      /**
       * HTTP/HTTPSサーバーのエラーハンドリング
       * EADDRINUSE等のエラーでクラッシュしないようにエラーイベントを先に登録
       */
      httpServer.on("error", (err) => {
        if (err && err.code === "EADDRINUSE") {
          // ポートが既に使用されている場合
          logger.error(
            `ポート ${PORT} は既に使用されています。`
          ); // ポートが既に使用されている場合のエラーログ
        } else {
          // エラーの場合
          const serverType = useHTTPS ? "HTTPS" : "HTTP";
          logger.error(`${serverType} server error`, err); // HTTP/HTTPSサーバーエラーログ
        }
        if (!httpServer.listening) process.exit(1);
      });

      /**
       * HTTP/HTTPSサーバーの起動
       * 指定されたポートでサーバーを起動し、起動完了をログ出力
       */
      httpServer.listen({ port: PORT, host: process.env.WEBDAV_LISTEN_HOST }, () => {
        const protocol = useHTTPS ? "https" : "http";
        logger.info(`✅ WebDAV 起動: ${protocol}://localhost:${PORT}/`); // WebDAV起動ログ
        if (useHTTPS) {
          logger.info(`[SSL] HTTPSモードで起動しました`); // HTTPS起動ログ
        }
        logger.info(
          `[INFO] キャッシュDir=${
            activeCacheDir || "無効"
          } / MAX_LIST=${getMaxList()} / Photo_Size=${
            getPhotoSize() ?? "オリジナル"
          }`
        ); // キャッシュディレクトリログ
        logger.info(
          `[INFO] 圧縮機能=${
            getCompressionEnabled() ? "有効" : "無効"
          } / 圧縮閾値=${(getCompressionThreshold() * 100).toFixed(1)}%`
        ); // 圧縮機能ログ
        onListening?.(httpServer);
      });
    }
  );
}

module.exports = {
  startWebDAV, // WebDAVサーバー起動関数
  __private: {
    isNotModified,
    parseRange,
    handleConditionalAndRange,
    decodeUrlPath,
    GZIP_OPTIONS,
    parseRequestedPhotoSize,
  },
};
