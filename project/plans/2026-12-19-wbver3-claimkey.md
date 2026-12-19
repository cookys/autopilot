# ticket-run 寫回認領鍵抽共用 lib（PM 01MA60H8R4：抽共用 lib，非新機制）

Fleet-Task: 01MA5PJR1N1C7CYT0G1AECRHDD

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA60H8R4AGGKV06DC7REXXE3。

## Scope（M6）
```yaml
scope:
  - { id: wbver3-claimkey, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/ticket-run-integration.test.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/ticket-claim-key.js, platforms/codex/plugin/scripts/refill-claim.sh, platforms/codex/plugin/scripts/ticket-run.sh, scripts/lib/config-keys.json, scripts/lib/ticket-claim-key.js, scripts/lib/ticket-claim-key.test.js, scripts/refill-claim.sh, scripts/ticket-run.sh] }
```

## Review log
- 審查：grok-4.7 SHIP-AS-IS（review.json）。
