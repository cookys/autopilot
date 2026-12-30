#!/usr/bin/env node
'use strict';
// node --test scripts/big-tmp.test.js
// fleet 01M97NTZ8X: the build host's root partition filled to 100% with test and dispatch scratch in /tmp.
// Covers lib/big-tmp.js (where big scratch goes, which roots it refuses) and its wiring: the --fast and attribute
// worktrees of affected-suites, post-merge-suite's worktrees, and dispatch-hetero's grok strace log, which
// cleanup() must remove on exit. Negative control: a cleanup() without the removal line leaves the log behind.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bigTmpRoot } = require('./lib/big-tmp.js');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'big-tmp-test-'));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true }));
const USER = os.userInfo().username;
const ABSENT = path.join(SCRATCH, 'absent');

test('AUTOPILOT_BIG_TMP wins and is created 0700', () => {
  const d = path.join(SCRATCH, 'explicit');
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP: d }), d);
  assert.equal(fs.statSync(d).mode & 0o777, 0o700);
});

test('AUTOPILOT_BIG_TMP with missing parents is created, not skipped', () => {
  const d = path.join(SCRATCH, 'nested', 'a', 'b');
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP: d, AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT }), d);
  assert.equal(fs.statSync(d).mode & 0o777, 0o700);
});

test('relative TMPDIR with no fast dir: the os.tmpdir() fallback is returned absolute', () => {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = 'rel-tmpdir';
  try {
    const got = bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT });
    assert.ok(path.isAbsolute(got), got);
    assert.equal(got, `${process.cwd()}${path.sep}rel-tmpdir`);
    const dotted = path.join(SCRATCH, 'link') + '/../scratch';
    process.env.TMPDIR = dotted;
    assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT }), dotted, 'absolute TMPDIR kept verbatim');
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
});

test('post-merge-suite makes a relative TMPDIR fallback absolute', () => {
  const src = fs.readFileSync(path.join(__dirname, 'post-merge-suite.sh'), 'utf8');
  assert.match(src, /case "\$big_tmp" in \/\*\) ;; \*\) big_tmp="\$PWD\/\$big_tmp" ;; esac/);
});

test('a relative AUTOPILOT_BIG_TMP is returned absolute', () => {
  const rel = path.relative(process.cwd(), path.join(SCRATCH, 'rel'));
  const got = bigTmpRoot({ AUTOPILOT_BIG_TMP: rel });
  assert.ok(path.isAbsolute(got), got);
  assert.equal(got, path.join(SCRATCH, 'rel'));
});

test('per-account dir on the fast disk when it exists and is private to us', () => {
  const base = path.join(SCRATCH, 'fast');
  fs.mkdirSync(path.join(base, USER), { recursive: true, mode: 0o700 });
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: base }), path.join(base, USER, 'autopilot-tmp'));
});

test('no fast disk for this account: falls back to os.tmpdir()', () => {
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT }), os.tmpdir());
});

test('runCleanup hands the child only PATH, the accounts dir and the log path', () => {
  const src = fs.readFileSync(__filename, 'utf8');
  assert.match(src, /env: \{ PATH: process\.env\.PATH, AUTOPILOT_ACCOUNTS_DIR: process\.env\.AUTOPILOT_ACCOUNTS_DIR \|\| path\.join\(SCRATCH, "accounts"\), BIG_TMP_TEST_LOG: logFile \} \}\);/);
});

test('an owned 0600 directory (writable, not searchable) is refused', () => {
  const d = path.join(SCRATCH, 'noexec');
  fs.mkdirSync(d, { mode: 0o700 });
  fs.chmodSync(d, 0o600);
  try {
    assert.notEqual(bigTmpRoot({ AUTOPILOT_BIG_TMP: d, AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT }), d);
  } finally { fs.chmodSync(d, 0o700); }
});

test('a symlinked root, a group-writable root or a group-writable account dir is refused', () => {
  const real = path.join(SCRATCH, 'real-target');
  fs.mkdirSync(real, { mode: 0o700 });
  const base = path.join(SCRATCH, 'fast-link');
  fs.mkdirSync(path.join(base, USER), { recursive: true, mode: 0o700 });
  fs.symlinkSync(real, path.join(base, USER, 'autopilot-tmp'));
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: base }), os.tmpdir());
  const gw = path.join(SCRATCH, 'gw');
  fs.mkdirSync(gw);
  fs.chmodSync(gw, 0o770);
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP: gw, AUTOPILOT_BIG_TMP_FAST_BASE: ABSENT }), os.tmpdir());
  const gwBase = path.join(SCRATCH, 'fast-gw');
  fs.mkdirSync(path.join(gwBase, USER), { recursive: true });
  fs.chmodSync(path.join(gwBase, USER), 0o770);
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: gwBase }), os.tmpdir());
});

