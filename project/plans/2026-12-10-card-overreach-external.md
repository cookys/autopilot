# [fix] 開卡工具：scope external 或對外、到場、錢、身分類別不受 tier 0/1 拒絕

Fleet-Task: 01M9H0H346BCPAJJWD59S5XJEH

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: card-overreach-external, repo: autopilot, paths: [hooks/tests/fixtures/open-decision-overreach/cards.json, hooks/tests/open-decision-overreach.test.sh, platforms/codex/plugin/scripts/lib/card-overreach.js, scripts/card-overreach-external.test.js, scripts/lib/card-overreach.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/h0h3/h0h3.rv）。
