// サーバーが返す制約と保存単位を使い、編集したキーだけを送信する。
const byId = (id) => document.getElementById(id);
const settingsForm = byId("settingsForm");
const fields = Array.from(settingsForm.querySelectorAll("input[name], select[name]"));
const sliders = fields.filter((field) => field.type === "range");
const templates = Array.from(byId("IMAGE_TEMPLATE").querySelectorAll("button"));
const saveButton = byId("btnSaveFixed");
const reloadButton = byId("btnLoadFixed");
const changesButton = byId("showChanges");
const dialog = byId("changesDialog");
const statusEl = byId("status");
const errorEl = byId("statusPopupContainer");
const restartNotice = byId("restartNotice");
let initialConfigData = null;
let configRules = {};
let configBusy = false;
let dirty = false;

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const dark = theme === "dark";
  const button = byId("themeToggle");
  button.querySelector("use").setAttribute("href", dark ? "#i-sun" : "#i-moon");
  button.title = dark ? "ライトモードに切替" : "ダークモードに切替";
  button.setAttribute("aria-label", button.title);
}

function initTheme() {
  let theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  try {
    theme = localStorage.getItem("settings_theme") || theme;
  } catch { /* 保存できない環境でも切替可能 */ }
  applyTheme(theme);
  byId("themeToggle").addEventListener("click", () => {
    theme = theme === "dark" ? "light" : "dark";
    applyTheme(theme);
    try {
      localStorage.setItem("settings_theme", theme);
    } catch { /* このページだけに適用 */ }
  });
}

// 数値入力側を正とし、空欄や範囲外の値をスライダーが勝手に補正しないようにする。
function editor(field) {
  return field.type === "range" ? byId(field.id + "_VAL") : field;
}

function labelOf(field) {
  return field.labels[0].textContent.trim();
}

function initSliders() {
  for (const slider of sliders) {
    const box = document.createElement("input");
    box.id = slider.id + "_VAL";
    box.type = "number";
    box.setAttribute("aria-label", (labelOf(slider) + "の数値 " + (slider.parentElement.dataset.unit || "")).trim());
    if (slider.hasAttribute("aria-describedby")) {
      box.setAttribute("aria-describedby", slider.getAttribute("aria-describedby"));
    }
    slider.after(box);
    slider.addEventListener("input", () => {
      box.value = slider.name === "COMPRESSION_THRESHOLD"
        ? String(Math.round(slider.valueAsNumber * 100) / 100)
        : slider.value;
      slider.value = box.value;
    });
    box.addEventListener("input", () => {
      if (box.value !== "") slider.value = box.value;
    });
  }
}

function applyInputConstraints() {
  for (const field of fields) {
    const rule = configRules[field.name];
    if (field.type === "checkbox") continue;
    field.required = true;
    if (rule.pattern) field.pattern = rule.pattern;
    if (field.type !== "number" && field.type !== "range") continue;
    const scale = rule.scale || 1;
    for (const control of new Set([field, editor(field)])) {
      control.required = true;
      control.min = rule.min / scale;
      control.max = rule.max / scale;
      control.step = rule.type === "integer" && scale === 1 ? "1" : "any";
      if (control.type === "number") control.inputMode = control.step === "1" ? "numeric" : "decimal";
    }
  }
}

function setField(field, value) {
  if (field.type === "checkbox") {
    field.checked = value === true;
    return;
  }
  const scale = configRules[field.name].scale || 1;
  const text = scale === 1 ? String(value) : String(value / scale);
  field.value = text;
  if (field.type === "range") editor(field).value = text;
}

// 秒・KB から設定ファイルの単位へ戻し、浮動小数点の演算誤差だけを丸める。
function readFieldValue(field) {
  if (field.type === "checkbox") return field.checked;
  const rule = configRules[field.name];
  const input = editor(field);
  if (!input.value || (rule.type !== "integer" && rule.type !== "number")) return input.value;
  const value = Number(input.value) * (rule.scale || 1);
  if (rule.scale > 1) {
    const rounded = Math.round(value);
    if (Math.abs(value - rounded) <= Number.EPSILON * Math.abs(value)) return rounded;
  }
  return value;
}

