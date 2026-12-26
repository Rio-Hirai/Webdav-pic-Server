# 全体設計とライフサイクル

[索引](README.md) · [通信仕様](http.md) · [検証手順](verification.md)

## システム境界

[package.json](../../package.json) の起動点は [main.js](../../main.js)。Node.js 25 以上の CommonJS を使う。1 プロセスが HTTP または HTTPS でアプリを配信し、別のループバック待受で自分の状態確認と停止を受け付ける。クライアントから見える入口は次のとおり。

```text
WebDAV クライアント ─┐
ブラウザ ───────────┴─→ .core/webdav.js  startWebDAV
                         ├─ /icons/           → public/icons/
                         ├─ /review           → public/ と .core/review.js → 書庫の一覧
                         ├─ /setting          → public/ と設定・統計 API
                         ├─ 画像 GET / HEAD   → 原本 または WebP（メモリ → ディスク → 変換）
                         └─ 残りの DAV        → webdav-server v2 → CachedFileSystem
                                                                   ↓
                                                       SafePhysicalFileSystem → 書庫
運用コマンド ─→ scripts/server-control.js ⇄ 127.0.0.1 の制御用 HTTP → main.js
```

[webdav.js](../../.core/webdav.js) が Node の HTTP コールバックで上から分岐する。一般の DAV 処理だけを `server.executeRequest` に渡す。`express` は依存欄にあるが、この経路に Express のルーターはない。`webdav-server` 内部の認証設定だけでは管理操作の権限は分からない。[受付順とアクセス条件](http.md) を先に見る。

### 1冊を開いたとき

1. [作品プレビュー](preview.md) の `requestBrowse` が `/review/api/browse` を呼ぶ。[一覧生成](../../.core/review.js) はフォルダと、直下の画像を読むための URL を返す。検索語はフォルダにだけ効く。読書位置と履歴はブラウザに残る。
2. ブラウザは表示付近の画像を通常の GET で要求する。例として `/books/01.jpg?w=240` は表紙用、`/books/01.jpg?template=medium` はその画質で読む本文用。DAV クライアントと変換処理を共有する。`/review` の下に画像変換用 API はない。
3. サーバーは原本の属性と実効変換条件からキーを作る。同じキーの変換が進行中なら待ち、終了後にキャッシュを確認する。新規変換は Sharp、HEIC・HEIF や一部の失敗時には ImageMagick が担当する。[画像の設計](images.md) に分岐と後片付けを示す。
4. 条件を満たす画像 GET が 200 で終わると、同じフォルダの次の画像を低優先度で先読みする。ブラウザの先読みとサーバーの事前変換は個別に動く。転送結果は [統計](configuration.md) に非同期で反映される。

## 状態の所有者と寿命

| 所有者 | 保持するもの | 更新・破棄の契機 |
|---|---|---|
| 書庫 `ROOT_PATH` と OS | 原本、ディレクトリ、リンク先 | 画像変換では読取のみ。許可済みの DAV 操作や外部編集で変更される。リンク先も公開範囲に含めて判断する |
| [config.js](../../.core/config.js) と `main.js` | ルートの `config.json`、起動環境の控え、読み込み済みの値 | 保存後のファイル、次の読込後の環境、現在の待受の値は別々。[設定の流れ](configuration.md) を参照 |
| `startWebDAV` の呼び出しごと | 待受設定、管理者認証用の値、レート制限、DAV の一覧、変更中のパス、設定保存の待ち行列 | 同じプロセスでも再待受で作り直す。`PROPFIND` 内の属性はリクエスト単位で共有 |
| [review.js](../../.core/review.js) | 一覧 JSON の短期キャッシュと世代番号 | プロセス内で共有。ルートもキーの一部。DAV 変更時は全件無効化、外部編集は期限まで残り得る |
| [image.js](../../.core/image.js)・[memory-cache.js](../../.core/memory-cache.js) | 同時変換枠、進行中のキー、変換結果、先読み状況 | モジュール単位。計画再起動ではプロセス内に残る。新プロセスでは初期化される |
| [cache.js](../../.core/cache.js) | 変換結果の `.webp` | 起動時に保存先を決める。起動時と30分ごとに期限切れを掃除する。全消去はしない |
| [stats.js](../../.core/stats.js) | 転送集計と `logs/stats.json` | プロセス内の集計を遅延保存し、次の起動で読む。複数プロセス間に集計の調停はない |
| ブラウザ | URL のハッシュ、履歴、`localStorage`、画像の Blob URL | [作品プレビュー](preview.md) で管理。端末・オリジンが変わると同じ読書位置を前提にできない |
| [server-control.js](../../scripts/server-control.js) | 一時ディレクトリのプロセス別登録と制御用待受 | 登録は初回の待受後に1回。終了時に固有の登録を除去する。登録内容には秘密があり資料やログに転載しない |

