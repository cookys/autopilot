# 失敗列去重檔改名，派工標記迴圈跳過 stage-event 的檔（e1f0a87aff 回歸）

Fleet-Task: 01M9JF50W3QDSR0S8R7F1K98EV

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JJJS5BJC427J9RDF31D76K。

## Scope（M6）
```yaml
scope:
  - { id: fail-keys-store, repo: autopilot, paths: [hooks/tests/dispatch-hetero-part2.test.sh, hooks/tests/task-fail-lines.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/stage-event.js, scripts/dispatch-hetero.sh, scripts/lib/stage-event.js] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/failkeys/g.rv）。
