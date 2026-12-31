#!/usr/bin/env node
'use strict';
// gate-prune.test.js — sandboxed runs of scripts/gate-prune.js; the real home is never read (HOME, XDG_STATE_HOME and
// every input point at the mkdtemp sandbox). The verify command runs with `env -u TMPDIR`, so os.tmpdir() falls back
// to /tmp, which is a read-only mount in the dispatch sandbox: the sandbox root walks up from this file to the first
// writable ancestor (same pattern as gate-block-stats.test.js).
//   (a) tp=0 gate: disabled in place (backup .bak.<epoch> kept, other rows intact) + a delete ticket command is
//       produced; with a fake fleet bin the ticket is really created, the id recorded in gate-prune-opened.tsv
//   (b) friction_rate 0.6 (> 0.5): disabled
//   (c) hard_exempt=1 with tp=0: measured, never disabled, never ticketed
//   (d) a gate already in gate-prune-opened.tsv is not re-ticketed: its run is recorded on the ledger's
//       original task (ONE task_progress, zero task create for it) per PM ruling 01MB00HT0CS4ETQY28QCA86QNG;
//       a gate with no prior ticket still gets one, with the reason line on stderr
//   (e) PM readout line format in <state>/gate-prune-daily.log
//   plus: dry-run changes no file and no ticket, friction window boundary (6th row does not count), tp counts only
//       in-window rows, a malformed event line is skipped not fatal, registry header/column validation.
//   and: the class event files never influence the other gates' observation period (official-registry incident
//       fixture), the daily 耗時 counts main-file rows only, both classes due with true blocks still renew, a
//       renewal write failure reports wrote=false with exit 3.
// Negative control (red before green): a mutated copy with FRICTION_LOOKAHEAD forced to 0 turns test (b)'s friction
// 0.6 into 0 on the SAME fixture — the assertion is shown failing against the broken copy first.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'gate-prune.js');
const NOW = '2026-12-20T00:00:00.000Z';
const HEADER = 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt';

// The verify command runs with `env -u TMPDIR`, so os.tmpdir() falls back to /tmp, which is a read-only mount in the
// dispatch sandbox. Walk up from the script location to the first writable ancestor and use it as the sandbox root.
function tmpRoot() {
  let dir = __dirname;
  for (;;) {
    try {
      const probe = fs.mkdtempSync(path.join(dir, 'gp-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return dir;
    } catch { /* not writable here */ }
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error('no writable root found above ' + __dirname);
    dir = parent;
  }
}

const ROOT = tmpRoot();
// Sandboxes are created under ROOT with the gp- prefix; a suite-level after hook removes any that survive (a failing
// test would otherwise leave them in the repo tree).
const SANDBOXES = [];
test.after(() => {
  for (const dir of SANDBOXES) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ }
  }
});

let sandboxSeq = 0;
function sandbox() {
  const root = fs.mkdtempSync(path.join(ROOT, 'gate-prune-test-'));
  SANDBOXES.push(root);
  // XDG_STATE_HOME is the state ROOT (the script appends autopilot/ itself, same resolution as claude-account.js).
  const xdgState = path.join(root, 'state');
  const state = path.join(xdgState, 'autopilot');
  fs.mkdirSync(state, { recursive: true });
  return { root, xdgState, state };
}

// Registry rows use the default owner repo unless a test overrides them.
function writeRegistry(sb, rows) {
  const file = path.join(sb.root, 'gates-registry.tsv');
  const body = [HEADER, ...rows.map((r) => r.join('\t'))].join('\n') + '\n';
  fs.writeFileSync(file, body);
  return file;
}

// Events: [gate, seat, tool, result, ms, minutesBeforeNow]
function writeEvents(sb, rows, withHistory = true) {
  const file = path.join(sb.state, 'gate-events.jsonl');
  const nowMs = Date.parse(NOW);
  const lines = rows.map(([gate, seat, tool, result, ms, beforeMin]) => JSON.stringify({
    at: new Date(nowMs - beforeMin * 60000).toISOString(),
    gate, seat, tool, result, ms, tool_use_id: 't' + gate + seat,
  }));
  if (withHistory) lines.unshift(JSON.stringify({ at: new Date(nowMs - 20 * 86400000).toISOString(), gate: 'history' }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function writeTp(sb, rows) {
  const file = path.join(sb.state, 'gate-prune-tp.tsv');
  const nowMs = Date.parse(NOW);
  const lines = rows.map(([gate, incident, beforeMin]) => [gate, incident, new Date(nowMs - beforeMin * 60000).toISOString()].join('\t'));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

function fakeFleet(sb) {
  const bin = path.join(sb.root, 'fake-fleet.sh');
  const log = path.join(sb.root, 'fleet.log');
  // A unique id per call, so a test can tell two tickets apart.
  fs.writeFileSync(bin, `#!/usr/bin/env bash
echo "$@" >> ${JSON.stringify(log)}
cat > /dev/null
n=$(wc -l < ${JSON.stringify(log)})
echo "01FAKE$(printf '%020d' "$n")"
`);
  fs.chmodSync(bin, 0o755);
  return { bin, log };
}

function run(args, sb, extraEnv, now = NOW) {
  const env = {
    ...process.env,
    HOME: sb.root,
    XDG_STATE_HOME: sb.xdgState,
    AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'ns/host-x/autopilot--claude' }),
    FLEET_SEAT: '',
  };
  Object.assign(env, extraEnv || {});
  return spawnSync(process.execPath, [SCRIPT, '--now', now, ...args], { cwd: __dirname, encoding: 'utf8', env, timeout: 60000 });
}

// A broken copy for the negative control: FRICTION_LOOKAHEAD forced to 0 (a rewrite-and-resend can then never be
// seen, so friction is always 0). Mutating the constant text is the same technique gate-block-stats' negative
// control uses for its window.
function brokenCopy(sb, mutate) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const out = mutate(src);
  const file = path.join(sb.root, 'broken-gate-prune.js');
  fs.writeFileSync(file, out);
  return file;
}

function brokenRun(file, args, sb, extraEnv) {
  const env = { ...process.env, HOME: sb.root, XDG_STATE_HOME: sb.xdgState, AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'ns/host-x/autopilot--claude' }), FLEET_SEAT: '' };
  Object.assign(env, extraEnv || {});
  return spawnSync(process.execPath, [file, '--now', NOW, ...args], { cwd: __dirname, encoding: 'utf8', env, timeout: 60000 });
}

const G1 = ['gate-a', 'autopilot', 'inc-a', '2026-11-01T00:00:00Z', '2027-01-01T00:00:00Z', '1', '0'];
const G2 = ['gate-b', 'autopilot', 'inc-b', '2026-11-01T00:00:00Z', '2027-01-01T00:00:00Z', '1', '0'];
const G3 = ['gate-c', 'autopilot', 'inc-c', '2026-11-01T00:00:00Z', '2027-01-01T00:00:00Z', '1', '1']; // hard_exempt

