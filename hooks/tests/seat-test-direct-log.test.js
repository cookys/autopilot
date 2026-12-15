'use strict';
// seat-test-direct-log — audit-only PreToolUse(Bash) hook: on a build host
// (/etc/hangar/gate-exec-tools.tsv present, overridable via
// AUTOPILOT_GATE_EXEC_TOOLS_TSV) it records one JSON line per direct test run.
// Every case exits 0 (never blocks); absent tsv is a complete no-op.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.resolve(__dirname, '..', 'seat-test-direct-log.js');
const { findDirectTestSeg, isGateInvocation, matchedName } = require(HOOK);

// One sandbox per test: tmp HOME, a state dir, a tsv, and a seat address (env
// only, so seatAddressOf never spawns `fleet whoami`).
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-test-direct-'));
  const tsv = path.join(dir, 'gate-exec-tools.tsv');
  fs.writeFileSync(tsv, 'tool\tseat\nbats\tbuild\n');
  const env = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    HOME: dir,
    AUTOPILOT_STATE_DIR: path.join(dir, 'state'),
    AUTOPILOT_GATE_EXEC_TOOLS_TSV: tsv,
    FLEET_ADDRESS: 'ns/build/seat--claude',
    CLAUDE_CODE_SESSION_ID: '',
  };
  return { dir, tsv, env };
}

function runHook(hookPath, command, env, cwd = '/srv/seat/repo') {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
  return spawnSync(process.execPath, [hookPath], {
    input: payload,
    encoding: 'utf8',
    timeout: 15000,
    env,
  });
}

