'use strict';
// grok-boundary-sweep.test.js — the delete/keep obligations of the grok dispatch-start boundary
// record sweep (Fleet-Task 01MAKYB4TMTV3W1E6EQFZS6BN2), plus the cap and the wiring pin.
// Rides the L1 node --test pass (hooks/tests/run.sh globs scripts/lib/*.test.js).
// Every scratch root is built under TMPDIR (the suite runner contains L1 temp files there;
// manual runs export TMPDIR to a worktree-local dir because the seat sandbox may keep /tmp
// read-only). Nothing here touches the real big-tmp root, the real HOME, or any live dispatch:
// the only processes spawned are `sleep` holders the test itself starts and kills.
// Not covered as a non-root account: the own-uid leg (chown needs root) — code review only,
// same note as the library header.
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIB = path.join(__dirname, 'grok-boundary-sweep.js');
// The wiring pin reads the real dispatch script; GBS_HETERO_SH lets a mutation demo point it
// at a doctored copy.
const HETERO = process.env.GBS_HETERO_SH || path.join(__dirname, '..', 'dispatch-hetero.sh');
const ROOTS = [];

function scratchRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), prefix || 'gbs-'));
  ROOTS.push(dir);
  return dir;
}
after(() => {
  for (const d of ROOTS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ } }
});

// A record file with the given name, last modified `ageHours` ago.
function makeRecord(root, name, ageHours) {
  const full = path.join(root, name);
  fs.writeFileSync(full, 'strace-ish content\n');
  const t = Date.now() / 1000 - (ageHours === undefined ? 25 : ageHours) * 3600;
  fs.utimesSync(full, t, t);
  return full;
}

function runSweep(args, expectStatus) {
  const r = spawnSync(process.execPath, [LIB, ...args], { encoding: 'utf8' });
  const want = expectStatus === undefined ? 0 : expectStatus;
  assert.strictEqual(r.status, want, `sweep exited ${r.status} (want ${want}): stdout=${r.stdout} stderr=${r.stderr}`);
  return r;
}

const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Wait until the spawned holder is visible in /proc the way the sweep will see it.
async function waitUntil(fn, what) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (fn()) return;
    nap(20);
  }
  assert.fail(`holder never became ${what}`);
}

// ── obligation 4, case 1: a force-killed leftover older than 24 h is collected ──────────────
test('a force-killed leftover older than 24h is collected, all four shapes, one count line', () => {
  const root = scratchRoot();
  const made = [
    makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd'),
    makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.part'),
    makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.pos'),
    makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.pos.tmp'),
  ];
  const r = runSweep(['--root', root]);
  for (const f of made) assert.ok(!fs.existsSync(f), `must be deleted: ${f}`);
  assert.match(r.stderr, /removed 4 stale grok boundary record\(s\) under /);
  assert.strictEqual(r.stdout, '', 'stdout stays empty: it is the dispatch result channel');
});

// ── obligation 4, case 2: within 24 h is kept ───────────────────────────────────────────────
test('a record younger than 24h is kept, silently', () => {
  const root = scratchRoot();
  const fresh = makeRecord(root, 'dispatch-hetero-grok-boundary-zz9yy8', 1);
  const edge = makeRecord(root, 'dispatch-hetero-grok-boundary-zz9yy9', 23.9);
  const r = runSweep(['--root', root]);
  assert.ok(fs.existsSync(fresh) && fs.existsSync(edge), 'both must survive');
  assert.strictEqual(r.stderr, '');
});

// ── obligation 4, case 3: a process holding it open keeps it ────────────────────────────────
test('a record some live process holds open is kept until that process is gone', async () => {
  const root = scratchRoot();
  const f = makeRecord(root, 'dispatch-hetero-grok-boundary-qq11ww');
  const fReal = fs.realpathSync(f); // /proc readlink shows the resolved path
  const fd = fs.openSync(f, 'a');
  const holder = spawn('sleep', ['30'], { stdio: ['ignore', fd, 'ignore'] });
  fs.closeSync(fd); // the parent lets go: only the child holds it now
  await waitUntil(() => {
    try {
      return fs.readdirSync(`/proc/${holder.pid}/fd`).some((d) => {
        const t = fs.readlinkSync(`/proc/${holder.pid}/fd/${d}`);
        return t === f || t === fReal;
      });
    } catch { return false; }
  }, 'its fd visible in /proc');
  runSweep(['--root', root]);
  assert.ok(fs.existsSync(f), 'a held record must survive the sweep');
  holder.kill('SIGKILL');
  if (holder.exitCode === null) await new Promise((res) => holder.once('exit', res));
  runSweep(['--root', root]);
  assert.ok(!fs.existsSync(f), 'once the holder is gone the record is stale and collected');
});

