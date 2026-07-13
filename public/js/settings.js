// ==========================================
// WebDAV Pic Server - 設定画面スクリプト
// このスクリプトはフォームとサーバ上の設定ファイル (config.json) を同期します。
//   - /setting/data から取得してフォームに反映 (loadConfig)
//   - フォーム値から JSON を組み立て /setting/save に POST (saveConfig)
//   - スライダー出力、トグルスイッチ、未保存(dirty)検出、テーマ切替などのUI補助
// ==========================================

// デバッグ用: true にすると例外を console.warn に出力する。
// 通常は UI を壊さないよう例外は握りつぶす（過去の挙動）。
const SETTINGS_DEBUG = false;

// 例外を握りつぶしつつ、必要なら警告ログを出すヘルパー
function safe(fn, label) {
  try {
    return fn();
  } catch (e) {
    if (SETTINGS_DEBUG) console.warn(`[settings:${label || "?"}]`, e);
  }
}

// フォーム要素と設定キーのマッピング
const keys = [
  "COMPRESSION_ENABLED",
  "COMPRESSION_THRESHOLD",
  "PORT",
  "ROOT_PATH",
  "MAX_LIST",
  "IMAGE_CONVERSION_ENABLED",
  "PHOTO_SIZE",
  "DEFAULT_QUALITY",
  "IMAGE_MODE",
  "CACHE_TTL_MS",
  "CACHE_MIN_SIZE",
  "MAX_CONCURRENCY",
  "SHARP_MEMORY_LIMIT",
  "SHARP_PIXEL_LIMIT",
  "WEBP_EFFORT",
  "WEBP_EFFORT_FAST",
  "WEBP_PRESET",
  "WEBP_REDUCTION_EFFORT",
  "WEBP_DETAILED_ENABLED",
  "RATE_LIMIT_ENABLED",
  "RATE_LIMIT_REQUESTS",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_QUEUE_SIZE",
  "EMERGENCY_DISABLE_RATE_LIMIT",
  "STACK_MAX_SIZE",
  "STACK_PROCESSING_DELAY_MS",
  "RESTART_ENABLED",
  "RESTART_TIME",
  "MAGICK_PATH",
  "PRELOAD_ENABLED",
  "PRELOAD_MAX_FILES",
  "PRELOAD_CONCURRENCY",
  "MEMORY_CACHE_MAX_SIZE_MB",
];

// DOM ヘルパー
const byId = (id) => document.getElementById(id);
const rowOf = (id) => {
  const el = byId(id);
  return el ? el.closest(".row") : null;
};
function setRowsHidden(rows, hide) {
  for (const r of rows) {
    if (!r) continue;
    if (hide) r.classList.add("hidden");
    else r.classList.remove("hidden");
  }
}
function markAsChild(rows, level) {
  for (const r of rows) {
    if (!r) continue;
    if (level === "child-2") {
      r.classList.remove("child");
      r.classList.add("child-2");
    } else {
      r.classList.add("child");
    }
  }
}

const statusEl = byId("status");
const popupContainer = byId("statusPopupContainer");
const rawEl = byId("raw");
const themeBtn = byId("themeToggle");
const statsEls = {
  panel: byId("statsPanel"),
  refreshBtn: byId("statsRefresh"),
  savedBytes: byId("statsSavedBytes"),
  savedPercent: byId("statsSavedPercent"),
  requestCount: byId("statsRequestCount"),
  since: byId("statsSince"),
  updated: byId("statsUpdated"),
  tbody: byId("statsCategoryBody"),
};
// 未保存検出のための初期スナップショット
let initialConfigJson = null;
let statsIntervalId = null;

// テーマ切替ヘルパー（ライト/ダーク）
// フッターはアイコン表示: ダーク中は ☀️（ライトへ）、ライト中は 🌙（ダークへ）
function applyTheme(theme) {
  if (theme === "dark")
    document.documentElement.setAttribute("data-theme", "dark");
  else document.documentElement.removeAttribute("data-theme");
  safe(() => {
    if (!themeBtn) return;
    const glyph = themeBtn.querySelector(".icon-glyph");
    const icon = theme === "dark" ? "☀️" : "🌙";
    const label = theme === "dark" ? "ライトモード" : "ダークモード";
    if (glyph) glyph.textContent = icon;
    else themeBtn.textContent = icon;
    themeBtn.title = label;
    themeBtn.setAttribute("aria-label", `${label}に切替`);
  }, "applyTheme");
}

function loadTheme() {
  safe(() => {
    const t = localStorage.getItem("settings_theme") || "light";
    applyTheme(t);
  }, "loadTheme");
}

function toggleTheme() {
  safe(() => {
    const current =
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : "light";
    const next = current === "dark" ? "light" : "dark";
    localStorage.setItem("settings_theme", next);
    applyTheme(next);
  }, "toggleTheme");
}

const statsCategoryLabels = {
  image: "画像変換",
  text: "テキスト圧縮",
};

