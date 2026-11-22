/**
 * 作品プレビュー UI
 *
 * - /review/api/browse でフォルダ階層を辿る
 * - 画像は ROOT 相対の既存 URL を img で要求し、サーバー側 WebP 変換をそのまま使う
 * - 品質・サイズは ?q= を付けず DEFAULT_QUALITY / PHOTO_SIZE に統一する
 * - 読み込み中は全画面オーバーレイ。空フォルダ / 失敗は #browseStatus
 * - リーダー画像は同時 6 枚まで（全ページ一斉 src はしない）
 * - 表紙 img は ?w=240（本文 PHOTO_SIZE より小さい変換）
 * - 画像カードは data-read-index で該当ページを開く（保存進捗より優先）
 * - 5000 枚超は打ち切り表示。j/k・矢印・Space でページ移動
 * - 枚数が多いときだけウィンドウ仮想化（スペーサー。典型 200 枚でも範囲外は DOM に載せない）
 * - リーダーは既定で縦スクロール。横は右開き（#readerStage）。選択は localStorage
 * - ページ合わせは既定で横幅。縦幅にも切替（review.pageFit）。hash には載せない
 * - WebDAV クライアント向け挙動には触れない（別プレフィックスの閲覧専用）
 */

(function () {
  "use strict";

  // SPA で一覧スクロールを自前管理するため、ブラウザ標準の履歴スクロール復元は無効化
  if ("scrollRestoration" in history) {
    history.scrollRestoration = "manual";
  }

  const STORAGE_THUMBS = "review.thumbs";
  const STORAGE_PROGRESS = "review.progress.";
  /** "vertical" | "horizontal"。未設定は縦（既存リーダーと互換） */
  const STORAGE_SCROLL_AXIS = "review.scrollAxis";
  /** "width" | "height"。未設定は横幅（1ページが画面幅に収まる） */
  const STORAGE_PAGE_FIT = "review.pageFit";
  /** "rtl" | "ltr"。未設定・不正値は右開き。 */
  const STORAGE_READING_DIRECTION = "review.readingDirection";
  const PROGRESS_MAX_ENTRIES = 80;
  // 設定画面と共通（/setting のダーク切替と同期）
  const STORAGE_THEME = "settings_theme";

  const els = {
    crumbs: document.getElementById("crumbs"),
    thumbsToggle: document.getElementById("thumbsToggle"),
    themeToggle: document.getElementById("themeToggle"),
    btnBack: document.getElementById("btnBack"),
    browseView: document.getElementById("browseView"),
    browseStatus: document.getElementById("browseStatus"),
    browseFilters: document.getElementById("browseFilters"),
    browseQuery: document.getElementById("browseQuery"),
    browseSort: document.getElementById("browseSort"),
    browseClear: document.getElementById("browseClear"),
    loadingOverlay: document.getElementById("loadingOverlay"),
    dirGrid: document.getElementById("dirGrid"),
    readerView: document.getElementById("readerView"),
    readerBar: document.getElementById("readerBar"),
    readerTitle: document.getElementById("readerTitle"),
    readerProgress: document.getElementById("readerProgress"),
    readerPageJumpDialog: document.getElementById("readerPageJumpDialog"),
    btnCloseReaderPageJump: document.getElementById("btnCloseReaderPageJump"),
    readerPageJumpForm: document.getElementById("readerPageJumpForm"),
    readerPageSlider: document.getElementById("readerPageSlider"),
    readerPageJumpValue: document.getElementById("readerPageJumpValue"),
    btnReaderPageBack: document.getElementById("btnReaderPageBack"),
    btnReaderPageForward: document.getElementById("btnReaderPageForward"),
    readerPageDirectEntry: document.getElementById("readerPageDirectEntry"),
    readerPageNumber: document.getElementById("readerPageNumber"),
    readerPageJumpTotal: document.getElementById("readerPageJumpTotal"),
    pages: document.getElementById("pages"),
    readerStage: document.getElementById("readerStage"),
    readerEnd: document.getElementById("readerEnd"),
    readerTruncate: document.getElementById("readerTruncate"),
    btnCloseReader: document.getElementById("btnCloseReader"),
    btnReaderSettings: document.getElementById("btnReaderSettings"),
    readerSettingsDialog: document.getElementById("readerSettingsDialog"),
    btnCloseReaderSettings: document.getElementById("btnCloseReaderSettings"),
    readerDirectionGroup: document.getElementById("readerDirectionGroup"),
    topbar: document.getElementById("topbar"),
  };

  /** @type {{ path: string, dirs: any[], images: any[], readable: boolean, name: string, parent: string|null } | null} */
  let current = null;
  /** @type {IntersectionObserver | null} */
  let pageObserver = null;
  let lastVisibleIndex = 0;
  /**
   * リーダー突入時に履歴を replace した場合 true。
   * このとき「一覧へ」は戻るスワイプと同じ history.back() で親一覧へ戻る。
   */
  let readerCanHistoryBack = false;

  /** 一覧パス → scrollY。戻るスワイプで再現する */
  const browseScrollByPath = new Map();
  /** popstate（戻る/進む）の次の一覧表示では保存位置を復元する */
  let restoreBrowseScrollOnNext = false;
  /** 同一パス再描画（サムネ切替等）ではスクロールを維持する */
  let keepBrowseScrollOnNext = false;
  let browseScrollSaveRaf = 0;
  /** フォルダ遷移開始〜描画完了まで、中間 scrollY で記憶を上書きしない */
  let browseScrollSaveLocked = false;

  /** 一覧の段階描画トークン（遷移で古い rAF チャンクを破棄） */
  let browseRenderToken = 0;
  /** @type {number} */
  let browseChunkRaf = 0;
  /** 段階描画の先頭即時件数 / 以降の 1 フレームあたり件数 */
  const BROWSE_CHUNK_FIRST = 80;
  const BROWSE_CHUNK_STEP = 80;
  /** リーダーが同時に変換 GET を投げる上限。MAX_CONCURRENCY より小さくする。 */
  const PAGE_LOAD_CONCURRENCY = 6;
  /** これ以下は全 figure を載せる（仮想化のスクロールジャンプを避ける） */
  const READER_VIRT_THRESHOLD = 80;
  /** 仮想化時、現在ページ前後に残す枚数 */
  const READER_WINDOW_RADIUS = 16;
  const READER_SWIPE_CLOSE_DISTANCE = 110;
  const READER_TOUCH_MOVE_DISTANCE = 8;
  const READER_SWIPE_VERTICAL_RATIO = 1.25;
  const READER_TAP_MAX_DURATION = 350;
  const READER_TAP_SCROLL_PAUSE = 100;
  const readerMobileLayout = window.matchMedia(
    "(max-width: 640px), (orientation: landscape) and (max-height: 600px)"
  );
  let readerTouch = null;
  let lastReaderScrollAt = -Infinity;
  const RQ = typeof ReviewLoadQueue !== "undefined" ? ReviewLoadQueue : {};
  /** @type {AbortController | null} */
  let browseAbort = null;
  /** @type {number} */
  let resumeScrollTimer = 0;
  /** @type {unknown[]} */
  let readerImages = [];
  let readerRelPath = "";
  /** @type {number[]} 進行方向のサイズ（縦=高さ、横=幅）。未計測は estimated を使う */
  let pageAlongSizes = [];
  let winStart = 0;
  let winEnd = 0;
  let useReaderWindow = false;
  /** 切替後の遅延ピンが、その後のキー送りを巻き戻さないようにする */
  let readerPinGen = 0;
  const pageLoadQueue = (
    typeof ReviewLoadQueue !== "undefined" && ReviewLoadQueue.createPageLoadQueue
      ? ReviewLoadQueue.createPageLoadQueue
      : function (n, fn) {
          return {
            enqueue(slot, onSettled) {
              fn(slot, onSettled || function () {});
            },
            clear() {},
          };
        }
  )(PAGE_LOAD_CONCURRENCY, function (slot, done) {
    loadPageSlot(slot, done);
  });
  /** 進捗 localStorage。作品数が多いと無制限に増えるため件数上限付き。 */
  let progressStore = null;
  try {
    if (RQ.createProgressStore) {
      progressStore = RQ.createProgressStore(window.localStorage, {
        prefix: STORAGE_PROGRESS,
        maxEntries: PROGRESS_MAX_ENTRIES,
      });
    }
  } catch (_) {
    progressStore = null;
  }

  /**
   * 一覧のスクロール位置を現在パスに紐づけて記憶する。
   * hash 変更後はブラウザが先に scrollY を動かすことがあるため、
   * 遷移中は lock してクリック時点の値を守る。
   */
  function saveCurrentBrowseScroll(forceY) {
    if (!els.browseView || els.browseView.hidden) return;
    if (els.readerView && !els.readerView.hidden) return;
    if (!current) return;
    if (browseScrollSaveLocked && typeof forceY !== "number") return;
    const key = current.path || "";
    const y =
      typeof forceY === "number" ? forceY : window.scrollY || 0;
    // hash 遷移直後の 0 で、既に持っている有意な位置を消さない
    if (
      typeof forceY !== "number" &&
      y === 0 &&
      browseScrollByPath.has(key) &&
      browseScrollByPath.get(key) > 0
    ) {
      return;
    }
    browseScrollByPath.set(key, y);
  }

  function scheduleSaveBrowseScroll() {
    if (browseScrollSaveRaf) return;
    browseScrollSaveRaf = requestAnimationFrame(() => {
      browseScrollSaveRaf = 0;
      saveCurrentBrowseScroll();
    });
  }

  /** 一覧サムネイル（表紙変換）を使うか。既定オフ。 */
  function withCoverSize(url) {
    if (!url) return url;
    if (/[?&]w=\d+/.test(url)) return url;
    return url + (url.includes("?") ? "&" : "?") + "w=240";
  }

  /** 一覧サムネイル（表紙変換）を使うか。既定オフ。 */
  function thumbsEnabled() {
    return !!(els.thumbsToggle && els.thumbsToggle.checked);
  }

  /**
   * 横スクロール中か。class は showReader / setScrollAxis が localStorage と同期する。
   */
  function isReaderHorizontal() {
    return document.body.classList.contains("is-reader-horizontal");
  }

  function getStoredScrollAxis() {
    const normalize = RQ.normalizeReaderScrollAxis
      ? RQ.normalizeReaderScrollAxis
      : function (v) {
          return v === "horizontal" ? "horizontal" : "vertical";
        };
    try {
      return normalize(localStorage.getItem(STORAGE_SCROLL_AXIS));
    } catch (_) {
      return "vertical";
    }
  }

  function getStoredReadingDirection() {
    try {
      return localStorage.getItem(STORAGE_READING_DIRECTION) === "ltr"
        ? "ltr"
        : "rtl";
    } catch (_) {
      return "rtl";
    }
  }

  function isReaderLtr() {
    return document.body.classList.contains("is-reader-ltr");
  }

  function readerSettingsRadios(name) {
    return document.querySelectorAll(
      `#readerSettingsDialog input[name="${name}"]`
    );
  }

  function syncReaderSettingsControls() {
    const axis = getStoredScrollAxis();
    const fit = getStoredPageFit();
    const direction = getStoredReadingDirection();
    readerSettingsRadios("readerScrollAxis").forEach((input) => {
      input.checked = input.value === axis;
    });
    readerSettingsRadios("readerPageFit").forEach((input) => {
      input.checked = input.value === fit;
    });
    readerSettingsRadios("readerDirection").forEach((input) => {
      input.checked = input.value === direction;
    });
    if (els.readerDirectionGroup) {
      els.readerDirectionGroup.disabled = axis !== "horizontal";
    }
  }

  /**
   * 読み方向を反映し、モーダルの選択状態を同期する。
   * @param {"vertical"|"horizontal"} axis
   */
  function applyScrollAxisClass(axis) {
    const horizontal = axis === "horizontal";
    document.body.classList.toggle("is-reader-horizontal", horizontal);
    syncReaderSettingsControls();
  }

  function applyReaderDirectionClass(direction) {
    document.body.classList.toggle("is-reader-ltr", direction === "ltr");
    syncReaderSettingsControls();
  }

  /**
   * 縦幅合わせ中か。class は showReader / setPageFit が localStorage と同期する。
   */
  function isReaderFitHeight() {
    return document.body.classList.contains("is-reader-fit-height");
  }

  function isReaderCompactHorizontalWidth() {
    return isReaderHorizontal() && !isReaderFitHeight() &&
      window.matchMedia("(orientation: landscape) and (max-height: 600px)").matches;
  }

  function readerViewportHeight() {
    const visualHeight =
      window.visualViewport && Number(window.visualViewport.height);
    return visualHeight > 0 ? visualHeight : window.innerHeight || 600;
  }

  function getStoredPageFit() {
    const normalize = RQ.normalizeReaderPageFit
      ? RQ.normalizeReaderPageFit
      : function (v) {
          return v === "height" ? "height" : "width";
        };
    try {
      return normalize(localStorage.getItem(STORAGE_PAGE_FIT));
    } catch (_) {
      return "width";
    }
  }

  /**
   * 合わせ方と表示可能な高さを反映し、モーダルの選択状態を同期する。
   * @param {"width"|"height"} fit
   */
  function applyPageFitClass(fit) {
    const height = fit === "height";
    document.body.classList.toggle("is-reader-fit-height", height);
    const bar = (els.readerBar && els.readerBar.offsetHeight) || 0;
    const viewH = Math.max(120, readerViewportHeight() - bar);
    document.body.style.setProperty("--reader-fit-height", `${viewH}px`);
    syncReaderSettingsControls();
  }

  /**
   * ライト/ダーク適用。設定画面と同じ data-theme / localStorage キー。
   * @param {"light"|"dark"} theme
   */
  function applyTheme(theme) {
    if (theme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    if (els.themeToggle) {
      // ダーク中は太陽（ライトへ）、ライト中は月（ダークへ）
      const glyph = els.themeToggle.querySelector(".icon-glyph");
      const icon = theme === "dark" ? "☀️" : "🌙";
      if (glyph) glyph.textContent = icon;
      else els.themeToggle.textContent = icon;
      els.themeToggle.title =
        theme === "dark" ? "ライトモード" : "ダークモード";
      els.themeToggle.setAttribute(
        "aria-label",
        theme === "dark" ? "ライトモードに切替" : "ダークモードに切替"
      );
    }
  }

  function getStoredTheme() {
    try {
      return localStorage.getItem(STORAGE_THEME) === "dark" ? "dark" : "light";
    } catch (_) {
      return "light";
    }
  }

  function toggleTheme() {
    const next = getStoredTheme() === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(STORAGE_THEME, next);
    } catch (_) {
      /* ignore */
    }
    applyTheme(next);
  }

  function parseHash() {
    const route = RQ.parseReviewHash
      ? RQ.parseReviewHash(location.hash)
      : { mode: "browse", path: "", pageIndex: null };
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    const sort = params.get("sort");
    return {
      ...route,
      query: (params.get("q") || "").trim(),
      sort: ["name-asc", "name-desc", "mtime-desc", "mtime-asc"].includes(sort)
        ? sort : "name-asc",
    };
  }

  function browseHash(path, query = "", sort = parseHash().sort) {
    const params = new URLSearchParams({ path: path || "" });
    if (query) params.set("q", query);
    if (sort !== "name-asc") params.set("sort", sort);
    return `#${params.toString()}`;
  }

  /**
   * ハッシュを更新する。
   * @param {"browse"|"read"} mode
   * @param {string} path
   * @param {{ replace?: boolean, pageIndex?: number, query?: string, sort?: string }} [opts] replace=true なら履歴を積まず上書き（葉→リーダー自動遷移用）。
   *   pageIndex は画像カードからの明示ページ（0 も進捗より優先）。
   */
  function setHash(mode, path, opts) {
    const pageIndex =
      opts && typeof opts.pageIndex === "number" ? opts.pageIndex : undefined;
    const hash = mode === "browse"
      ? browseHash(path, opts?.query || "", opts?.sort || parseHash().sort)
      : RQ.buildReviewHash
        ? RQ.buildReviewHash(mode, path || "", pageIndex)
        : "";
    const url = location.pathname + location.search + hash;
    if (location.hash === hash && !opts?.replace) return;
    if (opts && opts.replace) {
      history.replaceState(null, "", url);
    } else if (location.hash !== hash) {
      history.pushState(null, "", url);
    }
  }

  function parentPathOf(relPath) {
    if (!relPath) return "";
    const parts = relPath.split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
  }

  /**
   * from → to が一覧の「上位へ戻る」遷移か（戻るスワイプ・親パンくず相当）。
   * popstate が来ない hash 遷移でもスクロール復元するために使う。
   */
  function isBrowseBackNavigation(fromPath, toPath) {
    const from = fromPath || "";
    const to = toPath || "";
    if (from === to) return false;
    if (to === "") return from !== "";
    return from.startsWith(to + "/");
  }

  /**
   * リーダー終了（「一覧へ」・Esc・下スワイプ共通）。
   * フォルダから自動突入したときは history.back() で戻るスワイプと同じ動作にする。
   */
  function closeReaderToList() {
    if (els.readerView.hidden) return;
    if (readerCanHistoryBack) {
      readerCanHistoryBack = false;
      restoreBrowseScrollOnNext = true;
      history.back();
      return;
    }
    const parent =
      current && current.parent != null
        ? current.parent
        : parentPathOf(parseHash().path);
    navigate("browse", parent, { restoreScroll: true });
  }

  function resetReaderTouch() {
    if (readerTouch?.dragging) {
      els.readerStage.classList.remove("is-swipe-dragging");
      els.readerStage.style.removeProperty("translate");
    }
    readerTouch = null;
  }

  function canSwipeCloseReader(gesture) {
    if (isReaderHorizontal()) {
      // 横スクロールが始まったジェスチャーはページ送りとして扱う。
      if (gesture && Math.abs(els.readerStage.scrollLeft - gesture.scrollAlong) > 2) return false;
    } else if (window.scrollY > 1) {
      // 縦読みでは先頭へ戻るスクロールを優先する。
      return false;
    }
    return readerMobileLayout.matches &&
      (window.visualViewport?.scale ?? 1) <= 1.01;
  }

  function startReaderTouch(ev) {
    resetReaderTouch();
    if (
      ev.touches.length !== 1 ||
      els.readerView.hidden ||
      !els.loadingOverlay.hidden ||
      !els.pages.contains(ev.target) ||
      !ev.target.matches(".page-slot.is-loaded img")
    ) return;

    const touch = ev.touches[0];
    const startAt = performance.now();
    readerTouch = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      scrollAlong: getReaderScrollAlong(),
      startAt,
      canTap: startAt - lastReaderScrollAt >= READER_TAP_SCROLL_PAUSE,
      canSwipe: canSwipeCloseReader(),
      dragging: false,
    };
  }

  function moveReaderTouch(ev) {
    const gesture = readerTouch;
    if (!gesture) return;
    const touch = ev.touches[0];
    if (ev.touches.length !== 1 || touch.identifier !== gesture.id) {
      resetReaderTouch();
      return;
    }
    const dx = Math.abs(touch.clientX - gesture.x);
    const dy = touch.clientY - gesture.y;
    if (!gesture.dragging && Math.max(dx, Math.abs(dy)) < READER_TOUCH_MOVE_DISTANCE) return;
    if (!gesture.canSwipe || (!ev.cancelable && !isReaderHorizontal()) || !canSwipeCloseReader(gesture)) {
      resetReaderTouch();
      return;
    }
    if (!gesture.dragging) {
      if (dy <= dx * READER_SWIPE_VERTICAL_RATIO) {
        resetReaderTouch();
        return;
      }
      gesture.dragging = true;
      els.readerStage.classList.add("is-swipe-dragging");
    }
    // 横読みは touch-action: pan-x なので、キャンセル不可の縦移動にも追従できる。
    if (ev.cancelable) ev.preventDefault();
    const offset = Math.min(160, Math.max(0, dy * 0.75));
    els.readerStage.style.translate = `0 ${offset}px`;
  }

  function endReaderTouch(ev) {
    const gesture = readerTouch;
    if (!gesture) return;
    resetReaderTouch();
    const touch = ev.changedTouches[0];
    if (ev.touches.length || touch.identifier !== gesture.id) return;
    const dx = Math.abs(touch.clientX - gesture.x);
    const dy = touch.clientY - gesture.y;
    if (gesture.dragging) {
      if (dy >= READER_SWIPE_CLOSE_DISTANCE && dy > dx * READER_SWIPE_VERTICAL_RATIO &&
          canSwipeCloseReader(gesture)) {
        closeReaderToList();
      }
      return;
    }
    if (
      gesture.canTap &&
      performance.now() - gesture.startAt <= READER_TAP_MAX_DURATION &&
      Math.max(dx, Math.abs(dy)) < READER_TOUCH_MOVE_DISTANCE &&
      lastReaderScrollAt <= gesture.startAt &&
      Math.abs(getReaderScrollAlong() - gesture.scrollAlong) <= 1
    ) {
      // メニュー表示後、同じ位置のボタンに合成 click が届くのを防ぐ。
      if (ev.cancelable) ev.preventDefault();
      toggleReaderBar();
    }
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderCrumbs(relPath) {
    const parts = relPath ? relPath.split("/").filter(Boolean) : [];
    const nodes = [];
    nodes.push(
      `<a href="${escapeHtml(browseHash(""))}" data-path="">ルート</a>`
    );
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const qs = browseHash(acc);
      nodes.push(
        `<span class="sep">/</span><a href="${escapeHtml(qs)}" data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`
      );
    }
    els.crumbs.innerHTML = nodes.join("");
  }

  /**
   * 読み込み中オーバーレイの表示切替。
   * 連打で古い syncFromHash が終わっても、新しい要求が生きていれば消さない。
   * @param {boolean} visible
   */
  function setLoadingOverlay(visible) {
    const el = els.loadingOverlay;
    if (!el) return;
    el.hidden = !visible;
    el.setAttribute("aria-hidden", visible ? "false" : "true");
  }

  function fetchBrowse(relPath, { mode, query, sort }) {
    if (browseAbort) browseAbort.abort();
    browseAbort = new AbortController();
    const qs = new URLSearchParams({ path: relPath || "" });
    if (mode === "browse") {
      if (query) qs.set("q", query);
      qs.set("sort", sort);
    }
    // サーバー側の表紙探索も thumbs 連動（オフ時は子 readdir を省略）
    if (thumbsEnabled()) qs.set("thumbs", "1");
    return fetch(`/review/api/browse?${qs.toString()}`, {
      headers: { Accept: "application/json" },
      signal: browseAbort.signal,
    }).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      return res.json();
    });
  }

  function showBrowse() {
    els.browseView.hidden = false;
    els.readerView.hidden = true;
    document.body.classList.remove(
      "is-reading",
      "is-reader-horizontal",
      "is-reader-fit-height",
      "is-reader-ltr"
    );
    document.body.style.removeProperty("--reader-fit-height");
  }

  function showReader() {
    els.browseView.hidden = true;
    els.readerView.hidden = false;
    els.readerBar.hidden = false;
    document.body.classList.add("is-reading");
    applyScrollAxisClass(getStoredScrollAxis());
    applyPageFitClass(getStoredPageFit());
    applyReaderDirectionClass(getStoredReadingDirection());
  }

  /**
   * 一覧表示時のスクロール制御。
   * - 前進: 先頭へ
   * - 戻るスワイプ / 明示 restore: 保存位置へ
   * - 同一パス再描画: 位置維持
   */
  function resetBrowseScroll() {
    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
  }

  function applyBrowseScroll(pathKey) {
    const key = pathKey || "";
    browseScrollSaveLocked = false;
    if (restoreBrowseScrollOnNext) {
      const y = browseScrollByPath.has(key) ? browseScrollByPath.get(key) : 0;
      restoreBrowseScrollOnNext = false;
      keepBrowseScrollOnNext = false;
      const apply = () => window.scrollTo({ top: y, left: 0, behavior: "auto" });
      apply();
      requestAnimationFrame(() => {
        apply();
        requestAnimationFrame(apply);
      });
      return;
    }
    if (keepBrowseScrollOnNext) {
      keepBrowseScrollOnNext = false;
      return;
    }
    resetBrowseScroll();
  }

  /**
   * 進行中の一覧チャンク描画を止める（別フォルダへ遷移したとき）。
   */
  function cancelBrowseChunkRender() {
    browseRenderToken += 1;
    if (browseChunkRaf) {
      cancelAnimationFrame(browseChunkRaf);
      browseChunkRaf = 0;
    }
  }

  /**
   * フォルダ 1 件分の HTML（カード or テキスト行）。
   * @param {object} d
   * @param {boolean} showThumbs
   * @returns {string}
   */
  function dirEntryHtml(d, showThumbs) {
    const badge = d.readable
      ? `<span class="badge">読める</span>`
      : d.imageCount
        ? `<span class="badge muted">${d.imageCount}枚</span>`
        : "";
    const href = escapeHtml(browseHash(d.path));
    const modified = Number.isFinite(d.mtimeMs)
      ? `<span class="list-meta modified-date">更新: ${escapeHtml(new Date(d.mtimeMs).toLocaleString("ja-JP"))}</span>`
      : "";
    if (showThumbs) {
      const cover = d.coverUrl
        ? `<img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withCoverSize(d.coverUrl))}" alt="" />`
        : `<div class="cover placeholder" aria-hidden="true"></div>`;
      return `
          <a class="card" href="${href}" data-path="${escapeHtml(d.path)}">
            ${cover}
            <div class="card-body">
              <div class="card-title">${escapeHtml(d.name)}</div>
              ${modified}
              ${badge}
            </div>
          </a>`;
    }
    // テキスト行のみ。img を置かないので WebP 変換リクエストが発生しない
    return `
          <a class="list-row" href="${href}" data-path="${escapeHtml(d.path)}">
            <div class="card-title">${escapeHtml(d.name)}</div>
            ${modified}
            ${badge || `<span class="list-meta folder-kind">フォルダ</span>`}
          </a>`;
  }

  /**
   * 直下画像プレビュー / ヒント行の HTML（dirs の後に一度だけ付与）。
   * 混在フォルダは thumbs に関係なく「直下を読む」導線を出す（OFF だとカードが無く読めなかった）。
   * @param {object} data
   * @param {boolean} showThumbs
   * @returns {string}
   */
  function browseTailHtml(data, showThumbs) {
    const parts = [];
    const notice = RQ.truncationNotice ? RQ.truncationNotice(data) : "";
    if (notice) {
      parts.push(`<p class="more-hint">${escapeHtml(notice)}</p>`);
    }
    if (data.images.length && (data.dirCount ?? data.dirs.length)) {
      parts.push(`
        <button type="button" class="read-inline" data-read-path="${escapeHtml(data.path || "")}">
          直下の画像 ${data.images.length} 枚を読む
        </button>`);
    }
    if (showThumbs) {
      data.images.slice(0, 48).forEach((img, i) => {
        parts.push(`
          <button type="button" class="card image-card" data-read-path="${escapeHtml(data.path || "")}" data-read-index="${i}">
            <img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withCoverSize(img.url))}" alt="${escapeHtml(img.name)}" />
            <div class="card-body">
              <div class="card-title">${escapeHtml(img.name)}</div>
            </div>
          </button>`);
      });
      if (data.images.length > 48) {
        parts.push(`<p class="more-hint">他 ${data.images.length - 48} 枚</p>`);
      }
    }
    return parts.join("");
  }

  function bindBrowseActions() {
    els.dirGrid.querySelectorAll("[data-read-path]").forEach((btn) => {
      if (btn.dataset.bound === "1") return;
      btn.dataset.bound = "1";
      btn.addEventListener("click", () => {
        const path = btn.getAttribute("data-read-path") || "";
        const raw = btn.getAttribute("data-read-index");
        const opts = {};
        if (raw != null && raw !== "") {
          const n = Number(raw);
          if (Number.isFinite(n) && n >= 0) opts.pageIndex = n;
        }
        navigate("read", path, opts);
      });
    });
  }

  /**
   * 一覧を先頭即時＋ rAF チャンクで描画する。
   * 大量フォルダでも先頭が見えた時点で操作可能にし、完了後にスクロール復元を再適用する。
   */
  function renderBrowse(data) {
    cancelBrowseChunkRender();
    const token = browseRenderToken;

    current = data;
    renderCrumbs(data.path || "");
    els.btnBack.hidden = !data.path;
    els.btnBack.onclick = () => {
      // 戻るスワイプと同じく履歴を戻し、親のスクロール位置を再現する
      restoreBrowseScrollOnNext = true;
      if (window.history.length > 1) {
        history.back();
        return;
      }
      navigate("browse", data.parent || "", { restoreScroll: true });
    };

    const query = parseHash().query;
    const matched = data.matchedDirCount ?? data.dirs.length;
    const messages = [];
    if (query && !matched) messages.push("一致するフォルダがありません。");
    else if (query) messages.push(`${matched} 件のフォルダが一致しました。`);
    if (data.dirTruncated) {
      messages.push(`先頭 ${data.dirs.length} 件を表示しています（全 ${matched} 件）。検索で絞り込めます。`);
    }
    els.browseStatus.textContent = messages.join(" ");
    if (!data.dirs.length && !data.images.length) {
      if (!messages.length) els.browseStatus.textContent = "このフォルダは空です。";
      els.dirGrid.innerHTML = "";
      els.dirGrid.className = "grid";
      applyBrowseScroll(data.path || "");
      return;
    }

    const showThumbs = thumbsEnabled();
    els.dirGrid.className = showThumbs ? "grid" : "list";

    const dirs = data.dirs;
    const pathKey = data.path || "";
    // 戻る復元フラグは先頭描画前に一度だけ消費する（チャンク完了時は保存 Y を再適用）
    const needRestoreAfterChunks = restoreBrowseScrollOnNext;
    const restoreY = needRestoreAfterChunks
      ? browseScrollByPath.has(pathKey)
        ? browseScrollByPath.get(pathKey)
        : 0
      : 0;
    const keepScroll = keepBrowseScrollOnNext;

    const firstEnd = Math.min(BROWSE_CHUNK_FIRST, dirs.length);
    const firstHtml = [];
    for (let i = 0; i < firstEnd; i++) {
      firstHtml.push(dirEntryHtml(dirs[i], showThumbs));
    }
    const tailReady = firstEnd >= dirs.length;
    els.dirGrid.innerHTML =
      firstHtml.join("") + (tailReady ? browseTailHtml(data, showThumbs) : "");
    if (tailReady) bindBrowseActions();

    applyBrowseScroll(pathKey);

    if (firstEnd >= dirs.length) return;

    let offset = firstEnd;

    function appendChunk() {
      if (token !== browseRenderToken) return;
      browseChunkRaf = 0;
      const end = Math.min(offset + BROWSE_CHUNK_STEP, dirs.length);
      const chunk = [];
      for (let i = offset; i < end; i++) {
        chunk.push(dirEntryHtml(dirs[i], showThumbs));
      }
      offset = end;
      const done = offset >= dirs.length;
      if (done) chunk.push(browseTailHtml(data, showThumbs));
      els.dirGrid.insertAdjacentHTML("beforeend", chunk.join(""));
      if (done) bindBrowseActions();

      if (!done) {
        browseChunkRaf = requestAnimationFrame(appendChunk);
        return;
      }

      // チャンク完了後に戻る復元を再適用（途中フレームではユーザー操作を邪魔しない）
      if (needRestoreAfterChunks && !keepScroll) {
        const apply = () =>
          window.scrollTo({ top: restoreY, left: 0, behavior: "auto" });
        apply();
        requestAnimationFrame(() => {
          if (token !== browseRenderToken) return;
          apply();
        });
      }
    }

    browseChunkRaf = requestAnimationFrame(appendChunk);
  }

  function destroyReader() {
    resetReaderTouch();
    lastReaderScrollAt = -Infinity;
    if (resumeScrollTimer) {
      window.clearTimeout(resumeScrollTimer);
      resumeScrollTimer = 0;
    }
    pageLoadQueue.clear();
    clearReaderScrollTracking();
    clearReaderResizeTracking();
    closeReaderSettings();
    closeReaderPageJump();
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
    els.pages.innerHTML = "";
    els.readerEnd.hidden = true;
    els.readerEnd.style.width = "";
    if (els.readerTruncate) {
      els.readerTruncate.hidden = true;
      els.readerTruncate.textContent = "";
    }
    readerImages = [];
    readerRelPath = "";
    pageAlongSizes = [];
    winStart = 0;
    winEnd = 0;
    useReaderWindow = false;
    readerPinGen += 1;
  }

  function saveProgress(relPath, index) {
    try {
      if (progressStore) progressStore.save(relPath, index);
      else localStorage.setItem(STORAGE_PROGRESS + relPath, String(index));
    } catch (_) {
      /* private mode 等 */
    }
  }

  function loadProgress(relPath) {
    try {
      if (progressStore) return progressStore.load(relPath);
      const v = Number(localStorage.getItem(STORAGE_PROGRESS + relPath));
      return Number.isFinite(v) && v >= 0 ? v : 0;
    } catch (_) {
      return 0;
    }
  }

  function updateProgressLabel(index, total) {
    els.readerProgress.textContent = `${index + 1} / ${total}`;
    els.readerProgress.setAttribute("aria-label", `${index + 1} / ${total}ページ。ページへ移動`);
  }

  function applyTruncationBanner(data) {
    const msg = RQ.truncationNotice ? RQ.truncationNotice(data) : "";
    if (!els.readerTruncate) return;
    els.readerTruncate.hidden = !msg;
    els.readerTruncate.textContent = msg;
  }

  /**
   * スロットへ画像を1回だけ挿入する。
   * @param {HTMLElement} slot
   * @param {() => void} [onSettled] load/error 後
   */
  function loadPageSlot(slot, onSettled) {
    if (
      !slot ||
      !slot.isConnected ||
      slot.querySelector("img") ||
      slot.dataset.loading === "1"
    ) {
      if (onSettled) onSettled();
      return;
    }
    const src = slot.getAttribute("data-src");
    if (!src) {
      if (onSettled) onSettled();
      return;
    }
    slot.dataset.loading = "1";
    const im = document.createElement("img");
    im.src = src;
    im.alt = "";
    im.decoding = "async";
    const settle = () => {
      if (slot.isConnected) {
        const figure = slot.closest(".page");
        const anchor = captureReaderAnchor();
        slot.classList.add("is-loaded");
        // 未読ページ用の予約幅/高さを実画像のサイズへ解放する。解放で
        // 前後ページが動くため、現在ページの基準辺を同じ画面位置へ戻す。
        slot.style.height = "";
        slot.style.width = "";
        if (figure && figure.isConnected) {
          const i = Number(figure.dataset.index);
          const size = pageAlongSize(figure);
          if (Number.isFinite(i) && size > 0) pageAlongSizes[i] = size;
        }
        refreshReaderSpacers();
        refreshReaderEndWidth();
        restoreReaderAnchor(anchor);
      }
      if (onSettled) onSettled();
    };
    im.addEventListener("load", settle, { once: true });
    im.addEventListener(
      "error",
      () => {
        if (slot.isConnected) {
          slot.classList.add("error");
          slot.insertAdjacentHTML(
            "beforeend",
            `<span class="err-msg">読み込み失敗</span>`
          );
        }
        settle();
      },
      { once: true }
    );
    slot.appendChild(im);
  }

  /**
   * 横は #readerStage、縦は window。進捗・仮想化・キー移動のスクロール根を揃える。
   */
  function getReaderScrollRoot() {
    return isReaderHorizontal() && els.readerStage ? els.readerStage : window;
  }

  function getReaderScrollAlong() {
    const root = getReaderScrollRoot();
    return root === window ? window.scrollY : root.scrollLeft;
  }

  function setReaderScrollAlong(along) {
    const v = Math.max(0, along);
    const root = getReaderScrollRoot();
    if (root === window) {
      window.scrollTo({ top: v, left: 0, behavior: "auto" });
    } else {
      root.scrollLeft = along;
    }
  }

  /**
   * 横スクロールで要素を画面上の右方向へ動かしたい量。
   * 右開き（direction: rtl）では先頭付近で scrollLeft の増加がクランプされ、
   * 減少（負値）で次ページへ進む。極性は都度 16px 試し打ちする。
   * @param {number} wantScreenDelta 正ならページを画面上で右へ動かす
   */
  function applyHorizontalScrollForScreenDelta(wantScreenDelta) {
    if (!els.readerStage || !Number.isFinite(wantScreenDelta)) return;
    if (Math.abs(wantScreenDelta) < 0.5) return;
    const stage = els.readerStage;
    const probe = stage.querySelector(".page") || stage;
    const sl0 = stage.scrollLeft;
    const x0 = probe.getBoundingClientRect().left;
    const step = 16;
    stage.scrollLeft = sl0 + step;
    let x1 = probe.getBoundingClientRect().left;
    let dSL = stage.scrollLeft - sl0;
    if (dSL === 0) {
      stage.scrollLeft = sl0 - step;
      x1 = probe.getBoundingClientRect().left;
      dSL = stage.scrollLeft - sl0;
    }
    stage.scrollLeft = sl0;
    if (dSL === 0) return;
    const dxPerSl = (x1 - x0) / dSL;
    if (!Number.isFinite(dxPerSl) || Math.abs(dxPerSl) < 1e-6) return;
    stage.scrollLeft = sl0 + wantScreenDelta / dxPerSl;
  }

  function pageAlongSize(el) {
    return isReaderHorizontal() ? el.offsetWidth : el.offsetHeight;
  }

  function pageAlongViewportEdge(el) {
    const rect = el.getBoundingClientRect();
    // 横は読み方向に応じた開始辺（右開きは右、左開きは左）。
    if (isReaderHorizontal()) return isReaderLtr() ? rect.left : rect.right;
    return rect.top;
  }

  /**
   * 画像の到着や予約サイズの解放でレイアウトが変わっても、現在ページの
   * 読み始め側（横は右辺、縦は上辺）を画面内の同じ位置へ戻す。
   * @returns {{ element: Element|null, edge: number|null }}
   */
  function captureReaderAnchor() {
    const element = els.pages
      ? els.pages.querySelector(`.page[data-index="${lastVisibleIndex}"]`)
      : null;
    return {
      element,
      edge: element ? pageAlongViewportEdge(element) : null,
    };
  }

  /** @param {{ element: Element|null, edge: number|null }} anchor */
  function restoreReaderAnchor(anchor) {
    if (
      !anchor ||
      !anchor.element ||
      !anchor.element.isConnected ||
      typeof anchor.edge !== "number"
    ) {
      return;
    }
    const edgeAfter = pageAlongViewportEdge(anchor.element);
    if (!Number.isFinite(edgeAfter)) return;
    if (isReaderHorizontal()) {
      applyHorizontalScrollForScreenDelta(anchor.edge - edgeAfter);
    } else {
      // ブラウザのscroll anchoringやスクロール範囲の変化によって、
      // layout後のscrollYは既に補正されていることがある。現在位置へ
      // 残った画面上の差分だけ足し、補正前のscroll値へ巻き戻さない。
      setReaderScrollAlong(getReaderScrollAlong() + edgeAfter - anchor.edge);
    }
  }

  /**
   * 現在ページ判定の基準線。縦はスティッキーバー直下、横（右開き）はステージ右端。
   */
  function readerViewportAnchor() {
    if (isReaderHorizontal() && els.readerStage) {
      const rect = els.readerStage.getBoundingClientRect();
      return isReaderLtr() ? rect.left + 4 : rect.right - 4;
    }
    return ((els.readerBar && els.readerBar.offsetHeight) || 0) + 4;
  }

  function toggleReaderBar() {
    syncReaderProgressFromScroll();
    const anchor = captureReaderAnchor();
    const size = anchor.element ? pageAlongSize(anchor.element) : 0;
    // 縦幅合わせで画像が伸縮しても、ページ内の同じ位置を表示する。
    const offsetRatio = size > 0 ? (anchor.edge - readerViewportAnchor()) / size : 0;

    els.readerBar.hidden = !els.readerBar.hidden;
    applyPageFitClass(getStoredPageFit());
    clearPageSlotInlineSizes();
    pageAlongSizes = [];
    refreshReaderSpacers();
    refreshReaderEndWidth();
    if (anchor.element) {
      anchor.edge = readerViewportAnchor() + offsetRatio * pageAlongSize(anchor.element);
      restoreReaderAnchor(anchor);
    }
    syncReaderProgressFromScroll();
  }

  function readerPageGap() {
    if (!els.pages) return 8;
    const style = getComputedStyle(els.pages);
    const raw = isReaderHorizontal()
      ? style.columnGap || style.gap
      : style.rowGap || style.gap;
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : 8;
  }

  /**
   * 未ロードページの進行方向サイズ。
   * 縦・横幅合わせ: 列幅×1.5。縦・縦幅合わせ: ビューポート高さ−バー。
   * 横・横幅合わせ: ステージ幅と高さ×2/3の小さい方。
   * 横・縦幅合わせ: 高さ×2/3（aspect 2/3 の幅見積もり）。
   */
  function estimatedPageAlongSize() {
    if (isReaderHorizontal()) {
      const measuredHeight =
        (els.readerStage && els.readerStage.clientHeight) ||
        (els.pages && els.pages.clientHeight) ||
        0;
      const bar = (els.readerBar && els.readerBar.offsetHeight) || 0;
      const fallbackHeight = Math.max(120, readerViewportHeight() - bar);
      const estimatedWidth = Math.round((measuredHeight > 0 ? measuredHeight : fallbackHeight) * (2 / 3));
      if (isReaderFitHeight()) return estimatedWidth;
      const stageWidth = (els.readerStage && els.readerStage.clientWidth) || window.innerWidth || 400;
      return isReaderCompactHorizontalWidth()
        ? Math.max(1, Math.min(Math.round(stageWidth), estimatedWidth))
        : Math.max(1, Math.round(stageWidth));
    }
    if (isReaderFitHeight()) {
      const bar = (els.readerBar && els.readerBar.offsetHeight) || 0;
      return Math.max(120, readerViewportHeight() - bar);
    }
    const w =
      (els.pages && els.pages.clientWidth) ||
      Math.min(window.innerWidth || 400, 920);
    return Math.round(w * 1.5);
  }

  function spacerPixelAlong(from, toExclusive) {
    const count = Math.max(0, toExclusive - from);
    if (count === 0) return 0;
    const fallback = estimatedPageAlongSize();
    const sum = RQ.sumHeights
      ? RQ.sumHeights(pageAlongSizes, from, toExclusive, fallback)
      : count * fallback;
    return sum + Math.max(0, count - 1) * readerPageGap();
  }

  /**
   * 横読みの末尾が画面右端まで移動できるよう、読了表示の
   * 外側幅を補う。width は全体幅（グローバル box-sizing: border-box）で扱う。
   */
  function refreshReaderEndWidth() {
    const end = els.readerEnd;
    const stage = els.readerStage;
    if (
      !end ||
      !stage ||
      end.hidden ||
      !readerImages.length ||
      !isReaderHorizontal() ||
      (!isReaderFitHeight() && !isReaderCompactHorizontalWidth())
    ) {
      if (end) end.style.width = "";
      return;
    }
    const stageWidth = stage.clientWidth;
    if (stageWidth <= 0) return;

    // 一度自然幅へ戻して offsetWidth から padding 込みの外側幅を得る。
    end.style.width = "";
    const naturalOuterWidth = end.offsetWidth;
    const lastIndex = readerImages.length - 1;
    const lastPage = els.pages.querySelector(
      `.page[data-index="${lastIndex}"]`
    );
    const renderedWidth = lastPage ? pageAlongSize(lastPage) : 0;
    const knownWidth = pageAlongSizes[lastIndex];
    const lastPageWidth =
      renderedWidth > 0
        ? renderedWidth
        : Number.isFinite(knownWidth) && knownWidth > 0
          ? knownWidth
          : estimatedPageAlongSize();
    const requiredOuterWidth = Math.max(0, stageWidth - lastPageWidth);
    if (requiredOuterWidth > naturalOuterWidth) {
      end.style.width = `${Math.ceil(requiredOuterWidth)}px`;
    }
  }

  function createPageFigure(img, index) {
    const figure = document.createElement("figure");
    figure.className = "page";
    figure.dataset.index = String(index);
    figure.innerHTML = `
        <div class="page-slot" data-src="${escapeHtml(img.url)}">
          <span class="page-num">${index + 1}</span>
        </div>`;
    const slot = figure.querySelector(".page-slot");
    const known = pageAlongSizes[index];
    if (slot && isReaderHorizontal() && (isReaderFitHeight() || isReaderCompactHorizontalWidth())) {
      // 横読みでは未ロード img の max-content 幅が 0 になるため、
      // 既知の実測幅を優先し、未計測でも正の推定幅を予約する。
      const reserved =
        Number.isFinite(known) && known > 0
          ? known
          : estimatedPageAlongSize();
      if (Number.isFinite(reserved) && reserved > 0) {
        slot.style.width = `${reserved}px`;
      }
    } else if (slot && !isReaderHorizontal() && isReaderFitHeight()) {
      const reserved =
        Number.isFinite(known) && known > 0
          ? known
          : estimatedPageAlongSize();
      if (Number.isFinite(reserved) && reserved > 0) {
        slot.style.height = `${reserved}px`;
      }
    } else if (slot && !isReaderHorizontal() && Number.isFinite(known) && known > 0) {
      // 横幅合わせでも、一度測った縦寸法は再表示時の予約に使う。
      slot.style.height = `${known}px`;
    }
    return figure;
  }

  function captureVisiblePageHeights() {
    els.pages.querySelectorAll(".page").forEach((el) => {
      const i = Number(el.dataset.index);
      const size = pageAlongSize(el);
      if (Number.isFinite(i) && size > 0) pageAlongSizes[i] = size;
    });
  }

  /**
   * 合わせ軸切替で残るインライン幅/高さは CSS より優先され、隙間や見切れの原因になる。
   */
  function clearPageSlotInlineSizes() {
    if (!els.pages) return;
    const pendingWidth = isReaderHorizontal() && (isReaderFitHeight() || isReaderCompactHorizontalWidth())
      ? estimatedPageAlongSize()
      : 0;
    const pendingHeight = !isReaderHorizontal() && isReaderFitHeight()
      ? estimatedPageAlongSize()
      : 0;
    els.pages.querySelectorAll(".page-slot").forEach((slot) => {
      // 軸・合わせ方の変更前の実測値は捨てるが、未読ページは幅0にしない。
      slot.style.width = pendingWidth > 0 && !slot.classList.contains("is-loaded")
        ? `${pendingWidth}px`
        : "";
      slot.style.height = pendingHeight > 0 && !slot.classList.contains("is-loaded")
        ? `${pendingHeight}px`
        : "";
    });
  }

  function refreshReaderSpacers() {
    if (!useReaderWindow) {
      readerSpacer("top", 0);
      readerSpacer("bottom", 0);
      return;
    }
    captureVisiblePageHeights();
    readerSpacer("top", spacerPixelAlong(0, winStart));
    readerSpacer("bottom", spacerPixelAlong(winEnd, readerImages.length));
  }

  function observeReaderPages() {
    ensurePageObserver();
    els.pages.querySelectorAll(".page").forEach((el) => {
      pageObserver.observe(el);
      el.dataset.observed = "1";
    });
  }

  function ensurePageObserver() {
    if (pageObserver) return;
    const horizontal = isReaderHorizontal();
    pageObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          pageLoadQueue.enqueue(entry.target.querySelector(".page-slot"));
        }
      },
      {
        root: horizontal && els.readerStage ? els.readerStage : null,
        rootMargin: horizontal ? "0px 200px" : "200px 0px",
        threshold: 0.01,
      }
    );
  }

  function applySpacerAlongSize(spacer, size) {
    if (isReaderHorizontal()) {
      spacer.style.width = `${size}px`;
      spacer.style.height = "";
    } else {
      spacer.style.height = `${size}px`;
      spacer.style.width = "";
    }
  }

  function readerSpacer(pos, height) {
    const selector = `.page-spacer[data-pos="${pos}"]`;
    let spacer = els.pages.querySelector(selector);
    if (height > 0) {
      if (!spacer) {
        spacer = document.createElement("div");
        spacer.className = "page-spacer";
        spacer.dataset.pos = pos;
        const firstPage = els.pages.querySelector(".page");
        const bottomSpacer = els.pages.querySelector(
          '.page-spacer[data-pos="bottom"]'
        );
        if (pos === "top" && firstPage) {
          els.pages.insertBefore(spacer, firstPage);
        } else if (pos === "top" && bottomSpacer) {
          els.pages.insertBefore(spacer, bottomSpacer);
        } else {
          els.pages.appendChild(spacer);
        }
      }
      applySpacerAlongSize(spacer, height);
    } else if (spacer) {
      spacer.remove();
    }
    return spacer;
  }

  function appendReaderPage(figure) {
    const bottomSpacer = els.pages.querySelector(
      '.page-spacer[data-pos="bottom"]'
    );
    if (bottomSpacer) els.pages.insertBefore(figure, bottomSpacer);
    else els.pages.appendChild(figure);
  }

  /**
   * 仮想化ウィンドウを描き直す。範囲が同じなら DOM を触らない（スクロールジャンプ防止）。
   * @param {number} center
   * @param {{ force?: boolean, preserveScroll?: boolean }} [opts]
   */
  function rebuildReaderWindow(center, opts) {
    const total = readerImages.length;
    if (!total) return;
    if (!useReaderWindow) {
      const hasPages = !!els.pages.querySelector(".page");
      if (hasPages && (!opts || !opts.force)) return;
      if (!hasPages) {
        if (pageObserver) pageObserver.disconnect();
        els.pages.innerHTML = "";
        const frag = document.createDocumentFragment();
        readerImages.forEach((img, i) => {
          frag.appendChild(createPageFigure(img, i));
        });
        els.pages.appendChild(frag);
        winStart = 0;
        winEnd = total;
      }
      observeReaderPages();
      return;
    }

    const range = RQ.readerWindowRange
      ? RQ.readerWindowRange(center, total, READER_WINDOW_RADIUS)
      : { start: 0, end: total };
    if (
      !(opts && opts.force) &&
      range.start === winStart &&
      range.end === winEnd &&
      els.pages.querySelector(".page")
    ) {
      return;
    }

    const preserveScroll = !!(opts && opts.preserveScroll);
    const alongBeforeScroll = getReaderScrollAlong();
    const anchorIndex = lastVisibleIndex;
    const anchorBefore = preserveScroll
      ? els.pages.querySelector(`.page[data-index="${anchorIndex}"]`)
      : null;
    const anchorEdge = anchorBefore ? pageAlongViewportEdge(anchorBefore) : null;
    captureVisiblePageHeights();
    const topH = spacerPixelAlong(0, range.start);
    const botH = spacerPixelAlong(range.end, total);

    const existingPages = Array.from(els.pages.querySelectorAll(".page"));
    existingPages.forEach((figure) => {
      const index = Number(figure.dataset.index);
      if (index < range.start || index >= range.end) {
        if (pageObserver) pageObserver.unobserve(figure);
        figure.remove();
      }
    });

    readerSpacer("top", topH);
    const firstPage = els.pages.querySelector(".page");
    if (!firstPage) {
      for (let i = range.start; i < range.end; i += 1) {
        appendReaderPage(createPageFigure(readerImages[i], i));
      }
    } else {
      const firstIndex = Number(firstPage.dataset.index);
      for (let i = range.start; i < firstIndex; i += 1) {
        els.pages.insertBefore(createPageFigure(readerImages[i], i), firstPage);
      }
      const pageEls = els.pages.querySelectorAll(".page");
      const lastPage = pageEls[pageEls.length - 1];
      const lastIndex = Number(lastPage.dataset.index);
      for (let i = lastIndex + 1; i < range.end; i += 1) {
        appendReaderPage(createPageFigure(readerImages[i], i));
      }
    }
    readerSpacer("bottom", botH);
    winStart = range.start;
    winEnd = range.end;
    observeReaderPages();
    if (preserveScroll) {
      const anchorAfter = els.pages.querySelector(
        `.page[data-index="${anchorIndex}"]`
      );
      const edgeAfter = anchorAfter ? pageAlongViewportEdge(anchorAfter) : null;
      if (
        isReaderHorizontal() &&
        typeof anchorEdge === "number" &&
        typeof edgeAfter === "number"
      ) {
        applyHorizontalScrollForScreenDelta(anchorEdge - edgeAfter);
      } else {
        const nextAlong =
          typeof anchorEdge === "number" && typeof edgeAfter === "number"
            ? getReaderScrollAlong() + edgeAfter - anchorEdge
            : alongBeforeScroll;
        setReaderScrollAlong(nextAlong);
      }
    }
  }

  /**
   * リーダー内のページ位置へ移動（smooth 禁止）。
   * 縦はスティッキーバー直下、横は右開きなのでステージ右端に合わせる。
   * @param {number} index
   */
  function scrollReaderToIndex(index) {
    refreshReaderEndWidth();
    if (
      useReaderWindow &&
      !els.pages.querySelector(`.page[data-index="${index}"]`)
    ) {
      rebuildReaderWindow(index, { force: true });
    }
    const target = els.pages.querySelector(`.page[data-index="${index}"]`);
    if (isReaderHorizontal() && els.readerStage) {
      const stage = els.readerStage;
      if (!target) {
        applyHorizontalScrollForScreenDelta(
          stage.getBoundingClientRect().right - stage.getBoundingClientRect().left
        );
        return;
      }
      const stageRect = stage.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      applyHorizontalScrollForScreenDelta(
        (isReaderLtr() ? stageRect.left : stageRect.right) -
          (isReaderLtr() ? targetRect.left : targetRect.right)
      );
      return;
    }
    if (!target) {
      setReaderScrollAlong(0);
      return;
    }
    const barH = (els.readerBar && els.readerBar.offsetHeight) || 0;
    const top =
      target.getBoundingClientRect().top + window.scrollY - barH;
    setReaderScrollAlong(top);
  }

  function goToReaderIndex(index) {
    const total = readerImages.length;
    if (!total) return;
    readerPinGen += 1;
    const next = Math.min(total - 1, Math.max(0, index | 0));
    lastVisibleIndex = next;
    rebuildReaderWindow(next, { preserveScroll: false });
    scrollReaderToIndex(next);
    updateProgressLabel(next, total);
    saveProgress(readerRelPath, next);
  }

  /**
   * 進捗表示用: 基準線を越えている最後のページを現在ページとする。
   * IntersectionObserver の ratio 競合だと、スクロール中に 1〜2 戻ることがあるため使わない。
   * 仮想化時は data-index（DOM 順ではない）を現在ページにする。
   */
  function syncReaderProgressFromScroll() {
    if (readerResizeActive || readerResizeRaf) return;
    const pageEls = els.pages.querySelectorAll(".page");
    if (!pageEls.length) return;
    const total = readerImages.length;
    const relPath = readerRelPath;
    const anchor = readerViewportAnchor();
    const horizontal = isReaderHorizontal();
    let currentIdx = Number(pageEls[0].dataset.index) || 0;
    for (let i = 0; i < pageEls.length; i++) {
      const edge = pageAlongViewportEdge(pageEls[i]);
      // 縦: 上辺が基準線を越えたら現在。横は読み始め辺が基準線に達したら現在。
      const passed = horizontal
        ? isReaderLtr()
          ? edge <= anchor
          : edge >= anchor
        : edge <= anchor;
      if (passed) currentIdx = Number(pageEls[i].dataset.index);
      else break;
    }
    if (currentIdx !== lastVisibleIndex) {
      lastVisibleIndex = currentIdx;
      updateProgressLabel(currentIdx, total);
      saveProgress(relPath, currentIdx);
    }
    if (!useReaderWindow) return;
    const margin = Math.max(4, Math.floor(READER_WINDOW_RADIUS / 4));
    if (
      lastVisibleIndex <= winStart + margin ||
      lastVisibleIndex >= winEnd - 1 - margin
    ) {
      rebuildReaderWindow(lastVisibleIndex, { preserveScroll: true });
    }
  }

  /** @type {number} */
  let readerScrollRaf = 0;
  /** @type {((ev?: Event) => void) | null} */
  let readerScrollHandler = null;
  /** @type {((ev: WheelEvent) => void) | null} */
  let readerWheelHandler = null;
  /** @type {number} */
  let readerResizeRaf = 0;
  /** @type {(() => void) | null} */
  let readerResizeHandler = null;
  /** @type {VisualViewport|null} */
  let readerVisualViewport = null;
  let readerResizeActive = false;
  /** @type {{width:number,height:number,visualWidth:number,visualHeight:number}|null} */
  let readerResizeSize = null;
  /** @type {{width:number,height:number,visualWidth:number,visualHeight:number}|null} */
  let readerResizePendingSize = null;

  function getReaderResizeSize() {
    const vv = window.visualViewport;
    const numberOrZero = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return {
      width: numberOrZero(window.innerWidth),
      height: numberOrZero(window.innerHeight),
      visualWidth: numberOrZero(vv && vv.width),
      visualHeight: numberOrZero(vv && vv.height),
    };
  }

  function isSameReaderResizeSize(a, b) {
    return (
      !!a &&
      !!b &&
      a.width === b.width &&
      a.height === b.height &&
      a.visualWidth === b.visualWidth &&
      a.visualHeight === b.visualHeight
    );
  }

  function readerResizeWidthChanged(a, b) {
    return (
      !a ||
      !b ||
      a.width !== b.width ||
      a.visualWidth !== b.visualWidth
    );
  }

  function clearReaderResizeTracking() {
    if (readerResizeRaf) {
      cancelAnimationFrame(readerResizeRaf);
      readerResizeRaf = 0;
    }
    if (readerResizeHandler) {
      window.removeEventListener("resize", readerResizeHandler);
      if (readerVisualViewport) {
        readerVisualViewport.removeEventListener("resize", readerResizeHandler);
      }
      readerResizeHandler = null;
      readerVisualViewport = null;
    }
    readerResizeSize = null;
    readerResizePendingSize = null;
    readerResizeActive = false;
  }

  function applyReaderResize() {
    readerResizeRaf = 0;
    const previousSize = readerResizeSize;
    const nextSize = readerResizePendingSize || getReaderResizeSize();
    readerResizePendingSize = null;
    readerResizeSize = nextSize;
    if (els.readerView.hidden || !readerImages.length) return;
    if (isSameReaderResizeSize(previousSize, nextSize)) return;

    const widthChanged = readerResizeWidthChanged(previousSize, nextSize);
    const verticalHeightOnly = !isReaderHorizontal() && !widthChanged;
    const preserveVerticalAnchor = verticalHeightOnly && isReaderFitHeight();
    // 縦読み・横幅合わせでは高さだけのviewport変化で画像寸法が変わらない。
    // キャッシュ再計算や強制スクロールを行わず、スクロール位置をそのまま保つ。
    if (verticalHeightOnly && !preserveVerticalAnchor) {
      syncReaderProgressFromScroll();
      return;
    }

    const anchor = preserveVerticalAnchor ? captureReaderAnchor() : null;
    readerResizeActive = true;
    try {
      applyPageFitClass(getStoredPageFit());
      clearPageSlotInlineSizes();
      // 画面外の旧推定値は新しいビューポートへ持ち越さず、表示中の
      // 実測値/予約値と新しい fallback からスペーサーを再計算する。
      pageAlongSizes = [];
      refreshReaderSpacers();
      refreshReaderEndWidth();
      if (preserveVerticalAnchor) {
        // 縦幅合わせは画像高さが変わるため、CSS反映前の同じfigureの
        // 画面位置を復元し、ページ途中の読み位置を維持する。
        restoreReaderAnchor(anchor);
      } else {
        // 幅変更（回転・実リサイズ）と横読みは従来どおり、現在ページを
        // 新しいviewport基準へ揃える。
        scrollReaderToIndex(lastVisibleIndex);
      }
    } finally {
      readerResizeActive = false;
    }
    syncReaderProgressFromScroll();
  }

  function scheduleReaderResize() {
    if (els.readerView.hidden || !readerImages.length) return;
    const nextSize = getReaderResizeSize();
    if (isSameReaderResizeSize(nextSize, readerResizePendingSize)) return;
    readerResizePendingSize = nextSize;
    if (readerResizeRaf) return;
    if (isSameReaderResizeSize(nextSize, readerResizeSize)) {
      readerResizePendingSize = null;
      return;
    }
    readerResizeRaf = requestAnimationFrame(applyReaderResize);
  }

  function bindReaderResizeTracking() {
    clearReaderResizeTracking();
    readerResizeSize = getReaderResizeSize();
    readerResizeHandler = scheduleReaderResize;
    window.addEventListener("resize", readerResizeHandler, { passive: true });
    if (window.visualViewport) {
      readerVisualViewport = window.visualViewport;
      readerVisualViewport.addEventListener("resize", readerResizeHandler, {
        passive: true,
      });
    }
  }

  function clearReaderScrollTracking() {
    if (readerScrollRaf) {
      cancelAnimationFrame(readerScrollRaf);
      readerScrollRaf = 0;
    }
    if (readerScrollHandler) {
      window.removeEventListener("scroll", readerScrollHandler);
      if (els.readerStage) {
        els.readerStage.removeEventListener("scroll", readerScrollHandler);
      }
      readerScrollHandler = null;
    }
    if (readerWheelHandler) {
      if (els.readerStage) {
        els.readerStage.removeEventListener("wheel", readerWheelHandler);
      }
      readerWheelHandler = null;
    }
  }

  /**
   * 縦は window、横は #readerStage。
   * ホイール下方向は次ページへ。右開きでは次が左なので scrollLeft を減らす。
   */
  function bindReaderScrollTracking() {
    clearReaderScrollTracking();
    readerScrollHandler = () => {
      lastReaderScrollAt = performance.now();
      if (readerScrollRaf) return;
      readerScrollRaf = requestAnimationFrame(() => {
        readerScrollRaf = 0;
        syncReaderProgressFromScroll();
      });
    };
    getReaderScrollRoot().addEventListener("scroll", readerScrollHandler, {
      passive: true,
    });
    if (isReaderHorizontal() && els.readerStage) {
      readerWheelHandler = (ev) => {
        if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return;
        ev.preventDefault();
        // 縦ホイールの下方向は論理的な次ページ。RTL/LTRでは
        // scrollLeft と画面上の移動方向が反転するため、極性を分ける。
        applyHorizontalScrollForScreenDelta(
          isReaderLtr() ? -ev.deltaY : ev.deltaY
        );
      };
      els.readerStage.addEventListener("wheel", readerWheelHandler, {
        passive: false,
      });
    }
  }

  /**
   * 現在ページへ揃える。CSS 反映後にサイズが変わるので rAF で追いピンする。
   * DOM は捨てない（画像の作り直しは隙間・欠落・ページ飛びの原因）。
   * @param {number} keepIndex
   */
  function pinCurrentReaderPage(keepIndex) {
    const total = readerImages.length;
    const gen = ++readerPinGen;
    const pin = () => {
      if (gen !== readerPinGen) return;
      lastVisibleIndex = keepIndex;
      refreshReaderSpacers();
      scrollReaderToIndex(keepIndex);
      enqueuePrefetchAround(keepIndex);
      if (total) updateProgressLabel(keepIndex, total);
    };
    pin();
    requestAnimationFrame(() => {
      pin();
      requestAnimationFrame(pin);
    });
  }

  /**
   * 軸切替時に Observer の root を作り直す。表示中の img は破棄しない。
   */
  function relayoutReaderForAxis() {
    if (els.readerView.hidden || !readerImages.length) return;
    const keepIndex = lastVisibleIndex;
    applyPageFitClass(getStoredPageFit());
    clearPageSlotInlineSizes();
    pageAlongSizes = [];
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
      els.pages.querySelectorAll(".page").forEach((el) => {
        delete el.dataset.observed;
      });
    }
    winStart = 0;
    winEnd = 0;
    if (isReaderHorizontal()) {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    } else if (els.readerStage) {
      els.readerStage.scrollLeft = 0;
    }
    rebuildReaderWindow(keepIndex, { force: true });
    bindReaderScrollTracking();
    pinCurrentReaderPage(keepIndex);
  }

  /**
   * 横幅/縦幅合わせの切替。スクロール根は同じなので Observer も DOM も維持する。
   */
  function relayoutReaderForFit() {
    if (els.readerView.hidden || !readerImages.length) return;
    const keepIndex = lastVisibleIndex;
    applyPageFitClass(getStoredPageFit());
    clearPageSlotInlineSizes();
    pageAlongSizes = [];
    pinCurrentReaderPage(keepIndex);
  }

  /**
   * 読み方向を保存して適用する。リーダー表示中なら現在ページで再レイアウトする。
   * @param {"vertical"|"horizontal"} axis
   */
  function setScrollAxis(axis) {
    const next =
      RQ.normalizeReaderScrollAxis
        ? RQ.normalizeReaderScrollAxis(axis)
        : axis === "horizontal"
          ? "horizontal"
          : "vertical";
    try {
      localStorage.setItem(STORAGE_SCROLL_AXIS, next);
    } catch (_) {
      /* private mode 等 */
    }
    applyScrollAxisClass(next);
    relayoutReaderForAxis();
  }

  /**
   * 横幅/縦幅合わせを保存して適用する。リーダー表示中なら現在ページで再レイアウトする。
   * @param {"width"|"height"} fit
   */
  function setPageFit(fit) {
    const next =
      RQ.normalizeReaderPageFit
        ? RQ.normalizeReaderPageFit(fit)
        : fit === "height"
          ? "height"
          : "width";
    try {
      localStorage.setItem(STORAGE_PAGE_FIT, next);
    } catch (_) {
      /* private mode 等 */
    }
    applyPageFitClass(next);
    relayoutReaderForFit();
  }

  function relayoutReaderForDirection() {
    if (els.readerView.hidden || !readerImages.length) return;
    const keepIndex = lastVisibleIndex;
    refreshReaderSpacers();
    refreshReaderEndWidth();
    pinCurrentReaderPage(keepIndex);
  }

  function setReadingDirection(direction) {
    const next = direction === "ltr" ? "ltr" : "rtl";
    try {
      localStorage.setItem(STORAGE_READING_DIRECTION, next);
    } catch (_) {
      /* private mode 等 */
    }
    applyReaderDirectionClass(next);
    relayoutReaderForDirection();
  }

  function enqueuePrefetchAround(index) {
    const total = readerImages.length;
    const idxs = [index - 1, index, index + 1].filter(
      (i) => i >= 0 && i < total
    );
    idxs.forEach((i) => {
      const slot = els.pages.querySelector(
        `.page[data-index="${i}"] .page-slot`
      );
      if (slot) pageLoadQueue.enqueue(slot, null, true);
    });
    return idxs;
  }

  /**
   * 縦/横スクロールリーダー。
   * 表示付近だけキュー経由で読み込む（同時 PAGE_LOAD_CONCURRENCY 枚）。
   * 全ページ一斉 src は conversionLimit を埋めるのでしない。
   * pageIndex が number なら保存進捗より優先（画像カードからの該当ページ）。
   * 読み方向・合わせ軸は localStorage。hash には載せない。
   * @param {object} data
   * @param {number|null} [pageIndex]
   */
  function openReader(data, pageIndex) {
    destroyReader();
    showReader();
    const images = data.images || [];
    const title = data.name || data.path || "作品";
    els.readerTitle.textContent = title;
    document.title = `${title} — 作品プレビュー`;
    applyTruncationBanner(data);

    window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    // 縦は先頭へ。横の先頭合わせは rebuild 後の scrollReaderToIndex（RTL では 0 が先頭とは限らない）。
    if (!isReaderHorizontal() && els.readerStage) els.readerStage.scrollLeft = 0;

    if (!images.length) {
      els.pages.innerHTML = `<p class="status">画像がありません。</p>`;
      return;
    }

    readerImages = images;
    readerRelPath = data.path || "";
    pageAlongSizes = [];
    useReaderWindow = images.length > READER_VIRT_THRESHOLD;
    els.readerEnd.hidden = false;

    let start;
    if (typeof pageIndex === "number" && Number.isFinite(pageIndex)) {
      start = pageIndex;
    } else {
      start = loadProgress(readerRelPath);
    }
    start = Math.min(Math.max(0, start), images.length - 1);
    lastVisibleIndex = start;
    updateProgressLabel(start, images.length);

    rebuildReaderWindow(start, { force: true });
    bindReaderScrollTracking();
    bindReaderResizeTracking();

    if (start <= 0) {
      enqueuePrefetchAround(0);
      if (isReaderHorizontal()) {
        // 初回の位置補正も、直後のキー操作があれば世代番号で取り消す。
        pinCurrentReaderPage(0);
      }
      syncReaderProgressFromScroll();
      return;
    }

    const total = images.length;
    const prefetchIdx = [start - 1, start, start + 1].filter(
      (i) => i >= 0 && i < total
    );
    let pending = prefetchIdx.length;
    let finished = false;
    const resumeGen = readerPinGen;
    const finishResumeScroll = () => {
      if (finished) return;
      finished = true;
      // 読み方向・合わせ方の切替やページ操作後に、古い非同期復帰を実行しない。
      if (resumeGen !== readerPinGen) return;
      window.clearTimeout(resumeScrollTimer);
      resumeScrollTimer = 0;
      scrollReaderToIndex(start);
      syncReaderProgressFromScroll();
    };
    const onOneSettled = () => {
      pending -= 1;
      if (pending <= 0) finishResumeScroll();
    };
    prefetchIdx.forEach((i) => {
      const slot = els.pages.querySelector(
        `.page[data-index="${i}"] .page-slot`
      );
      if (slot) pageLoadQueue.enqueue(slot, onOneSettled, true);
      else onOneSettled();
    });
    resumeScrollTimer = window.setTimeout(finishResumeScroll, 1200);
  }

  async function navigate(mode, path, opts) {
    if (opts && opts.restoreScroll) {
      restoreBrowseScrollOnNext = true;
    }
    setHash(mode, path || "", opts);
    await syncFromHash();
  }

  let syncSeq = 0;

  function syncBrowseSortButtons(sort) {
    els.browseSort.querySelectorAll("[data-sort-key]").forEach((button) => {
      const key = button.dataset.sortKey;
      const active = sort.startsWith(`${key}-`);
      const ascending = sort.endsWith("-asc");
      const label = key === "name" ? "名前" : "日付";
      const order = key === "name"
        ? (ascending ? "昇順" : "降順")
        : (ascending ? "古い順" : "新しい順");
      button.textContent = label + (active ? (ascending ? " ↑" : " ↓") : "");
      button.setAttribute("aria-pressed", String(active));
      const description = active
        ? `${label}：${order}。押すと逆順に切替`
        : `${label}で並べ替え（${key === "name" ? "昇順" : "新しい順"}）`;
      button.setAttribute("aria-label", description);
      button.title = description;
    });
  }

  async function syncFromHash({ resetScroll = false } = {}) {
    const seq = ++syncSeq;
    // 前フォルダの段階描画が残らないようにする
    cancelBrowseChunkRender();
    const route = parseHash();
    const { mode, path, pageIndex, query, sort } = route;
    els.browseQuery.value = query;
    syncBrowseSortButtons(sort);
    const prevPath = current ? current.path || "" : "";
    const nextPath = path || "";

    // 遷移前の一覧スクロールを記憶（戻るスワイプ用）
    saveCurrentBrowseScroll();

    if (resetScroll) {
      restoreBrowseScrollOnNext = false;
      keepBrowseScrollOnNext = false;
      browseScrollByPath.delete(nextPath);
    } else if (restoreBrowseScrollOnNext || isBrowseBackNavigation(prevPath, nextPath)) {
      restoreBrowseScrollOnNext = true;
    } else if (prevPath === nextPath && mode !== "read") {
      keepBrowseScrollOnNext = true;
    } else {
      // 前進で入る先の古い位置は捨て、先頭から表示する
      browseScrollByPath.delete(nextPath);
      keepBrowseScrollOnNext = false;
    }

    setLoadingOverlay(true);
    try {
      const data = await fetchBrowse(path, route);
      if (seq !== syncSeq) return;
      // 画像だけの葉フォルダに到達したら、一覧を挟まずリーダーへ自動遷移
      const isImageLeaf =
        data.readable &&
        data.images.length > 0 &&
        (data.dirCount ?? data.dirs.length) === 0;
      if (isImageLeaf || (mode === "read" && data.readable && data.images.length)) {
        // 親一覧のスクロール記憶は維持。復元フラグは戻るまで持ち越す
        keepBrowseScrollOnNext = false;
        current = data;
        renderCrumbs(data.path || "");
        if (mode !== "read") {
          // 履歴を積まず browse→read に置換。戻るスワイプ＝親一覧
          setHash("read", path, { replace: true });
          readerCanHistoryBack = true;
        }
        openReader(data, pageIndex);
        browseScrollSaveLocked = false;
        return;
      }
      readerCanHistoryBack = false;
      destroyReader();
      showBrowse();
      renderBrowse(data);
      document.title = data.name
        ? `${data.name} — 作品プレビュー`
        : "作品プレビュー";
    } catch (e) {
      if (seq !== syncSeq) return;
      if (e && (e.name === "AbortError" || e.message === "The user aborted a request.")) {
        return;
      }
      cancelBrowseChunkRender();
      destroyReader();
      showBrowse();
      els.dirGrid.innerHTML = "";
      els.browseStatus.textContent = `読み込みに失敗しました: ${e.message}`;
      applyBrowseScroll(nextPath);
  } finally {
      if (seq === syncSeq) setLoadingOverlay(false);
    }
  }

  function openReaderSettings() {
    const dialog = els.readerSettingsDialog;
    if (!dialog || dialog.open) return;
    syncReaderSettingsControls();
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    const focusTarget =
      dialog.querySelector('input[type="radio"]:checked:not(:disabled)') ||
      dialog.querySelector("button:not(:disabled)");
    if (focusTarget) focusTarget.focus();
  }

  function closeReaderSettings() {
    const dialog = els.readerSettingsDialog;
    if (!dialog) return;
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }

  function syncReaderPageJumpControls(page, total) {
    const slider = els.readerPageSlider;
    const output = els.readerPageJumpValue;
    const pages = Number(total);
    if (!slider || !Number.isFinite(pages) || pages < 1) return;
    const raw = Number(page);
    const current = Number.isFinite(raw) ? Math.trunc(raw) : 1;
    const next = Math.min(pages, Math.max(1, current));
    slider.min = "1";
    slider.max = String(pages);
    slider.step = "1";
    slider.value = String(next);
    slider.setAttribute("aria-valuetext", `${next} / ${pages}`);
    if (output) output.textContent = `${next} / ${pages}`;
    if (els.btnReaderPageBack) els.btnReaderPageBack.disabled = next <= 1;
    if (els.btnReaderPageForward) {
      els.btnReaderPageForward.disabled = next >= pages;
    }
    if (els.readerPageNumber) {
      els.readerPageNumber.min = "1";
      els.readerPageNumber.max = String(pages);
      els.readerPageNumber.value = String(next);
      els.readerPageNumber.setCustomValidity("");
    }
    if (els.readerPageJumpTotal) {
      els.readerPageJumpTotal.textContent = `全${pages}ページ`;
    }
  }

  function openReaderPageJump() {
    const dialog = els.readerPageJumpDialog;
    const total = readerImages.length;
    if (
      !dialog ||
      !els.readerPageSlider ||
      !total ||
      dialog.open ||
      (els.readerSettingsDialog && els.readerSettingsDialog.open)
    ) {
      return;
    }
    syncReaderPageJumpControls(lastVisibleIndex + 1, total);
    if (els.readerPageDirectEntry) els.readerPageDirectEntry.open = false;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    els.readerPageSlider.focus();
  }

  function closeReaderPageJump() {
    const dialog = els.readerPageJumpDialog;
    if (!dialog) return;
    if (readerImages.length) {
      syncReaderPageJumpControls(lastVisibleIndex + 1, readerImages.length);
    }
    if (dialog.open && typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }

  function submitReaderPageJump(ev) {
    ev.preventDefault();
    const input = els.readerPageNumber;
    const total = readerImages.length;
    if (!input || !total) return;
    input.setCustomValidity("");
    if (!input.checkValidity()) {
      input.reportValidity();
      return;
    }
    const page = input.valueAsNumber;
    if (!Number.isInteger(page) || page < 1 || page > total) {
      input.setCustomValidity("1以上、全ページ数以下の整数を入力してください。");
      input.reportValidity();
      return;
    }
    syncReaderPageJumpControls(page, total);
    closeReaderPageJump();
    goToReaderIndex(page - 1);
  }

  function adjustReaderPageJump(delta) {
    const slider = els.readerPageSlider;
    const total = readerImages.length;
    if (!slider || !total) return;
    syncReaderPageJumpControls(Number(slider.value) + delta, total);
  }

  // サムネイル・テーマの復元（サムネイルは既定オフ＝軽量）
  // 画質はサーバー DEFAULT_QUALITY に任せる（UI / localStorage では持たない）
  applyTheme(getStoredTheme());
  try {
    const thumbsSaved = localStorage.getItem(STORAGE_THUMBS);
    if (els.thumbsToggle) {
      els.thumbsToggle.checked = thumbsSaved === "1";
    }
  } catch (_) {
    /* ignore */
  }
  if (els.themeToggle) {
    els.themeToggle.addEventListener("click", toggleTheme);
  }
  if (els.thumbsToggle) {
    els.thumbsToggle.addEventListener("change", () => {
      try {
        localStorage.setItem(
          STORAGE_THUMBS,
          thumbsEnabled() ? "1" : "0"
        );
      } catch (_) {
        /* ignore */
      }
      // 一覧を再取得（表紙探索の有無が変わる）
      syncFromHash();
    });
  }

  function applyBrowseFilters(sort = parseHash().sort) {
    const { path } = parseHash();
    setHash("browse", path, {
      query: els.browseQuery.value.trim(),
      sort,
    });
    syncFromHash({ resetScroll: true });
  }

  els.browseFilters.addEventListener("submit", (event) => {
    event.preventDefault();
    applyBrowseFilters();
  });
  els.browseSort.querySelectorAll("[data-sort-key]").forEach((button) => {
    button.addEventListener("click", () => {
      const key = button.dataset.sortKey;
      const sort = parseHash().sort;
      const next = sort.startsWith(`${key}-`)
        ? `${key}-${sort.endsWith("-asc") ? "desc" : "asc"}`
        : (key === "name" ? "name-asc" : "mtime-desc");
      applyBrowseFilters(next);
    });
  });
  els.browseClear.addEventListener("click", () => {
    els.browseQuery.value = "";
    applyBrowseFilters();
    els.browseQuery.focus();
  });
  els.browseQuery.addEventListener("search", () => {
    if (!els.browseQuery.value) applyBrowseFilters();
  });

  els.btnCloseReader.addEventListener("click", () => {
    closeReaderToList();
  });
  // 画像の外に置いた2本目の指でも追従を中断する。
  document.addEventListener("touchstart", startReaderTouch, { capture: true, passive: true });
  // ブラウザーがタッチ開始時にスクロール処理を決める前から登録する。
  els.readerStage.addEventListener("touchmove", moveReaderTouch, { passive: false });
  els.readerStage.addEventListener("touchend", endReaderTouch, { passive: false });
  els.readerStage.addEventListener("touchcancel", resetReaderTouch, { passive: true });
  if (els.btnReaderSettings) {
    els.btnReaderSettings.addEventListener("click", openReaderSettings);
  }
  if (els.readerProgress) {
    els.readerProgress.addEventListener("click", openReaderPageJump);
  }
  if (els.btnCloseReaderSettings) {
    els.btnCloseReaderSettings.addEventListener("click", closeReaderSettings);
  }
  if (els.btnCloseReaderPageJump) {
    els.btnCloseReaderPageJump.addEventListener("click", closeReaderPageJump);
  }
  if (els.readerSettingsDialog) {
    els.readerSettingsDialog.addEventListener("close", () => {
      if (!els.readerView.hidden && els.btnReaderSettings) {
        els.btnReaderSettings.focus();
      }
    });
    els.readerSettingsDialog.addEventListener("click", (ev) => {
      if (ev.target === els.readerSettingsDialog) closeReaderSettings();
    });
  }
  if (els.readerPageJumpDialog) {
    els.readerPageJumpDialog.addEventListener("close", () => {
      if (!els.readerView.hidden && els.readerProgress) {
        els.readerProgress.focus();
      }
    });
    els.readerPageJumpDialog.addEventListener("click", (ev) => {
      if (ev.target === els.readerPageJumpDialog) closeReaderPageJump();
    });
  }
  if (els.readerPageJumpForm) {
    els.readerPageJumpForm.addEventListener("submit", submitReaderPageJump);
  }
  if (els.readerPageSlider) {
    els.readerPageSlider.addEventListener("input", () => {
      syncReaderPageJumpControls(
        els.readerPageSlider.value,
        readerImages.length
      );
    });
    els.readerPageSlider.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" || !els.readerPageJumpForm) return;
      ev.preventDefault();
      if (typeof els.readerPageJumpForm.requestSubmit === "function") {
        els.readerPageJumpForm.requestSubmit();
      }
    });
  }
  if (els.btnReaderPageBack) {
    els.btnReaderPageBack.addEventListener("click", () => {
      adjustReaderPageJump(-1);
    });
  }
  if (els.btnReaderPageForward) {
    els.btnReaderPageForward.addEventListener("click", () => {
      adjustReaderPageJump(1);
    });
  }
  if (els.readerPageDirectEntry) {
    els.readerPageDirectEntry.addEventListener("toggle", () => {
      if (!els.readerPageDirectEntry.open && readerImages.length) {
        syncReaderPageJumpControls(
          els.readerPageSlider ? els.readerPageSlider.value : lastVisibleIndex + 1,
          readerImages.length
        );
      }
    });
  }
  if (els.readerPageNumber) {
    els.readerPageNumber.addEventListener("input", () => {
      els.readerPageNumber.setCustomValidity("");
      const total = readerImages.length;
      const page = els.readerPageNumber.valueAsNumber;
      if (
        total &&
        els.readerPageNumber.checkValidity() &&
        Number.isInteger(page) &&
        page >= 1 &&
        page <= total
      ) {
        syncReaderPageJumpControls(page, total);
      }
    });
  }
  readerSettingsRadios("readerScrollAxis").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) setScrollAxis(input.value);
    });
  });
  readerSettingsRadios("readerPageFit").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) setPageFit(input.value);
    });
  });
  readerSettingsRadios("readerDirection").forEach((input) => {
    input.addEventListener("change", () => {
      if (input.checked) setReadingDirection(input.value);
    });
  });

  // hashchange / popstate の二重発火をまとめる（スマホの戻るスワイプ対策）
  let historySyncTimer = 0;
  function scheduleSyncFromHistory() {
    window.clearTimeout(historySyncTimer);
    historySyncTimer = window.setTimeout(() => {
      syncFromHash();
    }, 0);
  }

  window.addEventListener("hashchange", scheduleSyncFromHistory);
  window.addEventListener("popstate", () => {
    // 戻る/進むでは一覧スクロールを再現する
    restoreBrowseScrollOnNext = true;
    scheduleSyncFromHistory();
  });

  // スクロール中に随時保存（hash 変更で scrollY が 0 になる前の位置を残す）
  window.addEventListener(
    "scroll",
    () => {
      if (els.readerView && !els.readerView.hidden) return;
      scheduleSaveBrowseScroll();
    },
    { passive: true }
  );

  // フォルダリンク押下の瞬間に位置を確定し、遷移中の上書きをロック
  if (els.dirGrid) {
    els.dirGrid.addEventListener(
      "click",
      (ev) => {
        if (ev.target.closest("a[data-path], a.card, a.list-row")) {
          saveCurrentBrowseScroll();
          browseScrollSaveLocked = true;
        }
      },
      true
    );
  }

  // Esc でリーダー終了。j/k・Space は次/前。左右矢印は開き方向に従う。
  window.addEventListener("keydown", (ev) => {
    if (els.readerView.hidden) return;
    // native modal が開いている間は Escape を dialog のみへ渡し、
    // reader のページ移動・終了処理へ到達させない。
    if (
      (els.readerSettingsDialog && els.readerSettingsDialog.open) ||
      (els.readerPageJumpDialog && els.readerPageJumpDialog.open)
    ) {
      return;
    }
    if (ev.key === "Escape") {
      closeReaderToList();
      return;
    }
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    if (
      ev.target &&
      ev.target.closest &&
      ev.target.closest("button, input, textarea, select, a") &&
      (ev.key === " " || ev.key === "Spacebar" || ev.key === "Enter")
    ) {
      return;
    }
    const total = readerImages.length;
    if (!total) return;
    if (ev.key === "Home") {
      ev.preventDefault();
      goToReaderIndex(0);
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      goToReaderIndex(total - 1);
      return;
    }
    let delta = 0;
    if (ev.key === "j" || ev.key === "ArrowDown") {
      delta = 1;
    } else if (ev.key === "k" || ev.key === "ArrowUp") {
      delta = -1;
    } else if (ev.key === "ArrowRight") {
      // 横は開き方向に合わせ、視覚的な左右キーだけ反転する。
      delta = isReaderHorizontal()
        ? isReaderLtr()
          ? 1
          : -1
        : 1;
    } else if (ev.key === "ArrowLeft") {
      delta = isReaderHorizontal()
        ? isReaderLtr()
          ? -1
          : 1
        : -1;
    } else if (ev.key === " " || ev.key === "Spacebar") {
      delta = ev.shiftKey ? -1 : 1;
    } else {
      return;
    }
    ev.preventDefault();
    goToReaderIndex(lastVisibleIndex + delta);
  });

  syncFromHash();
})();
