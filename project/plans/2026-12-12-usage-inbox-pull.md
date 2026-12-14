# usage-inbox-pull：收件腳本自動取回各主機用量包，報表預設讀 inbox

Fleet-Task: 01M9DWW1Q36JCQ6TQKVRPDHSE2

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9M9XATKY8HTQGPE2Q72HX5Q。

## Scope（M6）
```yaml
scope:
  - { id: usage-inbox-pull, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/usage-daily-report.js, platforms/codex/plugin/scripts/usage-inbox-pull.js, scripts/usage-daily-report.js, scripts/usage-inbox-pull.js, scripts/usage-inbox-pull.test.js] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（rv2.json）。