// ── obligation 4, case 3b: a live process naming its path keeps it (the dispatch-family leg) ─
test('a record some live process names on its command line is kept until that process is gone', async () => {
  const root = scratchRoot();
  const f = makeRecord(root, 'dispatch-hetero-grok-boundary-cc33dd');
  // The strace -o LOG shape: the path rides along as a standalone absolute argument while the
  // process itself just sleeps (a bare `sleep 30 <path>` would exit on the invalid interval).
  // The command string is compound (`;`) so bash keeps its own argv instead of exec-replacing
  // itself into `sleep 30` and dropping the path.
  const holder = spawn('bash', ['-c', 'sleep 30; :', '_', f], { stdio: 'ignore' });
  await waitUntil(() => {
    try { return fs.readFileSync(`/proc/${holder.pid}/cmdline`, 'utf8').split('\0').includes(f); } catch { return false; }
  }, 'its cmdline argument visible in /proc');
  runSweep(['--root', root]);
  assert.ok(fs.existsSync(f), 'a named record must survive the sweep');
  holder.kill('SIGKILL');
  if (holder.exitCode === null) await new Promise((res) => holder.once('exit', res));
  runSweep(['--root', root]);
  assert.ok(!fs.existsSync(f), 'once the namer is gone the record is collected');
});

// ── obligation 4, case 4: name not matching the fixed shape is kept ─────────────────────────
test('names outside the fixed record shape are kept, however old', () => {
  const root = scratchRoot();
  const made = [
    'dispatch-hetero-grok-boundary-notes.txt', // prose, not the mktemp shape
    'dispatch-hetero-grok-boundary', // no random suffix at all
    'dispatch-hetero-grok-boundary-abc', // 3 chars, mktemp XXXXXX is 6
    'dispatch-hetero-grok-boundary-Ab12CdX.log', // 7 chars and a foreign suffix
    'dispatch-hetero-grok-boundary-123456.tar.gz', // right length, wrong sidecar
    'grok-boundary-dispatch-hetero-ab12cd', // words shuffled
  ].map((n) => makeRecord(root, n, 48));
  const r = runSweep(['--root', root]);
  for (const f of made) assert.ok(fs.existsSync(f), `must be kept: ${f}`);
  assert.strictEqual(r.stderr, '');
});

// ── obligation 4, case 5: symlinks are kept and never followed ──────────────────────────────
test('a symlink wearing a record name is kept, and its target is never touched', () => {
  const root = scratchRoot();
  const outside = scratchRoot('gbs-outside-');
  const target = path.join(outside, 'precious');
  fs.writeFileSync(target, 'do not touch');
  const t = Date.now() / 1000 - 48 * 3600;
  fs.utimesSync(target, t, t);
  const link = path.join(root, 'dispatch-hetero-grok-boundary-sy1234');
  fs.symlinkSync(target, link);
  runSweep(['--root', root]);
  const st = fs.lstatSync(link);
  assert.ok(st.isSymbolicLink(), 'the symlink itself must survive');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'do not touch', 'the target must be untouched');
});

// ── shape rules beyond the four cases: regular files only, direct children only, cap, fail closed ─
test('a directory wearing a record name is kept and never recursed into', () => {
  const root = scratchRoot();
  const d = path.join(root, 'dispatch-hetero-grok-boundary-di1234');
  fs.mkdirSync(d);
  const t = Date.now() / 1000 - 48 * 3600;
  fs.utimesSync(d, t, t);
  const sub = path.join(root, 'nested');
  fs.mkdirSync(sub); // mkdirSync returns undefined without recursive; keep the path ourselves
  const innerReal = makeRecord(sub, 'dispatch-hetero-grok-boundary-ii66jj', 48);
  const r = runSweep(['--root', root]);
  assert.ok(fs.statSync(d).isDirectory(), 'the directory must survive');
  assert.ok(fs.existsSync(innerReal), 'a matching name below the top level is never seen');
  assert.strictEqual(r.stderr, '');
});

