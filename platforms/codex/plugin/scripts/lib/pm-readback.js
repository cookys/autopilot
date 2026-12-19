'use strict';

/**
 * pm-readback — compaction epoch and read-back credentials for the PM tracking-loss plan v3, M2 (C1).
 * Fleet-Task 01M8NBBPZ1E5H01C4AD0X41TD6.
 *
 * Failure it prevents: after a context compaction a seat cancels/accepts/rejects a task from a stale summary,
 * without having read its current state (next_step, waiting_on, unchecked items, latest comments), so open
 * conditions are lost. A credential is `(epoch, task id, version)`; it is recorded only by scripts/pm-task-readback.js
 * after `fleet task show --json` succeeded and its text was printed into the session.
 *
 * The gate that consumed those credentials, hooks/pm-terminal-call-guard.js, was retired 2026-12-20 (hangar block
 * audit: 304 false blocks, no real catch). Nothing reads a credential any more, so this store is write-only — a
 * candidate for retirement once the lane that owns pm-readback says so. The read-back CLI stays as the
 * operator-facing way to print a task's current state.
 *
 * State lives in the live (tmpfs) dir under pm-readback/, keyed by session id: <sid>.json = { epoch, creds }.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { resolveLiveDir, sanitizeSessionId } = require('./live-state-dir.js');

const MAX_BATCH = 8;

// An empty id has no key: callers must treat it as "cannot bind a credential", never fold it into a shared bucket.
function sessionKey(sid) {
  const raw = sid || process.env.CLAUDE_CODE_SESSION_ID || '';
  return raw ? sanitizeSessionId(raw) : '';
}

function stateFile(sid, env = process.env) {
  const base = resolveLiveDir({ env });
  const dir = path.join(typeof base === 'string' ? base : base.base, 'pm-readback');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${sessionKey(sid)}.json`);
}

function load(sid, env) {
  try { return JSON.parse(fs.readFileSync(stateFile(sid, env), 'utf8')); } catch { return { epoch: 0, creds: {} }; }
}

function save(sid, state, env) {
  const file = stateFile(sid, env);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// SessionStart(compact): a new epoch invalidates every earlier credential.
function bumpEpoch(sid, env) {
  const s = load(sid, env);
  save(sid, { epoch: (s.epoch || 0) + 1, creds: {} }, env);
}

function recordCred(sid, id, version, env) {
  const s = load(sid, env);
  s.creds[id] = { epoch: s.epoch || 0, version };
  save(sid, s, env);
}

function hasCred(sid, id, env) {
  const s = load(sid, env);
  const c = s.creds[id];
  return c && c.epoch === (s.epoch || 0) ? c.version : null;
}

const isSystem = (c) => !c || !c.author || c.author.member === 'courier' || c.author.courier === 'courier' || c.author.member === 'fleet';

// Fingerprint of what a decision on the task depends on. A change in any of these is a new version.
function version(task) {
  const open = (task.done_when_items || []).filter((i) => !i.checked).map((i) => i.id || i.text || i);
  const pick = {
    state: task.state, next_step: task.next_step, progress: task.progress, waiting_on: task.waiting_on,
    due: task.next_evidence_due, done_when: task.done_when, open,
    comments: (task.comments || []).map((c) => c.id),
  };
  // A non-null degraded_reason is a new version, so a credential taken before the degradation no longer matches.
  if (task.degraded_reason != null) pick.degraded_reason = task.degraded_reason;
  return crypto.createHash('sha256').update(JSON.stringify(pick)).digest('hex').slice(0, 16);
}

// Non-null degraded_reason: the show payload is not a read. Empty string is still non-null.
function degradedWhy(task) {
  if (!task || task.degraded_reason == null) return '';
  return `降級未讀：${task.degraded_reason}`;
}

// Every comment whose text starts with one of these, system authors included. Full text, no length cap.
function extendTexts(comments) {
  return (comments || [])
    .filter((c) => /^\[extend:(?:ask|scope-add)\]/.test(String(c && c.text || '')))
    .map((c) => String(c.text));
}

function summarize(task) {
  const human = (task.comments || []).filter((c) => !isSystem(c));
  const last3 = human.slice(-3);
  const open = (task.done_when_items || []).filter((i) => !i.checked);
  const lines = [
    `## ${task.task_id} [${task.state}] ${task.title || ''}`,
    `next_step: ${task.next_step || '（無）'}`,
    `progress: ${task.progress || '（無）'}`,
    `waiting_on: ${typeof task.waiting_on === 'string' ? task.waiting_on : JSON.stringify(task.waiting_on || null)}`,
    `evidence_due: ${task.next_evidence_due || '（無）'}`,
    `done_when: ${task.done_when ? `${task.done_when.checked}/${task.done_when.total}` : '（無）'}${open.length ? ` 未勾：${open.map((i) => i.text || i.id || JSON.stringify(i)).join('；')}` : ''}`,
    `最近 ${last3.length} 則非系統留言（全 ${human.length} 則）：`,
    ...last3.map((c) => `- ${c.id}：${String(c.text || '').replace(/\n/g, ' ')}`),
  ];
  const extend = extendTexts(task.comments);
  if (extend.length) {
    lines.push(`延長請求全文（${extend.length} 則，不截斷）：`);
    lines.push(...extend);
  }
  lines.push(`version: ${version(task)}`);
  return lines.join('\n');
}

// A fleet read (spawnSync or the Error from execFileSync) is unknown unless it exited 0,
// or a non-zero exit proves the task is absent. A signal, a null status, or a spawn error
// never proves absence: SIGTERM with no error and no stderr is unknown, not "no such task".
// Only a task-specific absence proves the task is gone. A generic "source not found"
// or a standalone archive hint ("finished tasks older than 3 days are archived") is unknown.
const TASK_ABSENT = /no task '[0-9A-HJKMNP-TV-Z]{26}'|task_unknown|\btask [0-9A-HJKMNP-TV-Z]{26} not found\b/i;
const READ_FAULT = /ETIMEDOUT|timed out|ENOBUFS|ENOENT|EAGAIN|EMFILE|maxBuffer/i;

function jsonStdout(out) {
  const t = String(out || '').trim();
  if (!t || !/^[{[]/.test(t)) return false;
  try { JSON.parse(t); return true; } catch { return false; }
}

function classifyFleetRead(r) {
  if (!r) return { kind: 'unknown', status: null, signal: null };
  const status = r.status === undefined ? null : r.status;
  const signal = r.signal || null;
  const stderr = String(r.stderr || '');
  const errText = r.error ? `${r.error.code || ''} ${r.error.message || ''}` : `${r.code || ''} ${r.message || ''}`;
  const fault = Boolean(r.error) || Boolean(signal) || status === null || status === 3 || status === 4
    || READ_FAULT.test(`${stderr}\n${errText}`);
  if (!fault && status === 0) return { kind: 'ok', status: 0, signal: null };
  // A clean exit with a whole JSON document on stdout is a successful read even when stderr carries a warning
  // (e.g. "courier socket mismatch: using ... ignoring ..."): only rc, a spawn error, a signal or stdout decide.
  if (status === 0 && !r.error && !signal && jsonStdout(r.stdout)) return { kind: 'ok', status: 0, signal: null };
  if (!fault && status !== 0 && TASK_ABSENT.test(stderr)) return { kind: 'absent', status, signal: null };
  return { kind: 'unknown', status, signal };
}

// Default 20s for the CLI. The terminal-call guard passes about 3.5s so this returns before the hook's 5s cap.
// 16 MiB: Node's 1 MiB spawn default truncates a task whose extend comments exceed it.
// R8: hub-class read behind the hub-down breaker. While it is open the read returns at once as a spawn error
// (classifyFleetRead -> unknown, never an empty success), so every caller keeps its own unknown path (a fail-closed
// guard stays fail-closed). The single probe after the window is bounded by probeTimeoutMs. Real spawns only:
// an injected `run` (tests) is called as is.
function hubSpawn(bin, args, opts, run = spawnSync) {
  if (run !== spawnSync) return run(bin, args, opts);
  const breaker = require('./fleet-hub-breaker.js');
  const key = process.env.FLEET_BIN || 'fleet';
  const g = breaker.begin(process.env, key, { verdict: true });
  if (g.open) return { status: null, signal: null, stdout: '', stderr: 'hub_down', error: Object.assign(new Error('hub_down'), { code: 'EHUBDOWN' }) };
  // Verdict reads stay live under a soft open and on the probe, bounded so a hung hub costs under the 2 s per-event bar.
  const o = g.probe || g.soft ? { ...opts, timeout: Math.min(opts.timeout || breaker.VERDICT_SOFT_MS, breaker.VERDICT_SOFT_MS) } : opts;
  const r = spawnSync(bin, args, o);
  breaker.report(process.env, key, g, breaker.isHubFailure({ timedOut: Boolean(r.error && r.error.code === 'ETIMEDOUT'), signal: r.signal }), 'hard');
  return r;
}

// C2: `task show` is read through a 5 s cache keyed by task id (scripts/lib/task-show-cache.js) when the real spawn is used,
// or when the caller passes cache:true with its own spawn wrapper. An injected test `run` is never cached.
function showTask(id, { run = spawnSync, env = process.env, timeout = 20000, cache = run === spawnSync } = {}) {
  const spawn = () => hubSpawn('fleet', ['task', 'show', id, '--json'], { encoding: 'utf8', timeout, env, maxBuffer: 16 * 1024 * 1024 }, run);
  const r = cache ? require('./task-show-cache.js').readTaskShow(id, { env, spawn }) : spawn();
  // Exit 3 is an incomplete read (truncation or local fallback). Exit 4 means the source could not be read.
  // Both are unknown, same as a spawn error, a signal, or a null status. Callers that gate an action must block.
  // Keep the spawn error code even when stderr has an unrelated line, so ENOENT, ENOBUFS, and
  // ETIMEDOUT are not classified from that line alone.
  const kind = classifyFleetRead(r);
  if (kind.kind !== 'ok') {
    const stderrTail = String(r.stderr || '').trim().replace(/\s*\n\s*/g, ' | ').slice(0, 400);
    const errCode = r.error ? (r.error.code || r.error.message || 'spawn') : (r.signal || '');
    const why = [errCode, stderrTail].filter((part, i, all) => part && all.indexOf(part) === i).join(': ') || `exit ${r.status}`;
    return {
      ok: false,
      status: r.status,
      error: r.error ? (errCode || null) : null,
      signal: r.signal || null,
      unknown: kind.kind === 'unknown',
      absent: kind.kind === 'absent',
      why,
    };
  }
  try {
    const task = JSON.parse(r.stdout);
    if (!task || task.task_id !== id) return { ok: false, why: 'task_id mismatch' };
    return { ok: true, task };
  } catch (e) { return { ok: false, why: `bad json: ${e.message}` }; }
}

// `fleet tasks --root <id>` has no JSON mode (with --json it still prints text): one row per task,
// `<id> <assignee> <state> <title>`, children indented two spaces per level under their parent.
// -> rows shaped like the `--json` rows the guards use ({task_id, state, parent_task_id}), or null when no row parses.
function parseRootTree(text) {
  const rows = []; const stack = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const m = /^( *)([0-9A-Z]{26})\s+(\S+)\s+(\S+)/.exec(line);
    if (!m || m[1].length % 2 !== 0) return null; // a row that does not parse could hide an open descendant: unknown, never a partial tree
    const depth = m[1].length / 2;
    if (depth > stack.length || (depth === 0 && rows.length)) return null; // missing ancestor or a second root
    stack.length = depth;
    const parent = depth > 0 ? stack[depth - 1] : null;
    stack[depth] = m[2];
    rows.push({ task_id: m[2], assignee: m[3], state: m[4], parent_task_id: parent, parent_id: parent });
  }
  return rows.length ? rows : null;
}

module.exports = {
  hubSpawn, parseRootTree, MAX_BATCH, bumpEpoch, recordCred, hasCred, version, summarize, showTask, classifyFleetRead, sessionKey, degradedWhy };
