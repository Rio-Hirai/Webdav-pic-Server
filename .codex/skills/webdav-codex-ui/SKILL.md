---
name: webdav-codex-ui
description: Webdav-pic-Serverの設定画面と作品プレビュー画面の表示、操作、API連携を変更・検証する。
---

# 設定画面と作品プレビュー

変更対象の画面だけ読む。

- 設定画面: [Cursor UIメモ](../../../.cursor/rules/settings-ui.mdc)を読取参照し、`public/settings.html`、`public/js/settings.js`、`public/css/settings.css` と `.core/webdav.js` の `/setting/*` 配信・APIを確認する。
- 作品プレビュー: `public/review.html`、`public/js/review.js`、`public/js/review-load-queue.js`、`public/css/review.css`、`.core/review.js`、`/review/api/browse` と関連テストを確認する。Cursorの設定画面ルールを作品プレビューの仕様とみなさない。

HTMLと外部JS/CSSの参照・配信パス・Git対象を揃える。`innerHTML`へ入る値の由来とエスケープを確認する。設定キーの変更は[設定Skill](../webdav-codex-config/SKILL.md)も使い、保存後の再読込・実効値まで確認する。

作品プレビューの一覧取得や画像読込を変える場合は、既存のキュー、分割取得、スクロール維持の契約を関連テストで確認する。画面幅・ダークモードなど変更に関係する表示条件をブラウザで確認する。

[検証方針](../../rules/validation.md)に従う。review向けPlaywrightテストの成功だけで設定画面も検証済みとはしない。ブラウザや検証サーバーが使えなければ未確認項目を明示する。
