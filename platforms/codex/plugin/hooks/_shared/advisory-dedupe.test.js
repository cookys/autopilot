'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { dedupe } = require('./advisory-dedupe.js');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adv-dedupe-'));
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  const state = path.join(root, 'state');
  fs.mkdirSync(home, { recursive: true });
  const prev = {
    HOME: process.env.HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    AUTOPILOT_STATE_DIR: process.env.AUTOPILOT_STATE_DIR,
    AUTOPILOT_ADVISORY_DEDUPE: process.env.AUTOPILOT_ADVISORY_DEDUPE,
    FLEET_ADDRESS: process.env.FLEET_ADDRESS,
    AUTOPILOT_FLEET_ADDRESS: process.env.AUTOPILOT_FLEET_ADDRESS,
    FLEET_BIN: process.env.FLEET_BIN,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
  };
  process.env.HOME = home;
  process.env.XDG_RUNTIME_DIR = xdg;
  delete process.env.XDG_STATE_HOME;
  delete process.env.AUTOPILOT_STATE_DIR;
  delete process.env.AUTOPILOT_ADVISORY_DEDUPE;
  delete process.env.FLEET_ADDRESS;
  delete process.env.AUTOPILOT_FLEET_ADDRESS;
  delete process.env.FLEET_BIN;
  delete process.env.CLAUDE_CODE_SESSION_ID;
  return {
    root, home, xdg, state,
    restore() {
      fs.rmSync(root, { recursive: true, force: true });
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

function pmPayload(sessionId, extra = {}) {
  process.env.FLEET_ADDRESS = 'test/courier/pm--claude';
  return { session_id: sessionId, cwd: '/tmp', ...extra };
}

function otherPayload(sessionId) {
  process.env.FLEET_ADDRESS = 'test/courier/worker--claude';
  return { session_id: sessionId, cwd: '/tmp' };
}

function stateFile(xdg, sessionId) {
  return path.join(xdg, 'autopilot', 'advisory-dedupe', `${sessionId}.json`);
}

test('PM: same text twice suppresses the second; a change emits again', () => {
  const s = sandbox();
  try {
    const p = pmPayload('sessA');
    assert.equal(dedupe(p, 'k', 'hello'), 'hello');
    assert.equal(dedupe(p, 'k', 'hello'), '');
    assert.equal(dedupe(p, 'k', 'hello!'), 'hello!');
  } finally { s.restore(); }
});

test('PM: two keys and two session ids are independent', () => {
  const s = sandbox();
  try {
    const a = pmPayload('sessA');
    assert.equal(dedupe(a, 'k1', 'one'), 'one');
    assert.equal(dedupe(a, 'k2', 'one'), 'one');
    assert.equal(dedupe(a, 'k1', 'one'), '');
    const b = pmPayload('sessB');
    assert.equal(dedupe(b, 'k1', 'one'), 'one');
    assert.equal(dedupe(a, 'k2', 'one'), '');
  } finally { s.restore(); }
});

test('non-PM: both emits, no state file', () => {
  const s = sandbox();
  try {
    const p = otherPayload('sessA');
    assert.equal(dedupe(p, 'k', 'hello'), 'hello');
    assert.equal(dedupe(p, 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(s.xdg, 'autopilot')), false);
  } finally { s.restore(); }
});

test('off knob and missing session_id return the text and write nothing', () => {
  const s = sandbox();
  try {
    process.env.AUTOPILOT_ADVISORY_DEDUPE = 'off';
    const p = pmPayload('sessA');
    assert.equal(dedupe(p, 'k', 'hello'), 'hello');
    assert.equal(dedupe(p, 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(s.xdg, 'autopilot', 'advisory-dedupe')), false);
    delete process.env.AUTOPILOT_ADVISORY_DEDUPE;
    assert.equal(dedupe({ cwd: '/tmp' }, 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(s.xdg, 'autopilot', 'advisory-dedupe')), false);
  } finally { s.restore(); }
});

test('state dir 0700 and file 0600', () => {
  const s = sandbox();
  try {
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    const dir = path.join(s.xdg, 'autopilot', 'advisory-dedupe');
    const parent = path.join(s.xdg, 'autopilot');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(parent).mode & 0o777, 0o700);
    assert.equal(fs.statSync(stateFile(s.xdg, 'sessA')).mode & 0o777, 0o600);
  } finally { s.restore(); }
});

test('symlinked state dir and unwritable parent fail open', () => {
  const s = sandbox();
  try {
    const real = path.join(s.root, 'real-auto');
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(s.xdg, { recursive: true });
    fs.symlinkSync(real, path.join(s.xdg, 'autopilot'));
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(real, 'advisory-dedupe')), false);
    fs.unlinkSync(path.join(s.xdg, 'autopilot'));
    fs.mkdirSync(s.xdg, { recursive: true });
    fs.chmodSync(s.xdg, 0o500);
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
  } finally {
    try { fs.chmodSync(s.xdg, 0o700); } catch { /* already restored */ }
    s.restore();
  }
});

test('normalise collapses numbers before the hash', () => {
  const s = sandbox();
  try {
    const norm = (t) => t.replace(/\d+(\.\d+)?/g, '#');
    const p = pmPayload('sessA');
    assert.equal(dedupe(p, 'k', 'turns 1 $1.50', norm), 'turns 1 $1.50');
    assert.equal(dedupe(p, 'k', 'turns 9 $3.25', norm), '');
    assert.equal(dedupe(p, 'k', 'turns 9 usd', norm), 'turns 9 usd');
  } finally { s.restore(); }
});

test('AUTOPILOT_STATE_DIR is used when XDG_RUNTIME_DIR is not absolute', () => {
  const s = sandbox();
  try {
    process.env.XDG_RUNTIME_DIR = 'relative';
    process.env.AUTOPILOT_STATE_DIR = s.state;
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    const file = path.join(s.state, 'advisory-dedupe', 'sessA.json');
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { s.restore(); }
});
