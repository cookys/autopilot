# handoff-clear 看門狗：清除被接受卻沒換 session 時自動解除暫停

Fleet-Task: 01M9W60WKKTE6NMTWYGE2QWKK9

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9WQREKF3V3D37TQ94MF1WWR。

## Scope（M6）
```yaml
scope:
  - { id: conv-CLEARWD5, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/lib/seat-auto-restart.js, hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.js, platforms/codex/plugin/hooks/lib/seat-auto-restart.test.js, platforms/codex/plugin/scripts/lib/handoff-clear-watchdog.js, scripts/lib/handoff-clear-watchdog.js, scripts/lib/handoff-clear-watchdog.test.js] }
```

## Review log
- 審查：codex CLEARWD5（FIX-THEN-SHIP）+ PM 裁定 A 01M9WQREKF：剩 1 條逾時邊界降跟進單 SHIP-AS-IS（rm-CLEARWD5-review.json）。
