# tmux 隔離搬到最新 develop（已審 SHIP 的 notmux4，解 TMPDIR 衝突）

Fleet-Task: 01M9VWEA6WY1P8HSH38FYJ5222

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9VWEA6WY1P8HSH38FYJ5222。

## Scope（M6）
```yaml
scope:
  - { id: conv-NOTMUX5, repo: autopilot, paths: [hooks/tests/dispatch-hetero-sandbox-notmux.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/nonclaude-home-deny.sh, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/dispatch-hetero.sh, scripts/lib/nonclaude-home-deny.sh, scripts/tmp-residue-allowlist.json] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-NOTMUX5-review.json）。
