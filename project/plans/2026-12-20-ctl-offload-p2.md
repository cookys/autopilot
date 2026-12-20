# ctl offload P2：ctl 呼叫時 worktree 與 runner 開到建置主機

Fleet-Task: 01MA8BP95HTRAZFBRT3WK4MJRN

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA8S6R5N4S3643Z08T0HEAZ6。

## Scope（M6）
```yaml
scope:
  - { id: ctl-offload-p2, repo: autopilot, paths: [platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero-offload.test.js, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：astra g12 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-ctloff-p2-fx12-rv/review.json）。
