'use strict';
// recordGate's second copy (單 01MA6CR59EE13MR5XBR6A7CWF4): deny/warn rows land in gate-hits.jsonl
// beside gate-events.jsonl with a `test` flag; allow does not; only the permitted columns (a marker
// planted in the command text appears in NEITHER file); the 14-day prune keeps only in-window rows
// when the first line is older; an unwritable hits path never throws.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { recordGate, gateHitsTestFlag, pruneGateHitsLocked } = require('../_shared/hook-log.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-hits-'));
const MARKER = 'CMDMARKER-never-store-the-command';
const payload = (content) => JSON.stringify({ tool_name: 'mcp__fleet__send', tool_input: { content } });
const envFor = (dir) => ({ HOME: dir, AUTOPILOT_GATE_EVENTS: path.join(dir, 'gate-events.jsonl') });
const rows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

try {
  // --- deny and warn append one row each; allow appends none ---
  const denyDir = fs.mkdtempSync(path.join(tmp, 'deny-'));
  recordGate('probe-gate', 'deny', 12, payload(`hello ${MARKER}`), envFor(denyDir));
  const denyEvents = rows(path.join(denyDir, 'gate-events.jsonl'));
  const denyHits = rows(path.join(denyDir, 'gate-hits.jsonl'));
  assert.strictEqual(denyEvents.length, 1, 'one gate-events row');
  assert.strictEqual(denyHits.length, 1, 'deny adds one gate-hits row');

  const warnDir = fs.mkdtempSync(path.join(tmp, 'warn-'));
  recordGate('probe-gate', 'warn', 5, payload('x'), envFor(warnDir));
  assert.strictEqual(rows(path.join(warnDir, 'gate-hits.jsonl')).length, 1, 'warn adds one gate-hits row');

  const allowDir = fs.mkdtempSync(path.join(tmp, 'allow-'));
  recordGate('probe-gate', 'allow', 5, payload('x'), envFor(allowDir));
  assert.ok(!fs.existsSync(path.join(allowDir, 'gate-hits.jsonl')), 'allow adds no gate-hits row');

  // --- only the permitted columns: same keys as the gate-events row plus `test`, and the command
  // text (marker) appears in neither file ---
  const hit = rows(path.join(denyDir, 'gate-hits.jsonl'))[0];
  const hitKeys = Object.keys(hit).sort();
  const eventKeys = Object.keys(denyEvents[0]).sort();
  assert.deepStrictEqual(hitKeys.filter((k) => k !== 'test'), eventKeys, 'gate-hits row = gate-events columns + test');
  assert.strictEqual(typeof hit.test, 'boolean', 'test is a boolean');
  assert.strictEqual(hit.gate, 'probe-gate');
  assert.strictEqual(hit.result, 'deny');
  for (const file of ['gate-events.jsonl', 'gate-hits.jsonl']) {
    assert.ok(!fs.readFileSync(path.join(denyDir, file), 'utf8').includes(MARKER), `no command text in ${file}`);
  }

  // --- AUTOPILOT_GATE_EVENTS=off writes neither file ---
  const offDir = fs.mkdtempSync(path.join(tmp, 'off-'));
  recordGate('probe-gate', 'deny', 0, payload('x'), { HOME: offDir, AUTOPILOT_GATE_EVENTS: 'off' });
  assert.deepStrictEqual(fs.readdirSync(offDir), [], 'off writes nothing');

  // --- the test flag: pure env/path-math polarity matrix (fake paths: no writes involved) ---
  const state = '/srv/seat/.local/state/autopilot';
  assert.strictEqual(gateHitsTestFlag({ HOME: '/srv/seat' }, state), false, 'live shape: no flag, state under HOME');
  assert.strictEqual(gateHitsTestFlag({ AUTOPILOT_ISOLATED: '1', HOME: '/srv/seat' }, state), true, 'AUTOPILOT_ISOLATED=1');
  assert.strictEqual(gateHitsTestFlag({ NODE_TEST_CONTEXT: 'child-v8', HOME: '/srv/seat' }, state), true, 'NODE_TEST_CONTEXT');
  assert.strictEqual(gateHitsTestFlag({ BATS_TEST_NAME: 't', HOME: '/srv/seat' }, state), true, 'BATS_TEST_NAME');
  assert.strictEqual(gateHitsTestFlag({ HOME: '/tmp/seat' }, '/tmp/seat/.local/state/autopilot'), true, 'HOME under /tmp');
  assert.strictEqual(gateHitsTestFlag({ HOME: '/srv/tmp/seat', TMPDIR: '/srv/tmp' }, '/srv/tmp/seat/.local/state/autopilot'), true, 'HOME under TMPDIR');
  assert.strictEqual(gateHitsTestFlag({ HOME: '/srv/seat' }, '/srv/other/state'), true, 'state outside HOME/.local/state');
  assert.strictEqual(gateHitsTestFlag({}, state), true, 'no HOME: state is provably outside $HOME/.local/state');

  // --- 14-day retention: first line 15 days old -> after the record only in-window rows remain ---
  const pruneDir = fs.mkdtempSync(path.join(tmp, 'prune-'));
  const hitsFile = path.join(pruneDir, 'gate-hits.jsonl');
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
  fs.writeFileSync(hitsFile, [
    JSON.stringify({ at: day(15), gate: 'probe-gate', seat: '', result: 'deny', ms: 0, tool: 't', digest: 'a' }),
    JSON.stringify({ at: day(1), gate: 'probe-gate', seat: '', result: 'warn', ms: 0, tool: 't', digest: 'b' }),
    '', // trailing newline
  ].join('\n'));
  recordGate('probe-gate', 'deny', 0, payload('x'), envFor(pruneDir));
  const kept = rows(hitsFile);
  assert.strictEqual(kept.length, 2, `prune kept only in-window rows (got ${kept.length})`);
  assert.ok(kept.every((r) => Date.parse(r.at) >= Date.now() - 14 * 86400000 - 60000), 'every kept row is in-window');

  // --- the locked prune alone: write-new-then-rename, cutoff honoured, idempotent ---
  const unitFile = path.join(tmp, 'unit-hits.jsonl');
  const at20 = day(20);
  const at3 = day(3);
  fs.writeFileSync(unitFile, [
    JSON.stringify({ at: at20, gate: 'g', result: 'deny' }),
    JSON.stringify({ at: at3, gate: 'g', result: 'deny' }),
    'torn line',
    '',
  ].join('\n'));
  pruneGateHitsLocked(unitFile, new Date(Date.now() - 14 * 86400000).toISOString());
  const unitKept = rows(unitFile);
  assert.strictEqual(unitKept.length, 1, 'out-of-window and torn rows dropped');
  assert.strictEqual(unitKept[0].at, at3, 'in-window row kept verbatim');
  pruneGateHitsLocked(unitFile, new Date(Date.now() - 14 * 86400000).toISOString());
  assert.strictEqual(rows(unitFile).length, 1, 'second run is a no-op');
  assert.ok(!fs.existsSync(`${unitFile}.prune-tmp`), 'temp file renamed away');

  // --- an unwritable hits path (a directory where the file would go) must not throw, and the
  // gate-events row still lands ---
  const roDir = fs.mkdtempSync(path.join(tmp, 'ro-'));
  fs.mkdirSync(path.join(roDir, 'gate-hits.jsonl'));
  assert.doesNotThrow(() => recordGate('probe-gate', 'deny', 0, payload('x'), envFor(roDir)));
  assert.strictEqual(rows(path.join(roDir, 'gate-events.jsonl')).length, 1, 'gate-events row survives the hits failure');

  console.log('ok gate-hits');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
