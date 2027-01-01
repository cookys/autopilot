// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
// The three suite entry points default to the parallel pool and --serial is one at a time.
// Dry-run only: no suite file is executed.
require('./lib/test-tmp').isolateTmp('ed-');
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const HOME = require('fs').mkdtempSync(require('path').join(os.tmpdir(), 'entry-defaults-home-'));

function run(cmd, args, extra) {
  const env = { ...process.env, HOME };
  delete env.AUTOPILOT_TEST_JOBS;
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', env: { ...env, ...extra } });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  return r.stdout;
}
function jobsOf(out) {
  const mode = out.match(/^mode: (\S+)$/m);
  const jobs = out.match(/^jobs: (\d+)$/m);
  assert.ok(mode && jobs, out);
  return { mode: mode[1], jobs: Number(jobs[1]) };
}

test('affected-suites, run.sh and suite-baseline default to parallel and --serial is serial', () => {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  const jsJobs = Math.min(6, Math.max(2, Math.floor(n / 2)));
  const as = jobsOf(run('node', [path.join(ROOT, 'scripts/affected-suites.js'), '--dry-run']));
  assert.deepStrictEqual(as, { mode: 'parallel', jobs: 2 });
  assert.deepStrictEqual(jobsOf(run('node', [path.join(ROOT, 'scripts/affected-suites.js'), '--dry-run', '--serial'])), { mode: 'serial', jobs: 1 });
  assert.deepStrictEqual(jobsOf(run('node', [path.join(ROOT, 'scripts/affected-suites.js'), '--dry-run', '--jobs', '1'])), { mode: 'serial', jobs: 1 });

  const sb = jobsOf(run('node', [path.join(ROOT, 'tools/migrate/suite-baseline.js'), 'run-all', '--dry-run']));
  assert.deepStrictEqual(sb, { mode: 'parallel', jobs: jsJobs });
  assert.deepStrictEqual(jobsOf(run('node', [path.join(ROOT, 'tools/migrate/suite-baseline.js'), 'run-all', '--dry-run', '--serial'])), { mode: 'serial', jobs: 1 });
  assert.deepStrictEqual(jobsOf(run('node', [path.join(ROOT, 'tools/migrate/suite-baseline.js'), 'run-all', '--dry-run', '--jobs', '1'])), { mode: 'serial', jobs: 1 });

  const sh = jobsOf(run('bash', [path.join(ROOT, 'hooks/tests/run.sh'), '--dry-run']));
  assert.strictEqual(sh.mode, 'parallel');
  assert.strictEqual(sh.jobs, jsJobs);
  assert.deepStrictEqual(jobsOf(run('bash', [path.join(ROOT, 'hooks/tests/run.sh'), '--dry-run', '--serial'])), { mode: 'serial', jobs: 1 });
  assert.deepStrictEqual(jobsOf(run('bash', [path.join(ROOT, 'hooks/tests/run.sh'), '--dry-run', '--jobs', '1'])), { mode: 'serial', jobs: 1 });
});

// Reverse samples for the load cap: a many-core nproc must not leak into any default.
test('default jobs are capped at 6; AUTOPILOT_TEST_JOBS and --jobs override', () => {
  const bin = require('fs').mkdtempSync(path.join(HOME, 'bin-'));
  require('fs').writeFileSync(path.join(bin, 'nproc'), '#!/bin/sh\necho 64\n', { mode: 0o755 });
  const fake = { PATH: `${bin}:${process.env.PATH}` };
  const sh = path.join(ROOT, 'hooks/tests/run.sh');
  const js = path.join(ROOT, 'scripts/affected-suites.js');
  assert.strictEqual(jobsOf(run('bash', [sh, '--dry-run'], fake)).jobs, 6);
  assert.strictEqual(jobsOf(run('bash', [sh, '--dry-run', '--parallel'], fake)).jobs, 6);
  assert.strictEqual(jobsOf(run('bash', [sh, '--dry-run', '--jobs', '9'], fake)).jobs, 9);
  assert.strictEqual(jobsOf(run('node', [js, '--dry-run', '--jobs', '9'])).jobs, 9);
  assert.strictEqual(jobsOf(run('node', [js, '--dry-run'], fake)).jobs, 2);
  const env = { ...fake, AUTOPILOT_TEST_JOBS: '8' };
  assert.strictEqual(jobsOf(run('bash', [sh, '--dry-run'], env)).jobs, 8);
  assert.strictEqual(jobsOf(run('node', [js, '--dry-run'], env)).jobs, 8);
  assert.strictEqual(jobsOf(run('node', [js, '--dry-run'], { AUTOPILOT_TEST_JOBS: 'x' })).jobs, 2);
});
