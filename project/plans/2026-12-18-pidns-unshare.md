# dispatch-hetero 的 bwrap 加 --unshare-pid

Fleet-Task: 01MA4B685N6MBTN9XBHTQ4T3PN

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: pidns-unshare, repo: autopilot, paths: [hooks/tests/dispatch-hetero-bwrap-pidns.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/nonclaude-home-deny.sh, scripts/dispatch-hetero.sh, scripts/lib/nonclaude-home-deny.sh] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（pidns-review.out）。
