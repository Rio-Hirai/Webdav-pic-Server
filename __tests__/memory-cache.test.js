const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  MemoryCache,
  memoryCache,
  preloadFolderImages,
  getImageFilesInFolder,
} = require("../.core/memory-cache");

/**
 * ディスク上の一時ディレクトリを使い、続きの選択と重複抑止を確認する。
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
    const resolved = path.resolve(tmpDir);
    expect(path.dirname(resolved)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(resolved)).toMatch(/^w3-preload-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  test("getImageFilesInFolder は先頭 maxFiles 件だけ返すこと", async () => {
    const files = await getImageFilesInFolder(tmpDir, 2);
    expect(files).toHaveLength(2);
    expect(files.every((f) => f.endsWith(".jpg"))).toBe(true);
  });

  test("指定ページの直後だけを自然順で選び、末尾から先頭に戻らない", async () => {
    fs.writeFileSync(path.join(tmpDir, "img10.jpg"), "x");
    const names = (files) => files.map((file) => path.basename(file));
    expect(names(await getImageFilesInFolder(tmpDir, 2, "img3.jpg"))).toEqual(["img4.jpg", "img10.jpg"]);
    if (path.sep === "\\") {
      expect(names(await getImageFilesInFolder(tmpDir, 2, "IMG3.JPG"))).toEqual(["img4.jpg", "img10.jpg"]);
    }
    expect(await getImageFilesInFolder(tmpDir, 2, "img10.jpg")).toEqual([]);
    expect(await getImageFilesInFolder(tmpDir, 2, "missing.jpg")).toEqual([]);
  });

  test.each([
    ["img3.jpg", "img4.jpg"],
    ["img0.jpg", "img2.jpg"],
  ])("処理中に移動した場合は最後に指定された %s の続きを先読みする", async (latestPage, nextImage) => {
    const spies = [
      jest.spyOn(memoryCache, "getPreloadMaxFiles").mockReturnValue(2),
      jest.spyOn(memoryCache, "getPreloadEnabled").mockReturnValue(true),
      jest.spyOn(memoryCache, "getPreloadConcurrency").mockReturnValue(1),
    ];
    let started;
    let release;
    const ready = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const converted = [];
    const convert = async (file) => {
      converted.push(path.basename(file));
      started();
      await gate;
      return Buffer.from("webp");
    };
    const preload = (afterName) => preloadFolderImages(tmpDir, convert, (file) => file, "test", afterName);
    const initial = preload("img0.jpg");
    try {
      await ready;
      await preload("img1.jpg");
      await preload(latestPage);
      release();
      await initial;
      expect(converted).toEqual(["img1.jpg", nextImage]);
    } finally {
      release();
      await initial;
      for (const spy of spies) spy.mockRestore();
    }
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

  test("2フォルダを並行で先読みし、同じフォルダへの同時要求は1回にまとめる", async () => {
    const other = path.join(tmpDir, "other");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "one.jpg"), "y");
    const spy = jest.spyOn(memoryCache, "getPreloadEnabled").mockReturnValue(true);
    const convert = jest.fn(async (file) => Buffer.from(file));
    const key = (file) => path.basename(file);
    try {
      await Promise.all([
        preloadFolderImages(tmpDir, convert, key),
        preloadFolderImages(tmpDir, convert, key),
        preloadFolderImages(other, convert, key),
      ]);
      expect(convert).toHaveBeenCalledTimes(6);
      expect(memoryCache.get(tmpDir, "img0.jpg")).not.toBeNull();
      expect(memoryCache.get(other, "one.jpg")).not.toBeNull();
    } finally {
      memoryCache.clearFolder(other);
      spy.mockRestore();
    }
  });
});

test("保存バイト上限を満たすまでフォルダ横断でLRU退避し、巨大な単体は保持しない", () => {
  const cache = new MemoryCache();
  cache.getMemoryCacheMaxSize = () => 64;
  const MiB = 1024 * 1024;
  for (let index = 0; index < 8; index++) {
    cache.set("work-a", String(index), Buffer.alloc(MiB));
  }
  cache.get("work-a", "0");
  cache.set("work-b", "large", Buffer.alloc(60 * MiB));
  expect(cache.getTotalMemoryUsage()).toBe(64 * MiB);
  expect(cache.get("work-a", "0")).not.toBeNull();
  expect(cache.get("work-a", "1")).toBeNull();
  cache.set("work-b", "oversized", Buffer.alloc(65 * MiB));
  expect(cache.get("work-b", "oversized")).toBeNull();
  expect(cache.getTotalMemoryUsage()).toBe(64 * MiB);
  cache.set("work-b", "large", Buffer.alloc(MiB));
  expect(cache.getTotalMemoryUsage()).toBe(5 * MiB);
  cache.getMemoryCacheMaxSize = () => 2;
  expect(cache.getTotalMemoryUsage()).toBe(2 * MiB);
});
