/**
 * 作品プレビュー UI
 *
 * - /review/api/browse でフォルダ階層を辿る
 * - 画像は ROOT 相対の既存 URL を取得し、サーバー側 WebP 変換をそのまま使う
 * - 本文の画質テンプレートを選んだときだけ ?template= で上書き。未指定時はサーバー設定を使う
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

  const STORAGE_QUALITY = "review.imageTemplate";
  const STORAGE_SPREADS = "review.autoSpread";
  const STORAGE_THUMBS = "review.thumbs";
  const STORAGE_PROGRESS = "review.progress.";
  /** "vertical" | "horizontal"。未設定は縦（既存リーダーと互換） */
  const STORAGE_SCROLL_AXIS = "review.scrollAxis";
  const STORAGE_HORIZONTAL_MODE = "review.horizontalMode";
  const STORAGE_TAP_MODE = "review.tapMode";
  /** "width" | "height"。未設定は横幅（1ページが画面幅に収まる） */
  const STORAGE_PAGE_FIT = "review.pageFit";
  /** "rtl" | "ltr"。未設定・不正値は右開き。 */
  const STORAGE_READING_DIRECTION = "review.readingDirection";
  const PROGRESS_MAX_ENTRIES = 80;
  // 設定画面と共通（/setting のダーク切替と同期）
  const STORAGE_THEME = "settings_theme";

  const els = {
    crumbs: document.getElementById("crumbs"),
    browseTitle: document.getElementById("browseTitle"),
    browseCount: document.getElementById("browseCount"),
    browseTop: document.getElementById("browseTop"),
    jumpToImages: document.getElementById("jumpToImages"),
    pinFolder: document.getElementById("pinFolder"),
    pins: document.getElementById("pins"),
    pinList: document.getElementById("pinList"),
    pinNotice: document.getElementById("pinNotice"),
    recentPanel: document.getElementById("recentPanel"),
    resumeRead: document.getElementById("resumeRead"),
    thumbsToggle: document.getElementById("thumbsToggle"),
    themeToggle: document.getElementById("themeToggle"),
    btnBack: document.getElementById("btnBack"),
    browseView: document.getElementById("browseView"),
    recentReads: document.getElementById("recentReads"),
    recentCount: document.getElementById("recentCount"),
    recentList: document.getElementById("recentList"),
    recentEnabled: document.getElementById("recentEnabled"),
    recentClear: document.getElementById("recentClear"),
    recentNotice: document.getElementById("recentNotice"),
    browseStatus: document.getElementById("browseStatus"),
    browseFilters: document.getElementById("browseFilters"),
    browseQuery: document.getElementById("browseQuery"),
    browseSort: document.getElementById("browseSort"),
    browseClear: document.getElementById("browseClear"),
    loadingOverlay: document.getElementById("loadingOverlay"),
    dirGrid: document.getElementById("dirGrid"),
    readerView: document.getElementById("readerView"),
    readerSeek: document.getElementById("readerSeek"),
    seekPrev: document.getElementById("seekPrev"),
    seekNext: document.getElementById("seekNext"),
    seekSlider: document.getElementById("seekSlider"),
    seekPreview: document.getElementById("seekPreview"),
    readerQuality: document.getElementById("readerQuality"),
    qualityStatus: document.getElementById("qualityStatus"),
    readerSpreads: document.getElementById("readerSpreads"),
    readerQualityHint: document.getElementById("readerQualityHint"),
    readerBar: document.getElementById("readerBar"),
    readerTitle: document.getElementById("readerTitle"),
    readerSeries: document.getElementById("readerSeries"),
    readerProgress: document.getElementById("readerProgress"),
    readerPageJumpDialog: document.getElementById("readerPageJumpDialog"),
    readerPageJumpTitle: document.getElementById("readerPageJumpTitle"),
    readerVolumeNav: document.getElementById("readerVolumeNav"),
    readerVolumeStatus: document.getElementById("readerVolumeStatus"),
    btnPrevVolume: document.getElementById("btnPrevVolume"),
    btnNextVolume: document.getElementById("btnNextVolume"),
    readerFinishActions: document.getElementById("readerFinishActions"),
    btnReaderFinish: document.getElementById("btnReaderFinish"),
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
    readerTapHint: document.getElementById("readerTapHint"),
    tapMap: document.getElementById("tapMap"),
    topbar: document.getElementById("topbar"),
  };

  /** @type {{ path: string, dirs: any[], images: any[], readable: boolean, name: string, parent: string|null } | null} */
  let current = null;
  /** @type {IntersectionObserver | null} */
  let pageObserver = null;
  let lastVisibleIndex = 0;
  /** パス・検索・並び順を含む一覧ハッシュ → scrollY */
  const browseScrollByHash = new Map();
  let renderedBrowseHash = null;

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
  let horizontalMode = "scroll";
  let tapMode = "standard";
  let pageTurnAnimation = null;
  let lastReaderScrollAt = -Infinity;
  const RQ = typeof ReviewLoadQueue !== "undefined" ? ReviewLoadQueue : {};
  /** @type {AbortController | null} */
  let browseAbort = null;
  /** @type {unknown[]} */
  let readerImages = [];
  const failedReaderPages = new Set();
  const slotImages = new WeakMap();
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
            cancelWhere() {},
          };
        }
  )(PAGE_LOAD_CONCURRENCY, function (slot, done) {
    return loadPageSlot(slot, done);
  });
  /** 進捗 localStorage。作品数が多いと無制限に増えるため件数上限付き。 */
  let progressStore = null;
  let recentStore = null;
  try {
    if (RQ.createProgressStore) {
      progressStore = RQ.createProgressStore(window.localStorage, {
        prefix: STORAGE_PROGRESS,
        maxEntries: PROGRESS_MAX_ENTRIES,
      });
    }
    recentStore = RQ.createRecentStore?.(window.localStorage);
  } catch (_) {
    progressStore = null;
  }

  function saveCurrentBrowseScroll() {
    if (renderedBrowseHash !== null) {
      browseScrollByHash.set(renderedBrowseHash, window.scrollY);
    }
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

  function isReaderPaged() {
    return document.body.classList.contains("is-reader-paged");
  }

  function isReaderZoomed() {
    return (window.visualViewport?.scale ?? 1) > 1.01;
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
    readerSettingsRadios("readerHorizontalMode").forEach((input) => {
      input.checked = input.value === horizontalMode;
    });
    readerSettingsRadios("readerTapMode").forEach((input) => {
      input.checked = input.value === tapMode;
    });
    els.tapMap.dataset.layout = tapMode === "standard" ? direction : tapMode;
    els.readerTapHint.textContent = tapMode === "standard"
      ? `${direction === "rtl" ? "左" : "右"}側をタップすると次のページへ進みます。中央でメニューを開閉します。`
      : `画面の${tapMode === "right" ? "右" : "左"}側で上をタップすると前へ、下で次へ進みます。中央でメニューを開閉します。`;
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
    document.body.classList.toggle("is-reader-paged", horizontal && horizontalMode === "paged");
    cancelSeek();
    syncReaderSettingsControls();
  }

  function applyReaderDirectionClass(direction) {
    document.body.classList.toggle("is-reader-ltr", direction === "ltr");
    cancelSeek();
    syncReaderSettingsControls();
  }

  /**
   * 縦幅合わせ中か。class は showReader / setPageFit が localStorage と同期する。
   */
  function isReaderFitHeight() {
    return document.body.classList.contains("is-reader-fit-height");
  }

  function isReaderCompactHorizontalWidth() {
    return isReaderHorizontal() && !isReaderPaged() && !isReaderFitHeight() &&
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
    // ページ送りは常に1枚全体を表示し、スクロール時の合わせ方は保持する。
    const height = !isReaderPaged() && fit === "height";
    document.body.classList.toggle("is-reader-fit-height", height);
    const viewH = Math.max(120, readerViewportHeight());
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
      els.themeToggle.querySelector("use").setAttribute("href", theme === "dark" ? "#i-sun" : "#i-moon");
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
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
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
      history.replaceState(history.state, "", url);
    } else if (location.hash !== hash) {
      history.pushState({
        reviewEntry: true,
        reviewFromBrowse: renderedBrowseHash !== null,
      }, "", url);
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
   * 一覧から開いたときは検索や並び順を含む元の履歴項目へ戻る。
   */
  function closeReaderToList() {
    if (els.readerView.hidden) return;
    if (history.state?.reviewFromBrowse) {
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
    if (readerTouch?.turning) els.pages.style.removeProperty("translate");
    if (readerTouch?.dragging) {
      els.readerStage.classList.remove("is-swipe-dragging");
      els.readerStage.style.removeProperty("translate");
    }
    readerTouch = null;
  }

  // 元ファイルのページ番号はそのまま。見開きの後半を指定したときも前半の枠を使う。
  function readerFigure(index) {
    return els.pages.querySelector(`.page[data-index="${index}"]`);
  }

  function spreadStart(index) {
    return readerFigure(index)?.hidden ? index - 1 : index;
  }

  function spreadEnd(index) {
    return readerFigure(index)?.dataset.spread ? index + 1 : index;
  }

  function pageRangeLabel(index) {
    const end = spreadEnd(index);
    return end === index ? String(index + 1) : `${index + 1}–${end + 1}`;
  }

  function adjacentPage(delta) {
    return delta > 0 ? spreadEnd(lastVisibleIndex) + 1 : spreadStart(lastVisibleIndex - 1);
  }

  // DOM上の2枚を同じ枠へ移す。2枚目の読込先は元のslotのままなので、
  // 画質変更・再試行・仮想化のために画像を複製する必要はない。
  function joinSpread(first) {
    const second = first?.nextElementSibling;
    if (!els.readerSpreads.checked || !window.ReviewSpreads || !first?.matches(".page") ||
        !second?.matches(".page") || first.hidden || second.hidden ||
        first.dataset.spread || second.dataset.spread) return false;
    const a = first.querySelector(".page-slot");
    const b = second.querySelector(".page-slot");
    if (a.dataset.quality !== els.readerQuality.value || b.dataset.quality !== els.readerQuality.value ||
        a.classList.contains("error") || b.classList.contains("error")) return false;
    const x = slotImages.get(a);
    const y = slotImages.get(b);
    if (!x || !y) return false;
    const index = Number(first.dataset.index);
    const order = window.ReviewSpreads.detect(x, y, readerImages[index].name, readerImages[index + 1].name);
    if (!order) return false;
    const anchor = captureReaderAnchor();
    const sheet = document.createElement("div");
    sheet.className = "spread-sheet";
    sheet.dir = order;
    const firstRatio = x.naturalWidth / x.naturalHeight;
    const ratio = firstRatio + y.naturalWidth / y.naturalHeight;
    first.style.setProperty("--spread-ratio", String(ratio));
    sheet.style.setProperty("--first-width", `${100 * firstRatio / ratio}%`);
    sheet.append(x, y);
    a.appendChild(sheet);
    first.dataset.spread = order;
    second.hidden = true;
    if (lastVisibleIndex === index + 1) {
      lastVisibleIndex = index;
      anchor.element = first;
      saveProgress(readerRelPath, index);
    }
    if (lastVisibleIndex === index) {
      // 2枚目の到着が遅く、既に1枚目の下までスクロールしていた場合に読み飛ばさない。
      if (!isReaderHorizontal() && anchor.edge <= -pageAlongSize(first)) anchor.edge = 0;
      recentDirty = true;
      updateProgressLabel(index, readerImages.length);
    }
    refreshReaderEndSize();
    restoreReaderAnchor(anchor);
    return true;
  }

  function separateSpread(first) {
    if (!first?.dataset.spread) return;
    const second = first.nextElementSibling;
    const sheet = first.querySelector(".spread-sheet");
    const anchor = captureReaderAnchor();
    first.querySelector(".page-slot").appendChild(sheet.firstElementChild);
    second.querySelector(".page-slot").appendChild(sheet.lastElementChild);
    sheet.remove();
    second.hidden = false;
    first.style.removeProperty("--spread-ratio");
    delete first.dataset.spread;
    if (Number(first.dataset.index) === lastVisibleIndex) {
      recentDirty = true;
      updateProgressLabel(lastVisibleIndex, readerImages.length);
    }
    refreshReaderEndSize();
    restoreReaderAnchor(anchor);
  }

  function checkAdjacentSpreads(figure) {
    if (els.readerSpreads.checked && !figure.hidden && !figure.dataset.spread) {
      if (!joinSpread(figure.previousElementSibling)) joinSpread(figure);
    }
  }

  try {
    els.readerSpreads.checked = localStorage.getItem(STORAGE_SPREADS) !== "0";
  } catch (_) { /* ブラウザの初期値を使う。 */ }
  els.readerSpreads.addEventListener("change", () => {
    const enabled = els.readerSpreads.checked;
    try {
      localStorage.setItem(STORAGE_SPREADS, enabled ? "1" : "0");
    } catch (_) { /* 保存できない場合もこのタブには適用する。 */ }
    if (enabled) {
      els.pages.querySelectorAll(".page").forEach(joinSpread);
      enqueuePrefetchAround(lastVisibleIndex);
    } else {
      els.pages.querySelectorAll(".page[data-spread]").forEach(separateSpread);
    }
  });

  // 右開きは左端タップ・右スワイプで次へ。左開きは逆。
  function pageDeltaForSide(side) {
    return isReaderLtr() ? side : -side;
  }

  function canTurnPage(delta) {
    const next = adjacentPage(delta);
    return next >= 0 && next < readerImages.length;
  }

  function turnReaderPage(delta, dragX = 0) {
    let offset = dragX;
    if (delta && canTurnPage(delta)) {
      offset += pageDeltaForSide(delta) * els.readerStage.clientWidth;
      goToReaderIndex(adjacentPage(delta));
    }
    // 先に読み位置を確定し、指を離した位置から残りの距離だけ動かす。
    if (offset && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      pageTurnAnimation = els.pages.animate(
        [{ translate: `${offset}px 0` }, { translate: "0px 0" }],
        { duration: 180, easing: "ease-out" }
      );
    }
  }

  function turnByGesture(delta, dragX = 0) {
    if (delta > 0 && !canTurnPage(delta) && !current?.imageTruncated) {
      openReaderPageJump(true);
      return;
    }
    turnReaderPage(delta, dragX);
  }

  function handleReaderTap(clientX, clientY) {
    if (isReaderPaged()) {
      if (isReaderZoomed()) return;
      const bounds = els.readerStage.getBoundingClientRect();
      const x = (clientX - bounds.left) / bounds.width;
      // 片手操作では親指側の下60%を「次」にする。スワイプとキーは開き方向のまま。
      let delta = 0;
      if (tapMode === "standard") {
        if (x < 1 / 3 || x > 2 / 3) delta = pageDeltaForSide(x < 0.5 ? -1 : 1);
      } else if (tapMode === "right" ? x >= 0.6 : x <= 0.4) {
        delta = clientY - bounds.top < bounds.height * 0.4 ? -1 : 1;
      }
      if (delta) {
        turnByGesture(delta);
        return;
      }
    }
    toggleReaderBar();
  }

  function canSwipeCloseReader(gesture) {
    if (isReaderHorizontal()) {
      // 横スクロールが始まったジェスチャーはページ送りとして扱う。
      if (gesture && Math.abs(els.readerStage.scrollLeft - gesture.scrollAlong) > 2) return false;
    } else if (window.scrollY > 1) {
      // 縦読みでは先頭へ戻るスクロールを優先する。
      return false;
    }
    return readerMobileLayout.matches && !isReaderZoomed();
  }

  function startReaderTouch(ev) {
    resetReaderTouch();
    if (
      ev.touches.length !== 1 ||
      els.readerView.hidden ||
      !els.loadingOverlay.hidden ||
      !els.readerStage.contains(ev.target) ||
      ev.target.closest("button, a, input")
    ) return;

    const touch = ev.touches[0];
    const startAt = performance.now();
    readerTouch = {
      id: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      scrollAlong: getReaderScrollAlong(),
      startAt,
      canTap: isReaderPaged() || startAt - lastReaderScrollAt >= READER_TAP_SCROLL_PAUSE,
      canTurn: isReaderPaged() && !isReaderZoomed(),
      canSwipe: ev.target.matches(".page-slot.is-loaded img") && canSwipeCloseReader(),
      turning: false,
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
    if (!gesture.dragging && !gesture.turning && Math.max(dx, Math.abs(dy)) < READER_TOUCH_MOVE_DISTANCE) return;
    if (gesture.turning || (gesture.canTurn && !gesture.dragging && dx > Math.abs(dy))) {
      if (ev.cancelable) ev.preventDefault();
      if (!gesture.turning) pageTurnAnimation?.cancel();
      gesture.turning = true;
      const shift = touch.clientX - gesture.x;
      // 先頭・末尾の外側は少しだけ動かし、離すと元に戻す。
      gesture.dragX = canTurnPage(pageDeltaForSide(-Math.sign(shift))) ? shift : shift * 0.15;
      els.pages.style.translate = `${gesture.dragX}px 0`;
      return;
    }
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
    // 横読みではキャンセル不可の縦移動にも追従できる。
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
    if (gesture.turning) {
      if (ev.cancelable) ev.preventDefault();
      const shift = touch.clientX - gesture.x;
      const delta = pageDeltaForSide(-Math.sign(shift));
      const threshold = Math.min(64, els.readerStage.clientWidth * 0.15);
      turnByGesture(dx >= threshold && dx > Math.abs(dy) ? delta : 0, gesture.dragX);
      return;
    }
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
      handleReaderTap(touch.clientX, touch.clientY);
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
    els.crumbs.hidden = !parts.length;
    const nodes = [`<a href="${escapeHtml(browseHash(""))}" data-path="">本棚</a>`];
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const here = acc === relPath ? ' aria-current="page"' : "";
      nodes.push(`${icon("next")}<a href="${escapeHtml(browseHash(acc))}" data-path="${escapeHtml(acc)}"${here}>${escapeHtml(part)}</a>`);
    }
    els.crumbs.innerHTML = nodes.join("");
    els.crumbs.scrollLeft = els.crumbs.scrollWidth;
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

  function fetchBrowse(relPath, route) {
    if (browseAbort) browseAbort.abort();
    browseAbort = new AbortController();
    return requestBrowse(relPath, route, browseAbort.signal);
  }

  function requestBrowse(relPath, { mode, query, sort }, signal) {
    const qs = new URLSearchParams({ path: relPath || "" });
    if (mode === "browse") {
      if (query) qs.set("q", query);
      qs.set("sort", sort);
    }
    // サーバー側の表紙探索も thumbs 連動（オフ時は子 readdir を省略）
    if (mode === "browse" && thumbsEnabled()) qs.set("thumbs", "1");
    return fetch(`/review/api/browse?${qs.toString()}`, {
      headers: { Accept: "application/json" },
      signal,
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
      "is-reader-paged",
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
    try {
      horizontalMode = localStorage.getItem(STORAGE_HORIZONTAL_MODE) === "paged" ? "paged" : "scroll";
      const savedTapMode = localStorage.getItem(STORAGE_TAP_MODE);
      tapMode = ["left", "right"].includes(savedTapMode) ? savedTapMode : "standard";
    } catch (_) {
      /* 保存できない環境でも現在の選択を使う。 */
    }
    applyScrollAxisClass(getStoredScrollAxis());
    applyPageFitClass(getStoredPageFit());
    applyReaderDirectionClass(getStoredReadingDirection());
  }

  function applyBrowseScroll(y) {
    window.scrollTo({ top: y, left: 0, behavior: "auto" });
    return window.scrollY;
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

  function icon(name) {
    return `<svg class="icon-glyph" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  }

  const dateFormatter = new Intl.DateTimeFormat("ja-JP", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });

  function dirEntryHtml(d, showThumbs, returnPath) {
    const badge = d.readable || d.imageCount
      ? `<span class="badge">${d.imageCount ? `${Number(d.imageCount)}枚` : "読める"}</span>` : "";
    const link = `href="${escapeHtml(browseHash(d.path))}" data-path="${escapeHtml(d.path)}"`
      + (d.path === returnPath ? " data-returned" : "");
    const modified = Number.isFinite(d.mtimeMs)
      ? `<span class="list-meta modified-date">更新 ${dateFormatter.format(d.mtimeMs)}</span>` : "";
    const title = `<span class="card-title">${escapeHtml(d.name)}</span>`;
    if (showThumbs) {
      const image = d.coverUrl
        ? `<img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withCoverSize(d.coverUrl))}" alt="" />` : "";
      return `<a class="card" ${link} title="${escapeHtml(d.name)}">
        <span class="cover-frame"><span class="no-cover">表紙なし</span>${image}${badge}</span>
        <span class="card-body">${title}${modified}</span>
      </a>`;
    }
    return `<a class="list-row" ${link}>
      ${title}${modified}${badge}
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
    if (data.images.length && (!data.path || (data.dirCount ?? data.dirs.length))) {
      parts.push(`
        <button type="button" class="read-inline" data-read-path="${escapeHtml(data.path || "")}">
          直下の画像 ${data.images.length} 枚を読む
        </button>`);
    }
    if (showThumbs) {
      data.images.slice(0, 48).forEach((img, i) => {
        parts.push(`
          <button type="button" class="card image-card" data-read-path="${escapeHtml(data.path || "")}" data-read-index="${i}">
            <span class="cover-frame"><span class="no-cover">画像なし</span><img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withCoverSize(img.url))}" alt="" /></span>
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

  // スクロール中に履歴全体を書き直さず、開いたときと離れるときに保存する。
  let recentDirty = false;
  function flushRecentRead() {
    if (!recentDirty || !recentStore || !readerImages.length) return;
    recentDirty = false;
    try {
      recentStore.record(readerRelPath, spreadEnd(lastVisibleIndex), readerImages.length);
    } catch (_) {
      /* ストレージが使えなくても読書は継続する。 */
    }
  }

  function renderRecentReads(change) {
    if (!recentStore) return;
    els.resumeRead.hidden = true;
    let enabled;
    try {
      enabled = recentStore.enabled();
      if (change) change();
      const rows = recentStore.read();
      els.recentEnabled.checked = recentStore.enabled();
      els.recentCount.textContent = `${rows.length}件${els.recentEnabled.checked ? "" : " · 記録停止中"}`;
      els.recentClear.hidden = !rows.length;
      els.recentList.replaceChildren();
      // 閉じた履歴から作品名を露出させず、直近の読みかけの作品を1回で再開する。
      const latest = rows[0];
      if (els.recentEnabled.checked && latest && (!latest.total || latest.index + 1 < latest.total)) {
        els.resumeRead.hidden = false;
        els.resumeRead.href = RQ.buildReviewHash("read", latest.path, latest.index);
        els.resumeRead.title = `最後に読んだ作品を${latest.index + 1}ページ目から再開`;
        els.resumeRead.onclick = event => openRecent(event, latest);
      }
      for (const row of rows) {
        const label = row.path.split("/").slice(-2).join(" / ") || "ルート";
        const li = document.createElement("li");
        const link = document.createElement("a");
        link.href = RQ.buildReviewHash("read", row.path, row.index);
        link.textContent = label;
        link.title = row.path;
        const info = document.createElement("small");
        const progress = row.total ? `${row.index + 1} / ${row.total} ページ` : `${row.index + 1} ページ目`;
        info.textContent = row.time
          ? progress + "　" + new Date(row.time).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })
          : progress;
        link.appendChild(info);
        if (Number.isSafeInteger(row.total) && row.total > 0) {
          const meter = document.createElement("progress");
          meter.setAttribute("aria-hidden", "true");
          meter.max = row.total;
          meter.value = row.index + 1;
          link.appendChild(meter);
        }
        link.addEventListener("click", event => openRecent(event, row));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn ghost";
        remove.textContent = "削除";
        remove.setAttribute("aria-label", `${label}を履歴から削除`);
        remove.onclick = () => renderRecentReads(() => recentStore.remove(row.path));
        li.append(link, remove);
        els.recentList.appendChild(li);
      }
    } catch (_) {
      els.recentNotice.textContent = "このブラウザで履歴を保存できませんでした。";
      els.recentEnabled.checked = !!enabled;
    }
  }

  function openRecent(event, row) {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate("read", row.path, { pageIndex: row.index });
  }

  els.recentEnabled.addEventListener("change", () => {
    renderRecentReads(() => recentStore.setEnabled(els.recentEnabled.checked));
  });
  els.recentClear.addEventListener("click", () => {
    if (window.confirm("最近読んだ作品の履歴をすべて削除しますか？ 読書位置は残ります。")) {
      renderRecentReads(() => recentStore.clear());
    }
  });
  window.addEventListener("pagehide", flushRecentRead);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flushRecentRead();
  });

  // ピン留めは操作したブラウザだけに保存。フォルダ名は外部入力なので DOM の textContent へ渡す。
  const pinKey = "review.pinnedFolders";
  function readPins() {
    try {
      const list = JSON.parse(localStorage.getItem(pinKey) || "[]");
      if (Array.isArray(list)) return [...new Set(list.filter(p => typeof p === "string" && p))];
    } catch (_) { /* 保存先が使えなくても閲覧できるようにする。 */ }
    return [];
  }

  function renderPins(path, query) {
    const pins = readPins();
    const pinned = pins.includes(path);
    els.pinFolder.hidden = !path;
    els.pinFolder.title = pinned ? "ピン留めを解除" : "このブラウザの本棚にピン留め";
    els.pinFolder.setAttribute("aria-pressed", String(pinned));
    els.pins.hidden = !!path || !!query || !pins.length;
    els.pinList.replaceChildren();
    if (els.pins.hidden) return;
    for (const pin of pins) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = browseHash(pin);
      link.dataset.path = pin;
      link.title = pin;
      link.textContent = pin.split("/").slice(-2).join(" / ");
      const remove = document.createElement("button");
      remove.className = "btn ghost icon-btn";
      remove.type = "button";
      remove.title = "ピン留めを解除";
      remove.setAttribute("aria-label", `${link.textContent}のピン留めを解除`);
      remove.innerHTML = icon("close");
      remove.onclick = () => changePin(pin, false);
      item.append(link, remove);
      els.pinList.append(item);
    }
  }

  let noticeTimeout;
  function changePin(path, add) {
    const pins = readPins().filter(item => item !== path);
    if (add) pins.unshift(path);
    try {
      localStorage.setItem(pinKey, JSON.stringify(pins));
      renderPins(current.path, parseHash().query);
      els.pinNotice.textContent = add ? "本棚にピン留めしました。" : "ピン留めを解除しました。";
    } catch (_) {
      els.pinNotice.textContent = "このブラウザにピン留めを保存できませんでした。";
    }
    clearTimeout(noticeTimeout);
    noticeTimeout = setTimeout(() => { els.pinNotice.textContent = ""; }, 3000);
  }

  els.pinFolder.addEventListener("click", () => {
    if (current?.path) changePin(current.path, els.pinFolder.getAttribute("aria-pressed") !== "true");
  });
  els.pinList.addEventListener("click", onBrowseLinkClick);
  els.recentReads.addEventListener("toggle", () => {
    els.recentPanel.hidden = els.recentReads.hidden || !els.recentReads.open;
    if (!els.recentPanel.hidden) applyBrowseScroll(0);
  });

  function showLocation(path, query, count) {
    renderCrumbs(path);
    els.browseTitle.textContent = path.split("/").pop() || "本棚";
    els.browseCount.textContent = count == null ? "" : `${count.toLocaleString("ja-JP")}件`;
    els.pinNotice.textContent = "";
    els.jumpToImages.hidden = true;
    els.resumeRead.hidden = true;
    els.recentReads.hidden = !!path || !!query || !recentStore || count == null;
    els.recentPanel.hidden = els.recentReads.hidden || !els.recentReads.open;
    if (!els.recentReads.hidden) renderRecentReads();
    if (count == null) {
      els.pinFolder.hidden = els.pins.hidden = true;
    } else {
      renderPins(path, query);
    }
  }

  // 混在フォルダでは、大量の子フォルダをスクロールせずに直下の画像を開ける。
  els.jumpToImages.addEventListener("click", () => {
    if (current?.images.length) navigate("read", current.path);
  });
  // 読み込めない表紙でもフォルダ名と案内を残す。
  els.dirGrid.addEventListener("error", (event) => {
    if (event.target.matches(".cover-frame img")) event.target.remove();
  }, true);

  /**
   * 一覧を先頭即時＋ rAF チャンクで描画する。
   * 大量フォルダでも先頭が見えた時点で操作できるようにする。
   */
  function renderBrowse(data, hash, restoreY) {
    cancelBrowseChunkRender();
    const token = browseRenderToken;

    current = data;
    renderedBrowseHash = hash;
    if (!history.state?.reviewEntry) {
      history.replaceState({ ...history.state, reviewEntry: true }, "");
    }
    els.btnBack.hidden = !data.path;
    els.btnBack.onclick = () => {
      if (history.state?.reviewFromBrowse) {
        history.back();
        return;
      }
      navigate("browse", data.parent || "", { restoreScroll: true });
    };

    const query = parseHash().query;
    const matched = data.matchedDirCount ?? data.dirs.length;
    showLocation(data.path || "", query, matched);
    if (data.images.length && data.dirs.length > 8) {
      els.jumpToImages.hidden = false;
      els.jumpToImages.textContent = `このフォルダの画像を読む（${data.images.length}枚）`;
    }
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
      applyBrowseScroll(0);
      return;
    }

    const showThumbs = thumbsEnabled();
    els.dirGrid.className = showThumbs ? "grid" : "list";

    const dirs = data.dirs;
    const returnPath = history.state?.reviewReturnPath;
    function finishList() {
      bindBrowseActions();
      if (returnPath && history.state.reviewReturnFocus && document.activeElement === document.body) {
        els.dirGrid.querySelector("[data-returned]")?.focus({ preventScroll: true });
      }
    }
    const firstEnd = Math.min(BROWSE_CHUNK_FIRST, dirs.length);
    const firstHtml = [];
    for (let i = 0; i < firstEnd; i++) {
      firstHtml.push(dirEntryHtml(dirs[i], showThumbs, returnPath));
    }
    const tailReady = firstEnd >= dirs.length;
    els.dirGrid.innerHTML =
      firstHtml.join("") + (tailReady ? browseTailHtml(data, showThumbs) : "");
    if (tailReady) finishList();

    let appliedY = applyBrowseScroll(restoreY);
    let restorePending = appliedY < restoreY;

    if (firstEnd >= dirs.length) return;

    let offset = firstEnd;

    function appendChunk() {
      if (token !== browseRenderToken) return;
      browseChunkRaf = 0;
      // 保存位置へ届くまで補う。途中でスクロールされたら残りの復元を取り消す。
      restorePending = restorePending && window.scrollY === appliedY;
      const end = Math.min(offset + BROWSE_CHUNK_STEP, dirs.length);
      const chunk = [];
      for (let i = offset; i < end; i++) {
        chunk.push(dirEntryHtml(dirs[i], showThumbs, returnPath));
      }
      offset = end;
      const done = offset >= dirs.length;
      if (done) chunk.push(browseTailHtml(data, showThumbs));
      els.dirGrid.insertAdjacentHTML("beforeend", chunk.join(""));
      if (done) finishList();
      if (restorePending) {
        appliedY = applyBrowseScroll(restoreY);
        restorePending = appliedY < restoreY;
      }
      if (!done) browseChunkRaf = requestAnimationFrame(appendChunk);
    }

    browseChunkRaf = requestAnimationFrame(appendChunk);
  }

  function stopReaderLoading() {
    flushRecentRead();
    readerPinGen += 1;
    pageTurnAnimation?.cancel();
    resetReaderTouch();
    lastReaderScrollAt = -Infinity;
    pageLoadQueue.clear();
    clearReaderScrollTracking();
    clearReaderResizeTracking();
    closeReaderSettings();
    closeReaderPageJump();
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
  }

  function destroyReader() {
    stopReaderLoading();
    releasePageImages(els.pages);
    els.pages.innerHTML = "";
    els.readerEnd.hidden = true;
    els.readerEnd.style.width = "";
    els.readerEnd.style.minHeight = "";
    if (els.readerTruncate) {
      els.readerTruncate.hidden = true;
      els.readerTruncate.textContent = "";
    }
    readerImages = [];
    els.qualityStatus.textContent = "";
    cancelSeek();
    failedReaderPages.clear();
    readerRelPath = "";
    pageAlongSizes = [];
    winStart = 0;
    winEnd = 0;
    useReaderWindow = false;
  }

  function saveProgress(relPath, index) {
    recentDirty = true;
    try {
      if (progressStore) progressStore.save(relPath, index);
      else localStorage.setItem(STORAGE_PROGRESS + relPath, String(index));
      // 指定ページから移動した後の再読込では、今保存した進捗を使う。
      const route = parseHash();
      if (route.mode === "read" && route.path === relPath &&
          route.pageIndex !== null && route.pageIndex !== index) {
        const url = new URL(location.href);
        const params = new URLSearchParams(url.hash.slice(1));
        params.delete("i");
        url.hash = params.toString();
        history.replaceState(history.state, "", url);
        syncedUrl = location.href;
      }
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

  // 読書位置とドラッグ中の候補を分離し、指を離したページだけを読み込む。
  function syncSeek() {
    const total = readerImages.length;
    const page = lastVisibleIndex + 1;
    const end = spreadEnd(lastVisibleIndex) + 1;
    const horizontal = isReaderHorizontal();
    els.readerSeek.hidden = els.readerBar.hidden || (page === 1 && end >= total) || !total;
    els.readerSeek.dir = horizontal && !isReaderLtr() ? "rtl" : "ltr";
    els.seekSlider.setAttribute("aria-orientation", horizontal ? "horizontal" : "vertical");
    els.seekPrev.disabled = page <= 1;
    els.seekNext.disabled = end >= total;
    if (!els.seekPreview.hidden) return;
    els.seekSlider.max = String(Math.max(total, 1));
    els.seekSlider.value = String(end === total ? end : page);
    els.seekSlider.setAttribute("aria-valuetext", `${pageRangeLabel(lastVisibleIndex)} / ${total}ページ`);
  }

  function cancelSeek() {
    els.seekPreview.hidden = true;
    syncSeek();
  }

  els.seekSlider.addEventListener("input", () => {
    const label = `${pageRangeLabel(spreadStart(els.seekSlider.valueAsNumber - 1))} / ${readerImages.length}`;
    els.seekSlider.setAttribute("aria-valuetext", label + "ページ");
    els.seekPreview.textContent = label;
    els.seekPreview.hidden = false;
  });
  function commitSeek(event) {
    const target = els.seekSlider.valueAsNumber - 1;
    els.seekPreview.hidden = true;
    if (!els.readerSeek.hidden && els.loadingOverlay.hidden && target !== lastVisibleIndex) {
      // 縦のバーを離したら、上端と右端を隠す操作部を外して先頭から読む。
      if (!isReaderHorizontal() && event.type === "pointerup") els.readerBar.hidden = true;
      goToReaderIndex(target);
    } else {
      syncSeek();
    }
  }
  // WebKit のタップや元の値に戻したドラッグでは change が届かないことがある。
  els.seekSlider.addEventListener("pointerup", commitSeek);
  els.seekSlider.addEventListener("change", commitSeek);
  els.seekSlider.addEventListener("pointercancel", cancelSeek);
  els.seekSlider.addEventListener("blur", cancelSeek);
  els.seekPrev.addEventListener("click", () => goToReaderIndex(adjacentPage(-1)));
  els.seekNext.addEventListener("click", () => goToReaderIndex(adjacentPage(1)));

  function updateProgressLabel(index, total) {
    const label = pageRangeLabel(index);
    els.readerProgress.textContent = `${label} / ${total}`;
    syncSeek();
    syncQualityStatus();
    els.readerProgress.setAttribute("aria-label", `${label} / ${total}ページ。${els.readerProgress.title}`);
  }

  function applyTruncationBanner(data) {
    const msg = RQ.truncationNotice ? RQ.truncationNotice(data) : "";
    if (!els.readerTruncate) return;
    els.readerTruncate.hidden = !msg;
    els.readerTruncate.textContent = msg;
  }

  function showPageSlotError(slot, index) {
    let panel = slot.querySelector(".page-load-error");
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "page-load-error";
      const message = document.createElement("span");
      message.setAttribute("role", "status");
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "btn ghost";
      retry.textContent = "再試行";
      retry.setAttribute("aria-label", `${index + 1}ページの画像を再試行`);
      retry.addEventListener("click", () => {
        if (!els.loadingOverlay.hidden || slot.dataset.retrying === "1") return;
        retry.setAttribute("aria-disabled", "true");
        message.textContent = "再読み込み中…";
        slot.dataset.retrying = "1";
        pageLoadQueue.enqueue(slot, null, true);
      });
      panel.append(message, retry);
      slot.appendChild(panel);
    }
    panel.querySelector('[role="status"]').textContent = slot.classList.contains("is-loaded")
      ? "画質を変更できませんでした。前の画像を表示中です。" : "読み込み失敗";
    panel.querySelector("button").removeAttribute("aria-disabled");
    slot.classList.add("error");
  }

  // 表示中は長押し・画像保存でも使えるよう、ページを取り除くときに解放する。
  function releasePageImages(container) {
    container.querySelectorAll('img[src^="blob:"]').forEach(img => URL.revokeObjectURL(img.src));
  }

  function syncQualityStatus() {
    const first = readerFigure(lastVisibleIndex);
    const slots = [first?.querySelector(".page-slot.is-loaded")];
    if (first?.dataset.spread) slots.push(first.nextElementSibling.querySelector(".page-slot"));
    let status = "";
    if (slots.some(slot => slot?.dataset.loading)) status = "画質を変更しています…";
    else if (slots.some(slot => slot?.classList.contains("error"))) status = "画質を変更できませんでした。設定を閉じて再試行できます。";
    els.qualityStatus.textContent = status;
  }

  function loadPageSlot(slot, onSettled) {
    const quality = els.readerQuality.value;
    const src = slot?.dataset.src;
    const retrying = slot?.dataset.retrying === "1";
    if (
      !src ||
      !slot.isConnected ||
      slot.dataset.loading === "1" ||
      slot.dataset.quality === quality ||
      (slot.classList.contains("error") && !retrying)
    ) {
      onSettled?.();
      return;
    }

    const figure = slot.closest(".page");
    const index = Number(figure.dataset.index);
    slot.dataset.loading = "1";
    const previousImage = slotImages.get(slot);
    if (previousImage && spreadStart(index) === lastVisibleIndex) syncQualityStatus();
    const im = document.createElement("img");
    const controller = new AbortController();
    const { signal } = controller;
    im.alt = "";
    im.decoding = "async";
    const settle = (loaded) => {
      im.onload = im.onerror = null;
      if (signal.aborted) return;
      if ((!loaded || !slot.isConnected) && im.src) URL.revokeObjectURL(im.src);
      if (slot.isConnected) {
        // 縦読みで上端が動くのは前の画像の高さが変わるときと、
        // 最終画像が縮んでブラウザがスクロール位置を末尾に制限するとき。
        // ページ送りは枠の大きさが変わらないため、スライド中の位置を補正しない。
        const horizontal = isReaderHorizontal();
        const updateEnd = !isReaderPaged() && (horizontal || index === readerImages.length - 1);
        const anchor = updateEnd || (!horizontal && index < lastVisibleIndex)
          ? captureReaderAnchor() : null;
        delete slot.dataset.loading;
        delete slot.dataset.retrying;
        if (loaded) {
          failedReaderPages.delete(index);
          slot.querySelector(".page-load-error")?.remove();
          slot.classList.remove("error");
          slot.classList.add("is-loaded");
          // 予約寸法を画像の実寸へ解放してから、現在ページの位置を復元する。
          slot.style.height = "";
          slot.style.width = "";
          slot.dataset.quality = quality;
          slotImages.set(slot, im);
          if (previousImage) {
            previousImage.replaceWith(im);
            URL.revokeObjectURL(previousImage.src);
          } else {
            slot.appendChild(im);
          }
        } else {
          separateSpread(figure.hidden ? figure.previousElementSibling : figure);
          failedReaderPages.add(index);
          showPageSlotError(slot, index);
        }
        if (previousImage && spreadStart(index) === lastVisibleIndex) syncQualityStatus();
        // 縦の余白は表示範囲外のページ分だけ。範囲を入れ替える直前に実測する。
        if (horizontal && !isReaderPaged()) {
          const size = pageAlongSize(figure);
          if (size > 0) pageAlongSizes[index] = size;
          refreshReaderSpacers();
        }
        if (updateEnd) refreshReaderEndSize();
        restoreReaderAnchor(anchor);
        if (loaded) checkAdjacentSpreads(figure);
      }
      onSettled?.();
    };
    im.onload = () => settle(true);
    im.onerror = () => settle(false);
    const url = new URL(src, location.href);
    if (quality) url.searchParams.set("template", quality);
    if (retrying) url.searchParams.set("_reviewRetry", String(Date.now()));
    // WebKit では img.src を外すだけでは通信枠が解放されない。
    fetch(url, { signal })
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.blob();
      })
      .then(blob => {
        if (!signal.aborted) im.src = URL.createObjectURL(blob);
      })
      .catch(() => {
        if (!signal.aborted) settle(false);
      });
    return () => {
      controller.abort();
      im.onload = im.onerror = null;
      if (im.src) URL.revokeObjectURL(im.src);
      im.removeAttribute("src");
      delete slot.dataset.loading;
      if (retrying) {
        delete slot.dataset.retrying;
        if (slot.isConnected) showPageSlotError(slot, index);
      }
    };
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
    // 端数をページごとに丸めると、余白への置き換え時に数pxずれる。
    return isReaderHorizontal() ? el.offsetWidth : el.getBoundingClientRect().height;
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
      const delta = edgeAfter - anchor.edge;
      // 同じ位置への scrollTo でもブラウザのスクロールが中断される。
      if (Math.abs(delta) >= 0.5) setReaderScrollAlong(getReaderScrollAlong() + delta);
    }
  }

  /**
   * メニューは画像に重ねる。現在ページは表示状態にかかわらず画面の読み始めの辺で判定する。
   */
  function readerViewportAnchor() {
    if (isReaderHorizontal() && els.readerStage) {
      const rect = els.readerStage.getBoundingClientRect();
      return isReaderLtr() ? rect.left + 4 : rect.right - 4;
    }
    return 4;
  }

  function toggleReaderBar() {
    els.readerBar.hidden = !els.readerBar.hidden;
    cancelSeek();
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
   * 縦・横幅合わせ: 列幅×1.5。縦・縦幅合わせ: ビューポート高さ。
   * 横・横幅合わせ: ステージ幅と高さ×2/3の小さい方。
   * 横・縦幅合わせ: 高さ×2/3（aspect 2/3 の幅見積もり）。
   */
  function estimatedPageAlongSize() {
    if (isReaderHorizontal()) {
      const measuredHeight =
        (els.readerStage && els.readerStage.clientHeight) ||
        (els.pages && els.pages.clientHeight) ||
        0;
      const fallbackHeight = Math.max(120, readerViewportHeight());
      const estimatedWidth = Math.round((measuredHeight > 0 ? measuredHeight : fallbackHeight) * (2 / 3));
      if (isReaderFitHeight()) return estimatedWidth;
      const stageWidth = (els.readerStage && els.readerStage.clientWidth) || window.innerWidth || 400;
      return isReaderCompactHorizontalWidth()
        ? Math.max(1, Math.min(Math.round(stageWidth), estimatedWidth))
        : Math.max(1, Math.round(stageWidth));
    }
    if (isReaderFitHeight()) {
      return Math.max(120, readerViewportHeight());
    }
    const w =
      (els.pages && els.pages.clientWidth) ||
      Math.min(window.innerWidth || 400, 920);
    return w * 1.5;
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
   * 最終ページの開始辺を進捗判定の基準線まで移動できるよう、読了表示の寸法を補う。
   */
  function refreshReaderEndSize() {
    const end = els.readerEnd;
    const stage = els.readerStage;
    if (!end) return;
    if (!isReaderHorizontal()) {
      end.style.width = "";
      const last = readerFigure(spreadStart(readerImages.length - 1));
      end.style.minHeight = last
        ? `${Math.max(0, document.documentElement.clientHeight - last.offsetHeight)}px`
        : "";
      return;
    }
    end.style.minHeight = "";
    if (
      !stage ||
      end.hidden ||
      !readerImages.length ||
      (!isReaderFitHeight() && !isReaderCompactHorizontalWidth())
    ) {
      end.style.width = "";
      return;
    }
    const stageWidth = stage.clientWidth;
    if (stageWidth <= 0) return;

    // 一度自然幅へ戻して offsetWidth から padding 込みの外側幅を得る。
    end.style.width = "";
    const naturalOuterWidth = end.offsetWidth;
    const lastIndex = spreadStart(readerImages.length - 1);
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
    if (failedReaderPages.has(index)) showPageSlotError(slot, index);
    return figure;
  }

  function captureVisiblePageHeights() {
    els.pages.querySelectorAll(".page:not([hidden]):not([data-spread])").forEach((el) => {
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
      (entries, observer) => {
        if (observer !== pageObserver) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          pageLoadQueue.enqueue(entry.target.querySelector(".page-slot"));
          if (entry.target.dataset.spread) {
            pageLoadQueue.enqueue(entry.target.nextElementSibling.querySelector(".page-slot"));
          }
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
    // 消す範囲と残す範囲の境界が見開きに当たったら2枚とも範囲外にする。
    if (readerFigure(range.start)?.hidden) range.start++;
    if (readerFigure(range.end)?.hidden) range.end--;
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
    const anchor = preserveScroll ? captureReaderAnchor() : null;
    captureVisiblePageHeights();
    const topH = spacerPixelAlong(0, range.start);
    const botH = spacerPixelAlong(range.end, total);

    const existingPages = Array.from(els.pages.querySelectorAll(".page"));
    existingPages.forEach((figure) => {
      const index = Number(figure.dataset.index);
      if (index < range.start || index >= range.end) {
        if (pageObserver) pageObserver.unobserve(figure);
        releasePageImages(figure);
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
    refreshReaderEndSize();
    observeReaderPages();
    if (anchor?.element?.isConnected) {
      restoreReaderAnchor(anchor);
    } else if (preserveScroll && getReaderScrollAlong() !== alongBeforeScroll) {
      setReaderScrollAlong(alongBeforeScroll);
    }
  }

  /**
   * リーダー内のページ位置へ移動（smooth 禁止）。
   * 縦はウィンドウ上端、横は読み始め側のステージ端に合わせる。
   * @param {number} index
   */
  function scrollReaderToIndex(index) {
    pageTurnAnimation?.cancel();
    refreshReaderEndSize();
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
    const top = target.getBoundingClientRect().top + window.scrollY;
    setReaderScrollAlong(top);
  }

  function goToReaderIndex(index) {
    const total = readerImages.length;
    if (!total) return;
    readerPinGen += 1;
    const next = spreadStart(Math.min(total - 1, Math.max(0, index | 0)));
    lastVisibleIndex = next;
    rebuildReaderWindow(next, { preserveScroll: false });
    scrollReaderToIndex(next);
    prioritizeReaderPage(next);
    if (isReaderPaged() || els.readerSpreads.checked) enqueuePrefetchAround(next);
    updateProgressLabel(next, total);
    saveProgress(readerRelPath, next);
  }

  function renderReaderPageAtSpacer(anchor) {
    const direction = isReaderHorizontal() && !isReaderLtr() ? -1 : 1;
    for (const pos of ["top", "bottom"]) {
      const spacer = els.pages.querySelector(`.page-spacer[data-pos="${pos}"]`);
      if (!spacer) continue;
      const edge = pageAlongViewportEdge(spacer);
      let offset = (anchor - edge) * direction;
      const gap = readerPageGap();
      // 先頭スペーサー後の隙間も、省略した最後のページに含める。
      const extent = pageAlongSize(spacer) + (pos === "top" ? gap : 0);
      if (offset < 0 || offset >= extent) continue;

      const first = pos === "top" ? 0 : winEnd;
      const last = (pos === "top" ? winStart : readerImages.length) - 1;
      const fallback = estimatedPageAlongSize();
      let index = first;
      for (; index < last; index += 1) {
        const step = (pageAlongSizes[index] || fallback) + gap;
        if (offset < step) break;
        offset -= step;
      }
      rebuildReaderWindow(index);
      restoreReaderAnchor({
        element: els.pages.querySelector(`.page[data-index="${index}"]`),
        edge: anchor - direction * offset,
      });
      return;
    }
  }

  /**
   * 進捗表示用: 基準線を越えている最後のページを現在ページとする。
   * IntersectionObserver の ratio 競合だと、スクロール中に 1〜2 戻ることがあるため使わない。
   * 仮想化時は data-index（DOM 順ではない）を現在ページにする。
   */
  function syncReaderProgressFromScroll() {
    // ページ送り中は一時的なスライド位置で読書進捗を上書きしない。
    if (isReaderPaged() || readerResizeActive || readerResizeRaf) return;
    const anchor = readerViewportAnchor();
    if (useReaderWindow) renderReaderPageAtSpacer(anchor);
    const pageEls = els.pages.querySelectorAll(".page");
    if (!pageEls.length) return;
    const total = readerImages.length;
    const relPath = readerRelPath;
    const horizontal = isReaderHorizontal();
    let currentIdx = Number(pageEls[0].dataset.index) || 0;
    for (let i = 0; i < pageEls.length; i++) {
      if (pageEls[i].hidden) continue;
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
      prioritizeReaderPage(currentIdx);
      updateProgressLabel(currentIdx, total);
      saveProgress(relPath, currentIdx);
    }
    if (!useReaderWindow) return;
    const margin = Math.max(4, Math.floor(READER_WINDOW_RADIUS / 4));
    if (
      (winStart > 0 && lastVisibleIndex <= winStart + margin) ||
      (winEnd < total && lastVisibleIndex >= winEnd - 1 - margin)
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
    const preserveVerticalAnchor = verticalHeightOnly &&
      (isReaderFitHeight() || !!els.pages.querySelector(".page[data-spread]"));
    // 縦読み・横幅合わせでは高さだけのviewport変化で画像寸法が変わらない。
    // キャッシュ再計算や強制スクロールを行わず、スクロール位置をそのまま保つ。
    if (verticalHeightOnly && !preserveVerticalAnchor) {
      refreshReaderEndSize();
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
      refreshReaderEndSize();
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
    // 拡大中の1本指操作はブラウザのパンに任せ、ページ先頭へ引き戻さない。
    els.readerStage.classList.toggle("is-zoomed", isReaderZoomed());
    if (isReaderZoomed()) return;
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
    els.readerStage.classList.toggle("is-zoomed", isReaderZoomed());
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
    if (!isReaderPaged()) {
      getReaderScrollRoot().addEventListener("scroll", readerScrollHandler, {
        passive: true,
      });
    }
    if (isReaderHorizontal() && els.readerStage) {
      let lastWheelAt = -Infinity;
      let wheelDistance = 0;
      let turned = false;
      readerWheelHandler = (ev) => {
        if (ev.ctrlKey || ev.metaKey) return;
        if (isReaderPaged()) {
          if (isReaderZoomed()) return;
          ev.preventDefault();
          // トラックパッドの慣性で連続してページが飛ばないよう、ひとまとまりで1回。
          const now = performance.now();
          if (now - lastWheelAt > 160) {
            wheelDistance = 0;
            turned = false;
          }
          lastWheelAt = now;
          if (turned) return;
          const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX)
            ? ev.deltaY : pageDeltaForSide(ev.deltaX);
          wheelDistance += ev.deltaMode === 0 ? delta : delta * 40;
          if (Math.abs(wheelDistance) >= 32) {
            turned = true;
            turnReaderPage(Math.sign(wheelDistance));
          }
          return;
        }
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
      lastVisibleIndex = spreadStart(keepIndex);
      refreshReaderSpacers();
      scrollReaderToIndex(lastVisibleIndex);
      enqueuePrefetchAround(lastVisibleIndex);
      if (total) updateProgressLabel(lastVisibleIndex, total);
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
    resetReaderTouch();
    pageTurnAnimation?.cancel();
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
    refreshReaderEndSize();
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

  function prioritizeReaderPage(index) {
    // 近くの先読みは残し、遠くへ移動したときは以前の通信で枠を塞がない。
    pageLoadQueue.cancelWhere((slot) => {
      if (!slot.isConnected) return true;
      if (slot.dataset.retrying && !slot.dataset.loading) return false;
      const figure = slot.closest(".page");
      if (Math.abs(Number(figure.dataset.index) - index) <= 4) return false;
      const rect = figure.getBoundingClientRect();
      return isReaderHorizontal()
        ? rect.right < -200 || rect.left > window.innerWidth + 200
        : rect.bottom < -200 || rect.top > window.innerHeight + 200;
    });
    const target = els.pages.querySelector(`.page[data-index="${index}"] .page-slot`);
    if (target && !target.dataset.loading && target.dataset.quality !== els.readerQuality.value) {
      pageLoadQueue.enqueue(target, null, true);
    }
  }

  function enqueuePrefetchAround(index) {
    const total = readerImages.length;
    const idxs = [index, index + 1, index - 1].filter(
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
    const volume = RQ.volumePart(data.path || "");
    const series = volume && !volume.title ? volume.parent.split("/").pop() : "";
    els.readerSeries.hidden = !series;
    els.readerSeries.textContent = series;
    els.readerTitle.textContent = title;
    els.readerTitle.title = data.path || title;
    document.title = `${series ? series + " / " : ""}${title} — 作品プレビュー`;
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
    els.readerProgress.title = volume ? "ページ・巻へ移動" : "ページへ移動";
    pageAlongSizes = [];
    useReaderWindow = images.length > READER_VIRT_THRESHOLD;
    els.readerEnd.hidden = false;
    els.btnReaderFinish.textContent = data.imageTruncated ? "ページへ移動" : "読了メニュー";

    let start;
    if (typeof pageIndex === "number" && Number.isFinite(pageIndex)) {
      start = pageIndex;
    } else {
      start = loadProgress(readerRelPath);
    }
    start = Math.min(Math.max(0, start), images.length - 1);
    lastVisibleIndex = start;
    recentDirty = true;
    flushRecentRead();
    updateProgressLabel(start, images.length);

    rebuildReaderWindow(start, { force: true });
    scrollReaderToIndex(start);
    enqueuePrefetchAround(start);
    bindReaderScrollTracking();
    bindReaderResizeTracking();
  }

  async function navigate(mode, path, opts) {
    setHash(mode, path || "", opts);
    await syncFromHash({ restoreScroll: opts?.restoreScroll });
  }

  let syncSeq = 0;
  let syncedUrl = "";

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

  function showBrowseError(path, error) {
    destroyReader();
    showBrowse();
    current = null;
    showLocation(path, "", null);
    const name = path.split("/").pop() || "ルート";
    document.title = `${name} — 作品プレビュー`;
    els.btnBack.hidden = !path;
    const goUp = () => navigate("browse", parentPathOf(path), { restoreScroll: true });
    els.btnBack.onclick = goUp;
    const reason = error.message === "not_found" ? "フォルダが見つかりません。"
      : error.message === "access_denied" ? "このフォルダにはアクセスできません。"
      : "接続を確認して、もう一度お試しください。";
    els.browseStatus.textContent = `「${name}」の読み込みに失敗しました。${reason}`;
    const actions = document.createElement("div");
    actions.className = "browse-error-actions";
    function addButton(label, action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn";
      button.textContent = label;
      button.onclick = action;
      actions.appendChild(button);
    }
    addButton("再試行", () => syncFromHash({ restoreScroll: true }));
    if (path) addButton("親フォルダへ", goUp);
    els.dirGrid.className = "grid";
    els.dirGrid.replaceChildren(actions);
    applyBrowseScroll(0);
  }

  async function syncFromHash({ resetScroll = false, restoreScroll = false } = {}) {
    const seq = ++syncSeq;
    syncedUrl = location.href;
    // 前フォルダの段階描画が残らないようにする
    cancelBrowseChunkRender();
    const route = parseHash();
    const { mode, path, pageIndex, query, sort } = route;
    els.browseQuery.value = query;
    syncSearchClear();
    syncBrowseSortButtons(sort);
    const prevPath = current ? current.path || "" : "";
    const nextPath = path || "";

    // 取得中の中間位置で遷移元を上書きしない。
    saveCurrentBrowseScroll();
    const browseKey = browseHash(nextPath, query, sort);
    const shouldRestore = !resetScroll && (
      restoreScroll || isBrowseBackNavigation(prevPath, nextPath) || renderedBrowseHash === browseKey
    );
    const restoreY = shouldRestore ? browseScrollByHash.get(browseKey) ?? 0 : 0;
    renderedBrowseHash = null;

    // 一覧 API が古い画像の接続待ちにならないよう、画面を残したまま先に中断する。
    if (!els.readerView.hidden) stopReaderLoading();
    setLoadingOverlay(true);
    try {
      let data = await fetchBrowse(path, route);
      if (seq !== syncSeq) return;
      // 保存した読書URLの画像がなくなった場合だけ、表紙付きの一覧に戻す。
      if (mode === "read" && !data.images.length && thumbsEnabled()) {
        data = await fetchBrowse(path, { ...route, mode: "browse" });
        if (seq !== syncSeq) return;
      }
      // 画像だけの葉フォルダに到達したら、一覧を挟まずリーダーへ自動遷移
      const isImageLeaf =
        data.readable &&
        data.images.length > 0 &&
        (data.dirCount ?? data.dirs.length) === 0;
      // 書庫直下の明示的な一覧URL（#path=）は「一覧へ」の戻り先にもなる。
      const autoOpenLeaf = isImageLeaf && (data.path || !location.hash);
      if (autoOpenLeaf || (mode === "read" && data.readable && data.images.length)) {
        current = data;
        renderCrumbs(data.path || "");
        if (mode !== "read") {
          // 履歴を積まず browse→read に置換。戻るスワイプ＝親一覧
          setHash("read", path, { replace: true });
          syncedUrl = location.href;
        }
        openReader(data, pageIndex);
        return;
      }
      destroyReader();
      showBrowse();
      renderBrowse(data, browseKey, restoreY);
      document.title = data.name
        ? `${data.name} — 作品プレビュー`
        : "作品プレビュー";
    } catch (e) {
      if (seq !== syncSeq) return;
      if (e && (e.name === "AbortError" || e.message === "The user aborted a request.")) {
        return;
      }
      cancelBrowseChunkRender();
      showBrowseError(path, e);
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
    dialog.scrollTop = 0;
    els.btnCloseReaderSettings.focus({ preventScroll: true });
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

  // 一覧遷移とは別の要求にして、巻を探すだけで読書中の画像や一覧を中断しない。
  let volumeRequest = null;
  function cancelVolumeRequest() {
    volumeRequest?.abort();
    volumeRequest = null;
  }

  async function changeVolume(volume) {
    cancelVolumeRequest();
    volumeRequest = new AbortController();
    const { signal } = volumeRequest;
    els.btnPrevVolume.disabled = els.btnNextVolume.disabled = true;
    els.readerVolumeStatus.textContent = "巻を開いています…";
    try {
      // 表紙なし一覧の readable は未調査でも false。移動先の画像は選択時に確認する。
      const data = await requestBrowse(volume.path, { mode: "read" }, signal);
      if (signal.aborted || !els.readerPageJumpDialog.open) return;
      if (data.path !== volume.path || !data.readable || !data.images?.length) {
        els.readerVolumeStatus.textContent = "この巻には読める画像がありません。";
        return;
      }
      // 巻をまたいでも「一覧へ」は元の検索結果や最近読んだ作品に戻す。
      setHash("read", data.path, { replace: true });
      syncedUrl = location.href;
      current = data;
      renderCrumbs(data.path);
      openReader(data, null);
    } catch (_) {
      if (!signal.aborted) els.readerVolumeStatus.textContent = "巻を開けませんでした。もう一度お試しください。";
    } finally {
      if (!signal.aborted) els.btnPrevVolume.disabled = els.btnNextVolume.disabled = false;
    }
  }

  async function loadVolumeLinks() {
    cancelVolumeRequest();
    const part = RQ.volumePart(readerRelPath);
    const nav = els.readerVolumeNav;
    nav.hidden = !part;
    if (!part) return;
    volumeRequest = new AbortController();
    const { signal } = volumeRequest;
    const status = els.readerVolumeStatus;
    els.btnPrevVolume.hidden = els.btnNextVolume.hidden = true;
    status.textContent = "前後の巻を確認しています…";
    try {
      const listing = await requestBrowse(part.parent, { mode: "read" }, signal);
      if (signal.aborted || !els.readerPageJumpDialog.open) return;
      const { previous, next } = RQ.adjacentVolumes(readerRelPath, listing);
      status.textContent = "";
      nav.hidden = !previous && !next;
      for (const [button, label, volume] of [
        [els.btnPrevVolume, "前巻", previous],
        [els.btnNextVolume, "次巻", next],
      ]) {
        if (!volume) continue;
        button.hidden = false;
        button.disabled = false;
        button.textContent = `${label}　${volume.name}`;
        button.onclick = () => changeVolume(volume);
      }
    } catch (_) {
      if (!signal.aborted) status.textContent = "前後の巻を確認できませんでした。";
    }
  }

  function openReaderPageJump(finished = false) {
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
    els.readerPageJumpTitle.textContent = finished ? "読了" : els.readerProgress.title;
    els.readerPageJumpForm.hidden = finished;
    els.readerFinishActions.hidden = !finished && (spreadEnd(lastVisibleIndex) !== total - 1 || !!current?.imageTruncated);
    syncReaderPageJumpControls(lastVisibleIndex + 1, total);
    if (els.readerPageDirectEntry) els.readerPageDirectEntry.open = false;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    loadVolumeLinks();
    if (!finished) els.readerPageSlider.focus();
  }

  function closeReaderPageJump() {
    cancelVolumeRequest();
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

  // 設定画面と同じテンプレートのIDだけを保存し、既定ではサーバー設定に従う。
  const templates = window.ImageTemplates || [];
  for (const { id, label } of templates) els.readerQuality.add(new Option(label, id));
  function updateTemplateHint() {
    const preset = templates.find(item => item.id === els.readerQuality.value);
    els.readerQualityHint.textContent = preset
      ? `${preset.size} px ・ 品質 ${preset.quality} ・ ${["", "高速", "バランス", "高圧縮"][preset.mode]}モード`
      : "サーバーの画質設定を使います。選択はこのブラウザに保存されます。";
  }
  try {
    const saved = localStorage.getItem(STORAGE_QUALITY);
    if (Array.from(els.readerQuality.options).some(option => option.value === saved)) {
      els.readerQuality.value = saved;
    }
  } catch (_) { /* 保存先が使えなくても画質は選択できる。 */ }

  updateTemplateHint();
  els.readerQuality.addEventListener("change", () => {
    updateTemplateHint();
    try {
      localStorage.setItem(STORAGE_QUALITY, els.readerQuality.value);
    } catch (_) { /* このタブだけに反映する。 */ }
    if (!readerImages.length) return;
    // 前の変換結果が後から表示されないように通信と監視を更新する。
    // 表示中の画像は次の画像の読み込みが終わるまで残す。
    pageLoadQueue.clear();
    pageObserver?.disconnect();
    pageObserver = null;
    failedReaderPages.clear();
    els.pages.querySelectorAll(".page-slot.error").forEach(slot => {
      slot.classList.remove("error");
      slot.querySelector(".page-load-error")?.remove();
      delete slot.dataset.retrying;
    });
    els.qualityStatus.textContent = "";
    enqueuePrefetchAround(lastVisibleIndex);
    observeReaderPages();
  });

  // サムネイル・テーマの復元（サムネイルは既定オフ＝軽量）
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

  function syncSearchClear() {
    els.browseClear.disabled = !els.browseQuery.value && !parseHash().query;
  }
  els.browseQuery.addEventListener("input", syncSearchClear);
  window.addEventListener("keydown", event => {
    if (!els.readerView.hidden || event.isComposing || event.defaultPrevented ||
        event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "/" && event.target !== els.browseQuery) {
      event.preventDefault();
      els.browseQuery.focus();
      els.browseQuery.select();
    } else if (event.key === "Escape" && event.target === els.browseQuery) {
      event.preventDefault();
      if (!els.browseClear.disabled) els.browseClear.click();
      else els.browseQuery.blur();
    }
  });
  els.browseTop.addEventListener("click", () => {
    applyBrowseScroll(0);
    els.browseTitle.focus({ preventScroll: true });
  });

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
  els.readerStage.addEventListener("click", (ev) => {
    if (ev.pointerType === "touch" || ev.sourceCapabilities?.firesTouchEvents ||
        ev.target.closest("button, a, input") || !els.loadingOverlay.hidden) return;
    handleReaderTap(ev.clientX, ev.clientY);
  });
  if (els.btnReaderSettings) {
    els.btnReaderSettings.addEventListener("click", openReaderSettings);
  }
  els.btnReaderFinish.addEventListener("click", () => openReaderPageJump(!current?.imageTruncated));
  document.getElementById("btnReaderRestart").addEventListener("click", () => {
    closeReaderPageJump();
    goToReaderIndex(0);
  });
  document.getElementById("btnReaderReturn").addEventListener("click", () => {
    closeReaderPageJump();
    closeReaderToList();
  });
  if (els.readerProgress) {
    els.readerProgress.addEventListener("click", () => openReaderPageJump());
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
      if (els.readerPageJumpDialog.open) return;
      cancelVolumeRequest();
      if (!els.readerView.hidden && els.readerProgress) {
        els.readerProgress.focus({ preventScroll: true });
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
  readerSettingsRadios("readerHorizontalMode").forEach((input) => {
    input.addEventListener("change", () => {
      if (!input.checked || !isReaderHorizontal()) return;
      horizontalMode = input.value === "paged" ? "paged" : "scroll";
      try {
        localStorage.setItem(STORAGE_HORIZONTAL_MODE, horizontalMode);
      } catch (_) {
        /* private mode 等 */
      }
      applyScrollAxisClass("horizontal");
      relayoutReaderForAxis();
    });
  });
  readerSettingsRadios("readerTapMode").forEach((input) => {
    input.addEventListener("change", () => {
      if (!input.checked) return;
      tapMode = input.value;
      try {
        localStorage.setItem(STORAGE_TAP_MODE, tapMode);
      } catch (_) {
        /* 保存できない環境でも現在の選択を使う。 */
      }
      syncReaderSettingsControls();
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

  // 履歴移動の popstate と hashchange は同じ URL を一度だけ描画する。
  function syncFromHistory(restoreScroll) {
    if (location.href !== syncedUrl) syncFromHash({ restoreScroll });
  }

  window.addEventListener("hashchange", () => syncFromHistory(false));
  window.addEventListener("popstate", (event) => {
    syncFromHistory(Boolean(event.state?.reviewEntry));
  });

  window.addEventListener("scroll", () => {
    if (els.browseView.hidden) return;
    saveCurrentBrowseScroll();
    els.browseTop.hidden = window.scrollY < window.innerHeight;
  }, { passive: true });

  // 通常クリックは pushState で進み、新規タブなどでは元の href を使う。
  function onBrowseLinkClick(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    const link = event.target.closest("a[data-path]");
    if (!link) return;
    event.preventDefault();
    if (renderedBrowseHash && els.dirGrid.contains(link)) {
      history.replaceState({
        ...history.state, reviewReturnPath: link.dataset.path, reviewReturnFocus: event.detail === 0,
      }, "");
    }
    navigate("browse", link.dataset.path);
  }
  els.dirGrid.addEventListener("click", onBrowseLinkClick);
  els.crumbs.addEventListener("click", onBrowseLinkClick);

  // Esc でリーダー終了。j/k・Space は次/前。左右矢印は開き方向に従う。
  window.addEventListener("keydown", (ev) => {
    if (els.readerView.hidden || !els.loadingOverlay.hidden) return;
    // native modal が開いている間は Escape を dialog のみへ渡し、
    // reader のページ移動・終了処理へ到達させない。
    if (
      (els.readerSettingsDialog && els.readerSettingsDialog.open) ||
      (els.readerPageJumpDialog && els.readerPageJumpDialog.open)
    ) {
      return;
    }
    if (ev.key === "Escape") {
      if (!els.seekPreview.hidden) cancelSeek();
      else closeReaderToList();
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
    if (isReaderPaged()) turnReaderPage(delta);
    else goToReaderIndex(adjacentPage(delta));
  });

  syncFromHash();
})();
