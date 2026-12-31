'use strict';
// idle-push.test.js — CLI-level tests for scripts/idle-push.js against a fake fleet.
// Every run uses a temp HOME/state; the fake fleet only records `send` calls.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'idle-push.js');
const NOW = Date.parse('2026-12-31T12:00:00Z');
const H = 3600000;
const ago = (hours) => new Date(NOW - hours * H).toISOString();
const NS = 'cookys';
const COURIER = 'box';
const addr = (m) => `${NS}/${COURIER}/${m}`;
const SEAT = addr('w--claude');
const tid = (n) => `01MB000000000000000000${String(n).padStart(4, '0')}`;

const FAKE = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const dir = __dirname; const a = process.argv.slice(2);
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const w = JSON.parse(read('world.json'));
const out = (v) => process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v));
if ((w.fail || []).includes(a[0] + ' ' + (a[1] || '')) || (w.fail || []).includes(a[0])) process.exit(1);
if (a[0] === 'peers') out({ members: w.peers });
else if (a[0] === 'seats') out(w.quota);
else if (a[0] === 'tasks') out(w.tasks[a[a.indexOf('--assignee') + 1]] || []);
else if (a[0] === 'seat' && a[1] === 'config') out(w.config[a[3]] || { registered: null, protected: false });
else if (a[0] === 'seat' && a[1] === 'pause-status') out((w.paused || []).includes(a[2]) ? a[2] + ': paused (manual)\\n' : a[2] + ': not paused\\n');
else if (a[0] === 'send') fs.appendFileSync(path.join(dir, 'sends.jsonl'), JSON.stringify({ to: a[1], text: a[2] }) + '\\n');
else process.exit(64);
`;

function ticket(n, extra) {
  return {
    task_id: tid(n), title: `ticket ${n}`, state: 'open', kind: 'work', priority: 'P2',
    assignee_addr: SEAT, created_at: ago(100 - n), comments: [], waiting_on: null, ...extra,
  };
}

function world(tickets, members = ['w--claude']) {
  const w = { peers: [], quota: [], config: {}, tasks: {} };
  for (const m of members) {
    w.peers.push({ namespace: NS, courier: COURIER, member: m, state: 'live', cwd: '/nonexistent' });
    w.quota.push({ kind: 'seat', courier: `${NS}/${COURIER}`, member: m, limit_hit: false, login_expired: false, backend_unhealthy: false });
    w.config[addr(m)] = { registered: { pool: 'p' }, protected: false };
  }
  w.tasks[SEAT] = tickets;
  return w;
}

function sandbox(w) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'idle-push-'));
  const fleet = path.join(dir, 'fleet');
  fs.writeFileSync(fleet, FAKE, { mode: 0o755 });
  const save = (x) => fs.writeFileSync(path.join(dir, 'world.json'), JSON.stringify(x));
  save(w);
  const run = ({ now = NOW, args = [], seats = [SEAT], env = {} } = {}) => {
    const r = spawnSync('node', [SCRIPT, '--state-dir', path.join(dir, 'state'), ...seats.flatMap((s) => ['--seat', s]), ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'cfg'), AUTOPILOT_FLEET_BIN: fleet,
        AUTOPILOT_IDLE_PUSH: '1', AUTOPILOT_IDLE_PUSH_NOW_MS: String(now), ...env,
      },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const sends = () => {
    try { return fs.readFileSync(path.join(dir, 'sends.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); }
    catch { return []; }
  };
  return { dir, run, sends, save };
}
const pushedIds = (o, i = 0) => o.seats[i].push.map((p) => p.id);

test('pushes urgent, then P1, then oldest; at most 3 per seat', () => {
  const s = sandbox(world([
    ticket(1), ticket(2, { priority: 'P1' }), ticket(3, { priority: 'P0', state: 'queued' }),
    ticket(4, { state: 'task_accepted' }), ticket(5),
  ]));
  const o = s.run();
  assert.deepStrictEqual(pushedIds(o), [tid(3), tid(2), tid(1)]);
  const sends = s.sends();
  assert.strictEqual(sends.length, 1);
  assert.strictEqual(sends[0].to, SEAT);
  for (const id of [tid(3), tid(2), tid(1)]) assert.ok(sends[0].text.includes(id));
  // outstanding cap: nothing more while the three have not moved
  assert.deepStrictEqual(pushedIds(s.run({ now: NOW + 60000 })), []);
  assert.strictEqual(s.sends().length, 1);
});

test('a moved ticket frees its slot and is never pushed twice', () => {
  const w = world([ticket(1), ticket(2), ticket(3), ticket(4)]);
  const s = sandbox(w);
  s.run();
  w.tasks[SEAT][0].comments = [{ author: 'x', at: new Date(NOW + 60000).toISOString(), text: 'working' }];
  s.save(w);
  assert.deepStrictEqual(pushedIds(s.run({ now: NOW + 120000 })), [tid(4)]);
  // ticket 1 goes idle again 3h later: still not re-pushed
  assert.ok(!pushedIds(s.run({ now: NOW + 4 * H })).includes(tid(1)));
});

test('not idle, waiting, running, undispatchable, snoozed and excluded tickets are left alone', () => {
  const s = sandbox(world([
    ticket(1, { comments: [{ author: 'x', at: ago(1), text: 'hi' }] }),
    ticket(2, { waiting_on: { kind: 'task', raw: 'task:x' } }),
    ticket(3, { state: 'waiting' }),
    ticket(4, { state: 'running' }),
    ticket(5, { title: '收件單 不可派' }),
    ticket(6, { snoozed_until_ms: NOW + H }),
    ticket(7),
    ticket(8, { comments: [{ author: null, at: ago(0.1), text: 'mechanism note' }] }),
  ]));
  const ex = path.join(s.dir, 'exclude');
  fs.writeFileSync(ex, `${tid(7)}\n`);
  assert.deepStrictEqual(pushedIds(s.run({ args: ['--exclude-file', ex] })), [tid(8)]);
});

test('PM is called once when a pushed ticket has not moved after 1 hour', () => {
  const s = sandbox(world([ticket(1)]));
  s.run();
  assert.deepStrictEqual(s.run({ now: NOW + 0.5 * H }).escalate, []);
  const o = s.run({ now: NOW + H });
  assert.deepStrictEqual(o.escalate.map((e) => e.task), [tid(1)]);
  assert.strictEqual(s.sends().length, 2);
  assert.strictEqual(s.sends()[1].to, ':pm');
  assert.ok(s.sends()[1].text.includes(tid(1)));
  s.run({ now: NOW + 2 * H });
  assert.strictEqual(s.sends().length, 2);
});

test('operator seats are never pushed', () => {
  const mutations = {
    owned: (w) => { w.peers[0].operator_owned = true; },
    run: (w) => { w.peers[0].operator_run = true; },
    protected: (w) => { w.config[SEAT].protected = true; },
  };
  for (const [name, m] of Object.entries(mutations)) {
    const w = world([ticket(1)]); m(w);
    const s = sandbox(w);
    const o = s.run();
    assert.strictEqual(o.seats[0].skip, 'operator_seat', name);
    assert.deepStrictEqual(s.sends(), [], name);
  }
  const s = sandbox(world([ticket(1)]));
  fs.mkdirSync(path.join(s.dir, 'cfg', 'fleet'), { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'cfg', 'fleet', 'hub.toml'), `[seat_remote]\noperator_seats = [\n  "${SEAT}", # mine\n]\n`);
  assert.strictEqual(s.run().seats[0].skip, 'operator_seat');
  assert.deepStrictEqual(s.sends(), []);
});

