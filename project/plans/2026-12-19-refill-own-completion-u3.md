# 補位第 4 步第 3 單位：completion repair（預留原子建檔、indeterminate 不合併、superseded 舊 tip 不合併）

Fleet-Task: 01MA2Y7WBDEQ6G8JGTHKF5FKVP

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: refill-own-completion-u3, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/completion-repair.js, platforms/codex/plugin/scripts/gate-verify.js, platforms/codex/plugin/scripts/land-branch.js, platforms/codex/plugin/scripts/lib/completion-queue.js, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/ticket-run.sh, scripts/completion-repair.js, scripts/gate-verify.js, scripts/land-branch.js, scripts/lib/completion-queue.js, scripts/lib/config-keys.json, scripts/ticket-run-completion-gates.test.js, scripts/ticket-run.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（rf4u3f.review.out）。
