# sandbox-outbox P2 broker 限定寫入

Fleet-Task: 01MA7EBAFSQSQH32QBSQSS1MKT

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA7EBAFSQSQH32QBSQSS1MKT。

## Scope（M6）
```yaml
scope:
  - { id: sbxoutbox-p2, repo: autopilot, paths: [docs/scripts-inventory.md, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/fleet-readonly-broker.js, platforms/codex/plugin/scripts/lib/fleet-readonly-shim.js, scripts/dispatch-hetero.sh, scripts/lib/config-keys.json, scripts/lib/fleet-readonly-broker.js, scripts/lib/fleet-readonly-shim.js, scripts/tests/fleet-readonly-limited-write.test.js] }
```

## Review log
- 審查：grok SHIP-AS-IS g1 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-p2r1b/review.json）。
