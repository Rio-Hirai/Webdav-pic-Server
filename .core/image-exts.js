/**
 * 画像変換対象かつプレビュー列挙対象の拡張子。
 *
 * 呼び出し元: `.core/webdav.js` の GET 変換判定、`.core/review.js` の browse 列挙。
 * プレビューに出す拡張子 = WebDAV GET で convertAndRespond する拡張子、を一箇所に保つ。
 * gif はアニメーションを静止画化してしまうため含めない。
 */

const IMAGE_EXTS = Object.freeze([
  ".jpg",
  ".jpeg",
  ".png",
  ".tiff",
  ".tif",
  ".bmp",
  ".avif",
  ".heic",
  ".heif",
  ".webp",
]);

const IMAGE_EXT_SET = new Set(IMAGE_EXTS);

/**
 * @param {string} ext path.extname の戻り（ドット付き）
 * @returns {boolean}
 */
function isConvertibleImageExt(ext) {
  return IMAGE_EXT_SET.has(String(ext || "").toLowerCase());
}

module.exports = {
  IMAGE_EXTS,
  IMAGE_EXT_SET,
  isConvertibleImageExt,
};
