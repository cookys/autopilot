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

必填（`seat`、`title`、`updated_at` 是字串）：
- `seat`：本席的 fleet 地址，必須和發送者一致，否則伺服器拒收。
- `title`：60 字以內。
- `updated_at`：ISO 8601 帶時區。
- `log`：必填，純字串陣列，3 到 5 條；卡片說明取第一條字串，寫給外行看的白話。

選填：`entry`（主頁相對路徑，預設 `pages/index.html`；自寫主頁放在 `pages/<名稱>/` 時要填）、`images`（選填，純字串陣列，元素是資料夾相對路徑，最多 4 個）、`links`（選填，物件陣列，最多 5 個，如 `{"title": "說明", "url": "https://example.com/"}`）、`visibility`。

唯一格式：`log`、`images` 一律純字串陣列，不要寫成物件；`links` 是唯一允許物件的欄位。

交件文字裡單獨一行的「給操作員看：<一句白話>」就是 `log` 的第一條，`images` 第一張當封面；沒有該行就照舊發、不擋交件，不拿標題硬湊。交件（task_result done）帶這一行時會自動更新本席的書架頁；本席已有頁但沒有副本時不會動它，手動發一次就會留副本。

範例：

```json
{
  "seat": "席位 fleet 地址",
  "title": "成果標題",
  "updated_at": "2026-12-30T00:00:00+08:00",
  "log": ["第一條白話說明，會顯示在卡片上", "第二條白話說明", "第三條白話說明"],
  "images": ["shot.png"],
  "links": [{"title": "說明", "url": "https://example.com/"}]
}
```

不放：席位畫面、對話紀錄、憑證、主機位址（`links` 的入口網址例外）、真人照片。

頁面內容由獨立來源在沙箱裡提供：拿不到 portal 的登入狀態，也不能用看的人的身分呼叫 portal；頁面要做成不靠這兩樣就能看。

## 指令

```
bin/showcase-publish <資料夾>
```

- 發布器已隨外掛內嵌（`bin/portal-standalone/`）；入口 `bin/showcase-publish <含 SHOWCASE.json 的資料夾>`，等同 `./bin/portal showcase <資料夾> --json`。需求：Python 3.11+、`fleet` 在 PATH、`gitleaks` v8.21.2；設定只用環境變數 `PORTAL_URL` / `PORTAL_INTAKE_ADDRESS` 或 `client.toml`（`$XDG_CONFIG_HOME/portal/client.toml`），文件與原始碼不放實際網址／收件地址值。
- 送出前本機檢查格式與機密，有問題會擋；機密掃描跑不起來時拒絕送出，不要自行加 `--force`，先改內容。
- 成功回 `ok` + 固定網址 `/open/<32 碼 hex>`；同一席重發網址不變。
- 合併動到 repo 頂層 `showcase/` 時，land-branch 會自動重發同一網址。
## 可見度

`login`（預設，操作員同意過的帳號登入後看得到）、`allowlist`（登入且在名單上的人）、`private`（只有操作員）。席位只能改得更私密，放寬由操作員按。

- 失敗就在單上回報錯誤原文，不另開網頁服務代替。
