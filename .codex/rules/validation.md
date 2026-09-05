# 変更に応じた検証

| 変更 | 確認 |
|---|---|
| Codex文書・設定のみ | TOML構文、Skill frontmatter、相対リンク、モデル設定、Codex読込、`.cursor`不変。アプリテストは不要 |
| 設定 | `__tests__/config.test.js`。保存APIを変えたら `webdav.test.js`、UI連動・実行時反映も確認 |
| 画像変換・並列処理 | `image.test.js`, `p-limit-compat.test.js`。変更したキャッシュ・HTTP経路のテストを追加選択 |
| WebDAV・キャッシュ | `webdav.test.js` と変更したモジュールの既存テスト |
| 作品プレビュー | `review.test.js`, `review-load-queue.test.js`, `review-ui-contract.test.js` の該当範囲。見た目・操作は関連Playwrightテスト |
| 共通処理・複数領域の挙動 | 関連テストの後にJest全体を1担当が実行 |

通常は `npm test -- --runInBand`。限定実行例:

```powershell
npm test -- --runInBand __tests__/config.test.js
```

npm CLIが動かない場合も、package.jsonのlocalStorage指定を保持して直接実行する:

```powershell
node --localstorage-file=test_storage .\node_modules\jest\bin\jest.js --runInBand __tests__/config.test.js
```

Playwrightは `npm run test:e2e -- e2e/review-topbar.spec.js` など変更に対応するものを選ぶ。`playwright.config.js` はサーバーを自動起動しない。`PLAYWRIGHT_BASE_URL` の既定は `http://127.0.0.1:8080`。意図した検証サーバーとデータが用意されているか確認する。設定画面の保存・再読込は既存のreview E2Eだけでは検証できない。

実行前にテストのファイル・設定・プロセスへの副作用を確認する。実運用の `config.json`、画像、キャッシュを都合よく書き換えてテストを通さない。`package.json` の `restart` / `stopall` 等は全Nodeプロセスを強制終了するため検証の前処理として使わない。必要なサーバーは対象を限定し、Windowsでバックグラウンド起動する場合は非表示にする。

失敗時は変更由来・既存失敗・環境不足を区別する。open handleはタイマー所有者を確認し、`--forceExit` で隠さない。検証コマンド、結果、未実施の理由を報告する。変更・失敗・未解決の懸念がなければ成功後に全体テストを繰り返さない。
