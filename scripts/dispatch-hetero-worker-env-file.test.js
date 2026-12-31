'use strict';
// node --test scripts/dispatch-hetero-worker-env-file.test.js
// Worker env must travel via a 0600 file, never argv (Fleet-Task
// 01MB28SD3B1DRYQYZH89R1HNEC). Fake tokens only; scan results are counts only.
require('./lib/test-tmp').isolateTmp('dhwef-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPTS = __dirname;
const FILES = [path.join(SCRIPTS, 'dispatch-hetero.sh'),
  path.join(SCRIPTS, '..', 'platforms', 'codex', 'plugin', 'scripts', 'dispatch-hetero.sh')];
const FAKE = 'FAKE_TOKEN_9f3c7d1e_NEVER_REAL';
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function extractHelpers(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex(l => l.includes('# Worker env via a 0600 file'));
  const end = lines.findIndex((l, i) => i > start && l.startsWith('run_worker()'));
  assert.ok(start >= 0 && end > start, 'helpers block found');
  return lines.slice(start, end).join('\n');
}
function harness(file, body) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wef-')));
  dirs.push(dir);
  const h = path.join(dir, 'harness.sh');
  fs.writeFileSync(h, extractHelpers(file) + '\n' + body + '\n', { mode: 0o600 });
  return { dir, h };
}
function run(h, env = {}) {
  return cp.spawnSync("bash", [h], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: process.env.TMPDIR || os.tmpdir(), ...env } });
}

test('both copies: no env -i VAR=value argv launch, loader present', () => {
  for (const f of FILES) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes('env -i ${WORKER_ENV_ARGS'), f);
    assert.strictEqual(t.split("rm -f -- \"$1\"; shift; exec").length - 1, 8, f);
  }
});

test('loader: env values (incl. spaces/$/newline) reach worker, file 0600 then deleted', () => {
  const { dir, h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" 'GREETING=hello world $x' 'NL=line1
line2' "PATH=$PATH")
_worker_env_file_write || exit 10
mode=$(stat -c %a "$WORKER_ENV_FILE"); [ "$mode" = "600" ] || { echo "mode=$mode" >&2; exit 11; }
cp "$WORKER_ENV_FILE" "$(dirname "$0")/kept.env" 2>/dev/null || true
env -i bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "$WORKER_ENV_FILE" bash -c 'printf "%s|%s|%s" "$FAKE_TOKEN" "$GREETING" "$NL"' _
if [ -e "$WORKER_ENV_FILE" ]; then echo "file still present after loader" >&2; exit 12; fi`);
  const r = run(h);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, `${FAKE}|hello world $x|line1\nline2`);
});

test('argv scan during live worker: fake token in 0 /proc cmdlines; file already gone', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
env -i bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "$WORKER_ENV_FILE" bash -c 'sleep 5' &
wpid=$!
# wait until worker is running (file deleted by loader), then scan
for _ in 1 2 3 4 5 6 7 8 9 10; do [ ! -e "$WORKER_ENV_FILE" ] && break; sleep 0.2; done
[ ! -e "$WORKER_ENV_FILE" ] || { echo "file present during worker" >&2; exit 13; }
scan=$(ps -eo args) || { echo "ps failed" >&2; exit 14; }
hits=$(printf '%s\\n' "$scan" | grep -c "\${FAKE%_REAL}_REA[L]" || true)
printf 'HITS=%s\\n' "$hits"
kill "$wpid" 2>/dev/null; wait "$wpid" 2>/dev/null || true`);
  const r = run(h);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^HITS=0$/m);
});

test('failure path: worker exit 3 still leaves no env file', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
env -i bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "$WORKER_ENV_FILE" bash -c 'exit 3'
rc=$?; _worker_env_file_disarm_traps; _worker_env_file_cleanup
[ "$rc" = "3" ] && [ ! -e "$WORKER_ENV_FILE" ]`);
  assert.strictEqual(run(h).status, 0);
});

test('kill -9 of parent during worker: env file already deleted by loader child', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_start_deleter
printf '%s\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
env -i bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "$WORKER_ENV_FILE" bash -c 'printf "%s" "$$" > "$1"; sleep 30' _ "$(dirname "$0")/worker.pid" &
wait`);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const dir = path.dirname(h);
  const fp = path.join(dir, 'filepath'), wp = path.join(dir, 'worker.pid');
  const deadline = Date.now() + 5000;
  while ((!fs.existsSync(fp) || !fs.existsSync(wp)) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(fp) && fs.existsSync(wp), 'parent and worker recorded pids');
  const envFile = fs.readFileSync(fp, 'utf8').trim();
  const workerPid = parseInt(fs.readFileSync(wp, 'utf8').trim(), 10);
  child.kill('SIGKILL'); // SIGKILL: no traps can run in the parent
  cp.spawnSync('sleep', ['0.6']);
  assert.strictEqual(fs.existsSync(envFile), false, 'env file must be gone after kill -9');
  process.kill(workerPid, 'SIGKILL'); // only the exact worker pid
});

