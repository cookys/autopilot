# residue：兩層 --no-ff 合併算已合併；原地 reset 的 HEAD reflog 不算活動

Fleet-Task: 01M9J96TG5EVHEPKF6V20K6BV5

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JACD62XRPWJR1TM6PM9QNN。

## Scope（M6）
```yaml
scope:
  - { id: residue-two-level, repo: autopilot, paths: [hooks/tests/residue-recent-activity.test.sh, platforms/codex/plugin/scripts/repo-residue-sweep.js, scripts/repo-residue-sweep.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/closeout-fix/rmsr-g5.rv）。
