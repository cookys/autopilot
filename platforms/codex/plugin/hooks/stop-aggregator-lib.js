'use strict';
/**
 * stop-aggregator-lib — M0 "Stop 匯總器" (plan pm:knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M0).
 *
 * Failure it prevents: every Stop hook that blocks counted on its own, so two gates hitting in the same Stop
 * charged the turn twice, each gate kept its own cap, and nobody could say how many times a turn was held. Now
 * ONE process runs every blocking Stop hook (MEMBERS) against the same stdin payload, collects their reasons,
 * and decides once.
 *
 * Rules (C1/C3/C4/C6 of the plan):
 *  - One actual block is charged once, however many members hit. A turn is held at most MAX_BLOCKS (2) times;
 *    the next hit is released (verdict `release`, reason `cap`).
 *  - A gate that already blocked once in this turn is not charged again. Its fingerprint is the gate stem
 *    plus the reason with whitespace collapsed and any quoted sentence removed. The later Stop releases that
 *    gate (audit reason `dedup`). A different gate may still block, and the cap of 2 still applies to those.
 *  - Tri-state total gate (hook-slim plan section 2, hooks/lib/tri-state.js): an unknown state never holds a Stop.
 *    A member block marked stop_unknown, a member block whose evidence_at_ms is older than 60 s, a block without
 *    evidence_at_ms from a member that must cite one (META.requireEvidence), and a member timeout are all allowed
 *    with one audit row `verdict: unknown_allow`. A block that carries a fresh evidence_at_ms gets the fixed last
 *    line 「依據：<source> 產生於 HH:MM:SS（N 秒前）」.
 *  - A "turn" is the run of Stops that one input starts: the first Stop of an input has stop_hook_active !== true
 *    (the same boundary rule as hooks/per-turn-gate.js startsNewTurn, confirmed by its P2-0 evidence), a re-entry after
 *    our block has it true. Operator message and fleet wake-up are both inputs, so every wake-up counts afresh.
 *  - Members run in parallel and always run to completion, even at the cap: several have side effects on every Stop
 *    (native-msg-record, askpm-remind). Only their verdicts are merged here. Reasons are ordered by
 *    class (safety, then consistency, then backlog) and then by MEMBERS order.
 *  - C1: a member that crashes or exits non-0/2 is released and a patrol notice is written; so is a
 *    failure of the aggregator itself (bin wrapper). The aggregator never blocks because of its own fault.
 *    A Stop-class member (consistency or backlog) that times out is state-unknown: allowed, audit row
 *    `unknown_allow`. A record-class member (safety) that times out does not block either; its audit row is
 *    verdict `unknown` and a patrol alert is written.
 *    timeoutMs stays the META value unless AUTOPILOT_STOP_MEMBER_TIMEOUT_MS is a positive integer (tests).
 *  - C4: each decision appends structured rows (gate id, task id, reason) to the audit file.
 *
 * Members keep their own logic and internal caps untouched; this module only runs them and merges their output.
 * Node >= 20.10, built-ins only.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { registry } = require('./_shared/gate-registry.js');
const { recordGate, gateResult } = require('./_shared/hook-log.js');
const { RETIRED_STOP_MEMBERS } = require('./_shared/retired-hooks.js');

const MAX_BLOCKS = 2;
const CLASS_ORDER = ['safety', 'consistency', 'backlog'];

// Registration order = hooks/hooks.json order of the argv stems = this order (check-hook-inventory reads this literal
// and verifies it). Class order is the merge order: safety (a leak/forgery/credential class) first, then consistency
// (state of the work and the reply), then backlog (M1: pm-backlog-stop-gate; it must stay last).
const MEMBERS = [
  'native-msg-record', // safety
  'redo-on-reject', 'askpm-remind', 'context-land-gate', 'per-turn-gate', 'pm-p0-stop-gate', // consistency
  'pm-backlog-stop-gate', // backlog (M1): must stay last
];
// timeoutMs mirrors the member's former hooks.json timeout (R8 caps the fleet-reading members at 3 s: their own fleet budget is 1 s).
const META = {
  'native-msg-record': { cls: 'safety', timeoutMs: 5000 },
  'redo-on-reject': { cls: 'consistency', timeoutMs: 5000 },
  'askpm-remind': { cls: 'consistency', timeoutMs: 5000 },
  'context-land-gate': { cls: 'consistency', timeoutMs: 5000 },
  'per-turn-gate': { cls: 'consistency', timeoutMs: 60000 },
  // requireEvidence: these two judge hub state only. They are hint-only on Stop; should one ever block again, the
  // block must cite a read of the last 60 s or it is allowed as unknown.
  'pm-p0-stop-gate': { cls: 'consistency', timeoutMs: 3000, requireEvidence: true },
  'pm-backlog-stop-gate': { cls: 'backlog', timeoutMs: 3000, requireEvidence: true },
};
const MEMBER_TABLE = MEMBERS.map((stem) => ({ stem, ...META[stem] }));

// META.timeoutMs is unchanged. Tests may shorten every member with a positive integer env.
function memberTimeoutMs(member, env) {
  const raw = env && env.AUTOPILOT_STOP_MEMBER_TIMEOUT_MS;
  if (raw != null && String(raw).trim() !== '') {
    const n = Number(String(raw).trim());
    if (Number.isInteger(n) && n > 0) return n;
  }
  return member.timeoutMs;
}

function stateRoot(env) {
  const xdg = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim();
  return path.join(xdg || path.join(env.HOME || os.homedir(), '.local', 'state'), 'autopilot');
}
const auditPath = (env) => (env.AUTOPILOT_STOP_AUDIT && env.AUTOPILOT_STOP_AUDIT.trim()) || path.join(stateRoot(env), 'stop-aggregator-audit.jsonl');
const patrolPath = (env) => (env.AUTOPILOT_PATROL_NOTICES && env.AUTOPILOT_PATROL_NOTICES.trim()) || path.join(stateRoot(env), 'patrol-notices.jsonl');

function appendRow(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

// Seat name (member part of the fleet address) for patrol/audit rows; null when the session has no fleet address.
function seatOf(env) {
  const a = String(env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  return a ? a.split('/').pop() : null;
}

// Task id for audit rows: FLEET_TASK_ID, else the last `Fleet-Task: <26 chars>` line in the transcript tail
// (a dispatch or the session's own Fleet-Task trailer), else null.
function deriveTaskId(env, payload) {
  const e = env.FLEET_TASK_ID && env.FLEET_TASK_ID.trim();
  if (e) return e;
  try {
    const tp = payload && typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
    if (!tp) return null;
    const fd = fs.openSync(tp, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 262144);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const all = [...buf.toString('utf8').matchAll(/Fleet-Task:\s*([0-9A-HJKMNP-TV-Z]{26})/g)];
      return all.length ? all[all.length - 1][1] : null;
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

const PATROL_MAX_BYTES = 1048576;
const PATROL_ROLLUP_MS = 3600000;
const PATROL_REASON_PREFIX = 80;
const PATROL_REASON_MAX = 500;
const PATROL_LOCK_WAIT_MS = 200;
const PATROL_LOCK_STALE_MS = 10000;

// Account-wide rollup state beside patrol-notices.jsonl (shared by every session of the account). AUTOPILOT_PATROL_ROLLUP_STATE overrides for tests.
// Readers take an O_EXCL lock beside the state file and wait at most PATROL_LOCK_WAIT_MS.
// A wait that expires does not take the lock: that event is appended on its own.
// The lock file is removed as abandoned only when its mtime is older than PATROL_LOCK_STALE_MS AND its holder pid is gone.
function rollupStatePath(env) {
  const over = env.AUTOPILOT_PATROL_ROLLUP_STATE && String(env.AUTOPILOT_PATROL_ROLLUP_STATE).trim();
  if (over) return over;
  return path.join(path.dirname(patrolPath(env)), 'patrol-rollup.json');
}

function rollupWindowMs(env) {
  const raw = env.AUTOPILOT_PATROL_ROLLUP_MS;
  if (raw === undefined || raw === null || String(raw).trim() === '') return PATROL_ROLLUP_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return PATROL_ROLLUP_MS;
  return n;
}

function loadRollupState(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e && e.code === 'ENOENT') return { missing: true };
    return { corrupt: true };
  }
  try {
    const state = JSON.parse(text);
    if (!state || typeof state !== 'object' || Array.isArray(state)) return { corrupt: true };
    if (typeof state.window_start_ms !== 'number' || !Number.isFinite(state.window_start_ms)) return { corrupt: true };
    if (!state.suppressed || typeof state.suppressed !== 'object' || Array.isArray(state.suppressed)) return { corrupt: true };
    for (const slot of Object.values(state.suppressed)) {
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return { corrupt: true };
      if (!Number.isInteger(slot.n) || slot.n < 0) return { corrupt: true };
    }
    return { state };
  } catch { return { corrupt: true }; }
}

function writeRollupState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

function bumpSuppressed(suppressed, gate, reason) {
  const key = String(gate);
  const slot = suppressed[key] && typeof suppressed[key] === 'object' ? suppressed[key] : { n: 0, reasons: [] };
  const reasons = Array.isArray(slot.reasons) ? slot.reasons.slice(0, 5) : [];
  const prefix = String(reason).slice(0, PATROL_REASON_PREFIX);
  if (reasons.length < 5 && !reasons.includes(prefix)) reasons.push(prefix);
  suppressed[key] = { n: (Number(slot.n) || 0) + 1, reasons };
}

function rollupReason(windowMs, suppressed, label, reason) {
  const counts = {};
  let total = 0;
  for (const [g, slot] of Object.entries(suppressed)) {
    const n = slot && slot.n;
    if (!Number.isInteger(n) || n <= 0) continue;
    counts[g] = n;
    total += n;
  }
  const self = String(label);
  counts[self] = (counts[self] || 0) + 1;
  total += 1;
  const mins = Math.round(windowMs / 60000);
  const last = String(reason).slice(0, 120);
  const prefix = `rollup ${mins}m: ${total} fail-open; members: `;
  const suffix = `; last: ${last}`;
  const ranked = Object.entries(counts).sort((a, b) => (b[1] - a[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const budget = PATROL_REASON_MAX - prefix.length - suffix.length;
  let body = '';
  for (let keep = ranked.length; keep >= 0; keep--) {
    const shown = ranked.slice(0, keep);
    const rest = ranked.slice(keep);
    const shownText = shown.map(([g, n]) => `${g} x${n}`).join(', ');
    const restText = rest.length ? `其餘 ${rest.length} 個成員共 ${rest.reduce((s, [, n]) => s + n, 0)} 次` : '';
    const next = restText ? (shownText ? `${shownText}, ${restText}` : restText) : shownText;
    if (next.length <= budget) { body = next; break; }
  }
  return prefix + body + suffix;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// A lock is abandoned only when its holder process (pid before the first dot of the token) no longer exists.
// An unreadable or unparsable body counts as a live holder: age alone never proves abandonment.
function lockHolderGone(lock) {
  let body;
  try { body = fs.readFileSync(lock, 'utf8'); } catch { return false; }
  const pid = Number(String(body).split('.')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return !!e && e.code === 'ESRCH'; }
}

// O_EXCL ('wx') lock. The file body is this holder's token (pid plus random).
// null = could not take it within PATROL_LOCK_WAIT_MS (caller appends one line).
// A live holder's lock is never removed here; only a lock whose mtime is past PATROL_LOCK_STALE_MS is.
function acquireRollupLock(stateFile) {
  try { fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 }); } catch { return null; }
  const lock = `${stateFile}.lock`;
  const token = `${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + PATROL_LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, 'wx', 0o600);
      try { fs.writeSync(fd, token); } catch {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(lock); } catch { /* ignore */ }
        return null;
      }
      return { fd, lock, token };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return null;
    }
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lock).mtimeMs > PATROL_LOCK_STALE_MS && lockHolderGone(lock);
    } catch { stale = true; }
    if (stale) {
      try { fs.unlinkSync(lock); continue; } catch { /* still held */ }
    }
    if (Date.now() >= deadline) return null;
    sleepMs(5);
  }
}

