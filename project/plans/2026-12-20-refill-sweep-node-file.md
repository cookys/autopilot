# refill-sweep：大 JSON 改暫存檔由 node 讀路徑、失敗重試與 live_error

Fleet-Task: 01MA8HYZGPG01RVYYJ25502X8A

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA8S6R5N4S3643Z08T0HEAZ6。

## Scope（M6）
```yaml
scope:
  - { id: refill-sweep-node-file, repo: autopilot, paths: [platforms/codex/plugin/scripts/refill-sweep.sh, scripts/refill-sweep.sh, scripts/tests/refill-sweep-json-file.test.sh] }
```

## Review log
- 審查：astra g2 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-rs-dbl-fx1-rv/review.json）。
