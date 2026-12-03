---
id: 01M8QCY74JC0WABFX7EDCPH52E
kind: issue
created: 2026-11-30T23:34:14.930Z
---
- **Since**: 2026-11-30
- **Problem**: 要用 mechanical-reroute-report.js 與 ticket-usage.jsonl 出 model×role 結論給 PM；預設維持 warn。開工條件：七日帳於 2026-12-02 滿期。
- **Impact**: 不出結論則機械單重派規則沒有依據，只能維持 warn、無法升級。
- **Trigger**: 2026-12-02 七日帳 ticket-usage.jsonl 滿七天後跑 mechanical-reroute-report.js
- **Source**: fleet task 01M88X4V7XCCS7XX1YA4GX59X8
- **Pointer**: none
- **Context**: 2026-12-03 查證：資料源沒壞（沙箱探針寫一列、報告讀到 total=1）；本機 total=0 因無 PM 或 lead 席。ticket-usage 2397 列中 2113 列 role 空白，出不了 model×role 結論。下一步：取 PM 或 lead 主機的七日報告，仍為 0 就刪這道重派檢查。
