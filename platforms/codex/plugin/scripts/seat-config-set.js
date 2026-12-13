#!/usr/bin/env node
'use strict';

// Edit an autopilot JSON configuration; changes require --apply.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function fail(message) { throw new Error(message); }
function shellQuote(s) { return "'" + s.replace(/'/g, "'\\''") + "'"; }
function parts(key) {
  const p = key.split('.');
  if (p.some(x => !x || ['__proto__', 'prototype', 'constructor'].includes(x))) fail('Invalid dotted key');
  return p;
}
function parentFor(root, keys, create) {
  let obj = root;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(obj, key) && create) obj[key] = {};
    if (!Object.hasOwn(obj, key) && !create) return null;
    if (!obj[key] || typeof obj[key] !== 'object' || Array.isArray(obj[key])) fail('Expected an object at ' + key);
    obj = obj[key];
  }
  return obj;
}
function main(args) {
  let config = path.join(process.env.HOME || fail('HOME is required'), '.autopilot', 'config.json');
  let apply = false;
  const operations = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--apply') { apply = true; continue; }
    if (!['--config', '--set', '--remove-from'].includes(arg) || i + 1 >= args.length) fail('Invalid argument: ' + arg);
    const value = args[++i];
    if (arg === '--config') { config = value; continue; }
    const split = value.indexOf('=');
    if (split < 1) fail('Expected dotted.key=value');
    const keys = parts(value.slice(0, split));
    const raw = value.slice(split + 1);
    operations.push({ arg, keys, value: arg === '--set' ? JSON.parse(raw) : raw });
  }
  if (!operations.length) fail('At least one operation is required');
  config = path.resolve(config);
  // Reject the lexical path and any existing symlink resolution into .claude.
  const forbidden = p => p.split(path.sep).includes('.claude');
  if (forbidden(config) || forbidden(fs.realpathSync(config))) fail('Refusing .claude path');
  const before = fs.readFileSync(config);
  const data = JSON.parse(before);
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('Config must be a JSON object');
  const original = JSON.stringify(data);
  for (const op of operations) {
    const parent = parentFor(data, op.keys, op.arg === '--set');
    if (!parent) continue;
    const key = op.keys[op.keys.length - 1];
    if (op.arg === '--set') parent[key] = op.value;
    else if (Object.hasOwn(parent, key)) {
      if (!Array.isArray(parent[key])) fail('Expected an array at ' + op.keys.join('.'));
      parent[key] = parent[key].filter(item => item !== op.value);
    }
  }
  if (JSON.stringify(data) === original) { console.log('unchanged'); return; }
  const after = Buffer.from(JSON.stringify(data, null, 2) + '\n');
  if (!apply) {
    console.log('--- ' + config + '\n+++ ' + config + '\n-' + before.toString().replace(/\n/g, '\n-').replace(/-$/, '') + '+' + after.toString().replace(/\n/g, '\n+').replace(/\+$/, ''));
    return;
  }
  const hash = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);
  const srcMode = fs.statSync(config).mode & 0o777;
  let epoch = Date.now();
  let backup;
  while (true) {
    backup = config + '.bak.' + epoch++;
    try {
      fs.copyFileSync(config, backup, fs.constants.COPYFILE_EXCL);
      // copyFileSync leaves the pre-image at 0666 & ~umask on runtimes that do
      // not preserve source mode; pin the bits so a 0600 config never backs up
      // world-readable under a traversable parent.
      fs.chmodSync(backup, fs.statSync(config).mode & 0o777);
      break;
    }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  // The backup holds the seat tokens. copyFileSync only preserves the source mode on its reflink
  // path; where that is unavailable the copy lands on 0666 & ~umask, so a 0600 config would be
  // stored group/world-readable. Pin the backup to the mode the config already had.
  try { fs.chmodSync(backup, srcMode); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const tmp = config + '.tmp.' + process.pid + '.' + crypto.randomBytes(6).toString('hex');
  try {
    fs.writeFileSync(tmp, after, { flag: 'wx', mode: fs.statSync(config).mode & 0o777 });
    fs.renameSync(tmp, config);
  } finally { try { fs.unlinkSync(tmp); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
  console.log('before_sha16=' + hash(before));
  console.log('after_sha16=' + hash(after));
  console.log('backup=' + backup);
  console.log('rollback: cp -p ' + shellQuote(backup) + ' ' + shellQuote(config));
}
try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exitCode = 1; }
