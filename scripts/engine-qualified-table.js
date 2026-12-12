#!/usr/bin/env node
'use strict';

// Project scorecard JSONL rows into the G1 readout's qualification table.
const fs = require('fs');
const path = require('path');
const os = require('os');

function main(args) {
  let store = path.join(process.env.ENGINE_SCORECARD_DIR || path.join(os.homedir(), '.autopilot', 'engine-scorecard'), 'scorecard.jsonl');
  let out;
  for (let i = 0; i < args.length; i++) {
    if (!['--store', '--out'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('usage: engine-qualified-table.js [--store <jsonl>] [--out <file>]');
    if (args[i] === '--store') store = args[++i];
    else out = args[++i];
  }
  if (out && (path.resolve(out) === path.resolve(store) || (fs.existsSync(out) && fs.existsSync(store) && fs.statSync(out).ino === fs.statSync(store).ino && fs.statSync(out).dev === fs.statSync(store).dev))) throw new Error('output must not overwrite store');
  const content = fs.readFileSync(store, 'utf8');
  const rows = content.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const row = JSON.parse(line);
    if (!row || typeof row.runner !== 'string' || typeof row.engine !== 'string' || typeof row.role !== 'string') throw new Error('scorecard row needs runner, engine and role');
    return { runner: row.runner, model: row.engine, role: row.role, admission_status: row.admission_status || row.status || 'no_record' };
  });
  const json = `${JSON.stringify(rows, null, 2)}\n`;
  if (out) fs.writeFileSync(out, json);
  else process.stdout.write(json);
}

try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
