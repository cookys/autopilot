#!/usr/bin/env node
'use strict';
/**
 * ticket-reconcile.js — rule-based reconciliation of a seat's open tickets: classify every
 * unfinished ticket by the FIRST rule it hits (R1..R5), print the table (dry, default), and with
 * --apply make the state changes the rules call for, auditing each one.
 *
 * Usage:
 *   node scripts/ticket-reconcile.js --seat <ns/courier/member 或 courier/member> \
 *     [--repo <path>]... [--live-ref <ref>] [--apply] [--json]
 *
 * Why: seats accumulate stale open tickets — waiting with no named target, "running" with no live
 * dispatch, merged-and-live tickets nobody read back, near-duplicate titles. This script gives the
 * seat (and the PM, via the residual table) one deterministic pass instead of eyeballing the list.
 *
 * Read path: the seat's open tickets via lib/fleet-read.js (`fleet tasks --assignee <seat> --json
 * --envelope`; binary: $FLEET_BIN, else lib/fleet-task.js bin()). Nothing is written to any file
 * except the audit log under --apply. Ticket body text is UNTRUSTED data: R3 never executes
 * commands found in it, it only calls the readback rail.
 *
 * Rules, first match wins (in order):
 *   R1 waiting with no NAMED wait: waiting_on raw empty, or not one of the typed forms
 *      task: | card: | person: | release: | external: | go: | resource:  (a bare seat address is
 *      not typed; `task:<id>@merged` counts). dry lists, apply requeues:
 *        fleet task requeue <id> --reason "[reconcile R1] 無具名等待對象"
 *   R2 running with nothing live: no alive dispatch run for this ticket (dispatch-status.js --list
 *      manifests whose fleet_task matches and are not ended/dead), no unfinished child ticket
 *      (`fleet tasks --all --json` rows whose parent_task_id/parent_id is this id and are not in a
 *      terminal state), no matching `fleet child live --json` child, and no fleet watch bound to it. The watch leg has NO read available (fleet
 *      only offers watch --cancel), so it is recorded as "unknowable" and never alone blocks R2.
 *      Two more liveness legs count as a live dispatch: (a) the per-ticket lane lock
 *      `<lock dir>/autopilot-ticket-<id>.lock` is currently HELD by any process (a non-blocking
 *      `flock -n` probe — exit 1 = held, exit 0 = free; lock dir $AUTOPILOT_TICKET_LOCK_DIR, else
 *      /tmp/autopilot-ticket-locks-<uid>, same resolution dispatch-hetero.sh uses); (b) a
 *      dispatch-ticket result file `<runs dir>/dispatch-ticket-<id>.json` that exists, has NO
 *      terminal field yet and whose mtime is within 2 hours (ticket-run.sh --fleet-task still in
 *      flight; runs dir = the same lib/runtime-paths.js runsDir as the manifests). Both legs are
 *      positive-only: an error or a missing file never blocks R2.
 *      "判不出" (manifest list unreadable, or --all unreadable WITH no run hit) does not classify
 *      as R2: the ticket falls through to R3..R5. apply: same requeue with
 *      "[reconcile R2] 無活的行程".
 *   R3 merged and the merge commit is an ancestor of --live-ref: for each --repo, `git log <repo>
 *      --grep "Fleet-Task: <id>"` finds the merge commit, `git merge-base --is-ancestor <sha>
 *      <live-ref>` decides. A ticket with merge evidence is never classified below R3 (a missing
 *      --live-ref makes the ancestry undecidable -> residual, not "not merged"). dry lists; apply
 *      runs the existing readback rail `bash scripts/dispatch-readback.sh --task <id> --repo-root
 *      <repo>`; all criteria matched (status "verdict", non-empty criteria, every matches:true)
 *      hands the ticket in (`fleet task close <id>`); a readback that cannot run or is not
 *      all_met is residual (R5) with its reason.
 *   R4 title near-duplicate: normalized token Jaccard >= 0.6 against another open ticket -> list
 *      as a merge candidate (both ids), never act.
 *   R5 everything else, plus anything the rules could not decide -> residual table
 *      (id, state, title[:60], why), for the PM.
 *
 * Output (dry): one line per ticket `R<n>\t<id>\t<detail>`, then per-rule counts and the final
 *   `TOTAL=<n> R1=<a> R2=<b> R3=<c> R4=<d> R5=<e>`; a+b+c+d+e must equal n or exit 1.
 * --json prints exactly one object with the same content:
 *   { seat, apply, rows:[{task_id,rule,state,title?,detail?}], summary:{total,R1,R2,R3,R4,R5},
 *     balance_ok, audit? }
 * --apply: every action prints one audit line and appends to
 *   $XDG_RUNTIME_DIR/autopilot/ticket-reconcile.audit.jsonl (no XDG_RUNTIME_DIR: the
 *   lib/runtime-paths.js user runtime base): {at, task, rule, before, after, ok}.
 *
 * Exit: 0 = dry listing, or --apply with every action ok; 1 = rule balance broken (dry), any
 *   apply action failed, or any apply-time audit append failed; 2 = usage; 3 = fleet unreadable.
 * Node >= 20.10, built-ins only.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const fleetRead = require('./lib/fleet-read.js');
const runtimePaths = require('./lib/runtime-paths.js');
// Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR/GIT_WORK_TREE/... (a git hook,
// `!` alias, `rebase --exec`) would redirect the R3 merge-evidence git calls below to the
// caller's repo while the reconcile judges the --repo arguments. Clear the repo-selecting
// GIT_* set before any argument or git call — main program only: a required instance must
// not touch the importer's environment.
// Contract and rationale: lib/git-env-sanitize.js.
if (require.main === module) require('./lib/git-env-sanitize').gitEnvSanitize();

const APPLY_TIMEOUT_MS = 15000;
const GIT_TIMEOUT_MS = 15000;
const ALL_TASKS_TIMEOUT_MS = 20000;
const READBACK_TIMEOUT_MS = 6 * 60 * 1000; // the rail's own default wall cap is 5m
const READBACK_SCRIPT = path.join(__dirname, 'dispatch-readback.sh');

// Terminal states a ticket is not "open" in (fleet vocabulary: done/cancelled/failed are terminal,
// result_reported means the work is handed in awaiting the requester's accept — never R1/R2, but
// still reconcilable: an un-read-back merged ticket is exactly what R3 is for).
const TERMINAL_STATES = new Set(['done', 'cancelled', 'failed']);
const HANDOFF_STATES = new Set([...TERMINAL_STATES, 'result_reported']);
// A waiting_on counts as NAMED only in these typed forms (R1).
const TYPED_WAIT_RE = /^(task|card|person|release|external|go|resource):/;

function fail(msg, code) {
  process.stderr.write(`${msg}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const opts = { seat: null, repos: [], liveRef: null, apply: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--seat') {
      opts.seat = argv[++i] || null;
    } else if (arg === '--repo') {
      const repo = argv[++i] || null;
      if (repo) opts.repos.push(repo);
    } else if (arg === '--live-ref') {
      opts.liveRef = argv[++i] || null;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      fail(`unknown argument: ${arg}`, 2);
    }
  }
  if (!opts.seat) fail('--seat is required', 2);
  if (!/^(?:[^/]+\/){1,2}[^/]+$/.test(opts.seat)) fail('--seat must be courier/member or ns/courier/member', 2);
  return opts;
}

// ---- ticket field readers ---------------------------------------------------------------

function waitingRaw(task) {
  const w = task.waiting_on;
  if (w && typeof w === 'object') return String(w.raw == null ? '' : w.raw).trim();
  if (typeof w === 'string') return w.trim();
  return '';
}

function taskTitle(task) {
  return String(task.title == null ? '' : task.title);
}

// The reconcile listing: everything the seat still owes — open tickets plus handed-in ones
// (result_reported), because an un-read-back merged ticket is exactly what R3 is for. R1/R2 only
// ever fire on waiting/running (the classify branches test the state directly).
function openTasks(tasks) {
  return tasks.filter((t) => t && typeof t === 'object'
    && t.task_id != null && String(t.task_id) !== ''
    && !TERMINAL_STATES.has(String(t.state == null ? '' : t.state)));
}

// ---- R2 liveness: dispatch runs, child tickets, watches ----------------------------------

// Manifest rows for this ticket: the dispatch rails write one `<run-id>.manifest.json` per run
// under the runs dir (lib/runtime-paths.js runsDir — $AUTOPILOT_DISPATCH_RUNS_DIR wins), and each
// carries the ticket id in its `fleet_task` field (dispatch_attr_fields). This reads that same
// directory directly (the same resolution dispatch-status.js --list uses) instead of spawning it:
// --list runs the BL-0336 private-dir ensure, which refuses a runs dir under a foreign-owned
// ancestor (e.g. /fast), and a refusal here would read as "判不出" for every ticket on such a
// host. Unreadable directory -> null ("判不出"), never an empty list; a directory that does not
// exist means no dispatches ever ran here: an empty list.
function dispatchRunsFor(env, taskId) {
  let dir;
  try {
    dir = runtimePaths.runsDir(env);
  } catch {
    return []; // an unresolvable runs dir cannot hold manifests: no run can be this ticket's
  }
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.manifest.json'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    return null;
  }
  const out = [];
  for (const f of entries) {
    let man;
    try {
      man = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue; // unreadable manifest: that run cannot vouch for this ticket
    }
    if (man && String(man.fleet_task == null ? '' : man.fleet_task) === String(taskId)) {
      out.push({ pid: man.pid, scope_unit: man.scope_unit, ended_at: man.ended_at });
    }
  }
  return out;
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'n/a';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    if (err && err.code === 'EPERM') return 'alive';
    return 'dead';
  }
}

function probeScope(unit) {
  if (!unit) return 'n/a';
  const r = spawnSync('systemctl', ['--user', 'is-active', String(unit)], { stdio: 'ignore', timeout: 5000 });
  if (r.error || typeof r.status !== 'number') return 'n/a';
  return r.status === 0 ? 'active' : 'inactive';
}

// ---- R2 liveness: the two positive legs beyond the manifest --------------------------------

// A result file that vouches for liveness when it exists, is fresh, and carries NO own
// `terminal` property: ticket-run.sh writes <runs dir>/dispatch-ticket-<id>.json via --out and
// every write_state flush writes the `terminal` field (the first flush already "running"), so a
// doc WITHOUT the property is the pre-flush window OR a non-ticket-run writer — either way an
// unfinished run. A doc WITH the property (even null/""/42) is past that window, and a JSON
// primitive or array is not a result document at all: neither vouches. The 2h mtime bound keeps
// a long-stale file (a run that died before its first flush) from vouching forever. Positive-
// only: an error or a missing file is false, never a blocker.
const RESULT_FRESH_MS = 2 * 60 * 60 * 1000;

function freshResultFile(env, taskId) {
  let dir;
  try {
    dir = runtimePaths.runsDir(env);
  } catch {
    return false;
  }
  try {
    const p = path.join(dir, `dispatch-ticket-${taskId}.json`);
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (Date.now() - st.mtimeMs > RESULT_FRESH_MS) return false;
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    return doc !== null && typeof doc === 'object' && !Array.isArray(doc) && !Object.prototype.hasOwnProperty.call(doc, 'terminal');
  } catch {
    return false;
  }
}

// Is the per-ticket lane lock <lock dir>/autopilot-ticket-<id>.lock currently HELD by any
// process? The dir is the same one dispatch-hetero.sh locks in ($AUTOPILOT_TICKET_LOCK_DIR for
// tests, else /tmp/autopilot-ticket-locks-<uid>, derived from the uid alone). The verdict is read
// off an INHERITED descriptor: open the EXISTING file read-only WITHOUT O_CREAT (a missing lock
// file means nothing holds it — and a dry reconcile must never create one; util-linux
// `flock -n <path> -c true` would create the file as a side effect), hand that fd to a
// non-blocking util-linux flock via stdio slot 3 (`flock -n 3`: exit 0 = acquired = free, exit 1
// = conflict = held), then close the fd in a finally block. O_NONBLOCK keeps the open itself from
// blocking when the path is a FIFO with no writer (a blocking open would hang past the 5 s flock
// timeout); the descriptor must be REGULAR (fstatSync), anything else = not held. Anything else
// (no flock binary, an unusable path, no existing file) = false — a probe that cannot answer
// must never block R2.
function ticketLockHeld(env, taskId) {
  const dir = env.AUTOPILOT_TICKET_LOCK_DIR || `/tmp/autopilot-ticket-locks-${typeof process.getuid === 'function' ? process.getuid() : 0}`;
  const lockPath = path.join(dir, `autopilot-ticket-${taskId}.lock`);
  let fd;
  try {
    // no O_CREAT: ENOENT = not held, never a new file; O_NONBLOCK: never block on a writerless FIFO
    fd = fs.openSync(lockPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false; // FIFO/device/socket: not a lane lock, never blocks
    const r = spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
    if (r.error || typeof r.status !== 'number') return false;
    return r.status === 1;
  } finally {
    try { fs.closeSync(fd); } catch { /* already gone */ }
  }
}

