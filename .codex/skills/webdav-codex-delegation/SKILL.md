---
name: webdav-codex-delegation
description: Webdav-pic-Serverで選択中モードに従って限定作業を委譲し、検証を確認する。単発の小修正では起動しない。
---

# WebDAVプロジェクトでの委譲

共通の手順とモデル選択は[共通委譲Skill](../codex-cost-aware-delegation/SKILL.md)に従う。開始時に[モデル運用](../../rules/model-routing.md)と[選択中モード](../../rules/active-mode.md)を確認し、モード設定を作業者の判断で切り替えない。

- カスタムロールを使う場合は共通ロール名の codex_luna_reader（読取専用）、codex_luna_worker、codex_sol_worker、codex_astra_worker、codex_astra_lead から選ぶ。利用できなければ実際に使えるモデルと強度を指定する。
- プロジェクトの入口・不変条件は[構成ルール](../../rules/project-overview.md)、変更に応じたコマンドと安全なデータ境界は[検証ルール](../../rules/validation.md)を参照する。
- Node.jsサーバーのテストでは package.json の stopall / restart を使わない。無関係なNodeプロセスを終了したり、運用中のconfig.json・画像・キャッシュをテスト前処理で変更したりしない。
- 共有作業ツリーでは担当ごとに編集範囲を分ける。親は既存差分を保持し、受入条件と最終差分に対応する検証結果を確認する。
- .cursorは参照専用で変更しない。指定外の設定・データ・プロセス変更やcommit/pushはしない。
