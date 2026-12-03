---
id: 01M8XDF560EE0EYGEWPCJSJK76
kind: issue
created: 2026-12-03T07:38:56.576Z
---
- **Since**: 2026-12-03
- **Problem**: 多個派工共用同一個 clone 時，別席在派工期間合併，會讓該輪看到不屬於自己的變動而被標成 boundary_rejected。
- **Impact**: 正常的實作輪被誤判越界而作廢，要重派或人工覆核，浪費額度與時間。
- **Trigger**: ready
- **Source**: PM 01M8XDDZB0；autopilot lane 2026-12-03
- **Pointer**: none
- **Context**: 修法方向：派工不要共用同一個 clone，每次派工各用自己的 worktree 或 clone。
