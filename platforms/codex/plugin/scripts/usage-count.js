#!/usr/bin/env node
'use strict';
// usage-count.js — per-seat Skill-call and per-seat dispatch-engine counts over the last N days.
//
//   node scripts/usage-count.js --days N [--dir <dir>]... [--json]
//   node scripts/usage-count.js --export N --out <file>      (the rows bundle dispatch-usage-push.sh uploads)
//
// Reads every .jsonl file in the local state dir (lib/state-dir.js) plus each --dir (--export instead treats --dir as an override), so it reads the local ledger
// (skill-usage-YYYY-MM.jsonl, dispatch-usage-YYYYMM.jsonl) and the bundles received from other hosts alike; rows are told
// apart by their `schema` (skill_usage/1, dispatch_usage/1), other lines are skipped. A skill row counts when its ts is inside
// the window; a dispatch run counts once per run_id (a finished row, ended_at set, beats a later running start row; a closing
// row that omits started_at, model, or fallbacks keeps those fields from the other row of the same run_id; the same
// row seen in two dirs is one run) when its started_at (else ended_at) is inside the window.
// Seat of a row: seat, else requester.member, else courier, else host:<host>, else (unknown). Engine: served runner/model.
// Output (plain): `skill<TAB>seat<TAB>skill<TAB>count` and `dispatch<TAB>seat<TAB>runner/model<TAB>count`, one line per group,
// largest first. USAGE_COUNT_NOW (epoch ms) pins "now" for tests. Exit 0; bad arguments exit 2; a missing dir counts as empty.
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');
const { stateDir } = require('./lib/state-dir');

const DAY = 86400000;

function parseArgs(argv) {
  const o = { dirs: [], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new RangeError(`${a} needs a value`); i += 1; return v; };
    if (a === '--days') o.days = next();
    else if (a === '--export') o.exportDays = next();
    else if (a === '--out') o.out = next();
    else if (a === '--dir') o.dirs.push(next());
    else if (a === '--json') o.json = true;
    else throw new RangeError(`unknown argument ${a}`);
  }
  const posInt = (v, name) => { if (!/^[1-9]\d{0,5}$/.test(String(v))) throw new RangeError(`${name} must be a positive integer`); return Number(v); };
  if (o.days !== undefined) o.days = posInt(o.days, '--days');
  if (o.exportDays !== undefined) o.exportDays = posInt(o.exportDays, '--export');
  if (o.days === undefined && o.exportDays === undefined) throw new RangeError('--days N (or --export N --out FILE) is required');
  if (o.exportDays !== undefined && !o.out) throw new RangeError('--export needs --out FILE');
  return o;
}

function* rowsOf(dir) {
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort(); } catch (_) { return; }
  for (const n of names) {
    let text;
    try { text = fs.readFileSync(path.join(dir, n), 'utf8'); } catch (_) { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r && typeof r === 'object') yield r; } catch (_) { /* torn or foreign line */ }
    }
  }
}

const strOr = (v) => (typeof v === 'string' && v ? v : null);
const finishedRow = (r) => r.ended_at != null;
const blankFallbacks = (v) => !Array.isArray(v) || v.length === 0;

// Keep a finished row over a running start row. Fill started_at, model, and fallbacks from the other row when the
// closing row left them blank (agent-usage-close writes null / []). A start row that arrives after the close backfills
// the same fields without turning a finished run back into running.
function mergeDispatch(prev, next) {
  const keepPrev = finishedRow(prev) && !finishedRow(next);
  const base = { ...(keepPrev ? prev : next) };
  const fill = keepPrev ? next : prev;
  if (!Number.isInteger(base.started_at) && Number.isInteger(fill.started_at)) base.started_at = fill.started_at;
  if (!strOr(base.model) && strOr(fill.model)) base.model = fill.model;
  if (blankFallbacks(base.fallbacks) && !blankFallbacks(fill.fallbacks)) base.fallbacks = fill.fallbacks;
  return base;
}

// Collect rows inside the window. Returns { skills: [row], runs: [row] } with one dispatch row per run_id.
function collect(dirs, days, now) {
  const cutoff = now - days * DAY;
  const skills = new Map();
  const runs = new Map();
  for (const dir of dirs) {
    for (const r of rowsOf(dir)) {
      if (r.schema === 'skill_usage/1') {
        const t = Date.parse(r.ts);
        if (!Number.isFinite(t) || t < cutoff || t > now) continue;
        skills.set(`${r.ts}\u0001${r.seat}\u0001${r.session_id}\u0001${r.skill}\u0001${r.host}`, r);
      } else if (r.schema === 'dispatch_usage/1' && strOr(r.run_id)) {
        const prev = runs.get(r.run_id);
        runs.set(r.run_id, prev ? mergeDispatch(prev, r) : r);
      }
    }
  }
  const inWindow = [...runs.values()].filter((r) => {
    const s = Number.isInteger(r.started_at) ? r.started_at : r.ended_at;
    return Number.isInteger(s) && s * 1000 >= cutoff && s * 1000 <= now;
  });
  return { skills: [...skills.values()], runs: inWindow };
}

