#!/usr/bin/env node
'use strict';
// node --test scripts/lib/grok-boundary-compact.test.js
// The judge is extracted from scripts/lib/main-checkout-boundary.sh (same edits as
// hp6/judgefn.py). This file does not keep a second copy of the attribution rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compact } = require('./grok-boundary-compact.js');

const made = []; // every temp dir this file creates, removed at the end
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
}
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const SH = path.join(__dirname, 'main-checkout-boundary.sh');
const COMPACT = path.join(__dirname, 'grok-boundary-compact.js');
const MAIN = '/m';
const WT = '/m/.claude/worktrees/w';

function loadJudge() {
  const sh = fs.readFileSync(SH, 'utf8');
  const startAt = sh.indexOf("grok_boundary_foreign_ignored() {");
  const heredoc = sh.indexOf("<<'NODE'\n", startAt);
  assert.ok(heredoc > 0, 'NODE heredoc missing');
  const i = heredoc + "<<'NODE'\n".length;
  const end = sh.indexOf('\nNODE\n', i);
  let s = sh.slice(i, end) + '\n';
  const rep = (a, b) => {
    const n = s.split(a).length - 1;
    assert.equal(n, 1, `judge extract count ${n} for ${a.slice(0, 60)}`);
    s = s.replace(a, b);
  };
  rep("const fs = require('fs');\nconst path = require('path');\n", '');
  rep('const [logPath, mainRaw, wtRaw, branch] = process.argv.slice(2);', '');
  rep("const text = fs.readFileSync(logPath, 'utf8');", '');
  rep('  if (hit) break;\n', '');
  const fi = s.indexOf('function flag(');
  const hitAt = s.indexOf('hit = true;', fi);
  const j = s.indexOf('}\n', hitAt) + 2;
  s = `${s.slice(0, fi)}function flag(why, extra) { hits.push(why + ' ' + String(extra)); hit = true; }\n${s.slice(j)}`;
  rep("process.stdout.write(hit ? 'hit' : 'miss');", 'return hits;');
  const body = `"use strict";
const path = require('path');
const fs = { realpathSync: (p) => path.resolve(p), statSync: () => ({ isDirectory: () => true }) };
module.exports = function judge(text, mainRaw, wtRaw, branch) {
const hits = [];
${s}
};
`;
  const file = path.join(tmp('gb-judge-'), 'judge.js');
  fs.writeFileSync(file, body);
  return require(file);
}

const judge = loadJudge();

function hitsOf(text, wt = WT) {
  return judge(text, MAIN, wt, 'b');
}

function clearSidecars(log) {
  for (const x of ['.pos', '.part', '.pos.tmp']) fs.rmSync(log + x, { force: true });
}

