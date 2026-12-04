---
id: 01M91D52H4K2TTGCK0GC7XHVS4
kind: issue
created: 2026-12-04T20:50:23.908Z
---
- **Since**: 2026-12-04
- **Problem**: hooks/hookq.test.js:137 斷言 postCmds.length 為 5，實際 6（develop 與分支皆紅）。修法方向：核對 hooks/hooks.json 通配 PostToolUse 多出的命令，有意新增就改預期為 6 並更新註解，否則移除該命令。
- **Impact**: hookq 套件固定有 1 支紅，合併判紅時混淆新增紅與既有紅，掩蓋此套件之後的真回歸。
- **Trigger**: 下次改 hooks.json PostToolUse 或 hookq 測試時處理
- **Source**: fix/t9-rest 合併 89c956458 時發現，分支與 base 同紅，非該分支造成
- **Pointer**: none
