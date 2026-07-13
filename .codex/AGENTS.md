# Webdav-pic-Server - Codex Guide

Node.js / CommonJS の単一プロセス WebDAV 画像変換サーバー。Sharp を主経路にし、HEIC/HEIF や Sharp 失敗時は ImageMagick にフォールバックする。

## まず確認すること

- 作業前に `git status --short` を確認し、未追跡ファイルもレビュー対象に含める。
- 設定画面を変更したら `public/settings.html`, `public/js/settings.js`, `public/css/settings.css` をセットで見る。
- `public/settings.html` が外部 JS/CSS を参照している場合、その参照先が Git 追跡対象になっているか確認する。
- テストは npm が壊れている環境では `node .\node_modules\jest\bin\jest.js` で直接実行できる。

## 重要な設計メモ

- ランタイム設定の正は `config.json`。古い `config.txt` 表記はドキュメント残りと扱う。
- `.core/config.js` は初回 `loadConfig()` と getter を持つ。定期監視は `main.js` のみが担当する。
- `MAX_CONCURRENCY`, `SHARP_MEMORY_LIMIT`, `SHARP_PIXEL_LIMIT` の変更は `configureSharp()` と `reinitializeConcurrency()` の再適用経路を確認する。
- `MAGICK_PATH` のような動的設定値は、モジュール読み込み時の定数に閉じ込めない。getter 経由で実行時値を読む。
- `config.json` の値は `.core/config.js` の `validateConfigValue()` の範囲と一致させる。範囲外の値はデフォルトに落ちる。

## レビュー時の重点

- `/setting/save` は管理操作なので、認証・ローカルバインド・CSRF 耐性を明示的に確認する。
- 静的ファイル配信や WebDAV パス解決はルート外アクセス拒否と URL デコード失敗時の応答を確認する。
- `setInterval` を追加・起動するコードは、テストで clear できるか、または `.unref()` してプロセス終了を妨げないか確認する。
- `innerHTML` を使う場合は、入力元が完全に内部生成か、エスケープ済みかを確認する。

## .cursor との役割分担

- `.codex/AGENTS.md`: Codex が作業開始時に読む短い運用ガイド。
- `.cursor/AGENTS.md`: Cursor 向けの概要とルール一覧。
- `.cursor/rules/*.mdc`: ファイル種別ごとの詳細ルール。重複は許容するが、チェックリストはできるだけ各領域のルールへ寄せる。
