/**
 * ブラウザ向け作品プレビュー（縦スクロール閲覧）用のディレクトリ一覧ロジック。
 *
 * 呼び出し元: `.core/webdav.js` の `/review/api/*` ハンドラのみ。
 * WebDAV 本体のファイル配信・画像変換には関与しない。
 * 画像本体の URL は ROOT 相対の既存 GET 経路（Sharp/WebP 変換）を指す。
 *
 * 想定フォルダ階層（ROOT_PATH 配下）:
 * - カテゴリ → 作品 → 巻 → 連番画像
 * - カテゴリ → 作品 → 連番画像
 * - カテゴリ → シリーズ → 作品 → 連番画像
 * 葉フォルダに画像があれば「読める作品」、なければディレクトリ閲覧のみ。
 *
 * 大量サブフォルダ向け:
 * - ジャンクション / シンボリックリンクの stat は p-limit で並列化
 * - browse 結果は短命メモリキャッシュ（戻る操作・連打向け）
 */

const fs = require("fs");
const path = require("path");
const pLimit = require("./p-limit-compat");

/** WebDAV 側 IMAGE_EXTS と揃える（レビュー対象として列挙する拡張子） */
const REVIEW_IMAGE_EXTS = new Set([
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

/** ジャンクション判定の同時 stat 数（遠隔ドライブ向け） */
const SYMLINK_STAT_CONCURRENCY = 32;
/** 表紙探索の同時 readdir 数。直列だと MAX_LIST 件の NAS 往復になる。 */
const COVER_READ_CONCURRENCY = 8;
/** 表紙 GET の長辺 px（?w=）。本文 PHOTO_SIZE より小さく変換コストを落とす。 */
const REVIEW_COVER_MAX_PX = 240;
/** 画像は読み進め用に返す。極端に多い場合のみ打ち切り（UI/JSON 肥大化防止） */
const IMAGE_HARD_CAP = 5000;

/**
 * 画像名配列を cap 件に切り、打ち切りフラグを付ける。
 * @param {string[]} sortedImages
 * @param {number} [cap]
 * @returns {{ names: string[], imageCount: number, imageTruncated: boolean }}
 */
function applyImageCap(sortedImages, cap) {
  const limit = cap == null ? IMAGE_HARD_CAP : cap;
  const names = sortedImages.slice(0, limit);
  return {
    names,
    imageCount: sortedImages.length,
    imageTruncated: sortedImages.length > names.length,
  };
}

/** browse 結果キャッシュ TTL / 上限（長期保持はしない） */
const BROWSE_CACHE_TTL_MS = 10_000;
const BROWSE_CACHE_MAX = 64;

/**
 * browse 短命キャッシュ。
 * キー順 = 挿入順（Map）で、上限超過時は最古から破棄する簡易 LRU。
 * @type {Map<string, { expires: number, data: object }>}
 */
const browseCache = new Map();

/**
 * 自然順比較用キー（0001.jpg < 0002.jpg < 00010.jpg、全角数字も考慮）。
 * @param {string} name
 * @returns {string}
 */
function naturalSortKey(name) {
  return String(name)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(\d+)/g, (m) => m.padStart(12, "0"));
}

/**
 * ファイル名を自然順でソートする（破壊的でない）。
 * @param {string[]} names
 * @returns {string[]}
 */
function naturalSortNames(names) {
  return [...names].sort((a, b) => {
    const ka = naturalSortKey(a);
    const kb = naturalSortKey(b);
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return a.localeCompare(b, "ja");
  });
}

/**
 * 相対パスを URL パス（先頭スラッシュ付き・各セグメント encode）に変換。
 * 画像 GET は既存 WebDAV 変換経路へ流すため、ここでも同じエンコード規則を使う。
 * @param {string} relPath
 * @returns {string}
 */
function toUrlPath(relPath) {
  const parts = String(relPath || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .map((p) => encodeURIComponent(p));
  return "/" + parts.join("/");
}

/**
 * 表紙用 URL。本文より小さい ?w= を付け、変換キャッシュキーが本文と分かれる。
 * @param {string} relPath
 * @returns {string}
 */
function toCoverUrl(relPath) {
  return `${toUrlPath(relPath)}?w=${REVIEW_COVER_MAX_PX}`;
}

/**
 * 直下のディレクトリ名と画像名（自然順）。ジャンクションは stat して含める。
 * @param {string} abs
 * @returns {Promise<{ dirs: string[], imageNames: string[] }>}
 */
async function listDirectImagesAndDirs(abs) {
  const dirents = await fs.promises.readdir(abs, { withFileTypes: true });
  const dirs = [];
  const imageNames = [];
  /** @type {import("fs").Dirent[]} */
  const symlinkEnts = [];

  for (const d of dirents) {
    if (d.name === "desktop.ini" || d.name.startsWith(".")) continue;
    if (d.isDirectory()) {
      dirs.push(d.name);
      continue;
    }
    if (d.isSymbolicLink()) {
      symlinkEnts.push(d);
      continue;
    }
    if (d.isFile() && isImageName(d.name)) imageNames.push(d.name);
  }

  if (symlinkEnts.length > 0) {
    const limit = pLimit(SYMLINK_STAT_CONCURRENCY);
    await Promise.all(
      symlinkEnts.map((d) =>
        limit(async () => {
          try {
            const linkSt = await fs.promises.stat(path.join(abs, d.name));
            if (linkSt.isDirectory()) dirs.push(d.name);
            else if (linkSt.isFile() && isImageName(d.name)) {
              imageNames.push(d.name);
            }
          } catch (_) {
            /* 壊れたリンクは一覧から除外 */
          }
        })
      )
    );
  }

  return {
    dirs: naturalSortNames(dirs),
    imageNames: naturalSortNames(imageNames),
  };
}

/**
 * 子フォルダの表紙 URL と直下枚数。
 * 巻がジャンクションの場合も listDirectImagesAndDirs 経由で拾う。
 * @param {string} parentAbs
 * @param {string} currentRel
 * @param {string} name
 * @returns {Promise<object>}
 */
async function coverInfoForChild(parentAbs, currentRel, name) {
  const childRel = currentRel ? `${currentRel}/${name}` : name;
  let childImageCount = 0;
  let coverUrl = null;
  try {
    const childAbs = path.join(parentAbs, name);
    const listed = await listDirectImagesAndDirs(childAbs);
    childImageCount = listed.imageNames.length;
    if (listed.imageNames[0]) {
      coverUrl = toCoverUrl(`${childRel}/${listed.imageNames[0]}`);
    } else {
      for (const sd of listed.dirs.slice(0, 8)) {
        try {
          const subListed = await listDirectImagesAndDirs(
            path.join(childAbs, sd)
          );
          if (subListed.imageNames[0]) {
            coverUrl = toCoverUrl(`${childRel}/${sd}/${subListed.imageNames[0]}`);
            break;
          }
        } catch (_) {
          /* サブフォルダ読めなければスキップ */
        }
      }
    }
  } catch (_) {
    /* 子を読めなくても一覧自体は返す */
  }
  return {
    name,
    type: "dir",
    path: childRel,
    imageCount: childImageCount,
    coverUrl,
    readable: childImageCount > 0,
  };
}

/**
 * ROOT 配下の相対パスを安全な絶対パスに解決する。
 * 失敗時は null（パストラバーサルや不正パス）。
 * @param {string} rootPath
 * @param {string} relPath
 * @returns {string|null}
 */
function resolveUnderRoot(rootPath, relPath) {
  const rootResolved = path.resolve(rootPath);
  const cleaned = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const candidate = path.resolve(rootResolved, cleaned);
  if (process.platform === "win32") {
    const lc = candidate.toLowerCase();
    const rr = rootResolved.toLowerCase();
    if (!(lc === rr || lc.startsWith(rr + path.sep))) return null;
  } else if (
    !(
      candidate === rootResolved ||
      candidate.startsWith(rootResolved + path.sep)
    )
  ) {
    return null;
  }
  return candidate;
}

/**
 * ROOT からの相対 POSIX 風パスを返す。
 * @param {string} rootPath
 * @param {string} absPath
 * @returns {string}
 */
function toRelPath(rootPath, absPath) {
  const rel = path.relative(path.resolve(rootPath), absPath);
  if (!rel || rel === ".") return "";
  return rel.split(path.sep).join("/");
}

function isImageName(name) {
  return REVIEW_IMAGE_EXTS.has(path.extname(name).toLowerCase());
}

/**
 * browse キャッシュキー。
 * @param {string} rootPath
 * @param {string} relPath
 * @param {boolean} includeCovers
 * @param {number} maxList
 * @returns {string}
 */
function browseCacheKey(rootPath, relPath, includeCovers, maxList) {
  return `${rootPath}\0${relPath || ""}\0${includeCovers ? "1" : "0"}\0${maxList}`;
}

/**
 * TTL 内のキャッシュを返す。ヒット時は LRU のため末尾へ移動。
 * @param {string} key
 * @returns {object|null}
 */
function getBrowseCache(key) {
  const hit = browseCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) {
    browseCache.delete(key);
    return null;
  }
  browseCache.delete(key);
  browseCache.set(key, hit);
  return hit.data;
}

/**
 * browse 結果を短命キャッシュへ格納する。
 * @param {string} key
 * @param {object} data
 */
function setBrowseCache(key, data) {
  if (browseCache.has(key)) browseCache.delete(key);
  browseCache.set(key, {
    expires: Date.now() + BROWSE_CACHE_TTL_MS,
    data,
  });
  while (browseCache.size > BROWSE_CACHE_MAX) {
    const oldest = browseCache.keys().next().value;
    browseCache.delete(oldest);
  }
}

/** テスト用: browse 短命キャッシュを空にする */
function clearBrowseCache() {
  browseCache.clear();
}

/**
 * 指定ディレクトリ直下のエントリを列挙する（キャッシュなし本体）。
 * @param {object} opts
 * @param {string} opts.rootPath
 * @param {string} [opts.relPath=""]
 * @param {number} [opts.maxList=1280]
 * @param {boolean} [opts.includeCovers=false]
 * @returns {Promise<object>}
 */
async function browseDirectoryUncached({
  rootPath,
  relPath = "",
  maxList = 1280,
  includeCovers = false,
}) {
  const abs = resolveUnderRoot(rootPath, relPath);
  if (!abs) {
    const err = new Error("Access denied");
    err.code = "ACCESS_DENIED";
    throw err;
  }

  let st;
  try {
    st = await fs.promises.stat(abs);
  } catch (e) {
    const err = new Error("Not found");
    err.code = "NOT_FOUND";
    throw err;
  }
  if (!st.isDirectory()) {
    const err = new Error("Not a directory");
    err.code = "NOT_DIR";
    throw err;
  }

  const listed = await listDirectImagesAndDirs(abs);
  const sortedDirs = listed.dirs.slice(0, maxList);
  const sortedImages = listed.imageNames;
  const capped = applyImageCap(sortedImages);
  const cappedImages = capped.names;

  const currentRel = toRelPath(rootPath, abs);
  const parentRel =
    currentRel === ""
      ? null
      : currentRel.split("/").slice(0, -1).join("/");

  let dirEntries;
  if (includeCovers) {
    const coverLimit = pLimit(COVER_READ_CONCURRENCY);
    dirEntries = await Promise.all(
      sortedDirs.map((name) =>
        coverLimit(() => coverInfoForChild(abs, currentRel, name))
      )
    );
  } else {
    dirEntries = sortedDirs.map((name) => ({
      name,
      type: "dir",
      path: currentRel ? `${currentRel}/${name}` : name,
      imageCount: 0,
      coverUrl: null,
      readable: false,
    }));
  }

  const images = cappedImages.map((name) => {
    const imgRel = currentRel ? `${currentRel}/${name}` : name;
    return {
      name,
      type: "image",
      path: imgRel,
      url: toUrlPath(imgRel),
    };
  });

  return {
    path: currentRel,
    parent: parentRel,
    name: currentRel === "" ? "" : path.posix.basename(currentRel),
    dirs: dirEntries,
    images,
    imageCount: capped.imageCount,
    imageTruncated: capped.imageTruncated,
    readable: cappedImages.length > 0,
  };
}

/**
 * 指定ディレクトリ直下のエントリを列挙する。
 * readable=true のとき、画像を自然順ですべて images に含める（縦スクロール用）。
 * 短命キャッシュ付き（TTL 約 10 秒）。
 *
 * @param {object} opts
 * @param {string} opts.rootPath - WebDAV ROOT_PATH
 * @param {string} [opts.relPath=""] - ROOT からの相対パス
 * @param {number} [opts.maxList=1280] - ディレクトリ名の上限（MAX_LIST 相当）
 * @param {boolean} [opts.includeCovers=false] - true のとき子フォルダを読んで表紙 URL / 枚数を付与。
 *   大量カテゴリでは子 readdir が重いため、サムネイルなし UI では false を推奨。
 * @returns {Promise<object>} browse 結果 JSON
 */
async function browseDirectory({
  rootPath,
  relPath = "",
  maxList = 1280,
  includeCovers = false,
}) {
  const key = browseCacheKey(rootPath, relPath, includeCovers, maxList);
  const cached = getBrowseCache(key);
  if (cached) return cached;

  const data = await browseDirectoryUncached({
    rootPath,
    relPath,
    maxList,
    includeCovers,
  });
  setBrowseCache(key, data);
  return data;
}

module.exports = {
  REVIEW_IMAGE_EXTS,
  naturalSortKey,
  naturalSortNames,
  toUrlPath,
  resolveUnderRoot,
  toRelPath,
  browseDirectory,
  clearBrowseCache,
  BROWSE_CACHE_TTL_MS,
  REVIEW_COVER_MAX_PX,
  IMAGE_HARD_CAP,
  applyImageCap,
  toCoverUrl,
};
