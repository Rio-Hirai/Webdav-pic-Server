# 作品プレビュー

[索引](README.md) · [HTTP の受付](http.md) · [画像変換](images.md) · [隔離試験](verification.md)

[webdav.js](../../.core/webdav.js) の `GET /review` と `GET /review/` は [review.html](../../public/review.html) を返す。`/review/` 以下の静的ファイルは `public/` から配信する。HTML は [CSS](../../public/css/review.css) を読み、画質テンプレート、見開き判定、読込キュー、[画面本体](../../public/js/review.js) の順にスクリプトを実行する。画像本体は書庫ルートからの相対パスで通常の画像 GET に渡す。

## 一覧 API

`GET /review/api/browse` は末尾の `/` も受け付ける。成功時は JSON（UTF-8）を `200`、`Cache-Control: no-store` で返す。入力は `webdav.js`、列挙は [サーバー側の review.js](../../.core/review.js) の `browseDirectoryUncached` を参照する。

| クエリ | 既定値と処理 |
| --- | --- |
| `path` | 空文字で書庫直下。URL デコード後にバックスラッシュを `/` に直し、[resolveUnderRoot](../../.core/archive-path.js) で書庫内のパスか確認する。判定は文字列上のパスを使い、書庫内のリンクやジャンクションを辿れる。 |
| `q` | 空なら全件。検索語と直下のフォルダ名を NFKC 正規化し、小文字化して前後の空白を除き、部分一致で絞る。 |
| `sort` | 省略・不正値は `name-asc`。名前は[自然順](../../.core/natural-sort.js)で、`name-desc` はその逆順。`mtime-desc` と `mtime-asc` はフォルダの更新日時順で、同時刻なら自然昇順、日時不明は末尾。 |
| `thumbs` | `1` または `true` で表紙を探索する。既定はオフ。 |

応答の `path` は書庫からの相対パス、`name` は末尾の名前、`parent` は親の相対パス。書庫直下は `path` と `name` が空文字、`parent` が `null`。直下の列挙ではドットで始まる名前と `desktop.ini` を除く。リンク先の種別は最大32件並列で調べ、壊れたリンクは省く。

- `dirs` は検索・並べ替え後の先頭 `MAX_LIST` 件。既定は1,280件で、[設定](../../.core/config.js) の範囲は10〜10,000件。`dirCount` は検索前、`matchedDirCount` は検索後かつ上限適用前の件数。`dirTruncated` は一致件数が返却件数を超えたときに立つ。
- 各フォルダに `name`、`type: "dir"`、`path`、`imageCount`、`readable`、`coverUrl` がある。日時順のときだけ `mtimeMs`（ミリ秒、取得失敗時は `null`）を付ける。表紙探索オフでは子の画像を調べず、`imageCount: 0`、`readable: false`、`coverUrl: null` を返す。
- `coverInfoForChild` は返却対象の子を最大8件並列で調べる。子の直下に画像があれば自然順の先頭を表紙にし、枚数と `readable` を返す。直下に画像がなければ孫フォルダを自然順で最大8件まで調べ、最初に見つけた画像を表紙にする。孫の画像は子の枚数に加えない。読めない子や孫があっても一覧は返す。
- `images` は直下の画像を常に自然昇順で最大5,000枚返す。フォルダの検索・並べ替えから独立し、[画像 GET と共通の拡張子](../../.core/image-exts.js) を使う。各画像は `name`、`type: "image"`、`path`、`url` を持つ。最上位の `imageCount` は全枚数、`imageTruncated` は上限超過、`readable` は返却画像が1枚以上あることを示す。

`toUrlPath` は各パス要素を個別にエンコードする。先頭要素が `review`、`setting`、`icons` なら先頭文字もパーセントエンコードし、静的配信との衝突を避ける。表紙と一覧の画像カードは `?w=240` を使う。変換時の指定サイズは `min(240, PHOTO_SIZE)`。Sharp のモード1では幅、2・3では回転補正後の短辺が基準になる。変換無効なら元の画像を返す。

