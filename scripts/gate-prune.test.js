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
//   (d) a gate already in gate-prune-opened.tsv is not re-ticketed
//   (e) PM readout line format in <state>/gate-prune-daily.log
//   plus: dry-run changes no file and no ticket, friction window boundary (6th row does not count), tp counts only
//       in-window rows, a malformed event line is skipped not fatal, registry header/column validation.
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

function run(args, sb, extraEnv) {
  const env = {
    ...process.env,
    HOME: sb.root,
    XDG_STATE_HOME: sb.xdgState,
    AUTOPILOT_GATE_OWNER_SEATS: JSON.stringify({ autopilot: 'ns/host-x/autopilot--claude' }),
    FLEET_SEAT: '',
  };
  Object.assign(env, extraEnv || {});
  return spawnSync(process.execPath, [SCRIPT, '--now', NOW, ...args], { cwd: __dirname, encoding: 'utf8', env, timeout: 60000 });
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

// (d) already-ticketed gate is not re-ticketed; other gates still are
test('d: a gate already in gate-prune-opened.tsv is not re-ticketed', () => {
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
  assert.equal(out.opened.length, 1);
  assert.equal(out.opened[0].gate, 'gate-b');
  assert.equal(out.errors.find((e) => e.gate === 'gate-a').kind, 'already_opened');
  const ledger = fs.readFileSync(path.join(sb.state, 'gate-prune-opened.tsv'), 'utf8').trim().split('\n');
  assert.equal(ledger.length, 2);
  assert.equal(ledger[1].split('\t')[0], 'gate-b');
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
