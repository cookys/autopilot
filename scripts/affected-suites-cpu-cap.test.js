'use strict';
require('../hooks/tests/isolate-self.js');
// Reverse cases (removing the cap or the nice prefix makes these red):
//   default pool is 2 and each child records nice 19 with at most 2 overlapping
//   AUTOPILOT_TEST_JOBS and AUTOPILOT_SUITE_NICE override the cap
//   node --test concurrency defaults to 1
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SEL = path.join(__dirname, 'affected-suites.js');

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-cap-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  for (const [p, body] of Object.entries(files)) {
    const full = path.join(dir, p);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  git('add', '-A');
  git('commit', '-qm', 'base');
  return dir;
}

const SLEEPER = `#!/bin/sh
dir="$CPU_CAP_DIR"
exec 9>>"$dir/lock"
flock 9
cur=$(cat "$dir/cur" 2>/dev/null || echo 0)
cur=$((cur + 1))
echo "$cur" > "$dir/cur"
max=$(cat "$dir/max" 2>/dev/null || echo 0)
if [ "$cur" -gt "$max" ]; then echo "$cur" > "$dir/max"; fi
flock -u 9
ni=$(ps -o ni= -p $$ | tr -d ' ')
printf '%s\\n' "$ni" >> "$dir/nices"
if command -v ionice >/dev/null 2>&1; then ionice -p $$ >> "$dir/ionice" 2>/dev/null || true; fi
printf '%s\\n' "\${UV_THREADPOOL_SIZE-}" >> "$dir/uv"
sleep 0.35
exec 9>>"$dir/lock"
flock 9
cur=$(cat "$dir/cur")
echo $((cur - 1)) > "$dir/cur"
flock -u 9
exit 0
`;

function runSuites(dir, extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-cap-home-'));
  const cap = path.join(home, 'cap');
  const bin = path.join(home, 'bin');
  fs.mkdirSync(cap);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(cap, 'cur'), '0');
  fs.writeFileSync(path.join(cap, 'max'), '0');
  const niceLog = path.join(cap, 'nice-argv');
  const ioniceLog = path.join(cap, 'ionice-argv');
  fs.writeFileSync(path.join(bin, 'nice'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(niceLog)}\nexec /usr/bin/nice "$@"\n`, { mode: 0o755 });
  const realIonice = ['/usr/bin/ionice', '/bin/ionice'].find((p) => fs.existsSync(p));
  const ioniceBody = realIonice
    ? `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(ioniceLog)}\nexec ${realIonice} "$@"\n`
    : `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(ioniceLog)}\nshift 2\nexec "$@"\n`;
  fs.writeFileSync(path.join(bin, 'ionice'), ioniceBody, { mode: 0o755 });
  const env = { ...process.env, HOME: home, CPU_CAP_DIR: cap, PATH: `${bin}:${process.env.PATH}` };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  delete env.AUTOPILOT_TEST_JOBS;
  delete env.AUTOPILOT_SUITE_NICE;
  delete env.AUTOPILOT_SUITE_TEST_CONCURRENCY;
  delete env.UV_THREADPOOL_SIZE;
  Object.assign(env, extraEnv || {});
  const files = ['a', 'b', 'c', 'd'].map((n) => `hooks/tests/${n}.test.sh`);
  const r = spawnSync('node', [SEL, '--root', dir, '--run', '--files', ...files], { encoding: 'utf8', env });
  return { r, cap, home, niceLog, ioniceLog };
}

test('default pool is 2 and each child records nice 19 with at most 2 overlapping', () => {
  const files = {};
  for (const n of ['a', 'b', 'c', 'd']) files[`hooks/tests/${n}.test.sh`] = SLEEPER;
  const dir = makeRepo(files);
  try {
    const { r, cap, home, niceLog, ioniceLog } = runSuites(dir);
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(cap, 'max'), 'utf8').trim(), '2');
    const launched = fs.readFileSync(niceLog, 'utf8').trim().split('\n');
    assert.strictEqual(launched.length, 4);
    assert.ok(launched.every((l) => l.startsWith('-n 19 ')), launched.join('|'));
    const ion = fs.readFileSync(ioniceLog, 'utf8').trim().split('\n').filter((l) => l.startsWith('-c '));
    assert.strictEqual(ion.length, 4);
    assert.ok(ion.every((l) => l.startsWith('-c 3 ')), ion.join('|'));
    const nices = fs.readFileSync(path.join(cap, 'nices'), 'utf8').trim().split('\n');
    assert.deepStrictEqual(nices, ['19', '19', '19', '19']);
    const uv = fs.readFileSync(path.join(cap, 'uv'), 'utf8').trim().split('\n');
    assert.deepStrictEqual(uv, ['1', '1', '1', '1']);
    if (fs.existsSync('/usr/bin/ionice')) {
      const lines = fs.readFileSync(path.join(cap, 'ionice'), 'utf8').trim().split('\n');
      assert.ok(lines.length >= 4 && lines.every((l) => /idle/.test(l)), lines.join('|'));
    }
    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AUTOPILOT_TEST_JOBS and AUTOPILOT_SUITE_NICE override the cap', () => {
  const files = {};
  for (const n of ['a', 'b', 'c', 'd']) files[`hooks/tests/${n}.test.sh`] = SLEEPER;
  const dir = makeRepo(files);
  try {
    const { r, cap, home, niceLog } = runSuites(dir, { AUTOPILOT_TEST_JOBS: '4', AUTOPILOT_SUITE_NICE: '7' });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(cap, 'max'), 'utf8').trim(), '4');
    const launched = fs.readFileSync(niceLog, 'utf8').trim().split('\n');
    assert.strictEqual(launched.length, 4);
    assert.ok(launched.every((l) => l.startsWith('-n 7 ')), launched.join('|'));
    fs.rmSync(home, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('node --test concurrency defaults to 1', () => {
  const body = `
const fs = require('fs');
const test = require('node:test');
test('argv', () => {
  fs.writeFileSync(process.env.CPU_CAP_ARGV, process.execArgv.join(' ') + '\\n', { flag: 'a' });
});
`;
  const dir = makeRepo({ 'hooks/cpu-cap-child.test.js': body });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpu-cap-home-'));
  const argvFile = path.join(home, 'argv');
  try {
    const env = { ...process.env, HOME: home, CPU_CAP_ARGV: argvFile };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    delete env.AUTOPILOT_SUITE_TEST_CONCURRENCY;
    delete env.UV_THREADPOOL_SIZE;
    const r = spawnSync('node', [SEL, '--root', dir, '--run', '--serial', '--files', 'hooks/cpu-cap-child.test.js'], { encoding: 'utf8', env });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const got = fs.readFileSync(argvFile, 'utf8');
    assert.match(got, /--test-concurrency=1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
