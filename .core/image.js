// === 画像変換処理システムモジュール ===

/**
 * ======== 画像変換処理システム ========
 *
 * 高性能な画像変換処理を提供する関数群
 * - Sharpライブラリをメインエンジンとして使用
 * - ImageMagickをフォールバックとして使用
 * - ストリーミング処理によるメモリ効率化
 * - 原子的キャッシュ更新によるデータ整合性保証
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const stream = require("stream");
const { promisify } = require("util");
const { spawn } = require("child_process");
const sharp = require("sharp");
const pLimit = require("./p-limit-compat");
const {
  logger, // ロガー
  MAGICK_CMD, // ImageMagickコマンド
  getSharpPixelLimit, // Sharpのピクセル制限
  getImageMode, // 画像モード
  getMaxConcurrency, // 最大並列数
  getWebpEffort, // WebPのエンコード努力度
  getWebpEffortFast, // WebPの高速エンコード努力度
  getWebpPreset, // WebPのプリセット
  getWebpReductionEffort, // WebPの再圧縮努力度
  getImageConversionEnabled = () => true, // 画像変換機能フラグ
} = require("./config"); // 設定値を取得
const { recordImageTransfer } = require("./stats"); // 転送統計

// ImageMagick処理共通ヘルパー
const {
  sendOriginalImage,
  spawnImageMagick,
  setupImageMagickErrorHandling,
  handlePrematureClose,
  buildResizeOptions,
  buildWebpOptions,
  pipeline: helperPipeline,
} = require("./image-magick-helper");

// メモリキャッシュモジュール
const { memoryCache } = require("./memory-cache");

const PassThrough = stream.PassThrough; // パススルー
const pipeline = promisify(stream.pipeline); // パイプライン

/**
 * 並列処理制限とin-flight管理
 * 大量の画像変換リクエストに対する適切な並列制御を提供
 */
const inFlightConversions = new Map(); // in-flight変換の管理（重複変換防止）

// 初期並列数でpLimitを初期化
let conversionLimit = pLimit(getMaxConcurrency());

// 並列数を再初期化する関数（設定変更時に呼び出し）
function reinitializeConcurrency() {
  const newConcurrency = getMaxConcurrency();
  conversionLimit = pLimit(newConcurrency);
  logger.info(`[並列制御再初期化] 最大並列数: ${newConcurrency}`);
}

/**
 * 事前変換など HTTP 以外の Sharp 作業も本体 limiter を通す。
 * preload 専用 limiter と足すと MAX_CONCURRENCY を超えていた。
 */
function runWithConversionLimit(fn) {
  return conversionLimit(fn);
}

/**
 * Readable を 2 本の PassThrough に分岐する。
 * 同一ソースへ stream.pipeline を二重接続すると、片方終了でソースが destroy される。
 * @param {import("stream").Readable} source
 * @returns {{ a: import("stream").PassThrough, b: import("stream").PassThrough }}
 */
function teeReadable(source) {
  const a = new PassThrough();
  const b = new PassThrough();
  let paused = false;
  let waitingA = false;
  let waitingB = false;

  const tryResume = () => {
    if (!paused || waitingA || waitingB) return;
    paused = false;
    source.resume();
  };

  source.on("data", (chunk) => {
    const okA = a.destroyed ? true : a.write(chunk);
    const okB = b.destroyed ? true : b.write(chunk);
    if ((!okA || !okB) && !paused) {
      paused = true;
      source.pause();
      if (!okA) {
        waitingA = true;
        a.once("drain", () => {
          waitingA = false;
          tryResume();
        });
      }
      if (!okB) {
        waitingB = true;
        b.once("drain", () => {
          waitingB = false;
          tryResume();
        });
      }
    }
  });
  source.once("end", () => {
    if (!a.destroyed) a.end();
    if (!b.destroyed) b.end();
  });
  source.once("error", (err) => {
    a.destroy(err);
    b.destroy(err);
  });
  const onDestGone = () => {
    if (a.destroyed && b.destroyed && !source.destroyed) {
      source.destroy();
    }
  };
  a.once("close", onDestGone);
  b.once("close", onDestGone);
  return { a, b };
}

// 初回ログ出力
logger.info(
  `[画像変換並列制御] 最大並列数: ${getMaxConcurrency()}, in-flight管理: 有効`
);

/**
 * 変換結果のキャッシュキー（メモリ・ディスク・in-flight で共通）。
 * IMAGE_MODE / 実効 effort / preset / reductionEffort を含めないと、
 * 設定変更後も古い WebP が返る。
 * @param {object} parts
 * @returns {string} SHA-256 hex
 */
function buildConversionCacheKey({
  fullPath,
  photoSize,
  quality,
  mtimeMs,
  size,
  imageMode,
  webpEffort,
  webpPreset,
  webpReductionEffort,
}) {
  const keyData = [
    fullPath,
    photoSize ?? "o",
    quality,
    String(mtimeMs),
    String(size),
    `mode:${imageMode}`,
    `effort:${webpEffort}`,
    `preset:${webpPreset}`,
    `reduce:${webpReductionEffort}`,
  ].join("|");
  return crypto.createHash("sha256").update(keyData, "utf8").digest("hex");
}

/**
 * 現在の動的設定から変換キャッシュキーを作る。
 * モード 1 の実効 effort は WEBP_EFFORT_FAST、それ以外は WEBP_EFFORT。
 */
function buildConversionCacheKeyFromSettings({
  fullPath,
  photoSize,
  quality,
  mtimeMs,
  size,
}) {
  const imageMode = getImageMode();
  const webpEffort =
    imageMode === 1 ? getWebpEffortFast() : getWebpEffort();
  return buildConversionCacheKey({
    fullPath,
    photoSize,
    quality,
    mtimeMs,
    size,
    imageMode,
    webpEffort,
    webpPreset: getWebpPreset(),
    webpReductionEffort: getWebpReductionEffort(),
  });
}

/**
 * Sharp 変換の上限時間（ms）。effort が高いほど伸ばす。
 * 旧 5 秒固定は mode 3 / effort 6 で途中切断→部分 WebP の原因になっていた。
 * @param {number} effortVal Sharp webp effort (0-6)
 * @returns {number}
 */
function getSharpTimeoutMs(effortVal) {
  const n = Number(effortVal);
  const effort = Number.isFinite(n) ? Math.min(6, Math.max(0, n)) : 1;
  return Math.min(120000, 15000 + effort * 10000);
}

function isResWritable(res) {
  if (!res) return false;
  if (res.writableEnded || res.destroyed) return false;
  return true;
}

/**
 * 先行変換の完了、またはこのリクエストの切断を待つ。
 * 切断時は interval を残さない（旧 100ms ポーリングのリーク対策）。
 */
function waitUntilSettledOrClosed(promise, res) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (res && typeof res.removeListener === "function") {
        res.removeListener("close", finish);
      }
      resolve();
    };
    if (!isResWritable(res)) {
      finish();
      return;
    }
    if (res && typeof res.once === "function") {
      res.once("close", finish);
    }
    Promise.resolve(promise).then(finish, finish);
  });
}

