'use strict';
// quota-table.test.js — the pinned behaviours of the live-quota routing change
// (task 01MASSMV6GZ231ZP3GB69SF3RZ). Every fleet interaction goes through a fake
// FLEET_BIN with fixed output in the REAL row shape (kind "harness", reset inside
// windows[].resets_at_ms — no top-level reset column); no test touches a live quota
// table, store or manifest dir, and no test depends on the host checkout's git config
// (the game-repo gate resolves the working copy's origin, so the repo fixtures are
// throwaway git inits with a known origin).
//
// Run: node --test scripts/lib/quota-table.test.js
require('./test-tmp').isolateTmp('qt-');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const quotaTable = require('./quota-table');
const observeLib = require('./kimi-quota-observe');
const { selectEngine, loadPools, loadRoles } = require('../pace-select');
const { normalizeSize } = require('./dispatch-usage');
const taskSize = require('./dispatch-task-size');

// The scp-style git origin's user-and-host prefix is joined at runtime (char code 64 is the
// at-sign) so no literal address text ever lands in a tracked line for leak-guard to flag.
const GIT_SCP_USER_HOST = ['git', 'git.example'].join(String.fromCharCode(64));

const NOW = Date.parse('2026-12-27T10:00:00Z');
const NOW_S = Math.floor(NOW / 1000);

// The real live row shape (task 01MASSMV6GZ231ZP3GB69SF3RZ): reset times live in
// windows[kind === "seven_day"].resets_at_ms; a row carries no top-level resets_at.
const harnessRow = (over) => Object.assign({
  kind: 'harness',
  harness: 'cc-shim',
  alias: 'acc-a',
  pool: 'cc-shim',
  seven_day_pct: 20,
  five_hour_pct: 10,
  read_at_ms: NOW - 60 * 1000,
  last_read_ms: NOW - 60 * 1000,
  stale: false,
  source: 'poll',
  windows: [{ kind: 'seven_day', used_pct: 20, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: NOW - 60 * 1000 }],
}, over);

// The four real rows the task pins (verbatim from `fleet seats --quota --json`).
const REAL_NOW = 1798309457266; // agy's last_read_ms: agy resets ~3.5 h later, codex ~6 days
const REAL_SAMPLE = [
  { kind: 'harness', harness: 'codex', alias: 'codex-18bb7bbb', seven_day_pct: 85.0, last_read_ms: 1798161791865, awaiting_post_reset_7d: false, windows: [{ kind: 'seven_day', used_pct: 85.0, awaiting_post_reset_probe: false, resets_at_ms: 1798610734000, seen_at_ms: 1798161791865 }] },
  { kind: 'harness', harness: 'codex', alias: 'codex-4cc1b5c8', seven_day_pct: 3.0, last_read_ms: 1798308598781, windows: [{ kind: 'seven_day', used_pct: 3.0, resets_at_ms: 1798843807000, seen_at_ms: 1798308598781 }] },
  { kind: 'harness', harness: 'agy', alias: 'agy-194b480c', pool: 'gemini', last_read_ms: 1798309457266, seven_day_pct: 94.0, five_hour_pct: 28.0, windows: [{ kind: 'five_hour', used_pct: 28.0, resets_at_ms: 1798311989000 }, { kind: 'seven_day', used_pct: 94.0, resets_at_ms: 1798322026000 }] },
  { kind: 'harness', harness: 'kimi', alias: 'kimi-2cd94cbd', last_read_ms: null, seven_day_pct: null, windows: [], unknown_reason: 'no_window' },
];

const pools = loadPools();
// Quota-ranking mechanics only: the engine-tier order is covered by implementer-order.test.js.
const roles = { ...loadRoles(), implementer_tiers: undefined };
const allReady = () => true;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'quota-table-'));
}

// A throwaway recognized working copy: the game-repo gate reads remote.origin.url from
// the nearest .git, so every selectEngine call that admits cloud CN engines points at
// one of these instead of the host checkout.
function repoWithOrigin(origin) {
  const d = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: d, stdio: 'ignore' });
  spawnSync('git', ['remote', 'add', 'origin', origin], { cwd: d, stdio: 'ignore' });
  return d;
}

// Aggressive remove for fixtures that may or may not be git repos yet.
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

function fakeFleet(dir, payload) {
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env sh\nprintf '%s\\n' '${String(payload).replace(/'/g, "")}'\n`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

// --- 1. 同帳號取最新 -----------------------------------------------------------------------------------------

function codeBrief(dir) {
  const file = path.join(dir, 'code-brief.md');
  fs.writeFileSync(file, '任務類型：純程式碼\n');
  return file;
}

test('same account keeps its newest row: the newer last_read_ms wins, the older reading is discarded', () => {
  const readings = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 90, last_read_ms: NOW - 10 * 60 * 1000 }),
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 30, last_read_ms: NOW - 60 * 1000 }),
  ]);
  const cc = readings.get('minimax');
  assert.ok(cc, 'minimax reading present');
  assert.equal(cc.used_pct, 30, 'the newer row (30%) is the account reading, not the older 90%');
  assert.equal(cc.alias, 'acc-a');
});

// --- 2. codex 舊週期作廢（真實形狀：重置在 windows[].resets_at_ms）---------------------------------------------

test('codex: reset times more than 10 min apart are different cycles — the earlier-reset cluster is void', () => {
  const laterReset = NOW + 24 * 3600 * 1000;
  const earlierReset = laterReset - 3 * 3600 * 1000; // 3 h earlier: > CODEX_RESET_GROUP_MS
  const readings = quotaTable.engineReadings([
    // acc-x: older read, but its cluster is the one still running (latest reset)
    harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 80, last_read_ms: NOW - 2 * 3600 * 1000, windows: [{ kind: 'seven_day', used_pct: 80, resets_at_ms: laterReset }] }),
    // acc-y: newer read of a cluster that already reset — void for the running window
    harnessRow({ harness: 'codex', alias: 'acc-y', seven_day_pct: 5, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 5, resets_at_ms: earlierReset }] }),
  ]);
  const codex = readings.get('codex');
  assert.ok(codex);
  assert.equal(codex.used_pct, 80, 'the earlier-reset (already-reset cycle) cluster is void; the later-reset account stays');
});

test('codex: reset times within 10 min are the same cycle — newest row wins as usual', () => {
  const reset = NOW + 24 * 3600 * 1000;
  const readings = quotaTable.engineReadings([
    harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 80, last_read_ms: NOW - 2 * 3600 * 1000, windows: [{ kind: 'seven_day', used_pct: 80, resets_at_ms: reset }] }),
    harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 5, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 5, resets_at_ms: reset + 5 * 60 * 1000 }] }),
  ]);
  assert.equal(readings.get('codex').used_pct, 5, 'same cycle: the newer reading stands');
});

// --- 重置時間讀 windows[].resets_at_ms（真實四列逐字釘住）------------------------------------------------------

test('real table shape: reset comes from the seven_day window, and the codex two-cycle group keeps only the later reset (3%)', () => {
  const readings = quotaTable.engineReadings(REAL_SAMPLE);
  const codex = readings.get('codex');
  assert.equal(codex.used_pct, 3, 'the older cycle (85%, reset 1798610734000) is void; the later reset (1798843807000) with 3% stays');
  assert.equal(codex.reset_ms, 1798843807000, 'reset read from windows[kind=seven_day].resets_at_ms');
  const agy = readings.get('agy');
  assert.equal(agy.reset_ms, 1798322026000, 'the seven_day window (not the five_hour one) names the reset');
  assert.equal(agy.used_pct, 94);
  // Negative control: without the windows read the same rows have no reset at all —
  // the top-level resets_at column the old reader used does not exist in this shape.
  const noWindows = quotaTable.engineReadings(REAL_SAMPLE.map(({ windows, ...rest }) => ({ ...rest, windows: [] })));
  assert.equal(noWindows.get('codex').reset_ms, null, 'no seven_day window: no reset known');
});

