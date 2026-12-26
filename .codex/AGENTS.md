# Codex プロジェクトガイド

開始時に[モデル運用](rules/model-routing.md)と[選択中モード](rules/active-mode.md)を読み、主担当・相談・委譲方針を確認する。未選択モードの定義は作業指示として読み込まない。

- ユーザーの明示指示を本ガイドやSkillの運用指針より優先する。依頼内の通常の可逆的編集と検証は進め、不要な再承認を挟まない。
- 結果を左右する不明点は必要な点だけ質問し、回答に依存しない作業を進める。Skillを理由に停止する場合はファイルと具体的指示を示す。
- 説明は簡潔な日本語で、結果・検証・未解決事項を伝える。コミット・pushは明示依頼時のみ。
- 既存変更を保持する。Gitがあれば作業前にstatusを確認し、新規ファイルと無視設定も確認する。
- `.cursor/`は参照専用。変更・削除・移動・同期をしない。Cursor用のモデル選択や書込先をCodexへ引き継がない。
- [モデル運用](rules/model-routing.md)を適用する。選択中モードに従って独立作業の委譲または専門担当への相談を行う。
- システム改修時は毎回、[設計書・仕様書の索引](../docs/system/README.md)で対象を選び、[更新手順](../docs/system/README.md#改修時の更新手順)に従って実装と同じ作業内で関連文書も更新する。明示依頼を待たず、完了前に[文書と実装の照合](rules/validation.md#改修時の文書確認)まで行う。
- 初回のコード調査では[構成](rules/project-overview.md)、変更時には[検証方針](rules/validation.md)の該当部分を読む。
- 委譲するときは[委譲Skill](skills/codex-cost-aware-delegation/SKILL.md)を読む。固有Skillは下の索引から必要なものだけ読み、全Skillを毎回読み込まない。

## プロジェクト固有のSkill

| 作業 | Skill |
|---|---|
| 限定作業の分担・モデル昇格 | [WebDAV委譲](skills/webdav-codex-delegation/SKILL.md) |
| 設定キー・検証・保存・動的反映 | [WebDAV設定](skills/webdav-codex-config/SKILL.md) |
| WebDAV・画像変換・キャッシュ・並列処理 | [WebDAVバックエンド](skills/webdav-codex-backend/SKILL.md) |
| 設定画面・作品プレビューUI | [WebDAV UI](skills/webdav-codex-ui/SKILL.md) |

`rules/*.md`は必要時に読む作業指示であり、コマンド許可のexecpolicyではない。配置と反映条件は [README.md](README.md)。
