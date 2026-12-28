'use strict';
// SessionStart FLEET_TMUX stash (hooks/session-start.js): when the seat's Bash
// carries TMUX, park the socket under FLEET_TMUX and unset TMUX for the rest of
// the session — but only after a behavioural probe proves this fleet honours
// FLEET_TMUX (`fleet whoami` with and without TMUX answers the same address,
// and a third run with neither answers a different one).
// All fleet calls go through a fake `fleet` in a temp PATH; no real tmux/fleet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'session-start.js');
const ADDR = 'ns/courier/seat--claude';

function fakeFleetBody(mode) {
  const prefix = mode === 'address-prefix' ? 'address: ' : '';
  switch (mode) {
    case 'fail': return '#!/bin/sh\nexit 1\n';
    case 'timeout': return '#!/bin/sh\nexec sleep 10\n';
    case 'new':
    case 'address-prefix':
      // Honours FLEET_TMUX: same seat address with TMUX or with FLEET_TMUX.
      return `#!/bin/sh\nif [ -n "\${TMUX:-}" ] || [ -n "\${FLEET_TMUX:-}" ]; then printf '${prefix}${ADDR}\\n'; exit 0; fi\nprintf 'ns/courier/fleet-cli\\n'\n`;
    case 'old':
      // Only reads TMUX: without it the seat identity is lost.
      return `#!/bin/sh\nif [ -n "\${TMUX:-}" ]; then printf '${ADDR}\\n'; exit 0; fi\nprintf 'ns/courier/fleet-cli\\n'\n`;
    case 'address-only':
      // Resolves the seat from FLEET_ADDRESS and never looks at the tmux
      // variables, so it answers the same seat with TMUX, with FLEET_TMUX, and
      // with neither. The with/without comparison therefore agrees while
      // proving nothing: only the control probe exposes that.
      return `#!/bin/sh\nprintf '%s\\n' "\${FLEET_ADDRESS:-ns/courier/fleet-cli}"\n`;
    case 'control-error':
      // Honours FLEET_TMUX, but the control (neither TMUX nor FLEET_TMUX)
      // errors instead of resolving to a different seat. A failed control
      // proves nothing, so it must block the stash.
      return `#!/bin/sh\nif [ -n "\${TMUX:-}" ] || [ -n "\${FLEET_TMUX:-}" ]; then printf '${ADDR}\\n'; exit 0; fi\nexit 1\n`;
    case 'control-timeout':
      // Same, but the control hangs until the probe timeout kills it.
      return `#!/bin/sh\nif [ -n "\${TMUX:-}" ] || [ -n "\${FLEET_TMUX:-}" ]; then printf '${ADDR}\\n'; exit 0; fi\nexec sleep 10\n`;
    default: throw new Error(`unknown fake fleet mode: ${mode}`);
  }
}

function fixture(mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fleet-tmux-'));
  const envFile = path.join(home, 'claude-env.sh');
  fs.writeFileSync(envFile, '');
  const fleet = path.join(home, 'fleet');
  fs.writeFileSync(fleet, fakeFleetBody(mode), { mode: 0o755 });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_PLUGIN_ROOT: path.resolve(__dirname, '..'),
    FLEET_BIN: fleet,
    AUTOPILOT_FLEET_BIN: fleet,
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_HANDOFF_READER: 'legacy',
    FLEET_ADDRESS: ADDR,
    TMUX: '/sock,123,0',
    TMUX_PANE: '%1',
    TMUX_TMPDIR: '/tmp/tmux-1',
    CLAUDE_ENV_FILE: envFile,
  };
  return { home, envFile, fleet, env, cleanup() { fs.rmSync(home, { recursive: true, force: true }); } };
}

function run(f, overrides = {}, payload = {}) {
  const env = { ...f.env, ...overrides };
  for (const k of Object.keys(overrides)) if (overrides[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ source: 'startup', cwd: f.home, ...payload }),
    encoding: 'utf8',
    env,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return fs.readFileSync(f.envFile, 'utf8');
}

