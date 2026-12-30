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
// The QC-Verdict value starts with PASS because
// scripts/lib/qc-evidence.sh:qc_has_evidence accepts only `QC-Verdict: PASS…` as
// review evidence.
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
// BEFORE the comment; a comment failure leaves the record in place and reports
// writeback: spooled, a record failure reports writeback: failed.
// target is the merge target branch (--base-ref name after the remote prefix), not the
// source branch. cleanup is 'ok' after a clean reap, else 'partial:<reason>' with no space
// in the reason: not-pushed (--push omitted), skipped-keep-branch, skipped-protected,
// reap-failed (the reap threw). A writeback problem never fails the land: it only shows as
// writeback: spooled|failed on the JSON line (no stderr line).
//
// The land line carries what the post-live step needs, decided at land time:
// --kind and --next are a pair (exactly one is usage, exit 2, before any git
// command); with neither, the first `cmd <command> =~ <needle>` done_when item
// becomes kind=readback, next=`<command> => <needle>`, else kind=ask with the
// fallback next. --hosts defaults to none for a test/docs-only change, else
// registered; a test/docs-only change never defaults to kind=close. component
// defaults to the repo name from `git remote get-url <remote>`, overridden by
// --component <name>. kind=close requires hosts=none and, after a successful
// comment, hands the ticket in once with `fleet task result <task> done`.
// The record line is {"v":2,"task","seat","merge","target","cleanup","train",
// "component","hosts":[],"kind","next","at"}; seat is this seat's full address
// via fleet-task's ownerAddress(), or '' when unresolvable.
//
// A parseable review object is accepted. A verdict other than SHIP-AS-IS, including
// null or a missing verdict, is review_not_ship (exit 1). Unparseable JSON or a
// non-object is usage (exit 2).
// While a merge is in progress, .hippo/.cache/index.sqlite is restored from HEAD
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
    'body-file': 'bodyFile',
    'review-generation': 'reviewGeneration',
    'base-ref': 'baseRef',
    'known-red': 'knownRed',
    suites: 'suites',
    remote: 'remote',
    'result-file': 'resultFile',
    'suites-result': 'suitesResult',
    component: 'component',
    hosts: 'hosts',
    kind: 'kind',
    next: 'next',
    repo: 'repo',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--push') {
      opts.push = true;
      continue;
    }
    if (flag === '--keep-branch') {
      opts.keepBranch = true;
      continue;
    }
    if (flag === '--prune-remote') {
      opts.pruneRemote = true;
      continue;
    }
    if (flag === '--merge-base-move') {
      opts.mergeBaseMove = true;
      continue;
    }
    if (!flag || !flag.startsWith('--')) throw new Error(`unknown argument: ${flag || '<missing>'}`);
    const name = flag.slice(2);
    if (!Object.prototype.hasOwnProperty.call(valued, name)) throw new Error(`unknown argument: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    opts[valued[name]] = value;
    i += 1;
  }
  if (!opts.branch) throw new Error('--branch is required');
  if (!opts.reviewJson) throw new Error('--review-json is required');
  if (!opts.fleetTask) throw new Error('--fleet-task is required');
  if (!opts.bodyFile) throw new Error('--body-file is required');
  if (opts.reviewGeneration === undefined) throw new Error('--review-generation is required');
  if (!/^[1-9][0-9]*$/.test(opts.reviewGeneration)) throw new Error('--review-generation must be a positive integer');
  if (opts.suites !== 'affected' && opts.suites !== 'none') throw new Error('--suites must be affected or none');
  if (opts.suitesResult && opts.suites !== 'affected') {
    throw new Error('--suites-result requires --suites affected');
  }
  for (const [label, value] of [['--branch', opts.branch], ['--base-ref', opts.baseRef], ['--remote', opts.remote]]) {
    if (value.startsWith('-') || /\s/.test(value)) throw new Error(`${label} is not a single ref`);
  }
  if (!opts.fleetTask.trim() || /\s/.test(opts.fleetTask)) throw new Error('--fleet-task must be one token');
  // --component / --kind / --next are validated in lib/land-writeback.js at
  // writeback time; only the one-token shape (no whitespace) is checked here
  // so an illegal kind / hosts pair stops before any git command.
  if (opts.component !== null && (!opts.component.trim() || /\s/.test(opts.component))) {
    throw new Error('--component must be one token');
  }
  // --kind and --next are a pair; a half-given pair, an illegal kind, an
  // illegal hosts list, or kind=close without hosts=none stops before any git
  // command. The derived defaults (done_when / change set) fill the rest later,
  // but only when BOTH are unset.
  const kindGiven = opts.kind !== null && opts.kind.trim() !== '';
  const nextGiven = opts.next !== null && opts.next.trim() !== '';
  if (kindGiven !== nextGiven) {
    throw new Error('--kind and --next must be given together, or neither');
  }
  if (kindGiven && !['readback', 'try', 'exam', 'close', 'ask'].includes(opts.kind.trim())) {
    throw new Error('--kind must be readback, try, exam, close, or ask');
  }
  if (nextGiven && opts.next.replace(/\s+/g, ' ').trim().length > 400) {
    throw new Error('--next must be at most 400 characters');
  }
  // An explicit kind=readback whose next is not a repo-local `git …` command
  // is usage, refused before any git command.
  if (kindGiven && opts.kind.trim() === 'readback') {
    const derived = landFields.deriveNext({ kind: opts.kind, next: opts.next });
    if (derived.error) throw new Error(derived.error);
  }
  if (opts.hosts !== null) {
    const hosts = opts.hosts.split(',');
    for (const host of hosts) {
      if (host === 'registered' || host === 'none') {
        if (hosts.length !== 1) throw new Error(`--hosts entry "${host}" must be the only entry`);
        continue;
      }
      if (!/^[^\s/]+\/[^\s/]+$/.test(host)) {
        throw new Error(`invalid --hosts entry "${host}": want ns/courier-name, registered, or none`);
      }
    }
    if (kindGiven && opts.kind.trim() === 'close' && !(hosts.length === 1 && hosts[0] === 'none')) {
      throw new Error('--kind close requires --hosts none');
    }
  }
  if (kindGiven && opts.kind.trim() === 'close' && opts.hosts === null) {
    throw new Error('--kind close requires --hosts none');
  }
  return opts;
}

function openLog() {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'land-branch-'));
  const logPath = path.join(dir, 'land.log');
  fs.writeFileSync(logPath, '');
  return { dir, logPath };
}

function tail(text) {
  const s = String(text || '').replace(/\s+$/, '');
  return s.length <= 2000 ? s : s.slice(-2000);
}

function makeRunner(logPath) {
  return function run(argv) {
    const result = spawnSync(argv[0], argv.slice(1), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const stdout = result.stdout || '';
    const stderr = result.stderr || '';
    const status = result.status === null ? 1 : result.status;
    const note = result.error ? ` ${result.error.message}` : '';
    fs.appendFileSync(logPath, `$ ${argv.map(String).join(' ')}\n${stdout}${stderr}[rc=${status}${note}]\n`);
    return { status, stdout, stderr };
  };
}

function readReview(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`unreadable review json: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`review json: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('review json must be an object');
  return parsed;
}

function readBody(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`unreadable body file: ${error.message}`);
  }
}

function readKnown(file) {
  if (!file) return new Set();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`unreadable known-red file: ${error.message}`);
  }
  const names = new Set();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    names.add(trimmed);
  }
  return names;
}

// The dispatch result JSON's tip_verify, adopted as the tip green (see header).
// Returns {ok, reason} — never throws; a bad file is a reason, not a crash.
function readResultTip(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: `unreadable result file: ${error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: `result file is not JSON: ${error.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'result file is not a JSON object' };
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'tip_verify')) {
    return { ok: false, reason: 'result file has no tip_verify key' };
  }
  const tip = parsed.tip_verify;
  if (tip === 'no_source' || tip === 'skipped_by_flag') return { ok: true, tip };
  if (tip && typeof tip === 'object' && !Array.isArray(tip) && tip.status === 'pass') {
    const commit = typeof tip.commit === 'string' ? tip.commit.trim() : '';
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      return { ok: false, reason: `tip_verify pass carries no usable commit (got ${JSON.stringify(tip.commit ?? null)})` };
    }
    return { ok: true, tip, commit };
  }
  const status = tip && typeof tip === 'object' && typeof tip.status === 'string' ? tip.status : JSON.stringify(tip);
  return { ok: false, reason: `tip_verify is not a green pass at the tip (status ${status || JSON.stringify(tip)})` };
}

// The affected-suites contract output for the reviewed diff: the rc=<n> <path> lines
// (same parser as the live run) plus a summary line. The summary is kept so a run that
// exited non-zero without printing any rc line still counts as red (same as the live path).
function readSuitesResult(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`unreadable suites-result file: ${error.message}`);
  }
  const lines = raw.split(/\r?\n/).filter((line) => /^rc=\d+\s+\S/.test(line));
  const summary = raw.split(/\r?\n/).find((line) => /^summary: /.test(line)) || null;
  const match = summary && /^summary: (\d+) run, (\d+) failed$/.exec(summary);
  const failures = lines.filter((line) => !/^rc=0\s/.test(line)).length;
  if (!match || Number(match[1]) !== lines.length || Number(match[2]) !== failures) {
    throw new Error('incomplete suites-result evidence');
  }
  return { lines, summary, text: lines.join('\n') };
}

function branchLabel(ref) {
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
}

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
  // The value qc-evidence accepts (scripts/lib/qc-evidence.sh:qc_has_evidence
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
}

function failingSuites(stdout) {
  const names = [];
  for (const line of String(stdout).split('\n')) {
    const match = /^rc=(\d+)\s+(.+?)\s*$/.exec(line);
    if (match && Number(match[1]) !== 0) names.push(match[2]);
  }
  return names;
}

// The --attribute output triple (scripts/affected-suites.js): `attribution:
// preexisting|new|unattributed N: <paths>` — every non-zero entry re-run at the base,
// labelled preexisting (red at the base, finished normally), new (green or absent at
// the base), or unattributed (the base run timed out or exited 124 — fail-closed, never
// preexisting). Returns the three name lists, or null when the output has no consistent
// triple (a custom LAND_BRANCH_SUITES_CMD without --attribute, or a run that died before
// printing them): no base evidence, so no red is absolved.
function attributionGroups(stdout) {
  const groups = { preexisting: [], new: [], unattributed: [] };
  let seen = 0;
  for (const line of String(stdout).split('\n')) {
    const match = /^attribution: (preexisting|new|unattributed) (\d+)(: (.*))?$/.exec(line);
    if (!match) continue;
    seen += 1;
    const names = match[4] ? match[4].trim().split(/\s+/).filter(Boolean) : [];
    if (Number(match[2]) !== names.length) return null;
    groups[match[1]] = names;
  }
  return seen === 3 ? groups : null;
}

// Classify the red suites from one live --attribute run (see the --suites affected
// header note). Exit 0 with a consistent triple absorbs every preexisting red into
// baseRed (unchanged rule). A non-zero exit splits the triple too only when it covers
// exactly the red rc lines and leaves at least one new/unattributed red outside
// known-red; otherwise the old rule applies (every non-known-red blocks as new_red).
// A non-zero exit with no rc lines still blocks as `(suites exit N)`.
function classifySuitesRed(status, stdout, failed, known, baseRed) {
  const allFresh = [...new Set(failed)].filter((name) => !known.has(name));
  if (status !== 0 && failed.length === 0) {
    return { fresh: [`(suites exit ${status})`], baseRed };
  }
  if (allFresh.length === 0) return { fresh: [], baseRed };
  const attribution = attributionGroups(stdout);
  if (!attribution) return { fresh: allFresh, baseRed };
  const preexisting = [...new Set(attribution.preexisting)];
  const attributedFresh = [...new Set([...attribution.new, ...attribution.unattributed])]
    .filter((name) => !known.has(name));
  if (status === 0) {
    return { fresh: attributedFresh, baseRed: preexisting };
  }
  const failedSet = new Set(failed);
  const attributedSet = new Set([
    ...attribution.preexisting,
    ...attribution.new,
    ...attribution.unattributed,
  ]);
  const covered = failedSet.size === attributedSet.size
    && [...failedSet].every((name) => attributedSet.has(name));
  if (!covered) return { fresh: allFresh, baseRed };
  if (attributedFresh.length === 0) return { fresh: allFresh, baseRed };
  return { fresh: attributedFresh, baseRed: preexisting };
}

// 100755 is the executable regular-file bit; it compares equal to 100644 so a
// chmod-only follow-up still matches. 120000 (symlink), 160000 (gitlink), and
// any other mode stay as-is: replacing a file with a same-blob symlink is a
// content change, not a chmod.
function normalizeTreeMode(mode) {
  return mode === '100755' ? '100644' : mode;
}

// Content tree: every recursive ls-tree row with the normalized mode kept, so a
// chmod-only or trailer-only follow-up compares equal while any blob, path, or
// type-changing mode does not. Returns null when ls-tree fails (fail closed at
// the caller).
function contentTreeFingerprint(git, sha) {
  const listed = git(['ls-tree', '-r', '-z', sha]);
  if (listed.status !== 0) return null;
  const rows = [];
  for (const rec of String(listed.stdout || '').split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3) continue;
    rows.push(`${normalizeTreeMode(meta[0])} ${meta[1]} ${meta[2]}\t${rec.slice(tab + 1)}`);
  }
  rows.sort();
  return rows.join('\n');
}

// m6-autoplan receipt commits only add/modify tool-owned paths after the review head:
// this id's plan file (project/plans/<date>-<id>.md, added only) and this id's
// receipt / trio (.autopilot/mech-receipts/{mech-receipt,trio}-<id>.json, added or
// modified — a rerun receipt rewrites them in place). Every such path must share
// one id, and a receipt must actually name that id and the review head as its
// source head — any other added/modified/deleted path is unreviewed drift.
function autoplanOwnedDiffOnly(git, a, b) {
  const d = git(['diff', '--name-status', '-z', a, b]);
  if (d.status !== 0) return false;
  const parts = String(d.stdout || '').split('\0').filter(Boolean);
  if (!parts.length) return true;
  const ids = new Set();
  let sawReceipt = false;
  for (let i = 0; i < parts.length; i++) {
    const status = parts[i++];
    const pathName = parts[i];
    if (status.startsWith('R') || status.startsWith('C')) { i++; return false; }
    if (!pathName) return false;
    let m = /^project\/plans\/\d{4}-\d{2}-\d{2}-([A-Za-z0-9_-]+)\.md$/.exec(pathName);
    if (m) { if (status !== 'A') return false; ids.add(m[1]); continue; }
    m = /^\.autopilot\/mech-receipts\/mech-receipt-([A-Za-z0-9_-]+)\.json$/.exec(pathName);
    if (m) {
      if (status !== 'A' && status !== 'M') return false;
      ids.add(m[1]);
      const shown = git(['show', `${b}:${pathName}`]);
      if (shown.status !== 0) return false;
      let receipt;
      try { receipt = JSON.parse(shown.stdout); } catch { return false; }
      if (!receipt || typeof receipt !== 'object'
        || receipt.trio_artifact !== `trio-${m[1]}.json`
        || typeof receipt.plan !== 'string' || !receipt.plan.endsWith(`#${m[1]}`)
        || !receipt.impl_review || String(receipt.impl_review.source_head_sha || '').toLowerCase() !== String(a).toLowerCase()) return false;
      sawReceipt = true;
      continue;
    }
    m = /^\.autopilot\/mech-receipts\/trio-([A-Za-z0-9_-]+)\.json$/.exec(pathName);
    if (m) {
      if (status !== 'A' && status !== 'M') return false;
      ids.add(m[1]);
      const shown = git(['show', `${b}:${pathName}`]);
      if (shown.status !== 0) return false;
      let trio;
      try { trio = JSON.parse(shown.stdout); } catch { return false; }
      if (!trio || typeof trio !== 'object' || typeof trio.plan_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(trio.plan_sha256)) return false;
      continue;
    }
    return false;
  }
  if (ids.size !== 1 || !sawReceipt) return false;
  return true;
}

function contentTreesEqual(git, a, b) {
  const left = contentTreeFingerprint(git, a);
  const right = contentTreeFingerprint(git, b);
  return left !== null && right !== null && left === right;
}

function runChecks(opts, run) {
  const checks = {};
  for (const cmd of opts.checks) {
    const result = run(cmd.argv);
    checks[cmd.key] = result.status;
    if (result.status !== 0) return { ok: false, checks };
  }
  return { ok: true, checks };
}

function porcelainPaths(git) {
  const status = git(['status', '--porcelain']);
  if (status.status !== 0) return null;
  const paths = [];
  for (const line of status.stdout.split('\n')) {
    if (!line) continue;
    let filePath = line.slice(3);
    const arrow = filePath.indexOf(' -> ');
    if (arrow >= 0) filePath = filePath.slice(arrow + 4);
    if (filePath) paths.push(filePath);
  }
  return paths;
}

function isMechanicalPath(filePath) {
  return filePath === 'scripts/lib/config-keys.json'
    || filePath === 'platforms/codex/plugin'
    || filePath.startsWith('platforms/codex/plugin/')
    || /^hooks\/tests\/[^/]+\.test\.sh$/.test(filePath);
}

function configDocsGenerator() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join('scripts', 'sync-manifest.json'), 'utf8'));
    const ritual = Array.isArray(manifest.rituals)
      ? manifest.rituals.find((row) => row && row.id === 'check-config-docs')
      : null;
    return ritual && typeof ritual.generator === 'string' && ritual.generator.trim()
      ? ritual.generator.trim()
      : null;
  } catch {
    return null;
  }
}

