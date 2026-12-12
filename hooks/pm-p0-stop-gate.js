#!/usr/bin/env node
'use strict';
/**
 * pm-p0-stop-gate — Stop member of stop-aggregator (class consistency). The 2-block cap is the aggregator's.
 *
 * Failure it prevents: the PM seat ends a turn while a P0 task it owns, or that is waiting on the PM,
 * has gone quiet (no progress for 10 minutes, evidence due already past, or no timestamps at all).
 *
 * Source: one `fleet tasks --all --json` (array of task rows). In scope: priority === 'P0', not ended
 * (ended_at_ms empty and state not done|cancelled|failed), and (requester member is pm--claude, or
 * waiting_on matches /person:\S*pm--claude/). Stalled when the latest of last_progress_at and
 * comments[].at is older than 10 minutes, or next_evidence_due is in the past; no timestamps at all
 * counts as stalled. Missing priority is not P0, so it allows.
 *
 * Class: reminder (docs/dev/hook-gate-classes.md). It never blocks a Stop and writes nothing to stdout.
 * On a hit: the reason, ending with the evidence line (which read, at what time), goes to the session's advisory
 * queue (hooks/lib/tri-state.js hint; advisory-relay hands it over on the next UserPromptSubmit) and one audit row
 * `verdict: hint` is written. Same-state-once (PM ruling 01M9K9EM79K96S5PTNVZQ6WQER): the hit signature (sorted
 * `id:reason` parts, sha256[:16]) is compared with the last one sent for this session (fleet state dir, 0600);
 * a repeat writes one audit row `verdict: repeat_suppressed` and sends nothing. The 10-minute advisory-queue
 * dedupe below stays as a second layer.
 * Query failure (exit 3 incomplete, exit 4 unreadable, timeout, other non-zero, bad JSON, non-array) is unknown
 * state: the Stop is allowed and one audit row `verdict: unknown_allow` is written. The read is the shared
 * read cache (scripts/lib/fleet-read-cache.js); a warm entry is used directly and a cold read shares the
 * Stop reminder budget (hooks/lib/tri-state.js, AUTOPILOT_STOP_REMINDER_DEADLINE_MS, capped at 1 s). Override
 * AUTOPILOT_PM_P0_STOP_GATE=off|0|false|no is audited. Always exits 0.
 * Node >= 20.10, built-ins only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { appendRow, auditPath, notifyPatrol, auditOverride, deriveTaskId } = require('./stop-aggregator-lib.js');

const EVENT_TAIL = 512 * 1024;

function fleetStateDir(env = process.env) {
  const over = env.AUTOPILOT_FLEET_STATE_DIR;
  if (typeof over === 'string' && path.isAbsolute(over)) return over;
  const home = typeof env.HOME === 'string' && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  return path.join(home, '.local', 'state', 'fleet');
}

const GATE = 'pm-p0-stop-gate';
const FLEET_TIMEOUT_CAP_MS = 1000; // a reminder is not worth more of a Stop than this
const STALE_MS = 10 * 60 * 1000;
const ENDED = new Set(['done', 'cancelled', 'failed']);
const waitsOnPm = (w) => [...String(w || '').matchAll(/person:(\S+)/g)].some((m) => memberOf(m[1]) === 'pm--claude');

const memberOf = (a) => String(a || '').replace(/@.*$/, '').split('/').pop();

function fleetTimeoutMs(env) {
  const n = Number(env.AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS);
  if (Number.isFinite(n) && n > 0 && n < FLEET_TIMEOUT_CAP_MS) return n;
  return Math.min(FLEET_TIMEOUT_CAP_MS, require('./lib/tri-state.js').stopReminderLeftMs(env));
}

function fleetJson(env) {
  // Shared short-TTL single-flight read (scripts/lib/fleet-read-cache.js): a failed or incomplete (rc 3/4)
  // read is never cached and never served stale, so it stays 狀態未知 here.
  const frc = require('../scripts/lib/fleet-read-cache.js');
  const bin = env.FLEET_BIN || 'fleet';
  let r;
  if (env.AUTOPILOT_FLEET_READ_CACHE !== '0') {
    const hit = frc.peekEntry(['tasks', '--all', '--json'], { env, bin, ttlMs: frc.TTL_DEFAULT_MS });
    if (hit && hit.status === 0) r = { ok: true, stdout: hit.stdout, stderr: '', status: hit.status, ageMs: hit.ageMs, why: '' };
  }
  if (!r) {
    const ms = fleetTimeoutMs(env);
    if (!(ms > 0)) return Promise.resolve({ ok: false, why: 'timeout' });
    r = frc.cachedFleetRead(['tasks', '--all', '--json'], { bin, timeoutMs: ms, env, probeCapMs: Math.min(ms, frc.VERDICT_SOFT_MS), cut: true });
  }
  if (!r.ok) {
    if (r.status === 3 || r.status === 4) {
      const tail = String(r.stderr || '').trim().split('\n').pop() || '';
      return Promise.resolve({ ok: false, why: `exit ${r.status}${tail ? `: ${tail}` : ''}` });
    }
    return Promise.resolve({ ok: false, why: r.why === 'timeout' ? 'timeout' : (r.why === 'unparseable' ? 'unparseable JSON' : `exit ${r.status === null ? r.why : r.status}`) });
  }
  let json;
  try { json = JSON.parse(r.stdout); } catch { return Promise.resolve({ ok: false, why: 'unparseable JSON' }); }
  if (!Array.isArray(json)) return Promise.resolve({ ok: false, why: 'not an array' });
  return Promise.resolve({ ok: true, json, readAtMs: Date.now() - (Number.isFinite(r.ageMs) ? r.ageMs : 0) });
}

function endedAtEmpty(v) {
  return v == null || v === '';
}

function progressStamp(t) {
  const raw = [];
  if (typeof t.last_progress_at === 'string' && t.last_progress_at) raw.push(t.last_progress_at);
  if (Array.isArray(t.comments)) {
    for (const c of t.comments) {
      if (c && typeof c.at === 'string' && c.at) raw.push(c.at);
    }
  }
  let best = null;
  let bestMs = -Infinity;
  for (const s of raw) {
    const ms = Date.parse(s);
    if (Number.isFinite(ms) && ms >= bestMs) { bestMs = ms; best = s; }
  }
  return best ? { iso: best, ms: bestMs } : null;
}

function summaryOf(t) {
  let text = '';
  if (typeof t.progress === 'string') text = t.progress;
  else if (typeof t.last_progress === 'string') text = t.last_progress;
  const line = text.split('\n')[0].trim();
  return line.slice(0, 80);
}

function readLeaseProgress(env) {
  const out = new Map();
  let fd;
  try {
    fd = fs.openSync(path.join(fleetStateDir(env), 'agent-events.jsonl'), 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, EVENT_TAIL);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!e || e.state !== 'stage' || typeof e.task_id !== 'string' || !e.task_id) continue;
      if (typeof e.detail !== 'string' || (!e.detail.startsWith('progress:commit') && !e.detail.startsWith('progress:test'))) continue;
      const ms = Number.isFinite(e.ts) ? e.ts : Date.parse(e.ts);
      if (!Number.isFinite(ms)) continue;
      const prev = out.get(e.task_id);
      if (prev === undefined || ms > prev) out.set(e.task_id, ms);
    }
  } catch { /* absent or unreadable: fail-open */ } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return out;
}

