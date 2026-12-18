# dispatch 正式入口第 1 期：審 A 合 B、Scope 繞過、一般單 [land] 收據三漏洞

Fleet-Task: 01MA4CK8DK2PTVWADQ2H1QCV9A

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: fe1-entry-gaps, repo: autopilot, paths: [hooks/tests/land-branch.test.sh, hooks/tests/lib/ticket-run-prelude.sh, hooks/tests/m6-autoplan.test.sh, hooks/tests/stage-events-from-scripts.test.sh, hooks/tests/ticket-run-review-retry.test.sh, hooks/tests/ticket-run-routing.test.sh, hooks/tests/tip-verify-timeout-class.test.sh, platforms/codex/plugin/scripts/land-branch.js, platforms/codex/plugin/scripts/ticket-run.sh, scripts/land-branch.js, scripts/land-branch.test.js, scripts/tests/resident-writeback.test.sh, scripts/ticket-run.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（fe1-review.out）。