// Apply the three mechanical land fixes in the current work tree and, when
// anything mechanical changed, record them as one independent commit so the
// merge commit stays the reviewed content. Returns {changed, error?}.
// Paths outside the mechanical set are restored from HEAD.
function applyMechanicalFixes(git, run, logPath, fleetTask) {
  const ls = git(['ls-files', '-s', '-z', '--', 'hooks/tests/*.test.sh']);
  if (ls.status === 0) {
    for (const rec of String(ls.stdout || '').split('\0')) {
      if (!rec) continue;
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const mode = rec.slice(0, tab).trim().split(/\s+/)[0];
      const filePath = rec.slice(tab + 1);
      if (mode === '100755') continue;
      git(['update-index', '--chmod=+x', '--', filePath]);
      try { fs.chmodSync(filePath, 0o755); } catch { /* missing work tree file */ }
    }
  }

  const syncCodex = path.join('scripts', 'sync-codex-plugin-skills.sh');
  if (fs.existsSync(syncCodex)) {
    run(['bash', syncCodex]);
    git(['add', '-A', '--', 'platforms/codex/plugin']);
  }

  const generator = configDocsGenerator();
  if (generator) {
    run(['bash', '-c', generator]);
    git(['add', '--', 'scripts/lib/config-keys.json']);
  }

  const dirty = porcelainPaths(git);
  if (!dirty) return { changed: false, error: 'git status failed after mechanical auto-fix' };
  for (const filePath of dirty) {
    if (isMechanicalPath(filePath)) continue;
    git(['checkout', 'HEAD', '--', filePath]);
    git(['clean', '-f', '--', filePath]);
  }

  git(['add', '-u', '--', 'hooks/tests']);
  const staged = git(['diff', '--cached', '--name-only']);
  if (staged.status !== 0) return { changed: false, error: tail(staged.stderr || staged.stdout) };
  const names = staged.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  if (names.length === 0) return { changed: false };
  if (names.some((name) => !isMechanicalPath(name))) {
    git(['reset', '-q', 'HEAD']);
    return { changed: false, error: 'mechanical auto-fix staged a non-mechanical path' };
  }

  const message = `land-branch: mechanical auto-fix\n\nFleet-Task: ${fleetTask}\n`;
  const committed = git(['commit', '-m', message]);
  if (committed.status !== 0) {
    return { changed: false, error: tail(committed.stderr || committed.stdout) || 'mechanical auto-fix commit failed' };
  }
  fs.appendFileSync(logPath, `mechanical auto-fix commit ${headSha(git) || ''} paths=${names.join(',')}\n`);
  return { changed: true };
}

