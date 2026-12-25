'use strict';
// fleet-task-now: PreToolUse Bash rewrite. A bare `fleet task show <26-char id>` gains a one-line hint and `--now`
// (current state only) — but only when the local fleet binary supports `--now`, which is probed once per fleet
// version (`fleet task show --help`, args array, 2 s timeout, cached in the autopilot state dir keyed by
// real path + mtime + size). It is a REWRITE, never a gate: every other command form (pipe, redirect, &&, extra
// flags, wrong id length, …) runs untouched, and every failure path (timeout, nonzero, missing fleet, unwritable
// state dir) exits 0 with nothing on stdout so the original command always runs.
// Sandbox HOME + a FAKE fleet on a private PATH; the real fleet is never invoked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = __dirname;
const ROOT = path.dirname(HOOKS);
const HOOK = path.join(HOOKS, 'fleet-task-now.js');
const ID = '01MAPZ3K51DSDDCY19FS9V0NZQ';
const HINT = '只印現況，要全文加 --full';
const REWRITE = `echo '${HINT}'; fleet task show ${ID} --now`;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-task-now-'));
test.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

// Fake fleet. v1 (old) help has no --now; v2 (new) does. Every invocation is appended to calls.log; control
// files steer behaviour (stuck -> sleep past the probe timeout; help-exit/show-exit -> exit codes).
function fleetScript(v2) {
  const nowLine = v2 ? '  echo "  --now     current state only"\n' : '';
  return [
    '#!/bin/sh',
    'R="${FLEET_FAKE_ROOT}"',
    'echo "$*" >> "$R/calls.log"',
    'if [ "$1" = "task" ] && [ "$2" = "show" ] && [ "$3" = "--help" ]; then',
    '  [ -f "$R/stuck" ] && /bin/sleep 3',
    '  echo "Usage: fleet task show <id>"',
    nowLine,
    '  echo "  --full    the whole task"',
    '  [ -f "$R/help-exit" ] && exit "$(/bin/cat "$R/help-exit")"',
    '  exit 0',
    'fi',
    'if [ "$1" = "task" ] && [ "$2" = "show" ]; then',
    '  echo "FAKE-TASK-BODY"',
    '  [ -f "$R/show-exit" ] && exit "$(/bin/cat "$R/show-exit")"',
    '  exit 0',
    'fi',
    'exit 0',
    '',
  ].join('\n');
}

let seq = 0;
function setup({ v2 = false, fleet = true, extraEnv = {} } = {}) {
  const root = path.join(sandbox, `t${seq++}`);
  for (const d of ['bin', 'home', 'state', 'w', 'c']) fs.mkdirSync(path.join(root, d), { recursive: true });
  if (fleet) fs.writeFileSync(path.join(root, 'bin', 'fleet'), fleetScript(v2), { mode: 0o755 });
  const env = Object.assign({
    HOME: `${root}/home`,
    USERPROFILE: `${root}/home`,
    XDG_STATE_HOME: `${root}/state`,
    TMPDIR: root,
    PATH: `${root}/bin`, // private PATH: only the fake fleet is reachable
    FLEET_FAKE_ROOT: root,
  }, extraEnv);
  return { root, env };
}

function runHook(env, command, { toolInput, cwd } = {}) {
  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    session_id: 'sess-fleet-task-now',
    cwd: cwd || process.cwd(),
    tool_input: toolInput || { command },
  });
  const r = spawnSync(process.execPath, [HOOK], { input: payload, env, encoding: 'utf8', timeout: 15000 });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

function rewrittenCommand(out) {
  if (!out) return null;
  const p = JSON.parse(out);
  return p && p.hookSpecificOutput && p.hookSpecificOutput.updatedInput
    ? p.hookSpecificOutput.updatedInput.command
    : null;
}
function helpRuns(root) {
  try {
    return fs.readFileSync(path.join(root, 'calls.log'), 'utf8').split('\n').filter((l) => l === 'task show --help').length;
  } catch { return 0; }
}
const stateFileOf = (env) => path.join(env.XDG_STATE_HOME, 'autopilot', 'fleet-task-now.json');

