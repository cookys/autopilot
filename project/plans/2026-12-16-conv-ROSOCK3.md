# 只讀 socket 只與實際生效的一般 socket 比對＋拒絕訊息單行（只審相對 ROSOCK2 的差異）

Fleet-Task: 01M9XCRQAQ3WQK8KW72HJ35VVV

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9XCRQAQ3WQK8KW72HJ35VVV。

## Scope（M6）
```yaml
scope:
  - { id: conv-ROSOCK3, repo: autopilot, paths: [hooks/tests/dispatch-author-codex-transport.test.sh, hooks/tests/dispatch-author.test.sh, hooks/tests/nonclaude-home-deny-rossock.test.sh, platforms/codex/plugin/scripts/lib/dispatch-author-codex-transport.sh, platforms/codex/plugin/scripts/lib/nonclaude-home-deny.sh, scripts/lib/dispatch-author-codex-transport.sh, scripts/lib/nonclaude-home-deny.sh] }
```

## Review log
- 審查：gpt-6.3-astra SHIP-AS-IS（rm-ROSOCK3-review.json）。
