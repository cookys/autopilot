#!/usr/bin/env node
'use strict';
// repo-residue-sweep — repo-WIDE worktree + branch residue: classify, preserve, reap.
//
// PROBLEM (308-db, 2026-09-12, BACKLOG "PEER-REPORTED (308 dogfood)" (a)): the per-run
// lifecycle (reap-dispatch-worktrees.sh / reap-dispatch-branches.sh / lifecycle-residue-receipt)
// only sees resources the managed leaf lifecycle created. 308 had 51 worktrees (15 dirty) and
// 88 branches (65 unintegrated), most made by foremen through dispatch-hetero or by hand, and
// three dirty worktrees held staged-but-never-committed source that existed nowhere else. The
// peer exported patches by hand and said nothing guaranteed it. This tool is that guarantee.
//
// dispatch-copies --root <dir>... [--copy <path>...] [--min-age-hours 24]
//                 [--now <ISO>] [--task-states <json-file>] [--json]
//                 [--apply --yes]
// Scope is dispatch-produced clones only (autopilot-sbx hetero-lane-*/w-*
// and seat-tmp clones with .git dir + origin); ~/projects depth-1 main
// repos are never listed or judged. Dry run by default (no deletions);
// --apply and --yes must be given together (never with --now or with
// --min-age-hours below 24) and re-verify each deletable
// clone (remote proof, cleanliness, use, task states) immediately before
// removal. Never run --apply against real directories without PM approval.
// Task ids come only from merge-base..HEAD against origin/develop (then
// main/master); states are fetched in one batch. Verdicts: 可收 (all four
// conditions pass), 待看 (all pass but a task id has no readable state),
// 必留 (anything else). Recheck mainline/HEAD and cleanliness before 可收.
// Scheduling design only: once daily, save stdout from dispatch-copies --root
// <dir> --json as a report. No deletion. Do not install or enable before PM approval.
// scan --host-line also takes repeatable --copies-root <dir> (host-line only):
// the JSON line then carries copies_total / copies_deletable / copies_bytes /
// copies_deletable_bytes judged with the same dispatch-copies rules, separate
// from the worktree/branch counts.
//
// USAGE:
//   repo-residue-sweep.js scan     --repo <dir> [--integration-ref <ref>] [--sizes] [--json] [--deadline-ms <ms>]
//   repo-residue-sweep.js scan     --host-line [--json] [--deadline-ms <ms>]          (one JSON line per host: counts, bytes, unreadable)
//   repo-residue-sweep.js scan     --root <dir> [--root <dir>]... [--json] [--deadline-ms <ms>]  (list-only: worktrees and orphan dirs under each root)
//   DELETION POLICY: automatic removals run through the shared rule in
//   scripts/lib/safe-delete.js (deleteWorktree / pruneMissingWorktree). The sweep's own
//   release condition is only the FIRST gate: the shared rule makes the FINAL merge
//   verdict at the removal (not_merged / merge_unknown keep the worktree); needs_human
//   entries carry a directly runnable command
//   (archive-pin + worktree remove, compare-and-swap update-ref -d, controlled rm) that a
//   person can paste into a shell as-is.
//   repo-residue-sweep.js preserve --root <dir> [--root <dir>]... --out <dir> [--json]
//     For every first-level orphan dir under each --root (lib/orphan-worktree-dirs.js), back it
//     up with scripts/lib/orphan-backup.js (pack, per-file sha256 read-back, publish under a
//     fresh name, re-walk) into --out and write <out>/orphan-dirs.jsonl, one JSON line per
//     backed-up dir: {"kind":"orphan-dir","path","backup":{"archive","sha256","excluded"},
//     "owner_uid",
//     "restore"}. backup.excluded lists what the archive does NOT contain (one row per
//     excluded top-level build dir: relative path, file count, bytes) — the delete prints
//     those rows before removing the tree. The list is directly consumable by
//     `lib/safe-delete.js delete --list`, which
//     re-verifies the archive sha256, the owner and the in-use state before removing anything.
//     Only dirs owned by the current account are backed up; dirs owned by another account are
//     listed in the report only. A dir whose backup fails stays on disk and is reported in
//     `failures` with the reason. preserve --root never deletes.
//   repo-residue-sweep.js preserve --repo <dir> --out <dir> [--worktree <path>]... [--json]
//   repo-residue-sweep.js reap     --repo <dir> --yes [--delete-branches] [--preserve-dir <dir>] [--older-than-days N]
//                                  [--integration-ref <ref>] [--json]
//   repo-residue-sweep.js reap     --repo <dir> --yes --worktree <path>...   (only those worktrees; no branch or seat phase)
//   repo-residue-sweep.js reap     --repo <dir> --auto --yes [--delete-branches] [--integration-ref <ref>] [--tmpdir <dir>] [--dry-run] [--json]
//   `reap --auto --dry-run` runs the FULL automatic judgement (the same verdicts, one origin fetch
//   included) and lists what would be removed and kept with reasons — deleting nothing, touching no
//   registration, writing no result file, pushing nothing; the ONLY write it performs is the origin
//   fetch. It needs no --yes and runs even with residue.auto_reap off.
//   scan/reap (non-auto) also take --orphan-root <dir> [--orphan-min-age-days N, default 3]: class orphan_worktree_dir =
//     a dir under <dir> whose .git FILE points at a deleted gitdir (parent repo gone). scan reports
//     report.orphan_worktree_dirs {count,reapable,kept,items} with reapable always 0 and decision keep.
//     Idle >= N days uses why orphan_listed_gitdir_missing_idle_<N>d; newer ones use recent_activity.
//     reap never deletes these dirs: orphan_worktree_dirs_removed is [] and orphan_worktree_dirs_kept lists every one.
//   repo-residue-sweep.js close-session --session <sid> [--yes] [--delete-branches] [--repo <dir>] [--integration-ref <ref>] [--json]
//   repo-residue-sweep.js tmp      --tmpdir <dir> [--older-than-days N] [--sizes] [--json] [--apply] [--yes]
//     $TMPDIR direct children only, classified through scripts/lib/tmp-residue.js + the registry.
//     Scan-only by default (never deletes): worktree/branch residue stays with scan|reap above;
//     tmp only manages $TMPDIR direct children. --apply requires --yes and deletes only the
//     deletable bucket (scratch/evidence older than --older-than-days, default 3), re-verifying
//     owner, kind and age per item immediately before removal.
//
// CLASSES (from git facts, never from a marker's claim):
//   worktree: live | busy | missing-dir | dirty | clean-integrated | clean-unintegrated   (busy = a process uses it: cwd, exe or a mapped file inside, or /proc unreadable; never removable)
//     live      — `.autopilot-worktree.lock` is held (a rail is running in it): never touched
//     dirty     — any `git status --porcelain` line (staged, unstaged, untracked)
//     integrated— the worktree's HEAD is integrated into --integration-ref (default: the main
//                 checkout's HEAD), by scripts/lib/merged-status.js's isMerged: an ancestor, or every
//                 commit patch-equivalent on that ref (a cherry-pick re-land or a squash re-land), and
//                 for a patch-equal answer the commit is named by some ref. Then this script's own
//                 addition: a change the target later REVERTED is not integrated (the reverse-apply tip
//                 check), because reap deletes on integrated === true.
//                 Rows with integrated true carry integrated_by "ancestor"|"patch_id"; patch_id
//                 rows also carry patch_id_matches [{branch, target}] one per branch commit — a report
//                 field, empty when the pairing cannot be drawn (a squash re-land has nothing to pair).
//   branch:   checked-out | integrated | unintegrated  (+ ahead count, last commit date;
//             integrated uses the same rule, with integrated_by)
//
// PRESERVE: for a dirty worktree, write <out>/<name>/{staged.patch,unstaged.patch,
// untracked.tar,manifest.json}. A patch is VERIFIED by `git apply --check` against the
// worktree's own HEAD tree in a scratch index; untracked files are archived with `tar` and
// the archive listed back. `preserved: true` only when every part verified; otherwise the
// worktree stays and the manifest says which part failed.
//
// REAP (requires --yes):
//   removes  missing-dir + clean-integrated worktrees only. A dirty worktree is NEVER removed
//            and its content is never touched (no reset, no clean): it is listed only, and a
//            verified manifest under --preserve-dir is reported on the kept row (preserve_record)
//   deletes  integrated branches not checked out anywhere ONLY with --delete-branches
//            (or residue.delete_branches). It prints `<branch> <tip>` first, then
//            pin-evidence-anchors.js apply --exclude-ref <each>, then
//            the shared rule's compare-and-swap delete (scripts/lib/safe-delete.js).
//            Without the flag the branch stays in branches_kept (why delete_branches_off, plus tip).
//            Repeatable --delete-branch <name> narrows the deletion to the named branches (an
//            unnamed integrated candidate stays in branches_kept, why not_in_delete_branch_allowlist);
//            repeatable --keep-branch <name> excludes a branch from deletion (why keep_branch_excluded)
//            and wins over a same-named --delete-branch. Both names belong to reap only and NEVER
//            open deletion by themselves: without --delete-branches (or residue.delete_branches)
//            everything still stays under why delete_branches_off.
//            main, master, develop, the integration ref, the main checkout's current branch,
//            and any branch checked out in a live worktree are never deleted. That report is
//            written when the branch is excluded, including when it is already checked out:
//            one stderr line `reap: keep protected branch <b>` and a JSON entry
//            { branch, skipped: "protected" }.
//   never    live worktrees, unintegrated branches, dirty worktrees (listed only)
//   --older-than-days narrows the candidate set (age from the marker's created_at, else the
//   branch's last commit date, else the directory mtime); it never widens it.
//
// AUTO MODE (`reap --auto --yes`) — THE CANONICAL AUTOMATIC REAPER (run by the SessionStart
// the former SessionStart hook (removed 2026-12-23); the rail-local `dispatch-hetero.sh --gc` was removed at 3.0.0). It does not combine with --preserve-dir / --older-than-days.
//
// THE SHARED VERDICT (autoRemovalVerdict, 2026-12-22 incident): EVERY automatic deletion path —
// marked, unmarked, superseded, ticket-released, missing-dir registration, branch deletion —
// passes ONE verdict, judged once at scan time and once more with fresh data at the moment of
// deletion. It answers can-delete / reason code / evidence (the matched mainline + its sha). All
// conditions must hold:
//   1. ORIGIN ANCESTRY: the round starts with ONE `git fetch` of origin (time-capped; writes only
//      remote-tracking refs, never local branches); on success every candidate's HEAD must be an
//      ANCESTOR of refs/remotes/origin/develop|main|master (whichever exist), by
//      `merge-base --is-ancestor`. Patch-identical content, squash re-lands, archive refs,
//      merge/ticket records and local branches containing the commit do NOT count. No origin,
//      a failed fetch, no remote mainline, or a git answer that cannot be given: NOTHING in the
//      repo is deleted (codes no_origin, fetch_failed, no_remote_mainline,
//      origin_unverifiable / head_not_on_remote_mainline). --integration-ref never relaxes this.
//   2. FULL CLEANLINESS (autoCleanStatus): `git status --porcelain=v1 --untracked-files=all
//      --ignored=matching` lists untracked AND ignored entries. Exempt: only the two lifecycle
//      files (.autopilot-worktree, .autopilot-worktree.lock) and an entire IGNORED top-level
//      directory (path ends with `/`, stripped name exactly in AUTO_CLEAN_IGNORED_DIRS:
//      node_modules, target, dist, build, .venv, __pycache__, .pytest_cache, .next, coverage).
//      Everything else is dirt, including an individually ignored file inside build/ or a nested
//      packages/x/node_modules/. A same-named UNTRACKED dir is dirty; a dirty submodule git lists
//      is dirty; a git failure is dirty. The same autoCleanStatus is re-run inside the removal
//      lock by the shell helper; a dirty status or any failure there keeps the tree.
//   3. NO PROCESS USER: the existing busy legs (cwd, exe, maps, cmdline, fd, root; the registered
//      process-group leg; the lifetime lock; the seat table; recent activity). Any part unreadable
//      keeps the tree. Every pre-existing keep condition stays; the verdict only tightens.
//   A missing-dir registration also clears ONLY when its HEAD passes condition 1, and the
//   registration is removed TARGETED (the admin dir whose gitdir names that path) — never a
//   whole-repo prune, which would drop other not-yet-qualified entries too.
//   Branch deletion in auto (delete_branches on) likewise requires condition 1 on the tip; the
//   archive-then-delete path is DISABLED in auto (no refs/archive, nothing pushed to a remote):
//   unintegrated archive candidates are kept and listed (needs_human, auto_archive_disabled).
//   Every removed item is recorded in the result file with path, branch, full HEAD sha, the
//   matched remote mainline, that mainline's sha at judgement time and the removal time, AND a
//   durable removal record is written to the EXISTING worktree-removals.jsonl (the shared
//   writer scripts/lib/worktree-removal-log.js — no third log file; the manual reap logs through
//   the same function) BEFORE the delete: a decision row (phase "decision", outcome "pending")
//   naming who ran it (runner: seat name or pid + parent command), which program did it
//   (program: script absolute path + that repo's commit), path, branch, full HEAD, the matched
//   remote mainline and its sha at judgement, and the verdict basis. A failed write keeps the
//   item, a delete refused AFTER its row was appended closes the row with a skip result, and a
//   completed delete appends the result row (phase "result", outcome "removed"). Kept items
//   carry their reason code. needs_human is unchanged.
// It may remove ONLY:
//   1. missing-dir worktrees (shared rule: pruneMissingWorktree);
//   2. marker worktrees (schema-2 marker valid by the same grammar as _wt_read_schema2_marker
//      in scripts/lib/worktree-reap.sh) that are not live (flock), have no process cwd inside
//      (/proc/*/cwd; no /proc = treated as busy), are clean, whose HEAD is the tip of the local
//      branch they have checked out (detached = skipped), that are clean-integrated OR
//      lease-expired (retention_expires_at, else created_at + residue.lease_hours), that do not
//      hold an unexpired explicit `retention=lease`, and that do not belong to an unresolved
//      campaign or Mission (root_run_id; see CAMPAIGN SIGNAL). The branch always stays;
//      Ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ): a marker worktree whose
//      residue record (<common>/autopilot/residue/<run_id>.json) carries a valid `fleet_task`
//      whose merge record exists is released on the ticket even when its lease has not expired
//      (reason ticket_merged); no record / no merge record keeps it (fail closed). The merge
//      record is pinned to ONE develop_sha from the repo's identity-verified remote
//      (autopilot.identityRemote + autopilot.identityRemoteUrl; same judgement as
//      scripts/lib/dispatch-residue.js) — never any other local branch's trailer reachability.
//      This automatic release is OFF by default (deleter-before-retirement fix): opt in with
//      AUTOPILOT_RESIDUE_TICKET_RECLAIM=1. Liveness also
//      covers the process group: a live process sharing the PGID/SID the record registered at
//      closeout (run_pgid/run_sid) keeps it even when the rail parent is dead (PM ruling g2 (a));
//      a record WITHOUT a usable registration is never judged idle (unregistered_process_group),
//      an unreadable /proc fails closed, and a missing lifetime lock is no registration
//      (unregistered), never "free".
//   2b. unmarked worktrees (no schema-2 marker) when ALL hold: (a) class clean-integrated
//      (HEAD ancestor of --integration-ref, or the existing patch-id judge; unmerged_content
//      must not fire), (b) porcelain-clean including untracked non-ignored files,
//      (c) not live (no flock holder, no process cwd/exe/mapped file inside — the existing
//      busy judge), (d) AUTOPILOT_RESIDUE_RECENT_HOURS=0 still leaves unmarked trees kept
//      (the off switch, why no_marker). With the window on, a clean-integrated unmarked tree
//      is removed regardless of recent activity: its HEAD is inside the integration ref and
//      its tree is clean, so removing the worktree loses nothing (fleet-co 41×no_marker,
//      Fleet-Task 01MA85S0S7R3S4WZ4X9Q6R0EGK). Recent activity only keeps UNINTEGRATED
//      unmarked trees — the class gate above (why no_marker), never the window.
//      Detached HEAD is allowed. The shared rule pins HEAD under refs/archive first
//      when it is not a local branch tip. The branch always stays.
//      Reason: no_marker_integrated. Kept rows are not an --auto error: rc≠0 only on a real
//      failure (git command failed, leftover remove/prune errors). Non --auto semantics unchanged.
//   3. dispatch branches (^(hands|hetero|foreman)/ + residue.branch_prefixes) are NOT deleted
//      and NOT archived unless --delete-branches or residue.delete_branches is set
//      (env AUTOPILOT_RESIDUE_DELETE_BRANCHES=1). Without it, integrated ones idle >= 1 h and
//      unintegrated ones the archive path would have taken are listed in needs_human with the
//      branch name and tip (reason delete_branches_off). With it: the same selection; print
//      `<branch> <tip>`, pin-evidence-anchors, create+verify refs/archive/<YYYY-MM-DD>/<branch>
//      for the unintegrated path, then the shared rule's compare-and-swap delete. Restore an
//      archived one with `git branch <name> refs/archive/<date>/<name>`. Worktrees and tmp
//      are reaped either way.
//   4. tmp phase: REMOVED. The sweep no longer prunes temp roots; the report keeps `tmp_prune` as
//      {skipped: "removed", note: ...} ("deadline"/"dry_run" when those apply). residue.tmp_prune and
//      AUTOPILOT_RESIDUE_TMP_PRUNE now only gate dispatch-author's author-log cap; setting them does
//      nothing here, and the note in the report says so.
// Everything else is remind-only: `needs_human` (kind, path|branch, class, age_days, bytes,
// reason, command) + needs_human_count / needs_human_bytes, emitted by `scan --json` too.
// `bytes` (`du -sk`, 60 s total budget, null after it) exists only for `reap --auto` and
// `scan --sizes`; a plain scan copies cached sizes from the auto result. The auto result is
// written to <git-common-dir>/autopilot-residue-auto.json (schema autopilot.residue-auto/1).
// Config: scripts/lib/residue-config.js (residue.auto_reap default false, residue.tmp_prune default
// false (dispatch-author log cap only), residue.delete_branches default false, lease_hours, archive_branch_days, branch_prefixes). pin-evidence-anchors is run
// before every branch deletion, archived or not, and only when deletion is opted in
// (the archive ref would keep the tip reachable, but anchors may point at commits that are
// not the tip's ancestors, so the integrated path's guard is reused unchanged).
// SCAN DEADLINE (`--deadline-ms <ms>`, scan only; Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW): the runs
// watcher spawns one scan per project on a 60 s throttle, and a repo whose git blocks (a wedged
// NFS mount, a hung index lock) would otherwise burn a core for ever. A deadline bounds the run:
// the classification loops check it between rows AND before every git call they start (the git
// helper itself refuses to start a call once the deadline has passed, and the integration library
// gets the same guard); once it passes, further worktrees/branches are not classified, one line
// `repo-residue-sweep: scan deadline <ms> ms reached after <phase>; the report is partial` goes to
// stderr, `du` sizes are skipped (bytes null) and the report carries `partial: true`. The process
// ends within the deadline plus the one git call in flight. Without the flag nothing changes.
// CAMPAIGN SIGNAL (authoritative): a root_run_id is "unresolved" when the campaign journal
// <git-common-dir>/autopilot/implementation-campaign.jsonl has a non-terminal last event for it
// (src/engine/final-panel-seat-store.js campaignLastEvents / TERMINAL_EVENT_TYPES — the same
// signal that governs final-panel seat reaping) or the Mission registry
// <git-common-dir>/autopilot/mission/registry.json has an unresolved state whose root_run_id
// (state.root_run_id, `mission-<adoptionKey[:24]>`; src/mission/runtime.js stateIsUnresolved)
// equals it. If either source cannot be read, every marker worktree whose root_run_id differs
// from its run_id is skipped and every archive is skipped ("campaign_signal_unavailable").
//
// FINAL-PANEL SEATS: `<git-common-dir>/autopilot/final-panel-seats/<campaign_id>/` (resume
// artifacts, read only by a --resume). Class from the campaign journal, never from the
// directory: terminal (last journaled event is terminal_ready|terminal_follow_up|terminal_stop)
// | active (any other journaled event: parked or running, kept) | unknown (not journaled) |
// unsafe-name (not a plain token; never touched) | unverifiable (journal unreadable). reap
// removes terminal, and unknown ONLY while no linked worktree lock is held AND its newest
// file is older than UNKNOWN_SEAT_MIN_AGE_DAYS (14; --older-than-days overrides, 0 allowed).
// Every scan row carries decision keep|reap and a reason.
//
// CLOSE-SESSION (`close-session --session S`; dry run without --yes, which prints the plan and exits 0;
// with --yes it also prints one stderr line when the main checkout lags its upstream, silent otherwise):
// session close-out. Acts ONLY on local branches that the branch ledger
// <git-common-dir>/autopilot/dispatch-branches.jsonl (rows appended by dispatch-hetero.sh /
// dispatch-foreman.sh via scripts/lib/dispatch-branch-ledger.sh) attributes to S. A row is S's when its
// session_id is S (CLAUDE_CODE_SESSION_ID at creation); because a foreman's hands run in a child Claude
// session with another id, a row whose root_run_id or run_id equals the run_id of a row S owns is S's too,
// transitively (only run_id propagates, never root_run_id; row order does not matter). A branch name that
// appears in several rows belongs to whoever owns the LATEST row (created_at, then file order), and that row
// must describe the live ref: the ref's oldest reflog entry within 120 s of the row's created_at (no reflog:
// tip commit date not older than the row, or tip == the row's base_sha), else keep `ledger_row_stale`. No age floor. Per branch, in order:
//   keep  integration ref; checked out in any worktree; pointed at by ANY marker worktree that is live, has a
//         process cwd inside (or /proc unknowable) or an unexpired lease; stale ledger row; campaign signal unreliable
//         (campaign_signal_unavailable); a row's root_run_id/run_id (or the marker's) in an unresolved
//         campaign/Mission (unresolved_campaign);
//   integrated (tip is an ancestor of the integration ref's REMOTE mainline — the shared rule's
//   merge check, so a tip merged only into the local integration branch stays unintegrated with
//   why not_merged until it is pushed; patch-id-only matches are attempted with
//   kept if the shared rule refuses) are deleted by default on --yes. close-session does NOT
//   read residue.delete_branches (that switch stays on reap / reap --auto only). No --delete-branches
//   is required for a merged local branch. Deletion goes through the shared rule (never -D, never
//   a forced worktree removal) after the same ownership checks: this session's ledger row, tip unchanged,
//   no upstream or upstream equal to the integration branch, not protected, not checked out.
//   Protected names never deleted: develop, main, master, release/*, the current HEAD branch,
//   the branch origin/HEAD points at, and --integration-ref itself.
//   unintegrated stay unless --delete-branches (CLI only). They are kept with why unintegrated.
//   With the flag, unintegrated deletion is unchanged: print `<branch> <tip>`, pin-evidence-anchors,
//   the shared rule's compare-and-swap delete, and one stderr recovery line `git branch <branch> <tip>`.
//   NO refs/archive ref is written. Remote branches are never deleted.
//   Each kept item is one stderr line `kept <branch> <why>` (dirty, lease, unintegrated, tip_changed,
//   live pid, protected, upstream_other, checked_out, …) and a final line `kept=<N>`.
//   With --yes and without --delete-branches, N>0 exits 1 (a kept item never exits 0 quietly).
//   Dry run (no --yes) prints the plan, including kept=<N>, and exits 0.
//   With --delete-branches, exit 1 only when a delete that was asked for failed (legacy keep rules
//   still exit 0) and kept=<N> is still printed.
// Output {schema:"autopilot.close-session/1", session, dry_run, deleted:[{branch,tip,integrated:true|false}],
// kept:[{branch,why}]} (no `archived` list). 2 = usage / ledger unreadable.
// LEDGER COMPACTION: `reap --auto` drops ledger rows whose branch no longer exists (unparseable lines are
// kept), rewriting atomically under the same flock the rails append under; failure is a note, never fatal.
//
// OUTPUT: one JSON object; `scan` is read-only. EXIT: 0 ok · 1 reap left something it was asked
// to remove (named) · 2 usage / cannot run. A scan finding is not an error.
//
// TRUST: nothing here reads a rail's self-report. Lock state comes from flock, dirtiness from
// git status, integration from merge-base or stable patch-id equivalence, preservation from git apply --check.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR/GIT_WORK_TREE/... (a git
// hook, `!` alias, `rebase --exec`) would redirect every `git -C <repo>` below — the
// classification, the preserve and the REAP deletions — to the caller's repo while the
// sweep judges the --repo argument. Clear the repo-selecting GIT_* set BEFORE the lib
// requires and before any git call: lib/merged-status freezes process.env into its
// module-level GIT_ENV at require time, so the clearing must precede it — otherwise the
// merged judgment asks the caller's repo and reap deletes --repo branches on a verdict
// another repo answered. Main program only: a required instance (dispatch-residue's
// lazy require) must not touch the importer's environment.
// Contract and rationale: lib/git-env-sanitize.js.
if (require.main === module) require('./lib/git-env-sanitize').gitEnvSanitize();
const { gitfileIntact, expectedGitdir } = require('./lib/gitfile-intact');
const seatStore = require('../src/engine/final-panel-seat-store');
const { TERMINAL_STATES: MISSION_TERMINAL_STATES } = require('../src/engine/mission-convergence');
const { loadResidueConfig } = require('./lib/residue-config');
const {
  classifyProc,
  readProcSnapshot,
  livePidsIn,
  findLivePids,
  loadSeatTable,
  seatHit,
  removalHold,
  logWorktreeRemoval: _auditWorktreeRemoval,
  logWorktreeRemovalDurable: _auditWorktreeRemovalDurable,
} = require('./lib/worktree-removal-log');
// --dry-run writes NOTHING but the origin fetch: both audit writers are silenced for the run.
let autoAuditQuiet = false;
function logWorktreeRemoval(entry) { if (autoAuditQuiet) return; return _auditWorktreeRemoval(entry); }
function logWorktreeRemovalDurable(entry) { if (autoAuditQuiet) return true; return _auditWorktreeRemovalDurable(entry); }
// sweep-cwd-realpath fix: the sweep's cwd legs judge with the SAME canonicalisation
// scripts/lib/dispatch-residue.js owns — every /proc/<pid>/cwd string gets a trailing
// " (deleted)" stripped and a realpath before the prefix test. dispatch-residue lazily
// requires this module (changePresentAtTip), so the require sits here at load time only
// through a lazy accessor below: no cycle is ever closed.
let _procCwdReal = null;
function procCwdReal(cwdRaw) {
  if (_procCwdReal === null) {
    try {
      // eslint-disable-next-line global-require
      const dr = require('./lib/dispatch-residue.js');
      _procCwdReal = typeof dr.procCwdReal === 'function' ? dr.procCwdReal : (p) => String(p || '').replace(/ \(deleted\)$/, '');
    } catch { _procCwdReal = (p) => String(p || '').replace(/ \(deleted\)$/, ''); }
  }
  return _procCwdReal(cwdRaw);
}
// The merged judgement is shared: scripts/lib/merged-status.js's isMerged. This script keeps only the
// reporting on top of it (which branch commit matched which target) and the one check the module
// documents it does not own: the reverse-apply revert check at the tip.
const mergedStatus = require('./lib/merged-status.js');

// An `unknown` seat subtree (campaign not found in the readable journal generations) may still
// belong to a parked, resumable campaign whose rows rotated out; no lock proves nothing about it.
// It is reaped only once its NEWEST file is older than this floor (--older-than-days overrides).
const UNKNOWN_SEAT_MIN_AGE_DAYS = 14;

const DISPATCH_BRANCH_RE = /^(hands|hetero|foreman)\//;
const SIZE_BUDGET_MS = 60 * 1000;
// An integrated dispatch branch younger than this is left alone: `worktree add -b` and a
// branch created ahead of its worktree both start integrated (tip == base).
const MIN_INTEGRATED_BRANCH_IDLE_S = 3600;
const orphanDirs = require('./lib/orphan-worktree-dirs');
const protectedPaths = require('./lib/protected-paths');
// Every deletion goes through the protected-list guard: an unreadable list
// refuses all four deletions, a hit on path/repo refuses the single item.
// One exception: `reap --worktree <path>` names the caller's own tree, so with
// a readable list it uses the unguarded rules (see removeManualWorktree).
const rawSafeDelete = require('./lib/safe-delete');
const safeDelete = protectedPaths.guardSafeDelete(rawSafeDelete);
const dispatchCopyGate = require('./lib/dispatch-copy-gate');
const tmpResidue = require('./lib/tmp-residue');
const orphanBackup = require('./lib/orphan-backup');
const AUTO_RESULT_NAME = 'autopilot-residue-auto.json';
const AUTO_DEADLINE_MS = 600000;

function usage(msg) {
  if (msg) process.stderr.write(`repo-residue-sweep: ${msg}\n`);
  process.stderr.write('usage: repo-residue-sweep.js dispatch-copies --root <dir>... [--copy <path>...] [--min-age-hours N] [--now <ISO>] [--task-states <file>] [--json] [--apply --yes]  |  scan|preserve|reap|close-session --repo <dir> [--session <sid>] [--integration-ref <ref>] [--out <dir>] [--worktree <path>]... [--yes] [--auto] [--delete-branches] [--delete-branch <name>]... [--keep-branch <name>]... [--sizes] [--tmpdir <dir>] [--preserve-dir <dir>] [--older-than-days N] [--orphan-root <dir> [--orphan-min-age-days N]] [--json] [--host-line [--copies-root <dir>]...]  |  preserve --root <dir> --out <dir> (orphan-dir backup, deletes nothing)  |  tmp --tmpdir <dir> [--older-than-days N] [--sizes] [--json] [--apply] [--yes]\n');
  process.exit(2);
}

function parseTmpArgs(argv) {
  const out = { cmd: 'tmp', repo: null, integrationRef: null, out: null, worktrees: [], yes: false, preserveDir: null, olderThanDays: 3, auto: false, sizes: false, session: null, tmpdir: null, deleteBranches: false, deadlineMs: null, orphanRoot: null, orphanMinAgeDays: null, dryRun: false, hostLine: false, roots: [], json: false, apply: false };
  for (let i = 1; i < argv.length; i += 1) {
    const k = argv[i];
    const need = () => { if (argv[i + 1] === undefined || argv[i + 1] === '') usage(`${k} needs a value`); i += 1; return argv[i]; };
    if (k === '--tmpdir') out.tmpdir = need();
    else if (k === '--older-than-days') { out.olderThanDays = Number(need()); if (!Number.isFinite(out.olderThanDays) || out.olderThanDays < 0) usage('--older-than-days must be a non-negative number'); }
    else if (k === '--sizes') out.sizes = true;
    else if (k === '--json') out.json = true;
    else if (k === '--apply') out.apply = true;
    else if (k === '--yes') out.yes = true;
    else if (k === '-h' || k === '--help') { process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n') + '\n'); process.exit(0); }
    else usage(`unknown argument: ${k}`);
  }
  if (out.apply && !out.yes) usage('--apply requires --yes');
  return out;
}

function parseArgs(argv) {
  if (argv[0] === 'tmp') return parseTmpArgs(argv);
  const out = { cmd: null, repo: null, integrationRef: null, out: null, worktrees: [], yes: false, preserveDir: null, olderThanDays: null, auto: false, sizes: false, session: null, tmpdir: null, deleteBranches: false, deleteBranchesOnly: [], keepBranches: [], deadlineMs: null, orphanRoot: null, orphanMinAgeDays: null, dryRun: false, hostLine: false, roots: [], copiesRoots: [], json: false, apply: false };
  const cmd = argv[0];
  if (!['scan', 'preserve', 'reap', 'close-session'].includes(cmd)) usage(`command must be scan|preserve|reap|close-session|tmp (got: ${cmd || ''})`);
  out.cmd = cmd;
  for (let i = 1; i < argv.length; i += 1) {
    const k = argv[i];
    const need = () => { if (argv[i + 1] === undefined) usage(`${k} needs a value`); i += 1; return argv[i]; };
    if (k === '--repo') out.repo = need();
    else if (k === '--integration-ref') out.integrationRef = need();
    else if (k === '--out') out.out = need();
    else if (k === '--worktree') out.worktrees.push(need());
    else if (k === '--session') out.session = need();
    else if (k === '--tmpdir') out.tmpdir = need();
    else if (k === '--yes') out.yes = true;
    else if (k === '--auto') out.auto = true;
    else if (k === '--dry-run') out.dryRun = true;
    else if (k === '--delete-branches') out.deleteBranches = true;
    else if (k === '--delete-branch') out.deleteBranchesOnly.push(need());
    else if (k === '--keep-branch') out.keepBranches.push(need());
    else if (k === '--sizes') out.sizes = true;
    else if (k === '--preserve-dir') out.preserveDir = need();
    else if (k === '--older-than-days') { out.olderThanDays = Number(need()); if (!Number.isFinite(out.olderThanDays) || out.olderThanDays < 0) usage('--older-than-days must be a non-negative number'); }
    else if (k === '--orphan-root') out.orphanRoot = need();
    else if (k === '--orphan-min-age-days') { out.orphanMinAgeDays = Number(need()); if (!Number.isFinite(out.orphanMinAgeDays) || out.orphanMinAgeDays < 0) usage('--orphan-min-age-days must be a non-negative number'); }
    else if (k === '--json') out.json = true;
    else if (k === '--host-line') out.hostLine = true;
    else if (k === '--root') out.roots.push(need());
    else if (k === '--copies-root') out.copiesRoots.push(need());
    else if (k === '--deadline-ms') { out.deadlineMs = Number(need()); if (!Number.isFinite(out.deadlineMs) || out.deadlineMs <= 0) usage('--deadline-ms must be a positive number'); }
    else if (k === '-h' || k === '--help') { process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').filter((l) => l.startsWith('//')).join('\n') + '\n'); process.exit(0); }
    else usage(`unknown argument: ${k}`);
  }
  if (!out.repo && cmd === 'close-session') out.repo = process.cwd();
  // --host-line and --root are host/ directory scans: no --repo needed. For preserve, --root
  // switches to the orphan-dir backup flow (runPreserveRoots); only --out may accompany it.
  if (out.copiesRoots.length && !out.hostLine) usage('--copies-root belongs to scan --host-line');
  if (out.hostLine || out.roots.length > 0) {
    if (cmd !== 'scan' && cmd !== 'preserve') usage('--host-line/--root belong to scan and preserve');
    if (out.repo) usage('--host-line/--root do not take --repo');
    if (out.hostLine && out.roots.length > 0) usage('--host-line and --root do not combine');
    if (cmd === 'preserve') {
      if (out.hostLine) usage('--host-line belongs to scan');
      if (!out.out) usage('preserve --root requires --out <dir>');
      if (out.sizes || out.orphanRoot !== null || out.orphanMinAgeDays !== null || out.auto || out.yes || out.dryRun || out.deleteBranches || out.deleteBranchesOnly.length || out.keepBranches.length || out.worktrees.length || out.session !== null || out.preserveDir !== null || out.olderThanDays !== null || out.tmpdir !== null || out.integrationRef) usage('preserve --root takes only --out and --json');
      return out;
    }
    if (out.sizes || out.orphanRoot !== null || out.orphanMinAgeDays !== null || out.auto || out.yes || out.dryRun || out.deleteBranches || out.deleteBranchesOnly.length || out.keepBranches.length || out.worktrees.length || out.session !== null || out.preserveDir !== null || out.olderThanDays !== null || out.out || out.tmpdir !== null || out.integrationRef) usage('--host-line/--root take only --json and --deadline-ms');
    return out;
  }
  if (!out.repo) usage('--repo is required');
  if (out.session !== null && cmd !== 'close-session') usage('--session belongs to close-session');
  if (cmd === 'close-session') {
    if (!out.session || !/^[A-Za-z0-9._-]+$/.test(out.session)) usage('close-session requires --session <sid> ([A-Za-z0-9._-]+)');
    if (out.auto || out.sizes || out.preserveDir !== null || out.olderThanDays !== null || out.out || out.worktrees.length || out.deleteBranchesOnly.length > 0 || out.keepBranches.length > 0) usage('close-session takes only --session --yes --delete-branches --repo --integration-ref --json');
  }
  if (out.deleteBranches && cmd !== 'reap' && cmd !== 'close-session') usage('--delete-branches belongs to reap and close-session');
  // The narrowing/exclusion names belong to reap (manual and --auto) only: scan, preserve and
  // close-session refuse them, and neither name opens deletion by itself (branchDeleteOn is unchanged).
  if ((out.deleteBranchesOnly.length > 0 || out.keepBranches.length > 0) && cmd !== 'reap') usage('--delete-branch/--keep-branch belong to reap');
  if (out.worktrees.length && cmd !== 'preserve' && !(cmd === 'reap' && !out.auto)) usage('--worktree belongs to preserve and to reap without --auto');
  if (cmd === 'preserve' && !out.out) usage('preserve requires --out <dir>');
  if (cmd === 'reap' && !out.yes && !out.dryRun) usage('reap requires --yes (or --dry-run with --auto)');
  if (out.dryRun && !(cmd === 'reap' && out.auto)) usage('--dry-run belongs to reap --auto');
  if (out.dryRun && out.yes) usage('--dry-run does not combine with --yes');
  if (out.auto && cmd !== 'reap') usage('--auto belongs to reap');
  if (out.tmpdir !== null && !out.auto) usage('--tmpdir belongs to reap --auto');
  if (out.auto && (out.preserveDir !== null || out.olderThanDays !== null)) usage('--auto does not combine with --preserve-dir or --older-than-days');
  if ((out.orphanRoot !== null || out.orphanMinAgeDays !== null) && cmd !== 'scan' && !(cmd === 'reap' && !out.auto)) usage('--orphan-root/--orphan-min-age-days belong to scan and to reap without --auto');
  if (out.orphanMinAgeDays !== null && out.orphanRoot === null) usage('--orphan-min-age-days needs --orphan-root');
  if (out.sizes && cmd !== 'scan') usage('--sizes belongs to scan');
  if (out.deadlineMs !== null && !(cmd === 'scan' || (cmd === 'reap' && out.auto))) usage('--deadline-ms belongs to scan and reap --auto');
  return out;
}

function git(repo, args, opts = {}) {
  // Process-level deadline guard: once the scan deadline has passed, no NEW git call is started —
  // the bound is one call in flight, and a call begun after expiry would break it even when the
  // caller checked the clock before its previous call. Callers treat a refused call as a failure
  // (ok:false) and stop: the loops break on their own deadline checks, and the report stays partial.
  // The refusal carries `deadline: true` so a caller that must answer (mustGit) can tell a deadline
  // from a git failure instead of aborting the run on what is a stop, not an error.
  if (activeDeadline && activeDeadline.over()) { activeDeadline.hit(activeDeadline.phase() || 'git'); return { ok: false, out: '', err: 'scan deadline passed: git call refused', status: null, deadline: true }; }
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', '-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }, ...opts });
  return { ok: r.status === 0, out: (r.stdout || '').replace(/\n$/, ''), err: (r.stdout === undefined ? String(r.error) : r.stderr || ''), status: r.status };
}
// Thrown when a mandatory (mustGit) lookup runs on an expired deadline. Not a git failure: the run
// stops on the deadline, keeps the rows completed so far and publishes the partial report.
class DeadlineExpiredError extends Error {
  constructor(message) { super(message); this.name = 'DeadlineExpiredError'; }
}
function mustGit(repo, args) {
  const r = git(repo, args);
  if (r.deadline) throw new DeadlineExpiredError(`git ${args.join(' ')} refused: ${r.err.trim()}`);
  if (!r.ok) throw new Error(`git ${args.join(' ')} failed: ${r.err.trim()}`);
  return r.out;
}

