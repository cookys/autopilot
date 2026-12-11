#!/usr/bin/env node
'use strict';
/**
 * pm-tracker.js — read-only list of open tasks the PM seat asked for.
 *
 * Scope: requester member is pm--claude (override with --requester), AND
 * (origin starts with "operator" OR priority is P0), AND the task is not terminal.
 *
 * Progress (stall clock), newest wins, and nothing else:
 *   last_progress_at / last_progress_at_ms  — fleet's progress stamp (commit, update, state move)
 *   state_changed_at / state_changed_at_ms  — state change when the list row has it
 *   evidence_set_at / evidence_updated_at   — evidence terms changed (not the due instant)
 *   done_at_ms / result_at / result_reported_at / merged_at / committed_at — delivery or merge
 * Comments (comments[].at), snooze (snoozed_until / snooze_until) and extend (extended_at)
 * are not progress. updated_at is not used: on this fleet it moves when someone comments.
 * A missing stamp is "no substantive progress" (over the threshold, age 未知).
 * One `fleet tasks --all --json --open-only` supplies those fields. Per-task `fleet task show`
 * is the same record and would not finish inside the hook timeout, so it is not called.
 *
 * stdout of that list is written to a temp file. A pipe buffer (ENOBUFS around 1MB) must not
 * turn a full namespace into an empty "0 tasks" report.
 *
 * Thresholds: P0 1h, other operator tasks 4h (--p0-hours / --other-hours).
 * Sort: over threshold, then result_reported, then the rest, each by stall descending.
 * Text header (totals are the full set, even with --limit):
 *   PM-TRACKER total=<n> over=<n> awaiting_accept=<n> as_of=<ISO>
 * Unreadable fleet: `PM-TRACKER unavailable reason=<one line>` and exit 0. Never total=0 for that.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { bin } = require('./lib/fleet-task.js');

const TERMINAL = new Set(['done', 'failed', 'declined', 'cancelled', 'canceled', 'closed']);
const PROGRESS_KEYS = [
  'last_progress_at', 'last_progress_at_ms',
  'state_changed_at', 'state_changed_at_ms',
  'evidence_set_at', 'evidence_updated_at',
  'done_at_ms', 'result_at', 'result_reported_at', 'merged_at', 'committed_at',
];

function memberOf(addr) {
  const s = String(addr || '').trim();
  if (!s) return '';
  return s.split('/').pop().replace(/@.*$/, '');
}

function msOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

function progressMs(t) {
  let best = null;
  for (const k of PROGRESS_KEYS) {
    const n = msOf(t[k]);
    if (n != null && (best == null || n > best)) best = n;
  }
  return best;
}

function oneLine(s) {
  return String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function ageText(ms) {
  if (ms == null) return '未知';
  const m = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d) return `${d}d${h % 24}h`;
  if (h) return `${h}h${m % 60}m`;
  return `${m}m`;
}

function nextEvent(t) {
  const ev = msOf(t.next_evidence_due);
  const hd = msOf(t.hard_deadline);
  if (ev == null && hd == null) return '未寫';
  if (hd == null || (ev != null && ev <= hd)) return `next_evidence_due ${oneLine(t.next_evidence_due)}`;
  return `hard_deadline ${oneLine(t.hard_deadline)}`;
}

function waitingText(t) {
  const w = t.waiting_on;
  if (w == null || w === '') return '未寫';
  if (typeof w === 'string') return oneLine(w) || '未寫';
  try { return oneLine(JSON.stringify(w)) || '未寫'; } catch { return '未寫'; }
}

function stateText(t) {
  const state = oneLine(t.state || t.status || 'unknown') || 'unknown';
  const stage = oneLine(t.stage || t.phase || t.lease_phase || '');
  return stage ? `${state}/${stage}` : state;
}

function selectRows(tasks, { requester, p0Ms, otherMs, now }) {
  const want = memberOf(requester) || requester;
  const rows = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const state = String(t.state || t.status || '').toLowerCase();
    if (!state || TERMINAL.has(state)) continue;
    if (memberOf(t.requester_addr || t.requester || t.requester_member) !== want) continue;
    const origin = String(t.origin || '');
    const p0 = String(t.priority || '') === 'P0';
    if (!p0 && !origin.startsWith('operator')) continue;
    const id = oneLine(t.task_id || t.id);
    if (!id) continue;
    const at = progressMs(t);
    const stalled = at == null ? null : Math.max(0, now - at);
    const threshold = p0 ? p0Ms : otherMs;
    const over = stalled == null || stalled > threshold;
    const awaiting = state === 'result_reported';
    rows.push({
      id,
      assignee: memberOf(t.assignee_addr || t.assignee || t.held_by || t.holder) || '未寫',
      state: stateText(t),
      waiting_on: waitingText(t),
      stalled_ms: stalled,
      age: ageText(stalled),
      over,
      awaiting_accept: awaiting,
      next_event: nextEvent(t),
    });
  }
  rows.sort((a, b) => {
    const band = (r) => (r.over ? 0 : (r.awaiting_accept ? 1 : 2));
    const d = band(a) - band(b);
    if (d) return d;
    const as = a.stalled_ms == null ? Infinity : a.stalled_ms;
    const bs = b.stalled_ms == null ? Infinity : b.stalled_ms;
    if (bs !== as) return bs - as;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });
  return rows;
}

function unavailable(reason) {
  const line = oneLine(reason) || 'unknown';
  return { ok: false, text: `PM-TRACKER unavailable reason=${line}`, rows: [] };
}

function loadTasks(env, timeoutMs) {
  const cmd = bin(env);
  const outPath = path.join(os.tmpdir(), `pm-tracker-${process.pid}-${Date.now()}.out`);
  let fd;
  try {
    fd = fs.openSync(outPath, 'w', 0o600);
    const r = spawnSync(cmd, ['tasks', '--all', '--json', '--open-only'], {
      env,
      timeout: timeoutMs,
      stdio: ['ignore', fd, 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    });
    fs.closeSync(fd);
    fd = undefined;
    if (r.error) {
      const code = r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutMs}ms` : (r.error.code || r.error.message);
      return unavailable(code);
    }
    const stderr = oneLine(r.stderr || '');
    if (r.status !== 0) return unavailable(stderr || `exit ${r.status}`);
    let text = '';
    try { text = fs.readFileSync(outPath, 'utf8'); } catch (e) { return unavailable(e.code || e.message); }
    if (!text.trim()) return unavailable(stderr || 'empty stdout');
    let parsed;
    try { parsed = JSON.parse(text); } catch { return unavailable('unparsable json'); }
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.tasks)) {
      if (parsed.complete === false || parsed.error) return unavailable(oneLine(parsed.error) || 'incomplete task list');
      parsed = parsed.tasks;
    }
    if (!Array.isArray(parsed)) return unavailable('not an array');
    return { ok: true, tasks: parsed };
  } catch (e) {
    return unavailable(e.code || e.message);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(outPath); } catch { /* ignore */ }
  }
}

