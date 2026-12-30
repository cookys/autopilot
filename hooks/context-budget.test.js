// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
/**
 * Tests for context-budget: pure lib (backward usage scan, tier decision) +
 * wrapper black-box (opt-in gating, fail-open, T1/T2 exit semantics).
 * Run: node --test hooks/context-budget.test.js
 *
 * Panel-finding regressions guarded here:
 * - MiniMax: a single JSONL line >64KB must not hide the last usage row
 *   (backward window growth, 5MB cap ⇒ null fail-open).
 * - Gemini: corrupt state ⇒ reset-and-continue, never a crash/block.
 * - MiniMax: T2 is an ESCALATED ADVISORY — since 2026-12 it is a PROMPT on exit 0 (never a block,
 *   Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ); T1 stays exit 0 (user-visible nudge only).
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const LIB = path.join(__dirname, 'context-budget-lib.js');
const HOOK = path.join(__dirname, 'context-budget.js');
const { readContextTokens, budgetDecision, trackNote, noteCovers } = require(LIB);

// Every temp dir this file makes is registered here and removed when the test process exits
// (also after failed assertions); BL-0140.
const madeDirs = [];
process.on('exit', () => {
  for (const d of madeDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
});
function mkTmp(base, prefix) {
  const d = fs.mkdtempSync(path.join(base, prefix));
  madeDirs.push(d);
  return d;
}

function tmpFile(lines) {
  const p = path.join(mkTmp(os.tmpdir(), 'ctxbud-'), 't.jsonl');
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

// `timestamp` (ISO string) is optional — it exercises the v2.36.1 live/transcript lag
// guard in context-budget.js (readContextUsage's row.timestamp vs the live file's
// written_at). Omitted, the row carries no timestamp (pre-P2 fixture behaviour).
const usageLine = (input, cacheRead, cacheCreate, out, timestamp) => JSON.stringify({
  type: 'assistant',
  message: { role: 'assistant', usage: {
    input_tokens: input, cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreate, output_tokens: out,
  } },
  ...(timestamp ? { timestamp } : {}),
});

test('readContextTokens: last assistant usage wins, trailing non-usage lines skipped', () => {
  const p = tmpFile([
    usageLine(100, 1000, 50, 10),
    usageLine(200, 2000, 60, 20),
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
  ]);
  assert.strictEqual(readContextTokens(p), 200 + 2000 + 60);
});

test('readContextTokens: usage hidden behind a >64KB single line is still found (window growth)', () => {
  const big = JSON.stringify({ type: 'user', message: { role: 'user', content: 'X'.repeat(80 * 1024) } });
  const p = tmpFile([usageLine(300, 3000, 70, 30), big]);
  assert.strictEqual(readContextTokens(p), 300 + 3000 + 70);
});

test('readContextTokens: no usage anywhere ⇒ null (fail-open)', () => {
  const p = tmpFile([JSON.stringify({ type: 'user', message: {} })]);
  assert.strictEqual(readContextTokens(p), null);
});

test('readContextTokens: missing file ⇒ null', () => {
  assert.strictEqual(readContextTokens('/nonexistent/nope.jsonl'), null);
});

test('readContextTokens: cap hit ⇒ null (fail-open), never a throw', () => {
  const big = JSON.stringify({ type: 'user', message: { role: 'user', content: 'X'.repeat(100 * 1024) } });
  const p = tmpFile([usageLine(1, 1, 1, 1), big]);
  assert.strictEqual(readContextTokens(p, { capBytes: 16 * 1024 }), null);
});

test('budgetDecision: below t1 ⇒ no fire', () => {
  const d = budgetDecision({ contextTokens: 50_000, calls: 30, lastT1Call: 0, lastT2Call: 0 },
    { t1: 100_000, t2: 150_000 });
  assert.strictEqual(d.tier, null);
});

test('budgetDecision: there is no T1 tier: between t1 and t2 nothing fires', () => {
  const d = budgetDecision({ contextTokens: 120_000, calls: 30 }, { t1: 100_000, t2: 150_000 });
  assert.deepStrictEqual(d, { tier: null, message: null });
  assert.strictEqual(budgetDecision({ contextTokens: 170_000, calls: 31 }, { t1: 100_000, t2: 0 }).tier, null);
});

test('budgetDecision: t2 outranks t1, refires per token step, message directs handoff', () => {
  const cfg = { t1: 100_000, t2: 150_000 };
  const d = budgetDecision({ contextTokens: 160_000, calls: 60, lastT1Context: 110_000 }, cfg);
  assert.strictEqual(d.tier, 't2');
  assert.match(d.message, /handoff/i);
  const throttled = budgetDecision({ contextTokens: 161_000, calls: 600, lastT1Context: 110_000, lastT2Context: 160_000 }, cfg);
  assert.strictEqual(throttled.tier, null);
  const refire = budgetDecision({ contextTokens: 210_000, calls: 61, lastT1Context: 110_000, lastT2Context: 160_000 }, cfg);
  assert.strictEqual(refire.tier, 't2');
});

test('budgetDecision: step 0 reminds on every call past the threshold; custom step honoured', () => {
  const every = budgetDecision({ contextTokens: 160_000, calls: 2, lastT2Context: 160_000 }, { t1: 100_000, t2: 150_000, step: 0 });
  assert.strictEqual(every.tier, 't2');
  const small = budgetDecision({ contextTokens: 170_000, calls: 2, lastT2Context: 160_000 }, { t1: 100_000, t2: 150_000, step: 10_000 });
  assert.strictEqual(small.tier, 't2');
  const big = budgetDecision({ contextTokens: 210_000, calls: 2, lastT2Context: 160_000 }, { t1: 100_000, t2: 150_000, step: 100_000 });
  assert.strictEqual(big.tier, null);
});

test('budgetDecision: a drop of >= step (compaction) starts a new reminder cycle', () => {
  const d = budgetDecision({ contextTokens: 155_000, calls: 2, lastT2Context: 400_000 }, { t1: 100_000, t2: 150_000 });
  assert.strictEqual(d.tier, 't2');
});

// ---- wrapper black-box ----

// Hermetic fleet seat (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01): a host that HAS a fleet seat
// must not leak into these tests — neither its identity (FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS
// resolve the seat with no spawn at all, flipping the fresh-grace whitelist paths) nor its real
// `fleet` binary (whoami and the restart/clear couriers spawn whatever `fleet` is on PATH, or
// FLEET_BIN). So runHook strips every seat variable the host carries — all FLEET_* plus the seat
// vars hooks/_shared/fleet-seat.js and hooks/lib/seat-auto-restart.js actually read — and puts
// this stub `fleet` at the FRONT of the child's PATH: it appends its argv to a log and exits 1,
// so any code path that still resolves `fleet` gets a deterministic, host-independent failure.
// Only the front of PATH changes: node and the system tools stay reachable. A test that passes
// its own PATH, or its own seat vars via freshEnv's `extra` (e.g. graceRun's FLEET_ADDRESS),
// overrides all of this — the test's own fixtures win.
const SEAT_ENV_KEYS = ['AUTOPILOT_FLEET_ADDRESS', 'AUTOPILOT_HANDOFF_CLEAR_WATCHDOG_S'];
// A temp path can legitimately contain an apostrophe (TMPDIR is whatever the host sets). Inside
// a single-quoted sh string the only special character is the quote itself, so embed it as
// '\'': close the quote, escaped quote, reopen. Without this an apostrophe in TMPDIR terminates
// the path early, the stub script fails to parse, and it never logs.
const shSingleQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const fakeFleetDir = mkTmp(os.tmpdir(), 'ctxbud-fake-fleet-bin-');
const fakeFleetLog = path.join(fakeFleetDir, 'invocations.log');
fs.writeFileSync(path.join(fakeFleetDir, 'fleet'), [
  '#!/bin/sh',
  `printf '%s\\n' "$*" >> ${shSingleQuote(fakeFleetLog)}`,
  'exit 1',
  '',
].join('\n'), { mode: 0o755 });

function hermeticBaseEnv() {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('FLEET_')) delete base[k];
  for (const k of SEAT_ENV_KEYS) delete base[k];
  base.PATH = `${fakeFleetDir}${path.delimiter}${base.PATH || ''}`;
  return base;
}

function runHook(stdinObj, env) {
  return spawnSync('node', [HOOK], {
    input: typeof stdinObj === 'string' ? stdinObj : JSON.stringify(stdinObj),
    encoding: 'utf8',
    env: { ...hermeticBaseEnv(), ...env },
  });
}

// Wave-B row 1: with no usable live file, no remembered window, observedMax < 200K and no
// user-explicit t2, the window is UNKNOWN to the hook, so T2 is an advisory (exit 0,
// additionalContext, no STOP/clear directive). Since 2026-12 even a KNOWN window is a prompt
// on exit 0 (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ) — nothing exits 2 any more.
function assertUnknownWindowAdvisory(r, kTokens, why) {
  assert.strictEqual(r.status, 0, `${why}: unknown window ⇒ advisory exit 0 (stderr: ${r.stderr})`);
  assert.match(r.stderr, /Context budget T2 \(advisory\)/);
  assert.match(r.stderr, new RegExp(`context is ${kTokens}k tokens`));
  assert.match(r.stderr, /context window is unknown/);
  assert.doesNotMatch(r.stderr, /STOP|\/clear/, `${why}: no STOP/clear directive`);
  assert.doesNotMatch(r.stderr, /\(statusline\)/);
  const out = JSON.parse(r.stdout);
  assert.match(out.hookSpecificOutput.additionalContext, /context window is unknown/);
  assert.doesNotMatch(r.stdout, /permissionDecision/);
}

function freshEnv(extra = {}) {
  const dir = mkTmp(os.tmpdir(), 'ctxbud-state-');
  return {
    // HERMETICITY (v2.32.56): both the opt-in check (_shared/opt-in.js) and
    // loadConfig() resolve ~/.autopilot/config.json via os.homedir(). Without
    // pinning HOME the suite reads the DEVELOPER'S real config, so results
    // depend on who runs it — a maintainer with {"context_budget":{"t2":...}}
    // set turns the T1/T2 wrapper tests red, and one with the hook enabled
    // in config breaks the "disabled ⇒ silent" test (config beats env opt-out).
    // Found 2026-07-20 when exactly that happened. Pin it to an empty dir.
    HOME: dir,
    // T2 now follows the seat's autoCompactWindow: never read the developer's real settings / env for it.
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '',
    AUTOPILOT_MANAGED_SETTINGS_FILE: path.join(dir, '.no-managed-settings.json'),
    AUTOPILOT_CONFIG_FILE: path.join(dir, '.autopilot', 'config.json'),
    AUTOPILOT_HOOK_CONTEXT_BUDGET: '1',
    AUTOPILOT_CONTEXT_BUDGET_DIR: dir,
    // W2f: the hook now WRITES <live>/context/<sid>.json when no status line does, so a test
    // that omits an override would drop fixture rows into the host's real live dir.
    AUTOPILOT_LIVE_DIR: shmTmp('ctxbud-hermetic-live-'),
    // The autocompact tip reads the policy file; a host's real /etc/claude-code one must not leak in.
    AUTOPILOT_MANAGED_SETTINGS_FILE: path.join(dir, 'no-managed-settings.json'),
    CLAUDE_CODE_SESSION_ID: `t-${path.basename(dir)}`,
    ...extra,
  };
}

test('wrapper: opt-OUT (AUTOPILOT_CONTEXT_BUDGET_MODE=off) ⇒ silent exit 0', () => {
  // default-on since v2.35.15: there is no enable flag any more, only the opt-out.
  const p = tmpFile([usageLine(999_999, 0, 0, 1)]);
  const r = runHook({ transcript_path: p }, freshEnv({ AUTOPILOT_CONTEXT_BUDGET_MODE: 'off' }));
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
});

test('wrapper: default-on — fires with NO enable flag at all', () => {
  const p = tmpFile([usageLine(999_999, 0, 0, 1)]);
  const r = runHook({ transcript_path: p }, freshEnv({ AUTOPILOT_HOOK_CONTEXT_BUDGET: '' }));
  assert.notStrictEqual(r.stderr.trim(), '');
});

test('wrapper: garbage stdin ⇒ fail-open exit 0', () => {
  const r = runHook('not json{{{', freshEnv());
  assert.strictEqual(r.status, 0);
});

test('wrapper: below t1 ⇒ exit 0 silent', () => {
  const p = tmpFile([usageLine(10_000, 5_000, 100, 10)]);
  const r = runHook({ transcript_path: p }, freshEnv());
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
});

test('wrapper: past 100k and below t2 ⇒ no text, no advisory row, no remind log, no T1 state', () => {
  const p = tmpFile([usageLine(50_000, 60_000, 1_000, 10)]); // 111k
  const env = freshEnv();
  const r = runHook({ transcript_path: p, session_id: 'no-t1' }, env);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
  assert.strictEqual(r.stdout.trim(), '');
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_LIVE_DIR, 'advisories', 'no-t1.jsonl')));
  assert.ok(!fs.existsSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, 'no-t1.remind.log')));
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, 'no-t1.json'), 'utf8'));
  assert.ok(!('lastT1Context' in st) && !st.nag?.t1);
});

test('wrapper: t2 crossing, unknown window ⇒ exit 0 advisory on stderr (model-visible), no directive', () => {
  const p = tmpFile([usageLine(80_000, 80_000, 1_000, 10)]); // 161k ≥ 150k default t2, window unknown
  const r = runHook({ transcript_path: p }, freshEnv());
  assertUnknownWindowAdvisory(r, 161, 'no live file');
});

test('wrapper: corrupt state file ⇒ reset-and-continue, exit 0/2 not crash', () => {
  const env = freshEnv();
  const sid = env.CLAUDE_CODE_SESSION_ID;
  fs.writeFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), '{{{corrupt');
  const p = tmpFile([usageLine(10_000, 5_000, 100, 10)]);
  const r = runHook({ transcript_path: p }, env);
  assert.strictEqual(r.status, 0);
});

test('wrapper: env threshold override respected', () => {
  const p = tmpFile([usageLine(30_000, 30_000, 0, 10)]); // 60k
  const r = runHook({ transcript_path: p }, freshEnv({ AUTOPILOT_CONTEXT_BUDGET_T2: '50000' }));
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, /context/i);
});

test('wrapper: parse cadence — below t1 only every 5th call parses (cheap path)', () => {
  const env = freshEnv();
  const p = tmpFile([usageLine(10_000, 5_000, 100, 10)]);
  // 4 calls: state counts but no fire either way; assert no crash & state file advances
  for (let i = 0; i < 4; i++) {
    const r = runHook({ transcript_path: p }, env);
    assert.strictEqual(r.status, 0);
  }
  const sid = env.CLAUDE_CODE_SESSION_ID;
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.calls, 4);
});

test('wrapper: subagent fire (agent_id present) ⇒ silent exit 0 (depth-0 only)', () => {
  const p = tmpFile([usageLine(80_000, 80_000, 1_000, 10)]); // would be T2 for depth-0
  const r = runHook({ transcript_path: p, agent_id: 'a326adc31e613f671', agent_type: 'general-purpose' }, freshEnv());
  assert.strictEqual(r.status, 0);
  assert.strictEqual(r.stderr.trim(), '');
});

// --- v2.32.56: context-window inference (A: ratchet + B: explicit config) ----
//
// Regression guarded: on a 1M-window model the 200K-calibrated defaults
// (100k/150k) fire from 15% onward and never stop. Observed 2026-07-20 — a 1M
// session sat at 216k (22%) with T2 firing every turn, and the reader relayed
// "context nearly full / please /clear" to the user. There is NO harness signal
// to key off (transcript model string is identical for the 200K and 1M variant;
// no env var carries the window), so the window is inferred from evidence:
// observing N tokens proves the window is > N.

const { inferWindowTokens, scaleTiers, tiersForKnownWindow, BASE_WINDOW } = require(LIB);

test('inferWindowTokens: snaps to smallest known window above the observation', () => {
  assert.strictEqual(inferWindowTokens(0), 200_000);          // no evidence ⇒ base
  assert.strictEqual(inferWindowTokens(150_000), 200_000);    // still fits 200K
  assert.strictEqual(inferWindowTokens(199_999), 200_000);
  assert.strictEqual(inferWindowTokens(216_000), 1_000_000);  // proves >200K
  assert.strictEqual(inferWindowTokens(999_999), 1_000_000);
  // Garbage in ⇒ base window, never NaN/undefined tiers.
  assert.strictEqual(inferWindowTokens(undefined), 200_000);
  assert.strictEqual(inferWindowTokens(-5), 200_000);
});

test('scaleTiers: NEVER scales defaults up (1M window keeps 100k/150k); only tags the window', () => {
  const dflt = { t1: 100_000, t2: 150_000, explicitT1: false, explicitT2: false };
  const out = scaleTiers(dflt, 1_000_000);
  assert.deepStrictEqual({ t1: out.t1, t2: out.t2 }, { t1: 100_000, t2: 150_000 });
  assert.strictEqual(out.inferredWindow, 1_000_000);
  assert.deepStrictEqual(scaleTiers(dflt, BASE_WINDOW), dflt);
  // Explicit values pass through untouched too.
  const pinned = { t1: 100_000, t2: 250_000, explicitT1: false, explicitT2: true };
  assert.strictEqual(scaleTiers(pinned, 1_000_000).t2, 250_000);
});

test('tiersForKnownWindow: no upscaling at 1M; a window below 200K still scales defaults DOWN', () => {
  const dflt = { t1: 100_000, t2: 150_000, explicitT1: false, explicitT2: false };
  const big = tiersForKnownWindow(dflt, 1_000_000);
  assert.deepStrictEqual({ t1: big.t1, t2: big.t2 }, { t1: 100_000, t2: 150_000 });
  const small = tiersForKnownWindow(dflt, 100_000);
  assert.deepStrictEqual({ t1: small.t1, t2: small.t2 }, { t1: 50_000, t2: 75_000 });
  const pinned = tiersForKnownWindow({ ...dflt, t2: 250_000, explicitT2: true }, 1_000_000);
  assert.strictEqual(pinned.t2, 250_000);
});

test('budgetDecision: message states PROPORTION, not just absolute tokens', () => {
  // The whole failure mode was "216k" reading as near-full. Percentage is the fix.
  const d = budgetDecision(
    { contextTokens: 800_000, calls: 1 },
    { t1: 500_000, t2: 750_000, inferredWindow: 1_000_000 },
  );
  assert.strictEqual(d.tier, 't2');
  assert.match(d.message, /80% of the ~1000k window/);
});

test('216k on an inferred 1M window fires T2 at the ABSOLUTE 150k (cost is turns x context)', () => {
  const cfg = { t1: 100_000, t2: 150_000, explicitT1: false, explicitT2: false };
  const tiers = scaleTiers(cfg, inferWindowTokens(216_000));
  const d = budgetDecision({ contextTokens: 216_000, calls: 1 }, tiers);
  assert.strictEqual(d.tier, 't2');
  assert.match(d.message, /22% of the ~1000k window/, 'proportion is still stated');
});

test('wrapper end-to-end: 216k with the window inferred as 1M still emits the T2 prompt (exit 0)', () => {
  const p = tmpFile([usageLine(6_000, 200_000, 10_000, 10)]);
  const r = runHook({ transcript_path: p }, freshEnv());
  assert.strictEqual(r.status, 0); // prompt, never a block (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(r.stderr, /threshold 150k/);
  assert.doesNotMatch(r.stderr, /threshold 750k/);
});

test('wrapper: 160k with no live file/remembered window ⇒ unknown-window advisory (not a directive T2)', () => {
  const p = tmpFile([usageLine(6_000, 150_000, 4_000, 10)]); // 160k, window unknown to the hook
  const r = runHook({ transcript_path: p }, freshEnv());
  assertUnknownWindowAdvisory(r, 160, '160k unknown');
});

// --- v2.36.1 (P2): consume the statusline live file instead of inferring the window ---
//
// Live-dir resolution (scripts/lib/live-state-dir.js) requires a RAM-backed directory to
// ACCEPT AUTOPILOT_LIVE_DIR (findmnt -T must print tmpfs/ramfs — even the override is
// checked). /dev/shm is tmpfs on every Linux host these hooks run on, so tests use a
// mkdtemp under /dev/shm as the live-dir override rather than mocking findmnt (that mock
// lives in scripts/lib/live-state-dir.test.js; here we exercise the real resolver).
function shmTmp(prefix) {
  const base = fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir();
  return mkTmp(base, prefix);
}

function writeLiveMain(base, sid, obj) {
  const dir = path.join(base, 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(obj));
}

function liveMainFixture(overrides = {}) {
  return {
    schema_version: 1,
    session_id: 'live-sid',
    written_at: new Date().toISOString(),
    cc_version: '2.1.260',
    model: { id: 'claude-fable-5-1', display_name: 'Fable 5.1' },
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 15.3,
      total_input_tokens: 153_000,
      current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 152_068 },
    },
    ...overrides,
  };
}

test('RED/GREEN: 1M live file with no autoCompactWindow: T2 = 85% of the window (153k silent, 860k fires)', () => {
  const liveDir = shmTmp('ctxbud-live-1m-');
  const sid = 'live-sid-1m';
  writeLiveMain(liveDir, sid, liveMainFixture());
  const low = runHook({ transcript_path: tmpFile([usageLine(1_000, 151_000, 1_000, 10)]), session_id: sid }, freshEnv({ AUTOPILOT_LIVE_DIR: liveDir }));
  assert.notStrictEqual(low.status, 2, '1M window at 153k must not get T2');
  assert.doesNotMatch(low.stderr, /Context budget T2/);
  const sid2 = 'live-sid-1m-b';
  writeLiveMain(liveDir, sid2, liveMainFixture());
  // T3 (70% of the window = 700k) would otherwise outrank T2 at 860k; pin it out of the way to see T2's own threshold.
  const high = runHook({ transcript_path: tmpFile([usageLine(1_000, 858_000, 1_000, 10, new Date().toISOString())]), session_id: sid2 }, freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T3: '990000' }));
  assert.strictEqual(high.status, 0, '1M window at 860k gets the T2 prompt');
  assert.match(high.stderr, /threshold 850k/);
});

test('tiersForKnownWindow: T2 = min(autoCompactWindow, window) x t2_ratio; config t2 superseded; env t2 and no-ratio keep the absolute value', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, t2Ratio: 0.85 };
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, null, 0).t2, 850_000, '1M, none set');
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 0).t2, 150_000, '200k');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 320_000).t2, 270_000, 'autoCompactWindow 320k (point - 33k - gap)');
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 500_000).t2, 150_000, 'acw above the window is capped');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, envT2: true }, 1_000_000, null, 0).t2, 177_000, 'env t2 wins');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, t2Ratio: null }, 1_000_000, null, 0).t2, 177_000, 'no ratio (foreman-guard): absolute t2');
});

test('tiersForKnownWindow: t2_pct_by_seat overrides t2_ratio for that seat; unset seats keep t2_ratio', () => {
  const cfg = { t1: 100_000, t2: 150_000, explicitT1: false, explicitT2: false, explicitT3: false, t3: 0, envT2: false, t2Ratio: 0.85, gap: 17_000, t2PctBySeat: { pm: 23 } };
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', null).t2, 230_000, 'pm: 23% of 1M, cap not reached (point == window)');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'PM', null).t2, 230_000, 'seat lookup is case-insensitive');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 200_000).t2, 46_000, 'pm cap branch uses effectiveRatio: round(200k x 0.23) < cap 150k');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'lead', 200_000).t2, 141_950, 'unset seat: round(167k x 0.85)');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'other', null).t2, 850_000, 'unset seat keeps t2_ratio');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, '', null).t2, 850_000, 'empty seat keeps t2_ratio');
  const { t2PctBySeat: _omit, ...noPct } = cfg;
  assert.strictEqual(tiersForKnownWindow(noPct, 1_000_000, 'pm', null).t2, 850_000, 'missing t2PctBySeat keeps t2_ratio');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, t2PctBySeat: { pm: 0 } }, 1_000_000, 'pm', null).t2, 850_000, 'pct 0 is invalid, falls back');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, t2PctBySeat: { pm: 101 } }, 1_000_000, 'pm', null).t2, 850_000, 'pct > 100 is invalid, falls back');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, envT2: true, explicitT2: true }, 1_000_000, 'pm', null).t2, 150_000, 'env T2 wins over per-seat');
});

test('tiersForKnownWindow: formula T2 cap binds at 200k (150000), autoCompactWindow 320k caps at 270000, and does not bind at 1M (850000)', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, t2Ratio: 0.85 };
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 0).t2, 150_000);
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 320_000).t2, 270_000);
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, null, 0).t2, 850_000);
});

test('tiersForKnownWindow: model window above 200k uses the ratio cap, not the 150k absolute', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, explicitT1: false, t2Ratio: 0.85, t3: 0, explicitT3: false, step: 0 };
  // 1M model, autoCompactWindow 200k: formula 170k exceeds point-33000, so T2 = round(167000 * 0.85) = 141950.
  const wide = tiersForKnownWindow(cfg, 1_000_000, null, 200_000);
  assert.strictEqual(wide.t2, 141_950);
  const at117 = budgetDecision({ contextTokens: 117_000, calls: 9, lastT1Context: 0, lastT2Context: 0 }, wide);
  assert.notStrictEqual(at117.tier, 't2', '117k on a 1M seat with autoCompactWindow 200k is below the ratio cap');
  // A model window of 200k keeps the absolute cap, including when autoCompactWindow equals that window.
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 0).t2, 150_000);
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 200_000).t2, 150_000);
});

test('wrapper: 1M live window with autoCompactWindow 200k does not fire T2 at 117k', () => {
  const env = freshEnv();
  fs.writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({ autoCompactWindow: 200000 }));
  const sid = 'wide-acw-117';
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, sid, liveMainFixture({
    session_id: sid,
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 11.7,
      total_input_tokens: 117_000,
      current_usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 116_000 },
    },
  }));
  const r = runHook({
    transcript_path: tmpFile([usageLine(1_000, 116_000, 0, 10, new Date().toISOString())]),
    session_id: sid,
  }, env);
  assert.notStrictEqual(r.status, 2, `117k must not be T2 (stderr: ${r.stderr})`);
  assert.doesNotMatch(r.stderr, /Context budget T2/);
});

test('tiersForKnownWindow: window 350000 -> T2 is window minus fixed margin (267000) under an explicit gap 50000, not a fixed ratio', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, explicitT1: false, t2Ratio: 0.85, gap: 50_000 };
  for (const t of [tiersForKnownWindow(cfg, 350_000, null, 0), tiersForKnownWindow(cfg, 1_000_000, 'pm', 350_000)]) {
    assert.ok(t.t2 <= 300_000 && t.t2 < 317_000, `T2 ${t.t2}`);
    assert.strictEqual(t.t2, 267_000);
    assert.ok(t.t1 < t.t2);
  }
  // negative control: the old fixed-ratio value (0.85 x 350k = 297500) is not the answer
  assert.notStrictEqual(Math.round(350_000 * 0.85), 267_000);
});

test('tiersForKnownWindow: T2 leaves the gap (t2 + gap <= point - 33k): 250k -> 167k (explicit gap 50000), 320k -> 237k (explicit gap 50000), small window, 1M untouched', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, explicitT1: false, t2Ratio: 0.85, gap: 50_000 };
  const t250 = tiersForKnownWindow(cfg, 250_000, null, 0);
  assert.ok(t250.t2 <= 167_000, `250k window T2 ${t250.t2} must be <= 167000`);
  assert.strictEqual(t250.t2, 167_000);
  assert.ok(t250.t1 < t250.t2);
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 250_000).t2, 167_000, '1M model, autoCompactWindow 250k');
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 320_000).t2, 237_000, 'autoCompactWindow 320k');
  assert.strictEqual(tiersForKnownWindow({ ...cfg, gap: 20_000 }, 250_000, null, 0).t2, 197_000, 'gap comes from cfg, not a literal');
  const small = tiersForKnownWindow(cfg, 80_000, null, 0);
  assert.strictEqual(small.t2, 68_000);
  assert.ok(small.t1 < small.t2);
  const tight = tiersForKnownWindow(cfg, 183_000, null, 0);
  assert.ok(tight.t1 < tight.t2, `t1 ${tight.t1} < t2 ${tight.t2}`);
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, null, 0).t2, 850_000, '1M none set');
});

test('tiersForKnownWindow: default gap 17000 -> cap = point - 50000 (200k 150000, 250k 200000, 320k 270000); 350k at ratio 0.86 caps at 300000 and fires at 300000 not 299999', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: false, explicitT1: false, t2Ratio: 0.85 }; // no gap: the default applies
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 0).t2, 150_000);
  assert.strictEqual(tiersForKnownWindow(cfg, 250_000, null, 0).t2, 200_000);
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 320_000).t2, 270_000);
  // 350k at the default ratio 0.85: an autoCompactWindow above 200k keeps the fixed margin, T2 = 300000 (not 297500)
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 350_000).t2, 300_000);
  // 1M without autoCompactWindow stays on the formula
  assert.strictEqual(tiersForKnownWindow(cfg, 1_000_000, 'pm', 0).t2, 850_000);
  // 350k with ratio 0.86: formula 301000 exceeds the cap, T2 = 350000 - 33000 - 17000 = 300000
  const capped = tiersForKnownWindow({ ...cfg, t2Ratio: 0.86 }, 1_000_000, 'pm', 350_000);
  assert.strictEqual(capped.t2, 300_000);
  const at = (n) => budgetDecision({ contextTokens: n, calls: 9, lastT1Context: 0, lastT2Context: 0 }, { ...capped, step: 0, inferredWindow: 1_000_000 }).tier;
  assert.strictEqual(at(300_000), 't2');
  assert.notStrictEqual(at(299_999), 't2');
  // explicit gap still overrides the default
  assert.strictEqual(tiersForKnownWindow({ ...cfg, gap: 50_000 }, 1_000_000, 'pm', 320_000).t2, 237_000);
});

test('tiersForKnownWindow: env t2 still wins at a 200k window', () => {
  const cfg = { t1: 100_000, t2: 177_000, explicitT2: true, envT2: true, t2Ratio: 0.85 };
  assert.strictEqual(tiersForKnownWindow(cfg, 200_000, null, 0).t2, 177_000);
});

test('1M live file, explicit t2=250000 => configured value wins (silent at 153k, fires at 260k)', () => {
  const liveDir = shmTmp('ctxbud-live-1m-x-');
  const sid = 'live-sid-1m-x';
  writeLiveMain(liveDir, sid, liveMainFixture());
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '250000' });
  const low = runHook({ transcript_path: tmpFile([usageLine(1_000, 151_000, 1_000, 10)]), session_id: sid }, env);
  assert.strictEqual(low.status, 0);
  assert.doesNotMatch(low.stderr, /T2/);
  const high = runHook({ transcript_path: tmpFile([usageLine(1_000, 258_000, 1_000, 10, new Date().toISOString())]), session_id: sid }, env);
  assert.strictEqual(high.status, 0); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(high.stderr, /threshold 250k/);
});

// --- step throttle (per token step, not per call) ---
// Drives the real wrapper repeatedly against ONE session id/state dir, varying the transcript.
function stepSession(extraEnv) {
  const liveDir = shmTmp('ctxbud-step-');
  const sid = `step-${Math.random().toString(36).slice(2)}`;
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000', ...extraEnv });
  // The live file tracks the same total as the transcript (the statusline keeps it fresh), so
  // the cheap no-parse path sees the real context too.
  return (tokens) => writeLiveMain(liveDir, sid, liveMainFixture({ context_window: {
    context_window_size: 1_000_000, total_input_tokens: tokens } })) || runHook(
    { transcript_path: tmpFile([usageLine(1_000, tokens - 1_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
}

test('step=50000 (default): context parked at 160k reminds ONCE across many calls; 210k reminds again', () => {
  const call = stepSession({});
  const first = call(160_000);
  assert.strictEqual(first.status, 0, 'first crossing fires (prompt, never a block)');
  assert.match(first.stderr, /T2/);
  for (let i = 0; i < 25; i++) {
    const r = call(160_000 + i * 100);
    assert.strictEqual(r.status, 0, `call ${i + 2} at ~160k must stay silent`);
    assert.strictEqual(r.stderr.trim(), '');
  }
  const grown = call(210_000);
  assert.strictEqual(grown.status, 0, 'grew by step since the last reminder => prompt again');
  assert.match(grown.stderr, /210k/);
  { const r = call(215_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
});

test('dropping below a tier threshold resets it: T2 reminds again on the next climb (compaction cycle)', () => {
  const call = stepSession({});
  { const r = call(160_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = call(165_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  { const r = call(40_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  const again = call(160_000);
  assert.strictEqual(again.status, 0, 'new cycle: first crossing after compaction must prompt');
  assert.match(again.stderr, /T2/);
});


test('step from config file applies; env AUTOPILOT_CONTEXT_BUDGET_STEP overrides the config file', () => {
  const home = mkTmp(os.tmpdir(), 'ctxbud-home-');
  fs.mkdirSync(path.join(home, '.autopilot'));
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify({ context_budget: { step: 10_000 } }));
  const viaCfg = stepSession({ HOME: home, AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json') });
  { const r = viaCfg(160_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = viaCfg(171_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  { const r = viaCfg(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  const viaEnv = stepSession({ HOME: home, AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'), AUTOPILOT_CONTEXT_BUDGET_STEP: '100000' });
  { const r = viaEnv(160_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = viaEnv(171_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  { const r = viaEnv(261_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  const every = stepSession({ AUTOPILOT_CONTEXT_BUDGET_STEP: '0' });
  { const r = every(160_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = every(160_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  { const r = every(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
});

test('200K live file at 150k (env t2 pinned 150k) ⇒ T2 still fires (no regression for small windows)', () => {
  const liveDir = shmTmp('ctxbud-live-200k-');
  const sid = 'live-sid-200k';
  writeLiveMain(liveDir, sid, liveMainFixture({
    context_window: {
      context_window_size: 200_000,
      used_percentage: 75,
      total_input_tokens: 150_000,
      current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 149_068 },
    },
  }));
  const p = tmpFile([usageLine(1_000, 148_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' }),
  );
  assert.strictEqual(r.status, 0, '200K live-window session at 150k must still get the T2 prompt (never a block)');
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /\(statusline\)/, 'message must say the window came from the statusline, not inference');
});

test('lag guard: OLDER transcript row with a HIGHER total ⇒ contextTokens = max(transcript, live)', () => {
  const liveDir = shmTmp('ctxbud-live-lag-older-');
  const sid = 'live-sid-lag-older';
  const writtenAt = new Date();
  writeLiveMain(liveDir, sid, liveMainFixture({
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 200_000,
      used_percentage: 65,
      total_input_tokens: 130_000, // below t2 (150k) on its own
      current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 129_068 },
    },
  }));
  // Transcript row timestamped BEFORE written_at, but its own total (160k) is HIGHER than
  // the live total (130k) — the lag guard must take the max, not blindly trust either side.
  const rowTs = new Date(writtenAt.getTime() - 5_000).toISOString();
  const p = tmpFile([usageLine(10_000, 149_000, 1_000, 10, rowTs)]); // 160k total, older row
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' }),
  );
  assert.strictEqual(r.status, 0, 'max(160k transcript, 130k live) = 160k ≥ 150k t2 (prompt, exit 0)');
  assert.match(r.stderr, /is 160k tokens/, 'contextTokens must be the max, not the live total alone');
  assert.match(r.stderr, /\(statusline\)/);
});

test('lag guard: NEWER transcript row ⇒ transcript value used even when the live total is larger', () => {
  const liveDir = shmTmp('ctxbud-live-lag-newer-');
  const sid = 'live-sid-lag-newer';
  const writtenAt = new Date();
  writeLiveMain(liveDir, sid, liveMainFixture({
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 200_000,
      used_percentage: 80,
      total_input_tokens: 160_000, // above t2 (150k) on its own
      current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 159_068 },
    },
  }));
  // Transcript row timestamped AFTER written_at (fresher than the live tick) with a LOWER
  // total (130k) — the fresher transcript row must win outright, not be maxed with the stale
  // (larger) live total.
  const rowTs = new Date(writtenAt.getTime() + 5_000).toISOString();
  const p = tmpFile([usageLine(10_000, 119_000, 1_000, 10, rowTs)]); // 130k total, newer row
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' });
  const r = runHook({ transcript_path: p, session_id: sid }, env);
  assert.strictEqual(r.status, 0, 'fresher transcript row (130k) is below t2 ⇒ no T2, even though live total (160k) is above it');
  assert.strictEqual(r.stderr.trim(), '');
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.lastContext, 130_000, 'contextTokens must be the fresher transcript value, not the live total');
  assert.strictEqual(st.lastLive.used, true, 'the live path must still be the one that ran (guards a vacuous pass where /dev/shm is absent)');
});

test('lag guard: OLDER transcript row with a LOWER total ⇒ contextTokens = live total (max, not "trust transcript")', () => {
  // Mutant guard (v2.36.2): collapsing `Math.max(usage.tokens, liveTotal)` to `usage.tokens`
  // survived 35/35 because the older-row fixture above has transcript > live. This case
  // is the other arm: older row 130k, live 160k ⇒ 160k ⇒ T2.
  const liveDir = shmTmp('ctxbud-live-lag-older-lower-');
  const sid = 'live-sid-lag-older-lower';
  const writtenAt = new Date();
  writeLiveMain(liveDir, sid, liveMainFixture({
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 200_000,
      used_percentage: 80,
      total_input_tokens: 160_000, // above t2 (150k)
      current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 159_068 },
    },
  }));
  const rowTs = new Date(writtenAt.getTime() - 5_000).toISOString();
  const p = tmpFile([usageLine(10_000, 119_000, 1_000, 10, rowTs)]); // 130k total, older row
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' }),
  );
  assert.strictEqual(r.status, 0, 'max(130k older transcript, 160k live) = 160k ≥ 150k t2 (prompt, exit 0)');
  assert.match(r.stderr, /is 160k tokens/, 'contextTokens must be the live total, not the older transcript row');
  assert.match(r.stderr, /\(statusline\)/);
});

for (const bad of [0, -1]) {
  test(`live file with context_window_size ${bad} ⇒ treated as absent, inference path used (no "~-0k window")`, () => {
    // v2.36.2: `Number.isFinite` accepted 0 and negatives — -1 produced a
    // "-15300000% of the ~-0k window" message, 0 silently reverted to the unscaled ceiling
    // while still claiming "(statusline)". Require > 0, else fall back to inference.
    const liveDir = shmTmp(`ctxbud-live-badwin-${bad === 0 ? 'zero' : 'neg'}-`);
    const sid = `live-sid-badwin-${bad === 0 ? 'zero' : 'neg'}`;
    writeLiveMain(liveDir, sid, liveMainFixture({
      context_window: {
        context_window_size: bad,
        used_percentage: 75,
        total_input_tokens: 153_000,
        current_usage: { input_tokens: 32, cache_creation_input_tokens: 900, cache_read_input_tokens: 152_068 },
      },
    }));
    // The transcript (120k) and the live total (153k) DISAGREE on purpose: the live path would
    // take the live total and fire T2; the inference path reads the transcript and stays
    // quiet. (The inference path at a 200K window prints no window clause and pre-fix `0`
    // printed none either — `win ? … : ''` — so the message text alone cannot discriminate.)
    const p = tmpFile([usageLine(1_000, 118_000, 1_000, 10)]); // 120k via transcript ⇒ silent
    const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' });
    const r = runHook({ transcript_path: p, session_id: sid }, env);
    assert.strictEqual(r.status, 0, 'inference path at 120k ⇒ silent (the live path would have fired T2 off its 153k total)');
    assert.strictEqual(r.stderr.trim(), '', 'no reminder and no negative-window arithmetic');
    const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
    assert.strictEqual(st.lastLive.used, false, 'a non-positive window must not be attributed to the statusline');
  });
}

test('stale live file (>120s), no memory yet ⇒ its window is adopted, not attributed to the statusline (BL-0091)', () => {
  const liveDir = shmTmp('ctxbud-live-stale-');
  const sid = 'live-sid-stale';
  writeLiveMain(liveDir, sid, liveMainFixture({
    written_at: new Date(Date.now() - 121_000).toISOString(),
  }));
  const p = tmpFile([usageLine(1_000, 151_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' }),
  );
  // The window never changes mid-session, so this session's own stale file still names it; the
  // token total comes from the transcript (153k, past the absolute 150k T2).
  assert.strictEqual(r.status, 0, r.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /this session's window/);
  assert.match(r.stderr, /context is 153k tokens/);
  assert.doesNotMatch(r.stderr, /\(statusline\)/);
});

test('stale live file of ANOTHER session ⇒ still the inference path', () => {
  const liveDir = shmTmp('ctxbud-live-stale-other-');
  writeLiveMain(liveDir, 'live-sid-owner', liveMainFixture({
    written_at: new Date(Date.now() - 121_000).toISOString(),
  }));
  const p = tmpFile([usageLine(1_000, 151_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: 'live-sid-someone-else' },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir }),
  );
  assertUnknownWindowAdvisory(r, 153, 'stale live file of another session');
});

test('schema_version 2 ⇒ treated as absent, inference path used', () => {
  const liveDir = shmTmp('ctxbud-live-schema2-');
  const sid = 'live-sid-schema2';
  writeLiveMain(liveDir, sid, liveMainFixture({ schema_version: 2 }));
  const p = tmpFile([usageLine(1_000, 151_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir }),
  );
  assertUnknownWindowAdvisory(r, 153, 'unusable schema_version ⇒ window unknown');
});

test('missing live file ⇒ inference path used (no crash)', () => {
  const liveDir = shmTmp('ctxbud-live-missing-');
  const sid = 'live-sid-missing';
  const p = tmpFile([usageLine(1_000, 151_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir }),
  );
  assertUnknownWindowAdvisory(r, 153, 'no live file at all ⇒ window unknown for a 153k transcript');
});

test('malformed live file (invalid JSON) ⇒ inference path used', () => {
  const liveDir = shmTmp('ctxbud-live-malformed-');
  const sid = 'live-sid-malformed';
  const dir = path.join(liveDir, 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${sid}.json`), '{{{not json');
  const p = tmpFile([usageLine(1_000, 151_000, 1_000, 10)]);
  const r = runHook(
    { transcript_path: p, session_id: sid },
    freshEnv({ AUTOPILOT_LIVE_DIR: liveDir }),
  );
  assertUnknownWindowAdvisory(r, 153, 'malformed live file ⇒ window unknown');
});

test('state file lands under the tmpfs live base when no AUTOPILOT_CONTEXT_BUDGET_DIR override is set', () => {
  const liveDir = shmTmp('ctxbud-live-statedir-');
  const sid = 'live-sid-statedir';
  const p = tmpFile([usageLine(1_000, 1_000, 100, 10)]);
  const dir = mkTmp(os.tmpdir(), 'ctxbud-state-nooverride-');
  const env = {
    HOME: dir,
    AUTOPILOT_CONFIG_FILE: path.join(dir, '.autopilot', 'config.json'),
    AUTOPILOT_HOOK_CONTEXT_BUDGET: '1',
    AUTOPILOT_LIVE_DIR: liveDir,
    CLAUDE_CODE_SESSION_ID: sid,
    // Deliberately NOT setting AUTOPILOT_CONTEXT_BUDGET_DIR: the state dir must be derived
    // from the resolved (tmpfs) live base, not the legacy ~/.autopilot path.
  };
  const r = runHook({ transcript_path: p, session_id: sid }, env);
  assert.strictEqual(r.status, 0);
  const expected = path.join(liveDir, 'context-budget', `${sid}.json`);
  assert.ok(fs.existsSync(expected), `state file expected at ${expected}`);
});

test('absent live (no AUTOPILOT_LIVE_DIR override, no live file) ⇒ exit/stdout/stderr identical to the pre-P2 fixture', () => {
  // The develop fixture: below-t1 silent, 111k silent, t2 escalated-advisory — reproduced here
  // against a repo build with NO live file present anywhere the resolver could find one for
  // this fresh, never-used session id. This is the compatibility contract (plan §2.6): with
  // no usable live file, behaviour is byte-for-byte v2.36.0.
  const belowP = tmpFile([usageLine(10_000, 5_000, 100, 10)]);
  const belowR = runHook({ transcript_path: belowP }, freshEnv());
  assert.strictEqual(belowR.status, 0);
  assert.strictEqual(belowR.stderr.trim(), '');

  const t1P = tmpFile([usageLine(50_000, 60_000, 1_000, 10)]);
  const t1R = runHook({ transcript_path: t1P }, freshEnv());
  assert.strictEqual(t1R.status, 0);
  assert.strictEqual(t1R.stderr.trim(), '', 'no T1 reminder');

  const t2P = tmpFile([usageLine(80_000, 80_000, 1_000, 10)]);
  const t2R = runHook({ transcript_path: t2P }, freshEnv());
  // Row 1: the pre-P2 directive T2 is now an unknown-window advisory (exit 0, no STOP/clear).
  assertUnknownWindowAdvisory(t2R, 161, 'no live file, 161k');

  // 216k on a genuinely 1M window (via the RATCHET, not a live file) must still say
  // "inferred from observed usage" — that phrasing is reserved for the inference path.
  const bigP = tmpFile([usageLine(6_000, 200_000, 10_000, 10)]);
  const bigR = runHook({ transcript_path: bigP }, freshEnv());
  assert.strictEqual(bigR.status, 0, 'absolute T2 (150k) applies on an inferred 1M window too (prompt, exit 0)');
  assert.match(bigR.stderr, /inferred from observed usage/);
});

// v2.36.6 regressions (2026-09-06: T2 fired at 8% real usage right after auto-compaction).
test('lib: advisor turn usage.iterations — last message iteration wins, not the summed top level', () => {
  const p = tmpFile([JSON.stringify({ type: 'assistant', timestamp: '2026-09-05T20:03:36.868Z', message: { usage: {
    input_tokens: 4, cache_creation_input_tokens: 3651, cache_read_input_tokens: 1241031,
    iterations: [
      { type: 'message', input_tokens: 2, cache_read_input_tokens: 620467, cache_creation_input_tokens: 97 },
      { type: 'advisor_message', input_tokens: 624607, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { type: 'message', input_tokens: 2, cache_read_input_tokens: 620564, cache_creation_input_tokens: 3554 },
    ] } } })]);
  assert.strictEqual(readContextTokens(p), 2 + 620564 + 3554);
});

test('lib: compact_boundary after the last usage row ⇒ null (stale pre-compaction rows are not context)', () => {
  const p = tmpFile([
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, cache_read_input_tokens: 740000, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', timestamp: '2026-09-05T20:09:09.892Z' }),
    JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary' } }),
  ]);
  assert.strictEqual(readContextTokens(p), null);
});

test('lib: usage row written after the compact_boundary is returned normally', () => {
  const p = tmpFile([
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, cache_read_input_tokens: 740000, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
    JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_read_input_tokens: 73890, cache_creation_input_tokens: 1946 } } }),
  ]);
  assert.strictEqual(readContextTokens(p), 73890 + 1948);
});

// --- mode "once" (BL-0309 gap 6): each tier speaks at most once per session ---
test('mode=once: T2 fires exactly once, not again after growth by step or after a compaction cycle', () => {
  const call = stepSession({ AUTOPILOT_CONTEXT_BUDGET_MODE: 'once' });
  assert.strictEqual(call(120_000).stderr.trim(), '', 'no T1 tier');
  { const r = call(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = call(260_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  assert.strictEqual(call(260_000).stderr.trim(), '');
  assert.strictEqual(call(40_000).status, 0, 'compacted below both tiers');
  { const r = call(180_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
});

test('mode=once negative control: the default mode (warn) still re-reminds on the same sequence', () => {
  const call = stepSession({});
  { const r = call(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = call(260_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  assert.strictEqual(call(40_000).status, 0);
  { const r = call(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
});

test('mode=once is accepted from config.json without a warning; an unknown mode still warns', () => {
  const { readContextBudget } = require('../scripts/lib/config-path.js');
  assert.strictEqual(readContextBudget({ env: { AUTOPILOT_CONTEXT_BUDGET_MODE: 'Once' }, home: '/nonexistent' }).mode, 'once');
  const bad = readContextBudget({ env: { AUTOPILOT_CONTEXT_BUDGET_MODE: 'twice' }, home: '/nonexistent' });
  assert.strictEqual(bad.mode, 'warn');
  assert.ok(bad.warnings.some((w) => w.includes('"twice"') && w.includes('off|warn|once')));
});

test('mode=once: a delivered non-advisory T2 spends the T2 reminder; an undelivered decision does not (flag set at emit)', () => {
  // Wrapper-level: first T2 (known 1M window, non-advisory) is delivered, a later T2 stays silent.
  const call = stepSession({ AUTOPILOT_CONTEXT_BUDGET_MODE: 'once' });
  { const r = call(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
  { const r = call(300_000); assert.strictEqual(r.status, 0); assert.strictEqual(r.stderr.trim(), ''); }
  // A fresh session whose first decisions are below T2 never spends anything: T2 still fires once.
  const fresh = stepSession({ AUTOPILOT_CONTEXT_BUDGET_MODE: 'once' });
  assert.strictEqual(fresh(50_000).status, 0);
  assert.strictEqual(fresh(120_000).stderr.trim(), '');
  { const r = fresh(180_000); assert.strictEqual(r.status, 0); assert.match(r.stderr, /T2|handoff/); }
});

test('T3 rides above the window-derived T2: 1M without autoCompactWindow T2 850k < T3 950k; windows <= 200K and env T2 keep the old T3', () => {
  const dflt = { t1: 100_000, t2: 150_000, t3: 0, explicitT3: false, t2Ratio: 0.85, envT2: false, explicitT2: false, explicitT1: false };
  const noAcw = tiersForKnownWindow(dflt, 1_000_000);
  assert.strictEqual(noAcw.t2, 850_000);
  assert.strictEqual(noAcw.t3, 950_000);
  assert.ok(noAcw.t3 > noAcw.t2);
  // acw 320k: T3 stays at 70% of the window (700k), above T2 270k (point - 33k - gap cap)
  const acw = tiersForKnownWindow(dflt, 1_000_000, 'pm', 320_000);
  assert.strictEqual(acw.t2, 270_000);
  assert.strictEqual(acw.t3, 700_000);
  // negative controls: a 200K window keeps T3 = 70% (140k), now below capped T2 150k, so budgetDecision ignores it; env T2 keeps 70%; explicit T3 wins
  assert.strictEqual(tiersForKnownWindow(dflt, 200_000).t3, 140_000);
  assert.strictEqual(tiersForKnownWindow({ ...dflt, envT2: true }, 1_000_000).t3, 700_000);
  assert.strictEqual(tiersForKnownWindow({ ...dflt, explicitT3: true, t3: 600_000 }, 1_000_000).t3, 600_000);
  // behaviour: 900k on the 1M seat is T2 (not T3), 960k is T3
  const base = { ...noAcw, step: 0, inferredWindow: 1_000_000 };
  assert.strictEqual(budgetDecision({ contextTokens: 900_000, calls: 9, lastT1Context: 0, lastT2Context: 0 }, base).tier, 't2');
  assert.strictEqual(budgetDecision({ contextTokens: 960_000, calls: 9, lastT1Context: 0, lastT2Context: 0 }, base).tier, 't3');
});

test('ctxsoft1: soft trigger prompts the land checklist at the soft threshold; hard trigger keys the fire to landFire.soft', () => {
  const liveDir = shmTmp('ctxbud-soft-');
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T3: '990000' });
  const sid = 'soft-sid';
  writeLiveMain(liveDir, sid, liveMainFixture());
  const soft = runHook({ transcript_path: tmpFile([usageLine(1_000, 209_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  assert.strictEqual(soft.status, 0, soft.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(soft.stderr, /Context budget T2/);
  assert.match(soft.stderr, /threshold 200k/);
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.landFire.soft.done, false);
  assert.strictEqual(st.landFire.soft.thr, 200000);
  assert.strictEqual(st.landFire.t2, undefined);
  const sidHard = 'hard-sid';
  writeLiveMain(liveDir, sidHard, liveMainFixture());
  const hard = runHook({ transcript_path: tmpFile([usageLine(1_000, 269_000, 0, 10, new Date().toISOString())]), session_id: sidHard }, env);
  assert.strictEqual(hard.status, 0, hard.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(hard.stderr, /Context budget T2/);
  assert.match(hard.stderr, /threshold 260k/);
  const stHard = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sidHard}.json`), 'utf8'));
  assert.strictEqual(stHard.landFire.soft.thr, 260000);
  assert.strictEqual(stHard.landFire.t2, undefined);
});

test('ctxsoft1: at 205k with land T2 300k the checklist fires with the soft threshold and no landFire.t2', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-a-');
  const sid = 'ctxsoft1-soft-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 205_000 } }));
  const r = runHook({ transcript_path: tmpFile([usageLine(1_000, 204_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /threshold 200k/);
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.landFire.soft.thr, 200000);
  assert.strictEqual(st.landFire.t2, undefined);
});

test('ctxsoft1: at 265k with no earlier fire the prompt and landFire.soft.thr carry the hard threshold', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-b-');
  const sid = 'ctxsoft1-hard-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 265_000 } }));
  const r = runHook({ transcript_path: tmpFile([usageLine(1_000, 264_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /threshold 260k/);
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.landFire.soft.thr, 260000);
  assert.strictEqual(st.landFire.t2, undefined);
});

test('ctxsoft1: soft-keyed nag throttle — full text at 205k, quiet at 210k, one line at 226k', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-c-');
  const sid = 'ctxsoft1-nag-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  const call = (tokens) => {
    writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: tokens } }));
    return runHook({ transcript_path: tmpFile([usageLine(1_000, tokens - 1_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  };
  const first = call(205_000);
  assert.strictEqual(first.status, 0, first.stderr);
  assert.match(first.stderr, /threshold 200k/);
  assert.strictEqual(call(210_000).stderr.trim(), '', '5k growth is inside the nag interval');
  const again = call(226_000);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stderr, /T2 目前 226k tokens，還沒交 handoff/);
  assert.doesNotMatch(again.stderr, /threshold 200k/, 'the repeat is the one-line nag, not the checklist');
});

test('ctxsoft1 controls: 190k silent; soft_trigger 0 silent at 205k; past the land T2 still writes landFire.t2', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-ctl-');
  // 190k: under soft_trigger — no checklist, no soft fire.
  const sid190 = 'ctxsoft1-c190';
  const env190 = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  writeLiveMain(liveDir, sid190, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 190_000 } }));
  const r190 = runHook({ transcript_path: tmpFile([usageLine(1_000, 189_000, 0, 10, new Date().toISOString())]), session_id: sid190 }, env190);
  assert.strictEqual(r190.status, 0, r190.stderr);
  assert.doesNotMatch(r190.stderr, /Context budget T2/);
  const st190 = JSON.parse(fs.readFileSync(path.join(env190.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid190}.json`), 'utf8'));
  assert.strictEqual(st190.landFire, undefined);
  // soft_trigger 0: 205k gets no prompt and no soft fire (the record-only behaviour).
  const home0 = mkTmp(os.tmpdir(), 'ctxbud-ctxsoft1-cfg-');
  fs.mkdirSync(path.join(home0, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(home0, '.autopilot', 'config.json'), JSON.stringify({ context_budget: { soft_trigger: 0 } }));
  const env0 = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000', HOME: home0, AUTOPILOT_CONFIG_FILE: path.join(home0, '.autopilot', 'config.json') });
  const sid0 = 'ctxsoft1-cfg0';
  writeLiveMain(liveDir, sid0, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 205_000 } }));
  const r0 = runHook({ transcript_path: tmpFile([usageLine(1_000, 204_000, 0, 10, new Date().toISOString())]), session_id: sid0 }, env0);
  assert.strictEqual(r0.status, 0, r0.stderr);
  assert.doesNotMatch(r0.stderr, /Context budget T2/);
  const st0 = JSON.parse(fs.readFileSync(path.join(env0.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid0}.json`), 'utf8'));
  assert.strictEqual(st0.landFire, undefined);
  // Past the land T2 the plain T2 path writes landFire.t2 with the land threshold.
  const sidT2 = 'ctxsoft1-t2';
  const envT2 = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  writeLiveMain(liveDir, sidT2, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 310_000 } }));
  const rT2 = runHook({ transcript_path: tmpFile([usageLine(1_000, 309_000, 0, 10, new Date().toISOString())]), session_id: sidT2 }, envT2);
  assert.strictEqual(rT2.status, 0, rT2.stderr);
  assert.match(rT2.stderr, /threshold 300k/);
  const stT2 = JSON.parse(fs.readFileSync(path.join(envT2.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sidT2}.json`), 'utf8'));
  assert.strictEqual(stT2.landFire.t2.thr, 300000);
});

// Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6 (negative control, red before the fix): the 200k prompt must
// not delay the 300k one. A soft/hard fire below the land T2 keys to landFire.soft and repeats on the
// 20k nag interval, but the swapped decision still carries tier 't2' — applyRemind used to write
// lastT2Context for it too, and that mark leaked into the NEXT call: crossing the land T2 within one
// step (50k) of the soft fire step-throttled the real checklist prompt to silence (265k fire → 305k
// crossing = 40k delta < 50k), i.e. the seat went quiet exactly at the land threshold, the last
// prompt before the ~317k compaction point. resetBelowTiers zeroes the mark on every call under the
// land T2 anyway, so the soft fire's write was only ever meaningful (harmful) at the crossing.
test('ctxsoft1: soft/hard fires never spend the land-T2 step mark — crossing 300k within one step still prompts', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-cross-');
  const sid = 'ctxsoft1-cross-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '300000' });
  const call = (tokens) => {
    writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: tokens } }));
    return runHook({ transcript_path: tmpFile([usageLine(1_000, tokens - 1_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  };
  const soft = call(205_000);
  assert.strictEqual(soft.status, 0, soft.stderr);
  assert.match(soft.stderr, /threshold 200k/);
  const hard = call(265_000); // 60k past the soft fire: the 20k nag interval speaks one line
  assert.strictEqual(hard.status, 0, hard.stderr);
  assert.match(hard.stderr, /還沒交 handoff/);
  const land = call(305_000); // 40k past the 265k fire — inside the 50k step: the old code throttled this to silence
  assert.strictEqual(land.status, 0, land.stderr);
  assert.match(land.stderr, /threshold 300k/, 'the land checklist fires at the land threshold, not at soft+step');
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.landFire.t2.thr, 300000);
  assert.ok(st.lastT2Context >= 300_000, 'the REAL land-T2 fire still writes the step mark');
});

// Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6 (evidence as a test): the real fleet seat shape — 1M model
// window with autoCompactWindow 350k (the env Claude Code itself sets) — computes the land T2 at
// 300000 for EVERY seat (context-budget-lib.js fixed-margin branch: "operator: 350k -> 300000, not
// 297500"), and the handoff checklist prompts at the 200k soft trigger. No env T2 override here:
// the tiers come from the window + acw exactly as on a live seat.
test('ctxsoft1: real-seat shape (1M live window + CLAUDE_CODE_AUTO_COMPACT_WINDOW=350k) prompts the handoff checklist at 200k', () => {
  const liveDir = shmTmp('ctxbud-ctxsoft1-acw-');
  const sid = 'ctxsoft1-acw-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '350000' });
  writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: 205_000 } }));
  const r = runHook({ transcript_path: tmpFile([usageLine(1_000, 204_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /threshold 200k/, 'the 200k soft trigger prompts the handoff checklist');
  assert.match(r.stderr, /auto-compact window/, 'the proportion speaks of the 350k compaction point');
  const st = JSON.parse(fs.readFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), 'utf8'));
  assert.strictEqual(st.landFire.soft.thr, 200000);
  assert.strictEqual(st.landFire.t2, undefined, 'below the 300k land T2 no land fire is recorded');
});

test('fresh grace holds T2 only while context is under soft_trigger', () => {
  const liveDir = shmTmp('ctxbud-grace-');
  const sid = 'grace-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' });
  fs.writeFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), JSON.stringify({
    calls: 2, lastT1Context: 0, lastT2Context: 0, lastT3Context: 0, lastContext: 0, observedMax: 0, freshAt: Date.now(),
  }));
  const fire = (tokens) => {
    writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: tokens } }));
    return runHook({ transcript_path: tmpFile([usageLine(1_000, tokens - 1_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  };
  const under = fire(160_000);
  assert.notStrictEqual(under.status, 2, under.stderr);
  assert.doesNotMatch(under.stderr, /Context budget T2/);
  const atSoft = fire(210_000);
  assert.strictEqual(atSoft.status, 0, atSoft.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(atSoft.stderr, /Context budget T2/);
});

// Context lifecycle slice 3b: the fresh-session grace is released by the positive whitelist or by growth.
function graceRun({ cb, fleetAddr, steps, state }) {
  const liveDir = shmTmp('ctxbud-grace3b-');
  const sid = 'grace3b-sid';
  const env = freshEnv({ AUTOPILOT_LIVE_DIR: liveDir, AUTOPILOT_CONTEXT_BUDGET_T2: '150000' });
  if (fleetAddr) env.FLEET_ADDRESS = fleetAddr;
  fs.mkdirSync(path.join(env.HOME, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(env.HOME, '.autopilot', 'config.json'), JSON.stringify({ context_budget: cb }));
  fs.writeFileSync(path.join(env.AUTOPILOT_CONTEXT_BUDGET_DIR, `${sid}.json`), JSON.stringify({
    calls: 2, lastT1Context: 0, lastT2Context: 0, lastT3Context: 0, lastContext: 0, observedMax: 0, freshAt: Date.now(), ...(state || {}),
  }));
  let last;
  for (const tokens of steps) {
    writeLiveMain(liveDir, sid, liveMainFixture({ context_window: { context_window_size: 1_000_000, total_input_tokens: tokens } }));
    last = runHook({ transcript_path: tmpFile([usageLine(1_000, tokens - 1_000, 0, 10, new Date().toISOString())]), session_id: sid }, env);
  }
  return last;
}

const WL = { auto_restart: true, auto_restart_include: ['worker--claude'] };
const WORKER = 'cookys/h/worker--claude';

test('fresh grace: whitelisted seat is released by growth only; off-list, empty-list and no-address seats stay held (fail closed)', () => {
  const grown = graceRun({ cb: { ...WL, fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(grown.status, 0, grown.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(grown.stderr, /Context budget T2/);
  // whitelist alone no longer releases at once: growth 0 keeps the grace even for a listed seat (grace-growth-dead-under-whitelist)
  const listedNoGrowth = graceRun({ cb: { ...WL, fresh_grace_growth: 0 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(listedNoGrowth.status, 0, listedNoGrowth.stderr);
  assert.doesNotMatch(listedNoGrowth.stderr, /Context budget T2/);
  const small = graceRun({ cb: { ...WL, fresh_grace_growth: 80_000 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(small.status, 0, small.stderr);
  assert.doesNotMatch(small.stderr, /Context budget T2/);
  const off = graceRun({ cb: { auto_restart: true, auto_restart_include: ['other--claude'], fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(off.status, 0, off.stderr);
  assert.doesNotMatch(off.stderr, /Context budget T2/);
  // empty whitelist = no seat (whitelist-empty-enables-all)
  const empty = graceRun({ cb: { auto_restart: true, fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(empty.status, 0, empty.stderr);
  assert.doesNotMatch(empty.stderr, /Context budget T2/);
});

test('fresh grace follows the switch order: auto_restart off or exclude listed holds even a whitelisted, grown seat', () => {
  const base = { ...WL, fresh_grace_growth: 50_000 };
  const offSwitch = graceRun({ cb: { ...base, auto_restart: false }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(offSwitch.status, 0, offSwitch.stderr);
  assert.doesNotMatch(offSwitch.stderr, /Context budget T2/);
  const excl = graceRun({ cb: { ...base, auto_restart_exclude: ['worker--claude'] }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(excl.status, 0, excl.stderr);
  assert.doesNotMatch(excl.stderr, /Context budget T2/);
});

test('fresh grace growth baseline: a seat released only when growth reaches the threshold (negative: growth 0 keeps the grace)', () => {
  const grown = graceRun({ cb: { ...WL, fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(grown.status, 0, grown.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(grown.stderr, /Context budget T2/);
  const held = graceRun({ cb: { ...WL, fresh_grace_growth: 0 }, fleetAddr: WORKER, steps: [105_000, 160_000] });
  assert.strictEqual(held.status, 0, held.stderr);
  assert.doesNotMatch(held.stderr, /Context budget T2/);
});

test('growth baseline is tied to freshAt: a new fresh window restarts it (negative: same window releases)', () => {
  const oldAt = Date.now() - 3_600_000;
  // stale baseline 100k stamped for an OLD window: must not release a new window at 160k
  const rebound = graceRun({ cb: { ...WL, fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [160_000], state: { freshBase: 100_000, freshBaseAt: oldAt } });
  assert.strictEqual(rebound.status, 0, rebound.stderr);
  assert.doesNotMatch(rebound.stderr, /Context budget T2/);
  const sameAt = Date.now();
  const same = graceRun({ cb: { ...WL, fresh_grace_growth: 50_000 }, fleetAddr: WORKER, steps: [160_000], state: { freshAt: sameAt, freshBase: 100_000, freshBaseAt: sameAt } });
  assert.strictEqual(same.status, 0, same.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(same.stderr, /Context budget T2/);
});

test('whitelist does not gate the full-context path: seat off the list is still cleared at T3 outside the grace', () => {
  const r = graceRun({ cb: { auto_restart_include: ['other--claude'] }, fleetAddr: 'cookys/h/worker--claude', steps: [160_000], state: { freshAt: Date.now() - 3_600_000 } });
  assert.strictEqual(r.status, 0, r.stderr); // T2 is a prompt now (Fleet-Task 01MA7R9VKDB3BBTVEJJW4R13CZ)
  assert.match(r.stderr, /Context budget T2/);
});

// external_fleet_not_used (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01): an identity carried by the
// OUTSIDE environment — here AUTOPILOT-FLEET-style vars plus a `fleet` sentinel at the front of
// the host's PATH — must not reach the hook. The scenario reaches the auto-restart decision: a
// T2 crossing under an auto_restart whitelist naming the ghost member releases the fresh grace
// (and names the ghost seat in the message) if the outside identity leaks in. The stub fleet one
// dir ahead of the sentinel on the child's PATH is the one that must answer instead: its log
// grows, the sentinel's stays empty.
test('external_fleet_not_used: an outside fleet identity and a PATH-front fleet sentinel are ignored', () => {
  const sentinelDir = mkTmp(os.tmpdir(), 'ctxbud-fleet-sentinel-');
  const sentinelLog = path.join(sentinelDir, 'sentinel-called.log');
  fs.writeFileSync(path.join(sentinelDir, 'fleet'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${shSingleQuote(sentinelLog)}`,
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 });
  const ghostMember = 'ghost-seat--claude'; // made-up seat name, not a real seat
  const saved = { FLEET_ADDRESS: process.env.FLEET_ADDRESS, PATH: process.env.PATH };
  process.env.FLEET_ADDRESS = `ghost-lane/h/${ghostMember}`;
  process.env.PATH = `${sentinelDir}${path.delimiter}${saved.PATH || ''}`;
  try {
    const fakeRowsBefore = fs.existsSync(fakeFleetLog) ? fs.readFileSync(fakeFleetLog, 'utf8').split('\n').length : 0;
    const r = graceRun({
      cb: { auto_restart: true, auto_restart_include: ['worker--claude', ghostMember], fresh_grace_growth: 50_000 },
      steps: [105_000, 160_000],
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /Context budget T2/, 'the outside identity must not release the fresh grace');
    assert.doesNotMatch(`${r.stderr}\n${r.stdout}`, new RegExp(ghostMember), 'the outside identity must not appear in the hook output');
    const fakeRowsAfter = fs.existsSync(fakeFleetLog) ? fs.readFileSync(fakeFleetLog, 'utf8').split('\n').length : 0;
    assert.ok(fakeRowsAfter > fakeRowsBefore, 'the stub fleet on the child PATH must be the one consulted (positive control)');
    const called = fs.existsSync(sentinelLog) ? fs.readFileSync(sentinelLog, 'utf8') : '';
    assert.strictEqual(called, '', `the outside fleet sentinel must never be executed; got: ${called}`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

// --- live file current context vs cumulative total_input_tokens ---
function perModelAcwEnv(modelId, acw) {
  const env = freshEnv();
  fs.writeFileSync(
    path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
    JSON.stringify({ modelSettings: { [modelId]: { autoCompactWindow: acw } } }),
  );
  return env;
}

test('live file: current_usage (160k) beats inflated total_input_tokens (305k) with per-model autoCompactWindow 350k (no T2)', () => {
  const env = perModelAcwEnv('claude-fable-5-1', 350_000);
  const sid = 'live-current-usage-160k';
  const writtenAt = new Date();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, sid, liveMainFixture({
    session_id: sid,
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 16,
      total_input_tokens: 305_000,
      current_usage: { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 155_000 },
    },
  }));
  const rowTs = new Date(writtenAt.getTime() - 5_000).toISOString();
  const r = runHook({
    transcript_path: tmpFile([usageLine(1_000, 155_000, 4_000, 10, rowTs)]),
    session_id: sid,
  }, env);
  assert.notStrictEqual(r.status, 2, `160k current_usage must not trigger T2 (stderr: ${r.stderr})`);
  assert.doesNotMatch(r.stderr, /Context budget T2/);
});

test('live file: current_usage 305k and transcript 305k with per-model autoCompactWindow 350k triggers the T2 prompt (exit 0) and states both model-window % and ~350k compaction point', () => {
  const env = perModelAcwEnv('claude-fable-5-1', 350_000);
  const sid = 'live-current-usage-305k';
  const writtenAt = new Date();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, sid, liveMainFixture({
    session_id: sid,
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 31,
      total_input_tokens: 305_000,
      current_usage: { input_tokens: 1_000, cache_creation_input_tokens: 4_000, cache_read_input_tokens: 300_000 },
    },
  }));
  const rowTs = new Date(writtenAt.getTime() - 5_000).toISOString();
  const r = runHook({
    transcript_path: tmpFile([usageLine(1_000, 300_000, 4_000, 10, rowTs)]),
    session_id: sid,
  }, env);
  assert.strictEqual(r.status, 0, `305k current_usage must trigger the T2 prompt (stderr: ${r.stderr})`);
  assert.match(r.stderr, /Context budget T2: context is 305k tokens/);
  assert.match(r.stderr, /87% of the ~350k auto-compact window/);
  assert.match(r.stderr, /31% of model window ~1000k \(statusline\)/);
});

test('live file: no current_usage, used_percentage 16 beats inflated total_input_tokens 305k (no T2)', () => {
  const env = perModelAcwEnv('claude-fable-5-1', 350_000);
  const sid = 'live-used-pct-16';
  const writtenAt = new Date();
  writeLiveMain(env.AUTOPILOT_LIVE_DIR, sid, liveMainFixture({
    session_id: sid,
    written_at: writtenAt.toISOString(),
    context_window: {
      context_window_size: 1_000_000,
      used_percentage: 16,
      total_input_tokens: 305_000,
    },
  }));
  const rowTs = new Date(writtenAt.getTime() - 5_000).toISOString();
  const r = runHook({
    transcript_path: tmpFile([usageLine(1_000, 155_000, 4_000, 10, rowTs)]),
    session_id: sid,
  }, env);
  assert.notStrictEqual(r.status, 2, `16% used_percentage (160k) must not trigger T2 (stderr: ${r.stderr})`);
  assert.doesNotMatch(r.stderr, /Context budget T2/);
});

test('noteCovers: a handoff first seen after a baseline covers a later fire, but not after 30k more growth', () => {
  const root = mkTmp(os.tmpdir(), 'note-covers-');
  const seatDir = path.join(root, 'worker--claude');
  fs.mkdirSync(seatDir, { recursive: true });
  const env = { AUTOPILOT_HANDOFF_ROOT: root };
  const st = { lastContext: 100000 };
  trackNote(st, 'worker--claude', env); // baseline: no note yet
  assert.deepStrictEqual(st.noteSeen, { file: null, ctx: null });
  fs.writeFileSync(path.join(seatDir, 'LATEST_WITH_NOTE'), '000001-note.md\n');
  trackNote(st, 'worker--claude', env); // the new note, seen at 100k
  assert.deepStrictEqual(st.noteSeen, { file: '000001-note.md', ctx: 100000 });
  const gate = { valid: true, file: '000001-note.md', ts: new Date(Date.now() - 60000).toISOString() };
  const fireAt = Date.now(); // fire AFTER the note was written
  st.lastContext = 110000;
  assert.strictEqual(noteCovers(st, gate, fireAt, env), true, '10k growth since the note was seen still covers');
  st.lastContext = 140000;
  assert.strictEqual(noteCovers(st, gate, fireAt, env), false, '40k growth since the note was seen does not cover');
  const fresh = { valid: true, file: '000001-note.md', ts: new Date(Date.now() + 1000).toISOString() };
  assert.strictEqual(noteCovers(st, fresh, fireAt, env), true, 'a note at/after the fire covers directly');
  assert.strictEqual(noteCovers(st, { valid: false, file: '000001-note.md', ts: fresh.ts }, fireAt, env), false);
});
