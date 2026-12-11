#!/usr/bin/env node
'use strict';
/**
 * followup-list.js — open tasks whose origin is the operator, or whose priority is P0.
 *
 * Fleet field (same record `fleet tasks --all --json` gives `scripts/operator-asks-page.js`):
 * `origin` is "operator" or "operator_msg:…" (object form uses kind/type/source/from).
 * Priority is `priority` === "P0". Terminal states are dropped. Same task id once.
 *
 * stdout of the list is written to a file under fs.mkdtempSync (0700) opened with O_EXCL,
 * then read with readSync. A pipe would hit spawnSync's default maxBuffer (ENOBUFS).
 * The directory is removed when the read finishes.
 *
 * Text: at most FOLLOWUP_LIST_MAX_ROWS (12) lines and FOLLOWUP_LIST_MAX_CHARS (1200)
 * characters. Each line is "<id> <state> <title>". The last line is "其餘 N 張"
 * (N is how many matches were not shown, including 0). A read failure is one
 * "讀取失敗：…" line and nothing else. --json prints {shown, rest, total}.
 * Exit 0. This does not block the caller.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { bin } = require('./lib/fleet-task.js');

const DEFAULT_ROWS = 12;
const DEFAULT_CHARS = 1200;
const TERMINAL = new Set(['done', 'failed', 'declined', 'cancelled', 'canceled', 'closed']);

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

function selectRows(tasks) {
  const seen = new Set();
  const rows = [];
  for (const t of tasks) {
    if (!t || typeof t !== 'object') continue;
    const stateRaw = oneLine(t.state || t.status || '');
    const state = stateRaw.toLowerCase();
    if (!state || TERMINAL.has(state)) continue;
    const origin = t.origin;
    const p0 = String(t.priority || '') === 'P0';
    if (!p0 && !isOperatorOrigin(origin)) continue;
    const id = oneLine(t.task_id || t.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({
      id,
      state: stateRaw,
      title: oneLine(t.title || ''),
      created: positiveMs(t.created_at_ms),
    });
  }
  rows.sort((a, b) => {
    const ac = a.created == null ? -1 : a.created;
    const bc = b.created == null ? -1 : b.created;
    if (ac !== bc) return bc - ac;
    return 0;
  });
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
  return title ? `${row.id} ${row.state} ${title}` : `${row.id} ${row.state}`;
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
      if ([...text].length <= maxChars) return { text, shown: n, rest, total: rows.length };
    }
  }
  const rest = rows.length;
  const text = `其餘 ${rest} 張\n`;
  return { text, shown: 0, rest, total: rows.length };
}

function run(opts = {}) {
  const env = opts.env || process.env;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  const loaded = loadTasks(env, timeoutMs);
  if (!loaded.ok) return { exit: 0, text: loaded.text, json: null };
  const rows = selectRows(loaded.tasks);
  const lim = limits(env);
  const laid = layout(rows, lim.maxRows, lim.maxChars);
  if (opts.json) {
    return { exit: 0, text: `${JSON.stringify({ shown: laid.shown, rest: laid.rest, total: laid.total })}\n`, json: laid };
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
