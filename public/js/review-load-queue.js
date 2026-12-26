/**
 * リーダー画像の同時ロード上限と、プレビュー UI のテスト可能なヘルパー。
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
   * @param {(slot: unknown, done: () => void) => (void | (() => void))} loadSlot 取消可能なら中断関数を返す。
   */
  function createPageLoadQueue(concurrency, loadSlot) {
    const limit = Math.max(1, Number(concurrency) || 1);
    const active = new Set();
    /** @type {{ slot: unknown, onSettled?: () => void }[]} */
    const queue = [];

    function pump() {
      while (active.size < limit && queue.length) {
        const job = queue.shift();
        active.add(job);
        const done = () => {
          if (!active.delete(job)) return;
          if (job.onSettled) job.onSettled();
          pump();
        };
        try {
          job.abort = loadSlot(job.slot, done);
        } catch (_) {
          done();
        }
      }
    }

    // 先に待ち行列を整理し、取消中の完了通知で古いジョブを開始させない。
    function cancelWhere(matches, clearAll = false) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (matches(queue[i].slot)) queue.splice(i, 1);
      }
      for (const job of active) {
        if (!matches(job.slot)) continue;
        if (typeof job.abort !== "function" && !clearAll) continue;
        active.delete(job);
        if (typeof job.abort === "function") job.abort();
      }
      pump();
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
      cancelWhere,
      clear() {
        cancelWhere(() => true, true);
      },
      pendingCount() {
        return queue.length;
      },
      activeCount() {
        return active.size;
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
   * リーダーの読み方向。未設定・不正値は縦（既存の既定）。
   * 横はページを右開き（先頭が右、次は左）で #readerStage を横スクロールする。
   * @param {unknown} value localStorage の review.scrollAxis
   * @returns {"vertical"|"horizontal"}
   */
  function normalizeReaderScrollAxis(value) {
    return value === "horizontal" ? "horizontal" : "vertical";
  }

  /**
   * ページの合わせ軸。未設定・不正値は横幅（1ページが画面幅に収まる既定）。
   * @param {unknown} value localStorage の review.pageFit
   * @returns {"width"|"height"}
   */
  function normalizeReaderPageFit(value) {
    return value === "height" ? "height" : "width";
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

  /**
   * 一覧 UI の契約。実フォルダや DOM に依存せず、混在 CTA / 打ち切り / カード index を返す。
   * @param {{ path?: string, dirs?: unknown[], images?: unknown[], imageTruncated?: boolean, imageCount?: number }} data
   * @returns {{ showMixedReadCta: boolean, truncation: string, imageCards: { path: string, index: number }[] }}
   */
  function browseUiContract(data) {
    const images = (data && data.images) || [];
    const dirs = (data && data.dirs) || [];
    return {
      showMixedReadCta: images.length > 0 && dirs.length > 0,
      truncation: truncationNotice(data),
      imageCards: images.slice(0, 48).map((_, i) => ({
        path: (data && data.path) || "",
        index: i,
      })),
    };
  }

  // フォルダ名の末尾にある巻番号だけを扱う。作品名中の数字や日付で別作品へ進めない。
  function volumePart(path) {
    const parts = path.split("/");
    const name = parts.pop().normalize("NFKC").trim().replace(/\s*(?:\(完(?:結)?\)|\[完(?:結)?\])$/, "");
    const parent = parts.join("/");
    const marked = name.match(/^(.*?)(?:第\s*)?(\d+(?:\.\d+)?)\s*巻$/u)
      || name.match(/^(.*?)(?:\bvol(?:ume)?\.?|巻)\s*(\d+(?:\.\d+)?)$/iu);
    if (marked) {
      const title = marked[1].trim();
      if (title || parent) return { parent, title, number: Number(marked[2]) };
    }
    if (parent) {
      const numbered = name.match(/^(?:(.+?)\s+)?(\d{1,3}(?:\.\d+)?)$/);
      if (numbered && (!numbered[1] || numbered[1] === parts.at(-1).normalize("NFKC"))) {
        return { parent, title: numbered[1] || "", number: Number(numbered[2]) };
      }
    }
    return null;
  }

  function adjacentVolumes(path, listing) {
    const here = volumePart(path);
    if (!here || listing.path !== here.parent || listing.dirTruncated) return {};
    const volumes = new Map();
    for (const dir of listing.dirs) {
      if (dir.path !== (here.parent ? here.parent + "/" : "") + dir.name) continue;
      const part = volumePart(dir.path);
      if (!part || part.parent !== here.parent || part.title !== here.title) continue;
      // 同じ巻の別版がある場合は、どちらかを勝手に選ばない。
      volumes.set(part.number, volumes.has(part.number) ? null : dir);
    }
    if (volumes.get(here.number)?.path !== path) return {};
    const numbers = [...volumes.keys()].sort((a, b) => a - b);
    const index = numbers.indexOf(here.number);
    return {
      previous: volumes.get(numbers[index - 1]) || null,
      next: volumes.get(numbers[index + 1]) || null,
    };
  }

  // 「最近読んだ作品」は読書位置から独立させ、削除や記録停止でも続きから読めるようにする。
  function createRecentStore(storage) {
    const key = "review.recentReads";
    const pausedKey = "review.recentPaused";
    const limit = 20;
    function read() {
      const raw = storage.getItem(key);
      try {
        if (raw === null) {
          // 旧版の保存順を初回だけ利用。日時と総枚数は不明なので補わない。
          const order = JSON.parse(storage.getItem("review.progressOrder") || "[]");
          if (!Array.isArray(order)) return [];
          return order.filter(path => typeof path === "string").slice(-limit).reverse()
            .map(path => ({ path, index: Number(storage.getItem("review.progress." + path)) || 0 }));
        }
        const rows = JSON.parse(raw);
        return Array.isArray(rows) ? rows.filter(row => typeof row?.path === "string" &&
          Number.isSafeInteger(row.index) && row.index >= 0).slice(0, limit) : [];
      } catch (_) {
        return [];
      }
    }
    const write = rows => storage.setItem(key, JSON.stringify(rows));
    const enabled = () => storage.getItem(pausedKey) !== "1";
    return {
      read,
      enabled,
      setEnabled(value) {
        if (!value && storage.getItem(key) === null) write(read());
        storage.setItem(pausedKey, value ? "0" : "1");
      },
      record(path, index, total) {
        if (!enabled()) return;
        const rows = read().filter(row => row.path !== path);
        rows.unshift({ path, index, total, time: Date.now() });
        write(rows.slice(0, limit));
      },
      remove(path) {
        write(read().filter(row => row.path !== path));
      },
      clear() {
        write([]);
      },
    };
  }

  /**
   * リーダー進捗の localStorage。件数上限を超えたら最も使っていないパスから捨てる。
   * @param {Storage|{ getItem: Function, setItem: Function, removeItem: Function, key?: Function, length?: number }} storage
   * @param {{ prefix?: string, orderKey?: string, maxEntries?: number }} [opts]
   */
  function createProgressStore(storage, opts) {
    const prefix = (opts && opts.prefix) || "review.progress.";
    const orderKey = (opts && opts.orderKey) || "review.progressOrder";
    const maxEntries = Math.max(1, (opts && opts.maxEntries) || 80);

    function parseOrder() {
      try {
        const raw = JSON.parse(storage.getItem(orderKey) || "[]");
        return Array.isArray(raw)
          ? raw.filter((p) => typeof p === "string")
          : [];
      } catch (_) {
        return [];
      }
    }

    function existingPathsNotInOrder(order) {
      const extras = [];
      if (typeof storage.length !== "number" || typeof storage.key !== "function") {
        return extras;
      }
      const known = new Set(order);
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i);
        if (!k || k === orderKey || !k.startsWith(prefix)) continue;
        const p = k.slice(prefix.length);
        if (!known.has(p)) extras.push(p);
      }
      return extras;
    }

    return {
      /**
       * @param {string} relPath
       * @returns {number}
       */
      load(relPath) {
        try {
          const v = Number(storage.getItem(prefix + relPath));
          return Number.isFinite(v) && v >= 0 ? v : 0;
        } catch (_) {
          return 0;
        }
      },
      /**
       * @param {string} relPath
       * @param {number} index
       */
      save(relPath, index) {
        const pathKey = String(relPath || "");
        storage.setItem(prefix + pathKey, String(index));
        let order = parseOrder().filter((p) => p !== pathKey);
        order.push(pathKey);
        order = existingPathsNotInOrder(order).concat(order);
        while (order.length > maxEntries) {
          const drop = order.shift();
          storage.removeItem(prefix + drop);
        }
        storage.setItem(orderKey, JSON.stringify(order));
      },
    };
  }

  return {
    createPageLoadQueue,
    readerWindowRange,
    sumHeights,
    parseReviewHash,
    buildReviewHash,
    normalizeReaderScrollAxis,
    normalizeReaderPageFit,
    truncationNotice,
    browseUiContract,
    volumePart,
    adjacentVolumes,
    createRecentStore,
    createProgressStore,
  };
});
