# ticket-run／land-branch 三缺口與 known-red 行粒度

Fleet-Task: 01M9YV58MW6CABNXAW33ZWEYE0

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9ENSBCWPKTM1HY0XP82BSKB。

## Scope（M6）
```yaml
scope:
  - { id: conv-TRGAPS, repo: autopilot, paths: [hooks/tests/land-branch.test.sh, hooks/tests/ticket-run.test.sh, platforms/codex/plugin/scripts/land-branch.js, platforms/codex/plugin/scripts/lib/tmp-residue-registry.json, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, platforms/codex/plugin/skills/dev-flow/references/hetero-loops.md, platforms/codex/plugin/skills/finish-flow/SKILL.md, scripts/land-branch.js, scripts/lib/tmp-residue-registry.json, scripts/ticket-run.sh, scripts/tmp-residue-allowlist.json, skills/dev-flow/references/hetero-loops.md, skills/finish-flow/SKILL.md] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（mw-review2.json）。
