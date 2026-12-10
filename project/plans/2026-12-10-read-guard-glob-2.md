# [fix] read-guard 不再把 /fast 下的 glob 當設定目錄

Fleet-Task: 01M9GSG06282ENMKXFF8QJY9C3

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: read-guard-glob-2, repo: autopilot, paths: [hooks/claude-home-read-guard.js, hooks/claude-home-read-guard.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/g3s/rg.rv）。