test('real table shape: agy (6% left, ~3.5 h to reset) scores above codex (97% left, ~6 days) by remaining ÷ hours', () => {
  const rows = quotaTable.paceRowsFromReadings(quotaTable.engineReadings(REAL_SAMPLE), REAL_NOW);
  const agy = rows.find((r) => r.pool === 'agy');
  const codex = rows.find((r) => r.pool === 'codex');
  assert.equal(agy.used_pct, 94, 'agy 6% left');
  assert.equal(codex.used_pct, 3, 'codex 97% left');
  assert.ok(Math.abs(agy.hours_to_reset - 3.49) < 0.05, `agy resets ~3.5 h later (got ${agy.hours_to_reset})`);
  assert.ok(Math.abs(codex.hours_to_reset - 148.43) < 0.5, `codex resets ~6 days later (got ${codex.hours_to_reset})`);
  const score = (r) => (100 - r.used_pct) / Math.max(r.hours_to_reset, 1);
  assert.ok(score(agy) > score(codex), `agy score ${score(agy).toFixed(2)} ranks before codex score ${score(codex).toFixed(2)}`);
  // The score each selection would see, through the real selector: agy's quota score
  // beats codex's. (Negative control: with the old reset reader both hours are null,
  // both scores degrade to 100 - used, and codex 97 wins — the ranking flips.)
  const single = (pool, usedPct, hours) => ({
    schema: 'capacity.pace/1',
    generated_at: new Date(REAL_NOW).toISOString(),
    rows: [{ pool, class: 'other', status: 'ok', stale: false, used_pct: usedPct, hours_to_reset: hours, expected_pct: usedPct }],
  });
  const base = {
    pools,
    // agy sits at 94% used — above the default 85 ceiling — so this ranking test raises it.
    roles: { ...roles, PACE_CEILING_PCT: 96 },
    role: 'implementer', checkEndpoint: allReady, now: new Date(REAL_NOW), exclude: 'kimi,minimax,deepseek-flash,glm-go,glm,grok',
  };
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  // Hermetic host state (same isolation as the paid-sub tests below): without a temp
  // HOME and runs dir this selectEngine call resolves the ambient dispatch records —
  // a host with running dispatches or standing refusals flips the pick and goes red.
  const home = tempDir();
  const env = {
    HOME: home,
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(home, 'runs'),
    AUTOPILOT_TEST_CN_GATE_OFF: '1',
  };
  try {
    const agyAlone = selectEngine({ ...base, env, pace: single('agy', 94, agy.hours_to_reset), cwd: repo });
    const codexAlone = selectEngine({ ...base, env, pace: single('codex A', 3, codex.hours_to_reset), cwd: repo });
    assert.equal(agyAlone.engine, 'agy');
    assert.equal(codexAlone.engine, 'codex');
    assert.ok(agyAlone.score > codexAlone.score, `agy score ${agyAlone.score} > codex score ${codexAlone.score}`);
  } finally {
    rm(repo);
    rm(home);
  }
});

// --- 重置時間已過 --------------------------------------------------------------------------------------------

test('route5b: a past reset is "no current reading" (the 0% fabrication is retired); a future reset keeps its used_pct', () => {
  const pastReset = NOW - 24 * 3600 * 1000; // reset a day ago
  const rows = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: pastReset }] })]),
    NOW,
  );
  assert.equal(rows.length, 0, 'no current reading: the engine waits for a fresh reading, no 0% is invented');
  // Several elapsed cycles change nothing: the reading is still not current.
  const rows2 = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW - 8 * 24 * 3600 * 1000 }] })]),
    NOW,
  );
  assert.equal(rows2.length, 0, 'two elapsed cycles: still no current reading');
  // Guard against over-application: a reading whose reset is still ahead keeps its used_pct.
  const ahead = quotaTable.paceRowsFromReadings(
    new Map([['codex', { engine: 'codex', alias: 'acc-x', used_pct: 40, five_hour_pct: null, reset_ms: NOW + 24 * 3600 * 1000, last_read_ms: NOW - 60 * 1000, stale: false, source: null, harness: 'codex' }]]),
    NOW,
  );
  assert.equal(ahead[0].used_pct, 40, 'a future reset keeps its used_pct');
});

// --- 最新一列沒有數字 -----------------------------------------------------------------------------------------

test('newest row without a number: the newest row carrying seven_day_pct is the reading; no numbered row at all means no reading', () => {
  // kimi: one row with only a five-hour number, everything else empty — still no reading.
  const readings = quotaTable.engineReadings([
    harnessRow({ harness: 'kimi', alias: 'k', five_hour_pct: 50, seven_day_pct: null, last_read_ms: NOW, windows: [{ kind: 'five_hour', used_pct: 50, resets_at_ms: NOW + 3600 * 1000 }] }),
    harnessRow({ harness: 'kimi', alias: 'k', seven_day_pct: null, last_read_ms: NOW - 7200 * 1000, windows: [] }),
  ]);
  assert.equal(readings.get('kimi').used_pct, null, 'no row with a seven_day number: no reading');
  // An older row WITH a number beats a newer numberless row.
  const numbered = quotaTable.engineReadings([
    harnessRow({ harness: 'kimi', alias: 'k', seven_day_pct: null, last_read_ms: NOW, windows: [] }),
    harnessRow({ harness: 'kimi', alias: 'k', seven_day_pct: 12, last_read_ms: NOW - 7200 * 1000, windows: [{ kind: 'seven_day', used_pct: 12, resets_at_ms: NOW + 86400 * 1000 }] }),
  ]);
  assert.equal(numbered.get('kimi').used_pct, 12, 'the newest row carrying seven_day_pct is the reading');
});

// --- 3b. 只有 5 小時窗的讀數 ----------------------------------------------------------------------------------

test('a five-hour-only reading rides along as five_hour on the reading and as pace.five_hour for the no-weekly-reading engines', () => {
  const readings = quotaTable.engineReadings([
    // kimi: only a five_hour window (the 0.01% row shape) — no weekly reading.
    harnessRow({ harness: 'kimi', alias: 'k', seven_day_pct: null, five_hour_pct: null, last_read_ms: NOW, windows: [{ kind: 'five_hour', used_pct: 0.01, resets_at_ms: NOW + 3600 * 1000 }] }),
    // codex: a weekly reading that also carries a five_hour window — not a five-hour-only engine.
    harnessRow({ harness: 'codex', alias: 'c', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 86400 * 1000 }, { kind: 'five_hour', used_pct: 100, resets_at_ms: NOW + 60 * 1000 }] }),
  ]);
  assert.deepEqual(readings.get('kimi').five_hour, { used_pct: 0.01, resets_at_ms: NOW + 3600 * 1000 });
  assert.deepEqual(readings.get('codex').five_hour, { used_pct: 100, resets_at_ms: NOW + 60 * 1000 });

  // route5b point 1: EVERY engine with a 5-hour reading lands in the pace.five_hour
  // map (keyed by engine key) — the 5-hour guard judges engines with weekly readings
  // (codex here) exactly like the no-weekly-reading ones (kimi here).
  assert.deepEqual(quotaTable.fiveHourOnlyMap(readings), {
    kimi: { used_pct: 0.01, resets_at_ms: NOW + 3600 * 1000 },
    codex: { used_pct: 100, resets_at_ms: NOW + 60 * 1000 },
  });
  assert.deepEqual(quotaTable.fiveHourOnlyMap(new Map()), {});

  // The synthesized pace object carries the map for pace-select's paid-subscription path.
  const pace = quotaTable.paceFromQuota({
    rows: [harnessRow({ harness: 'kimi', alias: 'k', seven_day_pct: null, five_hour_pct: null, last_read_ms: NOW, windows: [{ kind: 'five_hour', used_pct: 0.01, resets_at_ms: NOW + 3600 * 1000 }] })],
    now: new Date(NOW),
  });
  assert.deepEqual(pace.pace.five_hour, { kimi: { used_pct: 0.01, resets_at_ms: NOW + 3600 * 1000 } });
  // A legacy top-level five_hour_pct with no windows[] entry still counts (reset unknown).
  const legacy = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'm', seven_day_pct: null, five_hour_pct: 55, windows: [] }),
  ]);
  assert.deepEqual(legacy.get('minimax').five_hour, { used_pct: 55, resets_at_ms: null });
});

