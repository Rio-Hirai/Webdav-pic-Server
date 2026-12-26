// === モジュール読み込み・共通初期化 ===
// Node.js標準モジュール群
const fs = require("fs"); // ファイルシステム操作 - 同期/非同期ファイルI/O、ディレクトリ操作、opendirSync等のストリーミングAPI
const path = require("path"); // パス操作 - クロスプラットフォーム対応のパス解決、正規化、セキュリティチェック用
const http = require("http"); // HTTPサーバー - 低レベルHTTPサーバー実装、Keep-Alive、タイムアウト設定
const crypto = require("crypto"); // 暗号化・ハッシュ生成 - MD5/SHA256等のハッシュ関数、キャッシュキー生成用
const os = require("os"); // OS情報取得 - CPU数、メモリ情報、プラットフォーム判定、並列度最適化用
const stream = require("stream"); // ストリーム処理 - PassThrough、pipeline等のストリーム操作、メモリ効率化
const { promisify } = require("util"); // コールバック→Promise変換 - 非同期処理の統一化、pipelineのPromise化
const { execFile, spawn } = require("child_process"); // 外部プロセス実行 - ImageMagick等の外部コマンド呼び出し、フォールバック処理
const zlib = require("zlib"); // レスポンス圧縮処理 - gzip/deflate圧縮
const { validateRestartSettings } = require("./.core/server-tls");
const { flushStats } = require("./.core/stats");
const { registerServer } = require("./scripts/server-control");
const { createRestartSchedule, trackServer } = require("./scripts/server-lifecycle");

// 外部ライブラリ（Node.jsの標準ライブラリを使用していないもの）
const sharp = require("sharp"); // 高性能画像変換ライブラリ - libvipsベース、WebP/JPEG/PNG変換、メタデータ取得、回転補正
const webdav = require("webdav-server").v2; // WebDAVサーバー実装 - RFC4918準拠のWebDAVプロトコル、PROPFIND/PROPPATCH等
const { LRUCache } = require("lru-cache"); // LRUキャッシュ実装 - メモリ効率的なキャッシュ管理、TTL対応、サイズ制限

// 設定管理モジュール
const config = require("./.core/config");
const {
  logger,
  getRestartConfig,
  loadConfig,
  getCompressionEnabled,
  getCompressionThreshold,
  getCacheMinSize,
  getCacheTTL,
  getMaxConcurrency,
  getSharpMemoryLimit,
  getSharpPixelLimit,
  getRateLimitEnabled,
  getRateLimitRequests,
  getRateLimitWindow,
  getRateLimitQueueSize,
  getMaxActiveRequests,
  getRequestTimeout,
  getDropRequestsWhenOverloaded,
  getAggressiveDropEnabled,
  getAggressiveDropThreshold,
  getAggressiveDropWindow,
  getEmergencyResetEnabled,
  getEmergencyResetThreshold,
  getEmergencyResetWindow
} = config;



/**
 * Sharpライブラリのパフォーマンス最適化設定
 * - concurrency: 並列処理数をCPU数-1に設定（メインスレッドを残す）
 * - cache: メモリキャッシュ200MB、ファイルキャッシュ100個、アイテムキャッシュ200個
 * これらの設定により、大量の画像変換処理時のメモリ効率と処理速度を向上
 *
 * 技術的詳細:
 * - concurrency制限により、CPUコア数に応じた最適な並列度を実現
 * - メモリキャッシュにより、同一画像の再変換時の高速化
 * - ファイルキャッシュにより、ディスクI/Oの最適化
 * - アイテムキャッシュにより、メタデータ取得の高速化
 */
// Sharpの初期設定は動的設定読み込み後に実行（関数定義は後で行う）

/**
 * ストリーム処理ユーティリティ
 * - PassThrough: データをそのまま通過させるストリーム（複数出力先への分岐用）
 * - pipeline: 複数ストリームを安全に接続し、エラーハンドリングを自動化
 *
 * 技術的詳細:
 * - PassThrough: 変換データをキャッシュ書き込みとHTTPレスポンスの両方に分岐
 * - pipeline: ストリーム間のエラー伝播とリソース自動解放を保証
 * - promisify: コールバック形式のpipelineをPromise化してasync/await対応
 */
const PassThrough = stream.PassThrough;
const pipeline = promisify(stream.pipeline);

// キャッシュ管理モジュール
const cache = require("./.core/cache");
const { initializeCacheSystem } = cache;

// 画像変換モジュール
const image = require("./.core/image");
const { convertAndRespond, reinitializeConcurrency } = image;

// WebDAVサーバーモジュール
const webdavServer = require("./.core/webdav");
const { startWebDAV } = webdavServer;

// ========= グローバルエラーハンドラ（安定性向上） =========
// unhandledRejection はログして継続。uncaughtException は状態不定のため終了する。
process.on('unhandledRejection', (reason, promise) => {
  try {
    logger.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
  } catch (_) {
    console.error('[unhandledRejection]', reason);
  }
});

process.on('uncaughtException', (err) => {
  try {
    logger.error('[uncaughtException]', err && err.stack ? err.stack : err);
  } catch (_) {
    console.error('[uncaughtException]', err);
  }
  // 未捕捉例外のあとプロセス状態は保証されない。継続すると変換・キャッシュが黙って壊れうる。
  // 再起動は PM2 等のプロセス管理に任せる。
  process.exit(1);
});

process.on('warning', (warning) => {
  try {
    logger.warn('[process warning]', warning && warning.stack ? warning.stack : warning);
  } catch (_) {
    console.warn('[process warning]', warning);
  }
});

/**
 * システム情報取得関数
 * CPU数とメモリ情報から推奨並列数を算出
 */
