#!/usr/bin/env node
'use strict';
// controller-baseline: C1 baselines for the controller-seat plan (P0 first-ack latency,
// dispatch retries after a hook deny, longest foreground tool wait) from session transcripts.
// Reads only timestamps, ids, tool names, is_error and the minimum fields for classification;
// message content is never written to the output.
const fs = require('fs');
const path = require('path');

const TASK_ID = '[0-9A-HJKMNP-TV-Z]{26}';
const SEND_TOOLS = new Set(['Agent', 'Task', 'mcp__fleet__dispatch']);

function parseArgs(argv) {
  const o = { transcripts: null, seat: null, days: 7, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcripts') o.transcripts = argv[++i];
    else if (a === '--seat') o.seat = argv[++i];
    else if (a === '--days') o.days = Number(argv[++i]);
    else if (a === '--json') o.json = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!o.transcripts) throw new Error('--transcripts <dir> is required');
  if (!(o.days > 0)) throw new Error('--days must be a positive number');
  return o;
}

const DAY = 86400000;

function loadEvents(dir, sinceMs, nowMs = Date.now()) {
  const events = [];
  let idx = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      const t = Date.parse(j.timestamp);
      if (!Number.isFinite(t) || t > nowMs) continue;
      let content = j.message && j.message.content;
      if (t < sinceMs - DAY) {
        // older than the lookback: keep only send tool_use metadata, so an in-window error result still resolves
        if (j.type !== 'assistant' || !Array.isArray(content)) continue;
        content = content.filter((b) => b && b.type === 'tool_use' && SEND_TOOLS.has(b.name));
        if (!content.length) continue;
      }
      events.push({ t, idx: idx++, file: f, inWindow: t >= sinceMs, type: j.type, content });
    }
  }
  return events.sort((a, b) => a.t - b.t || a.idx - b.idx);
}

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function attrs(tag) {
  const map = new Map();
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) if (!map.has(m[1])) map.set(m[1], m[2]);
  return map;
}

// a precedes b: same file by event index, across files only on a strictly smaller timestamp
function before(a, b) {
  return a.file === b.file ? (a.t < b.t || (a.t === b.t && a.idx < b.idx)) : a.t < b.t;
}

