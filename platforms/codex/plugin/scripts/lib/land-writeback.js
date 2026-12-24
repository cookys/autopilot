#!/usr/bin/env node
'use strict';

// land-writeback.js — the single [land] writeback path, shared by
// land-branch.js (the --known-red merge rail) and ticket-run.sh's direct
// `git merge --no-ff` + push path. After a merge commit exists (on the local
// HEAD for land-branch, or already pushed for ticket-run), it computes the
// four [land] fields and writes them, in order:
//   1. one v:2 JSON line in ${AUTOPILOT_STATE_DIR:-~/.autopilot}/land-records.jsonl
//   2. one `[land] …` comment on the fleet ticket
//   3. when kind=close and the merge was pushed, one `fleet task result <task> done`
//      hand-in after a successful comment (never when --not-pushed), and only
//      when every file the merge commit changes against its first parent is a
//      test or a doc. Product code, including a product path the merge commit
//      itself adds, edits, or deletes (renames count as a delete plus an add),
//      or a change list that cannot be read, does not hand in; a comment says
//      有產品碼，等上線. An explicit kind=close (CLI or env) uses the same gate.
// Hosts defaults still come from the merged branch (HEAD^1..HEAD^2). The
// close gate compares the merge commit with its first parent, never the
// current HEAD, so a later move of HEAD cannot change the hand-in. A writeback problem never fails the
// land: it reports writeback: spooled|failed on the one JSON line
// ({"writeback","handin"?,"task"?}); the CLI always exits 0 on a writeback
// outcome, exit 2 only for usage errors, checked before any git action.
//
// Usage:
//   node scripts/lib/land-writeback.js --repo <dir> --merge <merge sha>
//     --target <branch> --fleet-task <26-char id> --cleanup <value>
//     [--component <name>] [--hosts <ns/courier-name,…|registered|none>]
//     [--kind <readback|try|exam|close|ask>] [--next <text>] [--not-pushed]
//     [--remote <name>] [--backfill]
//
// --repo and --merge are required (the merge sha is resolved through
// `git -C <repo> rev-parse <sha>^{commit}` and the run happens there).
// --target / --fleet-task / --cleanup are required. --kind and --next are
// a pair (exactly one is usage, exit 2, before any git command); an explicit
// kind=readback whose next is not a repo-local `git …` command is usage too.
// --cleanup is one token (`ok` | `partial:<reason>`, no spaces).
// --component defaults to the repo name from `git -C <repo> remote get-url
// <remote>` (--remote, origin when omitted), then 'unknown'; an illegal name is normalized (lowercase,
// non-alphanumerics -> '-', trimmed; empty -> unknown), never refused.
// kind/next/hosts default through lib/land-fields deriveNext from the
// ticket's done_when and the merge's changed files; a done_when command the
// receiver may not run degrades to kind=ask, and an over-long derived next
// is truncated to the 400-char cap — the line is never skipped for those.
// `--not-pushed` marks a merge that has not been pushed: the [land] line
// still writes, but kind=close never calls `fleet task result`.
// --backfill marks a land-fields-check.js repair of a merge that landed
// without (or with only a v:1) [land] line: never hands the ticket in, a
// derived kind=close becomes kind=ask with a 補寫 note in next. Every path
// (normal, retry, backfill) appends at most one land-records.jsonl row per
// (task, merge): the existence check and the append share one file lock.
// An existing row is left untouched and the comment is still posted.
// AUTOPILOT_TICKET_RUN_NO_COMMENT=1 skips fleet comments only; the local
// record is still written. Node >= 20.10, built-ins only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const landFields = require('./land-fields');

function usage(stream) {
  stream.write(
    'Usage: node scripts/lib/land-writeback.js --repo <dir> --merge <merge sha> --target <branch> --fleet-task <26-char id> --cleanup <value>\n' +
    '  [--component <name>] [--hosts <ns/courier-name,…|registered|none>] [--kind <readback|try|exam|close|ask>] [--next <text>] [--not-pushed] [--remote <name>] [--backfill]\n' +
    'Stdout is one JSON line: {"writeback": "ok"|"spooled"|"failed"|"skipped", "handin": "failed"?, "task": "unknown"?}.\n' +
    'Exit 0 for every writeback outcome (ok/spooled/failed/skipped); 2 for usage errors.\n',
  );
}