function lockHeld(lockPath) {
  // flock -n succeeding means nobody holds it; failing with 1 means held. Absent lock file = not held.
  if (!fs.existsSync(lockPath)) return false;
  const r = spawnSync('flock', ['-n', lockPath, 'true'], { encoding: 'utf8' });
  if (r.error) return null; // flock unavailable: unknowable
  return r.status !== 0;
}

function readMarker(dir) {
  const p = path.join(dir, '.autopilot-worktree');
  if (!fs.existsSync(p)) return null;
  const m = {};
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) m[line.slice(0, i)] = line.slice(i + 1);
  }
  return m;
}

function listWorktrees(repo) {
  const raw = mustGit(repo, ['worktree', 'list', '--porcelain']);
  const items = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), head: null, branch: null, bare: false, detached: false, locked: false, prunable: null }; items.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'bare') cur.bare = true;
    else if (line === 'detached') cur.detached = true;
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true;
    else if (line.startsWith('prunable')) cur.prunable = line.slice(8).trim() || 'prunable';
  }
  return items;
}

function isAncestor(repo, a, b) {
  const r = git(repo, ['merge-base', '--is-ancestor', a, b]);
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

// Whitespace-sensitive (verbatim) patch-id → commit shas for one rev range. null when git could not run.
const patchIdCache = new Map();
function patchIdMap(repo, range) {
  const key = `${repo}\0${range}`;
  if (patchIdCache.has(key)) return patchIdCache.get(key);
  const log = spawnSync('git', ['-C', repo, 'log', '--no-merges', '-p', '--pretty=format:%H', range], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (log.status !== 0) return null;
  const map = new Map();
  if (log.stdout && log.stdout.trim()) {
    const pid = spawnSync('git', ['patch-id', '--verbatim'], { input: log.stdout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (pid.status !== 0) return null;
    for (const line of (pid.stdout || '').split('\n')) {
      if (!line) continue;
      const [id, sha] = line.split(/\s+/);
      if (!id || !sha) continue;
      if (!map.has(id)) map.set(id, []);
      map.get(id).push(sha);
    }
  }
  patchIdCache.set(key, map);
  return map;
}

function stablePatchId(repo, sha) {
  const show = spawnSync('git', ['-C', repo, 'show', '--pretty=format:%H', '--patch', sha], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
  });
  if (show.status !== 0 || !show.stdout) return null;
  const pid = spawnSync('git', ['patch-id', '--verbatim'], { input: show.stdout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (pid.status !== 0 || !pid.stdout) return null;
  return pid.stdout.split(/\s+/)[0] || null;
}

// One judge for worktrees, branches and close-session, on top of the shared verdict.
// { integrated:true, basis:'ancestor' }
// { integrated:true, basis:'patch_id', matches:[{branch, target}] }
// { integrated:false } when the ref is known not to qualify
// null when the answer is unverifiable (the shared verdict's 'unknown')
//
// The verdict is scripts/lib/merged-status.js's isMerged: ancestry, or every commit patch-equivalent on
// the target (cherry-pick re-land or squash re-land), and for a patch-equal verdict the commit is named
// by some ref, so an unreachable twin of the target's tree is not "landed". This script keeps only the
// one thing that module documents it deliberately does NOT decide (its header, "What this module
// deliberately does NOT decide") and that this caller needs: whether the change was later REVERTED. A
// cherry-pick the target then reverted still patch-matches, so the library answers merged, while the
// branch's net diff no longer applies in reverse onto the target's tip — how changePresentAtTip sees it.
// That check is the only thing here allowed to turn the shared merged into unintegrated, and it is a
// guard because reap deletes on merged === true.
// The per-commit accounting is NOT such a guard: a squash re-land has N branch commits against one
// target commit, so there is nothing to pair, and an empty report must not read as "not landed".
function isIntegrated(repo, ref, integrationSha) {
  // Ancestor fast-path: a tip that is already an ancestor of the integration
  // ref is integrated by definition. Answering here keeps the cherry / log -p
  // patch-equivalence machinery (merged-status) out of the common case — a
  // named `reap --worktree` on a landed tree must not pay for it. A git
  // failure (null) falls through: merged-status then reports 'unknown'.
  if (isAncestor(repo, ref, integrationSha) === true) return { integrated: true, basis: 'ancestor' };
  const verdict = mergedStatus.isMerged(repo, ref, integrationSha);
  if (verdict.how === 'unknown') return null; // git could not answer: the unverifiable outcome
  if (!verdict.merged) return { integrated: false };
  if (verdict.how === 'ancestor') return { integrated: true, basis: 'ancestor' };
  const mb = git(repo, ['merge-base', integrationSha, ref]);
  // This verdict feeds a reap/delete path, so any git failure is unverifiable (null), never integrated.
  if (mb.status !== 0 && mb.status !== 1) return null;
  if (mb.status === 1 || !mb.out.trim()) return { integrated: false }; // no common ancestor
  const present = changePresentAtTip(repo, mb.out.trim(), ref, integrationSha);
  if (present === null) return null;
  if (present === false) return { integrated: false }; // reverted at the tip
  return { integrated: true, basis: 'patch_id', matches: patchMatches(repo, ref, integrationSha) };
}

// The per-commit accounting for a patch-equivalent verdict: [{branch, target}], one entry per branch
// commit whose patch-id pairs with a target commit, each target commit spent at most once.
// [] when the pairing cannot be drawn — a squash re-land (N branch commits, one target commit), an
// empty cherry range, an unreadable range, or a range past the reporting cap (see below). Reporting
// only: the verdict is already decided.
function patchMatches(repo, ref, integrationSha) {
  const mb = git(repo, ['merge-base', integrationSha, ref]);
  // Exit 1 is "no common ancestor"; any other failure is unverifiable. Either way the verdict stands.
  if (mb.status !== 0 || !mb.out.trim()) return [];
  // git cherry is only a set check and is not sufficient on its own: a later branch commit can share a
  // patch-id with an earlier one, and cherry still prints '-' for both. Binary content differences are
  // blocked by git cherry (a text patch-id only sees "Binary files differ"), so nobody should remove the
  // cherry check later.
  const cherry = git(repo, ['cherry', integrationSha, ref]);
  if (!cherry.ok) return [];
  const lines = cherry.out ? cherry.out.split('\n').filter(Boolean) : [];
  if (lines.length === 0) return []; // nothing to account for
  const branchShas = [];
  for (const line of lines) {
    const m = /^([+-]) ([0-9a-f]{7,64})\b/.exec(line);
    if (!m) return [];
    if (m[1] !== '-') return []; // a commit the target does not carry: no pairing to report
    branchShas.push(m[2]);
  }
  // Reporting cap, not a verdict gate: the pairing must not cost an unbounded `git log -p` over the
  // whole trunk range (this runs once per worktree and branch on big repos). Same window as
  // scripts/lib/merged-status.js: past 500 non-merge commits in the range, report no pairing.
  const range = `${mb.out.trim()}..${integrationSha}`;
  const count = git(repo, ['rev-list', '--count', '--no-merges', range]);
  if (!count.ok) return [];
  const n = Number(count.out.trim());
  if (!Number.isFinite(n) || n > 500) return [];
  const upstream = patchIdMap(repo, range);
  if (upstream === null) return [];
  // Per-call copies. The cache is shared across refs and must not be mutated.
  const remaining = new Map();
  for (const [id, shas] of upstream) remaining.set(id, shas.slice());
  const matches = [];
  for (const sha of branchShas) {
    const full = git(repo, ['rev-parse', '--verify', `${sha}^{commit}`]);
    if (!full.ok) return [];
    const id = stablePatchId(repo, full.out.trim());
    const pool = id ? remaining.get(id) : null;
    if (!pool || pool.length === 0) return [];
    matches.push({ branch: full.out.trim(), target: pool.shift() });
  }
  return matches;
}

// True when the branch's net change (base..ref) is still in the integration tip, i.e. a
// reverse-apply onto the tip tree succeeds; a later revert makes it fail. Uses a temp index.
function changePresentAtTip(repo, base, ref, tipSha) {
  const env = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
  const diff = spawnSync('git', ['-C', repo, 'diff', '--binary', '--full-index', base, ref], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env });
  if (diff.status !== 0) return null;
  if (!diff.stdout) return true;
  let dir = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-idx-'));
    const e2 = { ...env, GIT_INDEX_FILE: path.join(dir, 'index') };
    const rt = spawnSync('git', ['-C', repo, 'read-tree', tipSha], { encoding: 'utf8', env: e2 });
    if (rt.status !== 0) return null;
    const ap = spawnSync('git', ['-C', repo, 'apply', '--cached', '--check', '--reverse'], { input: diff.stdout, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: e2 });
    return ap.status === 0;
  } finally { if (dir) safeDelete.removeOwnScratch(dir); }
}

function assignIntegrated(row, verdict) {
  if (verdict === null) { row.integrated = null; return; }
  row.integrated = verdict.integrated === true;
  if (row.integrated) {
    row.integrated_by = verdict.basis;
    if (verdict.basis === 'patch_id') row.patch_id_matches = verdict.matches;
  }
}

// Recent activity protects unintegrated worktrees; integrated worktrees are judged first.
const RECENT_ACTIVITY_HOURS = 24;
function recentActivityHours() {
  const v = process.env.AUTOPILOT_RESIDUE_RECENT_HOURS;
  return v !== undefined && /^\d+(\.\d+)?$/.test(v) ? Number(v) : RECENT_ACTIVITY_HOURS;
}
// logs/HEAD mtime counts as activity, except when its newest entries are no-ops
// (old sha == new sha, e.g. `git reset` at HEAD run by a sweep tool): those rewrite
// the file without using the worktree and kept idle worktrees "recent" forever. Then
// the newest entry that moved HEAD stands in for the mtime.
function headLogStamp(file, stamps) {
  let text;
  let mtimeMs;
  try { text = fs.readFileSync(file, 'utf8'); mtimeMs = fs.statSync(file).mtimeMs; } catch { return; }
  const lines = text.split('\n').filter(Boolean);
  const parse = (l) => /^([0-9a-f]+) ([0-9a-f]+) .*> (\d+) [+-]\d{4}\t/.exec(l);
  const last = lines.length ? parse(lines[lines.length - 1]) : null;
  if (!last) { stamps.push(mtimeMs); return; }
  // The newest entry's own time bounds the mtime: a tool that rewrites the file without
  // adding an entry (reflog expire, a copy) left idle worktrees "recent" (fleet repo, 2026-12-12).
  if (last[1] !== last[2]) { stamps.push(Math.min(mtimeMs, Number(last[3]) * 1000)); return; }
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = parse(lines[i]);
    if (m && m[1] !== m[2]) { stamps.push(Number(m[3]) * 1000); return; }
  }
}

function recentActivityMs(repo, p, branch) {
  const stamps = [];
  const mt = (f) => { try { stamps.push(fs.statSync(f).mtimeMs); } catch { /* absent */ } };
  mt(p);
  const gd = git(p, ['rev-parse', '--absolute-git-dir']);
  if (gd.ok) {
    const dir = gd.out.trim();
    for (const f of ['HEAD', 'index']) mt(path.join(dir, f));
    headLogStamp(path.join(dir, 'logs', 'HEAD'), stamps);
  }
  if (branch) {
    const cd = git(p, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (cd.ok) {
      try {
        const first = fs.readFileSync(path.join(cd.out.trim(), 'logs', 'refs', 'heads', ...branch.split('/')), 'utf8').split('\n')[0];
        const m = /> (\d+) [+-]\d{4}\t/.exec(first);
        if (m) stamps.push(Number(m[1]) * 1000);
      } catch { /* no reflog */ }
    }
  }
  return stamps.length ? Math.max(...stamps) : null;
}

// `processDeadline`: the scan's soft deadline (Fleet-Task 01M9SEWDGX2VX7PZHN0W8Q1HAW). A monotonic
// clock; `over()` says the deadline has passed. `hit(phase)` logs the one stderr line on the first
// pass only, so a long run says once which phase swallowed the budget. The guard is installed in
// `activeDeadline` so `git()` refuses to START any call on an expired deadline: the bound is one
// call in flight, and a call that begins after the deadline would break it even when the loop that
// started it checked the clock before the previous call.
function processDeadline(ms, label = 'scan') {
  if (!(Number.isFinite(ms) && ms > 0)) return null;
  const t0 = process.hrtime.bigint();
  let logged = false;
  let currentPhase = null;
  return {
    phase: () => currentPhase,
    setPhase: (phase) => { currentPhase = phase; },
    over: () => Number(process.hrtime.bigint() - t0) / 1e6 > ms,
    // Floored: spawnSync rejects a fractional `timeout` outright, and measureSizes feeds this value
    // straight to it as the per-du budget.
    remainingMs: () => Math.floor(Math.max(0, ms - Number(process.hrtime.bigint() - t0) / 1e6)),
    hit: (phase) => { if (!logged) { logged = true; process.stderr.write(`repo-residue-sweep: ${label} deadline ${ms} ms reached after ${phase}\n`); } },
  };
}

// The scan's deadline while one is active, else null. Set in main() before the scan phases; read by
// git() as the process-level "do not start another call" guard.
let activeDeadline = null;

// residuec1-1224 #5: the superseded archive-release exception is gone.
// archiveSuperseded and the supersededPin expect it fed into deleteWorktree
// are removed: a superseded worktree whose commits are not on the remote
// mainline is LISTED ONLY, never deleted — the commit's only reference must
// survive until it is merged or preserved some other way.

function classifyWorktrees(repo, mainPath, integrationSha, deadline = null, onlyPaths = null) {
  const now = Date.now();
  const common = mustGit(mainPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const rows = [];
  for (const wt of listWorktrees(repo)) {
    const p = path.resolve(wt.path);
    if (onlyPaths && !onlyPaths.has(p)) continue;
    // Check BEFORE the row's git calls (status, the recent-activity family): the deadline may have
    // expired during the rev-parse above or during the previous row, and a new git call started on
    // an expired deadline would break the one-in-flight bound.
    if (deadline && deadline.over()) { deadline.hit('classifyWorktrees'); break; }
    if (p === mainPath) continue;
    const row = { path: p, branch: wt.branch, head: wt.head, class: null, dirty_lines: null, lock_held: null, marker: null, age_days: null, integrated: null, reason: '' };
    if (!fs.existsSync(p)) { row.class = 'missing-dir'; row.reason = wt.prunable || 'directory absent'; rows.push(row); continue; }
    row.expected_gitdir = expectedGitdir(common, p);
    if (!row.expected_gitdir || !gitfileIntact(p, row.expected_gitdir)) { row.class = 'tampered'; row.reason = 'gitfile_repointed'; rows.push(row); continue; }
    row.marker = readMarker(p);
    row.marker_strict = parseSchema2Marker(path.join(p, '.autopilot-worktree'));
    row.lock_held = lockHeld(path.join(p, '.autopilot-worktree.lock'));
    let ageMs = null;
    if (row.marker && /^\d+$/.test(row.marker.created_at || '')) ageMs = now - Number(row.marker.created_at) * 1000;
    else { try { ageMs = now - fs.statSync(p).mtimeMs; } catch { ageMs = null; } }
    row.age_days = ageMs === null ? null : Math.round(ageMs / 864000) / 100;
    if (row.lock_held === true) { row.class = 'live'; row.reason = 'worktree lock is held by a running rail'; rows.push(row); continue; }
    // A lock file whose state cannot be measured (no flock binary) is not "not held": the
    // worktree is unverifiable and reap never touches that class.
    if (row.lock_held === null) { row.class = 'unverifiable'; row.reason = 'lock file present but flock unavailable: liveness unknowable'; rows.push(row); continue; }
    const st = autoCleanStatus(p);
    if (st.why === 'status_unreadable') { row.class = 'unverifiable'; row.reason = st.offenders.join(', '); rows.push(row); continue; }
    row.dirty_lines = st.offenders.length;
    const successor = row.marker_strict && row.marker_strict.valid && row.marker_strict.superseded_by;
    if (successor && successor !== row.branch) {
      const ref = git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${successor}^{commit}`]);
      row.superseded_integrated = ref.ok && isAncestor(repo, ref.out, integrationSha) === true;
    }
    if (!st.clean) { row.class = 'dirty'; row.reason += `${row.dirty_lines} uncommitted path(s)`; rows.push(row); continue; }
    if (wt.head) assignIntegrated(row, isIntegrated(repo, wt.head, integrationSha));
    const rh = recentActivityHours();
    if (row.integrated !== null && row.integrated_by !== 'ancestor' && !row.superseded_integrated && rh > 0) {
      const last = recentActivityMs(repo, p, wt.branch);
      if (last !== null && now - last < rh * 3600 * 1000) { row.class = 'live'; row.reason += `recent activity (under ${rh}h): in use, not a leftover`; rows.push(row); continue; }
    }
    if (row.integrated === null) { row.class = 'unverifiable'; row.reason += 'merge-base could not run'; }
    else if (row.integrated) {
      row.class = 'clean-integrated';
      row.reason += row.integrated_by === 'patch_id' ? 'every commit matches the integration ref by patch-id' : 'HEAD is an ancestor of the integration ref';
    }
    else { row.class = 'clean-unintegrated'; row.reason += 'clean, but HEAD is not integrated'; }
    rows.push(row);
  }
  return rows;
}

function classifyBranches(repo, worktrees, integrationSha, integrationBranch, deadline = null) {
  const raw = mustGit(repo, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(committerdate:unix)', 'refs/heads']);
  const checkedOut = new Map();
  for (const w of worktrees) if (w.branch) checkedOut.set(w.branch, w.path);
  const mainBranch = integrationBranch;
  const rows = [];
  for (const line of raw ? raw.split('\n') : []) {
    // Check BEFORE the row's git calls (isIntegrated, rev-list): the deadline may have expired
    // during the opening for-each-ref or the previous row.
    if (deadline && deadline.over()) { deadline.hit('classifyBranches'); break; }
    const [name, tip, date] = line.split('\0');
    if (!name) continue;
    const row = { branch: name, tip, last_commit_unix: Number(date) || null, class: null, ahead: null, checked_out_in: checkedOut.get(name) || null, integrated: null };
    if (name === mainBranch) { row.class = 'integration-ref'; rows.push(row); continue; }
    assignIntegrated(row, isIntegrated(repo, tip, integrationSha));
    const ahead = git(repo, ['rev-list', '--count', `${integrationSha}..${tip}`]);
    row.ahead = ahead.ok ? Number(ahead.out) : null;
    if (row.checked_out_in) row.class = 'checked-out';
    else if (row.integrated === null) row.class = 'unverifiable';
    else row.class = row.integrated ? 'integrated' : 'unintegrated';
    rows.push(row);
  }
  return rows;
}

function newestMtimeMs(p) {
  let newest = 0;
  const walk = (q) => {
    let st; try { st = fs.lstatSync(q); } catch { return; }
    if (st.mtimeMs > newest) newest = st.mtimeMs;
    if (st.isDirectory()) { let names = []; try { names = fs.readdirSync(q); } catch { return; } for (const n of names) walk(path.join(q, n)); }
  };
  walk(p);
  return newest;
}

function classifyFinalPanelSeats(mainPath, worktrees, olderThanDays) {
  const common = git(mainPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!common.ok) return { root: null, rows: [] };
  const root = path.join(common.out, 'autopilot', 'final-panel-seats');
  if (!fs.existsSync(root)) return { root, rows: [] };
  const events = seatStore.campaignLastEvents(path.join(common.out, 'autopilot', 'implementation-campaign.jsonl'));
  const lockUnknown = worktrees.some((w) => w.lock_held === true || w.lock_held === null);
  const now = Date.now();
  const rows = [];
  let names;
  try { names = fs.readdirSync(root).sort(); } catch { return { root, rows: [] }; }
  for (const name of names) {
    const p = path.join(root, name);
    let st; try { st = fs.lstatSync(p); } catch { continue; }
    const row = { campaign_id: name, path: p, class: null, age_days: Math.round((now - (st.isDirectory() ? newestMtimeMs(p) : st.mtimeMs)) / 864000) / 100, lock_held_elsewhere: lockUnknown, unknown_min_age_days: UNKNOWN_SEAT_MIN_AGE_DAYS, decision: 'keep', decision_reason: '', reason: '' };
    if (!st.isDirectory() || !seatStore.isPlainCampaignToken(name)) { row.class = 'unsafe-name'; row.reason = 'not a plain campaign-token directory'; row.decision_reason = row.reason; rows.push(row); continue; }
    if (events === null) { row.class = 'unverifiable'; row.reason = 'campaign journal unreadable'; row.decision_reason = row.reason; rows.push(row); continue; }
    const type = events.get(name);
    if (type === undefined) { row.class = 'unknown'; row.reason = 'campaign not journaled'; }
    else if (seatStore.TERMINAL_EVENT_TYPES.has(type)) { row.class = 'terminal'; row.reason = `last event ${type}`; }
    else { row.class = 'active'; row.reason = `last event ${type}: resumable, artifacts kept`; }
    const tooYoungFor = (floor) => floor !== null && row.age_days < floor;
    if (row.class === 'terminal') {
      if (tooYoungFor(olderThanDays)) row.decision_reason = `younger than ${olderThanDays} days`;
      else { row.decision = 'reap'; row.decision_reason = row.reason; }
    } else if (row.class === 'unknown') {
      const floor = olderThanDays !== null ? olderThanDays : UNKNOWN_SEAT_MIN_AGE_DAYS;
      if (lockUnknown) row.decision_reason = 'live_lock_held: a rail may own this campaign; journal not found';
      else if (row.age_days < floor) row.decision_reason = olderThanDays !== null ? `younger than ${olderThanDays} days` : `younger than the ${UNKNOWN_SEAT_MIN_AGE_DAYS}-day unknown-subtree floor (may be a parked campaign whose journal rotated out)`;
      else { row.decision = 'reap'; row.decision_reason = `journal not found, no live lock, newest file ${row.age_days} days old`; }
    } else row.decision_reason = row.reason;
    rows.push(row);
  }
  return { root, rows };
}

function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function safeName(p) { const n = p.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '').slice(-120); return n || crypto.createHash('sha256').update(p).digest('hex').slice(0, 16); }

// Verify a patch applies to the worktree's HEAD tree in a scratch index (never the live index).
function patchAppliesToHead(wt, head, patchPath, cached) {
  if (fs.statSync(patchPath).size === 0) return true;
  let scratchDir = null;
  try {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-sweep-idx-'));
    const tmpIndex = path.join(scratchDir, 'index');
    const rt = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', wt, 'read-tree', head], { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: tmpIndex } });
    if (rt.status !== 0) return false;
    const args = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', wt, 'apply', '--check', '--cached', patchPath];
    const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: tmpIndex } });
    // an unstaged patch is relative to the INDEX (staged) state; checking it against HEAD can
    // legitimately fail when staged hunks overlap. Fall back: staged+unstaged combined = HEAD..worktree.
    if (r.status !== 0 && !cached) return null;
    return r.status === 0;
  } finally { if (scratchDir) safeDelete.removeOwnScratch(scratchDir); }
}

function preserveWorktree(repo, row, outRoot) {
  const wt = row.path;
  const name = `${safeName(path.basename(wt))}-${(row.head || 'nohead').slice(0, 12)}`;
  const dir = path.join(outRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  const parts = {};
  const write = (file, args) => {
    const r = git(wt, args);
    if (!r.ok) { parts[file] = { ok: false, error: r.err.trim() }; return null; }
    const p = path.join(dir, file);
    fs.writeFileSync(p, r.out ? `${r.out}\n` : '');
    parts[file] = { ok: true, bytes: fs.statSync(p).size, sha256: sha256File(p) };
    return p;
  };
  const staged = write('staged.patch', ['diff', '--binary', '--cached', '--no-color']);
  const unstaged = write('unstaged.patch', ['diff', '--binary', '--no-color']);
  const combined = write('head-to-worktree.patch', ['diff', '--binary', '--no-color', 'HEAD']);
  let verified = true;
  if (staged) { const v = patchAppliesToHead(wt, row.head, staged, true); parts['staged.patch'].applies_to_head = v; if (v !== true) verified = false; }
  if (combined) { const v = patchAppliesToHead(wt, row.head, combined, true); parts['head-to-worktree.patch'].applies_to_head = v; if (v !== true) verified = false; }
  if (unstaged) parts['unstaged.patch'].note = 'relative to the index; head-to-worktree.patch is the verified whole';
  // untracked files: list from git, archive with tar, list the archive back
  const untracked = listUntracked(wt);
  let untrackedDigests = null;
  if (untracked === null) { parts['untracked.tar'] = { ok: false, error: 'git ls-files --others failed' }; verified = false; }
  else if (untracked.length > 0) {
    const listFile = path.join(dir, 'untracked.list');
    fs.writeFileSync(listFile, untracked.join('\0'));
    const tarPath = path.join(dir, 'untracked.tar');
    const t = spawnSync('tar', ['-C', wt, '--null', '-T', listFile, '-cf', tarPath], { encoding: 'utf8' });
    if (t.status !== 0) { parts['untracked.tar'] = { ok: false, error: (t.stderr || String(t.error)).trim() }; verified = false; }
    else {
      const back = spawnSync('tar', ['-tf', tarPath], { encoding: 'utf8' });
      const names = back.status === 0 ? back.stdout.split('\n').filter(Boolean) : [];
      const missing = untracked.filter((f) => !names.includes(f) && !names.includes(`./${f}`));
      parts['untracked.tar'] = { ok: missing.length === 0, count: untracked.length, bytes: fs.statSync(tarPath).size, sha256: sha256File(tarPath), missing };
      if (missing.length) verified = false;
    }
  } else parts['untracked.tar'] = { ok: true, count: 0 };
  // Per-file digests of every untracked path: `git diff HEAD` never sees untracked files and the
  // tar's own sha256 does not change when a NEW untracked file appears later, so reap re-derives
  // this inventory and refuses on any difference (review round 2, 2026-09-13).
  if (untracked !== null) untrackedDigests = untrackedInventory(wt, untracked);
  const manifest = { schema: 'repo-residue-preserve/2', worktree: wt, branch: row.branch, head: row.head, dirty_lines: row.dirty_lines, preserved_at: new Date().toISOString(), parts, untracked_inventory: untrackedDigests, preserved: verified && untrackedDigests !== null };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, preserved: verified, manifest };
}

function listUntracked(wt) {
  const unt = git(wt, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!unt.ok) return null;
  return unt.out.split('\0').filter((f) => f && f !== '.autopilot-worktree' && f !== '.autopilot-worktree.lock').sort();
}
// {path: sha256} for every untracked path; a directory entry or unreadable file is recorded as such.
function untrackedInventory(wt, untracked) {
  const inv = {};
  for (const f of untracked) {
    const p = path.join(wt, f);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) inv[f] = `symlink:${fs.readlinkSync(p)}`;
      else if (st.isFile()) inv[f] = sha256File(p);
      else inv[f] = `type:${st.mode.toString(8)}`;
    } catch { return null; }
  }
  return inv;
}

function findPreserveRecord(preserveDir, row) {
  if (!preserveDir || !fs.existsSync(preserveDir)) return null;
  for (const d of fs.readdirSync(preserveDir)) {
    const mp = path.join(preserveDir, d, 'manifest.json');
    if (!fs.existsSync(mp)) continue;
    let m; try { m = JSON.parse(fs.readFileSync(mp, 'utf8')); } catch { continue; }
    if (m.worktree === row.path && m.head === row.head && m.preserved === true) {
      // re-verify the bytes now: a manifest is a claim, the sha256 is the check
      for (const [file, part] of Object.entries(m.parts || {})) {
        if (part && part.sha256) { const p = path.join(preserveDir, d, file); if (!fs.existsSync(p) || sha256File(p) !== part.sha256) return { dir: path.join(preserveDir, d), valid: false, why: `${file} sha256 mismatch or missing` }; }
      }
      // the worktree must not have changed since: same dirty inventory digest
      const st = git(row.path, ['diff', '--binary', '--no-color', 'HEAD']);
      const cur = crypto.createHash('sha256').update(st.ok ? `${st.out}\n` : 'x').digest('hex');
      const rec = m.parts['head-to-worktree.patch'] && m.parts['head-to-worktree.patch'].sha256;
      if (!st.ok || cur !== rec) return { dir: path.join(preserveDir, d), valid: false, why: 'worktree changed since it was preserved' };
      // untracked inventory: names AND contents, re-derived now
      if (!m.untracked_inventory || typeof m.untracked_inventory !== 'object') return { dir: path.join(preserveDir, d), valid: false, why: 'preserve record has no untracked inventory (pre-v2 record); re-run preserve' };
      const nowList = listUntracked(row.path);
      const nowInv = nowList === null ? null : untrackedInventory(row.path, nowList);
      if (nowInv === null) return { dir: path.join(preserveDir, d), valid: false, why: 'untracked inventory could not be re-derived' };
      const a = JSON.stringify(Object.entries(m.untracked_inventory).sort());
      const b = JSON.stringify(Object.entries(nowInv).sort());
      if (a !== b) return { dir: path.join(preserveDir, d), valid: false, why: 'untracked files changed since it was preserved' };
      return { dir: path.join(preserveDir, d), valid: true };
    }
  }
  return null;
}

// ------------------------------------------------------------------ marker grammar
// Mirrors _wt_read_schema2_marker (scripts/lib/worktree-reap.sh) exactly: every line is one
// allowed key, each key at most once, the 7 required keys present, and the optional retention
// keys in one of the accepted shapes. hooks/tests/repo-residue-auto.test.sh runs both parsers
// over the same fixtures so they cannot drift.
const MARKER_REQUIRED = ['created_at', 'branch', 'base_sha', 'run_id', 'root_run_id', 'loop_id', 'schema'];
const MARKER_OPTIONAL = ['retention', 'retention_owner', 'retention_reason_sha256', 'retention_expires_at', 'retention_reason', 'superseded_by'];
function parseSchema2Marker(file) {
  const bad = (why) => ({ valid: false, why });
  let st;
  try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink()) return bad('marker is not a regular file');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return bad('marker not owned by this user');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return bad('marker unreadable'); }
  if (!text.endsWith('\n')) return bad('last line has no newline');
  const kv = {};
  for (const line of text.slice(0, -1).split('\n')) {
    const i = line.indexOf('=');
    const key = i > 0 ? line.slice(0, i) : null;
    if (!key || !(MARKER_REQUIRED.includes(key) || MARKER_OPTIONAL.includes(key))) return bad(`unexpected line: ${line.slice(0, 40)}`);
    if (Object.prototype.hasOwnProperty.call(kv, key)) return bad(`duplicate key ${key}`);
    kv[key] = line.slice(i + 1);
  }
  for (const k of MARKER_REQUIRED) if (!Object.prototype.hasOwnProperty.call(kv, k)) return bad(`missing ${k}`);
  const has = (k) => Object.prototype.hasOwnProperty.call(kv, k);
  if (kv.schema !== '2') return bad('schema is not 2');
  if (!/^[0-9]+$/.test(kv.created_at)) return bad('created_at');
  if (!/^[0-9a-f]{40,64}$/.test(kv.base_sha)) return bad('base_sha');
  for (const k of ['run_id', 'root_run_id', 'loop_id']) if (!/^[A-Za-z0-9._-]+$/.test(kv[k])) return bad(k);
  const retention = has('retention') ? kv.retention : '';
  if (retention === 'lease') {
    if (!has('retention_owner') || !has('retention_reason_sha256') || !has('retention_expires_at')) return bad('incomplete lease');
    if (has('retention_reason')) return bad('lease carries retention_reason');
    if (!/^[A-Za-z0-9._-]+$/.test(kv.retention_owner)) return bad('retention_owner');
    if (!/^[0-9a-f]{64}$/.test(kv.retention_reason_sha256)) return bad('retention_reason_sha256');
    if (!/^[0-9]+$/.test(kv.retention_expires_at)) return bad('retention_expires_at');
  } else {
    if (retention !== '' && retention !== 'inspect') return bad('retention value');
    if (has('retention_owner') || has('retention_reason_sha256')) return bad('lease field without lease');
    if (has('retention_reason') !== has('retention_expires_at')) return bad('retention_reason and retention_expires_at travel together');
    if (has('retention_reason')) {
      if (!/^[a-z0-9_]+$/.test(kv.retention_reason)) return bad('retention_reason');
      if (!/^[0-9]+$/.test(kv.retention_expires_at)) return bad('retention_expires_at');
    }
  }
  if (has('superseded_by') && spawnSync('git', ['check-ref-format', '--branch', kv.superseded_by], { encoding: 'utf8' }).status !== 0) return bad('superseded_by');
  const ref = spawnSync('git', ['check-ref-format', '--branch', kv.branch], { encoding: 'utf8' });
  if (ref.status !== 0) return bad('branch name');
  return {
    valid: true,
    lease: retention === 'lease',
    created_at: Number(kv.created_at),
    branch: kv.branch,
    superseded_by: kv.superseded_by || null,
    run_id: kv.run_id,
    root_run_id: kv.root_run_id,
    retention_reason: has('retention_reason') ? kv.retention_reason : null,
    retention_expires_at: has('retention_expires_at') ? Number(kv.retention_expires_at) : null,
  };
}

// ------------------------------------------------------------------ liveness and campaign signals
// worktreeInUse: THE single definition of "a process is using this worktree", shared by every path that can delete
// one (scan classification, needs-human list, manual reap, auto reap, close-session). Signals read per process
// (scan table, class "a process depends on a directory"):
//   cwd            /proc/<pid>/cwd       the process stands in it
//   exe            /proc/<pid>/exe       the binary itself lives there
//   maps           /proc/<pid>/maps      a file mmap'd from there (libraries, a node binary copy, JIT'd sources)
//   cmdline        /proc/<pid>/cmdline   every argument taken as a path (absolute, or relative to the process's cwd;
//                                        `--opt=/path` too), realpath'd. This is the hub case: `node <worktree>/x.js`
//                                        with the cwd elsewhere has the SYSTEM node as exe, and the script is read then
//                                        closed, so neither exe, maps nor fd shows it; only the argument does.
//   fd             /proc/<pid>/fd/*      a file held open there
//   root           /proc/<pid>/root      a chroot into it
// NOT read: the environment (/proc/<pid>/environ). PWD/OLDPWD/NODE_PATH style values are inherited from the parent
// shell and are routinely stale (every shell started from a since-removed worktree carries it), so they would flag
// processes that no longer depend on the directory, while the loads that do matter are already seen via cmdline,
// maps and fd. The sweep's own pid is skipped for cmdline and fd only (its arguments name the target worktree).
// Unreadable /proc is UNKNOWN, and unknown is treated as in use (never cleanable): a missing or empty proc root,
// or a cwd read that fails for a pid of this user (real or effective uid from /proc/<pid>/status; status itself
// unreadable counts too). ENOENT/ESRCH, zombies (State Z) and kernel threads are not liveness. Another user's
// unreadable cwd is normal and is only counted (proc_unreadable_other_uid), never unknown. A same-uid
// process whose status Name is exactly systemd, (sd-pam), ssh-agent, sshd, sshd-session, or gpg-agent
// is counted in proc_unreadable_system and is not unknown. Identity is uid only.
// The proc root is injectable (AUTOPILOT_RESIDUE_PROC_ROOT) so tests can simulate an unreadable or odd /proc.
function procRootDir() { return process.env.AUTOPILOT_RESIDUE_PROC_ROOT || '/proc'; }
let lastProcMeta = { unknown: false, proc_error: null, proc_unreadable_other_uid: 0, proc_unreadable_system: 0 };
// One pass over /proc, shared by every worktree of a scan: null when unreadable, else { items: [{pid, via, file}] }.
// sweep-cwd-realpath fix: the cwd side of every item is canonicalised through the shared
// procCwdReal (strip " (deleted)" + realpath) BEFORE worktreeInUse compares it, exactly like the
// cmdline side's realpath above: a registered path carrying a symlink component must still see
// the kernel-resolved cwd as standing inside it.
function readProcUse() {
  const root = procRootDir();
  const classified = classifyProc(root);
  lastProcMeta = classified.meta;
  let pids;
  try { pids = fs.readdirSync(root).filter((n) => /^[0-9]+$/.test(n)); } catch { return null; }
  if (pids.length === 0) return null;
  const cwdMap = classified.cwds;
  const items = [];
  let readable = 0;
  const clean = (p) => p.replace(/ \(deleted\)$/, '');
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  for (const pid of pids) {
    const numPid = Number(pid);
    const me = numPid === process.pid;
    const add = (via, file) => items.push({ pid: numPid, via, file });
    const cwdRaw = cwdMap.has(numPid) ? cwdMap.get(numPid) : null;
    const cwd = cwdRaw !== null ? procCwdReal(cwdRaw) : null;
    if (cwd !== null && cwd !== '') { readable++; add('cwd', cwd); }
    for (const via of ['exe', 'root']) {
      try {
        const t = clean(fs.readlinkSync(`${root}/${pid}/${via}`)); readable++;
        if (via !== 'root' || t !== '/') add(via, t);
      } catch { /* gone, or not readable by us */ }
    }
    try {
      for (const line of fs.readFileSync(`${root}/${pid}/maps`, 'utf8').split('\n')) {
        const i = line.indexOf('/');
        if (i > 0) add('maps', clean(line.slice(i).trim()));
      }
      readable++;
    } catch { /* gone, or not readable by us */ }
    if (me) continue;
    try {
      const args = fs.readFileSync(`${root}/${pid}/cmdline`, 'utf8').split('\0').filter((x) => x !== '');
      readable++;
      for (const arg of args) {
        const cands = [arg]; const eq = arg.indexOf('=');
        if (eq > 0 && arg.startsWith('-')) cands.push(arg.slice(eq + 1));
        for (const c of cands) {
          if (c.startsWith('/')) add('cmdline', real(c));
          else if (cwd !== null && c !== '' && !c.startsWith('-')) add('cmdline', real(path.resolve(cwd, c)));
        }
      }
    } catch { /* gone, or not readable by us */ }
    try {
      for (const fd of fs.readdirSync(`${root}/${pid}/fd`)) {
        try { const t = clean(fs.readlinkSync(`${root}/${pid}/fd/${fd}`)); if (t.startsWith('/')) add('fd', t); } catch { /* closed meanwhile */ }
      }
      readable++;
    } catch { /* gone, or not readable by us */ }
  }
  if (readable === 0) return null;
  return { items, unknown: classified.meta.unknown === true };
}
// -> { busy: false } | { busy: true, unknown: true, why } | { busy: true, pid, via, file, why }
function worktreeInUse(procs, dir) {
  if (procs === null) {
    return { busy: true, unknown: true, why: 'process table unreadable: cannot tell whether a process uses it', proc_error: lastProcMeta.proc_error || null };
  }
  let real = dir; try { real = fs.realpathSync(dir); } catch { /* missing */ }
  real = real.replace(/\/+$/, '');
  for (const it of procs.items) {
    const c = it.file.replace(/\/+$/, '');
    if (c === real || c.startsWith(`${real}/`)) return { busy: true, unknown: false, pid: it.pid, via: it.via, file: it.file, why: `in use by pid ${it.pid} (${it.via}: ${it.file})` };
  }
  if (procs.unknown) return { busy: true, unknown: true, why: 'process table unreadable: cannot tell whether a process uses it', proc_error: lastProcMeta.proc_error || null };
  return { busy: false };
}
// a fresh look right before a deletion (the scan may be seconds old)
function busyNow(dir) { return worktreeInUse(readProcUse(), dir); }

// Once per run. blockOnSeatTable is set for reap --auto and close-session: an unreadable
// seat table then refuses every worktree-directory delete. Proc and git-lock are re-read
// inside removalHold at the moment of the delete.
let removalCtx = { seats: { ok: true, members: [] }, blockOnSeatTable: false };
function holdNow(dir, repo) {
  return removalHold(dir, {
    repo, seats: removalCtx.seats, procRoot: procRootDir(), blockOnSeatTable: removalCtx.blockOnSeatTable,
  });
}
function refuseHeld(dir, repo) {
  const hold = holdNow(dir, repo);
  if (!hold.hold) return null;
  return hold;
}

// Process-group / session leg of "no process uses the worktree" (PM ruling g2 (a), plan
// project/plans/2026-12-17-worktree-lifecycle.md): a child dispatched from the worktree's rail
// shares its PGID (and usually its SID). When the rail parent is dead but a child of the same
// group/session still lives, a pid-cwd-only judgement reads "idle" and would delete work under
// a running child. The identity guarded is the run family the marker's residue record
// (<common>/autopilot/residue/<run_id>.json) REGISTERED at closeout (run_pgid / run_sid: closeout
// runs inside the run's own family, and its pgid survives the leader's death) — never this
// process's ancestry: the sweep runs from any family (the SessionStart hook, a rail), and an
// ancestor walk would judge every marker "in use". Fail-closed rules (proc-unreadable-idle +
// unregistered-cwd-idle fixes, Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ): an unreadable /proc is
// ALWAYS busy (registered ids or not); a record with NO usable registration is ALWAYS busy
// (unregistered_process_group — "nothing inside, nothing registered" is exactly the defect the
// plan refuses); /proc/<pid>/stat that cannot be read for a LIVE pid (listed in readdir) is
// unreadable = busy; only a gone pid (ENOENT) is not a liveness signal. A kernel thread legally
// carries pgrp=0/sid=0, so those are NOT parse failures. Processes whose cwd is inside the
// directory never count here: the cwd leg already judged them.
// Judged from a readProcSnapshot() taken once per run (the per-worktree /proc re-scan of ~33k
// pids was pure cost on a busy host; the snapshot is one readdir + readlink + stat per pid).
// `snapshot` opts in; without it the function reads /proc itself (the re-check call sites keep
// their fresh read). Semantics are unchanged: same fail-closed rules, same verdicts.
function processGroupBusy(dir, procRoot, registered, snapshot = null) {
  const root = procRoot || '/proc';
  const self = new Set([process.pid, process.ppid]);
  // statOf returns: { pgid, sid } | 'gone' (ENOENT: the pid left the listing) | 'unreadable'.
  // /proc/<pid>/stat fields after the comm field: [0] state, [1] ppid, [2] pgrp, [3] session.
  const statOf = (pid) => {
    let text = null;
    if (snapshot) {
      const ent = snapshot.get(pid);
      if (!ent) return 'gone'; // not in the snapshot listing: the pid left between readdir and judgement
      text = ent.stat;
      if (text == null) {
        // Same ENOENT-vs-unreadable split the fresh read below makes: a pid that vanished
        // between the snapshot readdir and its stat read is NOT a liveness signal; any other
        // error means the table was unreadable and we fail closed.
        return ent.statErr === 'ENOENT' ? 'gone' : 'unreadable';
      }
    } else {
      try {
        text = fs.readFileSync(`${root}/${pid}/stat`, 'utf8');
      } catch (e) {
        return e && e.code === 'ENOENT' ? 'gone' : 'unreadable';
      }
    }
    const close = text.lastIndexOf(')');
    if (close < 0) return 'unreadable'; // malformed: cannot parse, but the pid exists
    const fields = text.slice(close + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    const sid = Number(fields[3]);
    if (!Number.isSafeInteger(pgid) || pgid < 0 || !Number.isSafeInteger(sid) || sid < 0) return 'unreadable';
    return { pgid, sid };
  };
  let procReadable = true;
  let pids = [];
  if (snapshot) {
    if (snapshot.procUnknown) return { busy: true, unknown: true, pids: [], why: 'proc_unavailable' };
    // An EMPTY snapshot is ambiguous: /proc legitimately has zero process entries only when the
    // read failed, and a failed read fails closed (finding 3). A non-empty snapshot is readable.
    procReadable = snapshot.size > 0;
    pids = [...snapshot.keys()].map(String);
  } else {
    try { pids = fs.readdirSync(root).filter((n) => /^[0-9]+$/.test(n)); } catch { procReadable = false; }
  }
  if (!procReadable) return { busy: true, unknown: true, pids: [] }; // cannot measure the group at all (finding 3)
  // sweep-cwd-realpath fix: BOTH sides of the prefix test are canonical before comparison.
  // The recorded worktree path may carry a symlink component (registered via a link path),
  // while /proc/<pid>/cwd is kernel symlink-resolved: comparing the raw strings hides a
  // live process standing in the canonical directory. " (deleted)" is stripped and both
  // sides realpath'd through the shared procCwdReal (scripts/lib/dispatch-residue.js).
  const real = (() => { try { return fs.realpathSync(dir); } catch { return dir; } })().replace(/\/+$/, '');
  const inside = [];
  for (const pid of pids) {
    const numPid = Number(pid);
    if (self.has(numPid)) continue;
    try {
      const cwdRaw = snapshot ? (snapshot.get(numPid) || {}).cwd : fs.readlinkSync(`${root}/${pid}/cwd`);
      if (!cwdRaw) continue;
      const cwd = procCwdReal(cwdRaw).replace(/\/+$/, '');
      if (cwd === real || cwd.startsWith(`${real}/`)) inside.push(numPid);
    } catch { /* gone or hidden */ }
  }
  // The identities to guard: the registered run family. No usable registration = busy, always
  // (unregistered-cwd-idle fix): the leg can never fall back to "idle" on an unregistered record.
  if (!registered || !Number.isSafeInteger(registered.pgid) || !Number.isSafeInteger(registered.sid)) {
    return { busy: true, unknown: false, pids: [], why: 'unregistered_process_group' };
  }
  const ids = new Set([`pgid:${registered.pgid}`, `sid:${registered.sid}`]);
  const live = [];
  const insideSet = new Set(inside);
  for (const pid of pids) {
    const numPid = Number(pid);
    if (self.has(numPid) || insideSet.has(numPid)) continue;
    const st = statOf(numPid);
    if (st === 'gone') continue; // the pid left the listing between readdir and stat: not evidence of liveness
    if (st === 'unreadable') return { busy: true, unknown: true, pids: [], why: 'proc_unreadable' }; // finding 3: a LIVE pid whose stat cannot be read keeps the tree
    if (ids.has(`pgid:${st.pgid}`) || ids.has(`sid:${st.sid}`)) live.push(numPid);
  }
  return { busy: live.length > 0, unknown: false, pids: live.sort((a, b) => a - b), why: live.length > 0 ? 'live_process_group' : '' };
}

function loadCampaignSignal(commonDir) {
  const unresolved = new Set();
  const why = [];
  const events = seatStore.campaignLastEvents(path.join(commonDir, 'autopilot', 'implementation-campaign.jsonl'));
  if (events === null) why.push('campaign journal unreadable');
  else for (const [id, type] of events) if (!seatStore.TERMINAL_EVENT_TYPES.has(type)) unresolved.add(id);
  const missionRoot = path.join(commonDir, 'autopilot', 'mission');
  const regPath = path.join(missionRoot, 'registry.json');
  if (fs.existsSync(regPath)) {
    let reg = null;
    try { reg = JSON.parse(fs.readFileSync(regPath, 'utf8')); } catch { why.push('mission registry unreadable'); }
    if (reg && reg.missions && typeof reg.missions === 'object') {
      for (const key of Object.keys(reg.missions)) {
        let state = null; let open = true;
        try {
          state = JSON.parse(fs.readFileSync(path.join(missionRoot, 'states', `${key}.json`), 'utf8'));
          open = !(state.terminal && MISSION_TERMINAL_STATES.has(state.state)); // same test as runtime.js stateIsUnresolved
        } catch { open = true; }
        if (open) {
          if (/^[0-9a-f]{24,}$/.test(key)) unresolved.add(`mission-${key.slice(0, 24)}`);
          if (state && typeof state.root_run_id === 'string') unresolved.add(state.root_run_id);
        }
      }
    } else if (reg) why.push('mission registry malformed');
  }
  return { reliable: why.length === 0, why, unresolved };
}

// ------------------------------------------------------------------ small helpers
function writeStdout(text) {
  // process.exit() after a large process.stdout.write truncates a pipe; write synchronously.
  const buf = Buffer.from(text); let off = 0;
  while (off < buf.length) {
    try { off += fs.writeSync(1, buf, off, buf.length - off); } catch (e) { if (e.code === 'EAGAIN') continue; if (e.code === 'EPIPE') return; throw e; }
  }
}
function shq(v) { return `'${String(v).replace(/'/g, `'\\''`)}'`; }
function isDispatchBranch(name, cfg) { return DISPATCH_BRANCH_RE.test(name) || cfg.branch_prefixes.some((p) => name.startsWith(p)); }
function daysSince(unix, nowMs) { return unix ? Math.round(((nowMs / 1000 - unix) / 86400) * 100) / 100 : null; }
function utcDate(nowMs) { return new Date(nowMs).toISOString().slice(0, 10); }
function branchLastActivity(repo, b) {
  // later of the tip committer date and the newest reflog entry
  let t = b.last_commit_unix || 0;
  // `%gd` with --date=unix prints `<ref>@{<reflog entry time>}`; `%ct` would be the commit's date.
  const r = git(repo, ['reflog', 'show', '--date=unix', '--format=%gd', '-1', `refs/heads/${b.branch}`]);
  const m = r.ok ? /@\{(\d+)\}$/.exec(r.out.trim()) : null;
  if (m) t = Math.max(t, Number(m[1]));
  return t || null;
}

function annotateWorktrees(rows, cfg, nowMs, procs, repo, deadline = null) {
  let phase = 'annotateWorktrees'; // the loop-top check names the phase it stopped in (the loop never runs on an expired deadline)
  for (const w of rows) {
    w.marker_valid = null; w.retention_reason = null; w.retention_expires_at = null; w.lease = null; w.lease_expired = null;
    w.detached = false; w.head_is_branch_tip = null; w.cwd_busy = null; w.in_use = null;
    if (w.class === 'missing-dir') continue;
    if (deadline && deadline.over()) { deadline.hit(phase); w.cwd_busy = null; break; }
    // cwd_busy keeps its old meaning for the callers: true = in use (any of cwd/exe/maps), null = unknowable, false = free
    const use = worktreeInUse(procs, w.path);
    w.in_use = use;
    w.cwd_busy = use.busy ? (use.unknown ? null : true) : false;
    // Unknown is a keep, not a free: when the /proc leg cannot read (use.unknown), reap's
    // delete-time re-read keeps the tree (proc_unavailable / needs_root_query), so the scan must
    // not still call it clean-integrated. The unknown row demotes exactly like a known-busy one:
    // class_before_busy keeps the original class, the reason carries use.why, cwd_busy stays null.
    // Deletion never gets looser — an unknown stays a keep on every path.
    if (use.busy && (w.class === 'clean-integrated' || w.class === 'clean-unintegrated')) { w.class_before_busy = w.class; w.class = 'busy'; w.reason = `${w.reason}${w.reason ? '; ' : ''}${use.why}`; }
    w.detached = !w.branch;
    if (w.branch) { const t = git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`]); w.head_is_branch_tip = t.ok && t.out.trim() === w.head; }
    const m = w.marker_strict;
    if (m && m.valid) {
      w.marker_valid = true;
      w.retention_reason = m.retention_reason;
      w.lease = m.lease ? 'lease' : (m.retention_reason ? 'default' : null);
      const exp = m.retention_expires_at !== null ? m.retention_expires_at : m.created_at + cfg.lease_hours * 3600;
      w.retention_expires_at = exp;
      w.lease_expired = nowMs / 1000 > exp;
    } else if (m) { w.marker_valid = false; w.reason = `${w.reason}${w.reason ? '; ' : ''}marker invalid: ${m.why}`; }
  }
}

function readCachedSizes(common) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(common, AUTO_RESULT_NAME), 'utf8'));
    const m = new Map();
    for (const e of j.needs_human || []) if (e.kind === 'worktree' && typeof e.bytes === 'number') m.set(e.path, e.bytes);
    return m;
  } catch { return new Map(); }
}
// du -sk per path under one shared budget; null once it is spent. A deadline (scan only) bounds each du
// and stops the loop once it passes: bytes stay null instead of burning budget on sizes.
function measureSizes(paths, deadline = null) {
  const start = Date.now(); const out = new Map();
  for (const p of paths) {
    if (deadline && deadline.over()) { deadline.hit('measureSizes'); out.set(p, null); continue; }
    const left = SIZE_BUDGET_MS - (Date.now() - start);
    const budget = deadline ? Math.min(left, deadline.remainingMs()) : left;
    if (budget <= 0) { out.set(p, null); continue; }
    const r = spawnSync('du', ['-sk', '--', p], { encoding: 'utf8', timeout: budget });
    const kb = r.status === 0 ? Number(String(r.stdout).split(/\s/)[0]) : NaN;
    out.set(p, Number.isFinite(kb) ? kb * 1024 : null);
  }
  return out;
}

// ------------------------------------------------------------------ needs-human set
// Leaf of refs/archive/<date>/detached/: a basename sanitized to check-ref-format rules plus the head sha prefix
// (two worktrees sharing a basename must not share a ref).
function archiveRefLeaf(wtPath, head) {
  let b = path.basename(wtPath).replace(/[^A-Za-z0-9._-]/g, '-').replace(/\.{2,}/g, '.');
  b = b.replace(/^[.-]+/, '');
  for (let prev = null; prev !== b;) { prev = b; b = b.replace(/\.lock$/, '').replace(/\.+$/, ''); }
  return `${b || 'wt'}-${String(head).slice(0, 12)}`;
}
// Branch deletion is off unless the CLI flag or residue.delete_branches says otherwise.
function branchDeleteOn(o, cfg) {
  return o.deleteBranches === true || cfg.delete_branches === true;
}
// The shared --delete-branch / --keep-branch rule (manual reap candidate loop and the auto
// doomedIntegrated delete loop): an exclusion always wins over an allowlist entry of the same
// name; with a non-empty allowlist, every unnamed branch keeps (not_in_delete_branch_allowlist).
// The flags narrow or exclude only — they never open deletion (branchDeleteOn decides that),
// and protected / checked-out / not-integrated keeps keep their own why codes (judged first).
function branchFilterDecision(name, o) {
  if (o.keepBranches.includes(name)) return 'keep_branch_excluded';
  if (o.deleteBranchesOnly.length > 0 && !o.deleteBranchesOnly.includes(name)) return 'not_in_delete_branch_allowlist';
  return 'allow';
}
// Exact short name only. refs/heads/develop and develop match; develop-x and feat/develop do not.
const PROTECTED_BRANCH_NAMES = Object.freeze(['main', 'master', 'develop']);
function shortBranchName(ref) {
  if (typeof ref !== 'string') return '';
  const trimmed = ref.trim();
  return trimmed.startsWith('refs/heads/') ? trimmed.slice('refs/heads/'.length) : trimmed;
}
function protectedBranchNames(mainPath, extraRefs) {
  const names = new Set(PROTECTED_BRANCH_NAMES);
  const add = (ref) => {
    const short = shortBranchName(ref);
    if (!short || short === 'HEAD') return;
    names.add(short);
  };
  for (const ref of extraRefs || []) add(ref);
  const cur = git(mainPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (cur.ok) add(cur.out);
  for (const w of listWorktrees(mainPath)) if (w.branch) add(w.branch);
  return names;
}
function branchIsProtected(branch, names) {
  return names.has(shortBranchName(branch));
}
function protectedSkip(branch) {
  const short = shortBranchName(branch);
  process.stderr.write(`reap: keep protected branch ${short}\n`);
  return { branch: short, skipped: 'protected' };
}
// The one branch-deletion path: the shared rule judges merged
// (ancestor of the remote mainline only — patch-equivalent and
// squash re-lands stay), clean and use, then deletes with a CAS on
// the tip it judged.
function deleteHeadCas(mainPath, branch, tip, extraRefs, callerMergedVerdict) {
  if (branchIsProtected(branch, protectedBranchNames(mainPath, extraRefs))) {
    return { ok: false, protected: true, entry: protectedSkip(branch) };
  }
  // residued9-1224 #1: reap's merge verdict is the scan's own integrated
  // judgment against the caller's explicit --integration-ref — not a
  // remote-mainline lookup. Pass it through: the shared rule adopts it ONLY
  // for a repo with no origin (residued10-1224 — with an origin configured the
  // branch must sit on the remote trunk, and an origin that cannot be answered
  // or read keeps the branch), which keeps genuinely merged branches deletable
  // on local-only repos. The CAS on the same tip and every other guard stay in
  // force. residued6-1224 #6: the deletion is bound to the tip the scan read —
  // a branch whose tip moved since is kept (tip_changed), never dropped.
  const r = safeDelete.deleteBranch({ repo: mainPath, branch, expect: { tip }, mergedVerdict: callerMergedVerdict === true });
  if (r.removed) return { ok: true, out: '', err: '' };
  return { ok: false, err: branchDeleteKeepReason(r) };
}
// close-session default path: same shared rule (ancestor-of-remote-mainline only).
function deleteHeadMerged(mainPath, branch, tip, extraRefs) {
  if (closeSessionProtected(mainPath, branch, extraRefs)) {
    return { ok: false, protected: true, entry: protectedSkip(branch) };
  }
  const r = safeDelete.deleteBranch({ repo: mainPath, branch, expect: { tip } });
  if (r.removed) return { ok: true, out: '', err: '' };
  return { ok: false, err: branchDeleteKeepReason(r) };
}
const BRANCH_REASON_ZH = {
  not_merged: 'tip 不是遠端主線的祖先（patch 等價或壓平合併不算已合併）',
  merge_unknown: '合併狀態無法判定',
  status_unknown: 'git 狀態無法判定',
  git_metadata_missing: 'git 註冊資訊缺失',
  parent_repo_missing: '父 repo 不存在',
  checked_out: '仍被工作樹 checkout',
  main_worktree: '受保護的主線分支',
  use_unknown: '使用狀態無法判定',
  in_use: '仍在使用中',
  needs_root_query: '需 root 查詢才能判定使用狀態',
  dirty: '工作樹髒',
  dirty_ignored: '有被忽略的髒檔案',
  head_changed: 'tip 已改變',
  head_unknown: 'tip 無法判定',
  tip_changed: 'tip 已改變（與掃描時的 tip 不符）',
  tampered: 'gitfile 被竄改',
};
function branchDeleteKeepReason(r) {
  const codes = (r && r.reasons && r.reasons.length ? r.reasons : ['status_unknown']).join(', ');
  const zh = (r && r.reasons || []).map((c) => BRANCH_REASON_ZH[c]).filter(Boolean).join('；');
  return `${codes}${zh ? `：${zh}` : ''}`;
}
function originHeadBranch(mainPath) {
  const r = git(mainPath, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (!r.ok) return '';
  return shortBranchName(r.out.trim().replace(/^refs\/remotes\/origin\//, ''));
}
function closeSessionProtected(mainPath, branch, extraRefs) {
  const short = shortBranchName(branch);
  if (short.startsWith('release/')) return true;
  const names = protectedBranchNames(mainPath, extraRefs);
  const originHead = originHeadBranch(mainPath);
  if (originHead) names.add(originHead);
  return names.has(short);
}
// No upstream, or upstream is exactly the integration branch (not another ref, including a remote).
function upstreamAllowsCloseDelete(mainPath, branch, integrationBranch) {
  const up = git(mainPath, ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]);
  const upName = (up.out || '').trim();
  if (!up.ok || !upName || upName === '@{upstream}') return true;
  return upName === String(integrationBranch || '').trim();
}
function emitCloseKept(report) {
  for (const k of report.kept) {
    const why = String(k.why || k.skipped || 'kept').replace(/[\r\n]+/g, ' ');
    process.stderr.write(`kept ${k.branch} ${why}\n`);
  }
  process.stderr.write(`kept=${report.kept.length}\n`);
}
function printBranchTips(branches) {
  for (const b of branches) process.stderr.write(`${b.branch} ${b.tip}\n`);
}
// Dispatch branches runAuto would delete when deletion is opted in. `kept` records the same why strings.
function partitionDispatchBranches(branches, { mainPath, cfg, nowMs, checkedOut, markerBranches, sig }) {
  const doomedIntegrated = [];
  const doomedArchive = [];
  const kept = [];
  const heldByCampaign = (root) => sig.unresolved.has(root);
  for (const b of branches) {
    if (b.class === 'integration-ref' || b.class === 'checked-out' || checkedOut.has(b.branch)) continue;
    if (!isDispatchBranch(b.branch, cfg)) continue;
    const act = branchLastActivity(mainPath, b);
    b.activity_unix = act;
    const idleS = act ? nowMs / 1000 - act : null;
    if (b.class === 'integrated') {
      if (idleS === null || idleS < MIN_INTEGRATED_BRANCH_IDLE_S) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'integrated_but_recent' }); continue; }
      doomedIntegrated.push(b); continue;
    }
    if (b.class !== 'unintegrated') continue;
    if (idleS === null || idleS / 86400 < cfg.archive_branch_days) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'younger_than_archive_days' }); continue; }
    const pointer = markerBranches.get(b.branch);
    if (pointer && (pointer.class === 'live' || pointer.lease_expired === false)) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'live_or_unexpired_lease_worktree' }); continue; }
    if (!sig.reliable) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'campaign_signal_unavailable' }); continue; }
    const campaignHit = (pointer && heldByCampaign(pointer.marker_strict.root_run_id))
      || [...sig.unresolved].some((id) => id.length >= 8 && b.branch.includes(id));
    if (campaignHit) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'unresolved_campaign' }); continue; }
    doomedArchive.push(b);
  }
  return { doomedIntegrated, doomedArchive, kept };
}
function ownerBranchEntry(b, ctx, archive) {
  const act = b.activity_unix !== undefined ? b.activity_unix : branchLastActivity(ctx.mainPath, b);
  const age = daysSince(act || b.last_commit_unix, ctx.nowMs);
  // Compare-and-swap delete: update-ref -d carries the tip the judgement read, so a branch that
  // moved since is kept (old value mismatch), never force-dropped.
  const cas = safeDelete.suggestBranchDelete(ctx.mainPath, b.branch, b.tip);
  const command = archive
    ? safeDelete.suggestBranchArchiveDelete(ctx.mainPath, b.branch, b.tip, `refs/archive/${utcDate(ctx.nowMs)}/${b.branch}`)
    : cas;
  return { kind: 'branch', branch: b.branch, tip: b.tip, class: b.class, age_days: age, bytes: null, reason: 'delete_branches_off', command };
}

// ctx: { mainPath, cfg, nowMs, sig, scriptPath, failedWorktrees:Set, failedBranches:Set, deleteBranches, common? }
function computeNeedsHuman(rows, branches, ctx) {
  // The phase actually consuming the budget when the deadline lands: the reminder loop and the
  // dispatch partition name themselves, so the one stderr line does not always say `needs_human`.
  let phase = 'needs_human';
  const list = [];
  const wtRoot = `${ctx.mainPath}/.claude/worktrees/`;
  const cmdInspect = (p) => `git -C ${shq(p)} status --short`;
  const cmdRemove = (p) => safeDelete.suggestWorktreeRemove(ctx.mainPath, p);
  // A worktree whose HEAD is not the tip of a local branch (detached, or its branch was moved) would lose the
  // commits reachable only from HEAD on a plain `worktree remove`: pin HEAD under refs/archive first.
  const cmdRemoveSafe = (w) => {
    if (!w.detached && w.head_is_branch_tip === true) return cmdRemove(w.path);
    const ref = `refs/archive/${utcDate(ctx.nowMs)}/detached/${archiveRefLeaf(w.path, w.head)}`;
    return safeDelete.suggestWorktreeRemovePinned(ctx.mainPath, w.path, ref, w.head);
  };
  // campaign-held: an unresolved campaign/Mission names this root; campaign-unknown: the signal is unreadable
  // and the marker's root differs from its run (the auto mode keeps those too).
  const heldClass = (m) => {
    if (!ctx.sig) return null;
    if (!ctx.sig.reliable) return m.root_run_id !== m.run_id ? 'campaign-unknown' : null;
    return ctx.sig.unresolved.has(m.root_run_id) ? 'campaign-held' : null;
  };
  // No one-line abort exists: `mission finalize-abort` needs a drained Mission state file. Point at the scan and the id.
  const holdCommand = (root) => `node ${shq(path.join(__dirname, 'repo-residue-sweep.js'))} scan --json --repo ${shq(ctx.mainPath)}  # find root_run_id ${root}; close or abort that campaign/Mission (node bin/autopilot.js mission finalize-abort --state <mission state> --out <file>), then the next auto run reaps it`;
  const markerBranches = new Map();
  for (const w of rows) if (w.marker_strict && w.marker_strict.valid && fs.existsSync(w.path)) markerBranches.set(w.marker_strict.branch, w);
  for (const w of rows) {
    if (ctx.deadline && ctx.deadline.over()) { ctx.deadline.hit(phase); break; }
    // busy: a process uses it, never offered for removal — except a MARKED rail worktree under
    // .claude/worktrees: that one is judged by its marker and lock, so an expired lease lists it.
    if (w.class === 'live' || w.class === 'missing-dir') continue;
    const entry = (command) => ({ kind: 'worktree', path: w.path, class: w.class, age_days: w.age_days, bytes: null, reason: w.retention_reason || (w.reason || '').slice(0, 120), command });
    if (w.class === 'tampered') { list.push(entry(cmdInspect(w.path))); continue; }
    if (w.class === 'busy' && !(w.marker_valid === true && w.path.startsWith(wtRoot))) continue;
    // A session worktree with a process in it is in use; a marked rail worktree is judged by its marker and lock.
    if (w.cwd_busy === true && w.path.startsWith(wtRoot) && w.marker_valid !== true) continue;
    const needsInspect = w.class === 'dirty' || w.class === 'unverifiable';
    if (w.marker_valid === true) {
      if (!w.lease_expired) continue; // unexpired lease: the owner asked for it to stay
      if (needsInspect) { list.push(entry(cmdInspect(w.path))); continue; }
      if (w.detached || w.head_is_branch_tip !== true) { list.push(entry(cmdRemoveSafe(w))); continue; }
      if (w.marker_strict.branch !== w.branch) { list.push(Object.assign(entry(cmdRemoveSafe(w)), { class: 'marker-branch-mismatch', reason: `marker branch ${w.marker_strict.branch}, checked out ${w.branch}` })); continue; }
      if (ctx.failedWorktrees.has(w.path)) { list.push(entry(cmdRemoveSafe(w))); continue; }
      // Retained only because of an unresolved campaign (or an unreadable campaign signal): never removed
      // here, but it must still reach the person once its lease has run out.
      const hold = w.cwd_busy === false && w.head_is_branch_tip === true && w.marker_strict.branch === w.branch ? heldClass(w.marker_strict) : null;
      if (hold) list.push(Object.assign(entry(holdCommand(w.marker_strict.root_run_id)), { class: hold, reason: `root_run_id=${w.marker_strict.root_run_id}` }));
      // A busy MARKED rail worktree is never auto-reaped (the process legs keep it), so the
      // "the next auto run reaps it" fall-through does not hold: its expired lease lists it.
      if (w.class === 'busy' && w.path.startsWith(wtRoot)) { list.push(entry(cmdRemoveSafe(w))); continue; }
      continue; // otherwise: busy or about to be reaped by the next auto run
    }
    if (needsInspect) list.push(entry(cmdInspect(w.path)));
    else if (w.class === 'clean-unintegrated' || w.class === 'clean-integrated') list.push(entry(cmdRemoveSafe(w)));
  }
  for (const b of branches) {
    if (ctx.deadline && ctx.deadline.over()) { ctx.deadline.hit(phase); break; }
    if (b.class !== 'unintegrated') continue;
    const dispatch = isDispatchBranch(b.branch, ctx.cfg);
    if (dispatch && !ctx.failedBranches.has(b.branch)) {
      // the archive path owns these — unless a campaign (or an unreadable signal) is what keeps them
      if (!ctx.sig) continue;
      // The activity git call below (reflog) is not started on an expired deadline.
      if (ctx.deadline && ctx.deadline.over()) { ctx.deadline.hit('needs_human'); continue; }
      const act0 = b.activity_unix !== undefined ? b.activity_unix : branchLastActivity(ctx.mainPath, b);
      const age0 = daysSince(act0 || b.last_commit_unix, ctx.nowMs);
      if (age0 === null || age0 < ctx.cfg.archive_branch_days) continue;
      const ptr = markerBranches.get(b.branch);
      if (ptr && (ptr.class === 'live' || ptr.lease_expired === false)) continue;
      let hold = null;
      if (!ctx.sig.reliable) hold = 'campaign-unknown';
      else if ((ptr && ctx.sig.unresolved.has(ptr.marker_strict.root_run_id)) || [...ctx.sig.unresolved].some((id) => id.length >= 8 && b.branch.includes(id))) hold = 'campaign-held';
      if (hold) {
        const root = ptr ? ptr.marker_strict.root_run_id : ([...ctx.sig.unresolved].find((id) => id.length >= 8 && b.branch.includes(id)) || 'unknown');
        list.push({ kind: 'branch', branch: b.branch, class: hold, age_days: age0, bytes: null, reason: `root_run_id=${root}`, command: holdCommand(root) });
      }
      continue;
    }
    // The activity git call below is not started on an expired deadline.
    if (ctx.deadline && ctx.deadline.over()) { ctx.deadline.hit('needs_human'); continue; }
    if (!dispatch && b.activity_unix === undefined) b.activity_unix = branchLastActivity(ctx.mainPath, b);
    const act = dispatch ? (b.activity_unix || b.last_commit_unix) : b.activity_unix;
    const age = daysSince(act, ctx.nowMs);
    if (age === null || age < ctx.cfg.archive_branch_days) continue;
    const ref = `refs/archive/${utcDate(ctx.nowMs)}/${b.branch}`;
    list.push({ kind: 'branch', branch: b.branch, class: b.class, age_days: age, bytes: null, reason: dispatch ? 'archive_failed' : 'unintegrated_non_dispatch', command: safeDelete.suggestBranchArchiveDelete(ctx.mainPath, b.branch, b.tip, ref) });
  }
  // refs/archive/<YYYY-MM-DD>/... older than residue.archive_remind_days: remind only, never delete (the
  // archive is the only copy of that work). Age comes from the date in the ref path.
  // A reminder git call is never started on an expired deadline: the bound is one call in flight.
  const remind = ctx.cfg.archive_remind_days;
  if (Number.isFinite(remind) && remind > 0 && !(ctx.deadline && ctx.deadline.over())) {
    phase = 'archiveReminders'; // the reminder loop names itself: a crossing inside it is not `needs_human`
    if (ctx.deadline) ctx.deadline.setPhase(phase);
    const fe = git(ctx.mainPath, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/archive/']);
    if (ctx.deadline && ctx.deadline.over()) ctx.deadline.hit(phase);
    if (fe.ok) {
      for (const line of fe.out.split('\n')) {
        const m = /^(refs\/archive\/(\d{4}-\d{2}-\d{2})\/\S+) ([0-9a-f]{40,64})$/.exec(line.trim());
        if (!m) continue;
        const t = Date.parse(`${m[2]}T00:00:00Z`);
        if (!Number.isFinite(t)) continue;
        const back = new Date(t); // a real calendar date: 2026-02-31 would roll over to March
        if (`${back.getUTCFullYear()}-${String(back.getUTCMonth() + 1).padStart(2, '0')}-${String(back.getUTCDate()).padStart(2, '0')}` !== m[2]) continue;
        const age = Math.floor((ctx.nowMs - t) / 86400000);
        if (age < remind) continue;
        list.push({ kind: 'archive-ref', ref: m[1], class: 'archive-old', age_days: age, bytes: null, reason: `archive ref older than ${remind} days`, command: safeDelete.suggestArchiveRefDelete(ctx.mainPath, m[1], m[3]) });
      }
    }
  }
  // Same set the auto sweep would have deleted. Listed, never deleted, unless deletion was opted in
  // (those branches are already gone, or failed and listed above). On an expired deadline the
  // partition does not start: it spawns a reflog git call per branch (ownerBranchEntry's activity
  // lookup), work the deadline exists to bound.
  if (ctx.deleteBranches !== true && ctx.sig && !(ctx.deadline && ctx.deadline.over())) {
    phase = 'partitionDispatch';
    if (ctx.deadline) ctx.deadline.setPhase(phase);
    const listed = new Set(list.filter((e) => e.branch).map((e) => e.branch));
    const part = partitionDispatchBranches(branches, {
      mainPath: ctx.mainPath, cfg: ctx.cfg, nowMs: ctx.nowMs, checkedOut: new Set(), markerBranches, sig: ctx.sig,
    });
    if (ctx.deadline && ctx.deadline.over()) ctx.deadline.hit(phase);
    for (const b of part.doomedIntegrated) if (!listed.has(b.branch) && !(ctx.deadline && ctx.deadline.over())) list.push(ownerBranchEntry(b, ctx, false));
    for (const b of part.doomedArchive) if (!listed.has(b.branch) && !(ctx.deadline && ctx.deadline.over())) list.push(ownerBranchEntry(b, ctx, true));
  } else if (ctx.deleteBranches === true && ctx.sig && !(ctx.deadline && ctx.deadline.over())) {
    // Auto keeps unintegrated archive candidates even with deletion opted in (auto never
    // archives nor pushes); they are listed so they still reach a person.
    phase = 'partitionDispatch';
    if (ctx.deadline) ctx.deadline.setPhase(phase);
    const listed = new Set(list.filter((e) => e.branch).map((e) => e.branch));
    const part = partitionDispatchBranches(branches, {
      mainPath: ctx.mainPath, cfg: ctx.cfg, nowMs: ctx.nowMs, checkedOut: new Set(), markerBranches, sig: ctx.sig,
    });
    if (ctx.deadline && ctx.deadline.over()) ctx.deadline.hit(phase);
    for (const b of part.doomedArchive) {
      if (ctx.deadline && ctx.deadline.over()) ctx.deadline.hit(phase);
      if (listed.has(b.branch)) continue;
      const entry = ownerBranchEntry(b, ctx, false);
      entry.reason = 'auto_archive_disabled';
      list.push(entry);
    }
  }
  return list;
}

// --- worktree-creation intent scan (plan 2026-12-18-wt-registry-a01-a02.md item 1) -------
// A rail publishes <git-common-dir>/autopilot-worktree-creation/<run>.XXXXXX.json BEFORE
// `git worktree add` (scripts/lib/worktree-intent.sh) and removes it once the worktree is
// registered. A record that SURVIVES is residue: the create crashed between publish and
// registration (or the registration never ran). The scan entry below reports every such
// record with a clear condition and a controlled cleanup command; it never deletes.
// Clear conditions (the record may be cleared only when one holds):
//   - registry_absent_with_evidence: the H01 registry (AUTOPILOT_WT_REGISTRY_CLI, when set)
//     answers `get --id <run> --json` with rc 22 — the create never persisted. The registry
//     record, when present, is authoritative: state released/removed also clears (the
//     lifecycle finished; only the record file is stale).
//   - owner_provably_dead: the record's planned path exists, its lifetime lock is NOT held,
//     no process uses the path (/proc), and its git branch still resolves — the dead rail
//     left an add-before-marker artifact; the record is the only creation evidence.
// Everything else keeps the record: the planned path missing with no registry evidence, an
// owner that cannot be judged (lock unverifiable, /proc unreadable, branch gone), a broken
// record (unparseable JSON: never cleared, named for a human), or the seam unset (no
// registry evidence is possible; only the owner-dead leg can clear).
function readIntentRecordsSweep(commonDir) {
  const dir = path.join(commonDir, 'autopilot-worktree-creation');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    let rec = null; let broken = false;
    try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { broken = true; }
    out.push({ file, name, rec: broken ? null : rec, broken });
  }
  return out;
}
function registrySeamSweep() {
  const cli = process.env.AUTOPILOT_WT_REGISTRY_CLI || '';
  if (!cli) return null;
  if (!path.isAbsolute(cli)) return { unusable: `AUTOPILOT_WT_REGISTRY_CLI is not absolute: ${cli}` };
  if (!fs.existsSync(cli)) return { unusable: `AUTOPILOT_WT_REGISTRY_CLI not found: ${cli}` };
  return { cli };
}
// registry state for a run id through the seam: 'absent' (rc 22), a state string, or null when
// no verdict is possible (seam unset/unusable, spawn failure, unexpected rc). Never guessed.
function registryStateSweep(seam, runId) {
  if (!seam || seam.unusable) return null;
  const r = spawnSync(seam.cli, ['get', '--id', runId, '--json'], { encoding: 'utf8', timeout: 20000 });
  if (r.status === 22) return 'absent';
  if (r.status !== 0) return null;
  try {
    const rec = JSON.parse(r.stdout || '');
    return typeof rec.state === 'string' && rec.state ? rec.state : null;
  } catch { return null; }
}
function computeIntentEntries(common, rows, ctx) {
  const entries = [];
  const seam = registrySeamSweep();
  const records = readIntentRecordsSweep(common);
  for (const { file, name, rec, broken } of records) {
    if (ctx.deadline && ctx.deadline.over()) { ctx.deadline.hit('intentScan'); break; }
    if (broken || !rec || typeof rec !== 'object') {
      entries.push({ kind: 'intent', path: file, class: 'intent-broken', age_days: null, bytes: null, reason: 'unparseable worktree-creation record; never cleared automatically', command: null });
      continue;
    }
    const runId = typeof rec.run_id === 'string' ? rec.run_id : '';
    const planned = typeof rec.planned_path === 'string' ? rec.planned_path : '';
    const branch = typeof rec.branch === 'string' ? rec.branch : '';
    const clear = (condition, reason) => entries.push({ kind: 'intent', path: file, class: condition, age_days: null, bytes: null, reason, command: `rm -f -- ${shq(file)}  # controlled clear: ${condition}` });
    // Leg 1 — registry evidence (only when the seam is configured; the record is the trace the
    // registry create never persisted, so an absent record with a live owner is kept).
    const state = runId ? registryStateSweep(seam, runId) : null;
    if (state === 'absent') { clear('registry_absent_with_evidence', `registry get rc 22 for run ${runId}: create never persisted`); continue; }
    if (state === 'released' || state === 'removed') { clear('registry_finished', `registry state ${state} for run ${runId}: lifecycle finished, the record file is stale`); continue; }
    if (seam && seam.unusable) { entries.push({ kind: 'intent', path: file, class: 'intent-seam-unusable', age_days: null, bytes: null, reason: seam.unusable, command: null }); continue; }
    // Leg 2 — owner provably dead: the planned path exists, its lock is free, no process uses
    // it, and its branch still resolves (the add happened; the rail died before registering).
    if (!planned || !fs.existsSync(planned)) {
      entries.push({ kind: 'intent', path: file, class: 'intent-planned-missing', age_days: null, bytes: null, reason: 'planned path absent and no registry verdict: owner liveness unknowable; kept for a human', command: null });
      continue;
    }
    const row = rows.find((w) => w.path === path.resolve(planned));
    if (row && (row.lock_held === true || row.lock_held === null)) {
      entries.push({ kind: 'intent', path: file, class: 'intent-owner-live', age_days: null, bytes: null, reason: row.lock_held === true ? 'lifetime lock held: a rail may still be running' : 'lock state unverifiable: liveness unknowable', command: null });
      continue;
    }
    const use = busyNow(planned);
    if (use.busy) {
      entries.push({ kind: 'intent', path: file, class: 'intent-owner-live', age_days: null, bytes: null, reason: `a process uses the planned path (${use.why || 'in use'})`, command: null });
      continue;
    }
    if (!ctx.deadline && branch && git(ctx.mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok) {
      clear('owner_provably_dead', `lock free, no process uses ${planned}, branch ${branch} resolves: the dead rail's add-before-marker artifact`);
      continue;
    }
    entries.push({ kind: 'intent', path: file, class: 'intent-kept', age_days: null, bytes: null, reason: 'owner liveness not provable (branch missing or deadline reached); kept', command: null });
  }
  return entries;
}

function attachNeedsHuman(report, rows, branches, ctx, sizeMode, cachedSizes, deadline = null) {
  const list = computeNeedsHuman(rows, branches, ctx);
  // Plan item 1 (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B): stale worktree-creation intent records
  // ride the same needs_human list (kind "intent", counted in needs_human_count). They are
  // remind-only: the sweep never deletes an intent record or a worktree for them.
  if (ctx.common) {
    for (const e of computeIntentEntries(ctx.common, rows, ctx)) list.push(e);
  }
  const sizes = sizeMode === 'measure' ? measureSizes(list.filter((e) => e.kind === 'worktree').map((e) => e.path), deadline) : cachedSizes;
  for (const e of list) if (e.kind === 'worktree') e.bytes = sizes.has(e.path) ? sizes.get(e.path) : null;
  report.needs_human = list;
  report.needs_human_count = list.length;
  report.needs_human_bytes = list.reduce((a, e) => a + (typeof e.bytes === 'number' ? e.bytes : 0), 0);
  return list;
}

// ------------------------------------------------------------------ auto reap
// Porcelain cleanliness for an unmarked auto-reap candidate: the SAME autoCleanStatus rule as
// the release condition (one copy, in safe-delete.js) — an ignored NON-exempt file (a gitignored
// secret.env, a personal config) is dirt and keeps the tree; only the two lifecycle files and an
// entire ignored top-level build-output directory are exempt. Distinct clean / dirty / error so
// a git failure is not an ordinary dirty keep (status_unreadable = error, never clean).
function noMarkerWorktreeClean(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return { state: 'error', why: 'git status failed: worktree absent' };
  const st = autoCleanStatus(worktree);
  if (st.why === 'status_unreadable') return { state: 'error', why: st.offenders.join(', ') };
  return { state: st.clean ? 'clean' : 'dirty' };
}
// The recent-activity window no longer gates the unmarked path: a clean-integrated unmarked
// tree is removed regardless of age (Fleet-Task 01MA85S0S7R3S4WZ4X9Q6R0EGK), and an unmarked
// tree that is NOT clean-integrated never reaches the removal judgement (the class gate keeps
// it with why no_marker). The knob's only remaining role is the rh==0 off switch, checked
// inline in runAuto.
// The kept row's why must name an unknown when something is unknowable: a sole
// needs_root_query (only the root query cannot read the blocker) reads use_unknown;
// the needs_root_query field and the blockers ride on the row verbatim.
function keepWhyFromReasons(r) {
  const reasons = (r && r.reasons) || [];
  if (reasons.includes('needs_root_query')) return 'use_unknown';
  // The shared rule's own merge keep reads the same why the release condition already
  // uses: a not_merged keep reads unmerged_content; a merge_unknown keep keeps its name.
  if (reasons.includes('not_merged')) return 'unmerged_content';
  return reasons.length ? reasons[0] : 'status_unknown';
}

function removeNoMarkerWorktree(mainPath, w, nowMs) {
  // The shared deletion rule owns use/cleanliness/lock and pins a detached / non-tip
  // HEAD under refs/archive before removing; it also makes the FINAL merge verdict —
  // not_merged / merge_unknown keep the tree even though the release condition above
  // already judged the tip against the pinned remote mainline. A dirty tree is kept by
  // the rule, never forced here.
  if (!gitfileIntact(w.path, w.expected_gitdir)) return { ok: false, lock: 'free', outcome: 'skipped', why: 'tampered' };
  const r = safeDelete.deleteWorktree({ path: w.path, repo: mainPath, ctx: { procRoot: procRootDir() }, expect: w.head ? { head: w.head } : undefined });
  // blockers ride on every keep verdict so the kept row can name the holder (pid, uid, category)
  const withBlockers = (out) => {
    if (r.blockers && r.blockers.length > 0) out.blockers = r.blockers;
    if (r.blocker_total !== undefined && r.blocker_total !== null) out.blocker_total = r.blocker_total;
    if (r.needs_root_query) out.needs_root_query = r.needs_root_query;
    return out;
  };
  if (r.removed) return withBlockers({ ok: true, lock: 'held_by_us', outcome: 'removed' });
  if (r.reasons && r.reasons.includes('head_changed')) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'head_changed' });
  if (r.reasons && (r.reasons.includes('dirty') || r.reasons.includes('dirty_ignored'))) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'became dirty' });
  if (r.reasons && (r.reasons.includes('in_use') || r.error === 'lock_held')) return withBlockers({ ok: false, lock: 'unavailable', outcome: 'skipped', why: 'lock held (live) at removal time' });
  return withBlockers({ ok: false, lock: 'unavailable', outcome: 'failed', why: keepWhyFromReasons(r) });
}

function removeMarkerWorktree(mainPath, w) {
  // The shared deletion rule owns use/cleanliness/lock under its lifetime lock and keeps
  // a dirty tree instead of forcing it; it also makes the FINAL merge verdict —
  // not_merged / merge_unknown keep the tree even though the release condition above
  // already judged the tip against the pinned mainline.
  if (!gitfileIntact(w.path, w.expected_gitdir)) return { ok: false, outcome: 'skipped', why: 'tampered' };
  const r = safeDelete.deleteWorktree({ path: w.path, repo: mainPath, ctx: { procRoot: procRootDir() }, expect: w.head ? { head: w.head } : undefined });
  const withBlockers = (out) => {
    if (r.blockers && r.blockers.length > 0) out.blockers = r.blockers;
    if (r.blocker_total !== undefined && r.blocker_total !== null) out.blocker_total = r.blocker_total;
    if (r.needs_root_query) out.needs_root_query = r.needs_root_query;
    return out;
  };
  if (r.removed) return withBlockers({ ok: true, lock: 'held_by_us', outcome: 'removed' });
  if (r.reasons && r.reasons.includes('head_changed')) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'head_changed' });
  if (r.reasons && (r.reasons.includes('dirty') || r.reasons.includes('dirty_ignored'))) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'became dirty before removal' });
  if (r.reasons && (r.reasons.includes('in_use') || r.error === 'lock_held')) return withBlockers({ ok: false, lock: 'unavailable', outcome: 'skipped', why: 'lock held (live) at removal time' });
  return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'failed', why: keepWhyFromReasons(r) });
}

// Ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ), repo-wide leg. The release condition
// is "the worktree's fleet task already has a merge record AND no process uses the worktree" —
// judged by the ticket id, never by commit containment or branch name: a continuation branch renamed
// fx-/cf-/-c<nonce>, or a seat rebuild under a new branch, carries no shape that either can read.
// The ticket id is the `fleet_task` field of the residue record <common>/autopilot/residue/<run_id>.json
// that closeout writes for the marker's run_id (the marker grammar is NOT extended: the schema-2
// parser parity with scripts/lib/worktree-reap.sh stays untouched). A record without a valid 26-char
// fleet_task id never reaches this rule. Merge record = the worktree's fleet task has a merge
// record PINNED TO ONE develop_sha drawn from the repo's identity-verified remote
// (autopilot.identityRemote + autopilot.identityRemoteUrl; taskMergeEvidenceRepo, the same
// judgement scripts/lib/dispatch-residue.js owns) — never "any local branch containing the
// trailer": a sibling branch, a non-develop ref or a commit reverted at the tip no longer
// authorizes anything. Only the worktree is released; no branch is ever deleted here.
// The automatic ticket release is OFF by default (deleter-before-retirement fix): the repo-wide
// sweep's automatic remove path never releases on the ticket unless the operator opts in with
// AUTOPILOT_RESIDUE_TICKET_RECLAIM=1. The explicit one-ticket reclaim stays its own command
// (`dispatch-residue.js reclaim`), gated there.
const TICKET_TASK_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
function ticketReclaimEnabled() {
  return process.env.AUTOPILOT_RESIDUE_TICKET_RECLAIM === '1';
}
function residueRecordFleetTask(common, runId) {
  if (!ticketReclaimEnabled()) return '';
  if (typeof runId !== 'string' || runId === '.' || runId === '..' || !/^[A-Za-z0-9._-]+$/.test(runId)) return '';
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(common, 'autopilot', 'residue', `${runId}.json`), 'utf8'));
    const task = typeof rec.fleet_task === 'string' ? rec.fleet_task.trim() : '';
    return TICKET_TASK_RE.test(task) ? task : '';
  } catch { return ''; }
}
// The run family identity the record registered at closeout (run_pgid / run_sid), read for the
// process-group leg (PM ruling g2 (a)). Null when the record carries no usable registration: the
// caller then reads the worktree IN USE (unregistered_process_group, finding 4: a record with no
// external registration is never judged idle) — the leg must never fall back to "idle".
function residueRecordRegisteredFamily(common, runId) {
  if (typeof runId !== 'string' || runId === '.' || runId === '..' || !/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(common, 'autopilot', 'residue', `${runId}.json`), 'utf8'));
    const pgid = Number(rec.run_pgid);
    const sid = Number(rec.run_sid);
    if (!Number.isSafeInteger(pgid) || pgid <= 0 || !Number.isSafeInteger(sid) || sid <= 0) return null;
    return { pgid, sid };
  } catch { return null; }
}
// The SAME pinned develop_sha scripts/lib/dispatch-residue.js owns, for the non-ticket release
// paths (clean-integrated / lease-expired): null when no identity-verified pin can be drawn.
// A non-ticket removal with no pin gets no verdict and is kept (develop_sha_unverifiable) —
// the conservative direction. Lazy require for the same reason as taskMergeEvidenceRepo.
function pinnedDevelopShaSweep(repo) {
  try {
    // eslint-disable-next-line global-require
    const dr = require('./lib/dispatch-residue.js');
    if (dr && typeof dr.pinnedDevelopSha === 'function') return dr.pinnedDevelopSha(repo) || null;
  } catch { /* module unavailable: no pin */ }
  return null;
}
// Merge evidence for the ticket-aware release (weak-merge-proof fix): the SAME pinned develop_sha
// judgement scripts/lib/dispatch-residue.js owns (identity-verified remote -> ONE develop_sha ->
// trailer commit bound to it: merge-commit ancestry or squash patch-id; revert-checked at the tip).
// This module's git() is deliberately NOT protocol-sanitised the way dispatch-residue's gitEnv is,
// so the evidence is drawn there, never here. { mergeRecorded, mergeSource, mergeSha, developSha };
// mergeRecorded false = no verdict = never a release.
function taskMergeEvidenceRepo(repo, task, candidateTip) {
  try {
    // eslint-disable-next-line global-require
    const dr = require('./lib/dispatch-residue.js');
    if (dr && typeof dr.taskMergeEvidence === 'function') return dr.taskMergeEvidence(repo, task, candidateTip || '');
  } catch { /* module unavailable: no verdict */ }
  return { mergeRecorded: false, mergeSource: '', mergeSha: null, developSha: null };
}