function pctl(sorted, p) {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function measure(events) {
  const uses = []; // {id,name,t,input}
  const results = new Map(); // file + tool_use_id -> {t,isError}
  const rkey = (f, id) => f + "\u0000" + id;
  const resOf = (u) => results.get(rkey(u.file, u.id));
  const p0s = [];
  for (const e of events) {
    for (const b of blocks(e.content)) {
      if (e.type === 'user' && b.type === 'text' && typeof b.text === 'string') {
        if (!e.inWindow) continue;
        const re = /(?:^\s*|\n[ \t]*)<channel\b((?:\s+[\w-]+="[^"]*")*)\s*>([\s\S]*?)(?:<\/channel>|$)/g;
        let m;
        while ((m = re.exec(b.text))) {
          const at = attrs(m[1]);
          if (at.get('source') !== 'fleet') continue;
          const body = m[2].trim();
          const first = body.split('\n')[0].trim();
          const urgentP0 = at.get('priority') === 'urgent' && /^P0/.test(first);
          const dispatchP0 = at.get('kind') === 'dispatch' && body.includes('P0');
          const id = at.get('message_id') ?? null;
          if (!(urgentP0 || dispatchP0)) continue;
          const tasks = new Set([...body.matchAll(new RegExp(`(?<![0-9A-Za-z_-])(${TASK_ID})(?![0-9A-Za-z_-])`, 'g'))].map((x) => x[1]));
          const tid = at.get('task_id');
          if (tid) tasks.add(tid);
          p0s.push({ id, t: e.t, idx: e.idx, file: e.file, tasks });
        }
      } else if (e.type === 'assistant' && b.type === 'tool_use') {
        uses.push({ id: b.id, name: b.name, t: e.t, idx: e.idx, file: e.file, inWindow: e.inWindow, input: b.input || {} });
      } else if (e.type === 'user' && b.type === 'tool_result') {
        results.set(rkey(e.file, b.tool_use_id), { t: e.t, idx: e.idx, file: e.file, inWindow: e.inWindow, isError: b.is_error === true });
      }
    }
  }

  // 1. P0 first-ack, bound to the same message id / ticket id
  const lat = [];
  for (const p of p0s) {
    const ack = uses.find((u) => before(p, u) && !(resOf(u) && resOf(u).isError) && (
      (u.name === 'mcp__fleet__reply' && p.id && u.input.message_id === p.id) ||
      (u.name === 'mcp__fleet__task_result' && p.id && u.input.message_id === p.id) ||
      ((u.name === 'mcp__fleet__task_progress' || u.name === 'mcp__fleet__task_result') && p.tasks.has(u.input.task_id))));
    if (ack) lat.push((ack.t - p.t) / 1000);
  }
  lat.sort((a, b) => a - b);
  const p0 = lat.length
    ? { n: lat.length, seen: p0s.length, p50: pctl(lat, 50), p90: pctl(lat, 90), max: lat[lat.length - 1] }
    : { status: '未量到', seen: p0s.length };

  // 2. dispatch retries after hook deny
  const ticketOf = (u) => {
    const re = new RegExp(`(?:^|\\s)Fleet-Task:[ \\t]*(${TASK_ID})(?![0-9A-Za-z_-])`);
    for (const f of [u.input.prompt, u.input.task, u.input.description]) {
      const m = typeof f === 'string' ? re.exec(f) : null;
      if (m) return m[1];
    }
    if (u.name === 'mcp__fleet__dispatch' && new RegExp(`^${TASK_ID}$`).test(u.input.task_id || '')) return u.input.task_id;
    return null;
  };
  const sends = uses.filter((u) => SEND_TOOLS.has(u.name)).map((u) => ({ ...u, ticket: ticketOf(u), res: resOf(u) }));
  let unattributed = 0;
  const counts = new Map(); // ticket -> retry count (denied tickets start at 0)
  const denied = (q) => q.res && q.res.isError && q.res.inWindow;
  for (const s of sends) {
    if (!denied(s)) continue;
    if (!s.ticket) { unattributed++; continue; }
    if (!counts.has(s.ticket)) counts.set(s.ticket, 0);
  }
  for (const s of sends) {
    if (!s.inWindow || !s.ticket || !counts.has(s.ticket)) continue;
    const prior = sends.some((q) => q !== s && q.ticket === s.ticket && denied(q)
      && before(q.res, s) && s.t - q.res.t <= 86400000);
    if (prior) counts.set(s.ticket, counts.get(s.ticket) + 1);
  }
  const ns = [...counts.values()];
  const retries = ns.length
    ? { n: ns.length, mean: ns.reduce((a, c) => a + c, 0) / ns.length, max: Math.max(...ns), unattributed }
    : { status: '未量到', unattributed };

  // 3. longest foreground wait
  const waits = [];
  for (const u of uses) {
    const r = resOf(u);
    if (!r || !u.inWindow) continue;
    if (u.name === 'Bash' && u.input.run_in_background) continue;
    waits.push({ tool: u.name, seconds: (r.t - u.t) / 1000 });
  }
  waits.sort((a, b) => b.seconds - a.seconds);
  const wait = waits.length ? { n: waits.length, top: waits.slice(0, 5) } : { status: '未量到' };

  return { p0_first_ack_seconds: p0, dispatch_retries: retries, longest_foreground_wait: wait };
}

function render(seat, days, r) {
  const L = [`controller-baseline seat=${seat || '-'} days=${days}`];
  const a = r.p0_first_ack_seconds;
  L.push(a.status ? `P0 first-ack: ${a.status} (P0 seen=${a.seen})` : `P0 first-ack: n=${a.n} p50=${a.p50}s p90=${a.p90}s max=${a.max}s`);
  const d = r.dispatch_retries;
  L.push(d.status ? `dispatch retries: ${d.status} (unattributed=${d.unattributed})` : `dispatch retries: n=${d.n} mean=${d.mean.toFixed(2)} max=${d.max} unattributed=${d.unattributed}`);
  const w = r.longest_foreground_wait;
  L.push(w.status ? `longest wait: ${w.status}` : `longest wait: ${w.top.map((x) => `${x.tool}=${x.seconds}s`).join(' ')}`);
  return L.join('\n');
}

function main(argv, now = Date.now()) {
  const o = parseArgs(argv);
  const r = measure(loadEvents(o.transcripts, now - o.days * 86400000, now));
  const out = { seat: o.seat, days: o.days, ...r };
  return o.json ? JSON.stringify(out) : render(o.seat, o.days, r);
}

if (require.main === module) {
  try { console.log(main(process.argv.slice(2))); } catch (e) { console.error(e.message); process.exit(2); }
}
module.exports = { main, measure };