test('new fleet: writes FLEET_TMUX export, stash marker, and unset TMUX, leaves TMUX_PANE/TMUX_TMPDIR alone', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f), `export FLEET_TMUX='/sock,123,0'\nexport FLEET_TMUX_STASH_TMPDIR='/tmp/tmux-1'\nunset TMUX\n`);
  } finally { f.cleanup(); }
});

test('address: prefix in fleet whoami output still probes equal', () => {
  const f = fixture('address-prefix');
  try {
    assert.strictEqual(run(f), `export FLEET_TMUX='/sock,123,0'\nexport FLEET_TMUX_STASH_TMPDIR='/tmp/tmux-1'\nunset TMUX\n`);
  } finally { f.cleanup(); }
});

// The empty marker ties NO sandbox identity: tmux-env never restores on it
// (two empty values are equal everywhere — review stash-sandbox-collision).
// The stash still writes it as a record; see scripts/roundtable-window.test.js
// for the restore-side gate.
test('no TMUX_TMPDIR at stash time: FLEET_TMUX_STASH_TMPDIR is written empty', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { TMUX_TMPDIR: undefined }), `export FLEET_TMUX='/sock,123,0'\nexport FLEET_TMUX_STASH_TMPDIR=''\nunset TMUX\n`);
  } finally { f.cleanup(); }
});

test('old fleet (address differs without TMUX): writes nothing', () => {
  const f = fixture('old');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

// Negative control for the probe: equal whoami output alone does not prove the
// fleet honours FLEET_TMUX. With neither TMUX nor FLEET_TMUX the fake still
// answers the same seat, so the comparison is vacuous — unsetting TMUX would
// break the fleet operations that read it. The control probe must block it.
test('whoami answers the same seat with neither TMUX nor FLEET_TMUX: control probe blocks the stash', () => {
  const f = fixture('address-only');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('control probe errors: writes nothing (a failed control proves no tmux dependence)', () => {
  const f = fixture('control-error');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('control probe times out: writes nothing (a timed-out control proves no tmux dependence)', () => {
  const f = fixture('control-timeout');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('fleet failing: writes nothing', () => {
  const f = fixture('fail');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('fleet probe timing out: writes nothing', () => {
  const f = fixture('timeout');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('fleet binary missing: writes nothing', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { FLEET_BIN: path.join(f.home, 'no-such-fleet'), AUTOPILOT_FLEET_BIN: undefined }), '');
  } finally { f.cleanup(); }
});

test('no TMUX: writes nothing', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { TMUX: undefined }), '');
  } finally { f.cleanup(); }
});

test('no CLAUDE_ENV_FILE: writes nothing (and does not crash)', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { CLAUDE_ENV_FILE: undefined }), '');
  } finally { f.cleanup(); }
});

test('FLEET_TMUX already set: does not overwrite', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { FLEET_TMUX: '/already,1,0' }), '');
  } finally { f.cleanup(); }
});

test('not a fleet seat: writes nothing even when the probe would agree', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, {
      FLEET_ADDRESS: undefined,
      AUTOPILOT_FLEET_ADDRESS: undefined,
      FLEET_SEAT: undefined,
      FLEET_MEMBER: undefined,
      CLAUDE_CODE_SESSION_ID: undefined,
    }), '');
  } finally { f.cleanup(); }
});

test('TMUX value is shell-quoted on the export line', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f, { TMUX: "/tmp/a'b,1,0" }), `export FLEET_TMUX='/tmp/a'\\''b,1,0'\nexport FLEET_TMUX_STASH_TMPDIR='/tmp/tmux-1'\nunset TMUX\n`);
  } finally { f.cleanup(); }
});

test('shellQuote quotes single quotes', () => {
  const { shellQuote } = require('./session-start.js');
  assert.strictEqual(shellQuote('/sock,1,0'), `'/sock,1,0'`);
  assert.strictEqual(shellQuote(`a'b`), `'a'\\''b'`);
});
