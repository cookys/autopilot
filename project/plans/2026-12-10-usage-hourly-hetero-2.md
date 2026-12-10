# [feat] 每小時用量含 hetero 引擎

Fleet-Task: 01M9G8VWFXS9HMZE51VMNN6F2W

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: usage-hourly-hetero-2, repo: autopilot, paths: [docs/scripts-inventory.md, hooks/README.md, hooks/dispatch-model-guard.js, hooks/tests/dispatch-model-guard-claude-role-reroute.test.js, scripts/seat-usage-by-model.js, scripts/seat-usage-by-model.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/usage-2.rv）。
