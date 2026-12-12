#!/usr/bin/env node
'use strict';
/**
 * pm-backlog-stop-gate — Stop member (M1, plan pm:knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M1), class
 * `backlog`, last member of hooks/stop-aggregator-lib.js.
 *
 * Failure it prevents: the PM seat ends a turn while tasks it requested sit RED (stuck, overdue, or result_reported
 * waiting for accept/reject) with nothing done about them, so the backlog rots silently.
 *
 * Source: `fleet pm status --json` -> projects[].tasks[] {id, short_id, title, state, owner, overdue, stuck,
 * waiting_on, last_progress_at_ms, next_evidence_due_ms}. There is no requester field there, so each RED task is read
 * with `fleet task show <id> --json` and is in scope only when its requester member is this PM seat.
 * RED = state stuck | result_reported, or the overdue / stuck boolean flag (flags co-exist with state waiting/running).
 *
 * Effective disposition since the task went RED (red_since): the PM extended its evidence or deadline, reassigned it
 * (owner differs from the owner seen at red_since) or wrote a typed waiting_on (differs from the one seen at red_since).
 * Accept / reject / cancel take the task out of RED by themselves. Nudges and comments do not count. red_since is kept
 * per task in a state file and restarts when a waiting_on is cleared.
 *
 * G6 additions (plan project/plans/2026-12-04-g6-leak-gates.md, P3):
 *  - sample 5(a) `wait_untyped`: a waiting task is RED unless waiting_on is typed AND (the type is a self-triggering event
 *    task|card|msg|message, OR next_evidence_due is in the future). external/resource/person/operator/host/time waits need a
 *    future due. It stays RED until the invariant holds or the task leaves waiting: extend / reassign alone do not release it.
 *  - sample 1 ask source: an askpm.jsonl ask older than 30 min (and younger than the 14-day archive window) with no
 *    disposition row (pm-ask close|progress|supersede) is RED, whatever the fleet status says. Read straight from the ask log.
 *
 * Latency: `pm status` and each RED task's `task show` go through the shared read cache (scripts/lib/fleet-read-cache.js;
 * no direct spawn in this hook). A `task show` result is also kept in the state file and
 * reused while its status-row signature (state/owner/waiting_on/flags/last_progress/next_evidence_due) is unchanged and < 10 min old.
 * At most MAX_SHOWS (25) RED rows are inspected; a larger RED set is named as `另有 N 張未檢`.
 *
 * Class: reminder (docs/dev/hook-gate-classes.md). It never blocks a Stop. Only the PM seat is checked. An operator-typed
 * turn gets a systemMessage; a fleet wake-up turn gets the list as a hint in the session's advisory queue
 * (hooks/lib/tri-state.js hint: handed over by advisory-relay on the next UserPromptSubmit), ending with the
 * evidence line (which read, at what time). Same-state-once (PM ruling 01M9K9EM79K96S5PTNVZQ6WQER): the hit
 * signature (sorted `id:reason` parts, sha256[:16]) is compared with the last one sent for this session (seat
 * state file, 0600); a repeat writes one audit row `verdict: repeat_suppressed` and sends nothing.
 * Unknown state (exit 3 incomplete / exit 4 unreadable, timeout, bad JSON, missing projects[], an unread task show):
 * the Stop is allowed and one audit row `verdict: unknown_allow` is written. Open asks come from the local ask log,
 * not the hub, so they are still hinted when the hub is unreadable.
 * Override: AUTOPILOT_PM_BACKLOG_GATE=off|0|false|no (audited on every skip).
 * Node >= 20.10, built-ins only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appendRow, auditPath, notifyPatrol, auditOverride, deriveTaskId } = require('./stop-aggregator-lib.js');

const GATE = 'pm-backlog-stop-gate';
// Shared cold-read deadline across all Stop reminders (hooks/lib/tri-state.js, AUTOPILOT_STOP_REMINDER_DEADLINE_MS);
// AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS overrides (tests).
let fleetBudgetEnd = null;
/** Ms left of the shared fleet budget (started by the first read); <= 0 means spent: the read counts as a timeout. */
function fleetLeftMs(env) {
  if (fleetBudgetEnd === null) {
    const over = Number(env.AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS);
    fleetBudgetEnd = Number.isFinite(over) && over > 0
      ? Date.now() + over
      : require('./lib/tri-state.js').stopReminderDeadline(env);
  }
  return fleetBudgetEnd - Date.now();
}
const MAX_SHOWS = 25;
const SHOW_REUSE_MS = 10 * 60 * 1000; // a cached task-show result is re-read after this even when the status row is unchanged
const TYPED_WAIT = /^(task|card|msg|message|external|resource|person|operator|host|time):\S/;
const SELF_TRIGGER_WAIT = /^(task|card|msg|message):\S/; // an event that fires by itself; every other type needs a future next_evidence_due
const ASK_GRACE_MS = 30 * 60 * 1000;
const ASK_ARCHIVE_MS = 14 * 24 * 3600 * 1000;

