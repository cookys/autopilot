# 跨 repo 推送守門：無共同祖先即拒推

Fleet-Task: 01MAA093VP9XHC2XBBXMGEQRS0

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MAA010RS0KN2X1TMTJWTG7E8。

## Scope（M6）
```yaml
scope:
  - { id: conv-XREPO, repo: autopilot, paths: [hooks/tests/dispatch-hetero-cross-repo-guard.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：grok g3 SHIP-AS-IS（/fast/seats-twgame/tmp/ap-lane/review-xr-rv/review.json）。
