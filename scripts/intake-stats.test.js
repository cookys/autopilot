'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so the fixture env cannot touch the launching repo
// node --test scripts/intake-stats.test.js
// intake-stats.js: seven cases over one fake fleet (no real fleet is contacted).
//   (1) --since all, text output: five tickets -> first_round_pass_rate 60.0% (3/5),
//       two_round_escalation_rate 20.0% (1/5), handin_without_main_line_share 80.0%
//       (4/5), hot_auto_merged=0, handin_tasks lists the four handed-in ids.
//   (2) --json: same numbers as structured fields.
//   (3) --since today (UTC day boundary): only the ticket commented today counts;
//       yesterday's ticket is outside the window.
//   (4) --since 2026-12-11: only that UTC day's ticket counts.
//   (5) negative control (hot path merged): a ticket with hot=1 AND a merge line
//       makes hot_auto_merged=1 and names the ticket in hot_auto_merged_tasks —
//       the counter catches the violation instead of silently reporting 0.
//   (6) envelope complete:false -> exit 3; unknown argument -> exit 2.
//   (7) a comment without a parsable timestamp is excluded from --since today and
//       reported in no_timestamp; --since all counts it.
// Fixture identity stays on the git command line only; no git is used at all here
// (the script reads fleet only). Sandbox HOME points at the temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'intake-stats.js');
const TASK_A = '01M9QPJQM1JGF05B7GGF2VV2PF'; // passed first round, handed in
const TASK_B = '01M9QPJQM1JGF05B7GGF2VV2Q0'; // escalated after two rounds
const TASK_C = '01M9QPJQM1JGF05B7GGF2VV2Q1'; // handed in, one line names the main line
const TASK_D = '01M9QPJQM1JGF05B7GGF2VV2Q2'; // yesterday, passed first round (outside today)
const TASK_E = '01M9QPJQM1JGF05B7GGF2VV2Q3'; // 2026-12-11 ticket (outside today and 12-12)
const TASK_F = '01M9QPJQM1JGF05B7GGF2VV2Q4'; // negative control: hot=1 with a merge line
const TODAY = new Date().toISOString().slice(0, 10);

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'intake-stats-test-'));
}

function testEnv(dir) {
  const env = { ...process.env, HOME: dir };
  delete env.GIT_DIR;
  return env;
}

function ms(iso) {
  return Date.parse(iso);
}

// One [intake] line in the plan's fixed format; fields not given are omitted.
function intakeLine(over = {}) {
  const fields = {
    step: 'review', task: TASK_A, branch: 'feat/x', head: 'abc123def456', hot: '0',
    ...over,
  };
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
}

function comment(text, at) {
  const c = { text: `[intake] ${text}` };
  if (at !== undefined) c.at = at;
  return c;
}

// Fake fleet: `tasks` cats the fixture (wrapped in warning lines to prove the
// JSON slice); FLEET_BIN points at it. Any other subcommand fails.
function fakeFleet(dir, fixture) {
  const bin = path.join(dir, 'fake-fleet.sh');
  fs.writeFileSync(bin, `#!/bin/bash
set -u
cmd="\${1:-}"
if [ "$cmd" = "tasks" ]; then
  echo "warning: something noisy on stdout"
  cat "${fixture}"
  exit 0
fi
echo "unexpected fake fleet call: $*" >&2
exit 1
`, { mode: 0o755 });
  return bin;
}

