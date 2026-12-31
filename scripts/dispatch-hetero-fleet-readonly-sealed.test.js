'use strict';
// Local endpoint + --fleet-readonly runs the SEALED exam sandbox with a host
// fleet-readonly broker (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K): only the
// broker socket dir + bin/fleet shim enter the seal; the real fleet binary,
// HOME, hub config never bind. Remote / --sandbox-root host behaviour is
// unchanged, and a broker that cannot start fails loudly (no old-mask fallback).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const SCRIPTS = path.resolve(__dirname);
const HETERO = path.join(SCRIPTS, 'dispatch-hetero.sh');
const SOURCE = fs.readFileSync(HETERO, 'utf8');
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', prefix)));
  dirs.push(dir);
  return dir;
}
function extract(name) {
  const start = SOURCE.indexOf(`${name}() {`);
  assert.ok(start >= 0, `${name} found`);
  const end = SOURCE.indexOf('\n}\n', start);
  assert.ok(end > start, `${name} body found`);
  return SOURCE.slice(start, end + 2);
}
function runBash(script, env) {
  return cp.spawnSync('bash', ['-c', script], {
    encoding: 'utf8', timeout: 60000,
    env: { PATH: process.env.PATH, HOME: env.HOME || '/tmp', TMPDIR: '/tmp', AUTOPILOT_ACCOUNTS_DIR: '/nonexistent-accounts', ...env },
  });
}
const LOCAL_FN = `
local_sandbox_endpoint_listed() { case "$1" in local-ep) return 0;; *) return 1;; esac; }
die_precondition() { echo "DIE: $*" >&2; exit 42; }
${extract('_local_sealed_root_default')}
`;

test('local endpoint + --fleet-readonly forces sealed bwrap/exam instead of die_precondition', () => {
  const r = runBash(`${LOCAL_FN}
IS_CCSHIM=1 ENDPOINT=local-ep FLEET_READONLY=1 SANDBOX=off SANDBOX_ROOT=host SANDBOX_SUPPLIED=0 SANDBOX_ROOT_SUPPLIED=0
_local_sealed_root_default
printf 'SANDBOX=%s SANDBOX_ROOT=%s\\n' "$SANDBOX" "$SANDBOX_ROOT"`, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /SANDBOX=bwrap SANDBOX_ROOT=exam/);
});

test('local endpoint + --sandbox-root host still refused; remote fleet-readonly unchanged', () => {
  const host = runBash(`${LOCAL_FN}
IS_CCSHIM=1 ENDPOINT=local-ep FLEET_READONLY=1 SANDBOX=bwrap SANDBOX_ROOT=host SANDBOX_SUPPLIED=1 SANDBOX_ROOT_SUPPLIED=1
_local_sealed_root_default`, {});
  assert.equal(host.status, 42);
  assert.match(host.stderr, /DIE:.*本機端點.*密封/);
  // Remote + --sandbox bwrap + --fleet-readonly: stays on the old mask seat.
  const remote = runBash(`${LOCAL_FN}
IS_CCSHIM=1 ENDPOINT=remote-ep FLEET_READONLY=1 SANDBOX=bwrap SANDBOX_ROOT=host SANDBOX_SUPPLIED=1 SANDBOX_ROOT_SUPPLIED=0
_local_sealed_root_default
printf 'SANDBOX=%s SANDBOX_ROOT=%s\\n' "$SANDBOX" "$SANDBOX_ROOT"`, {});
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stdout, /SANDBOX=bwrap SANDBOX_ROOT=host/);
  // Remote + --sandbox bwrap without fleet-readonly still seals.
  const sealed = runBash(`${LOCAL_FN}
IS_CCSHIM=1 ENDPOINT=remote-ep FLEET_READONLY=0 SANDBOX=bwrap SANDBOX_ROOT=host SANDBOX_SUPPLIED=1 SANDBOX_ROOT_SUPPLIED=0
_local_sealed_root_default
printf 'SANDBOX=%s SANDBOX_ROOT=%s\\n' "$SANDBOX" "$SANDBOX_ROOT"`, {});
  assert.match(sealed.stdout, /SANDBOX_ROOT=exam/);
});

function fakeFleet(dir) {
  const p = path.join(dir, 'fleet');
  fs.writeFileSync(p, `#!${process.execPath}\nconsole.log('stub output');\n`, { mode: 0o755 });
  return p;
}