function getConfigPatch() {
  if (!initialConfigData) return {};
  const patch = {};
  for (const field of fields) {
    const value = readFieldValue(field);
    if (value !== initialConfigData[field.name]) patch[field.name] = value;
  }
  return patch;
}

function templateValues(button) {
  const { size, quality, mode } = button.dataset;
  return { PHOTO_SIZE: size, DEFAULT_QUALITY: quality, IMAGE_MODE: mode };
}

function syncControls() {
  for (const slider of sliders) {
    const portion = (slider.valueAsNumber - slider.min) / (slider.max - slider.min);
    slider.style.setProperty("--fill", portion * 100 + "%");
  }
  let matched = false;
  for (const button of templates) {
    const active = Object.entries(templateValues(button)).every(([id, value]) =>
      Number(editor(byId(id)).value) === Number(value));
    button.setAttribute("aria-pressed", String(active));
    matched ||= active;
  }
  byId("templateState").textContent = matched ? "" : "カスタム";
  const mode = byId("IMAGE_MODE").value;
  byId("sizeHint").textContent = mode === "1" ? "画像の幅を基準に縮小します。" : "回転補正後の短辺を基準に縮小します。";
  byId("modeHint").textContent = {
    1: "処理速度を優先します。",
    2: "速度と圧縮率のバランスを取ります。",
    3: "処理に時間をかけ、容量を抑えます。",
  }[mode];
  const imageOptions = byId("imageOptions");
  imageOptions.hidden = !byId("IMAGE_CONVERSION_ENABLED").checked && !imageOptions.contains(document.activeElement);
  const visible = {
    WEBP_EFFORT: mode === "2",
    WEBP_EFFORT_FAST: mode === "1",
    WEBP_PRESET: byId("WEBP_DETAILED_ENABLED").checked,
    COMPRESSION_THRESHOLD: byId("COMPRESSION_ENABLED").checked,
    PRELOAD_MAX_FILES: byId("PRELOAD_ENABLED").checked,
    PRELOAD_CONCURRENCY: byId("PRELOAD_ENABLED").checked,
    MEMORY_CACHE_MAX_SIZE_MB: byId("PRELOAD_ENABLED").checked,
    RATE_LIMIT_REQUESTS: byId("RATE_LIMIT_ENABLED").checked,
    RATE_LIMIT_WINDOW_MS: byId("RATE_LIMIT_ENABLED").checked,
  };
  for (const [id, show] of Object.entries(visible)) {
    const row = byId(id).closest(".row");
    row.hidden = !show && !row.contains(document.activeElement);
  }
  const threshold = editor(byId("COMPRESSION_THRESHOLD"));
  byId("COMPRESSION_THRESHOLD_hint").textContent = threshold.validity.valid
    ? "元の " + (threshold.valueAsNumber * 100).toLocaleString("ja-JP", { maximumFractionDigits: 6 }) + "% 未満になる場合に圧縮します。"
    : "0〜1 の範囲で指定してください。";
}

function preventDiscard(event) {
  event.preventDefault();
  event.returnValue = true;
}

function updateChanges() {
  const patch = getConfigPatch();
  const count = Object.keys(patch).length;
  if (dirty !== (count > 0)) {
    dirty = count > 0;
    if (dirty) window.addEventListener("beforeunload", preventDiscard);
    else window.removeEventListener("beforeunload", preventDiscard);
  }
  const changedSections = new Set();
  for (const field of fields) {
    const changed = Object.hasOwn(patch, field.name);
    field.closest(".row").classList.toggle("changed", changed);
    if (changed) changedSections.add(field.closest("section").id);
  }
  for (const link of document.querySelectorAll("nav a")) {
    link.classList.toggle("changed", changedSections.has(link.hash.slice(1)));
  }
  saveButton.disabled = configBusy || !dirty;
  changesButton.hidden = configBusy || !dirty;
  changesButton.textContent = "未保存 " + count + " 件";
  statusEl.hidden = !changesButton.hidden;
}

function setConfigBusy(busy) {
  configBusy = busy;
  settingsForm.inert = busy || initialConfigData === null;
  reloadButton.disabled = busy;
  updateChanges();
}

