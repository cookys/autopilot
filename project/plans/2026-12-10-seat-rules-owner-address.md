# [fix] 三層席位規則取不到席位位址時改用 fleet ownerAddress

Fleet-Task: 01M9DXE3YYNRQH17EPPPARR4XQ

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: seat-rules-owner-address, repo: autopilot, paths: [platforms/codex/plugin/scripts/lib/seat-rule-layers.js, scripts/lib/seat-rule-layers.js, scripts/tests/seat-rule-layers.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/b2/dxe3yy.rv）。
