# 修 develop 既有紅：inventory、hook inventory、identity guard、residue registry

Fleet-Task: 01M9SDW7JCZAK7E0V6F8Z9M8VX

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9SDW7JCZAK7E0V6F8Z9M8VX。

## Scope（M6）
```yaml
scope:
  - { id: sdw7-base-reds, repo: autopilot, paths: [hooks/tests/codex-plugin-package.test.sh, hooks/tests/lib/ticket-run-prelude.sh, hooks/tests/ticket-run-implementation.test.sh, hooks/tests/ticket-run-integration.test.sh, hooks/tests/ticket-run-review-retry.test.sh, hooks/tests/ticket-run-routing.test.sh, platforms/codex/plugin/scripts/lib/tmp-residue-registry.json, platforms/codex/plugin/scripts/ticket-run.sh, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/lib/tmp-residue-registry.json, scripts/ticket-run.sh, scripts/tmp-residue-allowlist.json] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-sdw7.json）。
