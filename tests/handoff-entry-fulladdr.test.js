'use strict';
// Plan fleet-views-resume §6 row 1A "引擎入口": profiles, pm-handoff-write and pm-accept-drain address the seat by
// its full ns/courier/member. Fake fleet CLI only; never the real courier.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const T1 = '01M8BSC21M4SEMM5H47JRZSPXD';
const T2 = '01M8BSC21M4SEMM5H47JRZSPXE';
const T3 = '01M8BSC21M4SEMM5H47JRZSPXF';
const T4 = '01M8BSC21M4SEMM5H47JRZSPXG';
const T5 = '01M8BSC21M4SEMM5H47JRZSPXH';
const ME = 'ns1/cA/w1';

function fakeFleet(dir, body) {
  const f = path.join(dir, 'fleet');
  fs.writeFileSync(f, `#!/bin/sh\necho "$@" >> "${dir}/args.log"\n${body}\n`, { mode: 0o755 });
  return f;
}

for (const base of [ROOT, path.join(ROOT, 'platforms/codex/plugin')]) {
  const label = base === ROOT ? 'claude' : 'codex';
  test(`[${label}] worker profile: same member on another courier/namespace is not mixed in`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-w-'));
    try {
      const tasks = [
        { task_id: T1, state: 'running', title: 'mine', assignee: 'ns1/cA/w1' },
        { task_id: T2, state: 'running', title: 'other courier', assignee: 'ns1/cB/w1' },
        { task_id: T3, state: 'running', title: 'other ns', assignee: 'ns2/cA/w1' },
        { task_id: T4, state: 'running', title: 'legacy short', assignee: 'w1' },
        { task_id: T5, state: 'running', title: 'live row foreign addr + short', assignee: 'cB/w1', assignee_addr: 'ns1/cB/w1' },
      ];
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const w = require(path.join(base, 'scripts/lib/handoff-profiles/worker.js'));
      const r = w.collect({ seat: ME, timeoutMs: 5000, cwd: dir, env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: ME }, sessionId: 's' });
      assert.deepEqual(r.open_ids.sort(), [T1, T4].sort());
      assert.equal(r.sources.tasks.total, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] worker profile: a member name only inside a title/other field is not "mine"`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-w2-'));
    try {
      const tasks = [{ task_id: T1, state: 'running', title: 'mentions ns1/cA/w1', assignee: 'ns1/cB/w9' }];
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const w = require(path.join(base, 'scripts/lib/handoff-profiles/worker.js'));
      const r = w.collect({ seat: ME, timeoutMs: 5000, cwd: dir, env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: ME }, sessionId: 's' });
      assert.deepEqual(r.open_ids, []);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] pm profile: fleet pm resume gets the full address`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-p-'));
    try {
      const fleet = fakeFleet(dir, `echo "IN_FLIGHT (1)"; echo "${T1} x"`);
      const p = require(path.join(base, 'scripts/lib/handoff-profiles/pm.js'));
      p.collect({ seat: 'pm--claude', timeoutMs: 5000, cwd: dir, env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: 'ns1/cA/pm--claude' }, sessionId: 's' });
      const log = fs.readFileSync(path.join(dir, 'args.log'), 'utf8');
      assert.match(log, /pm resume --seat ns1\/cA\/pm--claude --role pm/);
      assert.doesNotMatch(log, /--seat pm--claude /);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] pm profile: no local full address keeps the legacy short name`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-p2-'));
    try {
      const fleet = fakeFleet(dir, `echo "IN_FLIGHT (0)"`);
      const p = require(path.join(base, 'scripts/lib/handoff-profiles/pm.js'));
      const env = { ...process.env, FLEET_BIN: fleet }; delete env.FLEET_ADDRESS;
      p.collect({ seat: 'pm--claude', timeoutMs: 5000, cwd: dir, env, sessionId: 's' });
      assert.match(fs.readFileSync(path.join(dir, 'args.log'), 'utf8'), /--seat pm--claude --role pm/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] pm-handoff-write: resume and --check calls carry the full address`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
    try {
      const fleet = fakeFleet(dir, `case "$*" in *--check*) printf '%s' '{"last_operator":{"text":"hi"}}';; *) echo "IN_FLIGHT ${T1} t";; esac`);
      const r = spawnSync(process.execPath, [path.join(base, 'scripts/pm-handoff-write.js'), '--sid', 'sess'], { encoding: 'utf8', env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: 'ns1/cA/pm--claude@host', AUTOPILOT_MODEL_HANDOFF_DIR: dir } });
      assert.equal(r.status, 0, r.stderr);
      const lines = fs.readFileSync(path.join(dir, 'args.log'), 'utf8').trim().split('\n');
      assert.ok(lines.length >= 2);
      for (const l of lines) assert.match(l, /--seat ns1\/cA\/pm--claude /);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] pm-accept-drain.sh: live resume read uses the full address`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr-'));
    try {
      const fleet = fakeFleet(dir, `echo "AWAITING_MY_ACCEPT (1)"; echo "${T1} x"`);
      const r = spawnSync('bash', [path.join(base, 'scripts/pm-accept-drain.sh'), '--threshold', '5'], { encoding: 'utf8', env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: 'ns1/cA/pm--claude' } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(fs.readFileSync(path.join(dir, 'args.log'), 'utf8'), /pm resume --seat ns1\/cA\/pm--claude --role pm/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] FLEET_ADDRESS normalization: @session suffix dropped, bad shape falls back to AUTOPILOT_FLEET_ADDRESS`, () => {
    const sa = require(path.join(base, 'scripts/lib/seat-addr.js'));
    assert.equal(sa.ownAddr({ FLEET_ADDRESS: 'ns1/cA/w1@sess-9' }), 'ns1/cA/w1');
    assert.equal(sa.ownAddr({ FLEET_ADDRESS: 'w1', AUTOPILOT_FLEET_ADDRESS: 'ns2/cB/w1@x' }), 'ns2/cB/w1');
    assert.equal(sa.ownAddr({ FLEET_ADDRESS: 'a/b', AUTOPILOT_FLEET_ADDRESS: 'ns2/cB/w1' }), 'ns2/cB/w1');
    assert.equal(sa.ownAddr({ FLEET_ADDRESS: 'a/b/c/d', AUTOPILOT_FLEET_ADDRESS: 'bad shape/x/y' }), null);
    assert.equal(sa.ownAddr({ FLEET_ADDRESS: 'a//c' }), null);
    assert.equal(sa.resolveSeatAddr('w1', { FLEET_ADDRESS: 'ns1/cA/w1@sess' }), 'ns1/cA/w1');
    assert.equal(sa.resolveSeatAddr('w1', { FLEET_ADDRESS: 'junk', AUTOPILOT_FLEET_ADDRESS: 'ns3/cC/w1' }), 'ns3/cC/w1');
    assert.equal(sa.resolveSeatAddr('w1', { FLEET_ADDRESS: 'junk' }), null);
  });

  test(`[${label}] holder fields: only assignee_addr and assignee count`, () => {
    const sa = require(path.join(base, 'scripts/lib/seat-addr.js'));
    const env = { FLEET_ADDRESS: ME };
    assert.equal(sa.taskHeldBy({ assignee_addr: 'ns1/cA/w1', assignee: 'w1' }, ME, env), true);
    assert.equal(sa.taskHeldBy({ assignee_addr: 'ns1/cB/w1', assignee: 'w1' }, ME, env), false);
    assert.equal(sa.taskHeldBy({ assignee_addr: '', assignee: 'w1' }, ME, env), true);
    assert.equal(sa.taskHeldBy({ assignee: 'w1' }, ME, env), true);
    assert.equal(sa.taskHeldBy({ owner: 'ns1/cA/w1', seat_addr: ME, waiting_on: ME }, ME, env), false);
  });

  test(`[${label}] pm-accept-drain.sh: bad FLEET_ADDRESS shape falls back to AUTOPILOT_FLEET_ADDRESS`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr3-'));
    try {
      const fleet = fakeFleet(dir, `echo "AWAITING_MY_ACCEPT (0)"`);
      const r = spawnSync('bash', [path.join(base, 'scripts/pm-accept-drain.sh')], { encoding: 'utf8', env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: 'pm--claude', AUTOPILOT_FLEET_ADDRESS: 'ns1/cA/pm--claude@s1' } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(fs.readFileSync(path.join(dir, 'args.log'), 'utf8'), /--seat ns1\/cA\/pm--claude --role pm/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] pm-accept-drain.sh: a full --seat passes through unchanged`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dr2-'));
    try {
      const fleet = fakeFleet(dir, `echo "AWAITING_MY_ACCEPT (0)"`);
      const r = spawnSync('bash', [path.join(base, 'scripts/pm-accept-drain.sh'), '--seat', 'nsX/cZ/pm--claude'], { encoding: 'utf8', env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: 'ns1/cA/pm--claude' } });
      assert.equal(r.status, 0, r.stderr);
      assert.match(fs.readFileSync(path.join(dir, 'args.log'), 'utf8'), /--seat nsX\/cZ\/pm--claude /);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] worker profile: unresolved short seat on a non-empty full-address list is unavailable, not ok 0; handoff still writes with a warning`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-wu-'));
    try {
      const tasks = [
        { task_id: T1, state: 'running', title: 'mine', assignee_addr: ME },
        { task_id: T2, state: 'running', title: 'other host', assignee_addr: 'ns2/cA/w1' },
      ];
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const env = { ...process.env, FLEET_BIN: fleet };
      delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS;
      const w = require(path.join(base, 'scripts/lib/handoff-profiles/worker.js'));
      const r = w.collect({ seat: 'w1', timeoutMs: 5000, cwd: dir, env, sessionId: 's' });
      assert.equal(r.sources.tasks.status, 'unavailable');
      assert.match(r.sources.tasks.reason, /^seat address unresolved: set FLEET_ADDRESS or pass --seat ns\/courier\/member$/);
      assert.equal(r.sources.tasks.total, undefined);
      assert.deepEqual(r.open_ids, []);
      const note = { next_steps: [{ kind: 'act', text: 'do T1', ref: T1 }] };
      const res = spawnSync(process.execPath, [path.join(base, 'scripts/handoff-note.js'), '--seat', 'w1', '--role', 'worker', '--trigger', 'manual', '--cwd', dir], {
        encoding: 'utf8', input: JSON.stringify(note),
        env: { ...env, AUTOPILOT_HANDOFF_ROOT: path.join(dir, 'root') },
      });
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.ok(Array.isArray(out.warnings) && out.warnings.length > 0, JSON.stringify(out));
      assert.match(out.warnings[0].reason, /source unavailable/);
      const file = fs.readFileSync(path.join(dir, 'root', 'w1', out.file), 'utf8');
      assert.match(file, /### tasks \(status: unavailable, observed_at: /);
      assert.match(file, /seat address unresolved: set FLEET_ADDRESS or pass --seat ns\/courier\/member/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] worker profile: FLEET_ADDRESS resolves a short seat, and another host's same member is not mine`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-wenv-'));
    try {
      const tasks = [
        { task_id: T1, state: 'running', title: 'mine', assignee_addr: ME },
        { task_id: T2, state: 'running', title: 'other host', assignee_addr: 'ns2/cA/w1' },
        { task_id: T3, state: 'running', title: 'other courier', assignee_addr: 'ns1/cB/w1' },
      ];
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const w = require(path.join(base, 'scripts/lib/handoff-profiles/worker.js'));
      const r = w.collect({ seat: 'w1', timeoutMs: 5000, cwd: dir, env: { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: ME }, sessionId: 's' });
      assert.equal(r.sources.tasks.status, 'ok');
      assert.deepEqual(r.open_ids, [T1]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] --seat full address matches tasks and writes to the same directory as the short seat name`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-wfull-'));
    try {
      const tasks = [{ task_id: T1, state: 'running', title: 'mine', assignee_addr: ME }];
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const env = { ...process.env, FLEET_BIN: fleet };
      delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS;
      const note = { next_steps: [{ kind: 'act', text: 'do T1', ref: T1 }] };
      const res = spawnSync(process.execPath, [path.join(base, 'scripts/handoff-note.js'), '--seat', ME, '--role', 'worker', '--trigger', 'manual', '--cwd', dir], {
        encoding: 'utf8', input: JSON.stringify(note),
        env: { ...env, AUTOPILOT_HANDOFF_ROOT: path.join(dir, 'root') },
      });
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.deepEqual(fs.readdirSync(path.join(dir, 'root')), ['w1']);
      const file = fs.readFileSync(path.join(dir, 'root', 'w1', out.file), 'utf8');
      assert.match(file, /"status":"ok"/);
      assert.ok(file.includes(T1));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`[${label}] worker profile: 25 open tasks keep all 25 open_ids and the 25th ref is accepted`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-w25-'));
    try {
      const ids = Array.from({ length: 25 }, (_, i) => `01M8BSC21M4SEMM5H47JRZSP${String(i).padStart(2, '0')}`);
      const tasks = ids.map((id) => ({ task_id: id, state: 'running', title: 't', assignee_addr: ME }));
      const fleet = fakeFleet(dir, `printf '%s' '${JSON.stringify(tasks)}'`);
      const env = { ...process.env, FLEET_BIN: fleet, FLEET_ADDRESS: ME };
      const w = require(path.join(base, 'scripts/lib/handoff-profiles/worker.js'));
      const r = w.collect({ seat: ME, timeoutMs: 5000, cwd: dir, env, sessionId: 's' });
      assert.equal(r.open_ids.length, 25);
      assert.ok(r.open_ids.includes(ids[24]));
      const note = { next_steps: [{ kind: 'act', text: 'do 25th', ref: ids[24] }] };
      const res = spawnSync(process.execPath, [path.join(base, 'scripts/handoff-note.js'), '--seat', ME, '--role', 'worker', '--trigger', 'manual', '--cwd', dir], {
        encoding: 'utf8', input: JSON.stringify(note),
        env: { ...env, AUTOPILOT_HANDOFF_ROOT: path.join(dir, 'root') },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.equal(JSON.parse(res.stdout).warnings, undefined);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
