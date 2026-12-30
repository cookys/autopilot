'use strict';
// SessionStart FLEET_TMUX stash (hooks/session-start.js): when the seat's Bash
// carries TMUX, park the socket under FLEET_TMUX and unset TMUX for the rest of
// the session — but only after a version probe proves the fleet can read
// `hub release-sha` (exit 0, JSON stdout, 40-hex `.sha`): that read exists only
// on the release whose `signing_tmux()` reads TMUX first and falls back to
// FLEET_TMUX. `fleet whoami` is no longer evidence — its identity comes from
// the session and never reads TMUX, so it answered the same seat in every env
// and proved nothing about FLEET_TMUX.
// All fleet calls go through a fake `fleet` in a temp PATH; no real tmux/fleet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'session-start.js');
const ADDR = 'ns/courier/seat--claude';
// A 40-hex sha in the exact shape `fleet hub release-sha --json` reports.
const RELEASE_SHA = '0123456789abcdef'.repeat(3).slice(0, 40);
const STASH_LINES = `export FLEET_TMUX='/sock,123,0'\nexport FLEET_TMUX_STASH_TMPDIR='/tmp/tmux-1'\nunset TMUX\n`;

function fakeFleetBody(mode) {
  if (mode === 'fail') return '#!/bin/sh\nexit 1\n';
  if (mode === 'timeout') return '#!/bin/sh\nexec sleep 10\n';
  const prefix = mode === 'address-prefix' ? 'address: ' : '';
  // whoami identity behaviour per mode. The hook no longer probes whoami (its
  // identity comes from the session and never reads TMUX), but the fixture
  // keeps realistic identity behaviour so the same-address regression guard
  // below is meaningful: a whoami-based probe would block exactly there.
  let whoami;
  switch (mode) {
    case 'old':
      // Only reads TMUX: without it the seat identity is lost.
      whoami = `if [ -n "\${TMUX:-}" ]; then printf '${ADDR}\\n'; exit 0; fi\nprintf 'ns/courier/fleet-cli\\n'\n`;
      break;
    case 'address-only':
    case 'same-address':
      // Resolves the seat from FLEET_ADDRESS and never looks at the tmux
      // variables, so it answers the same seat with TMUX, with FLEET_TMUX,
      // and with neither.
      whoami = `printf '%s\\n' "\${FLEET_ADDRESS:-ns/courier/fleet-cli}"\n`;
      break;
    default:
      // Honours FLEET_TMUX: same seat address with TMUX or with FLEET_TMUX.
      whoami = `if [ -n "\${TMUX:-}" ] || [ -n "\${FLEET_TMUX:-}" ]; then printf '${prefix}${ADDR}\\n'; exit 0; fi\nprintf 'ns/courier/fleet-cli\\n'\n`;
  }
  // `hub release-sha --json` behaviour per mode: the version probe the hook
  // actually runs.
  let release;
  switch (mode) {
    case 'new':
    case 'address-prefix':
    case 'same-address':
      release = `printf '{"sha":"${RELEASE_SHA}"}\\n'\n`;
      break;
    case 'old':
      // Old courier: no release-sha read on this version.
      release = `printf 'fleet: no release-sha read on this courier\\n' >&2\nexit 1\n`;
      break;
    case 'release-error':
      release = `exit 1\n`;
      break;
    case 'release-timeout':
      release = `exec sleep 10\n`;
      break;
    default:
      release = `exit 1\n`;
  }
  return [
    '#!/bin/sh',
    'case "$1" in',
    '  whoami)',
    `    ${whoami.replace(/\n$/, '')}`,
    '    ;;',
    '  hub)',
    `    if [ "$2" = "release-sha" ]; then`,
    `        ${release.replace(/\n$/, '')}`,
    '    fi',
    '    ;;',
    '  *)',
    '    exit 1',
    '    ;;',
    'esac',
    'exit 0',
  ].join('\n');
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

test('new fleet (release-sha answers a 40-hex sha): writes FLEET_TMUX export, stash marker, and unset TMUX, leaves TMUX_PANE/TMUX_TMPDIR alone', () => {
  const f = fixture('new');
  try {
    assert.strictEqual(run(f), STASH_LINES);
  } finally { f.cleanup(); }
});

test('address: prefix in fleet whoami output (still answered, never probed): release-sha success still stashes', () => {
  const f = fixture('address-prefix');
  try {
    assert.strictEqual(run(f), STASH_LINES);
  } finally { f.cleanup(); }
});

// REGRESSION GUARD for the probe switch: this fleet resolves whoami from the
// session address and never reads TMUX, so it answers the same seat with
// TMUX, with FLEET_TMUX, and with neither. The old three-whoami probe blocked
// exactly here (control resolving to the same seat proves nothing), leaving a
// seat on the new fleet unable to reach the shared fleet-seatops terminal.
// The version probe does not care about the whoami answer: a readable
// release-sha means this fleet's signing_tmux() honours FLEET_TMUX, so the
// stash still rides. An old (whoami-probing) implementation is red on this test.
test('whoami answers the same seat with TMUX, FLEET_TMUX, and neither: release-sha success still stashes', () => {
  const f = fixture('same-address');
  try {
    assert.strictEqual(run(f), STASH_LINES);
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

test('old fleet (no release-sha read): writes nothing', () => {
  const f = fixture('old');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('whoami answers the same seat everywhere but release-sha fails: writes nothing', () => {
  const f = fixture('address-only');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('release-sha probe errors: writes nothing (a failed version probe proves nothing)', () => {
  const f = fixture('release-error');
  try {
    assert.strictEqual(run(f), '');
  } finally { f.cleanup(); }
});

test('release-sha probe times out: writes nothing (a timed-out version probe proves nothing)', () => {
  const f = fixture('release-timeout');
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

test('not a fleet seat: writes nothing even when the probe would pass', () => {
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
  assert.strictEqual(shellQuote('/sock,123,0'), `'/sock,123,0'`);
  assert.strictEqual(shellQuote(`a'b`), `'a'\\''b'`);
});
