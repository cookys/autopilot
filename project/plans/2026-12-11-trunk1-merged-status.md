# [feat] 已合併與整合目標抽成 scripts/lib/merged-status.js，各處改用

Fleet-Task: 01M9GB2AN9A20M8P01Z64NRXK9

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JXBZATSK3B6A7MS8Z1YFCP。

## Scope（M6）
```yaml
scope:
  - { id: trunk1-merged-status, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/merge-task-status-lib.js, platforms/codex/plugin/hooks/_shared/secret-patterns.js, platforms/codex/plugin/scripts/ar-friction.js, platforms/codex/plugin/scripts/check-unmerged-ship.js, platforms/codex/plugin/scripts/compaction-cost.js, platforms/codex/plugin/scripts/dispatch-closeout-table.js, platforms/codex/plugin/scripts/dispatch-gate-stats.js, platforms/codex/plugin/scripts/finish-hygiene-check.sh, platforms/codex/plugin/scripts/lib/merged-status.js, platforms/codex/plugin/scripts/reap-retained-hetero-worktrees.sh, platforms/codex/plugin/scripts/reap-scratch-checkouts.js, platforms/codex/plugin/scripts/red-test-receipt.js, platforms/codex/plugin/scripts/repo-residue-sweep.js, platforms/codex/plugin/scripts/task-attempts.js, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/skills/finish-flow/SKILL.md, scripts/check-unmerged-ship.js, scripts/finish-hygiene-check.sh, scripts/lib/merged-status.js, scripts/lib/merged-status.test.js, scripts/reap-retained-hetero-worktrees.sh, scripts/reap-scratch-checkouts.js, scripts/repo-residue-sweep.js, skills/finish-flow/SKILL.md] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/trunk1/A5.rv）。
