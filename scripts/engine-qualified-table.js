#!/usr/bin/env node
'use strict';

// Project scorecard JSONL rows into the G1 readout's qualification table.
const fs = require('fs');
const path = require('path');
const os = require('os');

function importEvidence(args, defaultStore) {
  let store = defaultStore, evidence, apply = false;
  const identities = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') { apply = true; continue; }
    if (!['--store', '--evidence', '--identity'].includes(arg) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('usage: import --evidence <jsonl> --identity <json> [--identity <json> ...] [--store <jsonl>] [--apply]');
    const value = args[++i];
    if (arg === '--store') store = value;
    else if (arg === '--evidence') evidence = value;
    else identities.push(value);
  }
  if (!evidence || !identities.length) throw new Error('import requires evidence and identity');
  const byRole = new Map();
  for (const file of identities) {
    const identity = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!identity.role || !identity.runner || !identity.model || byRole.has(identity.role)) throw new Error('identity requires unique role, runner and model');
    byRole.set(identity.role, identity);
  }
  const parseLines = content => content.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const existing = fs.existsSync(store) ? fs.readFileSync(store, 'utf8') : '';
  const seen = new Set(parseLines(existing).map(row => row.source_event_id).filter(Boolean));
  const rows = [];
  for (const event of parseLines(fs.readFileSync(evidence, 'utf8'))) {
    const item = event.evidence;
    if (!event.event_id || !item || typeof item.state !== 'string' || !item.state || !item.observed_at || !byRole.has(item.role)) throw new Error('evidence requires event_id, state, observed_at and a matching identity role');
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    const identity = byRole.get(item.role);
    rows.push({ runner: identity.runner, model: identity.model, role: item.role, admission_status: item.state, source_event_id: event.event_id, observed_at: item.observed_at, imported_at: new Date().toISOString() });
  }
  if (apply && rows.length) {
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.appendFileSync(store, (existing && !existing.endsWith('\n') ? '\n' : '') + rows.map(JSON.stringify).join('\n') + '\n');
  }
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
}

function main(args) {
  let store = path.join(process.env.ENGINE_SCORECARD_DIR || path.join(os.homedir(), '.autopilot', 'engine-scorecard'), 'scorecard.jsonl');
  if (args[0] === 'import') return importEvidence(args.slice(1), store);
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
    if (!row || typeof row.runner !== 'string' || typeof (row.model || row.engine) !== 'string' || typeof row.role !== 'string') throw new Error('scorecard row needs runner, model or engine, and role');
    return { runner: row.runner, model: row.model || row.engine, role: row.role, admission_status: row.admission_status || row.status || 'no_record' };
  });
  const json = `${JSON.stringify(rows, null, 2)}\n`;
  if (out) fs.writeFileSync(out, json);
  else process.stdout.write(json);
}

try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
