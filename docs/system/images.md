# 画像変換とキャッシュ

[索引](README.md) · [プレビュー](preview.md) · [検証手順](verification.md)

画像の取得では、元ファイルの情報と要求ごとの変換条件からキーを作る。HTTP と事前変換は、このキーで変換結果と進行中の処理を共有する。ルートや条件付き応答は [HTTP・WebDAV](http.md)、設定の範囲と反映時期は [設定](configuration.md) を参照。

## 変換する画像と出力条件

[webdav.js](../../.core/webdav.js) の `startWebDAV` は、GET・HEAD の拡張子を小文字にして [image-exts.js](../../.core/image-exts.js) の `IMAGE_EXTS` と照合する。対象は JPG、JPEG、PNG、TIFF、TIF、BMP、AVIF、HEIC、HEIF、WebP。プレビューの列挙と先読みも同じ集合を使う。GIF はアニメーションを静止画にしないため対象外。

- 変換が無効なら、開いた元ファイルのハンドルから `stat` と本文を取得する。変換が有効なら、毎回 `origStatP` で元ファイルを確認し、`serveCached` でメモリ、ディスクの順に探す。どちらの経路でもファイルを確認できなければ 404 を返す。
- 保存済みの画像は `sendStoredImage` で返す。変換結果がない場合、HEAD は 200 と `image/webp` を返し、変換を始めない。GET は `convertAndRespondWithLimit` に進む。
- `template` がちょうど 1 個あり、ID が大小文字まで一致すると、サイズ・品質・モードをまとめて採用する。未指定、未知の ID、複数指定では通常の条件を使う。

[image-templates.js](../../public/js/image-templates.js) はブラウザーとサーバーが共有する定義。テンプレートの指定時は `w`、`q`、既定サイズによる上限を適用しない。

| ID | サイズ（px） | 品質 | モード |
| --- | ---: | ---: | ---: |
| `smallest` | 640 | 10 | 3 |
| `small` | 720 | 30 | 1 |
| `medium` | 1040 | 50 | 2 |
| `large` | 1440 | 70 | 3 |
| `hq` | 2400 | 85 | 3 |

通常の指定では `q` を 30～90 に収める。数値指定がなければ `DEFAULT_QUALITY` をそのまま使う。`parseRequestedPhotoSize` は 100～8192 の `w` を `PHOTO_SIZE` 以下に収め、欠落・範囲外なら `PHOTO_SIZE` を使う。どちらも URL 中で最初に一致した数字列を読む。例えば `q=10` は 30 になり、`template=smallest` は品質 10 になる。

## WebP への変換

[image.js](../../.core/image.js) の `readConversionSettings` は受付時のモード、WebP 設定、入力画素数の上限を取得する。HTTP は同じ設定をキー生成、変換、先読みに渡す。待機中にこれらの値が変わっても、受付済みの変換は取得済みの値を使う。

`convertAndRespond` は HEIC・HEIF を直接 ImageMagick に渡し、他形式は Sharp を先に試す。`configureSharpTransformer` は HTTP と事前変換で共通。全モードで品質、プリセット、`nearLossless: false`、`withoutEnlargement: true` を使う。

| モード | Sharp のサイズ基準 | WebP の設定 |
| --- | --- | --- |
| 1（高速） | 幅。自動回転なし | `WEBP_EFFORT_FAST` |
| 2（バランス） | 自動回転後の短辺 | `WEBP_EFFORT`、`smartSubsample` |
| 3（高圧縮） | 自動回転後の短辺 | effort 6、`smartSubsample`、`smartDeblock` |

モード 2・3 は `metadata.autoOrient` があればその寸法を使い、同じ長さなら高さを選ぶ。幅か高さが不明ならリサイズを省く。例えば 1600 × 1200 px にサイズ 640 を指定すると、モード 1 は 640 × 480 px、モード 3 は 853 × 640 px になる。

[image-magick-helper.js](../../.core/image-magick-helper.js) の `spawnImageMagick` は `identify` と変換の起動ごとに `getMagickCommand()` を呼ぶ。出力は標準出力の `webp:-`。

- `buildResizeOptions` は高速時に幅を指定する。ほかのモードは `identify -format %wx%h` で短辺を選び、取得に失敗すると幅に戻す。引数は `-resize 640x` または `-resize x640` の形で、拡大を抑える指定や自動回転はない。
- HEIC・HEIF は `buildWebpOptions` で品質、effort、プリセット、再圧縮 effort、`near-lossless=false` を指定し、高速以外では `smart-subsample` も有効にする。モード 3 の effort は設定値を使う。Sharp 失敗後の代替変換はリサイズと品質だけを指定する。

## 失敗・切断・キャッシュの公開