/**
 * Pure. tasks: the fleet array. Returns the stalled in-scope rows
 * { task, lastIso, summary }. nowMs defaults to Date.now().
 */
function selectStalled(tasks, nowMs = Date.now(), leaseProgress = null) {
  const out = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    if (t.priority !== 'P0') continue;
    if (!endedAtEmpty(t.ended_at_ms)) continue;
    if (typeof t.state !== 'string' || !t.state || ENDED.has(t.state)) continue;
    const wait = typeof t.waiting_on === 'string' ? t.waiting_on : '';
    if (memberOf(t.requester_addr) !== 'pm--claude' && !waitsOnPm(wait)) continue;
    let stamp = progressStamp(t);
    const evMs = leaseProgress instanceof Map ? leaseProgress.get(taskIdOf(t)) : undefined;
    if (Number.isFinite(evMs) && (!stamp || evMs > stamp.ms)) {
      stamp = { iso: new Date(evMs).toISOString(), ms: evMs };
    }
    const dueMs = Date.parse(t.next_evidence_due);
    const duePast = Number.isFinite(dueMs) && dueMs < nowMs;
    const noTs = !stamp && !Number.isFinite(dueMs);
    const stale = Boolean(stamp) && (nowMs - stamp.ms > STALE_MS);
    if (!(duePast || stale || noTs)) continue;
    out.push({ task: t, lastIso: stamp ? stamp.iso : null, summary: summaryOf(t), reason: duePast ? 'due_past' : (stale ? 'stale' : 'no_ts') });
  }
  return out;
}

function taskIdOf(t) {
  return t.id || t.task_id || '?';
}

/**
 * Same-state-once (PM ruling 01M9K9EM79K96S5PTNVZQ6WQER): the signature of this run's hits — sorted
 * `id:reason` parts, sha256, first 16 hex — and the per-session last-sent signature, stored in a file under the
 * same fleet state directory fleetStateDir() uses (0600). Returns true when the reminder is suppressed because
 * the signature equals the last one sent for this session. Fail-open: any error counts as "changed".
 * reasonOf: how the row stalled, e.g. 'stale' | 'due_past' | 'no_ts'.
 */
