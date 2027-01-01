'use strict';
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so the fixture env cannot touch the launching repo
// node --test scripts/intake-stats.test.js
// intake-stats.js: nine cases over one fake fleet (no real fleet is contacted).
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
//   (6) envelope complete:false, absent, or complete:"true" -> exit 3; unknown
//       argument -> exit 2 (an absent envelope must be refused, not trusted).
//   (7) a comment without a parsable timestamp is excluded from --since today and
//       reported in no_timestamp; --since all counts it.
//   (8) one comment carrying several [intake] lines: each line parses only up to
//       its own newline, so a later line cannot overwrite an earlier line's fields.
//   (9) a ticket whose ONLY [intake] lines are untimed is not counted under a
//       bounded --since (its lines are excluded), but still reported in
//       no_timestamp.
// Fixture identity stays on the git command line only; no git is used at all here
// (the script reads fleet only). Sandbox HOME points at the temp dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'intake-stats.js');
const TASK_A = '01M9QPJQM1JGF05B7GGF2VV2PF'; // passed first round, handed in
const TASK_B = '01M9QPJQM1JGF05B7GGF2VV2Q0'; // escalated after two rounds
const TASK_C = '01M9QPJQM1JGF05B7GGF2VV2Q1'; // handed in, one line names the main line
const TASK_D = '01M9QPJQM1JGF05B7GGF2VV2Q2'; // yesterday, passed first round (outside today)
const TASK_E = '01M9QPJQM1JGF05B7GGF2VV2Q3'; // 2026-12-11 ticket (outside today and 12-12)
const TASK_F = '01M9QPJQM1JGF05B7GGF2VV2Q4'; // negative control: hot=1 with a merge line
const TASK_G = '01M9QPJQM1JGF05B7GGF2VV2Q5'; // only untimed lines: excluded from a bounded window
const TODAY = new Date().toISOString().slice(0, 10);

function tempDir() {
  return mkTestTmp('intake-stats-test-');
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
  fs.writeFileSync(p, JSON.stringify({ complete: true, tasks }, null, 2));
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

test('(6) envelope incomplete or absent -> exit 3; unknown argument -> exit 2', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({ complete: false, tasks: [] }));
  const bin = fakeFleet(dir, p);
  const r = runScript(['--since', 'all'], { ...env, FLEET_BIN: bin });
  assert.strictEqual(r.status, 3, r.stdout + r.stderr);
  // Negative control for the fail-open guard: an ABSENT envelope carries no
  // complete flag at all. `doc.envelope && doc.envelope.complete !== true` is
  // false there, so the ticket list was reported as complete and the script
  // exited 0 with counts derived from a list whose completeness was never stated.
  const pNo = path.join(dir, 'tasks-no-envelope.json');
  fs.writeFileSync(pNo, JSON.stringify({ tasks: [] }));
  const binNo = fakeFleet(dir, pNo);
  const absent = runScript(['--since', 'all'], { ...env, FLEET_BIN: binNo });
  assert.strictEqual(absent.status, 3, absent.stdout + absent.stderr);
  // An envelope that states completeness the wrong way round is refused too.
  const pStr = path.join(dir, 'tasks-envelope-string.json');
  fs.writeFileSync(pStr, JSON.stringify({ complete: 'true', tasks: [] }));
  const binStr = fakeFleet(dir, pStr);
  const strEnv = runScript(['--since', 'all'], { ...env, FLEET_BIN: binStr });
  assert.strictEqual(strEnv.status, 3, strEnv.stdout + strEnv.stderr);
  const { baseEnv } = setup();
  const bad = runScript(['--since', 'yesterday'], baseEnv);
  assert.strictEqual(bad.status, 2, bad.stdout + bad.stderr);
});

