'use strict';

/**
 * Tests for scripts/lib/residue-config.js — the one resolver for the `residue`
 * knobs (worktree/branch auto-reap).
 * Run: node --test scripts/residue-config.test.js
 *
 * All config reads land in an mkdtemp HOME (or an explicit AUTOPILOT_CONFIG_FILE
 * inside one); env is always passed explicitly, never taken from process.env.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadResidueConfig, DEFAULTS } = require('./lib/residue-config.js');

const CLI = path.join(__dirname, 'lib', 'residue-config.js');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'residue-config-test-'));
test.after(() => fs.rmSync(TMP_ROOT, { recursive: true, force: true }));

// A fresh fake home per case: <root>/.autopilot/config.json is the only file read.
function fakeHome(name) {
  const home = path.join(TMP_ROOT, name);
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  return home;
}

function writeConfig(home, doc) {
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), JSON.stringify(doc));
}

test('defaults: no config file and empty env give the built-in defaults (auto_reap/tmp_prune off)', () => {
  const home = fakeHome('defaults');
  const cfg = loadResidueConfig({ env: {}, home });
  assert.deepEqual(cfg, { ...DEFAULTS, branch_prefixes: [] });
  assert.equal(DEFAULTS.auto_reap, false);
  assert.equal(DEFAULTS.tmp_prune, false);
  assert.equal(DEFAULTS.delete_branches, false);
  assert.equal(DEFAULTS.lease_hours, 72);
  assert.equal(DEFAULTS.archive_branch_days, 14);
  assert.equal(DEFAULTS.archive_remind_days, 90);
});

test('opt-in knobs stay false with missing residue, corrupt config, wrong types, or other env values', () => {
  for (const [name, doc] of [
    ['no-residue', {}],
    ['empty-residue', { residue: {} }],
    ['wrong-types', { residue: { auto_reap: 'true', tmp_prune: 'true' } }],
    ['numeric-types', { residue: { auto_reap: 1, tmp_prune: 1 } }],
  ]) {
    const home = fakeHome(name);
    writeConfig(home, doc);
    const cfg = loadResidueConfig({ env: {}, home });
    assert.equal(cfg.auto_reap, false, `${name}: auto_reap falls back to false`);
    assert.equal(cfg.tmp_prune, false, `${name}: tmp_prune falls back to false`);
  }
  const corrupt = fakeHome('corrupt-off');
  fs.writeFileSync(path.join(corrupt, '.autopilot', 'config.json'), '{ not json');
  const cfg = loadResidueConfig({ env: {}, home: corrupt });
  assert.equal(cfg.auto_reap, false);
  assert.equal(cfg.tmp_prune, false);

  const envHome = fakeHome('other-env-values');
  for (const [env, why] of [
    [{ AUTOPILOT_RESIDUE_AUTO_REAP: 'true', AUTOPILOT_RESIDUE_TMP_PRUNE: 'true' }, 'strings "true" are not 1'],
    [{ AUTOPILOT_RESIDUE_AUTO_REAP: 'yes', AUTOPILOT_RESIDUE_TMP_PRUNE: 'on' }, 'other words stay off'],
    [{ AUTOPILOT_RESIDUE_AUTO_REAP: '2', AUTOPILOT_RESIDUE_TMP_PRUNE: '0' }, 'non-0/1 env stays off'],
    [{ AUTOPILOT_RESIDUE_AUTO_REAP: '0', AUTOPILOT_RESIDUE_TMP_PRUNE: '0' }, '0 keeps both off'],
  ]) {
    const out = loadResidueConfig({ env, home: envHome });
    assert.equal(out.auto_reap, false, `env ${JSON.stringify(env)}: ${why}`);
    assert.equal(out.tmp_prune, false, `env ${JSON.stringify(env)}: ${why}`);
  }
});

test('explicit config true opts in; auto_reap alone leaves tmp_prune off', () => {
  const both = fakeHome('config-both-on');
  writeConfig(both, { residue: { auto_reap: true, tmp_prune: true } });
  const cfg = loadResidueConfig({ env: {}, home: both });
  assert.equal(cfg.auto_reap, true);
  assert.equal(cfg.tmp_prune, true);

  const onlyReap = fakeHome('config-only-reap');
  writeConfig(onlyReap, { residue: { auto_reap: true } });
  const only = loadResidueConfig({ env: {}, home: onlyReap });
  assert.equal(only.auto_reap, true);
  assert.equal(only.tmp_prune, false);

  const onlyTmp = fakeHome('config-only-tmp');
  writeConfig(onlyTmp, { residue: { tmp_prune: true } });
  const tmpOnly = loadResidueConfig({ env: {}, home: onlyTmp });
  assert.equal(tmpOnly.auto_reap, false);
  assert.equal(tmpOnly.tmp_prune, true);
});

test('explicit env 1 opts in independently (auto_reap alone leaves tmp_prune off)', () => {
  const home = fakeHome('env-optin');
  const reap = loadResidueConfig({ env: { AUTOPILOT_RESIDUE_AUTO_REAP: '1' }, home });
  assert.equal(reap.auto_reap, true);
  assert.equal(reap.tmp_prune, false);
  const tmp = loadResidueConfig({ env: { AUTOPILOT_RESIDUE_TMP_PRUNE: '1' }, home });
  assert.equal(tmp.auto_reap, false);
  assert.equal(tmp.tmp_prune, true);
});

test('config file tier: residue block overrides defaults', () => {
  const home = fakeHome('file-tier');
  writeConfig(home, {
    residue: {
      auto_reap: true,
      tmp_prune: true,
      delete_branches: true,
      lease_hours: 24,
      archive_branch_days: 7,
      archive_remind_days: 30,
      branch_prefixes: ['feat/', 'fix-x'],
    },
  });
  const cfg = loadResidueConfig({ env: {}, home });
  assert.equal(cfg.auto_reap, true);
  assert.equal(cfg.tmp_prune, true);
  assert.equal(cfg.delete_branches, true);
  assert.equal(cfg.lease_hours, 24);
  assert.equal(cfg.archive_branch_days, 7);
  assert.equal(cfg.archive_remind_days, 30);
  assert.deepEqual(cfg.branch_prefixes, ['feat/', 'fix-x']);
});

test('env tier beats config file; only exact 0/1 toggles and positive numbers count', () => {
  const home = fakeHome('env-tier');
  writeConfig(home, { residue: { auto_reap: false, lease_hours: 24 } });
  const cfg = loadResidueConfig({
    env: {
      AUTOPILOT_RESIDUE_AUTO_REAP: '1',
      AUTOPILOT_RESIDUE_TMP_PRUNE: '0',
      AUTOPILOT_RESIDUE_DELETE_BRANCHES: '1',
      AUTOPILOT_RESIDUE_LEASE_HOURS: '48',
      AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS: '3.5',
      AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS: '45',
    },
    home,
  });
  assert.equal(cfg.auto_reap, true); // env re-enables over config false
  assert.equal(cfg.tmp_prune, false);
  assert.equal(cfg.delete_branches, true);
  assert.equal(cfg.lease_hours, 48);
  assert.equal(cfg.archive_branch_days, 3.5);
  assert.equal(cfg.archive_remind_days, 45);

  // Not '0'/'1' -> ignored, config value stands.
  const loose = loadResidueConfig({ env: { AUTOPILOT_RESIDUE_AUTO_REAP: 'yes' }, home });
  assert.equal(loose.auto_reap, false);
});

test('malformed values fall back to the lower tier, never throw', () => {
  const home = fakeHome('malformed');
  writeConfig(home, {
    residue: {
      lease_hours: -5, // not positive
      archive_branch_days: '7', // string, not a number
      archive_remind_days: 0,
      auto_reap: 'false', // string, not a boolean
      tmp_prune: 'true', // string, not a boolean
      branch_prefixes: ['ok/', 'bad prefix', 42, '', 'a'.repeat(100), 'x'],
    },
  });
  const cfg = loadResidueConfig({
    env: {
      AUTOPILOT_RESIDUE_LEASE_HOURS: 'abc',
      AUTOPILOT_RESIDUE_ARCHIVE_BRANCH_DAYS: '-1',
      AUTOPILOT_RESIDUE_ARCHIVE_REMIND_DAYS: '0',
    },
    home,
  });
  assert.equal(cfg.lease_hours, DEFAULTS.lease_hours); // bad env -> bad config -> default
  assert.equal(cfg.archive_branch_days, DEFAULTS.archive_branch_days);
  assert.equal(cfg.archive_remind_days, DEFAULTS.archive_remind_days);
  assert.equal(cfg.auto_reap, DEFAULTS.auto_reap);
  assert.equal(cfg.tmp_prune, DEFAULTS.tmp_prune);
  assert.equal(cfg.auto_reap, false);
  assert.equal(cfg.tmp_prune, false);
  // Prefix filter: strings only, charset [A-Za-z0-9._-] plus optional '/'; no length cap here.
  assert.deepEqual(cfg.branch_prefixes, ['ok/', 'a'.repeat(100), 'x']);
});

test('corrupt config file is swallowed -> defaults', () => {
  const home = fakeHome('corrupt');
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), '{ not json');
  const cfg = loadResidueConfig({ env: {}, home });
  assert.deepEqual(cfg, { ...DEFAULTS, branch_prefixes: [] });
});

test('AUTOPILOT_CONFIG_FILE overrides the home-derived path', () => {
  const home = fakeHome('ignored-home');
  const file = path.join(TMP_ROOT, 'explicit-config.json');
  fs.writeFileSync(file, JSON.stringify({ residue: { lease_hours: 12 } }));
  const cfg = loadResidueConfig({ env: { AUTOPILOT_CONFIG_FILE: file }, home });
  assert.equal(cfg.lease_hours, 12);
  assert.equal(cfg.auto_reap, DEFAULTS.auto_reap);
});

test('CLI: prints the full config as JSON; --field prints one raw value', () => {
  const home = fakeHome('cli');
  writeConfig(home, { residue: { auto_reap: true, tmp_prune: true, lease_hours: 24, delete_branches: true } });

  const run = (args) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { HOME: home, PATH: process.env.PATH || '/usr/bin:/bin' },
    input: '',
  });

  const full = run([]);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), {
    auto_reap: true,
    tmp_prune: true,
    delete_branches: true,
    lease_hours: 24,
    archive_branch_days: 14,
    archive_remind_days: 90,
    branch_prefixes: [],
    scan_interval_s: 1800,
  });

  const field = run(['--field', 'lease_hours']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout, '24');

  const boolField = run(['--field', 'delete_branches']);
  assert.equal(boolField.stdout, 'true');

  const unknown = run(['--field', 'no_such_key']);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.equal(unknown.stdout, '');

  const prefixesHome = fakeHome('cli-prefixes');
  writeConfig(prefixesHome, { residue: { branch_prefixes: ['feat/'] } });
  const prefixes = spawnSync(process.execPath, [CLI, '--field', 'branch_prefixes'], {
    encoding: 'utf8',
    env: { HOME: prefixesHome, PATH: process.env.PATH || '/usr/bin:/bin' },
    input: '',
  });
  assert.equal(prefixes.status, 0, prefixes.stderr);
  assert.equal(prefixes.stdout, '["feat/"]');
});

test('scan_interval_s: config 120 applies, env overrides config, abc/0/-1 fall back to 1800', () => {
  const home = fakeHome('scan-interval');
  writeConfig(home, { residue: { scan_interval_s: 120, lease_hours: 24 } });
  assert.equal(loadResidueConfig({ env: {}, home }).scan_interval_s, 120);
  assert.equal(loadResidueConfig({ env: { AUTOPILOT_RESIDUE_SCAN_INTERVAL_S: '45' }, home }).scan_interval_s, 45);
  for (const bad of ['abc', '0', '-1', '']) {
    assert.equal(loadResidueConfig({ env: { AUTOPILOT_RESIDUE_SCAN_INTERVAL_S: bad }, home }).scan_interval_s, 120, bad);
  }
  writeConfig(home, { residue: { scan_interval_s: 'abc' } });
  assert.equal(loadResidueConfig({ env: {}, home }).scan_interval_s, 1800);
  writeConfig(home, { residue: { scan_interval_s: 0 } });
  assert.equal(loadResidueConfig({ env: {}, home }).scan_interval_s, 1800);
  writeConfig(home, { residue: { scan_interval_s: -1 } });
  assert.equal(loadResidueConfig({ env: {}, home }).scan_interval_s, 1800);
  assert.equal(loadResidueConfig({ env: { AUTOPILOT_RESIDUE_SCAN_INTERVAL_S: 'abc' }, home }).scan_interval_s, 1800);
});