function displayError(message = "") {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

function clearValidation() {
  for (const input of settingsForm.querySelectorAll("[aria-invalid]")) {
    input.removeAttribute("aria-invalid");
  }
}

function edited() {
  displayError();
  clearValidation();
  syncControls();
  statusEl.textContent = "変更はありません";
  updateChanges();
}

function validateChanges(patch) {
  for (const [key, value] of Object.entries(patch)) {
    const field = byId(key);
    const input = editor(field);
    const rule = configRules[key];
    const validity = input.validity;
    let message = "";
    if (validity.valueMissing || validity.badInput || validity.patternMismatch) {
      message = "値を入力してください。";
    } else if (validity.rangeOverflow || validity.rangeUnderflow ||
        value < rule.min || value > rule.max) {
      message = input.min + "〜" + input.max + " の範囲で指定してください。";
    } else if (rule.type === "integer" && !Number.isSafeInteger(value)) {
      message = rule.scale > 1 ? "入力単位を確認してください。" : "整数を入力してください。";
    } else if (!validity.valid || (rule.values && !rule.values.includes(value))) {
      message = "指定できる値を確認してください。";
    }
    if (message) {
      // 無効化前に編集した子項目も、値や親スイッチを変えずに修正できるようにする。
      field.closest(".row").hidden = false;
      if (field.closest("#imageOptions")) byId("imageOptions").hidden = false;
      input.setAttribute("aria-invalid", "true");
      displayError(labelOf(field) + "の入力を確認してください。 " + message);
      input.focus({ preventScroll: true });
      input.scrollIntoView({ block: "center" });
      return false;
    }
  }
  return true;
}

const restartLabels = {
  SSL_CERT_PATH: "TLS 証明書",
  SSL_KEY_PATH: "TLS 秘密鍵",
  WEBDAV_WRITE_ENABLED: "WebDAV 書き込み",
  SETTINGS_LAN_SUBNET: "設定画面を開けるLAN",
  RESTART_ENABLED: "自動再起動",
  RESTART_TIME: "再起動時刻",
};

async function reloadSettingsState() {
  const response = await fetch("/setting/state", { cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const { config, rules, restartRequired } = await response.json();
  if (!Array.isArray(restartRequired) || fields.some(({ name }) => !rules?.[name] || config?.[name] == null)) {
    throw new Error("設定データが不足しています");
  }
  configRules = rules;
  applyInputConstraints();
  for (const field of fields) setField(field, config[field.name]);
  initialConfigData = config;
  clearValidation();
  syncControls();
  const labels = restartRequired.map((key) =>
    byId(key) ? labelOf(byId(key)) : restartLabels[key] || key);
  restartNotice.hidden = labels.length === 0;
  restartNotice.textContent = labels.length
    ? "再起動後に反映される設定があります（" + labels.join("、") + "）。"
    : "";
}

async function loadConfig() {
  if (configBusy) return;
  const first = !initialConfigData;
  setConfigBusy(true);
  displayError();
  statusEl.textContent = "設定を読み込み中…";
  try {
    await reloadSettingsState();
    statusEl.textContent = first ? "変更はありません" : "再読み込みしました";
  } catch (error) {
    statusEl.textContent = "読み込み失敗";
    displayError("設定を読み込めませんでした。再読み込みしてください（" + error.message + "）");
  } finally {
    setConfigBusy(false);
  }
}

async function saveConfig() {
  if (configBusy) return;
  const patch = getConfigPatch();
  if (!Object.keys(patch).length || !validateChanges(patch)) return;
  setConfigBusy(true);
  displayError();
  statusEl.textContent = "保存中…";
  let saved = false;
  try {
    const response = await fetch("/setting/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    saved = true;
    await reloadSettingsState();
    statusEl.textContent = restartNotice.hidden ? "保存しました" : "保存済み・要再起動";
  } catch (error) {
    if (saved) {
      initialConfigData = null;
      statusEl.textContent = "要再読み込み";
      displayError("保存済みの設定を取得できませんでした。再読み込みしてください（" + error.message + "）");
    } else {
      displayError("保存できませんでした。変更は残っています（" + error.message + "）");
    }
  } finally {
    setConfigBusy(false);
  }
}

function describeValue(field, value) {
  if (field.type === "checkbox") return value ? "オン" : "オフ";
  if (field.tagName === "SELECT") {
    return Array.from(field.options).find((option) => option.value === String(value))?.textContent || value;
  }
  if (value === "") return "未入力";
  const scale = configRules[field.name].scale || 1;
  const unit = field.parentElement.dataset.unit;
  return String(scale === 1 ? value : value / scale) + (unit ? " " + unit : "");
}

function openChanges(reload = false) {
  const list = byId("changesList");
  const confirm = byId("confirmChanges");
  byId("reloadWarning").hidden = !reload;
  confirm.textContent = reload ? "破棄して再読み込み" : "変更を保存";
  confirm.classList.toggle("destructive", reload);
  list.replaceChildren();
  for (const [key, value] of Object.entries(getConfigPatch())) {
    const field = byId(key);
    const li = document.createElement("li");
    const text = document.createElement("div");
    const heading = document.createElement("strong");
    heading.textContent = labelOf(field);
    text.append(heading, describeValue(field, initialConfigData[key]) + " → " + describeValue(field, value));
    li.append(text);
    if (!reload) {
      const undo = document.createElement("button");
      undo.type = "button";
      undo.textContent = "元に戻す";
      undo.setAttribute("aria-label", labelOf(field) + "を元に戻す");
      undo.addEventListener("click", () => {
        const next = li.nextElementSibling || li.previousElementSibling;
        setField(field, initialConfigData[key]);
        edited();
        li.remove();
        if (next) next.querySelector("button").focus();
        else {
          dialog.close();
          reloadButton.focus();
        }
      });
      li.append(undo);
    }
    list.append(li);
  }
  confirm.onclick = () => {
    dialog.close();
    if (reload) loadConfig();
    else saveConfig();
  };
  dialog.showModal();
  list.scrollTop = 0;
}

function initForm() {
  initSliders();
  for (const button of templates) {
    button.addEventListener("click", () => {
      for (const [key, value] of Object.entries(templateValues(button))) setField(byId(key), value);
      edited();
    });
  }
  settingsForm.addEventListener("input", edited);
  settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    saveConfig();
  });
  reloadButton.addEventListener("click", () => dirty ? openChanges(true) : loadConfig());
  changesButton.addEventListener("click", () => openChanges());
  byId("closeChanges").addEventListener("click", () => dialog.close());
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!dialog.open) saveConfig();
    }
  });
  loadConfig();
}

