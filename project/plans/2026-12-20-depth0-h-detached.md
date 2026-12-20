# depth0-H：沙箱預裝閘門、tip_verify 只算新紅、逾時保留候選並續派

Fleet-Task: 01M9SR04N8KPJG6QNF0NPXWRNR

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA8S6R5N4S3643Z08T0HEAZ6。

## Scope（M6）
```yaml
scope:
  - { id: depth0-h-detached, repo: autopilot, paths: [platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/config-keys.json, scripts/dispatch-hetero-gate-bins.test.js, scripts/dispatch-hetero-resume-on-timeout.test.js, scripts/dispatch-hetero.sh, scripts/lib/config-keys.json] }
```

## Review log
- 審查：astra g10 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-d0h-fx10-rv/review.json）。