function seatOf(r) {
  return strOr(r.seat) || strOr(r.requester && r.requester.member) || strOr(r.courier) || (strOr(r.host) ? `host:${r.host}` : '(unknown)');
}

function engineOf(r) {
  const sb = r.served_by && typeof r.served_by === 'object' ? r.served_by : {};
  return `${strOr(sb.runner) || strOr(r.runner) || 'unknown'}/${strOr(sb.model) || strOr(r.model) || 'unknown'}`;
}

function tally(items, keyOf, fields) {
  const m = new Map();
  for (const it of items) {
    const [a, b] = keyOf(it);
    const k = `${a}\u0001${b}`;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].map(([k, count]) => { const [a, b] = k.split('\u0001'); return { [fields[0]]: a, [fields[1]]: b, count }; })
    .sort((x, y) => (x[fields[0]] < y[fields[0]] ? -1 : x[fields[0]] > y[fields[0]] ? 1 : y.count - x.count || (x[fields[1]] < y[fields[1]] ? -1 : 1)));
}

function summarize(dirs, days, now) {
  const { skills, runs } = collect(dirs, days, now);
  return {
    days,
    skills: tally(skills, (r) => [seatOf(r), strOr(r.skill) || 'unknown'], ['seat', 'skill']),
    dispatches: tally(runs, (r) => [seatOf(r), engineOf(r)], ['seat', 'engine']),
  };
}

// Fields a pushed row may carry. Anything else stays on the host.
const pick = (r, keys) => { const o = {}; for (const k of keys) if (r[k] !== undefined) o[k] = r[k]; return o; };
function projectSkill(r) { return pick(r, ['schema', 'ts', 'host', 'seat', 'skill', 'task_id']); }
function projectRun(r) {
  const o = pick(r, ['schema', 'run_id', 'host', 'seat', 'courier', 'role', 'subagent_type', 'runner', 'model', 'status', 'error_category',
    'timed_out', 'started_at', 'ended_at', 'wall_secs', 'usage', 'usd']);
  if (r.served_by && typeof r.served_by === 'object') o.served_by = pick(r.served_by, ['runner', 'model']);
  if (r.requester && typeof r.requester === 'object') o.requester = pick(r.requester, ['member']);
  if (r.upstream && typeof r.upstream === 'object') o.upstream = pick(r.upstream, ['task_id']);
  return o;
}

function main(argv, env) {
  let o;
  try { o = parseArgs(argv); } catch (e) { process.stderr.write(`usage-count: ${e.message}\n`); return 2; }
  const now = /^\d+$/.test(String(env.USAGE_COUNT_NOW || '')) ? Number(env.USAGE_COUNT_NOW) : Date.now();
  if (o.exportDays !== undefined) {
    // Local rows only, both kinds, projected to usage fields (PM 01M9DX5D3B: seat, host, task, counts, time; no branch, commit,
    // account or OS user leaves the host), one line each; empty window -> empty file.
    const dirs = o.dirs.length ? o.dirs : [stateDir(env)];
    const { skills, runs } = collect(dirs, o.exportDays, now);
    const lines = [...skills.map(projectSkill), ...runs.map(projectRun)].map((r) => JSON.stringify(r)).join('\n');
    try { fs.writeFileSync(o.out, lines ? `${lines}\n` : '', { mode: 0o600 }); } catch (e) { process.stderr.write(`usage-count: cannot write ${o.out}\n`); return 1; }
    return 0;
  }
  // --dir is additive: the local state dir is always read, then each --dir after it (deduped, local first).
  const dirs = [...new Set([stateDir(env), ...o.dirs])];
  const s = summarize(dirs, o.days, now);
  if (o.json) { process.stdout.write(`${JSON.stringify(s)}\n`); return 0; }
  let out = `# last ${s.days} days; ${s.skills.length} seat x skill groups, ${s.dispatches.length} seat x engine groups\n`;
  for (const g of s.skills) out += `skill\t${g.seat}\t${g.skill}\t${g.count}\n`;
  for (const g of s.dispatches) out += `dispatch\t${g.seat}\t${g.engine}\t${g.count}\n`;
  process.stdout.write(out);
  return 0;
}

module.exports = { collect, summarize, seatOf, engineOf, main };

if (require.main === module) process.exitCode = main(process.argv.slice(2), process.env);
