# worktree-teardown-config — autopilot's own hetero-worktree cleanup

Repo-local override of [`project-config-template/worktree-teardown-config.md`](../project-config-template/worktree-teardown-config.md),
resolved by [`scripts/resolve-worktree-teardown.sh`](../scripts/resolve-worktree-teardown.sh).

Autopilot dogfoods its own dispatch rails; stale worktrees are listed by `residue-scan.js list`
and removed by name with `repo-residue-sweep.js reap --yes --worktree <path>` (the former `--gc` / `stale_reaper_age_days`
rail-local reaper was removed at 3.0.0).

## Settings (one `key: value` per line; first match wins)

- teardown_hook:
- max_leaf_worktrees_per_root: 4

No `teardown_hook`: this repo provisions no root-owned build artifacts or named
volumes inside hetero worktrees, so only a clean working tree may be removed.
If the tree is 不乾淨 — uncommitted changes or untracked files — leave it in
place and list it for a person to handle; do not remove it forcibly.
