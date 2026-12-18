# 通用 lane 啟動器：dispatch-hetero --after-run 加 lane-launch.sh

Fleet-Task: 01MA41SAV97XMER5KTQ3ZQJZXB

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: lanekit-launcher, repo: autopilot, paths: [CHANGELOG.md, docs/dev/scripts-index.md, docs/scripts-inventory.md, platforms/codex/plugin/references/hetero-dispatch.md, platforms/codex/plugin/references/lane-launch.example.json, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lane-launch.sh, platforms/codex/plugin/scripts/lane-pipe/after-run.sh, platforms/codex/plugin/scripts/lib/lane-config.js, platforms/codex/plugin/scripts/lib/lane-event.js, platforms/codex/plugin/scripts/test-lane-launch.sh, project/plans/2026-12-18-lane-launch.md, references/hetero-dispatch.md, references/lane-launch.example.json, scripts/dispatch-hetero-lane.test.js, scripts/dispatch-hetero.sh, scripts/lane-launch.sh, scripts/lane-pipe/after-run.sh, scripts/lane-pipe/test/lane-launch.test.js, scripts/lib/lane-config.js, scripts/lib/lane-event.js, scripts/test-lane-launch.sh, scripts/ticket-run-lane.test.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（lanekit-review.out）。
