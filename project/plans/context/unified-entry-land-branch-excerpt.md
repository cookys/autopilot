# land-branch.js 節錄（35d2677e8）與實跑讀數

一般小 repo 實跑：預設 → status new_red（找不到 scripts/affected-suites.js）；--suites none → check_failed（找不到 scripts/leak-guard.js）。

## 行 1,110
```js
#!/usr/bin/env node
'use strict';

// land-branch.js — merge a reviewed branch into the base and optionally push develop.
// Stage event: `[stage:merged] <merge sha>` after a landed or merged_not_pushed commit (scripts/lib/stage-event.js).
// A finish whose status is not landed, when --fleet-task is set and AUTOPILOT_TASK_FAIL_WRITE
// is not 0, also spawns stage-event.js fail (path: AUTOPILOT_STAGE_EVENT_JS, else
// scripts/lib/stage-event.js) with a 10s cap. Counted kinds: conflict, new_red, check_failed,
// merge_failed, commit_failed, review_not_ship. Other non-landed kinds are uncounted.
// A missing script, timeout, or non-zero exit is one `stage-event:` stderr line. The JSON
// line and the exit code stay the same. Fail --event is this run's merge short SHA only
// after the merge commit succeeds; earlier failures use <branch-tip>-<timestamp>.
// Runs in the current git repo (a scratch clone). Stops at the first failure.
// Stdout is exactly one JSON line. Command output goes to the log file.
//
// Usage:
//   node scripts/land-branch.js --branch <ref> --review-json <file> --fleet-task <id> --body-file <file>
//     --review-generation <n> [--base-ref origin/develop] [--known-red <file>] [--suites affected|none]
//     [--push] [--remote origin] [--keep-branch] [--prune-remote] [--component <name>]
//     [--hosts <ns/courier-name,…|registered|none>] [--kind <readback|try|exam|close|ask>] [--next <text>]
//     [--result-file <file>] [--suites-result <file>] [--merge-base-move]
//
// After the merge commit is pushed (status landed only), the landed branch is reaped:
// worktrees checked out on it go through `repo-residue-sweep.js reap --repo <dir> --yes
// --worktree <path>` (live, busy and dirty worktrees stay; this script does not re-check
// them), then `git branch -d <branch>` (merged-only). `--prune-remote` also runs
// `prune-merged-branch.js --repo <dir> --branch <name> --target develop --remote <remote>`.
// Each reap step prints one `reap:` line on stderr (removed, skipped, or warning).
// A failing reap step prints a warning and still exits 0. `--keep-branch` skips every
// reap step. A branch named main, master, develop, or the merge target (the
// --base-ref name after the remote prefix) is not reaped: one warning, exit unchanged.
// A failed merge, a failed push, merged_not_pushed, and any earlier stop
// remove nothing.
//
// --review-generation <n> is required. n is the generation of the review that passed
// (1 when the first review was SHIP-AS-IS). A positive integer only: no sign, no
// decimal, no leading zero. Missing or invalid is status usage, exit 2, before any
// git command.
//
// The merge commit ends with one paragraph, in this order:
//   QC-Verdict: PASS (reviewer <runner> <model>, <YYYY-MM-DD>)
//   Review-Generation: <n>
//   Fleet-Task: <id>
//   Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
// The QC-Verdict value starts with PASS because the pre-push qc-gate
// (scripts/lib/qc-evidence.sh:qc_has_evidence) accepts only `QC-Verdict: PASS…` as
// review evidence; a SHIP-AS-IS value there is refused as "no review evidence".
// The review verdict itself is SHIP-AS-IS (checked above); the trailer records the
// gate's verdict on the landing.
//
// Review-receipt head pin (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A): the merge takes the
// SHA the review receipt names, never an unreviewed branch name. The review JSON must
// carry a head_sha of 40 or 64 lowercase hex (the dispatch-review result's own echo;
// case-folded here). The branch tip may move past that sha only when the content tree
// is unchanged: same paths, blob ids, and normalized modes (100755 compares as
// 100644; symlink 120000, gitlink 160000, and every other mode stay distinct). A
// chmod-only or commit-message-only follow-up is not review_head_moved; a blob
// difference or a type-changing mode (regular file ↔ symlink) still is (review A,
// merge B) — status review_head_moved (exit 1), before any merge git write. When
// the content tree matches, the merge takes the current tip so a chmod on the
// branch is included. Round 2 (fail closed): a receipt WITHOUT a usable
// head_sha (absent, blank, uppercase, short) is refused the same way — status
// review_head_moved, exit 1, before any merge write. There is no branch-name
// fallback: merging an unreviewed branch name would let review A land at tip B.
//
// Exit: 0 only for status landed or merged_not_pushed. Usage errors exit 2. Every other
// failure exits 1. Never force-pushes and never passes --no-verify.
//
// Status: landed | merged_not_pushed | dirty_worktree | review_not_ship | conflict
//   | new_red | check_failed | base_moved | push_failed | fetch_failed | checkout_failed
//   | merge_failed | commit_failed | not_a_repo | usage | verify_not_green | review_head_moved
//   | mechanism_gate_failed
// mechanism_gate_failed: after `git merge --no-commit` has filled the index and
// before any commit, the same check the pre-merge-commit hook runs
// (scripts/check-phase-review-receipt.js --mech-gate, base = the pre-merge HEAD,
// tip = `git write-tree` of the merged index, --message-file = the exact merge
// message) refused a new mechanism with no Plan / Fix-of. The merge is aborted:
// no commit, no push, the target branch is untouched, the work tree is clean.
// Exit 1, uncounted (mergeFailCounted leaves it out, so no repair round is
// spent), and not auto-retried by ticket-run (it matches neither its
// conflict|merge_failed spend arm nor its other named terminals). The check's
// own output rides in `detail`, truncated to the tail. A check that times out
// or cannot run (spawn error) counts as failed, never as a pass. When the
// checker is not in this repo (land-branch also runs in other repos), the gate
// is skipped and the output says `mechanism_gate: skipped` on stderr (not a
// failure); the status stays the merge outcome. `timeout` and `node` are
// reached the way the hook reaches them.
// After the merge commit, landing checks that fail for a mechanical reason are
// auto-fixed in one independent commit, then the same checks re-run: still red
// blocks as check_failed. Mechanical fixes: chmod +x on tracked
// hooks/tests/*.test.sh; rebuild platforms/codex/plugin via
// scripts/sync-codex-plugin-skills.sh when that script exists; config-keys
// registration only when scripts/sync-manifest.json already names a generator
// for check-config-docs. The auto-fix commit contains only those paths.
// conflict adds conflicted (paths). push_failed adds stderr_tail. new_red lists the names.
// A live suites run with a complete --attribute triple adds base_red: the preexisting entries
// were re-run at the base (pre-merge develop) by --attribute and were red there too, so they
// are absorbed. An exit-0 run is all preexisting (new_red stays empty); a non-zero run splits
// them out — new_red lists new + unattributed (minus known-red), base_red lists preexisting,
// and the non-empty new_red still blocks. Missing/mismatched attribution, or a non-zero run
// whose new + unattributed (minus known-red) is empty while some red is not known-red, keeps
// the old rule: every red is listed in new_red and blocks.
// checks maps each check that ran to its exit code.
// A landed or merged_not_pushed line adds writeback (ok | spooled | failed | skipped) and, when no
// task id could be resolved, task: unknown. After a merge the result is written
// back: one `[land] merge=<sha12> target=<branch> cleanup=<ok|partial:…> train=<…|none>
// component=<slug> hosts=<…> kind=<…> next=<…>` comment on the fleet ticket (task id:
// --fleet-task when it is one 26-char id, else the Fleet-Task trailer on the merged
// branch commits, HEAD^1..HEAD^2 only) and one JSON line in
// ${AUTOPILOT_STATE_DIR:-~/.autopilot}/land-records.jsonl. The record is written
```

## 行 160,250
```js
// before other conflicts are judged (checkout HEAD -- <path>, then add when that
// path is unmerged). A failed restore aborts the merge. Remaining conflicted paths
// are conflict; if none remain and the merge failed for another reason, merge_failed.
//
// --suites affected (default) runs `node scripts/affected-suites.js --base <base-ref> --fast --run
// --attribute` (the same 5-minute fast gate ticket-run.sh's tests step uses, plus --attribute:
// every non-zero entry is re-run once at the base — the pre-merge develop — in a temporary
// detached worktree, always removed). Failing suites are `rc=<nonzero> <path>` lines (the
// affected-suites contract). A run that exits 0 with red entries means every red is preexisting
// (red at the base too): those names are absorbed into the result JSON's base_red and the land
// proceeds. A non-zero exit reads the same attribution: preexisting reds go to base_red and
// new_red lists only new + unattributed (minus known-red), which still blocks. Without a
// complete attribution triple that covers every red, or when new + unattributed (minus
// known-red) is empty while some red is not known-red, the old rule stays: every red blocks as
// new_red. A base re-run that timed out or exited 124 is unattributed (fail-closed, never
// preexisting). --known-red is one suite path per line; only names not listed count as new red.
// --suites none skips that step. Every child is spawned with stdin from /dev/null.
//
// --result-file <file> adopts the sub-executor's dispatch result JSON (dispatch-hetero.sh
// stdout / <ledger>.results/<run_id>.<stage>.result.json). Its tip_verify is trusted as the
// tip green: the acceptance commands are NOT re-run in the mainline. Accepted when the
// status is pass with a tip_verify.commit equal to the branch tip the merge takes
// (refs/heads/<branch>), or the string no_source / skipped_by_flag. Anything else — fail,
// timeout, a stale or missing commit, an unreadable or non-object JSON, or a missing
// tip_verify key — is status verify_not_green (exit 1), before any git write. The result
// JSON is a claim like any worker claim; what makes it usable is that the rail wrote it at
// the committed tip (ADR-0001 re-derivation happens in the dispatch rail, not here).
// --suites-result <file> is the affected-suites contract output for the reviewed diff
// (the rc=<n> <path> lines plus summary): those lines replace the affected-suites run
// (new_red from them, --known-red still applies). It requires --suites affected; with
// --suites none it is usage (exit 2).
// --result-file also skips the affected-suites run when --suites-result is absent: the
// adopted tip green is the tip outcome; with --suites affected and a recorded suites
// result the recorded one wins.
//
// --merge-base-move lets the merge absorb a base that moved after the review instead of
// stopping. After the merge commit is made (and green), when --push finds the base ref no
// longer an ancestor of HEAD, the remote-tracking base is merged into HEAD with
// `git merge --no-ff <base-ref>` (a conflict there is status conflict, nothing pushed),
// and the new tip is pushed. Without the flag the same case stays base_moved (exit 1).
// The merge commit that absorbs the moved base carries the same trailer paragraph.
//
// Test-only (not for a real landing): LAND_BRANCH_SUITES_CMD is a JSON array of strings, the
// argv that replaces the affected-suites command. LAND_BRANCH_CHECK_CMDS is a JSON array of
// argv arrays that replaces the four landing checks. LAND_BRANCH_MECH_GATE_CMD is a JSON
// array of strings, the argv that replaces the new-mechanism gate child (the first element
// is the checker, the rest are the fixed --mech-gate flags; base, tip and message file are
// appended by land-branch). LAND_BRANCH_MECH_GATE_TIMEOUT_MS (positive integer) replaces
// the 120 s gate timeout.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const landFields = require('./lib/land-fields');

