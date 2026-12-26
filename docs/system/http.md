# HTTP・WebDAV 仕様

[索引](README.md) · [全体設計](architecture.md) · [設定 API](configuration.md) · [プレビュー API](preview.md) · [画像変換](images.md)

## 入口と優先順位

[webdav.js](../../.core/webdav.js) の `startWebDAV` にある HTTP コールバックが上から順に判定する。以下はこのサーバーの実装範囲。ライブラリに委ねる DAV メソッドの詳細は、依存版と [HTTP 結合試験](../../__tests__/webdav-http.test.js) で確かめる。

| 順 | 条件 | 結果 |
|---|---|---|
| 1 | 受付停止中 / レート超過 | 503 と `Connection: close` / 429 と `Retry-After`（秒）、`Cache-Control: no-store`。UI・静的ファイルも同じ制限を受ける |
| 2 | クエリを除いたパスを `decodeUrlPath` で復号 | 壊れたパーセント表現は 400。DAV の作業用ディレクトリ名を含むと 404。`OPTIONS *` の対象は `/` |
| 3 | `GET /icons/...` | `public/icons/` 内の静的ファイル。ルート外は 403、読込失敗は 404 |
| 4 | `/review` または `/review/...` | [作品プレビュー](preview.md)。GET の HTML、`api/browse`、静的ファイル。管理認証なし。未対応は 404 |
| 5 | `/setting` または `/setting/...` | 管理判定後に [設定画面、状態、保存、統計](configuration.md)。未対応は 404 |
| 6 | その他 | DAV のメソッド権限 → 書庫パス → 必要なら `Destination` 検証 → 対象拡張子の GET / HEAD は画像処理、それ以外は DAV |

UI の振り分けは**復号前**のパスで、大文字小文字を区別する。`/review/...` と `/setting/...` の静的ファイルの基点は両方とも `public/`。ここに秘密や個人用設定を置かない。[toUrlPath](../../.core/review.js) は書庫直下の同名フォルダを区別するため、予約名の最初の文字もエンコードする。画像 URL を画面側で作り直すと、この区別が崩れ得る。

[request-rate-limit.js](../../.core/request-rate-limit.js) は `req.socket.remoteAddress` ごとの固定時間窓を最初の許可時から数える。IPv4 射影の `::ffff:` を取り除き、転送ヘッダーは使わない。`RATE_LIMIT_ENABLED` が有効で `EMERGENCY_DISABLE_RATE_LIMIT` が無効のとき、`RATE_LIMIT_WINDOW_MS` 内で `RATE_LIMIT_REQUESTS` まで許可する。超過分は待たせず、残り秒数を切り上げて返す。無効化・窓長変更を判定した時点で記録をクリアする。最大10,000接続元に達したら新規の接続元には最古の期限を使う。

## 権限の判定

| 対象 | 許可される条件 |
|---|---|
| 書庫の `GET`、`HEAD`、`OPTIONS`、`PROPFIND` と `/review` | 管理パスワードは要求しない。`WEBDAV_ADMIN_PASSWORD` の設定後も閲覧の認証にはならない |
| `/setting` 以下の全体 | 下記の直接接続の例外、または管理者の Basic 認証。POST は送信元の検査も通す |
| 書庫の上記4メソッド以外 | `WEBDAV_WRITE_ENABLED` が無効なら 405 と `Allow: GET, HEAD, OPTIONS, PROPFIND`。有効なら管理者の Basic 認証と送信元の検査を必須とし、通過後は DAV に委ねる |

`authorizeAdmin` は `Cache-Control: no-store` を付ける。判定順は次のとおり。

1. ローカル接続は接続元がループバック（`127.0.0.1`、その IPv4 射影、`::1`）で Host も `localhost`、`127.0.0.1`、`[::1]` のいずれか。ポート付きも可。これ以外の平文 HTTP は、次の設定画面の例外を除き 403。
2. **設定画面だけの認証省略**は転送ヘッダー（`Forwarded`、`X-Forwarded-For/Host/Proto`、`X-Real-IP`、`Via`）がなく、次のいずれかを満たす場合。
   - ローカル接続で管理パスワードが未設定、またはローカル接続で有効な `SETTINGS_LAN_SUBNET` を指定済み。
   - ソケット両端の IPv4 がそのサブネット内で、Host がサーバー側の IPv4 単体または実ポート付き。LAN 指定があれば条件内ではパスワード設定済みでも省略する。