test('bare fleet-task-show rewrites (unquoted, single-quoted, double-quoted, leading whitespace) and carries the other tool_input fields through', () => {
  const s = setup({ v2: true });
  for (const command of [
    `fleet task show ${ID}`,
    `fleet task show '${ID}'`,
    `fleet task show "${ID}"`,
    `  fleet task show ${ID}`,
  ]) {
    const r = runHook(s.env, command, { toolInput: { command, description: 'peek' } });
    assert.strictEqual(r.code, 0, `rc ${command}`);
    assert.strictEqual(r.err, '', `stderr ${command}`);
    const p = JSON.parse(r.out);
    assert.strictEqual(p.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.strictEqual(p.hookSpecificOutput.updatedInput.command, REWRITE, `rewritten command for ${command}`);
    assert.strictEqual(p.hookSpecificOutput.updatedInput.description, 'peek', 'other tool_input fields intact');
    assert.deepStrictEqual(Object.keys(p.hookSpecificOutput.updatedInput).sort(), ['command', 'description']);
  }
});

const PASS_THROUGH = [
  `fleet task show ${ID} | head -5`,
  `fleet task show ${ID} > out.txt`,
  `fleet task show ${ID} 2>&1`,
  `fleet task show ${ID} && echo done`,
  `fleet task show ${ID}\necho more`,
  `fleet task show ${ID} --json`,
  `fleet task show ${ID} --all`,
  `fleet task show ${ID} --now`,
  `fleet task show ${ID} --full`,
  `cd /tmp && fleet task show ${ID}`,
  `X=1 fleet task show ${ID}`,
  `fleet task show ${ID.slice(0, 25)}`,
  `fleet task show ${ID}A`,
  `fleet task show '${ID}`,
  `fleet task show ${ID} extra`,
];

test('every non-bare form passes through untouched and never even probes', () => {
  const s = setup({ v2: true });
  for (const command of PASS_THROUGH) {
    const r = runHook(s.env, command);
    assert.strictEqual(r.code, 0, `rc ${JSON.stringify(command)}`);
    assert.strictEqual(r.out, '', `must emit nothing for ${JSON.stringify(command)}`);
    assert.strictEqual(r.err, '', `stderr ${JSON.stringify(command)}`);
  }
  assert.strictEqual(helpRuns(s.root), 0, 'no --help probe for non-matching commands (PATH untouched)');
});

test('AUTOPILOT_FLEET_TASK_NOW=0: no rewrite, no probe', () => {
  const s = setup({ v2: true });
  const r = runHook(Object.assign({}, s.env, { AUTOPILOT_FLEET_TASK_NOW: '0' }), `fleet task show ${ID}`);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, '');
  assert.strictEqual(r.err, '');
  assert.strictEqual(helpRuns(s.root), 0);
});

test('old fleet without --now passes through; after the fleet file changes to a new version it rewrites', () => {
  const s = setup({ v2: false });
  let r = runHook(s.env, `fleet task show ${ID}`);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.out, '', 'old fleet: pass-through');
  assert.strictEqual(r.err, '');
  const st = stateFileOf(s.env);
  assert.ok(fs.existsSync(st), 'verdict cached');
  assert.strictEqual(JSON.parse(fs.readFileSync(st, 'utf8')).supports_now, false);
  assert.strictEqual(helpRuns(s.root), 1);
  // Upgrade the binary: new content -> new mtime+size -> new key -> re-probe.
  fs.writeFileSync(path.join(s.root, 'bin', 'fleet'), fleetScript(true), { mode: 0o755 });
  r = runHook(s.env, `fleet task show ${ID}`);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(rewrittenCommand(r.out), REWRITE, 'new fleet: rewrite');
  assert.strictEqual(JSON.parse(fs.readFileSync(st, 'utf8')).supports_now, true);
  assert.strictEqual(helpRuns(s.root), 2);
});

test('the probe runs once per fleet version: the second call reads the cache', () => {
  const s = setup({ v2: true });
  const r1 = runHook(s.env, `fleet task show ${ID}`);
  assert.strictEqual(rewrittenCommand(r1.out), REWRITE);
  const r2 = runHook(s.env, `fleet task show ${ID}`);
  assert.strictEqual(r2.code, 0);
  assert.strictEqual(rewrittenCommand(r2.out), REWRITE);
  assert.strictEqual(helpRuns(s.root), 1, 'no second --help run');
});

test('probe failures (stuck, nonzero exit, missing fleet, unwritable state dir) never block and print nothing', () => {
  { // stuck: the probe times out (2 s)
    const s = setup({ v2: true });
    fs.writeFileSync(path.join(s.root, 'stuck'), '');
    const r = runHook(s.env, `fleet task show ${ID}`);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.out, '', 'timeout: no rewrite this time');
    assert.strictEqual(r.err, '');
    assert.ok(!fs.existsSync(stateFileOf(s.env)), 'timeout records nothing');
    assert.strictEqual(helpRuns(s.root), 1, 'the attempt was made');
  }
  { // nonzero help exit
    const s = setup({ v2: true });
    fs.writeFileSync(path.join(s.root, 'help-exit'), '3');
    const r = runHook(s.env, `fleet task show ${ID}`);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.out, '');
    assert.strictEqual(r.err, '');
    assert.ok(!fs.existsSync(stateFileOf(s.env)), 'nonzero exit records nothing');
  }
  { // fleet missing from PATH
    const s = setup({ v2: true, fleet: false });
    const r = runHook(s.env, `fleet task show ${ID}`);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.out, '');
    assert.strictEqual(r.err, '');
    assert.ok(!fs.existsSync(stateFileOf(s.env)), 'missing fleet records nothing');
  }
  { // state dir unwritable (XDG_STATE_HOME is a regular file)
    const s = setup({ v2: true });
    fs.rmSync(path.join(s.root, 'state'), { recursive: true });
    fs.writeFileSync(path.join(s.root, 'state'), 'not a directory');
    const r = runHook(s.env, `fleet task show ${ID}`);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.err, '', 'no error output');
    // The probe itself succeeded, so this call may still rewrite; persistence must fail silently.
    assert.strictEqual(rewrittenCommand(r.out), REWRITE);
  }
});

