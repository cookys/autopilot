'use strict';
// SessionStart fleet tmux mount (hooks/session-start.js): the hook delegates
// to the fleet online edition's plugins/claude/hooks/tmux-env.sh, which parks
// the shared server socket under FLEET_TMUX / FLEET_TMUX_SANDBOX and unsets
// TMUX for the seat's Bash. The old in-hook stash (version probe + three
// whoami probes) is gone: `fleet whoami` never reads TMUX, so its probes
// proved nothing. A missing script skips silently — the hook must never
// fail seat startup. No real tmux/fleet is used.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'session-start.js');

function fakeTmuxEnvSh(callFile) {
  return `#!/bin/sh
printf 'called\\n' >> ${JSON.stringify(callFile)}
[ -n "\${CLAUDE_ENV_FILE:-}" ] && [ -n "\${TMUX:-}" ] || exit 0
{
  printf "export FLEET_TMUX='%s'\\n" "\$TMUX"
  printf 'export FLEET_TMUX_SANDBOX=%s\\n' "'/sb'"
  printf 'unset TMUX\\nexport TMUX_TMPDIR=%s\\n' "'/sb'"
} >> "\$CLAUDE_ENV_FILE"
exit 0
`;
}

function baseFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-tmux-env-'));
  const envFile = path.join(home, 'claude-env.sh');
  fs.writeFileSync(envFile, '');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CLAUDE_PLUGIN_ROOT: path.resolve(__dirname, '..'),
    AUTOPILOT_PRICES_FETCH: '0',
    AUTOPILOT_UPDATE_CHECK: '0',
    AUTOPILOT_HANDOFF_READER: 'legacy',
    FLEET_ADDRESS: 'ns/courier/seat--claude',
    TMUX: '/sock,123,0',
    TMUX_PANE: '%1',
    TMUX_TMPDIR: '/tmp/tmux-1',
    CLAUDE_ENV_FILE: envFile,
  };
  return { home, envFile, env, cleanup() { fs.rmSync(home, { recursive: true, force: true }); } };
}

function run(f, overrides = {}) {
  const env = { ...f.env, ...overrides };
  for (const k of Object.keys(overrides)) if (overrides[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ source: 'startup', cwd: f.home }),
    encoding: 'utf8',
    env,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return fs.readFileSync(f.envFile, 'utf8');
}

test('tmux-env.sh present via override: called and its exports land in CLAUDE_ENV_FILE', () => {
  const f = baseFixture();
  const callFile = path.join(f.home, 'calls.txt');
  const script = path.join(f.home, 'tmux-env.sh');
  fs.writeFileSync(script, fakeTmuxEnvSh(callFile), { mode: 0o755 });
  try {
    const written = run(f, { AUTOPILOT_FLEET_TMUX_ENV_SH: script });
    assert.strictEqual(fs.readFileSync(callFile, 'utf8'), 'called\n');
    assert.match(written, /export FLEET_TMUX='\/sock,123,0'/);
    assert.match(written, /unset TMUX/);
    assert.match(written, /export TMUX_TMPDIR='\/sb'/);
  } finally { f.cleanup(); }
});

test('tmux-env.sh missing: silent skip, hook still exits 0, nothing written', () => {
  const f = baseFixture();
  try {
    assert.strictEqual(run(f, { AUTOPILOT_FLEET_TMUX_ENV_SH: path.join(f.home, 'no-such.sh') }), '');
  } finally { f.cleanup(); }
});

test('tmux-env.sh resolved from the fleet binary tree (app/plugins/claude/hooks)', () => {
  const f = baseFixture();
  const callFile = path.join(f.home, 'calls.txt');
  const binDir = path.join(f.home, 'fleet-release', 'bin');
  const hooksDir = path.join(f.home, 'fleet-release', 'app', 'plugins', 'claude', 'hooks');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'fleet'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir, 'tmux-env.sh'), fakeTmuxEnvSh(callFile), { mode: 0o755 });
  try {
    const written = run(f, { FLEET_BIN: path.join(binDir, 'fleet') });
    assert.strictEqual(fs.readFileSync(callFile, 'utf8'), 'called\n');
    assert.match(written, /export FLEET_TMUX='\/sock,123,0'/);
  } finally { f.cleanup(); }
});