3. 変更要求は `Sec-Fetch-Site` が `cross-site` または `same-site` なら 403。`Origin` がある場合は接続の HTTP / HTTPS と Host から得たオリジンと一致しなければ 403。認証省略時も適用する。両ヘッダーの存在自体は要求しない。
4. 省略不可で管理パスワードが未設定なら 403。設定済みならユーザー名 `admin` の Basic 認証を照合し、不足・不一致は 401 と `WWW-Authenticate`。資格情報は待受作成時に確定する。

設定画面は `nosniff` と `frame-ancestors 'none'` を設定する。一般 DAV への引き渡し時は `Authorization` を除き、`Content-Security-Policy: sandbox` と `nosniff` を設定する。DAV の読取応答には `public, max-age=0, must-revalidate` を設定する。画像専用経路や UI に DAV 用のヘッダーを一律に期待しない。

## 書庫のパス、一覧、更新

[resolveUnderRoot](../../.core/archive-path.js) は復号済みパスを `path.resolve` と `path.relative` で照合する。NUL、ルートから外れるパスを拒否し、Windows ではバックスラッシュ、コロン、末尾がドットや空白の要素（`.` と `..` を除く）も拒否する。DAV は先頭に `/` が必要。拒否は 403。これは**字面での包含判定**で、書庫に設置されたジャンクションやシンボリックリンクをたどれる。書庫を隔離するときはリンク先も確認する。

- `PROPFIND` の `Depth: infinity` は大文字小文字を問わず 403。通常の一覧は 207 の XML。HTTPS では `href` に同一オリジンのパスを返す。読取専用時は DAV 側で `Allow` と `DAV: 1` を設定する。
- `CachedFileSystem._readDir` は `PROPFIND` のときだけ、`opendir` の列挙順で作業用の名前を除き `MAX_LIST` まで読む。`dirCache` は最大10,000ディレクトリ、TTL 60秒、読取で延長しない。上限値が変われば読み直す。属性の `stat` は同一リクエストの同じ実パスで Promise を共有し、待受当たり最大4件並列。
- `MAX_LIST` は再帰的 COPY、MOVE、DELETE の範囲を制限しない。プレビューの検索・並べ替え後の上限とも異なる。表示にない子が更新対象になり得る。
- COPY / MOVE は `Destination` を要求元オリジン基準で解析し、欠落・解釈失敗・別オリジン・検索部やフラグメント付きなら 400。復号後の宛先が許可外または作業用の名前なら 403。パスを要素単位で再エンコードして DAV へ渡す。

### 途中で失敗した場合に残るもの

[SafePhysicalFileSystem](../../.core/safe-dav-writes.js) は同一インスタンス内で変更中のパスと、親を実パスに解決した名前を保持する。他の操作との一致・親子の重なりは `Errors.Locked`。同じ DAV コンテキスト内の再帰処理は許す。外部プロセスを含むファイルロックではない。

| 操作 | 実装上の境界 |
|---|---|
| PUT | 新規ファイルの実作成を遅らせ、保存先と同じ親の `.webdav-write-<UUID>/upload` に書く。既存のリンクなら対象も確保する。`sync`、close、要求の完了と中断の有無、新規時の宛先再確認を経て rename。途中切断では未完成のファイルを公開せず、作業ファイルを片付ける |
| MOVE | ルートや同一の元・先、親子関係、上書き不可などを検査。通常のファイル置換や大文字小文字のみの変更は直接 rename。ディレクトリを伴う置換では必要なロックを確認し、旧宛先を `previous` へ退避してから移動する。移動に失敗し宛先が空いていれば復元を試す |
| COPY | 宛先を確保し、リンク先を含めた同一・親子・同一ファイル判定後にライブラリへ渡す。PUT の一時保存は PUT 限定で、ディレクトリ一括コピーの原子性は保証しない |
| DELETE / MKCOL | 対象の変更枠を確保して基底クラスに委ねる。再帰処理全体にロールバックはない |