// Release-condition cleanliness for the auto path is autoCleanStatus above (2026-12-22 incident
// rules): the untracked+ignored judgement with the lifecycle-file and whole ignored top-level
// directory exemptions. It mirrors statusIgnoredClean in scripts/lib/dispatch-residue.js, tightened
// the same way.
// HEAD-outside-develop verdict (unmerged-auto-remove fix): 'none' (tip landed on developSha:
// equal, ancestor, or empty range) | 'unlanded' (commits outside AND no merge-record binding) |
// null (no tip, no pin, or git could not answer = unverifiable = keep). With ticketEvidence, the
// binding is the landing proof (a squash re-land leaves the original commits outside develop).
// Same judgement as headOutsideVerdict in scripts/lib/dispatch-residue.js.
function headOutsideVerdictSweep(repo, tip, developSha, ev) {
  if (!tip || !developSha) return null;
  const verify = git(repo, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`]);
  if (!verify.ok || !verify.out) return null;
  const tipSha = verify.out.trim();
  if (tipSha === developSha) return 'none';
  const anc = git(repo, ['merge-base', '--is-ancestor', tipSha, developSha]);
  if (anc.ok) return 'none'; // --is-ancestor exits 0 only when it is an ancestor (or equal)
  const range = git(repo, ['rev-list', `${developSha}..${tipSha}`]);
  if (!range.ok) return null;
  const commits = range.out.split('\n').filter(Boolean);
  if (commits.length === 0) return 'none';
  // tipBindsCandidate (unbound-squash-tip fix): the patch binding only counts when the candidate
  // tip's tree equals the trailer commit's tree — a later same-ticket commit on top must not let
  // the self-matching patch-id release the worktree.
  if (ev && ev.mergeRecorded && ev.mergeSource && ev.mergeSha && ev.tipBindsCandidate === true) return 'none';
  return 'unlanded';
}

// ------------------------------------------------------------------ auto-removal verdict (2026-12-22 incident)
// The incident: reap --auto deleted a worktree whose commits were NOT on the remote mainline — the
// old judgement took the main checkout's LOCAL state or a patch-equivalence for "merged". Every
// automatic deletion now passes ONE shared verdict (autoRemovalVerdict), judged once at scan time
// and once more with fresh data at the moment of deletion, and every condition must hold.
//
// 1. ORIGIN ANCESTRY — the round fetched origin once (fetchOriginState); HEAD must be an ancestor
//    of refs/remotes/origin/develop|main|master (whichever exist), by merge-base --is-ancestor.
//    Patch-identical, squash re-lands, archive refs, merge/ticket records and local branches
//    containing the commit do NOT count. No origin / failed fetch / no remote mainline / git
//    cannot answer: NOTHING in the repo is deleted, each with its own reason code. --integration-ref
//    never relaxes this.
// 2. FULL CLEANLINESS (autoCleanStatus) — `git status --porcelain=v1 --untracked-files=all
//    --ignored=matching`. Exempt: only the two lifecycle files (.autopilot-worktree,
//    .autopilot-worktree.lock) and an entire IGNORED top-level directory whose stripped name
//    (trailing `/` removed) is exactly in AUTO_CLEAN_IGNORED_DIRS. Everything else is dirt,
//    including an individually ignored file inside build/ or a nested packages/x/node_modules/.
//    A same-named UNTRACKED dir is dirty; a dirty submodule git lists is dirty; a git failure is
//    dirty. The same autoCleanStatus is re-run inside the removal lock by the shell helper; a
//    dirty status or any failure there keeps the tree.
// 3. NO PROCESS USER — the existing busy legs (cwd/exe/maps/cmdline/fd/root, the process-group
//    leg, locks, seat table). Any part unreadable → keep. Existing keep conditions all stay; the
//    verdict only ever tightens.
const ORIGIN_MAINLINES = ['develop', 'main', 'master'];

// Full cleanliness for every automatic removal. Returns {clean, why, offenders}: only an entire
// ignored top-level build-output directory and the two lifecycle files are exempt; everything else
// git lists is dirt.
// residuec1-1224 #1: the rule itself lives once, in scripts/lib/safe-delete.js
// (statusPathExempt) — this wrapper only forwards, so the scanner and the
// shared delete tool cannot drift apart again.
function autoCleanStatus(worktree) {
  return safeDelete.autoCleanStatus(worktree);
}

// One origin fetch per round (time-capped; fetch writes only remote-tracking refs, never local
// branches). {ok:true, mainlines:[{name, sha}]} when origin answered and at least one of
// origin/develop|main|master exists; otherwise {ok:false, why, detail} and NOTHING is deleted.
function fetchOriginState(mainPath, deadline) {
  const remote = git(mainPath, ['remote', 'get-url', 'origin']);
  if (remote.deadline || (remote.status !== 0 && remote.status !== 1 && remote.status !== null && !remote.ok && /not a git repository/.test(remote.err || ''))) {
    return { ok: false, why: 'origin_unverifiable', detail: (remote.err || '').trim().slice(0, 200) };
  }
  if (!remote.ok) return { ok: false, why: 'no_origin', detail: (remote.err || '').trim().slice(0, 200) };
  // The fetch child inherits the ambient env EXCEPT GIT_ALLOW_PROTOCOL: an ambient EMPTY value
  // makes git refuse every scheme before protocol.file.allow is read (sandboxed seats ship one),
  // and this fetch must judge only by the -c protocol.file.allow the git helper already passes.
  const fetchEnv = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
  delete fetchEnv.GIT_ALLOW_PROTOCOL;
  const fetch = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', '-C', mainPath, 'fetch', '--no-tags', '--quiet', 'origin'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60 * 1000, env: fetchEnv,
  });
  if (fetch.status !== 0) return { ok: false, why: 'fetch_failed', detail: ((fetch.stderr || '') || String(fetch.error || '')).trim().slice(0, 200) };
  if (deadline && deadline.over()) return { ok: false, why: 'origin_unverifiable', detail: 'deadline reached after fetch' };
  const mainlines = [];
  for (const name of ORIGIN_MAINLINES) {
    const r = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}^{commit}`]);
    if (r.ok && r.out.trim()) mainlines.push({ name: `origin/${name}`, sha: r.out.trim() });
    else if (r.status !== 0 && r.status !== 1) return { ok: false, why: 'origin_unverifiable', detail: `rev-parse origin/${name} failed: ${(r.err || '').trim().slice(0, 200)}` };
  }
  if (mainlines.length === 0) return { ok: false, why: 'no_remote_mainline', detail: 'none of origin/develop, origin/main, origin/master exists' };
  return { ok: true, mainlines };
}

// The ancestry leg: the first remote mainline HEAD (or sha) is an ancestor of. null = not on any
// mainline; { unverifiable: true } = git answered neither 0 nor 1 (fail closed, reason
// origin_unverifiable).
function headOnMainline(repo, head, mainlines) {
  if (!head || !Array.isArray(mainlines)) return null;
  for (const m of mainlines) {
    if (head === m.sha) return m;
    const r = git(repo, ['merge-base', '--is-ancestor', head, m.sha]);
    if (r.status === 0) return m;
    if (r.status === 1) continue; // a definitive "not an ancestor": try the next mainline
    return { unverifiable: true }; // git answered neither yes nor no: unverifiable, fail closed
  }
  return null;
}

// THE shared judge for every automatic removal (marked, unmarked, superseded, ticket-released,
// missing-dir registration). ctx = { origin, procs, registered, snapshot, fresh, missingDir }.
// fresh=true re-reads liveness AND HEAD at the moment of deletion; fresh=false judges from the
// scan-time snapshot. Returns {ok, code, offenders?, live_pids?, basis?} where basis carries the
// matched remote mainline and its sha at judgement time.
function autoRemovalVerdict(mainPath, row, ctx) {
  const origin = ctx.origin;
  if (!origin || !origin.ok) return { ok: false, code: origin && origin.why ? origin.why : 'origin_unverifiable', detail: origin && origin.detail };
  let head = row.head || '';
  if (ctx.fresh && !ctx.missingDir && row.path && fs.existsSync(row.path)) {
    const nowHead = git(row.path, ['rev-parse', 'HEAD']);
    if (!nowHead.ok) return { ok: false, code: 'head_unverifiable' };
    head = nowHead.out.trim();
    // HEAD moved since the scan: keep, even when the new HEAD is also on a remote mainline.
    // The scan-time judgement (cleanliness, lease, pin) no longer describes this tree.
    if (row.head && head !== row.head) return { ok: false, code: 'head_changed' };
  }
  if (!ctx.missingDir) {
    // Condition 3: no process user. Fresh pass re-reads /proc; scan pass judges the snapshot.
    // The finding-4 registered-process-group gate is a MARKED-worktree rule (only a marker carries
    // a run_id to register a family with): an unmarked worktree has no family to look up, so the
    // group leg is skipped there — the cwd/exe liveness legs below still apply in full.
    if (ctx.fresh) {
      const livePids = findLivePids(row.path, { procRoot: procRootDir() });
      const busy = busyNow(row.path);
      const group = ctx.registered ? processGroupBusy(row.path, procRootDir(), ctx.registered) : { busy: false, pids: [] };
      if (livePids === null || busy.unknown || (group.busy && group.unknown)) return { ok: false, code: 'proc_unavailable' };
      if (group.busy) return { ok: false, code: group.why || 'live_process_group', live_pids: group.pids || [] };
      if (livePids.length > 0) return { ok: false, code: 'process_cwd_inside', live_pids: livePids };
      if (busy.busy) return { ok: false, code: 'process_in_use', live_pids: typeof busy.pid === 'number' ? [busy.pid] : [] };
    } else {
      const use = worktreeInUse(ctx.procs, row.path);
      if (use.busy) return { ok: false, code: use.unknown ? 'proc_unavailable' : (use.via === 'cwd' ? 'process_cwd_inside' : 'process_in_use'), live_pids: typeof use.pid === 'number' ? [use.pid] : [] };
      const group = ctx.registered ? processGroupBusy(row.path, procRootDir(), ctx.registered, ctx.snapshot) : { busy: false, pids: [] };
      if (group.busy) return { ok: false, code: group.why || 'live_process_group', live_pids: group.pids || [] };
    }
    // Condition 2: full cleanliness (untracked AND ignored; only the exempt shapes pass).
    const clean = autoCleanStatus(row.path);
    if (!clean.clean) return { ok: false, code: clean.why === 'dirty' ? 'unmerged_content' : clean.why, offenders: clean.offenders };
  }
  // Condition 1: origin ancestry (never relaxed by --integration-ref).
  const m = headOnMainline(mainPath, head, origin.mainlines);
  if (!m) return { ok: false, code: 'head_not_on_remote_mainline' };
  if (m.unverifiable) return { ok: false, code: 'origin_unverifiable' };
  return { ok: true, code: 'auto_verdict_ok', basis: { mainline: m.name, mainline_sha: m.sha, head } };
}

// Missing-dir registrations go through the shared rule, which re-verifies
// absence, lock, and process use before dropping exactly this registration.
function removeWorktreeRegistration(common, mainPath, wtPath) {
  return safeDelete.pruneMissingWorktree({ repo: mainPath, path: wtPath, ctx: { procRoot: procRootDir() } }).removed === true;
}

// Durable pre-deletion record (PM 01MAEKBCP6): the EXISTING worktree-removals.jsonl through the
// SAME durable writer the manual reap uses — no third log file. Written as a decision row
// (phase "decision", outcome "pending") BEFORE the delete; a false return (unwritable log) means
// the caller keeps the item. Every field the PM asked for is on the row: who ran it (runner:
// seat name or pid + parent command), which program (script absolute path + its repo's commit),
// path, branch, full HEAD, matched remote mainline and its sha at judgement, verdict basis, time.
let removalIdentityCache = null;
function removalIdentity() {
  if (!removalIdentityCache) {
    let parentCommand = null;
    try {
      // /proc/self/stat field 4 is the ppid (after "comm)"); its cmdline is the parent command.
      const stat = fs.readFileSync('/proc/self/stat', 'utf8');
      const ppid = parseInt(stat.slice(stat.indexOf(') ') + 2).trim().split(' ')[1], 10);
      if (Number.isInteger(ppid) && ppid > 0) parentCommand = fs.readFileSync(`/proc/${ppid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 200) || null;
    } catch { parentCommand = null; } // unreadable parent: the field stays null, never invented
    let repoCommit = null;
    const c = git(__dirname, ['rev-parse', 'HEAD']);
    if (c.ok && /^[0-9a-f]{40,}$/.test(c.out.trim())) repoCommit = c.out.trim();
    removalIdentityCache = {
      runner: { seat: process.env.FLEET_SEAT || process.env.AUTOPILOT_SEAT || null, pid: process.pid, parent_command: parentCommand },
      program: { script: path.resolve(__filename), repo_commit: repoCommit },
    };
  }
  return removalIdentityCache;
}
function appendRemovalRecord(rec) {
  return _auditWorktreeRemovalDurable({
    remover: 'repo-residue-sweep.js',
    path: typeof rec.path === 'string' ? rec.path : null,
    branch: rec.branch || null,
    tip: rec.head || null,
    mainline: rec.mainline || null,
    mainline_sha: rec.mainline_sha || null,
    basis: rec.reason || null,
    ...removalIdentity(),
    lock: 'held_by_us', pids: [], decision: 'remove', phase: 'decision', outcome: 'pending',
    reason: rec.reason || '',
  });
}

// Shared provenance for EVERY durable phase "result" row: who ran it (runner), which program
// (program), the full HEAD sha at judgement (tip), the matched remote mainline and its sha, and
// the verdict basis. All result writers spread these fields instead of assembling them locally.
// rec may pass tip/head, mainline/mainline_sha directly or via verdict (a verdict basis object).
function resultProvenance(rec) {
  const r = rec || {};
  const v = r.verdict && typeof r.verdict === 'object' ? r.verdict : {};
  return {
    ...removalIdentity(),
    tip: r.tip || r.head || v.head || null,
    mainline: r.mainline || v.mainline || null,
    mainline_sha: r.mainline_sha || v.mainline_sha || null,
    basis: r.basis || r.reason || null,
  };
}

// The post-delete result line: closes the pending decision row with outcome "removed".
function appendRemovalResult(rec) {
  return _auditWorktreeRemovalDurable({
    remover: 'repo-residue-sweep.js',
    path: typeof rec.path === 'string' ? rec.path : null,
    branch: rec.branch || null,
    ...resultProvenance(rec),
    lock: 'held_by_us', pids: [], decision: 'remove', phase: 'result', outcome: 'removed',
    reason: rec.reason || '',
  });
}

// A removal row was appended BEFORE the delete but the delete itself then held (a late keep):
// the pending decision row is closed with a skip result row so the log never names a removal
// that did not happen. The caller passes the verdict that cleared the decision row so the
// result row carries the same provenance (tip/mainline/mainline_sha/basis) as the decision.
function appendKeepCompensation(rec) {
  return _auditWorktreeRemovalDurable({
    remover: 'repo-residue-sweep.js',
    path: typeof rec.path === 'string' ? rec.path : null,
    branch: rec.branch || null,
    ...resultProvenance(rec),
    lock: 'held_by_us', pids: [], decision: 'skip', phase: 'result', outcome: 'skipped',
    reason: rec.reason || '',
  });
}

