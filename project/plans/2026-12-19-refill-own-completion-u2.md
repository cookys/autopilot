# 補位第 4 步第 2 單位：completion 持久佇列與死後接手

Fleet-Task: 01MA2Y7WBDEQ6G8JGTHKF5FKVP

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: refill-own-completion-u2, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/lib/completion-queue.js, platforms/codex/plugin/scripts/refill-claim.sh, platforms/codex/plugin/scripts/refill-sweep.sh, platforms/codex/plugin/scripts/ticket-run.sh, scripts/lib/completion-queue.js, scripts/refill-claim.sh, scripts/refill-sweep.sh, scripts/ticket-run-completion-recovery.test.js, scripts/ticket-run.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rf4u2d-review.out）。