復元や片付けに失敗すると `WebDAV write staging retained` の警告と退避物が残り得る。`previous` が旧宛先の唯一のコピーの可能性がある。調査中は作業ディレクトリを削除しない。

`pendingDavInvalidations` は DAV 処理後と未完了の接続終了時に一覧を無効化する。部分成功でも更新し得るため成功コードだけで分岐しない。PUT・MKCOL は対象と親、DELETE は配下も、COPY は宛先側、MOVE は両側を対象にする。プレビュー一覧は全件破棄し、世代を進めて進行中だった古い列挙の再登録も防ぐ。[書込テスト](../../__tests__/safe-dav-writes.test.js) と [実際の HTTP 応答](../../__tests__/webdav-http.test.js) の両方で確認する。

## 画像の応答表

`IMAGE_EXTS` に入る拡張子だけが対象。`template`、`q`、`w` の優先順位と失敗時の元画像への切替は [画像仕様](images.md)。ファイルを確認できなければ 404。以下は通常の成功経路。

| 状態 | GET | HEAD | 検証子と範囲要求 |
|---|---|---|---|
| 変換 OFF | 元の形式、開いたハンドルから配信 | 元の形式と長さ | 原本属性に基づく ETag と Last-Modified。条件付き取得と Range に対応 |
| 変換 ON、メモリまたはディスクに結果あり | `image/webp`、変換後の長さ | 同じヘッダーで本文なし | 変換キーと出力バイト数の ETag。Last-Modified なし。条件付き取得と Range に対応 |
| 変換 ON、結果なし | 新規変換は 200 のストリーム。待機後に結果が見つかれば上の行へ | 200、`image/webp`。変換を開始せず長さや ETag を付けない | 新規変換ストリームでは 304 / 206 の判定をしない |

`sendStoredImage` は `Accept-Ranges: bytes` を付け、`handleConditionalAndRange` で次の順に判定する。

1. `If-None-Match` はカンマ区切り・弱いタグ・`*` を扱い、存在するときは不一致でも日時判定をしない。なければ Last-Modified が If-Modified-Since 以前かを比較する。一致なら 304、本文・Content-Length・Content-Type なし。
2. HEAD は Range を無視する。GET で `If-Range` があれば、強い ETag の完全一致、または Last-Modified と一致する日付だけが部分応答の対象。不一致なら全体を返す。
3. 単一の `bytes=a-b`、`bytes=a-`、`bytes=-n` に対応する。終点は実サイズで切る。範囲外・複数区間・不正形式は 416 と `Content-Range: bytes */<全長>`。成功時は 206 と区間・全長、区間の長さを返す。10バイトに `bytes=7-20` なら `bytes 7-9/10` の3バイト。

[webdav.test.js](../../__tests__/webdav.test.js) は条件判定を、[webdav-http.test.js](../../__tests__/webdav-http.test.js) は初回と再取得、同時要求、原本差し替え、画質ごとの ETag を確認する。

## 一般 DAV の gzip

[enableWebDavCompression](../../.core/webdav-compression.js) が Range なしの GET / PROPFIND に `Vary: Accept-Encoding` を設定する。圧縮無効時やクライアントが gzip を許可しない場合も区別する。`gzip` の明示指定は `*` より優先し、`gzip;q=0` は拒否。

- テキスト、XML、JSON と対応する `+xml` / `+json` の 2xx が候補。204・205・206、Content-Range や既存の Content-Encoding がある応答、ヘッダー送信済みの応答は除外する。
- 1,024バイト以上、通常は256 KiB 以下、PROPFIND の 207 は2 MiB 以下。分割書込では既知の Content-Length とバッファ条件を満たす場合だけためる。対象外なら元のストリームへ戻す。
- gzip level 5 で圧縮し、`圧縮後バイト数 / 元バイト数 < COMPRESSION_THRESHOLD` のときだけ採用して長さを更新する。例えば 0.3 なら元の30%**未満**が条件。等しい場合や圧縮エラー時は元の本文を返す。採用時にテキスト統計を記録する。
