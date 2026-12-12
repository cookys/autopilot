# dispatch-hetero 失敗出口寫失敗列（生命週期第一期）

Fleet-Task: 01M9JF50W3QDSR0S8R7F1K98EV

## 做法
grok 或本機引擎實作，tip 測試通過；PM 裁定 01M9JGH3AJTF6TW3VPVYWRJVNK。

## Scope（M6）
```yaml
scope:
  - { id: fail-lines-dispatch, repo: autopilot, paths: [hooks/tests/dispatch-hetero-fail-line.test.sh, hooks/tests/dispatch-hetero-stderr-fd.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：neon SHIP-AS-IS（/fast/seats-twgame/tmp/lifecycle1/disp3.rv）。