test('a seat that cannot be told apart from the operator is not pushed, with a reason', () => {
  const mutations = {
    'no directory row': (w) => { w.peers = []; },
    'peers unreadable': (w) => { w.fail = ['peers']; },
    'not registered': (w) => { w.config = {}; },
    'config unreadable': (w) => { w.fail = ['seat config']; },
    'protected missing': (w) => { delete w.config[SEAT].protected; },
  };
  for (const [name, m] of Object.entries(mutations)) {
    const w = world([ticket(1)]); m(w);
    const s = sandbox(w);
    const o = s.run();
    assert.match(o.seats[0].skip, /^operator_unknown:/, name);
    assert.deepStrictEqual(s.sends(), [], name);
  }
  const s = sandbox(world([ticket(1)]));
  assert.match(s.run({ seats: ['w--claude'] }).seats[0].skip, /^operator_unknown:/);
});

test('paused and limit-hit seats are not pushed', () => {
  const cases = [
    ['seat_paused', (w) => { w.paused = ['w--claude']; }],
    ['seat_paused', (w) => { w.peers[0].paused_since_ms = NOW - H; }],
    ['pause_unreadable', (w) => { w.fail = ['seat pause-status']; }],
    ['limit_hit', (w) => { w.quota[0].limit_hit = true; }],
    ['login_expired', (w) => { w.quota[0].login_expired = true; }],
    ['backend_unhealthy', (w) => { w.quota[0].backend_unhealthy = true; }],
    ['limit_unknown', (w) => { w.quota = []; }],
    ['limit_unknown', (w) => { w.fail = ['seats']; }],
  ];
  for (const [reason, m] of cases) {
    const w = world([ticket(1)]); m(w);
    const s = sandbox(w);
    assert.strictEqual(s.run().seats[0].skip, reason);
    assert.deepStrictEqual(s.sends(), [], reason);
  }
});

