---
name: repo-hygiene
description: >
  Repo cleanup: 清分支、清 worktree、prune、磁碟與 disk 空間回收（cleanup）。
  Use when: "清分支"、"清 worktree"、"cleanup branches"、"prune worktrees"、"磁碟爆了"、"free disk space"、"repo 髒掉了".
  Not for: one campaign's worktree lifecycle (→ hetero rails), uncommitted work salvage (→ preserve first).
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# repo-hygiene — residue cleanup entry

One repo, one entry: `scripts/repo-residue-sweep.js`. It classifies every linked
worktree and branch from git facts (never from a marker's claim), preserves what
only exists there, and removes only what it can prove safe. The other `reap-*`
scripts under `scripts/` are sub-modes of the same lifecycle, listed at the
bottom; they are documented here, their code is not moved.

## The one entry: scan → preserve → reap

```bash
# 1. scan — classify everything, delete nothing (add --sizes for bytes per leftover)
node scripts/repo-residue-sweep.js scan --repo <dir> --json
node scripts/repo-residue-sweep.js scan --repo <dir> --sizes     # needs_human_bytes for disk questions

# 2. preserve — verified patches + untracked archive for dirty worktrees you must not lose
node scripts/repo-residue-sweep.js preserve --repo <dir> --out <dir>

# 3. reap — remove only what is provable: missing-dir and clean-integrated worktrees;
#    branches only with --delete-branches (they are archived to refs/archive/<date>/ first)
node scripts/repo-residue-sweep.js reap --repo <dir> --yes
node scripts/repo-residue-sweep.js reap --repo <dir> --yes --delete-branches

# the automatic reaper (what the SessionStart hook runs, once per repo per 24 h)
node scripts/repo-residue-sweep.js reap --auto --yes --repo <main worktree>
```

Classes the scan reports and what reap does with them:

| Class | Fact behind it | reap |
|---|---|---|
| worktree `missing-dir` | the directory is gone, git still lists it | removed |
| worktree `clean-integrated` | clean and its HEAD is integrated into the integration ref | removed |
| worktree `dirty` | any `git status --porcelain` line | kept unless a verified preserve manifest names it |
| worktree `live` / `busy` | a rail lock is held, or a process uses it | never touched |
| branch `integrated` | merged (ancestor or patch-equivalent) and not checked out | deleted only with `--delete-branches`, after `refs/archive/<date>/` |
| branch `unintegrated` / `checked-out` | work that exists nowhere else | listed in `needs_human`, never deleted |

`needs_human` is the list the owner must decide on (branch name + tip, byte
size with `scan --sizes`); the automatic path still never deletes branches
without `--delete-branches` / `residue.delete_branches`.

沒合併分支的處置和封存標籤照 `~/.config/fleet-rules/shared-rules.md`「分支和 worktree」。`--delete-branches` 目前會先寫 `refs/archive/`；改好前不要用它。

## Sub-modes (doc pointers, code stays where it is)

- [`scripts/reap-dispatch-branches.sh`](../../scripts/reap-dispatch-branches.sh) — preserve-first dispatch-branch scan/check/reap; deletes only contained branches (contract: `references/hetero-dispatch.md` § Managed root-run lifecycle).
- [`scripts/reap-dispatch-worktrees.sh`](../../scripts/reap-dispatch-worktrees.sh) — fail-closed campaign worktree lifecycle controller and exact branch-inventory producer; never deletes branches.
- [`scripts/repo-residue-sweep.js`](../../scripts/repo-residue-sweep.js) `preserve --root <dir> --out <dir>` — backs up every first-level orphan dir under a scratch root via `scripts/lib/orphan-backup.js` (pack, per-file sha256 read-back, publish under a fresh name) and writes `<out>/orphan-dirs.jsonl` for `scripts/lib/safe-delete.js delete --list`, which re-verifies the archive sha256, the owner and the in-use state before removing anything. `scan --orphan-root` / `scan --root` list the same class and never touch it; `preserve --root` never deletes either.
- [`scripts/reap-build-artifacts.js`](../../scripts/reap-build-artifacts.js) — deletes build output a repo declares in `.autopilot/build-artifacts.json`; a disk-space sub-mode.