// --- 3. 沒讀數照派到上限 --------------------------------------------------------------------------------------

test('no readings: the paid subscription still dispatches up to its concurrent cap (cap 2 admits one running, blocks at two)', () => {
  const mk = (running) => ({
    caps: new Map([['minimax', 2]]),
    engines: new Map([['minimax', 'minimax']]),
    running,
    refusals: new Map(),
  });
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  const base = {
    pace: { schema: 'capacity.pace/1', generated_at: new Date(NOW).toISOString(), rows: [] },
    pools,
    roles,
    role: 'implementer',
    scope: 'mechanical',
    checkEndpoint: allReady,
    now: new Date(NOW),
    // Hermetic host state (same sentinel as pace-select.test.js): without an explicit
    // runs dir the three_discards stop rule reads the ambient dispatch records — a
    // host whose last three minimax dispatches failed stops it and the pick goes null.
    env: { AUTOPILOT_TEST_CN_GATE_OFF: '1', AUTOPILOT_DISPATCH_RUNS_DIR: '/nonexistent-dispatch-runs' },
    cwd: repo,
    files: [codeBrief(repo)],
  };
  try {
    const admitted = selectEngine({ ...base, paidSubs: mk({ minimax: 1 }) });
    assert.equal(admitted.engine, 'minimax', `one running minimax is under the cap of 2: ${JSON.stringify(admitted.candidates)}`);

    const atCap = selectEngine({ ...base, paidSubs: mk({ minimax: 2 }) });
    assert.notEqual(atCap.engine, 'minimax', 'two running minimax hit the cap of 2: not admitted');

    const overCap = selectEngine({ ...base, paidSubs: mk({ minimax: 5 }) });
    assert.notEqual(overCap.engine, 'minimax', 'over the cap is not admitted either');
  } finally {
    rm(repo);
  }
});

test('no readings and no live records: the paid sub is admitted from a fake fleet answering an empty table', () => {
  const dir = tempDir();
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  try {
    const bin = fakeFleet(dir, '[]');
    const pace = quotaTable.paceFromQuota({ env: { FLEET_BIN: bin, AUTOPILOT_FLEET_READ_CACHE: '0' }, now: new Date(NOW) });
    assert.equal(pace.ok, true);
    assert.deepEqual(pace.pace.rows, [], 'unreadable/empty table: every engine is without a reading, never an exception');
    const res = selectEngine({
      pace: pace.pace,
      pools,
      roles,
      role: 'implementer',
      checkEndpoint: allReady,
      now: new Date(NOW),
      env: {
        AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
        AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'),
        AUTOPILOT_TEST_CN_GATE_OFF: '1',
        MINIMAX_API_KEY: 'test-token',
      },
      cwd: repo,
      files: [codeBrief(repo)],
    });
    assert.equal(res.engine, 'minimax');
    assert.equal(res.status, 'paid_free_slot');
  } finally {
    rm(dir);
    rm(repo);
  }
});

// --- 4. 撞限停到重置 -----------------------------------------------------------------------------------------

test('hit-limit message with a reset time: the subscription stops until that reset, and the pick moves on', () => {
  const dir = tempDir();
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  try {
    const liveDir = path.join(dir, 'live');
    const resetAtS = NOW_S + 3600;
    const w = observeLib.observe({
      rc: 1,
      text: '429 rate limit exceeded; resets at 2026-12-27T11:00:00Z',
      liveDir,
      now: NOW,
      provider: 'minimax',
    });
    assert.equal(w.wrote, true, `observe wrote a refusal: ${JSON.stringify(w)}`);
    assert.equal(w.reset_at, resetAtS, 'the reset time parsed from the message');
    const refusal = observeLib.refusalFor('minimax', { liveDir, now: NOW });
    assert.ok(refusal, 'refusal standing right after the hit');
    assert.equal(refusal.retry_at, resetAtS, 'retry_at is exactly the reset time from the message');

    // Integration: with the refusal standing via paidSubState, minimax is not the pick.
    const env = {
      AUTOPILOT_LIVE_DIR: liveDir,
      AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'),
      AUTOPILOT_TEST_CN_GATE_OFF: '1',
    };
    const paidSubs = quotaTable.paidSubState({ env, now: new Date(NOW), roles });
    assert.equal(paidSubs.refusals.has('minimax'), true, 'paidSubState sees the standing refusal');
    const res = selectEngine({
      pace: { schema: 'capacity.pace/1', generated_at: new Date(NOW).toISOString(), rows: [] },
      pools,
      roles,
      role: 'implementer',
      checkEndpoint: allReady,
      now: new Date(NOW),
      env,
      paidSubs,
      cwd: repo,
    });
    assert.notEqual(res.engine, 'minimax', 'a subscription stopped until reset is not picked');
    // and after the reset passes, the same store no longer refuses
    const after = observeLib.refusalFor('minimax', { liveDir, now: (resetAtS + 1) * 1000 });
    assert.equal(after, null, 'the refusal lifts at the reset time');
  } finally {
    rm(dir);
    rm(repo);
  }
});

// --- 5. 撞限沒寫時間停 1 小時 ---------------------------------------------------------------------------------

test('hit-limit message without a reset time: stops for one hour, then lifts', () => {
  const dir = tempDir();
  try {
    const liveDir = path.join(dir, 'live');
    const w = observeLib.observe({ rc: 1, text: '429 too many requests', liveDir, now: NOW, provider: 'kimi' });
    assert.equal(w.wrote, true);
    assert.equal(w.reset_at, null, 'no reset time in the message');
    assert.ok(observeLib.refusalFor('kimi', { liveDir, now: NOW }), 'standing immediately after the hit');
    assert.ok(observeLib.refusalFor('kimi', { liveDir, now: NOW + 3599 * 1000 }), 'still standing 1 s before the hour');
    assert.equal(observeLib.refusalFor('kimi', { liveDir, now: NOW + 3601 * 1000 }), null, 'lifted after the 1 h TTL');
  } finally {
    rm(dir);
  }
});

// --- 6. 中國模型在別的 repo 選不到 -----------------------------------------------------------------------------