test('wiring: worktrees of affected-suites and post-merge-suite go to the big-scratch root', () => {
  const as = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'asw-'\)\)/);
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'affected-suites-base-'\)\)/);
  assert.doesNotMatch(as, /path\.join\(env\.TMPDIR, 'wt'\)/);
  const pm = fs.readFileSync(path.join(__dirname, 'post-merge-suite.sh'), 'utf8');
  assert.match(pm, /big_tmp=\$\(node "\$SCRIPT_DIR\/lib\/big-tmp\.js" 2>\/dev\/null\)/);
  assert.match(pm, /mktemp -d "\$big_tmp\/post-merge-suite\.XXXXXX"/);
});

// Run dispatch-hetero's own cleanup() (extracted verbatim) with the grok strace log set. The path goes in
// through the environment, never into the bash source.
function extractFn(src, name) {
  const m = src.match(new RegExp(`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?\\n\\}\\n`, 'm'));
  assert.ok(m, `${name}() not found in dispatch-hetero.sh`);
  return m[0];
}

function runCleanup(src, logFile) {
  const m = src.match(/^cleanup\(\) \{\n[\s\S]*?\n\}\n/m);
  assert.ok(m, 'cleanup() not found in dispatch-hetero.sh');
  // cleanup() calls grok_boundary_drop, which calls grok_boundary_compact_stop. Both have to
  // be in the extracted script or declare -F skips the delete.
  const fns = `${extractFn(src, 'grok_boundary_compact_stop')}${extractFn(src, 'grok_boundary_drop')}`;
  const script = `${fns}\n${m[0]}\nrelease_local_lease() { :; }\nreap_cnative_config_dir() { :; }\nreap_sandbox_config_dir() { :; }\nLOCAL_LEASE_GRANTED=0\nGROK_BOUNDARY_LOG="$BIG_TMP_TEST_LOG"\ncleanup\n`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH, AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || path.join(SCRATCH, "accounts"), BIG_TMP_TEST_LOG: logFile } }); // nothing else: cleanup() rm -rf's caller paths
}

test('dispatch-hetero cleanup() removes the grok strace log; negative control without the line keeps it', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
  const log = path.join(SCRATCH, 'dispatch-hetero-grok-boundary-a');
  fs.writeFileSync(log, 'strace\n');
  fs.writeFileSync(`${log}.part`, 'part\n');
  fs.writeFileSync(`${log}.pos`, '{}');
  fs.writeFileSync(`${log}.pos.tmp`, '{}');
  const r = runCleanup(src, log);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(log), 'grok strace log left behind');
  assert.ok(!fs.existsSync(`${log}.part`) && !fs.existsSync(`${log}.pos`) && !fs.existsSync(`${log}.pos.tmp`), 'sidecars left behind');

  // The cleanup() call, not the same line in the re-exec helper.
  const needle = '  [ -n "${CCSHIM_ENVELOPE:-}" ] && rm -f "$CCSHIM_ENVELOPE"\n  declare -F grok_boundary_drop >/dev/null 2>&1 && grok_boundary_drop\n';
  assert.equal(src.split(needle).length, 2, 'cleanup removal line not unique');
  const mutant = src.replace(needle, '  [ -n "${CCSHIM_ENVELOPE:-}" ] && rm -f "$CCSHIM_ENVELOPE"\n');
  const log2 = path.join(SCRATCH, 'dispatch-hetero-grok-boundary-b');
  fs.writeFileSync(log2, 'strace\n');
  runCleanup(mutant, log2);
  assert.ok(fs.existsSync(log2), 'negative control: without the line the log must survive');
});

test('grok_boundary_arm keeps the files of every earlier round, however old', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
  const root = path.join(SCRATCH, 'arm-root');
  fs.mkdirSync(root, { mode: 0o700 });
  const old = path.join(root, 'dispatch-hetero-grok-boundary-old');
  fs.writeFileSync(old, 'old\n');
  fs.writeFileSync(`${old}.part`, 'p');
  const past = Date.now() / 1000 - 2 * 24 * 3600;
  fs.utimesSync(old, past, past);
  fs.utimesSync(`${old}.part`, past, past);
  const script = `${extractFn(src, 'grok_boundary_arm')}\nexport IS_GROK=1 SELF_DIR AUTOPILOT_BIG_TMP\ngrok_boundary_arm\n`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      SELF_DIR: __dirname,
      AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'accounts'),
      AUTOPILOT_BIG_TMP: root,
      IS_GROK: '1',
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(old), 'an earlier boundary log was deleted');
  assert.ok(fs.existsSync(`${old}.part`), 'an earlier sidecar was deleted');
  assert.equal(fs.readdirSync(root).length, 3, 'arm did not create its own log');
});

test('dispatch-hetero puts the grok strace log on the big-scratch root', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
  assert.match(src, /_gb_root="\$\(node "\$SELF_DIR\/lib\/big-tmp\.js" 2>\/dev\/null\)"/);
  assert.doesNotMatch(src, /mktemp -t dispatch-hetero-grok-boundary-/);
});
