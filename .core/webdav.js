// === WebDAVサーバーシステムモジュール ===
const fs = require("fs"); // ファイルシステム操作 - 同期/非同期ファイルI/O、ディレクトリ操作、opendirSync等のストリーミングAPI
const path = require("path"); // パス操作 - クロスプラットフォーム対応のパス解決、正規化、セキュリティチェック用
const http = require("http"); // HTTPサーバー - 低レベルHTTPサーバー実装、Keep-Alive、タイムアウト設定
const https = require("https"); // HTTPSサーバー - SSL/TLS暗号化通信対応
const crypto = require("crypto"); // 暗号化・ハッシュ生成 - MD5/SHA256等のハッシュ関数、キャッシュキー生成用
const os = require("os"); // OS情報取得 - CPU数、メモリ情報、プラットフォーム判定、並列度最適化用
const stream = require("stream"); // ストリーム処理 - PassThrough、pipeline等のストリーム操作、メモリ効率化
const { promisify } = require("util"); // コールバック→Promise変換 - 非同期処理の統一化、pipelineのPromise化
const { execFile, spawn } = require("child_process"); // 外部プロセス実行 - ImageMagick等の外部コマンド呼び出し、フォールバック処理
const zlib = require("zlib"); // レスポンス圧縮処理 - gzip/deflate圧縮

// 外部ライブラリ
const sharp = require("sharp"); // 画像変換ライブラリ - libvipsベース、WebP/JPEG/PNG変換、メタデータ取得、回転補正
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
  getServerPort, // サーバーポート - WebDAVサーバーのポート番号
  getServerRootPath, // サーバールートパス - WebDAVサーバーのルートディレクトリパス
  getSSLCertPath, // SSL証明書パス - SSL証明書ファイルのパス
  getSSLKeyPath, // SSL秘密鍵パス - SSL秘密鍵ファイルのパス
  getImageMode, // 画像処理モード
  getWebpEffort, // WebP effort 設定
  getWebpEffortFast, // WebP effort fast 設定
  getWebpPreset, // WebP preset 設定
  getWebpReductionEffort, // WebP reduction effort 設定
  getSharpPixelLimit, // Sharpピクセル制限
  sanitizeConfigForSave, // /setting/save の検証
} = require("./config"); // 設定管理モジュール

// 画像変換モジュール
const {
  convertAndRespond,
  convertAndRespondWithLimit,
  buildConversionCacheKeyFromSettings,
  runWithConversionLimit,
} = require("./image"); // 画像変換モジュール
const {
  recordImageTransfer,
  recordTextCompression,
  getStatsSnapshot,
} = require("./stats");

// メモリキャッシュモジュール
const { memoryCache, preloadFolderImages } = require("./memory-cache");

// ブラウザ向け作品プレビュー（一覧 API のみ。画像本体は既存 WebDAV GET 変換経路を使用）
const { browseDirectory } = require("./review");
const { IMAGE_EXTS } = require("./image-exts");

const PassThrough = stream.PassThrough; // ストリーム処理 - PassThrough、pipeline等のストリーム操作、メモリ効率化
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

/**
 * PROPFIND 等の全文 gzip。level 9 は CPU が重いので 5。
 * ストリーミング gzip にはしない（ヘッダ確定後の Content-Encoding 判定を維持）。
 */
const GZIP_OPTIONS = { level: 5, memLevel: 8, windowBits: 15 };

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

/**
 * WebDAVサーバー起動関数
 * config.txtの設定でWebDAVサーバーとHTTPサーバーを起動して画像変換機能を提供
 *
 * @param {string|null} activeCacheDir - アクティブキャッシュディレクトリ
 */