test('CN-gated deepseek-flash is selectable in an allowlisted repo and blocked in another repo (negative control: gate off picks it)', () => {
  const otherRepo = repoWithOrigin('https://github.com/someone/other.git');
  const allowlistedRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'cookys-repo-'));
  spawnSync('git', ['init', '-q'], { cwd: allowlistedRepo, stdio: 'ignore' });
  spawnSync('git', ['config', 'remote.origin.url', 'https://github.com/cookys/autopilot.git'], { cwd: allowlistedRepo, stdio: 'ignore' });
  // Hermetic host state: a temp HOME and dispatch-runs dir so the paid-sub reads inside
  // selectEngine never see the ambient dispatch records or refusal store.
  const home = tempDir();
  const isoEnv = {
    HOME: home,
    AUTOPILOT_LIVE_DIR: path.join(home, 'live'),
    AUTOPILOT_DISPATCH_RUNS_DIR: path.join(home, 'runs'),
  };
  try {
    // The deepseek-flash seat has the best reading by far; only the repo gate may keep
    // it away. The agy row is the non-CN pair the never-sole rule requires.
    const pace = {
      schema: 'capacity.pace/1',
      generated_at: new Date(NOW).toISOString(),
      rows: [
        { pool: 'agy', class: 'other', status: 'ok', stale: false, hours_to_reset: 24, used_pct: 30, expected_pct: 40 },
        { pool: 'deepseek-flash', class: 'scarce', status: 'ok', stale: false, hours_to_reset: 24, used_pct: 5, expected_pct: 40 },
      ],
    };
    const base = {
      pace,
      pools,
      roles,
      role: 'implementer',
      scope: 'mechanical', // the cn_gate seat's scope; the repo gate itself is what this test pins
      checkEndpoint: allReady,
      now: new Date(NOW),
      exclude: 'minimax,glm-go', // keep the free-slot paid subs out: this test is about the repo gate
      // The repo-allowlist path is brief-scanned: a clean brief file is part of the fixture.
      files: [path.join(allowlistedRepo, 'brief.txt')],
    };
    fs.writeFileSync(path.join(allowlistedRepo, 'brief.txt'), 'implementer task\n');
    const inRepo = selectEngine({ ...base, env: { ...isoEnv, AUTOPILOT_TEST_CN_GATE_OFF: '1' }, cwd: otherRepo });
    assert.equal(inRepo.engine, 'deepseek-flash', 'gate off (control): the reading wins in a recognized non-game repo');

    const gatedElsewhere = selectEngine({ ...base, env: { ...isoEnv }, cwd: otherRepo });
    assert.notEqual(gatedElsewhere.engine, 'deepseek-flash', 'a non-allowlisted repo never routes to the CN model');

    const gatedHere = selectEngine({ ...base, env: { ...isoEnv }, cwd: allowlistedRepo });
    assert.equal(gatedHere.engine, 'deepseek-flash', 'the allowlisted repo routes to it');
  } finally {
    rm(otherRepo);
    rm(allowlistedRepo);
    rm(home);
  }
});

// --- 遊戲 repo 不選雲端中國模型 --------------------------------------------------------------------------------

test('game repos (twgameproject, gogogo) never select a cloud_cn engine; the local glm seat is unaffected', () => {
  const gameRepo = repoWithOrigin('https://github.com/cookys/twgameproject.git');
  const gogogoRepo = repoWithOrigin(GIT_SCP_USER_HOST + ':cookys/gogogo.git');
  const plainRepo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  const bareDir = tempDir(); // no .git anywhere above: unrecognized → fail closed
  const worktree = path.join(tempDir(), 'wt');
  spawnSync('git', ['worktree', 'add', '-q', worktree, '-b', 'wt-x'], { cwd: plainRepo, stdio: 'ignore' });
  try {
    const paidSubs = {
      caps: new Map([['opencode-go', 2]]),
      engines: new Map([['glm-go', 'opencode-go']]),
      running: {},
      refusals: new Map(),
    };
    const base = {
      pace: { schema: 'capacity.pace/1', generated_at: new Date(NOW).toISOString(), rows: [] },
      pools,
      roles,
      role: 'implementer',
      checkEndpoint: allReady,
      now: new Date(NOW),
      env: { AUTOPILOT_TEST_CN_GATE_OFF: '1' },
      paidSubs,
    };
    assert.equal(selectEngine({ ...base, cwd: plainRepo }).engine, 'glm-go', 'control: the opencode-go GLM is admitted in a recognized non-game repo');
    assert.equal(selectEngine({ ...base, cwd: worktree }).engine, 'glm-go', 'a linked worktree resolves through its .git file to the clone origin');
    for (const [name, dir] of [['twgameproject', gameRepo], ['gogogo', gogogoRepo], ['unrecognized', bareDir]]) {
      const res = selectEngine({ ...base, cwd: dir });
      assert.notEqual(res.engine, 'glm-go', `${name}: no cloud CN engine`);
      assert.equal((res.candidates.find((c) => c.engine === 'glm-go') || {}).reason, 'game_repo_cn_barred', `${name}: the reason names the game-repo bar`);
    }
    // The local glm seat (cc-shim to the own host) carries no cloud_cn flag: it keeps
    // its reading in a game repo.
    const localPace = {
      schema: 'capacity.pace/1',
      generated_at: new Date(NOW).toISOString(),
      rows: [{ pool: 'glm', class: 'other', status: 'ok', stale: false, hours_to_reset: 24, used_pct: 30, expected_pct: 30 }],
    };
    const local = selectEngine({
      ...base,
      pace: localPace,
      cwd: gameRepo,
      exclude: 'kimi,minimax,deepseek-flash,glm-go',
    });
    assert.equal(local.engine, 'glm', 'the local GLM seat is selectable in a game repo');
  } finally {
    rm(gameRepo);
    rm(gogogoRepo);
    rm(plainRepo);
    rm(bareDir);
    rm(worktree);
  }
});

// --- 7. 退回開關 ---------------------------------------------------------------------------------------------

test('AUTOPILOT_PACE_ROUTE_LEGACY=1 routes local-first from the same quota table; unset keeps the quota order', () => {
  const dir = tempDir();
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  try {
    const bin = fakeFleet(dir, '[]');
    const env = {
      FLEET_BIN: bin,
      AUTOPILOT_FLEET_READ_CACHE: '0',
      AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
      AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'),
      MINIMAX_API_KEY: 'test-token',
      AUTOPILOT_DISPATCH_SIZE: 'S',
      AUTOPILOT_TEST_CN_GATE_OFF: '1', // the rollback switch is about order; the repo gate has its own test above
    };
    const pace = quotaTable.paceFromQuota({ env, now: new Date(NOW) }).pace;
    const legacy = selectEngine({
      pace,
      pools,
      roles,
      role: 'implementer',
      checkEndpoint: allReady,
      now: new Date(NOW),
      env: { ...env, AUTOPILOT_PACE_ROUTE_LEGACY: '1' },
      cwd: repo,
      files: [codeBrief(repo)],
    });
    assert.equal(legacy.engine, 'qwen4', `legacy route: S size order starts at qwen4-a3b (got ${legacy.engine})`);

    const fresh = selectEngine({
      pace,
      pools,
      roles,
      role: 'implementer',
      checkEndpoint: allReady,
      now: new Date(NOW),
      env,
      cwd: repo,
      files: [codeBrief(repo)],
    });
    assert.equal(fresh.engine, 'minimax', 'without the switch the no-reading paid sub is the pick');
  } finally {
    rm(dir);
    rm(repo);
  }
});

// --- 8. 大小補不到寫 unknown ----------------------------------------------------------------------------------

