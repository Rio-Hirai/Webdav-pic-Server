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
    loadingOverlay: document.getElementById("loadingOverlay"),
    dirGrid: document.getElementById("dirGrid"),
    readerView: document.getElementById("readerView"),
    readerBar: document.getElementById("readerBar"),
    readerTitle: document.getElementById("readerTitle"),
    readerProgress: document.getElementById("readerProgress"),
    pages: document.getElementById("pages"),
    readerStage: document.getElementById("readerStage"),
    readerEnd: document.getElementById("readerEnd"),
    readerTruncate: document.getElementById("readerTruncate"),
    btnCloseReader: document.getElementById("btnCloseReader"),
    btnScrollAxis: document.getElementById("btnScrollAxis"),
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

  /**
   * 切替ボタンの表示を現在軸に合わせる。押すと反対方向へ行く旨を title にする。
   * @param {"vertical"|"horizontal"} axis
   */
  function applyScrollAxisClass(axis) {
    const horizontal = axis === "horizontal";
    document.body.classList.toggle("is-reader-horizontal", horizontal);
    const btn = els.btnScrollAxis;
    if (!btn) return;
    const glyph = btn.querySelector(".icon-glyph");
    const label = horizontal ? "縦スクロールに切替" : "横スクロールに切替";
    if (glyph) glyph.textContent = horizontal ? "↕" : "↔";
    btn.title = label;
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", horizontal ? "true" : "false");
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
    if (RQ.parseReviewHash) return RQ.parseReviewHash(location.hash);
    return { mode: "browse", path: "", pageIndex: null };
  }

  /**
   * ハッシュを更新する。
   * @param {"browse"|"read"} mode
   * @param {string} path
   * @param {{ replace?: boolean, pageIndex?: number }} [opts] replace=true なら履歴を積まず上書き（葉→リーダー自動遷移用）。
   *   pageIndex は画像カードからの明示ページ（0 も進捗より優先）。
   */
  function setHash(mode, path, opts) {
    const pageIndex =
      opts && typeof opts.pageIndex === "number" ? opts.pageIndex : undefined;
    const hash = RQ.buildReviewHash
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
   * リーダー終了（「一覧へ」・Esc 共通）。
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
      `<a href="#${escapeHtml(new URLSearchParams({ path: "" }).toString())}" data-path="">ルート</a>`
    );
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const qs = new URLSearchParams({ path: acc }).toString();
      nodes.push(
        `<span class="sep">/</span><a href="#${escapeHtml(qs)}" data-path="${escapeHtml(acc)}">${escapeHtml(part)}</a>`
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

  function fetchBrowse(relPath) {
    if (browseAbort) browseAbort.abort();
    browseAbort = new AbortController();
    const qs = new URLSearchParams({ path: relPath || "" });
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
    document.body.classList.remove("is-reading", "is-reader-horizontal");
  }

  function showReader() {
    els.browseView.hidden = true;
    els.readerView.hidden = false;
    document.body.classList.add("is-reading");
    applyScrollAxisClass(getStoredScrollAxis());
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
    const href = `#${escapeHtml(new URLSearchParams({ path: d.path }).toString())}`;
    if (showThumbs) {
      const cover = d.coverUrl
        ? `<img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withCoverSize(d.coverUrl))}" alt="" />`
        : `<div class="cover placeholder" aria-hidden="true"></div>`;
      return `
          <a class="card" href="${href}" data-path="${escapeHtml(d.path)}">
            ${cover}
            <div class="card-body">
              <div class="card-title">${escapeHtml(d.name)}</div>
              ${badge}
            </div>
          </a>`;
    }
    // テキスト行のみ。img を置かないので WebP 変換リクエストが発生しない
    return `
          <a class="list-row" href="${href}" data-path="${escapeHtml(d.path)}">
            <div class="card-title">${escapeHtml(d.name)}</div>
            ${badge || `<span class="list-meta">フォルダ</span>`}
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
    if (data.images.length && data.dirs.length) {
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

    if (!data.dirs.length && !data.images.length) {
      els.browseStatus.textContent = "このフォルダは空です。";
      els.dirGrid.innerHTML = "";
      els.dirGrid.className = "grid";
      applyBrowseScroll(data.path || "");
      return;
    }

    els.browseStatus.textContent = "";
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
    if (resumeScrollTimer) {
      window.clearTimeout(resumeScrollTimer);
      resumeScrollTimer = 0;
    }
    pageLoadQueue.clear();
    clearReaderScrollTracking();
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
    els.pages.innerHTML = "";
    els.readerEnd.hidden = true;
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
        slot.classList.add("is-loaded");
        slot.style.height = "";
        slot.style.width = "";
        const figure = slot.closest(".page");
        if (figure && figure.isConnected) {
          const i = Number(figure.dataset.index);
          const size = pageAlongSize(figure);
          if (Number.isFinite(i) && size > 0) pageAlongSizes[i] = size;
        }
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
    // 横は右開きなので「読みの開始辺」は右端
    return isReaderHorizontal() ? rect.right : rect.top;
  }

  /**
   * 現在ページ判定の基準線。縦はスティッキーバー直下、横（右開き）はステージ右端。
   */
  function readerViewportAnchor() {
    if (isReaderHorizontal() && els.readerStage) {
      return els.readerStage.getBoundingClientRect().right - 4;
    }
    return ((els.readerBar && els.readerBar.offsetHeight) || 0) + 4;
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
   * 未ロードページの進行方向サイズ。縦は幅×1.5（aspect 2/3）。
   * 横は1ページ＝ステージ幅（画像は contain）。clientWidth=0 のときは innerWidth。
   */
  function estimatedPageAlongSize() {
    if (isReaderHorizontal()) {
      const measured =
        (els.readerStage && els.readerStage.clientWidth) || 0;
      return Math.max(1, Math.round(measured > 0 ? measured : window.innerWidth || 400));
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
    if (slot && Number.isFinite(known) && known > 0 && !isReaderHorizontal()) {
      // 横は CSS で 100cqw 固定。インライン幅を付けると画面幅と食い違う。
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
      if (!opts || !opts.force) return;
      if (pageObserver) pageObserver.disconnect();
      els.pages.innerHTML = "";
      const frag = document.createDocumentFragment();
      readerImages.forEach((img, i) => {
        frag.appendChild(createPageFigure(img, i));
      });
      els.pages.appendChild(frag);
      winStart = 0;
      winEnd = total;
      ensurePageObserver();
      els.pages.querySelectorAll(".page").forEach((el) => pageObserver.observe(el));
      return;
    }

    const range = RQ.readerWindowRange
      ? RQ.readerWindowRange(center, total, READER_WINDOW_RADIUS)
      : { start: 0, end: total };
    if (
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
    ensurePageObserver();
    const currentPages = els.pages.querySelectorAll(".page");
    currentPages.forEach((el) => {
      if (!el.dataset.observed) {
        pageObserver.observe(el);
        el.dataset.observed = "1";
      }
    });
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
      applyHorizontalScrollForScreenDelta(
        stage.getBoundingClientRect().right - target.getBoundingClientRect().right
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
    const pageEls = els.pages.querySelectorAll(".page");
    if (!pageEls.length) return;
    const total = readerImages.length;
    const relPath = readerRelPath;
    const anchor = readerViewportAnchor();
    const horizontal = isReaderHorizontal();
    let currentIdx = Number(pageEls[0].dataset.index) || 0;
    for (let i = 0; i < pageEls.length; i++) {
      const edge = pageAlongViewportEdge(pageEls[i]);
      // 縦: 上辺が基準線を越えたら現在。横（右開き）: 右辺が右基準線に達したら現在。
      const passed = horizontal ? edge >= anchor : edge <= anchor;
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
        applyHorizontalScrollForScreenDelta(ev.deltaY);
      };
      els.readerStage.addEventListener("wheel", readerWheelHandler, {
        passive: false,
      });
    }
  }

  /**
   * 軸切替時に仮想化サイズと Observer の root を作り直す。現在ページは維持する。
   */
  function relayoutReaderForAxis() {
    if (els.readerView.hidden || !readerImages.length) return;
    pageAlongSizes = [];
    winStart = 0;
    winEnd = 0;
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
    if (isReaderHorizontal()) {
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    } else if (els.readerStage) {
      els.readerStage.scrollLeft = 0;
    }
    rebuildReaderWindow(lastVisibleIndex, { force: true });
    bindReaderScrollTracking();
    scrollReaderToIndex(lastVisibleIndex);
    enqueuePrefetchAround(lastVisibleIndex);
    syncReaderProgressFromScroll();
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
   * 読み方向は localStorage。hash には載せない。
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

    if (start <= 0) {
      enqueuePrefetchAround(0);
      if (isReaderHorizontal()) {
        // 初回レイアウト前は stage 幅が 0 のことがある。rAF 2 回で右端（先頭）へ固定する。
        const pin = () => scrollReaderToIndex(0);
        pin();
        requestAnimationFrame(() => {
          pin();
          requestAnimationFrame(pin);
        });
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
    const finishResumeScroll = () => {
      if (finished) return;
      finished = true;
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

  async function syncFromHash() {
    const seq = ++syncSeq;
    // 前フォルダの段階描画が残らないようにする
    cancelBrowseChunkRender();
    const { mode, path, pageIndex } = parseHash();
    const prevPath = current ? current.path || "" : "";
    const nextPath = path || "";

    // 遷移前の一覧スクロールを記憶（戻るスワイプ用）
    saveCurrentBrowseScroll();

    if (restoreBrowseScrollOnNext || isBrowseBackNavigation(prevPath, nextPath)) {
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
      const data = await fetchBrowse(path);
      if (seq !== syncSeq) return;
      // 画像だけの葉フォルダに到達したら、一覧を挟まずリーダーへ自動遷移
      const isImageLeaf =
        data.readable &&
        data.images.length > 0 &&
        data.dirs.length === 0;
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

  els.btnCloseReader.addEventListener("click", () => {
    closeReaderToList();
  });
  if (els.btnScrollAxis) {
    els.btnScrollAxis.addEventListener("click", () => {
      setScrollAxis(isReaderHorizontal() ? "vertical" : "horizontal");
    });
  }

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

  // Esc でリーダー終了。j/k・Space は次/前。横の左右矢印は右開き（左＝次）。
  window.addEventListener("keydown", (ev) => {
    if (els.readerView.hidden) return;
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
      // 横は右開き: 右矢印は前ページ（右へ戻る）
      delta = isReaderHorizontal() ? -1 : 1;
    } else if (ev.key === "ArrowLeft") {
      delta = isReaderHorizontal() ? 1 : -1;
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
