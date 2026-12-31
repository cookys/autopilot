'use strict';

// list-standin-reviews.test.js — fixtures under a temp state dir and temp review roots. Nothing
// here reads the live state dir, a credential file or a Claude config directory: every case pins
// AUTOPILOT_STATE_DIR to its own mkdtempSync directory.
//
// Cases:
//   1  a review row inside the window is listed, one outside it is not
//   2  a non-GLM row is never listed
//   3  --root reads a review.json seat result and a receipt-*.json finalize receipt
//   4  a receipt seat's verdict: the seat's own, the generation's, the generation's status, and
//      the receipt's own for the last generation only
//   5  a record with no timestamp stays out of every window and is counted
//   6  the merge column answers yes/no/unknown from a real git repo (and unknown with no ref)
//   7  whole-value model matching: the recorded engine must equal --model (case-insensitively);
//      a longer name (GLM-5.3-Flash-v2) is a different engine and never matches
//   8  --help and a bad flag
//   9  an unreadable state dir is a warning, not a failure
//  10  a ledger file that cannot be read: warned by path and errno, the rest still lists
//  11  a --root that is not a directory: warned by path and errno, exit 0 with no rows
//  12  an unreadable subdirectory under --root is warned about and the walk carries on
//  13  an entry that cannot be lstat'd mid-walk is warned about and the walk carries on
//  14  a torn ledger line is skipped, and its count is reported
//  15  an unparseable --since/--until exits 2 and prints no TSV
//  16  parseArgs reports errors on its result, never on process.exitCode
//  17  a direct-call result file (out-xxx/glm.json) is recognized by content and listed
//  18  a direct-call result served by a -NVFP4 engine is the real engine and is not listed
//  19  a direct-call result with no time of its own is windowed by file mtime
//  20  a review present in both the ledger and a result file is listed once
//  21  an oversized and an unparseable result file are skipped without failing the run
//  22  a named file (review.json / receipt-*) holding a direct result that names no time is
//      judged by content and windowed by the file mtime
//  23  an engine that only extends the model name is a different engine: never listed for the
//      shorter model, on the content and the named paths alike
//  24  a named file over the size limit is skipped before it is read, like any unclaimed file

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'list-standin-reviews.js');

function tmp(prefix) {
  return mkTestTmp(`${prefix}-`);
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
  // The seat names no verdict and neither the seat nor its generation names a status, so the
  // receipt's own verdict (FIX-THEN-SHIP, above) is what this last generation's seat answers with.
  assert.strictEqual(receipt[5], 'FIX-THEN-SHIP');
});