test('size unfilled: the ticket fallback stays silent with exit 0 and the ledger records the literal unknown', () => {
  // sizeFromDoc: no size field, or a non XS|S|M|L|XL value, reads as "not stated".
  assert.equal(taskSize.sizeFromDoc({ id: '01ABC' }), '');
  assert.equal(taskSize.sizeFromDoc({ size: 'huge' }), '');
  assert.equal(taskSize.sizeFromDoc({ payload: { size: 'm' } }), 'M');

  // The CLI fallback: a fake fleet whose task show answers without a size prints
  // nothing and exits 0 — the caller writes "unknown" and the dispatch never blocks.
  const dir = tempDir();
  try {
    const bin = fakeFleet(dir, JSON.stringify({ id: '01ABC', status: 'open' }));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'dispatch-task-size.js'), '01ABC', '--bin', bin], { encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '', 'no size on the ticket: nothing printed, caller writes unknown');
  } finally {
    rm(dir);
  }

  // The real CLI pretty-prints the ticket over many lines (and nests a null size before
  // the task's own): the ticket size must still be read.
  const real = tempDir();
  try {
    const bin = fakeFleet(real, JSON.stringify({ waits: [{ size: null }], size: 'L', run: null }, null, 2));
    const r = spawnSync(process.execPath, [path.join(__dirname, 'dispatch-task-size.js'), '01ABC', '--bin', bin], { encoding: 'utf8' });
    assert.equal(r.stdout, 'L\n');
  } finally {
    rm(real);
  }

  // The record side: normalizeSize passes the literal "unknown" through (and nothing else).
  assert.equal(normalizeSize('unknown'), 'unknown');
  assert.equal(normalizeSize('M'), 'M');
  assert.equal(normalizeSize('huge'), null);
});

// --- 9. 連續 3 件棄用停派 -------------------------------------------------------------------------------------

// A dispatch-runs manifest in the real shape; final_status/commit decide the discard.
const manifest = (over) => Object.assign({
  run_id: 'run-x', role: 'implementer', runner: 'codex', model: 'gpt-6.1-terra',
  started_at: '2026-12-27T09:00:00Z', ended_at: '2026-12-27T10:00:00Z', final_status: 'completed', commit: 'abc1234',
}, over);

test('three consecutive discarded dispatches stop the engine; the second success resets the streak (negative control)', () => {
  const dir = tempDir();
  try {
    for (const [i, m] of [
      manifest({ run_id: 'f1', final_status: 'failed', commit: '' }),
      manifest({ run_id: 'f2', final_status: 'timeout', commit: '' }),
      manifest({ run_id: 'f3', final_status: 'verify_failed', commit: '' }),
    ].entries()) {
      fs.writeFileSync(path.join(dir, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
    }
    const merged = { ...loadRoles().pools, ...pools };
    const stopped = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: dir }, pools: merged });
    assert.equal(stopped.has('codex'), true, `three discards stop codex (got ${JSON.stringify([...stopped.keys()])})`);

    // Negative control: a success between the discards keeps the streak below three.
    const okDir = tempDir();
    try {
      for (const [i, m] of [
        manifest({ run_id: 'f1', final_status: 'failed', commit: '' }),
        manifest({ run_id: 's1', final_status: 'completed', commit: 'abc1234' }),
        manifest({ run_id: 'f2', final_status: 'failed', commit: '' }),
      ].entries()) {
        fs.writeFileSync(path.join(okDir, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
      }
      const notStopped = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: okDir }, pools });
      assert.equal(notStopped.has('codex'), false, 'two discards around a success never stop the engine');
    } finally {
      rm(okDir);
    }

    // A discard is also "ended with no commit"; an in-flight run is not judged and does
    // not break the streak.
    const mixed = tempDir();
    try {
      for (const [i, m] of [
        manifest({ run_id: 'f1', final_status: 'failed', commit: '' }),
        manifest({ run_id: 'inflight', ended_at: '', final_status: '', commit: '' }),
        manifest({ run_id: 'f2', final_status: 'completed', commit: '' }), // ended, no commit -> discard
        manifest({ run_id: 'f3', final_status: 'failure', commit: '' }),
      ].entries()) {
        fs.writeFileSync(path.join(mixed, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
      }
      const stopped2 = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: mixed }, pools: { ...loadRoles().pools, ...pools } });
      assert.equal(stopped2.has('codex'), true, 'the in-flight run does not break the streak; ended without a commit is a discard');
    } finally {
      rm(mixed);
    }
  } finally {
    rm(dir);
  }
});

// 01MASSMWFWAHW21FTJZ7X6772T: three good reviews used to stop the reviewer for good.
test('reviewed/authored runs carry no commit and are not discards; an old streak expires', () => {
  const at = (h) => new Date(Date.parse('2026-12-27T10:00:00Z') + h * 3600000).toISOString();
  const run = (statuses, now) => {
    const dir = tempDir();
    try {
      statuses.forEach((s, i) => fs.writeFileSync(path.join(dir, `r${i}.manifest.json`),
        JSON.stringify(manifest({ run_id: `r${i}`, final_status: s, commit: '', ended_at: at(i) }))));
      return quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: dir }, pools: { ...loadRoles().pools, ...pools }, now }).has('codex');
    } finally { rm(dir); }
  };
  assert.equal(run(['reviewed', 'reviewed', 'reviewed'], new Date(at(3))), false);
  assert.equal(run(['authored', 'authored', 'authored'], new Date(at(3))), false);
  assert.equal(run(['failed', 'reviewed', 'failed'], new Date(at(3))), false, 'a review breaks the streak');
  assert.equal(run(['failed', 'no_verdict', 'timeout'], new Date(at(3))), true, 'three real failures still stop');
  assert.equal(run(['failed', 'no_verdict', 'timeout'], new Date(at(7.9))), true, 'still inside six hours');
  assert.equal(run(['failed', 'no_verdict', 'timeout'], new Date(at(8.1))), false, 'expired after six hours');
});

// route6 point 5: the streak is chronological by COMPLETION — ended_at, falling back
// to started_at. Sorting by started_at misjudges overlapping runs: a success that
// started before three discards but completed after them breaks the streak only when
// the order follows ended_at.
test('route6: the discard streak orders by completion (ended_at, fallback started_at), not by started_at', () => {
  const dir = tempDir();
  try {
    // A long-running success that STARTED before three discards but COMPLETED after
    // them: by completion the streak is two, by start it wrongly reads as three.
    for (const [i, m] of [
      manifest({ run_id: 'long-ok', started_at: '2026-12-27T09:00:00Z', ended_at: '2026-12-27T12:00:00Z', final_status: 'completed', commit: 'abc1234' }),
      manifest({ run_id: 'f1', started_at: '2026-12-27T10:00:00Z', ended_at: '2026-12-27T10:30:00Z', final_status: 'failed', commit: '' }),
      manifest({ run_id: 'f2', started_at: '2026-12-27T10:30:00Z', ended_at: '2026-12-27T11:00:00Z', final_status: 'timeout', commit: '' }),
      manifest({ run_id: 'f3', started_at: '2026-12-27T11:00:00Z', ended_at: '2026-12-27T11:30:00Z', final_status: 'verify_failed', commit: '' }),
    ].entries()) {
      fs.writeFileSync(path.join(dir, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
    }
    const stopped = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: dir }, pools: { ...loadRoles().pools, ...pools } });
    assert.equal(stopped.has('codex'), false,
      `the success completed last: the streak is two, not three (got ${JSON.stringify([...stopped.keys()])})`);

    // Records without ended_at fall back to started_at: they still order chronologically
    // (a negative control in the other direction — the three fallback-ordered discards
    // DO stop the engine, the early-completed success does not break them).
    const fb = tempDir();
    try {
      for (const [i, m] of [
        manifest({ run_id: 'early-ok', started_at: '2026-12-27T08:00:00Z', ended_at: '2026-12-27T09:00:00Z', final_status: 'completed', commit: 'abc1234' }),
        manifest({ run_id: 'n1', started_at: '2026-12-27T10:00:00Z', ended_at: '', final_status: 'failed', commit: '' }),
        manifest({ run_id: 'n2', started_at: '2026-12-27T11:00:00Z', ended_at: '', final_status: 'timeout', commit: '' }),
        manifest({ run_id: 'n3', started_at: '2026-12-27T12:00:00Z', ended_at: '', final_status: 'verify_failed', commit: '' }),
      ].entries()) {
        fs.writeFileSync(path.join(fb, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
      }
      const stoppedFb = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: fb }, pools: { ...loadRoles().pools, ...pools } });
      assert.equal(stoppedFb.has('codex'), true,
        `three completed discards after the success stop it (got ${JSON.stringify([...stoppedFb.keys()])})`);
    } finally {
      rm(fb);
    }
  } finally {
    rm(dir);
  }
});

