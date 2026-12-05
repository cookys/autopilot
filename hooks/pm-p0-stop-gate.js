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
 * On a hit: one stdout JSON line {decision:"block", reason}. No stop_hook_active read and no private
 * block counter; the aggregator counts the block. Query failure (exit 3 incomplete, exit 4 unreadable,
 * timeout, other non-zero, bad JSON, non-array) is Stop-type unknown state: {decision:"block",
 * stop_unknown:true, reason} naming 狀態未知 and telling the seat to re-read or check counts. The
 * aggregator releases that block only at MAX_BLOCKS and then writes unknown_stop. Override
 * AUTOPILOT_PM_P0_STOP_GATE=off|0|false|no is audited. Always exits 0.
 * Node >= 20.10, built-ins only.
 */
const fs = require('fs');
const { execFile } = require('child_process');
const { appendRow, auditPath, notifyPatrol, auditOverride, deriveTaskId } = require('./stop-aggregator-lib.js');

const GATE = 'pm-p0-stop-gate';
const FLEET_TIMEOUT_CAP_MS = 5000;
const STALE_MS = 10 * 60 * 1000;
const ENDED = new Set(['done', 'cancelled', 'failed']);
const waitsOnPm = (w) => [...String(w || '').matchAll(/person:(\S+)/g)].some((m) => memberOf(m[1]) === 'pm--claude');

const memberOf = (a) => String(a || '').replace(/@.*$/, '').split('/').pop();

function fleetTimeoutMs(env) {
  const n = Number(env.AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS);
  if (Number.isFinite(n) && n > 0 && n < FLEET_TIMEOUT_CAP_MS) return n;
  return FLEET_TIMEOUT_CAP_MS;
}

function fleetJson(env) {
  return new Promise((resolveRaw) => {
    // Deadline independent of pipe closure: a descendant holding stdout open must not outlive the cap.
    const timer = setTimeout(() => resolveRaw({ ok: false, why: 'timeout' }), fleetTimeoutMs(env));
    const resolve = (v) => { clearTimeout(timer); resolveRaw(v); };
    execFile(env.FLEET_BIN || 'fleet', ['tasks', '--all', '--json'], {
      env, killSignal: 'SIGKILL', timeout: fleetTimeoutMs(env), maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      const code = err && Number.isInteger(err.code) ? err.code : (err ? null : 0);
      const tail = String(stderr || '').trim().split('\n').pop() || '';
      if (code === 3 || code === 4) { resolve({ ok: false, why: `exit ${code}${tail ? `: ${tail}` : ''}` }); return; }
      if (err) {
        resolve({ ok: false, why: err.killed ? 'timeout' : `exit ${err.code || err.message}` });
        return;
      }
      let json;
      try { json = JSON.parse(stdout); } catch { resolve({ ok: false, why: 'unparseable JSON' }); return; }
      if (!Array.isArray(json)) { resolve({ ok: false, why: 'not an array' }); return; }
      resolve({ ok: true, json });
    });
  });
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

/**
 * Pure. tasks: the fleet array. Returns the stalled in-scope rows
 * { task, lastIso, summary }. nowMs defaults to Date.now().
 */
function selectStalled(tasks, nowMs = Date.now()) {
  const out = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    if (t.priority !== 'P0') continue;
    if (!endedAtEmpty(t.ended_at_ms)) continue;
    if (typeof t.state !== 'string' || !t.state || ENDED.has(t.state)) continue;
    const wait = typeof t.waiting_on === 'string' ? t.waiting_on : '';
    if (memberOf(t.requester_addr) !== 'pm--claude' && !waitsOnPm(wait)) continue;
    const stamp = progressStamp(t);
    const dueMs = Date.parse(t.next_evidence_due);
    const duePast = Number.isFinite(dueMs) && dueMs < nowMs;
    const noTs = !stamp && !Number.isFinite(dueMs);
    const stale = Boolean(stamp) && (nowMs - stamp.ms > STALE_MS);
    if (!(duePast || stale || noTs)) continue;
    out.push({ task: t, lastIso: stamp ? stamp.iso : null, summary: summaryOf(t) });
  }
  return out;
}

function taskIdOf(t) {
  return t.id || t.task_id || '?';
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

function auditRow(env, payload, verdict, reason) {
  try {
    appendRow(auditPath(env), {
      at: new Date().toISOString(),
      session: typeof payload.session_id === 'string' ? payload.session_id : null,
      task: deriveTaskId(env, payload),
      gate: GATE,
      verdict,
      reason,
    });
  } catch (e) { notifyPatrol(env, GATE, `audit_write_failed: ${e && e.message}`); }
}

function blockUnknown(env, payload, why) {
  const reason = `狀態未知（${why}）。請重讀或查 counts。`;
  auditRow(env, payload, 'block', reason);
  return { decision: 'block', stop_unknown: true, reason };
}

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

  const st = await fleetJson(env);
  if (!st.ok) return blockUnknown(env, payload, st.why);
  const rows = selectStalled(st.json);
  if (rows.length === 0) return null;
  const reason = blockReason(rows);
  auditRow(env, payload, 'block', reason);
  return { decision: 'block', reason };
}

if (require.main === module) {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
  main(raw, process.env).then((out) => {
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exit(0);
  }).catch((e) => {
    const reason = `狀態未知（${e && e.message ? e.message : e}）。請重讀或查 counts。`;
    try { process.stdout.write(`${JSON.stringify({ decision: 'block', stop_unknown: true, reason })}\n`); } catch { /* ignore */ }
    process.exit(0);
  });
}

module.exports = { main, selectStalled, memberOf, fleetTimeoutMs, GATE };
