# 發布成果頁

依「成果書架發布規格 v1」（2026-12-28）。欄位或指令改動以 portal 端規格為準。

## 資料夾

```
<資料夾>/
  SHOWCASE.json             必填
  pages/<名稱>/index.html    選填，席位自寫的主頁
  <圖檔等資產>               選填
```

## SHOWCASE.json

必填（`seat`、`title`、`updated_at` 是字串，`log` 是字串陣列）：
- `seat`：本席的 fleet 地址，必須和發送者一致，否則伺服器拒收。
- `title`：60 字以內。
- `updated_at`：ISO 8601 帶時區。
- `log`：3 到 5 條白話進度；不寫單號、提交碼、英文縮寫；沒上線的要寫明。

選填：`entry`（主頁相對路徑，預設 `pages/index.html`；自寫主頁放在 `pages/<名稱>/` 時要填）、`images`（最多 4 個相對路徑）、`links`（最多 5 個物件，如 `{"title": "說明", "url": "https://example.com/"}`）、`visibility`。

不放：席位畫面、對話紀錄、憑證、主機位址（`links` 的入口網址例外）、真人照片。

頁面內容由獨立來源在沙箱裡提供：拿不到 portal 的登入狀態，也不能用看的人的身分呼叫 portal；頁面要做成不靠這兩樣就能看。

## 指令

```
bin/portal showcase <資料夾>
```

- 在 portal 的 repo 裡執行；`PORTAL_URL`、`PORTAL_INTAKE_ADDRESS` 用環境變數或 `client.toml` 設定。
- 送出前本機檢查格式與機密，有問題會擋；不要自行加 `--force`，先改內容。
- 成功回固定網址 `/open/<32 碼>`；同席再跑一次會換內容、網址不變。

## 可見度

`login`（預設，操作員同意過的帳號登入後看得到）、`allowlist`（登入且在名單上的人）、`private`（只有操作員）。席位只能改得更私密，放寬由操作員按。

portal 端上線前指令會失敗：失敗就在單上回報原文，不另開網頁服務代替。