一覧が古いときは、DAV の `dirCache`、プレビューの `browseCache`、先読み用の `directoryImages` を区別する。画像のバイト列が古いときは、原本の属性・変換キー・クライアント側の再検証を追う。全キャッシュを消すと原因の区別がつかなくなる。

## 起動、設定監視、再起動

### 起動

1. `config.js` が起動時の環境値を控え、モジュール読込時に `loadConfig()` を実行する。`main.js` が `configureSharp()` と `initializeCacheSystem()` を呼ぶ。**この時点でキャッシュへの試し書きと掃除が始まり得る**。テストではポートや書庫パスを変えるだけでは隔離できない。
2. `bindWebdav` → `startWebDAV` が設定を再読込し、待受用の値を確定する。証明書と鍵がともに空なら HTTP、両方指定なら HTTPS。[server-tls.js](../../.core/server-tls.js) は片方だけの指定や読取失敗をエラーにする。TLS エラーで HTTP に降格しない。
3. 書庫を `/` にマウントして `listen` する。ホストは `WEBDAV_LISTEN_HOST`。未指定なら Node に任せる。ログの `localhost` 表示は接続元の制限を意味しない。`PORT=0` は自動割当。実ポートは `server.address().port` で取得する。
4. `trackServer` を付け、`registerServer` で制御経路を登録し、再起動予定を設定する。初回の設定読込エラー（`failOnError` 指定時）、マウント失敗、待受開始失敗などは起動失敗になる。`uncaughtException` は終了コード 1、`unhandledRejection` はログに残して継続する。

### 周期処理

`config.json` の定期読込は `main.js` の10秒間隔のタイマーが担当する。Sharp 関連の差分があれば、Sharp 自身の並列度・内部キャッシュとアプリの同時変換枠を再設定する。`stopConfigMonitoring` は互換用の空関数。`startWebDAV` だけを呼ぶ試験では、この定期読込は動かない。

他のタイマーは別の所有者を持つ。変換の滞留監視は `image.js`、ディスクの掃除は `cache.js`、統計の遅延保存は `stats.js`、再起動の予約は [server-lifecycle.js](../../scripts/server-lifecycle.js)。テストが終わらない場合は、タイマー、待受、接続、子プロセスの順に所有者と終了条件を確かめる。

### 切り替えの違い

| 操作 | 何が起こるか | 失敗・競合時 |
|---|---|---|
| 計画再起動 | `RESTART_ENABLED` が有効なら、設定直後と30秒ごとに JST の時分を確認。`RESTART_TIME` は**予告時刻**。同じ日には1回だけ予約し、5分後に `transitionServer(true)` で待受を作り直す。PID と読み込み済みのコードは同じ | `validateRestartSettings` が設定ファイル・ポートと TLS を事前確認。ここで失敗すれば既存の待受を継続する。切替後のポート競合等では終了し得る。自動で旧待受に戻す処理はない |
| 通常停止 | `transitionServer(false)` が停止要求を記録し、予約を解除。受付を止めて転送を待ち、`flushStats` 後に終了 | 再起動中も停止を優先する。新しい待受が開き始めていればそちらも閉じる |
| npm の `restart` | `prepare-restart` が設定と対象を照合し、必要なら変更先ポートを試す。停止確認の成功後に `node main.js` を実行するので、新プロセスがコードと環境を読み直す | 準備コマンドが失敗すれば後段を実行しない。起動成功までを保証する切替ではない |

停止時は `trackServer` が `server.close` で新規受付を止め、応答を送り終えた接続を閉じる。30秒で残りのソケットを強制終了する。TLS ハンドシェイク中も対象。これは接続を待つ期限で、全バックグラウンド変換の完了を保証しない。

## 運用コマンドが識別する範囲

`scripts/server-control.js` は `main.js` の実パスから識別子を作り、OS の一時領域で UID と識別子に対応する登録を調べる。制御 HTTP は `127.0.0.1` の動的ポート上の `GET /status`、`POST /stop`。登録ごとのトークンで要求・応答を照合する。書庫の公開ポートにこれらの管理 API はない。

- `status` は設定ポートと実際の待受ポート、PID、状態を区別する。停止中でも他のリスナーがなければ成功し得る。`health:check` は `listening` が必要。両方とも書庫読取や変換の確認までは行わない。
- `monitor` は状態に累積 CPU 秒と RSS（MiB）を追加して1回表示する。これらのコマンドも未応答の登録を回収し得る。
- `stop`、`stopall`、`stop:all` は同じ制御処理。複数の登録が応答した場合や、未確認のプロセスが設定ポートを使っている場合は誤停止を避けてエラーにする。制御要求の期限は1.5秒、停止確認の期限は40秒。

再現試験は [server-control.test.js](../../__tests__/server-control.test.js) の隔離コピーと [server-lifecycle.test.js](../../__tests__/server-lifecycle.test.js) の時計・接続管理を参照。運用中のプロセスを止めずに、別サービスの保持、無効な設定、同一 PID での再待受、転送中の停止を確認できる。
