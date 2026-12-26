# WebDAV 画像変換サーバー 設計・仕様索引

このサーバーは、書庫のファイルを WebDAV で公開し、画像の GET 時に端末向けの WebP を作る。作品プレビューと設定画面も同じ待受を使う。画像変換は原本を変更しない。書庫そのものを変更できるのは、別途有効化した DAV 書き込み経路。

**初めて扱うときは [全体設計](architecture.md) の冒頭と、下表の該当行から読む。** 変更前に現在の関数とテストを開く。行番号に依存せず、表の名前で検索できる。

| 依頼・症状 | 読む仕様 | 最初に追う処理 | 最小の確認先 |
|---|---|---|---|
| 起動できない、ポート変更が反映されない、再起動したい | [起動・停止と状態の寿命](architecture.md) | `bindWebdav` → `registerServer`、`transitionServer` | `server-control`、`server-lifecycle` |
| 401 / 403 / 405 / 429、TLS、公開範囲 | [HTTP の受付と管理権限](http.md) | `startWebDAV` → `retryAfter` / `authorizeAdmin` | `webdav-http` |
| ファイル一覧が短い、書き込み中に旧内容が消える | [DAV と書庫の更新](http.md) | `CachedFileSystem` → `SafePhysicalFileSystem` → `invalidateFileSystemCaches` | `safe-dav-writes`、`webdav-http` |
| 画像の HEAD、Range、304、再開ダウンロード | [画像の応答表](http.md) | `serveCached` → `sendStoredImage` → `handleConditionalAndRange` | `webdav`、`webdav-http` |
| 画質、サイズ、HEIC、変換の重複や切断 | [画像変換とキャッシュ](images.md) | `readConversionSettings` → `buildConversionCacheKey` → `convertAndRespondWithLimit` | `image`、`image-heic`、`image-cache-write` |
| 次ページが遅い、メモリやディスクが増える | [先読み・並列枠・失効](images.md) | `scheduleImagePreload` → `preloadWindow` → `runWithConversionLimit` | `memory-cache`、`cache`、`p-limit-compat` |
| 設定を追加、保存後の値が違う | [保存・反映](configuration.md) と [全キー早見表](config-reference.md) | `getSettingsState` → `getConfigPatch` → `writeConfigPatch` → `loadConfig` | `config`、`magick-config`、`webdav-http`、E2E `settings` |
| 通信量が合わない、gzip にならない | [圧縮](http.md) と [統計の定義](configuration.md) | `enableWebDavCompression` / `recordImageTransfer` → `applyEntry` | `stats`、`webdav-http` |
| 作品の検索、表紙、巻移動、戻る位置 | [一覧 API・画面遷移](preview.md) | サーバーの `browseDirectory` → ブラウザの `syncFromHash` → `renderBrowse` / `openReader` | `review`、`review-ui-contract`、E2E `review-browse-filters` |
| スワイプ、見開き、再試行、進捗 | [読書画面](preview.md) | `rebuildReaderWindow`、`prioritizeReaderPage`、`joinSpread`、`saveProgress` | `review-load-queue`、E2E `review-reader-*` |

名前は [Jest](../../__tests__) の `<名前>.test.js` または [Playwright](../../e2e) の `<名前>.spec.js`。[検証手順と切り分け例](verification.md) に、実書庫を使わずに試す方法をまとめた。

### 必要な節だけを読む

CodexRules の共有ツールがある環境では、リポジトリ直下の PowerShell で次のように見出しを一覧し、該当する節だけを取り出せる。例えば初回の HEAD に長さが付かない理由は「画像の応答表」にある。

```powershell
python .codex/shared/sections.py docs/system/http.md
python .codex/shared/sections.py docs/system/http.md 画像の応答表
```

## 変更を始める前に

- **動作の根拠**は現在の作業ツリーと再現試験。初版は 2026-12-26 の `v30.0`（HEAD `746f0d4`）に未コミット・未追跡の変更を加えた作業ツリーを基準にした。ブランチ名、[package.json](../../package.json) の version、HEAD 単体から同じ内容とは判断できない。設置先の設定値や稼働中の版は記録対象外。
- **作業のルール**は [Codex の索引](../../.codex/AGENTS.md) と [検証方針](../../.codex/rules/validation.md)。この資料は実装の説明であり、実書庫への書き込みや運用プロセスの再起動を許可するものではない。
- **古い説明に注意**。設定フォームの取得元は `/setting/state`、画像取得時の `q` は 30〜90、先読みは要求した画像の次から。`stack.js` や `fs-wrapper.js` を編集しても現行の HTTP 経路は変わらない。変更箇所を決めるときは呼び出し元までたどる。

## 改修時の更新手順

1. **着手時**に上の表から変更に関係するページとテストを選ぶ。機能追加・変更・廃止、不具合修正、内部構成の変更を対象にする。複数の領域にまたがるときは、呼び出し元と利用側の記述も確認する。
2. **実装と一緒に**、変わった責務、処理順、状態の保持先、入出力、既定値、制限、失敗時の動作を該当する節に反映する。古い説明や例は書き換え、廃止した経路への参照は取り除く。例えば画像の配信形式を変えたら、[変換条件](images.md) と [GET・HEAD の応答](http.md) の両方を確認する。
3. **設定定義やフォームの変更時**はルートで `node scripts/system-docs.js --write` を実行し、[設定キー早見表](config-reference.md) の生成差分を確認する。表は手で編集しない。設定の利用先、保存可否、反映時期の変更は [設定仕様](configuration.md) と利用側のページにも反映する。
4. **入口や検証方法が変わったら**、この索引の関数名・確認先と [検証手順](verification.md) を更新する。新しい機能に適切な節がなければ節またはページを追加して索引からリンクする。新しい挙動には対応する回帰テストを付ける。
5. **完了前**に [文書と実装の照合](../../.codex/rules/validation.md#改修時の文書確認) を行う。例えば、記載済みの仕様どおりに動作を戻す修正で、設計や確認手順にも変更がなければ、日付だけの更新は不要。
