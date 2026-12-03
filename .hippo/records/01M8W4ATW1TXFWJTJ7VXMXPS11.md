---
id: 01M8W4ATW1TXFWJTJ7VXMXPS11
kind: issue
created: 2026-12-02T19:40:03.329Z
---
- **Since**: 2026-12-02
- **Problem**: 工作線操作工具的併入指令仍呼叫一支已不存在的預設腳本，另一支新腳本早已取代它。
- **Impact**: 走預設 land 會因腳本不存在而失敗。
- **Trigger**: 下次編輯 lane-ops.sh 時。
- **Source**: BL-0507 收尾 2026-12-03
- **Pointer**: none
- **Context**: scripts/lane-ops.sh 的 land 預設跑 $SCRATCH/par/land.sh（不存在）；取代者是 scripts/land-branch.js。
