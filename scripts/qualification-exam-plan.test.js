'use strict';
// Run: node --test scripts/qualification-exam-plan.test.js
//
// Fleet task 01M9FM36FCZNQ3D2TN5HBVSE8B — "Meta Muse Ember 1.1 不只考實作席, 所有席位都排下去考".
// The headline assertion is coverage: every seat resolve-dispatch knows appears on Muse Ember
// 1.1's exam schedule, whether or not it has a suite. NEGATIVE CONTROLS: the seat list and the
// suite list are each proven to be READ from their owner (a table edited under the script moves
// the plan; a seat with no suite stays `no_suite` and is never handed one it does not have).
// Nothing here runs an exam, spends money, or reads a credential.
require('./lib/test-tmp').isolateTmp('qep-');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const PLAN_JS = path.join(REPO, 'scripts', 'qualification-exam-plan.js');
const ROUTING_JSON = path.join(REPO, 'scripts', 'lib', 'routing-table.json');
const ENGINE = 'muse-ember-1.1';
const SPAWN_TIMEOUT = 30000;

const { CORPUS_VERSION_ROLES } = require('./engine-qualify');
const realRoles = Object.keys(JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8')).roles);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qep-'));

function plan(args, env = {}) {
  return spawnSync(process.execPath, [PLAN_JS, ...args], {
    encoding: 'utf8', timeout: SPAWN_TIMEOUT, env: { ...process.env, ...env },
  });
}

// A copy of the real routing table with `roles` replaced, so the seat list can be moved under
// the script without touching the tracked file.
function tableWithRoles(roles) {
  const doc = JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8'));
  doc.roles = roles;
  const file = path.join(tmp, `routing-${Object.keys(roles).length}-${Object.keys(roles).join('_')}.json`);
  fs.writeFileSync(file, JSON.stringify(doc));
  return { file, env: { AUTOPILOT_ROUTING_TABLE_PATH: file } };
}

// The `  <role>  suite|no_suite` rows of the human output, in print order.
function rowsOf(stdout) {
  return stdout.split('\n')
    .filter((line) => /^ {2}\S/.test(line))
    .map((line) => line.trim().split(/\s+/));
}

function plannedRoles(stdout) {
  return rowsOf(stdout).map((cells) => cells[0]);
}

test('Muse Ember 1.1 is scheduled on every seat resolve-dispatch knows, not implementer alone', () => {
  const r = plan(['--engine', ENGINE]);
  assert.equal(r.status, 0, `exit 0, stderr: ${r.stderr}`);
  const planned = plannedRoles(r.stdout);
  // Every dispatch seat is on the schedule. This is the assertion that goes red if the
  // schedule is ever narrowed back to the implementer seat.
  const missing = realRoles.filter((role) => !planned.includes(role));
  assert.deepEqual(missing, [], `seats left off the schedule: ${missing.join(', ') || '(none)'}`);
  assert.deepEqual(planned.filter((role) => realRoles.includes(role)).sort(), [...realRoles].sort(),
    'the dispatch group covers exactly the resolve-dispatch seat list');
  // The old shape must be impossible: there really are seats beyond implementer.
  assert.ok(realRoles.includes('implementer'), 'the baseline seat is still on it');
  assert.ok(realRoles.filter((role) => role !== 'implementer').length > 0,
    'there are seats beyond implementer, so the coverage assertion has teeth');
});

test('the seat list is READ from routing-table.json, not baked in (negative control)', () => {
  // A seat the real table does not have must still be scheduled — a hardcoded list cannot do this.
  const extra = { ...JSON.parse(fs.readFileSync(ROUTING_JSON, 'utf8')).roles };
  extra['probe-seat'] = { model: 'haiku', mode: 'default', agent: '' };
  const { env } = tableWithRoles(extra);
  const added = plan(['--engine', ENGINE], env);
  assert.equal(added.status, 0, `exit 0, stderr: ${added.stderr}`);
  assert.ok(plannedRoles(added.stdout).includes('probe-seat'),
    'a seat added to the table reaches the schedule');

  // ...and a seat taken away leaves the DISPATCH group (the control is not "everything always
  // prints"). A suite-bearing seat moves to the exam-only group instead of vanishing; a seat
  // with no suite disappears outright. Both halves are asserted.
  const suiteBearing = realRoles.find((role) => CORPUS_VERSION_ROLES.includes(role));
  const bare = realRoles.find((role) => !CORPUS_VERSION_ROLES.includes(role));
  assert.ok(suiteBearing && bare, 'the fixture needs one suite-bearing and one bare dispatch seat');
  const shrunk = {};
  for (const role of realRoles) if (role !== suiteBearing && role !== bare) shrunk[role] = extra[role] || {};
  const removed = tableWithRoles(shrunk);
  const gone = plan(['--engine', ENGINE], removed.env);
  assert.equal(gone.status, 0, `exit 0, stderr: ${gone.stderr}`);
  const goneDoc = JSON.parse(plan(['--engine', ENGINE, '--json'], removed.env).stdout);
  assert.ok(!goneDoc.dispatch_roles.includes(suiteBearing) && !goneDoc.dispatch_roles.includes(bare),
    'both seats left the dispatch group');
  assert.ok(!goneDoc.no_suite_roles.includes(bare),
    `'${bare}' has no suite, so removing it from the table removes it from the schedule`);
  assert.ok(goneDoc.seats.some((s) => s.role === suiteBearing && s.group === 'exam-only'),
    `'${suiteBearing}' keeps its shipped suite and is regrouped, not dropped`);
});

