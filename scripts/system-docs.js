// Node 標準モジュールだけで設定表を再現し、docs/system の相対リンクを検査する。
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const docs = path.join(root, "docs", "system");
const tablePath = path.join(docs, "config-reference.md");
const read = file => fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");

function readDefinitions() {
  // config.js は読み込み時に設定ファイルを読んで環境を書き換える。実ファイルも実環境も渡さない。
  // リポジトリ内の信頼済みコード専用。非公開の定義名が変わったらここも合わせる。
  const filename = path.join(root, ".core", "config.js");
  return vm.runInNewContext(read(filename) + `
    ;({ EDITABLE_CONFIG, FILE_ONLY_CONFIG, RESTART_CONFIG_KEYS, SHARP_CONFIG_KEYS })
  `, {
    __dirname: path.dirname(filename),
    module: { exports: {} },
    process: { env: {} },
    require(id) {
      if (id === "fs") return { readFileSync: () => "{}" };
      if (id === "path" || id === "node:net") return require(id);
      throw new Error("設定モジュールの依存を確認してください " + id);
    },
  }, { filename });
}

function constraints(rule) {
  const parts = [rule.type];
  if (rule.min !== undefined) parts.push(rule.min + "〜" + rule.max);
  if (rule.values) parts.push(rule.values.join(", "));
  if (rule.trim) parts.push("前後空白除去");
  if (rule.pattern) parts.push("`" + rule.pattern.replaceAll("|", "\\|") + "`");
  if (rule.pad) parts.push(rule.pad + "文字にゼロ埋め");
  if (rule.validate) parts.push("個別検証あり");
  return parts.join(" ");
}

function buildReference() {
  const { EDITABLE_CONFIG, FILE_ONLY_CONFIG, RESTART_CONFIG_KEYS, SHARP_CONFIG_KEYS } = readDefinitions();
  const html = read(path.join(root, "public", "settings.html"));
  const fields = new Set();
  for (const [tag] of html.matchAll(/<(?:input|select)\b[^>]*>/gi)) {
    const name = tag.match(/\bname=["']([^"']+)["']/)?.[1];
    if (!name) continue;
    if (!Object.hasOwn(EDITABLE_CONFIG, name) || fields.has(name) ||
        tag.match(/\bid=["']([^"']+)["']/)?.[1] !== name) {
      throw new Error("設定欄の name / id / 重複 / 編集可否を確認してください " + name);
    }
    fields.add(name);
  }
  const lines = [
    "# 設定キー早見表",
    "",
    "[設定の保存と反映](configuration.md) · [索引](README.md)",
    "",
    "このファイルは [設定定義](../../.core/config.js) と [設定フォーム](../../public/settings.html) から生成する。手で編集せず、ルートで `node scripts/system-docs.js --write` を実行する。",
    "",
    "既定値と範囲はファイルの単位。画面の数値に倍率を掛けると保存値になる。既定の「—」は定義に default がない項目。特別処理は再起動対象と Sharp 再設定対象を示す。空欄のキーが実処理で使われるかは呼び出し側で確認する。",
  ];
  for (const [group, rules] of [["保存APIで変更できるキー", EDITABLE_CONFIG], ["ファイルまたは起動環境で指定するキー", FILE_ONLY_CONFIG]]) {
    lines.push("", "## " + group + "（" + Object.keys(rules).length + "件）", "",
      "| キー | 型と制約 | 定義上の既定 | 画面の入力欄・倍率 | 特別処理 |", "|---|---|---|---|---|");
    for (const [key, rule] of Object.entries(rules)) {
      const value = rule.default === undefined ? "—" : "`" + JSON.stringify(rule.default) + "`";
      const numeric = rule.type === "integer" || rule.type === "number";
      const scale = !fields.has(key) ? "欄なし" : numeric ? "×" + (rule.scale ?? 1) : "あり";
      const effect = RESTART_CONFIG_KEYS.includes(key) ? "再起動" : SHARP_CONFIG_KEYS.has(key) ? "Sharp 再設定" : "";
      lines.push("| `" + key + "` | " + constraints(rule) + " | " + value + " | " + scale + " | " + effect + " |");
    }
  }
  return lines.join("\n") + "\n";
}

function checkLinks() {
  let count = 0;
  for (const name of fs.readdirSync(docs).filter(file => file.endsWith(".md"))) {
    for (const [, href] of read(path.join(docs, name)).matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|#)/.test(href)) continue;
      const file = path.resolve(docs, decodeURIComponent(href.split("#")[0]));
      if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) {
        throw new Error(name + " のリンク先を確認してください " + href);
      }
      count++;
    }
  }
  return count;
}

if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== "--write")) {
  throw new Error("Usage: node scripts/system-docs.js [--write]");
}
const reference = buildReference();
if (process.argv[2] === "--write") fs.writeFileSync(tablePath, reference);
if (!fs.existsSync(tablePath) || read(tablePath) !== reference) {
  throw new Error("設定表に差分があります。node scripts/system-docs.js --write で更新してください");
}
console.log("設定表一致、相対リンク " + checkLinks() + " 件 OK");
