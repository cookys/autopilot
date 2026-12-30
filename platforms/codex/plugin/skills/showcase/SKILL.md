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

## 進度：由程式從單子自動產生

進度段由程式從 fleet 單子自動產生（`fleet.line-progress`，fleet 步 1），頁面自動更新。席位不填進度 log、不手動去「發」進度：SHOWCASE.json 的 `log` 欄位是自動產生的，席位不寫（欄位定案待 fleet 步 1，定案後同步本技能）。

## 流程

1. 只有自製頁（試玩、3D、報表）才由席位自己放進 repo 的 `showcase/` 資料夾，照 [references/page-layout.md](references/page-layout.md) 排頁面（大螢幕優先、第一屏先講結果）；指令與欄位見 [references/publish.md](references/publish.md)。
2. 用內嵌發布器發出（見下）。
3. 拿固定網址回報到單上。

同一件事之後更新同一頁（同一網址），不另開新頁。合併動到 `showcase/` 時，land-branch 會自動重發同一網址，席位不用再手動發。

## 發布入口

```
bin/showcase-publish <資料夾>
```

- 從 autopilot 套件根執行（不是在 portal 的 repo 裡執行）。`PORTAL_URL`、`PORTAL_INTAKE_ADDRESS` 走環境變數或 `client.toml`。
- 發布器尚未安裝（待 portal-glm 獨立發布器附件）時失敗就在單上回報錯誤原文，不另開網頁服務代替。