test('(7) untimed comment: excluded from --since today (no_timestamp=1), counted by --since all', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({
    complete: true,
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

test('(9) ticket whose only [intake] lines are untimed: not counted under a bounded --since', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  // Negative control for the record guard. TASK_G carries two [intake] lines and
  // NEITHER has a timestamp, so under `--since today` every one of its lines is
  // excluded. Counting that ticket anyway (`lines.length > 0 || noTimestamp > 0`)
  // put it in `tickets` for a window it contributed nothing to, inflating the
  // denominator of every rate. The lines are still reported in no_timestamp.
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({
    complete: true,
    tasks: [
      {
        task_id: TASK_G,
        state: 'done',
        comments: [
          comment(intakeLine({ task: TASK_G, step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', next: 'gate' })),
          comment(intakeLine({ task: TASK_G, step: 'handin', next: 'done' })),
        ],
      },
      {
        task_id: TASK_A,
        state: 'done',
        comments: [
          comment(intakeLine({ step: 'review', review: '/tmp/r1.json:needs_fix', next: 'impl2' }), ms(`${TODAY}T08:00:00Z`)),
        ],
      },
    ],
  }));
  const bin = fakeFleet(dir, p);
  const baseEnv = { ...env, FLEET_BIN: bin };
  const today = runScript(['--since', 'today'], baseEnv);
  assert.strictEqual(today.status, 0, today.stderr);
  // Only TASK_A is in the window: G is excluded entirely, yet its 2 untimed lines
  // are still reported.
  assert.match(today.stdout, /^tickets=1 handin=0$/m);
  assert.match(today.stdout, /^first_round_pass_rate=0\.0% \(0\/1\)$/m);
  assert.match(today.stdout, /^no_timestamp=2$/m);
  assert.match(today.stdout, /^handin_tasks=-$/m);
  // --since all has no window to exclude from, so G counts and hands in.
  const all = runScript(['--since', 'all'], baseEnv);
  assert.strictEqual(all.status, 0, all.stderr);
  assert.match(all.stdout, /^tickets=2 handin=1$/m);
  assert.match(all.stdout, /^handin_tasks=01M9QPJQM1JGF05B7GGF2VV2Q5$/m);
});

test('(8) one comment with several [intake] lines: each line parses only its own line', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  // Negative control for the per-line slice. One comment carries two [intake] lines
  // for the SAME ticket: line 1 is a hot=1 review, line 2 is a hot=0 merge line.
  // Parsing to the end of the comment would let line 2's hot=0 overwrite line 1's
  // hot=1 and hide the violation (hot_auto_merged would read 0).
  const multi = [
    `[intake] ${intakeLine({ task: TASK_A, step: 'review', review: '/tmp/r1.json:SHIP-AS-IS', hot: '1', next: 'gate' })}`,
    `[intake] ${intakeLine({ task: TASK_A, step: 'merge', hot: '1', next: 'live' })}`,
    '',
    `not an intake line, but it mentions hot=0 step=review task=${TASK_A} and must not leak in`,
  ].join('\n');
  const at = ms(`${TODAY}T08:00:00Z`);
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({
    complete: true,
    tasks: [{ task_id: TASK_A, state: 'done', comments: [{ text: multi, at }] }],
  }));
  const bin = fakeFleet(dir, p);
  const r = runScript(['--since', 'all', '--json'], { ...env, FLEET_BIN: bin });
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  // Two lines counted from one comment: review 1 + merge 1 -> the hot violation is
  // caught, and the trailing prose contributed no field to either line.
  assert.strictEqual(doc.tickets, 1);
  assert.strictEqual(doc.tickets_with_review, 1, 'the trailing prose must not add a review line');
  assert.strictEqual(doc.first_round_pass, 1, 'line 1 keeps review=...:SHIP-AS-IS');
  assert.strictEqual(doc.hot_auto_merged, 1, 'hot=1 from line 1 must survive line 2');
  assert.deepStrictEqual(doc.hot_auto_merged_tasks, [TASK_A]);
});
test('(10) real `fleet tasks --json --envelope` shape: complete is top-level, not nested', () => {
  const dir = tempDir();
  const env = testEnv(dir);
  const p = path.join(dir, 'tasks-real-shape.json');
  fs.writeFileSync(p, JSON.stringify({ schema_version: 1, complete: true, truncated: false, source: 'hub', tasks: [] }));
  const bin = fakeFleet(dir, p);
  const r = runScript(['--since', 'all'], { ...env, FLEET_BIN: bin });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
});