function renderText(rows, { now, limit }) {
  const over = rows.filter((r) => r.over).length;
  const awaiting = rows.filter((r) => r.awaiting_accept).length;
  const head = `PM-TRACKER total=${rows.length} over=${over} awaiting_accept=${awaiting} as_of=${new Date(now).toISOString()}`;
  const shown = Number.isInteger(limit) && limit >= 0 ? rows.slice(0, limit) : rows;
  const lines = shown.map((r) => [r.id, r.assignee, r.state, r.waiting_on, r.age, r.next_event].join('\t'));
  return [head, ...lines].join('\n') + '\n';
}

function run(opts = {}) {
  const env = opts.env || process.env;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 10000;
  const loaded = loadTasks(env, timeoutMs);
  if (!loaded.ok) return { exit: 0, text: `${loaded.text}\n`, json: null };
  const rows = selectRows(loaded.tasks, {
    requester: opts.requester || 'pm--claude',
    p0Ms: (Number.isFinite(opts.p0Hours) ? opts.p0Hours : 1) * 3600000,
    otherMs: (Number.isFinite(opts.otherHours) ? opts.otherHours : 4) * 3600000,
    now,
  });
  if (opts.json) return { exit: 0, text: `${JSON.stringify(rows)}\n`, rows };
  return { exit: 0, text: renderText(rows, { now, limit: opts.limit }), rows };
}

function hookText(opts = {}) {
  try {
    const r = run({ ...opts, limit: opts.limit == null ? 15 : opts.limit, timeoutMs: opts.timeoutMs || 10000, json: false });
    return String(r.text || '').replace(/\s*$/, '');
  } catch (e) {
    return `PM-TRACKER unavailable reason=${oneLine(e && e.message || e)}`;
  }
}

function parseArgs(argv) {
  const o = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--requester') o.requester = argv[++i];
    else if (a === '--p0-hours') o.p0Hours = Number(argv[++i]);
    else if (a === '--other-hours') o.otherHours = Number(argv[++i]);
    else if (a === '--now') o.now = Date.parse(argv[++i]);
    else if (a === '--timeout-ms') o.timeoutMs = Number(argv[++i]);
    else return { error: `unknown argument ${a}` };
  }
  if (o.limit != null && (!Number.isInteger(o.limit) || o.limit < 0)) return { error: '--limit needs a non-negative integer' };
  if (o.now != null && !Number.isFinite(o.now)) return { error: '--now needs an ISO time' };
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.error) { process.stderr.write(`${o.error}\n`); return 2; }
  const r = run(o);
  process.stdout.write(r.text);
  return r.exit;
}

module.exports = { run, hookText, selectRows, progressMs, main };

if (require.main === module) process.exit(main(process.argv.slice(2)));
