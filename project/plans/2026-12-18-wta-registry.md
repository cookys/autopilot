# worktree 登記與收尾（wta）：intent/registry 寫入、復原、owner pid 釋放、重用列收尾

Fleet-Task: 01M9WEXAGS9AX4Q7F35MHZ5E3B

## 做法
本機引擎實作，本席審查整合；PM 裁定 01M9G8VWFXS9HMZE51VMNN6F2W。

## Scope（M6）
```yaml
scope:
  - { id: wta-registry, repo: autopilot, paths: [.gitignore, docs/dev/scripts-index.md, docs/scripts-inventory.md, hooks/tests/dispatch-wt-finalize.test.sh, hooks/tests/fixtures/fake-wt-registry.sh, hooks/tests/lib.sh, hooks/tests/repo-residue-auto.test.sh, platforms/codex/plugin/scripts/dispatch-hetero.sh, platforms/codex/plugin/scripts/lib/wt-registry-closeout.js, platforms/codex/plugin/scripts/repo-residue-sweep.js, project/plans/2026-12-18-wt-registry-a01-a02.md, scripts/dispatch-hetero.sh, scripts/lib/wt-registry-closeout.js, scripts/repo-residue-sweep.js] }
```

## Review log
- 審查：grok grok-4.7 SHIP-AS-IS（wta-review.out）。
