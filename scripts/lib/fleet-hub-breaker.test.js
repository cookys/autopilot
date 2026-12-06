'use strict';
// Hub-down breaker + identity cache. Sandbox HOME/XDG_RUNTIME_DIR/AUTOPILOT_LIVE_DIR; fake fleet = shell stub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const LIB = path.join(__dirname, 'fleet-hub-breaker.js');
const CACHE = path.join(__dirname, 'fleet-read-cache.js');
const TASK = path.join(__dirname, 'fleet-task.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-breaker-'));
  const live = path.join(root, 'live');
  const calls = path.join(root, 'calls.log');
  const mode = path.join(root, 'mode');
  fs.writeFileSync(mode, 'hang');
  const bin = path.join(root, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
echo "$@" >> "${calls}"
case "$1" in
  whoami) echo "ns/cour/seat-$(cat "${root}/who" 2>/dev/null || echo a)"; exit 0;;
esac
if [ "$(cat "${mode}")" = hang ]; then exec sleep 30; fi
echo '[]'
`, { mode: 0o755 });
  const env = { PATH: process.env.PATH, HOME: root, XDG_RUNTIME_DIR: root, AUTOPILOT_LIVE_DIR: live, FLEET_BIN: bin };
  const spawns = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l && !l.startsWith('whoami')).length : 0);
  const whoamis = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l.startsWith('whoami')).length : 0);
  return { root, live, env, bin, mode, spawns, whoamis, setMode: (m) => fs.writeFileSync(mode, m) };
}

const READ = `const { cachedFleetRead } = require(${JSON.stringify(CACHE)});
const r = cachedFleetRead(['tasks','--all','--json'], { timeoutMs: 400 });
process.stdout.write(JSON.stringify(r));`;
const readOnce = (env) => JSON.parse(spawnSync(process.execPath, ['-e', READ], { env, encoding: 'utf8', timeout: 10000 }).stdout);
const stateFile = (sb) => { const d = path.join(sb.live, 'fleet-hub-breaker'); return path.join(d, fs.readdirSync(d).find((f) => f.endsWith('.json'))); };

test('timeout opens the breaker; open reads return hub_down with no spawn', () => {
  const sb = sandbox();
  const r1 = readOnce(sb.env);
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.why, 'timeout');
  assert.strictEqual(sb.spawns(), 1);
  const t0 = Date.now();
  const r2 = readOnce(sb.env);
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.why, 'hub_down');
  assert.strictEqual(r2.stdout, '');
  assert.strictEqual(sb.spawns(), 1, 'no spawn while open');
  assert.ok(Date.now() - t0 < 3000);
  assert.strictEqual(fs.statSync(stateFile(sb)).mode & 0o777, 0o600);
});

test('probe after the window closes it on success, re-opens it on failure', () => {
  const sb = sandbox();
  readOnce(sb.env);
  const expire = () => { const f = stateFile(sb); fs.writeFileSync(f, JSON.stringify({ opened_at: 1, down_until: Date.now() - 1 })); };
  expire();
  const rFail = readOnce(sb.env); // probe, hub still hung
  assert.strictEqual(rFail.why, 'timeout');
  assert.strictEqual(sb.spawns(), 2);
  assert.strictEqual(readOnce(sb.env).why, 'hub_down');
  assert.strictEqual(sb.spawns(), 2);
  sb.setMode('ok');
  expire();
  const rOk = readOnce(sb.env);
  assert.strictEqual(rOk.ok, true);
  assert.strictEqual(sb.spawns(), 3);
  assert.ok(!fs.readdirSync(path.join(sb.live, 'fleet-hub-breaker')).some((f) => f.endsWith('.json')), 'closed: state removed');
});

test('5 concurrent processes while open spawn nothing', async () => {
  const sb = sandbox();
  readOnce(sb.env);
  const before = sb.spawns();
  const outs = await Promise.all([1, 2, 3, 4, 5].map(() => new Promise((res) => {
    const c = spawn(process.execPath, ['-e', READ], { env: sb.env });
    let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(JSON.parse(o)));
  })));
  assert.ok(outs.every((o) => !o.ok && o.why === 'hub_down'));
  assert.strictEqual(sb.spawns(), before);
});

test('after expiry exactly one of N concurrent processes probes', async () => {
  const sb = sandbox();
  readOnce(sb.env);
  fs.writeFileSync(stateFile(sb), JSON.stringify({ opened_at: 1, down_until: Date.now() - 1 }));
  const before = sb.spawns();
  const outs = await Promise.all([1, 2, 3, 4, 5].map(() => new Promise((res) => {
    const c = spawn(process.execPath, ['-e', READ], { env: sb.env });
    let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(JSON.parse(o)));
  })));
  assert.strictEqual(sb.spawns() - before, 1, 'single probe');
  assert.ok(outs.every((o) => !o.ok), 'nobody gets an empty success');
});

test('AUTOPILOT_HUB_BREAKER=0 disables it', () => {
  const sb = sandbox();
  const env = { ...sb.env, AUTOPILOT_HUB_BREAKER: '0' };
  readOnce(env); readOnce(env);
  assert.strictEqual(sb.spawns(), 2);
});

test('fleet-task show honours the breaker, writes are not short-circuited', () => {
  const sb = sandbox();
  const code = `const t=require(${JSON.stringify(TASK)});
