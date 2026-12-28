/**
 * Bootline (Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6): the SessionStart budget line must state the
 * EFFECTIVE T2 the context-budget judgment fires at — the same context-budget-lib.js computation
 * (tiersForKnownWindow with the seat's autoCompactWindow and the per-model cfg), never the raw
 * configured t2. The incident printed "T2 750k" while the judgment fired at 300k under a 350k
 * autoCompactWindow. When a value cannot be read at all the line says 讀不到, never a guess.
 * Run: node --test hooks/context-budget-bootline.test.js
 * All config lives in temp dirs; the host ~/.autopilot is never read or written.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { budgetWarning } = require('../scripts/lib/compaction-handoff.js');
const lib = require('../hooks/context-budget-lib.js');
const { readContextBudget } = require('../scripts/lib/config-path.js');

const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bootline-')); made.push(d); return d; }
// The live dir must be RAM-backed (live-state-dir resolveLiveDir); /dev/shm like the per-model suite.
function liveDir() { const d = fs.mkdtempSync('/dev/shm/bootline-live-'); fs.chmodSync(d, 0o700); made.push(d); return d; }

// The judgment's own effective T2 for the same inputs (context-budget.js: the live/remembered path
// calls tiersForKnownWindow(cfg, window, seat, acw); the unknown-window path calls scaleTiers,
// which never changes t2).
function judgmentT2(cfg, window, acw) {
  return window !== null ? lib.tiersForKnownWindow(cfg, window, null, acw).t2 : lib.scaleTiers(cfg, lib.inferWindowTokens(0)).t2;
}
const k = (n) => `${Math.round(n / 1000)}k`;

function envFor(config, extra = {}) {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ context_budget: config }));
  return { AUTOPILOT_CONFIG_FILE: file, ...extra };
}

test('incident: autoCompactWindow 350000 — the bootline T2 is never the configured 750k and is the judgment value when stated', () => {
  const cfg = envFor({ t2: 750_000 }, { AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  const read = readContextBudget({ env: cfg });
  const effective = judgmentT2(read, 1_000_000, 350_000);
  assert.strictEqual(effective, 300_000); // the value the judgment fires at (350k point - 33k buffer - 17k gap, fixed margin)
  const w = budgetWarning({ env: cfg, resolve: () => ({ configured: 350_000, enabled: true }) });
  assert.ok(w === null || !/T2 750k/.test(w), `bootline must not state the configured 750k: ${w}`);
  if (w !== null) assert.match(w, new RegExp(`T2 ${k(effective)} \\+ gap`)); // whatever it states is the judgment value
});

test('known window where the warning still fires: the stated T2 equals the judgment value, not the configured 750k', () => {
  // acw 100000 (the floor): compaction point 67000. The configured t2 750000 would say "T2 750k";
  // the judgment's effective tier for a 1M model is round(67000 x 0.85) = 56950.
  const cfg = envFor({ t2: 750_000 }, { AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  const effective = judgmentT2(readContextBudget({ env: cfg }), 1_000_000, 100_000);
  assert.strictEqual(effective, 56_950);
  const w = budgetWarning({ env: cfg, resolve: () => ({ configured: 100_000, enabled: true }) });
  assert.ok(w, 'the warning must fire (effective T2 + gap above the compaction point)');
  assert.match(w, new RegExp(`effective T2 ${k(effective)} \\+ gap 17k`));
  assert.doesNotMatch(w, /750k/);
  // Point 3: the effective T2 (56950) is still under the compaction point (67000) — only the gap after it
  // is insufficient. It must NOT be called "never reached".
  assert.match(w, /gap after T2 is insufficient \(間距不足\)/);
  assert.doesNotMatch(w, /never reached/);
  // The "no handoff reminder comes first" conclusion is only true when T2 itself is never reached; here
  // T2 IS reached (the reminder fires), so that sentence contradicts the 間距不足 statement and must not appear.
  assert.doesNotMatch(w, /no handoff reminder comes first/);
  assert.ok(w.includes(`Window that fits: ${effective + 17_000 + 33_000} (t2 + gap + 33000)`), `suggestion: ${w}`);
});

test('unknown window, no fixed override: the bootline cannot state a window-dependent T2 — 讀不到, never the configured number', () => {
  const cfg = envFor({ t2: 750_000 });
  // The judgment still keeps the configured t2 (its unknown-window path scales, never up). Unchanged.
  assert.strictEqual(judgmentT2(readContextBudget({ env: cfg }), null, 350_000), 750_000);
  const w = budgetWarning({ env: cfg, resolve: () => ({ configured: 350_000, enabled: true }) });
  assert.ok(w, 'the warning still fires (configured t2 + gap is above the compaction point)');
  assert.match(w, /讀不到/);
  assert.doesNotMatch(w, /750k/);
  assert.doesNotMatch(w, /T2 750k/);
  assert.doesNotMatch(w, /Window that fits/);
});

test('env T2: the formula is off in the judgment and in the bootline, so the env value is stated when it does not fit', () => {
  const cfg = envFor({ t2: 150_000 }, { AUTOPILOT_CONTEXT_BUDGET_T2: '750000', AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  assert.strictEqual(judgmentT2(readContextBudget({ env: cfg }), 1_000_000, 350_000), 750_000);
  const w = budgetWarning({ env: cfg, resolve: () => ({ configured: 350_000, enabled: true }) });
  assert.match(w, /effective T2 750k \+ gap 17k = 767k is above it, so T2 is never reached/);
});

test('per-model t2 under a known window: the formula tier wins (the same supersession the judgment makes)', () => {
  const cfg = envFor({ t2: 150_000, gap: 50_000, per_model: { 'big-*': { t2: 400_000 } } }, { AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  const read = readContextBudget({ env: cfg, model: 'big-1' });
  assert.strictEqual(read.t2, 400_000); // per-model tier, as the judgment reads it
  const effective = judgmentT2(read, 1_000_000, 100_000);
  assert.strictEqual(effective, 56_950); // the formula supersedes the per-model 400k exactly as in the hook
  const w = budgetWarning({ env: cfg, model: 'big-1', resolve: () => ({ configured: 100_000, enabled: true }) });
  assert.match(w, /effective T2 57k \+ gap 50k/);
  assert.doesNotMatch(w, /400k|750k/);
});

test('window from the session statusline live file (stale is fine: a window never goes stale)', () => {
  const live = liveDir();
  fs.mkdirSync(path.join(live, 'context'));
  fs.writeFileSync(path.join(live, 'context', 'sid-b.json'), JSON.stringify({
    schema_version: 1, session_id: 'sid-b', written_at: '2026-10-17T00:00:00.000Z',
    model: { id: 'claude-fable-5' },
    context_window: { context_window_size: 1_000_000, total_input_tokens: 1 },
  }));
  const cfg = envFor({ t2: 750_000 }, { AUTOPILOT_LIVE_DIR: live });
  // 350k acw: the effective 300k + 17k gap fits under the 317k compaction point -> no warning at all.
  assert.strictEqual(budgetWarning({ env: cfg, sessionId: 'sid-b', resolve: () => ({ configured: 350_000, enabled: true }) }), null);
  // 100k acw: the warning fires and states the effective tier, never the configured 750k.
  const w = budgetWarning({ env: cfg, sessionId: 'sid-b', resolve: () => ({ configured: 100_000, enabled: true }) });
  assert.match(w, /effective T2 57k \+ gap 17k/);
  assert.doesNotMatch(w, /750k/);
});

test('window remembered in the context-budget state file', () => {
  const live = liveDir();
  const stateDir = tmp();
  fs.writeFileSync(path.join(stateDir, 'sid-c.json'), JSON.stringify({ calls: 0, knownWindow: 1_000_000 }));
  const cfg = envFor({ t2: 750_000 }, { AUTOPILOT_LIVE_DIR: live, AUTOPILOT_CONTEXT_BUDGET_DIR: stateDir });
  assert.strictEqual(budgetWarning({ env: cfg, sessionId: 'sid-c', resolve: () => ({ configured: 350_000, enabled: true }) }), null);
  const w = budgetWarning({ env: cfg, sessionId: 'sid-c', resolve: () => ({ configured: 100_000, enabled: true }) });
  assert.match(w, /effective T2 57k \+ gap 17k/);
  assert.doesNotMatch(w, /750k/);
});

test('mode off: no warning; compaction off or no autoCompactWindow: nothing to compare, no warning', () => {
  const off = envFor({ t2: 750_000, mode: 'off' }, { AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  assert.strictEqual(budgetWarning({ env: off, resolve: () => ({ configured: 350_000, enabled: true }) }), null);
  const cfg = envFor({ t2: 750_000 }, { AUTOPILOT_CONTEXT_WINDOW: '1000000' });
  assert.strictEqual(budgetWarning({ env: cfg, resolve: () => ({ configured: 350_000, enabled: false }) }), null);
  assert.strictEqual(budgetWarning({ env: cfg, resolve: () => ({ configured: null, enabled: true }) }), null);
});

// Point 2: a config that throws while computing the window (context_budget.window set to a non-number)
// must not go silent — it returns a 讀不到 line, and never throws (the caller would drop a throw to '').
test('throwing window config: states 讀不到, does not throw and does not go silent', () => {
  const cfg = envFor({ t2: 750_000, window: true }); // true.trim() throws in normWindowOverride
  let w;
  assert.doesNotThrow(() => { w = budgetWarning({ env: cfg, resolve: () => ({ configured: 350_000, enabled: true }) }); });
  assert.ok(w, 'the block must not go silent on a throwing config');
  assert.match(w, /讀不到/);
  assert.doesNotMatch(w, /T2 750k/);
  assert.doesNotMatch(w, /Window that fits/);
});

// Point 4: when the suggested window exceeds the model window, do not give that unreachable suggestion —
// state the model ceiling instead.
test('suggested window exceeds the model window: no suggestion, state the ceiling', () => {
  // env T2 180k (fixed override) under a 200k model window, acw 200k: compaction point 167k; T2+gap 197k
  // is above it (fires) and the suggested 230k is above the 200k model window.
  const cfg = envFor({ t2: 150_000 }, { AUTOPILOT_CONTEXT_BUDGET_T2: '180000', AUTOPILOT_CONTEXT_WINDOW: '200000' });
  const w = budgetWarning({ env: cfg, resolve: () => ({ configured: 200_000, enabled: true }) });
  assert.ok(w, 'the warning must fire');
  assert.match(w, /200k window is the ceiling/);
  assert.doesNotMatch(w, /Window that fits/);
  assert.doesNotMatch(w, /230000/);
});