function checksWithAutofix(opts, git, run, logPath) {
  let outcome = runChecks(opts, run);
  if (outcome.ok) return outcome;
  const fixed = applyMechanicalFixes(git, run, logPath, opts.fleetTask);
  if (fixed.error) return { ok: false, checks: outcome.checks, commitError: fixed.error };
  if (!fixed.changed) return outcome;
  outcome = runChecks(opts, run);
  return outcome;
}

function conflictPaths(git) {
  const names = new Set();
  const diff = git(['diff', '--name-only', '--diff-filter=U']);
  for (const line of diff.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) names.add(trimmed);
  }
  const status = git(['status', '--porcelain']);
  for (const line of status.stdout.split('\n')) {
    if (!line || !/^(DD|AU|UD|UA|DU|AA|UU)/.test(line)) continue;
    let filePath = line.slice(3);
    const arrow = filePath.indexOf(' -> ');
    if (arrow >= 0) filePath = filePath.slice(arrow + 4);
    if (filePath) names.add(filePath);
  }
  return [...names].sort();
}

function merging(git) {
  return git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']).status === 0;
}

function restoreHippo(git) {
  const unmerged = conflictPaths(git).includes(HIPPO_CACHE);
  const listed = `${git(['diff', '--name-only', 'HEAD', '--', HIPPO_CACHE]).stdout}\n${git(['diff', '--name-only', '--cached', '--', HIPPO_CACHE]).stdout}`;
  const touched = unmerged || listed.split('\n').some((line) => line.trim() === HIPPO_CACHE);
  if (!touched) return null;
  if (git(['cat-file', '-e', `HEAD:${HIPPO_CACHE}`]).status === 0) {
    const restored = git(['checkout', 'HEAD', '--', HIPPO_CACHE]);
    if (restored.status !== 0) return tail(restored.stderr || restored.stdout);
    if (unmerged) {
      const added = git(['add', '--', HIPPO_CACHE]);
      if (added.status !== 0) return tail(added.stderr || added.stdout);
    }
    return null;
  }
  const removed = git(['rm', '-f', '--cached', '--ignore-unmatch', '--', HIPPO_CACHE]);
  if (removed.status !== 0) return tail(removed.stderr || removed.stdout);
  if (fs.existsSync(HIPPO_CACHE)) fs.rmSync(HIPPO_CACHE, { force: true });
  return null;
}

