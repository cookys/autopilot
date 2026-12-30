// node --test scripts/dispatch-hetero-clone-pool-default.test.js
//
// Clone-pool borrow as the dispatch-hetero default (Fleet-Task
// 01MAKH3E6S3Z1SYHRTVNGGT229): when AUTOPILOT_CLONE_POOL_CONFIG +
// AUTOPILOT_CLONE_POOL_NAME are set and the config validates, the rail
// re-execs through `clone-pool.js acquire` (exit code preserved); a held
// inner run appends `--repo-root $CLONE` only when the caller omitted it;
// bad/missing config or AUTOPILOT_CLONE_POOL_OFF=1 falls through to the
// normal dispatch path without invoking clone-pool.

'use strict';
// No isolate-self: this test sends no signals and touches no tmux, only
// bash/node subprocesses in mkdtemp farms with a stub clone-pool.
require('./lib/test-git-env');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const STUB_EXIT = 42;

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Copy only what the top of dispatch-hetero.sh needs: the script itself, a
// stub clone-pool.js (records argv, exits STUB_EXIT), and the real
// git-env-sanitize.sh. Missing later libs only produce harmless noise.
function makeFarm() {
  const dir = mk('cpd-farm-');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.copyFileSync(HETERO, path.join(dir, 'dispatch-hetero.sh'));
  fs.copyFileSync(path.join(SCRIPTS, 'lib', 'git-env-sanitize.sh'), path.join(dir, 'lib', 'git-env-sanitize.sh'));
  const stubLog = path.join(dir, 'stub.log');
  fs.writeFileSync(path.join(dir, 'clone-pool.js'), `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(process.env.CLONE_POOL_STUB_LOG, JSON.stringify(process.argv.slice(2)));
process.exit(${STUB_EXIT});
`);
  return { dir, home, stubLog };
}

function validConfig(dir, overrides = {}) {
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({
    pools: { job: { root: dir, size: 1, source: '/example', trunk: 'origin/develop', ...overrides } },
  }));
  return cfg;
}

function runFarm(farm, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: farm.home,
    TMPDIR: '/tmp',
    CLONE_POOL_STUB_LOG: farm.stubLog,
    AUTOPILOT_CLONE_POOL_HELD: '',
    AUTOPILOT_CLONE_POOL_OFF: '',
    CLONE: '',
  };
  delete env.AUTOPILOT_CLONE_POOL_HELD;
  delete env.AUTOPILOT_CLONE_POOL_OFF;
  delete env.CLONE;
  return cp.spawnSync('bash', [path.join(farm.dir, 'dispatch-hetero.sh'), ...args], {
    encoding: 'utf8', env: { ...env, ...extraEnv }, timeout: 60000,
  });
}

function stubCalled(farm) {
  return fs.existsSync(farm.stubLog) ? JSON.parse(fs.readFileSync(farm.stubLog, 'utf8')) : null;
}

// Extract just the HELD append block from the rail and run it in bash, so
// (b)/(c) verify the append logic without a full dispatch. Markers keep
// space-containing args intact.
function appendRepoRoot(clone, args) {
  const src = fs.readFileSync(HETERO, 'utf8');
  const start = src.indexOf('if [ "${AUTOPILOT_CLONE_POOL_HELD:-}" = "1" ]');
  const end = src.indexOf('elif [ -n "${AUTOPILOT_CLONE_POOL_CONFIG:-}" ]', start);
  assert.ok(start >= 0 && end > start, 'HELD append block not found');
  const script = `AUTOPILOT_CLONE_POOL_HELD=1; CLONE=${JSON.stringify(clone)};\n${src.slice(start, end)}fi\nprintf '<%s>\\n' "$@"`;
  const res = cp.spawnSync('bash', ['-c', script, 'bash', ...args], { encoding: 'utf8' });
  assert.strictEqual(res.status, 0, res.stderr);
  return res.stdout === '' ? [] : res.stdout.replace(/\n$/, '').split('\n').map((l) => l.slice(1, -1));
}

