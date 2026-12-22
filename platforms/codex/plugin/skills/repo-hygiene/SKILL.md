---
name: repo-hygiene
description: >
  Repo cleanup: 清分支、清 worktree、prune、磁碟與 disk 空間回收（cleanup）。
  Use when: "清分支"、"清 worktree"、"cleanup branches"、"prune worktrees"、"磁碟爆了"、"free disk space"、"repo 髒掉了".
  Not for: one campaign's worktree lifecycle (→ hetero rails), uncommitted work salvage (→ preserve first).
---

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
size with `scan --sizes`). The SessionStart hook `residue-auto-reap` injects one
line into the session when a previous round left `needs_human_count > 0`, and
opens a deduplicated fleet ticket per repo for it; the automatic path still
never deletes branches without `--delete-branches` / `residue.delete_branches`.

## Sub-modes (doc pointers, code stays where it is)

- [`scripts/reap-dispatch-branches.sh`](../../scripts/reap-dispatch-branches.sh) — preserve-first dispatch-branch scan/check/reap; deletes only contained branches (contract: `references/hetero-dispatch.md` § Managed root-run lifecycle).
- [`scripts/reap-dispatch-worktrees.sh`](../../scripts/reap-dispatch-worktrees.sh) — fail-closed campaign worktree lifecycle controller and exact branch-inventory producer; never deletes branches.
- [`scripts/reap-retained-hetero-worktrees.sh`](../../scripts/reap-retained-hetero-worktrees.sh) — removes retained `hetero-` / `dispatch-hetero` worktrees older than an age cap after an archive push readback (`--dry-run` by default).
- [`scripts/reap-scratch-checkouts.js`](../../scripts/reap-scratch-checkouts.js) — lists (dry run) or `--apply` removes clean, merged worktrees piled up in a scratch dir; never auto-applied.
- [`scripts/archive-orphan-worktrees.js`](../../scripts/archive-orphan-worktrees.js) — lists the worktree dirs under a scratch root whose `.git` points at a deleted parent gitdir, and with `--apply` backs one up, reads it back file by file, and only then deletes it. `repo-residue-sweep.js scan --orphan-root` lists the same class but never removes it; this is the tool that does, and it is manual only.
- [`scripts/reap-build-artifacts.js`](../../scripts/reap-build-artifacts.js) — deletes build output a repo declares in `.autopilot/build-artifacts.json`; a disk-space sub-mode.
- [`scripts/reap-unmerged.sh`](../../scripts/reap-unmerged.sh) and [`scripts/reap-main-wt.sh`](../../scripts/reap-main-wt.sh) — RETIRED transitional deleters: fail-closed stubs that delete nothing and point here. Do not restore deletion behaviour in them.