test('fleet_readonly_broker_start starts a working broker and stages the shim', () => {
  const root = mk('frb-ok-'); const fleetBin = fakeFleet(root);
  const r = runBash(`${extract('fleet_readonly_broker_start')}
current_runner_name() { echo cc-shim; }
SELF_DIR=${JSON.stringify(SCRIPTS)} AUTOPILOT_FLEET_BIN=${JSON.stringify(fleetBin)} FLEET_TASK_ARG=01MAEA6AGY0KW7Y5V3JM6HWT3K
fleet_readonly_broker_start ${JSON.stringify(root)} || exit 7
[ -S "$FLEET_BROKER_DIR/s" ] || exit 8
[ -x "$FLEET_BROKER_DIR/bin/fleet" ] || exit 9
[ -n "$FLEET_BROKER_DIR" ] || exit 10
AUTOPILOT_FLEET_READONLY_SOCKET="$FLEET_BROKER_DIR/s" "$FLEET_BROKER_DIR/bin/fleet" tasks --all --json
kill "$FLEET_BROKER_PID" 2>/dev/null; wait "$FLEET_BROKER_PID" 2>/dev/null || true
rm -rf -- "$FLEET_BROKER_DIR"`, {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stub output/);
});

test('broker that exits immediately fails loudly with fleet-readonly/broker in the error', () => {
  const root = mk('frb-bad-'); const fleetBin = fakeFleet(root);
  const badBroker = path.join(root, 'bad-broker.js');
  fs.writeFileSync(badBroker, 'process.exit(1);\n');
  const r = runBash(`${extract('fleet_readonly_broker_start')}
current_runner_name() { echo cc-shim; }
SELF_DIR=${JSON.stringify(SCRIPTS)} AUTOPILOT_FLEET_BIN=${JSON.stringify(fleetBin)} AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 FLEET_READONLY_BROKER_JS=${JSON.stringify(badBroker)}
fleet_readonly_broker_start ${JSON.stringify(root)}; _rc=$?
printf 'ERR=%s\\n' "$OPENCODE_SEAL_PROXY_ERR"
exit $_rc`, {});
  assert.notEqual(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /UNEXPECTED_OK/);
  assert.match(`${r.stdout}\n${r.stderr}`, /fleet-readonly.*broker|broker.*fleet-readonly/i);
  assert.match(r.stdout, /ERR=.*fleet-readonly broker/i);
});

test('broker that binds its socket and then dies is refused, not taken as ready', () => {
  const root = mk('frb-stale-'); const fleetBin = fakeFleet(root);
  const badBroker = path.join(root, 'stale-broker.js');
  // SIGKILL leaves the socket file behind, exactly what a crash does.
  fs.writeFileSync(badBroker, "require('net').createServer().listen(process.argv[2], () => process.kill(process.pid, 'SIGKILL'));\n");
  const r = runBash(`${extract('fleet_readonly_broker_start')}
current_runner_name() { echo cc-shim; }
SELF_DIR=${JSON.stringify(SCRIPTS)} AUTOPILOT_FLEET_BIN=${JSON.stringify(fleetBin)} AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 FLEET_READONLY_BROKER_JS=${JSON.stringify(badBroker)}
fleet_readonly_broker_start ${JSON.stringify(root)}; _rc=$?
[ -S "$FLEET_BROKER_DIR/s" ] && echo SOCKET_LEFT
exit $_rc`, {});
  assert.match(r.stdout, /SOCKET_LEFT/, 'fixture really leaves a stale socket');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /broker did not start/);
});

test('cleanup kills a broker launched but interrupted before its PID was recorded', () => {
  const r = runBash(`${extract('reap_sandbox_config_dir')}
FLEET_BROKER_PID="" FLEET_BROKER_DIR="" SANDBOX_TMP=""
FLEET_BROKER_LAUNCH_PREV="\${!:-}"
sleep 30 & _p=$!
reap_sandbox_config_dir >/dev/null 2>&1
if kill -0 "$_p" 2>/dev/null; then echo ALIVE; kill "$_p"; else echo GONE; fi`, {});
  assert.match(r.stdout, /GONE/, r.stderr);
});

