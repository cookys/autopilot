#!/usr/bin/env node
'use strict';
// node --test scripts/big-tmp.test.js
// fleet 01M97NTZ8X: the build host's root partition filled to 100% with test and dispatch scratch in /tmp.
// Covers lib/big-tmp.js (where big scratch goes, stale pruning) and its wiring: the --fast and attribute
// worktrees of affected-suites, post-merge-suite's worktrees, and dispatch-hetero's grok strace log, which
// cleanup() must remove on exit. Negative controls: a cleanup() without the removal line leaves the log behind;
// a pruneStale with a zero age would remove a fresh entry (shown by the fresh-entry assertion).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bigTmpRoot, pruneStale } = require('./lib/big-tmp.js');

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'big-tmp-test-'));
process.on('exit', () => fs.rmSync(SCRATCH, { recursive: true, force: true }));
const USER = os.userInfo().username;

test('AUTOPILOT_BIG_TMP wins and is created 0700', () => {
  const d = path.join(SCRATCH, 'explicit', 'x');
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP: d }), d);
  assert.equal(fs.statSync(d).mode & 0o777, 0o700);
});

test('per-account dir on the fast disk when it exists and is ours', () => {
  const base = path.join(SCRATCH, 'fast');
  fs.mkdirSync(path.join(base, USER), { recursive: true });
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: base }), path.join(base, USER, 'autopilot-tmp'));
});

test('no fast disk for this account: falls back to os.tmpdir()', () => {
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: path.join(SCRATCH, 'absent') }), os.tmpdir());
});

test('pruneStale removes only old entries with a listed prefix', () => {
  const root = path.join(SCRATCH, 'prune');
  fs.mkdirSync(root);
  const mk = (n, ageH) => {
    const p = path.join(root, n);
    fs.mkdirSync(path.join(p, 'wt'), { recursive: true });
    const t = (Date.now() - ageH * 3600e3) / 1000;
    fs.utimesSync(p, t, t);
    return p;
  };
  const oldAsw = mk('asw-old', 30);
  const freshAsw = mk('asw-fresh', 1);
  const oldOther = mk('other-old', 30);
  const removed = pruneStale(root, ['asw-'], 24 * 3600e3);
  assert.deepEqual(removed, [oldAsw]);
  assert.ok(!fs.existsSync(oldAsw));
  assert.ok(fs.existsSync(freshAsw), 'a running entry (fresh) must survive');
  assert.ok(fs.existsSync(oldOther), 'another prefix must survive');
});

test('wiring: worktrees of affected-suites and post-merge-suite go to the big-scratch root', () => {
  const as = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'asw-'\)\)/);
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'affected-suites-base-'\)\)/);
  assert.doesNotMatch(as, /path\.join\(env\.TMPDIR, 'wt'\)/);
  const pm = fs.readFileSync(path.join(__dirname, 'post-merge-suite.sh'), 'utf8');
  assert.match(pm, /lib\/big-tmp\.js" --prune post-merge-suite\./);
  assert.match(pm, /mktemp -d "\$big_tmp\/post-merge-suite\.XXXXXX"/);
});

// Run dispatch-hetero's own cleanup() (extracted verbatim) with the grok strace log set.
function runCleanup(src, logFile) {
  const m = src.match(/^cleanup\(\) \{\n[\s\S]*?\n\}\n/m);
  assert.ok(m, 'cleanup() not found in dispatch-hetero.sh');
  const script = `${m[0]}\nrelease_local_lease() { :; }\nreap_cnative_config_dir() { :; }\nreap_sandbox_config_dir() { :; }\nLOCAL_LEASE_GRANTED=0\nGROK_BOUNDARY_LOG=${JSON.stringify(logFile)}\ncleanup\n`;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
}

test('dispatch-hetero cleanup() removes the grok strace log; negative control without the line keeps it', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
  const log = path.join(SCRATCH, 'dispatch-hetero-grok-boundary-a');
  fs.writeFileSync(log, 'strace\n');
  const r = runCleanup(src, log);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(log), 'grok strace log left behind');

  const mutant = src.replace(/^ {2}\[ -n "\$\{GROK_BOUNDARY_LOG:-\}" \] && rm -f -- "\$GROK_BOUNDARY_LOG"\n/m, '');
  assert.notEqual(mutant, src, 'removal line not found');
  const log2 = path.join(SCRATCH, 'dispatch-hetero-grok-boundary-b');
  fs.writeFileSync(log2, 'strace\n');
  runCleanup(mutant, log2);
  assert.ok(fs.existsSync(log2), 'negative control: without the line the log must survive');
});

test('dispatch-hetero puts the grok strace log on the big-scratch root', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-hetero.sh'), 'utf8');
  assert.match(src, /lib\/big-tmp\.js" --prune dispatch-hetero-grok-boundary-/);
  assert.doesNotMatch(src, /mktemp -t dispatch-hetero-grok-boundary-/);
});
