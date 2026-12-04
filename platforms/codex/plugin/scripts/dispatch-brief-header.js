#!/usr/bin/env node
'use strict';

// Print an Agent brief header the dispatch-model-guard header checks accept.
// Cost text is costLineFor (the same line the guard requires) after the engine
// is confirmed in scripts/lib/routing-table.json, the table resolve-dispatch.sh reads.
// An engine that is not in that table exits 1 and prints no header.
//
//   node scripts/dispatch-brief-header.js \
//     --fleet-task <26-char id> --role <r> --lane <l> --size XS|S|M|L|XL \
//     --engine <e> [--model-reason <text>]

const path = require('path');
const { load } = require('./lib/routing-table');
const { isValidTaskId } = require('./lib/fleet-task-ref');
const {
  costLineFor,
  stagesLineForSize,
  LANE_RE,
  SIZE_RE,
} = require(path.join(__dirname, '..', 'hooks', 'lib', 'brief-header-template.js'));

function knownEngines(table) {
  const set = new Set();
  const add = (value) => {
    if (typeof value !== 'string') return;
    const token = value.trim().toLowerCase();
    if (token) set.add(token);
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    add(node.model);
    if (typeof node.engine === 'string') add(node.engine);
    if (typeof node.name === 'string' && (node.runner || node.model)) add(node.name);
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(table);
  for (const name of table.seat_preference || []) add(name);
  return set;
}

function usage() {
  process.stderr.write(
    'usage: dispatch-brief-header.js --fleet-task <id> --role <r> --lane <l> '
    + '--size XS|S|M|L|XL --engine <e> [--model-reason <text>]\n',
  );
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exit(0);
    }
    if (!arg.startsWith('--')) {
      process.stderr.write(`unknown arg: ${arg}\n`);
      usage();
      process.exit(2);
    }
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      process.stderr.write(`missing --${key} value\n`);
      usage();
      process.exit(2);
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      process.stderr.write(`duplicate --${key}\n`);
      process.exit(2);
    }
    out[key] = value;
    i += 1;
  }
  return out;
}

function oneLine(label, value) {
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n]/.test(value)) {
    process.stderr.write(`${label} must be one non-empty line\n`);
    process.exit(2);
  }
  return value.trim();
}

function main(argv) {
  const args = parseArgs(argv);
  for (const key of ['fleet-task', 'role', 'lane', 'size', 'engine']) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) {
      process.stderr.write(`missing --${key}\n`);
      usage();
      process.exit(2);
    }
  }
  const fleetTask = oneLine('fleet-task', args['fleet-task']);
  const role = oneLine('role', args.role);
  const lane = oneLine('lane', args.lane);
  const size = oneLine('size', args.size);
  const engine = oneLine('engine', args.engine);
  const modelReason = Object.prototype.hasOwnProperty.call(args, 'model-reason')
    ? oneLine('model-reason', args['model-reason'])
    : '';
  if (!isValidTaskId(fleetTask)) {
    process.stderr.write('fleet-task must be a 26-character id\n');
    process.exit(2);
  }
  if (!LANE_RE.test(`Lane: ${lane}`)) {
    process.stderr.write('lane must match Lane: slug\n');
    process.exit(2);
  }
  if (!SIZE_RE.test(`Size: ${size}`)) {
    process.stderr.write('size must be XS, S, M, L, or XL\n');
    process.exit(2);
  }
  const engineKey = engine.toLowerCase().split('@')[0];
  let table;
  try {
    table = load();
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(1);
  }
  if (!knownEngines(table).has(engineKey)) {
    process.stderr.write(`unknown engine: ${engine}\n`);
    process.exit(1);
  }
  const lines = [
    `Engine: ${engine}`,
    `Role: ${role}`,
    `Lane: ${lane}`,
    `Size: ${size}`,
    'Used-by: n/a generated',
  ];
  const cost = costLineFor(engine);
  if (cost) lines.push(cost);
  lines.push(`Model-Reason: ${modelReason || `routing-table default for role ${role}`}`);
  lines.push(stagesLineForSize(size));
  lines.push(`Fleet-Task: ${fleetTask}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { main, knownEngines };
