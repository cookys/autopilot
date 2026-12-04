'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { dedupe, sanitizeSessionId } = require('./advisory-dedupe.js');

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
  return path.join(xdg, 'autopilot', 'advisory-dedupe', `${sanitizeSessionId(sessionId)}.json`);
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

test('custom base is chmod 0700; a symlink or ~/.claude is refused', () => {
  const s = sandbox();
  try {
    process.env.XDG_RUNTIME_DIR = 'relative';
    const base = path.join(s.root, 'custom-base');
    fs.mkdirSync(base);
    fs.chmodSync(base, 0o755);
    process.env.AUTOPILOT_STATE_DIR = base;
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    assert.equal(fs.statSync(base).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(base, 'advisory-dedupe')).mode & 0o777, 0o700);

    const real = path.join(s.root, 'real-custom');
    const link = path.join(s.root, 'link-custom');
    fs.mkdirSync(real);
    fs.chmodSync(real, 0o755);
    fs.symlinkSync(real, link);
    process.env.AUTOPILOT_STATE_DIR = link;
    assert.equal(dedupe(pmPayload('sessB'), 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(real, 'advisory-dedupe')), false);
    assert.equal(fs.statSync(real).mode & 0o777, 0o755);

    const claude = path.join(s.home, '.claude');
    fs.mkdirSync(claude);
    fs.chmodSync(claude, 0o755);
    process.env.AUTOPILOT_STATE_DIR = claude;
    assert.equal(dedupe(pmPayload('sessC'), 'k', 'hello'), 'hello');
    assert.equal(dedupe(pmPayload('sessC'), 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(claude, 'advisory-dedupe')), false);
    assert.equal(fs.statSync(claude).mode & 0o777, 0o755);
  } finally { s.restore(); }
});

test('HOME reached through a symlink alias still protects the claude dir', () => {
  const s = sandbox();
  try {
    process.env.XDG_RUNTIME_DIR = 'relative';
    const alias = path.join(s.root, 'home-alias');
    fs.symlinkSync(s.home, alias);
    const protectedDir = path.join(s.home, '.cl' + 'aude');
    fs.mkdirSync(protectedDir);
    fs.chmodSync(protectedDir, 0o755);
    process.env.HOME = alias;
    process.env.AUTOPILOT_STATE_DIR = path.join(alias, '.cl' + 'aude');
    assert.equal(dedupe(pmPayload('sessD'), 'k', 'hello'), 'hello');
    assert.equal(dedupe(pmPayload('sessD'), 'k', 'hello'), 'hello');
    assert.equal(fs.existsSync(path.join(protectedDir, 'advisory-dedupe')), false);
    assert.equal(fs.statSync(protectedDir).mode & 0o777, 0o755);
  } finally { s.restore(); }
});

test('session file name is a hash, so a.b and ab do not collide', () => {
  const s = sandbox();
  try {
    assert.notEqual(sanitizeSessionId('a.b'), sanitizeSessionId('ab'));
    assert.match(sanitizeSessionId('a.b'), /^[0-9a-f]{32}$/);
    assert.equal(dedupe(pmPayload('a.b'), 'k', 'hello'), 'hello');
    assert.equal(dedupe(pmPayload('ab'), 'k', 'hello'), 'hello');
    assert.equal(dedupe(pmPayload('a.b'), 'k', 'hello'), '');
    assert.equal(dedupe(pmPayload('ab'), 'k', 'hello'), '');
    assert.equal(fs.existsSync(stateFile(s.xdg, 'a.b')), true);
    assert.equal(fs.existsSync(stateFile(s.xdg, 'ab')), true);
  } finally { s.restore(); }
});

test('a held lock fails open and still emits', () => {
  const s = sandbox();
  try {
    const dir = path.join(s.xdg, 'autopilot', 'advisory-dedupe');
    fs.mkdirSync(dir, { recursive: true });
    fs.closeSync(fs.openSync(path.join(dir, '.lock'), 'wx', 0o600));
    const started = Date.now();
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    assert.ok(Date.now() - started >= 180);
    assert.equal(fs.existsSync(stateFile(s.xdg, 'sessA')), false);
  } finally { s.restore(); }
});

test('two processes emit the same advisory once', async () => {
  const s = sandbox();
  try {
    const code = `const { dedupe } = require(${JSON.stringify(path.join(__dirname, 'advisory-dedupe.js'))});
process.stdout.write(dedupe({ session_id: 'same', cwd: '/tmp' }, 'k', 'hello'));`;
    const env = { ...process.env, HOME: s.home, XDG_RUNTIME_DIR: s.xdg, FLEET_ADDRESS: 'test/courier/pm--claude' };
    delete env.AUTOPILOT_ADVISORY_DEDUPE;
    delete env.AUTOPILOT_STATE_DIR;
    delete env.XDG_STATE_HOME;
    const run = () => new Promise((resolve, reject) => {
      const child = cp.spawn(process.execPath, ['-e', code], { env });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(err || String(code)));
        else resolve(out);
      });
    });
    const [a, b] = await Promise.all([run(), run()]);
    assert.equal([a, b].filter((x) => x === 'hello').length, 1);
    assert.equal([a, b].filter((x) => x === '').length, 1);
  } finally { s.restore(); }
});

function findUp(rel) {
  let dir = __dirname;
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, rel);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return '';
}

test('published wording says off disables dedupe', () => {
  const phrase = 'off 關閉去重，允許重複 advisory';
  const bad = 'stop the PM seat from saying an unchanged hook advisory more than once';
  const js = fs.readFileSync(path.join(__dirname, 'advisory-dedupe.js'), 'utf8');
  const doc = fs.readFileSync(findUp('docs/guide/settings-reference.md'), 'utf8');
  const keys = fs.readFileSync(findUp('scripts/lib/config-keys.json'), 'utf8');
  assert.equal(js.includes(phrase), true);
  assert.equal(doc.includes(phrase), true);
  assert.equal(keys.includes(phrase), true);
  assert.equal(doc.includes(bad), false);
  assert.equal(keys.includes(bad), false);
});

test('AUTOPILOT_STATE_DIR is used when XDG_RUNTIME_DIR is not absolute', () => {
  const s = sandbox();
  try {
    process.env.XDG_RUNTIME_DIR = 'relative';
    process.env.AUTOPILOT_STATE_DIR = s.state;
    assert.equal(dedupe(pmPayload('sessA'), 'k', 'hello'), 'hello');
    const file = path.join(s.state, 'advisory-dedupe', `${sanitizeSessionId('sessA')}.json`);
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { s.restore(); }
});
