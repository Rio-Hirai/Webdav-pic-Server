const fs = require("node:fs");
const path = require("node:path");
const { LRUCache } = require("lru-cache");
const pLimit = require("./p-limit-compat");
const { logger, getDynamicConfig } = require("./config");
const { isConvertibleImageExt } = require("./image-exts");
const { naturalSortNames } = require("./natural-sort");

const MiB = 1024 * 1024;
const MAX_PRELOAD_FOLDERS = 16;

class MemoryCache {
  constructor() {
    this.entries = new Map();
    this.totalBytes = 0;
    this.preloadingFolders = new Map();
  }

  getPreloadEnabled() {
    return getDynamicConfig("PRELOAD_ENABLED", true);
  }

  getPreloadMaxFiles() {
    return getDynamicConfig("PRELOAD_MAX_FILES", 8);
  }

  getMemoryCacheMaxSize() {
    return getDynamicConfig("MEMORY_CACHE_MAX_SIZE_MB", 512);
  }

  getPreloadConcurrency() {
    return getDynamicConfig("PRELOAD_CONCURRENCY", 5);
  }

  canStore(size) {
    return size > 0 && size <= this.getMemoryCacheMaxSize() * MiB;
  }

  remove(key, entry) {
    this.entries.delete(key);
    this.totalBytes -= entry.data.length;
  }

  trim(incomingBytes = 0) {
    const capacity = this.getMemoryCacheMaxSize() * MiB;
    for (const [key, entry] of this.entries) {
      if (this.totalBytes + incomingBytes <= capacity) break;
      this.remove(key, entry);
    }
  }

  get(folderPath, cacheKey) {
    this.trim();
    const key = JSON.stringify([folderPath, cacheKey]);
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.data;
  }

  set(folderPath, cacheKey, imageData) {
    const key = JSON.stringify([folderPath, cacheKey]);
    const previous = this.entries.get(key);
    if (previous) this.remove(key, previous);
    const accepted = this.canStore(imageData.length);
    this.trim(accepted ? imageData.length : 0);
    if (!accepted) return;
    this.entries.set(key, { folderPath, data: imageData });
    this.totalBytes += imageData.length;
  }

  clearFolder(folderPath) {
    for (const [key, entry] of this.entries) {
      if (entry.folderPath === folderPath) this.remove(key, entry);
    }
  }

  getTotalMemoryUsage() {
    this.trim();
    return this.totalBytes;
  }

  getStats() {
    const totalSizeBytes = this.getTotalMemoryUsage();
    const folders = new Set(Array.from(this.entries.values(), (entry) => entry.folderPath));
    return {
      folderCount: folders.size,
      totalEntries: this.entries.size,
      totalSizeBytes,
      totalSizeMB: (totalSizeBytes / MiB).toFixed(2),
      maxSizeMB: this.getMemoryCacheMaxSize(),
      preloadingFolders: Array.from(this.preloadingFolders.keys()),
    };
  }
}

const memoryCache = new MemoryCache();
const preloadLimit = pLimit(5);
const recentlyPreloaded = new LRUCache({ max: 512, ttl: 60_000 });
const directoryImages = new LRUCache({
  maxSize: 64_000,
  sizeCalculation: (names) => Math.max(1, names.length),
  ttl: 10_000,
});

function findImageIndex(names, afterName) {
  const index = names.indexOf(afterName);
  if (index !== -1 || afterName === undefined || path.sep !== "\\") return index;
  const folded = afterName.toLowerCase();
  return names.findIndex((name) => name.toLowerCase() === folded);
}

async function getImageFilesInFolder(folderPath, maxFiles, afterName) {
  let names = directoryImages.get(folderPath);
  let index = names ? findImageIndex(names, afterName) : -1;
  if (!names || (afterName !== undefined && index < 0)) {
    const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
    names = naturalSortNames(entries.filter((entry) =>
      entry.isFile() && isConvertibleImageExt(path.extname(entry.name))
    ).map((entry) => entry.name));
    directoryImages.set(folderPath, names);
    index = findImageIndex(names, afterName);
  }
  if (afterName !== undefined && index < 0) return [];
  return names.slice(index + 1, index + 1 + maxFiles).map((name) => path.join(folderPath, name));
}

async function preloadFolderImages(folderPath, convertFunction, getCacheKey, revision, afterName) {
  const active = memoryCache.preloadingFolders;
  if (!memoryCache.getPreloadEnabled()) return;
  const stamp = revision === undefined ? null : JSON.stringify([folderPath, revision, afterName]);
  if (stamp !== null && recentlyPreloaded.has(stamp)) return;
  const job = { convertFunction, getCacheKey, stamp, afterName };
  const running = active.get(folderPath);
  if (running) {
    if (running.next || running.job.stamp !== stamp) running.next = job;
    return;
  }
  if (active.size >= MAX_PRELOAD_FOLDERS) return;
  const state = { job, next: null };
  active.set(folderPath, state);
  try {
    while (state.job && memoryCache.getPreloadEnabled()) {
      state.next = null;
      await preloadWindow(folderPath, state);
      state.job = state.next;
    }
  } catch (error) {
    logger.warn("[事前変換]", folderPath, error.message);
  } finally {
    active.delete(folderPath);
  }
}

async function preloadWindow(folderPath, state) {
  const { afterName, getCacheKey, convertFunction, stamp } = state.job;
  const files = await getImageFilesInFolder(folderPath, memoryCache.getPreloadMaxFiles(), afterName);
  const concurrency = memoryCache.getPreloadConcurrency();
  preloadLimit.concurrency = concurrency;
  const keepPreloading = () => !state.next && memoryCache.getPreloadEnabled();
  let nextFile = 0;
  const worker = async () => {
    while (nextFile < files.length && keepPreloading()) {
      const file = files[nextFile++];
      await preloadLimit(async () => {
        if (!keepPreloading()) return;
        try {
          const stat = await fs.promises.stat(file);
          if (!stat.isFile() || !keepPreloading()) return;
          const cacheKey = getCacheKey(file, stat);
          if (memoryCache.get(folderPath, cacheKey)) return;
          const data = await convertFunction(file, cacheKey, stat, keepPreloading);
          if (data?.length) memoryCache.set(folderPath, cacheKey, data);
        } catch (error) {
          logger.warn("[事前変換]", path.basename(file), error.message);
        }
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  if (stamp !== null && keepPreloading()) recentlyPreloaded.set(stamp, true);
}

module.exports = { MemoryCache, memoryCache, preloadFolderImages, getImageFilesInFolder };
