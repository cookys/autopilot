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

## 流程

1. 填 `SHOWCASE.json`；指令與欄位見 [references/publish.md](references/publish.md)。
2. 照 [references/page-layout.md](references/page-layout.md) 排頁面（大螢幕優先、第一屏先講結果）。
3. 用 portal 的發布指令送出。
4. 拿固定網址回報到單上。

同一件事之後更新同一頁（同一網址），不另開新頁。
