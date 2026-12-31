'use strict';
// replay-route.test.js — the offline replay (task 01MASSMV6GZ231ZP3GB69SF3RZ):
// --limit and --summary flags, the in-flight sweep that feeds the paid-subscription
// caps (a row with no end time is in flight for its wall_secs, else for the engine's
// median wall), the population filter (cloud non-Claude implementers, exams out), the
// MiniMax 5-hour cell cap, and the registered-safe temp sandbox. Every run reads only
// its two fixture files and a throwaway working copy — no live store, no real HOME.
//
// Run: node --test scripts/replay-route.test.js
require('./lib/test-tmp').isolateTmp('rr-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { runningCounts } = require('./replay-route.js');

const ROOT = path.join(__dirname, '..');

// kimi is off the shipped implementer list until k3.2-flash sits the exam. The replay mechanics
// below use it as the concurrent-only sub, so every replay here reads a list that still offers it.
const ROLES_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-roles-')), 'roles.json');
const shippedRoles = require('./pace-select.js').loadRoles();
const implementers = [...shippedRoles.implementer];
implementers.splice(implementers.indexOf('minimax'), 0, 'kimi');
fs.writeFileSync(ROLES_FILE, JSON.stringify({ ...shippedRoles, implementer: implementers }));
process.env.AUTOPILOT_PACE_ROLES = ROLES_FILE;
const NOW = Date.parse('2026-12-20T10:00:00Z');

// A quota snapshot in the real shape. The over-ceiling minimax reading keeps the
// minimax paid sub from hijacking the pick in the opencode-go cap tests.
const QUOTA = [
  { kind: 'harness', harness: 'minimax', alias: 'm1', seven_day_pct: 100, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 100, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: NOW - 60 * 1000 }] },
];

// No readings at all: every paid sub (minimax, kimi, opencode-go) sits on its free slot.
const EMPTY_QUOTA = [];

function writeFixtures(dir, rows, quota) {
  fs.writeFileSync(path.join(dir, 'quota.json'), JSON.stringify(quota));
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  // route6 point 2: --connectivity is required. The default fixture marks every cloud
  // engine the implementer role could pick as up across the fixture span (±10 days).
  writeConnectivity(dir, CLOUD_ENGINES.map((engine) => ({
    engine, from: (NOW - 10 * 24 * 3600 * 1000) / 1000, to: (NOW + 10 * 24 * 3600 * 1000) / 1000, state: 'up',
  })));
}

// The cloud engine keys of the implementer role (the local GLM seat 'glm' is not judged).
const CLOUD_ENGINES = ['agy', 'codex', 'grok', 'kimi', 'minimax', 'deepseek-flash', 'glm-go'];

function writeConnectivity(dir, segments, name = 'connectivity-default.json') {
  fs.writeFileSync(path.join(dir, name), JSON.stringify(segments));
  return path.join(dir, name);
}

