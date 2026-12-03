---
id: 01M8XAT3R5HCERDBZ6SNHQQA96
kind: issue
created: 2026-12-03T06:52:29.829Z
---
- **Since**: 2026-12-03
- **Problem**: 並行 SubagentStop 時，較舊的缺額計算可蓋掉較新的無缺額結果。
- **Impact**: 父席可能多開一條子代理
- **Trigger**: 下次改 subagent-refill.js 時
- **Source**: 01M8X2FTP0ARGRMMPN3VBSEF4J
- **Pointer**: none
- **Context**: 修法：每 session 讀寫加鎖或 compare-and-swap，附反向測試。PM 01M8XAS9GF 接受先上