// Manual-reap removal record (Fleet-Task 01MAEJZPS12MXH8TMRRM0ZJSE2 item 5): the SAME durable
// writer and the SAME decision/result shape the automatic paths use — a decision row (outcome
// "pending") BEFORE the delete, a result row after it. A failed decision write means DO NOT
// DELETE (the caller keeps the worktree and names removal_log_write_failed); a failed result
// write is reported by the caller but never undoes a delete already done. The manual deletion
// conditions themselves are unchanged: this only records them. The matched remote mainline is
// drawn from the already-fetched remote-tracking refs (no fetch on the manual path); when the
// HEAD matches none, mainline/mainline_sha stay null — never invented.
function manualRemovalBasis(mainPath, w) {
  const mainlines = [];
  for (const name of ORIGIN_MAINLINES) {
    const r = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}^{commit}`]);
    if (r.ok && r.out.trim()) mainlines.push({ name: `origin/${name}`, sha: r.out.trim() });
  }
  const m = headOnMainline(mainPath, w.head || '', mainlines);
  const matched = m && !m.unverifiable ? m : null;
  return {
    head: w.head || null,
    mainline: matched ? matched.name : null,
    mainline_sha: matched ? matched.sha : null,
    reason: w.class === 'missing-dir' ? 'missing_dir' : 'clean_integrated',
  };
}
function appendManualRemovalDecision(mainPath, w) {
  const basis = manualRemovalBasis(mainPath, w);
  const ok = _auditWorktreeRemovalDurable({
    remover: 'repo-residue-sweep.js', repo: mainPath, path: w.path, branch: w.branch || null,
    tip: basis.head, mainline: basis.mainline, mainline_sha: basis.mainline_sha, basis: basis.reason,
    ...removalIdentity(),
    lock: 'held_by_us', pids: [], decision: 'remove', phase: 'decision', outcome: 'pending',
    reason: basis.reason,
  });
  return ok ? basis : null;
}
function appendManualRemovalResult(mainPath, w, basis, outcome, reason) {
  return _auditWorktreeRemovalDurable({
    remover: 'repo-residue-sweep.js', repo: mainPath, path: w.path, branch: w.branch || null,
    ...resultProvenance({
      tip: basis && basis.head ? basis.head : (w.head || null),
      mainline: basis && basis.mainline ? basis.mainline : null,
      mainline_sha: basis && basis.mainline_sha ? basis.mainline_sha : null,
      basis: reason || (basis && basis.reason) || null,
    }),
    lock: 'held_by_us', pids: [], decision: 'remove', phase: 'result', outcome: outcome === 'removed' ? 'removed' : 'remove_failed',
    reason: reason || (basis && basis.reason) || '',
  });
}

// The proof fields every removed item records: path and branch come from the row; these are the
// full HEAD sha, the matched remote mainline, that mainline's sha at judgement time, and when.
function removalFields(basis) {
  return {
    head: basis && basis.head ? basis.head : null,
    mainline: basis && basis.mainline ? basis.mainline : null,
    mainline_sha: basis && basis.mainline_sha ? basis.mainline_sha : null,
    removed_at: new Date().toISOString(),
  };
}

function runAuto(o, mainPath, integrationSha, integrationBranch, common, deadline = null) {
  const cfg = loadResidueConfig();
  const nowMs = Date.now();
  const resultPath = path.join(common, AUTO_RESULT_NAME);
  const dryRun = o.dryRun === true;
  // --dry-run is the same judgement with none of the writes: nothing deleted, no registration
  // touched, no result file, no ledger compaction, no tmp prune, no audit rows, no archive —
  // the ONLY write allowed is the origin fetch. It runs even with auto_reap off.
  autoAuditQuiet = dryRun;
  if (!cfg.auto_reap && !dryRun) {
    const skipped = { schema: 'autopilot.residue-auto/1', skipped: 'auto_reap_disabled', config: cfg };
    writeStdout(`${JSON.stringify(skipped)}\n`);
    return 0;
  }
  // main() already loaded the seat table once per run; reuse it instead of spawning
  // `fleet peers --json` a second time (review: duplicate-seat-table-load). Only force the
  // blockOnSeatTable flag runAuto needs — a close-session run must not inherit it.
  removalCtx = { seats: removalCtx.seats, blockOnSeatTable: true };
  const procs = readProcUse();
  // The identity-verified pin is ONE develop_sha for the whole run (weak-merge-proof fix): the
  // remote tip is drawn once here, never per worktree — an ls-remote per candidate is pure cost
  // (the suite's 300 s budget is subprocess-bound) and would let a mid-run remote move split the
  // run into two pins. null = no usable pin = every non-ticket release keeps (unchanged).
  const runDevelopSha = pinnedDevelopShaSweep(mainPath);
  const sig = loadCampaignSignal(common);
  const removed = []; const archived = []; const kept = []; const failedWorktrees = new Set(); const failedBranches = new Set();
  const notes = [];
  let stopRemoves = false; // finding 5 (audit-delete-anyway): a failed result write stops later removes
  // ONE origin fetch per round (time-capped, remote-tracking refs only): every autoRemovalVerdict
  // below judges HEAD against the mainlines it enumerates. When it fails, nothing in the repo is
  // deleted — every verdict answers keep with the reason code (no_origin / fetch_failed /
  // no_remote_mainline / origin_unverifiable).
  const origin = fetchOriginState(mainPath, deadline);
  if (!origin.ok) notes.push(`auto_reap_origin: ${origin.why}${origin.detail ? `: ${origin.detail}` : ''}`);
  // Per-(fleet_task, tip) merge evidence, memoized for the run: the verdict depends on both, and
  // the remote pin is fixed for the run, so re-drawing `git log --all` + the binding for a
  // (ticket, tip) pair already judged is pure cost. A stored entry is always a completed judgement.
  const ticketEvidenceMemo = new Map();
  if (!sig.reliable) notes.push(`campaign_signal_unavailable: ${sig.why.join('; ')}`);
  const heldByCampaign = (root) => sig.unresolved.has(root);

  // Progress is an ordering hint only (path + HEAD sha + last checked time, kept in the existing
  // auto result file): never a skip and never a deletion authorisation. A missing/corrupt record
  // falls back to the original worktree-list order.
  const readWorktreeProgress = () => {
    try {
      const j = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      const arr = j && Array.isArray(j.worktree_checks) ? j.worktree_checks : [];
      const m = new Map();
      for (const e of arr) {
        if (!e || typeof e.path !== 'string' || typeof e.head !== 'string') continue;
        let ms = NaN;
        if (typeof e.checked_at === 'string') ms = Date.parse(e.checked_at);
        if (!Number.isFinite(ms) && typeof e.checked_at_epoch === 'number' && Number.isFinite(e.checked_at_epoch)) ms = e.checked_at_epoch * 1000;
        if (!Number.isFinite(ms)) continue;
        m.set(e.path, { head: e.head, checked_at_ms: ms });
      }
      return m;
    } catch { return new Map(); }
  };
  const prevProgress = readWorktreeProgress();

  const rawWts = listWorktrees(mainPath).filter((w) => path.resolve(w.path) !== mainPath);
  const orderedWts = rawWts.map((wt, idx) => {
    const p = path.resolve(wt.path);
    const prev = prevProgress.get(p);
    const unchecked = !(prev && prev.head === (wt.head || ''));
    return { wt, idx, p, prev, unchecked };
  }).sort((a, b) => {
    if (a.unchecked !== b.unchecked) return a.unchecked ? -1 : 1;
    if (!a.unchecked && a.prev.checked_at_ms !== b.prev.checked_at_ms) return a.prev.checked_at_ms - b.prev.checked_at_ms;
    return a.idx - b.idx;
  });

  // ONE /proc snapshot for the whole scan pass: every worktree's cwd leg (livePidsIn) and
  // process-group leg (processGroupBusy) judge from it instead of re-reading all ~33k pids per
  // worktree. The re-check pass keeps its own fresh reads (a process may have started since).
  const scanSnapshot = readProcSnapshot(procRootDir());
  const keptWorktreeRows = [];
  const keptProgress = new Map();
  const removedPaths = new Set();
  const keepRow = (row, why, extra) => {
    kept.push(Object.assign({ kind: 'worktree', path: row.path, class: row.class, why }, extra || {}));
    keptWorktreeRows.push(row);
    keptProgress.set(row.path, { head: row.head || '', checked_at_ms: Date.now() });
  };

  const processOneAutoWorktree = (wt) => {
    const p = path.resolve(wt.path);
    const row = { path: p, branch: wt.branch, head: wt.head, class: null, dirty_lines: null, lock_held: null, marker: null, age_days: null, integrated: null, reason: '' };
    if (!fs.existsSync(p)) {
      row.class = 'missing-dir'; row.reason = wt.prunable || 'directory absent';
      // A gone directory's registration clears only when its HEAD is on a remote mainline too
      // (the shared verdict, missing-dir leg). Targeted removal of THIS registration only —
      // The shared rule drops exactly this registration, never other not-yet-qualified ones.
      const vGone = autoRemovalVerdict(mainPath, { path: p, head: wt.head }, { origin, missingDir: true });
      if (!vGone.ok) {
        keepRow(row, vGone.code);
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: vGone.code, lock: 'unavailable', live_pids: [], outcome: 'skipped' });
        return;
      }
      // The durable jsonl record precedes the delete; a failed append keeps the registration.
      if (!dryRun && !appendRemovalRecord({ kind: 'worktree', path: p, branch: row.branch || null, ...removalFields(vGone.basis), reason: 'missing_dir' })) {
        keepRow(row, 'removal_log_write_failed');
        failedWorktrees.add(p);
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'removal_log_write_failed', lock: 'unavailable', live_pids: [], outcome: 'failed' });
        return;
      }
      if (!dryRun && !removeWorktreeRegistration(common, mainPath, p)) {
        keepRow(row, 'pruneMissingWorktree did not drop the entry (locked?)');
        failedWorktrees.add(p);
        appendKeepCompensation({ kind: 'worktree', path: p, branch: row.branch || null, verdict: vGone.basis, reason: 'registration_removal_failed' });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'missing_dir', lock: 'unavailable', live_pids: [], outcome: 'failed' });
        return;
      }
      const still = new Set(listWorktrees(mainPath).map((x) => path.resolve(x.path)));
      if (!dryRun && still.has(p)) {
        keepRow(row, 'pruneMissingWorktree did not drop the entry (locked?)');
        failedWorktrees.add(p);
        appendKeepCompensation({ kind: 'worktree', path: p, branch: row.branch || null, verdict: vGone.basis, reason: 'registration_removal_failed' });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'missing_dir', lock: 'unavailable', live_pids: [], outcome: 'failed' });
      } else {
        removedPaths.add(p);
        removed.push({ kind: 'worktree', path: p, class: row.class, reason: 'missing_dir', branch: row.branch || null, ...removalFields(vGone.basis) });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'missing_dir', lock: 'unavailable', live_pids: [], outcome: 'removed' });
        // closes the pending decision row — never in a dry run (no writes, not even the log)
        if (!dryRun) appendRemovalResult({ kind: 'worktree', path: p, branch: row.branch || null, ...removalFields(vGone.basis), reason: 'missing_dir' });
      }
      return;
    }
    row.expected_gitdir = expectedGitdir(common, p);
    if (!row.expected_gitdir || !gitfileIntact(p, row.expected_gitdir)) {
      row.class = 'tampered'; row.reason = 'gitfile_repointed';
      keepRow(row, 'tampered');
      return;
    }
    row.marker = readMarker(p);
    row.marker_strict = parseSchema2Marker(path.join(p, '.autopilot-worktree'));
    row.lock_held = lockHeld(path.join(p, '.autopilot-worktree.lock'));
    let ageMs = null;
    if (row.marker && /^\d+$/.test(row.marker.created_at || '')) ageMs = nowMs - Number(row.marker.created_at) * 1000;
    else { try { ageMs = nowMs - fs.statSync(p).mtimeMs; } catch { ageMs = null; } }
    row.age_days = ageMs === null ? null : Math.round(ageMs / 864000) / 100;
    if (row.lock_held === true) {
      row.class = 'live'; row.reason = 'worktree lock is held by a running rail';
      keepRow(row, 'live');
      return;
    }
    // A lock file whose state cannot be measured (no flock binary) is not "not held": the
    // worktree is unverifiable and reap never touches that class.
    if (row.lock_held === null) {
      row.class = 'unverifiable'; row.reason = 'lock file present but flock unavailable: liveness unknowable';
      keepRow(row, 'unverifiable');
      return;
    }
    annotateWorktrees([row], cfg, nowMs, procs, mainPath);
    // Cheap integration/is-integrated judgement BEFORE any `git status` call (the expensive leg).
    const verdict = row.head ? isIntegrated(mainPath, row.head, integrationSha) : null;
    const successor = row.marker_strict && row.marker_strict.valid && row.marker_strict.superseded_by;
    if (successor && successor !== row.branch) {
      const ref = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${successor}^{commit}`]);
      row.superseded_integrated = ref.ok && isAncestor(mainPath, ref.out, integrationSha) === true;
    }
    let classAssigned = false;
    const ensureClass = () => {
      if (classAssigned) return true;
      classAssigned = true;
      if (verdict === null) {
        row.integrated = null;
        row.class = 'unverifiable';
        row.reason += (row.reason ? '; ' : '') + 'merge-base could not run';
        return false;
      }
      // annotateWorktrees may have already demoted this row to 'busy' (a known or UNKNOWN process
      // user); the clean class must never cover that demotion back.
      assignIntegrated(row, verdict);
      if (verdict.integrated) {
        if (row.class !== 'busy') row.class = 'clean-integrated';
        row.reason += (row.reason ? '; ' : '') + (row.integrated_by === 'patch_id' ? 'every commit matches the integration ref by patch-id' : 'HEAD is an ancestor of the integration ref');
      } else {
        if (row.class !== 'busy') row.class = 'clean-unintegrated';
        row.reason += (row.reason ? '; ' : '') + 'clean, but HEAD is not integrated';
      }
      return true;
    };
    // The expensive `git status` leg: called ONLY once the cheap judgements did not already keep
    // the worktree. Returns false when status decided a keep (unverifiable/dirty/recent live).
    const statusAndClass = () => {
      // The SAME full-cleanliness rule as the release condition (autoCleanStatus in safe-delete.js):
      // an ignored NON-exempt file is dirt, the two lifecycle files and a whole ignored top-level
      // build directory are exempt, an unreadable status is unverifiable (never clean).
      const st = autoCleanStatus(p);
      if (st.why === 'status_unreadable') {
        row.class = 'unverifiable';
        row.reason += (row.reason ? '; ' : '') + `git status failed: ${st.offenders.join(', ')}`;
        keepRow(row, 'unverifiable');
        return false;
      }
      row.dirty_lines = st.offenders.length;
      if (st.offenders.length > 0) {
        // The keep why keeps the release rule's vocabulary for this state: dirt that is ONLY
        // ignored (non-exempt) files is not an uncommitted change — the in-lock rule and the
        // removal verdict (line ~2111) both read that state as unmerged_content. Genuine
        // uncommitted/untracked dirt keeps 'dirty', exactly as the pre-shared-rule scan did.
        const why = st.offenders.every((s) => s.startsWith('!! ')) ? 'unmerged_content' : 'dirty';
        row.class = 'dirty';
        row.reason += `${st.offenders.length} uncommitted path(s)`;
        keepRow(row, why);
        return false;
      }
      if (!ensureClass()) { keepRow(row, 'unverifiable'); return false; }
      const rh = recentActivityHours();
      if (row.integrated !== null && row.integrated_by !== 'ancestor' && !row.superseded_integrated && rh > 0) {
        const last = recentActivityMs(mainPath, p, wt.branch);
        if (last !== null && nowMs - last < rh * 3600 * 1000) {
          row.class = 'live';
          row.reason += `; recent activity (under ${rh}h): in use, not a leftover`;
          keepRow(row, 'live');
          return false;
        }
      }
      return true;
    };
    // Cheap hold legs that need no `git status`: seat table, seat cwd, git worktree lock. The
    // removal functions re-check all of these at the moment of deletion.
    const cheapRemovalHold = () => {
      const seats = removalCtx.seats;
      if (!seats || seats.ok !== true) return { why: 'seat_table_unavailable', member: null };
      const hit = seatHit(p, seats.members);
      if (hit) return { why: 'seat_cwd', member: hit.member };
      if (wt.locked) return { why: 'git_locked', member: null };
      return null;
    };
    const keepByCheapHold = (hold) => {
      if (!hold) return false;
      ensureClass();
      const extra = hold.member ? { member: hold.member } : undefined;
      keepRow(row, hold.why, extra);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: hold.why, lock: 'free', live_pids: [], outcome: 'skipped' });
      return true;
    };

    if (verdict === null) {
      ensureClass();
      keepRow(row, 'unverifiable');
      return;
    }

    if (row.marker_valid !== true) {
      if (row.marker_valid === false) {
        ensureClass();
        keepRow(row, 'marker_invalid');
        return;
      }
      // ---- unmarked worktree ----
      if (row.cwd_busy !== false) {
        const livePidsNmRaw = livePidsIn(p, scanSnapshot);
        const livePidsNm = Array.isArray(livePidsNmRaw) ? livePidsNmRaw : [];
        const why = (row.cwd_busy === null || livePidsNmRaw === null)
          ? 'proc_unavailable'
          : (livePidsNm.length > 0 ? 'process_cwd_inside' : (row.in_use && row.in_use.via && row.in_use.via !== 'cwd' ? 'process_in_use' : 'process_cwd_inside'));
        const extraNm = {};
        if (livePidsNm.length > 0) extraNm.live_pids = livePidsNm;
        if (why === 'proc_unavailable' && lastProcMeta.proc_error) extraNm.proc_error = lastProcMeta.proc_error;
        ensureClass();
        row.class = 'busy';
        keepRow(row, why, Object.keys(extraNm).length ? extraNm : undefined);
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: why === 'process_cwd_inside' ? 'live_process_cwd' : why, lock: row.lock_held === false ? 'free' : 'unavailable', live_pids: livePidsNm, outcome: 'skipped' });
        return;
      }
      ensureClass();
      if (verdict.integrated !== true) { keepRow(row, 'no_marker'); return; }
      if (!(recentActivityHours() > 0)) { keepRow(row, 'no_marker'); return; }
      if (keepByCheapHold(cheapRemovalHold())) return;
      if (!statusAndClass()) return;
      // unmarked removal decision (re-checks kept: integration, cleanliness, liveness)
      const integNm = row.head ? isIntegrated(mainPath, row.head, integrationSha) : null;
      if (integNm === null) { keepRow(row, 'no_marker'); return; }
      if (integNm.integrated !== true) { keepRow(row, 'unmerged_content'); return; }
      const cleanNm = noMarkerWorktreeClean(p);
      if (cleanNm.state === 'error') { keepRow(row, cleanNm.why); failedWorktrees.add(p); return; }
      if (cleanNm.state !== 'clean') { keepRow(row, 'dirty'); return; }
      if (!(recentActivityHours() > 0)) { keepRow(row, 'no_marker'); return; }
      const livePidsNowNm = findLivePids(p, { procRoot: procRootDir() });
      const againNm = busyNow(p);
      if (livePidsNowNm === null || livePidsNowNm.length > 0 || againNm.busy) {
        const why = (livePidsNowNm === null || (livePidsNowNm.length === 0 && againNm.unknown))
          ? 'proc_unavailable'
          : (livePidsNowNm.length > 0 ? 'process_cwd_inside' : 'process_in_use');
        keepRow(row, why, livePidsNowNm && livePidsNowNm.length > 0 ? { live_pids: livePidsNowNm } : undefined);
        return;
      }
      // The shared verdict, scan pass and then fresh pass: origin ancestry + full cleanliness +
      // no process user. Both must clear before the removal (2026-12-22 incident rules).
      const vNm0 = autoRemovalVerdict(mainPath, row, { origin, procs, registered: null });
      if (!vNm0.ok) { keepRow(row, vNm0.code, vNm0.offenders ? { offenders: vNm0.offenders.slice(0, 10) } : undefined); return; }
      const vNm1 = autoRemovalVerdict(mainPath, row, { origin, registered: null, fresh: true });
      if (!vNm1.ok) { keepRow(row, vNm1.code, vNm1.offenders ? { offenders: vNm1.offenders.slice(0, 10) } : undefined); return; }
      // The durable jsonl record precedes the delete; a failed append keeps the worktree.
      if (!dryRun && !appendRemovalRecord({ kind: 'worktree', path: p, branch: row.branch || null, ...removalFields(vNm1.basis), reason: 'no_marker_integrated' })) {
        keepRow(row, 'removal_log_write_failed');
        failedWorktrees.add(p);
        return;
      }
      // Dry run: the verdict cleared both passes — record the would-remove, delete nothing.
      if (dryRun) {
        removed.push({ kind: 'worktree', path: p, class: row.class, reason: 'no_marker_integrated', branch: row.branch || null, ...removalFields(vNm1.basis) });
        return;
      }
      const rNm = removeNoMarkerWorktree(mainPath, row, nowMs);
      if (rNm.ok) {
        removedPaths.add(p);
        removed.push({ kind: 'worktree', path: p, class: row.class, reason: 'no_marker_integrated', branch: row.branch || null, ...removalFields(vNm1.basis) });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'no_marker_integrated', lock: rNm.lock || 'free', live_pids: [], outcome: 'removed' });
        appendRemovalResult({ kind: 'worktree', path: p, branch: row.branch || null, ...removalFields(vNm1.basis), reason: 'no_marker_integrated' }); // closes the pending decision row
      } else {
        const extraFail = {};
        if (rNm.member) extraFail.member = rNm.member;
        if (rNm.proc_error) extraFail.proc_error = rNm.proc_error;
        if (rNm.live_pids && rNm.live_pids.length) extraFail.live_pids = rNm.live_pids;
        if (rNm.blockers) extraFail.blockers = rNm.blockers;
        if (rNm.blocker_total !== undefined) extraFail.blocker_total = rNm.blocker_total;
        if (rNm.needs_root_query) extraFail.needs_root_query = rNm.needs_root_query;
        keepRow(row, rNm.why, Object.keys(extraFail).length ? extraFail : undefined);
        if (rNm.outcome === 'failed') failedWorktrees.add(p);
        appendKeepCompensation({ kind: 'worktree', path: p, branch: row.branch || null, verdict: vNm1.basis, reason: rNm.why || 'no_marker_integrated' });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: rNm.why || 'no_marker_integrated', lock: rNm.lock || 'unavailable', live_pids: [], outcome: rNm.outcome || 'failed' });
      }
      return;
    }

    // ---- marked worktree ----
    const m = row.marker_strict;
    const livePidsRaw = livePidsIn(p, scanSnapshot);
    const livePids = Array.isArray(livePidsRaw) ? livePidsRaw : [];
    const registered = residueRecordRegisteredFamily(common, m.run_id);
    const group = processGroupBusy(p, procRootDir(), registered, scanSnapshot);
    if (row.cwd_busy !== false || livePidsRaw === null || livePids.length > 0 || group.busy) {
      const why = (row.cwd_busy === null || livePidsRaw === null)
        ? 'proc_unavailable'
        : (livePids.length > 0
          ? 'process_cwd_inside'
          : (group.busy
            ? (group.why || 'live_process_group')
            : (row.in_use && row.in_use.via && row.in_use.via !== 'cwd' ? 'process_in_use' : 'process_cwd_inside')));
      const whyPids = livePids.length > 0 ? livePids : group.pids;
      const extraMk = {};
      if (whyPids.length > 0) extraMk.live_pids = whyPids;
      if (why === 'proc_unavailable' && lastProcMeta.proc_error) extraMk.proc_error = lastProcMeta.proc_error;
      ensureClass();
      row.class = 'busy';
      keepRow(row, why, Object.keys(extraMk).length ? extraMk : undefined);
      logWorktreeRemoval({
        remover: 'repo-residue-sweep.js',
        path: p,
        branch: row.branch,
        reason: why === 'process_cwd_inside' ? 'live_process_cwd' : why,
        lock: row.lock_held === false ? 'free' : 'unavailable',
        live_pids: whyPids,
        outcome: 'skipped',
      });
      return;
    }
    if (row.lease === 'lease' && !row.lease_expired) {
      ensureClass();
      keepRow(row, 'explicit_lease_unexpired');
      return;
    }
    // A marker worktree always carries its lifetime lock (.autopilot-worktree.lock): its absence
    // is no registration evidence (unregistered-cwd-idle fix, finding 4) — the removal is refused,
    // never read "free". The lock_held === null case already classified the row 'unverifiable'.
    if (row.lock_held === false) {
      const lockPath = path.join(p, '.autopilot-worktree.lock');
      let lockMissing = false;
      try { fs.lstatSync(lockPath); } catch (e) { lockMissing = !!(e && e.code === 'ENOENT'); }
      if (lockMissing) {
        ensureClass();
        keepRow(row, 'lock_missing');
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'lock_missing', lock: 'unavailable', live_pids: [], outcome: 'skipped' });
        return;
      }
    }
    // Ticket-aware reclaim (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ): a clean, unlocked, process-free
    // marker worktree whose residue record's fleet task already has a merge record pinned to the
    // identity-verified develop_sha is released on the ticket, not on commit containment or branch
    // name. Evaluated BEFORE the lease/expiry rule: the ticket rule is the task's release condition;
    // the lease rules below stay as they are. The release needs the worktree's own tip, so a
    // missing tip cannot be a release.
    const ticketTask = row.marker_strict && row.marker_strict.valid ? residueRecordFleetTask(common, row.marker_strict.run_id) : '';
    let ticketEvidence = null;
    if (ticketTask && row.head) {
      const memoKey = `${ticketTask}\u0000${row.head}`;
      if (ticketEvidenceMemo.has(memoKey)) {
        ticketEvidence = ticketEvidenceMemo.get(memoKey);
      } else {
        const ev = taskMergeEvidenceRepo(mainPath, ticketTask, row.head);
        ticketEvidence = ev.mergeRecorded ? ev : null; // no verdict = no release
        ticketEvidenceMemo.set(memoKey, ticketEvidence);
      }
    }
    const ticketMerged = Boolean(ticketEvidence);
    if (verdict.integrated !== true && !row.superseded_integrated && !row.lease_expired && !ticketMerged) {
      ensureClass();
      keepRow(row, 'lease_not_expired');
      return;
    }
    if (row.detached || row.head_is_branch_tip !== true) {
      ensureClass();
      keepRow(row, 'detached_or_head_not_branch_tip');
      return;
    }
    if (m.branch !== row.branch) {
      ensureClass();
      keepRow(row, 'marker_branch_mismatch');
      return;
    }
    if (!sig.reliable && m.root_run_id !== m.run_id) {
      ensureClass();
      keepRow(row, 'campaign_signal_unavailable');
      return;
    }
    if (sig.reliable && heldByCampaign(m.root_run_id)) {
      ensureClass();
      keepRow(row, 'unresolved_campaign');
      return;
    }
    const livePidsNow = findLivePids(p, { procRoot: procRootDir() });
    const again = busyNow(p); // a process may have started since the scan above
    const groupNow = processGroupBusy(p, procRootDir(), registered); // PM ruling g2 (a): same re-check, group leg
    if (livePidsNow === null || livePidsNow.length > 0 || again.busy || groupNow.busy) {
      const why = livePidsNow === null ? 'proc_unavailable'
        : (livePidsNow.length > 0 ? 'process_cwd_inside'
        : (groupNow.busy ? (groupNow.why || 'live_process_group') : (again.unknown ? 'proc_unavailable' : 'process_in_use')));
      const pids = livePidsNow && livePidsNow.length > 0 ? livePidsNow
        : (groupNow.busy ? groupNow.pids : (typeof again.pid === 'number' ? [again.pid] : []));
      ensureClass();
      row.class = 'busy';
      keepRow(row, why, pids.length > 0 ? { live_pids: pids } : undefined);
      logWorktreeRemoval({
        remover: 'repo-residue-sweep.js',
        path: p,
        branch: row.branch,
        reason: livePidsNow && livePidsNow.length > 0 ? 'live_process_cwd' : why,
        lock: 'free',
        live_pids: pids,
        outcome: 'skipped',
      });
      return;
    }
    if (keepByCheapHold(cheapRemovalHold())) return;
    // The expensive `git status` classification leg: only candidates reaching here run it.
    if (!statusAndClass()) return;
    // The release condition (unmerged-auto-remove fix, finding 2): an automatic removal of a
    // marker worktree is allowed only when BOTH hold —
    //   (a) `git status --ignored` carries nothing outside the lifetime-file whitelist (the
    //       untracked marker + lock the rail owns); any other untracked/ignored payload keeps it;
    //   (b) HEAD carries no commit of its OWN outside the pinned develop_sha: with the ticket
    //       evidence the binding is the landing proof (a squash re-land leaves the original
    //       commits outside develop by design); without it (clean-integrated / lease-expired
    //       path) the tip must be an ancestor of the pinned develop_sha, else the automatic
    //       removal is refused — an unmerged control must fail closed, not merely skip.
    // Both are re-read here (the scan may be seconds old); removeMarkerWorktree holds the
    // lifetime lock across the delete itself (and re-checks status under it).
    const reason0 = ticketMerged ? 'ticket_merged' : (row.class === 'clean-integrated' ? 'integrated' : 'lease_expired');
    // Full cleanliness (untracked AND ignored; only the lifecycle files and ignored build-output
    // dirs are exempt) — the shared judge's cleanliness leg, re-checked fresh below.
    const ignored = autoCleanStatus(p);
    if (!ignored.clean) {
      keepRow(row, 'unmerged_content', { offenders: ignored.offenders.slice(0, 10) });
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'unmerged_content', lock: row.lock_held === false ? 'free' : 'unavailable', live_pids: [], outcome: 'skipped' });
      return;
    }
    const headOutside = headOutsideVerdictSweep(mainPath, row.head, ticketEvidence ? ticketEvidence.developSha : runDevelopSha, ticketEvidence);
    if (headOutside === null) {
      keepRow(row, 'develop_sha_unverifiable');
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'develop_sha_unverifiable', lock: row.lock_held === false ? 'free' : 'unavailable', live_pids: [], outcome: 'skipped' });
      return;
    }
    // Auto never archives (no refs/archive, no remote push, superseded or not): an unlanded HEAD
    // is kept; only the shared verdict's origin-ancestry leg releases a HEAD, and then the
    // commits are provably on the remote mainline, so no archive pin is needed.
    if (headOutside === 'unlanded') {
      keepRow(row, 'unmerged_content');
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'unmerged_content', lock: row.lock_held === false ? 'free' : 'unavailable', live_pids: [], outcome: 'skipped' });
      return;
    }
    // The durable proof row (finding 5): every field the row carries is non-null or the remove is
    // refused. The row's meaning differs by path: the ticket release binds the landing proof
    // (task/merge/develop all drawn); the non-ticket paths (integrated / lease_expired) carry the
    // pinned develop_sha they were judged against — no pin drawn means no verdict means kept
    // (develop_sha_unverifiable above), so a released non-ticket row always has a develop_sha.
    const releaseDevelopSha = ticketEvidence ? ticketEvidence.developSha : runDevelopSha;
    if (ticketMerged
      ? !(row.head && ticketTask && ticketEvidence.mergeSource && ticketEvidence.mergeSha && releaseDevelopSha)
      : !(row.head && releaseDevelopSha)) {
      keepRow(row, 'proof_fields_missing');
      failedWorktrees.add(p);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'proof_fields_missing', lock: 'unavailable', live_pids: [], outcome: 'failed' });
      return;
    }
    // The shared verdict, scan pass (2026-12-22 incident rules): origin ancestry + full
    // cleanliness + no process user, on the scan-time snapshot. Judged again fresh below.
    const vMk0 = autoRemovalVerdict(mainPath, row, { origin, procs, registered, snapshot: scanSnapshot });
    if (!vMk0.ok) {
      keepRow(row, vMk0.code, vMk0.offenders ? { offenders: vMk0.offenders.slice(0, 10) } : undefined);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: vMk0.code, lock: row.lock_held === false ? 'free' : 'unavailable', live_pids: [], outcome: 'skipped' });
      return;
    }
    const decisionLock = 'held_by_us'; // removeMarkerWorktree holds the lifetime lock for the delete
    const preservation = `branch ${row.branch || '?'} kept at ${row.head || 'unknown tip'}`;
    // THE pre-deletion record (PM 01MAEKBCP6): one durable decision row on the shared
    // worktree-removals.jsonl, fsynced before anything else runs. It carries who ran the removal
    // and which program did (runner/program), the scan-pass verdict basis with the matched
    // remote mainline and its sha (basis/mainline/mainline_sha); the fresh-pass basis lands on
    // the result row that closes it.
    const decisionOk = !stopRemoves && logWorktreeRemovalDurable({
      remover: 'repo-residue-sweep.js',
      run_id: m.run_id || null, repo: mainPath, path: p, branch: row.branch || null,
      tip: row.head, task: ticketTask || null, task_source: ticketTask ? 'residue_record' : null,
      merge_source: ticketEvidence ? (ticketEvidence.mergeSource || null) : null,
      merge_sha: ticketEvidence ? (ticketEvidence.mergeSha || null) : null,
      develop_sha: releaseDevelopSha,
      mainline: vMk0.basis && vMk0.basis.mainline ? vMk0.basis.mainline : null,
      mainline_sha: vMk0.basis && vMk0.basis.mainline_sha ? vMk0.basis.mainline_sha : null,
      basis: vMk0.code || reason0,
      ...removalIdentity(),
      lock: decisionLock, pids: [], decision: 'remove', phase: 'decision', outcome: 'pending',
      reason: reason0, preservation,
    });
    if (!decisionOk) {
      keepRow(row, 'audit_write_failed');
      failedWorktrees.add(p);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: 'audit_write_failed', lock: 'unavailable', live_pids: [], outcome: 'failed' });
      return;
    }
    // stale-pid-lease fix: the LAST re-read before removeMarkerWorktree (which takes the lifetime
    // lock for the delete). The pids/group sample above, the lease flag from the scan, and the
    // git-status/rev-list/fsync work between them are all stale by now: re-read live pids, the
    // registered process group and the marker lease (fresh from disk) as the last step. Any busy
    // leg or an unexpired freshly-read lease keeps the tree and closes the pending decision row.
    const busyFinal = busyNow(p); // a process may have started since the re-check above
    const registeredFinal = residueRecordRegisteredFamily(common, m.run_id); // the record can change
    const groupFinal = processGroupBusy(p, procRootDir(), registeredFinal);
    // lease-reread-fail-open fix: the marker re-read must fail CLOSED. parseSchema2Marker returning
    // null means the file is ABSENT (its lstat failed) — the marker may legitimately have been
    // removed between scan and re-read, and the removal proceeds as before. A THROWN parse or an
    // INVALID marker object means the file EXISTS but could not be read (half-written JSON, a
    // repointed file, an unexpected read error): the lease rule cannot be judged, so the tree is
    // kept ('marker_reread_failed') and the pending decision row is closed — never deleted on an
    // unreadable marker.
    const markerFile = path.join(p, '.autopilot-worktree');
    let markerFinal = null;
    let markerRereadFailed = false;
    try { markerFinal = parseSchema2Marker(markerFile); } catch { markerRereadFailed = true; }
    if (!markerRereadFailed && markerFinal === null) {
      // parseSchema2Marker returned null: the file is gone. Confirm before trusting it — the
      // confirming lstat must only read ENOENT/ENOTDIR (the path components genuinely absent) as
      // "absent"; ANY other error (EACCES, EIO, EPERM, ...) leaves the marker's state unknowable
      // and its lease unjudged, so markerRereadFailed is set and the tree is KEPT (lstat-error-
      // as-absent fix: before this, every error was read as absent and a live-lease marker under a
      // failing lstat was deleted).
      let markerStillThere = false;
      try { fs.lstatSync(markerFile); markerStillThere = true; }
      catch (e) {
        if (!(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) markerRereadFailed = true;
      }
      if (markerStillThere) markerRereadFailed = true;
    }
    if (!markerRereadFailed && markerFinal && markerFinal.valid === false) markerRereadFailed = true;
    let leaseFinalUnexpired = false;
    if (!markerRereadFailed && markerFinal && markerFinal.valid) {
      // stale-pid-lease fix: the marker lease is re-read as the last step before the remove. An
      // EXPLICIT lease rewritten (or extended) after the scan keeps the tree; the default
      // created_at + lease_hours window is the scan's expiry rule and is NOT re-judged here —
      // a wall clock passing between scan and delete is not a lease rewrite.
      if (markerFinal.lease && Number(markerFinal.retention_expires_at) > Date.now() / 1000) leaseFinalUnexpired = true;
    }
    if (markerRereadFailed || busyFinal.busy || groupFinal.busy || leaseFinalUnexpired) {
      const why = markerRereadFailed ? 'marker_reread_failed'
        : (groupFinal.busy ? (groupFinal.why || 'live_process_group')
          : (leaseFinalUnexpired ? 'lease_unexpired_at_remove'
            : (busyFinal.unknown ? 'proc_unavailable' : 'process_in_use')));
      const pids = markerRereadFailed ? []
        : (groupFinal.busy ? groupFinal.pids : (typeof busyFinal.pid === 'number' ? [busyFinal.pid] : []));
      keepRow(row, why, pids.length > 0 ? { live_pids: pids } : undefined);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: why, lock: 'held_by_us', live_pids: pids, outcome: 'skipped' });
      const closeOk = logWorktreeRemovalDurable({
        remover: 'repo-residue-sweep.js',
        run_id: m.run_id || null, repo: mainPath, path: p, branch: row.branch || null,
        task: ticketTask || null, task_source: ticketTask ? 'residue_record' : null,
        merge_source: ticketEvidence ? (ticketEvidence.mergeSource || null) : null,
        merge_sha: ticketEvidence ? (ticketEvidence.mergeSha || null) : null,
        develop_sha: releaseDevelopSha,
        ...resultProvenance({ tip: row.head, verdict: vMk0.basis, basis: vMk0.code || reason0 }),
        lock: decisionLock, pids, decision: 'skip', phase: 'result', outcome: 'skipped',
        reason: why, preservation,
      });
      if (!closeOk) stopRemoves = true; // the pending decision was never closed
      return;
    }
    // The shared verdict, FRESH pass: judged again with new data at the moment of deletion —
    // a HEAD that moved, dirt or a process that appeared since the scan keeps the tree here.
    const vMk1 = autoRemovalVerdict(mainPath, row, { origin, registered, fresh: true });
    if (!vMk1.ok) {
      keepRow(row, vMk1.code, vMk1.offenders ? { offenders: vMk1.offenders.slice(0, 10) } : undefined);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: vMk1.code, lock: 'held_by_us', live_pids: vMk1.live_pids || [], outcome: 'skipped' });
      const closeOk = logWorktreeRemovalDurable({
        remover: 'repo-residue-sweep.js',
        run_id: m.run_id || null, repo: mainPath, path: p, branch: row.branch || null,
        task: ticketTask || null, task_source: ticketTask ? 'residue_record' : null,
        merge_source: ticketEvidence ? (ticketEvidence.mergeSource || null) : null,
        merge_sha: ticketEvidence ? (ticketEvidence.mergeSha || null) : null,
        develop_sha: releaseDevelopSha,
        ...resultProvenance({ tip: row.head, verdict: vMk0.basis, basis: vMk1.code }),
        lock: decisionLock, pids: vMk1.live_pids || [], decision: 'skip', phase: 'result', outcome: 'skipped',
        reason: vMk1.code, preservation,
      });
      if (!closeOk) stopRemoves = true;
      return;
    }
    // The pre-deletion record is the durable decision row above (one row, one file): the fresh
    // verdict has now cleared too, so the delete may proceed.
    const reason = reason0;
    // Dry run: the verdict cleared the fresh pass — record the would-remove, delete nothing.
    if (dryRun) {
      removed.push({ kind: 'worktree', path: p, class: row.class, reason, branch: row.branch, ...removalFields(vMk1.basis) });
      return;
    }
    const r = removeMarkerWorktree(mainPath, row);
    if (!r.ok && (r.why === 'seat_cwd' || r.why === 'seat_table_unavailable' || r.why === 'proc_unavailable' || r.why === 'git_locked' || r.why === 'git_lock_unavailable' || r.why === 'process_cwd_inside' || r.why === 'head_changed' || r.why === 'became dirty before removal')) {
      const extraR = {};
      if (r.member) extraR.member = r.member;
      if (r.proc_error) extraR.proc_error = r.proc_error;
      if (r.live_pids && r.live_pids.length) extraR.live_pids = r.live_pids;
      keepRow(row, r.why, Object.keys(extraR).length ? extraR : undefined);
      appendKeepCompensation({ kind: 'worktree', path: p, branch: row.branch || null, verdict: vMk1.basis, reason: r.why });
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: r.why, lock: 'free', live_pids: r.live_pids || [], outcome: 'skipped' });
      return;
    }
    if (r.ok) {
      removedPaths.add(p);
      removed.push({ kind: 'worktree', path: p, class: row.class, reason, branch: row.branch, ...removalFields(vMk1.basis) });
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason, lock: r.lock, live_pids: [], outcome: 'removed' });
      const resultOk = logWorktreeRemovalDurable({
        remover: 'repo-residue-sweep.js',
        run_id: m.run_id || null, repo: mainPath, path: p, branch: row.branch || null,
        task: ticketTask || null, task_source: ticketTask ? 'residue_record' : null,
        merge_source: ticketEvidence ? (ticketEvidence.mergeSource || null) : null,
        merge_sha: ticketEvidence ? (ticketEvidence.mergeSha || null) : null,
        develop_sha: ticketEvidence ? (ticketEvidence.developSha || null) : null,
        ...resultProvenance({ tip: row.head, verdict: vMk1.basis, basis: vMk1.code || reason }),
        lock: r.lock || decisionLock, pids: [], decision: 'remove', phase: 'result', outcome: 'removed',
        reason, preservation,
      });
      if (!resultOk) stopRemoves = true; // finding 5: a failed result write stops later removes
    } else {
      const extraRm = {};
      if (r.blockers) extraRm.blockers = r.blockers;
      if (r.blocker_total !== undefined) extraRm.blocker_total = r.blocker_total;
      if (r.needs_root_query) extraRm.needs_root_query = r.needs_root_query;
      keepRow(row, r.why, Object.keys(extraRm).length ? extraRm : undefined);
      failedWorktrees.add(p);
      // Exactly ONE durable result row closes the pending decision row (the remove_failed row
      // below). The legacy failed row mirrors it; writing a second durable compensation here
      // would leave two result rows for one failure.
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: p, branch: row.branch, reason: r.why || reason, lock: r.lock || 'unavailable', live_pids: [], outcome: r.outcome || 'failed' });
      const resultOk = logWorktreeRemovalDurable({
        remover: 'repo-residue-sweep.js',
        run_id: m.run_id || null, repo: mainPath, path: p, branch: row.branch || null,
        task: ticketTask || null, task_source: ticketTask ? 'residue_record' : null,
        merge_source: ticketEvidence ? (ticketEvidence.mergeSource || null) : null,
        merge_sha: ticketEvidence ? (ticketEvidence.mergeSha || null) : null,
        develop_sha: ticketEvidence ? (ticketEvidence.developSha || null) : null,
        ...resultProvenance({ tip: row.head, verdict: vMk1.basis, basis: vMk1.code || r.why || reason }),
        lock: r.lock || decisionLock, pids: [], decision: 'remove', phase: 'result', outcome: 'remove_failed',
        reason: r.why || reason, preservation,
      });
      if (!resultOk) stopRemoves = true;
    }
  };

  let processed = 0;
  let deferred = 0;
  for (let i = 0; i < orderedWts.length; i += 1) {
    if (deadline && deadline.over()) {
      deferred = orderedWts.length - i;
      deadline.hit('autoReapWorktrees');
      break;
    }
    processOneAutoWorktree(orderedWts[i].wt);
    processed += 1;
  }

  // 3. branches (re-read: removals above may free a branch) — unchanged position after worktrees.
  let branches = [];
  let deferredBranches = false;
  let ledger = { error: null };
  let anchors = null;
  if (!(deadline && deadline.over())) {
    const wtAfter = listWorktrees(mainPath);
    const checkedOut = new Set(wtAfter.map((x) => x.branch).filter(Boolean));
    // markers still on disk that name a branch: live/unexpired/campaign-held worktrees point at it
    const markerBranches = new Map();
    for (const w of keptWorktreeRows) if (w.marker_strict && w.marker_strict.valid && fs.existsSync(w.path)) markerBranches.set(w.marker_strict.branch, w);
    branches = classifyBranches(mainPath, wtAfter.map((w) => ({ branch: w.branch, path: path.resolve(w.path) })), integrationSha, integrationBranch);
    const branchDelete = branchDeleteOn(o, cfg);
    const part = partitionDispatchBranches(branches, { mainPath, cfg, nowMs, checkedOut, markerBranches, sig });
    for (const k of part.kept) kept.push(k);
    // The archive-then-delete path is DISABLED in auto mode (no refs/archive, no remote push):
    // unintegrated archive candidates are kept and listed (needs_human carries the same set
    // with why auto_archive_disabled below).
    for (const b of part.doomedArchive) kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'auto_archive_disabled' });
    // Off: no delete at all. With deletion on, an integrated dispatch branch goes only when its
    // TIP is on a remote mainline (the shared condition 1, judged here on the tip).
    if (branchDelete) {
      if (!origin.ok) {
        // No usable origin answer this round: delete NO branch; use the origin failure as the reason.
        for (const b of part.doomedIntegrated) {
          kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: origin.why || 'origin_unverifiable' });
        }
      } else {
        const prepared = [];
        for (const b of part.doomedIntegrated) {
          const mainline = headOnMainline(mainPath, b.tip, origin.mainlines);
          if (mainline && mainline.unverifiable) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'origin_unverifiable' }); continue; }
          if (!mainline) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'head_not_on_remote_mainline' }); continue; }
          prepared.push({ b, ref: null, mainline });
        }
        const ready = [];
        const protectRefs = [integrationBranch, o.integrationRef];
        for (const item of prepared) {
          if (branchIsProtected(item.b.branch, protectedBranchNames(mainPath, protectRefs))) {
            kept.push(protectedSkip(item.b.branch));
            continue;
          }
          // The same shared rule as the manual reap candidate loop: exclusion wins over the
          // allowlist; a protected branch keeps its protected why above, a branch that never
          // qualified for deletion above keeps its original why.
          const filter = branchFilterDecision(item.b.branch, o);
          if (filter !== 'allow') { kept.push({ kind: 'branch', branch: item.b.branch, class: item.b.class, why: filter }); continue; }
          const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${item.b.branch}`]);
          if (!nowTip.ok || nowTip.out.trim() !== item.b.tip) { kept.push({ kind: 'branch', branch: item.b.branch, class: item.b.class, why: 'tip_changed' }); continue; }
          if (listWorktrees(mainPath).some((w) => w.branch === item.b.branch)) { kept.push({ kind: 'branch', branch: item.b.branch, class: item.b.class, why: 'checked_out_late' }); continue; }
          ready.push(item);
        }
        if (ready.length > 0) {
          let anchoringOk = true;
          if (dryRun) {
            // --dry-run writes no anchor refs: pin-evidence-anchors apply is skipped.
            anchors = { skipped: 'dry_run' };
          } else {
            const args = [path.join(__dirname, 'pin-evidence-anchors.js'), 'apply', '--repo-root', mainPath, '--json'];
            for (const { b } of ready) args.push('--exclude-ref', `refs/heads/${b.branch}`);
            const r = spawnSync('node', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
            anchors = { ok: r.status === 0, stderr: (r.stderr || '').slice(0, 1000) };
            if (r.status !== 0) {
              anchoringOk = false;
              for (const { b } of ready) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'evidence_anchoring_failed' }); failedBranches.add(b.branch); }
            }
          }
          if (anchoringOk) {
            const final = [];
            for (const item of ready) {
              const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${item.b.branch}`]);
              if (!nowTip.ok || nowTip.out.trim() !== item.b.tip) { kept.push({ kind: 'branch', branch: item.b.branch, class: item.b.class, why: 'tip_changed' }); continue; }
              if (listWorktrees(mainPath).some((w) => w.branch === item.b.branch)) { kept.push({ kind: 'branch', branch: item.b.branch, class: item.b.class, why: 'checked_out_late' }); continue; }
              final.push(item);
            }
            printBranchTips(final.map((item) => item.b));
            for (const { b, mainline } of final) {
              // --dry-run: the same selection, recorded as would-remove, nothing deleted.
              if (dryRun) { removed.push({ kind: 'branch', branch: b.branch, class: b.class, reason: 'integrated', tip: b.tip, ...removalFields({ head: b.tip, mainline: mainline.name, mainline_sha: mainline.sha }) }); continue; }
              // The durable jsonl record precedes the delete; a failed append keeps the branch.
              if (!appendRemovalRecord({ kind: 'branch', branch: b.branch, ...removalFields({ head: b.tip, mainline: mainline.name, mainline_sha: mainline.sha }), reason: 'integrated' })) {
                kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: 'removal_log_write_failed' });
                failedBranches.add(b.branch);
                continue;
              }
              const d = deleteHeadCas(mainPath, b.branch, b.tip, protectRefs);
              if (d.protected) { kept.push(d.entry); appendKeepCompensation({ kind: 'branch', branch: b.branch, tip: b.tip, mainline: mainline.name, mainline_sha: mainline.sha, reason: 'protected' }); continue; }
              if (!d.ok) { kept.push({ kind: 'branch', branch: b.branch, class: b.class, why: d.err.trim().slice(0, 200) }); failedBranches.add(b.branch); appendKeepCompensation({ kind: 'branch', branch: b.branch, tip: b.tip, mainline: mainline.name, mainline_sha: mainline.sha, reason: d.err.trim().slice(0, 200) }); continue; }
              removed.push({ kind: 'branch', branch: b.branch, class: b.class, reason: 'integrated', tip: b.tip, ...removalFields({ head: b.tip, mainline: mainline.name, mainline_sha: mainline.sha }) });
              appendRemovalResult({ kind: 'branch', branch: b.branch, ...removalFields({ head: b.tip, mainline: mainline.name, mainline_sha: mainline.sha }), reason: 'integrated' }); // closes the pending decision row
            }
          }
        }
      }
    }
    // 3b. dispatch-branch ledger: drop rows whose branch is gone (atomic, under the rails' append lock; fail-open)
    // --dry-run rewrites nothing: the ledger is left as it is.
    ledger = dryRun ? { compacted: 0, skipped: 'dry_run' } : compactLedger(common, mainPath);
    if (ledger.error) notes.push(ledger.error);
  } else {
    deferredBranches = true;
  }

  // 4. what remains for a person
  const rows = keptWorktreeRows;
  if (!(deadline && deadline.over())) {
    branches = classifyBranches(mainPath, listWorktrees(mainPath).map((w) => ({ branch: w.branch, path: path.resolve(w.path) })), integrationSha, integrationBranch);
  } else {
    branches = [];
  }
  const tmp_prune = deadline && deadline.over() ? { skipped: 'deadline' } : { skipped: dryRun ? 'dry_run' : 'removed' };
  if (tmp_prune.skipped === 'removed') tmp_prune.note = 'the sweep no longer prunes temp roots; residue.tmp_prune only gates the dispatch-author log cap';
  // Effective progress: kept rows get a fresh timestamp; deferred rows keep their previous record
  // (or stay unchecked); removed/absent paths drop out.
  const finalChecks = new Map();
  for (const raw of rawWts) {
    const p = path.resolve(raw.path);
    if (removedPaths.has(p)) continue;
    const upd = keptProgress.get(p);
    if (upd) { finalChecks.set(p, upd); continue; }
    const prev = prevProgress.get(p);
    if (prev && prev.head === (raw.head || '')) finalChecks.set(p, prev);
  }
  const worktree_checks = [...finalChecks.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([pth, e]) => ({
    path: pth,
    head: e.head,
    checked_at: new Date(e.checked_at_ms).toISOString(),
    checked_at_epoch: Math.floor(e.checked_at_ms / 1000),
  }));
  const report = { schema: 'autopilot.residue-auto/1', ran_at: new Date(nowMs).toISOString(), ran_at_epoch: Math.floor(nowMs / 1000), removed, archived, kept, branch_filter: { only: o.deleteBranchesOnly, keep: o.keepBranches }, notes, anchors, ledger, tmp_prune, proc_unreadable_other_uid: lastProcMeta.proc_unreadable_other_uid || 0, proc_unreadable_system: lastProcMeta.proc_unreadable_system || 0, processed, deferred, worktree_checks };
  if (dryRun) report.dry_run = true;
  if (deferredBranches) report.deferred_branches = true;
  const ctx = { mainPath, cfg, nowMs: Date.now(), sig, failedWorktrees, failedBranches, deleteBranches: branchDeleteOn(o, cfg), common };
  if (deadline && deadline.over()) {
    report.needs_human = [];
    report.needs_human_count = 0;
    report.needs_human_bytes = 0;
  } else {
    attachNeedsHuman(report, rows, branches, ctx, 'measure', null);
  }
  if (!dryRun) {
    const tmp = `${resultPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ schema: report.schema, ran_at: report.ran_at, ran_at_epoch: report.ran_at_epoch, removed, archived, tmp_prune, needs_human: report.needs_human, needs_human_count: report.needs_human_count, needs_human_bytes: report.needs_human_bytes, processed, deferred, worktree_checks })}\n`);
    fs.renameSync(tmp, resultPath);
  }
  writeStdout(`${JSON.stringify(report)}\n`);
  if (dryRun) return 0; // a would-delete is never an error: --dry-run judged, wrote nothing
  const pruneFailed = kept.some((k) => /^pruneMissingWorktree/.test(k.why || ''));
  const protectiveSkipWhy = /^(lock held|became dirty|head_changed)/;
  let recordedFailed = 0;
  for (const p of failedWorktrees) {
    const row = kept.find((k) => k.kind === 'worktree' && k.path === p);
    if (row && protectiveSkipWhy.test(row.why || '')) continue;
    recordedFailed += 1;
  }
  // Kept rows (no_marker, dirty, became dirty, lock held, unmerged_content, …) are not an --auto error.
  // Recorded removal failures (lock lstat failed, remove helper failed, git/flock errors, …) and prune failures are.
  return (recordedFailed > 0 || pruneFailed) ? 1 : 0;
}

