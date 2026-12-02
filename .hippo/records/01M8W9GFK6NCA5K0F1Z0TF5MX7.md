---
id: 01M8W9GFK6NCA5K0F1Z0TF5MX7
kind: issue
created: 2026-12-02T21:10:31.270Z
---
- **Since**: 2026-12-02
- **Problem**: Minor：hooks/_shared/long-call.js 只擋明寫 timeout 大於 60000 的 Bash；省略 timeout 的長測試指令仍可讓基礎席前景卡到預設逾時。
- **Impact**: 基礎席可能整段回合被一條長測試指令卡住，守門不會提示。
- **Trigger**: ready
- **Source**: Minor，t3 backreview 2026-12-03
- **Pointer**: none
- **Context**: 建議只擋「省略 timeout 且看起來是測試或檢查」的指令（判斷可沿用 bash-test-timeout-guard 的偵測）。來源 .autopilot/backreview/2026-12-03/t3.disposition.md。
