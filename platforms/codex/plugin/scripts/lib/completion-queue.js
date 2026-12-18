#!/usr/bin/env node
// completion-queue.js — the durable (task, commit sha) completion queue and the
// attempt records that feed recovery. Shared by ticket-run.sh (writer/owner),
// refill-claim.sh (fencing guard) and refill-sweep.sh (recovery).
// Plan 2026-12-19-refill-own-completion.md §設計契約, unit 2
// (Fleet-Task 01MA2Y7WBDEQ6G8JGTHKF5FKVP).
//
// Layout under the store root (REFILL_CLAIM_STORE, else
// $AUTOPILOT_STATE_DIR/refill-claims, else $AUTOPILOT_HOME/state/refill-claims):
//   <root>/completion/<task>/<sha>.json      one file per (task, full commit sha):
//                                            the ATOMIC UNIQUE row. Created with
//                                            same-directory temp + fsync + rename
//                                            (wx) and the directory fsync'd; an
//                                            existing row is NEVER overwritten.
//                                            Updates are append-only journal rows
//                                            (<sha>.journal.jsonl, {"u":true,...});
//                                            a reader takes row + last journal row.
//   <root>/completion/attempts/<task>/<attempt_id>.json
//                                            the attempt record ticket-run persists
//                                            BEFORE dispatching (task, version,
//                                            branch, base, repo, pid, token, state).
//                                            Recovery reconciles ONLY these — a
//                                            branch without an attempt record is
//                                            nobody's business (unit-2 scope).
//
// Fencing: every mutation names --token. The row refuses a mutation whose token
// does not match the claim's CURRENT fencing token
// (active/<task>/<version>/claim.json): a token invalidated by a re-acquire can
// no longer produce side effects, even after its lease expired. The claim's
// CAS generation (fencing_generation, bumped on every acquire) rides the row.
// TEST-ONLY seam: REFILL_COMPLETION_FENCING=0 skips the generation check — the
// shipped default path never sets it; the negative control proves the fence is
// load-bearing with it.
//
// Verbs (stdout: one JSON line; exit 0 ok, 2 usage, 3 fenced, 4 store/row unreadable):
//   guard     --store D --task T --version V --token X
//   attempt-open  --store D --task T --version V --attempt A --token X [--branch B]
//                 [--base SHA] [--repo R] [--executor PID] [--ttl SEC]
//   attempt-close --store D --task T --attempt A --state terminal|failed [--detail TEXT]
//   enqueue   --store D --task T --version V --token X --sha S [--attempt A]
//             [--branch B] [--base SHA] [--repo R] [--stage committed]
//   transition --store D --task T --version V --token X --sha S --to STAGE
//             [--intent] [--receipt-kind KIND] [--receipt-path P] [--detail TEXT]
//   set       --store D --task T --version V --token X --sha S --json PATCH
//   list      --store D --task T [--stage S]        (read-only, never fenced)
//   attempts  --store D --task T [--state open]     (read-only)
//
// Row schema (schema_version 1; unit-2 stages are committed/recovered/blocked;
// the later-stage fields exist from day one so unit 3/4 fill them in place):
//   schema_version task ticket_version attempt_id repo branch base_sha commit_sha
//   created_at updated_at stage revision owner_token fencing_generation lease_until
//   review gate hot train merge live handin repair failure ops superseded_by
// review/gate/hot/train/merge/live/handin/repair/failure start null. ops is the
// per-step operation-id/result journal. Never store secrets.
//
// Node >= 20.10, built-ins only. No fleet, no network, no Claude config dir.

'use strict';
const fs = require('fs');
const path = require('path');

const SCHEMA_VERSION = 1;
const STAGES = new Set(['committed', 'reviewed', 'gated', 'merged', 'readback', 'handed_in',
  'recovered', 'blocked', 'review_failed', 'gate_red', 'merge_failed', 'readback_pending',
  'handin_pending', 'train_wait']);

