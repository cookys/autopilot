'use strict';
require('../hooks/tests/isolate-self.js');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const MOD = path.join(__dirname, 'lib', 'fleet-read-cache.js');
const P0_HOOK = path.join(__dirname, '..', 'hooks', 'pm-p0-stop-gate.js');
const { clampTtl } = require(MOD);

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frc-'));
  const fleet = path.join(root, 'fleet');
  fs.writeFileSync(fleet, `#!/bin/sh
echo x >> "${root}/count"
[ -n "$FRC_SLEEP" ] && sleep "$FRC_SLEEP"
[ -e "${root}/fail" ] && exit 1
printf '%s' '[]'
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: path.join(root, 'run'), FLEET_BIN: fleet, FLEET_ADDRESS: 'ns/c/m' };
  fs.mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const spawns = () => (fs.existsSync(path.join(root, 'count')) ? fs.readFileSync(path.join(root, 'count'), 'utf8').split('\n').filter(Boolean).length : 0);
  return { root, env, fleet, spawns };
}

const ARGV = ['tasks', '--all', '--json'];
const callIn = (sb, extra = {}, modPath = MOD) => require(modPath).cachedFleetRead(ARGV, { env: { ...sb.env, ...extra }, bin: sb.fleet, timeoutMs: 4000 });

function expire(sb) {
  const dir = path.join(sb.env.XDG_RUNTIME_DIR, 'autopilot', 'fleet-read-cache');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(dir, f);
    const e = JSON.parse(fs.readFileSync(p, 'utf8'));
    e.at -= 120000;
    fs.writeFileSync(p, JSON.stringify(e));
  }
}

test('fresh hit spawns zero fleet calls', () => {
  const sb = sandbox();
  const a = callIn(sb);
  assert.ok(a.ok && !a.fromCache);
  const b = callIn(sb);
  assert.ok(b.ok && b.fromCache);
  assert.strictEqual(b.stdout, '[]');
  assert.strictEqual(sb.spawns(), 1);
  const dir = path.join(sb.env.XDG_RUNTIME_DIR, 'autopilot', 'fleet-read-cache');
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  const f = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  assert.strictEqual(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600);
});

test('5 concurrent processes on a cold cache spawn fleet exactly once', async () => {
  const sb = sandbox();
  const code = `const r=require(${JSON.stringify(MOD)}).cachedFleetRead(${JSON.stringify(ARGV)},{bin:${JSON.stringify(sb.fleet)},timeoutMs:8000});process.stdout.write(r.ok?'ok':'bad:'+r.why)`;
  const kids = Array.from({ length: 5 }, () => new Promise((res) => {
    let out = '';
    const c = spawn(process.execPath, ['-e', code], { env: { ...sb.env, FRC_SLEEP: '0.6' } });
    c.stdout.on('data', (d) => { out += d; });
    c.on('close', () => res(out));
  }));
  const outs = await Promise.all(kids);
  assert.deepStrictEqual(outs, ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.strictEqual(sb.spawns(), 1);
});

test('failed reads are not cached; expired + failing fleet is ok:false, never the stale entry', () => {
  const sb = sandbox();
  assert.ok(callIn(sb).ok);
  expire(sb);
  fs.writeFileSync(path.join(sb.root, 'fail'), '');
  const r = callIn(sb);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.fromCache, false);
  assert.match(r.why, /rc 1/);
  // a failure is not cached either: the next call spawns again
  const n = sb.spawns();
  assert.strictEqual(callIn(sb).ok, false);
  assert.strictEqual(sb.spawns(), n + 1);
});

test('negative control: a mutant that serves the stale entry on a failed refresh turns the check red', () => {
  const sb = sandbox();
  const src = fs.readFileSync(MOD, 'utf8');
  const anchor = "        if (r.ok) writeEntry(file, { at: Date.now(), argv, status: r.status, stdout: r.stdout });\n";
  assert.ok(src.includes(anchor));
  const mutant = path.join(sb.root, 'mutant.js');
  fs.copyFileSync(path.join(__dirname, 'lib', 'fleet-hub-breaker.js'), path.join(sb.root, 'fleet-hub-breaker.js'));
  fs.writeFileSync(mutant, src.replace(anchor, `${anchor}        if (!r.ok) { const old = readEntry(file); if (old) return { ok: true, stdout: old.stdout, stderr: '', status: old.status, fromCache: true, ageMs: Date.now() - old.at, why: '' }; }\n`));
  assert.ok(callIn(sb, {}, mutant).ok);
  expire(sb);
  fs.writeFileSync(path.join(sb.root, 'fail'), '');
  assert.strictEqual(callIn(sb, {}, mutant).ok, true, 'mutant serves stale (this is the bug the real module must not have)');
  assert.strictEqual(callIn(sb).ok, false, 'real module refuses');
});

// Since hook slim (f015d01284) an unreadable state is fail-open: the Stop passes and one audit row
// `unknown_allow` is written. The invariant here: an expired entry is never served when fleet fails.
test('hook records unknown_allow (never the stale entry) when the entry is expired and fleet fails', () => {
  const sb = sandbox();
  const audit = path.join(sb.root, 'audit.jsonl');
  const env = { ...sb.env, XDG_STATE_HOME: path.join(sb.root, 'state'), AUTOPILOT_STOP_AUDIT: audit, AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude' };
  const run = () => spawnSync(process.execPath, [P0_HOOK], { input: JSON.stringify({ session_id: 'sess-frc' }), env, encoding: 'utf8' });
  assert.strictEqual(run().stdout.trim(), '', 'readable empty list is silent');
  const auditRows = () => (fs.existsSync(audit) ? fs.readFileSync(audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  assert.ok(!auditRows().some((r) => /unknown_allow/.test(JSON.stringify(r))), 'a readable read is not unknown');
  expire(sb);
  fs.writeFileSync(path.join(sb.root, 'fail'), '');
  const r = run();
  assert.strictEqual(r.status, 0, 'unknown state never blocks');
  assert.ok(auditRows().some((row) => /unknown_allow/.test(JSON.stringify(row))), 'the failed read is audited as unknown_allow, not served from the expired entry');
});

test('ttl clamp: default 20s, floor 15s, ceiling 30s', () => {
  assert.strictEqual(clampTtl(undefined), 20000);
  assert.strictEqual(clampTtl(1000), 15000);
  assert.strictEqual(clampTtl(120000), 30000);
  assert.strictEqual(clampTtl(25000), 25000);
});

test('stale lock from a dead holder is broken after timeout+2s', () => {
  const sb = sandbox();
  assert.ok(callIn(sb).ok);
  expire(sb);
  const dir = path.join(sb.env.XDG_RUNTIME_DIR, 'autopilot', 'fleet-read-cache');
  const j = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  const lock = path.join(dir, `${j}.lock`);
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const r = callIn(sb);
  assert.ok(r.ok && !r.fromCache);
});

// Review 01M9509FMS: a holder SIGKILLed by its hook timeout leaves a fresh lock; waiters must not fail until it ages out.
test('a fresh lock whose holder pid is gone is broken at once', () => {
  const sb = sandbox();
  assert.ok(callIn(sb).ok);
  expire(sb);
  const dir = path.join(sb.env.XDG_RUNTIME_DIR, 'autopilot', 'fleet-read-cache');
  const j = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, `${j}.lock`), dead.stdout);
  const t0 = Date.now();
  const r = callIn(sb);
  assert.ok(r.ok && !r.fromCache, `read must succeed, got ${JSON.stringify(r)}`);
  assert.ok(Date.now() - t0 < 1500, 'must not wait for the lock to age out');
});

// Review: `--mine` / `pm ...` answer for the calling seat; seats of one account share a uid, so an unscoped
// entry would hand one seat another seat's rows. Unscoped caller-dependent reads must not be cached.
test('caller-dependent argv without scope is a plain read; with scope it is cached per scope', () => {
  const { cachedFleetRead, callerDependent } = require('./lib/fleet-read-cache.js');
  const os = require('os'); const fs = require('fs'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-read-cache-scope-'));
  const calls = path.join(dir, 'calls');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${calls}"\necho '[]'\n`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, AUTOPILOT_LIVE_DIR: path.join(dir, 'live') };
  const n = () => fs.readFileSync(calls, 'utf8').trim().split('\n').length;
  assert.equal(callerDependent(['tasks', '--mine', '--json']), true);
  assert.equal(callerDependent(['pm', 'status', '--json']), true);
  assert.equal(callerDependent(['tasks', '--all', '--json']), false);
  cachedFleetRead(['tasks', '--mine', '--json'], { bin, env });
  cachedFleetRead(['tasks', '--mine', '--json'], { bin, env });
  assert.equal(n(), 2, 'unscoped --mine must spawn every time');
  cachedFleetRead(['pm', 'status', '--json'], { bin, env, scope: 'seat-a' });
  cachedFleetRead(['pm', 'status', '--json'], { bin, env, scope: 'seat-a' });
  assert.equal(n(), 3, 'same scope shares the entry');
  cachedFleetRead(['pm', 'status', '--json'], { bin, env, scope: 'seat-b' });
  assert.equal(n(), 4, 'another seat never reads seat-a entry');
  // `console --seat-view` answers for the calling seat too: unscoped it spawns every time.
  assert.equal(callerDependent(['console', '--json', '--seat-view']), true);
  assert.equal(callerDependent(['console', '--json']), false);
  cachedFleetRead(['console', '--json', '--seat-view'], { bin, env });
  cachedFleetRead(['console', '--json', '--seat-view'], { bin, env });
  assert.equal(n(), 6, 'unscoped --seat-view must spawn every time');
  fs.rmSync(dir, { recursive: true, force: true });
});
