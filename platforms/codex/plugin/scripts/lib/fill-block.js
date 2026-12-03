#!/usr/bin/env node
'use strict';

// fill-block — the one parser for the courier's [fill] block on the subagent-floor wake brief.
//
//   [fill] seat=<member> startable=<N> pool_reading=<ok|missing> five_hour_pct=<int|->
//   fill: <26-char task_id> <title first 60 chars>
//
// At pool >= 85% the header reads `startable=<N> braked=pool_85` and no fill: lines follow; with
// fill_all=false the whole block is absent. Malformed lines are ignored. Reused by hooks/subagent-refill.js,
// hooks/subagent-budget.js and scripts/dispatch-hetero.sh (via the CLI below).
//
// CLI: node fill-block.js parse            (text on stdin)  -> JSON or exit 1 (no block)
//      node fill-block.js ids <file>       (text or JSON)   -> one task id per line
//      node fill-block.js claim <file>     (text or JSON)   -> the oldest listed id nobody claimed yet (mkdir <file>.claimed/<id>), exit 1 when none
//      node fill-block.js transcript <jsonl> [now_ms]       -> JSON of the latest fresh block or exit 1

const fs = require('fs');

const ID_RE = /^[0-9A-Z]{26}$/;
const TTL_MS = 30 * 60 * 1000;
const TAIL_BYTES = 1024 * 1024;

function parseFillBlock(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\[fill\]\s/.test(l));
  if (at < 0) return null;
  const head = {};
  for (const tok of lines[at].slice(6).trim().split(/\s+/)) {
    const eq = tok.indexOf('=');
    if (eq > 0) head[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  if (!head.seat || !/^\d+$/.test(head.startable || '')) return null;
  const braked = head.braked === 'pool_85';
  const tasks = [];
  if (!braked) {
    for (let i = at + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') break;
      const m = /^fill:\s+([0-9A-Z]{26})(?:\s+(.*))?$/.exec(line);
      if (!m) {
        if (/^fill:/.test(line)) continue;
        break;
      }
      if (tasks.some((t) => t.task_id === m[1])) continue;
      tasks.push({ task_id: m[1], title: (m[2] || '').trim() });
    }
  }
  return {
    seat: head.seat,
    startable: Number(head.startable),
    pool_reading: head.pool_reading === 'missing' ? 'missing' : 'ok',
    five_hour_pct: /^\d+$/.test(head.five_hour_pct || '') ? Number(head.five_hour_pct) : null,
    braked,
    tasks,
  };
}

function strings(v, out) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

// Latest [fill] block in a session transcript (jsonl), or null when none, malformed or older than ttlMs.
// A later wake brief without a block cannot be told apart from other prompts, so freshness is the bound.
function latestFromTranscript(file, opts) {
  const now = (opts && opts.now) || Date.now();
  const ttl = (opts && opts.ttlMs) || TTL_MS;
  let buf;
  let mtime = 0;
  try {
    const st = fs.statSync(file);
    mtime = st.mtimeMs;
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, TAIL_BYTES);
      buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('[fill] seat=')) continue;
    let row;
    try { row = JSON.parse(lines[i]); } catch { continue; }
    const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    const at = Number.isFinite(ts) ? ts : mtime;
    if (now - at >= ttl) return null;
    for (const s of strings(row, [])) {
      const idx = s.indexOf('[fill] seat=');
      if (idx < 0) continue;
      const block = parseFillBlock(s.slice(idx));
      if (block) return { ...block, at_ms: at };
    }
    return null;
  }
  return null;
}

// Startable ceiling while a fill block with lines is live; null means the existing limits stay.
function ceilingOf(block) {
  return block && !block.braked && block.tasks.length > 0 ? block.tasks.length : null;
}

function main(argv) {
  const [cmd, a, b] = argv;
  if (cmd === 'parse') {
    const r = parseFillBlock(fs.readFileSync(0, 'utf8'));
    if (!r) return 1;
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return 0;
  }
  if (cmd === 'ids') {
    let text;
    try { text = fs.readFileSync(a, 'utf8'); } catch { return 1; }
    const r = parseFillBlock(text);
    if (!r) return 1;
    for (const t of r.tasks) process.stdout.write(`${t.task_id}\n`);
    return 0;
  }
  if (cmd === 'claim') {
    let text;
    try { text = fs.readFileSync(a, 'utf8'); } catch { return 1; }
    const r = parseFillBlock(text);
    if (!r) return 1;
    fs.mkdirSync(`${a}.claimed`, { recursive: true });
    for (const task of r.tasks) {
      try {
        fs.mkdirSync(`${a}.claimed/${task.task_id}`);
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        return 1;
      }
      process.stdout.write(`${task.task_id}\n`);
      return 0;
    }
    return 1;
  }
  if (cmd === 'transcript') {
    const r = latestFromTranscript(a, b ? { now: Number(b) } : undefined);
    if (!r) return 1;
    process.stdout.write(`${JSON.stringify(r)}\n`);
    return 0;
  }
  return 2;
}

module.exports = { parseFillBlock, latestFromTranscript, ceilingOf, ID_RE };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
