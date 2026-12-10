# [feat] 本機忙時退回 minimax

Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: local-busy-minimax-fallback-2, repo: autopilot, paths: [hooks/tests/dispatch-hetero-local-busy-minimax.test.sh, hooks/tests/dispatch-hetero-shed.test.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/99nq-2.rv）。
