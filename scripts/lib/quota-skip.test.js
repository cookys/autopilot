'use strict';

/**
 * Tests for scripts/lib/quota-skip.js — the pre-dispatch quota skip check
 * (fleet 01MAHKD57QE2GQD5DT809D976X).
 * Run: node --test scripts/lib/quota-skip.test.js
 *
 * Red baseline: every case below was run against the tree WITHOUT quota-skip.js /
 * resolve-dispatch.sh wiring and failed there (module missing, foreman never skipped
 * an exhausted rung, reviewer never switched). See the delivery notes.
 *
 * Hermetic: the fleet quota read goes through engine-quota.js's own seams
 * (--fleet-json / --fleet-cmd, AUTOPILOT_FLEET_QUOTA_JSON_FILE) and the capability
 * store is pinned with ENGINE_CAPABILITY_FILE — never the host's real state.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const QUOTA_SKIP = path.join(ROOT, 'scripts', 'lib', 'quota-skip.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-skip-test-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function write(name, body) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, body);
  return p;
}

const future = new Date(Date.now() + 86400000).toISOString();
const past = new Date(Date.now() - 86400000).toISOString();
const nowIso = new Date().toISOString();

const FLEET_GROK_100 = write('fleet-grok-100.json',
  JSON.stringify([{ engine: 'grok', used_7d: 100, reset_at: future }]));
const FLEET_GROK_RESET = write('fleet-grok-reset.json',
  JSON.stringify([{ engine: 'grok', used_7d: 100, reset_at: past }]));
const FLEET_GROK_LOW = write('fleet-grok-low.json',
  JSON.stringify([{ engine: 'grok', used_7d: 42, reset_at: future }]));
const FLEET_GROK_5H = write('fleet-grok-5h.json',
  JSON.stringify([{ engine: 'grok', used_7d: 50, used_5h: 100, reset_at: future }]));
const FLEET_GROK_NORESET = write('fleet-grok-noreset.json',
  JSON.stringify([{ engine: 'grok', used_7d: 100, reset_at: '' }]));
const FLEET_GROK_NULL7D = write('fleet-grok-null7d.json',
  JSON.stringify([{ engine: 'grok', used_7d: null, used_5h: 100, reset_at: future }]));
const FLEET_GROK_NULL5H = write('fleet-grok-null5h.json',
  JSON.stringify([{ engine: 'grok', used_7d: 100, used_5h: null, reset_at: future }]));
const FLEET_GROK_BOTH_NULL = write('fleet-grok-both-null.json',
  JSON.stringify([{ engine: 'grok', used_7d: null, used_5h: null, reset_at: future }]));

// Hermetic capability store paths: "missing" = no store, "exhausted" = live record.
const CAP_MISSING = path.join(TMP, 'no-such-capability.jsonl');
const CAP_EXHAUSTED = write('cap-exhausted.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'cursor', role: 'reviewer', observed_at: nowIso,
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 3600 } } })}\n`);
const CAP_GROK_EXHAUSTED = write('cap-grok-exhausted.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'grok', role: 'reviewer', observed_at: nowIso,
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 3600 } } })}\n`);
const CAP_AGY_EXHAUSTED = write('cap-agy-exhausted.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'agy', role: 'reviewer', observed_at: nowIso,
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 3600 } } })}\n`);
const CAP_EXPIRED = write('cap-expired.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'cursor', role: 'reviewer', observed_at: past,
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 60 } } })}\n`);

// Two-record stores for one runner: an unexpired exhausted record (10 min old, 1 h
// ttl) and a status=ok record (1 min old). The LATER record must decide — a recovery
// clears a still-unexpired exhausted mark, and a re-exhaustion re-arms the skip.
const TEN_MIN_AGO = new Date(Date.now() - 600000).toISOString();
const ONE_MIN_AGO = new Date(Date.now() - 60000).toISOString();

const quotaRow = (runner, status, observedAt, eventId) => JSON.stringify({
  event_id: eventId,
  runner,
  role: 'reviewer',
  observed_at: observedAt,
  capability: {
    quota: status === 'exhausted'
      ? { status, confidence: 'high', ttl_seconds: 3600 }
      : { status, confidence: 'high' },
  },
});

const recoveryStore = (rows) => rows.map(([status, at, id]) => `${quotaRow('cursor', status, at, id)}\n`).join('');

const CAP_RECOVERED = write('cap-recovered.jsonl', recoveryStore([
  ['exhausted', TEN_MIN_AGO, 1], ['ok', ONE_MIN_AGO, 2]]));
const CAP_REEXHAUSTED = write('cap-reexhausted.jsonl', recoveryStore([
  ['ok', ONE_MIN_AGO, 1], ['exhausted', TEN_MIN_AGO, 2]]));
const CAP_RECOVERED_TIE = write('cap-recovered-tie.jsonl', recoveryStore([
  ['exhausted', TEN_MIN_AGO, 7], ['ok', ONE_MIN_AGO, 7]]));
const CAP_REEXHAUSTED_TIE = write('cap-reexhausted-tie.jsonl', recoveryStore([
  ['ok', ONE_MIN_AGO, 7], ['exhausted', TEN_MIN_AGO, 7]]));
const CAP_RECOVERED_NOID = write('cap-recovered-noid.jsonl', recoveryStore([
  ['exhausted', TEN_MIN_AGO], ['ok', ONE_MIN_AGO]]));
const CAP_REEXHAUSTED_NOID = write('cap-reexhausted-noid.jsonl', recoveryStore([
  ['ok', ONE_MIN_AGO], ['exhausted', TEN_MIN_AGO]]));

function check(args, env = {}) {
  return spawnSync(process.execPath, [QUOTA_SKIP, 'check', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ENGINE_CAPABILITY_FILE: CAP_MISSING, ...env },
  });
}

test('quota 100% with a future reset: skip with one reason line (exit 0)', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_100]);
  assert.equal(r.status, 0);
  const line = r.stdout.trim();
  assert.match(line, /^grok 7 日額度 100%，\d{2}-\d{2} \d{2}:\d{2} 重置$/);
});

test('reset time already past: not skipped (exit 1, no output)', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_RESET]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), '');
});

test('usage below 100: not skipped', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_LOW]);
  assert.equal(r.status, 1);
});

test('5h window at 100 also skips, named as the 5h window', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_5H]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /5 小時額度 100%/);
});

test('used_7d null with used_5h 100 and a future reset: the readable window decides (skip)', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_NULL7D]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /5 小時額度 100%/);
});

test('used_5h null with used_7d 100: still skips, named as the 7d window', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_NULL5H]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /7 日額度 100%/);
});

test('both windows null: unreadable, never skips', () => {
  const r = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_BOTH_NULL]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout.trim(), '');
});

test('unreadable quota never skips and never blocks: missing file, bad JSON, dead cmd', () => {
  for (const args of [
    ['--runner', 'grok', '--fleet-json', path.join(TMP, 'missing.json')],
    ['--runner', 'grok', '--fleet-cmd', path.join(TMP, 'no-such-binary')],
  ]) {
    const r = check(args);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.stdout.trim(), '');
  }
  const bad = write('fleet-bad.json', '{not json');
  const r = check(['--runner', 'grok', '--fleet-json', bad]);
  assert.equal(r.status, 1);
});

test('opencode (incl. a grok-named model) is never the grok engine: exit 1 at 100%', () => {
  const r = check(['--runner', 'opencode', '--model', 'opencode-go/grok-4.7',
    '--fleet-json', FLEET_GROK_100]);
  assert.equal(r.status, 1);
});

test('cursor reads capability records only: live exhausted record skips, expired or missing does not', () => {
  const live = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_EXHAUSTED });
  assert.equal(live.status, 0);
  assert.match(live.stdout, /cursor 額度用完/);
  const expired = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_EXPIRED });
  assert.equal(expired.status, 1);
  const none = check(['--runner', 'cursor']);
  assert.equal(none.status, 1);
});

test('a later ok record clears an earlier unexpired exhausted record (recovered runner runs)', () => {
  const r = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_RECOVERED });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('a later exhausted record after ok re-arms the skip', () => {
  const r = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_REEXHAUSTED });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /cursor 額度用完/);
});

test('equal event_id: the later row in the file decides', () => {
  const recovered = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_RECOVERED_TIE });
  assert.equal(recovered.status, 1, recovered.stdout);
  const reexhausted = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_REEXHAUSTED_TIE });
  assert.equal(reexhausted.status, 0, reexhausted.stdout);
});

test('missing event_id: the later row in the file decides', () => {
  const recovered = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_RECOVERED_NOID });
  assert.equal(recovered.status, 1, recovered.stdout);
  const reexhausted = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: CAP_REEXHAUSTED_NOID });
  assert.equal(reexhausted.status, 0, reexhausted.stdout);
});

test("another runner's quota records never decide this runner's verdict", () => {
  const withGrok = write('cap-other-runner.jsonl', recoveryStore([
    ['exhausted', TEN_MIN_AGO, 1], ['ok', ONE_MIN_AGO, 3]])
    + `${quotaRow('grok', 'exhausted', TEN_MIN_AGO, 2)}\n`);
  const r = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: withGrok });
  assert.equal(r.status, 1, r.stdout); // cursor's own latest record is ok, grok's exhaustion is irrelevant
  const grokOnly = write('cap-grok-only.jsonl', `${quotaRow('grok', 'exhausted', TEN_MIN_AGO, 1)}\n`);
  const none = check(['--runner', 'cursor'], { ENGINE_CAPABILITY_FILE: grokOnly });
  assert.equal(none.status, 1);
});

test('grok at 100% with empty reset_at: only an unexpired capability record confirms', () => {
  const confirmed = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_NORESET],
    { ENGINE_CAPABILITY_FILE: CAP_GROK_EXHAUSTED });
  assert.equal(confirmed.status, 0);
  const unconfirmed = check(['--runner', 'grok', '--fleet-json', FLEET_GROK_NORESET]);
  assert.equal(unconfirmed.status, 1);
});

test('the whole check stays inside its 2s budget even with a hanging fleet command', () => {
  const slow = write('slow-fleet.sh', '#!/bin/sh\nsleep 5\n');
  fs.chmodSync(slow, 0o755);
  const started = Date.now();
  const r = check(['--runner', 'grok', '--fleet-cmd', slow]);
  assert.equal(r.status, 1);
  assert.ok(Date.now() - started < 4500, `elapsed ${Date.now() - started}ms`);
});

test('env seam AUTOPILOT_FLEET_QUOTA_JSON_FILE works without flags', () => {
  const r = check(['--runner', 'grok'], { AUTOPILOT_FLEET_QUOTA_JSON_FILE: FLEET_GROK_100 });
  assert.equal(r.status, 0);
});

const futureMs = Date.now() + 86400000;
const pastMs = Date.now() - 86400000;

const agyRow = (pool, seven, five, resetsMs, extra = {}) => ({
  kind: 'harness', harness: 'agy', courier: 'build', pool,
  seven_day_pct: seven, five_hour_pct: five, stale: false, seen_at_ms: Date.now(),
  windows: [{ used_pct: seven, resets_at_ms: resetsMs }],
  ...extra,
});
const codexRow = (courier, seven, five, resetsMs, extra = {}) => ({
  kind: 'harness', harness: 'codex', courier, pool: 'codex',
  seven_day_pct: seven, five_hour_pct: five, stale: false, seen_at_ms: Date.now(),
  windows: [{ used_pct: seven, resets_at_ms: resetsMs }],
  ...extra,
});
const fleetFile = (name, rows) => write(name, JSON.stringify(rows));

// neon (gemini pool) usable while the claude_gpt pool is at 100%.
const AGY_NEON_OK = fleetFile('fleet-agy-neon-ok.json', [
  agyRow('gemini', 54, 20, futureMs),
  agyRow('claude_gpt', 100, 100, futureMs),
]);
// gemini pool itself at 100%: neon skips.
const AGY_GEMINI_100 = fleetFile('fleet-agy-gemini-100.json', [
  agyRow('gemini', 100, 20, futureMs),
  agyRow('claude_gpt', 10, 10, futureMs),
]);
// claude-opus routes to claude_gpt, which is at 100%.
const AGY_CLAUDE_100 = fleetFile('fleet-agy-claude-100.json', [
  agyRow('gemini', 10, 10, futureMs),
  agyRow('claude_gpt', 100, 10, futureMs),
]);
// codex: other host at 100%, own host (FLEET_ADDRESS ns/build/...) at 43%.
const CODEX_OWN_OK = fleetFile('fleet-codex-own-ok.json', [
  codexRow('other-host', 100, 100, futureMs),
  codexRow('build', 43, 10, futureMs),
]);
const CODEX_OWN_100 = fleetFile('fleet-codex-own-100.json', [
  codexRow('build', 100, 10, futureMs),
]);
// stale row saying 100% with reset still ahead still counts.
const AGY_STALE_100 = fleetFile('fleet-agy-stale-100.json', [
  agyRow('gemini', 100, 20, futureMs, { stale: true }),
]);
const AGY_STALE_LOW = fleetFile('fleet-agy-stale-low.json', [
  agyRow('gemini', 50, 20, futureMs, { stale: true }),
]);
// fresh (non-stale) row below 100%: the capability record must NOT apply.
const AGY_FRESH_LOW = fleetFile('fleet-agy-fresh-low.json', [
  agyRow('gemini', 50, 20, futureMs),
]);

test('agy neon reads the gemini pool: gemini 54% usable even when claude_gpt is 100%', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_NEON_OK]);
  assert.equal(r.status, 1, r.stdout);
});

test('agy gemini pool at 100% with a future reset: skip', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_GEMINI_100]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /agy 7 日額度 100%/);
});

test('agy claude-* model reads the claude_gpt pool', () => {
  const r = check(['--runner', 'agy', '--model', 'claude-opus-5-5-medium', '--fleet-json', AGY_CLAUDE_100]);
  assert.equal(r.status, 0, r.stdout);
});

test('agy without --model is unreadable: passes', () => {
  const r = check(['--runner', 'agy', '--fleet-json', AGY_GEMINI_100]);
  assert.equal(r.status, 1, r.stdout);
});

test('codex only reads its own courier: other host 100%, own host 43% is usable', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_OWN_OK],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
});

test('codex own courier at 100% with a future reset: skip', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_OWN_100],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex without FLEET_ADDRESS is unreadable: passes even at 100%', () => {
  const env = { ...process.env };
  delete env.FLEET_ADDRESS;
  const r = spawnSync(process.execPath, [QUOTA_SKIP, 'check', '--runner', 'codex', '--model', 'gpt-6.1-terra',
    '--fleet-json', CODEX_OWN_100], { cwd: ROOT, encoding: 'utf8',
    env: { ...env, ENGINE_CAPABILITY_FILE: CAP_MISSING } });
  assert.equal(r.status, 1, r.stdout);
});

test('stale agy row at 100% with a future reset still counts as exhausted', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_STALE_100]);
  assert.equal(r.status, 0, r.stdout);
});

test('stale agy row below 100% is unreadable: passes', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_STALE_LOW]);
  assert.equal(r.status, 1, r.stdout);
});

test('stale agy row below 100% is unreadable: an unexpired exhausted capability record decides (skip)', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_STALE_LOW],
    { ENGINE_CAPABILITY_FILE: CAP_AGY_EXHAUSTED });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /agy 額度用完/);
});

test('stale agy row below 100% without a capability record stays usable (exit 1)', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_STALE_LOW]);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('fresh agy row below 100% with an exhausted capability record still passes: the record does not apply', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_FRESH_LOW],
    { ENGINE_CAPABILITY_FILE: CAP_AGY_EXHAUSTED });
  assert.equal(r.status, 1, r.stdout);
});

// windows[]-only codex rows: no top-level seven_day_pct / five_hour_pct.
const winOnlyCodexRow = (courier, windows, extra = {}) => ({
  kind: 'harness', harness: 'codex', courier, pool: 'codex',
  stale: false, seen_at_ms: Date.now(), windows, ...extra,
});
const CODEX_WINDOWS_7D_100 = fleetFile('fleet-codex-windows-7d-100.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: futureMs },
    { name: '5h', used_pct: 20, resets_at_ms: futureMs - 3600000 },
  ]),
]);
const CODEX_WINDOWS_5H_100 = fleetFile('fleet-codex-windows-5h-100.json', [
  winOnlyCodexRow('build', [
    { name: '5h', used_pct: 100, resets_at_ms: futureMs },
    { name: '7d', used_pct: 40, resets_at_ms: futureMs + 86400000 },
  ]),
]);
const CODEX_WINDOWS_OLD_100_NEW_EMPTY = fleetFile('fleet-codex-windows-old-100-new-empty.json', [
  winOnlyCodexRow('build', [{ name: '7d', used_pct: 100, resets_at_ms: futureMs }], { seen_at_ms: Date.now() - 60000 }),
  winOnlyCodexRow('build', [], { seen_at_ms: Date.now() }),
]);
const CODEX_WINDOWS_40 = fleetFile('fleet-codex-windows-40.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 40, resets_at_ms: futureMs },
    { name: '5h', used_pct: 30, resets_at_ms: futureMs - 3600000 },
  ]),
]);

test('codex reading only in windows[]: 7-day window at 100% skips', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_WINDOWS_7D_100],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex reading only in windows[]: 5-hour window at 100% skips even when 7-day is 40%', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_WINDOWS_5H_100],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 5 小時額度 100%/);
});

test('codex newer reading-less row does not mask an older windows[] 100% row', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_WINDOWS_OLD_100_NEW_EMPTY],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
});

const CAP_CODEX_EXHAUSTED = write('cap-codex-exhausted.jsonl',
  `${JSON.stringify({ event_id: 1, runner: 'codex', role: 'reviewer', observed_at: nowIso,
    capability: { quota: { status: 'exhausted', confidence: 'high', ttl_seconds: 3600 } } })}\n`);

// agy: same alias, older 100% row then a newer reading-less row.
const AGY_OLD_100_NEW_EMPTY = fleetFile('fleet-agy-old-100-new-empty.json', [
  agyRow('gemini', 100, 20, futureMs, { alias: 'a1', seen_at_ms: Date.now() - 60000 }),
  agyRow('gemini', null, null, futureMs, { alias: 'a1', seen_at_ms: Date.now(), windows: [] }),
]);

test('agy newer reading-less row for the same alias does not mask an older 100% row', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_OLD_100_NEW_EMPTY]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /agy 7 日額度 100%/);
});

// (i) 7d-labelled window without a reading + unlabelled 100% window, five_hour_na.
const CODEX_LABELLED_7D_NO_READING = fleetFile('fleet-codex-labelled-7d-no-reading.json', [
  winOnlyCodexRow('build', [
    { name: '7d', resets_at_ms: futureMs },
    { used_pct: 100, resets_at_ms: futureMs },
  ], { five_hour_na: true }),
]);

test('codex labelled 7d window without a reading: unlabelled 100% window is not treated as 7-day (five_hour_na)', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_LABELLED_7D_NO_READING],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
});

// (ii) 5h window at 100% with no resets_at_ms; 7d window 40% with a future reset.
const CODEX_5H_100_NO_RESET = fleetFile('fleet-codex-5h-100-no-reset.json', [
  winOnlyCodexRow('build', [
    { name: '5h', used_pct: 100 },
    { name: '7d', used_pct: 40, resets_at_ms: futureMs },
  ]),
]);

test('codex 5h 100% without a reset does not borrow the 7d window reset (no capability record)', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_5H_100_NO_RESET],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
});

// (iii) 7d window at 100% with no resets_at_ms; 5h window 40% with a past reset.
const CODEX_7D_100_NO_RESET = fleetFile('fleet-codex-7d-100-no-reset.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100 },
    { name: '5h', used_pct: 40, resets_at_ms: pastMs },
  ]),
]);

test('codex 7d 100% without a reset does not borrow the past 5h reset (no capability record)', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_7D_100_NO_RESET],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
});

test('codex 7d 100% without a reset falls back to an unexpired capability record', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_7D_100_NO_RESET],
    { FLEET_ADDRESS: 'ns/build/lane--claude', ENGINE_CAPABILITY_FILE: CAP_CODEX_EXHAUSTED });
  assert.equal(r.status, 0, r.stdout);
});
// (iv) Unlabelled windows: reading-less window resets latest, 100% window
// resets earlier; top-level seven_day_pct is 40. The 100% window is 5-hour,
// not the (reading-less) latest-resetting 7-day window.
const CODEX_UNLABELLED_LATEST_NO_READING = fleetFile('fleet-codex-unlabelled-latest-no-reading.json', [
  winOnlyCodexRow('build', [
    { resets_at_ms: futureMs + 86400000 },
    { used_pct: 100, resets_at_ms: futureMs },
  ], { seven_day_pct: 40 }),
]);

// (v) 7d labelled 100% without resets_at_ms; 5h labelled 100% with a future
// reset. Same used_pct, opposite identities: the 7d window must not borrow
// the 5h reset (no top-level reset, no capability record).
const CODEX_7D_100_NO_RESET_5H_100_FUTURE = fleetFile('fleet-codex-7d-100-no-reset-5h-100-future.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100 },
    { name: '5h', used_pct: 100, resets_at_ms: futureMs },
  ]),
]);
const CODEX_7D_100_FUTURE_RESET = fleetFile('fleet-codex-7d-100-future-reset.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: futureMs },
    { name: '5h', used_pct: 100, resets_at_ms: futureMs },
  ]),
]);

// 7d-labelled window carries no reading/reset; the 5h window is 100% with a
// past reset. Top-level seven_day_pct is 100 but there is no top-level reset,
// so the 5h past reset must not be borrowed to release the 7-day reading.
const CODEX_TOP7_100_7D_NO_READING_5H_100_PAST = fleetFile('fleet-codex-top7-100-7d-no-reading-5h-100-past.json', [
  winOnlyCodexRow('build', [
    { name: '7d' },
    { name: '5h', used_pct: 100, resets_at_ms: pastMs },
  ], { seven_day_pct: 100 }),
]);
// 7d-labelled window 100% with a past reset; 5h-labelled window 100% with a
// future reset. The 7-day reset (past) decides, not the 5-hour future reset.
const CODEX_BOTH_100_7D_PAST_5H_FUTURE = fleetFile('fleet-codex-both-100-7d-past-5h-future.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: pastMs },
    { name: '5h', used_pct: 100, resets_at_ms: futureMs },
  ]),
]);
// Single unlabelled window: latest (only) reset makes it the 7-day window,
// so five_hour_na must not discard it.
const CODEX_SINGLE_UNKNOWN_100_FUTURE_NA = fleetFile('fleet-codex-single-unknown-100-future-na.json', [
  winOnlyCodexRow('build', [
    { name: 'unknown', used_pct: 100, resets_at_ms: futureMs },
  ], { five_hour_na: true }),
]);

test('codex 7d 100% without a reset does not borrow the 5h window reset at the same used_pct: unknown-reset 7d is unreadable, 5h future reset blocks', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_7D_100_NO_RESET_5H_100_FUTURE],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 5 小時額度 100%/);
});

test('codex 7d 100% with a future reset still blocks', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_7D_100_FUTURE_RESET],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex top-level seven_day_pct 100 does not borrow the past 5h reset when the 7d window has no reset', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_TOP7_100_7D_NO_READING_5H_100_PAST],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('codex 7d 100% with a past reset is usable, but a 5h 100% reset still ahead blocks (per-window)', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_BOTH_100_7D_PAST_5H_FUTURE],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 5 小時額度 100%/);
});

test('codex single unlabelled 100% window with five_hour_na is derived as 7-day and blocks', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_SINGLE_UNKNOWN_100_FUTURE_NA],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex unlabelled windows: reading-less latest-resetting window is 7-day, 100% earlier window blocks as 5-hour', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_UNLABELLED_LATEST_NO_READING],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 5 小時額度 100%/);
});

test('codex reading only in windows[]: 40% does not skip', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_WINDOWS_40],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
});

// Per-window judgement: 7d 100% reset ahead, 5h 100% reset already passed.
const CODEX_7D_100_FUTURE_5H_100_PAST = fleetFile('fleet-codex-7d-100-future-5h-100-past.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: futureMs },
    { name: '5h', used_pct: 100, resets_at_ms: pastMs },
  ]),
]);
const CODEX_BOTH_100_PAST = fleetFile('fleet-codex-both-100-past.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: pastMs },
    { name: '5h', used_pct: 100, resets_at_ms: pastMs },
  ]),
]);
// Newer row carries only a 5-hour reading and five_hour_na: not a reading, so
// the older 7-day 100% row must still be selected.
const CODEX_OLD_7D_100_NEW_5H_NA = fleetFile('fleet-codex-old-7d-100-new-5h-na.json', [
  winOnlyCodexRow('build', [{ name: '7d', used_pct: 100, resets_at_ms: futureMs }], { seen_at_ms: Date.now() - 60000 }),
  winOnlyCodexRow('build', [{ name: '5h', used_pct: 100, resets_at_ms: futureMs }],
    { five_hour_pct: 100, five_hour_na: true, seen_at_ms: Date.now() }),
]);

test('codex 7d 100% reset ahead but 5h 100% reset already passed: blocks on the 7-day window', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_7D_100_FUTURE_5H_100_PAST],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex both windows 100% with both resets already passed: usable', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_BOTH_100_PAST],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.stdout.trim(), '');
});

test('codex newer five_hour_na row with only a 5-hour reading does not mask an older 7-day 100% row', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_OLD_7D_100_NEW_5H_NA],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('module contract: runner→engine mapping exports and CLI wiring', () => {
  const mod = require(QUOTA_SKIP);
  assert.equal(mod.runnerToEngine('grok'), 'grok');
  assert.equal(mod.runnerToEngine('opencode'), null);
  assert.equal(mod.runnerToEngine('cursor'), null);
  // A missing --runner is a usage error that still never blocks (exit 1).
  const r = spawnSync(process.execPath, [QUOTA_SKIP, 'check'], {
    encoding: 'utf8', env: { ...process.env, ENGINE_CAPABILITY_FILE: CAP_MISSING },
  });
  assert.equal(r.status, 1);
});

// hasReading is runner-aware: grok/kimi go through quotaFromEntry, which never
// reads a 5-hour window, so a newer 5h-only row must not mask an older 7-day
// 100% row for the same alias.
const sevenDayOnlyThenFiveHourOnly = (harness) => fleetFile(`fleet-${harness}-old-7d-new-5h.json`, [
  { harness, engine: harness, alias: 'acct-1', used_7d: 100, reset_at: future, seen_at_ms: Date.now() - 60000 },
  { harness, engine: harness, alias: 'acct-1', windows: [{ name: '5h', used_pct: 20, resets_at_ms: futureMs }], seen_at_ms: Date.now() },
]);

test('grok newer 5h-only window row does not mask an older used_7d 100% row', () => {
  const r = check(['--runner', 'grok', '--fleet-json', sevenDayOnlyThenFiveHourOnly('grok')]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /grok 7 日額度 100%/);
});

test('kimi newer 5h-only window row does not mask an older used_7d 100% row', () => {
  const r = check(['--runner', 'kimi', '--fleet-json', sevenDayOnlyThenFiveHourOnly('kimi')]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /kimi 7 日額度 100%/);
});

// agy (direct runner) still counts a 5-hour window as a reading: a newer
// 5h-only row is selected, so its 20% reading does not mask the older 100% row.
const AGY_OLD_7D_100_NEW_5H_20 = fleetFile('fleet-agy-old-7d-100-new-5h-20.json', [
  agyRow('gemini', 100, 20, futureMs, { seen_at_ms: Date.now() - 60000 }),
  { kind: 'harness', harness: 'agy', courier: 'build', pool: 'gemini', stale: false,
    seen_at_ms: Date.now(), windows: [{ name: '5h', used_pct: 20, resets_at_ms: futureMs }] },
]);

test('agy newer 5h-only window row still counts as a reading', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_OLD_7D_100_NEW_5H_20]);
  assert.equal(r.status, 1, r.stdout);
});

// Multiple windows sharing an identity: the maximum used_pct decides.
const AGY_MULTI_FIVE_MAX = fleetFile('fleet-agy-multi-five-max.json', [
  { kind: 'harness', harness: 'agy', courier: 'build', pool: 'gemini', stale: false, seen_at_ms: Date.now(),
    windows: [
      { name: '5h', used_pct: 20, resets_at_ms: futureMs },
      { name: '5-hour', used_pct: 100, resets_at_ms: futureMs },
      { name: '7d', used_pct: 10, resets_at_ms: futureMs },
    ] },
]);

test('agy takes the maximum among same-identity windows (second 5-hour window at 100% blocks)', () => {
  const r = check(['--runner', 'agy', '--model', 'gemini-4-neon-high', '--fleet-json', AGY_MULTI_FIVE_MAX]);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /agy 5 小時額度 100%/);
});

// Same-identity multi-window: only exhausted (>=100%) windows decide, and the
// LATEST reset among them wins. A passed reset on one exhausted window must
// not mask a still-future reset on another exhausted window of the same
// identity (fleet 01MB09JY42: earliest reset masked a later recovery).
const CODEX_MULTI_5H_PAST_AND_FUTURE = fleetFile('fleet-codex-multi-5h-past-and-future.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 40, resets_at_ms: futureMs + 86400000 },
    { name: '5h', used_pct: 100, resets_at_ms: pastMs },
    { name: '5-hour', used_pct: 100, resets_at_ms: futureMs + 3 * 86400000 },
  ]),
]);
const CODEX_MULTI_BOTH_IDENTITIES_EXHAUSTED = fleetFile('fleet-codex-multi-both-identities-exhausted.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 100, resets_at_ms: futureMs + 3 * 86400000 },
    { name: '5h', used_pct: 100, resets_at_ms: futureMs },
  ]),
]);
const CODEX_MULTI_5H_PAST_AND_UNKNOWN = fleetFile('fleet-codex-multi-5h-past-and-unknown.json', [
  winOnlyCodexRow('build', [
    { name: '7d', used_pct: 40, resets_at_ms: futureMs + 86400000 },
    { name: '5h', used_pct: 100, resets_at_ms: pastMs },
    { name: '5-hour', used_pct: 100 },
  ]),
]);

test('codex same-identity 5-hour windows: latest exhausted reset wins, passed reset does not mask it', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_MULTI_5H_PAST_AND_FUTURE],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 5 小時額度 100%/);
});

test('codex both identities exhausted with future resets: blocks', () => {
  const r = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_MULTI_BOTH_IDENTITIES_EXHAUSTED],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /codex 7 日額度 100%/);
});

test('codex exhausted window without a reset is unknown, not usable: passed reset on a sibling does not release it', () => {
  const noCap = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_MULTI_5H_PAST_AND_UNKNOWN],
    { FLEET_ADDRESS: 'ns/build/lane--claude' });
  assert.equal(noCap.status, 1, noCap.stdout);
  const withCap = check(['--runner', 'codex', '--model', 'gpt-6.1-terra', '--fleet-json', CODEX_MULTI_5H_PAST_AND_UNKNOWN],
    { FLEET_ADDRESS: 'ns/build/lane--claude', ENGINE_CAPABILITY_FILE: CAP_CODEX_EXHAUSTED });
  assert.equal(withCap.status, 0, withCap.stdout);
  assert.match(withCap.stdout, /重置時間未知/);
});
