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

  /**
   * リーダー仮想化の描画範囲（center を含む radius 前後）。
   * @param {number} center
   * @param {number} total
   * @param {number} radius
   * @returns {{ start: number, end: number }}
   */
  function readerWindowRange(center, total, radius) {
    const t = Math.max(0, Number(total) || 0);
    const r = Math.max(0, Number(radius) || 0);
    if (t === 0) return { start: 0, end: 0 };
    const c = Math.min(Math.max(0, Number(center) || 0), t - 1);
    return {
      start: Math.max(0, c - r),
      end: Math.min(t, c + r + 1),
    };
  }

  /**
   * heights[i] が無ければ fallback を足す。toExclusive は含まない。
   * @param {number[]} heights
   * @param {number} from
   * @param {number} toExclusive
   * @param {number} fallback
   * @returns {number}
   */
  function sumHeights(heights, from, toExclusive, fallback) {
    let n = 0;
    const fb = fallback > 0 ? fallback : 0;
    for (let i = from; i < toExclusive; i += 1) {
      const h = heights && heights[i];
      n += typeof h === "number" && h > 0 ? h : fb;
    }
    return n;
  }

  /**
   * リーダー hash。i は画像カードから開くページ（0 始まり）。無いときは null＝保存進捗を使う。
   * @param {string} raw location.hash
   * @returns {{ mode: "browse"|"read", path: string, pageIndex: number|null }}
   */
  function parseReviewHash(raw) {
    const hash = String(raw || "").replace(/^#/, "");
    if (!hash) return { mode: "browse", path: "", pageIndex: null };
    const params = new URLSearchParams(hash);
    let pageIndex = null;
    if (params.has("i")) {
      const n = parseInt(params.get("i"), 10);
      if (Number.isFinite(n) && n >= 0) pageIndex = n;
    }
    return {
      mode: params.get("mode") === "read" ? "read" : "browse",
      path: params.get("path") || "",
      pageIndex,
    };
  }

  /**
   * リーダー hash 文字列。pageIndex が number のときだけ i= を付ける（0 も明示指定）。
   * @param {"browse"|"read"} mode
   * @param {string} path
   * @param {number} [pageIndex]
   * @returns {string} 先頭 # 付き。空なら ""
   */
  function buildReviewHash(mode, path, pageIndex) {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (mode === "read") params.set("mode", "read");
    if (
      mode === "read" &&
      typeof pageIndex === "number" &&
      Number.isFinite(pageIndex)
    ) {
      params.set("i", String(Math.max(0, pageIndex | 0)));
    }
    const next = params.toString();
    return next ? "#" + next : "";
  }

  /**
   * 打ち切りバナー文言。truncated でなければ空。
   * @param {{ imageTruncated?: boolean, images?: unknown[], imageCount?: number }} data
   * @returns {string}
   */
  function truncationNotice(data) {
    if (!data || !data.imageTruncated) return "";
    const shown = (data.images && data.images.length) || 0;
    const total = data.imageCount != null ? data.imageCount : shown;
    return `先頭 ${shown} 枚まで表示しています（全 ${total} 枚）`;
  }

  return {
    createPageLoadQueue,
    readerWindowRange,
    sumHeights,
    parseReviewHash,
    buildReviewHash,
    truncationNotice,
  };
});