function reapNote(line) {
  process.stderr.write(`${line}\n`);
}

function worktreesOnBranch(porcelain, branch) {
  const paths = [];
  let current = null;
  let on = false;
  const flush = () => {
    if (current && on) paths.push(current);
    current = null;
    on = false;
  };
  for (const line of `${porcelain}\n`.split('\n')) {
    if (line.startsWith('worktree ')) {
      flush();
      current = line.slice('worktree '.length);
    } else if (line === `branch refs/heads/${branch}`) on = true;
    else if (line === '') flush();
  }
  flush();
  return paths;
}

function reapAfterLand(opts, git, run) {
  const branch = branchLabel(opts.branch);
  if (opts.keepBranch) {
    reapNote('reap: skipped: --keep-branch');
    return { status: 'skipped-keep-branch' };
  }
  if (reapProtected(branch, opts)) {
    reapNote(`reap: warning: skipped: refusing to reap protected branch ${branch}`);
    return { status: 'skipped-protected' };
  }
  const top = git(['rev-parse', '--show-toplevel']);
  const repo = top.status === 0 ? top.stdout.trim() : '';
  const listed = git(['worktree', 'list', '--porcelain']);
  let paths = [];
  if (listed.status !== 0) {
    reapNote(`reap: warning: worktree list failed: ${tail(listed.stderr || listed.stdout) || `exit ${listed.status}`}`);
  } else {
    paths = worktreesOnBranch(listed.stdout, branch);
  }
  if (listed.status === 0 && paths.length === 0) {
    reapNote(`reap: skipped worktree: none checked out on ${branch}`);
  }
  const sweep = path.join(__dirname, 'repo-residue-sweep.js');
  for (const wt of paths) {
    if (!repo) {
      reapNote(`reap: warning: worktree ${wt} not removed: repo path unknown`);
      continue;
    }
    const result = run(['node', sweep, 'reap', '--repo', repo, '--yes', '--worktree', wt]);
    let report = null;
    try { report = JSON.parse(result.stdout); } catch { report = null; }
    const resolved = path.resolve(wt);
    const removed = report && report.actions && (report.actions.worktrees_removed || []).some((row) => path.resolve(row.path) === resolved);
    const kept = report && report.actions && (report.actions.worktrees_kept || []).find((row) => path.resolve(row.path) === resolved);
    if (removed) {
      reapNote(`reap: removed worktree ${wt}`);
    } else if (kept) {
      const why = kept.why || kept.class || 'kept';
      if (kept.class === 'dirty' || result.status !== 0) {
        reapNote(`reap: warning: preserved worktree ${wt}: ${why}`);
      } else {
        reapNote(`reap: skipped worktree ${wt}: ${why}`);
      }
    } else {
      const why = tail(result.stderr || result.stdout) || `exit ${result.status}`;
      reapNote(`reap: warning: worktree ${wt} not removed: ${why}`);
    }
  }
  const deleted = git(['branch', '-d', branch]);
  if (deleted.status === 0) reapNote(`reap: removed local branch ${branch}`);
  else reapNote(`reap: warning: local branch ${branch} not removed: ${tail(deleted.stderr || deleted.stdout) || `exit ${deleted.status}`}`);
  if (!opts.pruneRemote) return { status: 'ok' };
  if (!repo) {
    reapNote('reap: warning: remote branch not removed: repo path unknown');
    return { status: 'ok' };
  }
  const pruner = path.join(__dirname, 'prune-merged-branch.js');
  const result = run(['node', pruner, '--repo', repo, '--branch', branch, '--target', 'develop', '--remote', opts.remote]);
  let report = null;
  try { report = JSON.parse(result.stdout); } catch { report = null; }
  if (result.status === 0 && report && report.action === 'deleted') {
    reapNote(`reap: removed remote branch ${branch}`);
  } else if (result.status === 0 && report && (report.action === 'absent' || report.action === 'skipped')) {
    reapNote(`reap: skipped remote branch ${branch}: ${report.action}${report.reason ? ` ${report.reason}` : ''}`);
  } else {
    const why = (report && (report.reason || report.action)) || tail(result.stderr || result.stdout) || `exit ${result.status}`;
    reapNote(`reap: warning: remote branch ${branch} not removed: ${why}`);
  }
  return { status: 'ok' };
}

