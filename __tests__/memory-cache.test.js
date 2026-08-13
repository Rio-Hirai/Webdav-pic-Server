const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  memoryCache,
  preloadFolderImages,
  getImageFilesInFolder,
} = require("../.core/memory-cache");

/**
 * 事前変換はフォルダ全件スキップではなく先頭 N 枚。
 * ディスク上の一時ディレクトリをフィクスチャにする（readdir の実挙動）。
 */
describe("Memory cache preload (事前変換)", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w3-preload-"));
    for (let i = 0; i < 5; i += 1) {
      fs.writeFileSync(path.join(tmpDir, `img${i}.jpg`), "x");
    }
    fs.writeFileSync(path.join(tmpDir, "notes.txt"), "no");
  });

  afterEach(() => {
    memoryCache.clearFolder(tmpDir);
    memoryCache.currentFolder = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("getImageFilesInFolder は先頭 maxFiles 件だけ返すこと", async () => {
    const files = await getImageFilesInFolder(tmpDir, 2);
    expect(files).toHaveLength(2);
    expect(files.every((f) => f.endsWith(".jpg"))).toBe(true);
  });

  /**
   * フィクスチャ: 画像 5 / 上限 2。旧実装は 5>=2 でフォルダごとスキップしていた。
   */
  test("枚数超過フォルダでも先頭 N 枚を事前変換すること", async () => {
    const origMax = memoryCache.getPreloadMaxFiles;
    const origEnabled = memoryCache.getPreloadEnabled;
    const origConc = memoryCache.getPreloadConcurrency;
    memoryCache.getPreloadMaxFiles = () => 2;
    memoryCache.getPreloadEnabled = () => true;
    memoryCache.getPreloadConcurrency = () => 2;
    memoryCache.setCurrentFolder(tmpDir);

    const converted = [];
    try {
      await preloadFolderImages(
        tmpDir,
        async (fullPath) => {
          converted.push(path.basename(fullPath));
          return Buffer.from("webp");
        },
        (fullPath, st) => `k-${path.basename(fullPath)}-${st.size}`
      );
      expect(converted).toHaveLength(2);
    } finally {
      memoryCache.getPreloadMaxFiles = origMax;
      memoryCache.getPreloadEnabled = origEnabled;
      memoryCache.getPreloadConcurrency = origConc;
    }
  });
});
