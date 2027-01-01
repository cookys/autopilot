#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const cp = require('child_process');
const root = path.resolve(__dirname, '../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ro-test-'));
try {
  const bin = path.join(temp, 'bin'); fs.mkdirSync(bin);
  const calls = path.join(temp, 'calls');
  const fleet = path.join(bin, 'fleet');
  // Real node interpreter, argv recorded by this stub: a literal #!/usr/bin/env node
  // would silently stub nothing on a host without node on PATH.
  fs.writeFileSync(fleet, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2))+'\\n'); console.log('stub output');\n`, { mode: 0o755 });
  let scriptRoot = root;
  if (process.env.FLEET_TEST_MUTANT === '1') {
    scriptRoot = path.join(temp, 'mutant');
    fs.mkdirSync(path.join(scriptRoot, 'scripts/lib'), { recursive: true });
    fs.copyFileSync(path.join(root, 'scripts/lib/fleet-readonly-shim.js'), path.join(scriptRoot, 'scripts/lib/fleet-readonly-shim.js'));
    const broker = fs.readFileSync(path.join(root, 'scripts/lib/fleet-readonly-broker.js'), 'utf8');
    assert(broker.includes('if (!allowed(args))'));
    fs.writeFileSync(path.join(scriptRoot, 'scripts/lib/fleet-readonly-broker.js'), broker.replace('if (!allowed(args))', 'if (false)'));
  }
  const probe = path.join(temp, 'probe.js');
  fs.writeFileSync(probe, `const net = require('net'); const path = require('path'); process.chdir(path.dirname(process.env.AUTOPILOT_FLEET_READONLY_SOCKET)); const c = net.createConnection('s'); let out = ''; c.on('connect', () => c.write(JSON.stringify(process.argv.slice(2)) + '\\n')); c.on('data', b => out += b); c.on('end', () => { const r = JSON.parse(out); if (r.rc !== Number(process.env.EXPECT_RC)) process.exitCode = 1; });`);
  const source = fs.readFileSync(path.join(root, 'scripts/dispatch-hetero.sh'), 'utf8');
  const setup = source.slice(source.indexOf('fleet_readonly_broker_start() {'), source.indexOf('sandbox_teardown() {'));
  assert(setup.includes('SANDBOX_ARGV='));
  const shell = `set -e\n${setup}\ncurrent_runner_name() { echo cc-shim; }\nreap_sandbox_config_dir() { [ -z "\${SANDBOX_TMP:-}" ] || rm -rf "$SANDBOX_TMP"; }\nWT="$TEST_WT"\nSELF_DIR="$TEST_ROOT/scripts"\nHOME="$TEST_HOME"\nFLEET_READONLY="$TEST_ON"\nSANDBOX_ARGV=()\nNONCLAUDE_HOME_DENY_ACTIVE=0\ntrap '[ -z "\${FLEET_BROKER_PID:-}" ] || kill "$FLEET_BROKER_PID" 2>/dev/null || :' EXIT\nsandbox_setup\nprintf '%s\\0' "\${SANDBOX_ARGV[@]}" > "$TEST_ARGV"\nif [ "$TEST_ON" = 1 ]; then\n  EXPECT_RC=0 node "$TEST_PROBE" task show direct\n  EXPECT_RC=2 node "$TEST_PROBE" task accept direct\n  [ "$("$FLEET_BROKER_DIR/bin/fleet" task show abc)" = "stub output" ]\n  for args in 'task done-when abc show' 'tasks --all --json' 'recent'; do "$FLEET_BROKER_DIR/bin/fleet" $args > /dev/null; done\n  for args in 'task accept abc' 'task result abc' 'send x' 'reply x' 'task cancel abc' 'approve x' 'tasks --hub-raw' 'tasks --all=x' 'tasks --assignee bob'; do\n    rc=0; "$FLEET_BROKER_DIR/bin/fleet" $args > /dev/null 2>&1 || rc=$?\n    [ "$rc" = 2 ] || exit 42\n  done\n  kill "$FLEET_BROKER_PID"; wait "$FLEET_BROKER_PID" || :\n  rm -rf "$FLEET_BROKER_DIR"\nfi\nreap_sandbox_config_dir\n`;
  const wt = path.join(temp, 'wt'); const home = path.join(temp, 'home'); fs.mkdirSync(wt); fs.mkdirSync(home);
  const git = (...args) => { const result = cp.spawnSync('git', args, { encoding: 'utf8' }); assert.strictEqual(result.status, 0, result.stderr); return result.stdout.trim(); };
  const repo = path.join(temp, 'repo'); fs.mkdirSync(repo);
  git('init', '-q', repo);
  git('-C', repo, '-c', 'user.name=Test', '-c', 'user.email=' + ['test', 'example.invalid'].join('@'), 'commit', '--allow-empty', '-qm', 'base');
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  git('-C', repo, 'worktree', 'add', '-q', '--detach', wt);
  git('-C', wt, 'merge-base', '--is-ancestor', base, 'HEAD');
  for (const on of [0, 1]) {
    const argvFile = path.join(temp, `argv${on}`);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_WT: wt, TEST_ROOT: scriptRoot, TEST_HOME: home, TEST_ON: String(on), TEST_PROBE: probe, TEST_ARGV: argvFile };
    // The shim receives its socket variable from bwrap in production; run it without a namespace here.
    const testShell = shell.replace('EXPECT_RC=0 node', 'export AUTOPILOT_FLEET_READONLY_SOCKET="$FLEET_BROKER_DIR/s"\n  EXPECT_RC=0 node');
    const result = cp.spawnSync('bash', ['-c', testShell], { env, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
    const argv = fs.readFileSync(argvFile, 'utf8').split('\0');
    assert(argv.some((v, i) => v === '--ro-bind' && argv[i + 1] === '/' && argv[i + 2] === '/'));
    assert(argv.some((v, i) => v === '--ro-bind' && argv[i + 1] === path.join(wt, '.git') && argv[i + 2] === path.join(wt, '.git')));
    const brokerBind = argv.findIndex((v, i) => v === '--bind' && /fleet-readonly-/.test(argv[i + 1] || ''));
    assert.strictEqual(brokerBind >= 0, !!on);
    assert(!argv.some((v, i) => v === '--bind' && /\/run\/user(?:\/|$)/.test(argv[i + 1] || '')));
    assert.strictEqual(argv.includes('AUTOPILOT_FLEET_READONLY_SOCKET'), !!on);
  }
  assert.deepStrictEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse), [['task','show','direct'], ['task','show','abc'], ['task','done-when','abc','show'], ['tasks','--all','--json'], ['recent']]);
  console.log('fleet readonly broker, shim and sandbox argv: PASS');
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