function formatBytesHuman(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = num;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function formatPercentFromRatio(ratio) {
  const num = Number(ratio);
  if (!Number.isFinite(num) || num <= 0) return "0%";
  const value = num * 100;
  return `${value.toFixed(value >= 10 ? 1 : 2)}%`;
}

function formatDateTime(isoString) {
  if (!isoString) return "--";
  try {
    return new Date(isoString).toLocaleString("ja-JP", { hour12: false });
  } catch (e) {
    return isoString;
  }
}

// メッセージ内容に応じた装飾情報を返す
function resolveStatusVisual(message, err) {
  const base = { className: "", title: "お知らせ", icon: "i" };
  if (!message) return base;
  if (err) return { className: "is-error", title: "エラー", icon: "!" };
  if (/完了|成功|完了しました|保存が完了/.test(message)) {
    return { className: "is-success", title: "成功", icon: "✓" };
  }
  if (/中|実行|確認|読み込み/.test(message)) {
    return { className: "is-progress", title: "処理中", icon: "…" };
  }
  return base;
}

// ステータスメッセージをポップアップ表示する
function showStatusPopup(message, err) {
  safe(() => {
    if (!popupContainer || !message) return;
    const visual = resolveStatusVisual(message, err);
    const item = document.createElement("div");
    item.className =
      "status-popup" + (visual.className ? ` ${visual.className}` : "");
    item.setAttribute("role", "status");
    const icon = document.createElement("span");
    icon.className = "status-popup-icon";
    icon.textContent = visual.icon;
    const body = document.createElement("div");
    body.className = "status-popup-body";
    const title = document.createElement("div");
    title.className = "status-popup-title";
    title.textContent = visual.title;
    const text = document.createElement("div");
    text.className = "status-popup-message";
    text.textContent = message;
    body.appendChild(title);
    body.appendChild(text);
    item.appendChild(icon);
    item.appendChild(body);
    popupContainer.appendChild(item);
    requestAnimationFrame(() => item.classList.add("is-visible"));
    setTimeout(() => {
      item.classList.remove("is-visible");
      setTimeout(() => {
        safe(() => item.remove(), "popup-remove");
      }, 220);
    }, 2000);
  }, "showStatusPopup");
}

function setStatus(msg, err) {
  safe(() => {
    if (msg) showStatusPopup(msg, err);
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.style.color = err ? "var(--danger)" : "";
  }, "setStatus");
}

function renderStats(snapshot) {
  if (!statsEls.panel) return;
  const totals = snapshot && snapshot.totals ? snapshot.totals : {};
  if (statsEls.savedBytes)
    statsEls.savedBytes.textContent = formatBytesHuman(totals.savedBytes);
  if (statsEls.savedPercent)
    statsEls.savedPercent.textContent = formatPercentFromRatio(
      totals.reductionRatio
    );
  if (statsEls.requestCount)
    statsEls.requestCount.textContent = (totals.requests || 0).toLocaleString(
      "ja-JP"
    );
  if (statsEls.since) {
    statsEls.since.textContent =
      snapshot && snapshot.since
        ? `開始: ${formatDateTime(snapshot.since)}`
        : "開始: --";
  }
  if (statsEls.updated) {
    statsEls.updated.textContent =
      snapshot && snapshot.lastUpdated
        ? `更新: ${formatDateTime(snapshot.lastUpdated)}`
        : "更新: --";
  }
  if (statsEls.tbody) {
    statsEls.tbody.innerHTML = buildStatsRows(
      snapshot && snapshot.categories
    );
  }
}

function renderStatsError(message) {
  if (!statsEls.panel || !statsEls.tbody) return;
  if (statsEls.savedBytes) statsEls.savedBytes.textContent = "--";
  if (statsEls.savedPercent) statsEls.savedPercent.textContent = "--";
  if (statsEls.requestCount) statsEls.requestCount.textContent = "--";
  if (statsEls.updated) statsEls.updated.textContent = "更新: エラー";
  statsEls.tbody.innerHTML = `<tr><td colspan="5" class="stats-empty">取得できませんでした (${message})</td></tr>`;
}

function buildStatsRows(categories) {
  const entries = Object.entries(categories || {});
  if (!entries.length) {
    return '<tr><td colspan="5" class="stats-empty">まだデータがありません</td></tr>';
  }
  return entries
    .map(([key, data]) => {
      const label = statsCategoryLabels[key] || key;
      const requests = (
        data && data.requests ? data.requests : 0
      ).toLocaleString("ja-JP");
      const saved = formatBytesHuman(data && data.savedBytes);
      const percent = formatPercentFromRatio(data && data.reductionRatio);
      const memoParts = [];
      if (data && data.cacheHits)
        memoParts.push(
          `キャッシュ ${data.cacheHits.toLocaleString("ja-JP")}件`
        );
      if (data && data.maxSavedBytes)
        memoParts.push(`最大 ${formatBytesHuman(data.maxSavedBytes)}`);
      const memo = memoParts.length ? memoParts.join(" / ") : "—";
      return `<tr><th scope="row">${label}</th><td>${requests}</td><td>${saved}</td><td>${percent}</td><td>${memo}</td></tr>`;
    })
    .join("");
}

async function loadStatsPanel(manual) {
  if (!statsEls.panel) return;
  if (manual) {
    if (statsEls.refreshBtn) statsEls.refreshBtn.disabled = true;
    showStatusPopup("通信量の削減状況を再読込中...", false);
  }
  try {
    const response = await fetch("/setting/stats");
    if (!response.ok) throw new Error("HTTP " + response.status);
    const snapshot = await response.json();
    renderStats(snapshot);
    if (manual) showStatusPopup("通信量の削減状況を更新しました", false);
  } catch (err) {
    const msg = err && err.message ? err.message : "unknown";
    renderStatsError(msg);
    if (manual)
      showStatusPopup("通信量の削減状況の取得に失敗しました: " + msg, true);
  } finally {
    if (manual && statsEls.refreshBtn) statsEls.refreshBtn.disabled = false;
  }
}

function initStatsPanel() {
  if (!statsEls.panel) return;
  loadStatsPanel(true);
  if (statsEls.refreshBtn) {
    statsEls.refreshBtn.addEventListener("click", () => loadStatsPanel(true));
  }
  if (statsIntervalId) clearInterval(statsIntervalId);
  statsIntervalId = setInterval(loadStatsPanel, 15000);
}

// PRELOAD_ENABLED のチェック状態に応じて子要素の表示/非表示を切り替える
function togglePreloadRows() {
  safe(() => {
    const preloadEnabledFlag = byId("PRELOAD_ENABLED");
    const rows = [
      byId("preload-max-files-row"),
      byId("preload-concurrency-row"),
      byId("memory-cache-max-size-row"),
    ];
    if (!preloadEnabledFlag || !rows.some(Boolean)) return;
    markAsChild(rows);
    setRowsHidden(rows, !preloadEnabledFlag.checked);
  }, "togglePreloadRows");
}

// 設定オブジェクトからフォーム要素に値を反映する
//  - チェックボックスは 'true'/'false' 文字列を真偽に変換
//  - 一部の項目は表示単位（秒/KB）に変換して表示する
function populateForm(cfg) {
  for (const k of keys) {
    const el = byId(k);
    if (!el) continue;
    const v = cfg[k];
    if (el.type === "checkbox") {
      el.checked =
        typeof v !== "undefined" ? String(v).toLowerCase() === "true" : false;
    } else {
      el.value = typeof v !== "undefined" ? v : "";
    }
  }
  // 生データプレビューを表示/更新
  buildRaw();
  // 圧縮閾値スライダーの表示を更新
  safe(() => {
    const compSlider = byId("COMPRESSION_THRESHOLD");
    const compOut = byId("COMPRESSION_THRESHOLD_VAL");
    if (compSlider && compOut) {
      const n = Number(compSlider.value || 0);
      compOut.textContent = isNaN(n) ? "0.00" : n.toFixed(2);
    }
    // 圧縮有効フラグに応じて圧縮閾値行を有効/無効化
    const compRow = compSlider ? compSlider.closest(".row") : null;
    const compFlag = byId("COMPRESSION_ENABLED");
    if (compRow && compFlag) {
      markAsChild([compRow]);
      setRowsHidden([compRow], !compFlag.checked);
    }
  }, "populateForm:compression");
  // CACHE_TTL_MS（設定ファイルは ms）を UI 用に秒に変換
  safe(() => {
    const el = byId("CACHE_TTL_MS");
    if (!el) return;
    const raw = cfg["CACHE_TTL_MS"];
    if (typeof raw === "undefined" || raw === "") return;
    const ms = Number(raw);
    if (!isNaN(ms)) el.value = String(Math.round(ms / 1000));
  }, "populateForm:cacheTtl");
  // CACHE_MIN_SIZE（設定ファイルは bytes）を UI 用に KB に変換
  safe(() => {
    const el = byId("CACHE_MIN_SIZE");
    if (!el) return;
    const raw = cfg["CACHE_MIN_SIZE"];
    if (typeof raw === "undefined" || raw === "") return;
    const bytes = Number(raw);
    if (!isNaN(bytes)) el.value = String(Math.round(bytes / 1024));
  }, "populateForm:cacheMin");
  // RATE_LIMIT_WINDOW_MS（設定ファイルは ms）を UI 用に秒に変換
  safe(() => {
    const el = byId("RATE_LIMIT_WINDOW_MS");
    if (!el) return;
    const raw = cfg["RATE_LIMIT_WINDOW_MS"];
    if (typeof raw === "undefined" || raw === "") return;
    const ms = Number(raw);
    if (!isNaN(ms)) el.value = String(Math.round(ms / 1000));
  }, "populateForm:rateLimitWindow");
  // PRELOAD_CONCURRENCY の表示を更新
  safe(() => {
    const pcSlider = byId("PRELOAD_CONCURRENCY");
    const pcOut = byId("PRELOAD_CONCURRENCY_VAL");
    if (!pcSlider || !pcOut) return;
    const raw = cfg["PRELOAD_CONCURRENCY"];
    if (typeof raw === "undefined" || raw === "") return;
    const n = Number(raw);
    if (!isNaN(n)) {
      pcSlider.value = String(Math.round(n));
      pcOut.textContent = String(Math.round(n));
    }
  }, "populateForm:preloadConcurrency");
  // PRELOAD_ENABLED のチェック状態に応じて子要素の表示/非表示を切り替え（初期化時）
  safe(togglePreloadRows, "populateForm:preloadRows");
  // 各スライダーの数値表示を初期化
  const sliderDefaults = [
    ["DEFAULT_QUALITY", "DEFAULT_QUALITY_VAL", 50, false],
    ["WEBP_EFFORT", "WEBP_EFFORT_VAL", 1, true],
    ["WEBP_EFFORT_FAST", "WEBP_EFFORT_FAST_VAL", 0, true],
    ["WEBP_REDUCTION_EFFORT", "WEBP_REDUCTION_EFFORT_VAL", 0, true],
    ["PHOTO_SIZE", "PHOTO_SIZE_VAL", 1080, true],
    ["MAX_CONCURRENCY", "MAX_CONCURRENCY_VAL", 4, true],
    ["SHARP_MEMORY_LIMIT", "SHARP_MEMORY_LIMIT_VAL", 512, true],
    ["PRELOAD_CONCURRENCY", "PRELOAD_CONCURRENCY_VAL", 5, true],
  ];
  for (const [sId, oId, def, round] of sliderDefaults) {
    safe(() => {
      const slider = byId(sId);
      const out = byId(oId);
      if (!slider || !out) return;
      const n = Number(slider.value || def);
      if (isNaN(n)) out.textContent = String(def);
      else out.textContent = round ? String(Math.round(n)) : String(n);
    }, `populateForm:slider:${sId}`);
  }
  // IMAGE_CONVERSION_ENABLED の初期状態に応じて画像変換関連項目を有効/無効化
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const imgConvRows = [
      byId("image-template-row"),
      byId("photo-size-row"),
      byId("default-quality-row"),
      byId("image-mode-row"),
      byId("webp-effort-row"),
      byId("webp-effort-fast-row"),
      byId("webp-detailed-enabled-row"),
      byId("webp-detailed-preset-row"),
      byId("webp-detailed-reduction-row"),
    ];
    if (!imgConvFlag || !imgConvRows.some(Boolean)) return;
    markAsChild(imgConvRows);
    setRowsHidden(imgConvRows, !imgConvFlag.checked);
  }, "populateForm:imageConversion");
  // IMAGE_MODE に応じて WebP effort 行を切り替え（IMAGE_CONVERSION_ENABLED が有効な場合のみ）
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const imgMode = byId("IMAGE_MODE");
    const webpRow = byId("webp-effort-row");
    const webpFastRow = byId("webp-effort-fast-row");
    if (!imgMode || !webpRow || !webpFastRow || !imgConvFlag || !imgConvFlag.checked)
      return;
    const isFast = String(imgMode.value) === "1";
    setRowsHidden([webpRow], isFast);
    setRowsHidden([webpFastRow], !isFast);
  }, "populateForm:imageMode");
  // WEBP_DETAILED_ENABLED に応じて詳細設定行を切り替え
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const webpDetailedFlag = byId("WEBP_DETAILED_ENABLED");
    const detailRows = [
      byId("webp-detailed-preset-row"),
      byId("webp-detailed-reduction-row"),
    ];
    if (!webpDetailedFlag || !detailRows.some(Boolean)) return;
    if (imgConvFlag && imgConvFlag.checked) {
      markAsChild(detailRows, "child-2");
      setRowsHidden(detailRows, !webpDetailedFlag.checked);
    } else {
      // IMAGE_CONVERSION_ENABLED が無効な場合は常に折り畳む
      setRowsHidden(detailRows, true);
    }
  }, "populateForm:webpDetailed");
  // RATE_LIMIT_ENABLED に応じてレート制限関連行を有効/無効化
  safe(() => {
    const rateFlag = byId("RATE_LIMIT_ENABLED");
    const rateRows = [
      rowOf("RATE_LIMIT_REQUESTS"),
      rowOf("RATE_LIMIT_WINDOW_MS"),
      rowOf("RATE_LIMIT_QUEUE_SIZE"),
    ];
    if (!rateFlag || !rateRows.some(Boolean)) return;
    markAsChild(rateRows);
    setRowsHidden(rateRows, !rateFlag.checked);
  }, "populateForm:rateLimit");
  // RESTART_ENABLED に応じて自動再起動時刻入力を有効/無効化
  safe(() => {
    const restartFlag = byId("RESTART_ENABLED");
    const restartTimeRow = rowOf("RESTART_TIME");
    if (!restartFlag || !restartTimeRow) return;
    markAsChild([restartTimeRow]);
    setRowsHidden([restartTimeRow], !restartFlag.checked);
  }, "populateForm:restart");
  // チェックボックス行のトグル表示をチェック状態に同期
  safe(() => {
    document.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      const row = cb.closest(".checkbox-row");
      if (!row) return;
      const sw = row.querySelector(".switch");
      if (!sw) return;
      if (cb.checked) sw.classList.add("on");
      else sw.classList.remove("on");
      sw.setAttribute("aria-checked", cb.checked ? "true" : "false");
    });
  }, "populateForm:switchSync");
}

