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
const { finished, pipeline: pipelineAsync } = require("stream/promises");
const sharp = require("sharp");
const pLimit = require("./p-limit-compat");
const {
  logger, // ロガー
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
const { getContentTypeFromPath, spawnImageMagick } = require("./image-magick-helper");

// メモリキャッシュモジュール
const { memoryCache } = require("./memory-cache");

const PassThrough = stream.PassThrough; // パススルー

/**
 * 並列処理制限とin-flight管理
 * 大量の画像変換リクエストに対する適切な並列制御を提供
 */
const MAX_RESPONSE_CACHE_BYTES = 10 * 1024 * 1024;
const inFlightConversions = new Map(); // in-flight変換の管理（重複変換防止）

// libuv のプールは Node.js 起動時に決まる。Sharp の画像間並列数の上限でもある。
const configuredLibuvThreads = Number(process.env.UV_THREADPOOL_SIZE);
const libuvThreads = Number.isInteger(configuredLibuvThreads) && configuredLibuvThreads > 0
  ? configuredLibuvThreads : 4;
const conversionLimit = pLimit(getMaxConcurrency(), {
  // 事前変換だけで共有枠や libuv のプールを使い切らないようにする。
  getBackgroundConcurrency: (total) => Math.max(1, Math.min(total, libuvThreads) - 1),
});

// 並列数を再初期化する関数（設定変更時に呼び出し）
function reinitializeConcurrency() {
  const newConcurrency = getMaxConcurrency();
  conversionLimit.concurrency = newConcurrency;
  logger.info(`[並列制御再初期化] 最大並列数: ${newConcurrency}`);
}

/**
 * キャッシュキー付きの事前変換は、HTTP と同じ枠を低い優先度で使う。
 */
function runWithConversionLimit(fn, cacheKey, displayPath) {
  if (cacheKey === undefined) return conversionLimit(fn);
  if (inFlightConversions.has(cacheKey)) return;
  return trackConversion(cacheKey, displayPath, fn, true);
}

async function trackConversion(cacheKey, displayPath, work, background = false) {
  let settle;
  const promise = new Promise((resolve) => { settle = resolve; });
  const entry = { promise, startTime: Date.now(), displayPath };
  inFlightConversions.set(cacheKey, entry);
  try {
    if (!background) return await conversionLimit(work);
    const scheduled = conversionLimit.background(work);
    entry.promote = scheduled.promote;
    return await scheduled.promise;
  } finally {
    inFlightConversions.delete(cacheKey);
    settle();
  }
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
    // 失敗して破棄された出力は drain を発火しない。残る出力を再開する。
    if (a.destroyed) waitingA = false;
    if (b.destroyed) waitingB = false;
    if (a.destroyed && b.destroyed && !source.destroyed) {
      source.destroy();
    } else {
      tryResume();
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
 * モードや実効 effort など、変換結果に影響する設定をキーに含める。
 * @param {object} parts
 * @returns {string} SHA-256 hex
 */
function buildConversionCacheKey({
  fullPath,
  photoSize,
  quality,
  stat,
  mtimeMs = stat?.mtimeMs,
  size = stat?.size,
  imageMode,
  webpEffort,
  webpPreset,
  webpReductionEffort,
}) {
  const isHeic = isHeicPath(fullPath);
  const keyParts = [
    fullPath,
    photoSize ?? "o",
    quality,
    String(mtimeMs),
    String(size),
    `mode:${imageMode}`,
    `effort:${isHeic ? webpEffort : getSharpWebpEffort({ imageMode, webpEffort })}`,
    `preset:${webpPreset}`,
  ];
  if (isHeic) keyParts.push(`reduce:${webpReductionEffort}`);
  // MOVE can replace an image with a different file of the same size and mtime.
  if (stat) keyParts.push(`ctime:${stat.ctimeMs}`, `dev:${stat.dev}`, `ino:${stat.ino}`);
  // 旧 ImageMagick フォールバックのキャッシュには失敗時の部分出力が残り得る。
  keyParts.push(isHeic ? "heic:2" : "conversion:3");
  return crypto.createHash("sha256").update(keyParts.join("|"), "utf8").digest("hex");
}

function isHeicPath(fullPath) {
  const ext = path.extname(fullPath).toLowerCase();
  return ext === ".heic" || ext === ".heif";
}

/**
 * キーの生成と実際の変換で共有する設定を読む。テンプレート指定時はそのモードを使う。
 * モード 1 は WEBP_EFFORT_FAST、それ以外は WEBP_EFFORT を読み取る。
 */
function readConversionSettings(imageMode = getImageMode()) {
  return {
    imageMode,
    webpEffort: imageMode === 1 ? getWebpEffortFast() : getWebpEffort(),
    webpPreset: getWebpPreset(),
    webpReductionEffort: getWebpReductionEffort(),
    limitInputPixels: getSharpPixelLimit(),
  };
}

function buildConversionCacheKeyFromSettings(parts) {
  return buildConversionCacheKey({ ...parts, ...readConversionSettings() });
}

function getSharpWebpEffort({ imageMode, webpEffort }) {
  return imageMode === 3 ? 6 : webpEffort;
}

// HTTP と事前変換で Sharp の設定手順を共有する。寸法の読み取りがある場合だけ Promise を返す。
function configureSharpTransformer(transformer, photoSize, quality, settings) {
  const isFast = settings.imageMode === 1;
  transformer.webp({
    quality,
    effort: getSharpWebpEffort(settings),
    preset: settings.webpPreset,
    nearLossless: false,
    smartSubsample: !isFast,
    smartDeblock: settings.imageMode === 3,
  });
  if (!isFast) transformer.rotate();
  if (!photoSize) return;
  if (isFast) {
    transformer.resize({ width: photoSize, withoutEnlargement: true });
    return;
  }

  return transformer.metadata().then((metadata) => {
    const { width, height } = metadata.autoOrient ?? metadata;
    if (width != null && height != null) {
      const dimension = width < height ? "width" : "height";
      transformer.resize({ [dimension]: photoSize, withoutEnlargement: true });
    }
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

async function serveWaiterFromCache(params) {
  const { res, cachePath, fullPath, conversionCacheKey } = params;
  if (!isResWritable(res)) return true;
  if (params.serveCached) return params.serveCached();

  const data = conversionCacheKey && memoryCache.get(path.dirname(fullPath), conversionCacheKey);
  if (data) {
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Content-Length", data.length);
    res.end(data);
    return true;
  }
  if (!cachePath) return false;
  const cached = await fs.promises.open(cachePath, "r").catch(() => null);
  if (!cached) return false;
  if (!isResWritable(res)) {
    await cached.close();
    return true;
  }
  res.setHeader("Content-Type", "image/webp");
  await pipelineAsync(cached.createReadStream(), res);
  return true;
}

/**
 * Waiters recheck the representation after the producer finishes.
 * If it could not be cached, only one waiter retries at a time.
 */
async function convertAndRespondWithLimit(params) {
  const cacheKey = params.conversionCacheKey ||
    (params.fullPath + "-" + params.quality + "-" + params.Photo_Size);

  while (isResWritable(params.res)) {
    const existing = inFlightConversions.get(cacheKey);
    if (!existing) {
      return trackConversion(cacheKey, params.displayPath, async () => {
        if (!isResWritable(params.res)) return;
        // The cache can be filled between the HTTP lookup and acquiring a conversion slot.
        if (params.serveCached && await params.serveCached()) return;
        if (isResWritable(params.res)) return convertAndRespond(params);
      });
    }
    existing.promote?.();
    await waitUntilSettledOrClosed(existing.promise, params.res);
    if (await serveWaiterFromCache(params)) return;
  }
}

/**
 * HEIC/HEIF は直接 ImageMagick へ送り、ほかの画像は Sharp を先に試す。
 */
async function convertAndRespond(params) {
  const { fullPath, displayPath, cachePath, quality, Photo_Size, res, originalSize } = params;
  if (!isResWritable(res)) return;

  const conversionSettings = params.conversionSettings ?? readConversionSettings();
  const conversionCacheKey = params.conversionCacheKey ?? buildConversionCacheKey({
    fullPath,
    photoSize: Photo_Size,
    quality,
    mtimeMs: 0,
    size: originalSize,
    ...conversionSettings,
  });
  const conversion = { ...params, conversionCacheKey, conversionSettings };
  if (isHeicPath(fullPath)) return convertHeicWithImageMagick(conversion);

  const controller = new AbortController();
  const { signal } = controller;
  const stopWatching = watchResponseDisconnect(res, controller);
  const statsRecorder = createStatsRecorder(originalSize);
  let transformer;
  let initialized = false;
  let timeout;
  let sharpError;
  try {
    transformer = sharp(fullPath, { limitInputPixels: conversionSettings.limitInputPixels });
    const resize = configureSharpTransformer(transformer, Photo_Size, quality, conversionSettings);
    if (resize) await resize;
    signal.throwIfAborted();
    initialized = true;
    const timeoutMs = getSharpTimeoutMs(getSharpWebpEffort(conversionSettings));
    timeout = setTimeout(() => {
      controller.abort(new Error(`Sharp conversion timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    transformer.once("end", () => clearTimeout(timeout));

    const responseBytes = await streamConvertedImage({
      source: transformer,
      res,
      controller,
      displayPath,
      cachePath,
      fullPath,
      conversionCacheKey,
    });
    statsRecorder.record(responseBytes);
    const originalBytes = originalSize || 0;
    const savings = originalBytes > 0 ? ((1 - responseBytes / originalBytes) * 100).toFixed(1) : 0;
    logger.info(
      `[通信量] ${displayPath} - 送信: ${(responseBytes / 1024).toFixed(1)} KB (元: ${(originalBytes / 1024).toFixed(1)} KB, 圧縮率: ${savings}%, 変換後)`
    );
    return;
  } catch (error) {
    sharpError = error;
  } finally {
    clearTimeout(timeout);
    stopWatching();
    if (transformer && !transformer.destroyed) transformer.destroy();
  }

  if (!isResWritable(res)) return;
  if (res.headersSent) {
    res.destroy();
    throw sharpError;
  }
  if (initialized && (sharpError.code === "ERR_STREAM_PREMATURE_CLOSE" || sharpError.message === "Premature close")) {
    res.writeHead(410, { "Content-Type": "text/plain; charset=utf-8" });
    await endResponse(res, "Request cancelled due to stream error");
    return;
  }

  logger.warn(`[Sharp失敗→ImageMagick] ${displayPath}: ${sharpError.message}`);
  return convertWithImageMagick(conversion, { sendOriginalOnFailure: initialized });
}

function watchResponseDisconnect(res, controller) {
  const onDisconnect = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once("close", onDisconnect);
  res.once("error", onDisconnect);
  return () => {
    res.removeListener("close", onDisconnect);
    res.removeListener("error", onDisconnect);
  };
}

async function endResponse(res, body) {
  const responseFinished = finished(res, { cleanup: true });
  res.end(body);
  await responseFinished;
}

/**
 * 変換出力を配信し、全出力の書き込みが成功した場合だけキャッシュを公開する。
 * ImageMagick は stdout の終了と別に、子プロセスの正常終了を待つ。
 */
async function streamConvertedImage({
  source,
  processClose,
  res,
  controller,
  displayPath,
  cachePath,
  fullPath,
  conversionCacheKey,
}) {
  const { signal } = controller;
  const output = new PassThrough();
  let responseSource = output;
  let tmpPath;
  let tmpCreated = false;
  let cachePublished = false;
  let writeStream;
  let cacheWrite = false;

  if (cachePath) {
    try {
      tmpPath = cachePath + `.tmp-${crypto.randomBytes(6).toString("hex")}`;
      writeStream = fs.createWriteStream(tmpPath, { flags: "wx" });
      writeStream.once("open", () => { tmpCreated = true; });
    } catch (error) {
      logger.warn(`[キャッシュ書き込み準備失敗] ${displayPath}: ${error.message}`);
    }
  }
  if (writeStream) {
    const { a: cacheSource, b: responseSide } = teeReadable(output);
    responseSource = responseSide;
    cacheWrite = pipelineAsync(cacheSource, writeStream, { signal }).then(
      () => true,
      (error) => {
        if (!signal.aborted) {
          logger.warn(`[キャッシュ書き込み失敗] ${displayPath}: ${error.message}`);
        }
        return false;
      }
    );
  }

  let responseBytes = 0;
  const cacheChunks = [];
  // 変換元のエラーで HTTP レスポンスを自動破棄しない。
  // HTTP ヘッダーの送信前なら、上位でフォールバック応答に切り替えられる。
  const responseSink = new stream.Writable({
    write(chunk, encoding, callback) {
      if (!res.headersSent) {
        if (processClose) {
          res.setHeader("Content-Type", "image/webp");
        } else {
          res.writeHead(200, {
            "Content-Type": "image/webp",
            Connection: "Keep-Alive",
            "Keep-Alive": "timeout=600",
          });
        }
      }
      responseBytes += chunk.length;
      if (conversionCacheKey && responseBytes <= MAX_RESPONSE_CACHE_BYTES) {
        cacheChunks.push(chunk);
      }
      res.write(chunk, encoding, callback);
    },
  });
  const abort = (error) => controller.abort(error);
  const responseWritten = pipelineAsync(responseSource, responseSink, { signal }).catch(abort);
  const sourceRead = pipelineAsync(source, output, { signal }).catch(abort);
  const processExited = processClose?.then((error) => {
    if (error) abort(error);
  });

  try {
    await responseWritten;
    await sourceRead;
    await processExited;
    signal.throwIfAborted();
    if (responseBytes === 0) {
      throw new Error(`${processClose ? "ImageMagick" : "Sharp"} returned empty output`);
    }

    // Sharp の HTTP レスポンスはディスクへの書き込み完了を待たずに完了できる。
    if (!processClose) await endResponse(res);

    const cacheWritten = await cacheWrite;
    signal.throwIfAborted();
    if (cacheWritten && writeStream.bytesWritten === responseBytes) {
      try {
        await fs.promises.rename(tmpPath, cachePath);
        cachePublished = true;
      } catch (error) {
        logger.warn(`[キャッシュリネーム失敗] ${displayPath}: ${error.message}`);
      }
    }

    signal.throwIfAborted();
    if (processClose) await endResponse(res);
    if (conversionCacheKey && responseBytes <= MAX_RESPONSE_CACHE_BYTES) {
      try {
        memoryCache.set(path.dirname(fullPath), conversionCacheKey, Buffer.concat(cacheChunks, responseBytes));
      } catch (error) {
        logger.warn(`[メモリキャッシュ保存エラー] ${displayPath}: ${error.message}`);
      }
    }
    return responseBytes;
  } catch (error) {
    abort(error);
    throw error;
  } finally {
    await Promise.all([sourceRead, cacheWrite, processExited, responseWritten]);
    if (tmpCreated && !cachePublished) {
      await fs.promises.unlink(tmpPath).catch((error) => {
        if (error.code !== "ENOENT") {
          logger.warn(`[一時ファイル削除失敗] ${displayPath}: ${error.message}`);
        }
      });
    }
  }
}

function convertHeicWithImageMagick(params) {
  return convertWithImageMagick(params, { useAdvancedOptions: true, sendOriginalOnFailure: true });
}

async function convertWithImageMagick({
  fullPath,
  displayPath,
  cachePath,
  quality,
  Photo_Size,
  res,
  originalSize,
  conversionCacheKey,
  conversionSettings = readConversionSettings(),
}, { useAdvancedOptions = false, sendOriginalOnFailure }) {
  if (!isResWritable(res)) return;
  const controller = new AbortController();
  const { signal } = controller;
  const stopWatching = watchResponseDisconnect(res, controller);
  const statsRecorder = createStatsRecorder(originalSize);
  let conversionError;
  try {
    if (cachePath) {
      try {
        await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
      } catch (error) {
        logger.warn(`[ImageMagickキャッシュ準備失敗] ${displayPath}: ${error.message}`);
        cachePath = null;
      }
    }
    const { magick, processClose } = await spawnImageMagick({
      fullPath,
      Photo_Size,
      quality,
      isFast: conversionSettings.imageMode === 1,
      conversionSettings,
      useAdvancedOptions,
      signal,
    });
    const responseBytes = await streamConvertedImage({
      source: magick.stdout,
      processClose,
      res,
      controller,
      displayPath,
      cachePath,
      fullPath,
      conversionCacheKey,
    });
    statsRecorder.record(responseBytes);
    logger.info(`[変換完了(ImageMagick)] ${displayPath} (サイズ: ${responseBytes} bytes)`);
    return;
  } catch (error) {
    conversionError = error;
  } finally {
    stopWatching();
  }

  if (!isResWritable(res)) return;
  logger.warn(`[ImageMagick変換失敗] ${displayPath}: ${conversionError.message}`);
  if (res.headersSent) {
    res.destroy();
    throw conversionError;
  }
  if (!sendOriginalOnFailure) {
    res.writeHead(415, { "Content-Type": "text/plain; charset=utf-8" });
    await endResponse(res, "Unsupported image format (sharp+magick error)");
    throw conversionError;
  }

  const original = await fs.promises.open(fullPath, "r");
  try {
    const { size } = await original.stat();
    if (!isResWritable(res)) return;
    if (size === 0) throw new Error("Original image is empty");
    res.setHeader("Content-Type", getContentTypeFromPath(fullPath));
    await pipelineAsync(original.createReadStream(), res);
    statsRecorder.record(size);
  } catch (error) {
    if (error.code === "ERR_STREAM_PREMATURE_CLOSE" && res.destroyed) return;
    throw error;
  } finally {
    await original.close();
  }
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
  readConversionSettings,
  configureSharpTransformer,
  getSharpTimeoutMs,
  runWithConversionLimit,
  teeReadable,
};
