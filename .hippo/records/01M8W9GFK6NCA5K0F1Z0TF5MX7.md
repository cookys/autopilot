---
id: 01M8W9GFK6NCA5K0F1Z0TF5MX7
kind: issue
created: 2026-12-02T21:10:31.270Z
---
- **Since**: 2026-12-02
- **Problem**: Minor：長呼叫守門只擋明寫很長逾時的指令；省略逾時的長測試指令仍可讓基礎席前景卡到預設逾時。
- **Impact**: 基礎席可能整段回合被一條長測試指令卡住，守門不會提示。
- **Trigger**: ready
- **Source**: Minor，t3 backreview 2026-12-03
- **Pointer**: none
- **Context**: 只擋省略 timeout 的測試／檢查指令（沿用 bash-test-timeout-guard 偵測）。程式 hooks/_shared/long-call.js（門檻 60000）。來源 .autopilot/backreview/2026-12-03/t3.disposition.md。
