---
name: webdav-codex-backend
description: Webdav-pic-ServerのHTTP/WebDAV応答、画像変換、キャッシュ、並列制御の実装や不具合を扱う。
---

# バックエンドの変更

[構成](../../rules/project-overview.md)と[Cursorバックエンドメモ](../../../.cursor/rules/core-backend.mdc)の該当箇所だけ読み、実行経路を特定する。

- HTTPならパス解決、失敗時応答、304/Range/206、圧縮のうち変更箇所の契約を確認する。WebDAVと `/setting` / `/review` のルーティングを混同しない。
- 変換ならSharp、HEIC/HEIF、ImageMagick失敗時の経路、クライアント切断時の破棄を確認する。
- 並列処理ならin-flight重複抑止とHTTP/事前変換の共有limiterを追う。新しい変換経路が枠を迂回しないようにする。
- キャッシュキーを変えるなら生成側・参照側・既存キャッシュへの影響を確認する。書込の原子性、TTL、Windowsパス長を保持する。
- パス・外部コマンドを変更する場合はルート外参照と入力処理、URLデコード失敗時の応答を確認する。動的コマンドパスを読込時に固定しない。
- タイマーやサブプロセスを増やす場合は終了・取消・テスト後片付けまで扱う。

[検証方針](../../rules/validation.md)から変更した経路の既存テストを選び、必要な失敗・境界ケースを補う。環境不足をコードの失敗と混同しない。
