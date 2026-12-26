/**
 * プレビュー UI 契約。実 NAS / 起動済みサーバーに依存しない。
 * 受け入れ観点: 混在 CTA、打ち切り文言、画像カードの index、進捗件数上限、
 * 列挙拡張子 = GET 変換対象。e2e（一般コミック）は変更しない。
 */
const {
  browseUiContract,
  truncationNotice,
  createProgressStore,
  createRecentStore,
  adjacentVolumes,
  volumePart,
  createPageLoadQueue,
  parseReviewHash,
} = require("../public/js/review-load-queue");
const { IMAGE_EXTS, IMAGE_EXT_SET, isConvertibleImageExt } = require("../.core/image-exts");
const { REVIEW_IMAGE_EXTS } = require("../.core/review");

function memoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    key(i) {
      return [...map.keys()][i] || null;
    },
    get length() {
      return map.size;
    },
  };
}

describe("review UI contract (no NAS)", () => {
  test("混在フォルダは CTA を出し画像カードに index を付けること", () => {
    const data = {
      path: "cat",
      dirs: [{ name: "work" }],
      images: [{ name: "cover.jpg" }, { name: "0002.jpg" }],
    };
    const ui = browseUiContract(data);
    expect(ui.showMixedReadCta).toBe(true);
    expect(ui.imageCards).toEqual([
      { path: "cat", index: 0 },
      { path: "cat", index: 1 },
    ]);
    expect(parseReviewHash("#mode=read&path=cat&i=1").pageIndex).toBe(1);
  });

  test("葉フォルダは混在 CTA を出さないこと", () => {
    const ui = browseUiContract({
      path: "cat/work",
      dirs: [],
      images: [{ name: "0001.jpg" }],
    });
    expect(ui.showMixedReadCta).toBe(false);
  });

  test("打ち切り時は件数を文言に含めること", () => {
    const data = {
      imageTruncated: true,
      images: new Array(5000),
      imageCount: 6123,
      dirs: [],
    };
    expect(truncationNotice(data)).toBe(
      "先頭 5000 枚まで表示しています（全 6123 枚）"
    );
    expect(browseUiContract(data).truncation).toContain("5000");
  });

  test("同時ロードキューは concurrency を超えないこと", async () => {
    let current = 0;
    let max = 0;
    const q = createPageLoadQueue(2, (_slot, done) => {
      current += 1;
      max = Math.max(max, current);
      setTimeout(() => {
        current -= 1;
        done();
      }, 10);
    });
    for (let i = 0; i < 4; i += 1) q.enqueue(i);
    await new Promise((r) => setTimeout(r, 80));
    expect(max).toBe(2);
  });
});

describe("progress store LRU", () => {
  /**
   * フィクスチャ: max=2 で 3 作品保存。最古 a が落ち、b/c が残る。
   */
  test("上限を超えたら最も古い進捗キーを捨てること", () => {
    const storage = memoryStorage();
    const store = createProgressStore(storage, { maxEntries: 2 });
    store.save("a", 1);
    store.save("b", 2);
    store.save("c", 3);
    expect(store.load("a")).toBe(0);
    expect(store.load("b")).toBe(2);
    expect(store.load("c")).toBe(3);
    expect(storage.getItem("review.progress.a")).toBeNull();
  });

  test("同じパスの再保存は新しい側に残すこと", () => {
    const storage = memoryStorage();
    const store = createProgressStore(storage, { maxEntries: 2 });
    store.save("a", 1);
    store.save("b", 2);
    store.save("a", 9);
    store.save("c", 3);
    expect(store.load("b")).toBe(0);
    expect(store.load("a")).toBe(9);
    expect(store.load("c")).toBe(3);
  });
});

describe("最近読んだ作品", () => {
  test("旧版の読書位置を引き継ぎ、履歴の削除・停止で読書位置を消さない", () => {
    const storage = memoryStorage();
    const progress = createProgressStore(storage);
    progress.save("a", 3);
    progress.save("b", 5);
    const recent = createRecentStore(storage);
    expect(recent.read()).toEqual([{ path: "b", index: 5 }, { path: "a", index: 3 }]);
    recent.setEnabled(false);
    progress.save("c", 9);
    recent.record("c", 9, 40);
    recent.remove("b");
    expect(createRecentStore(storage).read()).toEqual([{ path: "a", index: 3 }]);
    expect(createRecentStore(storage).enabled()).toBe(false);
    recent.clear();
    recent.setEnabled(true);
    expect(recent.read()).toEqual([]);
    expect(progress.load("b")).toBe(5);
    expect(progress.load("c")).toBe(9);
  });

  test("最新の20件を重複なく保存し、壊れた履歴は読み飛ばす", () => {
    const storage = memoryStorage();
    storage.setItem("review.recentReads", "{");
    const recent = createRecentStore(storage);
    expect(recent.read()).toEqual([]);
    for (let i = 0; i < 21; i++) recent.record(String(i), 0, 10);
    recent.record("3", 5, 10);
    expect(recent.read()).toHaveLength(20);
    expect(recent.read()[0]).toMatchObject({ path: "3", index: 5, total: 10, time: expect.any(Number) });
    expect(recent.read().map(row => row.path)).not.toContain("0");
    expect(recent.read().filter(row => row.path === "3")).toHaveLength(1);
  });
});

describe("前巻・次巻", () => {
  const listing = (...names) => ({
    path: "棚/作品",
    dirs: names.map(name => ({ name, path: "棚/作品/" + name, readable: false })),
  });
  test.each([
    ["第１巻", "第2巻", "第10巻（完）"],
    ["巻1", "巻02", "巻10"],
    ["01", "2", "010"],
    ["作品 01", "作品 2", "作品 10"],
    ["作品 Vol.1", "作品 vol. 2", "作品 Vol.10"],
    ["作品 第01巻", "作品 第02巻", "作品 第2.5巻"],
  ])("同じ親・同じタイトルだけを巻番号順に並べる %s", (previous, here, next) => {
    const data = listing(next, "別作品 第3巻", "おまけ", here, previous);
    const result = adjacentVolumes("棚/作品/" + here, data);
    expect(result.previous?.name).toBe(previous);
    expect(result.next?.name).toBe(next);
  });

  test("別版の重複・別の親・取得漏れがあるときは候補を推測しない", () => {
    const data = listing("第1巻", "第2巻", "第02巻", "第3巻");
    expect(adjacentVolumes("棚/作品/第1巻", data).next).toBeNull();
    expect(adjacentVolumes("棚/作品/第2巻", data)).toEqual({});
    expect(adjacentVolumes("別/第1巻", data)).toEqual({});
    expect(adjacentVolumes("棚/作品/第1巻", { ...data, dirTruncated: true })).toEqual({});
    for (const path of ["棚/作品2", "棚/2026", "棚/おまけ", "01", "棚/別作品 01"]) {
      expect(volumePart(path)).toBeNull();
    }
  });
});

describe("IMAGE_EXTS 単一化", () => {
  test("プレビュー列挙と GET 変換対象が同一であること", () => {
    expect([...REVIEW_IMAGE_EXTS].sort()).toEqual([...IMAGE_EXTS].sort());
    expect(IMAGE_EXT_SET.has(".webp")).toBe(true);
    expect(isConvertibleImageExt(".WEBP")).toBe(true);
    expect(IMAGE_EXT_SET.has(".gif")).toBe(false);
    expect(isConvertibleImageExt(".gif")).toBe(false);
  });
});