書庫外などの不正なパスは `403` と `{"error":"access_denied"}`、対象の `stat` 失敗やフォルダ以外の指定は `404` と `{"error":"not_found"}`、対象の列挙失敗などは `500` と `{"error":"browse_error"}`。DAV の書込用一時名を含む指定は本文なしの `404`。画面の `showBrowseError` は対象名と再試行を表示し、書庫直下以外では親へ戻れる。

`browseDirectory` はルート、相対パス、表紙の有無、件数上限、正規化済みの検索語と順序をキーに、結果を10秒間、最大64件保持する。上限を超えると最も長く使われていない結果を捨てる。DAV の書込処理後に `clearBrowseCache` が全件を破棄し、世代番号で破棄前に始まった列挙の再登録も防ぐ。

### 応答例

合成書庫の `books` 直下に `Vol1/`、`Vol2/`、`cover.jpg` がある場合、`GET /review/api/browse?path=books&q=vol2` の本文は次の形になる。検索しても直下の画像は残る。表紙探索を省いたため、この応答だけでは Vol2 の中に画像があるか判定できない。

```json
{
  "path": "books",
  "parent": "",
  "name": "books",
  "dirs": [
    {"name": "Vol2", "type": "dir", "path": "books/Vol2", "imageCount": 0, "coverUrl": null, "readable": false}
  ],
  "dirCount": 2,
  "matchedDirCount": 1,
  "dirTruncated": false,
  "images": [
    {"name": "cover.jpg", "type": "image", "path": "books/cover.jpg", "url": "/books/cover.jpg"}
  ],
  "imageCount": 1,
  "imageTruncated": false,
  "readable": true
}
```

## 一覧の表示と復帰

- `syncFromHash` は一覧の `path`、`q`、`sort` を URL のハッシュから読む。検索・並べ替えは先頭に戻り、子へ進むと検索語を消して順序を引き継ぐ。名前は昇順、日付は新しい順から始まり、同じボタンで反転する。`/` で検索欄へ移り、検索欄の `Esc` で検索を解除できる。
- `requestBrowse` は一覧でのみ検索・並べ替え・表紙の条件を送る。`review.thumbs` は既定オフで、切替時は検索と並び順を保って再取得する。読書用の取得は `path` だけを送る。読書 URL の画像がなくなっていたら一覧に戻り、表紙オンなら一覧用に再取得する。古い要求は中断し、`syncSeq` が一致する応答だけを反映する。
- `renderBrowse` は1回の応答から先頭80件をすぐ表示し、以降は `requestAnimationFrame` ごとに80件ずつ追加する。遷移時は古い描画を取り消す。末尾の画像案内は一度だけ追加し、表紙オンなら画像カードを先頭48枚まで表示する。フォルダ名などを HTML に埋め込む箇所では `escapeHtml` を使う。
- 直下に画像があり `dirCount` が0なら自動で読書へ移り、履歴の現在項目を置き換える。書庫直下の明示的な一覧 `#path=` は一覧のまま開く。混在フォルダは検索結果が0件でも一覧を保ち、表紙オフでも直下の画像を読める。表示対象の子が8件を超えると一覧上部にも読書ボタンを出す。
- 一覧のスクロール位置は `browseScrollByHash` がパス・検索語・順序ごとにメモリで保持する。戻るときは段階描画に合わせて補い、利用者が途中でスクロールしたら補正を止める。キーボードで開いたフォルダへ戻る際、他の要素にフォーカスがなければ元のリンクに復元する。
- `closeReaderToList` は一覧から開いた場合に `history.back()` で元の条件と位置へ戻る。読書 URL に直接入った場合は親の一覧を開く。読書中の `#btnCloseReader` と一覧の `#btnBack` は別の操作。ピン留め（`review.pinnedFolders`）と最近読んだ作品は検索していない本棚に表示する。テーマは設定画面と `settings_theme` を共有する。

## 読書位置と巻移動

