#!/usr/bin/env node
'use strict';
// Summarise gate-deny.jsonl (written by hooks/lib/gate-mode.js recordDeny).
// Usage: node scripts/gate-deny-summary.js --gate <name> --days N [--json]
// Prints deny count, share of rows with operator_dir=true, and counts per rule.
// A missing log prints 0 and exits 0. Log path: AUTOPILOT_GATE_DENY_LOG, else gate-deny.jsonl
// beside the gate-mode log.
const fs = require('fs');
const path = require('path');
const { denyLogPath } = require(path.join(__dirname, '..', 'hooks', 'lib', 'gate-mode.js'));

function parseArgs(argv) {
  const o = { gate: '', days: 7, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--gate') o.gate = argv[++i] || '';
    else if (argv[i] === '--days') o.days = Number(argv[++i]);
    else if (argv[i] === '--json') o.json = true;
  }
  return o;
}

function summarize(file, gate, days, now = Date.now()) {
  const since = now - days * 86400000;
  const out = { gate, days, denies: 0, operator_dir_true: 0, operator_dir_ratio: 0, by_rule: {} };
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.gate !== gate) continue;
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t) || t < since) continue;
    out.denies += 1;
    if (r.operator_dir === true) out.operator_dir_true += 1;
    out.by_rule[r.rule] = (out.by_rule[r.rule] || 0) + 1;
  }
  out.operator_dir_ratio = out.denies ? out.operator_dir_true / out.denies : 0;
  return out;
}

if (require.main === module) {
  const o = parseArgs(process.argv.slice(2));
  if (!o.gate || !Number.isFinite(o.days) || o.days <= 0) {
    process.stderr.write('usage: gate-deny-summary.js --gate <name> --days N [--json]\n');
    process.exit(2);
  }
  const s = summarize(denyLogPath(), o.gate, o.days);
  if (o.json) process.stdout.write(`${JSON.stringify(s)}\n`);
  else {
    process.stdout.write(`gate ${s.gate}, last ${s.days} days: ${s.denies} denies, operator_dir true ${s.operator_dir_true} (${(s.operator_dir_ratio * 100).toFixed(1)}%)\n`);
    for (const [k, v] of Object.entries(s.by_rule).sort((a, b) => b[1] - a[1])) process.stdout.write(`  ${k}: ${v}\n`);
  }
}
module.exports = { summarize };
