/**
 * リーダー同時ロード上限。
 * フィクスチャ: 5 ジョブ / 並列 2。観測した同時実行は 2 を超えない。
 */
const { createPageLoadQueue } = require("../public/js/review-load-queue");

describe("createPageLoadQueue", () => {
  test("同時実行数が concurrency を超えないこと", async () => {
    let current = 0;
    let max = 0;
    const q = createPageLoadQueue(2, (_slot, done) => {
      current += 1;
      max = Math.max(max, current);
      setTimeout(() => {
        current -= 1;
        done();
      }, 15);
    });
    for (let i = 0; i < 5; i += 1) q.enqueue(i);
    await new Promise((r) => setTimeout(r, 120));
    expect(max).toBe(2);
    expect(q.activeCount()).toBe(0);
    expect(q.pendingCount()).toBe(0);
  });

  test("clear 後は未開始ジョブが動かないこと", async () => {
    const started = [];
    const q = createPageLoadQueue(1, (slot, done) => {
      started.push(slot);
      setTimeout(done, 30);
    });
    q.enqueue("a");
    q.enqueue("b");
    q.enqueue("c");
    q.clear();
    await new Promise((r) => setTimeout(r, 50));
    expect(started).toEqual(["a"]);
    expect(q.pendingCount()).toBe(0);
  });

  test("urgent は待ち行列の先頭に入ること", async () => {
    const order = [];
    let releaseFirst;
    const firstDone = new Promise((r) => {
      releaseFirst = r;
    });
    const q = createPageLoadQueue(1, (slot, done) => {
      order.push(slot);
      if (slot === "hold") firstDone.then(() => done());
      else done();
    });
    q.enqueue("hold");
    q.enqueue("normal");
    q.enqueue("urgent", undefined, true);
    releaseFirst();
    await firstDone;
    await Promise.resolve();
    expect(order).toEqual(["hold", "urgent", "normal"]);
  });

  test("移動元の通信と待機ジョブを取り消し、遅い完了通知を無視する", () => {
    const started = [];
    const cancelled = [];
    const callbacks = new Map();
    const q = createPageLoadQueue(2, (slot, done) => {
      started.push(slot);
      callbacks.set(slot, done);
      return () => {
        cancelled.push(slot);
        done();
      };
    });
    for (const slot of [1, 99, 2, 100, 101]) q.enqueue(slot);
    q.cancelWhere(slot => slot < 90);
    callbacks.get(1)();
    expect(started).toEqual([1, 99, 100]);
    expect(cancelled).toEqual([1]);
    expect(q.activeCount()).toBe(2);
    q.clear();
    expect(cancelled).toEqual([1, 99, 100]);
    expect(q.pendingCount()).toBe(0);
    expect(q.activeCount()).toBe(0);
  });

  test("readerWindowRange は中央付近の半開区間を返すこと", () => {
    const { readerWindowRange, sumHeights } = require("../public/js/review-load-queue");
    expect(readerWindowRange(0, 10, 2)).toEqual({ start: 0, end: 3 });
    expect(readerWindowRange(5, 10, 2)).toEqual({ start: 3, end: 8 });
    expect(readerWindowRange(9, 10, 2)).toEqual({ start: 7, end: 10 });
    expect(readerWindowRange(0, 0, 2)).toEqual({ start: 0, end: 0 });
    expect(sumHeights([10, 20, 30], 0, 2, 99)).toBe(30);
    expect(sumHeights([], 0, 3, 10)).toBe(30);
  });

  test("normalizeReaderScrollAxis は不正値を縦に戻すこと", () => {
    const { normalizeReaderScrollAxis } = require("../public/js/review-load-queue");
    expect(normalizeReaderScrollAxis("horizontal")).toBe("horizontal");
    expect(normalizeReaderScrollAxis("vertical")).toBe("vertical");
    expect(normalizeReaderScrollAxis(null)).toBe("vertical");
    expect(normalizeReaderScrollAxis("rtl")).toBe("vertical");
  });

  test("normalizeReaderPageFit は不正値を横幅に戻すこと", () => {
    const { normalizeReaderPageFit } = require("../public/js/review-load-queue");
    expect(normalizeReaderPageFit("height")).toBe("height");
    expect(normalizeReaderPageFit("width")).toBe("width");
    expect(normalizeReaderPageFit(null)).toBe("width");
    expect(normalizeReaderPageFit("cover")).toBe("width");
  });

  test("parseReviewHash は i= を明示ページとして読むこと", () => {
    const {
      parseReviewHash,
      buildReviewHash,
      truncationNotice,
    } = require("../public/js/review-load-queue");
    expect(parseReviewHash("#mode=read&path=work&i=3")).toEqual({
      mode: "read",
      path: "work",
      pageIndex: 3,
    });
    expect(parseReviewHash("#mode=read&path=work").pageIndex).toBeNull();
    expect(parseReviewHash("").pageIndex).toBeNull();
    expect(buildReviewHash("read", "work", 0)).toBe("#path=work&mode=read&i=0");
    expect(buildReviewHash("read", "work")).toBe("#path=work&mode=read");
    expect(
      truncationNotice({
        imageTruncated: true,
        images: new Array(5000),
        imageCount: 6123,
      })
    ).toBe("先頭 5000 枚まで表示しています（全 6123 枚）");
    expect(truncationNotice({ imageTruncated: false, images: [] })).toBe("");
  });
});
