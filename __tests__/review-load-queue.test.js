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
});