// (a) tp=0 -> disabled + ticket command (dry-run), real creation with a fake fleet bin
test('a: tp=0 gate is disabled and a delete ticket is produced', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1]);
  const events = writeEvents(sb, [
    ['gate-a', 'seat-1', 'Edit', 'deny', 120000, 100],
    ['gate-a', 'seat-1', 'Edit', 'deny', 120000, 90],
  ]);
  const res = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.disabled, ['gate-a']);
  assert.equal(out.per_gate[0].tp, 0);
  assert.equal(out.per_gate[0].blocks, 2);
  assert.equal(out.opened.length, 1);
  assert.match(out.opened[0].command, /task create .*刪除 gate gate-a.*--to "ns\/host-x\/autopilot--claude"/);
  assert.equal(out.opened[0].seat, 'ns/host-x/autopilot--claude');
  // dry-run changed nothing on disk
  assert.equal(fs.readFileSync(registry, 'utf8'), [HEADER, G1.join('\t')].join('\n') + '\n');
  assert.ok(!fs.existsSync(path.join(sb.state, 'gate-prune-opened.tsv')));
  assert.ok(!fs.existsSync(path.join(sb.state, 'gate-prune-daily.log')));

  // real run with the fake fleet: registry rewritten, ticket id in the ledger, backup kept
  const fleet = fakeFleet(sb);
  const res2 = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb);
  assert.equal(res2.status, 0, res2.stderr);
  const out2 = JSON.parse(res2.stdout);
  assert.equal(out2.opened[0].ticket_id, '01FAKE00000000000000000001');
  const rows = fs.readFileSync(registry, 'utf8').trim().split('\n');
  assert.equal(rows[0], HEADER);
  assert.equal(rows[1].split('\t')[5], '0'); // enabled -> 0
  assert.equal(rows[1].split('\t')[2], 'inc-a'); // incident preserved
  const backups = fs.readdirSync(sb.root).filter((f) => f.startsWith('gates-registry.tsv.bak.'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(sb.root, backups[0]), 'utf8'), [HEADER, G1.join('\t')].join('\n') + '\n');
  const ledger = fs.readFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'utf8').trim();
  assert.equal(ledger.split('\t')[0], 'gate-a');
  assert.equal(ledger.split('\t')[1], '01FAKE00000000000000000001');
  const fleetLog = fs.readFileSync(fleet.log, 'utf8');
  assert.match(fleetLog, /^task create 刪除 gate gate-a（14 天 tp=0 friction=0 cbr=Infinity） --to ns\/host-x\/autopilot--claude$/m);
});

test('owner resolution uses configured mapping or default owner seats', () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.root, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(sb.root, '.autopilot', 'config.json'), JSON.stringify({
    gate_prune: {
      owner_seats: {
        autopilot: 'ns/hostx/seat--a',
        fleet: 'ns/hostx/seat--f',
        hangar: 'ns/hostx/seat--h',
      },
    },
  }));
  const registry = writeRegistry(sb, [G1, ['fleet-gate', 'fleet', 'inc', G1[3], G1[4], '1', '0'], ['hangar-gate', 'hangar', 'inc', G1[3], G1[4], '1', '0'], ['unknown-gate', 'unknown', 'inc', G1[3], G1[4], '1', '0']]);
  const events = writeEvents(sb, []);
  const result = run(['--registry', registry, '--events', events, '--dry-run'], sb, { AUTOPILOT_GATE_OWNER_SEATS: '' });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.opened.map((entry) => entry.seat), [
    'ns/hostx/seat--a',
    'ns/hostx/seat--f',
    'ns/hostx/seat--h',
  ]);
  assert.equal(out.errors[0].kind, 'owner_unresolved');

  const bare = sandbox();
  const bareRegistry = writeRegistry(bare, [G1]);
  const bareEvents = writeEvents(bare, []);
  const bareResult = run(['--registry', bareRegistry, '--events', bareEvents, '--dry-run'], bare, { AUTOPILOT_GATE_OWNER_SEATS: '' });
  assert.equal(bareResult.status, 0, bareResult.stderr);
  const bareOut = JSON.parse(bareResult.stdout);
  assert.deepEqual(bareOut.opened, []);
  assert.equal(bareOut.errors[0].kind, 'owner_unresolved');
});

test('partial environment owner mapping falls through to config', () => {
  const sb = sandbox();
  fs.mkdirSync(path.join(sb.root, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(sb.root, '.autopilot', 'config.json'), JSON.stringify({
    gate_prune: {
      owner_seats: {
        autopilot: 'ns/hostx/seat--a',
        fleet: 'ns/hostx/seat--f',
      },
    },
  }));
  const registry = writeRegistry(sb, [G1, ['fleet-gate', 'fleet', 'inc', G1[3], G1[4], '1', '0']]);
  const events = writeEvents(sb, []);

  const partial = run(['--registry', registry, '--events', events, '--dry-run'], sb, {
    AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'ns/host-x/autopilot--claude' }),
  });
  assert.equal(partial.status, 0, partial.stderr);
  const partialOut = JSON.parse(partial.stdout);
  assert.deepEqual(partialOut.opened.map((entry) => [entry.gate, entry.seat]), [
    ['gate-a', 'ns/host-x/autopilot--claude'],
    ['fleet-gate', 'ns/hostx/seat--f'],
  ]);
  assert.deepEqual(partialOut.errors, []);

  const invalid = run(['--registry', registry, '--events', events, '--dry-run'], sb, {
    AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'not-a-seat', fleet: 'ns/env/fleet--claude' }),
  });
  assert.equal(invalid.status, 0, invalid.stderr);
  const invalidOut = JSON.parse(invalid.stdout);
  assert.deepEqual(invalidOut.opened.map((entry) => [entry.gate, entry.seat]), [
    ['gate-a', 'ns/hostx/seat--a'],
    ['fleet-gate', 'ns/env/fleet--claude'],
  ]);
  assert.deepEqual(invalidOut.errors, []);

  const malformed = run(['--registry', registry, '--events', events, '--dry-run'], sb, {
    AUTOPILOT_GATE_OWNER_SEATS: '{not json',
  });
  assert.equal(malformed.status, 0, malformed.stderr);
  const malformedOut = JSON.parse(malformed.stdout);
  assert.deepEqual(malformedOut.opened.map((entry) => [entry.gate, entry.seat]), [
    ['gate-a', 'ns/hostx/seat--a'],
    ['fleet-gate', 'ns/hostx/seat--f'],
  ]);
  assert.deepEqual(malformedOut.errors, []);
});

