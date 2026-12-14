# 本機端點帶 token 時 probe 也帶 token 判可達（修 endpoint_not_ready 致補位 started=0、重派秒失敗）；refill-sweep notes 帶 none 的 reason

Fleet-Task: 01M9K9EM79K96S5PTNVZQ6WQER

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9K9EM79K96S5PTNVZQ6WQER。

## Scope（M6）
```yaml
scope:
  - { id: conv-RNONE, repo: autopilot, paths: [platforms/codex/plugin/scripts/lib/local-impl-slot.js, platforms/codex/plugin/scripts/refill-sweep.sh, scripts/lib/local-impl-slot.js, scripts/lib/local-impl-slot.test.js, scripts/refill-sweep.sh, scripts/tests/refill-sweep.test.sh] }
```

## Review log
- 審查：gpt-6.1-terra SHIP-AS-IS（rm-RNONE-review.json）。
