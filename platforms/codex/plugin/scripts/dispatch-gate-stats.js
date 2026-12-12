#!/usr/bin/env node
'use strict';
// dispatch-gate-stats.js — count gate blocks and false blocks.
// A false block is a refusal whose fleet_task later has a manifest with
// final_status=committed (the same task landed another way). A refusal with no
// fleet_task is counted under 無法判斷 and is not called a false block.
//   node scripts/dispatch-gate-stats.js [--since 14d] [--refusals FILE] [--runs-dir DIR] [--json]

const fs = require('fs');
const path = require('path');
const { manifestDir } = require('./dispatch-status');
const { gateName } = require('./lib/dispatch-gate-names');

function defaultRefusals() {
  const root = process.env.XDG_RUNTIME_DIR || '/tmp';
  return path.join(root, 'autopilot', 'dispatch-refusals.jsonl');
}

function parseSince(value, now) {
  if (value == null || value === '') return null;
  const match = /^(\d+)([dhm])$/.exec(String(value));
  if (!match) {
    process.stderr.write('dispatch-gate-stats: --since must look like 14d, 12h, or 30m\n');
    process.exit(2);
  }
  const n = Number(match[1]);
  const unit = match[2] === 'd' ? 86400000 : match[2] === 'h' ? 3600000 : 60000;
  return now - n * unit;
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const value = argv[i + 1];
  if (value == null || value.startsWith('--')) {
    process.stderr.write(`dispatch-gate-stats: ${name} needs a value\n`);
    process.exit(2);
  }
  return value;
}

function readRefusals(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const rows = [];
  for (const line of raw.split(/\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed);
    } catch { /* skip a torn line */ }
  }
  return rows;
}

function committedAfter() {
  const times = new Map();
  return {
    add(task, ms) {
      if (!task || !Number.isFinite(ms)) return;
      const list = times.get(task) || [];
      list.push(ms);
      times.set(task, list);
    },
    later(task, ms) {
      const list = times.get(task);
      if (!list || !Number.isFinite(ms)) return false;
      return list.some((t) => t > ms);
    },
  };
}

function loadCommitted(dir) {
  const index = committedAfter();
  let names = [];
  try { names = fs.readdirSync(dir); }
  catch (e) {
    if (e.code === 'ENOENT') return index;
    throw e;
  }
  for (const name of names) {
    if (!name.endsWith('.manifest.json')) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); }
    catch { continue; }
    if (!manifest || typeof manifest !== 'object' || manifest.final_status !== 'committed') continue;
    const task = typeof manifest.fleet_task === 'string' ? manifest.fleet_task : '';
    const ms = Date.parse(manifest.ended_at || manifest.started_at || '');
    index.add(task, ms);
  }
  return index;
}

function collect(refusals, runsDir, cutoff) {
  const index = loadCommitted(runsDir);
  const gates = new Map();
  let unknown = 0;
  for (const row of refusals) {
    const ts = Date.parse(row.ts || '');
    if (cutoff != null && (!Number.isFinite(ts) || ts < cutoff)) continue;
    const named = typeof row.gate === 'string' && row.gate && row.gate !== 'other' ? row.gate : '';
    const gate = named || gateName(typeof row.reason === 'string' ? row.reason : '');
    const bucket = gates.get(gate) || { gate, blocks: 0, false_blocks: 0 };
    bucket.blocks += 1;
    const task = typeof row.fleet_task === 'string' && row.fleet_task ? row.fleet_task : '';
    if (!task) unknown += 1;
    else if (index.later(task, ts)) bucket.false_blocks += 1;
    gates.set(gate, bucket);
  }
  return {
    gates: [...gates.values()].sort((a, b) => a.gate.localeCompare(b.gate)),
    unknown,
  };
}

function renderText(report) {
  const rows = report.gates.map((row) => [row.gate, String(row.blocks), String(row.false_blocks)]);
  rows.push(['無法判斷', String(report.unknown), '']);
  const head = ['gate', 'blocks', 'false_blocks'];
  const widths = head.map((label, i) => Math.max(label.length, ...rows.map((row) => (row[i] || '').length)));
  const line = (cols) => cols.map((col, i) => (i === 0 ? col.padEnd(widths[i]) : col.padStart(widths[i]))).join('  ');
  return [line(head), ...rows.map(line)].join('\n') + '\n';
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('node scripts/dispatch-gate-stats.js [--since 14d] [--refusals FILE] [--runs-dir DIR] [--json]\n');
    return 0;
  }
  const since = argValue(argv, '--since');
  const refusalsFile = argValue(argv, '--refusals') || defaultRefusals();
  const runsDir = argValue(argv, '--runs-dir') || manifestDir();
  const cutoff = parseSince(since, Date.now());
  const report = collect(readRefusals(refusalsFile), runsDir, cutoff);
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(report) + '\n');
  else process.stdout.write(renderText(report));
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { collect, parseSince, gateStatsMain: main };
