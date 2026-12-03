---
id: 01M8XDCTKHP3YSGVJ4400DHAHB
kind: issue
created: 2026-12-03T07:37:40.209Z
---
- **Since**: 2026-12-03
- **Problem**: 未設 AUTOPILOT_MODS_REAL_CLAUDE 且 PATH 找不到 claude 時，mods/lib/real-claude-env.sh 直接讓 timeout 回 127，沒有說明缺的是 claude。
- **Impact**: 看不出是環境缺 claude 還是 timeout 或包裝壞掉，要人工追查。
- **Trigger**: ready
- **Source**: autopilot lane 2026-12-03
- **Pointer**: none
- **Context**: 與 BL-0458（viewer 與 roundtable 收尾回 127）相關，這很可能是其成因，尚未證實；建議併在一起處理。修法方向：執行前檢查 claude 是否可用，不可用時印出原因。