[review-load-queue.js](../../public/js/review-load-queue.js) の `parseReviewHash` と画面側の `openReader` が開始位置を決める。内部の添字・`data-index`・読書ハッシュの `i` は0始まりで、画面のページ番号は1始まり。`#path=作品&mode=read&i=0` のような明示指定は保存位置より優先する。省略時は保存位置を使い、返却された画像の範囲に収める。指定位置から移動すると `saveProgress` が `i` を取り除き、再読込では新しい進捗を使う。

| ブラウザ内の保存先 | 動作 |
| --- | --- |
| `review.progress.<相対パス>`、`review.progressOrder` | `createProgressStore` が作品ごとに現在の添字を保存する。再保存した作品を末尾に移し、80件を超えると古い順に削除する。 |
| `review.recentReads`、`review.recentPaused` | `createRecentStore` がパス・添字・総枚数・日時を新しい順に重複なく20件まで保持する。履歴が未作成なら旧版の進捗順を使う。履歴の記録停止・個別削除・全削除でも進捗は残る。記録停止中や最新の作品が最終ページなら本棚の再開ボタンを隠す。 |

`loadVolumeLinks` はページ移動・読了ダイアログを開いたとき、巻番号を判別できる作品なら親の一覧を検索・表紙なしで取得する。`volumePart` と `adjacentVolumes` は同じ親・作品名の巻番号を数値順に比較する。例えば第2巻の次が第10巻でも移動できる。親の一覧が打ち切られた場合や現在の巻に別版がある場合は前後の候補を出さない。隣の巻に別版がある場合はその側を非表示にする。`changeVolume` は移動先に画像があることを確認してから履歴を置き換え、移動先の保存位置で開く。失敗・中断時は元のページに残る。

## 表示と操作

表示設定は `localStorage` に保存する。既定は縦読み（`review.scrollAxis=vertical`）、横幅合わせ（`review.pageFit=width`）。横読み（`horizontal`）は右開き（`review.readingDirection=rtl`）でスクロール（`review.horizontalMode=scroll`）する。左開きは `ltr`、縦幅合わせは `height`。ページ送り（`paged`）は1画面に1ページまたは1見開きを表示し、スクロールへ戻すと以前の合わせ方を使う。

- `syncReaderProgressFromScroll` は縦なら `window` の上端から4px、横なら `#readerStage` の読み始め側の端から4pxを基準に、そこを通過した最後のページを選ぶ。右開きは右端、左開きは左端。ページ送り中はスライド途中の位置で進捗を上書きしない。
- `rebuildReaderWindow` は80枚以下なら全ページの枠を作る。81枚以上は現在ページの前後16枚を基本範囲とし、範囲外を実測寸法または推定寸法とページ間隔に応じた余白に置き換える。境界で見開きを分割しない。余白への大移動は `renderReaderPageAtSpacer` が対象ページを復元する。
- `restoreReaderAnchor` は画像到着や範囲変更で生じた画面上のずれを補う。縦読みでは0.5px未満の差でスクロールを書き戻さない。`refreshReaderEndSize` は短い最終ページでも基準線まで移動できるよう末尾を補う。回転・表示設定変更では現在ページを保ち、縦読みで高さだけ変わったときはページ途中の位置を保つ。
- `j`・下矢印・Space で次へ、`k`・上矢印・Shift+Space で前へ。左右矢印は縦読みなら右が次、横読みでは開き方向に従う。Home・End は先頭・末尾へ移動する。ページバーはドラッグ中に候補を示し、指を離すか値を確定したときに移動する。直接入力は1から表示枚数までの整数を受け付ける。モーダル中は背景のキー操作を止める。
- スクロール方式では画像タップでメニューを開閉する。ページ送りの標準タップ（`review.tapMode=standard`）は中央でメニュー、右開きなら左タップ・右スワイプで次へ進む。左開きは逆。片手操作（`right`・`left`）は親指側の上40%で前、下60%で次へ進む。スワイプとキーは開き方向に従う。
- 画面幅640px以下、または横向きで高さ600px以下では、読込済み画像から下へ110px以上スワイプすると、縦読みの先頭か横読みで一覧へ戻れる。横スクロールが始まった場合や拡大中は閉じない。短い移動、タッチの取消、2本目の指でページ送りや終了を確定しない。再試行ボタンはメニューを切り替えない。

