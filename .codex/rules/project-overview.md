# 構成と不変条件

[設計書・仕様書の索引](../../docs/system/README.md) から依頼に関係するページだけを開く。設定の既定値・保存可否・反映条件は [設定キー早見表](../../docs/system/config-reference.md)、隔離試験は [検証手順](../../docs/system/verification.md) を参照。

実装を正とし、Cursorの設計メモは該当範囲だけ読取参照する。古い記述があれば実装との差を報告し、Codex側の文書だけ更新する。

| 領域 | 入口 |
|---|---|
| 起動・Sharp設定・設定監視 | `main.js` |
| 設定読込・検証・getter | `.core/config.js` |
| 変換・in-flight重複抑止・並列枠 | `.core/image.js`, `.core/p-limit-compat.js` |
| HTTP/WebDAV・パス解決・管理API | `.core/webdav.js` |
| ファイル・メモリキャッシュ | `.core/cache.js`, `.core/memory-cache.js` |
| 作品プレビュー・ディレクトリ一覧 | `.core/review.js`, `public/review.html`, `public/js/review.js`, `public/js/review-load-queue.js`, `public/css/review.css` |
| 設定画面 | `public/settings.html`, `public/js/settings.js`, `public/css/settings.css` |

- 設定の正は `config.json`。旧 `config.txt` 表記から挙動を推測しない。
- 定期設定監視は `main.js` だけが担当する。`.core/config.js` に監視を追加しない。
- `MAX_CONCURRENCY`, `SHARP_MEMORY_LIMIT`, `SHARP_PIXEL_LIMIT` は `loadConfig()` から `configureSharp()` / `reinitializeConcurrency()` まで追う。
- 動的設定をモジュール読込時の定数へ固定しない。特に `MAGICK_PATH` は実際の呼出経路で確認する。既存ガイドの推奨を「修正済み」の証拠にしない。
- Sharp主経路とHEIC/HEIF・Sharp失敗時のImageMagickフォールバックを区別する。HTTP変換と事前変換の共有並列枠を維持する。
- 外出しJS/CSSの参照・配信ルート・Git対象を確認する。
- `/setting/save`、パス解決、外部コマンド、`innerHTML` を変更する場合は、その変更に関係する認証・アクセス範囲・CSRF・ルート外参照・入力処理を確認する。
- 追加したタイマーは停止可能にするか `.unref()` を検討し、テストや終了処理を妨げない。

詳細: [Cursor構成メモ](../../.cursor/rules/project-architecture.mdc)。作品プレビューはこのメモに含まれないため実装と既存テストを確認する。
