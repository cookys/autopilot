# [fix] codex 鏡像重同步、verify-tasks 三條必修

Fleet-Task: 01M9H500NS619NG6GNZ54FZBN6

## 做法
本機引擎或 grok 實作（par6 批次），tip 測試通過。

## Scope（M6）
```yaml
scope:
  - { id: codex-mirror-resync-g2, repo: autopilot, paths: [docs/dev/scripts-index.md, platforms/codex/plugin/evals/foreman-conformance-record.json, platforms/codex/plugin/hooks/gate-modes.json, platforms/codex/plugin/hooks/lib/gate-mode.js, platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json, platforms/codex/plugin/hooks/owner-question-guard.js, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/dispatch-review.sh, platforms/codex/plugin/scripts/gate-deny-summary.js, platforms/codex/plugin/scripts/leak-guard-registry.json, platforms/codex/plugin/scripts/lib/claude-spawn-sites.json, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/disk-guard.js, platforms/codex/plugin/scripts/lib/engine-exclude.js, platforms/codex/plugin/scripts/lib/fast-tmp.sh, platforms/codex/plugin/scripts/lib/local-sandbox-endpoints.json, platforms/codex/plugin/scripts/resolve-dispatch.sh, platforms/codex/plugin/scripts/resolve-repo-placement.js, platforms/codex/plugin/scripts/seat-usage-by-model.js, platforms/codex/plugin/scripts/verify-tasks.js, scripts/seat-usage-by-model.js, scripts/verify-tasks.js, scripts/verify-tasks.test.js] }
```

## Review log
- 審查：grok 4.7 medium（實作者為本機）或 neon（實作者為 grok），SHIP-AS-IS（/fast/seats-twgame/tmp/gates/h500/g2.rv）。
