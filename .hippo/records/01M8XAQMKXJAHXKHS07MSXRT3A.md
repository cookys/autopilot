---
id: 01M8XAQMKXJAHXKHS07MSXRT3A
kind: issue
created: 2026-12-03T06:51:08.797Z
---
- **Since**: 2026-12-03
- **Problem**: P1。Plan 指的 repo 與 AUTOPILOT_PLAN_REPO 不同時回 fail_open rc=0。
- **Impact**: 新機制未驗收據即可併入
- **Trigger**: 下次改 new-mechanism-gate 時
- **Source**: 01M8X2FTP0ARGRMMPN3VBSEF4J
- **Pointer**: none
- **Context**: 修法：plan repo 依 trailer 的 <repo>: 前綴解析。反向樣本：--mech-gate --plan-repo-root /srv/git/pm-fleet.git，Plan 指 autopilot sha 128ecbd18
