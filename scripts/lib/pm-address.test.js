'use strict';
// pm-address.test.js — the PM seat comes from this host's settings only, in order:
// AUTOPILOT_PM_SEAT, then `pm_seat` in ~/.autopilot/config.json, then
// `decision_pm_seat` in the fleet decisions.toml. Nothing set = null, never a guess.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pmAddress, readConfigPmSeat, MISSING } = require('./pm-address.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-address-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.autopilot'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'fleet'), { recursive: true });
  return { root, home };
}

function env(home, extra = {}) {
  return {
    HOME: home,
    AUTOPILOT_CONFIG_FILE: path.join(home, '.autopilot', 'config.json'),
    AUTOPILOT_PM_SEAT_CONFIG: path.join(home, '.config', 'fleet', 'decisions.toml'),
    ...extra,
  };
}

function writeConfig(home, body) {
  fs.writeFileSync(path.join(home, '.autopilot', 'config.json'), typeof body === 'string' ? body : JSON.stringify(body));
}

function writeToml(home, body) {
  fs.writeFileSync(path.join(home, '.config', 'fleet', 'decisions.toml'), body);
}

test('env AUTOPILOT_PM_SEAT wins over config.json and decisions.toml', () => {
  const { root, home } = sandbox();
  try {
    writeConfig(home, { pm_seat: 'ns/config/pm--claude' });
    writeToml(home, 'decision_pm_seat = "ns/toml/pm--claude"\n');
    assert.equal(pmAddress(env(home, { AUTOPILOT_PM_SEAT: 'ns/env/pm--claude' })), 'ns/env/pm--claude');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('config.json pm_seat is used when the env is unset', () => {
  const { root, home } = sandbox();
  try {
    writeConfig(home, { pm_seat: 'ns/config/pm--claude' });
    assert.equal(pmAddress(env(home)), 'ns/config/pm--claude');
    assert.equal(readConfigPmSeat(env(home)), 'ns/config/pm--claude');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('decisions.toml decision_pm_seat is the fallback when config.json has no pm_seat', () => {
  const { root, home } = sandbox();
  try {
    writeConfig(home, {});
    writeToml(home, 'decision_pm_seat = "ns/toml/pm--claude"\n');
    assert.equal(pmAddress(env(home)), 'ns/toml/pm--claude');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('no setting anywhere: null, and MISSING names all three places', () => {
  const { root, home } = sandbox();
  try {
    assert.equal(pmAddress(env(home)), null);
    assert.match(MISSING, /pm_seat/);
    assert.match(MISSING, /AUTOPILOT_PM_SEAT/);
    assert.match(MISSING, /decision_pm_seat/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a bad config.json (unparsable, non-string, blank) falls through, never guesses', () => {
  const { root, home } = sandbox();
  try {
    writeToml(home, 'decision_pm_seat = "ns/toml/pm--claude"\n');
    for (const body of ['{not json', JSON.stringify({ pm_seat: 42 }), JSON.stringify({ pm_seat: '   ' })]) {
      writeConfig(home, body);
      assert.equal(readConfigPmSeat(env(home)), null, body);
      assert.equal(pmAddress(env(home)), 'ns/toml/pm--claude', body);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('only decision_pm_legacy_seats set: null (a legacy seat is never a send target)', () => {
  const { root, home } = sandbox();
  try {
    writeToml(home, 'decision_pm_legacy_seats = ["ns/toml/pm--claude"]\n');
    assert.equal(pmAddress(env(home)), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
