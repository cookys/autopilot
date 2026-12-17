# dispatch-hetero 有 --repo-root 時先轉絕對路徑再 cd 到目標 repo

Fleet-Task: 01MA0FT00ECE8GA9NH296BQEPT

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA0SHVNZBY8BNS1XVCHVR9TX。

## Scope（M6）
```yaml
scope:
  - { id: repo-root-cd, repo: autopilot, paths: [hooks/tests/manifest-repo-identity.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, scripts/dispatch-hetero.sh] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（rv-reporoot.json）。
