# seat-tool-allowlist 加 infra-repo llmpg-tree-stage.sh

Fleet-Task: 01MA228Q411ZJ0BMEEM892BWBP

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA228Q411ZJ0BMEEM892BWBP。

## Scope（M6）
```yaml
scope:
  - { id: allowlist-llmpg, repo: autopilot, paths: [hooks/claude-home-read-guard.test.js, hooks/lib/seat-tool-allowlist.json, platforms/codex/plugin/hooks/lib/seat-tool-allowlist.json] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（llmpg-review.json）。