function releaseRollupLock(held) {
  if (!held) return;
  try { fs.closeSync(held.fd); } catch { /* ignore */ }
  let current;
  try { current = fs.readFileSync(held.lock, 'utf8'); } catch { return; }
  if (current !== held.token) return;
  try { fs.unlinkSync(held.lock); } catch { /* ignore */ }
}

function withRollupLock(stateFile, fn) {
  const held = acquireRollupLock(stateFile);
  if (!held) return false;
  try { fn(); return true; } finally { releaseRollupLock(held); }
}

// C1: tell patrol that a gate failed open. One JSON object per line {ts, gate, seat, task_id, reason, kind:"fail_open"}.
// Rotation: past PATROL_MAX_BYTES the file is renamed to <file>.1 (replacing the older one) before the append.
// Within one window (AUTOPILOT_PATROL_ROLLUP_MS, default 3600000; 0 = off) at most one new line is appended:
// the first fail-open is written as itself and opens the window; later ones only increment suppressed;
// the next fail-open after the window expires appends one gate:"rollup" line that includes itself, unless
// nothing was suppressed, in which case that event is written as a normal first line of a new window.
// A damaged state file, a lock that is not acquired in time (the waiter does not take it), or a state
// file that cannot be replaced falls back to appending this event's own line. A rollup is written only after the new window is stored,
// so a failed store cannot emit the same rollup again. Never throws.
function notifyPatrol(env, gate, reason, taskId, kind) {
  const rowKind = kind || 'fail_open';
  // Rollup counts key on gate, or gate/kind for non-default kinds (unknown_stop) so the summary keeps the kind.
  const label = rowKind === 'fail_open' ? gate : `${gate}/${rowKind}`;
  try { process.stderr.write(`stop-aggregator: fail-open (${gate}): ${reason}\n`); } catch { /* ignore */ }
  try {
    const file = patrolPath(env);
    const original = { ts: new Date().toISOString(), gate, seat: seatOf(env), task_id: taskId || null, reason: String(reason).slice(0, PATROL_REASON_MAX), kind: rowKind };
    const deliver = (row) => {
      try { if (fs.statSync(file).size > PATROL_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch { /* absent */ }
      appendRow(file, row);
    };
    const windowMs = rollupWindowMs(env);
    if (windowMs === 0) { deliver(original); return; }
    let stateFile;
    try { stateFile = rollupStatePath(env); } catch { deliver(original); return; }
    const locked = withRollupLock(stateFile, () => {
      const loaded = loadRollupState(stateFile);
      if (loaded.corrupt) { deliver(original); return; }
      const now = Date.now();
      const open = { window_start_ms: now, suppressed: {} };
      if (loaded.missing || now - loaded.state.window_start_ms >= windowMs) {
        const suppressed = loaded.missing ? {} : loaded.state.suppressed;
        const pending = Object.values(suppressed).reduce((s, slot) => s + (Number.isInteger(slot && slot.n) && slot.n > 0 ? slot.n : 0), 0);
        if (!loaded.missing && pending > 0) {
          const rolled = { ...original, gate: 'rollup', reason: rollupReason(windowMs, suppressed, label, reason) };
          try { writeRollupState(stateFile, open); } catch { /* unwritable-state: per-line, never repeat the rollup */ deliver(original); return; }
          deliver(rolled);
          return;
        }
        deliver(original);
        try { writeRollupState(stateFile, open); } catch { /* already appended; next call appends its own line */ }
        return;
      }
      const suppressed = loaded.state.suppressed;
      bumpSuppressed(suppressed, label, reason);
      try {
        writeRollupState(stateFile, { window_start_ms: loaded.state.window_start_ms, suppressed });
      } catch { deliver(original); }
    });
    if (!locked) deliver(original);
  } catch { /* ignore */ }
}

const UNKNOWN_MEMBER_REPEAT_MS = 86400000;

// A name that is neither a member nor retired is reported once per seat and sorted name set per 24 h. The state file
// sits beside the patrol rollup state. A lock that is not taken or a state that cannot be stored reports as before.
function reportUnknownMembers(env, names) {
  const report = () => notifyPatrol(env, 'stop-aggregator', `unknown_member: ${names.join(',')}`);
  let fresh = true;
  try {
    const file = path.join(path.dirname(rollupStatePath(env)), 'stop-unknown-members.json');
    withRollupLock(file, () => {
      let seen = {};
      try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); if (s && typeof s === 'object' && !Array.isArray(s)) seen = s; } catch { /* absent or damaged: start over */ }
      const now = Date.now();
      for (const [k, at] of Object.entries(seen)) if (!(now - at < UNKNOWN_MEMBER_REPEAT_MS)) delete seen[k];
      const id = JSON.stringify([seatOf(env), [...new Set(names)].sort()]);
      if (id in seen) { fresh = false; return; }
      seen[id] = now;
      writeRollupState(file, seen);
    });
  } catch { /* report as before */ }
  if (fresh) report();
}

