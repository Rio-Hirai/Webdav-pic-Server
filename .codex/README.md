# Codex用 Rules / Skills

このリポジトリではGPT-6 Astra highを主担当、Luna xhighを実装補助の既定とする。Luna xhigh → Terra high以上 → Sol → Astra high以上の順で、前段の失敗根拠を確認して昇格する。最終段階は原則として主担当が引き取る。軽い読取調査はLuna low。通常1体・同時最大2体、再委譲なし。

## 配置

| ファイル | 役割 |
|---|---|
| [AGENTS.override.md](../AGENTS.override.md) | リポジトリ全体でCodexが読む短い入口 |
| [AGENTS.md](AGENTS.md) | 共通指示とRules / Skillsの索引 |
| [config.toml](config.toml) | 主担当・補助モデルと同時数の既定 |
| [モデル運用](rules/model-routing.md) | 役割、昇格条件、費用の抑制 |
| [構成](rules/project-overview.md) / [検証](rules/validation.md) | リポジトリ固有の不変条件と検証の選択 |
| `skills/webdav-codex-*/SKILL.md` | 委譲・設定・バックエンド・UIの4ワークフロー |
| `agents/*.toml` | Luna読取/実装、Terra、Solのカスタムロール |

`.codex/AGENTS.md`だけではリポジトリルートのコードに自動適用されないため、ルートのCodex専用入口から読む。`rules/*.md`はこの索引経由で読む作業指示であり、コマンド許可のexecpolicyではない。

Skillsの正本はユーザー指定に合わせて`.codex/skills`に置く。公式の標準探索先は`.agents/skills`。ローカルCLI 0.153.4の `codex debug prompt-input` で、ルートの入口と4つのSkillが各1件検出されることを確認した。未検出の環境でも索引から必要なSkillを明示的に読める。同名Skillを両方の場所へ複製しない。

`.cursor/`はCursor（Grok 4.6 / Composer 2.5）専用で変更禁止。既存の領域別ルールは読取参照し、Codex向けのモデル・分担・検証方針はこちらで管理する。参照例は `F:\WORKSPACE_SSD\manga\.codex`。実行時の依存やリンクにはしない。

## 設定の反映

信頼されたプロジェクトでプロジェクト設定が読み込まれる。変更後はこのリポジトリで新しいCodexセッションを開始し、モデルと推論強度を確認する。既存タスクに選択済みのモデル・推論強度を遡って変更する設定ではない。

UI/CLIの明示指定やカスタムロールが既定を上書きすることがある。ロール内のモデル・強度はspawnの明示指定より優先するため、ロール使用時はその固定値も確認する。ロールを選べないツールではモデルと強度を直接指定する。

グローバル設定、認証、親のsandbox/approval設定は変更しない。Luna読取ロールだけ読取専用を明示し、他のロールは親の権限を継承する。モデルの利用可能性は実行環境で確認する。費用・能力の順序はユーザー指定の運用判断であり、API単価をCodex契約枠の消費率へ換算しない。

## 確認方法

- `codex debug prompt-input`: モデルへ推論要求を送らずに入口とSkillの読込を確認する。カスタムロールの実行確認とは区別する。出力にはユーザー固有情報も含まれるため全文をコミットしない。
- TOML構文、Skill frontmatter、相対リンク、Git差分、`.cursor/`全ファイルのハッシュを確認する。
- 設定と文書だけの変更ではアプリテストを起動しない。挙動を変えたときは[検証方針](rules/validation.md)に従う。
- 構文・読込確認だけでは各モデルの実行成功や費用削減率は証明できない。

2026-09-05の確認: 実ユーザー環境のCLI 0.153.4を `--strict-config` で起動し、`config/read` で主担当 `gpt-6-astra/high`、補助 `gpt-5.6-luna/xhigh`、同時上限2、プロジェクト設定が有効であることを確認した。推論は実行していない。5つのTOMLはPythonのtomllibで検証した。Skill Creatorの `quick_validate.py` はPyYAML不足で実行できなかったため、既存のjs-yamlで4つのfrontmatterの構文・必須項目・命名と相対リンクを検証した。

## 仕様の確認元（2026-09-05）

- [AGENTS.md読込](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Skills配置](https://learn.chatgpt.com/docs/build-skills)
- [サブエージェント設定・カスタムロール](https://learn.chatgpt.com/docs/agent-configuration/subagents)
- [設定リファレンス](https://learn.chatgpt.com/docs/config-file/config-reference)
- [GPT-6 Astra運用ガイド](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6-astra)