test('malformed or empty stdin: silent exit 0', () => {
  const s = setup({ v2: true });
  for (const input of ['not json', '', '{}']) {
    const r = spawnSync(process.execPath, [HOOK], { input, env: s.env, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `rc for ${JSON.stringify(input)}: ${r.stderr}`);
    assert.strictEqual(r.stdout, '');
    assert.strictEqual(r.stderr, '');
  }
});

test('yields to bash-workdir-prefix when it will rewrite the same command (and rewrites when it will not)', () => {
  const s = setup({ v2: true });
  const withWorkdir = Object.assign({}, s.env, {
    AUTOPILOT_HOOK_BASH_WORKDIR_PREFIX: '1',
    AUTOPILOT_BASH_WORKDIR: `${s.root}/w`,
  });
  // workdir configured and different from cwd: bash-workdir-prefix will cd-prefix this same command.
  const r = runHook(withWorkdir, `fleet task show ${ID}`, { cwd: `${s.root}/c` });
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(r.out, '', 'fleet-task-now stays silent so the cd-prefix rewrite stands alone');
  assert.strictEqual(r.err, '');
  // cwd already IS the workdir: no cd needed, the --now rewrite lands.
  const r2 = runHook(withWorkdir, `fleet task show ${ID}`, { cwd: `${s.root}/w` });
  assert.strictEqual(rewrittenCommand(r2.out), REWRITE);
  // no workdir configured at all: the --now rewrite lands.
  const r3 = runHook(s.env, `fleet task show ${ID}`, { cwd: `${s.root}/c` });
  assert.strictEqual(rewrittenCommand(r3.out), REWRITE);
});

test('through the real --pre chain: the cd-prefix rewrite and the --now rewrite never fight', () => {
  const s = setup({ v2: true });
  const env = Object.assign({}, s.env, {
    PATH: `${s.root}/bin${path.delimiter}${process.env.PATH || '/usr/bin:/bin'}`,
    CLAUDE_PLUGIN_ROOT: ROOT,
    AUTOPILOT_HOOK_BASH_WORKDIR_PREFIX: '1',
    AUTOPILOT_BASH_WORKDIR: `${s.root}/w`,
  });
  const runChain = (cwd) => spawnSync(process.execPath,
    [path.join(HOOKS, 'post-tool-chain.js'), '--pre', 'bash-workdir-prefix', 'fleet-task-now'],
    {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's', cwd,
        tool_input: { command: `fleet task show ${ID}` },
      }),
      env, cwd: s.root, encoding: 'utf8', timeout: 30000,
    });
  const merged = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput || {};
  // cwd outside the workdir: bash-workdir-prefix (registered first) wins; fleet-task-now yields.
  const r1 = runChain(`${s.root}/c`);
  assert.strictEqual(r1.status, 0, r1.stderr);
  assert.strictEqual(merged(r1).updatedInput && merged(r1).updatedInput.command,
    `cd '${s.root}/w' && fleet task show ${ID}`);
  // cwd inside the workdir: no cd needed; only the --now rewrite survives.
  const r2 = runChain(`${s.root}/w`);
  assert.strictEqual(r2.status, 0, r2.stderr);
  assert.strictEqual(merged(r2).updatedInput && merged(r2).updatedInput.command, REWRITE);
});

test('the rewritten command run through sh prints the hint first and keeps fleet exit codes', () => {
  const s = setup({ v2: true });
  const r = runHook(s.env, `fleet task show ${ID}`);
  const cmd = rewrittenCommand(r.out);
  assert.strictEqual(cmd, REWRITE);
  const runSh = () => spawnSync('/bin/sh', ['-c', cmd], { env: s.env, encoding: 'utf8', timeout: 10000 });
  let e = runSh();
  assert.strictEqual(e.status, 0, e.stderr);
  assert.strictEqual(e.stdout.split('\n')[0], HINT, 'first line is the hint');
  fs.writeFileSync(path.join(s.root, 'show-exit'), '3');
  e = runSh();
  assert.strictEqual(e.status, 3, 'fleet exit code is preserved');
  assert.strictEqual(e.stdout.split('\n')[0], HINT);
});