/**
 * in-flight 待機側: 先行変換の成果（ディスクキャッシュ）を返す。
 * ストリームはリクエストごとに独立なので、先行の res は共有しない。
 */
async function serveWaiterFromCacheOrConvert(params) {
  const { res, cachePath } = params;
  if (!isResWritable(res)) return;

  if (cachePath && fs.existsSync(cachePath)) {
    try {
      const stream = fs.createReadStream(cachePath);
      if (!res.headersSent) {
        res.setHeader("Content-Type", "image/webp");
      }
      await new Promise((resolve) => {
        const done = () => resolve();
        stream.on("end", done);
        stream.on("error", () => {
          try {
            if (!res.headersSent) res.writeHead(500);
            res.end("Internal error");
          } catch (_) {}
          done();
        });
        if (typeof res.once === "function") {
          res.once("close", () => {
            try {
              stream.destroy();
            } catch (_) {}
            done();
          });
        }
        stream.pipe(res);
      });
      return;
    } catch (_) {
      /* キャッシュ読めなければ再変換 */
    }
  }

  if (!isResWritable(res)) return;
  await conversionLimit(() => convertAndRespond(params));
}

/**
 * 並列制限付き画像変換。同一キーは共有 Promise で待ち、完了後にキャッシュを返す。
 * Map からキーを消すのは変換完了時のみ（監視タイマーでは消さない）。
 */
async function convertAndRespondWithLimit(params) {
  const cacheKey =
    params.conversionCacheKey ||
    `${params.fullPath}-${params.quality}-${params.Photo_Size}`;

  const existing = inFlightConversions.get(cacheKey);
  if (existing && existing.promise) {
    await waitUntilSettledOrClosed(existing.promise, params.res);
    try {
      await serveWaiterFromCacheOrConvert(params);
    } catch (e) {
      try {
        if (params.res && !params.res.headersSent) {
          params.res.writeHead(500);
          params.res.end("Internal error");
        }
      } catch (_) {}
    }
    return;
  }

  let settle;
  const promise = new Promise((resolve) => {
    settle = resolve;
  });
  inFlightConversions.set(cacheKey, {
    promise,
    startTime: Date.now(),
    displayPath: params.displayPath,
  });

  try {
    return await conversionLimit(() => convertAndRespond(params));
  } finally {
    inFlightConversions.delete(cacheKey);
    settle();
  }
}

/**
 * 画像変換・レスポンス送信関数
 * 指定された画像ファイルをWebP形式に変換し、HTTPレスポンスとして送信
 *
 * @param {Object} params - 変換パラメータ
 * @param {string} params.fullPath - 変換対象画像のフルパス
 * @param {string} params.displayPath - 表示用パス（ログ出力用）
 * @param {string|null} params.cachePath - キャッシュファイルパス（null=キャッシュなし）
 * @param {number} params.quality - WebP変換品質（10-100）
 * @param {number|null} params.Photo_Size - リサイズサイズ（null=リサイズなし）
 * @param {Object} params.res - HTTPレスポンスオブジェクト
 *
 * @returns {Promise<void>} 変換完了時にresolve
 *
 * 処理フロー:
 * 1. Sharpライブラリで画像変換を試行
 * 2. 失敗時はImageMagickにフォールバック
 * 3. ストリーミング処理でメモリ効率化
 * 4. キャッシュファイルの原子的更新
 * 5. HTTPレスポンスへの直接ストリーミング
 */