// フォームの現在値を設定オブジェクトとして組み立てる
function buildConfigData() {
  const data = {};
  for (const k of keys) {
    const el = byId(k);
    if (!el) continue;

    let v;
    if (el.type === "checkbox") {
      v = el.checked;
    } else if (k === "CACHE_TTL_MS" || k === "RATE_LIMIT_WINDOW_MS") {
      // UI は秒、設定は ms
      const secs = Number(el.value || 0);
      v = Math.round((isNaN(secs) ? 0 : secs) * 1000);
    } else if (k === "CACHE_MIN_SIZE") {
      // UI は KB、設定は bytes
      const kb = Number(el.value || 0);
      v = Math.round((isNaN(kb) ? 0 : kb) * 1024);
    } else if (el.type === "number" || el.type === "range") {
      const n = parseFloat(el.value);
      v = isNaN(n) ? el.value : n;
    } else {
      v = el.value;
    }
    data[k] = v;
  }
  return data;
}

// テキストプレビュー（raw）を更新する
function buildRaw() {
  if (!rawEl) return;
  rawEl.textContent = JSON.stringify(buildConfigData(), null, 2);
}

// 保存ボタンの有効/無効を切り替える
function setSaveEnabled(enabled) {
  safe(() => {
    const btns = [byId("btnSave"), byId("btnSaveFixed")].filter(Boolean);
    for (const btn of btns) {
      btn.disabled = !enabled;
      if (!enabled) btn.setAttribute("aria-disabled", "true");
      else btn.removeAttribute("aria-disabled");
    }
  }, "setSaveEnabled");
}

