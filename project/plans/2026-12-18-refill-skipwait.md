# refill-sweep 跳過等待中的單，突變測試副本放真腳本同目錄

Fleet-Task: 01MA3NH4YPFTAHZJJ40EMV91EA

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: refill-skipwait, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/refill-sweep-start.test.sh, platforms/codex/plugin/scripts/lane-pipe/queue-owner.sh, platforms/codex/plugin/scripts/lane-pipe/test/owner.sh, platforms/codex/plugin/scripts/lib/dispatch-skip.js, platforms/codex/plugin/scripts/refill-sweep.sh, scripts/lane-pipe/queue-owner.sh, scripts/lane-pipe/test/owner.sh, scripts/lib/dispatch-skip.js, scripts/lib/dispatch-skip.test.js, scripts/refill-sweep.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（swb-review.out）。