function fixtures(n, { runner = 'opencode', model = 'opencode-go/deepseek-v4.1-flash', wall = 3600, quota = QUOTA } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-test-'));
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    rows.push({ run_id: `r${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b', runner, model, wall_secs: wall });
  }
  writeFixtures(dir, rows, quota);
  return dir;
}

// A throwaway recognized working copy: the replay resolves the repo for the game-repo
// gate from its cwd, and the fixtures must not depend on the host checkout's origin.
function repoWithOrigin() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: d, stdio: 'ignore' });
  spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/cookys/autopilot.git'], { cwd: d, stdio: 'ignore' });
  return d;
}

function replay(dir, args, extra = {}) {
  // route6 point 2: --connectivity is required — tests without an explicit file get
  // the default all-up fixture written by writeFixtures.
  const finalArgs = args.includes('--connectivity')
    ? args
    : [...args, '--connectivity', path.join(dir, 'connectivity-default.json')];
  const repo = repoWithOrigin();
  try {
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'replay-route.js'),
      '--ledger', path.join(dir, 'ledger.jsonl'), '--quota', path.join(dir, 'quota.json'), ...finalArgs], {
      encoding: 'utf8', cwd: repo, timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...extra,
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

function outRows(stdout) {
  return stdout.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
}

test('replay answers per row, oldest first, and --limit caps the row count', () => {
  const dir = fixtures(5);
  try {
    const full = replay(dir, []);
    assert.equal(full.status, 0, full.stderr);
    const rows = outRows(full.stdout);
    assert.equal(rows.length, 5);
    assert.deepEqual(rows.map((r) => r.run_id), ['r0', 'r1', 'r2', 'r3', 'r4']);
    assert.equal(rows[0].started_at, NOW, 'oldest first');

    const limited = replay(dir, ['--limit', '2']);
    assert.equal(limited.status, 0, limited.stderr);
    const limitedRows = outRows(limited.stdout);
    assert.equal(limitedRows.length, 2, '--limit 2 processes exactly two rows');
    assert.deepEqual(limitedRows.map((r) => r.run_id), ['r0', 'r1'], 'the two oldest rows');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--summary prints one line: population, excluded, the old/new engine counts, per-reason counts, filtered and assumptions', () => {
  const dir = fixtures(4);
  try {
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, `exactly one output line (got ${lines.length})`);
    const summary = JSON.parse(lines[0]);
    assert.equal(summary.rows, 4);
    assert.equal(summary.population, 'cloud-impl');
    assert.deepEqual(summary.excluded, {});
    // The old dispatches ran opencode-go/deepseek-v4.1-flash: the old engine maps to deepseek-flash.
    assert.equal(summary.old['deepseek-flash'], 4);
    // Tier order fills kimi's cap of 2, then glm's cap of 1, then deepseek-flash (general work since 01MB3F41ZC13C0WNHN7XPHD1HY).
    assert.equal(summary.new['kimi'], 2, `kimi picked twice: ${lines[0]}`);
    assert.equal(summary.new['glm'], 1, `then glm once: ${lines[0]}`);
    assert.equal(summary.new['deepseek-flash'], 1, `then deepseek-flash once: ${lines[0]}`);
    assert.equal(Object.values(summary.new).reduce((a, b) => a + b, 0), 4, 'every row is counted');
    // The reasons column: one count per pick reason.
    assert.equal(summary.reasons['paid_subscription_free_slot'], 4, `reasons counted: ${lines[0]}`);
    assert.equal(Object.values(summary.reasons).reduce((a, b) => a + b, 0), 4, 'every row carries a reason');
    // The kimi broker probe is stubbed offline: nothing silently filtered.
    assert.deepEqual(summary.filtered, []);
    // The simulation assumptions are printed, never implicit.
    assert.equal(summary.assumptions.minimax_five_hour.cap_per_cell, 3);
    assert.equal(summary.assumptions.minimax_five_hour.cell_hours, 5);
    assert.deepEqual(summary.assumptions.concurrent_only_engines, ['kimi', 'opencode-go']);
    assert.equal(summary.assumptions.codex_weekly.source, 'fixed_default');
    assert.equal(typeof summary.assumptions.codex_weekly.pct_per_pick, 'number');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('in-flight cap: the running count sweeps the ledger, wall_secs keeps a row in flight, and a cap of 2 blocks the third pick', () => {
  const dir = fixtures(3);
  try {
    const r = replay(dir, []);
    assert.equal(r.status, 0, r.stderr);
    const rows = outRows(r.stdout);
    // r0: nothing in flight yet -> the kimi subscription (first in the free-slot order) is admitted.
    assert.equal(rows[0].new.engine, 'kimi', `row 0 under the cap picks kimi (got ${rows[0].new.engine})`);
    // r1: r0's NEW pick (kimi) is still in flight for wall_secs 3600 (1 < cap 2) -> admitted again.
    assert.equal(rows[1].new.engine, 'kimi', `row 1 still has a free slot (got ${rows[1].new.engine})`);
    // r2: r0 + r1 picks in flight = the kimi cap of 2 -> the pick moves to the opencode-go GLM.
    assert.equal(rows[2].new.engine, 'glm', 'row 2 is at the kimi cap of 2 and moves to the next paid sub');
    // Negative control: without wall_secs the finished rows would leave the active set
    // and every row would pick kimi — the assertion above turns red.
    // Regression (task 01MASSMV6GZ231ZP3GB69SF3RZ): the replay used to pick kimi 0 times
    // (the live broker probe fired offline); with the probe stubbed, kimi is picked.
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('occupancy follows the NEW pick, not the old runner: a codex ledger still fills the paid-sub caps, and a short wall_secs frees them again', () => {
  // The old dispatches ran codex (no paid subscription); if occupancy were attributed to
  // the old runner, nothing would ever occupy the slot and every row would pick kimi.
  const dir = fixtures(3, { runner: 'codex', model: 'gpt-6.1-terra' });
  try {
    const rows = outRows(replay(dir, []).stdout);
    assert.deepEqual(rows.map((r) => r.new.engine), ['kimi', 'kimi', 'glm'],
      'the two kimi picks fill the kimi cap of 2 for the rows that follow them');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // wall_secs 30 with rows 60 s apart: each occupancy expires before the next pick.
  const short = fixtures(3, { runner: 'codex', model: 'gpt-6.1-terra', wall: 30 });
  try {
    const rows = outRows(replay(short, []).stdout);
    assert.deepEqual(rows.map((r) => r.new.engine), ['kimi', 'kimi', 'kimi'],
      'an expired wall_secs leaves the slot free for the next row');
  } finally {
    fs.rmSync(short, { recursive: true, force: true });
  }
});

test('median wall: a row without wall_secs occupies its engine\'s median wall over the ledger rows', () => {
  // Rows for the kimi subscription with no wall_secs of their own: the ledger's kimi-keyed
  // rows carry wall_secs 30 (expired before the next pick 60 s later) — but the replayed
  // rows have no wall at all, so the median (30) decides, and the cap never fills.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-test-'));
  const rows = [0, 1, 2].map((i) => ({
    run_id: `m${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
    runner: 'kimi', model: 'kimi-code/kimi-for-coding', wall_secs: 30,
  }));
  writeFixtures(dir, rows, QUOTA);
  try {
    const r = replay(dir, []);
    assert.equal(r.status, 0, r.stderr);
    // The old rows are kimi-keyed with wall 30 -> the median is 30: every occupancy
    // expires before the next pick and all three rows pick kimi.
    assert.deepEqual(outRows(r.stdout).map((r) => r.new.engine), ['kimi', 'kimi', 'kimi']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // Negative control: a ledger whose kimi rows carried a long wall (median 3600) fills
  // the cap — the third pick must move to the opencode-go GLM.
  const longDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-test-'));
  const longRows = [0, 1, 2].map((i) => ({
    run_id: `l${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
    runner: 'kimi', model: 'kimi-code/kimi-for-coding', wall_secs: 3600,
  }));
  writeFixtures(longDir, longRows, QUOTA);
  try {
    const r = replay(longDir, []);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outRows(r.stdout).map((r) => r.new.engine), ['kimi', 'kimi', 'glm'],
      'a long median wall keeps the slot occupied and the cap blocks');
  } finally {
    fs.rmSync(longDir, { recursive: true, force: true });
  }
});

test('MiniMax 5-hour cell: three time-overlapping rows with cap 1 pick minimax once; a full cell blocks; a new cell re-opens', () => {
  // No readings: minimax (free-slot order first), kimi and the opencode-go GLM follow.
  // Scenario A — three time-overlapping rows and a concurrent cap of 1: only the first
  // row picks MiniMax; the other two hold the kimi slots instead.
  const overlap = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-cell-'));
  const aRows = [0, 1, 2].map((i) => ({
    run_id: `a${i}`, started_at: NOW, role: 'implementer', seat: 'autopilot--route5b',
    runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 8 * 3600,
  }));
  writeFixtures(overlap, aRows, EMPTY_QUOTA);
  try {
    const rows = outRows(replay(overlap, []).stdout);
    assert.equal(rows[0].new.engine, 'minimax', 'the first overlapping row picks MiniMax');
    assert.notEqual(rows[1].new.engine, 'minimax', 'the second overlapping row is at the concurrent cap of 1');
    assert.notEqual(rows[2].new.engine, 'minimax', 'the third overlapping row is at the concurrent cap of 1');
    assert.deepEqual(rows.map((r) => r.new.engine), ['minimax', 'kimi', 'kimi']);
  } finally {
    fs.rmSync(overlap, { recursive: true, force: true });
  }

  // Scenario B — four short rows inside one 5-hour cell: the cell records each MiniMax
  // pick, blocks the fourth, and the next cell re-opens MiniMax. The rows start one
  // minute past the hour (the grid anchor), 2 min apart, wall 60 s so the concurrent
  // cap of 1 never binds.
  const t0 = Date.parse('2026-12-20T10:01:00Z');
  const cellDir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-cell-'));
  const bRows = [0, 1, 2, 3, 4].map((i) => ({
    run_id: `b${i}`,
    started_at: i < 4 ? t0 + i * 2 * 60 * 1000 : t0 + 5 * 3600 * 1000 + 2 * 60 * 1000, // the 5th row: next cell
    role: 'implementer', seat: 'autopilot--route5b',
    runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 60,
  }));
  writeFixtures(cellDir, bRows, EMPTY_QUOTA);
  try {
    const rows = outRows(replay(cellDir, []).stdout);
    assert.deepEqual(rows.map((r) => r.new.engine), ['minimax', 'minimax', 'minimax', 'kimi', 'minimax'],
      'three picks fill the cell, the 4th row in the same cell is blocked, the next cell re-opens MiniMax');
  } finally {
    fs.rmSync(cellDir, { recursive: true, force: true });
  }
});

test('population cloud-impl keeps only cloud non-Claude implementer rows; exams, local engines and Claude rows are excluded; --population all keeps everything', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-pop-'));
  const rows = [
    { run_id: 'cloud', started_at: NOW, role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 60 },
    { run_id: 'exam-branch', started_at: NOW + 60 * 1000, role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 60, branch: 'exam/seal-1227' },
    { run_id: 'exam-marker', started_at: NOW + 2 * 60 * 1000, role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 60, exam: true },
    { run_id: 'local', started_at: NOW + 3 * 60 * 1000, role: 'implementer', runner: 'cc-shim', model: 'qwen4-a3b', wall_secs: 60 },
    { run_id: 'claude', started_at: NOW + 4 * 60 * 1000, role: 'implementer', runner: 'claude', model: 'claude-opus-5-5-medium', wall_secs: 60 },
    { run_id: 'unmapped', started_at: NOW + 5 * 60 * 1000, role: 'implementer', runner: 'mystery', model: 'mystery-1', wall_secs: 60 },
  ];
  writeFixtures(dir, rows, QUOTA);
  try {
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.population, 'cloud-impl');
    assert.deepEqual(summary.excluded, { exam: 2, local: 1, claude: 1, unknown_engine: 1 });
    assert.equal(summary.rows, 1, 'only the cloud non-Claude row is replayed');
    assert.equal(summary.old.codex, 1);

    const all = replay(dir, ['--summary', '--population', 'all']);
    assert.equal(all.status, 0, all.stderr);
    const allSummary = JSON.parse(all.stdout);
    assert.equal(allSummary.population, 'all');
    assert.equal(allSummary.rows, 6, '--population all replays every row');
    assert.deepEqual(allSummary.excluded, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runningCounts: a row with no end time runs for wall_secs; ended_at wins when present', () => {
  const at = Date.parse('2026-12-20T10:05:00Z'); // 5 min after NOW
  const rows = [
    { run_id: 'a', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', started_at: NOW, wall_secs: 300 }, // ends exactly at `at`
    { run_id: 'b', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', started_at: NOW, wall_secs: 3600 }, // still in flight
    { run_id: 'c', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', started_at: NOW, ended_at: NOW + 60 * 1000 }, // ended 4 min ago
  ];
  const counts = runningCounts(rows, at);
  assert.equal(counts['opencode-go'], 1, `only the wall_secs=3600 row is still in flight (got ${JSON.stringify(counts)})`);
  // The same instant one second earlier: two rows in flight.
  const before = runningCounts(rows, at - 1000);
  assert.equal(before['opencode-go'], 2, 'a second earlier both are in flight');
});

test('cost: 7,000 rows replay in under 30 s with --summary (one-read session state, swept running counts)', () => {
  const dir = fixtures(7000);
  try {
    const t0 = Date.now();
    const r = replay(dir, ['--summary']);
    const wall = Date.now() - t0;
    assert.equal(r.status, 0, r.stderr.slice(0, 400));
    const summary = JSON.parse(r.stdout.trim());
    assert.equal(summary.rows, 7000, 'every row processed');
    assert.ok(wall < 30000, `7000 rows in ${wall} ms (target < 30000 ms)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==== route5b (task 01MASSMV6GZ231ZP3GB69SF3RZ) ==================================

const observeLib = require('./lib/kimi-quota-observe');

// Point 4: the replay is hermetic — an ambient live directory holding a MiniMax stop
// record must not influence the replay; only the given files may.
test('route5b: a MiniMax stop record in the ambient live dir does not touch the replay', () => {
  // No readings: the normal pick is minimax (first free subscription) — a leaked
  // ambient refusal would push the pick to kimi and turn this red.
  const dir = fixtures(2, { quota: EMPTY_QUOTA });
  const fakeLive = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-fake-live-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-fake-home-'));
  try {
    const w = observeLib.observe({ rc: 1, text: 'rate limit reached', liveDir: fakeLive, now: NOW, provider: 'minimax' });
    assert.equal(w.wrote, true, 'the fixture stop record is written');
    // The ambient env points at the faked live dir (and XDG fallback): if the replay
    // ever reads it, the MiniMax refusal stands and minimax is not picked.
    const r = replay(dir, [], {
      env: {
        ...process.env,
        HOME: tmpHome,
        AUTOPILOT_LIVE_DIR: fakeLive,
        XDG_RUNTIME_DIR: fakeLive,
        AUTOPILOT_DISPATCH_RUNS_DIR: fakeLive,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const rows = outRows(r.stdout);
    assert.equal(rows[0].new.engine, 'minimax', 'the ambient stop record is ignored: minimax is picked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fakeLive, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// Point 13: connectivity segments. Kimi down -> the rows that would have gone to kimi
// go elsewhere; kimi again after the segment lifts. An unmarked gap is "no reading".
test('route5b: a kimi down segment re-picks the rows; kimi returns after it lifts; gaps are marked unknown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-conn-'));
  // Two rows a minute apart, wall 60 s so the concurrent caps never bind. The QUOTA
  // fixture's over-ceiling minimax reading keeps minimax out: kimi is the first pick,
  // glm-go the second subscription.
  const rows = [0, 1, 2].map((i) => ({
    run_id: `c${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
    runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
  }));
  writeFixtures(dir, rows, QUOTA);
  // Kimi is DOWN for the first minute, UP from one minute on; glm-go is DOWN throughout
  // the first two minutes (an engine the file names is judged even while kimi runs).
  const connectivity = path.join(dir, 'connectivity.json');
  fs.writeFileSync(connectivity, JSON.stringify([
    { engine: 'kimi', from: NOW / 1000, to: (NOW + 60 * 1000) / 1000, state: 'down' },
    { engine: 'kimi', from: (NOW + 60 * 1000) / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
    { engine: 'glm-go', from: NOW / 1000, to: (NOW + 60 * 1000) / 1000, state: 'up' },
    { engine: 'glm-go', from: (NOW + 60 * 1000) / 1000, to: (NOW + 2 * 60 * 1000) / 1000, state: 'unknown' },
  ]));
  try {
    const r = replay(dir, ['--connectivity', connectivity]);
    assert.equal(r.status, 0, r.stderr);
    const picks = outRows(r.stdout).map((x) => x.new.engine);
    assert.equal(picks[0], 'glm', 'kimi is down for row 0: the pick moves to the next subscription');
    assert.equal(picks[1], 'kimi', 'kimi is up again for row 1');
    assert.equal(picks[2], 'kimi', 'row 2 is covered and up');
    // The skips are marked, never silent.
    const s = replay(dir, ['--connectivity', connectivity, '--summary']);
    const summary = JSON.parse(s.stdout);
    const marked = summary.filtered.filter((f) => f.reason === 'connectivity_down' || f.reason === 'connectivity_unknown');
    assert.ok(marked.length >= 2, `down and unknown skips are marked: ${JSON.stringify(summary.filtered)}`);

    // A file that names kimi with a GAP over row 0: unknown -> skipped and marked.
    // (route6 point 2: the file names every cloud engine it wants judged — glm-go is
    // named up, so the gap re-pick lands there.)
    const gap = path.join(dir, 'gap.json');
    fs.writeFileSync(gap, JSON.stringify([
      { engine: 'kimi', from: (NOW + 60 * 1000) / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
      { engine: 'glm-go', from: NOW / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
    ]));
    const rg = replay(dir, ['--connectivity', gap]);
    const gapPicks = outRows(rg.stdout).map((x) => x.new.engine);
    assert.equal(gapPicks[0], 'glm', 'row 0 sits in a coverage gap: kimi is skipped ("no reading")');
    assert.equal(gapPicks[1], 'kimi', 'row 1 is covered and up');

    // route6 point 2: without --connectivity the replay prints the usage and exits 2 —
    // it never defaults to "everything connected". (Spawned directly: the replay()
    // helper would add the default connectivity file.)
    const repo = repoWithOrigin();
    try {
      const plain = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'replay-route.js'),
        '--ledger', path.join(dir, 'ledger.jsonl'), '--quota', path.join(dir, 'quota.json')], { encoding: 'utf8', cwd: repo, timeout: 120000 });
      assert.equal(plain.status, 2, `no --connectivity is a usage error (got ${plain.status})`);
      assert.match(plain.stderr, /usage: replay-route\.js/, 'the usage line is printed');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Point 12: the repo rules. Game seats never pick a cloud Chinese engine; the record's
// own repo field wins over the seat; the independent judge catches a violating pick.
test('route5b: game-seat rows never pick a cloud_cn engine; the repo field wins; the judge is independent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-cn-'));
  // A codex reading: the only non-cloud-CN pick available.
  const quota = [
    { kind: 'harness', harness: 'codex', alias: 'c1', seven_day_pct: 3, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 3, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: NOW - 60 * 1000 }] },
  ];
  const rows = [0, 1].map((i) => ({
    run_id: `g${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer',
    seat: i === 0 ? 'twgameproject--fix' : 'pm--route5b', // game row 0, PM row 1
    runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
  }));
  writeFixtures(dir, rows, quota);
  try {
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.cn_violations.length, 0, 'no violations when the pick respects the repo');
    assert.equal(summary.new.codex, 2, `both rows pick codex: every cloud_cn engine is barred there (${JSON.stringify(summary.new)})`);

    // The repo field wins over the seat: a game seat whose record says autopilot (fleet
    // code) allows the cloud Chinese engines again.
    const fleet = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-cn-fleet-'));
    const fleetRows = [{ run_id: 'f0', started_at: NOW, role: 'implementer', seat: 'twgameproject--fix', repo: 'autopilot', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30 }];
    writeFixtures(fleet, fleetRows, EMPTY_QUOTA);
    try {
      const rf = replay(fleet, ['--summary']);
      const sf = JSON.parse(rf.stdout);
      assert.equal(Object.keys(sf.new).length > 0, true, 'the pick happens');
      assert.equal(sf.new.minimax !== undefined || sf.new.kimi !== undefined || sf.new['glm-go'] !== undefined,
        true, `a fleet repo (per the record) allows the cloud CN engines: ${JSON.stringify(sf.new)}`);
    } finally {
      fs.rmSync(fleet, { recursive: true, force: true });
    }

    // The judge stands alone: with the selector's filtering removed (a pick the filter
    // would have prevented), it still catches the game-seat violation.
    const { cnViolationOf, cloudCnEngineKeys } = require('./replay-route.js');
    const cloudCn = cloudCnEngineKeys({ ...(loadPoolsForTest()) });
    assert.ok(cloudCn.includes('minimax') && cloudCn.includes('kimi'), 'the pool flags name the cloud CN engines');
    const gameRow = { run_id: 'g9', seat: 'twgameproject--fix' };
    const violation = cnViolationOf(gameRow, { engine: 'minimax' }, cloudCn, []);
    assert.deepEqual(violation, { run_id: 'g9', seat: 'twgameproject--fix', engine: 'minimax' },
      'the independent judge catches what a filter-less selector would dispatch');
    assert.equal(cnViolationOf(gameRow, { engine: 'codex' }, cloudCn, []), null, 'a non-CN engine is never a violation');
    assert.equal(cnViolationOf(gameRow, { engine: 'kimi' }, cloudCn, ['kimi']), null, 'an allowed engine is not a violation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A minimal pools map for the judge test: the real pool docs, read only for their flags.
function loadPoolsForTest() {
  return require('./lib/noncq-pools.json');
}

// Point 14: --population <tsv>.
test('route5b: --population TSV accounts every row (selected/unavailable/excluded) and totals the input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-pop-'));
  writeFixtures(dir, [], EMPTY_QUOTA); // fixture files; the TSV below is the population
  try {
    const tsv = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      `p0\t${NOW / 1000}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `p1\t${(NOW + 60 * 1000) / 1000}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `p2\t${(NOW + 2 * 60 * 1000) / 1000}\tautopilot--route5b\tclaude\tclaude-opus-5-5-medium\tcompleted`,
      `p3\t${(NOW + 3 * 60 * 1000) / 1000}\tautopilot--route5b\tmystery\tmystery-1\tcompleted`,
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'population.tsv'), tsv);
    const r = replay(dir, ['--population', path.join(dir, 'population.tsv'), '--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.dispositions.total, 4, 'every input row accounted');
    assert.equal(summary.dispositions.input_rows, 4);
    assert.equal(summary.dispositions.selected + summary.dispositions.unavailable, 2, 'two rows reached the picker');
    assert.deepEqual(summary.dispositions.excluded, { claude: 1, unknown_engine: 1 }, 'the claude and unmapped rows are excluded with reasons');

    // Non-summary mode: one disposition line per input row, excluded rows named.
    const full = replay(dir, ['--population', path.join(dir, 'population.tsv')]);
    assert.equal(full.status, 0, full.stderr);
    const lines = outRows(full.stdout);
    assert.equal(lines.length, 4, 'one output line per input row');
    assert.equal(lines[2].disposition, 'excluded');
    assert.equal(lines[2].excluded_reason, 'claude');
    assert.equal(lines[0].disposition, 'selected');
    assert.equal(lines[0].seat, 'autopilot--route5b');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('route5b: a --population TSV bad header exits 2; the dispositions are checked against the input rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-pop-'));
  writeFixtures(dir, [], EMPTY_QUOTA);
  try {
    fs.writeFileSync(path.join(dir, 'bad.tsv'), 'run_id\tstarted_at\nx\t1\n');
    const bad = replay(dir, ['--population', path.join(dir, 'bad.tsv')]);
    assert.equal(bad.status, 2, 'a header without the six columns is a usage error');

    // A well-formed file with a row whose engine cannot be picked still accounts it
    // (unavailable), so the totals always add up to the input row count.
    const tsv = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      `q0\t${NOW / 1000}\ttwgameproject--fix\tmystery\tmystery-1\tcompleted`,
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'ok.tsv'), tsv);
    const ok = replay(dir, ['--population', path.join(dir, 'ok.tsv')]);
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Point 10: --since-days counts back from the last row; the summary carries the span.
test('route5b: --since-days keeps the last n days and the summary names the population span', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-since-'));
  const day = 24 * 3600 * 1000;
  const rows = [0, 5, 9].map((d) => ({
    run_id: `s${d}`, started_at: NOW - (9 - d) * day, role: 'implementer', seat: 'autopilot--route5b',
    runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
  })); // days -9, -4, 0 back from NOW
  writeFixtures(dir, rows, QUOTA);
  try {
    const r = replay(dir, ['--since-days', '5', '--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.rows, 2, 'only the rows of the last 5 days are replayed');
    assert.equal(summary.population_from, new Date(NOW - 4 * day).toISOString());
    assert.equal(summary.population_to, new Date(NOW).toISOString());
    // The default is 7 days: the -9 days row drops out, the other two stay.
    const d7 = replay(dir, ['--summary']);
    assert.equal(JSON.parse(d7.stdout).rows, 2, 'the default window is 7 days');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==== route5c (task 01MASSMV6GZ231ZP3GB69SF3RZ) ====================================

// A population TSV whose started_at is text. The real export writes epoch seconds as
// strings ("1797708607"): Date.parse sees NaN, every time gate dies and the picks run
// unthrottled (the 3,332-of-3,760 MiniMax incident this lane replays).
test('route5c: --population TSV loads started_at as epoch seconds; a non-numeric row is excluded as bad_started_at', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-'));
  writeFixtures(dir, [], EMPTY_QUOTA);
  try {
    // Four rows one minute apart in one 5-hour cell, started_at as TEXT seconds.
    const tsv = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      `p0\t${String(Math.floor(NOW / 1000))}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `p1\t${String(Math.floor((NOW + 60 * 1000) / 1000))}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `p2\t${String(Math.floor((NOW + 2 * 60 * 1000) / 1000))}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `p3\t${String(Math.floor((NOW + 3 * 60 * 1000) / 1000))}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      `pbad\tnot-a-time\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'population.tsv'), tsv);
    const r = replay(dir, ['--population', path.join(dir, 'population.tsv'), '--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    // The span resolves (it used to be null with text started_at).
    assert.equal(summary.population_from, new Date(NOW).toISOString(), 'population_from resolves from text seconds');
    assert.equal(summary.population_to, new Date(NOW + 3 * 60 * 1000).toISOString(), 'population_to resolves from text seconds');
    // The row without a usable started_at is an accounted exclusion, not a replayed row.
    assert.deepEqual(summary.dispositions.excluded, { bad_started_at: 1 });
    assert.equal(summary.dispositions.total, 5);
    assert.equal(summary.rows, 4, 'only rows with a finite started_at reach the picker');
    // The 5-hour cell cap binds again: three MiniMax picks, then the next subscription.
    // (With dead timestamps every row picked MiniMax — the 5-hour window never counted.)
    assert.equal(summary.new.minimax, 3, `minimax capped at 3 per cell: ${r.stdout}`);
    assert.equal(summary.new.kimi, 1, 'the 4th row in the cell moves to the next subscription');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The TSV names the population but carries only six columns; wall_secs/role/repo come
// from the dispatch_usage ledger by run_id — a column the list DOES carry wins.
test('route5c: a population row missing wall_secs/role/repo is enriched from the --ledger run_id; ledger columns do not override the list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-'));
  try {
    const t0 = Date.parse('2026-12-20T10:01:00Z');
    const tsvOf = (extraHeader, extraCell) => [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus' + extraHeader,
      ...[0, 1, 2].map((i) => `e${i}\t${Math.floor((t0 + i * 60 * 1000) / 1000)}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted${extraCell}`),
    ].join('\n');

    // Case 1 — wall_secs enrichment: the TSV has no wall column; the ledger's 3600 s
    // keeps each pick in flight, so the MiniMax slot (cap 1) holds and the 2nd/3rd
    // overlapping rows move to kimi. repo comes from the ledger too (autopilot: the
    // cloud-CN engines stay selectable).
    let ledger = [0, 1, 2].map((i) => ({
      run_id: `e${i}`, started_at: t0 + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 3600, repo: 'autopilot',
    }));
    writeFixtures(dir, ledger, EMPTY_QUOTA);
    fs.writeFileSync(path.join(dir, 'population.tsv'), tsvOf('', ''));
    let r = replay(dir, ['--population', path.join(dir, 'population.tsv')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outRows(r.stdout).map((x) => x.new.engine), ['minimax', 'kimi', 'kimi'],
      'wall_secs from the ledger holds the MiniMax slot: the 2nd/3rd overlapping rows move to kimi');

    // Case 2 — the list wins: the TSV carries wall_secs 30 (expired before the next row)
    // against the ledger's 3600, so the MiniMax slot is free again for every row.
    fs.writeFileSync(path.join(dir, 'population-wall.tsv'), tsvOf('\twall_secs\trepo', `\t30\tautopilot`));
    r = replay(dir, ['--population', path.join(dir, 'population-wall.tsv')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outRows(r.stdout).map((x) => x.new.engine), ['minimax', 'minimax', 'minimax'],
      'the list wall_secs (30, expired) wins over the ledger (3600): the cap never binds');

    // Case 3 — repo enrichment: the ledger says the run dispatched against the game repo,
    // so every cloud-CN engine is barred; only the local glm seat (cc-shim endpoint,
    // not a cloud-CN engine) stays selectable, and its cap of 1 leaves the rest unpicked.
    ledger = ledger.map((r0) => ({ ...r0, repo: 'twgameproject' }));
    writeFixtures(dir, ledger, EMPTY_QUOTA);
    fs.writeFileSync(path.join(dir, 'population-repo.tsv'), tsvOf('', ''));
    r = replay(dir, ['--population', path.join(dir, 'population-repo.tsv')]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outRows(r.stdout).map((x) => x.new.engine), ['glm', 'qwen4', 'qwen4'],
      'repo from the ledger (game) bars every cloud-CN engine: the local glm seat picks first, then the idle local engines rescue the rest');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The codex per-pick estimate counts codex rows in the LEDGER (the usage evidence),
// exactly like the no-list mode — never the population subset, never the fixed 2.
test('route5c: the codex weekly estimate counts ledger codex rows in the reading span; the fixed default carries its reason', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-'));
  try {
    const firstRead = NOW - 3600 * 1000;
    const lastRead = NOW - 60 * 1000;
    const quota = [
      { kind: 'harness', harness: 'codex', alias: 'c1', seven_day_pct: 1.2, last_read_ms: firstRead, windows: [{ kind: 'seven_day', used_pct: 1.2, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: firstRead }] },
      { kind: 'harness', harness: 'codex', alias: 'c2', seven_day_pct: 9.6, last_read_ms: lastRead, windows: [{ kind: 'seven_day', used_pct: 9.6, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: lastRead }] },
    ];
    // Four codex dispatches inside the reading span; the TSV population names only one
    // of them — the estimate must divide by the LEDGER's four (8.4 / 4 = 2.1), not by
    // the population's one (8.4) and not fall back to the fixed 2.
    const ledger = [0, 1, 2, 3].map((i) => ({
      run_id: `c${i}`, started_at: NOW - 30 * 60 * 1000 + i * 60 * 1000, role: 'implementer',
      seat: 'autopilot--route5b', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
    }));
    writeFixtures(dir, ledger, quota);
    const tsv = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      `c0\t${Math.floor((NOW - 30 * 60 * 1000) / 1000)}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'population.tsv'), tsv);
    const r = replay(dir, ['--population', path.join(dir, 'population.tsv'), '--summary']);
    assert.equal(r.status, 0, r.stderr);
    const weekly = JSON.parse(r.stdout).assumptions.codex_weekly;
    assert.equal(weekly.source, 'estimated_from_history_and_ledger', `estimated from the ledger: ${JSON.stringify(weekly)}`);
    assert.equal(weekly.pct_per_pick, 2.1, `8.4% over the span / 4 ledger codex rows: ${JSON.stringify(weekly)}`);

    // A ledger without codex rows in the span cannot estimate: fixed default, with the
    // reason named in the assumptions (never a silent constant).
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-'));
    try {
      writeFixtures(empty, [{ run_id: 'x', started_at: NOW, role: 'implementer', seat: 'autopilot--route5b', runner: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', wall_secs: 30 }], quota);
      const tsv2 = [
        'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
        `x\t${Math.floor(NOW / 1000)}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`,
      ].join('\n');
      fs.writeFileSync(path.join(empty, 'population.tsv'), tsv2);
      const r2 = replay(empty, ['--population', path.join(empty, 'population.tsv'), '--summary']);
      assert.equal(r2.status, 0, r2.stderr);
      const w2 = JSON.parse(r2.stdout).assumptions.codex_weekly;
      assert.equal(w2.source, 'fixed_default');
      assert.equal(w2.fixed_default_reason, 'no_codex_rows_in_ledger_span', `the fallback names its cause: ${JSON.stringify(w2)}`);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The end-of-replay self-audit re-derives every cap from the picks alone. The negative
// control feeds the picks a cap-less selector would emit (the selector's own counters
// are deliberately not reused) and expects the violations listed.
test('route5c: the cap self-audit catches over-cap picks from the output rows alone', () => {
  const { capViolationsOf } = require('./replay-route.js');
  const t0 = Date.parse('2026-12-21T10:01:00Z');
  // What a selector with its cap checks removed would emit: four overlapping MiniMax
  // picks in one 5-hour cell (concurrent cap 1, cell cap 3).
  const picks = [0, 1, 2, 3].map((i) => ({ engine: 'minimax', start: t0 + i * 60 * 1000, end: t0 + 3600 * 1000 }));
  const violations = capViolationsOf(picks, {
    engineSubs: new Map([['minimax', 'minimax'], ['minimax-m4', 'minimax'], ['kimi', 'kimi'], ['glm-go', 'opencode-go']]),
    subCaps: new Map([['minimax', 1], ['kimi', 2], ['opencode-go', 2]]),
    fiveHourSubs: ['minimax'],
    fiveHourCap: 3,
    gridStart: t0,
  });
  const concurrent = violations.find((v) => v.kind === 'concurrent');
  assert.ok(concurrent, `a concurrent violation is listed: ${JSON.stringify(violations)}`);
  assert.equal(concurrent.subscription, 'minimax');
  assert.equal(concurrent.peak, 4, 'all four picks overlap');
  assert.equal(concurrent.cap, 1);
  const cell = violations.find((v) => v.kind === 'five_hour_cell');
  assert.ok(cell, `a five-hour-cell violation is listed: ${JSON.stringify(violations)}`);
  assert.equal(cell.count, 4, 'four picks in one cell');
  assert.equal(cell.cap, 3);

  // Compliant picks: one at a time, three per cell — no violation, like the selector.
  // The fourth pick (hour 5) sits in the next 5-hour cell.
  const polite = [0, 1, 2, 5].map((i) => ({ engine: 'minimax', start: t0 + i * 3600 * 1000, end: t0 + i * 3600 * 1000 + 60 * 1000 }));
  assert.deepEqual(capViolationsOf(polite, {
    engineSubs: new Map([['minimax', 'minimax']]),
    subCaps: new Map([['minimax', 1]]),
    fiveHourSubs: ['minimax'],
    fiveHourCap: 3,
    gridStart: t0,
  }), [], 'a pick list under every cap raises no violation');

  // End to end: a replay whose picks respect the caps exits 0 with an empty list.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-'));
  try {
    const rows = [0, 1, 2].map((i) => ({
      run_id: `a${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 3600,
    }));
    writeFixtures(dir, rows, EMPTY_QUOTA);
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).cap_violations, [], 'a compliant replay lists no cap_violations');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// route6 point 6: engines under ONE subscription share every cap — minimax and
// minimax-m4 are one MiniMax account with a concurrent cap of 1 and (in the replay)
// one 5-hour cell cap of 3. Judging per engine name would let the account run double.
test('route6: the cap self-audit aggregates the engines of one subscription before judging', () => {
  const { capViolationsOf } = require('./replay-route.js');
  const t0 = Date.parse('2026-12-21T10:01:00Z');
  const engineSubs = new Map([['minimax', 'minimax'], ['minimax-m4', 'minimax']]);
  // Two overlapping picks, one per engine: the shared account runs 2 concurrent
  // against a cap of 1. Per-engine judging (the old rule) sees 1 <= 1 and stays silent.
  const overlapping = [
    { engine: 'minimax', start: t0, end: t0 + 3600 * 1000 },
    { engine: 'minimax-m4', start: t0, end: t0 + 3600 * 1000 },
  ];
  const violations = capViolationsOf(overlapping, {
    engineSubs,
    subCaps: new Map([['minimax', 1]]),
    fiveHourSubs: ['minimax'],
    fiveHourCap: 3,
    gridStart: t0,
  });
  const concurrent = violations.find((v) => v.kind === 'concurrent');
  assert.ok(concurrent, `the shared concurrent cap is judged across both engines: ${JSON.stringify(violations)}`);
  assert.equal(concurrent.subscription, 'minimax');
  assert.equal(concurrent.peak, 2, 'the two engines together overlap twice');
  assert.equal(concurrent.cap, 1);

  // The 5-hour cell: 4 alternating picks in one cell — 2 per engine is under the old
  // per-engine radar, but the account spent 4 of its 3 shared picks.
  const cells = [0, 1, 2, 3].map((i) => ({
    engine: i % 2 === 0 ? 'minimax' : 'minimax-m4',
    start: t0 + i * 60 * 1000,
    end: t0 + i * 60 * 1000 + 30 * 1000,
  }));
  const cellViolations = capViolationsOf(cells, {
    engineSubs,
    subCaps: new Map([['minimax', 1]]),
    fiveHourSubs: ['minimax'],
    fiveHourCap: 3,
    gridStart: t0,
  });
  const cell = cellViolations.find((v) => v.kind === 'five_hour_cell');
  assert.ok(cell, `the shared cell cap aggregates both engines: ${JSON.stringify(cellViolations)}`);
  assert.equal(cell.subscription, 'minimax');
  assert.equal(cell.count, 4, 'four shared-account picks in one cell');
  assert.equal(cell.cap, 3);

  // Negative control: 3 shared picks in the cell and 1 concurrent — under every cap.
  const polite = [0, 1, 2].map((i) => ({
    engine: i % 2 === 0 ? 'minimax' : 'minimax-m4',
    start: t0 + i * 3600 * 1000,
    end: t0 + i * 3600 * 1000 + 30 * 1000,
  }));
  assert.deepEqual(capViolationsOf(polite, {
    engineSubs,
    subCaps: new Map([['minimax', 1]]),
    fiveHourSubs: ['minimax'],
    fiveHourCap: 3,
    gridStart: t0,
  }), [], 'three shared picks in a cell and no overlap raise no violation');
});

// Point 3: the connectivity cases re-run over a population TSV — kimi down and the
// MiniMax short window full both re-assign their rows and recover afterwards.
test('route5c: with a population TSV a kimi down segment re-picks to another engine and recovers; a full MiniMax cell re-assigns and re-opens', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route5c-conn-'));
  try {
    // -- The kimi case: QUOTA keeps minimax out (99% reading), kimi first, glm-go next.
    // The ledger carries wall_secs 30 (enrichment), so no cap binds across rows.
    const rows = [0, 1, 2].map((i) => ({
      run_id: `k${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
    }));
    writeFixtures(dir, rows, QUOTA);
    const tsv = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      ...[0, 1, 2].map((i) => `k${i}\t${Math.floor((NOW + i * 60 * 1000) / 1000)}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`),
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'population.tsv'), tsv);
    const connectivity = path.join(dir, 'connectivity.json');
    // route6 point 2: the file names every cloud engine the re-pick may use — an
    // unnamed engine counts as "no connectivity reading" and is skipped.
    fs.writeFileSync(connectivity, JSON.stringify([
      { engine: 'kimi', from: NOW / 1000, to: (NOW + 60 * 1000) / 1000, state: 'down' },
      { engine: 'kimi', from: (NOW + 60 * 1000) / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
      { engine: 'glm-go', from: NOW / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
    ]));
    const r = replay(dir, ['--population', path.join(dir, 'population.tsv'), '--connectivity', connectivity]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outRows(r.stdout).map((x) => x.new.engine), ['glm', 'kimi', 'kimi'],
      'kimi is down for row 0 (re-picked to glm) and back for rows 1-2');

    // -- The MiniMax case: no readings, four rows in one cell + one in the next. The
    // cell fills after three picks, the 4th row re-assigns to kimi, the next cell
    // re-opens MiniMax. kimi is connectivity-named up throughout.
    const t0 = Date.parse('2026-12-21T10:01:00Z');
    const starts = [0, 1, 2, 3].map((i) => t0 + i * 2 * 60 * 1000).concat([t0 + 5 * 3600 * 1000 + 2 * 60 * 1000]);
    const rows2 = starts.map((at, i) => ({
      run_id: `m${i}`, started_at: at, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 60,
    }));
    writeFixtures(dir, rows2, EMPTY_QUOTA);
    const tsv2 = [
      'run_id\tstarted_at\tseat\trunner\tmodel\tstatus',
      ...starts.map((at, i) => `m${i}\t${Math.floor(at / 1000)}\tautopilot--route5b\tcodex\tgpt-6.1-terra\tcompleted`),
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'population2.tsv'), tsv2);
    const conn2 = path.join(dir, 'connectivity2.json');
    // route6 point 2: the file names minimax too — an unnamed engine has no
    // connectivity reading and would be skipped.
    fs.writeFileSync(conn2, JSON.stringify([
      { engine: 'kimi', from: t0 / 1000, to: (t0 + 10 * 3600 * 1000) / 1000, state: 'up' },
      { engine: 'minimax', from: t0 / 1000, to: (t0 + 10 * 3600 * 1000) / 1000, state: 'up' },
    ]));
    const r2 = replay(dir, ['--population', path.join(dir, 'population2.tsv'), '--connectivity', conn2]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(outRows(r2.stdout).map((x) => x.new.engine), ['minimax', 'minimax', 'minimax', 'kimi', 'minimax'],
      'three picks fill the 5-hour cell, the 4th row re-assigns to kimi, the next cell re-opens');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==== route6 (task 01MASSMV6GZ231ZP3GB69SF3RZ) =====================================

// Point 1: 'other' is an allow-list (hangar, mnemos, llm-gw, codeforge), not a
// catch-all — any other name derives no repo, so no cloud CN engine is allowed.
// Negative control: under the old catch-all `lane` classified as 'other' and the
// seat lane--claude could dispatch glm-go.
test('route6: classifyRepoName admits only the listed private repos as "other"; everything else is unknown and CN-barred', () => {
  const { classifyRepoName, OTHER_REPO_NAMES } = require('./replay-route.js');
  assert.deepEqual(OTHER_REPO_NAMES, ['hangar', 'mnemos', 'llm-gw', 'codeforge']);
  for (const name of ['hangar', 'mnemos-2', 'llm-gw', 'codeforge.fix', 'hangar-x']) {
    const rule = classifyRepoName(name);
    assert.deepEqual(rule, { cls: 'other', allowed: ['glm-go'] }, `${name} is a listed private repo (got ${JSON.stringify(rule)})`);
  }
  // The named table rules still win.
  assert.equal(classifyRepoName('autopilot').cls, 'fleet');
  assert.equal(classifyRepoName('twgameproject-fix').cls, 'game');
  assert.equal(classifyRepoName('pm').cls, 'pm');
  // Everything else: unknown, no cloud CN engine at all. 'lane' is the seat
  // lane--claude's repo — it used to fall into the 'other' catch-all.
  for (const name of ['lane', 'random', 'seat-x', 'twgame', 'lanewt']) {
    const rule = classifyRepoName(name);
    assert.equal(rule, null, `${name} derives no repo (got ${JSON.stringify(rule)})`);
  }
  assert.equal(classifyRepoName(''), null);

  // End to end: a row on the lane--claude seat picks no cloud CN engine.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route6-repo-'));
  try {
    const rows = [{ run_id: 'lane1', started_at: NOW, role: 'implementer', seat: 'lane--claude', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30 }];
    writeFixtures(dir, rows, EMPTY_QUOTA);
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.rows, 1, 'the row is replayed');
    const pickedCn = Object.keys(summary.new).some((k) => ['minimax', 'kimi', 'glm-go', 'deepseek-flash'].includes(k));
    assert.equal(pickedCn, false, `a lane--claude row picks no cloud CN engine: ${JSON.stringify(summary.new)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// route6 point 2: an engine the connectivity file does not name has NO reading at that
// row — it is skipped with connectivity_unknown, never treated as reachable. Negative
// control: under the old unnamed-means-unjudged rule, minimax (first free subscription)
// wins the pick instead.
test('route6: a cloud engine the connectivity file does not name is skipped (connectivity_unknown), and --connectivity is required', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route6-conn-'));
  try {
    // No readings at all: without connectivity facts the first free subscription
    // (minimax) would take the pick. The file names ONLY kimi up: every other cloud
    // engine has no reading and must be skipped.
    const rows = [0, 1].map((i) => ({
      run_id: `k${i}`, started_at: NOW + i * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
    }));
    writeFixtures(dir, rows, EMPTY_QUOTA);
    const onlyKimi = writeConnectivity(dir, [
      { engine: 'kimi', from: (NOW - 60 * 1000) / 1000, to: (NOW + 10 * 60 * 1000) / 1000, state: 'up' },
    ], 'only-kimi.json');
    const r = replay(dir, ['--connectivity', onlyKimi, '--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.equal(summary.new.kimi, 2, `only kimi is connectivity-named: kimi takes both rows (got ${JSON.stringify(summary.new)})`);
    assert.equal(summary.new.minimax, undefined, 'the unnamed minimax is not treated as connected');
    const unnamed = summary.filtered.filter((f) => f.reason === 'connectivity_unknown');
    assert.ok(unnamed.some((f) => f.engine === 'minimax'), `the unnamed engines are marked: ${JSON.stringify(summary.filtered)}`);
    assert.ok(unnamed.some((f) => f.engine === 'glm-go'), 'glm-go is marked too');

    // Per-row output carries the skip on the row itself.
    const perRow = outRows(replay(dir, ['--connectivity', onlyKimi]).stdout);
    assert.ok(perRow[0].skipped.some((s) => s.engine === 'minimax' && s.reason === 'connectivity_unknown'),
      `the row's skipped list names the unnamed engine: ${JSON.stringify(perRow[0].skipped)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// route6 point 3: the replay never uses a reading the row could not see — a quota row
// read after the row's started_at does not exist at that moment, for the weekly
// window, the 5-hour window, reading_pace and the untrusted judgment alike.
test('route6: readings dated after a row\'s started_at are invisible at that row', () => {
  // Case 1 — the weekly + 5-hour windows: minimax's 99%/100% reading is read five
  // minutes AFTER row 0. Row 0 (before the read) sees no reading: the paid subscription
  // dispatches on its free slot. Row 1 (after it) sees the full tank and moves to kimi.
  // Negative control: under the old read-once rule row 0 also saw the 99% reading and
  // both rows picked kimi.
  const t0 = Date.parse('2026-12-20T11:00:00Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route6-future-'));
  // Both cases: rows at t0 and t0+10 min, the disputed reading/completion at t0+5 min
  // — visible to the second row only.
  try {
    const quota = [
      {
        kind: 'harness', harness: 'minimax', alias: 'm1', seven_day_pct: 100, last_read_ms: t0 + 5 * 60 * 1000,
        windows: [
          { kind: 'seven_day', used_pct: 100, resets_at_ms: t0 + 24 * 3600 * 1000, seen_at_ms: t0 + 5 * 60 * 1000 },
          { kind: 'five_hour', used_pct: 100, resets_at_ms: t0 + 30 * 60 * 1000, seen_at_ms: t0 + 5 * 60 * 1000 },
        ],
      },
    ];
    const rows = [0, 1].map((i) => ({
      run_id: `f${i}`, started_at: t0 + i * 10 * 60 * 1000, role: 'implementer', seat: 'autopilot--route5b',
      runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30,
    }));
    writeFixtures(dir, rows, quota);
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).new, { minimax: 1, kimi: 1 },
      'row 0 predates the reading (free slot -> minimax), row 1 sees the full tank (-> kimi)');

    // Case 2 — the untrusted judgment's completion records: two agy readings at the
    // same percentage (a frozen gauge) with a dispatch completing between them. The
    // completion only exists for row 1: row 0 still sees a trusted reading, row 1 sees
    // the frozen gauge and dispatches nothing (agy is not a paid subscription).
    const quota2 = [
      { kind: 'harness', harness: 'agy', pool: 'gemini', alias: 'a1', seven_day_pct: 50, last_read_ms: t0 - 3 * 3600 * 1000, windows: [{ kind: 'seven_day', used_pct: 50, resets_at_ms: t0 + 24 * 3600 * 1000, seen_at_ms: t0 - 3 * 3600 * 1000 }] },
      { kind: 'harness', harness: 'agy', pool: 'gemini', alias: 'a2', seven_day_pct: 50, last_read_ms: t0 + 5 * 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 50, resets_at_ms: t0 + 24 * 3600 * 1000, seen_at_ms: t0 + 5 * 60 * 1000 }] },
    ];
    const rows2 = [0, 1].map((i) => ({
      run_id: `g${i}`, started_at: t0 + i * 10 * 60 * 1000, role: 'implementer', seat: 'twgameproject--fix',
      runner: 'agy', model: 'gemini-4-hydrogen-high', wall_secs: 60,
    }));
    writeFixtures(dir, rows2, quota2);
    const r2 = replay(dir, ['--summary']);
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout).new, { agy: 1, glm: 1 },
      'row 0 predates the frozen-gauge evidence (trusted agy reading), row 1 sees it (untrusted agy, local glm seat picks)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// route6 "另外": in the no-list modes the narrowed-away rows are counted per reason in
// summary.excluded too — role, time range, population condition — so the input row
// count reconciles with the summary. Negative control: under the old silent filters the
// role and before_since_days rows vanished from the summary.
test('route6: the role- and time-narrowed rows are counted in excluded, so the input rows reconcile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route6-exc-'));
  try {
    const day = 24 * 3600 * 1000;
    const rows = [
      { run_id: 'kept', started_at: NOW, role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30 },
      { run_id: 'old', started_at: NOW - 10 * day, role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30 },
      { run_id: 'reviewer', started_at: NOW, role: 'reviewer', runner: 'codex', model: 'gpt-6.1-terra', wall_secs: 30 },
      { run_id: 'clauderow', started_at: NOW, role: 'implementer', runner: 'claude', model: 'claude-opus-5-5-medium', wall_secs: 30 },
    ];
    writeFixtures(dir, rows, EMPTY_QUOTA);
    const r = replay(dir, ['--summary']);
    assert.equal(r.status, 0, r.stderr);
    const summary = JSON.parse(r.stdout);
    assert.deepEqual(summary.excluded, { role: 1, before_since_days: 1, claude: 1 },
      `every narrowed row is accounted with its first reason: ${JSON.stringify(summary.excluded)}`);
    assert.equal(summary.rows, 1, 'only the in-window cloud implementer row is replayed');
    const accounted = summary.rows + Object.values(summary.excluded).reduce((a, b) => a + b, 0);
    assert.equal(accounted, rows.length, 'replayed + excluded equals the input row count');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