test('new gate with zero tp remains under observation', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [[...G1.slice(0, 3), NOW, ...G1.slice(4)]]);
  const events = writeEvents(sb, [['gate-a', 's', 'Edit', 'deny', 1, 0]], false);
  const result = run(['--registry', registry, '--events', events, '--dry-run'], sb);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.disabled, []);
  assert.equal(out.per_gate[0].observing, true);
  assert.equal(out.per_gate[0].remaining_days, 14);
});

test('gate observed for twenty days with zero tp is disabled', () => {
  const sb = sandbox();
  const old = new Date(Date.parse(NOW) - 20 * 86400000).toISOString();
  const registry = writeRegistry(sb, [[...G1.slice(0, 3), old, ...G1.slice(4)]]);
  const events = writeEvents(sb, [['gate-a', 's', 'Edit', 'deny', 1, 20 * 24 * 60]], false);
  const result = run(['--registry', registry, '--events', events, '--dry-run'], sb);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.disabled, ['gate-a']);
  assert.equal(out.per_gate[0].observing, false);
});

// (b) friction 0.6 -> disabled even though tp > 0 (cbr stays low)
test('b: friction_rate 0.6 disables a gate with verified blocks', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G2]);
  const tp = writeTp(sb, [['gate-b', 'inc-b', 20]]);
  // 5 denies, 3 followed by a same-seat same-tool allow within 5 rows -> 0.6; the last 2 denies get no allow.
  const events = writeEvents(sb, [
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 200],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 190],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 180],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 170],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 160],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 150],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 140],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 130],
  ]);
  const fleet = fakeFleet(sb); // sandboxed: never touch the real fleet CLI
  const res = run(['--registry', registry, '--events', events, '--tp-file', tp, '--fleet-bin', fleet.bin], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.disabled, ['gate-b']);
  const g = out.per_gate[0];
  assert.equal(g.blocks, 5);
  assert.equal(g.friction, 3);
  assert.equal(g.friction_rate, 0.6);
  assert.equal(g.tp, 1); // tp > 0: the hit is friction-only
  assert.ok(Number.isFinite(g.cbr) && g.cbr <= 1);
  // window boundary: "5 筆事件內" counts the next 5 event rows; an allow in the 6th row after the deny does NOT count.
  // One deny, five warn fillers (rows 1-5), then the allow in row 6 — outside the deny's 5-row lookahead, and no
  // other deny exists whose lookahead could reach it.
  const events2 = writeEvents(sb, [
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 200],
    ['gate-b', 'seat-1', 'Bash', 'warn', 100, 195],
    ['gate-b', 'seat-1', 'Bash', 'warn', 100, 190],
    ['gate-b', 'seat-1', 'Bash', 'warn', 100, 185],
    ['gate-b', 'seat-1', 'Bash', 'warn', 100, 180],
    ['gate-b', 'seat-1', 'Bash', 'warn', 100, 175],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 170], // row 6: outside the deny's 5-row lookahead
  ]);
  const res2 = run(['--registry', registry, '--events', events2, '--tp-file', tp, '--fleet-bin', fleet.bin], sb);
  assert.equal(res2.status, 0, res2.stderr);
  assert.equal(JSON.parse(res2.stdout).per_gate[0].friction, 0);
});

// (b) negative control: the same fixture against a broken copy with FRICTION_LOOKAHEAD forced to 0 must show
// friction 0 (the assertion below is the one that goes red before green).
test('b-negative: broken copy (lookahead 0) reports friction 0 on the same fixture', () => {
  const sb = sandbox();
  const broken = brokenCopy(sb, (src) => {
    const mutated = src.replace('const FRICTION_LOOKAHEAD = 5;', 'const FRICTION_LOOKAHEAD = 0;');
    assert.notEqual(mutated, src, 'mutation anchor not found');
    return mutated;
  });
  const registry = writeRegistry(sb, [G2]);
  const tp = writeTp(sb, [['gate-b', 'inc-b', 20]]);
  const events = writeEvents(sb, [
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 200],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 190],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 180],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 170],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 160],
    ['gate-b', 'seat-1', 'Bash', 'allow', 1000, 150],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 140],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 130],
  ]);
  const brokenRes = brokenRun(broken, ['--registry', registry, '--events', events, '--tp-file', tp, '--dry-run'], sb);
  assert.equal(brokenRes.status, 0, brokenRes.stderr);
  const brokenOut = JSON.parse(brokenRes.stdout);
  // RED on the broken copy: lookahead 0 hides every resend, so friction collapses to 0 and (b)'s rate of 0.6 disappears.
  assert.equal(brokenOut.per_gate[0].friction, 0);
  assert.equal(brokenOut.per_gate[0].friction_rate, 0);
  // GREEN on the real script with the identical fixture: friction 3, rate 0.6 (as test (b) asserts).
  const real = run(['--registry', registry, '--events', events, '--tp-file', tp, '--dry-run'], sb);
  assert.equal(real.status, 0, real.stderr);
  const realOut = JSON.parse(real.stdout);
  assert.equal(realOut.per_gate[0].friction, 3);
  assert.equal(realOut.per_gate[0].friction_rate, 0.6);
});

// (c) hard_exempt=1 with tp=0: measured, never disabled, never ticketed
test('c: hard_exempt gate with tp=0 is measured but not disabled', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G3]);
  const events = writeEvents(sb, [
    ['gate-c', 'seat-1', 'Edit', 'deny', 60000, 100],
    ['gate-c', 'seat-1', 'Edit', 'deny', 60000, 90],
  ]);
  const res = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv')], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.per_gate[0].hard_exempt, 1);
  assert.equal(out.per_gate[0].tp, 0);
  assert.equal(out.per_gate[0].hit, false);
  assert.deepEqual(out.disabled, []);
  assert.deepEqual(out.opened, []);
  // registry untouched
  assert.equal(fs.readFileSync(registry, 'utf8'), [HEADER, G3.join('\t')].join('\n') + '\n');
});