// 初期スナップショットと比較して変更があれば true を返す（未保存判定）
function checkDirty() {
  try {
    const cur = JSON.stringify(buildConfigData());
    const dirty =
      initialConfigJson === null ? false : cur !== initialConfigJson;
    setSaveEnabled(dirty);
    return dirty;
  } catch (e) {
    if (SETTINGS_DEBUG) console.warn("[settings:checkDirty]", e);
    return false;
  }
}

// 入力の簡易バリデーションを行う
//  成功: {ok:true}
//  失敗: {ok:false, msg: 'エラーメッセージ'}
function validate() {
  const numOf = (id) => Number((byId(id) || { value: 0 }).value || 0);
  const port = numOf("PORT");
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return { ok: false, msg: "PORT は 1..65535 の整数で指定してください" };
  const q = numOf("DEFAULT_QUALITY");
  if (!Number.isFinite(q) || q < 1 || q > 100)
    return { ok: false, msg: "DEFAULT_QUALITY は 1..100 で指定してください" };
  const pct = Number((byId("COMPRESSION_THRESHOLD") || {}).value || -1);
  if (!Number.isFinite(pct) || pct < 0 || pct > 1)
    return {
      ok: false,
      msg: "COMPRESSION_THRESHOLD は 0.0 〜 1.0 の値で指定してください",
    };
  const cacheSecs = numOf("CACHE_TTL_MS");
  if (!Number.isFinite(cacheSecs) || cacheSecs < 0)
    return {
      ok: false,
      msg: "CACHE_TTL_MS は 0 以上の秒数で指定してください",
    };
  const rateWindowSecs = numOf("RATE_LIMIT_WINDOW_MS");
  if (!Number.isFinite(rateWindowSecs) || rateWindowSecs < 0)
    return {
      ok: false,
      msg: "RATE_LIMIT_WINDOW_MS は 0 以上の秒数で指定してください",
    };
  const cacheMinKb = numOf("CACHE_MIN_SIZE");
  if (!Number.isFinite(cacheMinKb) || cacheMinKb < 0)
    return {
      ok: false,
      msg: "CACHE_MIN_SIZE は 0 以上の KB で指定してください",
    };
  const preloadMaxFiles = numOf("PRELOAD_MAX_FILES");
  if (
    !Number.isInteger(preloadMaxFiles) ||
    preloadMaxFiles < 1 ||
    preloadMaxFiles > 1000
  )
    return {
      ok: false,
      msg: "PRELOAD_MAX_FILES は 1 〜 1000 の整数で指定してください",
    };
  const preloadConcurrency = numOf("PRELOAD_CONCURRENCY");
  if (
    !Number.isInteger(preloadConcurrency) ||
    preloadConcurrency < 1 ||
    preloadConcurrency > 20
  )
    return {
      ok: false,
      msg: "PRELOAD_CONCURRENCY は 1 〜 20 の整数で指定してください",
    };
  const memoryCacheMaxSize = numOf("MEMORY_CACHE_MAX_SIZE_MB");
  if (
    !Number.isInteger(memoryCacheMaxSize) ||
    memoryCacheMaxSize < 64 ||
    memoryCacheMaxSize > 4096
  )
    return {
      ok: false,
      msg: "MEMORY_CACHE_MAX_SIZE_MB は 64 〜 4096 の整数で指定してください",
    };
  return { ok: true };
}