const a=t.show('X1',{timeoutMs:300}); const b=t.show('X1',{timeoutMs:300}); const w=t.progress('X1','hello');
console.log(JSON.stringify({a:a.error,b:b.error,bHub:b.hubDown,w:w.ok}));`;
  // progress would hang 15 s: shrink via mode ok after the reads is not possible in-process, so flip mode by a wrapper.
  fs.writeFileSync(sb.bin, fs.readFileSync(sb.bin, 'utf8').replace('exec sleep 30', '[ "$1" = task ] && [ "$4" = hello ] && { echo ok; exit 0; }; exec sleep 30'));
  const r = JSON.parse(spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8', timeout: 20000 }).stdout);
  assert.match(r.a, /timed out/);
  assert.strictEqual(r.b, 'hub_down');
  assert.strictEqual(r.bHub, true);
  assert.strictEqual(sb.spawns(), 2, 'second show not spawned; the write was');
});

const WHO = (sid, extra = '') => `const t=require(${JSON.stringify(TASK)}); ${extra}
console.log(JSON.stringify(t.whoamiSession(${JSON.stringify(sid)})));`;
const who = (sb, sid, env = {}) => JSON.parse(spawnSync(process.execPath, ['-e', WHO(sid)], { env: { ...sb.env, ...env }, encoding: 'utf8' }).stdout);

test('identity cache: hit per session, never crosses sessions, invalidated by FLEET_ADDRESS change and invalidateIdentity', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.root, 'who'), 'A');
  const a1 = who(sb, 'sess-A');
  assert.strictEqual(a1.address, 'ns/cour/seat-A');
  assert.strictEqual(sb.whoamis(), 1);
  assert.strictEqual(who(sb, 'sess-A').cached, true);
  assert.strictEqual(sb.whoamis(), 1);
  // seat B, same uid, different session: must not get A's address
  fs.writeFileSync(path.join(sb.root, 'who'), 'B');
  const b = who(sb, 'sess-B');
  assert.strictEqual(b.address, 'ns/cour/seat-B');
  assert.strictEqual(who(sb, 'sess-A').address, 'ns/cour/seat-A');
  // FLEET_ADDRESS changed -> entry not reused
  const before = sb.whoamis();
  const c = who(sb, 'sess-A', { FLEET_ADDRESS: 'x/y/z' });
  assert.strictEqual(c.cached, undefined);
  assert.strictEqual(c.address, 'ns/cour/seat-B');
  assert.strictEqual(sb.whoamis(), before + 1);
  // explicit invalidation
  const inv = `const t=require(${JSON.stringify(TASK)}); t.invalidateIdentity('sess-A');`;
  spawnSync(process.execPath, ['-e', inv], { env: sb.env });
  const n = sb.whoamis();
  who(sb, 'sess-A');
  assert.strictEqual(sb.whoamis(), n + 1);
});

test('identity cache never stores a failure as an identity; a failure is only held briefly (C3: once per process group)', () => {
  const sb = sandbox();
  fs.writeFileSync(sb.bin, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  assert.strictEqual(who(sb, 'sess-F').ok, false);
  const again = who(sb, 'sess-F');
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.address, null);
  assert.strictEqual(require('./fleet-identity-cache.js').get(sb.env, 'sess-F', sb.bin), null);
});

test('negative control: a breaker that answers ok with empty stdout while open turns the suite red', () => {
  const sb = sandbox();
  readOnce(sb.env);
  const mutant = fs.readFileSync(CACHE, 'utf8').replace("return { ok: false, stdout: '', stderr: '', status: null, why: 'hub_down' };", "return { ok: true, stdout: '', stderr: '', status: 0, why: '' };");
  assert.notStrictEqual(mutant, fs.readFileSync(CACHE, 'utf8'), 'mutation applied');
  const mfile = path.join(__dirname, `.mutant-${process.pid}.js`);
  fs.writeFileSync(mfile, mutant);
  try {
    const code = READ.replace(JSON.stringify(CACHE), JSON.stringify(mfile));
    const r = JSON.parse(spawnSync(process.execPath, ['-e', code], { env: sb.env, encoding: 'utf8' }).stdout);
    // The real assertion used above for an open breaker:
    assert.throws(() => assert.ok(!r.ok && r.why === 'hub_down' && r.stdout === ''), 'mutant is caught by the open-breaker assertion');
  } finally { fs.unlinkSync(mfile); }
});

// Chair review: a slow but alive hub (answers in ~1 s, live hub show is 3 s+) must be able to close the breaker.
// A probe capped below the hub's answer time would re-open it forever.
test('a slow but alive hub closes the breaker when the probe gets the caller timeout', () => {
  const sb = sandbox();
  readOnce(sb.env); // 400 ms timeout against a hang -> opens
  fs.writeFileSync(sb.bin, `#!/bin/sh\nsleep 0.9\necho '[]'\n`, { mode: 0o755 });
  const s = JSON.parse(fs.readFileSync(stateFile(sb), 'utf8'));
  s.down_until = Date.now() - 1;
  fs.writeFileSync(stateFile(sb), JSON.stringify(s));
  const slow = `const { cachedFleetRead } = require(${JSON.stringify(CACHE)});
process.stdout.write(JSON.stringify(cachedFleetRead(['tasks','--all','--json'], { timeoutMs: 3000 })));`;
  const r = JSON.parse(spawnSync(process.execPath, ['-e', slow], { env: sb.env, encoding: 'utf8', timeout: 10000 }).stdout);
  assert.strictEqual(r.ok, true, `probe must succeed on a 0.9 s hub, got ${JSON.stringify(r)}`);
  assert.strictEqual(fs.readdirSync(path.join(sb.live, 'fleet-hub-breaker')).filter((f) => f.endsWith('.json')).length, 0, 'breaker must be closed');
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// Review 01M95135PP 🟡: the shared-tmpdir fallback must refuse a directory another uid could have planted.
test('tmpdir fallback refuses a group/other-writable state dir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-breaker-base-'));
  const env = { PATH: process.env.PATH, TMPDIR: root };
  const code = `const os=require('os');process.env.TMPDIR=${JSON.stringify(root)};const {stateBase}=require(${JSON.stringify(LIB)});try{process.stdout.write(stateBase({}))}catch(e){process.stdout.write('THROW')}`;
  const ok = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' }).stdout;
  assert.ok(ok.startsWith(root), `own 0700 dir is used, got ${ok}`);
  fs.chmodSync(ok, 0o777);
  const bad = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' }).stdout;
  assert.strictEqual(bad, 'THROW');
  fs.rmSync(root, { recursive: true, force: true });
});

