# worktree 生命週期：合併判定綁 tree、lock 不補建、cwd realpath、子模組 dirty、租約重讀失敗保留

Fleet-Task: 01MA1SX5R37CNEKBH2T86BMMTQ

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA1SX5R37CNEKBH2T86BMMTQ。

## Scope（M6）
```yaml
scope:
  - { id: wtlife-reap, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/repo-residue-auto.test.sh, hooks/tests/repo-residue-busy.test.sh, hooks/tests/worktree-removal-live-guard.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/dispatch-residue.js, platforms/codex/plugin/scripts/lib/worktree-removal-log.js, platforms/codex/plugin/scripts/reap-main-wt.sh, platforms/codex/plugin/scripts/reap-unmerged.sh, platforms/codex/plugin/scripts/repo-residue-sweep.js, scripts/dispatch-hetero.sh, scripts/lib/dispatch-residue.js, scripts/lib/dispatch-residue.test.js, scripts/lib/worktree-removal-log.js, scripts/reap-main-wt.sh, scripts/reap-unmerged.sh, scripts/repo-residue-sweep.js, scripts/repo-residue-sweep.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（wtl8-review.json）。