// GET /setting/data から設定を取得してフォームに反映
async function loadConfig() {
  setStatus("読み込み中...");
  try {
    const r = await fetch("/setting/data");
    if (!r.ok) throw new Error("HTTP " + r.status);
    const cfg = await r.json();

    if (statusEl) statusEl.textContent = "";

    populateForm(cfg);
    // 未保存チェック用のスナップショットを保存
    initialConfigJson = JSON.stringify(buildConfigData());
    checkDirty();
    setStatus("読み込みが完了しました");
  } catch (e) {
    setStatus("読み込みエラー: " + (e.message || e), true);
  }
}

// POST /setting/save にフォーム値を送信
async function saveConfig() {
  setStatus("入力内容を確認しています...");
  const v = validate();
  if (!v.ok) {
    setStatus(v.msg, true);
    return;
  }

  const data = buildConfigData();

  // 保存前に生データ（raw）プレビューを表示（プレビュー要素が存在する場合のみ）
  if (rawEl) rawEl.textContent = JSON.stringify(data, null, 2);

  setStatus("保存処理を実行しています...");
  try {
    const r = await fetch("/setting/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    // スナップショットを更新し、次の変更まで保存を無効化
    initialConfigJson = JSON.stringify(buildConfigData());
    setSaveEnabled(false);
    setStatus("保存が完了しました");
  } catch (e) {
    setStatus("保存エラー: " + (e.message || e), true);
  }
}

// イベント配線（旧 UI のボタンは未配置だがガードで安全）
const btnLoadEl = byId("btnLoad");
const btnSaveEl = byId("btnSave");
const btnRawEl = byId("btnRaw");
if (btnLoadEl) btnLoadEl.addEventListener("click", loadConfig);
if (btnSaveEl) btnSaveEl.addEventListener("click", () => saveConfig());
if (btnRawEl)
  btnRawEl.addEventListener("click", () => {
    if (!rawEl) return;
    rawEl.style.display = rawEl.style.display === "none" ? "block" : "none";
  });
if (themeBtn) themeBtn.addEventListener("click", toggleTheme);

// 初期化
(function init() {
  // デフォルト値を設定
  for (const k of keys) {
    const el = byId(k);
    if (!el) continue;
    if (el.type === "checkbox") el.checked = false;
    else el.value = "";
  }
  loadConfig();
  loadTheme();
  initStatsPanel();

  // システム情報を取得して並列数上限を動的に設定
  (async () => {
    try {
      const r = await fetch("/setting/sysinfo");
      if (!r.ok) return;
      const sysInfo = await r.json();
      const mSlider = byId("MAX_CONCURRENCY");
      if (!mSlider) return;
      mSlider.max = sysInfo.maxConcurrency || 32;
      mSlider.setAttribute(
        "data-recommended",
        sysInfo.recommendedConcurrency || 4
      );
      // 推奨値を表示するためのラベルにツールチップを追加
      const label = mSlider.closest(".row")?.querySelector("label");
      if (label && sysInfo.recommendedConcurrency) {
        const tip = document.createElement("span");
        tip.textContent = ` （推奨: ${sysInfo.recommendedConcurrency}）`;
        tip.style.fontSize = "0.9em";
        tip.style.opacity = "0.7";
        label.appendChild(tip);
      }
    } catch (e) {
      // システム情報取得エラーは無視（デフォルト値を使用）
      if (SETTINGS_DEBUG) console.warn("[settings:sysinfo]", e);
    }
  })();

  // スナップショットが取得されるまで保存ボタンを無効化
  setSaveEnabled(false);
  // 未保存状態を検出するための変更リスナーを配線
  for (const k of keys) {
    const el = byId(k);
    if (!el) continue;
    const ev =
      el.type === "checkbox" || el.tagName.toLowerCase() === "select"
        ? "change"
        : "input";
    el.addEventListener(ev, () => checkDirty());
  }

  // スライダー出力表示の更新ヘルパーを集約配線
  function wireSliderOutput(sliderId, outId, defaultVal, round) {
    const slider = byId(sliderId);
    const out = byId(outId);
    if (!slider) return null;
    const update = (v) => {
      const n = Number(v);
      if (!out) return;
      if (isNaN(n)) out.textContent = String(defaultVal);
      else out.textContent = round ? String(Math.round(n)) : n.toFixed(2);
    };
    slider.addEventListener("input", (e) => {
      update(e.target.value);
      checkDirty();
    });
    update(slider.value || defaultVal);
    return update;
  }

  // 圧縮閾値スライダー（小数表示）
  const updateCompressionDisplay = wireSliderOutput(
    "COMPRESSION_THRESHOLD",
    "COMPRESSION_THRESHOLD_VAL",
    0,
    false
  );
  const updateQualityDisplay = wireSliderOutput(
    "DEFAULT_QUALITY",
    "DEFAULT_QUALITY_VAL",
    50,
    true
  );
  const updateWebpEffortDisplay = wireSliderOutput(
    "WEBP_EFFORT",
    "WEBP_EFFORT_VAL",
    1,
    true
  );
  const updateWebpEffortFastDisplay = wireSliderOutput(
    "WEBP_EFFORT_FAST",
    "WEBP_EFFORT_FAST_VAL",
    0,
    true
  );
  wireSliderOutput("WEBP_REDUCTION_EFFORT", "WEBP_REDUCTION_EFFORT_VAL", 0, true);
  const updatePhotoSizeDisplay = wireSliderOutput(
    "PHOTO_SIZE",
    "PHOTO_SIZE_VAL",
    1080,
    true
  );
  wireSliderOutput("MAX_CONCURRENCY", "MAX_CONCURRENCY_VAL", 4, true);
  wireSliderOutput("SHARP_MEMORY_LIMIT", "SHARP_MEMORY_LIMIT_VAL", 512, true);
  wireSliderOutput("PRELOAD_CONCURRENCY", "PRELOAD_CONCURRENCY_VAL", 5, true);

  // 圧縮有効チェックボックスが切り替わったときに圧縮閾値行の表示を更新
  safe(() => {
    const compFlag = byId("COMPRESSION_ENABLED");
    const compSlider = byId("COMPRESSION_THRESHOLD");
    if (!compFlag || !compSlider) return;
    const compRow = compSlider.closest(".row");
    const toggleCompRow = () => {
      if (!compRow) return;
      setRowsHidden([compRow], !compFlag.checked);
    };
    compFlag.addEventListener("change", () => {
      toggleCompRow();
      checkDirty();
    });
    toggleCompRow();
  }, "init:compression");

  // PRELOAD_ENABLED チェックボックスの配線
  const preloadEnabledFlag = byId("PRELOAD_ENABLED");
  if (preloadEnabledFlag) {
    preloadEnabledFlag.addEventListener("change", () => {
      safe(togglePreloadRows, "preload:change");
      checkDirty();
    });
    togglePreloadRows();
  }

  // テンプレートセレクターの配線
  const templateSelect = byId("IMAGE_TEMPLATE");
  const templates = {
    smallest: { PHOTO_SIZE: "640", DEFAULT_QUALITY: "10", IMAGE_MODE: "3" },
    small: { PHOTO_SIZE: "720", DEFAULT_QUALITY: "30", IMAGE_MODE: "1" },
    medium: { PHOTO_SIZE: "1040", DEFAULT_QUALITY: "50", IMAGE_MODE: "2" },
    large: { PHOTO_SIZE: "1440", DEFAULT_QUALITY: "70", IMAGE_MODE: "3" },
    hq: { PHOTO_SIZE: "2400", DEFAULT_QUALITY: "85", IMAGE_MODE: "3" },
  };
  if (templateSelect) {
    templateSelect.addEventListener("change", (ev) => {
      const v = ev.target.value;
      if (!v) return;
      const t = templates[v];
      if (!t) return;
      for (const k of Object.keys(t)) {
        const el = byId(k);
        if (!el) continue;
        el.value = t[k];
      }
      // プログラム的な値変更では input/change が発火しないため、出力表示を手動更新
      safe(() => {
        const qSlider = byId("DEFAULT_QUALITY");
        if (updateQualityDisplay && qSlider) updateQualityDisplay(qSlider.value);
      }, "template:quality");
      safe(() => {
        const pSlider = byId("PHOTO_SIZE");
        if (updatePhotoSizeDisplay && pSlider)
          updatePhotoSizeDisplay(pSlider.value);
      }, "template:photoSize");
      safe(() => {
        const eSlider = byId("WEBP_EFFORT");
        if (updateWebpEffortDisplay && eSlider)
          updateWebpEffortDisplay(eSlider.value);
      }, "template:webpEffort");
      safe(() => {
        const efSlider = byId("WEBP_EFFORT_FAST");
        if (updateWebpEffortFastDisplay && efSlider)
          updateWebpEffortFastDisplay(efSlider.value);
      }, "template:webpEffortFast");
      safe(() => {
        const compSlider = byId("COMPRESSION_THRESHOLD");
        if (updateCompressionDisplay && compSlider)
          updateCompressionDisplay(compSlider.value);
      }, "template:compression");
      safe(checkDirty, "template:dirty");
    });
  }

  // IMAGE_MODE の変更に応じて WEBP_EFFORT 行の有効/無効を切り替える
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const imgModeEl = byId("IMAGE_MODE");
    const webpRow = byId("webp-effort-row");
    const webpFastRow = byId("webp-effort-fast-row");
    if (!imgModeEl || !webpRow || !webpFastRow) return;
    const toggleWebpRows = () => {
      if (!imgConvFlag || !imgConvFlag.checked) return;
      const isFast = String(imgModeEl.value) === "1";
      setRowsHidden([webpRow], isFast);
      setRowsHidden([webpFastRow], !isFast);
    };
    imgModeEl.addEventListener("change", () => {
      safe(toggleWebpRows, "imgMode:toggle");
      checkDirty();
    });
    toggleWebpRows();
  }, "init:imageMode");

  // RATE_LIMIT_ENABLED の切替
  safe(() => {
    const rateFlag = byId("RATE_LIMIT_ENABLED");
    const rateRows = [
      rowOf("RATE_LIMIT_REQUESTS"),
      rowOf("RATE_LIMIT_WINDOW_MS"),
      rowOf("RATE_LIMIT_QUEUE_SIZE"),
    ];
    if (!rateFlag) return;
    const toggleRateRows = () => setRowsHidden(rateRows, !rateFlag.checked);
    rateFlag.addEventListener("change", () => {
      safe(toggleRateRows, "rate:toggle");
      checkDirty();
    });
    toggleRateRows();
  }, "init:rateLimit");

  // RESTART_ENABLED の切替で再起動時刻入力を有効/無効化
  safe(() => {
    const restartFlag = byId("RESTART_ENABLED");
    const restartTimeRow = rowOf("RESTART_TIME");
    if (!restartFlag || !restartTimeRow) return;
    const toggleRestart = () =>
      setRowsHidden([restartTimeRow], !restartFlag.checked);
    restartFlag.addEventListener("change", () => {
      safe(toggleRestart, "restart:toggle");
      checkDirty();
    });
    toggleRestart();
  }, "init:restart");

  // IMAGE_CONVERSION_ENABLED の切替で画像変換関連項目を有効/無効化
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const imgModeEl = byId("IMAGE_MODE");
    const webpDetailedFlag = byId("WEBP_DETAILED_ENABLED");
    const imgConvRows = [
      byId("image-template-row"),
      byId("photo-size-row"),
      byId("default-quality-row"),
      byId("image-mode-row"),
      byId("webp-effort-row"),
      byId("webp-effort-fast-row"),
      byId("webp-detailed-enabled-row"),
      byId("webp-detailed-preset-row"),
      byId("webp-detailed-reduction-row"),
    ];
    const webpEffortRow = byId("webp-effort-row");
    const webpEffortFastRow = byId("webp-effort-fast-row");
    const detailRows = [
      byId("webp-detailed-preset-row"),
      byId("webp-detailed-reduction-row"),
    ];
    if (!imgConvFlag) return;
    const toggleImageConversionRows = () => {
      const disable = !imgConvFlag.checked;
      setRowsHidden(imgConvRows, disable);
      if (!disable && imgModeEl && webpEffortRow && webpEffortFastRow) {
        const isFast = String(imgModeEl.value) === "1";
        setRowsHidden([webpEffortRow], isFast);
        setRowsHidden([webpEffortFastRow], !isFast);
      }
      if (!disable && webpDetailedFlag && detailRows.some(Boolean)) {
        markAsChild(detailRows, "child-2");
        setRowsHidden(detailRows, !webpDetailedFlag.checked);
      }
    };
    imgConvFlag.addEventListener("change", () => {
      safe(toggleImageConversionRows, "imgConv:toggle");
      checkDirty();
    });
    toggleImageConversionRows();
  }, "init:imageConversion");

  // WEBP_DETAILED_ENABLED の切替で詳細設定項目を有効/無効化
  safe(() => {
    const imgConvFlag = byId("IMAGE_CONVERSION_ENABLED");
    const webpDetailedFlag = byId("WEBP_DETAILED_ENABLED");
    const detailRows = [
      byId("webp-detailed-preset-row"),
      byId("webp-detailed-reduction-row"),
    ];
    if (!webpDetailedFlag) return;
    const toggleWebpDetailedRows = () => {
      if (!imgConvFlag || !imgConvFlag.checked) return;
      markAsChild(detailRows, "child-2");
      setRowsHidden(detailRows, !webpDetailedFlag.checked);
    };
    webpDetailedFlag.addEventListener("change", () => {
      safe(toggleWebpDetailedRows, "webpDetailed:toggle");
      checkDirty();
    });
    toggleWebpDetailedRows();
  }, "init:webpDetailed");

  // 固定バーボタンの配線
  const btnSaveFixed = byId("btnSaveFixed");
  const btnLoadFixed = byId("btnLoadFixed");
  if (btnSaveFixed) btnSaveFixed.addEventListener("click", () => saveConfig());
  if (btnLoadFixed) btnLoadFixed.addEventListener("click", () => loadConfig());

  // チェックボックス行をアクセシブルな視覚的トグルスイッチに変換
  safe(() => {
    const checkboxRows = document.querySelectorAll(".checkbox-row");
    checkboxRows.forEach((row) => {
      const cb = row.querySelector('input[type="checkbox"]');
      if (!cb) return;
      // 二重挿入を回避
      if (row.querySelector(".switch")) return;
      const sw = document.createElement("span");
      sw.className = "switch" + (cb.checked ? " on" : "");
      sw.setAttribute("tabindex", "0");
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", cb.checked ? "true" : "false");
      const toggle = () => {
        cb.checked = !cb.checked;
        if (cb.checked) sw.classList.add("on");
        else sw.classList.remove("on");
        sw.setAttribute("aria-checked", cb.checked ? "true" : "false");
        safe(() => cb.dispatchEvent(new Event("change", { bubbles: true })), "switch:dispatch");
        safe(checkDirty, "switch:dirty");
      };
      sw.addEventListener("click", (e) => {
        e.preventDefault();
        toggle();
      });
      sw.addEventListener("keydown", (e) => {
        if (e.key === " " || e.key === "Enter") {
          e.preventDefault();
          toggle();
        }
      });
      cb.addEventListener("change", () => {
        if (cb.checked) sw.classList.add("on");
        else sw.classList.remove("on");
        sw.setAttribute("aria-checked", cb.checked ? "true" : "false");
      });
      row.appendChild(sw);
    });
  }, "init:switchUI");
})();
