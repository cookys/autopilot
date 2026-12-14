# --runner local 依 model 選端點；傘形單拒絕訊息印開子單命令

Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9MR1TP8TQHQDN9EBSH6FK69。

## Scope（M6）
```yaml
scope:
  - { id: local-endpoint-by-model, repo: autopilot, paths: [hooks/tests/dispatch-hetero-part5.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（localep-rev-last.json）。