test('at most 50 records are deleted per run, oldest first', () => {
  const root = scratchRoot();
  const made = [];
  for (let i = 0; i < 60; i++) {
    const name = `dispatch-hetero-grok-boundary-aa${String(i).padStart(4, '0')}`;
    made.push({ path: makeRecord(root, name, 25 + (i % 24)), age: 25 + (i % 24) });
  }
  const r = runSweep(['--root', root]);
  assert.match(r.stderr, /removed 50 stale/);
  const survivors = made.filter((m) => fs.existsSync(m.path));
  assert.strictEqual(survivors.length, 10, 'exactly the cap leaves 10 of 60');
  const youngestCut = survivors.map((m) => m.age).sort((a, b) => a - b)[0];
  for (const m of made) {
    if (m.age < youngestCut) assert.ok(fs.existsSync(m.path), `age ${m.age}h must be deleted before younger ones`);
  }
});

test('an unreadable or empty process table keeps every candidate (fail closed)', () => {
  const root = scratchRoot();
  const f = makeRecord(root, 'dispatch-hetero-grok-boundary-pp22qq');
  const missing = runSweep(['--root', root, '--proc-root', path.join(root, 'no-such-proc')]);
  assert.ok(fs.existsSync(f), 'UNKNOWN must keep the file');
  assert.match(missing.stderr, /process table unreadable/);
  const empty = scratchRoot('gbs-emptyproc-');
  const r2 = runSweep(['--root', root, '--proc-root', empty]);
  assert.ok(fs.existsSync(f), 'an empty table is not evidence of no holders');
  assert.match(r2.stderr, /process table unreadable/);
});

test('a missing root is a silent no-op and a symlinked root is not swept', () => {
  const ghost = path.join(scratchRoot('gbs-ghost-'), 'never-created');
  const r = runSweep(['--root', ghost]);
  assert.strictEqual(r.stdout, '');
  assert.strictEqual(r.stderr, '');
  const real = scratchRoot('gbs-realroot-');
  makeRecord(real, 'dispatch-hetero-grok-boundary-rr44ee');
  const link = path.join(scratchRoot('gbs-linkroot-'), 'rootlink');
  fs.symlinkSync(real, link);
  const r2 = runSweep(['--root', link]);
  assert.ok(fs.existsSync(path.join(real, 'dispatch-hetero-grok-boundary-rr44ee')), 'records under a symlinked root survive');
  assert.match(r2.stderr, /not a real directory/);
});

