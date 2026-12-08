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

const { claim, MARKER } = require('./lib/big-tmp.js');
const ageDir = (p, h) => { const t = (Date.now() - h * 3600e3) / 1000; fs.utimesSync(p, t, t); };
// A pid that is certainly gone: a child that already exited.
const deadPid = () => { const r = spawnSync('bash', ['-c', 'echo $$'], { encoding: 'utf8' }); return Number(r.stdout.trim()); };

test('pruneStale removes only old, marker-owned entries whose owner is gone', () => {
  const root = path.join(SCRATCH, 'prune');
  fs.mkdirSync(root, { mode: 0o700 });
  const mk = (n, ageH, owner) => {
    const p = path.join(root, n);
    fs.mkdirSync(path.join(p, 'wt'), { recursive: true });
    if (owner === 'dead') fs.writeFileSync(path.join(p, MARKER), `${deadPid()} 1\n`);
    if (owner === 'live') claim(p, process.pid);
    ageDir(p, ageH);
    return p;
  };
  const dead = mk('asw-aaaaaa', 30, 'dead');
  const live = mk('asw-bbbbbb', 30, 'live');
  const noMarker = mk('asw-cccccc', 30, null);
  const fresh = mk('asw-dddddd', 1, 'dead');
  const badShape = mk('asw-notes', 30, 'dead');
  const other = mk('other-eeeeee', 30, 'dead');
  const file = path.join(root, 'asw-ffffff');
  fs.writeFileSync(file, 'x');
  ageDir(file, 30);
  const removed = pruneStale(root, ['asw-'], 24 * 3600e3);
  assert.deepEqual(removed, [dead]);
  for (const p of [live, noMarker, fresh, badShape, other, file]) assert.ok(fs.existsSync(p), `${path.basename(p)} must survive`);
});

test('a reused pid (same pid, other start time) counts as gone', () => {
  const root = path.join(SCRATCH, 'reuse');
  fs.mkdirSync(root, { mode: 0o700 });
  const p = path.join(root, 'asw-gggggg');
  fs.mkdirSync(p);
  fs.writeFileSync(path.join(p, MARKER), `${process.pid} 1\n`); // our pid, a start time it never had
  ageDir(p, 30);
  assert.deepEqual(pruneStale(root, ['asw-'], 24 * 3600e3), [p]);
});

test('a symlinked or group-writable root is refused (falls through, prunes nothing)', () => {
  const real = path.join(SCRATCH, 'real-target');
  fs.mkdirSync(real, { mode: 0o700 });
  const victim = path.join(real, 'asw-hhhhhh');
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, MARKER), `${deadPid()} 1\n`);
  ageDir(victim, 30);
  const base = path.join(SCRATCH, 'fast-link');
  fs.mkdirSync(path.join(base, USER), { recursive: true });
  fs.symlinkSync(real, path.join(base, USER, 'autopilot-tmp'));
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP_FAST_BASE: base }), os.tmpdir());
  assert.deepEqual(pruneStale(path.join(base, USER, 'autopilot-tmp'), ['asw-'], 24 * 3600e3), []);
  assert.ok(fs.existsSync(victim));
  const gw = path.join(SCRATCH, 'gw');
  fs.mkdirSync(gw);
  fs.chmodSync(gw, 0o770);
  assert.equal(bigTmpRoot({ AUTOPILOT_BIG_TMP: gw, AUTOPILOT_BIG_TMP_FAST_BASE: path.join(SCRATCH, 'absent') }), os.tmpdir());
});

test('codex run-dir prune: never the TMPDIR itself, only exact names, never one written recently', () => {
  const lib = path.join(__dirname, 'lib', 'dispatch-author-codex-transport.sh');
  const src = fs.readFileSync(lib, 'utf8');
  const fn = src.match(/^codex_transport_create_artifacts\(\) \{\n[\s\S]*?\n\}\n/m);
  assert.ok(fn);
  const run = (tmpdir) => spawnSync('bash', ['-c', `${fn[0]}\ncodex_transport_create_artifacts >/dev/null 2>&1; echo "$CODEX_RUN_DIR"`], { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir } });
  // TMPDIR itself named like a run dir and old: must survive with its contents.
  const td = path.join(SCRATCH, 'dispatch-author-codex-ZZZZZZ');
  fs.mkdirSync(td, { mode: 0o700 });
  const keep = path.join(td, 'unrelated');
  fs.writeFileSync(keep, 'x');
  const oldRun = path.join(td, 'dispatch-author-codex-AAAAAA');
  fs.mkdirSync(oldRun);
  const t = (Date.now() - 4 * 86400e3) / 1000;
  fs.writeFileSync(path.join(oldRun, 'stdout'), 'x'); fs.utimesSync(path.join(oldRun, 'stdout'), t, t); fs.utimesSync(oldRun, t, t);
  const liveRun = path.join(td, 'dispatch-author-codex-BBBBBB');
  fs.mkdirSync(liveRun);
  fs.writeFileSync(path.join(liveRun, 'stdout'), 'still writing'); fs.utimesSync(liveRun, t, t);
  const odd = path.join(td, 'dispatch-author-codex-notes');
  fs.mkdirSync(odd); fs.utimesSync(odd, t, t);
  fs.utimesSync(td, t, t);
  const r = run(td);
  assert.ok(fs.existsSync(keep), 'TMPDIR itself was removed');
  assert.ok(!fs.existsSync(oldRun), 'old run dir kept');
  assert.ok(fs.existsSync(liveRun), 'run dir with a recent write removed');
  assert.ok(fs.existsSync(odd), 'dir with a non-mktemp name removed');
  assert.ok(r.stdout.trim().startsWith(path.join(td, 'dispatch-author-codex-')), r.stdout + r.stderr);
});

test('wiring: worktrees of affected-suites and post-merge-suite go to the big-scratch root', () => {
  const as = fs.readFileSync(path.join(__dirname, 'affected-suites.js'), 'utf8');
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'asw-'\)\)/);
  assert.match(as, /mkdtempSync\(path\.join\(bigScratchRoot\(\), 'affected-suites-base-'\)\)/);
  assert.doesNotMatch(as, /path\.join\(env\.TMPDIR, 'wt'\)/);
  const pm = fs.readFileSync(path.join(__dirname, 'post-merge-suite.sh'), 'utf8');
  assert.match(pm, /lib\/big-tmp\.js" --prune post-merge-suite\./);
  assert.match(pm, /mktemp -d "\$big_tmp\/post-merge-suite\.XXXXXX"/);
  assert.match(pm, /big-tmp\.js" --claim "\$tmp" --pid "\$\$"/);
  assert.match(as, /claim\(aswDir\)/);
  assert.match(as, /claim\(tmp\);/);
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
  assert.match(src, /_gb_root="\$\(node "\$SELF_DIR\/lib\/big-tmp\.js" 2>\/dev\/null\)"/);
  assert.doesNotMatch(src, /mktemp -t dispatch-hetero-grok-boundary-/);
});
