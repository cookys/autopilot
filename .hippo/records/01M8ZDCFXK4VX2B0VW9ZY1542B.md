---
id: 01M8ZDCFXK4VX2B0VW9ZY1542B
kind: issue
created: 2026-12-04T02:15:58.131Z
---
- **Since**: 2026-12-04
- **Report**: 01M8ZD1S5B4XZGB5RETMFTND5M
- **Reply**: none
- **Problem**: exam-repo-v1 標記只驗雜湊；蓄意把私有倉做成單一提交並寫入標記，verify-exam 會放行。
- **Impact**: 只有蓄意繞過才會發生，一般誤送私有倉仍被擋；殘留風險已裁為 note。
- **Trigger**: 下次修改 qualification-cn-precheck.js 的 verify-exam，或 CN 引擎考試資料外洩時
- **Source**: M4 第二輪審查 codex gpt-6.1-sol（單 01M8YJDK11Q7MBKZXEA8XFJ334）
- **Pointer**: none
- **Context**: 出處：M4 daeca7c9d。建議標記綁到倉庫首提交與來源名單。