function headSha(git) {
  const result = git(['rev-parse', 'HEAD']);
  return result.status === 0 ? result.stdout.trim() : null;
}

// Counted merge failures. Every other non-landed status is uncounted.
// mechanism_gate_failed stays uncounted on purpose: the gate refusal is a
// content problem (no Plan / Fix-of), not a landing repair, so it must not
// spend a fix round and ticket-run must not retry it.
function mergeFailCounted(status) {
  switch (status) {
    case 'conflict':
    case 'new_red':
    case 'check_failed':
    case 'merge_failed':
    case 'commit_failed':
    case 'review_not_ship':
      return true;
    default:
      return false;
  }
}

function quietGit(args) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!result || result.status !== 0) return '';
  return String(result.stdout || '').trim();
}

// Set only after this run's merge commit succeeds. A develop tip that is already
// a merge still has HEAD^2, so that check would reuse the previous merge SHA.
let mergeCommitCreated = false;

function failEventId(branch) {
  if (mergeCommitCreated) {
    const head = quietGit(['rev-parse', '--short', 'HEAD']);
    if (head) return head;
  }
  const tip = quietGit(['rev-parse', '--short', branch || 'HEAD']);
  return `${tip || 'none'}-${Date.now()}`;
}

function failDetail(result) {
  if (result.status === 'conflict' && Array.isArray(result.conflicted)) {
    return result.conflicted.map((name) => String(name).replace(/[\r\n]+/g, ' ')).join(',');
  }
  if (result.detail == null || result.detail === '') return '';
  return String(result.detail).replace(/[\r\n]+/g, ' ');
}

function noteTaskFail(opts, result) {
  try {
    if (process.env.AUTOPILOT_TASK_FAIL_WRITE === '0') return;
    if (!result || result.status === 'landed') return;
    const task = opts && typeof opts.fleetTask === 'string' ? opts.fleetTask.trim() : '';
    if (!task) return;
    const script = process.env.AUTOPILOT_STAGE_EVENT_JS || path.join(__dirname, 'lib', 'stage-event.js');
    const model = opts.review && typeof opts.review.model === 'string' ? opts.review.model.trim() : '';
    const engine = model && !/[\r\n]/.test(model) ? model : 'none';
    const args = [
      script, 'fail',
      '--task', task,
      '--phase', '合併',
      '--kind', String(result.status),
      '--engine', engine,
      '--event', failEventId(opts.branch),
      mergeFailCounted(result.status) ? '--counted' : '--uncounted',
    ];
    const detail = failDetail(result);
    if (detail) args.push('--detail', detail);
    const child = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!child || child.error || child.status !== 0) {
      const why = (child && child.error && child.error.message) || `exit ${child ? child.status : 'null'}`;
      process.stderr.write(`stage-event: ${String(why).split('\n')[0]}\n`);
    }
  } catch (error) {
    process.stderr.write(`stage-event: ${error && error.message ? error.message : error}\n`);
  }
}

