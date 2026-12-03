---
id: 01M8XAPKBTF7X86AGQPCMXHPGR
kind: issue
created: 2026-12-03T06:50:34.746Z
---
- **Since**: 2026-12-03
- **Problem**: Plan 指的 repo 與 AUTOPILOT_PLAN_REPO 不同時回 fail_open rc=0。
- **Impact**: 新機制未驗收據即可併入
- **Trigger**: 下次改 new-mechanism-gate 時
- **Source**: 01M8X2FTP0ARGRMMPN3VBSEF4J
- **Pointer**: none
- **Context**: 反向樣本：check-phase-review-receipt.js --mech-gate --plan-repo-root /srv/git/pm-fleet.git，Plan 指 autopilot 的 sha 128ecbd18 (receipt 只含 plan_base_sha)
