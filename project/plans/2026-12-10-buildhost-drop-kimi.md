# [fix] 建置主機去掉 kimi

Fleet-Task: 01M9ER5TETG3R0VNB13BFCKD5Q

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: buildhost-drop-kimi, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, scripts/lib/config-keys.json, scripts/lib/engine-exclude.js, scripts/resolve-dispatch-engine-exclude.test.js, scripts/resolve-dispatch.sh] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/par6/er5t.rv）。
