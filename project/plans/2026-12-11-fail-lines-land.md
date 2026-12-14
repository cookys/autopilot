# land-branch 非成功結束寫失敗列（第一期）

Fleet-Task: 01M9JF50W3QDSR0S8R7F1K98EV

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JF50W3QDSR0S8R7F1K98EV。

## Scope（M6）
```yaml
scope:
  - { id: fail-lines-land, repo: autopilot, paths: [hooks/tests/land-branch.test.sh, platforms/codex/plugin/scripts/land-branch.js, scripts/land-branch.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/lifecycle1/land2.rv）。
