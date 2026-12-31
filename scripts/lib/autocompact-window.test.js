'use strict';
// Unit tests for scripts/lib/autocompact-window.js — the pure helpers (canonicalModel, envWindow,
// settingsValue) and resolve()'s precedence rules. Fixtures only: a scratch dir stands in for HOME,
// CLAUDE_CONFIG_DIR and the policy settings file, so the live ~/.claude is never read.
// Contract: the module header (scripts/lib/autocompact-window.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolve, canonicalModel, envWindow, settingsValue } = require('./autocompact-window.js');

// --- canonicalModel: a dated, -vN or [1m] spelling of a model id resolves to the plain id
test('canonicalModel: [1m], -vN and dated spellings collapse to the plain id', () => {
  assert.equal(canonicalModel('claude-opus-5-6[1m]'), 'claude-opus-5-6');
  assert.equal(canonicalModel('claude-opus-5-6[2m]'), 'claude-opus-5-6');
  assert.equal(canonicalModel('CLAUDE-OPUS-5-6-v2'), 'claude-opus-5-6');
  assert.equal(canonicalModel('Claude-Opus-5-6-20261001'), 'claude-opus-5-6');
  assert.equal(canonicalModel('  claude-opus-5-6  '), 'claude-opus-5-6');
  assert.equal(canonicalModel('claude-opus-5-6'), 'claude-opus-5-6');
});

test('canonicalModel: an empty or non-string id is null', () => {
  assert.equal(canonicalModel(''), null);
  assert.equal(canonicalModel(null), null);
  assert.equal(canonicalModel(undefined), null);
  assert.equal(canonicalModel(42), null);
  assert.equal(canonicalModel({}), null);
});

// --- envWindow: a positive number is rounded and clamped into [100000, 1000000]
test('envWindow: a positive number is rounded and clamped into the window range', () => {
  assert.equal(envWindow('200000'), 200000);
  assert.equal(envWindow(' 250000 '), 250000);
  assert.equal(envWindow('50000'), 100000); // below the floor: raised
  assert.equal(envWindow('2000000'), 1000000); // above the ceiling: capped
  assert.equal(envWindow('200000.6'), 200001); // rounded
});

test('envWindow: a non-positive, non-numeric, empty or non-string value is not set', () => {
  assert.equal(envWindow('0'), null);
  assert.equal(envWindow('-5'), null);
  assert.equal(envWindow('abc'), null);
  assert.equal(envWindow(''), null);
  assert.equal(envWindow(200000), null); // not a string
  assert.equal(envWindow(null), null);
  assert.equal(envWindow(undefined), null);
});

// --- settingsValue: "auto" (= not set) or an integer in [100000, 1000000]; anything else is ignored
test('settingsValue: "auto" means not set; an integer in range passes through', () => {
  assert.equal(settingsValue('auto'), 'auto');
  assert.equal(settingsValue(100000), 100000);
  assert.equal(settingsValue(200000), 200000);
  assert.equal(settingsValue(1000000), 1000000);
});

test('settingsValue: out-of-range, fractional and string values are ignored', () => {
  assert.equal(settingsValue(99999), undefined);
  assert.equal(settingsValue(1000001), undefined);
  assert.equal(settingsValue(200000.5), undefined);
  assert.equal(settingsValue('200000'), undefined);
  assert.equal(settingsValue(undefined), undefined);
});

// --- resolve(): fixtures only. The scratch dir is HOME, CLAUDE_CONFIG_DIR and the policy file.
function fixture(t, files = {}, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autocompact-window-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, 'config');
  fs.mkdirSync(cfg);
  const managed = path.join(dir, 'managed-settings.json');
  fs.writeFileSync(managed, JSON.stringify(files.managed || {}));
  if (files.user) fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify(files.user));
  return {
    managed,
    opts: {
      // A minimal env: the host's own CLAUDE_CODE_AUTO_COMPACT_WINDOW / DISABLE_* never leak in.
      env: { AUTOPILOT_MANAGED_SETTINGS_FILE: managed, ...env },
      home: dir,
      configDir: cfg,
      claudeJsonPath: path.join(dir, 'claude.json'),
    },
  };
}

test('resolve: the env window beats the settings file', (t) => {
  const f = fixture(t, { managed: { autoCompactWindow: 250000 } }, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000' });
  const r = resolve(f.opts);
  assert.equal(r.configured, 400000);
  assert.equal(r.source, 'env');
  assert.equal(r.origin, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.equal(r.scope, null); // the env sets a window, not a settings scope
});

test('resolve: an env window outside the range is still clamped, and a non-number falls through', (t) => {
  const f = fixture(t, { managed: { autoCompactWindow: 250000 } });
  const low = resolve({ ...f.opts, env: { ...f.opts.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' } });
  assert.equal(low.configured, 100000);
  assert.equal(low.source, 'env');
  const high = resolve({ ...f.opts, env: { ...f.opts.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2000000' } });
  assert.equal(high.configured, 1000000);
  assert.equal(high.source, 'env');
  const notANumber = resolve({ ...f.opts, env: { ...f.opts.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'lots' } });
  assert.equal(notANumber.configured, 250000);
  assert.equal(notANumber.source, 'settings');
});

test('resolve: a top-level key in the settings file wins over an earlier per-model entry', (t) => {
  const f = fixture(t, {
    user: { modelSettings: { 'claude-opus-5-6': { autoCompactWindow: 300000 } } },
    managed: { autoCompactWindow: 250000 },
  });
  const r = resolve({ ...f.opts, model: 'claude-opus-5-6' });
  assert.equal(r.configured, 250000);
  assert.equal(r.source, 'settings');
  assert.equal(r.scope, 'default');
  assert.equal(r.origin, f.managed);
  assert.deepEqual(r.per_model, {}); // the top-level key dropped the earlier file's per-model entry
});

test('resolve: the queried model\'s own per-model entry wins over the same file\'s top-level default', (t) => {
  const f = fixture(t, {
    managed: { autoCompactWindow: 250000, modelSettings: { 'claude-opus-5-6': { autoCompactWindow: 300000 } } },
  });
  const mine = resolve({ ...f.opts, model: 'claude-opus-5-6' });
  assert.equal(mine.configured, 300000);
  assert.equal(mine.scope, 'model');
  const other = resolve({ ...f.opts, model: 'claude-sonnet-5-5' });
  assert.equal(other.configured, 250000);
  assert.equal(other.scope, 'default');
  assert.deepEqual(other.per_model, { 'claude-opus-5-6': 300000 });
});

test('resolve: nothing set anywhere is configured null, never a guessed number', (t) => {
  const f = fixture(t, {});
  const r = resolve({ ...f.opts, model: 'claude-opus-5-6' });
  assert.equal(r.configured, null);
  assert.equal(r.source, null);
  assert.equal(r.origin, null);
  assert.equal(r.enabled, true);
});
