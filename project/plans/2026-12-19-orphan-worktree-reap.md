# 孤兒 worktree 回收（PM 01MA65FD7M：孤兒 worktree 回收，tier-0）

Fleet-Task: 01MA1SX5R37CNEKBH2T86BMMTQ

## 做法
本機引擎實作，本席審查整合；PM 裁定 01MA65FNER8TV19A9DF89GFKRP。

## Scope（M6）
```yaml
scope:
  - { id: orphan-worktree-reap, repo: autopilot, paths: [docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/repo-residue-sweep.test.sh, platforms/codex/plugin/scripts/lib/orphan-worktree-dirs.js, platforms/codex/plugin/scripts/repo-residue-sweep.js, scripts/lib/orphan-worktree-dirs.js, scripts/repo-residue-sweep.js] }
```

## Review log
- 審查：agy gemini-4-neon-high SHIP-AS-IS（review-wtorphan.json）。
