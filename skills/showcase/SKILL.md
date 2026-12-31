---
name: showcase
description: >
  把進度表與要給操作員看的成果發到全機隊統一的「成果書架」，用固定網址回報；取代 Claude Code 的 artifact，不自開網頁服務。
  Use when: 要給操作員看成果、進度表、展示頁；想開 server 或用 artifact 時。
  Not for: 一行就能講完的結果（直接回覆）；內部證據與 log（記在單上）。
---


# showcase — 成果書架

全機隊「給操作員看」的統一地方：進度表、交付成果展示、發布頁。任何席位（Claude、Codex、agy）都用同一個書架。

## 一條規則

要給操作員看的頁面一律走成果書架：不自己開服務、不用 artifact、不給操作員本機路徑。

## 什麼時候發／什麼時候不用發

- **發**：多步驟的成果、進度表、需要操作員看頁面或做決定的事。
- **不用發**：一行就能講完的結果——直接回覆，不發頁。

## SHOWCASE.json 的 `log`

`log` 是必填的純字串陣列（3 到 5 條），卡片說明取第一條字串；寫給外行看的白話，不寫術語、單號或提交碼。`images` 也是純字串陣列（資料夾相對路徑，最多 4 個）——`log`、`images` 一律純字串陣列，不要寫成物件。欄位細節見 [references/publish.md](references/publish.md)。

交件文字裡單獨一行的「給操作員看：<一句白話>」就是 `log` 的第一條，`images` 第一張當封面；沒有該行就照舊發、不擋交件，不拿標題硬湊。交件（task_result done）帶這一行時會自動更新本席的書架頁；本席已有頁但沒有副本時不會動它，手動發一次就會留副本。

## 流程

1. 只有自製頁（試玩、3D、報表）才由席位自己放進 repo 的 `showcase/` 資料夾，照 [references/page-layout.md](references/page-layout.md) 排頁面（大螢幕優先、第一屏先講結果）；指令與欄位見 [references/publish.md](references/publish.md)。
2. 進度由單子自動產生、席位不手寫進度；只發完成結果、最多三項——未完成的步驟不列進成果頁。
3. 用內嵌發布器發出（見下）。
4. 拿固定網址回報到單上。

同一件事之後更新同一頁（同一網址），不另開新頁。合併動到 `showcase/` 時，land-branch 會自動重發同一網址，席位不用再手動發。

## 發布入口

```
bin/showcase-publish <資料夾>
```

- 發布器已隨外掛內嵌（`bin/portal-standalone/`）；入口 `bin/showcase-publish <含 SHOWCASE.json 的資料夾>`，等同 `./bin/portal showcase <資料夾> --json`。
- 需求：Python 3.11+、`fleet` 在 PATH、`gitleaks` v8.21.2。設定只用環境變數 `PORTAL_URL` / `PORTAL_INTAKE_ADDRESS` 或 `client.toml`（`$XDG_CONFIG_HOME/portal/client.toml`）；文件與原始碼一律不放實際網址／收件地址值。
- 成功回 `ok` + 固定網址 `/open/<32 碼 hex>`，同一席重發網址不變；合併動到 `showcase/` 由 land-branch 自動重發。
- 機密掃描跑不起來時拒絕送出，不要加 `--force`；失敗就在單上回報錯誤原文，不另開網頁服務代替。
