---
id: 01M8W4ATW1TXFWJTJ7VXMXPS11
kind: issue
created: 2026-12-02T19:40:03.329Z
---
- **Since**: 2026-12-02
- **Problem**: scripts/lane-ops.sh 的 land 會跑預設腳本（$SCRATCH/par/land.sh），該檔不存在；scripts/land-branch.js 已取代它。
- **Impact**: 走預設 land 會因腳本不存在而失敗。
- **Trigger**: 下次編輯 lane-ops.sh 時。
- **Source**: BL-0507 收尾 2026-12-03
- **Pointer**: none
