# 守門擋下紀錄補席位與遮罩後指令，新增重放腳本

Fleet-Task: 01MB24ZPWX4PSE9NCWVSR492HG

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MB24S09Z30K4XYXTN7NDVP9S。動到守門檔，只進私有分支 fleet-release。

## Scope（M6）
```yaml
scope:
  - { id: guard-deny-replay, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/claude-home-read-guard.js, hooks/lib/gate-deny-log.test.js, hooks/lib/gate-mode.js, platforms/codex/plugin/hooks/lib/gate-deny-log.test.js, platforms/codex/plugin/hooks/lib/gate-mode.js, platforms/codex/plugin/scripts/guard-deny-replay.js, platforms/codex/plugin/scripts/lib/tmp-residue-registry.json, scripts/guard-deny-replay.js, scripts/guard-deny-replay.test.js, scripts/lib/tmp-residue-registry.json] }
```

## Review log
- 審查：codex gpt-6.1-terra SHIP-AS-IS。