// Five tickets: A passed round 1 and handed in; B escalated after a second round;
// C handed in but one line names the main line; D yesterday (outside today);
// E on 2026-12-11; F is the hot-merge negative control (added by case 5 only).
function fixture(dir, { includeF = false } = {}) {
  const tasks = [
    {
      task_id: TASK_A,
      state: 'done',
      comments: [
        comment(intakeLine({ step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', next: 'gate' }), ms(`${TODAY}T08:00:00Z`)),
        comment(intakeLine({ step: 'gate', gate_run: 'g1', load: '3/40', next: 'merge' }), ms(`${TODAY}T08:05:00Z`)),
        comment(intakeLine({ step: 'merge', next: 'live' }), ms(`${TODAY}T08:20:00Z`)),
        comment(intakeLine({ step: 'handin', readback: '0', train: '-', next: 'done' }), ms(`${TODAY}T09:00:00Z`)),
      ],
    },
    {
      task_id: TASK_B,
      state: 'done',
      comments: [
        comment(intakeLine({ task: TASK_B, step: 'review', review: '/tmp/r1.json:needs_fix', next: 'impl2' }), ms(`${TODAY}T08:10:00Z`)),
        comment(intakeLine({ task: TASK_B, step: 'review', review: '/tmp/r2.json:needs_fix', next: 'escalated' }), ms(`${TODAY}T09:10:00Z`)),
        comment(intakeLine({ task: TASK_B, step: 'handin', next: 'escalated' }), ms(`${TODAY}T09:30:00Z`)),
      ],
    },
    {
      task_id: TASK_C,
      state: 'done',
      comments: [
        comment(intakeLine({ task: TASK_C, step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', next: 'gate' }), ms(`${TODAY}T10:00:00Z`)),
        comment(intakeLine({ task: TASK_C, step: 'handin', next: 'main' }), ms(`${TODAY}T11:00:00Z`)),
      ],
    },
    {
      task_id: TASK_D,
      state: 'done',
      comments: [
        comment(intakeLine({ task: TASK_D, step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', next: 'gate' }),
          ms(`${new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString().slice(0, 10)}T08:00:00Z`)),
        comment(intakeLine({ task: TASK_D, step: 'handin', next: 'done' }),
          ms(`${new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString().slice(0, 10)}T09:00:00Z`)),
      ],
    },
    {
      task_id: TASK_E,
      state: 'done',
      comments: [
        comment(intakeLine({ task: TASK_E, step: 'review', review: '/tmp/r1.json:needs_fix', next: 'impl2' }), ms('2026-12-11T08:00:00Z')),
        comment(intakeLine({ task: TASK_E, step: 'handin', next: 'escalated' }), ms('2026-12-11T09:00:00Z')),
      ],
    },
  ];
  if (includeF) {
    tasks.push({
      task_id: TASK_F,
      state: 'done',
      comments: [
        comment(intakeLine({ task: TASK_F, step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', hot: '1', next: 'gate' }), ms(`${TODAY}T08:00:00Z`)),
        // The violation: a hot=1 ticket whose merge step ran instead of being skipped.
        comment(intakeLine({ task: TASK_F, step: 'merge', hot: '1', next: 'live' }), ms(`${TODAY}T08:30:00Z`)),
        comment(intakeLine({ task: TASK_F, step: 'handin', hot: '1', next: 'done' }), ms(`${TODAY}T09:00:00Z`)),
      ],
    });
  }
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({ envelope: { complete: true }, tasks }, null, 2));
  return p;
}

function setup(opts) {
  const dir = tempDir();
  const env = testEnv(dir);
  const fixturePath = fixture(dir, opts);
  const bin = fakeFleet(dir, fixturePath);
  return { dir, env, baseEnv: { ...env, FLEET_BIN: bin } };
}

function runScript(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

test('(1) --since all text output: three ratios, hot_auto_merged=0, handin id list', () => {
  const { baseEnv } = setup();
  const r = runScript(['--since', 'all'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  // A, B, C, D, E: review tickets A,B,C,D,E = 5; first-round SHIP-AS-IS: A, C, D = 3.
  assert.match(r.stdout, /^first_round_pass_rate=60\.0% \(3\/5\)$/m);
  // handin: A, B, C, D, E = 5; escalated (next=escalated): B, E = 2.
  assert.match(r.stdout, /^two_round_escalation_rate=40\.0% \(2\/5\)$/m);
  // handin without a main-line next=: A, B, D, E = 4 of 5 (C names main).
  assert.match(r.stdout, /^handin_without_main_line_share=80\.0% \(4\/5\)$/m);
  assert.match(r.stdout, /^hot_auto_merged=0$/m);
  assert.match(r.stdout, /^handin_tasks=01M9QPJQM1JGF05B7GGF2VV2PF,01M9QPJQM1JGF05B7GGF2VV2Q0,01M9QPJQM1JGF05B7GGF2VV2Q1,01M9QPJQM1JGF05B7GGF2VV2Q2,01M9QPJQM1JGF05B7GGF2VV2Q3$/m);
  assert.match(r.stdout, /^tickets=5 handin=5$/m);
});

test('(2) --json: same numbers as structured fields', () => {
  const { baseEnv } = setup();
  const r = runScript(['--since', 'all', '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.strictEqual(doc.since, 'all');
  assert.strictEqual(doc.tickets, 5);
  assert.strictEqual(doc.first_round_pass, 3);
  assert.strictEqual(doc.tickets_with_review, 5);
  assert.strictEqual(doc.first_round_pass_rate, '60.0%');
  assert.strictEqual(doc.handin, 5);
  assert.strictEqual(doc.two_round_escalated, 2);
  assert.strictEqual(doc.two_round_escalation_rate, '40.0%');
  assert.strictEqual(doc.handin_without_main_line, 4);
  assert.strictEqual(doc.handin_without_main_line_share, '80.0%');
  assert.strictEqual(doc.hot_auto_merged, 0);
  assert.deepStrictEqual(doc.hot_auto_merged_tasks, []);
  assert.deepStrictEqual(doc.handin_tasks, [TASK_A, TASK_B, TASK_C, TASK_D, TASK_E]);
});

test('(3) --since today: yesterday ticket (D) is outside the UTC-day window', () => {
  const { baseEnv } = setup();
  const r = runScript([], baseEnv); // default --since today
  assert.strictEqual(r.status, 0, r.stderr);
  // In window: A, B, C, F(no) -> A, B, C: review 3, first-round pass A, C = 2.
  assert.match(r.stdout, /^first_round_pass_rate=66\.7% \(2\/3\)$/m);
  // handin A, B, C = 3; escalated B = 1.
  assert.match(r.stdout, /^two_round_escalation_rate=33\.3% \(1\/3\)$/m);
  // without main line: A, B = 2 of 3 (C names main).
  assert.match(r.stdout, /^handin_without_main_line_share=66\.7% \(2\/3\)$/m);
  assert.match(r.stdout, /^handin_tasks=01M9QPJQM1JGF05B7GGF2VV2PF,01M9QPJQM1JGF05B7GGF2VV2Q0,01M9QPJQM1JGF05B7GGF2VV2Q1$/m);
  assert.match(r.stdout, /^tickets=3 handin=3$/m);
});

test('(4) --since 2026-12-11: only that UTC day counts', () => {
  const { baseEnv } = setup();
  const r = runScript(['--since', '2026-12-11'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  // Only E: review 1, needs_fix first round -> pass 0; handin 1, escalated 1.
  assert.match(r.stdout, /^tickets=1 handin=1$/m);
  assert.match(r.stdout, /^first_round_pass_rate=0\.0% \(0\/1\)$/m);
  assert.match(r.stdout, /^two_round_escalation_rate=100\.0% \(1\/1\)$/m);
  assert.match(r.stdout, /^handin_tasks=01M9QPJQM1JGF05B7GGF2VV2Q3$/m);
});

test('(5) negative control: hot=1 with a merge line makes hot_auto_merged=1', () => {
  const { baseEnv } = setup({ includeF: true });
  const r = runScript(['--since', 'all'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  // F joins: tickets 6; hot_auto_merged must catch the violation, not report 0.
  assert.match(r.stdout, /^hot_auto_merged=1$/m);
  assert.match(r.stdout, /^hot_auto_merged_tasks=01M9QPJQM1JGF05B7GGF2VV2Q4$/m);
  // The violation also moves the handin share: F handed in without a main line.
  assert.match(r.stdout, /^handin_without_main_line_share=83\.3% \(5\/6\)$/m);
});

test('(6) envelope complete:false -> exit 3; unknown argument -> exit 2', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({ envelope: { complete: false }, tasks: [] }));
  const bin = fakeFleet(dir, p);
  const r = runScript(['--since', 'all'], { ...env, FLEET_BIN: bin });
  assert.strictEqual(r.status, 3, r.stdout + r.stderr);
  const { baseEnv } = setup();
  const bad = runScript(['--since', 'yesterday'], baseEnv);
  assert.strictEqual(bad.status, 2, bad.stdout + bad.stderr);
});

test('(7) untimed comment: excluded from --since today (no_timestamp=1), counted by --since all', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({
    envelope: { complete: true },
    tasks: [
      {
        task_id: TASK_A,
        state: 'done',
        comments: [
          comment(intakeLine({ step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', next: 'gate' }), ms(`${TODAY}T08:00:00Z`)),
          // No timestamp at all: a bounded window must not count it.
          comment(intakeLine({ step: 'handin', next: 'done' })),
        ],
      },
    ],
  }));
  const bin = fakeFleet(dir, p);
  const baseEnv = { ...env, FLEET_BIN: bin };
  const today = runScript(['--since', 'today'], baseEnv);
  assert.strictEqual(today.status, 0, today.stderr);
  // Only the review line is in window: handin=0, no_timestamp=1.
  assert.match(today.stdout, /^tickets=1 handin=0$/m);
  assert.match(today.stdout, /^no_timestamp=1$/m);
  assert.match(today.stdout, /^handin_tasks=-$/m);
  const all = runScript(['--since', 'all'], baseEnv);
  assert.strictEqual(all.status, 0, all.stderr);
  // --since all re-includes the untimed handin line; no_timestamp still reports
  // that one untimed line was seen (it is informational under an unbounded window).
  assert.match(all.stdout, /^tickets=1 handin=1$/m);
  assert.match(all.stdout, /^handin_tasks=01M9QPJQM1JGF05B7GGF2VV2PF$/m);
  assert.match(all.stdout, /^no_timestamp=1$/m);
});