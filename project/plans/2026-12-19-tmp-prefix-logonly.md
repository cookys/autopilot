# 暫存前綴規則落地＋check-tmp-prefix.js 先 log-only（PM 01MA6PKZFC：infra-repo 缺陷 01MA6NDP9P 的暫存前綴規則落地；事故是座席主機 TMPDIR 22GiB、5012 個 tmp.* 追不到擁有者）

Fleet-Task: 01MA6NDP9PY1PKEK7229MJ809N

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA6PM84J3QYDJFH9TQN4J1TA。

## Scope（M6）
```yaml
scope:
  - { id: tmp-prefix-logonly, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/scripts/bench-engine-capability.sh, platforms/codex/plugin/scripts/bg-quiet.sh, platforms/codex/plugin/scripts/check-tip-verify-default.sh, platforms/codex/plugin/scripts/check-tmp-prefix.js, platforms/codex/plugin/scripts/completeness-scan.sh, platforms/codex/plugin/scripts/dispatch-author.sh, platforms/codex/plugin/scripts/distill-sync-setup.sh, platforms/codex/plugin/scripts/ladder-run.sh, platforms/codex/plugin/scripts/lane-launch.sh, platforms/codex/plugin/scripts/lib/config-keys.json, platforms/codex/plugin/scripts/measure-streamjson-equivalence.js, platforms/codex/plugin/scripts/plan-sync-run.sh, platforms/codex/plugin/scripts/pm-accept-drain.sh, platforms/codex/plugin/scripts/preflight-release.sh, platforms/codex/plugin/scripts/probe-engine-capability.sh, platforms/codex/plugin/scripts/probes/p1.sh, platforms/codex/plugin/scripts/probes/p2.sh, platforms/codex/plugin/scripts/probes/p3.sh, platforms/codex/plugin/scripts/probes/p4.sh, platforms/codex/plugin/scripts/qualification-sweep.sh, platforms/codex/plugin/scripts/sync-manifest.json, platforms/codex/plugin/scripts/tmp-prefix-allowlist.json, platforms/codex/plugin/scripts/tmp-residue-allowlist.json, scripts/bench-engine-capability.sh, scripts/bg-quiet.sh, scripts/check-tip-verify-default.sh, scripts/check-tmp-prefix.js, scripts/check-tmp-prefix.test.js, scripts/completeness-scan.sh, scripts/dispatch-author.sh, scripts/distill-sync-setup.sh, scripts/ladder-run.sh, scripts/lane-launch.sh, scripts/lib/config-keys.json, scripts/measure-streamjson-equivalence.js, scripts/plan-sync-run.sh, scripts/pm-accept-drain.sh, scripts/preflight-release.sh, scripts/probe-engine-capability.sh, scripts/probes/p1.sh, scripts/probes/p2.sh, scripts/probes/p3.sh, scripts/probes/p4.sh, scripts/qualification-sweep.sh, scripts/sync-manifest.json, scripts/sync-opencode-plugin.sh, scripts/tmp-prefix-allowlist.json, scripts/tmp-residue-allowlist.json, scripts/usage-week-export.sh] }
```

## Review log
- 審查：grok SHIP-AS-IS g2 SHIP-AS-IS（/fast/seats-user/tmp/ap-lane/review-tmpclean-b2/review.json）。