test('digit-bearing env names (GIT_CONFIG_KEY_0, TOKEN2) reach the worker', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("GIT_CONFIG_KEY_0=user.name" "TOKEN2=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
env -i bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "$WORKER_ENV_FILE" bash -c 'printf "%s|%s" "$GIT_CONFIG_KEY_0" "$TOKEN2"' _`);
  const r = run(h);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, `user.name|${FAKE}`);
});

test('armed TERM chains pre-existing handler and deletes env file', () => {
  const { h } = harness(FILES[0], `
trap 'printf trapped > "$(dirname "$0")/trapped"; exit 143' TERM
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
printf '%s\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
kill -TERM $$`);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const dir = path.dirname(h);
  const fp = path.join(dir, 'filepath'), tp = path.join(dir, 'trapped');
  const deadline = Date.now() + 5000;
  while ((!fs.existsSync(fp) || !fs.existsSync(tp)) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(tp), 'pre-existing TERM handler must run');
  const envFile = fs.readFileSync(fp, 'utf8').trim();
  assert.strictEqual(fs.existsSync(envFile), false);
  child.unref();
});

test('trap backstop: TERM before loader deletes file', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
kill -TERM $$`);
  const child = cp.spawn("bash", [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const fp = path.join(path.dirname(h), 'filepath');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fp) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(fp));
  const envFile = fs.readFileSync(fp, 'utf8').trim();
  child.unref();
  const deadline2 = Date.now() + 5000;
  while (fs.existsSync(envFile) && Date.now() < deadline2) cp.spawnSync('sleep', ['0.1']);
  assert.strictEqual(fs.existsSync(envFile), false, 'trap must delete env file on TERM');
});

test('armed TERM with no prior handler terminates (143) and deletes env file', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
kill -TERM $$`);
  const r = cp.spawnSync('bash', [h], { stdio: 'ignore', timeout: 10000, env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  assert.strictEqual(r.status, 143, 'default TERM disposition must terminate');
  const fp = path.join(path.dirname(h), 'filepath');
  assert.ok(fs.existsSync(fp));
  assert.strictEqual(fs.existsSync(fs.readFileSync(fp, 'utf8').trim()), false, 'env file must be deleted');
});

test('armed TERM chains handler containing embedded quotes', () => {
  const { h } = harness(FILES[0], `
trap 'printf %s aborted > "$WEF_TEST_TP"; exit 143' TERM
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
kill -TERM $$`);
  const tp = path.join(os.tmpdir(), 'wef-trapped-' + process.pid);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir(), WEF_TEST_TP: tp } });
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(tp) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(tp), 'quoted handler must run');
  assert.strictEqual(fs.readFileSync(tp, 'utf8'), 'aborted');
  child.unref();
});

test('deleter does not delete env file while parent is alive', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
_worker_env_file_start_deleter
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
sleep 4
printf done > "$(dirname "$0")/survived"`);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const dir = path.dirname(h), fp = path.join(dir, 'filepath');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fp) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(fp));
  const envFile = fs.readFileSync(fp, 'utf8').trim();
  // Wait past the deleter poll window while parent is still alive.
  cp.spawnSync('sleep', ['2.0']);
  assert.ok(fs.existsSync(envFile), 'deleter must not delete while parent alive');
  const d2 = Date.now() + 5000;
  while (!fs.existsSync(path.join(dir, 'survived')) && Date.now() < d2) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(path.join(dir, 'survived')));
  const d3 = Date.now() + 5000;
  while (fs.existsSync(envFile) && Date.now() < d3) cp.spawnSync('sleep', ['0.1']);
  assert.strictEqual(fs.existsSync(envFile), false, 'cleanup deletes at exit');
  child.unref();
});

test('SIGKILL before loader: deleter deletes env file after parent death', () => {
  const { h } = harness(FILES[0], `
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
_worker_env_file_start_deleter
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
exec sleep 30`);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const fp = path.join(path.dirname(h), 'filepath');
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(fp) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(fp));
  const envFile = fs.readFileSync(fp, 'utf8').trim();
  assert.ok(fs.existsSync(envFile));
  process.kill(child.pid, 'SIGKILL');
  const d2 = Date.now() + 5000;
  while (fs.existsSync(envFile) && Date.now() < d2) cp.spawnSync('sleep', ['0.1']);
  assert.strictEqual(fs.existsSync(envFile), false, 'deleter must delete after SIGKILL');
});


test('ignored TERM stays ignored after arming', () => {
  const { h } = harness(FILES[0], `
trap '' TERM
WORKER_ENV_ARGS=("FAKE_TOKEN=${FAKE}" "PATH=$PATH")
_worker_env_file_write || exit 10
_worker_env_file_arm_traps
printf '%s\\n' "$WORKER_ENV_FILE" > "$(dirname "$0")/filepath"
kill -TERM $$
printf alive > "$(dirname "$0")/alive"`);
  const child = cp.spawn('bash', [h], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || os.tmpdir(), TMPDIR: os.tmpdir() } });
  const dir = path.dirname(h);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(path.join(dir, 'alive')) && Date.now() < deadline) cp.spawnSync('sleep', ['0.1']);
  assert.ok(fs.existsSync(path.join(dir, 'alive')), 'SIGTERM must stay ignored');
  child.unref();
});
