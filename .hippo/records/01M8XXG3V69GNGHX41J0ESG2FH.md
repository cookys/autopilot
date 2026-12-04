---
id: 01M8XXG3V69GNGHX41J0ESG2FH
kind: issue
created: 2026-12-03T12:19:05.190Z
---
- **Since**: 2026-12-03
- **Problem**: 約 488 個檔案的個資無法由 個資佔位化腳本 自動佔位化（屬 shell／可執行或非歷史紀錄類），需人工處理。
- **Impact**: leak-guard 在這批檔案上仍有命中，公開匯出前要清完。
- **Trigger**: 公開匯出前
- **Source**: PM 01M8XMAPBH。做法：依檔案分批，用 grok foreman 平行處理，每批各自審查。
- **Pointer**: none