function emit(logPath, git, result, code) {
  const payload = {
    status: result.status,
    sha: Object.prototype.hasOwnProperty.call(result, 'sha') ? result.sha : headSha(git),
    new_red: result.new_red || [],
    checks: result.checks || {},
    log: logPath,
  };
  if (result.conflicted) payload.conflicted = result.conflicted;
  if (Array.isArray(result.base_red) && result.base_red.length > 0) payload.base_red = result.base_red;
  if (result.stderr_tail !== undefined) payload.stderr_tail = result.stderr_tail;
  if (result.detail) payload.detail = result.detail;
  if (result.writeback) payload.writeback = result.writeback;
  if (result.handin) payload.handin = result.handin;
  if (result.task) payload.task = result.task;
  if (result.showcase) payload.showcase = result.showcase;
  process.stdout.write(`${JSON.stringify(payload)}\n`);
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
  const note = result.error ? ` ${result.error.message}` : '';
  fs.appendFileSync(logPath, `$ ${argv.map(String).join(' ')}\n${stdout}${stderr}[rc=${status}${note}]\n`);
  if (result.error) {
    return { outcome: 'fail', detail: `mechanism gate could not run: ${result.error.message}` };
  }
  if (result.signal) {
    return { outcome: 'fail', detail: `mechanism gate timed out or was signalled (${result.signal}); treating as failed` };
  }
  if (status !== 0) {
    return { outcome: 'fail', detail: tail(`${stdout}${stderr}`) || `mechanism gate exited ${status}` };
  }
  return { outcome: 'pass' };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    usage(process.stdout);
    process.exit(0);
  }
  let log;
  try {
    log = openLog();
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      status: 'usage', sha: null, new_red: [], checks: {}, log: null, detail: error.message,
    })}\n`);
    process.exit(2);
  }
  const run = makeRunner(log.logPath);
  const git = (args) => run(['git', ...args]);
  const finish = (result, code) => {
    noteTaskFail(opts, result);
    emit(log.logPath, git, result, code);
  };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      status: 'usage', sha: null, new_red: [], checks: {}, log: log.logPath, detail: error.message,
    })}\n`);
    process.exit(2);
  }
  const target = opts.repo ? path.resolve(opts.repo) : process.cwd();
  if (opts.repo) {
    try {
      process.chdir(target);
    } catch (error) {
      finish({ status: 'repo_not_found', detail: error.message }, 2);
    }
  }
  try {
    const { liveRoots, isLive, hint } = require('./lib/live-checkout.js');
    if (isLive(target, liveRoots({ pluginRoot: null, env: process.env }))) {
      finish({ status: 'live_checkout', detail: hint(target) }, 2);
    }
  } catch (error) {
    if (error && error.constructor && error.constructor.name === 'MemberExit') throw error;
    /* live-checkout guard is best-effort; fall through to normal handling */
  }
  try {
    opts.review = readReview(opts.reviewJson);
    opts.body = readBody(opts.bodyFile);
    opts.known = readKnown(opts.knownRed);
    opts.suiteCmd = opts.suites === 'none' ? null : suitesArgv(opts.baseRef);
    opts.checks = checkCommands(opts.baseRef);
    opts.suitesResult = opts.suitesResult ? readSuitesResult(opts.suitesResult) : null;
  } catch (error) {
    finish({ status: 'usage', detail: error.message }, 2);
  }

  const inside = git(['rev-parse', '--is-inside-work-tree']);
  if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
    finish({ status: 'not_a_repo', detail: tail(inside.stderr || inside.stdout) }, 1);
  }

  // Adopt the sub-executor's tip green (depth0-B): the acceptance commands already ran
  // at the committed tip inside the dispatch rail; the mainline does not re-run them.
  // The result's tip_verify.commit must be the branch tip the merge takes.
  let verifiedTip = null;
  if (opts.resultFile) {
    const tipRef = git(['rev-parse', '--verify', `refs/heads/${branchLabel(opts.branch)}^{commit}`]);
    if (tipRef.status !== 0) {
      finish({ status: 'verify_not_green', detail: `branch ref not found for tip_verify: ${tail(tipRef.stderr || tipRef.stdout)}` }, 1);
    }
    const tipSha = tipRef.stdout.trim();
    const adopted = readResultTip(opts.resultFile);
    if (!adopted.ok) {
      finish({ status: 'verify_not_green', detail: adopted.reason }, 1);
    }
    const resolved = adopted.commit ? git(['rev-parse', '--verify', `${adopted.commit}^{commit}`]) : null;
    if (adopted.commit && (adopted.commit.toLowerCase() !== tipSha.toLowerCase() || resolved.status !== 0 || resolved.stdout.trim().toLowerCase() !== tipSha.toLowerCase())) {
      finish({
        status: 'verify_not_green',
        detail: `tip_verify passed at ${adopted.commit}, not the branch tip ${tipSha} (stale result: the branch moved after the verify)`,
      }, 1);
    }
    verifiedTip = tipSha;
    fs.appendFileSync(log.logPath, `tip_verify adopted from ${opts.resultFile}: ${JSON.stringify(adopted.tip)} tip=${tipSha}\n`);
  }

  const fetched = git(['fetch', opts.remote]);
  if (fetched.status !== 0) finish({ status: 'fetch_failed', detail: tail(fetched.stderr || fetched.stdout) }, 1);

  const porcelain = git(['status', '--porcelain']);
  if (porcelain.status !== 0 || porcelain.stdout.split('\n').some((line) => line.length > 0)) {
    finish({ status: 'dirty_worktree', detail: porcelain.status === 0 ? undefined : tail(porcelain.stderr) }, 1);
  }

  fs.appendFileSync(log.logPath, `review verdict=${opts.review.verdict} model=${opts.review.model ?? ''} runner=${opts.review.runner ?? ''}\n`);
  if (opts.review.verdict !== 'SHIP-AS-IS') finish({ status: 'review_not_ship' }, 1);
  if (typeof opts.review.model !== 'string' || !opts.review.model.trim() || /[\r\n]/.test(opts.review.model)) {
    finish({ status: 'usage', detail: 'SHIP-AS-IS review is missing a one-line model' }, 2);
  }

  const detached = git(['checkout', '--detach', opts.baseRef]);
  if (detached.status !== 0) finish({ status: 'checkout_failed', detail: tail(detached.stderr || detached.stdout) }, 1);

  // Review-receipt head pin (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A, round 2 fail closed):
  // the merge takes the reviewed content, and the branch ref must still carry that
  // content tree. A receipt WITHOUT a usable head_sha (absent, blank, not 40/64
  // lowercase hex — the echo is case-folded here) is refused with review_head_moved
  // BEFORE any merge write: there is no branch-name / verifiedTip fallback, because
  // merging an unreviewed branch name would let review A land at tip B. A receipt
  // head_sha whose content tree differs from the tip means the branch moved after
  // the review (review A, merge B) — same refusal. Chmod-only (100644↔100755) or
  // message-only follow-ups keep the same content tree and are allowed; the merge
  // then takes the tip so those mode bits land. A same-blob symlink swap is a
  // content change and is refused.
  const receiptHeadRaw = typeof opts.review.head_sha === 'string' ? opts.review.head_sha.trim() : '';
  const receiptHead = receiptHeadRaw.toLowerCase();
  if (!/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(receiptHead)) {
    finish({
      status: 'review_head_moved',
      detail: receiptHeadRaw
        ? `review receipt head_sha ${receiptHeadRaw.slice(0, 12)}… is not 40/64 lowercase hex; refusing to merge (no branch-name fallback)`
        : 'review receipt carries no usable head_sha; refusing to merge (no branch-name fallback)',
    }, 1);
  }
  const resolvedReceipt = git(['rev-parse', '--verify', `${receiptHead}^{commit}`]);
  if (resolvedReceipt.status !== 0) {
    finish({ status: 'review_head_moved', detail: `review receipt head_sha ${receiptHead.slice(0, 12)}… does not resolve to a commit in this repo; refusing to merge` }, 1);
  }
  const receiptSha = resolvedReceipt.stdout.trim().toLowerCase();
  const tipNow = git(['rev-parse', '--verify', `refs/heads/${branchLabel(opts.branch)}^{commit}`]);
  if (tipNow.status !== 0) {
    finish({ status: 'review_head_moved', detail: `review receipt pins ${receiptSha.slice(0, 12)}… but branch ref ${opts.branch} no longer exists; refusing to merge` }, 1);
  }
  const tipSha = tipNow.stdout.trim().toLowerCase();
  if (tipSha !== receiptSha && !contentTreesEqual(git, receiptSha, tipSha) && !autoplanOwnedDiffOnly(git, receiptSha, tipSha)) {
    finish({
      status: 'review_head_moved',
      detail: `review receipt head_sha ${receiptSha.slice(0, 12)}… is not the branch tip ${tipSha.slice(0, 12)}… (the branch moved after the review; merging the tip would merge unreviewed commits)`,
    }, 1);
  }
  // The adopted tip green (--result-file) is only usable when it names the same
  // content tree as the receipt: a blob mismatch means the receipt and the verify
  // ran at different heads. Chmod-only drift (100644↔100755) between those shas is allowed.
  if (verifiedTip && verifiedTip.toLowerCase() !== receiptSha && !contentTreesEqual(git, verifiedTip, receiptSha)) {
    finish({
      status: 'review_head_moved',
      detail: `tip_verify adopted at ${verifiedTip.slice(0, 12)}… but the review receipt pins ${receiptSha.slice(0, 12)}…; refusing to merge (the receipt does not name the verified tip)`,
    }, 1);
  }
  const mergeTarget = tipSha;
  if (tipSha === receiptSha) {
    fs.appendFileSync(log.logPath, `review receipt head_sha ${receiptSha} == branch tip; merging the reviewed sha itself\n`);
  } else {
    fs.appendFileSync(log.logPath, `review receipt head_sha ${receiptSha} content-tree matches branch tip ${tipSha}; merging the tip\n`);
  }

  const preMergeHead = headSha(git);
  if (!preMergeHead) finish({ status: 'merge_failed', detail: 'HEAD unknown before the merge' }, 1);
  const merged = git(['merge', '--no-ff', '--no-commit', mergeTarget]);
  const inMerge = merging(git);
  let hippoOnlyConflict = false;
  if (inMerge) {
    const before = conflictPaths(git);
    hippoOnlyConflict = before.length > 0 && before.every((name) => name === HIPPO_CACHE);
    const hippoError = restoreHippo(git);
    if (hippoError) {
      git(['merge', '--abort']);
      finish({ status: 'merge_failed', detail: `hippo cache restore: ${hippoError}` }, 1);
    }
  }
  if (merged.status !== 0) {
    const paths = conflictPaths(git);
    if (paths.length > 0) {
      if (merging(git)) git(['merge', '--abort']);
      finish({ status: 'conflict', conflicted: paths }, 1);
    }
    if (!hippoOnlyConflict) {
      if (merging(git)) git(['merge', '--abort']);
      finish({ status: 'merge_failed', detail: tail(merged.stderr || merged.stdout) }, 1);
    }
  }
  if (!merging(git)) finish({ status: 'merge_failed', detail: tail(merged.stdout || merged.stderr) || 'merge did not start' }, 1);

  const messagePath = path.join(log.dir, 'message.txt');
  const messageText = commitMessage(opts.branch, opts.body, opts.review.model, opts.fleetTask, opts.reviewGeneration, opts.review.runner);
  fs.writeFileSync(messagePath, messageText);
  // The pre-merge-commit hook never fires on the --no-commit + separate commit
  // path, so run its new-mechanism check here, before the commit exists.
  const gateTree = git(['write-tree']);
  if (gateTree.status !== 0) {
    if (merging(git)) git(['merge', '--abort']);
    finish({ status: 'merge_failed', detail: `git write-tree failed before the mechanism gate: ${tail(gateTree.stderr || gateTree.stdout)}` }, 1);
  }
  const gate = mechanismGate(log.logPath, preMergeHead, gateTree.stdout.trim(), messagePath);
  if (gate.outcome === 'fail') {
    if (merging(git)) git(['merge', '--abort']);
    finish({ status: 'mechanism_gate_failed', detail: gate.detail }, 1);
  }
  const mergeMsgPath = git(['rev-parse', '--git-path', 'MERGE_MSG']);
  if (mergeMsgPath.status === 0 && mergeMsgPath.stdout.trim()) {
    fs.writeFileSync(path.resolve(mergeMsgPath.stdout.trim()), messageText);
  }
  const committed = git(['commit', '-F', messagePath, '--cleanup=verbatim']);
  if (committed.status !== 0) finish({ status: 'commit_failed', detail: tail(committed.stderr || committed.stdout) }, 1);
  mergeCommitCreated = true;

  // Preexisting reds absorbed from the --attribute base re-run (see the --suites
  // affected header note). Rides the landed/merged_not_pushed line as base_red.
  let baseRed = [];

  if (opts.suitesResult) {
    // The affected-suites outcome of the reviewed diff, recorded by the sub-executor's
    // rail. Same red rule as the live run: the recorded rc lines decide; a summary that
    // reports failures with no rc line to name them is red (the file is incomplete).
    const failed = failingSuites(opts.suitesResult.text);
    let fresh = failed.filter((name) => !opts.known.has(name));
    const summary = /^summary: (\d+) run, (\d+) failed$/.exec(opts.suitesResult.summary || '');
    if (!summary || Number(summary[1]) !== opts.suitesResult.lines.length || Number(summary[2]) !== failed.length) {
      fresh = ['(incomplete suites-result evidence)'];
    }
    if (fresh.length > 0) finish({ status: 'new_red', new_red: fresh }, 1);
  } else if (opts.resultFile) {
    // The sub-executor's result file carries the tip green (adopted above); when it
    // carries no recorded suites outcome, the affected-suites step is not re-run.
  } else if (opts.suiteCmd) {
    const suites = run(opts.suiteCmd);
    const failed = failingSuites(suites.stdout);
    // Same rule as the absorb rerun: a summary that reports more failures than the rc
    // lines can name is incomplete evidence and blocks the push even with --known-red.
    const summaries = [...String(suites.stdout).matchAll(/^summary: \d+ run, (\d+) failed\b/gm)];
    if (summaries.some((match) => Number(match[1]) > failed.length)) {
      finish({ status: 'new_red', new_red: ['(incomplete suites-result evidence)'] }, 1);
    }
    // The --jobs pool re-runs a non-zero pool entry once alone: its rc line can appear
    // twice, so the candidate set is deduplicated. The summary check above keeps the raw
    // count (the summary's failed count must still be nameable by the rc lines).
    const outcome = classifySuitesRed(suites.status, suites.stdout, failed, opts.known, baseRed);
    const fresh = outcome.fresh;
    baseRed = outcome.baseRed;
    if (fresh.length > 0) finish({ status: 'new_red', new_red: fresh, base_red: baseRed }, 1);
  }

  const firstChecks = checksWithAutofix(opts, git, run, log.logPath);
  const checks = firstChecks.checks;
  opts.lastChecks = checks;
  if (firstChecks.commitError) finish({ status: 'commit_failed', detail: firstChecks.commitError, checks }, 1);
  if (!firstChecks.ok) finish({ status: 'check_failed', checks }, 1);

  if (!opts.push) {
    // No push, so no reap ran: the merge lives only on the local HEAD.
    const writeback = writebackMergeResult(opts, git, {
      repo: git(['rev-parse', '--show-toplevel']).stdout.trim(),
      cleanup: 'partial:not-pushed',
      target: mergeTargetBranch(opts.baseRef, opts.remote),
      notPushed: true,
    });
    noteMerged(git, opts.fleetTask);
    const showcase = runShowcaseAfterMerge(opts, git);
    finish({ status: 'merged_not_pushed', checks, base_red: baseRed, writeback: writeback.writeback, handin: writeback.handin, task: writeback.task, showcase }, 0);
  }

  const again = git(['fetch', opts.remote]);
  if (again.status !== 0) finish({ status: 'fetch_failed', detail: tail(again.stderr || again.stdout), checks }, 1);
  let ancestor = git(['merge-base', '--is-ancestor', opts.baseRef, 'HEAD']);
  if (ancestor.status === 1 && opts.mergeBaseMove) {
    // The base moved after the review (depth0-B). Absorb it instead of stopping:
    // merge the (now-moved) base ref into the local merge, then push the new tip.
    const moved = mergeMovedBase(git, opts, log.logPath);
    if (moved.status === 'conflict') finish({ status: 'conflict', conflicted: moved.conflicted, checks }, 1);
    if (moved.status === 'merge_failed') finish({ status: 'merge_failed', detail: moved.detail, checks }, 1);
    // Recorded evidence (suites-result/result-file) cannot cover a combined tree after
    // the base moved, unless the caller explicitly opted out of suites (--suites none).
    if (!opts.suiteCmd && (opts.suitesResult || opts.resultFile) && opts.suites !== 'none') {
      finish({ status: 'base_moved', detail: 'fresh suite evidence unavailable after absorbing the base', checks }, 1);
    }
    if (opts.suiteCmd) {
      const suites = run(opts.suiteCmd);
      const failed = failingSuites(suites.stdout);
      // Every summary line counts: one that reports more failures than the rc lines can
      // name makes the evidence incomplete, so an allowlisted known-red cannot mask it.
      const summaries = [...String(suites.stdout).matchAll(/^summary: \d+ run, (\d+) failed\b/gm)];
      if (summaries.some((match) => Number(match[1]) > failed.length)) {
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
    repo: git(['rev-parse', '--show-toplevel']).stdout.trim(),
    cleanup,
    target: mergeTargetBranch(opts.baseRef, opts.remote),
    notPushed: false,
  });
  // The [stage:merged] progress line only: no release wait (the [land] line
  // above is the post-merge record).
  noteMerged(git, opts.fleetTask);
  const showcase = runShowcaseAfterMerge(opts, git);
  finish({ status: 'landed', checks, base_red: baseRed, writeback: writeback.writeback, handin: writeback.handin, task: writeback.task, showcase }, 0);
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
    return { status: 'merge_failed', detail: tail(absorbed.stderr || absorbed.stdout) };
  }
  fs.appendFileSync(logPath, `absorbed moved base ${opts.baseRef} into ${head} -> ${headSha(git)}\n`);
  return { status: 'ok' };
}