function startWebDAV(activeCacheDir) {
  // config.txtから動的に設定を読み込み
  const PORT = getServerPort(); // サーバーポート - WebDAVサーバーのポート番号
  const ROOT_PATH = getServerRootPath(); // サーバールートパス - WebDAVサーバーのルートディレクトリパス

  // 動的設定読み込み関数
  const getPhotoSize = () => getDynamicConfig("PHOTO_SIZE", 1024); // 写真サイズ - 写真サイズ
  const getMaxList = () => getDynamicConfig("MAX_LIST", 1280); // 最大リスト数 - 最大リスト数
  const getDefaultQuality = () => getDynamicConfig("DEFAULT_QUALITY", 70); // デフォルト品質 - デフォルト品質

  // 画像変換対象の拡張子は `.core/image-exts.js`（プレビュー列挙と同一）

  // 一覧・stat の TTL。取得のたびに延命しない（updateAgeOnGet: false）。
  // 1 時間 + 延命だと差し替え画像の mtime が残り、古い WebP を出し続けていた。
  const DIR_TTL = 60 * 1000;
  const STAT_TTL = 60 * 1000;

  /**
   * LRUキャッシュインスタンスの作成
   * メモリ効率的なキャッシュ管理により、頻繁にアクセスされるファイルシステム操作を高速化
   *
   * 技術的詳細:
   * - LRUアルゴリズム: 最近使用されたエントリを優先保持
   * - メモリ制限: 最大エントリ数によるメモリ使用量制御
   * - TTL管理: 期限切れエントリの自動削除
   * - 分離設計: ディレクトリリストとファイル統計を独立管理
   */
  const dirCache = new LRUCache({
    max: 10000, // 最大10,000エントリ（ディレクトリリスト）- 大量画像フォルダでのメモリ不足を防ぐため削減
    ttl: DIR_TTL,
    updateAgeOnGet: false,
  });

  const statCache = new LRUCache({
    max: 50000, // 最大50,000エントリ（ファイル統計情報）- 大量画像フォルダでのメモリ不足を防ぐため大幅削減
    ttl: STAT_TTL,
    updateAgeOnGet: false,
  });

  // スタック処理システムでは並列処理制限は不要（順次処理のため）

  /**
   * ファイルシステム関数のキャッシュラッパー作成
   * 各サーバーインスタンスごとに独立したキャッシュを持つため、元の関数を保存
   */
  const origReaddirSync = fs.readdirSync; // 元のreaddirSyncを保存
  const origStatSync = fs.statSync; // 元のstatSyncを保存
  const origReaddirP = fs.promises.readdir.bind(fs.promises); // 元のreaddirを保存
  const origStatP = fs.promises.stat.bind(fs.promises); // 元のstatを保存

  /**
   * readdirSync（同期）のキャッシュラッパー
   * ディレクトリリスト取得をキャッシュ化し、大量のファイルがあるディレクトリでのパフォーマンスを向上
   *
   * @param {string} dir - ディレクトリパス
   * @param {Object} opts - オプション（{withFileTypes: true}など）
   * @returns {string[]} ディレクトリ内のファイル名配列（MAX_LIST件まで）
   *
   * 処理フロー:
   * 1. キャッシュから取得を試行
   * 2. キャッシュミスの場合、opendirSyncでストリーミング読み込み（メモリ効率化）
   * 3. エラー時は従来のreaddirSyncにフォールバック
   * 4. 結果をキャッシュに保存
   */
  function readdirSyncWrap(dir, opts) {
    // キャッシュチェック（LRUCacheのTTLが有効なら自動的に期限切れを判定）
    const cached = dirCache.get(dir); // キャッシュから取得
    if (cached) return cached.slice(0, getMaxList()); // キャッシュヒット時はMAX_LIST件まで返す

    let names = []; // ファイル名配列
    try {
      // opendirSyncを使用したストリーミング読み込み（大量ファイル対応）
      const dirHandle = fs.opendirSync(dir); // 同期opendir（Dirオブジェクトを返す）
      let entry; // Dirオブジェクトのエントリ
      // MAX_LIST件まで読み込み（メモリ使用量制限）
      while (
        (entry = dirHandle.readSync()) !== null &&
        names.length < getMaxList()
      ) {
        names.push(entry.name); // ファイル名を配列に追加
      }
      dirHandle.closeSync(); // Dirオブジェクトをクローズ
    } catch {
      // エラー時は従来のreaddirSyncにフォールバック
      names = origReaddirSync(dir, opts).slice(0, getMaxList()); // MAX_LIST件までに制限
    }

    // キャッシュ保存（エラーは警告ログを出力）
    try {
      dirCache.set(dir, names); // キャッシュに保存
    } catch (e) {
      logger.warn(`[キャッシュ保存エラー] readdirSync ${dir}: ${e.message}`);
    }

    return names; // ディレクトリ内のファイル名配列を返す
  }

  /**
   * statSync（同期）のキャッシュラッパー
   * ファイル統計情報取得をキャッシュ化し、頻繁なファイルアクセスを高速化
   *
   * @param {string} p - ファイル/ディレクトリパス
   * @param {Object} opts - オプション
   * @returns {Object} ファイル統計情報オブジェクト
   */
  function statSyncWrap(p, opts) {
    const cached = statCache.get(p); // キャッシュから取得
    if (cached) return cached; // キャッシュヒット時はそのまま返す

    try {
      const stat = origStatSync(p, opts); // 元のstatSyncを呼び出し
      // キャッシュ保存（エラーは警告ログを出力）
      try {
        statCache.set(p, stat); // キャッシュに保存
      } catch (e) {
        logger.warn(`[キャッシュ保存エラー] statSync ${p}: ${e.message}`);
      }
      return stat; // ファイル統計情報を返す
    } catch {
      // ファイルが存在しない場合のデフォルトオブジェクト
      return {
        isFile: () => false, // ファイルではない
        isDirectory: () => false, // ディレクトリではない
        mtimeMs: 0, // 最終更新時刻
        size: 0, // サイズ
      }; // ファイルが存在しない場合のデフォルトオブジェクトを返す
    }
  }

  /**
   * readdir（非同期）のキャッシュラッパー
   * 非同期ディレクトリリスト取得をキャッシュ化
   *
   * @param {string} dir - ディレクトリパス
   * @param {Object} opts - オプション
   * @returns {Promise<string[]>} ディレクトリ内のファイル名配列
   */
  async function readdirPWrap(dir, opts) {
    const cached = dirCache.get(dir); // キャッシュから取得
    if (cached) return cached.slice(0, getMaxList()); // キャッシュヒット時はMAX_LIST件まで返す

    let names = [];
    try {
      // 非同期opendirを使用したストリーミング読み込み
      const dirHandle = await fs.promises.opendir(dir); // 非同期opendir
      for await (const entry of dirHandle) {
        names.push(entry.name); // ファイル名を配列に追加
        if (names.length >= getMaxList()) break; // MAX_LIST件に達したら終了
      }
      await dirHandle.close();
    } catch {
      // エラー時は従来のreaddirにフォールバック
      names = await origReaddirP(dir, opts); // 非同期readdirにフォールバック
    }

    // キャッシュ保存（エラーは警告ログを出力）
    try {
      dirCache.set(dir, names); // キャッシュに保存
    } catch (e) {
      logger.warn(`[キャッシュ保存エラー] readdir ${dir}: ${e.message}`);
    }

    return names; // ディレクトリ内のファイル名配列を返す
  }

  /**
   * stat（非同期）のキャッシュラッパー
   * 非同期ファイル統計情報取得をキャッシュ化
   *
   * @param {string} p - ファイル/ディレクトリパス
   * @param {Object} opts - オプション
   * @returns {Promise<Object>} ファイル統計情報オブジェクト
   */
  async function statPWrap(p, opts) {
    const cached = statCache.get(p); // キャッシュから取得
    if (cached) return cached; // キャッシュヒット時はそのまま返す

    try {
      const stat = await origStatP(p, opts); // 元のstatを呼び出し
      // キャッシュ保存（エラーは警告ログを出力）
      try {
        statCache.set(p, stat); // キャッシュに保存
      } catch (e) {
        logger.warn(`[キャッシュ保存エラー] stat ${p}: ${e.message}`);
      }
      return stat; // ファイル統計情報を返す
    } catch {
      // ファイルが存在しない場合のデフォルトオブジェクト
      return {
        isFile: () => false, // ファイルではない
        isDirectory: () => false, // ディレクトリではない
        mtimeMs: 0, // 最終更新時刻
        size: 0, // サイズ
      };
    }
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

  /**
   * キャッシュ機能付きWebDAVファイルシステムクラス
   * webdav-serverのPhysicalFileSystemを拡張し、ディレクトリリストとファイル統計情報をキャッシュ化
   * 大量のファイルがあるディレクトリでのWebDAV操作を高速化
   */
  class CachedFileSystem extends webdav.PhysicalFileSystem {
    /**
     * コンストラクタ
     * @param {string} rootPath - WebDAVのルートディレクトリパス
     * @param {LRUCache} dirCache - ディレクトリリストキャッシュ
     * @param {LRUCache} statCache - ファイル統計情報キャッシュ
     */
    constructor(rootPath, dirCache, statCache) {
      // コンストラクタ
      super(rootPath); // 親クラスのコンストラクタを呼び出し
      this.dirCache = dirCache; // ディレクトリリストキャッシュ
      this.statCache = statCache; // ファイル統計情報キャッシュ
    }

    /**
     * ディレクトリ読み込みのキャッシュ化オーバーライド
     * WebDAVのPROPFINDリクエストでディレクトリリストを取得する際にキャッシュを活用
     *
     * @param {string} path - ディレクトリパス
     * @param {Object} ctx - WebDAVコンテキスト
     * @param {Function} callback - コールバック関数
     */
    _readdir(path, ctx, callback) {
      try {
        const cached = this.dirCache.get(path); // キャッシュから取得
        if (cached) return callback(null, cached.slice(0, getMaxList())); // キャッシュヒット時はMAX_LIST件まで返す
      } catch (e) {
        // キャッシュエラー時は親クラスの実装にフォールバック
      }

      // 親クラスの_readdirを呼び出し
      super._readdir(path, ctx, (err, names) => {
        if (!err && Array.isArray(names)) {
          // エラーがなく配列の場合
          try {
            const limited = names.slice(0, getMaxList()); // MAX_LIST件までに制限
            this.dirCache.set(path, limited); // キャッシュに保存
            return callback(null, limited); // 制限後の配列を返す
          } catch (e) {
            // キャッシュ保存エラーの場合
            logger.warn(
              `[キャッシュ保存エラー] _readdir ${path}: ${e.message}`
            );
          }
        } // エラーがなく配列の場合はMAX_LIST件までに制限
        callback(err, names); // エラーまたはキャッシュ保存失敗時はそのまま返す
      }); // 親クラスの_readdirを呼び出し
    }

    /**
     * ファイル統計情報取得のキャッシュ化オーバーライド
     * WebDAVのPROPFINDリクエストでファイル情報を取得する際にキャッシュを活用
     *
     * @param {string} path - ファイル/ディレクトリパス
     * @param {Object} ctx - WebDAVコンテキスト
     * @param {Function} callback - コールバック関数
     */
    _stat(path, ctx, callback) {
      try {
        const cached = this.statCache.get(path); // キャッシュから取得
        if (cached) return callback(null, cached); // キャッシュヒット時はそのまま返す
      } catch (e) {
        // キャッシュエラー時は親クラスの実装にフォールバック
      }

      // 親クラスの_statを呼び出し
      super._stat(path, ctx, (err, stat) => {
        if (!err && stat) {
          try {
            this.statCache.set(path, stat); // キャッシュに保存
          } catch (e) {
            logger.warn(`[キャッシュ保存エラー] _stat ${path}: ${e.message}`);
          }
        }
        callback(err, stat); // エラーまたはキャッシュ保存失敗時はそのまま返す
      });
    }
  }

  /**
   * WebDAVサーバーのファイルシステムマウント
   * キャッシュ機能付きファイルシステムをルートパス"/"にマウントし、HTTP/WebDAVハンドラを初期化する
   *
   * 注意: ここでfsの同期/非同期関数をラップしてプロセス内でキャッシュを使うように差し替える
   * 他モジュールも同じprocessのfsを参照するため副作用が発生する可能性がある
   */
  server.setFileSystem(
    "/",
    new CachedFileSystem(ROOT_PATH, dirCache, statCache),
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
       * セキュアなパス解決関数
       * パストラバーサル攻撃を防ぎ、指定されたルートディレクトリ内のパスのみアクセスを許可
       *
       * @param {string} root - ルートディレクトリパス
       * @param {string} urlPath - URLから取得したパス
       * @returns {string} 解決された安全なパス
       * @throws {Error} アクセスが拒否された場合
       *
       * 技術的詳細:
       * - パストラバーサル対策: "../"等の危険なパス要素を検出
       * - プラットフォーム対応: Windows/Unix系のパス区切り文字に対応
       * - 大文字小文字: Windowsでは大文字小文字を区別しない比較
       * - 正規化: path.resolveによる絶対パス化と正規化
       */
      const safeResolve = (root, urlPath) => {
        const decoded = decodeURIComponent(urlPath || ""); // URLデコード
        // クエリパラメータを削除して先頭のスラッシュを削除
        const rel = decoded.split("?")[0].replace(/^\/+/, ""); // 相対パス部分
        const candidate = path.resolve(root, rel); // 相対パスを絶対パスに解決
        const rootResolved = path.resolve(root); // ルートパスを絶対パスに解決

        // プラットフォームによって異なるパス比較（Windowsは大文字小文字を区別しない）
        if (process.platform === "win32") {
          const lc = candidate.toLowerCase(); // 小文字化
          const rr = rootResolved.toLowerCase(); // 小文字化
          if (!(lc === rr || lc.startsWith(rr + path.sep)))
            throw new Error("Access denied"); // パスが一致しない場合はアクセス拒否
        } else {
          if (
            !(
              candidate === rootResolved ||
              candidate.startsWith(rootResolved + path.sep)
            )
          )
            throw new Error("Access denied"); // パスが一致しない場合はアクセス拒否
        }
        return candidate; // 安全なパスを返す
      };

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
       * SSL証明書の読み込み
       * 証明書と秘密鍵ファイルを読み込んでHTTPSサーバー用のオプションを生成
       *
       * @returns {Object|null} SSLオプション（証明書が設定されている場合）、null（証明書未設定の場合）
       */
      const loadSSLOptions = () => {
        const certPath = getSSLCertPath();
        const keyPath = getSSLKeyPath();

        // 証明書が設定されていない場合はHTTPのまま
        if (
          !certPath ||
          !keyPath ||
          certPath.trim() === "" ||
          keyPath.trim() === ""
        ) {
          return null;
        }

        try {
          // 証明書ファイルの存在確認
          if (!fs.existsSync(certPath)) {
            logger.warn(`[SSL] 証明書ファイルが見つかりません: ${certPath}`);
            return null;
          }
          if (!fs.existsSync(keyPath)) {
            logger.warn(`[SSL] 秘密鍵ファイルが見つかりません: ${keyPath}`);
            return null;
          }

          // 証明書と秘密鍵を読み込む
          const cert = fs.readFileSync(certPath, "utf8");
          const key = fs.readFileSync(keyPath, "utf8");

          logger.info(`[SSL] 証明書を読み込みました: ${certPath}`);
          return { cert, key };
        } catch (e) {
          logger.error(`[SSL] 証明書の読み込みに失敗しました: ${e.message}`);
          return null;
        }
      };

      const sslOptions = loadSSLOptions();
      const useHTTPS = sslOptions !== null;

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
          // EventEmitterメモリリーク防止
          res.setMaxListeners(20); // 最大リスナー数を20に設定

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
          const displayPath = decodeUrlPath(urlPath);
          if (displayPath === null) {
            res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
            return res.end("Bad request");
          }
          const ext = path.extname(displayPath).toLowerCase(); // 拡張子を小文字化
          let fullPath; // フルパス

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
          // 目的: config.txt の内容を閲覧・編集する簡易UIを提供する
          try {
            const SETTING_PREFIX = "/setting"; // 設定UIのプレフィックス
            const cfgPath = path.join(__dirname, "..", "config.json"); // 設定ファイルのパス

            if (
              urlPath === "/setting" || // "setting"の場合
              urlPath.startsWith(SETTING_PREFIX + "/") || // "setting/"から始まる場合
              urlPath === SETTING_PREFIX // "setting"の場合
            ) {
              const publicDir = path.join(__dirname, "..", "public"); // パスを結合
              // const cfgPath = ... (不要なので削除)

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

              // GET /setting/data -> 設定内容を含むJSON (config.jsonの中身)
              if (
                req.method === "GET" && // GETメソッドの場合
                (urlPath === "/setting/data" || urlPath === "/setting/data/") // "setting/data"または"setting/data/"の場合
              ) {
                try {
                  const jsonContent = await fs.promises
                    .readFile(cfgPath, "utf8") // 設定ファイルを読み込む
                    .catch(() => "{}"); // 設定ファイルが存在しない場合は空JSONを返す

                  // 念のためパースして妥当性を確認
                  try {
                    JSON.parse(jsonContent);
                  } catch (e) {
                    // パースエラー時は空JSONとみなす
                    res.writeHead(200, {
                      "Content-Type": "application/json; charset=utf-8",
                    });
                    return res.end("{}");
                  }

                  res.writeHead(200, {
                    "Content-Type": "application/json; charset=utf-8",
                  }); // コンテントタイプを設定
                  return res.end(jsonContent); // 設定JSONをそのまま送信
                } catch (e) {
                  // 設定ファイル読み込みエラーの場合
                  logger.warn("[setting read error]", e); // エラーログ
                  res.writeHead(500, {
                    "Content-Type": "application/json; charset=utf-8",
                  }); // コンテントタイプを設定
                  return res.end(JSON.stringify({ error: "read_error" })); // 設定内容を送信
                }
              }

              // POST /setting/save -> 設定内容を書き込み（JSONデータそのものを期待）
              if (
                req.method === "POST" && // POSTメソッドの場合
                (urlPath === "/setting/save" || urlPath === "/setting/save/") // "setting/save"または"setting/save/"の場合
              ) {
                let body = ""; // ボディ
                req.on("data", (chunk) => {
                  // データを受信
                  body += chunk.toString(); // ボディを追加
                  // 制限: 大きすぎるボディは切断
                  if (body.length > 1e6) {
                    // ボディが1MBを超える場合
                    res.writeHead(413); // ステータスコードを413に設定
                    res.end("Payload too large"); // ペイロードが大きすぎる場合はPayload too largeを送信
                    req.connection.destroy(); // 接続を破棄
                  }
                }); // データを受信
                req.on("end", async () => {
                  // データを受信完了
                  try {
                    const obj = JSON.parse(body || "{}"); // ボディをJSONパース

                    let previous = {};
                    try {
                      previous = JSON.parse(
                        await fs.promises.readFile(cfgPath, "utf8")
                      );
                    } catch {
                      previous = {};
                    }
                    const sanitized = sanitizeConfigForSave(obj, previous);

                    // 安全のため、必ず JSON 文字列形式で書き込む
                    // アトミックな書き込み: 一時ファイルに書いてからリネーム
                    const tmpCfgPath = cfgPath + ".tmp";
                    await fs.promises.writeFile(
                      tmpCfgPath,
                      JSON.stringify(sanitized, null, 2),
                      "utf8"
                    );
                    await fs.promises.rename(tmpCfgPath, cfgPath);
                    logger.info("[設定保存] config.json が更新されました"); // 設定保存ログ
                    res.writeHead(200, {
                      "Content-Type": "text/plain; charset=utf-8",
                    }); // コンテントタイプを設定
                    return res.end("OK"); // OKを送信
                  } catch (e) {
                    // 設定保存エラーの場合
                    logger.error("[setting save error]", e); // エラーログ
                    res.writeHead(500); // ステータスコードを500に設定
                    return res.end("Internal error"); // 内部エラーの場合はInternal errorを送信
                  }
                });
                return; // 設定保存完了
              }

              // 未対応の /setting パスは 404
              res.writeHead(404); // ステータスコードを404に設定
              return res.end("Not found"); // ファイルが見つからない場合はNot foundを送信
            }
          } catch (e) {
            logger.warn("[setting ui handler error]", e); // 設定UIハンドラーエラーログ
            // 続行して通常の処理にフォールバック
          }

          try {
            fullPath = safeResolve(ROOT_PATH, urlPath); // パスを解決
          } catch (e) {
            res.writeHead(403); // ステータスコードを403に設定
            return res.end("Access denied"); // アクセスが拒否された場合はAccess deniedを送信
          }

          // 書き込み系は一覧・stat キャッシュを親ごと捨てる（TTL 待ちにしない）
          if (
            req.method === "PUT" ||
            req.method === "DELETE" ||
            req.method === "MKCOL" ||
            req.method === "MOVE" ||
            req.method === "COPY"
          ) {
            try {
              dirCache.delete(fullPath);
              statCache.delete(fullPath);
              const parentPath = path.dirname(fullPath);
              dirCache.delete(parentPath);
              statCache.delete(parentPath);
            } catch (_) {}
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
          if (req.method === "GET" && IMAGE_EXTS.includes(ext)) {
            // logger.info(`[変換要求] ${fullPath}`); // 変換要求ログ

            // 並列制限付きで直接変換処理を実行（スタック処理は使用しない）
            (async () => {
              const st = await statPWrap(fullPath).catch(() => null);

              // ファイルが存在しない場合（ディレクトリやファイルでない場合）
              if (!st || !st.isFile()) {
                logger.warn(`[404 Not Found] ${fullPath}`); // 404 Not Foundログ
                res.writeHead(404); // ステータスコードを404に設定
                return res.end("Not found"); // ファイルが見つからない場合はNot foundを送信
              }

              const recordImageStats = (optimizedBytes, cacheHit = false) => {
                if (!getImageConversionEnabled()) return;
                if (!st || typeof st.size !== "number" || st.size <= 0) return;
                const optimized =
                  typeof optimizedBytes === "number" && optimizedBytes >= 0
                    ? optimizedBytes
                    : st.size;
                try {
                  recordImageTransfer({
                    originalBytes: st.size,
                    optimizedBytes: optimized,
                    cacheHit,
                  });
                } catch (_) {}
              };

              // 画像変換機能が無効の場合は元画像をそのまま返す
              if (!getImageConversionEnabled()) {
                logger.info(
                  `[画像変換無効] 元画像をそのまま返します: ${fullPath}`
                );
                const fileExt = path.extname(fullPath).toLowerCase();
                let contentType = "application/octet-stream";
                if (fileExt === ".jpg" || fileExt === ".jpeg")
                  contentType = "image/jpeg";
                else if (fileExt === ".png") contentType = "image/png";
                else if (fileExt === ".gif") contentType = "image/gif";
                else if (fileExt === ".webp") contentType = "image/webp";
                else if (fileExt === ".bmp") contentType = "image/bmp";
                else if (fileExt === ".tiff" || fileExt === ".tif")
                  contentType = "image/tiff";
                else if (fileExt === ".avif") contentType = "image/avif";
                else if (fileExt === ".heic" || fileExt === ".heif")
                  contentType = "image/heic";

                const originalHeaders = {
                  "Content-Type": contentType,
                  "Content-Length": st.size,
                  "Last-Modified": new Date(st.mtimeMs).toUTCString(),
                  ETag: '"' + st.size + "-" + Number(st.mtimeMs) + '"',
                  "Accept-Ranges": "bytes",
                  Connection: "Keep-Alive",
                  "Keep-Alive": "timeout=600",
                };

                const conditional = handleConditionalAndRange(
                  req,
                  res,
                  originalHeaders,
                  st.size
                );
                if (conditional.handled) return;

                if (conditional.range) {
                  const { start, end } = conditional.range;
                  res.writeHead(206, {
                    ...originalHeaders,
                    "Content-Length": end - start + 1,
                    "Content-Range": `bytes ${start}-${end}/${st.size}`,
                  });
                  const fileStream = fs.createReadStream(fullPath, {
                    start,
                    end,
                  });
                  fileStream.pipe(res);
                  fileStream.on("error", (err) => {
                    logger.error(
                      `[元画像Range送信失敗] ${displayPath}: ${err.message}`
                    );
                    if (!res.headersSent) res.writeHead(500);
                    res.end("Failed to read original image");
                  });
                  fileStream.on("end", () => {
                    recordImageStats(end - start + 1, false);
                    logger.info(
                      `[通信量] ${displayPath} - 送信: ${((end - start + 1) / 1024).toFixed(1)} KB (元画像Range)`
                    );
                  });
                  return;
                }

                res.writeHead(200, originalHeaders);

                const fileStream = fs.createReadStream(fullPath);
                fileStream.pipe(res);
                fileStream.on("error", (err) => {
                  logger.error(
                    `[元画像送信失敗] ${displayPath}: ${err.message}`
                  );
                  if (!res.headersSent) res.writeHead(500);
                  res.end("Failed to read original image");
                });
                fileStream.on("end", () => {
                  recordImageStats(st.size, false);
                logger.info(
                  `[通信量] ${displayPath} - 送信: ${(st.size / 1024).toFixed(1)} KB (元画像)`
                );
                });
                return;
              }

              // 画像サイズが1MB以上の場合のみファイルキャッシュ（ディスク容量節約のため）
              const shouldCache = st.size >= getCacheMinSize(); // ファイルキャッシュが必要かどうか

              /**
               * 品質パラメータの取得と検証
               * クエリパラメータから品質を取得し、30-90の範囲に制限
               * 設定ファイルから動的にデフォルト品質を取得
               */
              const qParam = req.url.match(/[?&]q=(\d+)/)?.[1]; // 品質パラメータを取得
              const quality = qParam // 品質パラメータが存在する場合は品質パラメータを取得
                ? Math.min(Math.max(parseInt(qParam, 10), 30), 90) // 品質パラメータを30-90の範囲に制限
                : getDefaultQuality(); // デフォルト品質を取得して品質パラメータを設定
              const photoSize = parseRequestedPhotoSize(
                req.url,
                getPhotoSize()
              );

              /**
               * キャッシュキー（メモリ・ファイル共通）。
               * 変換設定を含めないと画質変更後も古い WebP が返る。
               */
              const key = buildConversionCacheKeyFromSettings({
                fullPath,
                photoSize,
                quality,
                mtimeMs: st.mtimeMs,
                size: st.size,
              });
              const cachePath =
                shouldCache && activeCacheDir // ファイルキャッシュが必要で、キャッシュディレクトリが存在する場合のみ
                  ? path.join(activeCacheDir, key + ".webp") // キャッシュパスを設定
                  : null; // キャッシュディレクトリが存在しない場合はnullを設定

              // フォルダパスを抽出（メモリキャッシュ用）
              const folderPath = path.dirname(fullPath);

              // 現在のフォルダを設定（フォルダ変更検知）
              const previousFolder = memoryCache.currentFolder;
              // logger.info(`[フォルダ確認] previousFolder: "${previousFolder}", folderPath: "${folderPath}"`);
              memoryCache.setCurrentFolder(folderPath);

              // フォルダ変更時または最初のリクエスト時に事前変換をトリガー（バックグラウンドで実行）
              if (previousFolder !== folderPath) {
                const changeType =
                  previousFolder === null ? "初回アクセス" : "フォルダ変更";
                // logger.info(`[${changeType}検出] "${previousFolder}" → "${folderPath}" - 事前変換をトリガー`);
                // 事前変換用の変換関数を作成
                const convertForPreload = async (imageFullPath, cacheKey) => {
                  try {
                    const imageSt = await statPWrap(imageFullPath).catch(
                      () => null
                    );
                    if (!imageSt || !imageSt.isFile()) return null;

                    // キャッシュファイルパスを生成
                    const imageCachePath = activeCacheDir
                      ? path.join(activeCacheDir, cacheKey + ".webp")
                      : null;

                    // キャッシュファイルが既に存在する場合は読み込んで返す
                    if (imageCachePath && fs.existsSync(imageCachePath)) {
                      return await fs.promises
                        .readFile(imageCachePath)
                        .catch(() => null);
                    }

                    // Sharp 本体だけ conversionLimit を共有。ディスクキャッシュヒットは枠を使わない。
                    return await runWithConversionLimit(async () => {
                    const imageMode = getImageMode();
                    const isFast = imageMode === 1;
                    const imageQuality = getDefaultQuality();
                    const Photo_Size = getPhotoSize();

                    let transformer = sharp(imageFullPath, {
                      limitInputPixels: getSharpPixelLimit(),
                    });
                    if (!isFast) transformer = transformer.rotate();

                    if (Photo_Size) {
                      if (isFast) {
                        transformer = transformer.resize({
                          width: Photo_Size,
                          withoutEnlargement: true,
                        });
                      } else {
                        const meta = await transformer.metadata();
                        if (meta.width != null && meta.height != null) {
                          if (meta.width < meta.height) {
                            transformer = transformer.resize({
                              width: Photo_Size,
                              withoutEnlargement: true,
                            });
                          } else {
                            transformer = transformer.resize({
                              height: Photo_Size,
                              withoutEnlargement: true,
                            });
                          }
                        }
                      }
                    }

                    const effortVal = isFast
                      ? getWebpEffortFast()
                      : getWebpEffort();
                    const presetVal = getWebpPreset();
                    const reductionEffortVal = getWebpReductionEffort();

                    transformer = transformer.webp({
                      quality: imageQuality,
                      effort: effortVal,
                      preset: presetVal,
                      nearLossless: false,
                      smartSubsample: isFast ? false : true,
                      reductionEffort: reductionEffortVal,
                    });

                    const buffer = await transformer
                      .toBuffer()
                      .catch(() => null);
                    if (!buffer) return null;

                    if (imageCachePath) {
                      try {
                        const tmpPath =
                          imageCachePath +
                          `.tmp-${crypto.randomBytes(6).toString("hex")}`;
                        await fs.promises.writeFile(tmpPath, buffer);
                        await fs.promises
                          .rename(tmpPath, imageCachePath)
                          .catch(() => {
                            fs.promises.unlink(tmpPath).catch(() => {});
                          });
                      } catch (_) {
                        // キャッシュ保存エラーは無視
                      }
                    }

                    return buffer;
                    });
                  } catch (err) {
                    // 変換エラーは無視
                    return null;
                  }
                };

                // キャッシュキー生成関数
                const getCacheKeyForPreload = (imageFullPath, imageSt) =>
                  buildConversionCacheKeyFromSettings({
                    fullPath: imageFullPath,
                    photoSize: getPhotoSize(),
                    quality: getDefaultQuality(),
                    mtimeMs: imageSt.mtimeMs,
                    size: imageSt.size,
                  });

                // 事前変換をトリガー（非同期で実行、エラーは無視）
                preloadFolderImages(
                  folderPath,
                  convertForPreload,
                  getCacheKeyForPreload
                ).catch(() => {});
              }

              /**
               * メモリキャッシュのチェック（最優先）
               * メモリキャッシュに存在すれば直接レスポンスを返す
               */
              const memoryCachedData = memoryCache.get(folderPath, key);
              if (memoryCachedData) {
                // logger.info(`[メモリキャッシュヒット] ${displayPath}`);
                const headers = {
                  "Content-Type": "image/webp",
                  "Content-Length": memoryCachedData.length,
                  "Last-Modified": new Date(st.mtimeMs).toUTCString(),
                  ETag: '"' + key + "-" + memoryCachedData.length + '"',
                  "Accept-Ranges": "bytes",
                  Connection: "Keep-Alive",
                  "Keep-Alive": "timeout=600",
                };
                const conditional = handleConditionalAndRange(
                  req,
                  res,
                  headers,
                  memoryCachedData.length
                );
                if (conditional.handled) return;
                if (conditional.range) {
                  const { start, end } = conditional.range;
                  const partial = memoryCachedData.subarray(start, end + 1);
                  res.writeHead(206, {
                    ...headers,
                    "Content-Length": partial.length,
                    "Content-Range": `bytes ${start}-${end}/${memoryCachedData.length}`,
                  });
                  res.end(partial);
                  recordImageStats(partial.length, true);
                  logger.info(
                    `[通信量] ${displayPath} - 送信: ${(partial.length / 1024).toFixed(1)} KB (元: ${(st.size / 1024).toFixed(1)} KB, メモリキャッシュRange)`
                  );
                  return;
                }
                res.writeHead(200, headers);
                res.end(memoryCachedData);
                recordImageStats(memoryCachedData.length, true);
                logger.info(
                  `[通信量] ${displayPath} - 送信: ${(memoryCachedData.length / 1024).toFixed(1)} KB (元: ${(st.size / 1024).toFixed(1)} KB, 圧縮率: ${((1 - memoryCachedData.length / st.size) * 100).toFixed(1)}%, メモリキャッシュ)`
                );
                return;
              }

              /**
               * キャッシュファイルの存在確認とレスポンス
               * 非同期でチェックしてブロッキングを避ける
               */
              if (shouldCache) {
                try {
                  const cst = await statPWrap(cachePath).catch(() => null);
                  if (cst && cst.isFile && cst.isFile()) {
                    // キャッシュファイルが存在する場合、直接レスポンス
                    const headers = {
                      "Content-Type": "image/webp", // コンテントタイプを設定
                      "Content-Length": cst.size, // コンテント長を設定
                      "Last-Modified": new Date(st.mtimeMs).toUTCString(), // 最終更新時間を設定
                      ETag: '"' + key + "-" + cst.size + '"', // ETagを設定
                      "Accept-Ranges": "bytes",
                      Connection: "Keep-Alive", // 接続を保持
                      "Keep-Alive": "timeout=600", // 接続タイムアウトを600秒に設定
                    }; // ヘッダーを設定
                    const conditional = handleConditionalAndRange(
                      req,
                      res,
                      headers,
                      cst.size
                    );
                    if (conditional.handled) return;
                    try {
                      const range = conditional.range;
                      const streamOptions = range
                        ? { start: range.start, end: range.end }
                        : undefined;
                      const responseBytes = range
                        ? range.end - range.start + 1
                        : cst.size;
                      if (range) {
                        res.writeHead(206, {
                          ...headers,
                          "Content-Length": responseBytes,
                          "Content-Range": `bytes ${range.start}-${range.end}/${cst.size}`,
                        });
                      } else {
                        res.writeHead(200, headers); // ステータスコードを200に設定してヘッダーを送信
                      }
                      const s = fs.createReadStream(cachePath, streamOptions);
                      let recorded = false;
                      const recordOnce = () => {
                        if (recorded) return;
                        recorded = true;
                        recordImageStats(responseBytes, true);
                      };
                      const onErr = (e) => {
                        logger.warn("[cache stream error]", e);
                        try {
                          if (!res.headersSent) res.writeHead(500);
                        } catch (_) {}
                        try {
                          res.end("Internal error");
                        } catch (_) {}
                      };
                      s.on("error", onErr);
                      s.on("end", () => {
                        recordOnce();
                        logger.info(
                          `[通信量] ${displayPath} - 送信: ${(responseBytes / 1024).toFixed(1)} KB (元: ${(st.size / 1024).toFixed(1)} KB, 圧縮率: ${((1 - responseBytes / st.size) * 100).toFixed(1)}%, ファイルキャッシュ${range ? "Range" : ""})`
                        );
                      });
                      res.on("close", () => {
                        try {
                          s.destroy();
                        } catch (_) {}
                      });
                      return s.pipe(res);
                    } catch (e) {
                      logger.warn("[cache stream open error]", e);
                      try {
                        if (!res.headersSent) res.writeHead(500);
                      } catch (_) {}
                      return res.end("Internal error");
                    }
                  }
                } catch (e) {
                  logger.warn("[cache read error async]", e); // キャッシュ読み込みエラーは警告ログを出力
                }
              }

              // 画像変換を実行（並列制限付き）
              try {
                await convertAndRespondWithLimit({
                  fullPath, // ファイルパス
                  displayPath, // 表示パス
                  cachePath: shouldCache ? cachePath : null, // キャッシュパス
                  quality, // 品質
                  Photo_Size: photoSize, // 写真サイズ（?w= は表紙用の短い辺）
                  res, // レスポンス
                  clientIP, // クライアントIP
                  originalSize: st.size,
                  conversionCacheKey: key,
                }); // 画像変換を実行
              } catch (e) {
                logger.warn("[convert error]", e);
                try {
                  res.writeHead(500);
                  res.end("Internal error");
                } catch (_) {}
              }
            })().catch((e) => {
              logger.warn("[async convert handler error]", e);
              try {
                if (!res.headersSent) {
                  res.writeHead(500);
                  res.end("Internal error");
                }
              } catch (_) {}
            }); // 即座に非同期関数を実行

            return; // 非同期処理なので即座にレスポンスを返さない
          }

          /**
           * WebDAVリクエストの処理
           * 画像以外のファイルやディレクトリに対するWebDAV操作を処理
           */
          try {
            // logger.info(`[WebDAV] ${req.method} ${displayPath}`); // WebDAVリクエストログ

            // レスポンスオブジェクトの型チェック（WebDAVサーバーとの互換性確保）
            if (typeof res.setHeader === "function") {
              res.setHeader("Connection", "Keep-Alive"); // 接続を保持
              res.setHeader("Keep-Alive", "timeout=120"); // 接続タイムアウトを120秒に設定
              res.setHeader("Accept-Ranges", "bytes"); // バイト単位での範囲リクエストを許可
              res.setHeader(
                "Cache-Control", // キャッシュコントロールヘッダーを設定
                "public, max-age=0, must-revalidate" // キャッシュを有効にして最大キャッシュ時間を0秒に設定し、必ず再検証を要求
              ); // キャッシュコントロールヘッダーを設定
            }

            // WebDAVレスポンスの圧縮処理
            if (
              getCompressionEnabled() &&
              typeof res.setHeader === "function"
            ) {
              // 圧縮が有効かどうか
              const acceptEncoding = req.headers["accept-encoding"] || ""; // accept-encodingヘッダーを取得
              const supportsGzip = acceptEncoding.includes("gzip"); // gzipがサポートされているかどうか

              if (supportsGzip) {
                // gzipがサポートされている場合
                // レスポンスのラッパーを作成して圧縮処理を追加
                const originalWriteHead = res.writeHead; // レスポンスのwriteHeadメソッド
                const originalWrite = res.write; // レスポンスのwriteメソッド
                const originalEnd = res.end; // レスポンスのendメソッド

                let responseData = []; // レスポンスデータ
                let pendingHeaders = {};

                const getHeaderValue = (headers, name) => {
                  const lowerName = name.toLowerCase();
                  for (const [key, value] of Object.entries(headers || {})) {
                    if (key.toLowerCase() === lowerName) return value;
                  }
                  return res.getHeader(name) || "";
                };

                const writePendingHead = (headers = {}) => {
                  const mergedHeaders = { ...pendingHeaders, ...headers };
                  // webdav-server は writeHead を呼ばず statusCode を設定する。
                  if (res.statusMessage !== undefined) {
                    return originalWriteHead.call(
                      res,
                      res.statusCode,
                      res.statusMessage,
                      mergedHeaders
                    );
                  }
                  return originalWriteHead.call(
                    res,
                    res.statusCode,
                    mergedHeaders
                  );
                };

                res.writeHead = function (statusCode, statusMessage, headers) {
                  // レスポンスのwriteHeadメソッド
                  if (typeof statusMessage === "object") {
                    headers = statusMessage;
                    statusMessage = undefined;
                  }
                  headers = headers || {}; // ヘッダーを空のオブジェクトに設定
                  this.statusCode = statusCode;
                  if (statusMessage !== undefined) this.statusMessage = statusMessage;
                  pendingHeaders = { ...pendingHeaders, ...headers };

                  // Content-Typeを確認（画像ファイルは除外）
                  const contentType =
                    getHeaderValue(pendingHeaders, "content-type") || // content-typeヘッダーを取得
                    ""; // content-typeヘッダーが存在しない場合は空文字列を設定
                  const isTextResponse =
                    contentType.includes("xml") || // xmlが含まれているかどうか
                    contentType.includes("html") || // htmlが含まれているかどうか
                    contentType.includes("json") || // jsonが含まれているかどうか
                    contentType.includes("text"); // textが含まれているかどうか

                  // 画像ファイルは圧縮対象から除外
                  const isImageResponse =
                    contentType.includes("image/") || // image/が含まれているかどうか
                    contentType.includes("video/") || // video/が含まれているかどうか
                    contentType.includes("audio/") || // audio/が含まれているかどうか
                    contentType.includes("application/octet-stream"); // application/octet-streamが含まれているかどうか

                  if (isTextResponse && !isImageResponse) {
                    // テキストレスポンスで画像ファイル以外の場合
                    // テキストレスポンスで画像ファイル以外の場合は圧縮準備
                    pendingHeaders["Vary"] = "Accept-Encoding"; // Varyヘッダーを設定
                  }

                  return this; // end時に圧縮可否を決めてからヘッダーを書き込む
                };

                res.write = function (chunk, encoding) {
                  // レスポンスのwriteメソッド
                  if (chunk) {
                    // チャンクが存在する場合
                    responseData.push(
                      // レスポンスデータにチャンクを追加
                      Buffer.isBuffer(chunk) // チャンクがバッファの場合
                        ? chunk // チャンクをそのまま追加
                        : Buffer.from(chunk, encoding || "utf8") // チャンクを文字列に変換して追加
                    );
                  } // チャンクが存在する場合はレスポンスデータにチャンクを追加
                  return true; // 成功を返す
                }; // レスポンスのwriteメソッド

                res.end = function (chunk, encoding) {
                  // レスポンスのendメソッド
                  // 既にレスポンスが終了している場合は何もしない
                  if (res.headersSent && res.finished) {
                    // 既にレスポンスが終了している場合
                    return; // 何もしない
                  } // 既にレスポンスが終了している場合は何もしない

                  if (chunk) {
                    // チャンクが存在する場合
                    responseData.push(
                      // レスポンスデータにチャンクを追加
                      Buffer.isBuffer(chunk) // チャンクがバッファの場合
                        ? chunk // チャンクをそのまま追加
                        : Buffer.from(chunk, encoding || "utf8") // チャンクを文字列に変換して追加
                    );
                  } // チャンクが存在する場合はレスポンスデータにチャンクを追加

                  if (responseData.length === 0) {
                    // レスポンスデータが空の場合
                    if (!res.headersSent) writePendingHead();
                    return originalEnd.call(this); // レスポンスのendメソッドを呼び出す
                  } // レスポンスデータが空の場合はレスポンスのendメソッドを呼び出す

                  const fullData = Buffer.concat(responseData); // レスポンスデータをバッファに結合
                  const contentType =
                    getHeaderValue(pendingHeaders, "content-type") || ""; // コンテントタイプを取得
                  const isTextResponse =
                    contentType.includes("xml") || // xmlが含まれているかどうか
                    contentType.includes("html") || // htmlが含まれているかどうか
                    contentType.includes("json") || // jsonが含まれているかどうか
                    contentType.includes("text"); // textが含まれているかどうか

                  // 画像ファイルは圧縮対象から除外
                  const isImageResponse =
                    contentType.includes("image/") || // image/が含まれているかどうか
                    contentType.includes("video/") || // video/が含まれているかどうか
                    contentType.includes("audio/") || // audio/が含まれているかどうか
                    contentType.includes("application/octet-stream"); // application/octet-streamが含まれているかどうか

                  // 最小サイズ制限（1KB未満は圧縮しない）
                  const MIN_COMPRESS_SIZE = 1024; // 最小サイズ制限（1KB未満は圧縮しない）
                  if (
                    !isTextResponse ||
                    isImageResponse ||
                    fullData.length < MIN_COMPRESS_SIZE
                  ) {
                    // テキストレスポンスで画像ファイル以外の場合は圧縮スキップ
                    // logger.info(`[圧縮スキップ] ${displayPath} - 条件未満: テキスト=${isTextResponse}, 画像=${isImageResponse}, サイズ=${fullData.length}`); // 圧縮スキップログ
                    if (!res.headersSent) writePendingHead();
                    return originalEnd.call(this, fullData); // レスポンスのendメソッドを呼び出す
                  } // テキストレスポンスで画像ファイル以外の場合は圧縮スキップ

                  // 圧縮処理
                  zlib.gzip(
                    fullData, // 圧縮対象データ
                    GZIP_OPTIONS,
                    (err, compressed) => {
                      // 圧縮処理
                      if (res.headersSent && res.finished) return; // レスポンスが既に終了している場合は何もしない

                      if (err) {
                        // 圧縮エラーの場合
                        logger.warn(
                          `[圧縮エラー] ${displayPath}: ${err.message}`
                        ); // 圧縮エラーログ
                        if (!res.headersSent) writePendingHead();
                        return originalEnd.call(this, fullData); // レスポンスのendメソッドを呼び出す
                      } // 圧縮エラーの場合はレスポンスのendメソッドを呼び出す

                      // 圧縮効果の確認
                      const compressionRatio =
                        compressed.length / fullData.length; // 圧縮率
                      const threshold = getCompressionThreshold(); // 圧縮閾値
                      // logger.info(`[圧縮結果] ${displayPath} - 圧縮率: ${(compressionRatio * 100).toFixed(1)}%, 閾値: ${(threshold * 100).toFixed(1)}%`); // 圧縮結果ログ

                      if (compressionRatio < threshold) {
                        // 圧縮率が閾値未満の場合
                        // 圧縮レスポンスの送信
                        const gzipHeaders = {
                          ...pendingHeaders,
                          "Content-Encoding": "gzip",
                          "Content-Length": compressed.length,
                          Vary: "Accept-Encoding",
                        };
                        // logger.info(`[圧縮適用] ${displayPath} サイズ: ${fullData.length} → ${compressed.length} bytes (圧縮率: ${(compressionRatio * 100).toFixed(1)}%)`); // 圧縮適用ログ
                        try {
                          recordTextCompression({
                            originalBytes: fullData.length,
                            optimizedBytes: compressed.length,
                          });
                        } catch (_) {}
                        logger.info(
                          `[通信量] ${displayPath} - 送信: ${(compressed.length / 1024).toFixed(1)} KB (元: ${(fullData.length / 1024).toFixed(1)} KB, 圧縮率: ${((1 - compressed.length / fullData.length) * 100).toFixed(1)}%, gzip圧縮)`
                        );
                        if (!res.headersSent) writePendingHead(gzipHeaders);
                        originalEnd.call(this, compressed); // レスポンスのendメソッドを呼び出す
                      } else {
                        // 圧縮率が閾値以上の場合
                        // logger.info(`[圧縮スキップ] ${displayPath} - 圧縮効果が不十分: ${(compressionRatio * 100).toFixed(1)}% >= ${(threshold * 100).toFixed(1)}%`); // 圧縮スキップログ
                        if (!res.headersSent) writePendingHead();
                        originalEnd.call(this, fullData); // レスポンスのendメソッドを呼び出す
                      } // 圧縮率が閾値以上の場合はレスポンスのendメソッドを呼び出す
                    }
                  );
                }; // レスポンスのendメソッド
              } // gzipがサポートされている場合は圧縮処理を実行
            }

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
            `ポート ${PORT} は既に使用されています。サーバーの起動をスキップします。`
          ); // ポートが既に使用されている場合のエラーログ
        } else {
          // エラーの場合
          const serverType = useHTTPS ? "HTTPS" : "HTTP";
          logger.error(`${serverType} server error`, err); // HTTP/HTTPSサーバーエラーログ
        }
      });

      /**
       * HTTP/HTTPSサーバーの起動
       * 指定されたポートでサーバーを起動し、起動完了をログ出力
       */
      httpServer.listen(PORT, () => {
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