const HIPPO_CACHE = '.hippo/.cache/index.sqlite';
const COAUTHOR = 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';

function usage(stream) {
  stream.write(
    'Usage: node scripts/land-branch.js --branch <ref> --review-json <file> --fleet-task <id> --body-file <file> --review-generation <n>\n' +
    '  [--base-ref origin/develop] [--known-red <file>] [--suites affected|none] [--push] [--remote origin]\n' +
    '  [--keep-branch] [--prune-remote] [--component <name>] [--hosts <ns/courier-name,…|registered|none>]\n' +
    '  [--kind <readback|try|exam|close|ask>] [--next <text>] [--result-file <file>] [--suites-result <file>] [--merge-base-move]\n' +
    'Stdout is one JSON line: {"status","sha","new_red","checks","log"} ("base_red" when preexisting reds were absorbed at the base).\n' +
    'Exit 0 only for landed or merged_not_pushed.\n',
  );
}

function parseArgs(argv) {
  const opts = {
    baseRef: 'origin/develop',
    suites: 'affected',
    push: false,
    remote: 'origin',
    knownRed: null,
    keepBranch: false,
    pruneRemote: false,
    resultFile: null,
    suitesResult: null,
    mergeBaseMove: false,
    component: null,
    hosts: null,
    kind: null,
    next: null,
  };
  const valued = {
    branch: 'branch',
    'review-json': 'reviewJson',
    'fleet-task': 'fleetTask',
```

## 行 480,560
```js

function mergeTargetBranch(baseRef, remote) {
  const label = branchLabel(baseRef);
  const prefix = `${remote}/`;
  if (label.startsWith(prefix)) return label.slice(prefix.length);
  return label;
}

function reapProtected(branch, opts) {
  if (branch === 'main' || branch === 'master' || branch === 'develop') return true;
  return branch === mergeTargetBranch(opts.baseRef, opts.remote);
}

function commitMessage(branch, bodyText, model, fleetTask, reviewGeneration, runner) {
  const norm = bodyText.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const splitAt = norm.indexOf('\n');
  const first = (splitAt === -1 ? norm : norm.slice(0, splitAt)).replace(/[ \t]+$/g, '');
  const rest = (splitAt === -1 ? '' : norm.slice(splitAt + 1)).replace(/^\s+/, '').replace(/\s+$/, '');
  // The value the pre-push qc-gate accepts (scripts/lib/qc-evidence.sh:qc_has_evidence
  // greps `QC-Verdict: PASS`): PASS first, then the reviewer seat, then the date. The
  // verdict the review gave is SHIP-AS-IS; the trailer records the gate's own verdict.
  const reviewer = [runner && String(runner).trim(), model && String(model).trim()].filter(Boolean).join(' ');
  const qcVerdict = `QC-Verdict: PASS (reviewer ${reviewer || 'unknown'}, ${new Date().toISOString().slice(0, 10)})`;
  const trailers = [
    qcVerdict,
    `Review-Generation: ${reviewGeneration}`,
    `Fleet-Task: ${fleetTask}`,
    COAUTHOR,
  ].join('\n');
  const parts = [`Merge ${branchLabel(branch)}: ${first}`, ''];
  if (rest) parts.push(rest, '');
  parts.push(trailers);
  return `${parts.join('\n')}\n`;
}

function suitesArgv(baseRef) {
  const raw = process.env.LAND_BRANCH_SUITES_CMD;
  // --fast matches ticket-run.sh's tests step (the 5-minute fast gate); a bare
  // --run here would select and run the full suite set instead. --attribute re-runs
  // every non-zero entry at the base (pre-merge develop) so a candidate red that is
  // preexisting is absorbed into base_red instead of refusing the land (see header).
  if (!raw) return ['node', 'scripts/affected-suites.js', '--base', baseRef, '--fast', '--run', '--attribute'];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`LAND_BRANCH_SUITES_CMD: ${error.message}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((part) => typeof part !== 'string')) {
    throw new Error('LAND_BRANCH_SUITES_CMD must be a JSON array of strings');
  }
  return parsed;
}

function checkCommands(baseRef) {
  const raw = process.env.LAND_BRANCH_CHECK_CMDS;
  if (!raw) {
    const range = `${baseRef}..HEAD`;
    return [
      { key: 'leak-guard', argv: ['node', 'scripts/leak-guard.js', '--range', range] },
      { key: 'sync-all', argv: ['bash', 'scripts/sync-all.sh', '--check'] },
      { key: 'validate', argv: ['bash', 'scripts/validate.sh'] },
      {
        key: 'check-backlog-entries',
        argv: ['node', 'scripts/check-backlog-entries.js', '--backlog', 'project/backlog/BACKLOG.md', '--mode', 'block'],
      },
    ];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`LAND_BRANCH_CHECK_CMDS: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error('LAND_BRANCH_CHECK_CMDS must be a JSON array');
  return parsed.map((cmd, index) => {
    if (!Array.isArray(cmd) || cmd.length === 0 || cmd.some((part) => typeof part !== 'string')) {
      throw new Error(`LAND_BRANCH_CHECK_CMDS[${index}] must be a non-empty argv array`);
    }
    return { key: cmd.join(' '), argv: cmd };
  });
```

## 行 1015,1060
```js
  process.exit(code);
}

// The new-mechanism gate, run against the staged merge before any commit:
// the same checker the pre-merge-commit hook runs (scripts/check-phase-review-receipt.js
// --mech-gate), base = the pre-merge HEAD, tip = `git write-tree` of the merged index,
// --message-file = the exact merge message about to be committed. `git merge --no-commit`
// plus a separate `git commit` never fires pre-merge-commit, so without this call a merge
// carrying a new mechanism slips past the Plan / Fix-of rule. No rule is duplicated here:
// the checker decides, and its own output is the detail. Returns
// {outcome: 'pass'|'fail'|'skipped', detail?}: a non-zero exit, a spawn error, or a
// timeout is a fail (fail closed); a repo without the checker is skipped, never a failure.
function mechanismGate(logPath, baseSha, tipTree, messagePath) {
  const checker = path.join('scripts', 'check-phase-review-receipt.js');
  if (!fs.existsSync(checker)) {
    fs.appendFileSync(logPath, 'mechanism gate: skipped (scripts/check-phase-review-receipt.js not present)\n');
    process.stderr.write('mechanism_gate: skipped (scripts/check-phase-review-receipt.js not present)\n');
    return { outcome: 'skipped' };
  }
  let argv = ['node', checker, '--mech-gate'];
  const override = process.env.LAND_BRANCH_MECH_GATE_CMD;
  if (override) {
    let parsed;
    try {
      parsed = JSON.parse(override);
    } catch (error) {
      return { outcome: 'fail', detail: `LAND_BRANCH_MECH_GATE_CMD: ${error.message}` };
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.some((part) => typeof part !== 'string')) {
      return { outcome: 'fail', detail: 'LAND_BRANCH_MECH_GATE_CMD must be a non-empty JSON array of strings' };
    }
    argv = [...parsed];
  }
  argv.push('--base', baseSha, '--tip', tipTree, '--message-file', messagePath);
  const rawTimeout = Number(process.env.LAND_BRANCH_MECH_GATE_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : 120000;
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  const status = result.status === null ? 1 : result.status;
```

## 行 1340,1400
```js
        finish({ status: 'new_red', new_red: ['(incomplete suites-result evidence)'], checks }, 1);
      }
      const outcome = classifySuitesRed(suites.status, suites.stdout, failed, opts.known, baseRed);
      baseRed = outcome.baseRed;
      const fresh = outcome.fresh;
      if (fresh.length > 0) finish({ status: 'new_red', new_red: fresh, base_red: baseRed, checks }, 1);
    }
    const movedChecks = checksWithAutofix(opts, git, run, log.logPath);
    Object.assign(checks, movedChecks.checks);
    opts.lastChecks = checks;
    if (movedChecks.commitError) finish({ status: 'commit_failed', detail: movedChecks.commitError, checks }, 1);
    if (!movedChecks.ok) finish({ status: 'check_failed', checks }, 1);
    ancestor = git(['merge-base', '--is-ancestor', opts.baseRef, 'HEAD']);
  }
  if (ancestor.status === 1) finish({ status: 'base_moved', checks }, 1);
  if (ancestor.status !== 0 && ancestor.status !== 1) finish({ status: 'base_check_failed', detail: tail(ancestor.stderr || ancestor.stdout), checks }, 1);
  const pushed = git(['push', opts.remote, 'HEAD:develop']);
  if (pushed.status !== 0) {
    finish({ status: 'push_failed', stderr_tail: tail(pushed.stderr || pushed.stdout), checks }, 1);
  }
  let reapStatus = 'ok';
  try {
    const reap = reapAfterLand(opts, git, run);
    if (reap && reap.status && reap.status !== 'ok') reapStatus = reap.status;
  } catch (error) {
    reapStatus = 'reap-failed';
    reapNote(`reap: warning: ${error && error.message ? error.message : error}`);
  }
  // Writeback runs after reap on purpose: the comment reports the cleanup that
  // just happened. The merge commit carries the Fleet-Task trailer, so the
  // merged branch commits resolve the task id even after the branch was reaped.
  const cleanup = reapStatus === 'ok' ? 'ok' : `partial:${reapStatus}`;
  const writeback = writebackMergeResult(opts, git, {
    cleanup,
    target: mergeTargetBranch(opts.baseRef, opts.remote),
    notPushed: false,
  });
  // This path already decided the release wait (requested, failed, or skipped,
  // including component unknown). stage-event still records [stage:merged] and
  // must not park a second wait or backfill a failed/skipped one.
  noteMerged(git, opts.fleetTask, { parkReleaseWait: false });
  finish({ status: 'landed', checks, base_red: baseRed, writeback: writeback.writeback, release_wait: writeback.releaseWait, handin: writeback.handin, task: writeback.task }, 0);
}

// The base ref moved after the review: merge it into the local merge so the push carries
// both the reviewed branch and the new base. Called with HEAD at the local merge commit.
// Returns {status: 'ok'|'conflict'|'merge_failed', conflicted?, detail?}.
// A conflict leaves the worktree clean (merge aborted) and names the conflicted paths;
// nothing is pushed. The absorb commit carries the same QC trailer paragraph.
function mergeMovedBase(git, opts, logPath) {
  const head = headSha(git);
  if (!head) return { status: 'merge_failed', detail: 'HEAD unknown before absorbing the moved base' };
  const message = commitMessage(opts.branch, opts.body, opts.review.model, opts.fleetTask, opts.reviewGeneration, opts.review.runner);
  const absorbed = git(['merge', '--no-ff', '-m', message, opts.baseRef]);
  if (absorbed.status !== 0) {
    const paths = conflictPaths(git);
    if (paths.length > 0) {
      if (merging(git)) git(['merge', '--abort']);
      return { status: 'conflict', conflicted: paths };
    }
    if (merging(git)) git(['merge', '--abort']);
```