## 見開きと画像の読込

`review.autoSpread` は既定オン。`joinSpread` は同じ画質で読込済みの隣接2枚を [review-spreads.js](../../public/js/review-spreads.js) の `detect` に渡す。縦長で縦横比が近い画像を対象に、`12_L.jpg` と `12_R.jpg` のように共通の名前に左右の指定が付いていればその順序を優先する。指定がなければ両端の絵の連続性を調べ、一方向だけ一致したときに結合する。判定できない場合は個別表示を保つ。絵の左右は開き方向を切り替えても反転しない。

結合は DOM 内で行い、後半の枠を隠す。後半を指定しても前半の枠を使い、`2–3 / 6` のように元のページ番号を表示する。前後移動は1組単位で、進捗は前半の添字、最近読んだ作品は後半の添字を記録する。打ち切り時は一覧と読書画面で表示枚数と全枚数を案内し、表示末尾を読了として扱わない。

- `createPageLoadQueue` は同時6件まで。`IntersectionObserver` が表示領域の前後200pxまでを対象にし、開始時は現在ページと隣を先読みする。`prioritizeReaderPage` は移動先を優先し、遠くの待機・実行中の処理を取り消す。画面を離れるときは一覧の再取得前にキューを空にする。
- `loadPageSlot` は `fetch` に `AbortController` のシグナルを渡し、取得した Blob を画像に使う。中断後の完了通知は無視し、交換・破棄時に Blob URL を解放する。読込失敗は添字で保持し、仮想範囲を往復しても再試行できる。再試行は `_reviewRetry` に時刻を付け、優先して取得する。
- 画質の既定はサーバー設定。`review.imageTemplate` に[共通テンプレート](../../public/js/image-templates.js)の ID を保存し、選択時だけ本文 GET に `template` を付ける。切替時は旧通信を中断し、表示付近から再取得する。新画像の読込成功まで旧画像を保持し、失敗したら見開きを分けて該当ページで再試行できる。

## 変更時に確認するテスト

| 変更箇所 | 確認先 |
| --- | --- |
| API・画像 URL・更新反映 | [review](../../__tests__/review.test.js) と [webdav-http](../../__tests__/webdav-http.test.js) で検索後の上限、表紙、予約名の画像 GET、DAV 書込後の再取得を確認する。 |
| 一覧・進捗・巻 | [review-ui-contract](../../__tests__/review-ui-contract.test.js) と [browse-filters](../../e2e/review-browse-filters.spec.js) で混在・検索競合・戻り位置・履歴・巻移動を確認する。段階描画と親への復帰は [browse-chunk](../../e2e/review-browse-chunk.spec.js) と [browse-scroll](../../e2e/review-browse-scroll.spec.js) も参照する。 |
| 画像と位置 | [review-load-queue](../../__tests__/review-load-queue.test.js)、[reader-scroll](../../e2e/review-reader-scroll.spec.js)、[reader-recovery](../../e2e/review-reader-recovery.spec.js) で同時数・中断・遠距離移動・短い末尾・再試行を確認する。 |
| 表示・操作 | [reader-fit](../../e2e/review-reader-fit.spec.js)、[reader-spreads](../../e2e/review-reader-spreads.spec.js)、[reader-swipe](../../e2e/review-reader-swipe.spec.js) で方向・回転・画質・見開き・タップ・拡大・一覧復帰を確認する。 |

Playwright は接続先とデータの隔離を先に確認する。`browse-chunk` と `browse-scroll` は接続先の書庫で「一般コミック」を開く。前者は80件以上の子フォルダ、後者はスクロールできる一覧と子の一覧を開ける構成が必要。通信中断は `reader-recovery` で専用のループバックサーバーに6件の応答を保留させ、移動後に接続が解放されることを確認する。