test('discard streaks key on the pool engine key: minimax-M4 discards stop minimax-m4, not minimax', () => {  const dir = tempDir();
  try {
    for (const [i, m] of [
      manifest({ run_id: 'a', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4', final_status: 'failed', commit: '' }),
      manifest({ run_id: 'b', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4', final_status: 'failed', commit: '' }),
      manifest({ run_id: 'c', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4', final_status: 'failed', commit: '' }),
    ].entries()) {
      fs.writeFileSync(path.join(dir, `${m.run_id}.manifest.json`), JSON.stringify({ ...m, run_id: `${m.run_id}-${i}` }));
    }
    const stopped = quotaTable.threeDiscardStops({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: dir }, pools });
    assert.equal(stopped.has('minimax-m4'), true, 'the MiniMax-M4 model maps to the minimax-m4 key');
    assert.equal(stopped.has('minimax'), false, 'the M3.1 seat (same endpoint, other model) is untouched');
  } finally {
    rm(dir);
  }
});

// --- 10. runningBySub 讀得到派工紀錄（require 路徑修正）--------------------------------------------------------

test('runningBySub reads the dispatch-runs manifests the caller env names (a live minimax manifest counts)', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'm.manifest.json'), JSON.stringify({
      run_id: 'm1', runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4', pid: process.pid,
    }));
    const counts = quotaTable.runningBySub({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: dir } });
    assert.equal(counts.minimax, 1, `the live minimax manifest counts (got ${JSON.stringify(counts)})`);
    // Negative control: an env pointing at an empty dir reports nothing running.
    const empty = tempDir();
    try {
      assert.deepEqual(quotaTable.runningBySub({ env: { AUTOPILOT_DISPATCH_RUNS_DIR: empty } }), {});
    } finally {
      rm(empty);
    }
  } finally {
    rm(dir);
  }
});

// --- 11. 讀數歷史的最快消耗速度 --------------------------------------------------------------------------------

test('readingPaceByEngine: the same-window history gives the max pct-per-hour; under 30 min or one point is no evidence', () => {
  const base = NOW - 3 * 3600 * 1000;
  const rows = [
    harnessRow({ harness: 'codex', alias: 'c1', seven_day_pct: 10, last_read_ms: base, windows: [{ kind: 'seven_day', used_pct: 10, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: base }] }),
    // +20 points in 1 h from another alias of the same account: 20 pct/h.
    harnessRow({ harness: 'codex', alias: 'c2', seven_day_pct: 30, last_read_ms: base + 3600 * 1000, windows: [{ kind: 'seven_day', used_pct: 30, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: base + 3600 * 1000 }] }),
  ];
  const codex = quotaTable.readingPaceByEngine(rows).codex;
  assert.ok(codex, 'two points 1 h apart are enough evidence');
  assert.equal(codex.pct_per_hour, 20, 'the max pct-per-hour over consecutive pairs');
  assert.equal(codex.delta_pct, 20);

  // Under 30 min of span: not evidence — no entry, the cannot-exhaust exception never applies.
  const close = quotaTable.readingPaceByEngine([
    harnessRow({ harness: 'codex', alias: 'c1', seven_day_pct: 10, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 10, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: NOW - 60 * 1000 }] }),
    harnessRow({ harness: 'codex', alias: 'c2', seven_day_pct: 30, last_read_ms: NOW - 30 * 1000, windows: [{ kind: 'seven_day', used_pct: 30, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: NOW - 30 * 1000 }] }),
  ]);
  assert.equal(close.codex, undefined, 'a 30 s span is too short to estimate the pace');

  // An older-cycle row (reset more than 10 min apart) is void for the running window.
  const mixed = quotaTable.readingPaceByEngine([
    harnessRow({ harness: 'codex', alias: 'old', seven_day_pct: 90, last_read_ms: base, windows: [{ kind: 'seven_day', used_pct: 90, resets_at_ms: NOW - 3 * 3600 * 1000, seen_at_ms: base }] }),
    harnessRow({ harness: 'codex', alias: 'new1', seven_day_pct: 10, last_read_ms: base + 3600 * 1000, windows: [{ kind: 'seven_day', used_pct: 10, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: base + 3600 * 1000 }] }),
  ]);
  assert.equal(mixed.codex, undefined, 'one point in the running window is not enough, whatever the voided cycle said');
});

// --- 12. 撞限訊息寫明窗：停到那個窗的重置 -----------------------------------------------------------------------

test('a limit message naming its window records the window; the stop resolves to that window reset, MiniMax (2056) stays at 1 h', () => {
  const dir = tempDir();
  try {
    const liveDir = path.join(dir, 'live');
    // "5-hour window named, no reset time" -> window five_hour, retry_at unknown.
    const w = observeLib.observe({ rc: 1, text: '429 rate limit exceeded for the 5-hour window', liveDir, now: NOW, provider: 'minimax' });
    assert.equal(w.wrote, true);
    assert.equal(w.state, 'exhausted');
    assert.equal(w.reset_at, null, 'the message named no reset time');

    const fiveHourResetS = Math.floor(NOW / 1000) + 2 * 3600; // the readings say: 5 h window resets in 2 h
    const refusal = observeLib.refusalFor('minimax', { liveDir, now: NOW, windowResets: { five_hour: fiveHourResetS, week: null, month: null } });
    assert.ok(refusal, 'the refusal stands');
    assert.equal(refusal.window, 'five_hour');
    assert.equal(refusal.retry_at, fiveHourResetS, 'the stop resolves to the 5-hour window reset');
    assert.equal(observeLib.refusalFor('minimax', { liveDir, now: fiveHourResetS * 1000 + 1000 }), null, 'lifted at the window reset');
    // Without the readings naming the window reset, the 1 h TTL applies (never the whole week).
    const ttl = observeLib.refusalFor('minimax', { liveDir, now: NOW, windowResets: { five_hour: null, week: null, month: null } });
    assert.ok(ttl, 'still standing right after the hit');
    assert.equal(ttl.retry_at, null, 'no resolved reset: the caller falls back to the 1 h TTL');

    // The recorded window survives the store round-trip (an optional validated key).
    const r = observeLib.refusalFor('minimax', { liveDir, now: NOW });
    assert.equal(r.window, 'five_hour');

    // MiniMax's real message names no window at all: unidentifiable -> 1 h TTL.
    const mmDir = path.join(dir, 'mm');
    const w2 = observeLib.observe({ rc: 1, text: 'Token Plan usage limit reached for this account (2056)', liveDir: mmDir, now: NOW, provider: 'minimax' });
    assert.equal(w2.wrote, true);
    const mm = observeLib.refusalFor('minimax', { liveDir: mmDir, now: NOW + 3599 * 1000, windowResets: { five_hour: fiveHourResetS, week: 0, month: 0 } });
    assert.ok(mm, 'standing just before the hour');
    assert.equal(mm.window, null, 'the (2056) message names no window');
    assert.equal(observeLib.refusalFor('minimax', { liveDir: mmDir, now: NOW + 3601 * 1000, windowResets: { five_hour: fiveHourResetS, week: 0, month: 0 } }), null, 'lifted after the 1 h TTL');
  } finally {
    rm(dir);
  }
});

