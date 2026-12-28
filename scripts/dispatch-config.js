#!/usr/bin/env node
'use strict';
// dispatch-config.js — per-seat dispatch_defaults overrides.
//   set <item>=<value> --reason <text> --until <time> [--seat <seat>]
//   clear <item> [--seat <seat>]
//   show [--json] [--seat <seat>] [--repo <repo>] [--size <size>]
// List values are comma-separated. set requires a reason (<=200 chars) and an
// expiry within 7 days; anything else is refused with a non-zero exit.
const fs = require('fs');
const path = require('path');
const lib = require('./lib/dispatch-config');

function fail(msg) { process.stderr.write(`dispatch-config: ${msg}\n`); process.exitCode = 1; }
function parseFlags(argv) {
  const flags = {}; const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); flags[k] = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true; }
    else pos.push(a);
  }
  return { flags, pos };
}
function loadPoolDoc(env) {
  try { return require('./lib/model-pool').loadModelPool({ env }).doc; } catch { return {}; }
}
function parseValue(key, raw) {
  if (key === 'max_parallel') return raw === 'null' ? null : Number(raw);
  if (key === 'max_attempts' || key === 'disk_stop_gb') return Number(raw);
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}
function writeOverride(seat, items, env) {
  const dir = lib.overrideDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = lib.overridePath(seat, env);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ schema: 'fleet.dispatch-config-override/1', items }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function main(argv, env = process.env) {
  const { flags, pos } = parseFlags(argv);
  const cmd = pos[0];
  const seat = flags.seat || lib.resolveSeat(env);
  if (!cmd) { fail('usage: dispatch-config.js set|clear|show'); return; }
  if (!seat) { fail('no seat: pass --seat or set AUTOPILOT_FLEET_ADDRESS'); return; }
  if (cmd === 'set') {
    const spec = pos[1] || '';
    const eq = spec.indexOf('=');
    if (eq < 0) { fail('set needs <item>=<value>'); return; }
    const key = spec.slice(0, eq); const raw = spec.slice(eq + 1);
    if (!lib.isItemKey(key)) { fail(`unknown item: ${key}`); return; }
    if (!flags.reason || !String(flags.reason).trim()) { fail('set requires --reason'); return; }
    if (String(flags.reason).length > lib.MAX_REASON) { fail(`--reason exceeds ${lib.MAX_REASON} characters`); return; }
    if (!flags.until) { fail('set requires --until'); return; }
    const untilMs = Date.parse(String(flags.until));
    if (!Number.isFinite(untilMs)) { fail('--until is not a parseable time'); return; }
    const now = Date.now();
    if (untilMs <= now) { fail('--until is in the past'); return; }
    if (untilMs - now > lib.MAX_UNTIL_MS) { fail('--until is more than 7 days away'); return; }
    const value = parseValue(key, raw);
    const why = lib.validateValue(key, value, loadPoolDoc(env));
    if (why) { fail(`invalid value for ${key}: ${why}`); return; }
    // Read-modify-write under the override lock; a corrupt file is refused, never clobbered.
    const res = lib.withLockPath(`${lib.overridePath(seat, env)}.lock`, () => {
      const checked = lib.readOverrideChecked(seat, env);
      if (checked.status === 'corrupt') return { error: `existing override file is corrupt (${checked.error || 'unreadable'}); refusing to overwrite` };
      const items = { ...checked.items };
      items[key] = { value, reason: String(flags.reason), until: new Date(untilMs).toISOString(), set_at: new Date(now).toISOString() };
      writeOverride(seat, items, env);
      return { ok: true };
    });
    if (!res.acquired) { fail('override lock unavailable; set aborted'); return; }
    if (res.result && res.result.error) { fail(res.result.error); return; }
    lib.refreshSeatStatus({ seat, repo: lib.resolveRepo(env), env, poolDoc: loadPoolDoc(env) });
    process.stdout.write(`${key}=${JSON.stringify(value)} until=${new Date(untilMs).toISOString()}\n`);
    return;
  }
  if (cmd === 'clear') {
    const key = pos[1];
    if (!lib.isItemKey(key)) { fail(`unknown item: ${key}`); return; }
    const res = lib.withLockPath(`${lib.overridePath(seat, env)}.lock`, () => {
      const checked = lib.readOverrideChecked(seat, env);
      if (checked.status === 'corrupt') return { error: `existing override file is corrupt (${checked.error || 'unreadable'}); refusing to overwrite` };
      if (!Object.prototype.hasOwnProperty.call(checked.items, key)) return { ok: true, changed: false };
      const items = { ...checked.items };
      delete items[key];
      writeOverride(seat, items, env);
      return { ok: true, changed: true };
    });
    if (!res.acquired) { fail('override lock unavailable; clear aborted'); return; }
    if (res.result && res.result.error) { fail(res.result.error); return; }
    if (res.result && res.result.changed) lib.refreshSeatStatus({ seat, repo: lib.resolveRepo(env), env, poolDoc: loadPoolDoc(env) });
    process.stdout.write(`cleared ${key}\n`);
    return;
  }
  if (cmd === 'show') {
    const repo = flags.repo || lib.resolveRepo(env);
    const eff = lib.effective({ seat, repo, env, poolDoc: loadPoolDoc(env) });
    if (flags.size !== undefined) {
      if (!lib.SIZES.includes(flags.size)) return fail('unknown size');
      for (const key of Object.keys(eff)) {
        if (lib.parseItem(key).size !== flags.size) delete eff[key];
      }
    }
    if (flags.json) { process.stdout.write(`${JSON.stringify({ seat, repo, items: eff }, null, 2)}\n`); return; }
    for (const [k, e] of Object.entries(eff)) {
      process.stdout.write(`${k} = ${JSON.stringify(e.value)} (${e.source})${e.reason ? ` reason=${e.reason}` : ''}${e.until ? ` until=${e.until}` : ''}\n`);
    }
    return;
  }
  fail(`unknown command: ${cmd}`);
}
if (require.main === module) main(process.argv.slice(2));
module.exports = { parseValue, writeOverride };