function rows(env) {
  const f = path.join(env.AUTOPILOT_STATE_DIR, 'seat-test-direct.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// The whole file, unparsed: leak checks must see every byte of the line.
function rawLines(env) {
  const f = path.join(env.AUTOPILOT_STATE_DIR, 'seat-test-direct.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
}

test('hit detection: wrappers and env prefixes are stripped, the first word decides', () => {
  const pos = [
    'bats tests/',
    'FOO=1 bats x',
    'env A=b bats x',
    'timeout 60 bats x',
    '"bats" x',
    "cd a && cargo test",
    'npm run test',
    'cargo test',
    'pnpm test',
    'yarn test',
    'npm test',
    'time npm test',
    'nice -n 5 bats x',
  ];
  for (const cmd of pos) {
    assert.ok(findDirectTestSeg(cmd), `expected a hit: ${cmd}`);
  }
  const neg = [
    'sudo -n gate-exec bats x',
    'gate-run cargo test',
    'echo "bats x"',
    'grep bats f',
    'cargo build',
    'npm install',
    'ls bats',
    'bats: not a command name',
    'echo bats && ls',
  ];
  for (const cmd of neg) {
    assert.equal(findDirectTestSeg(cmd), null, `expected no hit: ${cmd}`);
  }
});

test('gate invocations are exempt on the raw words (before wrapper stripping)', () => {
  assert.equal(isGateInvocation([{ text: 'gate-run' }]), true);
  assert.equal(isGateInvocation([{ text: 'sudo' }, { text: '-n' }, { text: 'gate-exec' }]), true);
  assert.equal(isGateInvocation([{ text: 'sudo' }, { text: '-n' }, { text: '/usr/local/bin/gate-exec' }]), true);
  assert.equal(isGateInvocation([{ text: 'sudo' }, { text: '-n' }, { text: 'bash' }]), false);
  assert.equal(isGateInvocation([{ text: 'bats' }]), false);
});

test('absent tsv is a complete no-op: exit 0, nothing written', () => {
  const { dir, env } = sandbox();
  const missing = { ...env, AUTOPILOT_GATE_EXEC_TOOLS_TSV: path.join(dir, 'absent.tsv') };
  const r = runHook(HOOK, 'bats tests/', missing);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(env.AUTOPILOT_STATE_DIR), false, 'no-op must not create the state dir');
  assert.equal(rows(missing).length, 0);
});

test('bats tests/ records one line with all fields', () => {
  const { env } = sandbox();
  const r = runHook(HOOK, 'bats tests/', env, '/srv/seat/repo');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '', 'audit-only hook writes nothing to stdout');
  const got = rows(env);
  assert.equal(got.length, 1);
  const row = got[0];
  assert.ok(!Number.isNaN(Date.parse(row.at)), `at must be a timestamp: ${row.at}`);
  assert.equal(row.seat, 'ns/build/seat--claude');
  assert.equal(row.cwd, '/srv/seat/repo');
  assert.equal(row.matched, 'bats');
  assert.equal(row.argc, 2);
  assert.equal(row.argv, undefined, 'the row carries no raw command text');
});

test('wrapped and quoted test runs record: matched is a fixed name, argc counts past the prefix', () => {
  const cases = [
    ['FOO=1 bats x', 'bats', 2],
    ['env A=b bats x', 'bats', 2],
    ['timeout 60 bats x', 'bats', 2],
    ['"bats" x', 'bats', 2],
    ['cd a && cargo test', 'cargo test', 2],
    ['npm run test', 'npm run test', 3],
    ['pnpm run test', 'pnpm test', 3],
    ['yarn run test', 'yarn test', 3],
  ];
  for (const [cmd, matched, argc] of cases) {
    const { env } = sandbox();
    const r = runHook(HOOK, cmd, env);
    assert.equal(r.status, 0, cmd);
    const got = rows(env);
    assert.equal(got.length, 1, `one row for: ${cmd}`);
    assert.equal(got[0].seat, 'ns/build/seat--claude', cmd);
    assert.equal(got[0].matched, matched, cmd);
    assert.equal(got[0].argc, argc, cmd);
  }
});

test('every hit records a matched inside the six fixed names', () => {
  const fixed = new Set(['bats', 'cargo test', 'npm test', 'npm run test', 'pnpm test', 'yarn test']);
  const cmds = [
    'bats tests/',
    'cargo test',
    'npm test',
    'npm run test',
    'pnpm test',
    'pnpm run test',
    'yarn test',
    'yarn run test',
    'FOO=1 bats x',
    'env A=b cargo test',
    'timeout 60 pnpm run test',
    '"yarn" test',
    'time npm run test',
    'cd a && cargo test',
  ];
  for (const cmd of cmds) {
    const { env } = sandbox();
    const r = runHook(HOOK, cmd, env);
    assert.equal(r.status, 0, cmd);
    const got = rows(env);
    assert.equal(got.length, 1, `one row for: ${cmd}`);
    assert.ok(fixed.has(got[0].matched), `matched outside the six fixed names: ${got[0].matched} for ${cmd}`);
  }
});

test('gate invocations and string-argument mentions do not record', () => {
  const cmds = [
    'sudo -n gate-exec bats x',
    'gate-run cargo test',
    'echo "bats x"',
    'grep bats f',
    'cargo build',
  ];
  for (const cmd of cmds) {
    const { env } = sandbox();
    const r = runHook(HOOK, cmd, env);
    assert.equal(r.status, 0, cmd);
    assert.equal(rows(env).length, 0, `no row for: ${cmd}`);
  }
});

test('a long argument never reaches the audit line: no argv, fixed matched, small argc', () => {
  const { env } = sandbox();
  const secret = 'a'.repeat(300);
  const r = runHook(HOOK, `bats ${secret}.bats`, env);
  assert.equal(r.status, 0);
  const row = rows(env)[0];
  assert.equal(row.matched, 'bats');
  assert.equal(row.argc, 2);
  const raw = rawLines(env);
  assert.ok(!raw.includes(secret), `raw argument content leaked: ${raw}`);
});

test('env prefixes and arguments are not recorded at all: the whole line carries no values', () => {
  // The audit line is {matched, argc} only, so an env value (quoted, with a
  // space, ending in `)`, in a subshell) and a repeated argument can never
  // appear. Recording the raw hit segment again would leak xxx/yyy (red).
  const cases = [
    ["A_KEY='xxx yyy' npm test --grep xxx", 'npm test', 4],
    ['A_KEY=xxx npm test', 'npm test', 2],
    ['env TOK=yyy bats x', 'bats', 2],
    ['timeout 60 A_KEY=xxx bats x', 'bats', 2],
    ['LABEL=xxx\\) npm test', 'npm test', 2],
    ['env A=xxx npm test', 'npm test', 2],
    ['( B=xxx npm test )', 'npm test', 2],
  ];
  for (const [cmd, matched, argc] of cases) {
    const { env } = sandbox();
    const r = runHook(HOOK, cmd, env);
    assert.equal(r.status, 0, cmd);
    const got = rows(env);
    assert.equal(got.length, 1, `one row for: ${cmd}`);
    assert.equal(got[0].matched, matched, cmd);
    assert.equal(got[0].argc, argc, cmd);
    const raw = rawLines(env);
    assert.ok(!raw.includes('xxx') && !raw.includes('yyy'), `value leaked: ${raw}`);
  }
});

test('non-object payloads and non-string commands pass through (exit 0, no row)', () => {
  const { env } = sandbox();
  const inputs = [
    'null',
    '42',
    '"bats x"',
    'true',
    '[]',
    JSON.stringify({ tool_name: 'Bash', tool_input: { command: { cmd: 'bats x' } } }),
    JSON.stringify({ tool_name: 'Bash', tool_input: { command: 7 } }),
    JSON.stringify({ tool_name: 'Bash', tool_input: {} }),
  ];
  for (const input of inputs) {
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 15000, env });
    assert.equal(r.status, 0, `must exit 0: ${input}`);
  }
  assert.equal(rows(env).length, 0, 'no row for malformed payloads');
});

