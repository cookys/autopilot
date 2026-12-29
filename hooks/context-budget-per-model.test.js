/**
 * BL-0205: context_budget.per_model (per-model T1/T2 by glob on the live file's model.id).
 * Run: node --test hooks/context-budget-per-model.test.js
 * All config lives in temp dirs; the host ~/.autopilot is never read or written.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { readContextBudget, applyPerModel, perModelWindow } = require('../scripts/lib/config-path.js');
const { resolveWindowTokens, inferWindowTokens, tiersForKnownWindow } = require('./context-budget-lib.js');
const { budgetWarning } = require('../scripts/lib/compaction-handoff.js');
const HOOK = path.join(__dirname, 'context-budget.js');

const made = [];
process.on('exit', () => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbud-pm-')); made.push(d); return d; }

const PER_MODEL = {
  'claude-*': { t1: 120_000, t2: 170_000 },
  'claude-fable-*': { t1: 150_000, t2: 200_000 },
  'claude-opus-*': { t1: 200_000, t2: 250_000 },
};
function read(config, env = {}, model) {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return readContextBudget({ env: { AUTOPILOT_CONFIG_FILE: file, ...env }, model });
}
const top = { context_budget: { t1: 300_000, t2: 350_000, per_model: PER_MODEL } };

test('match: the model glob replaces t1/t2 and counts as explicit', () => {
  const c = read(top, {}, 'claude-opus-4-8[1m]');
  assert.strictEqual(c.t1, 200_000);
  assert.strictEqual(c.t2, 250_000);
  assert.strictEqual(c.explicitT1 && c.explicitT2, true);
  assert.deepStrictEqual(c.warnings, []);
});

test('no match, no model id: the top-level tiers stay', () => {
  assert.strictEqual(read(top, {}, 'gpt-5').t1, 300_000);
  assert.strictEqual(read(top, {}, 'gpt-5').t2, 350_000);
  assert.strictEqual(read(top, {}, undefined).t1, 300_000);
  assert.strictEqual(read(top, {}, '').t2, 350_000);
});

test('several matching patterns: the most specific (most literal characters) wins', () => {
  const c = read(top, {}, 'claude-fable-5');
  assert.strictEqual(c.t1, 150_000);
  assert.strictEqual(c.t2, 200_000);
  // 'claude-*' alone catches a model no specific pattern covers
  assert.strictEqual(read(top, {}, 'claude-haiku-4').t2, 170_000);
});

test('env T1/T2 beat per_model (each tier independently)', () => {
  const c = read(top, { AUTOPILOT_CONTEXT_BUDGET_T1: '99000' }, 'claude-fable-5');
  assert.strictEqual(c.t1, 99_000);
  assert.strictEqual(c.t2, 200_000);
  const d = read(top, { AUTOPILOT_CONTEXT_BUDGET_T2: '260000' }, 'claude-fable-5');
  assert.strictEqual(d.t1, 150_000);
  assert.strictEqual(d.t2, 260_000);
});

test('bad entries: unknown key, non-positive-integer value, non-object entry warn and are ignored', () => {
  const cfg = { context_budget: { t1: 100_000, t2: 150_000, per_model: {
    'a-*': { t1: 110_000, step: 5 },
    'b-*': { t1: -1, t2: 'x' },
    'c-*': { t1: 1.5 },
    'd-*': 7,
    'e-*': { t2: 180_000 },
  } } };
  const c = read(cfg, {}, 'a-1');
  assert.strictEqual(c.t1, 110_000); // the good key of a partly bad entry still applies
  const w = c.warnings.join('\n');
  assert.match(w, /"a-\*" key "step" is not t1\|t2/);
  assert.match(w, /"b-\*" t1 -1 is not a positive integer/);
  assert.match(w, /"b-\*" t2 "x" is not a positive integer/);
  assert.match(w, /"c-\*" t1 1.5 is not a positive integer/);
  assert.match(w, /"d-\*" is not an object/);
  assert.strictEqual(read(cfg, {}, 'b-1').t1, 100_000); // fully bad entry changes nothing
  assert.strictEqual(read(cfg, {}, 'e-1').t2, 180_000); // partial entry overrides only its own tier
  assert.strictEqual(read(cfg, {}, 'e-1').t1, 100_000);
  // per_model of the wrong shape
  assert.match(read({ context_budget: { per_model: [] } }).warnings.join(), /per_model is not an object/);
  // negative control: a clean config says nothing
  assert.deepStrictEqual(read(top, {}, 'claude-fable-5').warnings, []);
});

test('applyPerModel works on an already-read cfg (what the hook does once it learns the model)', () => {
  const base = read(top, {});
  assert.strictEqual(base.t2, 350_000);
  assert.strictEqual(applyPerModel(base, 'claude-fable-5').t2, 200_000);
  assert.strictEqual(applyPerModel(base, undefined), base);
});

test('SessionStart budgetWarning uses the model tiers', () => {
  const dir = tmp();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ context_budget: { t2: 150_000, gap: 50_000, per_model: { 'big-*': { t2: 400_000 } } } }));
  const env = { AUTOPILOT_CONFIG_FILE: file };
  const resolve = () => ({ configured: 300_000, enabled: true }); // compaction point 267k
  assert.strictEqual(budgetWarning({ env, model: 'small-1', resolve }), null); // 150k + 50k fits
  const w = budgetWarning({ env, model: 'big-1', resolve });
  assert.match(w, /T2 400k \+ gap 50k/);
});

// Black box through the hook: remembered model id in state, 160k tokens on a remembered 1M window.
function usageLine(tokens) {
  return JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: {
    input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } });
}
function runHook(config, model, extraEnv = {}, tokens = 210_000, settings = null, seedWindow = null) {
  const dir = tmp();
  const cfgFile = path.join(dir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(config));
  if (settings) {
    fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify(settings));
  }
  const tpath = path.join(dir, 't.jsonl');
  fs.writeFileSync(tpath, `${usageLine(tokens)}\n`);
  const sid = 'pm-session';
  const seed = { calls: 0, lastT1Context: 0, lastT2Context: 0, lastContext: 0, observedMax: 0 };
  if (model) seed.knownModel = model;
  if (seedWindow) seed.knownWindow = seedWindow;
  fs.writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify(seed));
  const env = {
    ...process.env, HOME: dir, AUTOPILOT_CONFIG_FILE: cfgFile, AUTOPILOT_CONTEXT_BUDGET_DIR: dir,
    AUTOPILOT_LIVE_DIR: path.join(dir, 'live'), AUTOPILOT_MANAGED_SETTINGS_FILE: path.join(dir, 'none.json'),
    CLAUDE_PROJECT_DIR: dir, CLAUDE_CODE_SESSION_ID: sid,
  };
  for (const k of ['AUTOPILOT_CONTEXT_BUDGET_MODE', 'AUTOPILOT_CONTEXT_BUDGET_T1', 'AUTOPILOT_CONTEXT_BUDGET_T2', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW']) delete env[k];
  Object.assign(env, extraEnv);
  return { ...spawnSync('node', [HOOK], { input: JSON.stringify({ transcript_path: tpath, session_id: sid }), encoding: 'utf8', env }), dir };
}

test('hook: the remembered model picks the tiers (fable T2 200k fires at 210k; opus 250k stays quiet)', () => {
  const cfg = { context_budget: { t2: 250_000, soft_trigger: 0, per_model: PER_MODEL } };
  assert.match(runHook(cfg, 'claude-fable-5').stderr, /Context budget T2/);
  // negative controls: another model, no model id, and env T2 all stay quiet at 210k
  assert.doesNotMatch(runHook(cfg, 'claude-opus-4-8[1m]').stderr, /Context budget T/);
  assert.doesNotMatch(runHook(cfg, undefined).stderr, /Context budget T/);
  assert.doesNotMatch(runHook(cfg, 'claude-fable-5', { AUTOPILOT_CONTEXT_BUDGET_T2: '400000' }).stderr, /Context budget T/);
});

test('per-model window: glimmer* 393216/350000 beats inference at 250k, never 1M/850k', () => {
  const cfg = { context_budget: { soft_trigger: 0, per_model: { 'glimmer*': { window: 393_216, autoCompactWindow: 350_000 } } } };
  const c = read(cfg, {}, 'glimmer-1.5');
  assert.deepStrictEqual(perModelWindow(c, 'glimmer-1.5'), { window: 393_216, autoCompactWindow: 350_000 });
  assert.strictEqual(resolveWindowTokens({ observedMax: 250_000, configuredWindow: perModelWindow(c, 'glimmer-1.5').window }), 393_216);
  const tiers = tiersForKnownWindow(c, 393_216, 'session', 350_000);
  assert.strictEqual(tiers.inferredWindow, 393_216);
  assert.notStrictEqual(tiers.t2, 850_000);
  assert.strictEqual(tiers.compactionPoint, 350_000);
});

test('per-model ACW does not override an env CLAUDE_CODE_AUTO_COMPACT_WINDOW (reverse: 250k env beats 350k per-model)', () => {
  const cfg = { context_budget: { soft_trigger: 0, per_model: { 'glimmer*': { window: 393_216, autoCompactWindow: 350_000 } } } };
  // Point 350k -> t2 300k: 210k stays quiet. Env 250k -> t2 200k: 210k fires T2.
  assert.doesNotMatch(runHook(cfg, 'glimmer-1.5', {}, 210_000).stderr, /Context budget T/);
  assert.match(runHook(cfg, 'glimmer-1.5', { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' }, 210_000).stderr, /Context budget T2/);
});

test('no per-model config: inference fallback unchanged (250k -> 1M)', () => {
  assert.strictEqual(inferWindowTokens(250_000), 1_000_000);
  assert.strictEqual(resolveWindowTokens({ observedMax: 250_000 }), 1_000_000);
  assert.strictEqual(perModelWindow(read({ context_budget: {} }, {}, 'x-1'), 'x-1'), null);
});

test('per-model window 262144 for a 250k observation resolves to 262144, live wins over configured', () => {
  const c = read({ context_budget: { per_model: { 'small-*': { window: 262_144 } } } }, {}, 'small-1');
  assert.deepStrictEqual(perModelWindow(c, 'small-1'), { window: 262_144 });
  assert.strictEqual(resolveWindowTokens({ observedMax: 250_000, configuredWindow: 262_144 }), 262_144);
  assert.strictEqual(resolveWindowTokens({ observedMax: 250_000, configuredWindow: 262_144, liveWindow: 1_000_000 }), 1_000_000);
});

test('illegal per-model window values warn and are ignored', () => {
  const c = read({ context_budget: { per_model: {
    'str-*': { window: '393216' },
    'over-*': { window: 262_144, autoCompactWindow: 300_000 },
    'ok-*': { window: 393_216, autoCompactWindow: 350_000 },
  } } }, {}, 'str-1');
  const w = c.warnings.join('\n');
  assert.match(w, /"str-\*" window "393216" is not a positive integer/);
  assert.match(w, /"over-\*" autoCompactWindow 300000 exceeds window 262144/);
  assert.strictEqual(perModelWindow(c, 'str-1'), null);
  assert.deepStrictEqual(perModelWindow(c, 'over-1'), { window: 262_144 });
  assert.deepStrictEqual(perModelWindow(c, 'ok-1'), { window: 393_216, autoCompactWindow: 350_000 });
});

test('hook: switching knownModel re-derives window/T2 from the new model (acw cache keyed by model)', () => {
  const cfg = { context_budget: { soft_trigger: 0, hard_trigger: 0, per_model: {
    'big-*': { window: 393_216, autoCompactWindow: 350_000 },
    'small-*': { window: 262_144 },
  } } };
  // big: point 350k -> t2 300k cap, 250k stays quiet; small: window 262144 -> t2 212144, 250k fires.
  assert.doesNotMatch(runHook(cfg, 'big-1', {}, 250_000).stderr, /Context budget T/);
  assert.match(runHook(cfg, 'small-1', {}, 250_000).stderr, /Context budget T[23]/);
  assert.match(runHook(cfg, 'small-1', {}, 250_000).stderr, /per_model/);
});

test('hook: model.id of the fresh statusline live file picks the tiers', () => {
  const cfg = { context_budget: { t1: 200_000, t2: 250_000, per_model: PER_MODEL } };
  const run = (modelId) => {
    const live = fs.mkdtempSync('/dev/shm/ctxbud-pm-live-'); // the live dir must be RAM-backed
    made.push(live);
    fs.chmodSync(live, 0o700);
    fs.mkdirSync(path.join(live, 'context'), { mode: 0o700 });
    fs.writeFileSync(path.join(live, 'context', 'pm-session.json'), JSON.stringify({
      schema_version: 1, session_id: 'pm-session', written_at: new Date().toISOString(),
      model: { id: modelId },
      context_window: { context_window_size: 1_000_000, total_input_tokens: 160_000 },
    }));
    const r = runHook(cfg, undefined, { AUTOPILOT_LIVE_DIR: live });
    return { ...r, state: JSON.parse(fs.readFileSync(path.join(r.dir, 'pm-session.json'), 'utf8')) };
  };
  const r = run('claude-fable-5[1m]');
  assert.strictEqual(r.state.knownModel, 'claude-fable-5[1m]');
  assert.doesNotMatch(r.stderr, /Context budget T1/);
});

// ACW precedence (single rule, both paths): resolve() value wins unless it is
// absent or a settings 'default'; then a per-model autoCompactWindow wins.
const PM_ACW_CFG = { context_budget: { soft_trigger: 0, per_model: { 'glimmer*': { window: 393_216, autoCompactWindow: 350_000 } } } };
const PM_ACW_ONLY_CFG = { context_budget: { soft_trigger: 0, per_model: { 'glimmer*': { autoCompactWindow: 250_000 } } } };

test('ACW precedence (a): model-specific resolve value beats per-model autoCompactWindow', () => {
  // resolve model 200k -> t2 141950, so 210k fires; per-model 350k -> t2 300k would stay quiet.
  const r = runHook(PM_ACW_CFG, 'glimmer-1.5', {}, 210_000, { modelSettings: { 'glimmer-1.5': { autoCompactWindow: 200_000 } } });
  assert.match(r.stderr, /Context budget T2/);
});

test('ACW precedence (d): env resolve value beats per-model autoCompactWindow', () => {
  // env 250k -> t2 200k cap, so 210k fires; per-model 350k -> t2 300k would stay quiet.
  const r = runHook(PM_ACW_CFG, 'glimmer-1.5', { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' }, 210_000);
  assert.match(r.stderr, /Context budget T2/);
});

test('ACW precedence (c): no resolve value + only-autoCompactWindow per-model entry wins', () => {
  // Remembered 1M window; per-model ACW 250k (no window in the entry) -> t2 200k cap, 210k fires.
  // Without the per-model ACW the point would be 1M -> t2 850k, quiet.
  const r = runHook(PM_ACW_ONLY_CFG, 'glimmer-1.5', {}, 210_000, null, 1_000_000);
  assert.match(r.stderr, /Context budget T2/);
});

test('inferred window: ACW-only per-model entry derives T2 from the ACW, not the 200K default', () => {
  // No live/remembered/override window; 210k observed infers a 1M window. ACW-only
  // per-model entry 120k -> point 120k, T2 = round((120k - 33k) * 0.85) = 74k.
  // Without the ACW the 200K-calibrated default keeps T2 at 150k.
  const cfg = { context_budget: { soft_trigger: 0, per_model: { 'glimmer*': { autoCompactWindow: 120_000 } } } };
  const r = runHook(cfg, 'glimmer-1.5', {}, 210_000);
  assert.match(r.stderr, /Context budget T2/);
  assert.match(r.stderr, /\(threshold 74k\)/, r.stderr);
  // reverse control: no ACW anywhere keeps the scaleTiers default (150k).
  const plain = runHook({ context_budget: { soft_trigger: 0 } }, 'glimmer-1.5', {}, 210_000);
  assert.match(plain.stderr, /\(threshold 150k\)/, plain.stderr);
});

function runLiveHook(config, modelId, tokens, settings) {
  const live = fs.mkdtempSync('/dev/shm/ctxbud-pm-live-'); // RAM-backed, as readLive requires
  made.push(live);
  fs.chmodSync(live, 0o700);
  fs.mkdirSync(path.join(live, 'context'), { mode: 0o700 });
  fs.writeFileSync(path.join(live, 'context', 'pm-session.json'), JSON.stringify({
    schema_version: 1, session_id: 'pm-session', written_at: new Date().toISOString(),
    model: { id: modelId },
    context_window: { context_window_size: 1_000_000, total_input_tokens: tokens },
  }));
  return runHook(config, undefined, { AUTOPILOT_LIVE_DIR: live }, tokens, settings);
}

test('ACW precedence (b): scope default resolve value loses to per-model autoCompactWindow (live path)', () => {
  // Settings default 200k -> t2 141950 would fire at 210k; per-model 350k -> t2 300k cap stays quiet.
  const r = runLiveHook(PM_ACW_CFG, 'glimmer-1.5', 210_000, { autoCompactWindow: 200_000 });
  assert.doesNotMatch(r.stderr, /Context budget T/);
});

test('ACW precedence (e): live/statusline path uses per-model ACW when resolve has no value', () => {
  // Per-model ACW 250k -> t2 200k cap, so 210k fires; no ACW -> point 1M -> t2 850k, quiet.
  const r = runLiveHook(PM_ACW_ONLY_CFG, 'glimmer-1.5', 210_000, null);
  assert.match(r.stderr, /Context budget T2/);
});
