# [feat] CN 守門核對端點模型名

Fleet-Task: 01M9F7ZK2NFRHWGE92CWN27N77

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: cn-gate-models-check, repo: autopilot, paths: [platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, scripts/cn-model-dispatch-gate.test.js, scripts/lib/cn-model-dispatch-gate.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/f7zk.rv）。
