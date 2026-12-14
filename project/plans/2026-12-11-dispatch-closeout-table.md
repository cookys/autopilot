# dispatch-closeout-table：派工收尾唯讀表（入口、結局、worktree 殘留）

Fleet-Task: 01M9J9DD2JRV2SR6NNF9FNSJ6N

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9J9KS47RAD4G82BK8BR590B。

## Scope（M6）
```yaml
scope:
  - { id: dispatch-closeout-table, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, scripts/dispatch-closeout-table.js, scripts/dispatch-closeout-table.test.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/closeout-fix/ct-g3.rv）。
