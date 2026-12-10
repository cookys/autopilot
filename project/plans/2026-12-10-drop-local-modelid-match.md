# [fix] 本機模型不再用 model id 比對

Fleet-Task: 01M9FH07YQ8PXAW5PGQZXW3W79

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: drop-local-modelid-match, repo: autopilot, paths: [platforms/codex/plugin/scripts/lib/dispatch-command.js, platforms/codex/plugin/scripts/lib/launch-decision.js, scripts/lib/dispatch-command.js, scripts/lib/launch-decision.js, scripts/tests/qwen4-implementer-registration.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/fh07.rv）。