test('resolveFleetTmuxEnvSh: PATH wins over ~/.local/bin and non-executable entries are skipped', () => {
  const { resolveFleetTmuxEnvSh } = require('./session-start.js');
  const f = baseFixture();
  const home = path.join(f.home, 'home');
  const homeBin = path.join(home, '.local', 'bin');
  const homeTree = path.join(home, 'old-release', 'bin');
  const pathBin = path.join(f.home, 'current', 'bin');
  const pathHooks = path.join(f.home, 'current', 'app', 'plugins', 'claude', 'hooks');
  const shadowBin = path.join(f.home, 'shadow', 'bin');
  fs.mkdirSync(homeBin, { recursive: true });
  fs.mkdirSync(homeTree, { recursive: true });
  fs.mkdirSync(pathBin, { recursive: true });
  fs.mkdirSync(pathHooks, { recursive: true });
  fs.mkdirSync(shadowBin, { recursive: true });
  fs.writeFileSync(path.join(homeBin, 'fleet'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(homeTree, 'fleet'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(pathBin, 'fleet'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(shadowBin, 'fleet'), 'not executable', { mode: 0o644 });
  const inTree = path.join(pathHooks, 'tmux-env.sh');
  fs.writeFileSync(inTree, '#!/bin/sh\n');
  try {
    // PATH (shadow first, non-executable, then current) beats ~/.local/bin.
    assert.strictEqual(resolveFleetTmuxEnvSh({ HOME: home, PATH: `${shadowBin}:${pathBin}` }), inTree);
    // Without PATH hits, ~/.local/bin/fleet (whose tree lacks tmux-env.sh) yields null.
    assert.strictEqual(resolveFleetTmuxEnvSh({ HOME: home, PATH: '/nonexistent' }), null);
  } finally { f.cleanup(); }
});

test('resolveFleetTmuxEnvSh: bare PATH name resolves through PATH, not the cwd', () => {
  const { resolveFleetTmuxEnvSh } = require('./session-start.js');
  const f = baseFixture();
  const binDir = path.join(f.home, 'opt', 'fleet', 'bin');
  const hooksDir = path.join(f.home, 'opt', 'fleet', 'app', 'plugins', 'claude', 'hooks');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'fleet'), '#!/bin/sh\n', { mode: 0o755 });
  const inTree = path.join(hooksDir, 'tmux-env.sh');
  fs.writeFileSync(inTree, '#!/bin/sh\n');
  try {
    // No FLEET_BIN, no $HOME/.local/bin/fleet: only the PATH entry can find it.
    assert.strictEqual(resolveFleetTmuxEnvSh({ HOME: path.join(f.home, 'empty-home'), PATH: binDir }), inTree);
    assert.strictEqual(resolveFleetTmuxEnvSh({ HOME: path.join(f.home, 'empty-home'), PATH: '/nonexistent' }), null);
  } finally { f.cleanup(); }
});

function runContext(f, source, overrides = {}) {
  const env = { ...f.env, ...overrides };
  for (const k of Object.keys(overrides)) if (overrides[k] === undefined) delete env[k];
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ source, cwd: f.home }),
    encoding: 'utf8',
    env,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  return parsed.hookSpecificOutput?.additionalContext ?? parsed.additional_context ?? '';
}

