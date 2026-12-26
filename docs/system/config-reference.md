# 設定キー早見表

[設定の保存と反映](configuration.md) · [索引](README.md)

このファイルは [設定定義](../../.core/config.js) と [設定フォーム](../../public/settings.html) から生成する。手で編集せず、ルートで `node scripts/system-docs.js --write` を実行する。

既定値と範囲はファイルの単位。画面の数値に倍率を掛けると保存値になる。既定の「—」は定義に default がない項目。特別処理は再起動対象と Sharp 再設定対象を示す。空欄のキーが実処理で使われるかは呼び出し側で確認する。

## 保存APIで変更できるキー（28件）

| キー | 型と制約 | 定義上の既定 | 画面の入力欄・倍率 | 特別処理 |
|---|---|---|---|---|
| `COMPRESSION_ENABLED` | boolean | `true` | あり |  |
| `COMPRESSION_THRESHOLD` | number 0〜1 | `0.3` | ×1 |  |
| `PORT` | integer 0〜65535 | `1901` | ×1 | 再起動 |
| `ROOT_PATH` | string `.*\S.*` | `"Z:/書籍"` | あり | 再起動 |
| `MAX_LIST` | integer 10〜10000 | `1280` | ×1 |  |
| `IMAGE_CONVERSION_ENABLED` | boolean | `true` | あり |  |
| `PHOTO_SIZE` | integer 100〜8192 | `1024` | ×1 |  |
| `DEFAULT_QUALITY` | integer 10〜100 | `70` | ×1 |  |
| `IMAGE_MODE` | integer 1〜3 | `2` | ×1 |  |
| `CACHE_TTL_MS` | integer 60000〜86400000 | `300000` | ×1000 |  |
| `CACHE_MIN_SIZE` | integer 1024〜104857600 | `1048576` | ×1024 |  |
| `MAX_CONCURRENCY` | integer 1〜32 | `16` | ×1 | Sharp 再設定 |
| `SHARP_MEMORY_LIMIT` | integer 16〜8192 | `256` | ×1 | Sharp 再設定 |
| `SHARP_PIXEL_LIMIT` | integer 1000000〜1000000000 | `50000000` | 欄なし | Sharp 再設定 |
| `WEBP_EFFORT` | integer 0〜6 | `1` | ×1 |  |
| `WEBP_EFFORT_FAST` | integer 0〜6 | `0` | ×1 |  |
| `WEBP_PRESET` | string default, picture, photo, drawing, icon, text | `"default"` | あり |  |
| `WEBP_DETAILED_ENABLED` | boolean | `true` | あり |  |
| `RATE_LIMIT_ENABLED` | boolean | `true` | あり |  |
| `RATE_LIMIT_REQUESTS` | integer 1〜1000 | `50` | ×1 |  |
| `RATE_LIMIT_WINDOW_MS` | integer 1000〜300000 | `60000` | ×1000 |  |
| `EMERGENCY_DISABLE_RATE_LIMIT` | boolean | `false` | あり |  |
| `RESTART_ENABLED` | boolean | `false` | 欄なし | 再起動 |
| `RESTART_TIME` | string `([01]?[0-9]\|2[0-3]):[0-5][0-9]` 5文字にゼロ埋め | `"12:10"` | 欄なし | 再起動 |
| `PRELOAD_ENABLED` | boolean | `true` | あり |  |
| `PRELOAD_MAX_FILES` | integer 1〜9007199254740991 | `8` | ×1 |  |
| `PRELOAD_CONCURRENCY` | integer 1〜9007199254740991 | `5` | ×1 |  |
| `MEMORY_CACHE_MAX_SIZE_MB` | integer 1〜9007199254740991 | `512` | ×1 |  |

## ファイルまたは起動環境で指定するキー（18件）

| キー | 型と制約 | 定義上の既定 | 画面の入力欄・倍率 | 特別処理 |
|---|---|---|---|---|
| `MAGICK_PATH` | string 前後空白除去 `.*\S.*` | `"magick"` | 欄なし |  |
| `WEBP_REDUCTION_EFFORT` | integer 0〜6 | `0` | 欄なし |  |
| `RATE_LIMIT_QUEUE_SIZE` | integer 10〜1000 | `100` | 欄なし |  |
| `STACK_MAX_SIZE` | integer 50〜500 | `250` | 欄なし |  |
| `STACK_PROCESSING_DELAY_MS` | integer 1〜100 | `3` | 欄なし |  |
| `SSL_CERT_PATH` | string 前後空白除去 | `""` | 欄なし | 再起動 |
| `SSL_KEY_PATH` | string 前後空白除去 | `""` | 欄なし | 再起動 |
| `WEBDAV_WRITE_ENABLED` | boolean | `false` | 欄なし | 再起動 |
| `SETTINGS_LAN_SUBNET` | string 前後空白除去 個別検証あり | `""` | 欄なし | 再起動 |
| `MAX_ACTIVE_REQUESTS` | integer 0〜9007199254740991 | — | 欄なし |  |
| `REQUEST_TIMEOUT_MS` | integer 0〜9007199254740991 | — | 欄なし |  |
| `DROP_REQUESTS_WHEN_OVERLOADED` | boolean | — | 欄なし |  |
| `AGGRESSIVE_DROP_ENABLED` | boolean | — | 欄なし |  |
| `AGGRESSIVE_DROP_THRESHOLD` | number 0〜1 | — | 欄なし |  |
| `AGGRESSIVE_DROP_WINDOW_MS` | integer 0〜9007199254740991 | — | 欄なし |  |
| `EMERGENCY_RESET_ENABLED` | boolean | — | 欄なし |  |
| `EMERGENCY_RESET_THRESHOLD` | number 0〜1 | — | 欄なし |  |
| `EMERGENCY_RESET_WINDOW_MS` | integer 0〜9007199254740991 | — | 欄なし |  |
