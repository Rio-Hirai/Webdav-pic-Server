const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const sharp = require("sharp");
const { getCacheMinSize, getImageConversionEnabled } = require("./config");
const { getImageCachePath } = require("./cache");
const {
  buildConversionCacheKey, readConversionSettings, configureSharpTransformer, runWithConversionLimit,
} = require("./image");
const { memoryCache, preloadFolderImages } = require("./memory-cache");

function scheduleImagePreload(folder, directory, photoSize, quality, afterName, conversionSettings = readConversionSettings()) {
  const settings = { ...conversionSettings, photoSize, quality };
  const minimumBytes = getCacheMinSize();
  const revision = JSON.stringify([settings, minimumBytes, memoryCache.getPreloadMaxFiles()]);

  return preloadFolderImages(folder, async (file, key, stat, keepPreloading) => {
    // These formats use ImageMagick on the request path.
    if (/\.hei[cf]$/i.test(file)) return;

    const cachePath = getImageCachePath(directory, key, stat.size, minimumBytes);
    if (cachePath) {
      const cached = await fs.stat(cachePath).catch(() => null);
      if (cached?.isFile() && cached.size > 0) {
        if (!memoryCache.canStore(cached.size)) return;
        const data = await fs.readFile(cachePath).catch(() => null);
        if (data?.length) return data;
      }
    }

    if (!keepPreloading()) return;
    await runWithConversionLimit(async () => {
      if (memoryCache.get(folder, key) || !keepPreloading() || !getImageConversionEnabled()) return;
      const transformer = sharp(file, { limitInputPixels: settings.limitInputPixels });
      let data;
      try {
        await configureSharpTransformer(transformer, photoSize, quality, settings);
        data = await transformer.toBuffer();
      } finally {
        transformer.destroy();
      }
      if (!data.length) return;
      memoryCache.set(folder, key, data);

      if (cachePath) {
        const temporaryPath = `${cachePath}.tmp-${randomUUID()}`;
        try {
          await fs.writeFile(temporaryPath, data, { flag: "wx" });
          await fs.rename(temporaryPath, cachePath);
        } catch (error) {
          await fs.unlink(temporaryPath).catch(() => {});
          throw error;
        }
      }
    }, key, file);
  }, (file, stat) => buildConversionCacheKey({
    ...settings, fullPath: file, stat,
  }), revision, afterName);
}

module.exports = { scheduleImagePreload };
