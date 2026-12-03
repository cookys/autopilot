---
id: 01M8XDCQ5XG8SAHTRJAFTZJY9M
kind: issue
created: 2026-12-03T07:37:36.701Z
---
- **Since**: 2026-12-03
- **Problem**: viewer 與 roundtable 的 run-tests.sh 用 mods/live/*.test.ts 清掉複製進來的 live 套件，只比對第一層；mods/live/pages/ 與 mods/live/wide/ 底下的 *.test.ts 沒刪到，會跟著一起跑。
- **Impact**: 兩支腳本混跑 live 套件：耗時變長、通過數失真，live 的紅燈會被算成 viewer 或 roundtable 的紅燈。
- **Trigger**: ready
- **Source**: autopilot lane 2026-12-03
- **Pointer**: none
- **Context**: 修法方向：改成遞迴刪除複製目錄裡的測試檔，並加一支子目錄測試檔的負向對照。live 自己的 run-tests.sh 刪 viewer 套件的寫法一併檢查。
