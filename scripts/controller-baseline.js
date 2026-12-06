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

function loadEvents(dir, sinceMs) {
  const events = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      const t = Date.parse(j.timestamp);
      if (!Number.isFinite(t) || t < sinceMs) continue;
      events.push({ t, type: j.type, content: j.message && j.message.content });
    }
  }
  return events.sort((a, b) => a.t - b.t);
}

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? m[1] : null;
}

function pctl(sorted, p) {
  const idx = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.max(0, idx)];
}

function measure(events) {
  const uses = []; // {id,name,t,input}
  const results = new Map(); // tool_use_id -> {t,isError}
  const p0s = [];
  for (const e of events) {
    for (const b of blocks(e.content)) {
      if (e.type === 'user' && b.type === 'text' && typeof b.text === 'string') {
        const re = /<channel\b([^>]*)>([\s\S]*?)(?:<\/channel>|$)/g;
        let m;
        while ((m = re.exec(b.text))) {
          if (attr(m[1], 'source') !== 'fleet') continue;
          const body = m[2].trim();
          const first = body.split('\n')[0].trim();
          const urgentP0 = attr(m[1], 'priority') === 'urgent' && /^P0/.test(first);
          const dispatchP0 = attr(m[1], 'kind') === 'dispatch' && /\bP0\b/.test(body);
          const id = attr(m[1], 'message_id');
          if (!(urgentP0 || dispatchP0) || !id) continue;
          const tasks = new Set((body.match(new RegExp(`\\b${TASK_ID}\\b`, 'g')) || []).filter((x) => x !== id));
          p0s.push({ id, t: e.t, tasks });
        }
      } else if (e.type === 'assistant' && b.type === 'tool_use') {
        uses.push({ id: b.id, name: b.name, t: e.t, input: b.input || {} });
      } else if (e.type === 'user' && b.type === 'tool_result') {
        results.set(b.tool_use_id, { t: e.t, isError: b.is_error === true });
      }
    }
  }

  // 1. P0 first-ack, bound to the same message id / ticket id
  const lat = [];
  for (const p of p0s) {
    const ack = uses.find((u) => u.t >= p.t && (
      (u.name === 'mcp__fleet__reply' && u.input.message_id === p.id) ||
      (u.name === 'mcp__fleet__task_result' && u.input.message_id === p.id) ||
      ((u.name === 'mcp__fleet__task_progress' || u.name === 'mcp__fleet__task_result') && p.tasks.has(u.input.task_id))));
    if (ack) lat.push((ack.t - p.t) / 1000);
  }
  lat.sort((a, b) => a - b);
  const p0 = lat.length
    ? { n: lat.length, seen: p0s.length, p50: pctl(lat, 50), p90: pctl(lat, 90), max: lat[lat.length - 1] }
    : { status: '未量到', seen: p0s.length };

  // 2. dispatch retries after hook deny
  const ticketOf = (u) => {
    const txt = JSON.stringify([u.input.prompt, u.input.task, u.input.description]);
    let m = new RegExp(`Fleet-Task:\\s*(${TASK_ID})`).exec(txt);
    if (!m && u.name === 'mcp__fleet__dispatch') m = new RegExp(`\\b(${TASK_ID})\\b`).exec(JSON.stringify(u.input.task || ''));
    return m ? m[1] : null;
  };
  const sends = uses.filter((u) => SEND_TOOLS.has(u.name)).map((u) => ({ ...u, ticket: ticketOf(u), res: results.get(u.id) }));
  let unattributed = 0;
  const firstDeny = new Map();
  for (const s of sends) {
    if (!(s.res && s.res.isError)) continue;
    if (!s.ticket) { unattributed++; continue; }
    if (!firstDeny.has(s.ticket)) firstDeny.set(s.ticket, s.t);
  }
  const counts = [];
  for (const [ticket, t0] of firstDeny) {
    const n = sends.filter((s) => s.ticket === ticket && s.t > t0 && s.t <= t0 + 86400000).length;
    if (n > 0) counts.push({ ticket, n });
  }
  const retries = counts.length
    ? { n: counts.length, mean: counts.reduce((a, c) => a + c.n, 0) / counts.length, max: Math.max(...counts.map((c) => c.n)), unattributed }
    : { status: '未量到', unattributed };

  // 3. longest foreground wait
  const waits = [];
  for (const u of uses) {
    const r = results.get(u.id);
    if (!r) continue;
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
  const r = measure(loadEvents(o.transcripts, now - o.days * 86400000));
  const out = { seat: o.seat, days: o.days, ...r };
  return o.json ? JSON.stringify(out) : render(o.seat, o.days, r);
}

if (require.main === module) {
  try { console.log(main(process.argv.slice(2))); } catch (e) { console.error(e.message); process.exit(2); }
}
module.exports = { main, measure };