/** sample 5(a): waiting without a typed, self-triggering waiting_on or a future next_evidence_due. */
function isWaitUntyped(t, nowMs = Date.now()) {
  if (t.state !== 'waiting') return false;
  const wait = typeof t.waiting_on === 'string' ? t.waiting_on : '';
  if (!TYPED_WAIT.test(wait)) return true;
  if (SELF_TRIGGER_WAIT.test(wait)) return false;
  return !(Number.isFinite(t.next_evidence_due_ms) && t.next_evidence_due_ms > nowMs);
}
const isRed = (t, nowMs = Date.now()) => t.state === 'stuck' || t.state === 'result_reported' || t.overdue === true || t.stuck === true || isWaitUntyped(t, nowMs);

/** sample 1: open asks (no disposition row) older than 30 min. asks: pm-ask loadState().asks entries; disposed: Set of ask_id. */
function openAsks({ asks, disposed, nowMs }) {
  return asks.filter((e) => {
    if (disposed.has(e.row.ask_id)) return false;
    const ts = Date.parse(e.row.at);
    return Number.isFinite(ts) && nowMs - ts > ASK_GRACE_MS && nowMs - ts < ASK_ARCHIVE_MS;
  });
}
/** Status-row fields that move when a task is touched; a cached `task show` is reused only while this signature is unchanged. */
const rowSig = (t) => JSON.stringify([t.state, t.owner, t.waiting_on, t.overdue, t.stuck, t.last_progress_at_ms, t.next_evidence_due_ms]);
const memberOf = (a) => String(a || '').replace(/@.*$/, '').split('/').pop();

