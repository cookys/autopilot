---
id: 01M8XDCQ5XG8SAHTRJAFTZJY9M
kind: issue
created: 2026-12-03T07:37:36.701Z
---
- **Since**: 2026-12-03
- **Problem**: 檢視器與圓桌兩支模組的測試腳本，只清掉第一層的即時面板測試，子目錄裡的測試會跟著一起跑。
- **Impact**: 兩支腳本混跑 live 套件：耗時變長、通過數失真，live 的紅燈會被算成 viewer 或 roundtable 的紅燈。
- **Trigger**: ready
- **Source**: autopilot lane 2026-12-03
- **Pointer**: none
- **Context**: mods/viewer 與 mods/roundtable 的 run-tests.sh 只清 mods/live/*.test.ts，漏 pages/、wide/。改遞迴刪並加負向對照。
