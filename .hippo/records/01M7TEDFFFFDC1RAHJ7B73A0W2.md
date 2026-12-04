---
id: 01M7TEDFFFFDC1RAHJ7B73A0W2
kind: issue
created: 2026-11-19T17:42:05.039Z
---
- **Since**: 2026-11-20
- **Report**: n/a
- **Reply**: 2026-11-30 n/a (self-reported; fixed by aabd1e175, pinned by impl-defaults.test.sh case 1)
- **Problem**: grok 不帶 --model 時預設成 carbon-low，會被 cn／昂貴席位閘擋下。
- **Impact**: 未帶 --model 的 grok 派發因預設 carbon-low 而直接被拒，無法順利執行。
- **Trigger**: 下次修改 grok 預設 --model 或 carbon-low 席位閘規則時處理
- **Source**: PEER-REPORTED autopilot 2026-11-20
- **Pointer**: none
