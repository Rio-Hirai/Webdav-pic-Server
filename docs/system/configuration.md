# 設定・管理 API・統計の仕様

[索引](README.md) · [設定キー早見表](config-reference.md) · [権限の判定](http.md) · [再起動](architecture.md)

## 「設定値」が指す3つの状態

| 知りたい値 | 確認先 | 読み方 |
|---|---|---|
| ファイルにどう書かれたか | `GET /setting/data` | `config.json` の定義済みキーをそのまま返す。ファイル専用キーも含む。未知キーや環境だけの値、既定値の補完は含まない |
| フォームで次に表示する値 | `GET /setting/state` | `config` に編集可能キーの正規化済みの値、`rules` に型と制約、`restartRequired` に保存内容と現在の待受で異なる要再起動キーの配列を返す |
| 実際に何が動いているか | `getDynamicConfig`、処理開始時の取得値、`webdavListener.restartConfig`、実際の応答 | 監視間隔、処理の受付時点、再待受の有無で異なる。`state` の再表示だけでは稼働確認は完了しない |

[config.js](../../.core/config.js) の `CONFIG_FILE` はこのモジュールの親にある `config.json`。起動ディレクトリに別のファイルを置いても切り替わらない。JSON のトップレベルはオブジェクト。未作成なら起動環境を使う。初期待受では破損・読取失敗をエラーにし、定期読込時の失敗では警告して前回の値を保つ。**ファイルがなくなった場合は、全キーを削除した扱い**になる。

1. モジュール初期化時、定義済みの環境値を `STARTUP_ENV` に控える。`loadConfig` が定義済みのファイル値を文字列にして `process.env` に反映する。以降は前回読み込んだファイルとの差分を処理する。
2. キーがファイルになければ起動時の環境値、さらに未設定なら定義または getter の既定値を使う。ファイルにキーがあるが値が不正な場合は、通常の getter では既定値に戻す。変更後にキーを削除すれば起動時の環境値に戻り、元も未設定なら環境から除かれる。
3. [main.js](../../main.js) は10秒ごとに再読込する。`MAX_CONCURRENCY`、`SHARP_MEMORY_LIMIT`、`SHARP_PIXEL_LIMIT` の追加・変更・削除で `configureSharp` と `reinitializeConcurrency` を呼ぶ。`sharp.concurrency` とアプリの変換枠は別。画素数上限は各 Sharp インスタンスの `limitInputPixels` に渡す。
4. `RESTART_CONFIG_KEYS` は `PORT`、`ROOT_PATH`、`SSL_CERT_PATH`、`SSL_KEY_PATH`、`WEBDAV_WRITE_ENABLED`、`RESTART_ENABLED`、`RESTART_TIME`、`SETTINGS_LAN_SUBNET`。次の待受開始時に反映する。`ROOT_PATH` の比較では `path.relative` が空なら同じとみなす。再起動予定自体も現在の待受の設定を使う。

例として `DEFAULT_QUALITY=65` で `{"DEFAULT_QUALITY":80,"PORT":0}` を保存したとする。直後の `state.config` は 80 と 0 を示す。品質を省略した新規の画像要求には次の読込後に 80 が使われる。現在の設定ポートが 0 以外なら `restartRequired` に `PORT` が残り、再待受で自動割当になる。すでに 0 で起動していれば実ポートが 0 以外でも差分にはならない。

## 設定を変更できる範囲

[自動生成した表](config-reference.md) の「画面の入力欄・倍率」は実際の `input[name]` と `select[name]`、設定定義の `scale` に基づく。