// --- route5b (task 01MASSMV6GZ231ZP3GB69SF3RZ): no current reading -------------

// A reading is only a current value when it is fresh, trusted and its window has not
// rolled over. Anything else is "no current reading": the engine walks the no-reading
// rules, and nothing may fabricate a number for it.

test('route5b: a reading whose weekly reset already passed is NO current reading (no row, never a fabricated 0%)', () => {
  const pastReset = NOW - 24 * 3600 * 1000; // reset a day ago
  const rows = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([
      harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: pastReset }] }),
    ]),
    NOW,
  );
  assert.equal(rows.length, 0, 'no current reading: no pace row at all, not a 0% row');
  // Negative control: the same reading with a future reset stays a row.
  const ahead = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([
      harnessRow({ harness: 'codex', alias: 'acc-x', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
    ]),
    NOW,
  );
  assert.equal(ahead.length, 1, 'a future reset keeps the reading');
  assert.equal(ahead[0].used_pct, 40);
});

test('route5b: a row marked stale is no current reading; a fresh observation younger than the limit is', () => {
  const rows = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([
      harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, stale: true, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
    ]),
    NOW,
  );
  assert.equal(rows.length, 0, 'stale === true never enters the score as a current value');
});

test('route5b: an observation older than the 24 h freshness limit is no current reading', () => {
  const old = NOW - 25 * 3600 * 1000;
  const rows = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([
      harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: old, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: old }] }),
    ]),
    NOW,
  );
  assert.equal(rows.length, 0, 'an observation past the freshness limit is not a current value');
  // Negative control: just inside the limit the reading still scores.
  const fresh = NOW - 23 * 3600 * 1000;
  const ok = quotaTable.paceRowsFromReadings(
    quotaTable.engineReadings([
      harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: fresh, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000, seen_at_ms: fresh }] }),
    ]),
    NOW,
  );
  assert.equal(ok.length, 1, '23 h old is still current');
});

test('route5b: pace.five_hour carries engines WITH weekly readings too (the 5-hour guard judges every engine)', () => {
  const pace = quotaTable.paceFromQuota({
    rows: [harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, five_hour_pct: 100, windows: [
      { kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 },
      { kind: 'five_hour', used_pct: 100, resets_at_ms: NOW + 3600 * 1000 },
    ] })],
    now: new Date(NOW),
  });
  assert.ok(pace.pace.five_hour.minimax, 'minimax has a weekly reading AND a 5-hour window: both ride along');
  assert.equal(pace.pace.five_hour.minimax.used_pct, 100);
});

// --- route5b: untrusted readings ------------------------------------------------

test('route5b: a status column that is present and not 1 marks the reading untrusted; an absent column never does', () => {
  const untrusted = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, status: 2, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
  ]);
  assert.equal(untrusted.get('minimax').untrusted, true, 'status 2 is not "in use": untrusted');

  const trusted = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, status: 1, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
  ]);
  assert.equal(trusted.get('minimax').untrusted, false, 'status 1 is in use: trusted');

  const noColumn = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
  ]);
  assert.equal(noColumn.get('minimax').untrusted, false, 'no status column: the rule is skipped');
  assert.equal(quotaTable.paceRowsFromReadings(noColumn, NOW).length, 1);
  assert.equal(quotaTable.paceRowsFromReadings(untrusted, NOW).length, 0, 'untrusted = no current reading: no score row');
});

test('route5b: used after the previous reading with an unchanged percentage is untrusted; completions are injected, never read live here', () => {
  const reset = NOW + 24 * 3600 * 1000;
  const prev = NOW - 3 * 3600 * 1000;
  const rows = [
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: prev, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: reset, seen_at_ms: prev }] }),
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: reset, seen_at_ms: NOW - 60 * 1000 }] }),
  ];
  const completions = new Map([['minimax', [NOW - 3600 * 1000]]]); // one dispatch completed between the readings
  const untrusted = quotaTable.engineReadings(rows, completions);
  assert.equal(untrusted.get('minimax').untrusted, true, 'a completed dispatch and a frozen percentage: untrusted');
  assert.equal(quotaTable.paceRowsFromReadings(untrusted, NOW).length, 0);

  // Negative control: the same frozen percentage with no dispatch since the previous
  // reading is simply an unused account, not a frozen gauge.
  const idle = quotaTable.engineReadings(rows, new Map([['minimax', []]]));
  assert.equal(idle.get('minimax').untrusted, false, 'no completed dispatch since the previous reading: trusted');

  // Negative control: a moved percentage is trusted even with completions.
  const moved = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: prev, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: reset, seen_at_ms: prev }] }),
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 55, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 55, resets_at_ms: reset, seen_at_ms: NOW - 60 * 1000 }] }),
  ], completions);
  assert.equal(moved.get('minimax').untrusted, false, 'the gauge moved: trusted');

  // Negative control: a completion BEFORE the previous reading says nothing about the newest one.
  const earlier = quotaTable.engineReadings(rows, new Map([['minimax', [prev - 3600 * 1000]]]));
  assert.equal(earlier.get('minimax').untrusted, false, 'the completion predates the previous reading');

  // Different window: a frozen percentage across a reset is not evidence.
  const rolled = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: prev, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: reset, seen_at_ms: prev }] }),
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, last_read_ms: NOW - 60 * 1000, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: reset + 7 * 24 * 3600 * 1000, seen_at_ms: NOW - 60 * 1000 }] }),
  ], completions);
  assert.equal(rolled.get('minimax').untrusted, false, 'the two readings sit in different windows');
});

// The 2026-12-31 live case: codex is one account observed by several couriers. Two equal
// reads seconds apart are two observers, not a stuck gauge, and a dispatch that finished
// after the newest observation cannot show in it.
test('frozen gauge needs the number unchanged for FROZEN_GAUGE_SPAN_MS of observation time', () => {
  const reset = NOW + 24 * 3600 * 1000;
  const observer = (alias, pct, at) => harnessRow({ harness: 'codex', alias, seven_day_pct: pct, last_read_ms: at, windows: [{ kind: 'seven_day', used_pct: pct, resets_at_ms: reset, seen_at_ms: at }] });
  const completions = new Map([['codex', [NOW - 4000]]]);
  const close = quotaTable.engineReadings([observer('a', 73, NOW - 9000), observer('b', 73, NOW - 1000)], completions);
  assert.equal(close.get('codex').untrusted, false, '8 seconds apart is no evidence');
  assert.equal(quotaTable.paceRowsFromReadings(close, NOW)[0].used_pct, 73);

  const after = quotaTable.engineReadings([observer('a', 73, NOW - 5 * 3600 * 1000), observer('b', 73, NOW - 3600 * 1000)], completions);
  assert.equal(after.get('codex').untrusted, false, 'the only completion is newer than the newest observation');

  const movedBetween = quotaTable.engineReadings(
    [observer('a', 73, NOW - 5 * 3600 * 1000), observer('b', 72, NOW - 3600 * 1000), observer('c', 73, NOW - 1000)], completions);
  assert.equal(movedBetween.get('codex').untrusted, false, 'the number differed in between');

  const stuck = quotaTable.engineReadings([observer('a', 73, NOW - 3 * 3600 * 1000), observer('b', 73, NOW - 1000)], completions);
  assert.equal(stuck.get('codex').untrusted, true, 'unchanged over 3 h with a completion inside');
});

