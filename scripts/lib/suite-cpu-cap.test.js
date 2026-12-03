'use strict';
require('./test-git-env');
// node --test scripts/lib/suite-cpu-cap.test.js
// Negative controls (PM 01M8Y1A7YM): under a Strix hostname a full run is refused and a --run is niced/taskset;
// under another hostname the stubs are never called (so the "capped" assertions would go red without the cap).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CAP = path.join(__dirname, 'suite-cpu-cap.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-home-'));

function stubEnv(extra) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-bin-'));
  const log = path.join(bin, 'calls.log');
  // nice logs then execs the rest; taskset answers --version and logs, then execs the rest after "-c <list>".
  fs.writeFileSync(path.join(bin, 'nice'), `#!/bin/sh\necho "nice $*" >> ${JSON.stringify(log)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'taskset'), `#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "taskset $*" >> ${JSON.stringify(log)}\nshift 2\nexec "$@"\n`, { mode: 0o755 });
  const e = { ...process.env, HOME, PATH: `${bin}:${process.env.PATH}`, AUTOPILOT_SUITE_CAP_LOG: path.join(bin, 'audit.log'), AUTOPILOT_SUITE_CAP_CPUS: '2', ...extra };
  for (const k of ['AUTOPILOT_SUITE_CAPPED', 'AUTOPILOT_SUITE_FULL_OVERRIDE', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID']) if (!(k in extra)) delete e[k];
  return { e, log, audit: e.AUTOPILOT_SUITE_CAP_LOG };
}
const STRIX = { AUTOPILOT_SUITE_CAP_HOSTS: 'strix-test', AUTOPILOT_SUITE_CAP_HOSTNAME: 'strix-test' };
const OTHER = { AUTOPILOT_SUITE_CAP_HOSTS: 'strix-test', AUTOPILOT_SUITE_CAP_HOSTNAME: 'ctl-test' };
const calls = (log) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');

test('prefix: Strix host gets nice 19 + taskset on 2 cpus; other host gets nothing', () => {
  const s = stubEnv(STRIX);
  assert.strictEqual(spawnSync('node', [CAP, 'prefix'], { env: s.e, encoding: 'utf8' }).stdout, 'nice -n 19 taskset -c 0-1');
  const o = stubEnv(OTHER);
  assert.strictEqual(spawnSync('node', [CAP, 'prefix'], { env: o.e, encoding: 'utf8' }).stdout, '');
});

test('prefix: already capped (marker) is not repeated', () => {
  const s = stubEnv({ ...STRIX, AUTOPILOT_SUITE_CAPPED: '1' });
  assert.strictEqual(spawnSync('node', [CAP, 'prefix'], { env: s.e, encoding: 'utf8' }).stdout, '');
});

test('config list: shipped suite-cpu-cap.json names at least one host', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'suite-cpu-cap.json'), 'utf8'));
  assert.ok(Array.isArray(cfg.strix_hosts) && cfg.strix_hosts.length >= 1);
});

test('affected-suites --run on a Strix host runs niced and pinned; on another host it does not', () => {
  const args = [path.join(ROOT, 'scripts', 'affected-suites.js'), '--files', 'docs/dev/versioning.md', '--dry-run'];
  const s = stubEnv(STRIX);
  const r = spawnSync('node', args, { cwd: ROOT, env: s.e, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.match(calls(s.log), /nice -n 19 taskset -c 0-1/);
  const o = stubEnv(OTHER);
  const r2 = spawnSync('node', args, { cwd: ROOT, env: o.e, encoding: 'utf8' });
  assert.strictEqual(r2.status, 0, r2.stderr + r2.stdout);
  assert.strictEqual(calls(o.log), '');
});

test('post-merge-suite.sh re-execs under the cap on a Strix host (usage error comes after the cap)', () => {
  const sh = path.join(ROOT, 'scripts', 'post-merge-suite.sh');
  const s = stubEnv(STRIX);
  const r = spawnSync('bash', [sh], { cwd: ROOT, env: s.e, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(calls(s.log), /nice -n 19 taskset -c 0-1/);
  const o = stubEnv(OTHER);
  spawnSync('bash', [sh], { cwd: ROOT, env: o.e, encoding: 'utf8' });
  assert.strictEqual(calls(o.log), '');
});

test('run.sh: full run is refused on a Strix host, and the cap applied first', () => {
  const s = stubEnv(STRIX);
  const r = spawnSync('bash', [path.join(ROOT, 'hooks', 'tests', 'run.sh')], { cwd: ROOT, env: s.e, encoding: 'utf8', timeout: 60000 });
  assert.strictEqual(r.status, 2, r.stderr + r.stdout);
  assert.match(r.stderr, /請改到別台（4124gs 或 ctl）跑/);
  assert.match(calls(s.log), /nice -n 19 taskset -c 0-1/);
});

test('full-guard: override with a reason is allowed and logged; empty reason is still refused', () => {
  const s = stubEnv({ ...STRIX, AUTOPILOT_SUITE_FULL_OVERRIDE: 'release gate, integrator' });
  assert.strictEqual(spawnSync('node', [CAP, 'full-guard'], { env: s.e, encoding: 'utf8' }).status, 0);
  assert.match(fs.readFileSync(s.audit, 'utf8'), /host=strix-test full-override release gate, integrator/);
  const e = stubEnv({ ...STRIX, AUTOPILOT_SUITE_FULL_OVERRIDE: '  ' });
  assert.strictEqual(spawnSync('node', [CAP, 'full-guard'], { env: e.e, encoding: 'utf8' }).status, 2);
  const o = stubEnv(OTHER);
  assert.strictEqual(spawnSync('node', [CAP, 'full-guard'], { env: o.e, encoding: 'utf8' }).status, 0);
});

test('max-s: default 600, env overrides', () => {
  assert.strictEqual(spawnSync('node', [CAP, 'max-s'], { env: stubEnv({ AUTOPILOT_SUITE_FULL_MAX_S: '' }).e, encoding: 'utf8' }).stdout, '600');
  assert.strictEqual(spawnSync('node', [CAP, 'max-s'], { env: stubEnv({ AUTOPILOT_SUITE_FULL_MAX_S: '7' }).e, encoding: 'utf8' }).stdout, '7');
});

test('run.sh: a full run past AUTOPILOT_SUITE_FULL_MAX_S stops itself and says why', () => {
  const s = stubEnv({ ...OTHER, AUTOPILOT_SUITE_FULL_MAX_S: '2', AUTOPILOT_TEST_JOBS: '1', AUTOPILOT_TEST_SNAPSHOT: '0' });
  const r = spawnSync('nice', ['-n', '19', 'bash', path.join(ROOT, 'hooks', 'tests', 'run.sh')], { cwd: ROOT, env: s.e, encoding: 'utf8', timeout: 120000 });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /全量套件超過 2 秒上限/);
});