- `EDITABLE_CONFIG` は保存 API の許可リスト。`SHARP_PIXEL_LIMIT`、`RESTART_ENABLED`、`RESTART_TIME` は API で変更できるが、現在のフォームには入力欄がない。`RESTART_TIME` は JST の予告時刻で、`3:15` は `03:15` に正規化する。
- `FILE_ONLY_CONFIG` はファイルまたは起動環境で指定する。`MAGICK_PATH` は実行コマンドの取得時に読む。`WEBP_REDUCTION_EFFORT` は HEIC・HEIF の ImageMagick オプションに使う。TLS、書き込み、許可 LAN の切替は再待受が必要。
- `SETTINGS_LAN_SUBNET` は空文字またはプライベート IPv4 の CIDR。10 系は /8 以上、172.16〜31 は /12 以上、192.168 は /16 以上で、最大 /32。許可は [設定画面の直接接続](http.md) に限定する。
- `WEBDAV_ADMIN_PASSWORD` と `WEBDAV_LISTEN_HOST` は起動環境から取得する。ファイルで同名キーを追加しても `selectFileConfig` が除く。`UV_THREADPOOL_SIZE` は Node の起動環境で決まり、[先読みの枠](images.md) の計算にも使う。
- `RATE_LIMIT_QUEUE_SIZE`、`STACK_*`、`MAX_ACTIVE_REQUESTS`、`REQUEST_TIMEOUT_MS`、`DROP_REQUESTS_WHEN_OVERLOADED`、`AGGRESSIVE_DROP_*`、`EMERGENCY_RESET_*` は定義や互換用 getter があっても現行の HTTP 受付で制御に使っていない。実際の受付制限は [request-rate-limit.js](../../.core/request-rate-limit.js)。[webdav.js](../../.core/webdav.js) はソケットと keep-alive を各60秒、ヘッダーを65秒に設定する。

## 管理 API

`/setting` と末尾 `/` 付きのどちらも HTML を返す。下表の API も末尾 `/` を許す。すべて [authorizeAdmin](http.md) の対象で、認証の成功後も通常のレート制限を免除されない。GET の成功本文は JSON。

| メソッドとパス | 成功時の本文 | 失敗条件の例 |
|---|---|---|
| GET `/setting/data` | `selectFileConfig` の結果。ファイルなしは `{}` | JSON 破損・読取エラーは 500 |
| GET `/setting/state` | `{config, rules, restartRequired}` | JSON 破損・読取エラーは 500 |
| POST `/setting/save` | 200、`text/plain` の `OK` | 型・キー・本文・I/O は下記参照 |
| GET `/setting/sysinfo` | `cpuCount`、`totalMemoryGB`、`recommendedConcurrency`、`recommendedMemory`、`maxConcurrency` | 500、`{"error":"sysinfo_error"}` |
| GET `/setting/stats` | `{since, lastUpdated, totals, categories}` | 500、`{"error":"stats_error"}` |

`sysinfo` は CPU 数を 4〜32 に収めて並列数を推奨する。総メモリを GiB に換算し小数第1位に丸めた後、MiB の25%を切り捨てて 256〜8192 に収める。`maxConcurrency` は 32。推奨値は補足表示で、フォームの制約は `state.rules` が決める。

### 保存の境界

1. `Content-Type` は `application/json`（パラメータ可）。違えば 415。本文は 1,000,000 **バイト**まで。超えれば 413 と接続終了。
2. JSON が壊れている、オブジェクト以外、未知・ファイル専用キーを含む、値に null・配列・オブジェクトを含む場合は 400。パッチ全体を拒否する。空のオブジェクトは許可する。
3. 許可キーの文字列・数値・真偽値は `sanitizeConfigForSave` で個別に正規化する。数値は空白だけの文字列を除き数値化して上下限を検査し、整数なら安全な整数に限る。真偽値は boolean と、大文字小文字を問わない文字列 `true` / `false` を扱う。
4. **範囲外でも 200 になり得る。** 例えば既存品質が 65 のとき `{"DEFAULT_QUALITY":5,"PHOTO_SIZE":777}` なら品質 65 を維持し、サイズだけ 777 にする。既存値も無効・欠落なら定義の既定値を使う。ファイル上の未指定キーは未知キーも含めて保持する。
5. `saveTail` は同じ待受内の保存を直列化する。`writeConfigPatch` は順番が来てから現ファイルを読み、パッチを重ね、同一ディレクトリで一意の一時ファイルを排他的に作成して rename する。失敗時は一時ファイルを除去し、後続の保存を妨げない。読取・保存失敗は通常 500。別プロセスや外部エディタとは排他しない。