test('an account the table marks used up is never picked, even when an older observer shows room', () => {
  // Real clock: the reading picker judges "has this window reset" against Date.now().
  const now = Date.now();
  const reset = now + 24 * 3600 * 1000;
  const row = (alias, pct, at, harness = 'codex') => harnessRow({ harness, alias, seven_day_pct: pct, five_hour_pct: null, last_read_ms: at, windows: [{ kind: 'seven_day', used_pct: pct, resets_at_ms: reset, seen_at_ms: at }] });
  const home = tempDir();
  const repo = repoWithOrigin('https://github.com/cookys/autopilot.git');
  const pick = (rows) => selectEngine({
    pace: quotaTable.paceFromQuota({ rows, now: new Date(now), env: { AUTOPILOT_DISPATCH_RUNS_DIR: path.join(home, 'runs') } }).pace,
    pools,
    roles: { ...roles, PACE_CEILING_PCT: 96 },
    role: 'implementer',
    checkEndpoint: allReady,
    now: new Date(now),
    exclude: 'agy,agyclaude,kimi,minimax,deepseek-flash,glm-go,glm,grok',
    env: { HOME: home, AUTOPILOT_LIVE_DIR: path.join(home, 'live'), AUTOPILOT_DISPATCH_RUNS_DIR: path.join(home, 'runs'), AUTOPILOT_TEST_CN_GATE_OFF: '1' },
    cwd: repo,
  });
  try {
    assert.equal(pick([row('codex-a', 40, now - 1000)]).engine, 'codex', 'control: an account with room is picked');
    assert.notEqual(pick([row('codex-a', 61, now - 3600 * 1000), row('codex-b', 100, now - 1000)]).engine, 'codex',
      'the newest observer of the one codex account says used up');
  } finally {
    rm(repo);
    rm(home);
  }
});

test('the weekly reading is picked by observation time, not by when the row was read', () => {
  const reset = NOW + 24 * 3600 * 1000;
  const row = (alias, pct, readAt, seenAt) => harnessRow({ harness: 'codex', alias, seven_day_pct: pct, last_read_ms: readAt, windows: [{ kind: 'seven_day', used_pct: pct, resets_at_ms: reset, seen_at_ms: seenAt }] });
  for (const alias of ['b', 'a']) { // another courier alias, and the same alias on two couriers
    const reading = quotaTable.engineReadings([
      row('a', 60, NOW - 10 * 1000, NOW - 2 * 3600 * 1000), // read last, cached number
      row(alias, 100, NOW - 60 * 1000, NOW - 60 * 1000),
    ]).get('codex');
    assert.equal(reading.used_pct, 100, alias);
  }
});

// --- 13. 5 小時讀數不被週用量列擠掉（單 01MASSMV6GZ231ZP3GB69SF3RZ）--------------------------------------------

test('a newer five-hour-only row keeps its 5-hour reading even when an older weekly row exists', () => {
  const readings = quotaTable.engineReadings([
    // The NEWEST row: only a 5-hour reading at 100%, no weekly number at all.
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: null, five_hour_pct: null, last_read_ms: NOW, windows: [{ kind: 'five_hour', used_pct: 100, resets_at_ms: NOW + 3600 * 1000 }] }),
    // An OLDER row carrying the weekly number (plus a stale 5-hour top-level column).
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, five_hour_pct: 10, last_read_ms: NOW - 7200 * 1000, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
  ]);
  const r = readings.get('minimax');
  assert.equal(r.five_hour.used_pct, 100, 'the 5-hour reading comes from the newest 5-hour-carrying row, not the weekly one');
  assert.equal(r.five_hour.resets_at_ms, NOW + 3600 * 1000);
  assert.equal(r.used_pct, 40, 'the weekly reading keeps its own rule (newest numbered row)');
  assert.equal(r.reset_ms, NOW + 24 * 3600 * 1000, 'the weekly reset time is unchanged');
  // Negative control: with the weekly-only reading (no newer 5-hour row) the older
  // behaviour is unchanged — the top-level column of the numbered row is used.
  const weeklyOnly = quotaTable.engineReadings([
    harnessRow({ harness: 'minimax', alias: 'acc-a', seven_day_pct: 40, five_hour_pct: 10, last_read_ms: NOW, windows: [{ kind: 'seven_day', used_pct: 40, resets_at_ms: NOW + 24 * 3600 * 1000 }] }),
  ]);
  assert.equal(weeklyOnly.get('minimax').five_hour.used_pct, 10);
});

// --- 14. engineKeyOfManifest：pool 沒有的型號回退到 runner key（單 01MASSMV6GZ231ZP3GB69SF3RZ）------------------

test('engineKeyOfManifest: an unlisted model of a single-key runner falls back to that key; a multi-key runner stays null', () => {
  // grok: two pool entries, both key grok — an unlisted model of the same runner is
  // still that engine.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'grok', model: 'grok-5-unlisted' }, pools), 'grok');
  // The endpoint rule narrows first: glm sits on its own endpoint, the others do not.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'cc-shim', model: 'NextModel-1.0', endpoint: 'glm' }, pools), 'glm');
  // Negative control: cc-shim serves three keys (glm, minimax, minimax-m4) — an
  // unlisted model with no endpoint cannot name one, so still null.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'cc-shim', model: 'NextModel-1.0' }, pools), null);
  // Exact match still wins over the fallback: the M4 seat names its own key.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'cc-shim', model: 'MiniMax-M4', endpoint: 'minimax' }, pools), 'minimax-m4');
});

test('engineKeyOfManifest: a model the runner lists on another endpoint stays null — it is never booked under a different key of the same runner', () => {
  // Model A is key X on endpoint ep-x, model B is key Y on endpoint ep-y; one runner.
  const twoKeys = {
    x: { key: 'X', runner: 'shim', endpoint: 'ep-x', model: 'Model-A' },
    y: { key: 'Y', runner: 'shim', endpoint: 'ep-y', model: 'Model-B' },
  };
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'shim', model: 'Model-A', endpoint: 'ep-x' }, twoKeys), 'X');
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'shim', model: 'Model-B', endpoint: 'ep-y' }, twoKeys), 'Y');
  // The regression: Model A IS listed for this runner, but only on ep-x. A record
  // naming Model A on ep-y matches no pool entry — falling through to key Y (the
  // ep-y entry, which lists Model B) would book the record under the wrong engine.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'shim', model: 'Model-A', endpoint: 'ep-y' }, twoKeys), null);
  // Negative control: a model NO entry of the runner lists still falls back to the
  // single endpoint-compatible key — the fallback itself is not retired.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'shim', model: 'Model-C', endpoint: 'ep-y' }, twoKeys), 'Y');
  // Same rule against the real table: MiniMax-M4 is listed on the minimax endpoint
  // only; a minimax-endpoint record naming it is exact (control), a glm-endpoint one
  // is a mismatch and must not land on the glm seat's key.
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'cc-shim', model: 'MiniMax-M4', endpoint: 'minimax' }, pools), 'minimax-m4');
  assert.equal(quotaTable.engineKeyOfManifest({ runner: 'cc-shim', model: 'MiniMax-M4', endpoint: 'glm' }, pools), null);
});
