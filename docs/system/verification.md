# 実書庫を使わない検証と切り分け

[索引](README.md) · [プロジェクトの検証方針](../../.codex/rules/validation.md)

以下の例はリポジトリ直下の PowerShell で実行する。Node.js 25 以上、アプリの試験には導入済みの依存パッケージ、画面試験には Playwright の Chromium を使う。各コマンドの直後に `$LASTEXITCODE` が 0 か確認する。

**運用サーバーを起動・停止する必要はない。** [main.js](../../main.js) を直接起動すると待受の確定前に [キャッシュの初期化と掃除](../../.core/cache.js) が始まる。書庫とポートだけを一時的に変えても運用キャッシュに触れ得る。実データ、設定、キャッシュ、制御用登録を試験準備のために書き換えない。

## 設定表と文書

```powershell
node scripts/system-docs.js
```

[照合スクリプト](../../scripts/system-docs.js) は Node の標準モジュールで動く。`設定表一致` と `相対リンク … 件 OK` が成功の目印。`.core/config.js` の定義を空の環境と仮のファイル内容で評価し、フォームの name・id・重複・編集可否、生成結果の一致、`docs/system/*.md` 内の通常の相対リンク先の存在を調べる。実際の `config.json` を取り込まない。信頼済みの作業ツリーで実行する。

設定定義や入力欄を変更したときだけ、次のコマンドで [config-reference.md](config-reference.md) を再生成して差分を読む。

```powershell
node scripts/system-docs.js --write
```

リンク先の節、自然言語の説明、フォームの挙動、設定の利用先までは自動判定しない。例えば API にキーを追加しても、画面に追加しなければ表には「欄なし」と出る。意図した変更かを [設定仕様](configuration.md) と該当する試験で照合する。

## Jest

[テスト設定](../../jest.config.js) は `__tests__/**/*.test.js` を対象にする。次の例は localStorage を実行ごとに分けて全体を確認する。

```powershell
$storage = Join-Path ([IO.Path]::GetTempPath()) ("webdav-jest-" + [guid]::NewGuid())
node --localstorage-file="$storage" node_modules/jest/bin/jest.js --runInBand --silent --verbose=false
```

`Test Suites` と `Tests` の両方で全件の成功を確認する。対象を絞るときは末尾に `--runTestsByPath` と [索引](README.md) で選んだテストファイルのパスを付ける。

- [HTTP 試験](../../__tests__/webdav-http.test.js) は一時書庫とループバックの動的ポートを使う。設定と統計などは差し替える。フォームや監視タイマーの挙動は別に確認する。
- [運用試験](../../__tests__/server-control.test.js) はソースを一時領域へ複製し、書庫、制御登録先、キャッシュ初期化処理を差し替えてからサーバーと CLI を起動する。実運用の `stopall` や `restart` は使わない。
- [書込試験](../../__tests__/safe-dav-writes.test.js) の `COPY refuses an alias of the source file` で `fs.link` が `EPERM` になる場合、同一ファイルを指すハードリンクをテストが作れず、COPY の判定に到達していない。許可された環境の一時領域で該当スイートを再確認し、未実行のまま成功扱いしない。
- [HEIC 試験](../../__tests__/image-heic.test.js) は子プロセスを模擬する。ローカルの ImageMagick が実際の画像を復号できるかは別の確認になる。

## Playwright

[隔離用スクリプト](../../scripts/test-e2e-isolated.js) は、サーバーを必要とする一覧と上部バーの試験も合成書庫で実行できる。個別に実行する場合は `e2e/` 内のファイル名から `.spec.js` を除いて指定する。

```powershell
node scripts/test-e2e-isolated.js review-browse-chunk review-browse-scroll review-topbar
```

引数を省くと [Playwright 設定](../../playwright.config.js) の全 spec が対象になる。

```powershell
node scripts/test-e2e-isolated.js
```

末尾の `passed` と終了コードを確認する。結果は冒頭に出る `test-results/isolated-…/results` に残る。通常終了時は試験用の待受を閉じ、今回作成したサーバーのコピーと合成書庫を片付ける。

| 試験 | 接続先と確認できること |
|---|---|
| `review-browse-chunk`・`review-browse-scroll`・[review-topbar](../../e2e/review-topbar.spec.js) | スクリプトが `.core` と `public` を複製し、「一般コミック」配下に120作品の空フォルダ階層を作成。`127.0.0.1` の自動割当ポートで `startWebDAV(null, …)` を使い、実際の一覧 API と画面のつながりを確認 |
| `review-browse-filters`・`review-reader-*` | 主に [画面ファイル](../../e2e/helpers/review-assets.js) と試験側の応答を使う。通信中断の一部は専用のローカルサーバーを使う。固定 URL を使う試験でも `page.route` の設定を確認する |
| [settings](../../e2e/settings.spec.js) | spec 自身がケースごとに設定と書庫を複製・作成し、専用の待受で保存後のファイルと画面を検証 |

隔離用スクリプトは子プロセスの `PLAYWRIGHT_BASE_URL` を上書きし、運用サーバーへの接続を必要としない。通常の `npm run test:e2e` は既定で `http://127.0.0.1:8080` を参照し、サーバーを自動起動しない。新しい試験で絶対 URL や別サーバーを追加した場合は、その接続先も個別に確認する。Chromium のモバイル幅の結果と、スマホ実機や WebKit での結果は区別する。

## よくある変更の確認順

| 症状・依頼 | 最初の分岐 | 次に照合するもの |
|---|---|---|
| 設定は保存できたが効かない | `data` の保存値 → `state.config` の確定値 → `restartRequired` | 動的なら10秒間隔の監視後の新規要求で確認。テンプレート、URL パラメータ、受付済み処理の値も区別する |
| 同じ作品でも一覧件数が違う | DAV かプレビューか。プレビューなら `dirCount` → `matchedDirCount` → `dirs.length` → 表示済み DOM 件数 | 一覧の上限、検索条件、段階描画、書込後の無効化。画像枚数には別の上限がある |
| 先読みを止めても画像要求が続く | ブラウザの `createPageLoadQueue` とサーバーの `scheduleImagePreload` を分ける | 移動後の fetch 中断、待ち行列、開始済みの Sharp 処理、既存メモリキャッシュを順に確認 |
| Range が 200、ETag がない | 変換 ON の初回 GET か、キャッシュ済みか | 同一条件の再取得、`If-Range` の一致、`CACHE_MIN_SIZE`、メモリ上限。初回 HEAD だけではキャッシュは作られない |
| 画質テンプレートを増やす | [共有定義](../../public/js/image-templates.js) と [フォーム](../../public/settings.html) の3値 | [画像仕様](images.md) の優先順位とキー、[読書画面](preview.md) の再読込と切断、一覧用サイズ、保存後の選択表示 |
| 書き込み後に旧データが残る | 作業用退避物、DAV 一覧、プレビュー一覧、変換済み画像を識別 | [更新仕様](http.md) と世代番号、ファイル属性、復元警告。退避物は調査が終わるまで保持する |