test('switch: unset is on only for a fleet checkout; 0 is off', () => {
  for (const [repo, expectOn] of [['fleet', true], ['autopilot', false]]) {
    const w = world([ticket(1)]);
    const s = sandbox(w);
    const co = path.join(s.dir, 'co');
    spawnSync('git', ['init', '-q', co]);
    spawnSync('git', ['-C', co, 'remote', 'add', 'origin', `git@example.com:x/${repo}.git`]);
    w.peers[0].cwd = co; s.save(w);
    const o = s.run({ env: { AUTOPILOT_IDLE_PUSH: '' } });
    assert.strictEqual(s.sends().length, expectOn ? 1 : 0, repo);
    if (!expectOn) assert.strictEqual(o.seats[0].skip, 'off');
  }
  const s = sandbox(world([ticket(1)]));
  assert.strictEqual(s.run({ env: { AUTOPILOT_IDLE_PUSH: '0' } }).seats[0].skip, 'off');
  assert.deepStrictEqual(s.sends(), []);
});

test('dry run lists but sends nothing and writes no ledger', () => {
  for (const variant of [{ args: ['--dry-run'] }, { env: { AUTOPILOT_IDLE_PUSH_DRY_RUN: '1' } }]) {
    const s = sandbox(world([ticket(1)]));
    const out = path.join(s.dir, 'list.json');
    const o = s.run({ ...variant, args: [...(variant.args || []), '--out', out] });
    assert.strictEqual(o.dry_run, true);
    assert.deepStrictEqual(pushedIds(o), [tid(1)]);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(out, 'utf8')).seats, o.seats);
    assert.deepStrictEqual(s.sends(), []);
    assert.ok(!fs.existsSync(path.join(s.dir, 'state', 'idle-push-ledger.json')));
  }
});

test('a corrupt ledger or a failed send never double pushes', () => {
  const s = sandbox(world([ticket(1)]));
  fs.mkdirSync(path.join(s.dir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'state', 'idle-push-ledger.json'), '{oops');
  assert.strictEqual(s.run().error, 'ledger_unreadable');
  assert.deepStrictEqual(s.sends(), []);
  const w = world([ticket(1)]); w.fail = ['send'];
  const t = sandbox(w);
  t.run();
  delete w.fail; t.save(w);
  assert.deepStrictEqual(pushedIds(t.run()), [tid(1)]);
  assert.strictEqual(t.sends().length, 1);
});

test('refill-sweep --dry-run lists through the hook and sends nothing', () => {
  const s = sandbox(world([ticket(1)]));
  const fleet = path.join(s.dir, 'fleet');
  fs.writeFileSync(fleet, FAKE.replace("if (a[0] === 'peers')", `if (a[0] === 'directory') out('w--claude state=live\\n');
else if (a[0] === 'lock') out([]);
else if (a[0] === 'whoami') out('address: ${SEAT}\\n  ${SEAT}\\n');
else if (a[0] === 'peers')`), { mode: 0o755 });
  const r = spawnSync('bash', [path.join(__dirname, '..', 'refill-sweep.sh'), '--dry-run', '--repo-root', s.dir], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: s.dir, XDG_CONFIG_HOME: path.join(s.dir, 'cfg'), AUTOPILOT_FLEET_BIN: fleet,
      AUTOPILOT_STATE_DIR: path.join(s.dir, 'state'), AUTOPILOT_IDLE_PUSH: '1', AUTOPILOT_IDLE_PUSH_NOW_MS: String(NOW),
      REFILL_SWEEP_REFILL_SH: '/bin/false',
    },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const line = r.stderr.split('\n').find((l) => l.startsWith('refill-sweep: idle-push {'));
  assert.ok(line, r.stderr);
  assert.ok(line.includes(tid(1)));
  assert.deepStrictEqual(s.sends(), []);
});