test('(a) valid config + pool re-execs through clone-pool acquire with original args and preserves its exit code', () => {
  const farm = makeFarm();
  const cfg = validConfig(farm.dir);
  const res = runFarm(farm, ['--branch', 'feat/x', '--prompt-file', 'p.txt'], {
    AUTOPILOT_CLONE_POOL_CONFIG: cfg,
    AUTOPILOT_CLONE_POOL_NAME: 'job',
  });
  assert.strictEqual(res.status, STUB_EXIT, `${res.stdout}\n${res.stderr}`);
  assert.deepStrictEqual(stubCalled(farm), [
    'acquire', '--config', cfg, '--name', 'job', '--',
    path.join(farm.dir, 'dispatch-hetero.sh'), '--branch', 'feat/x', '--prompt-file', 'p.txt',
  ]);
});

test('(b) HELD run without --repo-root appends --repo-root $CLONE', () => {
  assert.deepStrictEqual(
    appendRepoRoot('/pool/job-1', ['--branch', 'feat/x']),
    ['--branch', 'feat/x', '--repo-root', '/pool/job-1'],
  );
});

test('(c) HELD run with --repo-root (space or = form) does not duplicate it', () => {
  assert.deepStrictEqual(
    appendRepoRoot('/pool/job-1', ['--repo-root', '/caller', '--branch', 'feat/x']),
    ['--repo-root', '/caller', '--branch', 'feat/x'],
  );
  assert.deepStrictEqual(
    appendRepoRoot('/pool/job-1', ['--repo-root=/caller']),
    ['--repo-root=/caller'],
  );
});

test('(c2) HELD run preserves space-containing args verbatim when appending', () => {
  assert.deepStrictEqual(
    appendRepoRoot('/pool/job-1', ['--pin-reason', '工頭派本機引擎 實作', '--branch', 'feat/x']),
    ['--pin-reason', '工頭派本機引擎 實作', '--branch', 'feat/x', '--repo-root', '/pool/job-1'],
  );
});

for (const [label, setup] of [
  ['missing config file', (farm) => path.join(farm.dir, 'nope.json')],
  ['bad JSON', (farm) => { const c = path.join(farm.dir, 'config.json'); fs.writeFileSync(c, '{bad'); return c; }],
  ['missing pool', (farm) => { const c = path.join(farm.dir, 'config.json'); fs.writeFileSync(c, JSON.stringify({ pools: {} })); return c; }],
  ['pool missing size', (farm) => validConfig(farm.dir, { size: undefined })],
]) {
  test(`(d) ${label}: no re-exec, warning, falls through to normal param-error exit`, () => {
    const farm = makeFarm();
    const cfg = setup(farm);
    const res = runFarm(farm, [], {
      AUTOPILOT_CLONE_POOL_CONFIG: cfg,
      AUTOPILOT_CLONE_POOL_NAME: 'job',
    });
    assert.strictEqual(stubCalled(farm), null, 'stub must not be called');
    assert.match(res.stderr, /clone-pool: .*改用一般派工/, res.stderr);
    assert.notStrictEqual(res.status, STUB_EXIT);
    assert.strictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
  });
}

test('(e) AUTOPILOT_CLONE_POOL_OFF=1 disables re-exec even with a valid config', () => {
  const farm = makeFarm();
  const cfg = validConfig(farm.dir);
  const res = runFarm(farm, [], {
    AUTOPILOT_CLONE_POOL_CONFIG: cfg,
    AUTOPILOT_CLONE_POOL_NAME: 'job',
    AUTOPILOT_CLONE_POOL_OFF: '1',
  });
  assert.strictEqual(stubCalled(farm), null, 'stub must not be called');
  assert.strictEqual(res.status, 2, `${res.stdout}\n${res.stderr}`);
});

test('USAGE documents the three clone-pool env vars', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  for (const name of ['AUTOPILOT_CLONE_POOL_CONFIG', 'AUTOPILOT_CLONE_POOL_NAME', 'AUTOPILOT_CLONE_POOL_OFF']) {
    assert.ok(src.includes(name), `USAGE missing ${name}`);
  }
});