function hitsSignature(rows, reasonOf) {
  const parts = rows.map(({ task: t }) => `${taskIdOf(t)}:${reasonOf(t)}`).sort();
  return crypto.createHash('sha256').update(parts.join(',')).digest('hex').slice(0, 16);
}

function repeatSuppressed(env, payload, sig) {
  try {
    const { sanitizeSessionId } = require('../scripts/lib/live-state-dir.js');
    const sid = sanitizeSessionId(typeof payload.session_id === 'string' ? payload.session_id : '');
    if (!sid) return false;
    const file = path.join(fleetStateDir(env), 'pm-p0-stop-gate', `${sid}.json`);
    // A missing / unreadable signature file is "never sent", not a failure: only a real write error is fail-open.
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { saved = null; }
    if (saved && saved.sig === sig) return true;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ sig, at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return false;
  } catch { return false; }
}

function blockReason(rows) {
  const lines = rows.map(({ task: t, lastIso, summary }) => {
    const when = lastIso || '無';
    const wait = typeof t.waiting_on === 'string' && t.waiting_on ? t.waiting_on : '無';
    const sum = summary || '無';
    return `- ${taskIdOf(t)} 最後進度 ${when} ${sum} waiting_on=${wait}`;
  });
  return `P0 停滯，本 turn 必須擇一：裁定、改派、預授 go、救席。\n${lines.join('\n')}`;
}

function auditRow(env, payload, verdict, reason, extra = {}) {
  try {
    appendRow(auditPath(env), {
      at: new Date().toISOString(),
      session: typeof payload.session_id === 'string' ? payload.session_id : null,
      task: deriveTaskId(env, payload),
      gate: GATE,
      verdict,
      reason,
      ...extra,
    });
  } catch (e) { notifyPatrol(env, GATE, `audit_write_failed: ${e && e.message}`); }
}

const EVIDENCE_SOURCE = 'fleet tasks --all --json（讀取快取）';

async function main(stdinText, env) {
  let payload = {};
  try {
    const p = JSON.parse(stdinText || '{}');
    if (p && typeof p === 'object' && !Array.isArray(p)) payload = p;
  } catch { /* non-object payload: still a PM seat check below */ }
  const flag = String(env.AUTOPILOT_PM_P0_STOP_GATE || '').trim();
  if (/^(off|0|false|no)$/i.test(flag)) {
    auditOverride(env, GATE, `env AUTOPILOT_PM_P0_STOP_GATE=${flag}`, payload.session_id, deriveTaskId(env, payload));
    return null;
  }
  const addr = String(env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || '').trim();
  if (memberOf(addr) !== 'pm--claude') return null;

  const tri = require('./lib/tri-state.js');
  const st = await fleetJson(env);
  // Unknown: allow and log. Never a block (tri-state).
  if (!st.ok) { auditRow(env, payload, 'unknown_allow', `unknown_allow: ${st.why}`); return null; }
  const nowMs = Date.now();
  if (!tri.fresh(st.readAtMs, nowMs)) { auditRow(env, payload, 'unknown_allow', 'unknown_allow: read older than 60 s', { age_ms: nowMs - st.readAtMs }); return null; }
  const rows = selectStalled(st.json, nowMs, readLeaseProgress(env));
  if (rows.length === 0) return null;
  // Same-state-once (PM ruling): signature compared FIRST; the 10-minute advisory-queue dedupe stays as-is.
  const sig = hitsSignature(rows, (r) => r.reason);
  if (repeatSuppressed(env, payload, sig)) {
    auditRow(env, payload, 'repeat_suppressed', `repeat_suppressed: ${sig}`, { sig });
    return null;
  }
  const reason = `${blockReason(rows)}\n${tri.evidenceLine(EVIDENCE_SOURCE, st.readAtMs, nowMs)}`;
  const queued = tri.hint(env, { session: payload.session_id, gate: GATE, text: `[P0 提醒，不擋停] ${reason}`, key: rows.map((r) => taskIdOf(r.task)).sort().join(',') });
  auditRow(env, payload, 'hint', reason, { hint: queued, evidence_at_ms: st.readAtMs });
  return null;
}

if (require.main === module) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  const env = process.env;
  main(raw, env).then((out) => {
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exit(0);
  }).catch((e) => {
    try { require('./lib/tri-state.js').auditUnknownAllow(env, GATE, e && e.message ? e.message : String(e)); } catch { /* ignore */ }
    process.exit(0);
  });
}

module.exports = { main, selectStalled, memberOf, fleetTimeoutMs, GATE, hitsSignature, repeatSuppressed };