// (d) already-ticketed gate records on its original task (PM ruling 01MB00HT0CS4ETQY28QCA86QNG,
// stopgap B) instead of being re-ticketed; a gate with no prior ticket still gets one, with a reason line.
test('d: a gate already in gate-prune-opened.tsv records on its original task instead of re-ticketing', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1, G2]);
  const events = writeEvents(sb, [
    ['gate-a', 'seat-1', 'Edit', 'deny', 60000, 100],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 90],
  ]);
  fs.writeFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'gate-a\t01PREV00000000000000000A\t2026-12-19T00:00:00.000Z\n');
  const fleet = fakeFleet(sb);
  const res = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.disabled.sort(), ['gate-a', 'gate-b']); // both hit and both disabled
  // gate-a: recorded on the seeded original task; gate-b: no prior ticket -> a fresh one is opened.
  assert.equal(out.opened.length, 2);
  const rec = out.opened.find((o) => o.gate === 'gate-a');
  assert.equal(rec.ticket_id, '01PREV00000000000000000A'); // the opened output carries the seeded id
  assert.equal(rec.recorded, true);
  const created = out.opened.find((o) => o.gate === 'gate-b');
  assert.ok(created.ticket_id && created.ticket_id !== '01PREV00000000000000000A', 'gate-b got a fresh ticket id');
  assert.deepEqual(out.errors, []); // the old already_opened skip is gone: the prior gate is recorded, not skipped
  // Fleet calls: exactly one task progress on the seeded id, zero task create for gate-a.
  const logLines = fs.readFileSync(fleet.log, 'utf8').split('\n').filter((l) => l !== '');
  const progressLines = logLines.filter((l) => l.startsWith('task progress'));
  const createLines = logLines.filter((l) => l.startsWith('task create'));
  assert.equal(progressLines.length, 1, `one task progress invocation, log was:\n${logLines.join('\n')}`);
  assert.ok(
    progressLines[0].startsWith('task progress 01PREV00000000000000000A running [run-record] engine=gate-prune run=2026-12-20 result=general_recorded commit=- gate=gate-a'),
    `the progress call carries the single-argv run-record note, got: ${progressLines[0]}`
  );
  assert.equal(createLines.length, 1);
  assert.ok(createLines[0].includes('gate-b'), 'the only ticket created belongs to the no-prior gate');
  assert.ok(!createLines.some((l) => l.includes('gate-a')), 'no task create for the already-ticketed gate');
  assert.match(res.stderr, /run-record: wrote task_progress on original task 01PREV00000000000000000A; no child task opened/);
  assert.match(res.stderr, /run-record: no original task found \(no prior ticket in gate-prune-opened\.tsv for gate gate-b\); opening a new task/);
  // The ledger keeps the seeded row untouched and appends only the new ticket's row.
  const ledger = fs.readFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'utf8').trim().split('\n');
  assert.equal(ledger.length, 2);
  assert.equal(ledger[0], 'gate-a\t01PREV00000000000000000A\t2026-12-19T00:00:00.000Z');
  assert.equal(ledger[1].split('\t')[0], 'gate-b');
});

// Run-record dry-run (PM ruling 01MB00HT0CS4ETQY28QCA86QNG): with a prior ticket the dry-run reports
// the progress command in place of a create command; with no prior it reports the create command plus
// the reason line. Nothing is written in either case.
test('run-record dry-run: the progress command replaces the create command when a prior ticket exists', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1, G2]);
  const events = writeEvents(sb, [
    ['gate-a', 'seat-1', 'Edit', 'deny', 60000, 100],
    ['gate-b', 'seat-1', 'Bash', 'deny', 60000, 90],
  ]);
  fs.writeFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'gate-a\t01PREV00000000000000000A\t2026-12-19T00:00:00.000Z\n');
  const res = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const rec = out.opened.find((o) => o.gate === 'gate-a');
  const cre = out.opened.find((o) => o.gate === 'gate-b');
  assert.equal(rec.ticket_id, '01PREV00000000000000000A');
  assert.equal(rec.recorded, true);
  assert.ok(
    rec.command.includes('task progress "01PREV00000000000000000A" running "[run-record] engine=gate-prune run=2026-12-20 result=general_recorded commit=- gate=gate-a"'),
    `the dry-run prints the progress command, got: ${rec.command}`
  );
  assert.ok(!rec.command.includes('task create'), 'the progress command replaces the create command');
  assert.equal(cre.ticket_id, null);
  assert.ok(cre.command.includes('task create'), 'the no-prior gate still reports its create command');
  assert.match(res.stderr, /run-record: no original task found \(no prior ticket in gate-prune-opened\.tsv for gate gate-b\); opening a new task/);
  // dry-run wrote nothing: the ledger and the daily log are untouched
  assert.equal(fs.readFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'utf8').trim(), 'gate-a\t01PREV00000000000000000A\t2026-12-19T00:00:00.000Z');
  assert.ok(!fs.existsSync(path.join(sb.state, 'gate-prune-daily.log')));
});

// (e) PM readout line format, plus tp counting and window behaviour
test('e: PM readout line format and tp/window rules', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1, G2]);
  const tp = writeTp(sb, [
    ['gate-a', 'inc-a', 30],    // in window
    ['gate-a', 'wrong-incident', 30], // mismatched incident must not count
    ['gate-b', 'wrong-incident', 30], // mismatched incident must not prevent tp=0
    ['gate-b', 'inc-b', 20161], // 20161 minutes ago = 14 days + 1 minute: outside the 14-day window
  ]);
  const events = writeEvents(sb, [
    ['gate-a', 'seat-1', 'Edit', 'deny', 120000, 100],
    ['gate-a', 'seat-1', 'Edit', 'allow', 60000, 50],
    ['gate-b', 'seat-2', 'Bash', 'deny', 30000, 40],
    ['not-in-registry', 'seat-1', 'Edit', 'deny', 60000, 30], // unregistered: measured into the seat totals only
  ]);
  const fleet = fakeFleet(sb); // sandboxed: never touch the real fleet CLI
  const res = run(['--registry', registry, '--events', events, '--tp-file', tp, '--fleet-bin', fleet.bin], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  // gate-a: tp=1 (in-window tp row), blocks=1, friction=1 (rewrite+resend) -> rate 1 > 0.5 -> hit on friction
  assert.equal(out.per_gate[0].tp, 1);
  assert.equal(out.per_gate[0].friction, 1);
  // gate-b: registry incident inc-b has no in-window tp row -> tp=0 -> hit
  assert.equal(out.per_gate[1].tp, 0);
  assert.deepEqual(out.disabled.sort(), ['gate-a', 'gate-b']);
  const logFile = path.join(sb.state, 'gate-prune-daily.log');
  const line = fs.readFileSync(logFile, 'utf8').trim();
  assert.match(line, /^gate-daily 2026-12-20 seat=.+：耗時 [\d.]+ 分 \/ 真攔截 \d+；觀察中 \d+ 支；停用 \d+ 支：[^；]+；開單 [^；]+$/);
  // seat aggregation: seat-1 = 120000+60000+60000 ms = 4 分 (gates gate-a 3 分, not-in-registry 1 分); seat-2 = 0.5 分
  assert.match(line, /seat=seat-1=4（gate=gate-a,3、gate=not-in-registry,1），seat-2=0\.5（gate=gate-b,0\.5）/);
  assert.match(line, /真攔截 1/);
  assert.match(line, /停用 2 支：gate-a,gate-b/);
  assert.match(line, /開單 01FAKE00000000000000000001,01FAKE00000000000000000002/); // one ticket per hit gate, ids joined
  // events outside the window never count
  const eventsOld = writeEvents(sb, [['gate-a', 'seat-1', 'Edit', 'deny', 60000, 20 * 24 * 60]]);
  const res2 = run(['--registry', registry, '--events', eventsOld, '--tp-file', tp, '--dry-run'], sb);
  assert.equal(res2.status, 0, res2.stderr);
  const out2 = JSON.parse(res2.stdout);
  assert.equal(out2.per_gate[0].blocks, 0);
  assert.equal(out2.per_gate[0].friction_rate, 0);
});