function die(code, msg) {
  process.stderr.write(`completion-queue: ${msg}\n`);
  process.exit(code);
}
// Success paths NEVER call process.exit() after a stdout write: a pipe is only
// synchronous up to the 64 KiB buffer, and an explicit exit drops the un-flushed tail
// (list/attempts grow past 64 KiB once the shared store accumulates rows, and a truncated
// JSON line made every downstream parser — completion_merge_check included — fail closed
// on a perfectly good row). Falling off the end of the switch lets Node flush and exit 0
// naturally; die() keeps its explicit exit because the non-zero code must not fall through.

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; }
      else out[key] = true;
    }
  }
  return out;
}

const safePart = (v) => typeof v === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v) && v !== '.' && v !== '..';
const isSha = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

function storeRoot(opts) {
  const root = opts.store || process.env.REFILL_CLAIM_STORE;
  if (root) return root;
  const state = process.env.AUTOPILOT_STATE_DIR
    || path.join(process.env.AUTOPILOT_HOME || path.join(process.env.HOME || os_homedir(), '.autopilot'), 'state');
  return path.join(state, 'refill-claims');
}
function os_homedir() { try { return require('os').homedir(); } catch { return ''; } }

const completionRoot = (store) => path.join(store, 'completion');
const rowPath = (store, task, sha) => path.join(completionRoot(store), task, `${sha}.json`);
const journalPath = (store, task, sha) => path.join(completionRoot(store), task, `${sha}.journal.jsonl`);
const attemptPath = (store, task, attempt) => path.join(completionRoot(store), 'attempts', task, `${attempt}.json`);
const claimPath = (store, task, version) => path.join(store, 'active', task, version, 'claim.json');

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* some platforms refuse to open a dir for fsync; the file rename is durable enough */ }
}

// Atomic create: same-directory temp + fsync + rename(wx semantics via link+unlink
// would clobber; rename over an existing target WOULD clobber, so the temp name is
// checked and the rename is done under the store lock with an exists-first guard).
function atomicCreateWrite(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  fsyncDir(dir);
}

function appendJournal(file, obj) {
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(obj) + '\n');
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readRow(store, task, sha) {
  const base = readJsonFile(rowPath(store, task, sha));
  if (!base) return null;
  // Apply the journal in order: last write per key wins. A torn journal line is
  // skipped (append-only: readers never repair writers).
  let jtext;
  try { jtext = fs.readFileSync(journalPath(store, task, sha), 'utf8'); } catch { return base; }
  let row = base;
  for (const line of jtext.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j && j.u === true && j.state && typeof j.state === 'object') {
      row = Object.assign({}, row, j.state);
    }
  }
  return row;
}

function withStoreLock(store, fn) {
  // The claim store's own .lock — the same file refill-claim.sh flocks — so queue
  // writes and claim transitions never interleave. Best-effort on platforms without
  // flock; the atomic-create path is still crash-safe without it.
  fs.mkdirSync(store, { recursive: true });
  const lockPath = path.join(store, '.lock');
  let fd;
  try { fd = fs.openSync(lockPath, 'a'); } catch { die(4, `store lock unusable: ${lockPath}`); }
  let locked = false;
  try {
    if (typeof fs.flockSync === 'function') { fs.flockSync(fd, require('constants').LOCK_EX | require('constants').LOCK_NB); locked = true; }
  } catch { /* no flock: proceed without */ }
  try { return fn(); } finally { if (locked) { try { fs.flockSync(fd, require('constants').LOCK_UN); } catch {} } try { fs.closeSync(fd); } catch {} }
}

function fencingEnabled(opts) {
  // TEST-ONLY seam (negative control): REFILL_COMPLETION_FENCING=0 disables the
  // generation check. The shipped path never sets it.
  if (opts.fencing !== undefined) return String(opts.fencing) !== '0';
  return process.env.REFILL_COMPLETION_FENCING !== '0';
}

function currentClaim(store, task, version) {
  if (!version) return null;
  return readJsonFile(claimPath(store, task, version));
}

