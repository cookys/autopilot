'use strict';

// list-standin-reviews.test.js — fixtures under a temp state dir and temp review roots. Nothing
// here reads the live state dir, a credential file or a Claude config directory: every case pins
// AUTOPILOT_STATE_DIR to its own mkdtempSync directory.
//
// Cases:
//   1  a review row inside the window is listed, one outside it is not
//   2  a non-GLM row is never listed
//   3  --root reads a review.json seat result and a receipt-*.json finalize receipt
//   4  a record with no timestamp stays out of every window and is counted
//   5  the merge column answers yes/no/unknown from a real git repo (and unknown with no ref)
//   6  whole-token model matching: `glm` hits GLM-5.3-Flash, not `glmish`
//   7  --help and a bad flag
//   8  an unreadable state dir is a warning, not a failure
//   9  an unparseable --since/--until exits 2 and prints no TSV
//  10  parseArgs reports errors on its result, never on process.exitCode

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');

const SCRIPT = path.join(__dirname, 'list-standin-reviews.js');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

// One dispatch-usage row of the shape scripts/lib/dispatch-usage.js writes (schema dispatch_usage/1).
function row(over) {
  return {
    schema: 'dispatch_usage/1',
    run_id: 'r1',
    started_at: 1798416000, // 2026-12-28T00:00:00Z
    ended_at: 1798416300,
    seat: 'fleet/seat-a',
    role: 'reviewer',
    runner: 'glm',
    model: 'GLM-5.3-Flash',
    account: 'glm',
    served_by: { runner: 'glm', model: 'GLM-5.3-Flash', account: 'glm' },
    status: 'reviewed',
    fleet_task: '01MAY3MJADXHZ6N29VPTRXKJWV',
    requester: { member: 'fleet/seat-a', session_id: null, lane: null },
    upstream: { task_id: '01MAY3MJADXHZ6N29VPTRXKJWV', message_id: null },
    usage: { input_tokens: null, output_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, reasoning_tokens: null },
    usage_source: 'none',
    ...over,
  };
}