// Same generator as hp6/fuzz.js, fixed seed.
function makeGen(seed0) {
  let s = seed0 >>> 0;
  const rnd = () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const n = (k) => Math.floor(rnd() * k);
  const P = ['/m', '/m/a', '/m/.git', '/m/.git/refs', '/m/.claude/worktrees/w', '/m/.claude/worktrees/w/x', '/x', '/x/y', '/proc/self/fd/3', '/proc/self/fd/4/f', '/proc/self/cwd/f', '/proc/101/fd/3/z', '/proc/102/cwd/q', '/proc/101/stat', '/proc/self/maps', '/proc/9', '/proc/self/task/1/fd/3', '/proc/self/root/m/z', '/dev/null', '/m/a/../b', '/proc/self/../self/fd/3', 'a', 'a/b', '../m', '.', 'fd/3', '..'];
  const pids = ['100', '101', '102', '103'];
  const fd = () => String(3 + n(3));
  function call() {
    const p = pick(P); const q = pick(P);
    const at = pick(['AT_FDCWD', 'AT_FDCWD', fd()]);
    const err = rnd() < 0.12;
    const r = (v) => (err ? '-1 ENOENT (No such file)' : v);
    const tr = rnd() < 0.02 ? '"...' : '"';
    const k = rnd();
    if (k < 0.40) return [`openat(${at}, "${p}${tr}, ${pick(['O_RDONLY', 'O_RDONLY|O_CLOEXEC', 'O_RDONLY|O_DIRECTORY'])}`, `) = ${r(fd())}`];
    if (k < 0.44) return [`open("${p}", O_RDONLY`, `) = ${r(fd())}`];
    if (k < 0.54) return [`openat(${at}, "${p}", O_WRONLY|O_CREAT, 0666`, `) = ${r(fd())}`];
    if (k < 0.62) return [`chdir("${p}"`, `) = ${r(0)}`];
    if (k < 0.68) return [`fchdir(${fd()}`, `) = ${r(0)}`];
    if (k < 0.80) return [pick(['clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD', 'clone3({flags=CLONE_VM, exit_signal=SIGCHLD}, 88', 'vfork(']), `) = ${r(pick(pids))}`];
    if (k < 0.83) return [`mkdirat(${at}, "${p}", 0777`, `) = ${r(0)}`];
    if (k < 0.86) return [`renameat2(${at}, "${p}", ${pick(['AT_FDCWD', fd()])}, "${q}", 0`, `) = ${r(0)}`];
    if (k < 0.88) return [`rename("${p}", "${q}"`, `) = ${r(0)}`];
    if (k < 0.90) return [`symlinkat("${p}", ${at}, "${q}"`, `) = ${r(0)}`];
    if (k < 0.92) return [`unlink("${p}"`, `) = ${r(0)}`];
    if (k < 0.94) return [`creat("${p}", 0644`, `) = ${r(fd())}`];
    if (k < 0.96) return [`dup2(${fd()}, ${fd()}`, `) = ${r(fd())}`];
    if (k < 0.98) return [`close(${fd()}`, `) = ${r(0)}`];
    return [`openat2(${at}, "${p}", {flags=O_RDONLY, resolve=0}, 24`, `) = ${r(fd())}`];
  }
  function gen() {
    const L = []; const open = {}; const dead = new Set(); const c = 5 + n(40);
    while (L.length < c) {
      const pid = pick(pids); if (dead.has(pid)) continue;
      if (open[pid] && rnd() < 0.8) {
        const [nm, b, c1] = open[pid]; delete open[pid]; if (c1) dead.delete(c1);
        L.push(`${pid} <... ${nm} resumed>${b}`); continue;
      }
      const k = rnd();
      if (k < 0.05) { if (dead.size < 3) { L.push(`${pid} +++ exited with 0 +++`); dead.add(pid); delete open[pid]; } continue; }
      if (k < 0.08) { L.push(`${pid} --- SIGCHLD {si_signo=SIGCHLD} ---`); continue; }
      const [a, b] = call();
      if ([...dead].some((d) => a.includes(`/proc/${d}/`))) continue;
      const cl = /^(clone|vfork)/.test(a) && /= (\d+)$/.exec(b);
      if (k < 0.10) { L.push(`${pid} ${a}) = ?`); continue; }
      if (k < 0.12) { L.push(`${pid} <... openat resumed>) = 3`); continue; }
      if (k < 0.35) { L.push(`${pid} ${a} <unfinished ...>`); open[pid] = [a.split('(')[0], b, cl && cl[1]]; continue; }
      if (cl) dead.delete(cl[1]);
      L.push(`${pid} ${a}${b}`);
    }
    let t = `${L.join('\n')}\n`;
    if (rnd() < 0.3) t = t.slice(0, n(t.length) + 1);
    return t;
  }
  return { rnd, n, gen };
}

function compactBatches(log, text, cuts, final) {
  clearSidecars(log);
  fs.writeFileSync(log, '');
  let o = 0;
  const { n } = cuts;
  for (let c = 0; c < cuts.count; c++) {
    const e = o + n(text.length - o + 1);
    fs.appendFileSync(log, text.slice(o, e));
    o = e;
    compact(log, 1e9, false, true);
  }
  fs.appendFileSync(log, text.slice(o));
  compact(log, 1e9, final, true);
  return fs.readFileSync(`${log}.part`, 'utf8');
}

const work = tmp('gb-compact-');
const LOG = path.join(work, 'fuzz.log');

