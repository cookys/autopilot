# CN 閘例外改讀 fleet.model-pool feed（讀取端）：feed→快取→內建三層，寫死底線不可放寬，opencode-go kimi/minimax/glm 私有 code 例外的範例 payload；g1、g2 各兩條必修已修，g3 SHIP-AS-IS；model-pool 17/0、data-class-gate 17/0、fallback-chain 7/0；affected 兩紅（test-identity-guard、check-tmp-residue-registry）在 develop 同紅

Fleet-Task: 01MAC4Z0T6S33WG1TX86Z838WW

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MAC57Y50SP5EKET5WZWM8JR3。

## Scope（M6）
```yaml
scope:
  - { id: fleet-model-pool-feed, repo: autopilot, paths: [config/fleet.model-pool.example.json, docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/data-class-gate.test.js, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/cn-model-dispatch-gate.js, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/lib/data-class-policy.js, platforms/codex/plugin/scripts/lib/fallback-chain.js, platforms/codex/plugin/scripts/lib/model-pool.js, platforms/codex/plugin/scripts/lib/supplier-preflight.js, platforms/codex/plugin/scripts/model-pool.js, platforms/codex/plugin/scripts/resolve-dispatch.sh, project/plans/2026-12-21-fleet-model-pool.md, project/projects/INDEX.md, scripts/dispatch-hetero.sh, scripts/lib/cn-model-dispatch-gate.js, scripts/lib/config-keys.json, scripts/lib/data-class-policy.js, scripts/lib/fallback-chain.js, scripts/lib/model-pool.js, scripts/lib/model-pool.test.js, scripts/lib/supplier-preflight.js, scripts/model-pool.js, scripts/resolve-dispatch.sh] }
```

## Review log
- 審查：neon g3 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-cnoc3g3/review.json）。
