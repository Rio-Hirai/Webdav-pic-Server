# Webdav-pic-Server — Agent Guide

Node.js 単一プロセスの WebDAV 画像変換サーバー。Sharp 主体、HEIC/HEIF は ImageMagick フォールバック。

## 主要ファイル

| 役割 | パス |
|------|------|
| 起動・Sharp 設定・設定監視 | `main.js` |
| 設定読み込み・検証・getter | `.core/config.js` |
| 画像変換・並列制御 | `.core/image.js` |
| WebDAV・設定 UI API | `.core/webdav.js` |
| 設定画面 | `public/settings.html`, `public/js/settings.js` |
| 設定ファイル（ソース・オブ・トゥルース） | `config.json` |

## 設定の流れ

1. `config.json` を編集（手動または `POST /setting/save`）
2. `main.js` が 10 秒間隔で `loadConfig()` を呼ぶ（**監視は main.js のみ**）
3. `.core/config.js` の `loadConfig()` が差分を `process.env` に反映
4. `MAX_CONCURRENCY` / `SHARP_MEMORY_LIMIT` / `SHARP_PIXEL_LIMIT` 変更時は `configureSharp()` と `reinitializeConcurrency()` を実行

## 作業時の注意

- `.core/config.js` に `setInterval` での監視を追加しない（重複防止）
- 並列・Sharp 関連の変更は `main.js` と `.core/image.js` の両方を確認
- パス解決は `.core/webdav.js` の `safeResolve` を使う
- 設定画面の JS/CSS を外出し・移動した場合は、参照先が Git 追跡対象になっているか確認
- `config.json` の数値は `.core/config.js` の検証範囲と一致させる（範囲外はデフォルト値に落ちる）
- 動的設定値をモジュール読み込み時の定数に固定しない。特に外部コマンドパスは getter 経由で読む
- タイマーを増やす場合はテスト終了時に clear できる設計、または `.unref()` を検討
- ユーザー向け説明は日本語。コミットは明示依頼時のみ

## レビュー由来の既知リスク

- `/setting/save` は `sanitizeConfigForSave()` で `validateConfigValue` を通す。応答は従来どおり HTTP 200 / 本文 `"OK"`。認証・バインドは未変更
- 事前変換はフォルダ全件スキップではなく先頭 `PRELOAD_MAX_FILES` 枚。Sharp 作業は `conversionLimit` 共有（ディスクキャッシュヒットは枠を使わない）
- gzip は全文バッファのまま level 5（threshold 判定は維持）
- `SHARP_MEMORY_LIMIT` の検証範囲は 16–8192MB（設定 UI・sysinfo の推奨上限と一致）。範囲外は getter デフォルトへ落ちる
- `MAGICK_PATH` は UI から編集できるため、実行時参照が固定定数になっていないか確認する
- Jest で open handle が出る場合は `.core/cache.js` などの定期タイマーを優先して確認する

## 詳細ルール（`.cursor/rules/`）

| ルール | 適用 |
|--------|------|
| `project-architecture.mdc` | 常時 — 全体構成・エンドポイント |
| `config-system.mdc` | 設定関連ファイル — 読み込み・反映フロー |
| `config-keys.mdc` | `config.json` — 主要キーと有効範囲 |
| `core-backend.mdc` | `.core/*`, `main.js` — モジュール詳細・データフロー |
| `settings-ui.mdc` | `public/*` — 設定画面と API 連携 |

## 既知のドキュメントずれ

- README / `.github/copilot-instructions.md` / `settings.html` に `config.txt` 表記が残る。**実装は `config.json`**