// Post-merge showcase republish (showcase/ only). Never throws and never
// changes the merge's exit code/status: the result rides the final JSON as
// `showcase`, and with a fleet task a non-skipped result also gets one
// `[showcase]` task comment through land-writeback's writeTaskComment
// (which resolves the fleet binary itself).
function runShowcaseAfterMerge(opts, git) {
  try {
    const top = git(['rev-parse', '--show-toplevel']);
    const repo = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : process.cwd();
    const result = require('./lib/showcase-publish').publishShowcase({ repo, mergeSha: headSha(git) });
    if (result && result.status !== 'skipped'
      && typeof opts.fleetTask === 'string' && /^[0-9A-Z]{26}$/.test(opts.fleetTask.trim())
      && process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT !== '1') {
      try {
        const text = result.status === 'published' && result.url
          ? `[showcase] published: ${result.url}`
          : `[showcase] ${result.status}: ${result.detail || ''}`;
        require('./lib/land-writeback').writeTaskComment(opts.fleetTask.trim(), text);
      } catch { /* a comment problem never fails the land */ }
    }
    return result || { status: 'skipped' };
  } catch (error) {
    return { status: 'failed', detail: error && error.message ? error.message : String(error) };
  }
}

function noteMerged(git, taskId) {
  const sha = headSha(git);
  if (!sha) return;
  try {
    require('./lib/stage-event').emitStage({
      taskId, stage: 'merged', sha, detail: sha, repoRoot: process.cwd(),
    });
  } catch (error) {
    process.stderr.write(`stage-event: ${error.message}\n`);
  }
}