test('a seat with no suite stays no_suite — no question is invented for it (negative control)', () => {
  const r = plan(['--engine', ENGINE, '--json']);
  assert.equal(r.status, 0, `exit 0, stderr: ${r.stderr}`);
  const doc = JSON.parse(r.stdout);
  const suiteSet = new Set(CORPUS_VERSION_ROLES);
  for (const seat of doc.seats) {
    if (seat.suite === null) {
      assert.equal(seat.scheduled, false);
      assert.ok(!suiteSet.has(seat.role), `${seat.role} has no suite and must not be handed one`);
    } else {
      assert.equal(seat.suite, seat.role);
      assert.ok(suiteSet.has(seat.suite), `${seat.role} was given a suite it does not ship`);
      assert.equal(seat.scheduled, true);
    }
  }
  // The scheduled set is the INTERSECTION of the two read lists, never wider.
  assert.deepEqual([...doc.scheduled_roles].sort(),
    [...new Set([...doc.dispatch_roles, ...CORPUS_VERSION_ROLES])]
      .filter((role) => suiteSet.has(role)).sort());
  // The unschedulable seats are printed on the human path too, by name.
  const human = plan(['--engine', ENGINE]);
  assert.equal(human.status, 0);
  const noSuiteLine = human.stdout.split('\n').find((line) => line.startsWith('no_suite'));
  assert.ok(noSuiteLine, 'the human output carries a no_suite line');
  for (const role of doc.no_suite_roles) {
    assert.ok(noSuiteLine.includes(role), `${role} is named in the no_suite line`);
  }
  assert.equal(doc.no_suite_roles.length + doc.scheduled_roles.length, doc.seats.length);
});

test('a suite-bearing seat outside the dispatch table is printed, not silently dropped', () => {
  const doc = JSON.parse(plan(['--engine', ENGINE, '--json']).stdout);
  const outside = CORPUS_VERSION_ROLES.filter((role) => !realRoles.includes(role));
  assert.ok(outside.length > 0, 'the fixture assumes some suite-bearing roles are not dispatch seats');
  for (const role of outside) {
    const seat = doc.seats.find((s) => s.role === role);
    assert.ok(seat, `${role} is on the schedule`);
    assert.equal(seat.group, 'exam-only');
    assert.equal(seat.suite, role);
  }
  // ...and the human output labels that group, so a reader does not read it as a dispatch role.
  const human = plan(['--engine', ENGINE]).stdout;
  assert.match(human, /exam seats outside the dispatch table/);
  assert.ok(human.indexOf('exam seats outside the dispatch table') < human.indexOf(`  ${outside[0]}`),
    'the group header precedes its rows');
});

test('usage: a missing or invalid --engine is refused, and the engine is echoed verbatim', () => {
  const missing = plan([]);
  assert.equal(missing.status, 2, `missing --engine exits 2, got ${missing.status}`);
  assert.match(missing.stderr, /missing --engine/);

  // Negative control: a value that would escape the printed line is refused, not printed.
  const injected = plan(['--engine', 'x\nno_suite: forged']);
  assert.equal(injected.status, 2, `a newline in --engine exits 2, got ${injected.status}`);
  assert.ok(!injected.stdout.includes('no_suite: forged'), 'the forged line never reaches stdout');

  const ok = plan(['--engine', 'meta/muse-ember-1.1']);
  assert.equal(ok.status, 0, `a namespaced id is accepted, stderr: ${ok.stderr}`);
  assert.ok(ok.stdout.startsWith('engine: meta/muse-ember-1.1'), 'the engine is echoed back');
});

test('an empty seat table is refused rather than planned as an empty schedule', () => {
  const { env } = tableWithRoles({});
  const r = plan(['--engine', ENGINE], env);
  assert.equal(r.status, 1, `an empty roles table exits 1, got ${r.status}`);
  assert.match(r.stderr, /refusing to plan an empty seat list/);
});