// C4 override row: every time a gate is skipped by an env, flag or setting.
function auditOverride(env, gate, source, session, taskId) {
  try {
    appendRow(auditPath(env), { at: new Date().toISOString(), session: session || null, task: taskId || null, gate, verdict: 'override', reason: `override: ${source}`, override_source: source });
  } catch (e) { notifyPatrol(env, gate, `audit_write_failed: ${e && e.message}`, taskId); }
}

function audit(env, rows) {
  try {
    for (const r of rows) appendRow(auditPath(env), r);
  } catch (e) { notifyPatrol(env, 'stop-aggregator', `audit_write_failed: ${e && e.message}`); }
}

// Run one member as its own process (same stdin bytes). Resolves to
// { stem, kind: 'pass'|'block'|'error', reason?, out?, err }. Never rejects.
function runMember(member, stdin, dir, env, lookup = registry(dir)) {
  const action = lookup(member.stem);
  if (action.startsWith('skipped_')) {
    recordGate(member.stem, action, 0, stdin, env);
    return Promise.resolve({ stem: member.stem, kind: 'pass', err: '' });
  }
  return new Promise((resolve) => {
    let done = false;
    const t0 = Date.now();
    let stdinFields = null;
    try {
      const parsed = JSON.parse(stdin || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stdinFields = require('./_shared/hook-log.js').callFields(parsed);
      }
    } catch { /* non-JSON stdin */ }
    const finish = (r) => {
      if (done) return;
      done = true;
      require('./_shared/hook-log.js').recordStat(member.stem, r.kind === 'pass' ? 'allow' : r.kind, (Date.now() - t0) / 1000, env, stdinFields);
      if (action === 'run') {
        const result = r.kind === 'block' ? 'deny' : r.kind === 'error' ? 'warn' : gateResult(0, r.out);
        recordGate(member.stem, result, Date.now() - t0, stdin, env);
      }
      resolve({ stem: member.stem, err: '', ...r });
    };
    let child;
    try {
      child = spawn(process.execPath, [path.join(dir, `${member.stem}.js`)], { stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (e) { finish({ kind: 'error', detail: `spawn: ${e.message}` }); return; }
    // The member runs as a child process of this aggregator, so its CPU is accounted once in the
    // aggregator's own {"kind":"proc"} row (child_cpu_s); the row's members[] names it here.
    require('./_shared/proc-row.js').member(member.stem);
    const out = [];
    const err = [];
    let timedOut = false;
    const timeoutMs = memberTimeoutMs(member, env);
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.stdin.on('error', () => { /* member exited before reading: its exit code decides */ });
    child.on('error', (e) => { clearTimeout(timer); finish({ kind: 'error', detail: `spawn: ${e.message}` }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8').trim();
      const stderr = Buffer.concat(err).toString('utf8').trim();
      if (timedOut) { finish({ kind: 'error', detail: `timeout after ${timeoutMs}ms`, err: stderr, timedOut: true }); return; }
      if (signal) { finish({ kind: 'error', detail: `signal ${signal}`, err: stderr }); return; }
      if (code === 2) { finish({ kind: 'block', reason: stderr || stdout || '(exit 2 without text)', err: '' }); return; }
      if (code !== 0) { finish({ kind: 'error', detail: `exit ${code}: ${stderr.split('\n')[0] || ''}`, err: stderr }); return; }
      let json = null;
      if (stdout.startsWith('{')) { try { json = JSON.parse(stdout); } catch { json = null; } }
      if (json && json.decision === 'block') { finish({ kind: 'block', reason: String(json.reason || '(no reason)'), unknown: json.stop_unknown === true, err: stderr,
        ...(json.evidence_at_ms !== undefined && json.evidence_at_ms !== null ? { evidence_at_ms: Number(json.evidence_at_ms), evidence_source: typeof json.evidence_source === 'string' ? json.evidence_source : '' } : {}) }); return; }
      finish({ kind: 'pass', out: stdout, json, err: stderr });
    });
    child.stdin.end(stdin);
  });
}

const clsRank = (stem) => CLASS_ORDER.indexOf((MEMBER_TABLE.find((m) => m.stem === stem) || {}).cls);

function mergeReason(hits, blockNo) {
  if (hits.length === 1) return `${hits[0].reason}\n（Stop 匯總：第 ${blockNo}/${MAX_BLOCKS} 次擋停，閘門 ${hits[0].stem}）`;
  const lines = [`Stop 匯總：${hits.length} 個閘門同時命中，合併為一次擋停（第 ${blockNo}/${MAX_BLOCKS} 次）。逐條處理後再結束 turn：`];
  hits.forEach((h, i) => lines.push(`${i + 1}. [${h.stem}] ${h.reason}`));
  return lines.join('\n');
}

// Quoted sentence ("..." or 「...」) is the finding text the model already saw. Whitespace collapse
// keeps the same finding stable across a re-wrapped reason.
function normalizeBlockReason(reason) {
  return String(reason || '').replace(/"[^"]*"/g, '').replace(/「[^」]*」/g, '').replace(/\s+/g, ' ').trim();
}

function blockFingerprint(hit) {
  return `${hit.stem}\u0000${normalizeBlockReason(hit.reason)}`;
}

function fingerprintsOf(prev) {
  if (!prev || !Array.isArray(prev.fingerprints)) return [];
  return prev.fingerprints.filter((x) => typeof x === 'string');
}

function stemOfFingerprint(fp) {
  const i = fp.indexOf('\u0000');
  return i === -1 ? fp : fp.slice(0, i);
}

/**
 * Pure verdict. prev = { blocks, fingerprints } from the state file or null.
 * Returns { blocks, newTurn, verdict: 'allow'|'block'|'release', output, hits, deduped, fingerprints, releaseWhy }.
 * hits are the gates still charged. deduped already blocked once this turn (audit reason `dedup`).
 */
function decide(payload, results, prev) {
  const newTurn = !payload || payload.stop_hook_active !== true;
  const before = newTurn ? 0 : (prev && Number.isInteger(prev.blocks) && prev.blocks >= 0 ? prev.blocks : 0);
  const seen = newTurn ? [] : fingerprintsOf(prev);
  const seenSet = new Set(seen.map(stemOfFingerprint));
  const hits = results.filter((r) => r.kind === 'block')
    .sort((a, b) => (clsRank(a.stem) - clsRank(b.stem)) || (MEMBERS.indexOf(a.stem) - MEMBERS.indexOf(b.stem)));
  if (hits.length === 0) return { blocks: before, newTurn, verdict: 'allow', output: null, hits, deduped: [], fingerprints: seen, releaseWhy: null };
  const deduped = [];
  const fresh = [];
  for (const h of hits) (seenSet.has(h.stem) ? deduped : fresh).push(h);
  if (fresh.length === 0) return { blocks: before, newTurn, verdict: 'release', output: null, hits: deduped, deduped, fingerprints: seen, releaseWhy: 'dedup' };
  if (before >= MAX_BLOCKS) return { blocks: before, newTurn, verdict: 'release', output: null, hits: fresh, deduped, fingerprints: seen, releaseWhy: 'cap' };
  const blocks = before + 1;
  return {
    blocks, newTurn, verdict: 'block', output: { decision: 'block', reason: mergeReason(fresh, blocks) },
    hits: fresh, deduped, fingerprints: seen.concat(fresh.map(blockFingerprint)), releaseWhy: null,
  };
}

// Non-block member stdout (systemMessage etc.): forward the first JSON object's own keys; everything else to stderr.
function passthrough(results) {
  let merged = null;
  const msgs = [];
  for (const r of results) {
    if (r.kind !== 'pass' || !r.out) continue;
    if (r.json && typeof r.json === 'object' && !Array.isArray(r.json)) {
      if (typeof r.json.systemMessage === 'string') msgs.push(r.json.systemMessage);
      const { systemMessage, ...rest } = r.json;
      if (Object.keys(rest).length && !merged) merged = rest;
    } else {
      try { process.stderr.write(`${r.stem}: ${r.out}\n`); } catch { /* ignore */ }
    }
  }
  if (!merged && !msgs.length) return null;
  return { ...(merged || {}), ...(msgs.length ? { systemMessage: msgs.join('\n') } : {}) };
}

function stateFile(env, payload) {
  const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
  const sid = sanitizeSessionId(payload && typeof payload.session_id === 'string' ? payload.session_id : '') || 'no-session';
  return path.join(require('./live-session-lib.js').liveBase(), 'stop-aggregator', `${sid}.json`);
}

const PRE_WHOAMI_CAP_MS = 200;
function preResolveSeat(env, payload) {
  if (String(env.FLEET_ADDRESS || env.AUTOPILOT_FLEET_ADDRESS || '').trim()) return;
  const sid = payload && typeof payload.session_id === 'string' ? payload.session_id.trim() : '';
  if (!sid) return;
  const task = require('../scripts/lib/fleet-task.js');
  const breaker = require('../scripts/lib/fleet-hub-breaker.js');
  const bin = task.bin();
  const g = breaker.begin(env, bin);
  if (g.open || g.probe) { breaker.release(env, bin, g); return; }
  const r = task.whoamiSession(sid, { binPath: bin, env, timeoutMs: PRE_WHOAMI_CAP_MS });
  if (!r.cached && !r.ok && r.reason === 'error') breaker.report(env, bin, g, true, 'soft');
}

function perTurnGateNeedsSpawn(env, payload, userConfig) {
  const gate = userConfig && userConfig.per_turn_gate && typeof userConfig.per_turn_gate === 'object'
    ? userConfig.per_turn_gate
    : {};
  if (typeof gate.verifier === 'string' && gate.verifier.trim() !== '') return true;
  if (gate.session_arming === false) return false;
  const sid = payload && typeof payload.session_id === 'string' ? payload.session_id : '';
  if (!/^[A-Za-z0-9-]{1,128}$/.test(sid)) return false;
  try {
    const { liveDirCandidates } = require('../scripts/lib/live-state-dir.js');
    return liveDirCandidates({ env }).some((d) => {
      try {
        return fs.lstatSync(path.join(path.resolve(d), 'per-turn-gate', `${sid}.gate.json`)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/**
 * Entry used by hooks/stop-aggregator.js. Returns { stdout: string, exit: 0 }. Never throws.
 * opts.members: stems to run (default MEMBERS). Retired stems (_shared/retired-hooks.js) are skipped silently; other unknown
 * stems are skipped after one patrol notice per seat, name set and 24 h; the rest run in the given order.
 * An explicit list that names nothing known returns an empty result (it does not fall back to every member).
 */
async function run(stdinText, opts = {}) {
  const env = opts.env || process.env;
  const dir = opts.dir || __dirname;
  try {
    let payload = {};
    try { const p = JSON.parse(stdinText || '{}'); if (p && typeof p === 'object' && !Array.isArray(p)) payload = p; } catch { /* members see the raw bytes anyway */ }
    const given = opts.members && opts.members.length ? opts.members : null;
    const wanted = given || MEMBERS;
    const bad = wanted.filter((s) => !MEMBERS.includes(s) && !RETIRED_STOP_MEMBERS.includes(s));
    if (bad.length) reportUnknownMembers(env, bad);
    const knownWanted = wanted.filter((s) => MEMBERS.includes(s));
    if (given && knownWanted.length === 0) return { stdout: '', exit: 0 };
    const table = MEMBER_TABLE.filter((m) => knownWanted.includes(m.stem));
    const optIn = require('./_shared/opt-in.js');
    const optInSet = optIn.loadOptInSet();
    const userConfig = table.some((m) => optInSet.has(m.stem)) ? optIn.readUserConfig({ env }) : null;
    const activeTable = table.filter((m) => {
      if (!optInSet.has(m.stem)) return true;
      if (optIn.isEnabled(m.stem, { env, config: userConfig })) return true;
      if (m.stem === 'per-turn-gate' && perTurnGateNeedsSpawn(env, payload, userConfig)) return true;
      return false;
    });
    // C4: a member switched off by its documented env (AUTOPILOT_<STEM>=off|0|false|no) is an override: one audit row per Stop.
    for (const m of activeTable) {
      const key = `AUTOPILOT_${m.stem.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
      if (/^(off|0|false|no)$/i.test(String(env[key] || '').trim())) auditOverride(env, m.stem, `env ${key}=${String(env[key]).trim()}`, payload.session_id, deriveTaskId(env, payload));
    }
    // Members are separate parallel processes; resolve the seat once here so they all hit the identity cache (success or failure) instead of each asking the courier.
    // Skipped when the env already names the seat (members read it from there) or the hub breaker is not closed; the cap is the
    // per-read hub cap (200 ms), not a fixed 1.5 s, so a hung hub costs a Stop at most one short read before the breaker opens (R8).
    // One shared cold-read deadline for all Stop reminder members (pm-p0-stop-gate, pm-backlog-stop-gate) so a slow hub
    // costs the Stop at most one short cold-read slice instead of 1 s per reminder.
    const tri = require('./lib/tri-state.js');
    const reminderEnv = env[tri.STOP_REMINDER_DEADLINE_ENV]
      ? env
      : { ...env, [tri.STOP_REMINDER_DEADLINE_ENV]: String(tri.stopReminderDeadline(env)) };
    try { preResolveSeat(env, payload); } catch { /* members resolve for themselves */ }
    const lookup = registry(dir);
    const results = await Promise.all(activeTable.map((m) => runMember(m, stdinText, dir, reminderEnv, lookup)));
    // Tri-state total gate. Unknown never holds a Stop: a Stop-class member timeout, a block marked stop_unknown, a
    // block whose evidence is older than 60 s, and an evidence-less block from a requireEvidence member all become
    // kind 'unknown' (allowed, audited as unknown_allow below). Record-class (safety) timeouts stay an error and are
    // audited as `unknown` below. A block with fresh evidence gets the fixed evidence line.
    const nowMs = Date.now();
    for (const r of results) {
      const meta = MEMBER_TABLE.find((m) => m.stem === r.stem) || {};
      if (r.timedOut) {
        if (meta.cls === 'safety') continue;
        r.kind = 'unknown';
        r.reason = `成員 ${r.stem} 逾時（${r.detail}）`;
        continue;
      }
      if (r.kind !== 'block') continue;
      const j = tri.judgeBlock({ unknown: r.unknown, evidence_at_ms: r.evidence_at_ms, requireEvidence: meta.requireEvidence === true }, nowMs);
      if (j.verdict === 'unknown') {
        r.kind = 'unknown';
        r.reason = `${j.why}: ${String(r.reason).split('\n')[0].slice(0, 200)}`;
        if (Number.isFinite(r.evidence_at_ms)) r.age_ms = nowMs - r.evidence_at_ms;
      } else if (Number.isFinite(r.evidence_at_ms)) {
        r.reason = `${r.reason}\n${tri.evidenceLine(r.evidence_source, r.evidence_at_ms, nowMs)}`;
      }
    }

    const file = stateFile(env, payload);
    const { readJsonFile, atomicWriteJson } = require('./live-session-lib.js');
    const d = decide(payload, results, readJsonFile(file));
    atomicWriteJson(file, { blocks: d.blocks, fingerprints: d.fingerprints || [], at: new Date().toISOString() });

    const at = new Date().toISOString();
    const task = deriveTaskId(env, payload);
    const session = typeof payload.session_id === 'string' ? payload.session_id : null;
    const base = { at, session, task, new_turn: d.newTurn, counter: d.blocks };
    const rows = [];
    for (const h of d.hits) {
      rows.push({ ...base, gate: h.stem, verdict: d.verdict === 'block' ? 'block' : 'release', reason: d.verdict === 'block' ? h.reason : (d.releaseWhy === 'dedup' ? 'dedup' : `cap(${MAX_BLOCKS}): ${h.reason}`), hits_in_stop: d.hits.length });
    }
    if (d.verdict !== 'release' || d.releaseWhy !== 'dedup') {
      for (const h of d.deduped || []) {
        rows.push({ ...base, gate: h.stem, verdict: 'release', reason: 'dedup', hits_in_stop: d.hits.length });
      }
    }
    for (const r of results.filter((x) => x.kind === 'error')) {
      if (r.timedOut && (MEMBER_TABLE.find((m) => m.stem === r.stem) || {}).cls === 'safety') {
        const reason = `unknown: ${r.stem} 逾時（${r.detail}）。狀態未知。請重讀或查 counts。`;
        rows.push({ ...base, gate: r.stem, verdict: 'unknown', reason });
        try {
          appendRow(patrolPath(env), { ts: at, gate: r.stem, seat: seatOf(env), task_id: task, reason, kind: 'unknown' });
        } catch (e) { notifyPatrol(env, r.stem, `unknown: ${e && e.message ? e.message : e}`, task); }
        continue;
      }
      notifyPatrol(env, r.stem, `member_failed: ${r.detail}`, task);
      rows.push({ ...base, gate: r.stem, verdict: 'release', reason: `member_error: ${r.detail}` });
    }
    for (const r of results.filter((x) => x.kind === 'unknown')) {
      rows.push({ ...base, gate: r.stem, verdict: 'unknown_allow', reason: `unknown_allow: ${r.reason}`, ...(Number.isFinite(r.age_ms) ? { age_ms: r.age_ms } : {}) });
    }
    if (d.hits.length === 0) rows.push({ ...base, gate: 'stop-aggregator', verdict: 'allow', reason: results.some((x) => x.kind === 'unknown') ? 'unknown_allow' : 'clean' });
    audit(env, rows);

    const out = d.output || passthrough(results);
    return { stdout: out ? `${JSON.stringify(out)}\n` : '', exit: 0 };
  } catch (e) {
    notifyPatrol(env, 'stop-aggregator', `aggregator_failed: ${e && e.message ? e.message : String(e)}`);
    return { stdout: '', exit: 0 };
  }
}

module.exports = { notifyPatrol, auditOverride, deriveTaskId, appendRow, seatOf, MEMBERS, MEMBER_TABLE, MAX_BLOCKS, CLASS_ORDER, decide, run, runMember, mergeReason, auditPath, patrolPath, acquireRollupLock, releaseRollupLock };