test('a usage error exits 2 and deletes nothing', () => {
  const root = scratchRoot();
  const f = makeRecord(root, 'dispatch-hetero-grok-boundary-uu55ff');
  const r = spawnSync(process.execPath, [LIB, '--root', root, '--max', 'zero'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /needs an integer/);
  assert.ok(fs.existsSync(f), 'a refused invocation deletes nothing');
});

// ── kbound2: the process table is realpath'd only for record-shaped paths, and the delete is
// re-checked against the same regular file (a swapped-out path is kept, never deleted) ────────
test('unrelated process-table paths are never realpath\'d, and a record swapped for a symlink before the delete is kept', () => {
  // In-process so an fs.realpathSync counter sees every call the library makes.
  const lib = require(LIB);
  const fakeProc = (pid, fdTargets, cmdlineArgs) => {
    const procRoot = scratchRoot('gbs-fakeproc-');
    fs.mkdirSync(path.join(procRoot, String(pid), 'fd'), { recursive: true });
    fdTargets.forEach((t, i) => fs.symlinkSync(t, path.join(procRoot, String(pid), 'fd', String(i))));
    fs.writeFileSync(path.join(procRoot, String(pid), 'cmdline'), cmdlineArgs.join('\0') + '\0');
    return procRoot;
  };

  // Part 1: a fake table whose fds and cmdline name many unrelated absolute paths (the shape a
  // hung network mount arrives in) plus one record-shaped path. The sweep must still collect the
  // stale record, and must never realpath a non-record-shaped path.
  const root = scratchRoot();
  const rec = makeRecord(root, 'dispatch-hetero-grok-boundary-tt77tt');
  const unrelated = [];
  for (let i = 0; i < 30; i++) unrelated.push(`/var/mnt/nfs-share${i}/some/unrelated/file${i}.log`);
  const recordShaped = '/var/mnt/elsewhere/dispatch-hetero-grok-boundary-hh88ii';
  const procRoot = fakeProc(424242, [...unrelated.slice(0, 15), recordShaped],
    ['/usr/bin/strace', ...unrelated.slice(15), recordShaped]);
  const realFs = fs.realpathSync;
  const calls = [];
  fs.realpathSync = function (p, ...rest) { calls.push(String(p)); return realFs.call(fs, p, ...rest); };
  let res;
  try { res = lib.sweep({ root, procRoot, max: 50, ageSecs: 24 * 3600 }); }
  finally { fs.realpathSync = realFs; }
  assert.deepStrictEqual(res.removed, [rec], 'the stale record itself is still collected');
  assert.ok(calls.length > 0, 'record-shaped paths must still be realpath\'d');
  for (const c of calls) {
    assert.ok(path.basename(c).startsWith('dispatch-hetero-grok-boundary-'),
      `only record-shaped paths may be resolved, got: ${c}`);
  }
  for (const u of unrelated) assert.ok(!calls.includes(u), `unrelated path must never be resolved: ${u}`);

  // Part 2: between the candidate scan and the delete, the record path is swapped for a
  // symlink (the hook fires on the doomed loop's realpath of the candidate). The re-lstat must
  // see it is no longer the same regular file and keep it; the target is never touched.
  const root2 = scratchRoot();
  const rec2 = makeRecord(root2, 'dispatch-hetero-grok-boundary-ss55gg');
  const target2 = path.join(scratchRoot('gbs-outside2-'), 'precious2');
  fs.writeFileSync(target2, 'do not touch');
  const procRoot2 = fakeProc(424243, [], ['sleep', '30']); // readable table, names nothing absolute
  let swapped = false;
  fs.realpathSync = function (p, ...rest) {
    if (!swapped && String(p) === rec2) {
      swapped = true;
      fs.unlinkSync(rec2);
      fs.symlinkSync(target2, rec2);
    }
    return realFs.call(fs, p, ...rest);
  };
  let res2;
  try { res2 = lib.sweep({ root: root2, procRoot: procRoot2, max: 50, ageSecs: 24 * 3600 }); }
  finally { fs.realpathSync = realFs; }
  assert.ok(swapped, 'the swap hook must have fired');
  assert.deepStrictEqual(res2.removed, [], 'a path swapped out before the delete is kept');
  assert.deepStrictEqual(res2.notes, []);
  assert.ok(fs.lstatSync(rec2).isSymbolicLink(), 'the symlink must survive');
  assert.strictEqual(fs.readFileSync(target2, 'utf8'), 'do not touch', 'the target must be untouched');
});

// ── the wiring: dispatch-hetero.sh actually calls the sweep at grok dispatch start ──────────
test('dispatch-hetero.sh sweeps at grok dispatch start, guarded, before the detach branch', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  // The function exists, is grok-only, and tolerates any failure of the library. Slice its
  // body by hand (the `${IS_GROK:-0}` brace would break a `[^}]*` regex).
  const defIdx = src.indexOf('grok_boundary_sweep_stale() {');
  assert.ok(defIdx !== -1, 'no grok_boundary_sweep_stale function found');
  const endIdx = src.indexOf('\n}\n', defIdx);
  assert.ok(endIdx !== -1, 'the sweep function never closes');
  const fnBody = src.slice(defIdx, endIdx);
  assert.match(fnBody, /IS_GROK/, 'the sweep must be grok-only');
  assert.match(fnBody, /node "\$SELF_DIR\/lib\/grok-boundary-sweep\.js"/, 'the sweep must call the library');
  assert.match(fnBody, /timeout 5 node "\$SELF_DIR\/lib\/grok-boundary-sweep\.js"/, 'the sweep call must carry the 5s cap (kbound2)');
  assert.match(fnBody, /\|\| true/, 'the sweep call must tolerate failure');
  // The call sits at the top level of the dispatch flow, before the detach decision, so it
  // runs exactly once per invocation (the detached child never re-runs the top level). The
  // file holds more than one `if detach_on` branch; the pin means the one right after the call.
  const callIdx = src.indexOf('\ngrok_boundary_sweep_stale\n');
  assert.ok(callIdx !== -1, 'no top-level grok_boundary_sweep_stale call found');
  const detachIdx = src.indexOf('if detach_on && [ -n "$LEDGER" ]', callIdx);
  assert.ok(detachIdx !== -1, 'detach branch anchor moved; update this pin');
  assert.ok(callIdx < detachIdx, 'the sweep must run before the detach branch');
});