`watchResponseDisconnect` は送信完了前の `close`・`error` で `controller.abort()` を呼ぶ。ストリームと ImageMagick の子プロセスに同じシグナルを渡し、Sharp は `finally` で破棄する。Sharp の HTTP 変換では設定と寸法取得の後に `getSharpTimeoutMs` でタイマーを開始する。実効 effort が 0～6 なら 15～75 秒で、1 段階につき 10 秒増える。変換元の `end` または終了処理で解除する。ImageMagick と事前変換にはこのタイマーがない。

| 状況 | 応答 |
| --- | --- |
| クライアントが切断済み | 追加の応答を送らず終了 |
| ヘッダー送信後に変換が失敗 | 応答を破棄し、部分出力を公開しない |
| Sharp 初期化後、送信前に `ERR_STREAM_PREMATURE_CLOSE` または `Premature close` | 410 |
| それ以外の Sharp 失敗で送信前 | `convertWithImageMagick` で再試行 |
| ImageMagick も送信前に失敗 | HEIC・HEIF、または Sharp 初期化後の失敗なら元画像を配信。Sharp 初期化中の失敗なら 415 |

ここでの初期化完了は `configureSharpTransformer` の完了後に `initialized` が真になった時点。元画像への切り替えでは `getContentTypeFromPath` を使い、HEIF も `image/heic` で返す。元画像が空か読めず、まだ応答できる場合は HTTP 側で 500 になる。

`streamConvertedImage` はディスクに保存する場合に `teeReadable` で応答と書き込みに分岐する。片側が詰まると入力を止め、失敗した側の待機は解除する。出力が空なら失敗とし、ImageMagick は標準出力の終了に加えて子プロセスの正常終了も確認する。

ディスクには同じディレクトリで `<キー>.webp.tmp-<乱数>` を排他的に作り、書き込み成功かつ送信バイト数と一致した場合だけ `rename` で公開する。失敗時は作成済みの一時ファイルを削除する。ディスク保存の失敗だけなら正常な応答とメモリ保存を続ける。Sharp は書き込み完了前に応答を終えられるが、共有枠と進行中のキーは後処理まで保持する。ImageMagick はディスク処理後に応答を終える。

## HTTP と事前変換の共有枠

`trackConversion` は枠を待つ前に `inFlightConversions` へキーを登録し、成功・失敗を問わず `finally` で削除して待機側を起こす。`startInFlightMonitoring` は 10 秒ごとに 30 秒超の滞留を警告する。監視によるキー削除はない。

1. `convertAndRespondWithLimit` は同じキーの先行処理があれば完了か自分の切断を待つ。待機中の事前変換なら `promote` で通常列の末尾へ移す。実行中の処理はそのまま続く。
2. 待機側は完了後に `serveCached` を再実行する。結果がなければ再びキーを取り合い、1 件ずつ再試行する。先行応答の本文は直接共有しない。
3. 新たに枠を取った要求も、切断とキャッシュを確認してから変換する。`runWithConversionLimit` はキー付きの事前変換を低優先度で登録し、同じキーが進行中なら省く。

[p-limit-compat.js](../../.core/p-limit-compat.js) の `pLimit` は通常列を優先し、各列は FIFO。全体は `MAX_CONCURRENCY`、低優先度の同時実行数は `max(1, min(全体上限, libuv のスレッド数) - 1)`。スレッド数は起動時の `UV_THREADPOOL_SIZE` が正の整数ならその値、ほかは 4。全体上限が 1 のときは先読みもその 1 枠を使える。

[main.js](../../main.js) の `configureSharp` は Sharp 自体の並列度と内部キャッシュを設定する。`reinitializeConcurrency` は共有リミッターの上限を変更する。引き下げ時は実行中の処理が減るまで待ち、引き上げ時は空いた枠をすぐ使う。[stack.js](../../.core/stack.js) の `RequestStack` は独立した実装で、現行の画像経路からは呼ばれない。待ち行列の順序やタイムアウトを調べるときは `pLimit` と `convertAndRespond` を確認する。

## 先読みの範囲と更新

[image-preload.js](../../.core/image-preload.js) の `scheduleImagePreload` は、先読みが有効で、認識済みテンプレートを使わず、実効サイズと品質が既定値に一致する GET が 200 で送信完了したときに呼ばれる。キャッシュヒットでも起動する。

