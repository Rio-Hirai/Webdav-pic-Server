# Codex設定（Webdav-pic-Server）

CodexRules 2.2.0を2026-09-23に統合。現在の選択モードはAstra主導です。WebDAV固有の不変条件・検証方針・4つのSkillは保持しています。

## 配置

- ルートの AGENTS.override.md から .codex/AGENTS.md を読み込みます。
- .codex/rules/model-routing.md と active-mode.md が共通のモデル運用を定義します。
- .codex/agents/ に標準5ロールを置き、.codex/skills/ に共通委譲SkillとWebDAV固有Skillを置きます。
- scripts/switch-mode.ps1 astra|luna|status でモードを切り替え・確認できます。引数を省略するとメニューを表示します。
- 切替前の設定は .codex/mode-backups/ に保存されます。切替本体・バックアップ・ロックは .codex/.gitignore で除外します。

## モデル設定

Astra主導では主担当Astra high、実装補助Luna maxを既定にします。導入時に利用可能なツールのLuna強度にxhighがなかったため、CodexRulesのLuna xhigh指定をmaxに合わせています。Solはxhighを使います。実効の選択肢は利用環境に応じて新しいCodexセッションで確認してください。

設定変更は既に実行中のタスクへ遡って適用されません。グローバル設定やsandbox/approvalは変更していません。

## 確認

このリポジトリの既存 project-overview.md と validation.md、およびWebDAV固有4 Skillを保持しました。構文、モード整合、切替往復、読込入口、Git差分、.cursor/のハッシュを導入後に確認します。設定・文書の統合なのでアプリの全体テストとサーバー起動は行いません。