async function showRecommendations() {
  try {
    const response = await fetch("/setting/sysinfo");
    if (!response.ok) return;
    const info = await response.json();
    for (const [key, value, unit] of [
      ["MAX_CONCURRENCY", info.recommendedConcurrency, ""],
      ["SHARP_MEMORY_LIMIT", info.recommendedMemory, " MB"],
    ]) {
      if (!Number.isFinite(value)) continue;
      byId(key).dataset.recommended = value;
      byId(key + "_hint").append(" 推奨 " + value + unit);
    }
  } catch { /* 推奨値が取得できなくても制約は /setting/state から取得できる */ }
}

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
  return value.toFixed(digits) + " " + units[unitIndex];
}

function formatPercent(ratio) {
  const value = Number(ratio) * 100;
  if (!Number.isFinite(value) || !value) return "0%";
  return value.toFixed(Math.abs(value) >= 10 ? 1 : 2) + "%";
}

function formatDateTime(isoString) {
  return isoString ? new Date(isoString).toLocaleString("ja-JP", { hour12: false }) : "—";
}

function renderStats({ totals, since, lastUpdated, categories }) {
  const bytes = formatBytesHuman(totals.savedBytes);
  const percent = formatPercent(totals.reductionRatio);
  byId("summaryBytes").textContent = byId("statsSavedBytes").textContent = bytes;
  byId("summaryRatio").textContent = percent;
  byId("summaryRatio").style.setProperty("--ratio", Math.min(100, Math.max(0, parseFloat(percent))) + "%");
  byId("statsSavedPercent").textContent = "削減率 " + percent;
  byId("statsRequestCount").textContent = Number(totals.requests || 0).toLocaleString("ja-JP") + "件";
  byId("statsPartialRequests").textContent = Number(totals.partialRequests || 0).toLocaleString("ja-JP") + "件";
  byId("statsPartialBytes").textContent = "転送 " + formatBytesHuman(totals.partialBytes);
  byId("statsSince").textContent = "開始 " + formatDateTime(since);
  byId("statsUpdated").textContent = "最終記録 " + formatDateTime(lastUpdated) + " · 15 秒ごとに自動更新";
  const body = byId("statsCategoryBody");
  body.replaceChildren();
  for (const [key, data] of Object.entries(categories || {})) {
    const row = body.insertRow();
    const label = document.createElement("th");
    label.scope = "row";
    label.textContent = key === "image" ? "画像変換" : key === "text" ? "テキスト圧縮" : key;
    row.append(label);
    row.insertCell().textContent = Number(data.requests || 0).toLocaleString("ja-JP");
    row.insertCell().textContent = formatBytesHuman(data.savedBytes);
    row.insertCell().textContent = formatPercent(data.reductionRatio);
    const memo = [];
    if (data.cacheHits) memo.push("キャッシュ " + data.cacheHits.toLocaleString("ja-JP") + "件");
    if (data.maxSavedBytes) memo.push("最大 " + formatBytesHuman(data.maxSavedBytes));
    row.insertCell().textContent = memo.join(" / ") || "—";
  }
  if (!body.rows.length) {
    const empty = body.insertRow().insertCell();
    empty.colSpan = 5;
    empty.textContent = "まだ内訳がありません";
  }
}

