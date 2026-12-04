---
id: 01M8WRDSKBV3MRV985DKKZ7M56
kind: issue
created: 2026-12-03T01:31:11.851Z
---
- **Since**: 2026-12-03
- **Report**: 01M8WRDHAYF3GN09KK8VB22KSK
- **Reply**: none
- **Problem**: tip 多出一個印不出紅例名的崩潰，且 rc 與已列紅例同基準時仍放行。PM 裁定要改成 fail-closed，排下一批。
- **Impact**: 新的崩潰可能被當成基準既有紅而放行
- **Trigger**: fix/dispatch-hetero-iface 併入後下一批
- **Source**: PM 01M8WRDHAY
- **Pointer**: none
- **Context**: 62822c1a 併入後殘留：清單外崩潰（例 FATAL: database crashed）仍放行。PM 01M8X8SDYA 接受併入，本列保留開著。