function fleetJson(env, args, scope) {
  const frc = require('../scripts/lib/fleet-read-cache.js');
  const bin = env.FLEET_BIN || 'fleet';
  // `pm status` is the per-Stop list read: shared short-TTL single-flight cache. Failed reads are never cached or served stale.
  if (args[0] === 'pm') {
    let r;
    if (env.AUTOPILOT_FLEET_READ_CACHE !== '0' && scope) {
      const hit = frc.peekEntry(args, { env, bin, scope, ttlMs: frc.TTL_DEFAULT_MS });
      if (hit && hit.status === 0) r = { ok: true, stdout: hit.stdout, stderr: '', status: hit.status, ageMs: hit.ageMs, why: '' };
    }
    if (!r) {
      const leftMs = fleetLeftMs(env);
      if (!(leftMs > 0)) return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: timeout` });
      r = frc.cachedFleetRead(args, { bin, timeoutMs: leftMs, env, scope, probeCapMs: Math.min(leftMs, frc.VERDICT_SOFT_MS), cut: true });
    }
    if (r.ok) {
      try { return Promise.resolve({ ok: true, json: JSON.parse(r.stdout), readAtMs: Date.now() - (Number.isFinite(r.ageMs) ? r.ageMs : 0) }); } catch { return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: unparseable JSON` }); }
    }
    const tail = String(r.stderr || '').trim().split('\n').pop() || '';
    if (r.status === 3 || r.status === 4) return Promise.resolve({ ok: false, incomplete: true, why: `exit ${r.status}${tail ? `: ${tail}` : ''}` });
    return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: ${r.why === 'timeout' ? 'timeout' : r.why}` });
  }
  // `task show`: the same read cache, 5 s entry per task id (one spawn per id across the hooks of a Stop). Exit 3/4 and a
  // failed read are never cached, so a truncated answer is never read as "no RED".
  let r;
  if (env.AUTOPILOT_FLEET_READ_CACHE !== '0') {
    const hit = frc.peekEntry(args, { env, bin, ttlMs: 5000 });
    if (hit && hit.status === 0) r = { ok: true, stdout: hit.stdout, stderr: '', status: hit.status, ageMs: hit.ageMs, why: '' };
  }
  if (!r) {
    const leftMs = fleetLeftMs(env);
    if (!(leftMs > 0)) return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: timeout` });
    r = frc.cachedFleetRead(args, { bin, timeoutMs: leftMs, env, shortTtlMs: 5000, maxBuffer: 32 * 1024 * 1024, probeCapMs: Math.min(leftMs, frc.VERDICT_SOFT_MS), cut: true });
  }
  if (r.ok) {
    try { return Promise.resolve({ ok: true, json: JSON.parse(r.stdout) }); } catch { return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: unparseable JSON` }); }
  }
  const tail = String(r.stderr || '').trim().split('\n').pop() || '';
  if (r.status === 3 || r.status === 4) return Promise.resolve({ ok: false, incomplete: true, why: `exit ${r.status}${tail ? `: ${tail}` : ''}` });
  return Promise.resolve({ ok: false, why: `${args.slice(0, 2).join(' ')}: ${r.why === 'timeout' ? 'timeout' : r.why}` });
}

const ASK_HOW = 'ask_open：操作員來話超過 30 分鐘沒處置，開單後 node scripts/pm-ask.js progress <ask_id> --task <單號>（單須為本席開、晚於 ask），或 close --evidence <repo>@<sha>。';
const EVIDENCE_SOURCE = 'fleet pm status --json（讀取快取）';

/** Unknown fleet state: allow the Stop, write one unknown_allow audit row. Open asks (local log) are still hinted. */
function unknownAllow(env, payload, why, staleAsks = []) {
  auditRow(env, payload, 'unknown_allow', `unknown_allow: ${why}`);
  if (staleAsks.length) {
    const askList = staleAsks.map((e) => `- ask ${e.row.ask_id} [ask_open] ${String(e.row.text || '').replace(/\s+/g, ' ').trim().slice(0, 60)}`);
    const text = `[PM 積單提醒，不擋停] 來話未處置（hub 狀態未知：${why}）：\n${askList.join('\n')}\n${ASK_HOW}`;
    const queued = require('./lib/tri-state.js').hint(env, { session: payload.session_id, gate: GATE, text, key: `asks:${staleAsks.map((e) => e.row.ask_id).sort().join(',')}` });
    auditRow(env, payload, 'hint', `ask_open x${staleAsks.length}`, { hint: queued, asks: staleAsks.map((e) => e.row.ask_id) });
  }
  return null;
}

/** red_since for a task seen RED for the first time: the best evidence of when it turned RED, never later than now. */
function redSinceGuess(t, nowMs) {
  const cands = [];
  if (t.overdue === true && Number.isFinite(t.next_evidence_due_ms)) cands.push(t.next_evidence_due_ms);
  if (t.state === 'result_reported' && Number.isFinite(t.last_progress_at_ms)) cands.push(t.last_progress_at_ms);
  return Math.min(nowMs, cands.length ? Math.min(...cands) : nowMs);
}

/**
 * Pure. tasks: status tasks; shows: { id: task-show json | null }; prev: { id: {red_since_ms, owner, waiting_on} };
 * me: this seat's member name. Returns { next (state to save), open: [{task, why}], disposed: [{task, how}] }.
 */
function evaluate({ tasks, shows, prev, me, nowMs }) {
  const next = {};
  const open = [];
  const disposed = [];
  for (const t of tasks) {
    if (!isRed(t, nowMs)) continue;
    const show = shows[t.id];
    if (!show || memberOf(show.requester) !== me) continue; // not this PM's task (or unreadable: patrol noted by caller)
    if (t.state === 'result_reported' && show.state && show.state !== 'result_reported') continue; // hub sync drift: the live task is already accepted/done/cancelled, so it is not a backlog item
    const old = prev && prev[t.id];
    const wait = typeof t.waiting_on === 'string' && t.waiting_on ? t.waiting_on : null;
    let rec = old && Number.isFinite(old.red_since_ms) ? old : null;
    if (rec && rec.waiting_on && !wait) rec = null; // waiting_on cleared: the clock restarts
    if (!rec) rec = { red_since_ms: redSinceGuess(t, nowMs), owner: t.owner || null, waiting_on: wait };
    next[t.id] = rec;
    const since = rec.red_since_ms;
    const ext = [...(show.evidence_extensions || []), ...(show.deadline_extensions || [])]
      .find((x) => x && Number.isFinite(x.at_ms) && x.at_ms >= since && memberOf(x.by) === me);
    let how = null;
    if (isWaitUntyped(t, nowMs)) { open.push({ task: t, why: 'wait_untyped' }); continue; } // only fixing the wait itself releases it
    if (ext) how = 'extend/reschedule';
    else if (rec.owner && t.owner && t.owner !== rec.owner) how = 'reassign';
    else if (wait && TYPED_WAIT.test(wait) && wait !== rec.waiting_on) how = 'typed waiting_on';
    if (how) disposed.push({ task: t, how }); else open.push({ task: t, why: t.state === 'result_reported' ? 'result_reported' : [t.overdue === true && 'overdue', (t.stuck === true || t.state === 'stuck') && 'stuck'].filter(Boolean).join('+') });
  }
  return { next, open, disposed };
}

function isFleetWake(transcriptPath) {
  let raw;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try { const size = fs.fstatSync(fd).size; const len = Math.min(size, 524288); const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, size - len); raw = b.toString('utf8'); } finally { fs.closeSync(fd); }
  } catch { return null; }
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].trim()) continue;
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    const role = e && (e.type || (e.message && e.message.role));
    if (role !== 'user') continue;
    const c = e.message && e.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
    if (!text.trim()) continue;
    return /<channel\b[^>]*\bsource="fleet"/.test(text);
  }
  return null;
}

function stateFile(env, seat) {
  const { liveBase } = require('./live-session-lib.js');
  return path.join(liveBase(), 'pm-backlog-gate', `${String(seat).replace(/[^A-Za-z0-9._-]/g, '_')}.json`);
}

/** Same-state-once signature: sorted hit parts (`id:reason`, `ask:<id>`, `unseen:<n>`), sha256, first 16 hex. */
function hitsSignature(parts) {
  return crypto.createHash('sha256').update([...parts].sort().join(',')).digest('hex').slice(0, 16);
}

/**
 * Same-state-once: the signature of this run's hits (sorted `id:reason` parts, sha256, first 16 hex) and the
 * per-session last-sent signature, kept in the seat state file (the directory stateFile() already uses, 0600).
 * Returns true when the reminder is suppressed (same signature as the last one sent). Fail-open: any error
 * counts as "changed", so the reminder is still sent.
 */
function repeatSuppressed(env, payload, seat, sig) {
  try {
    const lib = require('./live-session-lib.js');
    const file = stateFile(env, seat);
    const saved = lib.readJsonFile(file) || {};
    const last = saved.last_remind_sig;
    const sid = typeof payload.session_id === 'string' && payload.session_id ? payload.session_id : null;
    if (last && sid && last.session_id === sid && last.sig === sig) return true;
    lib.atomicWriteJson(file, { ...saved, last_remind_sig: { sig, session_id: sid, at: new Date().toISOString() } });
    return false;
  } catch { return false; }
}

function auditRow(env, payload, verdict, reason, extra = {}) {
  try {
    appendRow(auditPath(env), { at: new Date().toISOString(), session: typeof payload.session_id === 'string' ? payload.session_id : null, task: deriveTaskId(env, payload), gate: GATE, verdict, reason, ...extra });
  } catch (e) { notifyPatrol(env, GATE, `audit_write_failed: ${e && e.message}`); }
}

async function main(stdinText, env) {
  fleetBudgetEnd = null; // one fleet budget per evaluation
  let payload = {};
  try { const p = JSON.parse(stdinText || '{}'); if (p && typeof p === 'object' && !Array.isArray(p)) payload = p; } catch { /* treated as a non-PM payload below */ }
  const flag = String(env.AUTOPILOT_PM_BACKLOG_GATE || '').trim();
  if (/^(off|0|false|no)$/i.test(flag)) { auditOverride(env, GATE, `env AUTOPILOT_PM_BACKLOG_GATE=${flag}`, payload.session_id, deriveTaskId(env, payload)); return null; }
  const addr = String(env.AUTOPILOT_FLEET_ADDRESS || env.FLEET_ADDRESS || '').trim();
  if (memberOf(addr) !== 'pm--claude') return null; // only the PM seat is gated

  const me = memberOf(addr);
  const staleAsks = readOpenAsks(env, payload);
  const st = await fleetJson(env, ['pm', 'status', '--json'], addr);
  const statusTasks = st.ok && st.json && Array.isArray(st.json.projects) ? st.json.projects.flatMap((p) => (Array.isArray(p.tasks) ? p.tasks : [])) : null;
  if (!st.ok || statusTasks === null) {
    return unknownAllow(env, payload, st.ok ? 'status JSON has no projects[]' : st.why, staleAsks);
  }
  const tri = require('./lib/tri-state.js');
  if (!tri.fresh(st.readAtMs)) return unknownAllow(env, payload, 'pm status read older than 60 s', staleAsks);
  const tasks = statusTasks;

  const redAll = tasks.filter((t) => isRed(t));
  const unseen = redAll.length > MAX_SHOWS ? redAll.length - MAX_SHOWS : 0;
  const red = redAll.slice(0, MAX_SHOWS);
  const file = stateFile(env, me);
  const lib = require('./live-session-lib.js');
  const saved = lib.readJsonFile(file) || {};
  const prev = saved.tasks || {};
  const cache = saved.shows && typeof saved.shows === 'object' ? saved.shows : {};
  const nowMs = Date.now();
  const shows = {};
  const nextCache = {};
  let incompleteShow = null;
  // 即時，因為 task show 不帶 --max-age，RED 判決要看當下單內容；同一次執行對同一個 task id 只讀一次。
  const showOnce = new Map();
  await Promise.all(red.map(async (t) => {
    const sig = rowSig(t);
    const c = cache[t.id];
    if (c && c.sig === sig && c.show && Number.isFinite(c.at_ms) && nowMs - c.at_ms >= 0 && nowMs - c.at_ms < SHOW_REUSE_MS) { shows[t.id] = c.show; nextCache[t.id] = c; return; }
    if (!showOnce.has(t.id)) showOnce.set(t.id, fleetJson(env, ['task', 'show', t.id, '--json']));
    const r = await showOnce.get(t.id);
    // Timeout, buffer overflow, bad JSON, and exit 3/4 are all an unread show. Do not evaluate past them.
    if (!(r.ok && r.json && typeof r.json === 'object')) {
      incompleteShow = incompleteShow || r.why || r.incomplete || 'task show failed';
      shows[t.id] = null;
      notifyPatrol(env, GATE, `task show ${t.short_id || t.id}: ${r.why || 'bad JSON'}`, t.id);
      return;
    }
    shows[t.id] = r.json;
    nextCache[t.id] = { sig, at_ms: nowMs, show: r.json };
  }));
  if (incompleteShow) return unknownAllow(env, payload, incompleteShow, staleAsks);

  const ev = evaluate({ tasks: red, shows, prev, me, nowMs });
  // Preserve last_remind_sig (same-state-once): this write replaces the whole seat file, and repeatSuppressed()
  // reads it right after — dropping the field here would suppress nothing.
  try { lib.atomicWriteJson(file, { tasks: ev.next, shows: nextCache, at: new Date().toISOString(), ...(saved.last_remind_sig ? { last_remind_sig: saved.last_remind_sig } : {}) }); } catch (e) { notifyPatrol(env, GATE, `state_write_failed: ${e && e.message}`); }
  if (ev.open.length === 0 && staleAsks.length === 0 && unseen === 0) return null;

  const taskList = ev.open.map(({ task: t, why }) => `- ${t.short_id || t.id} [${why}] ${String(t.title || '').slice(0, 80)} (owner ${memberOf(t.owner)})`);
  const askList = staleAsks.map((e) => `- ask ${e.row.ask_id} [ask_open] ${String(e.row.text || '').replace(/\s+/g, ' ').trim().slice(0, 60)}`);
  const unseenNote = unseen > 0 ? `另有 ${unseen} 張未檢` : '';
  const list = [...taskList, ...askList, ...(unseenNote ? [unseenNote] : [])].join('\n');
  const nOpen = ev.open.length + staleAsks.length;
  const how = `處置方式（催促和留言不算）：fleet task accept|reject <id>、extend / evidence --due / deadline 改期、cancel、reassign 並給新 due，或寫帶型別的 waiting_on（fleet task waiting-on <id> <typed>）。${ev.open.some((o) => o.why === 'wait_untyped') ? 'wait_untyped：waiting 要帶 task:/card:/msg: 型別的 waiting_on，或 external:/resource: 等型別加未來的 next_evidence_due；改期或換手不放行。' : ''}${staleAsks.length ? ASK_HOW : ''}`;
  // Same-state-once (PM ruling 01M9K9EM79K96S5PTNVZQ6WQER): signature = sorted `id:reason` hit parts (asks and
  // the uninspected count included), sha256, first 16 hex. Same signature as this session's last sent reminder:
  // audit-only row `repeat_suppressed`, no hint, no stdout. The signature is compared on both turn shapes; the
  // seat state file (same directory and writer as red_since / shows) carries it, 0600.
  const sig = hitsSignature([...ev.open.map((o) => `${o.task.id}:${o.why}`), ...staleAsks.map((e) => `ask:${e.row.ask_id}`), `unseen:${unseen}`]);
  if (repeatSuppressed(env, payload, me, sig)) {
    auditRow(env, payload, 'repeat_suppressed', `repeat_suppressed: ${sig}`, { sig, tasks: ev.open.map((o) => o.task.id), asks: staleAsks.map((e) => e.row.ask_id) });
    return null;
  }
  const wake = isFleetWake(payload.transcript_path);
  if (wake !== true) {
    auditRow(env, payload, 'remind', `operator turn: ${nOpen} RED items`, { tasks: ev.open.map((o) => o.task.id), asks: staleAsks.map((e) => e.row.ask_id) });
    return { systemMessage: `PM 積單提醒：${nOpen} 件自己名下的單或來話處於 RED、尚無處置。\n${list}\n${how}` };
  }
  // Fleet wake-up turn: a hint for the next turn, never a block (reminder class).
  const head = nOpen === 0 ? `PM 名下 RED 未檢完：\n${list}` : `PM 名下有 ${nOpen} 件 RED 沒有處置：\n${list}`;
  const reason = `${head}\n${how}${acceptDrain(env, ev.open)}\n${tri.evidenceLine(EVIDENCE_SOURCE, st.readAtMs)}`;
  const key = [...ev.open.map((o) => `${o.task.id}:${o.why}`), ...staleAsks.map((e) => `ask:${e.row.ask_id}`), `unseen:${unseen}`].sort().join(',');
  const queued = tri.hint(env, { session: payload.session_id, gate: GATE, text: `[PM 積單提醒，不擋停] ${reason}`, key });
  auditRow(env, payload, 'hint', `wake turn: ${nOpen} RED items`, { hint: queued, evidence_at_ms: st.readAtMs, tasks: ev.open.map((o) => o.task.id), asks: staleAsks.map((e) => e.row.ask_id) });
  return null;
}

/** Open asks from the askpm log (sample 1); [] when the log is absent or unreadable (fail-open + audit row on error). */
function readOpenAsks(env, payload) {
  try {
    const { loadState } = require('../scripts/pm-ask.js');
    const { asks, disposed } = loadState({ AUTOPILOT_STATE_DIR: env.AUTOPILOT_STATE_DIR, XDG_STATE_HOME: env.XDG_STATE_HOME, HOME: env.HOME });
    return openAsks({ asks, disposed, nowMs: Date.now() });
  } catch (e) { auditRow(env, payload, 'release', `fail_open: ask log: ${e && e.message}`); return []; }
}

/** > 5 result_reported tasks: scripts/pm-accept-drain.sh splits them into <= 8 queues and prints the Agent calls to open. '' otherwise or on any failure. */
function acceptDrain(env, open) {
  try {
    const ids = open.filter((o) => o.why === 'result_reported').map((o) => o.task.id);
    if (ids.length <= 5) return '';
    const script = path.join(__dirname, '..', 'scripts', 'pm-accept-drain.sh');
    const r = require('child_process').spawnSync('bash', [script, '--ids-stdin'], { input: ids.join('\n'), encoding: 'utf8', timeout: 1000, killSignal: 'SIGKILL', env });
    if (r.status !== 0 || !r.stdout) return '';
    const out = r.stdout.trim();
    const drift = out.split('\n').filter((l) => l.startsWith('sync_drift:')).join('\n');
    if (!/^drain:/m.test(out)) return drift ? `\n${drift}（hub 同步落差：這些單已不是 result_reported，不算積壓）` : '';
    return `\n待驗收積壓超過 5 張，直接開下列 Agent（每份佇列一個，並行）：\n${out}`;
  } catch { return ''; }
}

if (require.main === module) {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch { /* empty */ }
  main(input, process.env).then((out) => { if (out) fs.writeSync(1, `${JSON.stringify(out)}\n`); process.exitCode = 0; }, (e) => {
    notifyPatrol(process.env, GATE, `gate_failed: ${e && e.message}`); process.exitCode = 0;
  });
}
module.exports = { evaluate, isRed, isWaitUntyped, openAsks, isFleetWake, redSinceGuess, main, hitsSignature };
