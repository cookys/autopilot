# 本機引擎派工走閘道 lane（占位 token），429 分額度用完與引擎沒起來

Fleet-Task: 01M9JG9NEPHMADSWE3SNZDRG43

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JGH3AJTF6TW3VPVYWRJVNK。

## Scope（M6）
```yaml
scope:
  - { id: local-lane-auth, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/dispatch-hetero-local-lane-auth.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, platforms/codex/plugin/scripts/lib/local-unavailable-reason.js, scripts/dispatch-hetero.sh, scripts/lib/cn-model-dispatch-gate.js, scripts/lib/local-unavailable-reason.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/lane/g3.rv）。
