# post-merge-suite 摘要帶 merged sha、綠也通知

Fleet-Task: 01MA3VE0BY90MYRCHKKQAGH0XP

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: pms-summary-per-sha, repo: autopilot, paths: [docs/scripts-inventory.md, platforms/codex/plugin/scripts/post-merge-suite.sh, scripts/post-merge-suite.sh, scripts/post-merge-suite.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（pms-review.json）。