function ledger(stateDir, rows) {
  write(path.join(stateDir, 'dispatch-usage-202612.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

function runCli(args, env) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env, HOME: tmp('llsr-home') },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// The parsed TSV body (header dropped), one array per line.
function body(stdout) {
  return stdout.trim().split('\n').slice(1).map((line) => line.split('\t'));
}

test('a review row inside the window is listed and one outside it is not', () => {
  const state = tmp('llsr-state');
  ledger(state, [
    row({ run_id: 'in', started_at: 1798450000 }),
    row({ run_id: 'before', started_at: 1798000000 }),
    row({ run_id: 'after', started_at: 1800000000 }),
  ]);
  const r = runCli(['--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][0], 'fleet/seat-a');
  assert.strictEqual(rows[0][1], '01MAY3MJADXHZ6N29VPTRXKJWV');
  assert.strictEqual(rows[0][3], 'zhipu'); // familyOfEngine('GLM-5.3-Flash')
  assert.strictEqual(rows[0][4], 'glm'); // served_by.runner
  assert.ok(rows[0][7].endsWith('dispatch-usage-202612.jsonl'));
});

test('a non-GLM review row is never listed', () => {
  const state = tmp('llsr-state');
  ledger(state, [
    row({ run_id: 'glm', model: 'GLM-5.3-Flash' }),
    row({ run_id: 'claude', model: 'claude-opus-5-6' }),
    row({ run_id: 'gpt', model: 'gpt-6.1-terra' }),
  ]);
  const r = runCli(['--since', '2026-01-01T00:00:00Z', '--until', '2027-01-01T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][3], 'zhipu');
});

test('--root reads a review.json seat result and a receipt finalize receipt', () => {
  const root = tmp('llsr-root');
  write(path.join(root, 'review.json'), {
    status: 'reviewed',
    runner: 'glm',
    model: 'GLM-5.3-Flash',
    verdict: 'SHIP-AS-IS',
    head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    written_at: '2026-12-28T12:00:00Z',
    task_id: '01MAY3MJADXHZ6N29VPTRXKJWV',
  });
  write(path.join(root, 'review-land', 'receipt-land.json'), {
    kind: 'review',
    phase: 'land',
    written_at: '2026-12-28T13:00:00Z',
    verdict: 'FIX-THEN-SHIP',
    chain: [{
      generation: 1,
      head: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      seats: [
        { id: 'glm-seat', status: 'reviewed', engine: 'GLM-5.3-Flash', family: 'zhipu' },
        { id: 'claude-seat', status: 'reviewed', engine: 'claude-opus-5-6', family: 'anthropic' },
      ],
    }],
  });
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 2);
  const byPath = new Map(rows.map((x) => [path.basename(x[7]), x]));
  const seatResult = byPath.get('review.json');
  assert.strictEqual(seatResult[2], 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.strictEqual(seatResult[5], 'SHIP-AS-IS');
  assert.strictEqual(seatResult[3], 'zhipu');
  const receipt = byPath.get('receipt-land.json');
  assert.strictEqual(receipt[0], 'glm-seat'); // only the GLM seat of the two
  assert.strictEqual(receipt[2], 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
});

test('a record with no timestamp stays out of every window and is counted', () => {
  const root = tmp('llsr-root');
  write(path.join(root, 'review.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash', verdict: 'SHIP-AS-IS',
  });
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(body(r.stdout).length, 0);
  assert.match(r.stderr, /1 matching record\(s\) had no timestamp/);
  // With no window at all it is still out: there is no time to place it in.
  const noWindow = runCli(['--root', root], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(noWindow.status, 0, noWindow.stderr);
  assert.strictEqual(body(noWindow.stdout).length, 0);
});

test('the merge column answers yes, no and unknown from a real git repo', () => {
  const repo = tmp('llsr-repo');
  const git = (args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git(['init', '-q', '-b', 'develop']);
  git(['config', 'user.email', 't@example.invalid']);
  git(['config', 'user.name', 't']);
  write(path.join(repo, 'a.txt'), 'a\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'c1']);
  const merged = git(['rev-parse', 'HEAD']).stdout.trim();
  git(['checkout', '-qb', 'feature']);
  write(path.join(repo, 'b.txt'), 'b\n');
  git(['add', '-A']);
  git(['commit', '-qm', 'c2']);
  const unmerged = git(['rev-parse', 'HEAD']).stdout.trim();
  git(['checkout', '-q', 'develop']);
  git(['update-ref', 'refs/remotes/origin/develop', merged]);

  const root = tmp('llsr-root');
  write(path.join(root, 'review.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash',
    written_at: '2026-12-28T12:00:00Z',
  });
  write(path.join(root, 'seat-glm.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash', verdict: 'FIX-THEN-SHIP',
    head_sha: unmerged, written_at: '2026-12-28T12:30:00Z',
  });
  write(path.join(root, 'seat-other.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash', verdict: 'SHIP-AS-IS',
    head_sha: merged, written_at: '2026-12-28T12:45:00Z',
  });

  const byHead = (rows, head) => rows.find((x) => x[2] === head);
  const yes = runCli(['--root', root, '--repo', repo, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(yes.status, 0, yes.stderr);
  const rows = body(yes.stdout);
  assert.strictEqual(byHead(rows, merged)[6], 'yes');
  assert.strictEqual(byHead(rows, unmerged)[6], 'no');
  assert.strictEqual(rows.find((x) => x[2] === 'unknown')[6], 'unknown'); // no head -> unknown

  // A ref the repo does not have is unknown, never "no".
  const noRef = runCli(['--root', root, '--repo', repo, '--ref', 'origin/nope', '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(noRef.status, 0, noRef.stderr);
  for (const x of body(noRef.stdout)) assert.strictEqual(x[6], 'unknown');
});

test('whole-token model matching: glm hits GLM-5.3-Flash but not glmish', () => {
  const { modelMatcher } = require('./list-standin-reviews.js');
  const glm = modelMatcher('glm');
  assert.ok(glm('GLM-5.3-Flash'));
  assert.ok(glm('glm-4.6'));
  assert.ok(!glm('glmish'));
  assert.ok(!glm('notglm'));
  assert.ok(!glm(''));
  const exact = modelMatcher('GLM-5.3-Flash');
  assert.ok(exact('GLM-5.3-Flash'));
  assert.ok(!exact('glm-4.6'));
  assert.strictEqual(modelMatcher('')('anything'), false);
});

test('--help prints usage and an unknown flag exits 2', () => {
  const h = runCli(['--help'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(h.status, 0);
  assert.match(h.stdout, /Usage: node scripts\/list-standin-reviews\.js/);
  assert.match(h.stdout, /GLM-5\.3-Flash/);
  const bad = runCli(['--nope', 'x'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /unknown flag --nope/);
});

test('an unreadable state dir is a warning, not a failure', () => {
  const r = runCli(['--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: path.join(tmp('llsr-state'), 'does-not-exist') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(body(r.stdout).length, 0);
  assert.match(r.stderr, /no ledger rows/);
});

test('a torn ledger line is skipped, and its count is reported', () => {
  const state = tmp('llsr-state');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'dispatch-usage-202612.jsonl'),
    `${JSON.stringify(row({ run_id: 'ok' }))}\n{"torn":\nnot json at all\n`);
  const r = runCli(['--since', '2026-01-01T00:00:00Z', '--until', '2027-01-01T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(body(r.stdout).length, 1);
  assert.match(r.stderr, /2 line\(s\) skipped/);
});

test('an unparseable --since or --until exits 2 and prints no TSV', () => {
  const state = tmp('llsr-state');
  ledger(state, [row({ run_id: 'in' })]);
  const badSince = runCli(['--since', 'not-a-date', '--until', '2027-01-01T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(badSince.status, 2, badSince.stderr);
  assert.strictEqual(badSince.stdout, '', 'an unparseable --since must print no TSV at all');
  assert.match(badSince.stderr, /--since is not an ISO timestamp/);
  const badUntil = runCli(['--since', '2026-01-01T00:00:00Z', '--until', 'garbage'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(badUntil.status, 2, badUntil.stderr);
  assert.strictEqual(badUntil.stdout, '', 'an unparseable --until must print no TSV at all');
  assert.match(badUntil.stderr, /--until is not an ISO timestamp/);
});

test('parseArgs carries the error code on its result, never on process.exitCode', () => {
  const { parseArgs, run } = require('./list-standin-reviews.js');
  const savedExitCode = process.exitCode;
  const savedStdoutWrite = process.stdout.write;
  let captured = '';
  try {
    // The in-process run() writes TSV to stdout; capture it so the test runner's own stdout
    // stream stays clean. The test body is synchronous, so nothing else writes while stubbed.
    process.stdout.write = (chunk) => { captured += chunk; return true; };
    const bad = parseArgs(['--nope', 'x']);
    assert.strictEqual(process.exitCode, savedExitCode, 'parseArgs must not set process.exitCode');
    assert.strictEqual(bad.error, 2, 'the error code rides on the returned object');
    // A run() later in the same process must not be poisoned by the earlier bad parse.
    const state = tmp('llsr-state');
    ledger(state, [row({ run_id: 'in' })]);
    const ok = run(['--since', '2026-01-01T00:00:00Z', '--until', '2027-01-01T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
    assert.strictEqual(ok, 0, 'a valid run() after a bad parse still succeeds');
    assert.ok(captured.includes('fleet/seat-a'), 'the later run() still lists the row');
    captured = '';
    assert.strictEqual(run(['--nope', 'x'], { AUTOPILOT_STATE_DIR: state }), 2);
    assert.strictEqual(process.exitCode, savedExitCode, 'run() never sets process.exitCode either');
  } finally {
    process.stdout.write = savedStdoutWrite;
    process.exitCode = savedExitCode;
  }
});