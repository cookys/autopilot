# dispatch-hetero：sandbox 關閉時 gitfile 改指也判 boundary_rejected（g2：未登記目錄不刪、缺 .git 仍認登記）

Fleet-Task: 01M9QWZF9DYPS64AX8S8AX4BXN

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9QWZF9DYPS64AX8S8AX4BXN。

## Scope（M6）
```yaml
scope:
  - { id: conv-RAILNG6, repo: autopilot, paths: [hooks/residue-auto-reap.test.js, hooks/tests/dispatch-hetero-sandbox.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/agent-event-emit.sh, platforms/codex/plugin/scripts/lib/dispatch-residue.js, platforms/codex/plugin/scripts/lib/gitfile-intact.js, platforms/codex/plugin/scripts/lib/write-scope.js, platforms/codex/plugin/scripts/repo-residue-sweep.js, scripts/dispatch-hetero-nested-git.test.js, scripts/dispatch-hetero.sh, scripts/lib/agent-event-emit.sh, scripts/lib/dispatch-residue.js, scripts/lib/dispatch-residue.test.js, scripts/lib/gitfile-intact.js, scripts/lib/write-scope.js, scripts/repo-residue-sweep.js] }
```

## Review log
- 審查：gemini-4-neon-high SHIP-AS-IS（rm-RAILNG6-review.json）。
