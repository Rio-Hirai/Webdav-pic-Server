/**
 * 作品プレビュー UI
 *
 * - /review/api/browse でフォルダ階層を辿る
 * - 画像は ROOT 相対の既存 URL を img で要求し、サーバー側 WebP 変換をそのまま使う
 * - WebDAV クライアント向け挙動には触れない（別プレフィックスの閲覧専用）
 */

(function () {
  "use strict";

  const STORAGE_QUALITY = "review.quality";
  const STORAGE_THUMBS = "review.thumbs";
  const STORAGE_PROGRESS = "review.progress.";
  // 設定画面と共通（/setting のダーク切替と同期）
  const STORAGE_THEME = "settings_theme";

  const els = {
    crumbs: document.getElementById("crumbs"),
    qualityInput: document.getElementById("qualityInput"),
    thumbsToggle: document.getElementById("thumbsToggle"),
    themeToggle: document.getElementById("themeToggle"),
    btnBack: document.getElementById("btnBack"),
    browseView: document.getElementById("browseView"),
    browseStatus: document.getElementById("browseStatus"),
    dirGrid: document.getElementById("dirGrid"),
    readerView: document.getElementById("readerView"),
    readerTitle: document.getElementById("readerTitle"),
    readerProgress: document.getElementById("readerProgress"),
    pages: document.getElementById("pages"),
    readerEnd: document.getElementById("readerEnd"),
    btnCloseReader: document.getElementById("btnCloseReader"),
    topbar: document.getElementById("topbar"),
  };

  /** @type {{ path: string, dirs: any[], images: any[], readable: boolean, name: string, parent: string|null } | null} */
  let current = null;
  /** @type {IntersectionObserver | null} */
  let pageObserver = null;
  let lastVisibleIndex = 0;

  function getQuality() {
    const n = Number(els.qualityInput.value);
    if (!Number.isFinite(n)) return 70;
    return Math.min(100, Math.max(10, Math.round(n)));
  }

  /** 一覧サムネイル（表紙変換）を使うか。既定オフ。 */
  function thumbsEnabled() {
    return !!(els.thumbsToggle && els.thumbsToggle.checked);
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
      els.themeToggle.textContent = theme === "dark" ? "ライト" : "ダーク";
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

  function withQuality(url) {
    const q = getQuality();
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}q=${q}`;
  }

  function parseHash() {
    const raw = location.hash.replace(/^#/, "");
    if (!raw) return { mode: "browse", path: "" };
    const params = new URLSearchParams(raw);
    return {
      mode: params.get("mode") === "read" ? "read" : "browse",
      path: params.get("path") || "",
    };
  }

  function setHash(mode, path) {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (mode === "read") params.set("mode", "read");
    const next = params.toString();
    const hash = next ? "#" + next : "";
    if (location.hash !== hash) {
      history.pushState(null, "", location.pathname + location.search + hash);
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

  async function fetchBrowse(relPath) {
    const qs = new URLSearchParams({ path: relPath || "" });
    // サーバー側の表紙探索も thumbs 連動（オフ時は子 readdir を省略）
    if (thumbsEnabled()) qs.set("thumbs", "1");
    const res = await fetch(`/review/api/browse?${qs.toString()}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function showBrowse() {
    els.browseView.hidden = false;
    els.readerView.hidden = true;
    document.body.classList.remove("is-reading");
  }

  function showReader() {
    els.browseView.hidden = true;
    els.readerView.hidden = false;
    document.body.classList.add("is-reading");
  }

  function renderBrowse(data) {
    current = data;
    renderCrumbs(data.path || "");
    els.btnBack.hidden = !data.path;
    els.btnBack.onclick = () => {
      navigate("browse", data.parent || "");
    };

    if (!data.dirs.length && !data.images.length) {
      els.browseStatus.textContent = "このフォルダは空です。";
      els.dirGrid.innerHTML = "";
      els.dirGrid.className = "grid";
      return;
    }

    els.browseStatus.textContent = "";
    const showThumbs = thumbsEnabled();
    els.dirGrid.className = showThumbs ? "grid" : "list";
    const html = [];

    for (const d of data.dirs) {
      const badge = d.readable
        ? `<span class="badge">読める</span>`
        : d.imageCount
          ? `<span class="badge muted">${d.imageCount}枚</span>`
          : "";
      const href = `#${escapeHtml(new URLSearchParams({ path: d.path }).toString())}`;

      if (showThumbs) {
        const cover = d.coverUrl
          ? `<img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withQuality(d.coverUrl))}" alt="" />`
          : `<div class="cover placeholder" aria-hidden="true"></div>`;
        html.push(`
          <a class="card" href="${href}" data-path="${escapeHtml(d.path)}">
            ${cover}
            <div class="card-body">
              <div class="card-title">${escapeHtml(d.name)}</div>
              ${badge}
            </div>
          </a>`);
      } else {
        // テキスト行のみ。img を置かないので WebP 変換リクエストが発生しない
        html.push(`
          <a class="list-row" href="${href}" data-path="${escapeHtml(d.path)}">
            <div class="card-title">${escapeHtml(d.name)}</div>
            ${badge || `<span class="list-meta">フォルダ</span>`}
          </a>`);
      }
    }

    // 直下画像: サムネイル ON 時のみプレビュー（葉フォルダは自動でリーダーへ遷移）
    if (showThumbs) {
      for (const img of data.images.slice(0, 48)) {
        html.push(`
          <button type="button" class="card image-card" data-read-path="${escapeHtml(data.path || "")}">
            <img class="cover" loading="lazy" decoding="async" src="${escapeHtml(withQuality(img.url))}" alt="${escapeHtml(img.name)}" />
            <div class="card-body">
              <div class="card-title">${escapeHtml(img.name)}</div>
            </div>
          </button>`);
      }
      if (data.images.length > 48) {
        html.push(
          `<p class="more-hint">他 ${data.images.length - 48} 枚</p>`
        );
      }
    } else if (data.images.length && data.dirs.length) {
      html.push(
        `<p class="more-hint">直下に画像 ${data.images.length} 枚（サブフォルダもあるため一覧表示）</p>`
      );
    }

    els.dirGrid.innerHTML = html.join("");
    els.dirGrid.querySelectorAll(".image-card").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigate("read", btn.getAttribute("data-read-path") || "");
      });
    });
  }

  function destroyReader() {
    if (pageObserver) {
      pageObserver.disconnect();
      pageObserver = null;
    }
    els.pages.innerHTML = "";
    els.readerEnd.hidden = true;
  }

  function saveProgress(relPath, index) {
    try {
      localStorage.setItem(STORAGE_PROGRESS + relPath, String(index));
    } catch (_) {
      /* private mode 等 */
    }
  }

  function loadProgress(relPath) {
    try {
      const v = Number(localStorage.getItem(STORAGE_PROGRESS + relPath));
      return Number.isFinite(v) && v >= 0 ? v : 0;
    } catch (_) {
      return 0;
    }
  }

  function updateProgressLabel(index, total) {
    els.readerProgress.textContent = `${index + 1} / ${total}`;
  }

  /**
   * 縦スクロールリーダー。ページは遅延ロードし、表示位置を localStorage に保存する。
   */
  function openReader(data) {
    destroyReader();
    showReader();
    const images = data.images || [];
    const title = data.name || data.path || "作品";
    els.readerTitle.textContent = title;
    document.title = `${title} — 作品プレビュー`;

    if (!images.length) {
      els.pages.innerHTML = `<p class="status">画像がありません。</p>`;
      return;
    }

    const frag = document.createDocumentFragment();
    images.forEach((img, i) => {
      const figure = document.createElement("figure");
      figure.className = "page";
      figure.dataset.index = String(i);
      figure.innerHTML = `
        <div class="page-slot" data-src="${escapeHtml(withQuality(img.url))}">
          <span class="page-num">${i + 1}</span>
        </div>`;
      frag.appendChild(figure);
    });
    els.pages.appendChild(frag);
    els.readerEnd.hidden = false;

    pageObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const slot = entry.target.querySelector(".page-slot");
          if (slot && !slot.querySelector("img")) {
            const src = slot.getAttribute("data-src");
            const im = document.createElement("img");
            im.src = src;
            im.alt = "";
            im.decoding = "async";
            im.addEventListener(
              "error",
              () => {
                slot.classList.add("error");
                slot.insertAdjacentHTML(
                  "beforeend",
                  `<span class="err-msg">読み込み失敗</span>`
                );
              },
              { once: true }
            );
            slot.appendChild(im);
          }
          const idx = Number(entry.target.dataset.index);
          if (Number.isFinite(idx) && entry.intersectionRatio > 0.4) {
            lastVisibleIndex = idx;
            updateProgressLabel(idx, images.length);
            saveProgress(data.path || "", idx);
          }
        }
      },
      { root: null, rootMargin: "800px 0px", threshold: [0.15, 0.45] }
    );

    els.pages.querySelectorAll(".page").forEach((el) => pageObserver.observe(el));

    const resume = Math.min(loadProgress(data.path || ""), images.length - 1);
    updateProgressLabel(resume, images.length);
    requestAnimationFrame(() => {
      const target = els.pages.querySelector(`.page[data-index="${resume}"]`);
      if (target && resume > 0) {
        target.scrollIntoView({ block: "start" });
      } else {
        window.scrollTo(0, 0);
      }
    });
  }

  async function navigate(mode, path) {
    setHash(mode, path || "");
    await syncFromHash();
  }

  async function syncFromHash() {
    const { mode, path } = parseHash();
    els.browseStatus.textContent = "読み込み中…";
    try {
      const data = await fetchBrowse(path);
      // 画像だけの葉フォルダに到達したら、一覧を挟まず縦スクロールへ自動遷移
      const isImageLeaf =
        data.readable &&
        data.images.length > 0 &&
        data.dirs.length === 0;
      if (isImageLeaf || (mode === "read" && data.readable && data.images.length)) {
        current = data;
        renderCrumbs(data.path || "");
        if (mode !== "read") {
          setHash("read", path);
        }
        openReader(data);
        return;
      }
      destroyReader();
      showBrowse();
      renderBrowse(data);
      document.title = data.name
        ? `${data.name} — 作品プレビュー`
        : "作品プレビュー";
    } catch (e) {
      destroyReader();
      showBrowse();
      els.dirGrid.innerHTML = "";
      els.browseStatus.textContent = `読み込みに失敗しました: ${e.message}`;
    }
  }

  // 品質・サムネイル・テーマの復元（サムネイルは既定オフ＝軽量）
  applyTheme(getStoredTheme());
  try {
    const saved = localStorage.getItem(STORAGE_QUALITY);
    if (saved) els.qualityInput.value = saved;
    const thumbsSaved = localStorage.getItem(STORAGE_THUMBS);
    if (els.thumbsToggle) {
      els.thumbsToggle.checked = thumbsSaved === "1";
    }
  } catch (_) {
    /* ignore */
  }
  els.qualityInput.addEventListener("change", () => {
    try {
      localStorage.setItem(STORAGE_QUALITY, String(getQuality()));
    } catch (_) {
      /* ignore */
    }
  });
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
    // 同じ葉フォルダに戻すと即リーダー再突入するため、親フォルダ一覧へ戻す
    const parent =
      current && current.parent != null
        ? current.parent
        : parseHash().path.split("/").slice(0, -1).join("/");
    navigate("browse", parent);
  });

  window.addEventListener("hashchange", () => {
    syncFromHash();
  });
  window.addEventListener("popstate", () => {
    syncFromHash();
  });

  // Esc でリーダー終了
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !els.readerView.hidden) {
      els.btnCloseReader.click();
    }
  });

  syncFromHash();
})();