// Writeback lives in lib/land-writeback.js — the single [land] path shared
// with ticket-run.sh's direct merge. This wrapper keeps the old call shape:
// `git` here runs in the current repo, so the merge is resolved as HEAD and
// the repo is the current directory; the shared function reads the merge's
// first two parents (never the current HEAD) for changed files and the
// Fleet-Task trailer. A --not-pushed merge still writes the [land] line but
// never hands kind=close in (lib/land-writeback.js --not-pushed rule).
function writebackMergeResult(opts, git, { repo, cleanup, target, notPushed }) {
  const merge = headSha(git);
  if (!merge) return { writeback: 'failed' };
  return require('./lib/land-writeback').writebackMergeResult(
    {
      repo,
      fleetTask: opts.fleetTask,
      component: opts.component,
      hosts: opts.hosts,
      kind: opts.kind,
      next: opts.next,
      remote: opts.remote,
      notPushed: !!notPushed,
    },
    git,
    { merge, cleanup, target, checks: opts.lastChecks || {} },
  );
}

// completion-repair.js (unit 3, plan 2026-12-19-refill-own-completion.md) reuses the
// conflict-paths shape for its conflict-repair kind: same `git diff --diff-filter=U` +
// `git status --porcelain` merge-state reading. The CLI path (main) is unchanged.
if (require.main === module) main();

module.exports = { conflictPaths, merging, commitMessage, failEventId, tail, headSha, suitesArgv, attributionGroups, writebackMergeResult };
// extractFleetTask moved to lib/land-writeback.js (the single writeback path);
// re-exported here for the one existing consumer that names it.
module.exports.extractFleetTask = (git) => require('./lib/land-writeback').extractFleetTask(git, headSha(git) || 'HEAD');
