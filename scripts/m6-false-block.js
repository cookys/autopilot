#!/usr/bin/env node
'use strict';
// m6-false-block.js — record M6 merge-gate false blocks in the gate's own local audit log
// (stopLib.auditPath: AUTOPILOT_STOP_AUDIT or <state root>/stop-aggregator-audit.jsonl). Local state only, never tracked.
//   node scripts/m6-false-block.js record --task <id> --pm-msg <id> [--reason no_plan] [--kind a] [--note <text>] [--source test-only|relocation] [--file <judged path>]...
//   node scripts/m6-false-block.js list
// Row: { at, gate:'m6-merge-gate', verdict:'false_block', reason, kind, task, pm_release_msg, note?, source?, file?: [judged paths] }. Idempotent per task+pm-msg.
// Exit: 0 ok; 2 usage error.
// Tests: scripts/m6-false-block.test.js
const fs = require('fs');
const stopLib = require('../hooks/stop-aggregator-lib');
const GATE = 'm6-merge-gate';

function readRows(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const rows = [];
  for (const l of text.split('\n')) { try { const r = JSON.parse(l); if (r && r.verdict === 'false_block' && r.gate === GATE) rows.push(r); } catch { /* skip */ } }
  return rows;
}

function main(argv, env = process.env) {
  const [cmd, ...rest] = argv;
  const a = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith('--') || rest[i + 1] === undefined) { process.stderr.write('m6-false-block: bad args\n'); return 2; }
    const k = rest[i].slice(2);
    if (k === 'file') (a.files = a.files || []).push(rest[i + 1]); else a[k] = rest[i + 1];
  }
  const file = stopLib.auditPath(env);
  if (cmd === 'list') { for (const r of readRows(file)) process.stdout.write(`${JSON.stringify(r)}\n`); return 0; }
  if (cmd !== 'record' || !a.task || !a['pm-msg']) { process.stderr.write('usage: m6-false-block.js record --task <id> --pm-msg <id> [--reason r] [--kind k] [--note t] [--source s] [--file path]... | list\n'); return 2; }
  if (readRows(file).some((r) => r.task === a.task && r.pm_release_msg === a['pm-msg'])) { process.stdout.write(`exists ${a.task}\n`); return 0; }
  const row = { at: new Date().toISOString(), gate: GATE, verdict: 'false_block', reason: a.reason || 'no_plan', kind: a.kind || 'a', task: a.task, pm_release_msg: a['pm-msg'] };
  if (a.note) row.note = a.note;
  if (a.source) row.source = a.source;
  if (a.files) row.file = a.files;
  stopLib.appendRow(file, row);
  process.stdout.write(`recorded ${a.task}\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main, readRows };
