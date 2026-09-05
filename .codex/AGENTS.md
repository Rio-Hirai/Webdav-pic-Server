# Webdav-pic-Server — Codex Guide

Node.js >=25 / CommonJS の単一プロセス WebDAV 画像変換サーバー。主担当は GPT-6 Astra / high。要件、設計、統合、最終レビューに責任を持つ。

## 作業の進め方

- ユーザーの明示指示を本ガイドやSkillの運用指針より優先する。通常の可逆的な修正・読取・検証は依頼範囲で進め、不要な再承認を挟まない。
- 仕様の選択が結果を左右する場合は必要な点だけ質問し、回答に依存しない作業を進める。Skillを理由に停止する場合は、該当ファイルと具体的な指示を示す。
- 説明は簡潔な日本語。変更結果、検証、未解決事項を伝える。コミット・pushは明示依頼時のみ。
- 最初に `git status --short` を確認する。既存変更を保持し、新規ファイルと無視設定も確認する。
- `.cursor/` は参照専用。Cursor用のモデル選択や書込指示をCodexへ引き継がず、訂正・自動同期もしない。
- [モデル運用](rules/model-routing.md)を適用する。独立して並行でき、確認費用が直接実施より小さい限定作業は、安価なサブエージェントへ委譲する。本ガイドはその範囲の委譲を指示する。
- [構成と不変条件](rules/project-overview.md)は初回のコード調査時、[検証方針](rules/validation.md)は変更に応じて読む。全Skillや全ルールを毎回読み込まない。

## 必要なSkillだけ選ぶ

| 作業 | Skill |
|---|---|
| 限定作業の分担・モデル昇格 | [webdav-codex-delegation](skills/webdav-codex-delegation/SKILL.md) |
| 設定キー・検証・保存・動的反映 | [webdav-codex-config](skills/webdav-codex-config/SKILL.md) |
| WebDAV・画像変換・キャッシュ・並列処理 | [webdav-codex-backend](skills/webdav-codex-backend/SKILL.md) |
| 設定画面・作品プレビューUI | [webdav-codex-ui](skills/webdav-codex-ui/SKILL.md) |

`rules/*.md` は索引から必要時に読む指示文書。`.rules` の実行許可ポリシーではない。
配置・モデル設定の反映条件は [README.md](README.md)。