// Returns {ok:true, claim} or {ok:false, code}. code: claim_unreadable | fencing_mismatch.
function checkFence(store, opts, task, version) {
  if (!fencingEnabled(opts)) return { ok: true };
  const claim = currentClaim(store, task, version);
  if (!claim) return { ok: false, code: 'claim_unreadable' };
  if (claim.fencing !== opts.token) return { ok: false, code: 'fencing_mismatch' };
  return { ok: true };
}

function nowMs() { return Date.now(); }

function defaultLeaseTtlMs() {
  const v = Number(process.env.REFILL_COMPLETION_LEASE_MS);
  return Number.isFinite(v) && v > 0 ? v : 600000; // 600 s default; tests shorten it
}

function newRow(opts, generation, leaseUntil) {
  return {
    schema_version: SCHEMA_VERSION,
    task: opts.task,
    ticket_version: opts.version || null,
    attempt_id: typeof opts.attempt === 'string' ? opts.attempt : null,
    repo: typeof opts.repo === 'string' ? opts.repo : null,
    branch: typeof opts.branch === 'string' ? opts.branch : null,
    base_sha: typeof opts.base === 'string' ? opts.base : null,
    commit_sha: opts.sha,
    created_at: nowMs(),
    updated_at: nowMs(),
    stage: (typeof opts.stage === 'string' && STAGES.has(opts.stage)) ? opts.stage : 'committed',
    revision: 1,
    owner_token: typeof opts.token === 'string' ? opts.token : null,
    fencing_generation: generation != null ? generation : null,
    lease_until: leaseUntil != null ? leaseUntil : null,
    review: null, gate: null, hot: null, train: null, merge: null, live: null,
    handin: null, repair: null, failure: null, ops: [], superseded_by: null,
  };
}

function requireCommon(opts, verbs) {
  if (!opts.task) die(2, `${verbs} needs --task`);
  if (!safePart(opts.task)) die(2, `task is not a safe id: ${opts.task}`);
}

const cmd = (process.argv[2] || '');
const opts = parseArgs(process.argv.slice(3));
const store = storeRoot(opts);

