# 測試 worktree parent 沙箱化並守門（PM 01MA6AEK8Z：測試專用守門，正式席位不作用；真實事故 01MA1SX5R3（測試留下 3547 個孤兒目錄））

Fleet-Task: 01MA664KZZBNRKBAQGBY2ZADAX

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA6AEVMTQE5WP2SY651ZRSJ1。

## Scope（M6）
```yaml
scope:
  - { id: test-wt-sandbox-guard, repo: autopilot, paths: [hooks/tests/lib.sh, hooks/tests/resolve-repo-placement.test.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/resolve-repo-placement.js, scripts/lib/config-keys.json, scripts/resolve-repo-placement.js] }
```

## Review log
- 審查：grok SHIP-AS-IS（review.json）。
