#!/usr/bin/env node
'use strict';
/**
 * followup-list.js — open tasks whose origin is the operator, whose priority is P0,
 * or subagent rows: assignee is this seat and the title starts with `[子代理]`
 * (tickets the subagent-dispatch hook opens via `fleet task open "[子代理] …"`).
 *
 * Fleet field (same record `fleet tasks --all --json` gives `scripts/operator-asks-page.js`):
 * `origin` is "operator" or "operator_msg:…" (object form uses kind/type/source/from).
 * Priority is `priority` === "P0". Terminal states are dropped. Same task id once.
 *
 * Seat address, in order: env FOLLOWUP_LIST_SEAT (tests), FLEET_ADDRESS with its `@…`
 * suffix stripped, else lib/fleet-task.js ownerAddress(); a null seat skips the
 * subagent class. Assignee comparison strips `@…` on both sides; a two-segment
 * `courier/member` assignee matches the seat's last two segments.
 *
 * stdout of the list is written to a file under fs.mkdtempSync (0700) opened with O_EXCL,
 * then read with readSync. A pipe would hit spawnSync's default maxBuffer (ENOBUFS).
 * The directory is removed when the read finishes.
 *
 * Text: at most FOLLOWUP_LIST_MAX_ROWS (12) lines and FOLLOWUP_LIST_MAX_CHARS (1200)
 * characters. Each line is "<id> <state> <title>", plus " 子單 N（在跑 M）" appended when
 * N (children whose parent_id is this row's task_id, counted in the same open-only
 * list, no extra fleet call) is > 0. The last line is "其餘 N 張"
 * (N is how many matches were not shown, including 0). A read failure is one
 * "讀取失敗：…" line and nothing else. --json prints {shown, rest, total, rows}, where
 * rows lists the shown rows with task_id, state, title, children_open, children_running.
 * Exit 0. This does not block the caller.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { bin, ownerAddress } = require('./lib/fleet-task.js');

const DEFAULT_ROWS = 12;
const DEFAULT_CHARS = 1200;
const TERMINAL = new Set(['done', 'failed', 'declined', 'cancelled', 'canceled', 'closed']);
const SUBAGENT_PREFIX = '[子代理]';

function positiveMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  return null;
}

function isOperatorOrigin(origin) {
  if (!origin) return false;
  if (typeof origin === 'string') return /^operator(?:$|_msg\b|[:=\s/-])/i.test(origin.trim());
  if (typeof origin === 'object') return isOperatorOrigin(origin.kind || origin.type || origin.source || origin.from);
  return false;
}

function stripAt(v) {
  return oneLine(v).replace(/@.*$/, '');
}

// This seat's address: FOLLOWUP_LIST_SEAT (tests), else bare FLEET_ADDRESS, else
// fleet-task ownerAddress(); null when unresolvable (the subagent class is skipped).
function seatAddress(env) {
  const seat = stripAt(env && env.FOLLOWUP_LIST_SEAT);
  if (seat) return seat;
  const addr = stripAt(env && env.FLEET_ADDRESS);
  if (addr) return addr;
  try {
    return ownerAddress();
  } catch {
    return null;
  }
}

// assignee equals the seat after stripping `@…` on both sides; a two-segment
// `courier/member` assignee matches the seat's last two segments.
function isSeatAssignee(assignee, seat) {
  const a = stripAt(assignee);
  const s = stripAt(seat);
  if (!a || !s) return false;
  if (a === s) return true;
  const ap = a.split('/');
  const sp = s.split('/');
  if (ap.length === 2 && sp.length >= 2) {
    return ap[0] === sp[sp.length - 2] && ap[1] === sp[sp.length - 1];
  }
  return false;
}

function oneLine(s) {
  return String(s == null ? '' : s).replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function clipChars(s, n) {
  const chars = Array.from(s);
  if (chars.length <= n) return chars.join('');
  if (n <= 1) return '';
  return `${chars.slice(0, n - 1).join('')}…`;
}

function limits(env) {
  const rows = Number(env && env.FOLLOWUP_LIST_MAX_ROWS);
  const chars = Number(env && env.FOLLOWUP_LIST_MAX_CHARS);
  return {
    maxRows: Number.isInteger(rows) && rows >= 0 ? rows : DEFAULT_ROWS,
    maxChars: Number.isInteger(chars) && chars > 0 ? chars : DEFAULT_CHARS,
  };
}

// Count open children per parent id within the same list (no extra fleet call):
// a row whose parent_id matches another row's task_id counts for that row, plus
// the subset whose state is "running". Parent ids come from the raw list, so
// children of rows dropped by selection still count.
function childCounts(tasks) {
  const byId = new Map();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const id = oneLine(t.task_id || t.id);
    if (!id) continue;
    byId.set(id, { open: 0, running: 0 });
  }
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const parent = oneLine(t.parent_id);
    if (!parent) continue;
    const c = byId.get(parent);
    if (!c) continue;
    c.open += 1;
    const state = oneLine(t.state || t.status || '').toLowerCase();
    if (state === 'running') c.running += 1;
  }
  return byId;
}

function selectRows(tasks, env = process.env) {
  const seen = new Set();
  const rows = [];
  let seat = null;
  let seatTried = false;
  const seatOf = () => {
    if (!seatTried) {
      seatTried = true;
      seat = seatAddress(env);
    }
    return seat;
  };
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const stateRaw = oneLine(t.state || t.status || '');
    const state = stateRaw.toLowerCase();
    if (!state || TERMINAL.has(state)) continue;
    const title = oneLine(t.title || '');
    const p0 = String(t.priority || '') === 'P0';
    if (!p0 && !isOperatorOrigin(t.origin)) {
      const subagent = title.startsWith(SUBAGENT_PREFIX) && isSeatAssignee(t.assignee, seatOf());
      if (!subagent) continue;
    }
    const id = oneLine(t.task_id || t.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      state: stateRaw,
      title,
      created: positiveMs(t.created_at_ms),
      childrenOpen: 0,
      childrenRunning: 0,
    });
  }
  rows.sort((a, b) => {
    const ac = a.created == null ? -1 : a.created;
    const bc = b.created == null ? -1 : b.created;
    if (ac !== bc) return bc - ac;
    return 0;
  });
  const counts = childCounts(tasks);
  for (const row of rows) {
    const c = counts.get(row.id);
    row.childrenOpen = c ? c.open : 0;
    row.childrenRunning = c ? c.running : 0;
  }
  return rows;
}

function fail(reason) {
  const line = clipChars(oneLine(reason) || 'unknown', 180);
  return { ok: false, text: `讀取失敗：${line}\n` };
}

function readFd(fd) {
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  let pos = 0;
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, pos)) > 0) {
    chunks.push(Buffer.from(buf.subarray(0, n)));
    pos += n;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function loadTasks(env, timeoutMs) {
  let dir;
  let fd;
  let efd;
  try {
    const cmd = bin(env);
    const base = (env && env.TMPDIR) || os.tmpdir();
    dir = fs.mkdtempSync(path.join(base, 'followup-list-'));
    fs.chmodSync(dir, 0o700);
    const outPath = path.join(dir, 'out');
    const errPath = path.join(dir, 'err');
    const flags = fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL;
    fd = fs.openSync(outPath, flags, 0o600);
    efd = fs.openSync(errPath, flags, 0o600);
    const r = spawnSync(cmd, ['tasks', '--all', '--json', '--open-only'], {
      env,
      timeout: timeoutMs,
      stdio: ['ignore', fd, efd],
    });
    let stderr = '';
    try { stderr = oneLine(readFd(efd)); } catch { stderr = ''; }
    if (r.error) {
      const code = r.error.code === 'ETIMEDOUT' ? `timeout ${timeoutMs}ms` : (r.error.code || r.error.message);
      return fail(code);
    }
    if (r.status !== 0) return fail(stderr || `exit ${r.status}`);
    let text = '';
    try { text = readFd(fd); } catch (e) { return fail(e.code || e.message); }
    if (!text.trim()) return fail(stderr || 'empty stdout');
    let parsed;
    try { parsed = JSON.parse(text); } catch { return fail('unparsable json'); }
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.tasks)) {
      if (parsed.complete === false || parsed.error) return fail(oneLine(parsed.error) || 'incomplete task list');
      parsed = parsed.tasks;
    }
    if (!Array.isArray(parsed)) return fail('not an array');
    return { ok: true, tasks: parsed };
  } catch (e) {
    return fail(e.code || e.message);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (efd !== undefined) { try { fs.closeSync(efd); } catch { /* ignore */ } }
    if (dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

function lineOf(row, titleLen) {
  const title = clipChars(row.title, titleLen);
  const head = title ? `${row.id} ${row.state} ${title}` : `${row.id} ${row.state}`;
  const kids = row.childrenOpen > 0 ? ` 子單 ${row.childrenOpen}（在跑 ${row.childrenRunning}）` : '';
  return head + kids;
}

function layout(rows, maxRows, maxChars) {
  const cap = Math.min(maxRows, rows.length);
  for (let n = cap; n >= 0; n--) {
    const rest = rows.length - n;
    const restLine = `其餘 ${rest} 張`;
    for (let titleLen = 80; titleLen >= 0; titleLen--) {
      const lines = rows.slice(0, n).map((row) => lineOf(row, titleLen));
      lines.push(restLine);
      const text = `${lines.join('\n')}\n`;
      if ([...text].length <= maxChars) {
        return { text, shown: n, rest, total: rows.length, rows: rows.slice(0, n) };
      }
    }
  }
  const rest = rows.length;
  const text = `其餘 ${rest} 張\n`;
  return { text, shown: 0, rest, total: rows.length, rows: [] };
}

function run(opts = {}) {
  const env = opts.env || process.env;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  const loaded = loadTasks(env, timeoutMs);
  if (!loaded.ok) return { exit: 0, text: loaded.text, json: null };
  const rows = selectRows(loaded.tasks, env);
  const lim = limits(env);
  const laid = layout(rows, lim.maxRows, lim.maxChars);
  if (opts.json) {
    return {
      exit: 0,
      text: `${JSON.stringify({
        shown: laid.shown,
        rest: laid.rest,
        total: laid.total,
        rows: laid.rows.map((row) => ({
          task_id: row.id,
          state: row.state,
          title: row.title,
          children_open: row.childrenOpen || 0,
          children_running: row.childrenRunning || 0,
        })),
      })}\n`,
      json: laid,
    };
  }
  return { exit: 0, text: laid.text, json: laid };
}

function hookText(opts = {}) {
  try {
    const r = run({ ...opts, json: false });
    return String(r.text || '').replace(/\s*$/, '');
  } catch (e) {
    return `讀取失敗：${oneLine(e && e.message || e)}`;
  }
}

function parseArgs(argv) {
  const o = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else return { error: `unknown argument ${a}` };
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.error) {
    process.stderr.write(`${o.error}\n`);
    return 2;
  }
  const r = run(o);
  process.stdout.write(r.text);
  return r.exit;
}

module.exports = { run, hookText, selectRows, positiveMs, main, loadTasks };

if (require.main === module) process.exit(main(process.argv.slice(2)));
