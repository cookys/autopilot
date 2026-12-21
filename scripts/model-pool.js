#!/usr/bin/env node
'use strict';
// model-pool.js — print the fleet.model-pool role pools, or answer dispatch consults.
//
//   node scripts/model-pool.js show [--role R]
//   node scripts/model-pool.js consult --role R --model M [--runner U]
//   node scripts/model-pool.js source
//
// show writes a readable table to stdout. consult exits 0 when the model is in the
// role pool (or the pool is empty), 1 otherwise. source prints feed|cache|builtin.
//
// Node >= 20.10, built-ins only.

const {
  loadModelPool,
  rolePool,
  roleAllows,
} = require('./lib/model-pool');

function usage() {
  process.stdout.write('usage: model-pool.js show [--role R]\n');
  process.stdout.write('       model-pool.js consult --role R --model M [--runner U]\n');
  process.stdout.write('       model-pool.js source\n');
}

function take(argv, i) {
  const next = argv[i + 1];
  if (next === undefined || String(next).startsWith('--')) return null;
  return next;
}

function pad(s, n) {
  const t = String(s);
  return t.length >= n ? t : t + ' '.repeat(n - t.length);
}

function printTable(role, pool) {
  const rows = [];
  for (const side of ['cloud', 'local']) {
    for (const row of pool[side] || []) {
      rows.push({ side, runner: row.runner, model: row.model, hint: row.hint });
    }
  }
  process.stdout.write(`role ${role}\n`);
  if (!rows.length) {
    process.stdout.write('  (empty)\n');
    return;
  }
  const wSide = Math.max(4, ...rows.map((r) => r.side.length));
  const wRun = Math.max(6, ...rows.map((r) => String(r.runner).length));
  const wMod = Math.max(5, ...rows.map((r) => String(r.model).length));
  process.stdout.write(`  ${pad('side', wSide)}  ${pad('runner', wRun)}  ${pad('model', wMod)}  hint\n`);
  for (const r of rows) {
    process.stdout.write(`  ${pad(r.side, wSide)}  ${pad(r.runner, wRun)}  ${pad(r.model, wMod)}  ${r.hint}\n`);
  }
}

function main(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    usage();
    return argv.length === 0 ? 2 : 0;
  }
  const cmd = argv[0];
  let role = '';
  let model = '';
  let runner = '';
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--role' || a === '--model' || a === '--runner') {
      const v = take(argv, i);
      if (v === null) {
        process.stderr.write(`model-pool: missing ${a} value\n`);
        return 2;
      }
      i += 1;
      if (a === '--role') role = v;
      else if (a === '--model') model = v;
      else runner = v;
    } else {
      process.stderr.write(`model-pool: unknown arg ${a}\n`);
      return 2;
    }
  }

  if (cmd === 'source') {
    const loaded = loadModelPool();
    process.stdout.write(`${loaded.source}\n`);
    return 0;
  }

  if (cmd === 'show') {
    const loaded = loadModelPool();
    const roles = role ? [role] : Object.keys(loaded.doc.role_pools || {});
    process.stdout.write(`source ${loaded.source}\n`);
    for (const r of roles) {
      const { pool } = rolePool(r);
      printTable(r, pool);
    }
    return 0;
  }

  if (cmd === 'consult') {
    if (!role || !model) {
      process.stderr.write('model-pool: consult needs --role and --model\n');
      return 2;
    }
    const loaded = loadModelPool();
    if (loaded.source === 'builtin') return 0;
    return roleAllows(role, runner, model) ? 0 : 1;
  }

  process.stderr.write(`model-pool: unknown command ${cmd}\n`);
  return 2;
}

process.exitCode = main(process.argv.slice(2));
