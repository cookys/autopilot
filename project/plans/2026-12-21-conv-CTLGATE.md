# ctl 不跑閘門：tip 驗證交建置主機 hetero_ctl_gate 執行

Fleet-Task: 01MAA3KK6QPWZ14SGD5QD0444G

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MAA0JY869ENRN20DW1QXPTKH。

## Scope（M6）
```yaml
scope:
  - { id: conv-CTLGATE, repo: autopilot, paths: [docs/scripts-inventory.md, hooks/tests/dispatch-hetero-ctl-no-local-gate.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/offload-intake.js, scripts/CLAUDE.md, scripts/dispatch-hetero.sh, scripts/offload-intake.js, scripts/offload-intake.test.sh] }
```

## Review log
- 審查：grok g3 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-cg-rv/review.json）。
