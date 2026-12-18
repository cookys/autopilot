# repo-hygiene skill 入口；needs_human>0 時注入 SessionStart 並開 fleet 單

Fleet-Task: 01MA45CWV6YNMVG0D1305XGGGF

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: repo-hygiene-entry, repo: autopilot, paths: [.claude-plugin/marketplace.json, .claude-plugin/plugin.json, AGENTS.md, CLAUDE.md, README.md, README.zh-TW.md, docs/assets/hero.svg, docs/dev/architecture.md, docs/guide/settings-reference.md, docs/guide/skills.md, docs/scripts-inventory.md, hooks/README.md, hooks/no-env-serialisation.test.js, hooks/residue-auto-reap-lib.js, hooks/residue-auto-reap.js, hooks/residue-auto-reap.test.js, platforms/codex/plugin/scripts/check-test-cli-timeout.baseline.json, platforms/codex/plugin/scripts/hook-fleet-spawn-allowlist.json, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/skills/repo-hygiene/SKILL.md, plugin.json, scripts/check-test-cli-timeout.baseline.json, scripts/hook-fleet-spawn-allowlist.json, scripts/lib/config-keys.json, skills/repo-hygiene/SKILL.md] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（hyg-review.out）。