// Is a manifest row's run dead, live, or unknowable? `--list` rows carry no liveness verdict, so
// this re-probes the two signals the row does carry (pid, scope_unit) with the same semantics
// dispatch-status.js gives them: a positive signal is live; pid dead AND the scope probe not
// positive (inactive, or the probe itself unavailable — null scope_unit or no systemctl) is dead;
// no pid and no scope at all is "unknowable" — never read as dead, because a dead read is what
// requeues a possibly-live run.
// (The worktree-lock leg of dispatch-status needs lock_path, which --list rows do not carry.)
function runVerdict(row) {
  if (!row) return 'unknowable';
  if (row.ended_at) return 'dead';
  const pid = probePid(row.pid);
  if (pid === 'alive') return 'live';
  const scope = probeScope(row.scope_unit);
  if (scope === 'active') return 'live';
  if (pid === 'dead' && (scope === 'inactive' || scope === 'n/a')) return 'dead';
  return 'unknowable';
}

// Parse a fleet --json payload that may be a bare JSON array (`[]`, `[{...}]`), a
// warning-decorated array, or an object (`{tasks:[...]}` / envelope): fleetRead.sliceJson only
// slices `{...}`, so a payload that starts as an array/object is parsed directly first; a
// warning-decorated bare ARRAY is sliced as the outermost `[`..`]` span before the slicer
// fallback, and the slicer is the last resort for everything else.
function parseTasksDoc(stdout) {
  const trimmed = String(stdout == null ? '' : stdout).trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const direct = JSON.parse(trimmed);
      if (direct && typeof direct === 'object') return direct;
    } catch { /* fall through to the array slice, then the slicer */ }
  }
  // Warning-decorated bare array: `warning: ...\n[...]\n`. fleetRead.sliceJson slices only
  // `{...}` — it would return null (no `{`) or the first element unwrapped (no `.tasks`), which
  // childTickets reads as 判不出. Slice the outermost `[`..`]` span when `[` precedes `{` (or no
  // `{` exists) and try that first.
  const lb = trimmed.indexOf('[');
  const brace = trimmed.indexOf('{');
  if (lb >= 0 && (brace < 0 || lb < brace)) {
    const rb = trimmed.lastIndexOf(']');
    if (rb > lb) {
      try {
        const sliced = JSON.parse(trimmed.slice(lb, rb + 1));
        if (Array.isArray(sliced)) return sliced;
      } catch { /* fall through to the slicer */ }
    }
  }
  return fleetRead.sliceJson(stdout);
}

