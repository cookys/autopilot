# 已合併的 worktree 不套 24 小時保護（只認整合分支 first-parent --no-ff merge 的第二 parent）

Fleet-Task: 01M9J96TG5EVHEPKF6V20K6BV5

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JACD62XRPWJR1TM6PM9QNN。

## Scope（M6）
```yaml
scope:
  - { id: residue-merged-skip-recent, repo: autopilot, paths: [hooks/tests/residue-recent-activity.test.sh, platforms/codex/plugin/scripts/repo-residue-sweep.js, scripts/repo-residue-sweep.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/closeout-fix/rmsr-g4.rv）。
