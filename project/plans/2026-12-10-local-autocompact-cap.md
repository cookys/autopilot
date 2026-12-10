# [feat] 本機引擎 autocompact 門檻跟著端點上下文帽

Fleet-Task: 01M9DY0JMXPBRQS962PC166STQ

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: local-autocompact-cap, repo: autopilot, paths: [platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/local-autocompact.js, platforms/codex/plugin/scripts/lib/local-sandbox-endpoints.json, scripts/dispatch-hetero.sh, scripts/lib/local-autocompact.js, scripts/lib/local-autocompact.test.js, scripts/lib/local-sandbox-endpoints.json] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/b2/dy0jmx.rv）。
