---
name: webdav-codex-config
description: Webdav-pic-Serverの設定キー追加、型・範囲検証、保存API、実行時の設定反映を変更・診断する。
---

# 設定の変更

[Cursorの設定フロー](../../../.cursor/rules/config-system.mdc)と[設定キー](../../../.cursor/rules/config-keys.mdc)を読取参照し、今回のキーについて実装を確認する。数値範囲をこのSkillへ複製しない。

1. `.core/config.js` のデフォルト・検証・getter、`.core/webdav.js` の保存経路、利用側を追う。
2. `config.json` → `loadConfig()` → `process.env` → 実行時参照の流れを維持する。定期監視は `main.js` のみ。既存のmodule-scope定数が動的変更を妨げていないか確認する。
3. Sharp/並列設定なら `configureSharp()` と `reinitializeConcurrency()` の再適用を確認する。保存できるだけでは完了にしない。
4. UIへ出すキーならHTMLのid/name、JSのkeys・テンプレート・推奨値、サーバーの検証範囲を揃える。実運用設定の値変更は依頼に必要な範囲に限る。
5. 保存APIの入力正規化と既存の成功応答を維持し、今回の差分に関係するアクセス制御を確認する。

[検証方針](../../rules/validation.md)で必要なテストを選び、有効値・不正値・境界値・実行時反映のうち変更した契約を検証する。UIの見た目だけの変更はUI Skillを使う。
