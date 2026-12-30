# 補派：有 [land] 登記就不再提醒缺登記

Fleet-Task: 01MB427QRVKEHJ0GDN8M23Z174

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MB4AVW6Q1SEC4FN3ZFX3Z2XR。

## Scope（M6）
```yaml
scope:
  - { id: auto-land-missing, repo: autopilot, paths: [platforms/codex/plugin/scripts/refill-sweep.sh, scripts/refill-sweep.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：codex gpt-6.1-terra SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-land-miss/review.json）。