// ------------------------------------------------------------------ dispatch-branch ledger + close-session
// The rails (dispatch-hetero.sh, dispatch-foreman.sh via scripts/lib/dispatch-branch-ledger.sh) append one
// row per branch they create to <git-common-dir>/autopilot/dispatch-branches.jsonl, under flock on
// <ledger>.lock. close-session reads it; `reap --auto` compacts it under the same lock.
const LEDGER_NAME = 'dispatch-branches.jsonl';
const LEDGER_SCHEMA = 'autopilot.dispatch-branch/1';
function ledgerPath(common) { return path.join(common, 'autopilot', LEDGER_NAME); }

// null = ledger unreadable; [] = absent/empty. Malformed lines are skipped here (compaction keeps them).
function readLedger(common) {
  const p = ledgerPath(common);
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? [] : null; }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r && r.schema === LEDGER_SCHEMA && typeof r.branch === 'string' && r.branch) rows.push(r);
  }
  return rows;
}

// Branches that belong to session S. A row is S's when its session_id is S. A foreman runs its hands in a child
// Claude session (different session id), so ownership follows run ids: a row whose root_run_id or run_id equals
// the run_id of a row already owned by S is owned too, transitively. Only the run_id of an owned row propagates
// (never its root_run_id: that would pull in sibling sessions that share a campaign root).
function ownedBranches(rows, session) {
  const owned = new Set();
  const runIds = new Set();
  const take = (r) => { owned.add(r); if (typeof r.run_id === 'string' && r.run_id) runIds.add(r.run_id); };
  for (const r of rows) if (r.session_id === session) take(r);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) {
      if (owned.has(r)) continue;
      if ((typeof r.root_run_id === 'string' && runIds.has(r.root_run_id)) || (typeof r.run_id === 'string' && runIds.has(r.run_id))) { take(r); grew = true; }
    }
  }
  // A branch name can be reused (deleted, then re-created by another session or by hand): the LATEST row for
  // a name (greatest created_at, ties by file order) is the one that describes the live branch. The branch is
  // S's only when that row is owned; an older owned row is stale history.
  const latest = new Map();
  rows.forEach((r, i) => {
    const cur = latest.get(r.branch);
    const at = Number(r.created_at) || 0;
    if (!cur || at >= cur.at) latest.set(r.branch, { r, at, i });
  });
  const names = new Map(); // branch -> [its latest row], only when S owns that row
  for (const [branch, { r }] of latest) if (owned.has(r)) names.set(branch, [r]);
  return names;
}