// malformed input handling: a corrupt event line is skipped (counted), never fatal; a bad registry header exits 2
test('malformed inputs: corrupt event line skipped; bad registry header fails', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1]);
  const events = path.join(sb.state, 'gate-events.jsonl');
  fs.writeFileSync(events, '{"at":"2026-12-19T00:00:00.000Z","gate":"gate-a","seat":"s","result":"deny","ms":1000,"tool":"Edit"}\nnot json at all\n{"no_at":1}\n');
  const res = run(['--registry', registry, '--events', events, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.events_skipped, 2);
  assert.equal(out.per_gate[0].blocks, 1);

  const badRegistry = path.join(sb.root, 'bad.tsv');
  fs.writeFileSync(badRegistry, 'id\towner_repo\tincident\nx\ty\tz\n');
  const res2 = run(['--registry', badRegistry, '--events', events, '--dry-run'], sb);
  assert.equal(res2.status, 2);
  assert.match(res2.stderr, /header lacks column enabled/);
});

test('imports new Markdown registry rows and preserves existing IDs', () => {
  const sb = sandbox();
  const registry = writeRegistry(sb, [G1]);
  const repo = path.join(sb.root, 'sm120');
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'gates-registry.md'), [
    '| id | owner_repo | incident | added_at | expires | enabled | hard_exempt |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| gate-a | other | replaced | x | y | 1 | 1 |',
    '| gate-new | | inc-new | 2026-11-01 | 2027-01-01 | 1 | 1 |',
    '| gate-owner | other | inc-owner | 2026-11-01 | 2027-01-01 | 1 | 1 |',
  ].join('\n'));
  const args = ['--registry', registry, '--import-repo', repo, '--import-repo', repo];
  const dry = run([...args, '--dry-run'], sb);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).imported, [
    'gate-new\tsm120\tinc-new\t2026-11-01\t2027-01-01\t1\t1',
    'gate-owner\tother\tinc-owner\t2026-11-01\t2027-01-01\t1\t1',
  ]);
  assert.equal(fs.readFileSync(registry, 'utf8'), HEADER + '\n' + G1.join('\t') + '\n');
  const fleet = fakeFleet(sb);
  const real = run([...args, '--fleet-bin', fleet.bin], sb);
  assert.equal(real.status, 0, real.stderr);
  const rows = fs.readFileSync(registry, 'utf8').trim().split('\n');
  assert.equal(rows.length, 4);
  assert.equal(rows[1].split('\t')[2], 'inc-a');
  assert.equal(rows[2].split('\t')[1], 'sm120');
  assert.equal(rows[3].split('\t')[1], 'other');
});

// The three depth0-delegate-gate categories: their deny/warn/allow rows come from REAL hook runs
// (hooks/depth0-delegate-gate.js writes gate-class-events.jsonl beside the main event file) —
// never hand-written allow rows. Registry fixtures use the hook's 10-column layout so one file
// serves both the hook (a directory) and this script (--registry <file>).
const HOOK = path.join(__dirname, '..', 'hooks', 'depth0-delegate-gate.js');
const HOOK_REG_HEADER = 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource';

function classRegistryRows(expires) {
  return [
    ['depth0-secret-print', 'autopilot', '', '2026-11-25', expires, '1', '1', 'autopilot', 'hook', 'hooks/depth0-delegate-gate.js'],
    ['depth0-tmux-server', 'autopilot', '01M9RRCQKPACQR749D8V118C4N', '2026-11-25', expires, '1', '0', 'autopilot', 'hook', 'hooks/depth0-delegate-gate.js'],
    ['depth0-recursive-delete', 'autopilot', '無', '2026-11-25', expires, '1', '0', 'autopilot', 'hook', 'hooks/depth0-delegate-gate.js'],
  ];
}

function writeClassRegistry(sb, expires) {
  const dir = path.join(sb.root, 'registry');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'gates-registry.tsv');
  fs.writeFileSync(file, [HOOK_REG_HEADER, ...classRegistryRows(expires).map((r) => r.join('\t'))].join('\n') + '\n');
  return file;
}

// Runs the real hook once; its class events land in <sb.state>/gate-class-events.jsonl.
function runHookCmd(sb, registryFile, cmd, seat = 'seat-1') {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', session_id: 'sess', tool_input: { command: cmd } }),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: sb.root,
      XDG_STATE_HOME: sb.xdgState,
      AUTOPILOT_HOOK_LOG: 'off',
      AUTOPILOT_GATE_ASSUME_BLOCK: '1',
      AUTOPILOT_GATE_REGISTRY_DIR: path.dirname(registryFile),
      AUTOPILOT_GATE_EVENTS: path.join(sb.state, 'gate-events.jsonl'),
      FLEET_SEAT: seat,
    },
    timeout: 60000,
  });
}