function getSystemInfo() {
  const cpuCount = os.cpus().length; // CPU数
  const totalMemory = os.totalmem(); // 総メモリ（バイト）
  const totalMemoryGB = totalMemory / (1024 * 1024 * 1024); // GB換算
  
  // 推奨並列数: CPU数に基づく（最小4、最大CPU数）
  const recommendedConcurrency = Math.max(4, Math.min(cpuCount, 32));
  
  // 推奨メモリ上限: 総メモリの25%（最小256MB、最大8192MB）
  const recommendedMemory = Math.max(256, Math.min(Math.floor(totalMemoryGB * 1024 * 0.25), 8192));
  
  return {
    cpuCount,
    totalMemoryGB: Math.round(totalMemoryGB * 10) / 10,
    recommendedConcurrency,
    recommendedMemory
  };
}

// Sharpの初期設定関数（動的設定関数の定義後に配置）
function configureSharp() {
  try {
    const maxConcurrency = getMaxConcurrency(); // 動的設定から取得
    const memoryLimit = getSharpMemoryLimit(); // 動的設定から取得

    // 動的設定を直接反映（CPU数制限は適用しない）
    sharp.concurrency(maxConcurrency);
    sharp.cache({
      memory: memoryLimit, // メモリキャッシュサイズ（MB）
      files: 150, // ファイルキャッシュ数を増加（メモリ効率向上）
      items: 300, // アイテムキャッシュ数を増加（メモリ効率向上）
    });
    
    // システム情報を取得してログ出力
    const sysInfo = getSystemInfo();
    logger.info(`[システム情報] CPU: ${sysInfo.cpuCount}コア, メモリ: ${sysInfo.totalMemoryGB}GB, 推奨並列数: ${sysInfo.recommendedConcurrency}, 推奨メモリ: ${sysInfo.recommendedMemory}MB`);
    logger.info(`[Sharp設定] concurrency=${maxConcurrency}, memory=${memoryLimit}MB, files=150, items=300`);
  } catch (e) {
    logger.warn("failed to configure sharp performance settings", e);
  }
}

// Sharpの初期設定を実行
configureSharp();

// キャッシュシステムの初期化
const activeCacheDir = initializeCacheSystem();

let webdavListener;
let transitioning = false;
let stopRequested = false;

const restartSchedule = createRestartSchedule({
  onNotice: (time) => logger.info(`[再起動予告] 5分後に自動再起動を実行します (${time} JST)`),
  onRestart: () => transitionServer(true),
});

function configureRestartSchedule() {
  const { RESTART_ENABLED: enabled, RESTART_TIME: time } = webdavListener.restartConfig;
  if (enabled) logger.info(`[再起動機能] 有効 - 予告時刻: ${time} (JST)`);
  else logger.info("[再起動機能] 無効 (RESTART_ENABLED=false または未設定)");
  restartSchedule.configure(enabled, time);
}

async function bindWebdav(prepared) {
  const listening = new Promise((resolve) => startWebDAV(activeCacheDir, resolve, prepared));
  // startWebDAV の同期設定読込み直後に、待受と同じ設定を確定する。
  const restartConfig = prepared?.settings ?? getRestartConfig();
  const server = await listening;
  webdavListener = { port: server.address().port, drain: trackServer(server), restartConfig };
}

async function drainWebdav() {
  if (await webdavListener.drain()) {
    logger.warn("[受付停止] 転送待機期限に達したため、残りの接続を終了しました");
  }
}

async function transitionServer(restart) {
  if (!restart) {
    stopRequested = true;
    restartSchedule.stop();
  }
  if (transitioning) return;
  let prepared;
  if (restart) {
    try {
      prepared = validateRestartSettings();
    } catch (error) {
      logger.warn("[再起動見送り]", error.message);
      return;
    }
  }
  transitioning = true;

  try {
    logger.info(restart ? "[再起動実行] 新規受付を停止し、転送完了を待ちます" : "[受付停止] 転送完了を待ちます");
    await drainWebdav();
    if (!stopRequested) {
      await bindWebdav(prepared);
      if (!stopRequested) {
        configureSharp();
        reinitializeConcurrency();
        configureRestartSchedule();
        return;
      }
      // 再待受の開始中に手動停止が届いた場合は、新しい待受も閉じる。
      await drainWebdav();
    }
    await flushStats();
    process.exit(0);
  } catch (error) {
    logger.error("[停止または再起動失敗]", error.message);
    process.exit(1);
  } finally {
    transitioning = false;
  }
}

/**
 * 設定変更監視
 * config.jsonの変更を検出してSharp設定を再適用
 * 10秒間隔で設定ファイルを監視し、変更を検出した場合に設定を反映
 */
const CONFIG_WATCH_INTERVAL = 10000; // 10秒間隔で設定ファイルを監視
setInterval(() => {
  const result = loadConfig();
  if (result.sharpConfigChanged) {
    logger.info("[設定変更検出] Sharp設定を再適用します");
    configureSharp();
    reinitializeConcurrency();
  }
}, CONFIG_WATCH_INTERVAL).unref();
logger.info(
  `[設定監視開始] config.json を ${CONFIG_WATCH_INTERVAL / 1000}秒間隔で監視中`
);

// 登録はプロセスにつき一度。計画再起動で待受やポートが変わっても制御は同じ登録を使用する。
async function start() {
  await bindWebdav();
  await registerServer({
    getStatus: () => ({
      port: webdavListener.port,
      state: stopRequested ? "stopping" : transitioning ? "restarting" : "listening",
    }),
    onStop: () => transitionServer(false),
  });
  if (!stopRequested) configureRestartSchedule();
}

start().catch((error) => {
  logger.error("[起動失敗]", error.message);
  process.exit(1);
});