// Children: `fleet tasks --all --json` rows whose parent is this ticket and are not terminal.
// null when the read fails ("判不出").
function childTickets(fleetBin, env, taskId) {
  const r = spawnSync(fleetBin, ['tasks', '--all', '--json'], {
    encoding: 'utf8', env, timeout: ALL_TASKS_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  let doc;
  try {
    doc = parseTasksDoc(r.stdout);
  } catch {
    return null;
  }
  const rows = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.tasks) ? doc.tasks : null);
  if (!rows) return null;
  return rows.filter((t) => t && typeof t === 'object'
    && (String(t.parent_task_id == null ? '' : t.parent_task_id) === String(taskId)
      || String(t.parent_id == null ? '' : t.parent_id) === String(taskId))
    && !HANDOFF_STATES.has(String(t.state == null ? '' : t.state)));
}

// A fleet watch bound to this ticket. fleet offers no listing verb (only watch --cancel), so this
// leg is permanently "unknowable": it is recorded, and it never alone keeps a running ticket out
// of R2. Kept as a function so a future read (a watch registry file) plugs in here.
function watchBinding(_env, _taskId) {
  return { state: 'unknowable' };
}

// Children of one ticket from the local `fleet child live` payload. Returns:
//   - null when the whole read failed (unreadable, 判不出);
//   - {children, partial:true} when SOME seats were malformed — evidence kept, but the
//     absence of a match on this ticket is NOT definitive (astra child-partial-absence);
//   - a bare array when every seat was readable — absence of a match is definitive.
// `childTickets` (fleet tasks) is the separate per-ticket read; null there stays unreadable.
function liveChildren(fleetBin, env) {
  const r = spawnSync(env.TICKET_RECONCILE_CHILD_BIN || fleetBin, ['child', 'live', '--json'], {
    encoding: 'utf8', env, timeout: ALL_TASKS_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  const doc = parseTasksDoc(r.stdout);
  if (!doc || !Array.isArray(doc.seats)) return null;
  // astra child-positive-evidence-loss: skip seats without a valid children array instead of
  // dropping the entire response — one malformed seat must not lose evidence from others.
  // But a seats list where NO seat carries a children array is unreadable, not empty: the
  // all-or-nothing null (unknowable) is kept, so a running ticket is never judged R2 ("no
  // children") on a response that could not be read at all.
  const valid = doc.seats.filter((seat) => seat && Array.isArray(seat.children));
  if (valid.length === 0 && doc.seats.length > 0) return null;
  // astra child-partial-absence: when ANY seat was unreadable, the response is only PARTIAL —
  // the flatMap alone would turn "this ticket has no children" from unknowable into a
  // definitive absence. Return the evidence-bearing payload {children, partial:true} so the
  // unmatched ticket can still report 判不出; the flatMap-only shape (a bare array) means the
  // response was fully readable.
  if (valid.length < doc.seats.length) {
    return { children: valid.flatMap((seat) => seat.children), partial: true };
  }
  return valid.flatMap((seat) => seat.children);
}

// ---- R3: merge evidence and live ancestry -------------------------------------------------

// The merge commit(s) carrying `Fleet-Task: <id>` in any --repo (first repo wins), via the exact
// trailer line rule (a --grep hit alone is not evidence; see check-fleet-task-merged.js). Only
// merge commits count: a plain feature commit that carries the trailer but was never merged must
// not read as R3 evidence. The walk starts at --live-ref when it resolves to a commit (a merge
// reachable only from the live ref — origin/develop ahead of or diverged from local HEAD — must
// still be found); when that walk finds nothing, it falls back to --all, so a merge that is not
// yet an ancestor of --live-ref is still discovered and lands in the non-ancestor residual branch
// instead of being missed; without a usable live-ref the walk is --all from the start, so a
// merged-but-not-live commit still lands in R5. `git log <ref>` needs the ref to resolve locally
// (no fetch here).
function findMerge(repo, taskId, liveRef) {
  let refs = ['--all'];
  if (liveRef) {
    const probe = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${liveRef}^{commit}`],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    if (!probe.error && probe.status === 0) refs = [liveRef];
  }
  const grep = (walk) => {
    const result = spawnSync(
      'git', ['-C', repo, 'log', ...walk, '--merges', '--format=%H%x00%B%x00', '--grep', `Fleet-Task: ${taskId}`, '-n', '50'],
      { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (result.error || result.status !== 0) return null;
    const chunks = String(result.stdout).split('\0');
    for (let i = 0; i + 1 < chunks.length; i += 2) {
      const sha = chunks[i].trim();
      const body = chunks[i + 1] || '';
      if (!sha) continue;
      if (body.split('\n').some((l) => l.trim() === `Fleet-Task: ${taskId}`)) return { sha, repo };
    }
    return undefined; // walk ran clean, no match
  };
  const first = grep(refs);
  if (first) return first;
  // The live-ref walk ran clean but found nothing (or failed): the merge may live on another
  // branch that is not yet an ancestor of --live-ref. Fall back to --all so it is still found
  // (-> the non-ancestor R5 detail, never a silent R4 / 無規則命中).
  if (refs[0] !== '--all') {
    const second = grep(['--all']);
    if (second) return second;
  }
  return null;
}

function isAncestor(repo, liveRef, sha) {
  const r = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, liveRef], { stdio: 'ignore', timeout: GIT_TIMEOUT_MS });
  return r.status === 0;
}

// The readback rail's all_met verdict: status "verdict", criteria non-empty, every matches:true.
function readbackAllMet(stdout) {
  let doc;
  try {
    doc = JSON.parse(String(stdout));
  } catch {
    return false;
  }
  if (!doc || doc.status !== 'verdict') return false;
  const criteria = Array.isArray(doc.criteria) ? doc.criteria : [];
  return criteria.length > 0 && criteria.every((c) => c && c.matches === true);
}

// ---- R4: title similarity ---------------------------------------------------------------

function normTokens(title) {
  return new Set(String(title).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const R4_THRESHOLD = 0.6;

// ---- audit ------------------------------------------------------------------------------

function auditFilePath(env) {
  const xdg = env.XDG_RUNTIME_DIR;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'autopilot', 'ticket-reconcile.audit.jsonl');
  return path.join(runtimePaths.userRuntimeBase(env), 'ticket-reconcile.audit.jsonl');
}

function appendAudit(env, entry) {
  const file = auditFilePath(env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
    return true;
  } catch {
    return false;
  }
}

// ---- apply ------------------------------------------------------------------------------

function requeue(fleetBin, taskId, reason) {
  const r = spawnSync(fleetBin, ['task', 'requeue', taskId, '--reason', reason], {
    encoding: 'utf8', timeout: APPLY_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!r.error && r.status === 0) return { ok: true };
  const detail = r.error ? r.error.message
    : String(r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || `exit ${r.status}`;
  return { ok: false, error: detail };
}

function handIn(fleetBin, taskId) {
  const r = spawnSync(fleetBin, ['task', 'close', taskId], {
    encoding: 'utf8', timeout: APPLY_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (!r.error && r.status === 0) return { ok: true };
  const detail = r.error ? r.error.message
    : String(r.stderr || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || `exit ${r.status}`;
  return { ok: false, error: detail };
}

function runReadback(taskId, repoRoot) {
  const r = spawnSync('bash', [READBACK_SCRIPT, '--task', taskId, '--repo-root', repoRoot], {
    encoding: 'utf8', timeout: READBACK_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status !== 0) return { ok: false, error: `readback exit ${r.status}` };
  // Exit 0 with a verdict that is not all_met is a RULING (criteria unmet), not an execution
  // failure: carry a distinct error token so applyPass reports it as such instead of
  // "讀回跑不出來（undefined）".
  return readbackAllMet(r.stdout) ? { ok: true } : { ok: false, error: 'not_all_met' };
}

// ---- classification ---------------------------------------------------------------------

function classify(openList, opts, ctx) {
  const rows = [];
  const childrenRaw = openList.some((task) => task.state === 'running') ? liveChildren(ctx.fleetBin, ctx.env) : null;
  // astra child-partial-absence: liveChildren may return {children, partial:true} when SOME
  // seats were unreadable. Positive evidence is kept, but an unmatched ticket under a partial
  // read is 判不出, never a definitive "no children" (R2).
  const childrenPartial = !!(childrenRaw && !Array.isArray(childrenRaw) && childrenRaw.partial);
  const children = Array.isArray(childrenRaw) ? childrenRaw : (childrenRaw ? childrenRaw.children : null);
  const tokens = openList.map((t) => ({ task: t, tokens: normTokens(taskTitle(t)) }));
  for (const task of openList) {
    const taskId = String(task.task_id);
    const state = String(task.state == null ? '' : task.state);
    const title = taskTitle(task);
    const row = { task_id: taskId, state, title: title.slice(0, 60) };
    const raw = waitingRaw(task);

    // Typed waits have an explicit disposition and must not become duplicate candidates.
    if (state === 'waiting' && (/^release:.+/.test(raw) ||
        /^task:.+/.test(raw) || (/^person:.+/.test(raw) && ![opts.seat, opts.seat.split('/').slice(-2).join('/')].includes(raw.slice(7))))) {
      row.rule = 'R5';
      row.subcategory = raw.startsWith('release:') ? 'wait_release' : 'wait_peer';
      row.detail = raw;
      rows.push(row);
      continue;
    }
    if (state === 'result_reported') {
      let items = task.done_when_items;
      if (!Array.isArray(items)) {
        const shown = fleetRead.readTask(ctx.fleetBin, taskId);
        if (shown.ok) items = shown.task.done_when_items;
      }
      if (Array.isArray(items)) {
        const missing = items.filter((item) => item && ![item.evidence, item.ref]
          .some((ref) => typeof ref === 'string' && ref.trim()));
        if (missing.length) {
          row.rule = 'R5';
          row.subcategory = 'no_evidence';
          row.missing = missing.map((item) => String(item.text || item.id || item));
          row.detail = `缺少 ref：${row.missing.join('；')}`;
          rows.push(row);
          continue;
        }
      }
    }

    // R1: waiting with no named (typed) wait target.
    if (state === 'waiting' && !TYPED_WAIT_RE.test(raw)) {
      row.rule = 'R1';
      row.detail = raw === '' ? 'waiting_on 空' : `waiting_on 非 typed: ${raw.slice(0, 40)}`;
      rows.push(row);
      continue;
    }

    // R2: running with nothing live. Undecidable legs fall through (never R2 on a guess).
    if (state === 'running') {
      const runs = dispatchRunsFor(ctx.env, taskId); // null = unreadable
      const kids = childTickets(ctx.fleetBin, ctx.env, taskId); // null = unreadable
      const watch = watchBinding(ctx.env, taskId);
      const verdicts = Array.isArray(runs) ? runs.map((m) => runVerdict(m)) : [];
      const hasRun = verdicts.includes('live');
      const anyUndecided = verdicts.includes('unknowable');
      const hasKid = Array.isArray(kids) && kids.length > 0;
      const hasChild = children && children.some((child) => child && String(child.task_id ?? child.task ?? '') === taskId);
      // Two positive-only liveness legs beyond the manifest: the lane lock held by a running
      // dispatcher (lane.sh / dispatch-hetero child) and a fresh dispatch-ticket result file
      // with no terminal field (ticket-run.sh --fleet-task still in flight). Either keeps the
      // ticket out of R2; both are false on any error, never 判不出.
      const lockHeld = ticketLockHeld(ctx.env, taskId);
      const resultLive = freshResultFile(ctx.env, taskId);
      if (hasRun || hasKid || hasChild || lockHeld || resultLive) {
        row.rule = 'R5';
        row.subcategory = 'in_progress';
        row.detail = hasRun ? 'running：有活的派工行程'
          : lockHeld ? 'running：單據鎖被持有（派工行程在跑）'
            : resultLive ? 'running：dispatch-ticket 結果檔無 terminal 且新（派工行程在跑）'
              : hasKid ? 'running：有未結子單' : 'running：有活的本機 child';
        rows.push(row);
        continue;
      }
      // 判不出: the manifest directory could not be read, a matched run's liveness cannot be
      // probed, the child read failed, or the local-child response was only partially
      // readable (astra child-partial-absence). None of these is R2.
      if (runs === null || anyUndecided || kids === null || childrenPartial) {
        row.rule = 'R5';
        row.detail = runs === null
          ? 'running：派工 manifest 目錄讀不出來，判不了有無活行程'
          : anyUndecided
            ? 'running：有行程的活性探測不出結果，判不了'
            : kids === null
              ? 'running：fleet tasks --all 讀不出來，判不了有無子單'
              : 'running：本機 child 清單讀不完整，判不了有無子單';
        rows.push(row);
        continue;
      }
      row.rule = 'R2';
      row.detail = `無活的行程（watch: ${watch.state}，child: ${children === null ? 'unknowable' : 'none'}）`;
      rows.push(row);
      continue;
    }

    // R3: merged and the merge commit is an ancestor of --live-ref. A ticket with merge evidence
    // is decided HERE or is residual — never falls through to R4 on missing live-ref/ancestry.
    let merge = null;
    for (const repo of opts.repos) {
      merge = findMerge(repo, taskId, opts.liveRef);
      if (merge) break;
    }
    if (merge) {
      if (!opts.liveRef) {
        row.rule = 'R5';
        row.detail = '已合併但未給 --live-ref，無法判斷是否已上線';
        rows.push(row);
        continue;
      }
      if (!isAncestor(merge.repo, opts.liveRef, merge.sha)) {
        row.rule = 'R5';
        row.detail = `已合併但合并提交不是 ${opts.liveRef} 的祖先`;
        if (isAncestor(merge.repo, 'origin/develop', merge.sha) || isAncestor(merge.repo, 'develop', merge.sha)) {
          row.subcategory = 'wait_release';
          row.release = `release:${path.basename(path.resolve(merge.repo))}@${merge.sha}`;
        }
        rows.push(row);
        continue;
      }
      row.rule = 'R3';
      row.detail = `已合併且為 ${opts.liveRef} 祖先（merge ${merge.sha.slice(0, 12)}）`;
      row.merge_repo = merge.repo;
      row.merge_sha = merge.sha;
      rows.push(row);
      continue;
    }

    // R4: title near-duplicate of another open ticket (list only, never act).
    const mine = tokens.find((o) => o.task.task_id === task.task_id).tokens;
    const dup = tokens.find((o) => o.task.task_id !== task.task_id && jaccard(o.tokens, mine) >= R4_THRESHOLD);
    if (dup) {
      row.rule = 'R4';
      row.detail = `標題重疊（Jaccard>=${R4_THRESHOLD}）：${dup.task.task_id}`;
      rows.push(row);
      continue;
    }

    row.rule = 'R5';
    row.detail = state === 'waiting' ? 'waiting：具名等待對象仍在' : '無規則命中';
    if (['open', 'task_accepted', 'queued'].includes(state)) row.subcategory = 'backlog';
    else if (state === 'waiting') row.subcategory = 'wait_peer';
    rows.push(row);
  }
  for (const row of rows) if (row.rule === 'R5' && !row.subcategory) row.subcategory = 'other';
  return rows;
}

// ---- apply pass -------------------------------------------------------------------------

function applyPass(fleetBin, rows, opts, env) {
  const audits = [];
  for (const row of rows) {
    if (row.rule === 'R5' && (row.subcategory === 'no_evidence' || row.release)) {
      const calls = row.subcategory === 'no_evidence'
        ? [['task', 'comment', row.task_id, `[reconcile] 缺少 ref：${row.missing.join('；')}`],
          ['task', 'requeue', row.task_id, '--reason', '[reconcile] 驗收證據不足']]
        : [['task', 'progress', row.task_id, 'waiting', '--waiting-on', row.release, '[reconcile] 等待上線']];
      for (const args of calls) {
        const result = spawnSync(fleetBin, args, { encoding: 'utf8', timeout: APPLY_TIMEOUT_MS });
        const ok = !result.error && result.status === 0;
        const entry = { at: new Date().toISOString(), task: row.task_id, rule: 'R5', action: args[1], before: row.state, after: ok ? (args[1] === 'requeue' ? 'queued' : args[1] === 'progress' ? 'waiting' : row.state) : 'unknown', ok };
        if (!ok) entry.error = result.error ? result.error.message : String(result.stderr || `exit ${result.status}`).trim();
        audits.push(entry);
        row.applied = ok;
        if (!ok) { row.apply_error = entry.error; break; }
      }
    } else if (row.rule === 'R1' || row.rule === 'R2') {
      const reason = row.rule === 'R1' ? '[reconcile R1] 無具名等待對象' : '[reconcile R2] 無活的行程';
      const after = 'queued';
      const result = requeue(fleetBin, row.task_id, reason);
      const entry = { at: new Date().toISOString(), task: row.task_id, rule: row.rule, before: row.state, after: result.ok ? after : 'unknown', ok: result.ok };
      if (!result.ok) entry.error = result.error;
      audits.push(entry);
      row.applied = result.ok;
      if (!result.ok) row.apply_error = result.error;
    } else if (row.rule === 'R3') {
      // Readback first; hand in only on all_met. Anything else is residual.
      const repoRoot = row.merge_repo || opts.repos[0] || process.cwd();
      const rb = runReadback(row.task_id, repoRoot);
      if (!rb.ok) {
        row.rule = 'R5';
        row.subcategory = 'other';
        row.detail = rb.error === 'not_all_met'
          ? '讀回未全數符合（not_all_met），歸殘餘'
          : `讀回跑不出來（${rb.error}），歸殘餘`;
        continue;
      }
      const result = handIn(fleetBin, row.task_id);
      const entry = { at: new Date().toISOString(), task: row.task_id, rule: 'R3', before: row.state, after: 'result_reported', ok: result.ok };
      if (!result.ok) entry.error = result.error;
      audits.push(entry);
      row.applied = result.ok;
      if (!result.ok) row.apply_error = result.error;
    }
  }
  return audits;
}

// ---- output -----------------------------------------------------------------------------

function printText(rows, summary, balanceOk) {
  const lines = [];
  for (const row of rows) {
    const parts = [row.rule, row.task_id, row.state, row.detail || ''];
    if (row.applied !== undefined) parts.push(row.applied ? 'applied' : `apply_failed:${row.apply_error || ''}`);
    lines.push(parts.join('\t'));
  }
  lines.push(`backlog_ids=${JSON.stringify(rows.filter(row => row.subcategory === 'backlog').map(row => row.task_id))}`);
  lines.push(`other_ratio=${summary.total ? (100 * summary.R5_sub.other / summary.total).toFixed(2) : '0.00'}%`);
  lines.push(`R5_sub backlog=${summary.R5_sub.backlog} in_progress=${summary.R5_sub.in_progress} wait_peer=${summary.R5_sub.wait_peer} wait_release=${summary.R5_sub.wait_release} no_evidence=${summary.R5_sub.no_evidence} other=${summary.R5_sub.other}`);
  lines.push(`TOTAL=${summary.total} R1=${summary.R1} R2=${summary.R2} R3=${summary.R3} R4=${summary.R4} R5=${summary.R5}`);
  if (!balanceOk) lines.push('BALANCE_ERROR: a+b+c+d+e != TOTAL');
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = process.env;
  const fleetBin = fleetRead.fleetBin(env);
  const read = fleetRead.readTasks(fleetBin, opts.seat);
  if (!read.ok) fail(read.error, read.code);
  const openList = openTasks(read.tasks);
  const ctx = { fleetBin, env };
  let rows = classify(openList, opts, ctx);

  let audits = [];
  if (opts.apply) {
    audits = applyPass(fleetBin, rows, opts, env);
  }

  const summary = { total: rows.length, R1: 0, R2: 0, R3: 0, R4: 0, R5: 0, R5_sub: { wait_peer: 0, wait_release: 0, no_evidence: 0, backlog: 0, in_progress: 0, other: 0 } };
  for (const row of rows) {
    summary[row.rule] += 1;
    if (row.rule === 'R5') summary.R5_sub[row.subcategory || 'other'] += 1;
  }
  const sum5 = summary.R1 + summary.R2 + summary.R3 + summary.R4 + summary.R5;
  const balanceOk = sum5 === summary.total && Object.values(summary.R5_sub).reduce((a, b) => a + b, 0) === summary.R5;

  if (opts.apply) {
    let auditOk = true;
    for (const entry of audits) {
      if (!appendAudit(env, entry)) auditOk = false;
      if (!opts.json) process.stdout.write(`audit ${JSON.stringify(entry)}\n`);
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ seat: opts.seat, apply: true, rows, summary, balance_ok: balanceOk, audit_file: auditFilePath(env), audit_ok: auditOk })}\n`);
    } else {
      printText(rows, summary, balanceOk);
    }
    const anyFailed = rows.some((r) => r.applied === false);
    process.exit(!balanceOk || anyFailed || !auditOk ? 1 : 0);
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ seat: opts.seat, apply: false, rows, summary, balance_ok: balanceOk })}\n`);
  } else {
    printText(rows, summary, balanceOk);
  }
  process.exit(balanceOk ? 0 : 1);
}

main();