async function convertAndRespond({
  fullPath,
  displayPath,
  cachePath,
  quality,
  Photo_Size,
  res,
  clientIP,
  originalSize,
  conversionCacheKey: conversionCacheKeyParam,
}) {
  const statsRecorder = createStatsRecorder(originalSize);
  const conversionCacheKey =
    conversionCacheKeyParam ||
    buildConversionCacheKeyFromSettings({
      fullPath,
      photoSize: Photo_Size,
      quality,
      mtimeMs: 0,
      size: originalSize,
    });
  // 画像処理モードを取得（1=高速処理、2=バランス処理、3=高圧縮処理）
  const imageMode = getImageMode();
  const isFast = imageMode === 1; // 高速処理モードかどうかを判定

  // HEIC画像の検出とImageMagickへの直接ルーティング
  const fileExt = path.extname(fullPath).toLowerCase();
  const isHeicImage = fileExt === ".heic" || fileExt === ".heif";

  if (isHeicImage) {
    // logger.info(`[HEIC画像検出] ImageMagickに直接ルーティング: ${displayPath}`);
    return convertHeicWithImageMagick({
      fullPath,
      displayPath,
      cachePath,
      quality,
      Photo_Size,
      res,
      clientIP,
      originalSize,
    });
  }

  // Promise を返すことで呼び出し側が完了を待てるようにする
  return new Promise(async (resolve, reject) => {
    /**
     * 原子的キャッシュ更新のための一時ファイルパス生成
     * キャッシュファイルの書き込み中に他のプロセスが読み込むことを防ぐ
     */
    const tmpPath = cachePath
      ? cachePath + `.tmp-${crypto.randomBytes(6).toString("hex")}`
      : null;
    let transformer; // Sharp変換パイプライン

    try {
      /**
       * Sharpライブラリによる画像変換パイプライン構築
       * limitInputPixels: 1e8 (100Mピクセル) - メモリ保護のための入力制限
       *
       * 技術的詳細:
       * - limitInputPixels: 巨大画像によるメモリ枯渇を防止
       * - パイプライン構築: 複数の変換処理を効率的に連結
       * - ストリーミング: メモリ効率的な画像処理
       * - エラーハンドリング: 変換失敗時の適切な処理
       */
      transformer = sharp(fullPath, { limitInputPixels: getSharpPixelLimit() }); // 動的設定によるピクセル制限（大量画像処理時のメモリ保護強化）

      // クライアント切断時にパイプラインを破棄してリソースを解放
      try {
        if (res && typeof res.once === "function") {
          res.once("close", () => {
            try {
              if (transformer && typeof transformer.destroy === "function")
                transformer.destroy();
            } catch (_) {}
          });
        }
      } catch (_) {}

      // 回転補正は高速処理モードでは行わない（パフォーマンス優先）
      if (!isFast) transformer = transformer.rotate(); // EXIFに基づく自動回転

      /**
       * リサイズ処理の設定
       * Photo_Size が指定されている場合のみリサイズを実行
       *
       * 技術的詳細:
       * - 高速処理モード: 幅基準の単純リサイズ（処理速度優先）
       * - バランス/高圧縮モード: 縦横比較による最適リサイズ（見た目優先）
       * - withoutEnlargement: 元画像より大きくしない制限
       * - メタデータ取得: 画像サイズ情報の動的取得
       */
      if (Photo_Size) {
        if (isFast) {
          // 高速処理モード: 幅を基準に単純リサイズ（処理速度優先）
          transformer = transformer.resize({
            width: Photo_Size, // 指定幅にリサイズ
            withoutEnlargement: true, // 元画像より大きくしない
          });
        } else {
          // バランス/高圧縮モード: 縦横を比較して短辺に合わせる（見た目優先）
          const meta = await transformer.metadata(); // メタデータ取得
          if (meta.width != null && meta.height != null) {
            // サイズ情報が取得できた場合のみ
            if (meta.width < meta.height) {
              // 短辺が幅の場合
              transformer = transformer.resize({
                width: Photo_Size, // 指定幅にリサイズ
                withoutEnlargement: true, // 元画像より大きくしない
              });
            } else {
              transformer = transformer.resize({
                // heightを基準にリサイズ
                height: Photo_Size, // 指定高さにリサイズ
                withoutEnlargement: true, // 元画像より大きくしない
              });
            }
          }
        }
      }

      /**
       * WebP出力設定
       * 品質と処理速度のバランスを調整
       *
       * 技術的詳細:
       * - quality: 圧縮品質（10-100の範囲）
       * - effort: 圧縮努力レベル（0=高速、1=標準）
       * - nearLossless: 準可逆圧縮の無効化
       * - smartSubsample: スマートサブサンプリングの有効/無効
       */
      // effort は設定から取得。高速モードと通常モードで別々の値を使える
      const effortVal = isFast ? getWebpEffortFast() : getWebpEffort();
      const presetVal = getWebpPreset(); // プリセット設定を取得
      const reductionEffortVal = getWebpReductionEffort(); // reduction effort設定を取得
      transformer = transformer.webp({
        quality, // 品質設定（10-100）
        effort: effortVal, // 圧縮努力レベル（0=速い〜6=高圧縮）
        preset: presetVal, // WebPプリセット設定
        nearLossless: false, // 準可逆圧縮は無効
        smartSubsample: isFast ? false : true, // スマートサブサンプリング（高速処理では無効、バランス/高圧縮処理では有効）
        reductionEffort: reductionEffortVal, // WebP reduction effort設定
      });

      let wroteHeader = false; // HTTPヘッダー送信フラグ（タイムアウト判定より先に置く）
      const sharpTimeoutMs = getSharpTimeoutMs(effortVal);
      const sharpTimeout = setTimeout(() => {
        logger.warn(
          `[Sharp変換タイムアウト] ${displayPath} - ${sharpTimeoutMs}ms でタイムアウト`
        );
        try {
          if (transformer && typeof transformer.destroy === "function") {
            transformer.destroy();
          }
        } catch (_) {}
        // 本文の一部を送ったあとに Magick を繋ぐと壊れた WebP になる
        if (wroteHeader || (res && res.headersSent)) {
          try {
            if (res && !res.writableEnded) res.end();
          } catch (_) {}
          return resolve();
        }
        onErrorFallback(new Error("Sharp conversion timeout"));
      }, sharpTimeoutMs);

      // メモリ使用量の監視（大量画像処理時の診断用）- 初回のみ詳細ログ
      const memUsage = process.memoryUsage();
      const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);
      const pixelLimit = getSharpPixelLimit();

      // 初回のみ詳細ログを出力
      // if (!global.imageConversionLogged) {
      //   logger.info(
      //     `[変換実行] ${displayPath} → ${
      //       cachePath ?? "(no cache)"
      //     } (q=${quality}, preset=${presetVal}, reductionEffort=${reductionEffortVal}) [メモリ: ${memUsageMB}MB, ピクセル制限: ${pixelLimit} (型: ${typeof pixelLimit})]`
      //   );
      //   global.imageConversionLogged = true;
      // } else {
      //   logger.info(
      //     `[変換実行] ${displayPath} → ${
      //       cachePath ?? "(no cache)"
      //     } (q=${quality}, preset=${presetVal}, reductionEffort=${reductionEffortVal})`
      //   );
      // }

      /**
       * ストリーミング処理の設定
       * PassThroughストリームを使用して、同じデータをキャッシュ書き込みとレスポンス送信の両方に分岐
       *
       * 技術的詳細:
       * - PassThrough: データの複製なしで複数出力先への分岐
       * - メモリ効率: 大容量画像でもメモリ使用量を抑制
       * - 並列処理: キャッシュ書き込みとレスポンス送信の同時実行
       * - エラー伝播: ストリーム間のエラー状態の適切な伝播
       */
      const pass = new PassThrough(); // PassThroughストリーム
      transformer.pipe(pass); // Sharpの出力をPassThroughにパイプ

      let responseSize = 0; // レスポンスデータサイズ（バイト）

      /**
       * Sharp失敗時のフォールバック処理（ImageMagick使用）
       * Sharpで処理できない画像形式や破損ファイルに対応
       *
       * @param {Error} err - Sharp処理で発生したエラー
       */
      const onErrorFallback = (err) => {
        // より詳細なエラー情報を出力
        const errorMsg = err && err.message ? err.message : err;
        const errorCode = err && err.code ? err.code : "unknown";

        if (errorMsg.includes("Premature close")) {
          logger.info(
            `[Sharp Premature close - スキップ] ${displayPath} : Premature close (ストリーム終了) - エラーコード: ${errorCode}`
          );
          // Premature closeエラーの場合は直接スキップ（ImageMagickフォールバックしない）
          if (res && !res.headersSent) {
            res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Request cancelled due to stream error");
          }
          return resolve();
        } else {
          logger.warn(
            `[Sharp失敗→ImageMagick] ${displayPath} : ${errorMsg} (エラーコード: ${errorCode})`
          );

          // 特定のエラーに対しては詳細情報を出力
          if (errorCode === "ENOENT") {
            logger.error(
              `[Sharp失敗詳細] ファイルが見つかりません: ${fullPath}`
            );
          } else if (errorCode === "EACCES") {
            logger.error(
              `[Sharp失敗詳細] ファイルアクセス権限がありません: ${fullPath}`
            );
          } else if (errorCode === "EMFILE" || errorCode === "ENFILE") {
            logger.error(
              `[Sharp失敗詳細] ファイルディスクリプタ不足: ${fullPath}`
            );
          } else if (errorMsg.includes("Input file is missing")) {
            logger.error(
              `[Sharp失敗詳細] 入力ファイルが存在しません: ${fullPath}`
            );
          } else if (errorMsg.includes("limitInputPixels")) {
            logger.error(
              `[Sharp失敗詳細] ピクセル制限超過: ${fullPath} (制限: ${getSharpPixelLimit()})`
            );
          }
        }

        // 一時ファイルの掃除（あれば）
        if (tmpPath) fs.unlink(tmpPath, () => {}); // 存在しない場合は無視

        /**
         * ImageMagickプロセスの起動（共通ヘルパーを使用）
         * - resize: Photo_Sizeが指定されている場合のみリサイズ
         * - quality: WebP品質設定
         * - webp:-: 標準出力にWebP形式で出力
         */
        (async () => {
          const imageMode = getImageMode();
          const isFast = imageMode === 1;
          const { magick } = await spawnImageMagick({
            fullPath,
            Photo_Size,
            quality,
            isFast,
            useAdvancedOptions: false, // フォールバック処理ではシンプルなオプションを使用
          });

          // ImageMagickプロセスのエラーハンドリング（共通ヘルパーを使用）
          setupImageMagickErrorHandling({
            magick,
            fullPath,
            displayPath,
            res,
            originalSize,
            statsRecorder,
            resolve,
            reject,
          });

          // HTTPヘッダー設定（まだ送信されていない場合）
          if (!res.headersSent) {
            res.setHeader("Content-Type", "image/webp"); // WebP画像のMIMEタイプ
          }

          if (tmpPath) {
            // キャッシュファイルへの書き込み処理（権限チェック付き）
            try {
            // 親ディレクトリの存在確認と作成
            const tmpDir = path.dirname(tmpPath);
            if (!fs.existsSync(tmpDir)) {
              fs.mkdirSync(tmpDir, { recursive: true });
            }

            const writeStream = fs.createWriteStream(tmpPath); // 一時ファイルへの書き込みストリーム

            // ImageMagick の stdout をキャッシュとレスポンスへ分岐（pipeline 二重接続はしない）
            const { a: cacheSide, b: resSide } = teeReadable(magick.stdout);
            pipeline(cacheSide, writeStream).catch((e) => {
              if (!handlePrematureClose(e, magick, displayPath, "magick->tmp pipeline")) {
                logger.error(`[magick->tmp pipeline error] ${e.message}`);
              }
              // キャッシュ書き込み失敗時はキャッシュなしで続行
            });
            resSide.pipe(res, { end: false }); // レスポンスは手動で終了

            // ImageMagickの標準出力エラーハンドリング
            magick.stdout.on("error", (err) => {
              logger.error(`[magick->res pipeline error] ${err.message}`);
              logger.info(
                `[ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
              );
              sendOriginalImage({
                fullPath,
                displayPath,
                res,
                originalSize,
                statsRecorder,
                resolve,
                reject,
              });
            });

            // 書き込み完了時に原子的にリネーム
            writeStream.on("finish", () => {
              try {
                fs.renameSync(tmpPath, cachePath); // 原子的にリネーム
              } catch (e) {
                // リネーム失敗は無視（競合状態の可能性）
                logger.warn(`[キャッシュリネーム失敗] ${e.message}`);
              }
            });

            // 書き込みストリームエラー処理
            writeStream.on("error", (e) => {
              logger.warn(`[キャッシュ書き込みエラー] ${e.message}`);
              // キャッシュ失敗時はレスポンス継続（エラーを無視）
              // レスポンスは継続されるため、処理は正常に完了する
            });

            // レスポンス終了時の処理（Premature closeエラー対策）
            res.on("close", () => {
              if (!res.headersSent || res.writableEnded) {
                // レスポンスが正常に終了した場合は何もしない
                return;
              }
              // Premature closeの場合は強制的にresolveを呼ぶ
              logger.warn(`[Premature close検出] ${displayPath} - 強制完了`);
              handlePrematureClose(new Error("Premature close"), magick, displayPath, "response close");
              return resolve();
            });
          } catch (writeError) {
            logger.warn(
              `[キャッシュディレクトリ作成失敗] ${writeError.message}`
            );
            // キャッシュなしでレスポンス継続
            pipeline(magick.stdout, res).catch((err) => {
              if (!handlePrematureClose(err, magick, displayPath, "magick->res pipeline")) {
                logger.error(`[magick->res pipeline error] ${err.message}`);
                logger.info(
                  `[ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
                );
                sendOriginalImage({
                  fullPath,
                  displayPath,
                  res,
                  originalSize,
                  statsRecorder,
                  resolve,
                  reject,
                });
              }
            });
          }
          } else {
            // キャッシュなしの場合は直接レスポンスにストリーミング
            pipeline(magick.stdout, res).catch((e) => {
              if (!handlePrematureClose(e, magick, displayPath, "magick->res pipeline")) {
                logger.error(`[magick->res pipeline error] ${e.message}`);
                logger.info(
                  `[ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
                );
                sendOriginalImage({
                  fullPath,
                  displayPath,
                  res,
                  originalSize,
                  statsRecorder,
                  resolve,
                  reject,
                });
              }
            }); // レスポンスはパイプラインで自動終了
          }

          // 変換完了時の処理
          let magickResponseSize = 0; // ImageMagickレスポンスサイズ
          magick.stdout.on("data", (chunk) => {
            magickResponseSize += chunk.length; // レスポンスサイズを累計
          });
          magick.stdout.on("end", () => {
            // logger.info(
            //   `[変換完了(ImageMagick)] ${displayPath} (サイズ: ${magickResponseSize.toLocaleString()} bytes)`
            // ); // ImageMagick変換完了ログを出力
            statsRecorder.record(magickResponseSize);
            const originalSizeForLog = originalSize || 0;
            logger.info(
              `[通信量] ${displayPath} - 送信: ${(magickResponseSize / 1024).toFixed(1)} KB (元: ${(originalSizeForLog / 1024).toFixed(1)} KB, 圧縮率: ${originalSizeForLog > 0 ? ((1 - magickResponseSize / originalSizeForLog) * 100).toFixed(1) : 0}%, ImageMagick変換後)`
            );
            res.end(); // レスポンスを終了
            return resolve(); // 呼び出し元に完了を伝播
          });

          // Premature closeエラー対策（onErrorFallback内）
          res.on("close", () => {
            if (!res.headersSent || res.writableEnded) {
              // レスポンスが正常に終了した場合は何もしない
              return;
            }
            // Premature closeの場合は強制的にresolveを呼ぶ
            logger.warn(
              `[Premature close検出(fallback)] ${displayPath} - 強制完了`
            );
            handlePrematureClose(new Error("Premature close"), magick, displayPath, "response close");
            return resolve();
          });
        })().catch((err) => {
          logger.error(`[ImageMagick起動エラー] ${displayPath}: ${err.message}`);
          sendOriginalImage({
            fullPath,
            displayPath,
            res,
            originalSize,
            statsRecorder,
            resolve,
            reject,
          });
        });
      };

      // エラーハンドリングの設定
      transformer.on("error", (err) => {
        clearTimeout(sharpTimeout); // タイムアウトをクリア
        const errorMsg = err && err.message ? err.message : err;

        // Premature closeエラーの場合は直接スキップ（フォールバックしない）
        if (errorMsg.includes("Premature close")) {
          logger.info(`[Sharp Premature close - スキップ] ${displayPath}`);
          if (res && !res.headersSent) {
            res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Request cancelled due to stream error");
          }
          return resolve();
        }

        onErrorFallback(err); // その他のSharp変換エラー時にフォールバック
      });
      pass.on("error", (err) => {
        clearTimeout(sharpTimeout); // タイムアウトをクリア
        const errorMsg = err && err.message ? err.message : err;

        // Premature closeエラーの場合は直接スキップ（フォールバックしない）
        if (errorMsg.includes("Premature close")) {
          logger.info(
            `[PassThrough Premature close - スキップ] ${displayPath}`
          );
          if (res && !res.headersSent) {
            res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Request cancelled due to stream error");
          }
          return resolve();
        }

        onErrorFallback(err); // その他のPassThroughエラー時にフォールバック
      });

      /**
       * キャッシュ処理の分岐
       * キャッシュファイルが指定されている場合は原子的更新を実行
       *
       * 技術的詳細:
       * - 原子的更新: 一時ファイル→リネームによる整合性保証
       * - 競合回避: 複数プロセスによる同時書き込みの防止
       * - エラー回復: 書き込み失敗時の適切なクリーンアップ
       * - ストリーミング: データ受信と同時のキャッシュ書き込み
       */
      // メモリキャッシュ用のバッファ（すべての画像を対象）
      const memoryCacheBuffer = [];
      let memoryCacheBufferSize = 0;

      if (tmpPath) {
        const writeStream = fs.createWriteStream(tmpPath); // 一時ファイルへの書き込みストリーム
        let wroteAny = false; // データ書き込みフラグ

        // データ受信時の処理
        pass.on("data", (chunk) => {
          if (!wroteHeader) {
            // 最初のチャンク受信時にHTTPヘッダー送信（チャンク転送）
            res.writeHead(200, {
              "Content-Type": "image/webp", // WebP画像のMIMEタイプ
              Connection: "Keep-Alive", // Keep-Alive接続
              "Keep-Alive": "timeout=600", // Keep-Aliveタイムアウト
            });
            wroteHeader = true; // ヘッダー送信フラグを設定
          }
          wroteAny = true; // データが書き込まれたことを記録
          responseSize += chunk.length; // レスポンスサイズを累計

          // メモリキャッシュ用バッファに蓄積（最大10MBまで）
          if (memoryCacheBufferSize < 10 * 1024 * 1024) {
            memoryCacheBuffer.push(chunk);
            memoryCacheBufferSize += chunk.length;
          }
        });

        // 同一 PassThrough への pipeline 二重接続はしない（片方が終わるとソースが destroy される）
        const { a: cacheSide, b: resSide } = teeReadable(pass);
        pipeline(cacheSide, writeStream).catch((e) => {
          // Premature closeエラーは頻発するため、ログレベルを調整
          if (e.message && e.message.includes("Premature close")) {
            logger.info(`[cache write pipeline] ${e.message}`);
          } else {
            logger.error(`[cache write pipeline error] ${e.message}`);
          }
          // キャッシュ書き込み失敗時はレスポンス継続
        }); // キャッシュ書き込み
        pipeline(resSide, res).catch((e) => {
          // Premature closeエラーは頻発するため、ログレベルを調整
          if (e.message && e.message.includes("Premature close")) {
            logger.info(`[response pipeline] ${e.message}`);
          } else {
            logger.error(`[response pipeline error] ${e.message}`);
          }
          // レスポンスエラー時は適切に終了
        }); // レスポンス送信

          // ストリーム終了時の処理
        pass.on("end", async () => {
          // Sharp変換タイムアウトをクリア
          clearTimeout(sharpTimeout);

          // 原子的キャッシュ更新処理（ファイルキャッシュ用）
          if (wroteAny && tmpPath && cachePath) {
            try {
              await fs.promises.rename(tmpPath, cachePath).catch(async (e) => {
                // 一時ファイルをキャッシュファイルにリネーム
                logger.warn("[cache rename error async]", e); // リネーム失敗は警告ログを出力
                // リネーム失敗時は一時ファイルを削除
                try {
                  await fs.promises.unlink(tmpPath).catch(() => {}); // 存在しない場合は無視
                } catch (_) {}
              });
            } catch (e) {
              logger.warn("[cache rename outer error]", e); // リネーム失敗は警告ログを出力
            }
          } else if (tmpPath) {
            // データが書き込まれていない場合は一時ファイルを削除
            try {
              await fs.promises.unlink(tmpPath).catch(() => {}); // 存在しない場合は無視
            } catch (_) {}
          }

          // メモリキャッシュに保存（ファイルキャッシュの有無に関係なく実行）
          try {
            const folderPath = path.dirname(fullPath);
            let cacheData = null;
            if (cachePath && fs.existsSync(cachePath)) {
              cacheData = await fs.promises.readFile(cachePath).catch(() => null);
            } else if (memoryCacheBuffer.length > 0 && memoryCacheBufferSize > 0) {
              cacheData = Buffer.concat(memoryCacheBuffer, memoryCacheBufferSize);
            }

            if (cacheData) {
              memoryCache.set(folderPath, conversionCacheKey, cacheData);
            }
          } catch (memCacheErr) {
            // メモリキャッシュ保存エラーは無視（ログのみ）
            logger.warn(`[メモリキャッシュ保存エラー] ${displayPath}: ${memCacheErr.message}`);
          }

          // logger.info(
          //   `[変換完了(Sharp)] ${displayPath} (サイズ: ${responseSize.toLocaleString()} bytes)`
          // ); // Sharp変換完了ログを出力
          statsRecorder.record(responseSize);
          const originalSizeForLog = originalSize || 0;
          logger.info(
            `[通信量] ${displayPath} - 送信: ${(responseSize / 1024).toFixed(1)} KB (元: ${(originalSizeForLog / 1024).toFixed(1)} KB, 圧縮率: ${originalSizeForLog > 0 ? ((1 - responseSize / originalSizeForLog) * 100).toFixed(1) : 0}%, 変換後)`
          );
          res.end(); // レスポンスを終了
          return resolve(); // 呼び出し元に完了を伝播
        });
      } else {
        /**
         * キャッシュなしの場合の処理
         * 直接レスポンスにストリーミング（メモリキャッシュ用バッファも蓄積）
         */
        // メモリキャッシュ用のバッファ（すべての画像を対象）
        const memoryCacheBufferNoCache = [];
        let memoryCacheBufferSizeNoCache = 0;

        pass.on("data", (chunk) => {
          if (!wroteHeader) {
            // 最初のチャンク受信時にHTTPヘッダー送信（チャンク転送）
            res.writeHead(200, {
              // レスポンスヘッダーを設定
              "Content-Type": "image/webp", // WebP画像のMIMEタイプ
              Connection: "Keep-Alive", // Keep-Alive接続
              "Keep-Alive": "timeout=600", // Keep-Aliveタイムアウト
            });
            wroteHeader = true; // ヘッダー送信フラグを設定
          }
          responseSize += chunk.length; // レスポンスサイズを累計

          // メモリキャッシュ用バッファに蓄積（最大10MBまで）
          if (memoryCacheBufferSizeNoCache < 10 * 1024 * 1024) {
            memoryCacheBufferNoCache.push(chunk);
            memoryCacheBufferSizeNoCache += chunk.length;
          }
        });

        pipeline(pass, res).catch((e) => {
          // Premature closeエラーは頻発するため、ログレベルを調整
          if (e.message && e.message.includes("Premature close")) {
            logger.info(`[response pipeline] ${e.message}`);
          } else {
            logger.error(`[response pipeline error] ${e.message}`);
          }
          // レスポンスエラー時は適切に終了
        }); // レスポンス送信

        // ストリーム終了時の処理
        pass.on("end", async () => {
          // Sharp変換タイムアウトをクリア
          clearTimeout(sharpTimeout);

          // メモリキャッシュに保存（ファイルキャッシュなしでも実行）
          try {
            const folderPath = path.dirname(fullPath);
            if (memoryCacheBufferNoCache.length > 0 && memoryCacheBufferSizeNoCache > 0) {
              const cacheData = Buffer.concat(memoryCacheBufferNoCache, memoryCacheBufferSizeNoCache);
              memoryCache.set(folderPath, conversionCacheKey, cacheData);
            }
          } catch (memCacheErr) {
            // メモリキャッシュ保存エラーは無視（ログのみ）
            logger.warn(`[メモリキャッシュ保存エラー] ${displayPath}: ${memCacheErr.message}`);
          }

          // logger.info(
          //   `[変換完了(Sharp)] ${fullPath} (サイズ: ${responseSize.toLocaleString()} bytes)`
          // ); // Sharp変換完了ログを出力
          statsRecorder.record(responseSize);
          res.end(); // レスポンスを終了
          return resolve(); // 呼び出し元に完了を伝播
        });

        // レスポンス終了時の処理（Premature closeエラー対策）
        res.on("close", () => {
          if (!res.headersSent || res.writableEnded) {
            // レスポンスが正常に終了した場合は何もしない
            return;
          }
          // Premature closeの場合は強制的にresolveを呼ぶ
          logger.warn(
            `[Premature close検出(キャッシュなし)] ${displayPath} - 強制完了`
          );
          return resolve();
        });
      }
    } catch (e) {
      /**
       * Sharp初期化エラー時のフォールバック処理
       * Sharpライブラリの初期化やパイプライン構築で例外が発生した場合の処理
       */
      logger.warn("[sharp init error]", e); // 警告ログを出力

      // 一時ファイルの掃除（あれば）
      if (tmpPath) {
        try {
          fs.promises.unlink(tmpPath).catch(() => {}); // 存在しない場合は無視
        } catch (e) {}
      }

      // ImageMagickによるフォールバック処理（共通ヘルパーを使用）
      (async () => {
        const imageMode = getImageMode();
        const isFast = imageMode === 1;
        const { magick } = await spawnImageMagick({
          fullPath,
          Photo_Size,
          quality,
          isFast,
          useAdvancedOptions: false, // 初期化エラー時はシンプルなオプションを使用
        });

        // ImageMagickプロセスのエラーハンドリング
        magick.on("error", (err) => {
          logger.error(`[ImageMagick変換失敗] ${displayPath}: ${err}`); // エラーログを出力
          if (!res.headersSent) res.writeHead(415); // サポートされていないメディアタイプ
          res.end("Unsupported image format (sharp+magick error)"); // エラーメッセージを返す
          return reject(err); // 呼び出し元にエラーを伝播
        });

      // HTTPヘッダー設定
      if (!res.headersSent) res.setHeader("Content-Type", "image/webp"); // ヘッダー送信

      if (tmpPath) {
        // キャッシュファイルへの書き込み処理
        try {
          // 親ディレクトリの存在確認と作成
          const tmpDir = path.dirname(tmpPath);
          if (!fs.existsSync(tmpDir)) {
            fs.mkdirSync(tmpDir, { recursive: true });
          }

          const writeStream = fs.createWriteStream(tmpPath); // 一時ファイルに書き込み

          const { a: cacheSide, b: resSide } = teeReadable(magick.stdout);
            pipeline(cacheSide, writeStream).catch((e) => {
              if (!handlePrematureClose(e, magick, displayPath, "magick->tmp pipeline")) {
                logger.error(`[magick->tmp pipeline error] ${e.message}`);
              }
              // キャッシュ書き込み失敗時はレスポンス継続
            }); // キャッシュ書き込み
          resSide.pipe(res, { end: false }); // レスポンスは手動で終了

          // 書き込み完了時の原子的リネーム処理
          writeStream.on("finish", async () => {
            try {
              await fs.promises.rename(tmpPath, cachePath).catch((e) => {
                logger.warn(
                  `[初期化エラー時キャッシュリネーム失敗] ${e.message}`
                );
              }); // リネーム失敗は警告ログ出力
            } catch (e) {
              logger.warn(
                `[初期化エラー時キャッシュリネーム例外] ${e.message}`
              );
            }
          });

          // 書き込みストリームエラー処理
          writeStream.on("error", (e) => {
            logger.warn(
              `[初期化エラー時キャッシュ書き込みエラー] ${e.message}`
            );
          });
        } catch (writeError) {
          logger.warn(
            `[初期化エラー時キャッシュディレクトリ作成失敗] ${writeError.message}`
          );
        }
      } else {
        // キャッシュなしの場合は直接レスポンスにストリーミング
        pipeline(magick.stdout, res).catch((e) => {
          if (!handlePrematureClose(e, magick, displayPath, "magick->res pipeline")) {
            logger.error(`[magick->res pipeline error] ${e.message}`);
          }
          // レスポンスエラー時は適切に終了
        }); // レスポンスはパイプラインで自動終了
      }

      // 変換完了時の処理
      let initErrorResponseSize = 0; // Sharp初期化エラー時のレスポンスサイズ
      magick.stdout.on("data", (chunk) => {
        initErrorResponseSize += chunk.length; // レスポンスサイズを累計
      });
      magick.stdout.on("end", () => {
        logger.info(
          `[変換完了(ImageMagick)] ${displayPath} (サイズ: ${initErrorResponseSize.toLocaleString()} bytes)`
        ); // ImageMagick変換完了ログを出力
        statsRecorder.record(initErrorResponseSize);
        res.end(); // レスポンス終了
        return resolve(); // 成功
      });

      // レスポンス終了時の処理（Premature closeエラー対策）
      res.on("close", () => {
        if (!res.headersSent || res.writableEnded) {
          // レスポンスが正常に終了した場合は何もしない
          return;
        }
        // Premature closeの場合は強制的にresolveを呼ぶ
        logger.warn(
          `[Premature close検出(初期化エラー)] ${displayPath} - 強制完了`
        );
        handlePrematureClose(new Error("Premature close"), magick, displayPath, "response close");
        return resolve();
      });
      })().catch((err) => {
        logger.error(`[ImageMagick起動エラー(初期化エラー)] ${displayPath}: ${err.message}`);
        if (!res.headersSent) res.writeHead(415);
        res.end("Unsupported image format (sharp+magick error)");
        return reject(err);
      });
    }
  });
}

/**
 * HEIC画像専用ImageMagick変換関数
 * HEIC画像を一発でImageMagickにルーティングしてWebP変換
 *
 * @param {Object} params - 変換パラメータ
 * @param {string} params.fullPath - 変換対象HEIC画像のフルパス
 * @param {string} params.displayPath - 表示用パス（ログ出力用）
 * @param {string|null} params.cachePath - キャッシュファイルパス（null=キャッシュなし）
 * @param {number} params.quality - WebP変換品質（10-100）
 * @param {number|null} params.Photo_Size - リサイズサイズ（null=リサイズなし）
 * @param {Object} params.res - HTTPレスポンスオブジェクト
 * @param {string} params.clientIP - クライアントIP（ログ用）
 *
 * @returns {Promise<void>} 変換完了時にresolve
 */
async function convertHeicWithImageMagick({
  fullPath,
  displayPath,
  cachePath,
  quality,
  Photo_Size,
  res,
  clientIP,
  originalSize,
}) {
  return new Promise(async (resolve, reject) => {
    const statsRecorder = createStatsRecorder(originalSize);
    // 画像処理モードを取得（Sharpと同じ設定を使用）
    const imageMode = getImageMode();
    const isFast = imageMode === 1; // 高速処理モードかどうかを判定

    /**
     * 原子的キャッシュ更新のための一時ファイルパス生成
     * キャッシュファイルの書き込み中に他のプロセスが読み込むことを防ぐ
     */
    const tmpPath = cachePath
      ? cachePath + `.tmp-${crypto.randomBytes(6).toString("hex")}`
      : null;

    // Sharpと同じWebP設定を取得
    const effortVal = isFast ? getWebpEffortFast() : getWebpEffort();
    const presetVal = getWebpPreset();
    const reductionEffortVal = getWebpReductionEffort();

    // メモリ使用量の監視（Sharpと同じ診断情報）
    const memUsage = process.memoryUsage();
    const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);

    // HEIC変換開始の詳細ログ
    logger.info(
      `[HEIC変換開始] ${displayPath} → ${
        cachePath ?? "(no cache)"
      } (q=${quality}, preset=${presetVal}, reductionEffort=${reductionEffortVal}, effort=${effortVal}, mode=${imageMode}) [メモリ: ${memUsageMB}MB]`
    );

    /**
     * ImageMagickプロセスの起動（共通ヘルパーを使用）
     * - resize: Photo_Sizeが指定されている場合のみリサイズ（共通ヘルパーで処理）
     * - quality: WebP品質設定（共通ヘルパーで処理）
     * - webp:-: 標準出力にWebP形式で出力
     * - 高度なWebPオプションを使用（HEIC処理では詳細設定を有効化）
     */
    const { magick, resizeOpt } = await spawnImageMagick({
      fullPath,
      Photo_Size,
      quality,
      isFast,
      useAdvancedOptions: true, // HEIC処理では高度なWebPオプションを使用
    });

    // ImageMagickプロセス開始のログ（デバッグ用）
    const webpOptions = buildWebpOptions(quality, isFast);
    logger.info(
      `[HEIC ImageMagick起動] コマンド: ${MAGICK_CMD} ${[
        fullPath,
        ...resizeOpt,
        ...webpOptions,
        "webp:-",
      ].join(" ")}`
    );

    // ImageMagickプロセスのエラーハンドリング（共通ヘルパーを使用）
    setupImageMagickErrorHandling({
      magick,
      fullPath,
      displayPath,
      res,
      originalSize,
      statsRecorder,
      resolve,
      reject,
    });

    // HTTPヘッダー設定（まだ送信されていない場合）
    if (!res.headersSent) {
      res.setHeader("Content-Type", "image/webp"); // WebP画像のMIMEタイプ
    }

    if (tmpPath) {
      // キャッシュファイルへの書き込み処理（権限チェック付き）
      try {
        // 親ディレクトリの存在確認と作成
        const tmpDir = path.dirname(tmpPath);
        if (!fs.existsSync(tmpDir)) {
          fs.mkdirSync(tmpDir, { recursive: true });
        }

        const writeStream = fs.createWriteStream(tmpPath); // 一時ファイルへの書き込みストリーム

            const { a: cacheSide, b: resSide } = teeReadable(magick.stdout);
            pipeline(cacheSide, writeStream).catch((e) => {
              if (!handlePrematureClose(e, magick, displayPath, "HEIC magick->tmp pipeline")) {
                logger.error(`[HEIC magick->tmp pipeline error] ${e.message}`);
              }
              // キャッシュ書き込み失敗時はキャッシュなしで続行
            });
        resSide.pipe(res, { end: false }); // レスポンスは手動で終了

        // ImageMagickの標準出力エラーハンドリング
        magick.stdout.on("error", (err) => {
          logger.error(`[HEIC magick->res pipeline error] ${err.message}`);
          logger.info(
            `[HEIC ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
          );
          // HEIC専用の元画像送信（Content-Type: image/heic）
          if (!res.headersSent) {
            res.setHeader("Content-Type", "image/heic");
          }
          const fileStream = fs.createReadStream(fullPath);
          fileStream.pipe(res);
          fileStream.on("error", (streamErr) => {
            logger.error(
              `[HEIC元画像送信失敗] ${displayPath}: ${streamErr.message}`
            );
            if (!res.headersSent) res.writeHead(500);
            res.end("Failed to read original HEIC image");
            return reject(streamErr);
          });
          fileStream.on("end", () => {
            // logger.info(`[HEIC変換完了(元画像)] ${displayPath}`);
            statsRecorder.record(originalSize);
            logger.info(
              `[通信量] ${displayPath} - 送信: ${(originalSize / 1024).toFixed(1)} KB (HEIC元画像)`
            );
            res.end();
            return resolve();
          });
        });

        // 書き込み完了時に原子的にリネーム
        writeStream.on("finish", () => {
          try {
            fs.renameSync(tmpPath, cachePath); // 原子的にリネーム
          } catch (e) {
            // リネーム失敗は無視（競合状態の可能性）
            logger.warn(`[HEICキャッシュリネーム失敗] ${e.message}`);
          }
        });

        // 書き込みストリームエラー処理
        writeStream.on("error", (e) => {
          logger.warn(`[HEICキャッシュ書き込みエラー] ${e.message}`);
          // キャッシュ失敗時はレスポンス継続（エラーを無視）
          // レスポンスは継続されるため、処理は正常に完了する
        });

        // レスポンス終了時の処理（Premature closeエラー対策）
        res.on("close", () => {
          if (!res.headersSent || res.writableEnded) {
            // レスポンスが正常に終了した場合は何もしない
            return;
          }
          // Premature closeの場合は強制的にresolveを呼ぶ
          logger.warn(`[HEIC Premature close検出] ${displayPath} - 強制完了`);
          handlePrematureClose(new Error("Premature close"), magick, displayPath, "HEIC response close");
          return resolve();
        });
      } catch (writeError) {
        logger.warn(
          `[HEICキャッシュディレクトリ作成失敗] ${writeError.message}`
        );
        // キャッシュなしでレスポンス継続
        pipeline(magick.stdout, res).catch((err) => {
          if (!handlePrematureClose(err, magick, displayPath, "HEIC magick->res pipeline")) {
            logger.error(`[HEIC magick->res pipeline error] ${err.message}`);
            logger.info(
              `[HEIC ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
            );
            // HEIC専用の元画像送信（Content-Type: image/heic）
            if (!res.headersSent) {
              res.setHeader("Content-Type", "image/heic");
            }
            const fileStream = fs.createReadStream(fullPath);
            fileStream.pipe(res);
            fileStream.on("error", (streamErr) => {
              logger.error(
                `[HEIC元画像送信失敗] ${displayPath}: ${streamErr.message}`
              );
              if (!res.headersSent) res.writeHead(500);
              res.end("Failed to read original HEIC image");
              return reject(streamErr);
            });
            fileStream.on("end", () => {
              // logger.info(`[HEIC変換完了(元画像)] ${displayPath}`);
              statsRecorder.record(originalSize);
              res.end();
              return resolve();
            });
          }
        });
      }
    } else {
      // キャッシュなしの場合は直接レスポンスにストリーミング
      pipeline(magick.stdout, res).catch((e) => {
        if (!handlePrematureClose(e, magick, displayPath, "HEIC magick->res pipeline")) {
          logger.error(`[HEIC magick->res pipeline error] ${e.message}`);
          logger.info(
            `[HEIC ImageMagickパイプラインエラー→元画像送信] ${displayPath}`
          );
          // HEIC専用の元画像送信（Content-Type: image/heic）
          if (!res.headersSent) {
            res.setHeader("Content-Type", "image/heic");
          }
          const fileStream = fs.createReadStream(fullPath);
          fileStream.pipe(res);
          fileStream.on("error", (streamErr) => {
            logger.error(
              `[HEIC元画像送信失敗] ${displayPath}: ${streamErr.message}`
            );
            if (!res.headersSent) res.writeHead(500);
            res.end("Failed to read original HEIC image");
            return reject(streamErr);
          });
          fileStream.on("end", () => {
            // logger.info(`[HEIC変換完了(元画像)] ${displayPath}`);
            statsRecorder.record(originalSize);
            logger.info(
              `[通信量] ${displayPath} - 送信: ${(originalSize / 1024).toFixed(1)} KB (HEIC元画像)`
            );
            res.end();
            return resolve();
          });
        }
      }); // レスポンスはパイプラインで自動終了
    }

    // 変換完了時の処理
    let heicResponseSize = 0; // HEIC ImageMagickレスポンスサイズ
    let chunkCount = 0; // チャンク数をカウント
    magick.stdout.on("data", (chunk) => {
      heicResponseSize += chunk.length; // レスポンスサイズを累計
      chunkCount++;
    });
    magick.stdout.on("end", () => {
      // 変換完了の詳細ログ
      const compressionRatio =
        heicResponseSize > 0
          ? Math.round(
              (1 -
                heicResponseSize /
                  (Photo_Size ? Photo_Size * Photo_Size * 3 : 1000000)) *
                100
            )
          : 0;
      logger.info(
        `[HEIC変換完了(ImageMagick)] ${displayPath} (サイズ: ${heicResponseSize.toLocaleString()} bytes, チャンク数: ${chunkCount}, 圧縮率: ${compressionRatio}%, 設定: q=${quality}, effort=${effortVal}, preset=${presetVal})`
      );
      statsRecorder.record(heicResponseSize);
      res.end(); // レスポンスを終了
      return resolve(); // 呼び出し元に完了を伝播
    });

    // Premature closeエラー対策
    res.on("close", () => {
      if (!res.headersSent || res.writableEnded) {
        // レスポンスが正常に終了した場合は何もしない
        return;
      }
      // Premature closeの場合は強制的にresolveを呼ぶ
      logger.warn(`[HEIC Premature close検出] ${displayPath} - 強制完了`);
      handlePrematureClose(new Error("Premature close"), magick, displayPath, "HEIC response close");
      return resolve();
    });
  });
}

let inFlightMonitorInterval = null;

/**
 * in-flight の滞留をログするだけ。キー削除は変換完了の finally に任せる。
 * 旧実装は 30 秒で Map から消しており、待機側が二重変換を始めていた。
 */
function startInFlightMonitoring() {
  inFlightMonitorInterval = setInterval(() => {
    const now = Date.now();
    const staleMs = 30000;

    for (const [, info] of inFlightConversions.entries()) {
      if (now - info.startTime > staleMs) {
        logger.warn(
          `[in-flight滞留] 変換が ${staleMs}ms を超えています: ${info.displayPath}`
        );
      }
    }

    if (inFlightConversions.size > 0) {
      logger.info(
        `[in-flight状況] 進行中の変換: ${
          inFlightConversions.size
        }/${getMaxConcurrency()}`
      );
    }
  }, 10000);
  if (inFlightMonitorInterval && typeof inFlightMonitorInterval.unref === "function") {
    inFlightMonitorInterval.unref();
  }
}

function stopInFlightMonitoring() {
  if (inFlightMonitorInterval) {
    clearInterval(inFlightMonitorInterval);
    inFlightMonitorInterval = null;
  }
}

// in-flight監視を開始
startInFlightMonitoring();

/**
 * 転送完了時に一度だけ統計へ記録するヘルパー。
 * @param {number} originalBytes 元画像サイズ
 */
function createStatsRecorder(originalBytes) {
  if (!getImageConversionEnabled()) {
    return { record: () => {} };
  }
  const normalizedOriginal = Number(originalBytes);
  if (!Number.isFinite(normalizedOriginal) || normalizedOriginal <= 0) {
    return { record: () => {} };
  }
  let recorded = false;
  return {
    record(optimizedBytes) {
      if (recorded) return;
      recorded = true;
      const normalizedOptimized = Number(optimizedBytes);
      recordImageTransfer({
        originalBytes: normalizedOriginal,
        optimizedBytes:
          Number.isFinite(normalizedOptimized) && normalizedOptimized >= 0
            ? normalizedOptimized
            : normalizedOriginal,
        cacheHit: false,
      });
    },
  };
}

module.exports = {
  convertAndRespond,
  convertAndRespondWithLimit,
  convertHeicWithImageMagick,
  reinitializeConcurrency,
  stopInFlightMonitoring,
  buildConversionCacheKey,
  buildConversionCacheKeyFromSettings,
  getSharpTimeoutMs,
  runWithConversionLimit,
  teeReadable,
};
