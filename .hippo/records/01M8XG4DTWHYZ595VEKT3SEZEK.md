---
id: 01M8XG4DTWHYZ595VEKT3SEZEK
kind: issue
created: 2026-12-03T08:25:30.716Z
---
- **Since**: 2026-12-03
- **Problem**: 並行 SubagentStop 時，較舊的缺額計算可蓋掉較新的無缺額結果。修法草稿在分支 origin/fix/substop-race（未併、未審）。PM 01M8XAS9GF 接受先上。
- **Impact**: 父席可能多開一條子代理
- **Trigger**: 下次改 subagent-refill.js 時
- **Source**: 01M8X2FTP0ARGRMMPN3VBSEF4J
- **Pointer**: none