// A fake fleet hooks dir: a no-op tmux-env.sh (so resolveFleetTmuxEnvSh finds
// the dir via the override) plus the given pm-interim.sh body beside it.
function fakeFleetHooks(f, pmInterimBody) {
  const hooksDir = path.join(f.home, 'fleet-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const tmuxSh = path.join(hooksDir, 'tmux-env.sh');
  fs.writeFileSync(tmuxSh, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (pmInterimBody !== null) {
    fs.writeFileSync(path.join(hooksDir, 'pm-interim.sh'), pmInterimBody, { mode: 0o755 });
  }
  return { AUTOPILOT_FLEET_TMUX_ENV_SH: tmuxSh };
}

const PM_INTERIM_SENTINEL = 'PM-INTERIM-SENTINEL-LINE';

for (const source of ['startup', 'resume', 'clear', 'compact']) {
  test(`pm-interim.sh output rides the ${source} opening exactly once`, () => {
    const f = baseFixture();
    try {
      const overrides = fakeFleetHooks(f, `#!/bin/sh\nprintf '%s\\n' '${PM_INTERIM_SENTINEL}'\n`);
      const context = runContext(f, source, overrides);
      assert.strictEqual(context.split(PM_INTERIM_SENTINEL).length - 1, 1, context);
      assert.ok(context.split('\n').includes(PM_INTERIM_SENTINEL), 'the directive sits on its own line');
    } finally { f.cleanup(); }
  });
}

test('pm-interim.sh missing: opening completes without it', () => {
  const f = baseFixture();
  try {
    const context = runContext(f, 'startup', fakeFleetHooks(f, null));
    assert.ok(!context.includes(PM_INTERIM_SENTINEL));
  } finally { f.cleanup(); }
});

test('pm-interim.sh exiting 1: opening completes without its output', () => {
  const f = baseFixture();
  try {
    const overrides = fakeFleetHooks(f, `#!/bin/sh\nprintf '%s\\n' '${PM_INTERIM_SENTINEL}'\nexit 1\n`);
    const context = runContext(f, 'startup', overrides);
    assert.ok(!context.includes(PM_INTERIM_SENTINEL));
  } finally { f.cleanup(); }
});

test('pm-interim.sh sleeping past the timeout: opening completes without it', () => {
  const f = baseFixture();
  try {
    const overrides = fakeFleetHooks(f, '#!/bin/sh\nsleep 5\n');
    const context = runContext(f, 'startup', overrides);
    assert.ok(!context.includes(PM_INTERIM_SENTINEL));
  } finally { f.cleanup(); }
});

test('pm-interim.sh printing nothing: opening identical to no script at all', () => {
  const f = baseFixture();
  try {
    const overrides = fakeFleetHooks(f, '#!/bin/sh\nexit 0\n');
    const withEmpty = runContext(f, 'startup', overrides);
    fs.unlinkSync(path.join(f.home, 'fleet-hooks', 'pm-interim.sh'));
    const without = runContext(f, 'startup', overrides);
    // The two runs read a live fleet snapshot whose clock may tick between them.
    const noClock = (x) => x.replace(/\d{2}:\d{2}:\d{2}Z/g, 'T');
    assert.strictEqual(noClock(withEmpty), noClock(without));
  } finally { f.cleanup(); }
});

test('pm-interim too large for the budget: drop line plus read hint', () => {
  const f = baseFixture();
  try {
    const overrides = fakeFleetHooks(f, "#!/bin/sh\nhead -c 3000 /dev/zero | tr '\\0' 'x'\nprintf '\\n'\n");
    const context = runContext(f, 'startup', overrides);
    const lines = context.split('\n');
    assert.ok(lines.includes('[略] pm-interim 3002 bytes'), context);
    assert.ok(lines.includes('PM 暫時指示放不下，開工前先讀 ~/.config/fleet-rules/pm-interim.md'), context);
    assert.ok(!context.includes('x'.repeat(100)), context);
  } finally { f.cleanup(); }
});

test('pm-interim.sh printing past the pipe buffer still leaves the read reminder', () => {
  const f = baseFixture();
  try {
    const overrides = fakeFleetHooks(f, "#!/bin/sh\nhead -c 70000 /dev/zero | tr '\\0' 'x'\n");
    const context = runContext(f, 'startup', overrides);
    assert.ok(context.split('\n').includes('PM 暫時指示放不下，開工前先讀 ~/.config/fleet-rules/pm-interim.md'), context);
  } finally {
    f.cleanup();
  }
});

test('pm-interim: no room for the full drop text still leaves the read reminder', () => {
  const { fitInjection } = require('./session-start.js');
  const hint = '\nPM 暫時指示放不下，開工前先讀 ~/.config/fleet-rules/pm-interim.md\n';
  const capBytes = 10 + Buffer.byteLength(hint);
  const out = fitInjection({ base: 'b'.repeat(10), blocks: [{ name: 'pm-interim', text: 'x'.repeat(500) }], capBytes });
  assert.strictEqual(out.text, 'b'.repeat(10) + hint);
  assert.deepStrictEqual(out.dropped, [{ name: 'pm-interim', bytes: 500 }]);
});

test('resolveFleetTmuxEnvSh: override wins, then binary-tree walk, then null', () => {
  const { resolveFleetTmuxEnvSh } = require('./session-start.js');
  const f = baseFixture();
  const override = path.join(f.home, 'override.sh');
  fs.writeFileSync(override, '#!/bin/sh\n');
  const binDir = path.join(f.home, 'rel', 'bin');
  const hooksDir = path.join(f.home, 'rel', 'app', 'plugins', 'claude', 'hooks');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  const inTree = path.join(hooksDir, 'tmux-env.sh');
  fs.writeFileSync(inTree, '#!/bin/sh\n');
  const fleetBin = path.join(binDir, 'fleet');
  fs.writeFileSync(fleetBin, '#!/bin/sh\n', { mode: 0o755 });
  try {
    assert.strictEqual(resolveFleetTmuxEnvSh({ AUTOPILOT_FLEET_TMUX_ENV_SH: override, FLEET_BIN: fleetBin }), override);
    assert.strictEqual(resolveFleetTmuxEnvSh({ FLEET_BIN: fleetBin }), inTree);
    assert.strictEqual(resolveFleetTmuxEnvSh({ FLEET_BIN: path.join(f.home, 'missing-fleet') }), null);
    assert.strictEqual(resolveFleetTmuxEnvSh({ AUTOPILOT_FLEET_TMUX_ENV_SH: path.join(f.home, 'nope.sh'), FLEET_BIN: fleetBin }), null);
  } finally { f.cleanup(); }
});