- [memory-cache.js](../../.core/memory-cache.js) の `getImageFilesInFolder` は同じフォルダの画像を [natural-sort.js](../../.core/natural-sort.js) の自然順に並べ、要求した名前の直後から最大 `PRELOAD_MAX_FILES` 件を取る。末尾で折り返さない。名前の指定がなければ先頭から、指定名が再読込後もなければ 0 件。HEIC・HEIF は選択後に省くため、枠を補充しない。
- `preloadFolderImages` は最大 16 フォルダを管理し、上限を超える新規フォルダは見送る。同じフォルダでは後続の要求を最新の 1 件にまとめる。`keepPreloading` が後続の予約や先読みの無効化を検知すると次の処理を止める。開始済みの Sharp 変換は完了まで進む。
- `preloadWindow` は全フォルダ共通の `PRELOAD_CONCURRENCY` でファイル処理を制限する。メモリにあれば省き、ディスクにあれば容量内のものをメモリに読む。変換が必要なときだけ共有枠に入り、再確認後に Sharp の `toBuffer()` を使う。空の結果は保存しない。個別の失敗は警告を出して次へ進む。
- 先読みはメモリの保存を先に試し、対象ならディスクへ一時ファイルと `rename` で書く。HTTP の 10 MiB 制限は先読みには適用されない。

## キーと失効

`buildConversionCacheKey` は次の要素を `|` で連結し、UTF-8 の SHA-256 を 16 進数で返す。短い固定長のファイル名で Windows のパス長を抑える。

- 元画像のフルパス、サイズ指定（未指定は `o`）、品質、元画像の `mtimeMs` とバイト数。
- モード、実効 effort、プリセット。HEIC・HEIF は ImageMagick 用の effort と再圧縮 effort、ほかは Sharp 用の effort を使う。
- `stat` があるときは `ctimeMs`、`dev`、`ino` も含める。同じサイズと更新日時のファイルへの MOVE でも置き換えを区別する。
- 末尾の形式別の版は HEIC・HEIF が `heic:2`、ほかが `conversion:3`。旧版の部分出力を再利用しないための区切り。

変換結果を変える設定を追加するときは、HTTP と先読みの両方でキーと実際の引数が一致するか確認する。現在のキーに入力画素数制限、ImageMagick の実行パス、テンプレート ID は含まれない。キーが変わると旧結果は通常の退避・掃除まで残る。

| 保持先 | キー・寿命 |
| --- | --- |
| `MemoryCache` | `JSON.stringify([folderPath, cacheKey])`。期限はなく、全フォルダ横断の LRU で容量を管理する。取得時に末尾へ移し、取得・保存・使用量確認時に `MEMORY_CACHE_MAX_SIZE_MB` の上限に収まるまで古い順に追い出す。空や単体で上限を超える結果は保存しない。HTTP 変換は出力 10 MiB 以下だけを保存候補にする。 |
| [cache.js](../../.core/cache.js) のディスク | `getImageCachePath` は元画像が `CACHE_MIN_SIZE` バイト以上なら `<キー>.webp` を使う。保存先は `Y:/caches/webdav/tmp`、書き込めなければプロジェクト直下の `cache`、両方失敗ならディスク無効。起動時と 30 分ごとに `cleanupCache` が更新日時から `CACHE_TTL_MS` を超えた WebP と空の子ディレクトリを除く。読み出し時の期限判定や期限延長はない。 |
| `directoryImages` | フォルダごとの先読み用ファイル名一覧。10 秒、合計 64,000 件相当（空一覧も 1 件）。指定名が見つからなければ期限内でも再読込する。 |
| `recentlyPreloaded` | フォルダ、変換設定・サイズ・品質・ディスク下限・枚数を含む版、起点名の組。完了した同じ範囲の再実行を 60 秒抑える。最大 512 件。 |

DAV の書き込み後に `invalidateFileSystemCaches` が破棄するのは DAV の一覧と [review.js](../../.core/review.js) のプレビュー一覧。画像の再取得は元ファイルの `stat` から新しいキーを計算する。先読み専用の一覧と完了記録はそれぞれの期限まで残る。

## 変更時に確認するテスト

- [image.test.js](../../__tests__/image.test.js) と [p-limit-compat.test.js](../../__tests__/p-limit-compat.test.js) で受付時の設定、キーの差、先読みの繰り上げ、失敗後の再試行、枠の増減を確認する。
- [image-heic.test.js](../../__tests__/image-heic.test.js)、[image-cache-write.test.js](../../__tests__/image-cache-write.test.js)、[magick-config.test.js](../../__tests__/magick-config.test.js) で子プロセスの終了、部分出力・切断時の後片付け、書き込み失敗、コマンドの再読込を確認する。
- [cache.test.js](../../__tests__/cache.test.js) と [memory-cache.test.js](../../__tests__/memory-cache.test.js) で起動時の保持、フォルダ横断の LRU、先読み順を確認する。
- [webdav-http.test.js](../../__tests__/webdav-http.test.js) でテンプレートごとの実寸、同時 GET の変換回数、HEAD、ディスク下限、次ページの先読み、同じサイズと更新日時での MOVE 後の再取得を確認する。
