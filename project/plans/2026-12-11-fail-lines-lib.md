# stage-event 失敗列（留言入口）與唯讀 task-attempts.js（第一期）

Fleet-Task: 01M9JF50W3QDSR0S8R7F1K98EV

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JF50W3QDSR0S8R7F1K98EV。

## Scope（M6）
```yaml
scope:
  - { id: fail-lines-lib, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/task-fail-lines.test.sh, platforms/codex/plugin/scripts/lib/stage-event.js, scripts/lib/stage-event.js, scripts/task-attempts.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/lifecycle1/lib3.rv）。