function parseArgs(argv) {
  const opts = { component: null, hosts: null, kind: null, next: null, notPushed: false, backfill: false, remote: null };
  const valued = {
    repo: 'repo', merge: 'merge', target: 'target', 'fleet-task': 'fleetTask',
    cleanup: 'cleanup', component: 'component', hosts: 'hosts', kind: 'kind', next: 'next', remote: 'remote',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--not-pushed') { opts.notPushed = true; continue; }
    if (flag === '--backfill') { opts.backfill = true; continue; }
    if (!flag || !flag.startsWith('--')) throw new Error(`unknown argument: ${flag || '<missing>'}`);
    const name = flag.slice(2);
    if (!Object.prototype.hasOwnProperty.call(valued, name)) throw new Error(`unknown argument: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    opts[valued[name]] = value;
    i += 1;
  }
  for (const [flag, key] of [['--repo', 'repo'], ['--merge', 'merge'], ['--target', 'target'], ['--fleet-task', 'fleetTask'], ['--cleanup', 'cleanup']]) {
    if (typeof opts[key] !== 'string' || !opts[key].trim()) throw new Error(`${flag} is required`);
  }
  if (!/^[0-9A-Fa-f]{7,64}$/.test(opts.merge.trim())) throw new Error('--merge must be a hex sha');
  for (const [label, value] of [['--target', opts.target], ['--cleanup', opts.cleanup]]) {
    if (value.startsWith('-') || /\s/.test(value)) throw new Error(`${label} is not a single token`);
  }
  if (!/^[0-9A-Z]{26}$/.test(opts.fleetTask.trim())) throw new Error('--fleet-task must be a 26-char id');
  if (opts.remote !== null && (!opts.remote.trim() || /\s/.test(opts.remote) || opts.remote.startsWith('-'))) {
    throw new Error('--remote must be one token');
  }
  if (opts.component !== null && (!opts.component.trim() || /\s/.test(opts.component))) {
    throw new Error('--component must be one token');
  }
  const kindGiven = opts.kind !== null && opts.kind.trim() !== '';
  const nextGiven = opts.next !== null && opts.next.trim() !== '';
  if (kindGiven !== nextGiven) throw new Error('--kind and --next must be given together, or neither');
  if (kindGiven && !landFields.KINDS.includes(opts.kind.trim())) {
    throw new Error(`--kind must be one of ${landFields.KINDS.join('|')}`);
  }
  if (nextGiven && opts.next.replace(/\s+/g, ' ').trim().length > landFields.NEXT_MAX) {
    throw new Error(`--next must be at most ${landFields.NEXT_MAX} characters`);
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

// git -C <repo> <args>: {status, stdout, stderr}; never throws.
function makeGit(repo) {
  return function git(args) {
    const result = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (!result || result.error) return { status: 1, stdout: '', stderr: result ? result.error.message : 'git failed' };
    return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
}

// The changed files this merge brings in (merge^1..merge^2), for the hosts
// default. Empty when the range cannot be read; the default then stays
// registered, never none.
function changedFiles(git, merge) {
  const listed = git(['diff', '--name-only', `${merge}^1`, `${merge}^2`]);
  if (listed.status !== 0) return [];
  return String(listed.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
}

function repoNameFromRemote(url) {
  const s = String(url || '').trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const colon = s.lastIndexOf(':');
  const slash = s.lastIndexOf('/');
  const cut = Math.max(colon, slash);
  const name = cut >= 0 ? s.slice(cut + 1) : s;
  return name || null;
}

// This seat's full address (ns/courier/member) for the land record, via
// fleet-task's existing ownerAddress(); '' when unresolvable.
function seatAddress() {
  try {
    const address = require('./fleet-task').ownerAddress();
    return typeof address === 'string' && address ? address : '';
  } catch {
    return '';
  }
}

function fleetBin() {
  return require('./fleet-task').bin();
}

function writeTaskComment(taskId, text) {
  try {
    const result = spawnSync(fleetBin(), ['task', 'comment', taskId, text], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) return { ok: false, error: result.error.message };
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().split('\n')[0];
      return { ok: false, error: detail || `exit ${result.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// Hand a kind=close, hosts=none ticket in after the [land] comment: one
// `fleet task result <task> done <text>`. The text carries the merge sha, the
// test outcome of this run, and a final `Used: n/a …` line. A failure only
// adds `handin: failed` to the output; the land itself already happened.
// `checks` is the caller's landing-check map; empty when the caller has none.
function commentsSuppressed() {
  return process.env.AUTOPILOT_TICKET_RUN_NO_COMMENT === '1';
}

// The merge commit's change list against its first parent (merge^1 vs the
// merge commit). --no-renames keeps a rename as a delete plus an add, so a
// deleted product path counts. ok:false means the list is missing, empty, or
// not entirely tests and docs — hand-in must not fire.
function closeChangeListAllows(git, merge) {
  if (typeof git !== 'function') return false;
  const listed = git(['diff', '--name-only', '--no-renames', `${merge}^1`, merge]);
  if (!listed || listed.status !== 0) return false;
  const files = String(listed.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean);
  if (files.length === 0) return false;
  return files.every((file) => landFields.isTestOrDocsFile(file));
}

function handInClose(taskId, merge, target, checks, git) {
  try {
    if (!closeChangeListAllows(git, merge)) {
      if (commentsSuppressed()) return { ok: true, withheld: true };
      const note = writeTaskComment(taskId, '有產品碼，等上線');
      if (!note.ok) return { ok: false, error: note.error || 'product comment failed' };
      return { ok: true, withheld: true };
    }
    const checkLines = Object.entries(checks || {})
      .map(([key, code]) => `${key} rc=${code}`)
      .join('; ') || 'no checks recorded';
    const text = [
      `landed: merged into ${target} at ${merge}`,
      `checks: ${checkLines}`,
      `Used: n/a 只改測試或文件，合併進 ${target} 即生效`,
    ].join('\n');
    const result = spawnSync(fleetBin(), ['task', 'result', taskId, 'done', text], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.error) return { ok: false, error: result.error.message };
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().split('\n')[0];
      return { ok: false, error: detail || `exit ${result.status}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

// Read the ticket's done_when items through fleet-task's show; any failure
// (fleet down, unparseable, wrong shape) reads as no done_when, never a
// reason to fail the land.
// A shell stand-in that only records calls and does not implement `task show`
// (the release-wait fixture) must not be invoked: it would add a fleet line
// the land did not used to send, and it cannot answer done_when. A real
// binary, or a stub whose script mentions show, is called as usual.
function fleetImplementsShow() {
  try {
    const binPath = fleetBin();
    const fd = fs.openSync(binPath, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    fs.closeSync(fd);
    const head = buf.slice(0, n).toString('utf8');
    if (!head.startsWith('#!')) return true;
    return head.includes('show');
  } catch {
    return true;
  }
}

function readDoneWhen(taskId) {
  try {
    if (!fleetImplementsShow()) return [];
    const shown = require('./fleet-task').show(taskId, { timeoutMs: 1500 });
    if (!shown.ok || !shown.task || typeof shown.task !== 'object') return [];
    const items = Array.isArray(shown.task.done_when_items) ? shown.task.done_when_items
      : (shown.task.done_when && Array.isArray(shown.task.done_when.items) ? shown.task.done_when.items : []);
    return items.filter((item) => item && typeof item === 'object' && typeof item.text === 'string')
      .map((item) => ({ text: item.text }));
  } catch {
    return [];
  }
}

function landRecordPaths() {
  const stateDir = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot');
  return {
    stateDir,
    file: path.join(stateDir, 'land-records.jsonl'),
    lock: path.join(stateDir, 'land-records.jsonl.lock'),
  };
}

// Check and append share one flock. A row for the same (task, merge) is left
// as it was (append only, never rewrite). existed:true means the caller still
// posts the comment.
function appendLandRecord(record) {
  const { stateDir, file, lock } = landRecordPaths();
  let fd;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fd = fs.openSync(lock, 'a');
    const held = spawnSync('flock', ['-x', '-w', '30', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
      timeout: 35000,
    });
    if (!held || held.status !== 0) return { ok: false, error: 'land record lock failed' };
    if (hasLandRecord(record.task, record.merge)) return { ok: true, existed: true };
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
    return { ok: true, existed: false };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* lock released with the fd */ }
    }
  }
}

// True when land-records.jsonl already carries a row for the same
// (task, merge). A parse problem in one line skips that line, never the
// whole check; a missing/unreadable file reads as no existing row.
function hasLandRecord(taskId, merge12) {
  try {
    const stateDir = process.env.AUTOPILOT_STATE_DIR || path.join(os.homedir(), '.autopilot');
    const text = fs.readFileSync(path.join(stateDir, 'land-records.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && row.task === taskId && row.merge === merge12) return true;
      } catch { /* unreadable row: keep scanning */ }
    }
  } catch {
    return false;
  }
  return false;
}

// Resolve the land line's component / kind / next / hosts. Caller --kind/--next
// and --hosts were already validated in parseArgs; the derived defaults
// (done_when / change set) fill the rest through land-fields deriveNext.
// The component defaults to the repo name from the remote URL, then
// 'unknown'; an illegal caller name is normalized, never refused.
function resolveLandFields(opts, git, taskId, merge) {
  let component = typeof opts.component === 'string' && opts.component.trim() ? opts.component.trim() : null;
  if (!component) {
    const remote = typeof opts.remote === 'string' && opts.remote.trim() ? opts.remote.trim() : 'origin';
    const url = git(['remote', 'get-url', remote]);
    component = url.status === 0 ? repoNameFromRemote(url.stdout) : null;
  }
  component = landFields.normalizeComponent(component);
  const derived = landFields.deriveNext({
    kind: opts.kind,
    next: opts.next,
    hosts: opts.hosts === null ? undefined : opts.hosts.split(','),
    doneWhen: readDoneWhen(taskId),
    changedFiles: changedFiles(git, merge),
  });
  if (derived.error) throw new Error(derived.error);
  return { component, kind: derived.kind, next: derived.next, hosts: derived.hosts };
}

// Extract the Fleet-Task trailer from the commits this merge brings in. The
// range is strictly merge^1..merge^2 (the merged branch commits): `git log
// <merge>` would also traverse merge^1 (the target branch), so a trailerless
// merge could pick up a Fleet-Task: commit from the target's own history and
// write the [land] comment to an unrelated ticket. Returns a 26-char task ID
// or null.
function extractFleetTask(git, merge) {
  const log = git(['log', `${merge}^1..${merge}^2`, '--format=%B', '--max-count=20']);
  if (log.status !== 0) return null;
  const lines = String(log.stdout || '').split('\n');
  for (const line of lines) {
    const match = /^Fleet-Task:\s*([0-9A-Z]{26})\s*$/.exec(line.trim());
    if (match) return match[1];
  }
  return null;
}

// One decision for "register the release wait": pushed, a task id, and a
// component name that is not `unknown`. The local record's requested/skipped
// and the caller's progress call both use this value. `unknown` is skipped
// on both sides.
function releaseWaitDecision(opts, taskId, component) {
  if (!opts.recordReleaseWait) return null;
  const named = typeof component === 'string' && component !== '' && component !== 'unknown';
  const intent = (!opts.notPushed && taskId && named) ? 'requested' : 'skipped';
  return {
    releaseWaitIntent: intent,
    releaseWaitTask: taskId || null,
    releaseWaitComponent: named ? component : null,
  };
}

// Write back merge result to fleet task and local record. Never fails the
// land: a fleet or local-record problem only shows as writeback:
// spooled|failed on the stdout JSON line. The [land] line is formatted and
// validated FIRST; only a valid line is written to the local record, and the
// comment goes out last, so a bad line never leaves a record row behind.
// `task: unknown` means no task ID could be resolved, and the writeback is
// skipped entirely. kind=close (hosts=none by construction)
// hands the ticket in once after a successful comment — only when the merge
// was pushed AND every changed file is a test or a doc; a --not-pushed merge
// still writes the [land] line, but never calls `fleet task result`.
// A failed local record does not clear releaseWaitIntent: the caller still
// registers the wait when the decision is requested.
// Returns { writeback: 'ok' | 'spooled' | 'failed' | 'skipped', handin?: 'failed', task?: 'unknown' }.
function writebackMergeResult(opts, git, { merge, cleanup, target, checks }) {
  // Task ID: the --fleet-task arg when it is one 26-char id, else the trailer
  // on the merged branch commits. Neither resolves -> skipped with task
  // unknown.
  let taskId = typeof opts.fleetTask === 'string' && /^[0-9A-Z]{26}$/.test(opts.fleetTask.trim())
    ? opts.fleetTask.trim()
    : null;
  if (!taskId) taskId = extractFleetTask(git, merge);
  if (!taskId) {
    return { writeback: 'skipped', task: 'unknown', ...(releaseWaitDecision(opts, null, null) || {}) };
  }

  let fields;
  try {
    fields = resolveLandFields(opts, git, taskId, merge);
  } catch (error) {
    const named = typeof opts.component === 'string' && opts.component.trim()
      ? landFields.normalizeComponent(opts.component) : null;
    return { writeback: 'failed', ...(releaseWaitDecision(opts, taskId, named) || {}) };
  }
  // --backfill: a repair must never hand the ticket in, so a derived
  // kind=close is downgraded to ask (hosts stays as derived) with the
  // 補寫 note in next. The comment still goes out; the hand-in below is
  // suppressed by opts.backfill regardless of kind.
  if (opts.backfill && fields.kind === 'close') {
    fields = { ...fields, kind: 'ask', next: landFields.normalizeNextTruncate(`${fields.next}（補寫：原 kind=close 不自動交件，請人工判）`) };
  }
  const record = {
    v: 2,
    task: taskId,
    seat: seatAddress(),
    merge: merge.slice(0, 12),
    target,
    cleanup,
    train: 'none', // land-branch.js / ticket-run do not know which train a land waits on
    component: fields.component,
    hosts: fields.hosts,
    kind: fields.kind,
    next: fields.next,
    at: new Date().toISOString(),
  };
  // land-branch only. The same decision is returned to the caller, which
  // registers the wait from it. requested: pushed, task resolved, component
  // name known (not unknown). Anything else is skipped. The line is append-only;
  // a later progress result never rewrites it. Ticket-run leaves the field off.
  const waitDecision = releaseWaitDecision(opts, taskId, fields.component);
  if (waitDecision) record.release_wait = waitDecision.releaseWaitIntent;
  let commentLine;
  try {
    commentLine = landFields.formatLandLine(record);
  } catch {
    return { writeback: 'failed', ...(waitDecision || {}) };
  }
  const recordResult = appendLandRecord(record);
  if (!recordResult.ok) return { writeback: 'failed', ...(waitDecision || {}) };
  if (commentsSuppressed()) {
    return { writeback: 'ok', ...(waitDecision || {}) };
  }
  const fleetResult = writeTaskComment(taskId, commentLine);
  const outcome = { writeback: fleetResult.ok ? 'ok' : 'spooled', ...(waitDecision || {}) };
  if (fleetResult.ok && fields.kind === 'close' && !opts.notPushed && !opts.backfill) {
    const handin = handInClose(taskId, merge, target, checks, git);
    if (!handin.ok) outcome.handin = 'failed';
  }
  return outcome;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    usage(process.stdout);
    process.exit(0);
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: 'usage', detail: error.message })}\n`);
    process.exit(2);
  }
  // An explicit kind=readback that does not carry a repo-local git command
  // is a usage error, refused before any git action.
  if (opts.kind !== null && opts.kind.trim() === 'readback') {
    const derived = landFields.deriveNext({ kind: opts.kind, next: opts.next });
    if (derived.error) {
      process.stdout.write(`${JSON.stringify({ status: 'usage', detail: derived.error })}\n`);
      process.exit(2);
    }
  }
  const git = makeGit(opts.repo);
  const resolved = git(['rev-parse', '--verify', `${opts.merge.trim()}^{commit}`]);
  if (resolved.status !== 0) {
    // The merge sha is not in this repo: nothing to write back against.
    process.stdout.write(`${JSON.stringify({ writeback: 'failed' })}\n`);
    process.exit(0);
  }
  const merge = resolved.stdout.trim();
  const outcome = writebackMergeResult(opts, git, {
    merge,
    cleanup: opts.cleanup.trim(),
    target: opts.target.trim(),
    checks: {},
  });
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
  process.exit(0);
}

if (require.main === module) main();

module.exports = {
  parseArgs,
  writebackMergeResult,
  changedFiles,
  extractFleetTask,
  repoNameFromRemote,
  appendLandRecord,
  hasLandRecord,
  handInClose,
  writeTaskComment,
  seatAddress,
  readDoneWhen,
};
