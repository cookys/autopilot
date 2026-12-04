'use strict';
// routing-table.js — single-source reader for scripts/lib/routing-table.json.
//
// Exports: load(), role(name), treeRole(name), trio(), seatPreference(), lanes(), pace(), poolMechRoute(), ROUTING_TABLE_PATH.
// CLI:     node scripts/lib/routing-table.js role <name>
//          node scripts/lib/routing-table.js tree-role <name>
//          node scripts/lib/routing-table.js trio
//
// Node >= 20.10, built-ins only.

const fs = require('fs');
const path = require('path');

const DEFAULT_PATH = path.join(__dirname, 'routing-table.json');

let _cachedPath = null;
let _cachedData = null;

function resolvePath() {
  return process.env.AUTOPILOT_ROUTING_TABLE_PATH || DEFAULT_PATH;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const key of Object.keys(obj)) {
      deepFreeze(obj[key]);
    }
  }
  return obj;
}

function load() {
  const target = resolvePath();
  if (_cachedData && _cachedPath === target) {
    return _cachedData;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (e) {
    const err = new Error(`routing-table: unreadable table (${e.message})`);
    err.code = 3;
    throw err;
  }
  _cachedPath = target;
  _cachedData = deepFreeze(parsed);
  return _cachedData;
}

function role(name) {
  const roles = load().roles || {};
  return Object.prototype.hasOwnProperty.call(roles, name) ? roles[name] : null;
}

function treeRole(name) {
  const treeRoles = load().tree_roles || {};
  return Object.prototype.hasOwnProperty.call(treeRoles, name) ? treeRoles[name] : null;
}

function trio() {
  const seats = load().trio;
  if (!Array.isArray(seats)) {
    const err = new Error('routing-table: missing trio list');
    err.code = 3;
    throw err;
  }
  return seats;
}

function seatPreference() {
  return load().seat_preference || [];
}

function lanes() {
  const l = load().lanes;
  if (!l || typeof l !== 'object' || Array.isArray(l)) {
    const err = new Error('routing-table: missing lanes map');
    err.code = 3;
    throw err;
  }
  return l;
}

function pace() {
  const p = load().pace;
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    const err = new Error('routing-table: missing pace config');
    err.code = 3;
    throw err;
  }
  return p;
}

function poolMechRoute() {
  const m = load().pool_mech_route;
  if (!m || typeof m !== 'object' || Array.isArray(m)) {
    const err = new Error('routing-table: missing pool_mech_route config');
    err.code = 3;
    throw err;
  }
  return m;
}

function main(argv) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write('usage: routing-table.js role <name> | tree-role <name> | trio\n');
    return argv.length === 0 ? 2 : 0;
  }
  const cmd = argv[0];
  const name = argv[1];
  if (cmd === 'role') {
    if (!name) {
      process.stderr.write('routing-table: missing role name\n');
      return 2;
    }
    const entry = role(name);
    if (!entry) {
      const known = Object.keys(load().roles || {}).join(' ');
      process.stderr.write(`unknown role: ${name} (known: ${known})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return 0;
  }
  if (cmd === 'tree-role') {
    if (!name) {
      process.stderr.write('routing-table: missing tree-role name\n');
      return 2;
    }
    const entry = treeRole(name);
    if (!entry) {
      const known = Object.keys(load().tree_roles || {}).join(' ');
      process.stderr.write(`unknown tree role: ${name} (known: ${known})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(entry)}\n`);
    return 0;
  }
  if (cmd === 'trio') {
    process.stdout.write(`${JSON.stringify(trio())}\n`);
    return 0;
  }
  process.stderr.write(`routing-table: unknown command ${cmd}\n`);
  return 2;
}

module.exports = {
  load,
  role,
  treeRole,
  trio,
  seatPreference,
  lanes,
  pace,
  poolMechRoute,
  ROUTING_TABLE_PATH: DEFAULT_PATH,
};

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = e.code || 3;
  }
}