### 設定画面

[settings.html](../../public/settings.html)・[settings.js](../../public/js/settings.js)・[settings.css](../../public/css/settings.css) が一組。`reloadSettingsState` が `state` を取得し、`applyInputConstraints` が型、最小・最大、刻み、パターンをフォームへ設定する。初回取得失敗時はフォームを操作できない。

- `readFieldValue` はスライダーに併設した数値欄の入力を優先し、秒を ms（×1,000）、KB をバイト（×1,024）に戻す。例えば 60.125 秒は 60,125 ms。計算誤差だけを丸め、保存単位で整数にならなければ送信を止める。
- `getConfigPatch` は初期表示との差分だけを送る。`validateChanges` は非表示になった変更済み項目も検査し、不正なら欄を見せてフォーカスを移す。変更一覧・再読込確認・離脱警告は未保存差分に連動する。
- テンプレートボタンはサイズ・品質・モードを変更し、3値が一致したボタンだけを選択表示する。値は HTML の `data-*` と [共通テンプレート](../../public/js/image-templates.js) の両方を合わせる。`WEBP_DETAILED_ENABLED` はプリセット欄の表示条件であり、変換時の `WEBP_PRESET` の読取は続く。
- `saveConfig` は保存失敗なら入力を残す。成功したら必ず `state` を読み直し、確定値と再起動が必要な項目を表示する。保存後の再取得だけが失敗した場合は再読込まで編集を止め、二重送信を防ぐ。

## 通信量の読み方

[stats.js](../../.core/stats.js) の `applyEntry` は全体の `totals` と `categories.image` / `categories.text` を更新する。`requests` は集計対象の転送件数で、全 HTTP アクセス数とは一致しない。

| 転送 | 集計 |
|---|---|
| 変換画像の全体転送とキャッシュヒット | 元サイズと送信サイズを加算。変換無効時の原本全体は対象外。変換失敗後に原本を全体送信した場合は削減なしとして記録し得る |
| 画像の 206 | `requests` と `partialRequests` を増やし、実転送量だけを `partialBytes` に足す。変換 OFF の場合も対象。ヒットならカテゴリの `cacheHits` も増える。全体転送の削減計算には含めない |
| DAV テキスト | gzip を採用した場合に元サイズと圧縮後サイズを記録する |
| 画像 HEAD、304、416、サーバーの事前変換 | 転送の集計対象外 |

全体転送ごとの `max(0, originalBytes - optimizedBytes)` を `savedBytes` に足し、最大を `maxSavedBytes` に残す。カテゴリの `optimizedResponses` は削減が正の件数。`getStatsSnapshot` はコピーに `reductionRatio = (originalBytes - optimizedBytes) / originalBytes` を付ける。元が 0 なら 0。出力が増えた転送があると、削減率は負にもなり、`savedBytes / originalBytes` と一致しない場合がある。

例として 1,000 → 400 バイトの全体転送と、100 バイトの部分転送が2回なら、`requests=3`、`partialRequests=2`、`partialBytes=200`、`savedBytes=600`、`reductionRatio=0.6` になる。

記録は `setImmediate` で集計し、約2秒後の書き込みを予約する。`logs/stats.json` への保存は直列で、通常停止時は `flushStats` が未集計分と進行中の書き込みを待つ。読込失敗は初期集計、保存失敗は警告になる。設定画面は表示中に15秒ごと、再表示時、手動更新時に取得する。

確認先は [設定の境界値](../../__tests__/config.test.js)、[環境への反映](../../__tests__/magick-config.test.js)、[保存とアクセス権](../../__tests__/webdav-http.test.js)、[統計](../../__tests__/stats.test.js)、[フォームの往復](../../e2e/settings.spec.js)。