test('a receipt seat verdict is the seat\'s, then the generation\'s, then its status, then the receipt\'s own', () => {
  const root = tmp('llsr-root');
  write(path.join(root, 'review-land', 'receipt-land.json'), {
    kind: 'review',
    phase: 'land',
    written_at: '2026-12-28T13:00:00Z',
    verdict: 'DOC-VERDICT',
    chain: [
      {
        generation: 1,
        head: 'c1',
        verdict: 'GEN1-VERDICT',
        status: 'GEN1-STATUS',
        seats: [
          { id: 'seat-own', engine: 'GLM-5.3-Flash', verdict: 'SEAT-VERDICT' },
          { id: 'gen-verdict', engine: 'GLM-5.3-Flash' },
        ],
      },
      {
        generation: 2,
        head: 'c2',
        status: 'GEN2-STATUS',
        seats: [{ id: 'gen-status', engine: 'GLM-5.3-Flash' }],
      },
      // Neither a verdict nor a status on a NON-last generation: unknown, because the receipt's
      // own verdict describes the final outcome and must not be read back onto an earlier round.
      {
        generation: 3,
        head: 'c3',
        seats: [{ id: 'nothing-early', engine: 'GLM-5.3-Flash' }],
      },
      {
        generation: 4,
        head: 'c4',
        seats: [{ id: 'last-fallback', engine: 'GLM-5.3-Flash' }],
      },
    ],
  });
  // A receipt that names no verdict anywhere: the last generation still answers unknown.
  write(path.join(root, 'review-land', 'receipt-empty.json'), {
    kind: 'review',
    phase: 'land',
    written_at: '2026-12-28T13:00:00Z',
    chain: [{ generation: 1, head: 'c1', seats: [{ id: 'bare-seat', engine: 'GLM-5.3-Flash' }] }],
  });
  const r = runCli(['--root', root], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const bySeat = new Map(body(r.stdout).map((x) => [x[0], x]));
  assert.strictEqual(bySeat.get('seat-own')[5], 'SEAT-VERDICT');
  assert.strictEqual(bySeat.get('gen-verdict')[5], 'GEN1-VERDICT');
  assert.strictEqual(bySeat.get('gen-status')[5], 'GEN2-STATUS');
  assert.strictEqual(bySeat.get('nothing-early')[5], 'unknown');
  assert.strictEqual(bySeat.get('last-fallback')[5], 'DOC-VERDICT');
  assert.strictEqual(bySeat.get('bare-seat')[5], 'unknown');
});

test('a record with no timestamp stays out of every window and is counted', () => {
  const root = tmp('llsr-root');
  // No verdict: a direct result requires one, so this file is a seat result judged by its own
  // (missing) timestamp, not a content-recognized direct result windowed by mtime.
  write(path.join(root, 'review.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash',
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

test('model matching is the whole value, case-insensitive: only the equal name hits', () => {
  const { modelMatcher } = require('./list-standin-reviews.js');
  const exact = modelMatcher('GLM-5.3-Flash');
  assert.ok(exact('GLM-5.3-Flash'));
  assert.ok(exact('glm-5.3-flash')); // the same name in another case
  assert.ok(!exact('GLM-5.3-Flash-v2')); // a longer name is a different engine, never a prefix hit
  assert.ok(!exact('glm-4.6'));
  assert.ok(!exact('glmish'));
  assert.ok(!exact('notglm'));
  assert.ok(!exact(''));
  assert.ok(!exact(null));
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

// A read error is reported by path and errno and then stepped over: a listing that quietly dropped
// a file would read as "no reviews there", which is a different answer.
const NOT_ROOT = { skip: typeof process.getuid === 'function' && process.getuid() === 0 };

test('a ledger file that cannot be read is named on stderr and the other files still list', NOT_ROOT, () => {
  const state = tmp('llsr-state');
  const bad = path.join(state, 'dispatch-usage-202611.jsonl');
  ledger(state, [row({ run_id: 'ok' })]); // the readable 202612 file
  fs.writeFileSync(bad, `${JSON.stringify(row({ run_id: 'lost' }))}\n`);
  fs.chmodSync(bad, 0o000);
  try {
    const r = runCli(['--since', '2026-01-01T00:00:00Z', '--until', '2027-01-01T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, new RegExp('dispatch-usage-202611\\.jsonl'));
    assert.match(r.stderr, /EACCES/);
    // The readable file in the same directory is still read, so the lost file is one gap, not zero rows.
    assert.strictEqual(body(r.stdout).length, 1);
    assert.ok(body(r.stdout)[0][7].endsWith('dispatch-usage-202612.jsonl'));
  } finally {
    fs.chmodSync(bad, 0o644);
  }
});

test('a --root that is not a directory is named on stderr and lists nothing', () => {
  const root = tmp('llsr-root');
  const file = path.join(root, 'not-a-dir.txt');
  write(file, 'x\n');
  const r = runCli(['--root', file], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(body(r.stdout).length, 0);
  assert.match(r.stderr, new RegExp('not-a-dir\\.txt'));
  assert.match(r.stderr, /ENOTDIR/);
});

test('an unreadable subdirectory and an unstatable entry are named and the walk carries on', NOT_ROOT, () => {
  const root = tmp('llsr-root');
  write(path.join(root, 'review.json'), {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash', verdict: 'SHIP-AS-IS',
    written_at: '2026-12-28T12:00:00Z', task_id: '01MAY3MJADXHZ6N29VPTRXKJWV',
  });
  // mode 000: readdir itself fails (EACCES). mode 0400: the names list, but looking one up fails.
  const noRead = path.join(root, 'no-read');
  const noStat = path.join(root, 'no-stat');
  write(path.join(noRead, 'review.json'), { status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash' });
  write(path.join(noStat, 'review.json'), { status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash' });
  fs.chmodSync(noRead, 0o000);
  fs.chmodSync(noStat, 0o400);
  try {
    const r = runCli(['--root', root], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stderr, new RegExp('no-read'));
    assert.match(r.stderr, /EACCES/);
    // The entry that could be listed but not stat'd is named by its own path, not just its directory.
    assert.match(r.stderr, new RegExp('no-stat'));
    // A record beside the two broken directories is still read.
    const rows = body(r.stdout);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0][5], 'SHIP-AS-IS');
  } finally {
    fs.chmodSync(noRead, 0o755);
    fs.chmodSync(noStat, 0o755);
  }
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

// A direct `dispatch-review.sh --runner local --model GLM-5.3-Flash` call never reaches the usage
// ledger and its result lands in a plain-named file (out-xxx/glm.json). Such a file names no
// time, no seat and no ticket, so the window comes from the file mtime and those columns stay
// blank; the engine is served_model (the transport's own name for who answered), else model.
function directResult(over) {
  return {
    runner: 'local',
    model: 'GLM-5.3-Flash',
    status: 'reviewed',
    verdict: 'SHIP-AS-IS',
    findings: 'none',
    served_model: 'GLM-5.3-Flash',
    ...over,
  };
}

function putMtime(file, iso) {
  const t = new Date(iso);
  fs.utimesSync(file, t, t);
}

test('a direct-call result file is recognized by content and listed', () => {
  const root = tmp('llsr-root');
  const file = path.join(root, 'out-abc123', 'glm.json');
  write(file, directResult({ head_sha: '0123456789abcdef0123456789abcdef01234567' }));
  putMtime(file, '2026-12-28T12:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0][0], '', 'no seat in the record: blank, not unknown');
  assert.strictEqual(rows[0][1], '', 'no ticket in the record: blank, not unknown');
  assert.strictEqual(rows[0][2], '0123456789abcdef0123456789abcdef01234567');
  assert.strictEqual(rows[0][3], 'zhipu');
  assert.strictEqual(rows[0][5], 'SHIP-AS-IS');
  assert.ok(rows[0][7].startsWith(`${file} `), 'the record path is listed');
  assert.match(rows[0][7], /time from mtime/, 'the row says its time comes from the file mtime');
});

test('a direct-call result served by a -NVFP4 engine is the real engine and is not listed', () => {
  const root = tmp('llsr-root');
  const file = path.join(root, 'out-nvfp4', 'glm.json');
  write(file, directResult({ served_model: 'GLM-5.3-Flash-NVFP4' }));
  putMtime(file, '2026-12-28T12:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(body(r.stdout).length, 0, 'the -NVFP4 suffix names the real engine, not a stand-in');
});

test('a direct-call result with no time of its own is windowed by file mtime', () => {
  const root = tmp('llsr-root');
  const inWin = path.join(root, 'out-in', 'glm.json');
  write(inWin, directResult({ verdict: 'FIX-THEN-SHIP' }));
  putMtime(inWin, '2026-12-28T06:00:00Z');
  const outWin = path.join(root, 'out-out', 'glm.json');
  write(outWin, directResult({ verdict: 'FIX-THEN-SHIP' }));
  putMtime(outWin, '2026-12-20T06:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1, 'only the file whose mtime falls in the window is listed');
  assert.ok(rows[0][7].startsWith(inWin));
  assert.match(rows[0][7], /time from mtime/);
});

test('a review that is in both the ledger and a result file is listed once', () => {
  const state = tmp('llsr-state');
  ledger(state, [row({ run_id: 'run-dup' })]); // started_at 2026-12-28T00:00:00Z, in the window
  const root = tmp('llsr-root');
  const file = path.join(root, 'out-dup', 'glm.json');
  write(file, directResult({ run_id: 'run-dup' }));
  putMtime(file, '2026-12-28T12:00:00Z');
  // The result file alone is a record this listing must see ...
  const alone = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(alone.status, 0, alone.stderr);
  const aloneRows = body(alone.stdout);
  assert.strictEqual(aloneRows.length, 1, 'the result file on its own is listed');
  assert.ok(aloneRows[0][7].startsWith(file));
  // ... and with the ledger row of the same run in scope, the review is listed once, from the ledger.
  const both = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: state });
  assert.strictEqual(both.status, 0, both.stderr);
  const rows = body(both.stdout);
  assert.strictEqual(rows.length, 1, 'the same review is not listed twice');
  assert.ok(rows[0][7].endsWith('dispatch-usage-202612.jsonl'), 'the ledger row is the one kept');
});

test('an oversized and an unparseable result file are skipped without failing the run', () => {
  const { MAX_CONTENT_RECORD_BYTES } = require('./list-standin-reviews.js');
  const root = tmp('llsr-root');
  const t = '2026-12-28T12:00:00Z';
  const big = path.join(root, 'out-big', 'glm.json');
  write(big, `{"model": "GLM-5.3-Flash", "verdict": "SHIP-AS-IS", "padding": "${'x'.repeat(MAX_CONTENT_RECORD_BYTES)}"}`);
  putMtime(big, t);
  const bad = path.join(root, 'out-bad', 'glm.json');
  write(bad, '{not json');
  putMtime(bad, t);
  const noVerdict = path.join(root, 'out-nov', 'glm.json');
  write(noVerdict, directResult({ verdict: null }));
  putMtime(noVerdict, t);
  const noModel = path.join(root, 'out-nom', 'glm.json');
  write(noModel, { runner: 'local', status: 'reviewed', verdict: 'SHIP-AS-IS', served_model: null });
  putMtime(noModel, t);
  const ok = path.join(root, 'out-ok', 'glm.json');
  write(ok, directResult({ verdict: 'FIX-THEN-SHIP' }));
  putMtime(ok, t);
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1, 'only the small, parseable, complete result is listed');
  assert.ok(rows[0][7].startsWith(ok));
  assert.match(r.stderr, /larger than/, 'the oversized file is named on stderr, not fatal');
});

test('a named file holding a direct result that names no time is judged by content and windowed by mtime', () => {
  const root = tmp('llsr-root');
  const named = path.join(root, 'review.json');
  write(named, directResult({ head_sha: '0123456789abcdef0123456789abcdef01234567' }));
  putMtime(named, '2026-12-28T12:00:00Z');
  const stale = path.join(root, 'stale', 'receipt-stale.json');
  write(stale, directResult({}));
  putMtime(stale, '2026-12-20T12:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1, 'only the named file whose mtime is inside the window is listed');
  assert.ok(rows[0][7].startsWith(`${named} `), 'the named file is the one listed');
  assert.match(rows[0][7], /time from mtime/, 'the row says its time comes from the file mtime');
  assert.strictEqual(rows[0][2], '0123456789abcdef0123456789abcdef01234567');
  assert.strictEqual(rows[0][5], 'SHIP-AS-IS');
  assert.strictEqual(rows[0][0], '', 'a direct result carries no seat: blank, not unknown');
});

test('an engine that only extends the model name is a different engine and is never listed for it', () => {
  const root = tmp('llsr-root');
  const v2 = path.join(root, 'out-v2', 'glm.json');
  write(v2, directResult({ served_model: 'GLM-5.3-Flash-v2' }));
  putMtime(v2, '2026-12-28T12:00:00Z');
  const namedV2 = path.join(root, 'named-v2', 'review.json');
  write(namedV2, {
    status: 'reviewed', runner: 'glm', model: 'GLM-5.3-Flash-v2', verdict: 'SHIP-AS-IS',
    written_at: '2026-12-28T12:00:00Z',
  });
  const exact = path.join(root, 'out-exact', 'glm.json');
  write(exact, directResult({}));
  putMtime(exact, '2026-12-28T12:00:00Z');
  const lower = path.join(root, 'out-case', 'glm.json');
  write(lower, directResult({ served_model: 'glm-5.3-flash' }));
  putMtime(lower, '2026-12-28T12:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 2, 'the two records naming the model itself (either case); the -v2 extensions stay out on both paths');
  const paths = rows.map((x) => x[7]);
  assert.ok(paths.some((p) => p.startsWith(exact)), 'the exact served_model is listed');
  assert.ok(paths.some((p) => p.startsWith(lower)), 'the same name in another case is listed');
  assert.ok(!paths.some((p) => p.startsWith(v2)), 'the -v2 direct result is not listed');
  assert.ok(!paths.some((p) => p.startsWith(namedV2)), 'the -v2 named seat result is not listed');
});

test('a named file over the size limit is skipped before it is read, like any unclaimed file', () => {
  const { MAX_CONTENT_RECORD_BYTES } = require('./list-standin-reviews.js');
  const root = tmp('llsr-root');
  const big = path.join(root, 'review.json'); // a named shape, over the limit, with a time in the window
  write(big, `{"model": "GLM-5.3-Flash", "verdict": "SHIP-AS-IS", "written_at": "2026-12-28T12:00:00Z", "padding": "${'x'.repeat(MAX_CONTENT_RECORD_BYTES)}"}`);
  const small = path.join(root, 'out-small', 'glm.json');
  write(small, directResult({}));
  putMtime(small, '2026-12-28T12:00:00Z');
  const r = runCli(['--root', root, '--since', '2026-12-28T00:00:00Z', '--until', '2026-12-29T00:00:00Z'], { AUTOPILOT_STATE_DIR: tmp('llsr-state') });
  assert.strictEqual(r.status, 0, r.stderr);
  const rows = body(r.stdout);
  assert.strictEqual(rows.length, 1, 'the oversized named file is neither read nor listed');
  assert.ok(rows[0][7].startsWith(small), 'the small file is still listed');
  assert.match(r.stderr, new RegExp('review\\.json'), 'the oversized file is named on stderr');
  assert.match(r.stderr, /larger than/, 'with the same size-limit warning, not fatal');
});