function localDayOf(ms) {
  const d = new Date(ms);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function plusDaysFrom(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function classEventsFile(sb) {
  return path.join(sb.state, 'gate-class-events.jsonl');
}

// A literal rm target that passes every advisory: existing, 0700, own uid.
function cleanStaleDir(sb) {
  const dir = path.join(sb.root, `stale-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700);
  return dir;
}

function perGateOf(out, id) {
  return out.per_gate.find((g) => g.id === id);
}

// The spec's four-command sequence: variable rm (deny), literal rm (pass), tmux kill-server (deny),
// git status (pass — matches no class). Counts: rm 1/1/0, tmux 1/0/1.
function runSpecSequence(sb, registryFile) {
  const steps = [
    ['rm -rf "$D"', 'seat-1'],
    [`rm -rf ${cleanStaleDir(sb)}`, 'seat-1'],
    ['tmux kill-server', 'seat-1'],
    ['git status', 'seat-1'],
  ];
  for (const [cmd, seat] of steps) runHookCmd(sb, registryFile, cmd, seat);
}

test('depth0 categories from real hook runs: per-class rewritten/true_blocks and the daily readout', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runSpecSequence(sb, registryFile);
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const rm = perGateOf(out, 'depth0-recursive-delete');
  const tmux = perGateOf(out, 'depth0-tmux-server');
  const secret = perGateOf(out, 'depth0-secret-print');
  assert.equal(rm.blocks, 1);
  assert.equal(rm.rewritten, 1);
  assert.equal(rm.true_blocks, 0);
  assert.equal(tmux.blocks, 1);
  assert.equal(tmux.rewritten, 0);
  assert.equal(tmux.true_blocks, 1);
  assert.equal(secret.blocks, 0);
  // Far-future expiry: both renewable classes are before their effective expiry → nothing happens.
  assert.deepEqual(out.disabled, []);
  assert.deepEqual(out.renewed, []);
  assert.ok(!fs.existsSync(path.join(sb.state, 'gate-renewals.tsv')));
  const line = out.daily_line;
  assert.match(line, /depth0 攔\/改寫 depth0-secret-print=0\/0，depth0-tmux-server=1\/0，depth0-recursive-delete=0\/1/);
  assert.match(line, /到期 depth0-tmux-server=2099-01-01，depth0-recursive-delete=2099-01-01/);
});

test('depth0 rewritten: another seat\'s events never consume the deny\'s 5-row window', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1'); // deny
  for (let i = 0; i < 5; i++) runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-2'); // 5 same-class denies, another seat
  runHookCmd(sb, registryFile, `rm -rf ${cleanStaleDir(sb)}`, 'seat-1'); // the pass
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const rm = JSON.parse(res.stdout).per_gate.find((g) => g.id === 'depth0-recursive-delete');
  assert.equal(rm.blocks, 6);
  assert.equal(rm.rewritten, 1);
  assert.equal(rm.true_blocks, 5);
});

test('depth0 rewritten: an allow 11 minutes after the deny is not a rewrite', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1');
  runHookCmd(sb, registryFile, `rm -rf ${cleanStaleDir(sb)}`, 'seat-1');
  // Rewrite the allow row's clock (+11 min) — the spec allows pinning the event file's time column.
  const file = classEventsFile(sb);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const shifted = lines.map((l) => {
    const e = JSON.parse(l);
    if (e.result === 'allow') e.at = new Date(Date.parse(e.at) + 11 * 60000).toISOString();
    return JSON.stringify(e);
  });
  fs.writeFileSync(file, shifted.join('\n') + '\n');
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb, {}, new Date(Date.now() + 12 * 60000).toISOString());
  assert.equal(res.status, 0, res.stderr);
  const rm = JSON.parse(res.stdout).per_gate.find((g) => g.id === 'depth0-recursive-delete');
  assert.equal(rm.blocks, 1);
  assert.equal(rm.rewritten, 0);
  assert.equal(rm.true_blocks, 1);
});

// Shifts every event row's `at` back by the given minutes (the spec allows pinning the event
// file's time column): a deny must predate the expiry day for the hook to have judged at all.
function shiftClassEvents(sb, minutes) {
  const file = classEventsFile(sb);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  fs.writeFileSync(file, lines.map((l) => {
    const e = JSON.parse(l);
    e.at = new Date(Date.parse(e.at) - minutes * 60000).toISOString();
    return JSON.stringify(e);
  }).join('\n') + '\n');
}

// Runs the deny while the class still judges (far-future expiry), moves the deny back to yesterday,
// then retires the registry row to yesterday: the class is due with one true block in its window.
function runDenyThenExpire(sb, registryFile, cmd) {
  runHookCmd(sb, registryFile, cmd, 'seat-1');
  shiftClassEvents(sb, 24 * 60);
  const yesterday = localDayOf(Date.now() - 86400000);
  const file = path.join(path.dirname(registryFile), 'gates-registry.tsv');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('2099-01-01', yesterday));
}

test('expiry day with a true block: renewal written, registry byte-identical, the hook keeps blocking', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runDenyThenExpire(sb, registryFile, 'tmux kill-server'); // one deny → tmux true_blocks = 1
  const fleet = fakeFleet(sb);
  const before = fs.readFileSync(registryFile, 'utf8');
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const today = localDayOf(Date.now());
  assert.deepEqual(out.renewed, [{ gate: 'depth0-tmux-server', until: plusDaysFrom(today, 14), wrote: true }]);
  assert.equal(fs.readFileSync(path.join(sb.state, 'gate-renewals.tsv'), 'utf8'), `depth0-tmux-server\t${plusDaysFrom(today, 14)}\n`);
  // The registry file is never touched by the renewal.
  assert.equal(fs.readFileSync(registryFile, 'utf8'), before);
  assert.deepEqual(out.disabled, []);
  assert.equal(fs.readdirSync(sb.root).filter((f) => f.startsWith('gates-registry.tsv.bak.')).length, 0);
  // rm had no events → true_blocks 0 → exactly one expiry ticket, and not a registry disable.
  assert.equal(out.opened.length, 1);
  assert.equal(out.opened[0].gate, 'depth0-recursive-delete');
  assert.match(out.opened[0].title, /到期/);
  // The daily line shows both classes' effective expiry.
  assert.match(out.daily_line, /到期 depth0-tmux-server=/);
  // "Next day": the hook still blocks tmux because the renewal re-arms it.
  const after = runHookCmd(sb, registryFile, 'tmux kill-server', 'seat-1');
  assert.match(after.stdout, /"permissionDecision":"deny"/);
});

test('expiry day without a true block: one ticket, tmux passes the next day, a renewed rm still blocks', () => {
  const sb = sandbox();
  const today = localDayOf(Date.now());
  const registryFile = writeClassRegistry(sb, localDayOf(Date.now() - 86400000)); // expires yesterday: due
  // A renewal from an earlier day keeps recursive-delete alive across this expiry day.
  fs.writeFileSync(path.join(sb.state, 'gate-renewals.tsv'), `depth0-recursive-delete\t${plusDaysFrom(today, 10)}\n`);
  const fleet = fakeFleet(sb);
  const before = fs.readFileSync(registryFile, 'utf8');
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.renewed, []);
  assert.equal(out.opened.length, 1); // tmux only: rm's effective expiry is still ahead
  assert.equal(out.opened[0].gate, 'depth0-tmux-server');
  assert.equal(fs.readFileSync(registryFile, 'utf8'), before);
  assert.deepEqual(out.disabled, []);
  // Next day: tmux (expired, no renewal) passes; rm (renewed) still blocks.
  assert.equal(runHookCmd(sb, registryFile, 'tmux kill-server', 'seat-1').stdout.trim(), '');
  assert.match(runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1').stdout, /"permissionDecision":"deny"/);
});

test('a renewal file with bad rows counts as no renewal: the registry expiry decides', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, localDayOf(Date.now() - 86400000)); // expires yesterday: due
  fs.writeFileSync(path.join(sb.state, 'gate-renewals.tsv'), [
    'garbage',
    'depth0-tmux-server\tbad-day',
    'depth0-recursive-delete\t2027-01-01\textra-column',
  ].join('\n') + '\n');
  const fleet = fakeFleet(sb);
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  // Both classes are due; every renewal row is bad, so the registry decides and BOTH get the
  // expiry ticket — nothing was extended by the file.
  assert.deepEqual(out.renewed, []);
  assert.equal(out.opened.length, 2);
  assert.deepEqual(out.opened.map((o) => o.gate).sort(), ['depth0-recursive-delete', 'depth0-tmux-server']);
});

test('rotated class events (.1) still count towards blocks and rewritten', () => {
  const sb = sandbox();
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runSpecSequence(sb, registryFile);
  fs.renameSync(classEventsFile(sb), `${classEventsFile(sb)}.1`); // the writer just rotated
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'], sb, {}, new Date().toISOString());
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(perGateOf(out, 'depth0-recursive-delete').blocks, 1);
  assert.equal(perGateOf(out, 'depth0-recursive-delete').rewritten, 1);
  assert.equal(perGateOf(out, 'depth0-recursive-delete').true_blocks, 0);
  assert.equal(perGateOf(out, 'depth0-tmux-server').blocks, 1);
  assert.equal(perGateOf(out, 'depth0-tmux-server').rewritten, 0);
  assert.equal(perGateOf(out, 'depth0-tmux-server').true_blocks, 1);
});

// Negative control (red before green): with the per-seat lookahead reverted to the plain
// global-row window, the other seat's 5 rows push the allow out of the deny's window and the
// cross-seat fixture collapses to rewritten 0 — the assertion below is red on the broken copy.
test('depth0-negative: seat-blind lookahead reports rewritten 0 on the cross-seat fixture', () => {
  const sb = sandbox();
  const broken = brokenCopy(sb, (src) => {
    const mutated = src.replace('const CLASS_REWRITE_BY_SEAT = true;', 'const CLASS_REWRITE_BY_SEAT = false;');
    assert.notEqual(mutated, src, 'mutation anchor not found');
    return mutated;
  });
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1');
  for (let i = 0; i < 5; i++) runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-2');
  runHookCmd(sb, registryFile, `rm -rf ${cleanStaleDir(sb)}`, 'seat-1');
  const args = ['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'];
  const brokenRes = spawnSync(process.execPath, [broken, '--now', new Date().toISOString(), ...args], { cwd: __dirname, encoding: 'utf8', env: { ...process.env, HOME: sb.root, XDG_STATE_HOME: sb.xdgState, FLEET_SEAT: '' }, timeout: 60000 });
  assert.equal(brokenRes.status, 0, brokenRes.stderr);
  const brokenOut = JSON.parse(brokenRes.stdout);
  assert.equal(perGateOf(brokenOut, 'depth0-recursive-delete').rewritten, 0); // RED on the broken copy
  const real = run([...args], sb, {}, new Date().toISOString());
  assert.equal(real.status, 0, real.stderr);
  assert.equal(perGateOf(JSON.parse(real.stdout), 'depth0-recursive-delete').rewritten, 1); // GREEN on the real script
});

// Negative control (red before green): with the renewal decision reverted, an expiry day with a
// true block writes NO renewal row — the renewed_until assertion below is red on the broken copy.
test('renewal-negative: a copy without the renewal decision writes no renewal row', () => {
  const sb = sandbox();
  const broken = brokenCopy(sb, (src) => {
    const mutated = src.replace('if (reading.true_blocks > 0) {', 'if (false) {');
    assert.notEqual(mutated, src, 'mutation anchor not found');
    return mutated;
  });
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runDenyThenExpire(sb, registryFile, 'tmux kill-server'); // one deny → true_blocks 1
  const args = ['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'];
  const brokenRes = spawnSync(process.execPath, [broken, '--now', new Date().toISOString(), ...args], { cwd: __dirname, encoding: 'utf8', env: { ...process.env, HOME: sb.root, XDG_STATE_HOME: sb.xdgState, FLEET_SEAT: '' }, timeout: 60000 });
  assert.equal(brokenRes.status, 0, brokenRes.stderr);
  assert.deepEqual(JSON.parse(brokenRes.stdout).renewed, []); // RED on the broken copy
  const real = run([...args], sb, {}, new Date().toISOString());
  assert.equal(real.status, 0, real.stderr);
  const out = JSON.parse(real.stdout);
  assert.deepEqual(out.renewed.map((r) => r.gate), ['depth0-tmux-server']); // GREEN on the real script
  assert.equal(out.renewed[0].until, plusDaysFrom(localDayOf(Date.now()), 14));
});

// --- the three class files must not influence the other gates' observation period ---
// The incident: the main event file rotates (~9.5 h) so every non-class gate stays under observation,
// but gate-class-events.jsonl never rotates. A copy that folds the class files' earliest into the
// shared ev.earliest ends every other gate's 14-day observation in one scheduled run.
// 「現在」 is relative: OFFICIAL_NOW sits three weeks after the added_at this test WRITES into its
// registry copy, and the copied expires move far past it, so a version bump that re-dates the official
// registry (added_at 2026-12-19, expires 2027-01-02/06 today) cannot turn these tests red.
const OFFICIAL_NOW = new Date(Date.now() + 3600000).toISOString(); // ~1 h ahead: hook rows written "now" stay inside the window ending here
const OFFICIAL_ADDED = localDayOf(Date.parse(OFFICIAL_NOW) - 21 * 86400000);
const OFFICIAL_EXPIRES = plusDaysFrom(localDayOf(Date.parse(OFFICIAL_NOW)), 90);

// The official registry with its date columns rewritten (added_at three weeks before OFFICIAL_NOW,
// expires far past it); every other cell is copied, so a schema change still shows up in these tests.
function writeOfficialRegistry(sb) {
  const file = path.join(sb.root, 'gates-registry.tsv');
  const src = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'gates-registry.tsv'), 'utf8').trim().split('\n');
  const header = src[0].split('\t');
  const atAdded = header.indexOf('added_at');
  const atExpires = header.indexOf('expires');
  fs.writeFileSync(file, [src[0], ...src.slice(1).map((line) => {
    const cols = line.split('\t');
    cols[atAdded] = OFFICIAL_ADDED;
    cols[atExpires] = OFFICIAL_EXPIRES;
    return cols.join('\t');
  })].join('\n') + '\n');
  return file;
}

// Rewrites the expires cell of the named ids — column-addressed, never a literal-date replace.
function setClassExpires(file, ids, day) {
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  const header = lines[0].split('\t');
  const atId = header.indexOf('id');
  const atExpires = header.indexOf('expires');
  fs.writeFileSync(file, lines.map((line) => {
    const cols = line.split('\t');
    if (ids.includes(cols[atId])) cols[atExpires] = day;
    return cols.join('\t');
  }).join('\n') + '\n');
}

// Full official registry, one real hook deny shifted 21 days back (the class file never rotates),
// and a main-file row only 2 hours old: the fixed script keeps every other gate observing.
function incidentFixture(sb) {
  const registryFile = writeOfficialRegistry(sb);
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1');
  // Shift the deny so it sits 21 days before OFFICIAL_NOW (the class file never rotates).
  shiftClassEvents(sb, Math.round((Date.now() - (Date.parse(OFFICIAL_NOW) - 21 * 86400000)) / 60000));
  fs.writeFileSync(path.join(sb.state, 'gate-events.jsonl'), JSON.stringify({
    at: new Date(Date.parse(OFFICIAL_NOW) - 2 * 3600000).toISOString(),
    gate: 'dispatch-model-guard', seat: 'seat-1', result: 'deny', ms: 120000, tool: 'Edit',
  }) + '\n');
  return registryFile;
}

test('class events past 14 days never end the other gates\' observation: nothing disabled, registry byte-identical', () => {
  const sb = sandbox();
  const registryFile = incidentFixture(sb);
  const fleet = fakeFleet(sb);
  const before = fs.readFileSync(registryFile, 'utf8');
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb, {}, OFFICIAL_NOW);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.deepEqual(out.disabled, []); // 其他守門停用 0 支
  assert.deepEqual(out.opened, []); // 開單 0 張
  assert.deepEqual(out.errors, []);
  assert.equal(fs.readFileSync(registryFile, 'utf8'), before); // 登記表一個位元組都不變
  // The daily 耗時 counts the main file's rows only (120000 ms = 2 分); the class rows' ms stays out.
  assert.match(out.daily_line, /耗時 2 分 /);
  assert.match(out.daily_line, /停用 0 支：無/);
  assert.match(out.daily_line, /開單 無/);
});

test('both classes due with true blocks on the same fixture still renew as usual', () => {
  const sb = sandbox();
  const registryFile = writeOfficialRegistry(sb); // expires far out: the hook still judges below
  // One rm deny 21 days back (out of window; drags the class file's earliest), then in-window rm and
  // tmux denies at real now: one true block each.
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1');
  shiftClassEvents(sb, Math.round((Date.now() - (Date.parse(OFFICIAL_NOW) - 21 * 86400000)) / 60000));
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1');
  runHookCmd(sb, registryFile, 'tmux kill-server', 'seat-1');
  fs.writeFileSync(path.join(sb.state, 'gate-events.jsonl'), JSON.stringify({
    at: new Date(Date.parse(OFFICIAL_NOW) - 2 * 3600000).toISOString(),
    gate: 'dispatch-model-guard', seat: 'seat-1', result: 'deny', ms: 120000, tool: 'Edit',
  }) + '\n');
  // The two renewable classes pulled back to yesterday — rewritten per column after the hook has
  // judged (an already-expired class is not judged at all), never by replacing a literal date.
  setClassExpires(registryFile, ['depth0-recursive-delete', 'depth0-tmux-server'], localDayOf(Date.parse(OFFICIAL_NOW) - 86400000));
  const fleet = fakeFleet(sb);
  const before = fs.readFileSync(registryFile, 'utf8');
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb, {}, OFFICIAL_NOW);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  const until = plusDaysFrom(localDayOf(Date.parse(OFFICIAL_NOW)), 14);
  assert.deepEqual(out.renewed, [
    { gate: 'depth0-recursive-delete', until, wrote: true },
    { gate: 'depth0-tmux-server', until, wrote: true },
  ]);
  assert.equal(fs.readFileSync(path.join(sb.state, 'gate-renewals.tsv'), 'utf8'), `depth0-recursive-delete\t${until}\ndepth0-tmux-server\t${until}\n`);
  // The renewal never touches the registry, and (fix under test) no other gate is disabled either.
  assert.equal(fs.readFileSync(registryFile, 'utf8'), before);
  assert.deepEqual(out.disabled, []);
  assert.deepEqual(out.opened, []);
});

test('renewal write failure: renewed[].wrote is false and the exit code is 3', () => {
  const sb = sandbox();
  // The hook only judges a class BEFORE its expiry: judge first (far-future expires), then retire the rows.
  const registryFile = writeClassRegistry(sb, '2099-01-01');
  runHookCmd(sb, registryFile, 'rm -rf "$D"', 'seat-1'); // true block → recursive-delete
  runHookCmd(sb, registryFile, 'tmux kill-server', 'seat-1'); // true block → tmux-server
  fs.writeFileSync(registryFile, fs.readFileSync(registryFile, 'utf8').replaceAll('2099-01-01', localDayOf(Date.now() - 86400000))); // both classes due
  // The renewal file cannot be appended to: it exists as a DIRECTORY (append fails with EISDIR for any uid).
  fs.mkdirSync(path.join(sb.state, 'gate-renewals.tsv'));
  const fleet = fakeFleet(sb);
  const res = run(['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--fleet-bin', fleet.bin], sb, {}, new Date().toISOString());
  assert.equal(res.status, 3, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.renewed.length, 2);
  assert.ok(out.renewed.every((r) => r.wrote === false));
  assert.equal(out.errors.some((e) => e.kind === 'renewal_write_failed'), true);
});

// Negative control (red before green): a copy with the deleted line added back — folding the class
// files' earliest into the shared ev.earliest — mass-disables the other gates on the incident
// fixture: exactly the assertion the observation-period test above makes red on this copy.
test('earliest-negative: a copy that folds the class earliest back in mass-disables other gates', () => {
  const sb = sandbox();
  const broken = brokenCopy(sb, (src) => {
    const mutated = src.replace(
      '    ev.skipped += part.skipped;',
      '    ev.skipped += part.skipped;\n    if (part.earliest !== null && (ev.earliest === null || part.earliest < ev.earliest)) ev.earliest = part.earliest;',
    );
    assert.notEqual(mutated, src, 'mutation anchor not found');
    return mutated;
  });
  const registryFile = incidentFixture(sb);
  const args = ['--registry', registryFile, '--tp-file', path.join(sb.state, 'nope.tsv'), '--dry-run'];
  const brokenRes = spawnSync(process.execPath, [broken, '--now', OFFICIAL_NOW, ...args], {
    cwd: __dirname, encoding: 'utf8',
    env: { ...process.env, HOME: sb.root, XDG_STATE_HOME: sb.xdgState, AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'ns/host-x/autopilot--claude' }), FLEET_SEAT: '' },
    timeout: 60000,
  });
  assert.equal(brokenRes.status, 0, brokenRes.stderr);
  const brokenOut = JSON.parse(brokenRes.stdout);
  assert.ok(brokenOut.disabled.length > 0); // RED: the incident reproduces (other gates disabled)
  const real = run([...args], sb, {}, OFFICIAL_NOW);
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(JSON.parse(real.stdout).disabled, []); // GREEN on the real script
});