// Review 01M95135PP 🟡: SessionStart invalidates with the default bin; an entry cached under another bin path must go too.
test('identity invalidate(sid) clears an entry cached under a different bin path', () => {
  const sb = sandbox();
  const ic = require('./fleet-identity-cache.js');
  ic.put(sb.env, 'sid-x', '/some/other/fleet', 'ns/cour/seat-a');
  assert.strictEqual(ic.get(sb.env, 'sid-x', '/some/other/fleet'), 'ns/cour/seat-a');
  ic.invalidate(sb.env, 'sid-x', 'fleet');
  assert.strictEqual(ic.get(sb.env, 'sid-x', '/some/other/fleet'), null);
  fs.rmSync(sb.root, { recursive: true, force: true });
});

// Review 01M95135PP 🟡: with the default bare `fleet`, the probe cache must key on the resolved binary so a fleet
// upgrade (new mtime/size) is re-probed instead of serving the old verdict for 10 min.
test('fleet-decision probe cache re-probes after the bare-name fleet binary changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-breaker-dec-'));
  const binDir = path.join(root, 'bin'); fs.mkdirSync(binDir);
  const fleet = path.join(binDir, 'fleet');
  fs.writeFileSync(fleet, '#!/bin/sh\nprintf "usage:\\n  fleet send\\n"\n', { mode: 0o755 });
  const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: root, AUTOPILOT_LIVE_DIR: path.join(root, 'live') };
  const code = `process.stdout.write(require(${JSON.stringify(path.join(__dirname, 'fleet-decision.js'))}).probe())`;
  const p = () => spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8' }).stdout;
  assert.strictEqual(p(), 'unsupported');
  fs.writeFileSync(fleet, '#!/bin/sh\nprintf "usage:\\n  fleet send\\n  fleet decision ask\\n"\n', { mode: 0o755 });
  assert.strictEqual(p(), 'supported', 'upgraded fleet must be re-probed, not served the cached verdict');
  fs.rmSync(root, { recursive: true, force: true });
});

test('release() unlinks the probe lock only for a probe guard', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-breaker-rel-'));
  const env = { ...process.env, AUTOPILOT_LIVE_DIR: root };
  delete env.AUTOPILOT_HUB_BREAKER;
  const b = require(LIB);
  b.recordFailure(env, 'fleet-x');
  const dir = path.join(root, 'fleet-hub-breaker');
  const stateFile = fs.readdirSync(dir).find((f) => f.endsWith('.json'));
  const st = path.join(dir, stateFile);
  fs.writeFileSync(st, JSON.stringify({ opened_at: 1, down_until: Date.now() - 1000 }));
  const g = b.begin(env, 'fleet-x');
  assert.equal(g.probe, true);
  assert.ok(fs.existsSync(`${st}.probe`));
  b.release(env, 'fleet-x', { open: true });
  assert.ok(fs.existsSync(`${st}.probe`), 'non-probe guard leaves the lock');
  b.release(env, 'fleet-x', g);
  assert.ok(!fs.existsSync(`${st}.probe`));
});
