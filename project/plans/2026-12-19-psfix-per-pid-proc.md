# dispatch-hetero：watchdog 只讀自己 fork 的 /proc，不再整表 ps

Fleet-Task: 01MA4B4HHMDXSX763M3ZHN8RHD

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: psfix-per-pid-proc, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/bash-launch-guard.test.js, hooks/tests/accounts-onboard.test.sh, hooks/tests/dispatch-hetero-wall-timeout.test.sh, hooks/tests/dispatch-hetero-watchdog-followups.test.sh, hooks/tests/paid-batch-auth-stop.test.sh, hooks/tests/post-tool-chain-differential.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/idle-watch.js, platforms/codex/plugin/scripts/lib/idle-watch.sh, platforms/codex/plugin/scripts/lint-no-full-ps.sh, platforms/codex/plugin/scripts/run-ledger.sh, scripts/dispatch-hetero.sh, scripts/lib/idle-watch.js, scripts/lib/idle-watch.sh, scripts/lint-no-full-ps.sh, scripts/lint-no-full-ps.test.js, scripts/run-ledger.sh, scripts/tests/run-ledger-concurrency.test.sh, scripts/watchdog-proc-parity.test.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（psfix8-review.out）。
