/**
 * リーダー画像の同時ロード上限。
 * 全ページへ一度に img.src を付けると conversionLimit が埋まり、
 * 一覧へ戻っても変換が止まらない。
 *
 * ブラウザは window.ReviewLoadQueue、Jest は module.exports。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.ReviewLoadQueue = api;
  }
})(typeof window !== "undefined" ? window : this, function () {
  /**
   * @param {number} concurrency 同時に loadSlot が未完了でいられる数
   * @param {(slot: unknown, done: () => void) => void} loadSlot
   */
  function createPageLoadQueue(concurrency, loadSlot) {
    const limit = Math.max(1, Number(concurrency) || 1);
    let active = 0;
    let generation = 0;
    /** @type {{ slot: unknown, onSettled?: () => void }[]} */
    const queue = [];

    function pump() {
      while (active < limit && queue.length) {
        const job = queue.shift();
        const gen = generation;
        active += 1;
        let finished = false;
        const done = () => {
          if (finished) return;
          finished = true;
          if (job.onSettled) job.onSettled();
          if (gen !== generation) return;
          active -= 1;
          pump();
        };
        try {
          loadSlot(job.slot, done);
        } catch (_) {
          done();
        }
      }
    }

    return {
      /**
       * @param {unknown} slot
       * @param {() => void} [onSettled]
       * @param {boolean} [urgent] true ならキュー先頭（続き位置の近傍）
       */
      enqueue(slot, onSettled, urgent) {
        const job = { slot, onSettled };
        if (urgent) queue.unshift(job);
        else queue.push(job);
        pump();
      },
      /** リーダー破棄時。未開始ジョブを捨て、完了コールバックが pump しないように世代を進める。 */
      clear() {
        generation += 1;
        queue.length = 0;
        active = 0;
      },
      pendingCount() {
        return queue.length;
      },
      activeCount() {
        return active;
      },
    };
  }

  return { createPageLoadQueue };
});