test('sealed ccshim argv binds only broker socket dir + shim env, never fleet binary / HOME / hub', () => {
  const root = mk('frb-seal-'); const home = path.join(root, 'home'); fs.mkdirSync(home);
  const wt = path.join(root, 'wt'); fs.mkdirSync(wt); fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /x\n');
  const fakeClaude = path.join(root, 'claude'); fs.writeFileSync(fakeClaude, '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const fleetBin = fakeFleet(root);
  const argvFile = path.join(root, 'argv');
  const script = `
${extract('fleet_readonly_broker_start')}
${extract('ccshim_exam_seal_setup')}
opencode_seal_step_fail() { OPENCODE_SEAL_PROXY_ERR="$1: \${2:-}"; printf 'seal setup: %s\\n' "$OPENCODE_SEAL_PROXY_ERR" >&2; return 1; }
opencode_seal_mount_ok() { return 0; }
opencode_seal_base_mount_args() { OPENCODE_SEAL_BASE_MOUNTS=(); return 0; }
opencode_seal_ensure_node_mounts() { OPENCODE_SEAL_NODE_MOUNTS=(); return 0; }
opencode_seal_resolve_exec() { case "$1" in claude) echo "$FAKE_CLAUDE";; *) command -v "$1";; esac; }
opencode_seal_git_setup() { mkdir -p "$2"; printf 'gitdir: %s\\n' "$2" > "$3"; return 0; }
opencode_seal_state_under() { return 1; }
sandbox_outbox_setup() { :; }
sandbox_build_out_setup() { :; }
current_runner_name() { echo cc-shim; }
local_sandbox_endpoint_no_token() { return 0; }
SELF_DIR=${JSON.stringify(SCRIPTS)} WT=${JSON.stringify(wt)} HOME=${JSON.stringify(home)}
FAKE_CLAUDE=${JSON.stringify(fakeClaude)} FLEET_READONLY=1 AUTOPILOT_FLEET_BIN=${JSON.stringify(fleetBin)}
CCSHIM_TOKENLESS=1 ENDPOINT=local-ep ANTHROPIC_BASE_URL=http://127.0.0.1:9 FLEET_TASK_ARG=01MAEA6AGY0KW7Y5V3JM6HWT3K
ccshim_exam_seal_setup || { echo "SEAL_FAIL: $OPENCODE_SEAL_PROXY_ERR" >&2; exit 5; }
printf '%s\\0' "\${SANDBOX_ARGV[@]}" > ${JSON.stringify(argvFile)}
echo "BROKER_DIR=$FLEET_BROKER_DIR"
kill "\$FLEET_BROKER_PID" 2>/dev/null; wait "\$FLEET_BROKER_PID" 2>/dev/null || true
kill "\$EXAM_KEY_PROXY_PID" 2>/dev/null; wait "\$EXAM_KEY_PROXY_PID" 2>/dev/null || true
rm -rf -- "\$FLEET_BROKER_DIR" "\$SANDBOX_TMP" "\$EXAM_KEY_PROXY_DIR" "\$EXAM_KEY_PROXY_SOCK_DIR" 2>/dev/null || true
`;
  const r = runBash(script, { HOME: home });
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const argv = fs.readFileSync(argvFile, 'utf8').split('\0').filter(Boolean);
  const brokerDir = /BROKER_DIR=(.+)/.exec(r.stdout)[1].trim();
  const sock = path.join(brokerDir, 's');
  assert.ok(argv.some((v, i) => v === '--ro-bind' && argv[i + 1] === brokerDir), 'broker dir ro-bind present');
  assert.ok(argv.includes('AUTOPILOT_FLEET_READONLY_SOCKET') && argv.includes(sock), 'socket env present');
  const pathVal = argv[argv.indexOf('PATH') + 1] || '';
  assert.ok(pathVal.startsWith(`${brokerDir}/bin:`), `broker bin first on PATH: ${pathVal}`);
  const bindSources = argv.filter((v, i) => ['--bind', '--ro-bind'].includes(argv[i - 1]));
  assert.ok(!bindSources.includes(fleetBin), 'real fleet binary must not be bound');
  assert.ok(!bindSources.includes(home), 'host HOME must not be bound');
  assert.ok(!bindSources.some((s) => s.includes('hub') || s.includes('.autopilot')), `no hub/config bind: ${bindSources}`);
  assert.ok(!bindSources.some((s) => s.includes('courier')), 'no courier socket bind');
});
