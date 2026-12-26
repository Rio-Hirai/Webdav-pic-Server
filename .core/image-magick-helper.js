// === ImageMagick処理共通ヘルパーモジュール ===
// ImageMagick処理の重複コードを削減するための共通関数群

const path = require("path");
const { spawn } = require("child_process");
const {
  getMagickCommand,
  getWebpEffort,
  getWebpEffortFast,
  getWebpPreset,
  getWebpReductionEffort,
} = require("./config");

/**
 * Content-Typeをファイル拡張子から取得
 * @param {string} filePath - ファイルパス
 * @returns {string} Content-Type
 */
function getContentTypeFromPath(filePath) {
  const fileExt = path.extname(filePath).toLowerCase();
  const contentTypes = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".tiff": "image/tiff",
    ".tif": "image/tiff",
    ".heic": "image/heic",
    ".heif": "image/heic",
  };
  return contentTypes[fileExt] || "application/octet-stream";
}

/**
 * ImageMagickリサイズオプションを生成
 * @param {number|null} Photo_Size - リサイズサイズ
 * @param {boolean} isFast - 高速処理モードかどうか
 * @param {string} fullPath - ファイルパス（メタデータ取得用、オプション）
 * @param {AbortSignal} signal - リクエスト切断時のキャンセル（オプション）
 * @returns {Promise<string[]>} リサイズオプション配列
 */
async function buildResizeOptions(Photo_Size, isFast, fullPath = null, signal) {
  if (!Photo_Size) return [];

  if (isFast) {
    // 高速処理モード: 幅を基準に単純リサイズ
    return ["-resize", `${Photo_Size}x`];
  } else {
    // バランス/高圧縮モード: 縦横を比較して短辺に合わせる
    if (!fullPath) {
      // メタデータ取得ができない場合は幅基準
      return ["-resize", `${Photo_Size}x`];
    }

    try {
      const identifyCmd = spawn(getMagickCommand(), [
        "identify",
        "-format",
        "%wx%h",
        fullPath,
      ], { signal });
      let identifyOutput = "";

      identifyCmd.stdout.on("data", (chunk) => {
        identifyOutput += chunk.toString();
      });
      identifyCmd.stderr?.resume();

      return new Promise((resolve) => {
        identifyCmd.on("close", (code) => {
          if (code === 0) {
            const [width, height] = identifyOutput
              .trim()
              .split("x")
              .map(Number);
            if (width < height) {
              resolve(["-resize", `${Photo_Size}x`]);
            } else {
              resolve(["-resize", `x${Photo_Size}`]);
            }
          } else {
            // メタデータ取得失敗時は幅基準
            resolve(["-resize", `${Photo_Size}x`]);
          }
        });
        identifyCmd.on("error", () => {
          // キャンセル時は子プロセスの close を待つ。
          if (!signal?.aborted) resolve(["-resize", `${Photo_Size}x`]);
        });
      });
    } catch (e) {
      // 例外時は幅基準
      return ["-resize", `${Photo_Size}x`];
    }
  }
}

/**
 * ImageMagick WebPオプションを生成
 * @param {number} quality - WebP品質
 * @param {boolean} isFast - 高速処理モードかどうか
 * @param {object} [conversionSettings] - 受付時のWebP設定
 * @returns {string[]} WebPオプション配列
 */
function buildWebpOptions(quality, isFast, {
  webpEffort = isFast ? getWebpEffortFast() : getWebpEffort(),
  webpPreset = getWebpPreset(),
  webpReductionEffort = getWebpReductionEffort(),
} = {}) {
  const options = [
    "-quality",
    `${quality}`,
    "-define",
    `webp:effort=${webpEffort}`,
    "-define",
    `webp:preset=${webpPreset}`,
    "-define",
    `webp:reduction-effort=${webpReductionEffort}`,
    "-define",
    "webp:near-lossless=false",
  ];

  if (!isFast) {
    // バランス/高圧縮モードではスマートサブサンプリングを有効
    options.push("-define", "webp:smart-subsample=true");
  }

  return options;
}

/**
 * ImageMagickプロセスを起動
 * @param {Object} params - パラメータ
 * @param {string} params.fullPath - 入力画像パス
 * @param {number|null} params.Photo_Size - リサイズサイズ
 * @param {number} params.quality - WebP品質
 * @param {boolean} params.isFast - 高速処理モードかどうか
 * @param {object} [params.conversionSettings] - 受付時のWebP設定
 * @param {boolean} params.useAdvancedOptions - 高度なWebPオプションを使用するか
 * @param {AbortSignal} params.signal - リクエスト切断時のキャンセル（オプション）
 * @returns {Promise<Object>} プロセスと終了結果を待つ Promise
 */
async function spawnImageMagick({
  fullPath,
  Photo_Size,
  quality,
  isFast,
  conversionSettings,
  useAdvancedOptions = false,
  signal,
}) {
  signal?.throwIfAborted();
  const resizeOpt = await buildResizeOptions(Photo_Size, isFast, fullPath, signal);
  signal?.throwIfAborted();

  let magickArgs = [fullPath, ...resizeOpt];

  if (useAdvancedOptions) {
    // HEIC処理など、高度なWebPオプションを使用
    const webpOptions = buildWebpOptions(quality, isFast, conversionSettings);
    magickArgs = [...magickArgs, ...webpOptions, "webp:-"];
  } else {
    // シンプルなフォールバック処理
    magickArgs = [...magickArgs, "-quality", `${quality}`, "webp:-"];
  }

  const command = getMagickCommand();
  const magick = signal
    ? spawn(command, magickArgs, { signal })
    : spawn(command, magickArgs);

  // spawn 自体の失敗も呼び出し元が stdout を読み始める前に捕捉する。
  const processClose = new Promise((resolve) => {
    let processError;
    magick.on("error", (error) => {
      processError ??= error;
      magick.stdout.destroy();
    });
    magick.once("close", (code, exitSignal) => {
      if (!processError && (code !== 0 || exitSignal)) {
        processError = new Error(`ImageMagick exited with ${exitSignal ?? code}`);
      }
      resolve(processError);
    });
  });
  magick.stderr?.resume();

  return { magick, processClose };
}

module.exports = {
  getContentTypeFromPath,
  buildResizeOptions,
  buildWebpOptions,
  spawnImageMagick,
};