async function loadStatsPanel() {
  const refresh = byId("statsRefresh");
  if (refresh.disabled) return;
  refresh.disabled = true;
  try {
    const response = await fetch("/setting/stats", { cache: "no-store", signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error("HTTP " + response.status);
    renderStats(await response.json());
    byId("statsError").hidden = true;
    byId("statsPanel").hidden = false;
    document.querySelector(".summary").hidden = false;
  } catch {
    byId("statsError").textContent = "統計を取得できませんでした。「更新」で再試行できます。";
    byId("statsError").hidden = false;
    byId("statsUpdated").textContent = "15 秒ごとに自動更新";
    byId("statsPanel").hidden = true;
    document.querySelector(".summary").hidden = true;
  } finally {
    refresh.disabled = false;
  }
}

function initNavigation() {
  const nav = document.querySelector("nav");
  const links = Array.from(nav.querySelectorAll("a"));
  const sections = links.map((link) => byId(link.hash.slice(1)));
  let current = -1;
  function trackSection() {
    const top = nav.getBoundingClientRect().bottom;
    const threshold = getComputedStyle(nav).flexDirection === "row" ? top + 24 : 100;
    const end = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
    const target = links.findIndex((link) => link.hash === location.hash);
    const atTarget = target >= 0 && sections[target].getBoundingClientRect().top >= threshold - 24;
    let index = end ? (atTarget ? target : sections.length - 1) : 0;
    if (!end) {
      sections.forEach((section, i) => {
        if (section.getBoundingClientRect().top <= threshold) index = i;
      });
    }
    if (index === current) return;
    current = index;
    for (const link of links) link.removeAttribute("aria-current");
    const active = links[index];
    active.setAttribute("aria-current", "location");
    if (nav.scrollWidth > nav.clientWidth) {
      nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2;
    }
  }
  window.addEventListener("scroll", trackSection, { passive: true });
  window.addEventListener("hashchange", trackSection);
  new ResizeObserver(trackSection).observe(document.querySelector("main"));
  trackSection();
}

byId("serverAddress").textContent = location.host;
initTheme();
initForm();
initNavigation();
showRecommendations();
byId("statsRefresh").addEventListener("click", loadStatsPanel);
loadStatsPanel();
setInterval(() => {
  if (!document.hidden) loadStatsPanel();
}, 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) loadStatsPanel();
});
