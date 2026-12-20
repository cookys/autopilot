# dispatch-hetero 在 ctl 呼叫時改由 fleet dispatch 交建置主機跑，ctl 只收結果和分支

Fleet-Task: 01MA8BP95HTRAZFBRT3WK4MJRN

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA8BMTAQDHXDFEJ4F6GK1PCK。

## Scope（M6）
```yaml
scope:
  - { id: conv-OFFLOAD, repo: autopilot, paths: [CHANGELOG.md, docs/guide/settings-reference.md, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero-offload.test.js, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok-4.7 (cursor) SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-offload-rv/review.json）。