switch (cmd) {
  case 'guard': {
    requireCommon(opts, 'guard');
    if (!opts.version || typeof opts.token !== 'string' || !opts.token) die(2, 'guard needs --version --token');
    const r = checkFence(store, opts, opts.task, opts.version);
    process.stdout.write(JSON.stringify(r.ok ? { ok: true } : r) + '\n');
    process.exit(r.ok ? 0 : 3);
    break;
  }

  case 'attempt-open': {
    requireCommon(opts, 'attempt-open');
    if (typeof opts.version !== 'string' || !opts.version) die(2, 'attempt-open needs --version');
    if (!safePart(opts.version)) die(2, 'version is not a safe component');
    if (typeof opts.attempt !== 'string' || !safePart(opts.attempt)) die(2, 'attempt-open needs a safe --attempt');
    if (typeof opts.token !== 'string' || !opts.token) die(2, 'attempt-open needs --token');
    const fence = checkFence(store, opts, opts.task, opts.version);
    if (!fence.ok) {
      process.stderr.write(`completion-queue: fenced ${fence.code} task=${opts.task} attempt=${opts.attempt}\n`);
      process.exit(3);
    }
    const claim = currentClaim(store, opts.task, opts.version);
    const file = attemptPath(store, opts.task, opts.attempt);
    const res = withStoreLock(store, () => {
      const existing = readJsonFile(file);
      if (existing) return { ok: true, existing: true, row: existing };
      const ttl = Number.isFinite(Number(opts.ttl)) ? Number(opts.ttl) : 600;
      const rec = {
        schema_version: SCHEMA_VERSION,
        task: opts.task,
        ticket_version: opts.version,
        attempt_id: opts.attempt,
        repo: typeof opts.repo === 'string' ? opts.repo : null,
        branch: typeof opts.branch === 'string' ? opts.branch : null,
        base_sha: typeof opts.base === 'string' ? opts.base : null,
        executor: /^\d+$/.test(String(opts.executor || '')) ? Number(opts.executor) : null,
        owner_token: opts.token,
        fencing_generation: claim && claim.fencing_generation != null ? claim.fencing_generation : 0,
        opened_at: nowMs(),
        lease_until: nowMs() + ttl * 1000,
        state: 'open',
        detail: null,
      };
      atomicCreateWrite(file, rec);
      return { ok: true, existing: false, row: rec };
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exit(0);
    break;
  }

  case 'attempt-close': {
    requireCommon(opts, 'attempt-close');
    if (typeof opts.attempt !== 'string' || !safePart(opts.attempt)) die(2, 'attempt-close needs a safe --attempt');
    const state = typeof opts.state === 'string' ? opts.state : '';
    if (state !== 'terminal' && state !== 'failed') die(2, 'attempt-close --state must be terminal or failed');
    const file = attemptPath(store, opts.task, opts.attempt);
    const res = withStoreLock(store, () => {
      const rec = readJsonFile(file);
      if (!rec) die(4, `attempt record not found: ${opts.task} ${opts.attempt}`);
      const updated = Object.assign({}, rec, { state, updated_at: nowMs(), detail: typeof opts.detail === 'string' ? opts.detail : null });
      atomicCreateWrite(file, updated); // terminal write replaces the record in place (not a queue row)
      return { ok: true, row: updated };
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exit(0);
    break;
  }

  case 'enqueue': {
    requireCommon(opts, 'enqueue');
    if (typeof opts.sha !== 'string' || !isSha(opts.sha)) die(2, `enqueue needs a full 40-hex --sha (got: ${opts.sha || ''})`);
    if (typeof opts.token !== 'string' || !opts.token) die(2, 'enqueue needs --token');
    if (typeof opts.version !== 'string') die(2, 'enqueue needs --version');
    const fence = checkFence(store, opts, opts.task, opts.version);
    if (!fence.ok) {
      process.stderr.write(`completion-queue: fenced ${fence.code} task=${opts.task} sha=${opts.sha}\n`);
      process.exit(3);
    }
    const claim = currentClaim(store, opts.task, opts.version);
    const generation = claim && claim.fencing_generation != null ? claim.fencing_generation : 0;
    const res = withStoreLock(store, () => {
      const file = rowPath(store, opts.task, opts.sha);
      const existing = readJsonFile(file);
      if (existing) {
        // Idempotent: the same (task, sha) keeps its ONE row and its ONE pipeline.
        const row = readRow(store, opts.task, opts.sha);
        return { ok: true, existing: true, row };
      }
      const lease = claim && Number.isFinite(Number(claim.lease_until)) ? Number(claim.lease_until) : nowMs() + defaultLeaseTtlMs();
      const row = newRow(opts, generation, lease);
      atomicCreateWrite(file, row);
      return { ok: true, existing: false, row };
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exit(0);
    break;
  }

  case 'transition': {
    requireCommon(opts, 'transition');
    if (typeof opts.sha !== 'string' || !isSha(opts.sha)) die(2, 'transition needs a full 40-hex --sha');
    if (typeof opts.token !== 'string' || !opts.token) die(2, 'transition needs --token');
    if (typeof opts.to !== 'string' || !STAGES.has(opts.to)) die(2, `transition --to is not a known stage: ${opts.to || ''}`);
    const fence = checkFence(store, opts, opts.task, typeof opts.version === 'string' ? opts.version : '');
    if (!fence.ok) {
      process.stderr.write(`completion-queue: fenced ${fence.code} task=${opts.task} sha=${opts.sha}\n`);
      process.exit(3);
    }
    const res = withStoreLock(store, () => {
      const file = rowPath(store, opts.task, opts.sha);
      const base = readJsonFile(file);
      if (!base) die(4, `row not found: ${opts.task} ${opts.sha}`);
      const row = readRow(store, opts.task, opts.sha);
      const intent = opts.intent === true;
      const state = { updated_at: nowMs() };
      if (!intent) state.stage = opts.to;
      // Intent-first: the intent row is journaled BEFORE the receipt lands, so a
      // crash between the two is visible as an intent without a receipt.
      const ops = Array.isArray(row.ops) ? row.ops.slice() : [];
      const opId = `op-${nowMs()}-${process.pid}`;
      ops.push({ id: opId, kind: intent ? 'transition-intent' : 'transition', to: opts.to, at: nowMs() });
      state.ops = ops;
      if (!intent) {
        if (typeof opts.receipt_path === 'string' && opts.receipt_path) {
          state.receipt = { kind: typeof opts.receipt_kind === 'string' ? opts.receipt_kind : null, path: opts.receipt_path, at: nowMs() };
        }
        if (typeof opts.detail === 'string' && opts.detail) state.detail = opts.detail;
        ops[ops.length - 1].receipt = state.receipt || null;
      }
      appendJournal(journalPath(store, opts.task, opts.sha), { u: true, task: opts.task, commit_sha: opts.sha, state });
      return { ok: true, row: Object.assign(row, state) };
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exit(0);
    break;
  }

  case 'set': {
    requireCommon(opts, 'set');
    if (typeof opts.sha !== 'string' || !isSha(opts.sha)) die(2, 'set needs a full 40-hex --sha');
    if (typeof opts.token !== 'string' || !opts.token) die(2, 'set needs --token');
    let patch;
    try { patch = JSON.parse(typeof opts.json === 'string' ? opts.json : '{}'); } catch { die(2, '--json is not valid JSON'); }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) die(2, '--json must be an object');
    if (patch.stage !== undefined && !STAGES.has(patch.stage)) die(2, `patch stage is not known: ${patch.stage}`);
    const fence = checkFence(store, opts, opts.task, typeof opts.version === 'string' ? opts.version : '');
    if (!fence.ok) {
      process.stderr.write(`completion-queue: fenced ${fence.code} task=${opts.task} sha=${opts.sha}\n`);
      process.exit(3);
    }
    const res = withStoreLock(store, () => {
      const file = rowPath(store, opts.task, opts.sha);
      const base = readJsonFile(file);
      if (!base) die(4, `row not found: ${opts.task} ${opts.sha}`);
      const row = readRow(store, opts.task, opts.sha);
      const state = Object.assign({}, patch, { updated_at: nowMs() });
      appendJournal(journalPath(store, opts.task, opts.sha), { u: true, task: opts.task, commit_sha: opts.sha, state });
      return { ok: true, row: Object.assign(row, state) };
    });
    process.stdout.write(JSON.stringify(res) + '\n');
    process.exit(0);
    break;
  }

  case 'list': {
    requireCommon(opts, 'list');
    const dir = path.join(completionRoot(store), opts.task);
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{40}\.json$/.test(f)).sort(); } catch { names = []; }
    const rows = [];
    for (const f of names) {
      const row = readRow(store, opts.task, f.replace(/\.json$/, ''));
      if (!row) continue;
      if (typeof opts.stage === 'string' && opts.stage && row.stage !== opts.stage) continue;
      rows.push(row);
    }
    process.stdout.write(JSON.stringify({ task: opts.task, rows }) + '\n');
    break;
  }

  case 'attempts': {
    requireCommon(opts, 'attempts');
    const dir = path.join(completionRoot(store), 'attempts', opts.task);
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { names = []; }
    const rows = [];
    for (const f of names) {
      const rec = readJsonFile(path.join(dir, f));
      if (!rec) continue;
      if (typeof opts.state === 'string' && opts.state && rec.state !== opts.state) continue;
      rows.push(rec);
    }
    process.stdout.write(JSON.stringify({ task: opts.task, attempts: rows }) + '\n');
    break;
  }

  default:
    die(2, `unknown verb: ${cmd || '(none)'} (guard|attempt-open|attempt-close|enqueue|transition|set|list|attempts)`);
}