// Drop ledger rows whose branch no longer exists. Runs as `node <this> _compact-ledger <common> <main>` under
// `flock -x <ledger>.lock` so a rail appending at the same moment waits. Unparseable lines are kept verbatim.
function compactLedgerLocked(common, mainPath) {
  const p = ledgerPath(common);
  let text; try { text = fs.readFileSync(p, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? 0 : -1; }
  const heads = git(mainPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
  if (!heads.ok) return -1;
  const live = new Set(heads.out.split('\n').filter(Boolean));
  const keep = []; let dropped = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r = null; try { r = JSON.parse(line); } catch { /* keep junk */ }
    if (r && r.schema === LEDGER_SCHEMA && typeof r.branch === 'string' && !live.has(r.branch)) { dropped += 1; continue; }
    keep.push(line);
  }
  if (dropped === 0) return 0;
  const tmp = `${p}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '');
  fs.renameSync(tmp, p);
  return dropped;
}
function compactLedger(common, mainPath) {
  const p = ledgerPath(common);
  if (!fs.existsSync(p)) return { compacted: 0 };
  const r = spawnSync('flock', ['-x', '-w', '10', `${p}.lock`, process.execPath, __filename, '_compact-ledger', common, mainPath], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return { compacted: 0, error: `ledger compaction failed (rc ${r.status}): ${(r.stderr || String(r.error || '')).trim().slice(0, 200)}` };
  const n = Number((r.stdout || '').trim());
  return { compacted: Number.isFinite(n) ? n : 0 };
}

// A rail appends its row seconds after it creates the branch, so the row describes the live ref only when the
// ref's CURRENT lifetime began within LEDGER_STALE_SLACK_S of the row's created_at. Lifetime start = the oldest
// reflog entry (a deleted branch's reflog goes with it). A branch re-created later by another session or by hand
// starts after the row; one that predates it starts before. No reflog: only the lower bound can be checked,
// against the tip commit date. Undeterminable = false (the branch is kept).
const LEDGER_STALE_SLACK_S = 120;
function ledgerRowFitsBranch(repo, b, createdAt, baseSha) {
  if (!Number.isFinite(createdAt)) return false;
  const r = git(repo, ['reflog', 'show', '--date=unix', '--format=%gd', `refs/heads/${b.branch}`]);
  if (r.ok && r.out.trim()) {
    const m = /@\{(\d+)\}$/.exec(r.out.trim().split('\n').pop().trim());
    if (!m) return false;
    return Math.abs(Number(m[1]) - createdAt) <= LEDGER_STALE_SLACK_S;
  }
  if (baseSha && b.tip === baseSha) return true; // still at the commit the rail created it from
  return b.last_commit_unix ? b.last_commit_unix >= createdAt - LEDGER_STALE_SLACK_S : false;
}

function runCloseSession(o, mainPath, integrationSha, integrationBranch, common) {
  const nowMs = Date.now();
  const report = { schema: 'autopilot.close-session/1', session: o.session, dry_run: !o.yes, deleted: [], kept: [] };
  const rows = readLedger(common);
  if (rows === null) { process.stderr.write(`repo-residue-sweep: dispatch-branch ledger unreadable: ${ledgerPath(common)}\n`); return 2; }
  const mine = ownedBranches(rows, o.session);
  const cfg = loadResidueConfig();
  const wts = listWorktrees(mainPath);
  for (const w of wts) {
    if (w.bare) continue;
    const hold = holdNow(w.path, mainPath);
    if (hold.why === 'seat_cwd') report.kept.push({ branch: w.branch || null, path: path.resolve(w.path), why: 'seat_cwd', member: hold.member });
  }
  const checkedOut = new Map();
  for (const w of wts) if (w.branch) checkedOut.set(w.branch, path.resolve(w.path));
  const branches = classifyBranches(mainPath, wts.map((w) => ({ branch: w.branch, path: path.resolve(w.path) })), integrationSha, integrationBranch);
  const byName = new Map(branches.map((b) => [b.branch, b]));
  const sig = loadCampaignSignal(common);
  const wtRows = classifyWorktrees(mainPath, mainPath, integrationSha);
  annotateWorktrees(wtRows, cfg, nowMs, readProcUse(), mainPath);
  const pointers = new Map(); // branch -> every marker worktree that names it
  for (const w of wtRows) {
    if (!(w.marker_strict && w.marker_strict.valid && fs.existsSync(w.path))) continue;
    if (!pointers.has(w.marker_strict.branch)) pointers.set(w.marker_strict.branch, []);
    pointers.get(w.marker_strict.branch).push(w);
  }

  const planDelete = [];
  for (const name of [...mine.keys()].sort()) {
    const b = byName.get(name);
    if (!b) continue; // already gone
    const keep = (why) => report.kept.push({ branch: name, why });
    if (b.class === 'integration-ref') { keep('integration_ref'); continue; }
    if (checkedOut.has(name)) {
      if (!report.kept.some((k) => k.why === 'seat_cwd' && k.branch === name)) keep('checked_out');
      continue;
    }
    const ptrs = pointers.get(name) || [];
    // ANY pointing worktree that is live, in use or under an unexpired lease keeps the branch
    if (ptrs.some((w) => w.class === 'live' || w.cwd_busy !== false || w.lease_expired === false)) { keep('live_or_in_use_or_unexpired_lease_worktree'); continue; }
    // The row must describe THIS lifetime of the branch (the name may have been reused after S's branch was deleted).
    if (!ledgerRowFitsBranch(mainPath, b, Number(mine.get(name)[0].created_at), mine.get(name)[0].base_sha)) { keep('ledger_row_stale'); continue; }
    if (!sig.reliable) { keep('campaign_signal_unavailable'); continue; }
    const ids = [];
    for (const r of mine.get(name)) { if (r.root_run_id) ids.push(r.root_run_id); if (r.run_id) ids.push(r.run_id); }
    for (const w of ptrs) ids.push(w.marker_strict.root_run_id);
    if (ids.some((id) => sig.unresolved.has(id)) || [...sig.unresolved].some((id) => id.length >= 8 && name.includes(id))) { keep('unresolved_campaign'); continue; }
    if (b.class === 'integrated' || b.class === 'unintegrated') planDelete.push(b);
    else report.kept.push({ branch: name, why: 'integration_unverifiable', failed: true });
  }

  // Integrated locals are deleted by default. residue.delete_branches is not consulted
  // (reap / reap --auto still honor that switch). --delete-branches only adds unintegrated.
  const optInUnintegrated = o.deleteBranches === true;
  const integratedPlan = [];
  for (const b of planDelete) {
    if (b.class === 'integrated') integratedPlan.push(b);
    else if (!optInUnintegrated) report.kept.push({ branch: b.branch, why: 'unintegrated' });
  }
  const deletePlan = optInUnintegrated ? planDelete.slice() : integratedPlan;

  // Read-only filters run before the dry-run return so the plan matches --yes:
  // release/*, origin/HEAD, and upstream_other stay in kept on every path.
  const protectRefs = [integrationBranch, o.integrationRef];
  const toDelete = [];
  for (const b of deletePlan) {
    if (closeSessionProtected(mainPath, b.branch, protectRefs)) { report.kept.push(protectedSkip(b.branch)); continue; }
    if (!optInUnintegrated && b.class === 'integrated' && !upstreamAllowsCloseDelete(mainPath, b.branch, integrationBranch)) {
      report.kept.push({ branch: b.branch, why: 'upstream_other' });
      continue;
    }
    toDelete.push({ b, mergedDefault: !optInUnintegrated && b.class === 'integrated' });
  }

  if (!o.yes) {
    for (const { b } of toDelete) report.deleted.push({ branch: b.branch, tip: b.tip, integrated: b.class === 'integrated' });
    emitCloseKept(report);
    writeStdout(`${JSON.stringify(report)}\n`);
    return 0;
  }

  // one anchor pass over everything to delete, then delete (no archive ref: owner ruling 2026-10-10)
  if (toDelete.length > 0) {
    const args = [path.join(__dirname, 'pin-evidence-anchors.js'), 'apply', '--repo-root', mainPath, '--json'];
    for (const { b } of toDelete) args.push('--exclude-ref', `refs/heads/${b.branch}`);
    const r = spawnSync('node', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) {
      for (const { b } of toDelete) report.kept.push({ branch: b.branch, why: 'evidence_anchoring_failed', failed: true });
    } else {
      const ready = [];
      for (const item of toDelete) {
        const b = item.b;
        const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b.branch}`]);
        if (!nowTip.ok || nowTip.out.trim() !== b.tip) { report.kept.push({ branch: b.branch, why: 'tip_changed', failed: true }); continue; }
        // anchoring took time: a worktree may have checked the branch out meanwhile
        if (listWorktrees(mainPath).some((w) => w.branch === b.branch)) { report.kept.push({ branch: b.branch, why: 'checked_out_late' }); continue; }
        ready.push(item);
      }
      printBranchTips(ready.map((item) => item.b));
      for (const item of ready) {
        const b = item.b;
        const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b.branch}`]);
        if (!nowTip.ok || nowTip.out.trim() !== b.tip) { report.kept.push({ branch: b.branch, why: 'tip_changed', failed: true }); continue; }
        if (listWorktrees(mainPath).some((w) => w.branch === b.branch)) { report.kept.push({ branch: b.branch, why: 'checked_out_late' }); continue; }
        // Both paths: the shared rule's compare-and-swap delete.
        const d = item.mergedDefault
          ? deleteHeadMerged(mainPath, b.branch, b.tip, protectRefs)
          : deleteHeadCas(mainPath, b.branch, b.tip, protectRefs);
        if (d.protected) { report.kept.push(d.entry); continue; }
        if (!d.ok) { report.kept.push({ branch: b.branch, why: d.err.trim().slice(0, 200) || 'branch_delete_failed', failed: true }); continue; }
        const integrated = b.class === 'integrated';
        report.deleted.push({ branch: b.branch, tip: b.tip, integrated });
        if (!integrated) process.stderr.write(`git branch ${b.branch} ${b.tip}\n`);
      }
    }
  }
  const failed = report.kept.some((k) => k.failed);
  for (const k of report.kept) delete k.failed;
  emitCloseKept(report);
  writeStdout(`${JSON.stringify(report)}\n`);
  if (!optInUnintegrated && report.kept.length > 0) return 1;
  return failed ? 1 : 0;
}

// Host-wide, one-line scan: every repository under $HOME (depth <= 2,
// a directory with a .git directory that rev-parse accepts as a work
// tree). Worktrees and branches are judged with the shared rule only;
// anything unreadable is reported, never skipped. Deletes nothing.
function runHostLine(deadline, copiesRoots = []) {
  const home = process.env.HOME || os.homedir();
  const unreadable = [];
  const repos = [];
  const seenRepos = new Set();
  const visit = (dir, depth) => {
    if (deadline && deadline.over()) { deadline.hit('hostLine'); return; }
    let names;
    try { names = fs.readdirSync(dir); } catch (e) {
      // A directory that cannot be read is reported, never silently skipped.
      unreadable.push({ what: dir, reason: `readdir failed: ${String((e && e.code) || e).slice(0, 120)}` });
      return;
    }
    for (const name of names.sort()) {
      if (deadline && deadline.over()) { deadline.hit('hostLine'); return; }
      if (name.startsWith('.')) continue;
      const p = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      let hasGitEntry = false;
      let hasGitFile = false;
      try { const e = fs.lstatSync(path.join(p, '.git')); hasGitEntry = e.isDirectory(); hasGitFile = e.isFile(); } catch { /* not a checkout */ }
      if (hasGitEntry || hasGitFile) {
        const probe = git(p, ['rev-parse', '--is-inside-work-tree']);
        if (probe.ok && probe.out.trim() === 'true') {
          // A linked worktree (.git file) is not a repo of its own:
          // the main checkout's own worktree list already covers it.
          // Only a directory .git counts as a discoverable repo.
          if (!hasGitFile) {
            const real = path.resolve(p);
            if (!seenRepos.has(real)) { seenRepos.add(real); repos.push(real); }
          }
        } else if (!probe.ok) {
          unreadable.push({ what: p, reason: `git probe failed: ${(probe.err || '').trim().slice(0, 120)}` });
        }
        // A probe-ok but non-work-tree result (a bare repo, for
        // example) is still a repo, so it is not descended into
        // either: descending would revisit its worktrees as new repos.
        continue;
      }
      // A linked worktree (.git is a file) is not a repo of its own:
      // the main checkout's own worktree list already covers it.
      // Keep descending through non-checkouts: a repo may sit one
      // level below a plain directory (home/<dir>/repo).
      if (depth < 2) visit(p, depth + 1);
    }
  };
  visit(home, 1);
  const seenWorktrees = new Set();
  const seenBranches = new Set();
  let worktrees = 0;
  let branches = 0;
  let worktreesDeletable = 0;
  let branchesDeletable = 0;
  let bytesTotal = 0;
  let bytesDeletable = 0;
  // One context per host run: the process snapshot and the remote-tip caches
  // are shared across every judgement, so a slow /proc pass is paid once
  // instead of per worktree (and an unreachable origin fails once per repo).
  // The proc root is the injectable one (AUTOPILOT_RESIDUE_PROC_ROOT): a host
  // whose real /proc has unreadable rows must not shift the counts.
  const ctx = safeDelete.createContext({ procRoot: procRootDir() });
  for (const repo of repos) {
    let wtRows;
    try { wtRows = listWorktrees(repo); } catch (e) {
      unreadable.push({ what: repo, reason: `worktree list failed: ${String(e.message || e).slice(0, 120)}` });
      continue;
    }
    // A repo's own listWorktrees already returns every linked tree,
    // including a worktree discovered as a repo of its own, so dedupe
    // across repos by resolved path before counting.
    const judgedByKey = new Map();
    for (const wt of wtRows) {
      const key = path.resolve(wt.path);
      if (seenWorktrees.has(key)) continue;
      seenWorktrees.add(key);
      if (deadline && deadline.over()) { deadline.hit('hostLine'); break; }
      worktrees += 1;
      let judged;
      try { judged = safeDelete.judgeWorktree({ path: wt.path, repo, ctx }); } catch (e) {
        unreadable.push({ what: wt.path, reason: `judgeWorktree failed: ${String(e.message || e).slice(0, 120)}` });
        continue;
      }
      judgedByKey.set(key, judged.deletable);
      if (judged.deletable) worktreesDeletable += 1;
    }
    // Measure the linked trees just listed (repo roots alone leave every
    // linked worktree unmeasured, so bytes_deletable stays 0 whenever
    // only worktrees are deletable).
    const wtSizes = measureSizes(wtRows.map((w) => path.resolve(w.path)), deadline);
    for (const [key, kb] of wtSizes) {
      if (typeof kb !== 'number' || !judgedByKey.has(key)) continue;
      bytesTotal += kb;
      if (judgedByKey.get(key)) bytesDeletable += kb;
    }
    const raw = git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    if (!raw.ok) {
      unreadable.push({ what: repo, reason: `branch list failed: ${(raw.err || '').trim().slice(0, 120)}` });
      continue;
    }
    for (const name of raw.out.split('\n').filter(Boolean)) {
      if (deadline && deadline.over()) { deadline.hit('hostLine'); break; }
      // Same dedupe as worktrees: one branch per repo, counted once.
      const bKey = `${path.resolve(repo)}\0${name}`;
      if (seenBranches.has(bKey)) continue;
      seenBranches.add(bKey);
      branches += 1;
      let judged;
      try { judged = safeDelete.judgeBranch({ repo, branch: name, ctx }); } catch (e) {
        unreadable.push({ what: `${repo} ${name}`, reason: `judgeBranch failed: ${String(e.message || e).slice(0, 120)}` });
        continue;
      }
      if (judged.deletable) branchesDeletable += 1;
    }
  }
  const line = { host: os.hostname(), repo: seenRepos.size, worktrees, branches, deletable: worktreesDeletable + branchesDeletable, worktrees_deletable: worktreesDeletable, branches_deletable: branchesDeletable, bytes_total: bytesTotal, bytes_deletable: bytesDeletable, unreadable };
  if (copiesRoots.length) {
    try {
      const { copies } = discoverDispatchCopies(copiesRoots, []);
      const batch = fetchTaskStatesBatch();
      const procs = readProcUse();
      const borrowed = dispatchCopyGate.borrowedDirs(copies);
      const remoteCache = new Map();
      const copyCtx = safeDelete.createContext({ procRoot: procRootDir() });
      const rows = copies.map((dir) => judgeDispatchCopy(dir, {
        nowMs: Date.now(), minAgeHours: 24,
        taskState: (taskId) => batch?.get(taskId) ?? null,
        inUse: (dir2) => worktreeInUse(procs, dir2),
        ctx: copyCtx, borrowed, remoteCache,
      }));
      line.copies_total = rows.length;
      line.copies_deletable = rows.filter((r) => r.decision === 'delete').length;
      line.copies_bytes = rows.reduce((sum, r) => sum + (r.bytes ?? 0), 0);
      line.copies_deletable_bytes = rows.filter((r) => r.decision === 'delete').reduce((sum, r) => sum + (r.bytes ?? 0), 0);
    } catch (e) {
      unreadable.push({ what: copiesRoots.join(','), reason: `dispatch-copies failed: ${String(e.message || e).slice(0, 120)}` });
      line.copies_total = 0; line.copies_deletable = 0; line.copies_bytes = 0; line.copies_deletable_bytes = 0;
    }
  }
  writeStdout(`${JSON.stringify(line)}\n`);
  return 0;
}

// List-only scan of one level below each --root: a checkout whose `.git`
// is a directory, or a `.git` file pointing at a live gitdir, is a
// worktree; a `.git` file whose gitdir is gone is an orphan dir (judged
// by orphan-worktree-dirs); anything git cannot accept is unreadable.
// Same item fields as `scan`, plus kind. Deletes nothing.
function runScanRoots(o, deadline) {
  const items = [];
  const unreadable = [];
  for (const rootArg of o.roots) {
    const root = path.resolve(rootArg);
    let names;
    try { names = fs.readdirSync(root).sort(); } catch (e) {
      unreadable.push({ what: root, reason: `readdir failed: ${String(e.message || e).slice(0, 120)}` });
      continue;
    }
    const orphanScan = orphanDirs.scanOrphanWorktreeDirs(root, { minAgeDays: 3 });
    for (const name of names) {
      if (deadline && deadline.over()) { deadline.hit('scanRoots'); break; }
      const p = path.join(root, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      let gitStat;
      try { gitStat = fs.lstatSync(path.join(p, '.git')); } catch { continue; }
      if (gitStat.isDirectory()) {
        const probe = git(p, ['rev-parse', '--is-inside-work-tree']);
        if (!probe.ok || probe.out.trim() !== 'true') {
          unreadable.push({ what: p, reason: `git probe failed: ${(probe.err || '').trim().slice(0, 120)}` });
          continue;
        }
        const head = git(p, ['rev-parse', '--verify', '--quiet', 'HEAD']);
        const branch = git(p, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        items.push({ kind: 'worktree', path: p, branch: branch.ok ? branch.out.trim() : null, head: head.ok ? head.out.trim() : null });
        continue;
      }
      if (gitStat.isFile()) {
        const orphan = orphanScan.items.find((it) => it.path === p);
        if (orphan) { items.push({ kind: 'orphan-dir', path: p, gitdir: orphan.gitdir, age_days: orphan.age_days, why: orphan.why }); continue; }
        // A .git file that is not an orphan: probe it like any other
        // checkout. A live worktree answers; a malformed pointer or a
        // vanished gitdir that orphan evaluation could not settle is
        // unreadable, never guessed.
        const probe = git(p, ['rev-parse', '--is-inside-work-tree']);
        if (!probe.ok || probe.out.trim() !== 'true') {
          unreadable.push({ what: p, reason: `git probe failed: ${(probe.err || '').trim().slice(0, 120)}` });
          continue;
        }
        const head = git(p, ['rev-parse', '--verify', '--quiet', 'HEAD']);
        const branch = git(p, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
        items.push({ kind: 'worktree', path: p, branch: branch.ok ? branch.out.trim() : null, head: head.ok ? head.out.trim() : null });
        continue;
      }
      unreadable.push({ what: p, reason: '.git entry is neither a directory nor a file' });
    }
  }
  const report = { command: 'scan', roots: o.roots, items, unreadable };
  if (deadline && deadline.over()) report.partial = true;
  writeStdout(`${JSON.stringify(report)}\n`);
  return 0;
}

// preserve --root <dir> --out <dir>: back up every first-level orphan dir under each root with
// lib/orphan-backup.js and write <out>/orphan-dirs.jsonl, one JSON line per backed-up dir, ready
// for `lib/safe-delete.js delete --list`. Foreign-owned dirs are listed in the report only; a
// failed backup keeps the directory and is reported with its reason. This command deletes nothing.
// residued6-1224 #7: resolve a path to its real path; a not-yet-existing
// tail is resolved against the nearest existing ancestor and joined back.
// ok=false means the path cannot be resolved at all (unreadable ancestor).
function nearestRealPath(p) {
  const abs = path.resolve(p);
  const tail = [];
  let cur = abs;
  for (;;) {
    try { return { ok: true, real: path.join(fs.realpathSync(cur), ...tail) }; } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { ok: false, real: null };
    }
    tail.unshift(path.basename(cur));
    const parent = path.dirname(cur);
    if (parent === cur) return { ok: true, real: path.join(cur, ...tail) };
    cur = parent;
  }
}
function underRealPath(inner, outer) {
  return inner === outer || inner.startsWith(`${outer}${path.sep}`);
}
function runPreserveRoots(o) {
  // residued6-1224 #7: BEFORE anything is created, the output path is
  // resolved to its real path (through a not-yet-existing tail) and refused
  // when it lands under any scanned root: archives and the manifest written
  // inside a scanned tree are part of what a later delete would remove.
  const outResolved = nearestRealPath(o.out);
  if (!outResolved.ok) {
    process.stderr.write(`repo-residue-sweep: preserve --root: output path ${o.out} cannot be resolved; refusing\n`);
    return 1;
  }
  const rootReals = [];
  for (const rootArg of o.roots) {
    const r = nearestRealPath(rootArg);
    if (!r.ok) {
      process.stderr.write(`repo-residue-sweep: preserve --root: root ${rootArg} cannot be resolved; refusing\n`);
      return 1;
    }
    rootReals.push(r.real);
  }
  for (const rootReal of rootReals) {
    if (underRealPath(outResolved.real, rootReal)) {
      process.stderr.write(`repo-residue-sweep: preserve --root: output ${o.out} is under scan root ${rootReal}; refusing to write output there\n`);
      return 1;
    }
  }
  const outDir = path.resolve(o.out);
  const manifestPath = path.join(outDir, 'orphan-dirs.jsonl');
  // residued6-1224 #7: an existing manifest is never overwritten — refuse and
  // say so, before any archive is written.
  if (fs.existsSync(manifestPath)) {
    process.stderr.write(`repo-residue-sweep: preserve --root: ${manifestPath} already exists; refusing to overwrite it\n`);
    return 1;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const lines = [];
  const foreign = [];
  const failures = [];
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const rootArg of o.roots) {
    const root = path.resolve(rootArg);
    const orphanScan = orphanDirs.scanOrphanWorktreeDirs(root, { minAgeDays: 3 });
    for (const item of orphanScan.items) {
      let st;
      try { st = fs.lstatSync(item.path); } catch (e) {
        failures.push({ path: item.path, why: `unreadable:${e.code || 'ERR'}` });
        continue;
      }
      // A foreign-owned orphan is only listed: it is not ours to archive or delete. Like
      // safe-delete's orphan judgment, an unreadable uid is not a skip (myUid null proceeds).
      if (myUid != null && st.uid !== myUid) {
        foreign.push({ path: item.path, owner_uid: st.uid, why: 'foreign_owner' });
        continue;
      }
      try {
        const res = orphanBackup.backupDir(item.path, outDir);
        lines.push({
          kind: 'orphan-dir',
          path: item.path,
          backup: { archive: res.archive, sha256: res.sha256, excluded: res.excluded },
          owner_uid: st.uid,
          restore: res.restore,
        });
      } catch (e) {
        failures.push({ path: item.path, why: (e && e.why) || String((e && e.message) || e) });
      }
    }
  }
  // residued6-1224 #7: the manifest is written to an exclusively created temp
  // file and renamed into place — a concurrent writer or a crash never leaves
  // a half-written manifest under the name the delete list is consumed by.
  const manifestTmp = path.join(outDir, `.orphan-dirs.jsonl.tmp-${process.pid}-${Date.now()}`);
  const tmpFd = fs.openSync(manifestTmp, 'wx', 0o644);
  try {
    fs.writeSync(tmpFd, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  } finally {
    fs.closeSync(tmpFd);
  }
  try {
    fs.renameSync(manifestTmp, manifestPath);
  } catch (e) {
    try { fs.unlinkSync(manifestTmp); } catch { /* nothing to clean */ }
    throw e;
  }
  const report = {
    command: 'preserve',
    roots: o.roots,
    manifest: manifestPath,
    backed_up: lines.length,
    foreign_listed: foreign.length,
    failed: failures.length,
    foreign,
    failures,
  };
  writeStdout(`${JSON.stringify(report)}\n`);
  process.stderr.write(`repo-residue-sweep: preserve --root: ${lines.length} backed up, `
    + `${foreign.length} foreign listed, ${failures.length} failed; manifest ${manifestPath}\n`);
  return failures.length ? 1 : 0;
}

// ------------------------------------------------------------------ tmp ($TMPDIR direct children)
// Scan-only by default; deletion is separate and gated on --apply --yes. Classification reuses
// lib/tmp-residue.js (loadRegistry/classify/AGE_DELETABLE) — no local glob or kind table here.
function tmpItemType(st) { return st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other'; }
function tmpMeasureBytes(p, st) {
  try {
    if (st.isSymbolicLink() || !st.isDirectory()) return st.size;
    let total = 0;
    for (const name of fs.readdirSync(p)) {
      const child = path.join(p, name);
      let cst; try { cst = fs.lstatSync(child); } catch { return null; }
      const n = tmpMeasureBytes(child, cst);
      if (n === null) return null;
      total += n;
    }
    return total;
  } catch { return null; }
}
function tmpClassifyItem(tmpdir, name, st, now, olderThanDays, entries) {
  const full = path.join(tmpdir, name);
  const kind = tmpResidue.classify(name, entries);
  const rawAge = (now - st.mtimeMs) / 86400000;
  const item = { name, path: full, kind, ageDays: Math.round(rawAge * 100) / 100, type: tmpItemType(st), reason: '' };
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  if (uid !== null && st.uid !== uid) return { bucket: 'human', item: { ...item, reason: 'other_owner' } };
  if (kind === 'worktree' || kind === 'live' || kind === 'lock') {
    return { bucket: 'preserve', item: { ...item, reason: kind === 'worktree' ? 'worktree_use_scan_reap' : 'preserve_kind' } };
  }
  if (tmpResidue.AGE_DELETABLE.includes(kind)) {
    if (rawAge >= olderThanDays) return { bucket: 'deletable', item: { ...item, reason: 'age_deletable' } };
    return { bucket: 'human', item: { ...item, reason: 'recent_activity' } };
  }
  return { bucket: 'human', item: { ...item, reason: kind } };
}
function runTmp(o) {
  const tmpdir = o.tmpdir || process.env.TMPDIR || os.tmpdir();
  let names;
  try {
    const st = fs.lstatSync(tmpdir);
    if (!st.isDirectory()) { process.stderr.write(`repo-residue-sweep: tmp: --tmpdir is not a directory: ${tmpdir}\n`); return 2; }
    names = fs.readdirSync(tmpdir).sort();
  } catch (e) { process.stderr.write(`repo-residue-sweep: tmp: cannot read --tmpdir ${tmpdir}: ${e.message}\n`); return 2; }
  let doc;
  try { doc = tmpResidue.loadRegistry(); } catch (e) { process.stderr.write(`repo-residue-sweep: tmp: registry unreadable: ${e.message}\n`); return 2; }
  const now = Date.now();
  const buckets = { deletable: [], preserve: [], human: [] };
  for (const name of names) {
    let st; try { st = fs.lstatSync(path.join(tmpdir, name)); } catch { continue; }
    const { bucket, item } = tmpClassifyItem(tmpdir, name, st, now, o.olderThanDays, doc.entries);
    if (o.sizes) item.bytes = tmpMeasureBytes(path.join(tmpdir, name), st);
    buckets[bucket].push(item);
  }
  const removed = []; const failures = [];
  if (o.apply) {
    // The tmp phase deletes with plain fs.rmSync (not safeDelete), so it gets
    // its own protected gate: unreadable list keeps every item, a hit on the
    // item — or a protected directory inside it — keeps that item.
    const protList = protectedPaths.loadProtectedList();
    const remaining = [];
    for (const item of buckets.deletable) {
      let st = null; try { st = fs.lstatSync(item.path); } catch { /* gone: recheck fails */ }
      const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
      const stillOk = st !== null && (uid === null || st.uid === uid)
        && tmpResidue.classify(item.name, doc.entries) === item.kind
        && tmpResidue.AGE_DELETABLE.includes(item.kind)
        && (Date.now() - st.mtimeMs) / 86400000 >= o.olderThanDays;
      if (!stillOk) { buckets.human.push({ ...item, reason: 'recheck_failed' }); continue; }
      if (!protList.ok) { buckets.human.push({ ...item, reason: 'protected_list_unreadable' }); continue; }
      const protHit = protectedPaths.protectedHit(item.path, protList)
        ?? (st !== null && st.isDirectory() ? protectedPaths.containsProtected(item.path, protList) : null);
      if (protHit !== null) { buckets.human.push({ ...item, reason: 'protected' }); continue; }
      try { fs.rmSync(item.path, { recursive: true, force: false }); removed.push(item); remaining.push(item); }
      catch (e) { failures.push({ ...item, reason: 'delete_failed', error: e.message }); remaining.push(item); }
    }
    buckets.deletable = remaining;
    buckets.human.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
  const report = {
    schema: 'autopilot.tmp-residue/1', tmpdir, olderThanDays: o.olderThanDays,
    counts: { deletable: buckets.deletable.length, preserve: buckets.preserve.length, human: buckets.human.length },
    deletable: buckets.deletable, preserve: buckets.preserve, human: buckets.human,
  };
  if (o.apply) { report.removed = removed; report.failures = failures; }
  if (o.json) { writeStdout(`${JSON.stringify(report)}\n`); return 0; }
  for (const key of ['deletable', 'preserve', 'human']) {
    writeStdout(`${key} (${buckets[key].length}):\n`);
    for (const item of buckets[key]) writeStdout(`${item.path}  ${item.kind}  ${item.ageDays}  ${item.reason}\n`);
  }
  if (o.apply) {
    writeStdout(`removed (${removed.length}):\n`);
    for (const item of removed) writeStdout(`${item.path}  ${item.kind}  ${item.ageDays}  ${item.reason}\n`);
    writeStdout(`failures (${failures.length}):\n`);
    for (const item of failures) writeStdout(`${item.path}  ${item.kind}  ${item.ageDays}  ${item.reason}\n`);
  }
  return 0;
}

const DISPATCH_COPY_TERMINAL_STATES = new Set(['done', 'failed', 'declined', 'cancelled', 'canceled', 'closed']);
const DISPATCH_COPY_REVIEW_REASONS = new Set(['task_status_unknown', 'task_id_unknown']);

// Scope: dispatch-produced clones only. ~/projects depth-1 entries are the
// seats' live main repos — never listed, never judged, never deleted.
// Identification needs .git as a directory (a gitdir file is a linked
// worktree, not a clone) plus an origin remote, and a dispatch location:
// under an autopilot-sbx tree named hetero-lane-* / w-*, or under seat-tmp.
function classifyDispatchCandidate(dir) {
  let real;
  try { real = fs.realpathSync(dir); } catch { return { reason: 'unreadable' }; }
  if (path.dirname(real) === path.join(os.homedir(), 'projects')) return { reason: 'mainline_projects_depth1' };
  const dotgit = fs.lstatSync(path.join(real, '.git'), { throwIfNoEntry: false });
  if (!dotgit) return { reason: 'no_git_dir' };
  if (!dotgit.isDirectory()) return { reason: 'gitdir_file' };
  const origin = git(real, ['remote', 'get-url', 'origin']);
  if (!origin.ok || !origin.out.trim()) return { reason: 'no_origin' };
  const parts = real.split(path.sep);
  const inSbx = parts.includes('autopilot-sbx') && (/^hetero-lane-/.test(path.basename(real)) || /^w-/.test(path.basename(real)));
  if (inSbx || parts.includes('seat-tmp')) return { dir: real };
  return { reason: 'unrecognized_clone' };
}

function collectGitDirs(root, out) {
  const stack = [path.resolve(root)];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    const dotgit = entries.find(e => e.name === '.git');
    if (dotgit?.isDirectory()) out.push(dir);
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.git' || e.name === 'node_modules') continue;
      stack.push(path.join(dir, e.name));
    }
  }
}

function discoverDispatchCopies(roots = [], copies = []) {
  const candidates = [];
  for (const root of roots) collectGitDirs(root, candidates);
  candidates.push(...copies.map(p => path.resolve(p)));
  const found = new Map(), excluded = [];
  for (const dir of new Set(candidates)) {
    const verdict = classifyDispatchCandidate(dir);
    if (verdict.dir) found.set(verdict.dir, true);
    else excluded.push({ path: dir, reason: verdict.reason });
  }
  return { copies: [...found.keys()], excluded };
}

// The clone's own commits are merge-base(HEAD, origin/develop|main|master)
// ..HEAD — never the whole history. "Pushed" means HEAD is already an
// ancestor of some origin ref (a pushed feature branch counts; the range
// commits are then covered by transitivity), not necessarily develop.
function dispatchMainline(dir, run) {
  const refs = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin']);
  if (!refs.ok || refs.err) return { reason: 'git_unreadable' };
  const all = [...refs.out.matchAll(/^refs\/remotes\/origin\/(\S+) ([a-f0-9]+)$/gm)].map(m => [m[1], m[2]]);
  if (!all.length) return { reason: 'no_remote_mainline' };
  const anchor = ['develop', 'main', 'master'].find(n => all.some(([name]) => name === n));
  if (!anchor) return { reason: 'no_remote_mainline' };
  const head = run(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok || !head.out.trim()) return { reason: 'git_unreadable' };
  const base = run(dir, ['merge-base', `origin/${anchor}`, 'HEAD']);
  if (!base.ok || !base.out.trim()) return { reason: 'git_unreadable' };
  let pushed = false;
  for (const [, oid] of all) {
    const r = run(dir, ['merge-base', '--is-ancestor', 'HEAD', oid]);
    if (r.ok) { pushed = true; break; }
    if (r.status !== 1) return { reason: 'git_unreadable' };
  }
  if (!pushed) return { reason: 'unpushed_commit', mainline: anchor, oid: all.find(([name]) => name === anchor)[1], head: head.out.trim(), mergeBase: base.out.trim() };
  const locals = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/', 'refs/stash']);
  if (!locals.ok) return { reason: 'git_unreadable' };
  const originOids = new Set(all.map(([, oid]) => oid));
  for (const line of locals.out.split('\n')) {
    const m = line.match(/^(\S+) ([a-f0-9]+)$/);
    if (!m) continue;
    const [, tip] = m;
    if (originOids.has(tip)) continue;
    let covered = false;
    for (const [, oid] of all) {
      const r = run(dir, ['merge-base', '--is-ancestor', tip, oid]);
      if (r.ok) { covered = true; break; }
      if (r.status !== 1) return { reason: 'git_unreadable' };
    }
    if (!covered) return { reason: m[1] === 'refs/stash' ? 'unpushed_stash' : 'unpushed_branch', mainline: anchor, oid: all.find(([name]) => name === anchor)[1], head: head.out.trim(), mergeBase: base.out.trim() };
  }
  // Earlier stash entries live only in the refs/stash reflog; the tip is not
  // necessarily an ancestor of (or containing) them, so check every entry.
  if (locals.out.split('\n').some(line => line.startsWith('refs/stash '))) {
    const stashLog = run(dir, ['log', '-g', '--format=%H', 'refs/stash']);
    if (!stashLog.ok) return { reason: 'git_unreadable' };
    const seen = new Set();
    for (const line of stashLog.out.split('\n')) {
      const tip = line.trim();
      if (!/^[a-f0-9]+$/.test(tip) || seen.has(tip)) continue;
      seen.add(tip);
      if (originOids.has(tip)) continue;
      let covered = false;
      for (const [, oid] of all) {
        const r = run(dir, ['merge-base', '--is-ancestor', tip, oid]);
        if (r.ok) { covered = true; break; }
        if (r.status !== 1) return { reason: 'git_unreadable' };
      }
      if (!covered) return { reason: 'unpushed_stash', mainline: anchor, oid: all.find(([name]) => name === anchor)[1], head: head.out.trim(), mergeBase: base.out.trim() };
    }
  }
  return { mainline: anchor, oid: all.find(([name]) => name === anchor)[1], head: head.out.trim(), mergeBase: base.out.trim() };
}

function dispatchGit(dir, args) {
  // Judge the original DAG even if the clone has replacement objects.
  return git(dir, ['--no-replace-objects', ...args]);
}

// One batch fetch for every task state; never one fleet call per id.
function fetchTaskStatesBatch() {
  const r = spawnSync('fleet', ['tasks', '--all', '--include-terminal', '--no-comments', '--json'], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return new Map();
  try {
    const rows = JSON.parse(r.stdout);
    return new Map(rows.filter(row => row?.task_id && typeof row.state === 'string').map(row => [row.task_id, row.state]));
  } catch { return new Map(); }
}

// Newest committer time over HEAD, every local branch / stash tip and every
// stash reflog entry: committing or pushing updates this, the top-level
// directory mtime does not. Fail closed: if any required read fails, the age
// is unknown (null) rather than reported from whichever read succeeded.
function dispatchCopyAgeMs(dir, run) {
  const refs = run(dir, ['for-each-ref', '--format=%(refname) %(committerdate:unix)', 'refs/heads/', 'refs/stash']);
  if (!refs.ok) return null;
  const stamps = [];
  let hasStash = false;
  for (const line of refs.out.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\S+) (\S+)$/);
    if (!m) return null;
    if (m[1] === 'refs/stash') hasStash = true;
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return null;
    stamps.push(n * 1000);
  }
  const head = run(dir, ['log', '-1', '--format=%ct', 'HEAD']);
  if (!head.ok) return null;
  const hn = Number(head.out.trim());
  if (!Number.isFinite(hn) || hn <= 0) return null;
  stamps.push(hn * 1000);
  if (hasStash) {
    const stashLog = run(dir, ['log', '-g', '--format=%ct', 'refs/stash']);
    if (!stashLog.ok) return null;
    for (const line of stashLog.out.split('\n')) {
      if (!line.trim()) continue;
      const n = Number(line.trim());
      if (!Number.isFinite(n) || n <= 0) return null;
      stamps.push(n * 1000);
    }
  }
  // Every ref counts toward age (tags, notes, other remotes, custom refs):
  // a commit reachable only through one of them must still make the clone
  // recent. --no-walk peels tags and skips non-commit refs.
  const every = run(dir, ['log', '--no-walk', '--all', '--format=%ct']);
  if (!every.ok) return null;
  const taggers = run(dir, ['for-each-ref', '--format=%(taggerdate:unix)']);
  if (!taggers.ok) return null;
  for (const line of `${every.out}\n${taggers.out}`.split('\n')) {
    if (!line.trim()) continue;
    const n = Number(line.trim());
    if (!Number.isFinite(n) || n <= 0) return null;
    stamps.push(n * 1000);
  }
  return stamps.length ? Math.max(...stamps) : null;
}

// Extract Fleet-Task ids from merge-base..tip for HEAD plus every local
// branch tip. Returns the id list, or null on any failed read (fail closed).
function extractDispatchCopyTaskIds(dir, run, info) {
  if (!info || !info.mergeBase || !info.mainline) return null;
  const targets = [['HEAD', info.head]];
  const locals = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']);
  if (!locals.ok) return null;
  for (const line of locals.out.split('\n')) {
    const m = line.match(/^(refs\/heads\/\S+) ([a-f0-9]+)$/);
    if (m && m[2] !== info.head) targets.push([m[1], m[2]]);
  }
  const ids = [];
  for (const [name, tip] of targets) {
    const base = name === 'HEAD' ? { ok: true, out: info.mergeBase } : run(dir, ['merge-base', `origin/${info.mainline}`, tip]);
    if (!base.ok || !base.out.trim()) return null;
    const log = run(dir, ['log', '--format=%B', `${base.out.trim()}..${tip}`]);
    if (!log.ok) return null;
    for (const m of log.out.matchAll(/^Fleet-Task:[ \t]+([A-Za-z0-9]{26})[ \t]*\r?$/gm)) {
      if (!ids.includes(m[1])) ids.push(m[1]);
    }
  }
  return ids;
}

// Every stash reflog entry (not just the current tip) must be an ancestor of
// some origin ref. Returns false on any failed read (fail closed).
function dispatchCopyStashIntegrated(dir, run) {
  const locals = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/stash']);
  if (!locals.ok) return false;
  const stashTipMatch = locals.out.split('\n').find(line => line.startsWith('refs/stash '))?.match(/^refs\/stash ([a-f0-9]+)$/);
  if (!stashTipMatch) return true;
  const refs = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin']);
  if (!refs.ok || refs.err) return false;
  const originOids = [...refs.out.matchAll(/^refs\/remotes\/origin\/\S+ ([a-f0-9]+)$/gm)].map(m => m[1]);
  if (!originOids.length) return false;
  const covered = (tip) => {
    if (originOids.includes(tip)) return true;
    for (const oid of originOids) {
      const r = run(dir, ['merge-base', '--is-ancestor', tip, oid]);
      if (r.ok) return true;
      if (r.status !== 1) return null; // unreadable, not merely uncovered
    }
    return false;
  };
  // The current tip is checked even when a reflog entry list exists: an
  // empty/unverifiable reflog must never fall through to true.
  const tipCovered = covered(stashTipMatch[1]);
  if (tipCovered !== true) return false;
  const stashLog = run(dir, ['log', '-g', '--format=%H', 'refs/stash']);
  if (!stashLog.ok) return false;
  const seen = new Set([stashTipMatch[1]]);
  let anyEntry = false;
  for (const line of stashLog.out.split('\n')) {
    const tip = line.trim();
    if (!/^[a-f0-9]+$/.test(tip)) continue;
    anyEntry = true;
    if (seen.has(tip)) continue;
    seen.add(tip);
    const entryCovered = covered(tip);
    if (entryCovered !== true) return false;
  }
  // No reflog entries at all: earlier entries cannot be verified, fail closed.
  return anyEntry;
}

// Single ref snapshot for the final recheck: every ref read (local branches,
// refs/stash, HEAD, mainline OID, remote refs) happens here, once. All later
// ancestry / age / extraction / stash verdicts use only these values, so a
// side branch advancing mid-recheck cannot slip a task id past an ancestry
// check that already ran against older refs. Any failed read returns null
// (fail closed). Stash reflog entries carry their committer time so age can
// also be judged from the snapshot alone.
function captureDispatchCopySnapshot(dir, run) {
  const refs = run(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin']);
  if (!refs.ok || refs.err) return null;
  const remote = [...refs.out.matchAll(/^refs\/remotes\/origin\/(\S+) ([a-f0-9]+)$/gm)].map(m => [m[1], m[2]]);
  if (!remote.length) return null;
  const anchor = ['develop', 'main', 'master'].find(n => remote.some(([name]) => name === n));
  if (!anchor) return null;
  const head = run(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (!head.ok || !head.out.trim()) return null;
  const headOid = head.out.trim();
  if (!/^[a-f0-9]+$/.test(headOid)) return null;
  const mainlineOid = remote.find(([name]) => name === anchor)[1];
  const base = run(dir, ['merge-base', mainlineOid, headOid]);
  if (!base.ok || !base.out.trim()) return null;
  const mergeBase = base.out.trim();
  if (!/^[a-f0-9]+$/.test(mergeBase)) return null;
  const localsRes = run(dir, ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', 'refs/heads/', 'refs/stash']);
  if (!localsRes.ok) return null;
  const locals = new Map(); // refname -> { oid, stamp }
  for (const line of localsRes.out.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(refs\/(?:heads\/\S+|stash)) ([a-f0-9]+) (\d+)$/);
    if (!m) return null;
    const stamp = Number(m[3]);
    if (!Number.isFinite(stamp) || stamp <= 0) return null;
    locals.set(m[1], { oid: m[2], stamp });
  }
  const headStampRes = run(dir, ['log', '-1', '--format=%ct', headOid]);
  if (!headStampRes.ok) return null;
  const headStamp = Number(headStampRes.out.trim());
  if (!Number.isFinite(headStamp) || headStamp <= 0) return null;
  let stashEntries = null;
  if (locals.has('refs/stash')) {
    const stashLog = run(dir, ['log', '-g', '--format=%H %ct', 'refs/stash']);
    if (!stashLog.ok) return null;
    stashEntries = [];
    for (const line of stashLog.out.split('\n')) {
      if (!line.trim()) continue;
      const m = line.match(/^([a-f0-9]+) (\d+)$/);
      if (!m) return null;
      const stamp = Number(m[2]);
      if (!Number.isFinite(stamp) || stamp <= 0) return null;
      stashEntries.push({ oid: m[1], stamp });
    }
  }
  return {
    anchor, mainlineOid,
    remote, head: headOid, mergeBase, locals,
    stashTip: locals.get('refs/stash')?.oid ?? null, stashEntries,
    headStamp,
  };
}

function dispatchCopySnapshotRefsEqual(a, b) {
  if (!a || !b) return false;
  if (a.anchor !== b.anchor || a.mainlineOid !== b.mainlineOid || a.head !== b.head || a.mergeBase !== b.mergeBase) return false;
  if (a.remote.length !== b.remote.length || a.remote.some(([n, o], i) => b.remote[i][0] !== n || b.remote[i][1] !== o)) return false;
  if (a.locals.size !== b.locals.size) return false;
  for (const [name, v] of a.locals) if (b.locals.get(name)?.oid !== v.oid) return false;
  // Stash reflog entries, in order and content: the stash tip OID alone can
  // stay put while a new reflog entry appears, which must not pass.
  if ((a.stashEntries ?? null) === null || (b.stashEntries ?? null) === null) {
    return (a.stashEntries ?? null) === (b.stashEntries ?? null);
  }
  if (a.stashEntries.length !== b.stashEntries.length) return false;
  return a.stashEntries.every((e, i) => b.stashEntries[i].oid === e.oid && b.stashEntries[i].stamp === e.stamp);
}

// Judge one snapshot against the git object graph only: ref names / OIDs come
// from the snapshot, never from a fresh for-each-ref / rev-parse. When a
// currentSnapshot is supplied, refs must be unchanged since capture or the
// verdict fails closed. Returns { ok, reasons, task_ids }.
function verifyDispatchCopySnapshot(dir, snapshot, run, {
  minAgeHours = 24, nowMs = Date.now(), taskState = () => null, currentSnapshot = undefined,
} = {}) {
  const reasons = new Set();
  if (!snapshot) return { ok: false, reasons: ['recheck_failed'], task_ids: [] };
  const remoteOids = snapshot.remote.map(([, oid]) => oid);
  const isAncestorOfRemote = (oid) => {
    if (remoteOids.includes(oid)) return true;
    for (const remoteOid of remoteOids) {
      const r = run(dir, ['merge-base', '--is-ancestor', oid, remoteOid]);
      if (r.ok) return true;
      if (r.status !== 1) return null;
    }
    return false;
  };
  for (const oid of [snapshot.head, ...[...snapshot.locals.values()].map(v => v.oid)]) {
    const covered = isAncestorOfRemote(oid);
    if (covered !== true) { reasons.add('recheck_failed'); break; }
  }
  if (snapshot.stashTip !== null) {
    // Empty/unverifiable reflog with a live stash ref: fail closed, and the
    // tip itself must be integrated too.
    if (!snapshot.stashEntries?.length) reasons.add('recheck_failed');
    else {
      const tipCovered = isAncestorOfRemote(snapshot.stashTip);
      if (tipCovered !== true) reasons.add('recheck_failed');
      else {
        for (const { oid } of snapshot.stashEntries) {
          if (oid === snapshot.stashTip) continue;
          if (isAncestorOfRemote(oid) !== true) { reasons.add('recheck_failed'); break; }
        }
      }
    }
  }
  // Age from snapshot stamps only.
  const stamps = [snapshot.headStamp, ...[...snapshot.locals.values()].map(v => v.stamp),
    ...(snapshot.stashEntries ?? []).map(e => e.stamp)];
  const ageHours = (nowMs - Math.max(...stamps) * 1000) / 3600000;
  if (ageHours < minAgeHours) reasons.add('recheck_failed');
  // Task extraction from snapshot tips only; side-branch bases use the
  // snapshot mainline OID, not a live origin/<anchor> lookup.
  const targets = [['HEAD', snapshot.head, snapshot.mergeBase]];
  for (const [name, { oid }] of snapshot.locals) {
    if (name.startsWith('refs/heads/') && oid !== snapshot.head) targets.push([name, oid, null]);
  }
  const ids = [];
  for (const [name, tip, knownBase] of targets) {
    const base = knownBase ?? run(dir, ['merge-base', snapshot.mainlineOid, tip]);
    if (!knownBase && (!base.ok || !base.out.trim())) { reasons.add('recheck_failed'); ids.length = 0; break; }
    const log = run(dir, ['log', '--format=%B', `${knownBase ?? base.out.trim()}..${tip}`]);
    if (!log.ok) { reasons.add('recheck_failed'); ids.length = 0; break; }
    for (const m of log.out.matchAll(/^Fleet-Task:[ \t]+([A-Za-z0-9]{26})[ \t]*\r?$/gm)) {
      if (!ids.includes(m[1])) ids.push(m[1]);
    }
  }
  if (!reasons.size && !ids.length) reasons.add('recheck_failed');
  if (ids.length) {
    for (const taskId of ids) {
      let state;
      try { state = taskState(taskId); } catch { state = undefined; }
      if (typeof state !== 'string' || !state.trim()) reasons.add('recheck_failed');
      else if (!DISPATCH_COPY_TERMINAL_STATES.has(state)) reasons.add('task_open');
    }
  }
  // A currentSnapshot supplied by the caller is compared only after all
  // checks above have run, so a ref moving during verification is caught.
  if (currentSnapshot !== undefined && !dispatchCopySnapshotRefsEqual(snapshot, currentSnapshot)) {
    reasons.add('recheck_failed');
  }
  return { ok: !reasons.size, reasons: [...reasons], task_ids: ids };
}

function judgeDispatchCopy(dir, {
  git: run = dispatchGit, taskState = () => null, inUse = busyNow, nowMs = Date.now(),
  minAgeHours = 24, cleanStatus, ctx, borrowed = new Set(), remoteCache = new Map(),
  gate = dispatchCopyGate,
} = {}) {
  const resolvedCtx = ctx || safeDelete.createContext({ procRoot: procRootDir() });
  const cleanVerdict = () => {
    if (cleanStatus) {
      const clean = cleanStatus(dir);
      if (clean.clean) return 'ok';
      return clean.why === 'status_unreadable' ? 'unreadable' : 'dirty';
    }
    try {
      const res = safeDelete.checkClean(dir, resolvedCtx);
      if (res.reasons.includes('status_unknown')) return 'unreadable';
      if (res.reasons.length) return 'dirty';
    } catch { return 'unreadable'; }
    return 'ok';
  };
  const reasons = new Set();
  const row = { path: dir, decision: 'keep', reasons: [], task_ids: [],
    bytes: measureSizes([dir]).get(dir), age_hours: null, last_modified: null };
  try {
    try {
      const structure = gate.structureReason(dir);
      if (structure) reasons.add(structure);
    } catch { reasons.add('git_unreadable'); }
    if (borrowed && borrowed.has(dir)) reasons.add('objects_borrowed');
    try {
      const unpushed = gate.unpushedReason(dir, { cache: remoteCache });
      if (unpushed) reasons.add(unpushed);
    } catch { reasons.add('git_unreadable'); }
  } catch { reasons.add('git_unreadable'); }
  let first;
  try {
    first = dispatchMainline(dir, run);
    if (first.reason) reasons.add(first.reason);
    if (!first.mergeBase && !first.reason) reasons.add('git_unreadable');
    else if (first.mergeBase) {
      const extracted = extractDispatchCopyTaskIds(dir, run, first);
      if (extracted === null) reasons.add('git_unreadable');
      const ids = extracted ?? [];
      if (!reasons.has('git_unreadable')) {
        row.task_ids = ids;
        if (!row.task_ids.length) reasons.add('task_id_unknown');
        for (const id of row.task_ids) {
          let state;
          try { state = taskState(id); } catch { /* unavailable */ }
          if (typeof state !== 'string' || !state.trim()) reasons.add('task_status_unknown');
          else if (!DISPATCH_COPY_TERMINAL_STATES.has(state)) reasons.add('task_open');
        }
      }
    }
    const verdict = cleanVerdict();
    if (verdict === 'unreadable') reasons.add('git_unreadable');
    else if (verdict === 'dirty') reasons.add('dirty');
  } catch { reasons.add('git_unreadable'); }
  let use;
  try { use = inUse(dir); } catch { /* unavailable */ }
  if (typeof use === 'boolean') use = { busy: use };
  if (use?.unknown || typeof use?.busy !== 'boolean') {
    reasons.add('use_unknown');
  } else if (use.busy) reasons.add('in_use');
  try {
    const cu = safeDelete.checkUse(dir, resolvedCtx);
    for (const r of cu.reasons || []) {
      if (['in_use', 'needs_root_query', 'use_unknown'].includes(r)) reasons.add(r);
    }
    if ((cu.reasons || []).includes('needs_root_query')) row.needs_root_query = cu.needs_root_query || [dir];
  } catch { reasons.add('use_unknown'); }
  try {
    const ageMs = dispatchCopyAgeMs(dir, run);
    let activity = null;
    try { activity = gate.activityMs(dir); } catch { activity = null; }
    if (ageMs === null || activity === null) reasons.add('age_unknown');
    else {
      const newest = Math.max(ageMs, activity);
      row.last_modified = new Date(newest).toISOString();
      row.age_hours = (nowMs - newest) / 3600000;
      if (row.age_hours < minAgeHours) reasons.add('too_recent');
    }
  } catch { reasons.add('age_unknown'); }
  if (!reasons.size) {
    try {
      // Final recheck on one ref snapshot: capture once, then run the full
      // ancestry / age / task extraction / stash verification against that
      // snapshot, and only afterwards capture again. Refs moving at any
      // point — including during verification — fail closed.
      if (cleanVerdict() !== 'ok') reasons.add('recheck_failed');
      else {
        const snapshot = captureDispatchCopySnapshot(dir, run);
        if (!snapshot) reasons.add('recheck_failed');
        else {
          const verdict = verifyDispatchCopySnapshot(dir, snapshot, run,
            { minAgeHours, nowMs, taskState });
          for (const r of verdict.reasons) reasons.add(r);
          const current = captureDispatchCopySnapshot(dir, run);
          if (!current || !dispatchCopySnapshotRefsEqual(snapshot, current)) {
            reasons.add('recheck_failed');
          }
        }
      }
    } catch { reasons.add('recheck_failed'); }
  }
  row.reasons = [...reasons];
  // Review, not keep: every other condition passes but a task id in the
  // merge-base..tip range has no readable state — a human decides, and it
  // must not be buried with the open-task keeps.
  row.decision = !reasons.size ? 'delete' : [...reasons].every(r => DISPATCH_COPY_REVIEW_REASONS.has(r)) ? 'review' : 'keep';
  return row;
}

function runDispatchCopies(argv) {
  const roots = [], paths = [];
  let minAgeHours = 24, nowMs = Date.now(), statesFile, json = false, apply = false, yes = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--json') { json = true; continue; }
    if (key === '--apply') { apply = true; continue; }
    if (key === '--yes') { yes = true; continue; }
    if (!['--root', '--copy', '--min-age-hours', '--now', '--task-states'].includes(key)) usage(`dispatch-copies: unknown argument: ${key}`);
    const value = argv[++i];
    if (!value?.trim() || value.startsWith('--')) usage(`${key} needs a value`);
    if (key === '--root') roots.push(value);
    if (key === '--copy') paths.push(value);
    if (key === '--min-age-hours') minAgeHours = Number(value);
    if (key === '--now') nowMs = Date.parse(value);
    if (key === '--task-states') statesFile = value;
  }
  if (apply !== yes) usage('dispatch-copies: --apply and --yes must be given together');
  // Deleting always uses the real clock and at least 24 hours of idle time.
  if (apply && argv.includes('--now')) usage('dispatch-copies: --now is not allowed with --apply');
  if (apply && !(minAgeHours >= 24)) usage('dispatch-copies: --min-age-hours must be at least 24 with --apply');
  if (!roots.length && !paths.length) usage('dispatch-copies needs --root or --copy');
  if (!Number.isFinite(minAgeHours) || minAgeHours < 0) usage('invalid --min-age-hours');
  if (!Number.isFinite(nowMs)) usage('invalid --now');
  let states;
  if (statesFile) {
    try { states = JSON.parse(fs.readFileSync(statesFile, 'utf8')); } catch { /* keep unknown */ }
  }
  const batch = statesFile ? null : fetchTaskStatesBatch();
  function taskState(id) {
    if (statesFile) return states?.[id];
    return batch?.get(id) ?? null;
  }
  const procs = readProcUse();
  const { copies, excluded } = discoverDispatchCopies(roots, paths);
  const borrowed = dispatchCopyGate.borrowedDirs(copies);
  const remoteCache = new Map();
  const ctx = safeDelete.createContext({ procRoot: procRootDir() });
  const deps = { nowMs, minAgeHours, taskState, inUse: dir => worktreeInUse(procs, dir), ctx, borrowed, remoteCache };
  const rows = copies.map(dir => judgeDispatchCopy(dir, deps));
  if (apply) {
    for (const row of rows) {
      if (row.decision !== 'delete') continue;
      const recheck = () => {
        let freshStates, freshBatch;
        if (statesFile) {
          try { freshStates = JSON.parse(fs.readFileSync(statesFile, 'utf8')); } catch { freshStates = undefined; }
        } else freshBatch = fetchTaskStatesBatch();
        const freshProcs = readProcUse();
        const freshCtx = safeDelete.createContext({ procRoot: procRootDir() });
        return judgeDispatchCopy(row.path, {
          nowMs, minAgeHours,
          taskState: (taskId) => statesFile ? freshStates?.[taskId] : freshBatch?.get(taskId) ?? null,
          inUse: (dir2) => worktreeInUse(freshProcs, dir2),
          ctx: freshCtx, borrowed, remoteCache: new Map(),
        }).reasons;
      };
      let result;
      try {
        result = safeDelete.removeDispatchClone(row.path, {
          ctx: safeDelete.createContext({ procRoot: procRootDir() }), recheck,
        });
      } catch { result = { removed: false, reasons: ['recheck_failed'] }; }
      row.removed = result.removed === true;
      row.remove_reasons = result.reasons || [];
    }
  }
  const counts = { copies_total: rows.length, copies_deletable: 0, copies_review: 0, copies_keep: 0,
    copies_total_bytes: 0, copies_deletable_bytes: 0, copies_review_bytes: 0, copies_keep_bytes: 0,
    copies_root_query_only: 0, copies_root_query_only_bytes: 0, copies_removed: 0, copies_removed_bytes: 0 };
  const label = { delete: '可收', review: '待看', keep: '必留' };
  for (const row of rows) {
    counts.copies_total_bytes += row.bytes ?? 0;
    if (row.decision === 'delete') { counts.copies_deletable++; counts.copies_deletable_bytes += row.bytes ?? 0; }
    else if (row.decision === 'review') { counts.copies_review++; counts.copies_review_bytes += row.bytes ?? 0; }
    else { counts.copies_keep++; counts.copies_keep_bytes += row.bytes ?? 0; }
    if (row.reasons.length === 1 && row.reasons[0] === 'needs_root_query') { counts.copies_root_query_only++; counts.copies_root_query_only_bytes += row.bytes ?? 0; }
    if (row.removed === true) { counts.copies_removed++; counts.copies_removed_bytes += row.bytes ?? 0; }
    if (!json) writeStdout(`${label[row.decision]} ${row.path} ${row.bytes ?? '?'}B ${row.last_modified ?? '?'} ${row.reasons.join(',') || '空跑通過'}\n`);
  }
  if (json) writeStdout(JSON.stringify({ schema: 'autopilot.dispatch-copies/1', dry_run: !apply, min_age_hours: minAgeHours, copies: rows, excluded, counts }) + '\n');
  return 0;
}

function main() {
  if (process.argv[2] === 'dispatch-copies') return runDispatchCopies(process.argv.slice(3));
  if (process.argv[2] === 'tmp') { const o = parseArgs(process.argv.slice(2)); return runTmp(o); }
  if (process.argv[2] === '_compact-ledger') { // internal: runs under flock, see compactLedger()
    let n = -1; try { n = compactLedgerLocked(process.argv[3], process.argv[4]); } catch { n = -1; }
    if (n < 0) return 1;
    writeStdout(`${n}\n`); return 0;
  }
  const o = parseArgs(process.argv.slice(2));
  // The scan deadline (scan only) bounds the WHOLE run: the clock and both guards are installed
  // BEFORE the first repository lookup below. Slow setup git calls (show-toplevel, the worktree
  // listing, the integration-ref family) must not burn the budget before the clock starts — calls
  // begun on an expired deadline would break the one-in-flight bound even when a later loop checks
  // the clock before its own call. A setup call refused by the guard publishes the partial report
  // with empty defaults instead of dying: see the DeadlineExpiredError catch below.
  const isAutoReap = o.cmd === 'reap' && o.auto === true;
  const deadline = o.cmd === 'scan'
    ? processDeadline(o.deadlineMs)
    : (isAutoReap ? processDeadline(o.deadlineMs !== null ? o.deadlineMs : AUTO_DEADLINE_MS, 'auto reap') : null);
  // Host/ directory scans need no repository setup and delete nothing; preserve --root backs up
  // orphan dirs and deletes nothing either.
  if (o.hostLine) return runHostLine(deadline, o.copiesRoots);
  if (o.roots.length > 0) return o.cmd === 'preserve' ? runPreserveRoots(o) : runScanRoots(o, deadline);
  // The scan deadline bounds every git call process-wide. The auto reap deadline instead stops
  // STARTING new worktree items: an item already started (including its removal) finishes, so the
  // process-wide git guard stays scan-only.
  const guardDeadline = o.cmd === 'scan' ? deadline : null;
  activeDeadline = guardDeadline;
  // The integration library (merged-status) spawns git directly: install the same guard so its
  // calls are refused on an expired deadline too. The sweep's own git() reads activeDeadline; the
  // library guard closes the bypass.
  mergedStatus.setGitGuard(guardDeadline ? () => guardDeadline.over() : null);
  const repo = path.resolve(o.repo);
  // Setup under a deadline: every lookup here is mandatory, so a refusal (a deadline crossing
  // inside one) stops the setup and publishes what is known — the partial report, empty rows.
  // mainPath is undefined only when the crossing landed before it resolved, and then every phase
  // below is guarded the same way. A `usage()` abort (a non-repo, an unresolvable integration
  // ref) throws its own Error, which re-throws unchanged.
  let mainPath; let integrationSha; let reportedRef = o.integrationRef || 'HEAD'; let common; let integrationBranch;
  try {
    const top = git(repo, ['rev-parse', '--show-toplevel']);
    if (top.deadline) throw new DeadlineExpiredError('setup repository lookup refused');
    if (!top.ok) usage(`--repo is not a git checkout: ${repo}`);
    // The primary worktree is the first entry of `git worktree list`: when --repo is itself a linked
    // worktree, "the main checkout" (default integration ref, never-a-candidate) is still that one.
    const primary = listWorktrees(path.resolve(top.out)).find((w) => !w.bare);
    mainPath = path.resolve(primary ? primary.path : top.out);
    // The remote-tracking baseline applies only when the local branch is BEHIND it (an ancestor):
    // a DIVERGED local develop keeps the LOCAL baseline — its own commits are not on the remote,
    // and origin-only worktrees must not read as integrated against a baseline that ignores them.
    const originDev = git(mainPath, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/develop^{commit}']);
    const headSha = git(mainPath, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const defaultRef = originDev.ok && headSha.ok && isAncestor(mainPath, headSha.out.trim(), originDev.out.trim()) === true ? 'refs/remotes/origin/develop' : 'HEAD';
    const integrationRef = o.integrationRef || defaultRef;
    integrationSha = git(mainPath, ['rev-parse', '--verify', `${integrationRef}^{commit}`]);
    if (integrationSha.deadline) throw new DeadlineExpiredError('setup integration lookup refused');
    if (!integrationSha.ok) usage(`--integration-ref does not resolve: ${integrationRef}`);
    // HEAD fallback only: the main checkout's local branch can sit behind its upstream (a HEAD merged and
    // pushed from another worktree is already on origin/<branch> while local develop has not moved). When the
    // local tip is an ancestor of its already-fetched upstream, measure against the upstream: a strict
    // superset, so every HEAD that was integrated stays integrated and the only new "integrated" ones are
    // real ancestors of a ref. No fetch. An explicit --integration-ref is taken literally.
    // NOT scripts/lib/merged-status.js's integrationTarget, which is deliberately not used here: that one
    // answers "which BRANCH does this repo integrate into" (origin/HEAD, else develop, else main) and returns
    // a NAME. This one answers "which COMMIT is the baseline for this run", starting at the main checkout's
    // HEAD and widening to its remote-tracking tip when the local branch is stale. The library cannot answer
    // it — it has no notion of HEAD or of an upstream ahead of the local branch, and substituting it would
    // measure a stale develop and report `develop` instead of the upstream (BL-0127).
    reportedRef = !o.integrationRef && integrationRef === 'refs/remotes/origin/develop' ? 'origin/develop' : integrationRef; // the ref integration_sha was actually resolved from (BL-0127)
    if (!o.integrationRef && integrationRef === 'HEAD') {
      // Only a remote-tracking upstream widens: a LOCAL branch as upstream (set-upstream-to=hands/x) would
      // make that branch "integrated" against itself and let reap drop its only ref.
      const upName = git(mainPath, ['rev-parse', '--symbolic-full-name', '@{upstream}']);
      const isRemote = upName.ok && upName.out.startsWith('refs/remotes/');
      const up = isRemote ? git(mainPath, ['rev-parse', '--verify', '--quiet', `${upName.out}^{commit}`]) : { ok: false };
      if (up.ok && up.out && up.out !== integrationSha.out && isAncestor(mainPath, integrationSha.out, up.out) === true) {
        integrationSha.out = up.out;
        reportedRef = upName.out.replace(/^refs\/remotes\//, '');
      }
    }
    integrationBranch = git(mainPath, ['rev-parse', '--abbrev-ref', integrationRef]).out;

    const commonRaw = git(mainPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    common = commonRaw.ok ? commonRaw.out : path.join(mainPath, '.git');
  } catch (e) {
    if (!(deadline && e instanceof DeadlineExpiredError)) throw e; // a genuine setup failure stays fatal
    deadline.hit('setup');
    writeStdout(`${JSON.stringify({ command: o.cmd, repo, integration_ref: reportedRef, integration_sha: null, worktrees: [], branches: [], final_panel_seats: [], needs_human: [], needs_human_count: 0, summary: { worktrees: {}, branches: {}, final_panel_seats: {} }, partial: true })}\n`);
    return 0;
  }
  if (o.cmd === 'reap' || o.cmd === 'close-session') {
    removalCtx = { seats: loadSeatTable(), blockOnSeatTable: o.cmd === 'close-session' || o.auto === true };
  }
  if (o.cmd === 'close-session') {
    const rc = runCloseSession(o, mainPath, integrationSha.out, integrationBranch, common);
    if (o.yes) { // BL-0006: tell the owner when the main checkout lags after the push; silent when current
      try { const h = require('./resolve-repo-placement').behindHint(mainPath); if (h) process.stderr.write(`${h}\n`); } catch { /* advisory only */ }
    }
    return rc;
  }
  if (o.cmd === 'reap' && o.auto) return runAuto(o, mainPath, integrationSha.out, integrationBranch, common, deadline);

  // The scan deadline (scan only) bounds the whole run: one clock from parse time (installed above,
  // before the first repository lookup), checked between rows by the classification and annotation
  // loops, by measureSizes and by attachNeedsHuman. It is also installed as the process-level guard
  // in git(): no git call STARTS on an expired deadline, so the bound is one call in flight even
  // when a row's continuation calls would otherwise run past it.
  const namedReap = o.cmd === 'reap' && !o.auto && o.worktrees.length > 0;
  const namedPaths = namedReap ? new Set(o.worktrees.map((p) => path.resolve(p))) : null;
  const worktrees = [];
  try {
    classifyWorktrees(mainPath, mainPath, integrationSha.out, deadline, namedPaths).forEach((r) => worktrees.push(r));
  } catch (e) {
    if (!(deadline && e instanceof DeadlineExpiredError)) throw e; // a genuine classification failure stays fatal
  }
  // Once the deadline has passed during classification, do not start the branch phase at all: the
  // listWorktrees call and classifyBranches' opening for-each-ref are whole git calls that would
  // run past the deadline before their per-row check ever gets a turn. The row loop's own check
  // covers the deadline crossing mid-classification; this covers the crossing on the last row.
  // The mandatory lookups inside the branch phase (the worktree listing, the for-each-ref) treat a
  // refusal as a deadline stop, not a git failure: the completed rows are kept, not aborted.
  let branches = [];
  if (!namedReap && !(deadline && deadline.over())) {
    try {
      branches = classifyBranches(mainPath, listWorktrees(mainPath).map((w) => ({ branch: w.branch, path: path.resolve(w.path) })), integrationSha.out, integrationBranch, deadline);
    } catch (e) {
      if (!(deadline && e instanceof DeadlineExpiredError)) throw e; // a genuine git failure stays fatal
    }
  } else if (deadline && deadline.over()) {
    deadline.hit('classifyWorktrees');
  }
  const count = (rows, key) => rows.reduce((acc, r) => { acc[r[key]] = (acc[r[key]] || 0) + 1; return acc; }, {});
  // After expiry the remaining expensive phases do not start: seat classification, the campaign
  // journal and cache reads, dispatch partitioning. They can only delay the partial report past the
  // bound, so the run finalizes with the completed data and empty defaults for what did not run.
  const seats = (!namedReap && !(deadline && deadline.over())) ? classifyFinalPanelSeats(mainPath, worktrees, o.olderThanDays) : { rows: [] };
  const partial = Boolean(deadline && deadline.over());
  const report = { command: o.cmd, repo: mainPath, integration_ref: reportedRef, integration_sha: integrationSha.out, worktrees, branches, final_panel_seats: seats.rows, summary: { worktrees: count(worktrees, 'class'), branches: count(branches, 'class'), final_panel_seats: count(seats.rows, 'class') } };
  if (partial) report.partial = true;

  if (o.cmd === 'scan') {
    report.needs_human = [];
    report.needs_human_count = 0;
    // On an expired deadline the remaining expensive phases do not start: annotation's /proc pass
    // and per-row branch-tip calls, the campaign journal and cached-size reads, and the dispatch
    // partitioning inside needs-human. The report finalizes with the completed rows and empty
    // defaults for what did not run, within the bound.
    if (!(deadline && deadline.over())) {
      const cfg = loadResidueConfig();
      const nowMs = Date.now();
      annotateWorktrees(worktrees, cfg, nowMs, readProcUse(), mainPath, deadline);
      if (!(deadline && deadline.over())) {
        const sig = loadCampaignSignal(common);
        if (!(deadline && deadline.over())) {
          const cached = readCachedSizes(common);
          if (!(deadline && deadline.over())) {
            const ctx = { mainPath, cfg, nowMs, sig, failedWorktrees: new Set(), failedBranches: new Set(), deleteBranches: cfg.delete_branches, deadline, common };
            attachNeedsHuman(report, worktrees, branches, ctx, o.sizes ? 'measure' : 'cached', cached, deadline);
          }
        }
      }
      if (deadline && deadline.over()) { deadline.hit('annotateWorktrees'); report.partial = true; } // a deadline crossed in annotate/needs_human also marks the report; hit() prints the one line even when the crossing landed after the last row check
    } else {
      deadline.hit('annotateWorktrees'); // the crossing landed before the scan phases could start
      report.partial = true;
    }
    if (o.orphanRoot) report.orphan_worktree_dirs = orphanDirs.scanOrphanWorktreeDirs(o.orphanRoot, { minAgeDays: o.orphanMinAgeDays });
    writeStdout(`${JSON.stringify(report)}\n`);
    return 0;
  }

  if (o.cmd === 'preserve') {
    const targets = worktrees.filter((w) => w.class === 'dirty' && (o.worktrees.length === 0 || o.worktrees.map((p) => path.resolve(p)).includes(w.path)));
    fs.mkdirSync(o.out, { recursive: true });
    report.preserved = targets.map((w) => { const r = preserveWorktree(mainPath, w, o.out); return { worktree: w.path, head: w.head, dir: r.dir, preserved: r.preserved, parts: r.manifest.parts }; });
    report.not_dirty_requested = o.worktrees.map((p) => path.resolve(p)).filter((p) => !targets.some((t) => t.path === p));
    writeStdout(`${JSON.stringify(report)}\n`);
    return report.preserved.every((p) => p.preserved) ? 0 : 1;
  }

  // reap
  const tooYoung = (ageDays) => o.olderThanDays !== null && (ageDays === null || ageDays < o.olderThanDays);
  const actions = { worktrees_removed: [], worktrees_kept: [], branches_deleted: [], branches_kept: [], branch_filter: { only: o.deleteBranchesOnly, keep: o.keepBranches }, final_panel_seats_removed: [], final_panel_seats_kept: [], anchors: null };
  // `reap --worktree <path>` (repeatable) narrows the run to those worktrees and skips the branch and seat phases; it never widens the candidate set
  const onlyWt = o.worktrees.map((p) => path.resolve(p));
  // The list protects trees from sweeping, not from their owner naming them.
  // An unreadable list still refuses.
  const remover = onlyWt.length > 0 && protectedPaths.loadProtectedList().ok ? rawSafeDelete : safeDelete;
  const removeManualWorktree = (w) => {
    if (w.class === 'missing-dir') {
      const r = remover.pruneMissingWorktree({ repo: mainPath, path: w.path, ctx: { procRoot: procRootDir() } });
      if (r.removed) return { ok: true, lock: 'unavailable', outcome: 'removed', err: '' };
      const why = (r.reasons && r.reasons.length ? r.reasons[0] : 'status_unknown');
      return { ok: false, lock: 'unavailable', outcome: 'failed', why, err: `pruneMissingWorktree kept the registration: ${why}` };
    }
    if (w.class !== 'missing-dir') {
      const held = refuseHeld(w.path, mainPath);
      if (held) return { ok: false, lock: 'free', outcome: 'skipped', err: held.why, why: held.why, member: held.member, proc_error: held.proc_error };
    }
    if (w.class === 'tampered' || !gitfileIntact(w.path, w.expected_gitdir)) {
      // Tampered trees are listed only, never deleted (the caller already keeps them;
      // this leg is the second guard).
      return { ok: false, lock: 'free', outcome: 'skipped', why: 'tampered', err: 'tampered: listed only, never deleted' };
    }
    // The shared rule judges clean/use; a dirty tree is kept, never forced.
    // residuec1-1224 #5: no supersededPin expect any more — an unmerged
    // worktree is kept by the shared rule's not_merged verdict.
    // residued9-1224 #1: for a tree the scan judged integrated against this
    // run's integration ref, pass that verdict through (bound to the scanned
    // head) — but only for a TRUE ancestry verdict: patch-id equivalence is
    // not ancestry and stays under the shared rule's own remote-mainline leg.
    // residued10-1224: the shared rule adopts the verdict only when the repo
    // provably has no origin; with an origin the remote trunk decides.
    const expect = w.head ? { head: w.head } : undefined;
    const r = remover.deleteWorktree({
      path: w.path,
      repo: mainPath,
      ctx: { procRoot: procRootDir() },
      expect,
      mergedVerdict: w.class === 'clean-integrated' && w.integrated_by === 'ancestor',
    });
    // The shared rule's blockers (pid, uid, category, and the root query's users with comm)
    // ride along on every keep verdict so the kept row can name who holds the tree.
    const withBlockers = (out) => {
      if (r.blockers && r.blockers.length > 0) out.blockers = r.blockers;
      if (r.blocker_total !== undefined && r.blocker_total !== null) out.blocker_total = r.blocker_total;
      return out;
    };
    if (r.removed) return withBlockers({ ok: true, lock: 'held_by_us', outcome: 'removed', err: '' });
    const why = (r.reasons && r.reasons.length ? r.reasons[0] : 'status_unknown');
    if (r.reasons && r.reasons.includes('head_changed')) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'head_changed', err: 'head_changed' });
    if (r.reasons && (r.reasons.includes('dirty') || r.reasons.includes('dirty_ignored'))) return withBlockers({ ok: false, lock: 'held_by_us', outcome: 'skipped', why: 'dirty', err: `deleteWorktree kept the worktree: dirty (retained, not forced)` });
    if (r.reasons && (r.reasons.includes('in_use') || r.error === 'lock_held')) return withBlockers({ ok: false, lock: 'unavailable', outcome: 'skipped', why: 'lock held (live) at removal time', err: 'lock held (live) at removal time' });
    return withBlockers({ ok: false, lock: 'unavailable', outcome: 'failed', why, err: `deleteWorktree kept the worktree: ${why}` });
  };
  for (const w of worktrees) {
    if (onlyWt.length > 0 && !onlyWt.includes(w.path)) continue;
    if (w.class === 'tampered' && (onlyWt.length === 0 || lockHeld(path.join(w.path, '.autopilot-worktree.lock')) !== false)) {
      actions.worktrees_kept.push({ path: w.path, class: w.class, why: 'tampered' });
      continue;
    }
    if (w.class !== 'missing-dir') {
      const livePids = findLivePids(w.path, { procRoot: procRootDir() });
      if (livePids === null || livePids.length > 0) {
        const why = livePids === null ? 'proc_unavailable' : `in use by pid ${livePids[0]} (cwd: ${w.path})`;
        actions.worktrees_kept.push({ path: w.path, class: 'busy', was: w.class, kept: true, why, live_pids: livePids });
        logWorktreeRemoval({
          remover: 'repo-residue-sweep.js',
          path: w.path,
          branch: w.branch,
          reason: livePids === null ? 'proc_unavailable' : 'live_process_cwd',
          lock: w.lock_held === false ? 'free' : 'unavailable',
          live_pids: livePids || [],
          outcome: 'skipped',
        });
        continue;
      }
      const use = busyNow(w.path); // fresh, right before any deletion: the scan the button came from may be old
      if (use.busy) {
        const pids = typeof use.pid === 'number' ? [use.pid] : [];
        actions.worktrees_kept.push({ path: w.path, class: 'busy', was: w.class, kept: true, why: use.why, live_pids: pids });
        logWorktreeRemoval({
          remover: 'repo-residue-sweep.js',
          path: w.path,
          branch: w.branch,
          reason: use.unknown ? 'proc_unavailable' : 'process_in_use',
          lock: w.lock_held === false ? 'free' : 'unavailable',
          live_pids: pids,
          outcome: 'skipped',
        });
        continue;
      }
    }
    if (w.class === 'live' || w.class === 'unverifiable' || (w.class === 'clean-unintegrated' && !w.superseded_integrated)) { actions.worktrees_kept.push({ path: w.path, class: w.class, why: w.reason }); continue; }
    if (w.marker_strict && w.marker_strict.valid && w.marker_strict.lease && Number(w.marker_strict.retention_expires_at) > Date.now() / 1000) {
      actions.worktrees_kept.push({ path: w.path, class: w.class, why: 'explicit_lease_unexpired' });
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: w.path, branch: w.branch, reason: 'explicit_lease_unexpired', lock: w.lock_held === false ? 'free' : 'unavailable', live_pids: [], outcome: 'skipped' });
      continue;
    }
    if (tooYoung(w.age_days)) { actions.worktrees_kept.push({ path: w.path, class: w.class, why: `younger than ${o.olderThanDays} days` }); continue; }
    // residuec1-1224 #5: a superseded worktree whose commits are NOT an
    // ancestor of the integration ref is listed only, never deleted and never
    // archived into a release exception. The commit stays reachable under its
    // branch and the worktree stays on disk.
    if (w.superseded_integrated && isAncestor(mainPath, w.head, integrationSha.out) !== true) {
      actions.worktrees_kept.push({ path: w.path, class: w.class, why: 'superseded commits not on remote mainline (listed only)' });
      continue;
    }
    if (w.class === 'dirty') {
      // residued2-1224: a dirty worktree is LISTED ONLY — no `git reset --hard`,
      // no `git clean`, no removal, not even with a verified preserve record.
      // The tree's content is never touched by reap; the preserve record (if any)
      // is reported on the kept row so the caller knows a verified backup exists.
      const rec = findPreserveRecord(o.preserveDir, w);
      const keptRow = { path: w.path, class: w.class };
      if (rec && rec.valid) {
        keptRow.preserve_record = rec.dir;
        keptRow.why = '髒工作樹只列不刪，備份已驗過';
      } else {
        keptRow.why = rec ? `preserve record invalid: ${rec.why}` : 'no verified preserve record under --preserve-dir';
      }
      actions.worktrees_kept.push(keptRow);
      continue;
    }
    // Same manual-record rule on the clean/missing-dir path: decide first, delete only if written.
    const manualDecision = appendManualRemovalDecision(mainPath, w);
    if (!manualDecision) { actions.worktrees_kept.push({ path: w.path, class: w.class, why: 'removal_log_write_failed' }); continue; }
    const r = removeManualWorktree(w);
    if (!r.ok && (r.why === 'seat_cwd' || r.why === 'seat_table_unavailable' || r.why === 'proc_unavailable' || r.why === 'git_locked' || r.why === 'git_lock_unavailable' || r.why === 'process_cwd_inside' || r.why === 'protected_path' || r.why === 'protected_list_unreadable')) {
      const extra = { path: w.path, class: w.class, why: r.why };
      if (r.member) extra.member = r.member;
      if (r.proc_error) extra.proc_error = r.proc_error;
      if (r.blockers && r.blockers.length > 0) extra.blockers = r.blockers;
      if (r.blocker_total !== undefined && r.blocker_total !== null) extra.blocker_total = r.blocker_total;
      actions.worktrees_kept.push(extra);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: w.path, branch: w.branch, reason: r.why, lock: 'free', live_pids: [], outcome: 'skipped' });
      appendManualRemovalResult(mainPath, w, manualDecision, 'remove_failed', r.why);
      continue;
    }
    if (r.ok || w.class === 'missing-dir') {
      const stillPresent = w.class === 'missing-dir' && listWorktrees(mainPath).some((x) => path.resolve(x.path) === w.path);
      if (stillPresent) {
        actions.worktrees_kept.push({ path: w.path, class: w.class, why: 'pruneMissingWorktree did not drop the entry' });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: w.path, branch: w.branch, reason: 'missing_dir', lock: 'unavailable', live_pids: [], outcome: 'failed' });
        appendManualRemovalResult(mainPath, w, manualDecision, 'remove_failed', 'missing_dir');
      } else {
        actions.worktrees_removed.push({ path: w.path, class: w.class });
        logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: w.path, branch: w.branch, reason: w.class === 'missing-dir' ? 'missing_dir' : 'clean_integrated', lock: r.lock, live_pids: [], outcome: 'removed' });
        appendManualRemovalResult(mainPath, w, manualDecision, 'removed', w.class === 'missing-dir' ? 'missing_dir' : 'clean_integrated');
      }
    } else {
      const keptRow = { path: w.path, class: w.class, why: r.err.trim() };
      if (r.blockers && r.blockers.length > 0) keptRow.blockers = r.blockers;
      if (r.blocker_total !== undefined && r.blocker_total !== null) keptRow.blocker_total = r.blocker_total;
      actions.worktrees_kept.push(keptRow);
      logWorktreeRemoval({ remover: 'repo-residue-sweep.js', path: w.path, branch: w.branch, reason: r.err.trim(), lock: r.lock, live_pids: [], outcome: r.outcome });
      appendManualRemovalResult(mainPath, w, manualDecision, 'remove_failed', r.err.trim());
    }
  }
  // branches: only integrated + not checked out (re-read checkouts after the removals above)
  const stillCheckedOut = new Set(listWorktrees(mainPath).map((x) => x.branch).filter(Boolean));
  const protectRefs = [integrationBranch, o.integrationRef];
  const protectedNames = protectedBranchNames(mainPath, protectRefs);
  const candidates = onlyWt.length > 0 ? [] : branches.filter((b) => (b.class === 'integrated' || b.class === 'integration-ref') && !stillCheckedOut.has(b.branch) && !tooYoung(b.last_commit_unix ? (Date.now() / 1000 - b.last_commit_unix) / 86400 : null));
  // Protected wins over the checked-out exclusion. A branch filtered out here never reaches the
  // candidate predicate below, so record skipped:"protected" at this gate too. Checked-out branches
  // stay out of candidates.
  if (onlyWt.length === 0) for (const b of branches) {
    if (candidates.includes(b)) continue;
    if (branchIsProtected(b.branch, protectedNames)) { actions.branches_kept.push(protectedSkip(b.branch)); continue; }
    if (b.class !== 'integration-ref') actions.branches_kept.push({ branch: b.branch, class: b.class, ahead: b.ahead });
  }
  const branchDelete = branchDeleteOn(o, loadResidueConfig());
  if (candidates.length > 0 && !branchDelete) {
    for (const b of candidates) actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'delete_branches_off', tip: b.tip });
  } else if (candidates.length > 0) {
    const ready = [];
    for (const b of candidates) {
      if (branchIsProtected(b.branch, protectedBranchNames(mainPath, protectRefs))) {
        actions.branches_kept.push(protectedSkip(b.branch));
        continue;
      }
      // The shared --delete-branch/--keep-branch rule (same helper as the auto doomedIntegrated
      // loop): exclusion wins over the allowlist; a protected branch keeps its protected why
      // above, a non-integrated / checked-out branch never reaches this loop (candidate filter).
      const filter = branchFilterDecision(b.branch, o);
      if (filter !== 'allow') { actions.branches_kept.push({ branch: b.branch, class: b.class, why: filter, tip: b.tip }); continue; }
      const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b.branch}`]);
      if (!nowTip.ok || nowTip.out.trim() !== b.tip) { actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'tip_changed' }); continue; }
      if (listWorktrees(mainPath).some((w) => w.branch === b.branch)) { actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'checked_out_late' }); continue; }
      ready.push(b);
    }
    if (ready.length > 0) {
      const pin = path.join(__dirname, 'pin-evidence-anchors.js');
      const args = [pin, 'apply', '--repo-root', mainPath, '--json'];
      for (const b of ready) args.push('--exclude-ref', `refs/heads/${b.branch}`);
      const r = spawnSync('node', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      actions.anchors = { ok: r.status === 0, stdout: (r.stdout || '').slice(0, 4000), stderr: (r.stderr || '').slice(0, 2000) };
      if (r.status !== 0) {
        for (const b of ready) actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'evidence anchoring failed; branch phase aborted' });
      } else {
        printBranchTips(ready);
        for (const b of ready) {
          const nowTip = git(mainPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${b.branch}`]);
          if (!nowTip.ok || nowTip.out.trim() !== b.tip) { actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'tip_changed' }); continue; }
          if (listWorktrees(mainPath).some((w) => w.branch === b.branch)) { actions.branches_kept.push({ branch: b.branch, class: b.class, why: 'checked_out_late' }); continue; }
          // every candidate here was judged integrated against the run's integration ref;
          // only a TRUE ancestry verdict carries the caller merge verdict — patch-id
          // equivalence is not ancestry and stays under the shared rule's own
          // remote-mainline leg (residued9-1224)
          const d = deleteHeadCas(mainPath, b.branch, b.tip, protectRefs, b.integrated_by === 'ancestor');
          if (d.protected) { actions.branches_kept.push(d.entry); continue; }
          if (d.ok) actions.branches_deleted.push({ branch: b.branch, tip: b.tip }); else actions.branches_kept.push({ branch: b.branch, class: b.class, why: d.err.trim() });
        }
      }
    }
  }
  // final-panel seat subtrees: terminal always; unknown only with no live/unmeasurable lock
  for (const r of onlyWt.length > 0 ? [] : seats.rows) {
    const keep = (why) => actions.final_panel_seats_kept.push({ campaign_id: r.campaign_id, class: r.class, why });
    if (r.decision !== 'reap') { keep(r.decision_reason); continue; }
    const res = seatStore.reapCampaignSeats({ root: seats.root, campaignId: r.campaign_id });
    if (res.status === 'removed') actions.final_panel_seats_removed.push({ campaign_id: r.campaign_id, class: r.class, path: res.path });
    else keep(`reap ${res.status}: ${res.reason}`);
  }
  if (o.orphanRoot && onlyWt.length === 0) {
    const osc = orphanDirs.scanOrphanWorktreeDirs(o.orphanRoot, { minAgeDays: o.orphanMinAgeDays });
    actions.orphan_worktree_dirs_removed = [];
    actions.orphan_worktree_dirs_kept = osc.items.map((it) => ({ path: it.path, why: it.why }));
  }
  report.actions = actions;
  const after = classifyWorktrees(mainPath, mainPath, integrationSha.out, null, onlyWt.length > 0 ? new Set(onlyWt) : null);
  report.after = { worktrees: count(after, 'class'), final_panel_seats: onlyWt.length > 0 ? {} : count(classifyFinalPanelSeats(mainPath, after, o.olderThanDays).rows, 'class'), branches: onlyWt.length > 0 ? {} : count(classifyBranches(mainPath, listWorktrees(mainPath).map((w) => ({ branch: w.branch, path: path.resolve(w.path) })), integrationSha.out, integrationBranch), 'class') };
  writeStdout(`${JSON.stringify(report)}\n`);
  const leftover = actions.worktrees_kept.filter((k) => ['missing-dir', 'clean-integrated'].includes(k.class) || (onlyWt.length > 0 && k.class === 'busy'))
    .concat(actions.final_panel_seats_kept.filter((k) => /^reap (failed|refused)/.test(k.why)));
  return leftover.length > 0 ? 1 : 0;
}

module.exports = {
  judgeDispatchCopy, dispatchCopyAgeMs, extractDispatchCopyTaskIds, dispatchCopyStashIntegrated, discoverDispatchCopies, fetchTaskStatesBatch, DISPATCH_COPY_TERMINAL_STATES,
  captureDispatchCopySnapshot, verifyDispatchCopySnapshot, dispatchCopySnapshotRefsEqual,
  parseSchema2Marker, changePresentAtTip, autoCleanStatus,
};
// test seam: hooks/tests/repo-residue-auto.test.sh pins parity with _wt_read_schema2_marker; changePresentAtTip is the revert-check seam scripts/lib/dispatch-residue.js requires lazily; autoCleanStatus is loaded by the in-lock shell helper
if (require.main === module) {
  // The repo-selecting GIT_* set is already cleared above, before the lib requires
  // (lib/merged-status freezes the environment at require time).
  try { process.exit(main()); } catch (e) { process.stderr.write(`repo-residue-sweep: ${e && e.message ? e.message : e}\n`); process.exit(2); }
}