test('3000 fixed-seed records: one-shot judge matches 1–4 batch compact', () => {
  const { rnd, n, gen } = makeGen(7);
  let bad = 0;
  let example = null;
  for (let i = 0; i < 3000; i++) {
    const t = gen();
    const cuts = n(4);
    const part = compactBatches(LOG, t, { n, count: cuts }, true);
    const w = rnd() < 0.8 ? WT : '';
    const a = hitsOf(t, w);
    const b = hitsOf(part, w);
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      bad++;
      if (!example) example = { cuts, a, b, t: t.slice(0, 400) };
    }
  }
  assert.equal(bad, 0, JSON.stringify(example));
});

test('last partial line without a newline is kept on --final', () => {
  const text = '100 openat(AT_FDCWD, "/m/owned.txt", O_WRONLY|O_CREAT, 0666) = 3';
  clearSidecars(LOG);
  fs.writeFileSync(LOG, text);
  compact(LOG, 1e9, true, true);
  const part = fs.readFileSync(`${LOG}.part`, 'utf8');
  assert.deepEqual(hitsOf(part), hitsOf(text));
  assert.ok(hitsOf(text).length > 0, 'fixture must hit');
});

test('unfinished half in the previous batch, resume in the next', () => {
  const a = '100 openat(AT_FDCWD, "/m/owned.txt", O_WRONLY|O_CREAT <unfinished ...>\n';
  const b = '100 <... openat resumed> , 0666) = 3\n';
  clearSidecars(LOG);
  fs.writeFileSync(LOG, a);
  compact(LOG, 1e9, false, true);
  fs.appendFileSync(LOG, b);
  compact(LOG, 1e9, true, true);
  const text = a + b;
  assert.deepEqual(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')), hitsOf(text));
});

test('clone resume crosses a batch and the child relative write follows the parent', () => {
  const a = '100 chdir("/m/.claude/worktrees/w") = 0\n100 clone(child_stack=NULL, flags=CLONE_CHILD_CLEARTID|SIGCHLD <unfinished ...>\n';
  const b = '101 openat(AT_FDCWD, "/m/owned.txt", O_RDONLY) = 3\n100 <... clone resumed>) = 101\n101 openat(AT_FDCWD, "owned.txt", O_WRONLY|O_CREAT, 0666) = 4\n';
  clearSidecars(LOG);
  fs.writeFileSync(LOG, a);
  compact(LOG, 1e9, false, true);
  fs.appendFileSync(LOG, b);
  compact(LOG, 1e9, true, true);
  const text = a + b;
  assert.deepEqual(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')), hitsOf(text));
});

// The first call of a batch is always written and a batch end writes every held open, so an
// unrelated call comes first and the held open and the event that needs it share one batch.
const UNRELATED = '100 openat(AT_FDCWD, "/etc/hostname", O_RDONLY) = 9\n';

function sameHits(batches, want) {
  const text = batches.join('');
  clearSidecars(LOG);
  fs.writeFileSync(LOG, '');
  batches.forEach((b, i) => { fs.appendFileSync(LOG, b); compact(LOG, 1e9, i === batches.length - 1, true); });
  const raw = hitsOf(text);
  assert.deepEqual(raw, want, 'fixture verdict on the raw log');
  assert.deepEqual(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')), raw);
}

for (const [where, dir, want] of [['inside main', '/m', ['counted /m/owned.txt']], ['outside main', '/x', []]]) {
  const open = `100 openat(AT_FDCWD, "${dir}", O_RDONLY|O_DIRECTORY) = 5\n`;
  const half = '101 openat(AT_FDCWD, "/proc/100/fd/5/owned.txt", O_WRONLY|O_CREAT <unfinished ...>\n';
  const exit = '100 +++ exited with 0 +++\n';
  const resume = '101 <... openat resumed> , 0666) = 6\n';
  test(`exit writes the held open that an unfinished /proc/<pid>/fd call needs (${where})`, () => {
    sameHits([UNRELATED + open + half + exit + resume], want);
  });
  test(`same, with the unfinished half carried from the previous batch (${where})`, () => {
    sameHits([UNRELATED + half, UNRELATED + open + exit + resume], want);
  });
}

test('the first pid is kept when its first call is a read-only open', () => {
  const text = '100 openat(AT_FDCWD, "/etc/hostname", O_RDONLY) = 3\n101 openat(AT_FDCWD, "owned.txt", O_WRONLY|O_CREAT, 0666) = 4\n';
  clearSidecars(LOG);
  fs.writeFileSync(LOG, text);
  compact(LOG, 1e9, true, true);
  const raw = hitsOf(text);
  assert.ok(raw.some((h) => h.startsWith('uncertain')), raw);
  assert.deepEqual(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')), raw);
});

// The held open is relative: it means one directory before the cwd change and another after it.
const OPEN_SUB = '100 openat(AT_FDCWD, "sub", O_RDONLY|O_DIRECTORY) = 5\n';
const WRITE_SUB = '100 openat(5, "owned.txt", O_WRONLY|O_CREAT, 0666) = 6\n';
const IN = ['counted /m/sub/owned.txt'];
for (const [name, from, change, want] of [
  ['chdir, main to outside', '/m', '100 chdir("/x") = 0\n', IN],
  ['chdir, outside to main', '/x', '100 chdir("/m") = 0\n', []],
  ['fchdir, main to outside', '/m', '100 openat(AT_FDCWD, "/x", O_RDONLY|O_DIRECTORY) = 7\n100 fchdir(7) = 0\n', IN],
  ['fchdir, outside to main', '/x', '100 openat(AT_FDCWD, "/m", O_RDONLY|O_DIRECTORY) = 7\n100 fchdir(7) = 0\n', []],
  ['chdir without a return value', '/m', '100 chdir("/x") = ?\n', IN],
]) {
  test(`relative read-only open is written before the cwd changes (${name})`, () => {
    sameHits([`${UNRELATED}100 chdir("${from}") = 0\n${OPEN_SUB}${change}${WRITE_SUB}`], want);
  });
}

test('.part shorter than .pos fails', () => {
  clearSidecars(LOG);
  fs.writeFileSync(LOG, '100 openat(AT_FDCWD, "/m/a", O_RDONLY) = 3\n');
  fs.writeFileSync(`${LOG}.part`, '');
  fs.writeFileSync(`${LOG}.pos`, JSON.stringify({ raw: 0, out: 10, full: false, open: [] }));
  assert.throws(() => compact(LOG, 1e9, true, true), /part file shorter than recorded/);
});

test('over the cap exits 3 and a later run stays 3 without growing', () => {
  clearSidecars(LOG);
  const line = '100 openat(AT_FDCWD, "/m/owned.txt", O_WRONLY|O_CREAT, 0666) = 3\n';
  fs.writeFileSync(LOG, line.repeat(20));
  const pos = compact(LOG, 80, true, true);
  assert.equal(pos.full, true);
  const run = (extra) => spawnSync(process.execPath, [COMPACT, LOG, '80', ...extra], { encoding: 'utf8' });
  const first = run(['--final']);
  assert.equal(first.status, 3, first.stderr);
  const size = fs.statSync(`${LOG}.part`).size;
  fs.appendFileSync(LOG, line.repeat(20));
  const second = run(['--final']);
  assert.equal(second.status, 3, second.stderr);
  assert.equal(fs.statSync(`${LOG}.part`).size, size);
});

// Only .part, only for the call under test: writeFileSync and the test reporter use fs.writeSync too.
function withWriteSync(t, fn, body) {
  const real = fs.writeSync;
  const m = t.mock.method(fs, 'writeSync', (fd, ...a) => (fs.readlinkSync(`/proc/self/fd/${fd}`).endsWith('.part') ? fn(fd, ...a) : real(fd, ...a)));
  try { return body(); } finally { m.mock.restore(); }
}

const OWNED = '100 openat(AT_FDCWD, "/m/owned.txt", O_WRONLY|O_CREAT, 0666) = 3\n';

test('a short .part write is continued until every byte is out', (t) => {
  clearSidecars(LOG);
  const text = UNRELATED + OWNED;
  fs.writeFileSync(LOG, text);
  const real = fs.writeSync;
  const pos = withWriteSync(t, (fd, data, off, len, at) => real(fd, data, off || 0, Math.min(7, len == null ? data.length : len), at),
    () => compact(LOG, 1e9, true, true));
  const part = fs.readFileSync(`${LOG}.part`, 'utf8');
  assert.equal(pos.out, part.length);
  assert.deepEqual(hitsOf(part), ['counted /m/owned.txt']);
});

for (const [name, stuck] of [['makes no progress', () => 0], ['throws ENOSPC', () => { throw new Error('ENOSPC'); }]]) {
  test(`a .part write that ${name} commits nothing and releases nothing`, (t) => {
    clearSidecars(LOG);
    fs.writeFileSync(LOG, UNRELATED);
    compact(LOG, 1e9, false, true);
    const before = fs.readFileSync(`${LOG}.pos`, 'utf8');
    fs.appendFileSync(LOG, OWNED.repeat(200)); // over one 4096-byte block: a release would punch it
    const raw = fs.readFileSync(LOG);
    const real = fs.writeSync;
    let calls = 0;
    withWriteSync(t, (fd, data, off, len, at) => (calls++ ? stuck() : real(fd, data, off || 0, 5, at)), () => {
      assert.throws(() => compact(LOG, 1e9, false, false));
    });
    assert.equal(fs.readFileSync(`${LOG}.pos`, 'utf8'), before);
    assert.ok(fs.readFileSync(LOG).equals(raw), 'raw log changed');
    compact(LOG, 1e9, true, true); // space is back: nothing was lost
    assert.equal(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')).length, 200);
  });
}

test('a batch stops at the size the log had when it started, and the next batch goes on from there', (t) => {
  clearSidecars(LOG);
  fs.writeFileSync(LOG, UNRELATED);
  const start = fs.statSync(LOG).size;
  const real = fs.readSync;
  let grown = 0; // strace keeps writing: every read finds more (bounded, so a chasing reader ends)
  const m = t.mock.method(fs, 'readSync', (...a) => { if (grown++ < 50) fs.appendFileSync(LOG, OWNED); return real(...a); });
  let pos;
  try { pos = compact(LOG, 1e9, false, true); } finally { m.mock.restore(); }
  assert.equal(pos.raw, start);
  assert.equal(JSON.parse(fs.readFileSync(`${LOG}.pos`, 'utf8')).raw, start);
  compact(LOG, 1e9, true, true);
  const raw = hitsOf(fs.readFileSync(LOG, 'utf8'));
  assert.ok(raw.length > 0);
  assert.deepEqual(hitsOf(fs.readFileSync(`${LOG}.part`, 'utf8')), raw);
});

test('passing the cap publishes at once and releases the whole log, read or not', (t) => {
  clearSidecars(LOG);
  fs.writeFileSync(LOG, OWNED.repeat(150000)); // about 10 MB
  const total = fs.statSync(LOG).size;
  const real = fs.readSync;
  let got = 0;
  const m = t.mock.method(fs, 'readSync', (...a) => { const n = real(...a); got += n; return n; });
  let pos;
  try { pos = compact(LOG, 1 << 20, false, false); } finally { m.mock.restore(); }
  assert.equal(pos.full, true);
  assert.equal(JSON.parse(fs.readFileSync(`${LOG}.pos`, 'utf8')).full, true);
  assert.ok(got <= 3 << 20, `read ${got} of ${total} bytes after the cap was passed`);
  const log = fs.readFileSync(LOG);
  assert.equal(log.length, total); // strace keeps its offset
  assert.ok(log.subarray(0, total - (total % 4096)).every((b) => b === 0), 'space not released');
});

// The poller and the judge entry as the rail runs them: the functions are taken out of the two
// shell files, and crossed through a state file in another directory like a detached child.
const RAIL = fs.readFileSync(path.join(__dirname, '..', 'dispatch-hetero.sh'), 'utf8');
function railFn(name) {
  const m = RAIL.match(new RegExp(`^${name}\\(\\) \\{[^\\n]*\\n[\\s\\S]*?\\n\\}\\n`, 'm'));
  assert.ok(m, `${name}() not found`);
  return m[0];
}

function rail(body, env = {}) {
  const dir = tmp('gb-rail-');
  fs.mkdirSync(path.join(dir, 'main'));
  fs.writeFileSync(path.join(dir, 'fns.sh'), railFn('grok_boundary_compact_start') + railFn('grok_boundary_compact_stop'));
  const script = `set -uo pipefail
. "$LIB"; . "$D/fns.sh"
declare -f grok_boundary_foreign_ignored grok_boundary_compact_start grok_boundary_compact_stop > "$D/state.sh"
unset -f grok_boundary_foreign_ignored grok_boundary_compact_start grok_boundary_compact_stop
. "$D/state.sh"
IS_GROK=1 GROK_BOUNDARY_SCOPE=ownproc MAIN_CHECKOUT="$D/main" WT="" BRANCH=b GROK_BOUNDARY_LOG="$D/log"
polled() { sleep "$1" & local w=$!; grok_boundary_compact_start "$w"; wait "$w"; grok_boundary_compact_stop; }
judge() { GROK_BOUNDARY_NOTE=""; if grok_boundary_foreign_ignored 2>/dev/null; then echo "accept"; else echo "reject:$GROK_BOUNDARY_NOTE"; fi; }
other='100 openat(AT_FDCWD, "/etc/hostname", O_RDONLY) = 3'
own="100 openat(AT_FDCWD, \\"$D/main/owned.txt\\", O_WRONLY|O_CREAT, 0666) = 4"
${body}`;
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: dir, D: dir, LIB: SH, SELF_DIR: path.join(__dirname, '..'), GROK_BOUNDARY_COMPACT_POLL: '0.2', GROK_BOUNDARY_COMPACT_BLOCKS: '0', ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return { dir, lines: r.stdout.trim().split('\n') };
}

test('judge entry rebuilt from a state file still finds the compactor', () => {
  const { dir, lines } = rail('echo "$other" > "$GROK_BOUNDARY_LOG"; polled 2; judge; echo "$own" >> "$GROK_BOUNDARY_LOG"; judge');
  assert.ok(fs.existsSync(path.join(dir, 'log.pos')), 'the poller never compacted');
  assert.deepEqual(lines, ['accept', 'reject:']);
});

test('judge entry sourced on its own (no SELF_DIR) finds the compactor beside it', () => {
  const { lines } = rail('. "$LIB"; unset SELF_DIR; echo "$other" > "$GROK_BOUNDARY_LOG"; echo \'{"raw":0,"out":0,"full":false,"open":[]}\' > "$GROK_BOUNDARY_LOG.pos"; judge');
  assert.deepEqual(lines, ['accept']);
});

test('a first compaction that fails rejects with the reason, raw log or not', () => {
  // .part cannot be created, then the disk recovers after the worker is gone: no .pos exists.
  const { dir, lines } = rail('echo "$other" > "$GROK_BOUNDARY_LOG"; mkdir "$GROK_BOUNDARY_LOG.part"; polled 2; rmdir "$GROK_BOUNDARY_LOG.part"; judge');
  assert.ok(!fs.existsSync(path.join(dir, 'log.pos')));
  assert.deepEqual(lines, ['reject:無法精簡']);
});

test('a compaction failure that a later poll recovers is not carried to the judge', () => {
  const { lines } = rail(`echo "$other" > "$GROK_BOUNDARY_LOG"; mkdir "$GROK_BOUNDARY_LOG.part"
sleep 60 & w=$!; grok_boundary_compact_start "$w"; sleep 1; rmdir "$GROK_BOUNDARY_LOG.part"
for i in $(seq 300); do [ -f "$GROK_BOUNDARY_LOG.pos" ] && break; sleep 0.1; done
kill "$w"; grok_boundary_compact_stop; judge`);
  assert.deepEqual(lines, ['accept']);
});

test('a failure in the compaction that is running when the worker ends is not lost', () => {
  const stub = tmp('gb-stub-');
  fs.mkdirSync(path.join(stub, 'lib'));
  fs.writeFileSync(path.join(stub, 'lib', 'grok-boundary-compact.js'), "require('fs').writeFileSync(process.argv[2] + '.started', ''); setTimeout(() => process.exit(1), 700);\n");
  const { lines } = rail(`echo "$other" > "$GROK_BOUNDARY_LOG"; sleep 60 & w=$!; grok_boundary_compact_start "$w"
for i in $(seq 300); do [ -f "$GROK_BOUNDARY_LOG.started" ] && break; sleep 0.1; done
kill "$w"; grok_boundary_compact_stop; judge`, { SELF_DIR: stub });
  assert.deepEqual(lines, ['reject:無法精簡']);
});

test('a poller stopped right after it starts never runs the rail\'s own EXIT trap', () => {
  // The worker is often gone before the poller starts. A TERM to a subshell that has not reached its
  // own trap yet runs the parent's EXIT trap in it: cleanup() then deletes the log of a live round.
  const { lines } = rail(`: > "$GROK_BOUNDARY_LOG"; me=$BASHPID; : > "$D/hits"
trap '[ "$BASHPID" = "$me" ] || echo x >> "$D/hits"' EXIT
failed=0; w=""
for i in $(seq 150); do
  [ -n "$w" ] && kill -0 "$w" 2>/dev/null || { sleep 1 & w=$!; }
  grok_boundary_compact_start "$w"; grok_boundary_compact_stop
  [ -z "$GROK_BOUNDARY_COMPACT_FAILED" ] || failed=$((failed + 1))
done
echo "trap $(wc -l < "$D/hits") failed $failed"`, { GROK_BOUNDARY_COMPACT_POLL: '10' });
  assert.deepEqual(lines, ['trap 0 failed 0']);
});

test('stopping a poller that already ended, or one whose worker is still alive, is quick and quiet', () => {
  const { lines } = rail(`: > "$GROK_BOUNDARY_LOG"; sleep 0.1 & w=$!; wait "$w"
grok_boundary_compact_start "$w"; sleep 0.5; grok_boundary_compact_stop; echo "ended \${GROK_BOUNDARY_COMPACT_FAILED:-ok}"
sleep 60 & w=$!; s=$SECONDS; grok_boundary_compact_start "$w"; sleep 0.5; grok_boundary_compact_stop; kill "$w"
[ $((SECONDS - s)) -lt 8 ] && echo "alive \${GROK_BOUNDARY_COMPACT_FAILED:-ok}"; echo still >&2; judge`, { GROK_BOUNDARY_COMPACT_POLL: '10' });
  assert.deepEqual(lines, ['ended ok', 'alive ok', 'accept']);
});

test('hard limit: the raw log survives when the over-cap marker cannot be published', () => {
  // One good .pos first. Then every .pos.tmp write fails, the worker writes main, and space comes back.
  const { dir, lines } = rail(`echo "$other" > "$GROK_BOUNDARY_LOG"; node "$SELF_DIR/lib/grok-boundary-compact.js" "$GROK_BOUNDARY_LOG"
echo "$own" >> "$GROK_BOUNDARY_LOG"; cp "$GROK_BOUNDARY_LOG" "$D/copy"
mkdir "$GROK_BOUNDARY_LOG.pos.tmp"; polled 2; rmdir "$GROK_BOUNDARY_LOG.pos.tmp"; judge
GROK_BOUNDARY_COMPACT_FAILED=""; judge`, { GROK_BOUNDARY_HARD_BLOCKS: '0' });
  assert.ok(fs.readFileSync(path.join(dir, 'log')).equals(fs.readFileSync(path.join(dir, 'copy'))), 'raw log was truncated');
  // Second verdict: even without the flag the evidence itself is still there to convict.
  assert.deepEqual(lines, ['reject:無法精簡', 'reject:']);
});

test('hard limit: a published marker empties the raw log and rejects as over the cap', () => {
  const { dir, lines } = rail('echo "$other" > "$GROK_BOUNDARY_LOG"; polled 2; stat -c %s "$GROK_BOUNDARY_LOG"; cat "$GROK_BOUNDARY_LOG.pos"; echo; judge; echo "$own" >> "$GROK_BOUNDARY_LOG"; judge', { GROK_BOUNDARY_HARD_BLOCKS: '0' });
  // The only path that shrinks the log leaves raw 0 and full true, so raw never points past the end.
  assert.ok(fs.existsSync(path.join(dir, 'log.pos')));
  assert.deepEqual(lines, ['0', '{"raw":0,"out":0,"full":true,"open":[]}', 'reject:紀錄超過上限，無法確認是誰寫的', 'reject:紀錄超過上限，無法確認是誰寫的']);
});