test('an unwritable audit file still allows (exit 0, no crash)', () => {
  const { dir, env } = sandbox();
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x'); // a regular file where the state dir must go
  const broken = { ...env, AUTOPILOT_STATE_DIR: path.join(blocker, 'state') };
  const r = runHook(HOOK, 'bats tests/', broken);
  assert.equal(r.status, 0, 'a write failure must not block the tool call');
  assert.equal(rows(broken).length, 0);
});

test('empty or non-Bash payloads exit 0 with no row', () => {
  const { env } = sandbox();
  for (const payload of [{}, { tool_name: 'Read', tool_input: { file_path: 'x' } }, { tool_name: 'Bash', tool_input: { command: '' } }]) {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000, env });
    assert.equal(r.status, 0, JSON.stringify(payload));
  }
  assert.equal(rows(env).length, 0);
});

test('negative control: forcing the tsv check false stops the record (the red case)', () => {
  const { dir, env } = sandbox();
  const src = fs.readFileSync(HOOK, 'utf8');
  const needle = 'return fs.existsSync(gateExecToolsTsv(env));';
  assert.ok(src.includes(needle), 'hook lost its tsv existence check — update the control');
  // Re-materialize the hook in the sandbox next to copies of the two libs it
  // requires (the record path is never reached, so ask-guard is not loaded).
  const patched = path.join(dir, 'hooks', 'seat-test-direct-log.patched.js');
  fs.mkdirSync(path.join(dir, 'hooks', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(path.dirname(HOOK), 'lib', 'bash-lexer.js'), path.join(dir, 'hooks', 'lib', 'bash-lexer.js'));
  fs.copyFileSync(path.join(path.dirname(HOOK), '..', 'scripts', 'lib', 'state-dir.js'), path.join(dir, 'scripts', 'lib', 'state-dir.js'));
  fs.writeFileSync(patched, src.replace(needle, 'return false'));
  const r = runHook(patched, 'bats tests/', env);
  assert.equal(r.status, 0, 'still allows');
  assert.equal(rows(env).length, 0, 'forced-false check records nothing');
  // the same command against the real hook does record: the check is load-bearing
  const r2 = runHook(HOOK, 'bats tests/', env);
  assert.equal(r2.status, 0);
  assert.equal(rows(env).length, 1);
  assert.equal(matchedName(findDirectTestSeg('bats tests/')), 'bats');
});
