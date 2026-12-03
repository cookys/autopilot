---
id: 01M8X8W9JM052N78JFMS7JCFCQ
kind: issue
created: 2026-12-03T06:18:44.180Z
---
- **Since**: 2026-12-03
- **Report**: 01M8X8PCRHB6VDKMJ1V875DJBH
- **Reply**: none
- **Problem**: core.hooksPath=hooks/git 的 clone 只掛了 M6 一項；.githooks/pre-push 的 leak-guard、evidence-guard、layout-lint、backlog、inputs-landed、qc-gate 在該 clone 推送時不執行。
- **Impact**: 這些閘在推送時沒有擋任何東西
- **Trigger**: PM 裁定要啟用其餘 push 閘時
- **Source**: M6 閘缺口修復 01M8WJNC9HFJMKEZF4E6GED5CQ
- **Pointer**: none
