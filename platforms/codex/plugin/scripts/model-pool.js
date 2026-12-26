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

const fs = require('fs');
const {
  loadModelPool,
  rolePool,
  roleAllows,
  composePool,
  validate,
  assembleDoc,
  fleetFieldError,
  validateTrioBlock,
  runnerDefaultModel,
  renameModel,
} = require('./lib/model-pool');

function usage() {
  process.stdout.write('usage: model-pool.js show [--role R]\n');
  process.stdout.write('       model-pool.js consult --role R --model M [--runner U]\n');
  process.stdout.write('       model-pool.js pool-rows --role R\n');
  process.stdout.write('       model-pool.js default-model --runner U --role R\n');
  process.stdout.write('       model-pool.js rename-model --runner U --model M\n');
  process.stdout.write('       model-pool.js source\n');
  process.stdout.write('       model-pool.js compose --trio F --version N\n');
  process.stdout.write('       model-pool.js check --file F\n');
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
  if (cmd === 'compose' || cmd === 'check') return composeOrCheck(cmd, argv);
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
    const age = loaded.stale && loaded.cache_age_seconds != null ? ` age=${loaded.cache_age_seconds}s` : '';
    const reason = loaded.reason === 'no_source' ? ' reason=no_source' : '';
    process.stdout.write(`source ${loaded.source}${loaded.stale ? ' stale' : ''}${age}${reason}\n`);
    for (const r of roles) {
      const { pool } = rolePool(r);
      printTable(r, pool);
    }
    return 0;
  }

  if (cmd === 'default-model' || cmd === 'rename-model') {
    // Dispatch consults for the bash rails (lib/agy-model-alias.sh): the runner's
    // default model for a role, and the fleet rename for a model. Each prints one
    // line — the model id — and exits 0; an empty line means "no configured row".
    if (cmd === 'default-model' && (!runner || !role)) {
      process.stderr.write('model-pool: default-model needs --runner and --role\n');
      return 2;
    }
    if (cmd === 'rename-model' && (!runner || !model)) {
      process.stderr.write('model-pool: rename-model needs --runner and --model\n');
      return 2;
    }
    if (cmd === 'default-model') {
      process.stdout.write(`${runnerDefaultModel(runner, role)}\n`);
    } else {
      process.stdout.write(`${renameModel(runner, model).model}\n`);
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

  if (cmd === 'pool-rows') {
    // Dispatch rails (resolve-dispatch.sh reviewer fallback): the role's published pool
    // rows in pool order — side, runner, model, one TSV line each. Listing only; the
    // caller owns the skip rules and checks `source` before walking.
    if (!role) {
      process.stderr.write('model-pool: pool-rows needs --role\n');
      return 2;
    }
    const { pool } = rolePool(role);
    for (const side of ['cloud', 'local']) {
      for (const row of pool[side] || []) {
        process.stdout.write(`${side}\t${row.runner}\t${row.model}\n`);
      }
    }
    return 0;
  }

  process.stderr.write(`model-pool: unknown command ${cmd}\n`);
  return 2;
}

function composeOrCheck(cmd, argv) {
  if (cmd === 'compose') {
    let trioFile = '';
    let version = '';
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--trio' || a === '--version') {
        const v = take(argv, i);
        if (v === null) {
          process.stderr.write(`model-pool: missing ${a} value\n`);
          return 2;
        }
        i += 1;
        if (a === '--trio') trioFile = v;
        else version = v;
      } else {
        process.stderr.write(`model-pool: unknown arg ${a}\n`);
        return 2;
      }
    }
    if (!trioFile || version === '' || !/^\d+$/.test(version)) {
      process.stderr.write('model-pool: compose needs --trio F and --version N\n');
      return 2;
    }
    let trio;
    try { trio = JSON.parse(fs.readFileSync(trioFile, 'utf8')); } catch (e) {
      process.stderr.write(`model-pool: unreadable trio (${e.message})\n`);
      return 1;
    }
    const body = trio && trio.trio ? trio.trio : trio;
    try {
      const doc = composePool({ trio: body, version: Number(version) });
      process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
      return 0;
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
  }

  if (cmd === 'check') {
    let file = '';
    for (let i = 1; i < argv.length; i += 1) {
      const a = argv[i];
      if (a === '--file') {
        const v = take(argv, i);
        if (v === null) {
          process.stderr.write('model-pool: missing --file value\n');
          return 2;
        }
        i += 1;
        file = v;
      } else {
        process.stderr.write(`model-pool: unknown arg ${a}\n`);
        return 2;
      }
    }
    if (!file) {
      process.stderr.write('model-pool: check needs --file F\n');
      return 2;
    }
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      process.stderr.write(`model-pool: unreadable file (${e.message})\n`);
      return 1;
    }
    const assembled = doc && typeof doc === 'object' && !Array.isArray(doc) ? assembleDoc(doc).doc : doc;
    const why = validate(assembled);
    if (why) {
      process.stderr.write(`model-pool: validate ${why}\n`);
      return 1;
    }
    const fleetWhy = fleetFieldError(doc);
    if (fleetWhy) {
      process.stderr.write(`model-pool: fleet ${fleetWhy}\n`);
      return 1;
    }
    if (doc.trio != null) {
      const block = validateTrioBlock(doc.trio);
      if (typeof block === 'string') {
        process.stderr.write(`model-pool: trio ${block}\n`);
        return 1;
      }
    }
    process.stdout.write('ok\n');
    return 0;
  }
  return 2;
}

process.exitCode = main(process.argv.slice(2));
