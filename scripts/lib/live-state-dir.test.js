/**
 * Tests for scripts/lib/live-state-dir.js — resolveLiveDir probe order/acceptance rule,
 * sanitizeSessionId (shared writer/reader vector file), readLive schema+freshness gate,
 * modelFamily grammar.
 * Run: node --test scripts/lib/live-state-dir.test.js
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { mkTestTmp } = require('./test-tmp');

const LIB = path.join(__dirname, 'live-state-dir.js');
const {
  resolveLiveDir, sanitizeSessionId, readLive, modelFamily,
  resetSsdFallbackWarningForTests,
} = require(LIB);

// The shared vector file lives at <repo>/hooks/tests/fixtures/; this test file exists at two depths
// (scripts/lib and platforms/codex/plugin/scripts/lib), so walk up until the fixture is found.
function findVectorFile() {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const cand = path.join(dir, 'hooks', 'tests', 'fixtures', 'session-id-vectors.json');
    if (fs.existsSync(cand)) return cand;
    dir = path.dirname(dir);
  }
  throw new Error('session-id-vectors.json not found above ' + __dirname);
}

function mkTmp(prefix) {
  return mkTestTmp(prefix);
}

// Fake `findmnt` on PATH: a tiny node script reading FSTYPE decisions from an env var
// (JSON map of substring→fstype, plus a "*" default) so different candidate directories
// can resolve to different filesystem types within one process invocation.
function makeFakeFindmnt(dir, rules) {
  const bin = path.join(dir, 'findmnt');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const rules = ${JSON.stringify(rules)};
const target = process.argv[3] || '';
let out = rules['*'] || '';
for (const k of Object.keys(rules)) {
  if (k !== '*' && target.includes(k)) { out = rules[k]; break; }
}
if (!out) { process.exit(1); }
process.stdout.write(out + '\\n');
`);
  fs.chmodSync(bin, 0o755);
  return bin;
}

function execFileWithPath(fakeBinDir) {
  const env = { ...process.env, PATH: `${fakeBinDir}:${process.env.PATH}` };
  return (file, args, opts) => execFileSync(file, args, { ...opts, env });
}

function execFileNoFindmnt() {
  // A PATH with no findmnt binary anywhere on it.
  const env = { ...process.env, PATH: '/nonexistent-bin-dir' };
  return (file, args, opts) => execFileSync(file, args, { ...opts, env });
}

test('resolveLiveDir: tmpfs candidate is chosen (shm)', () => {
  const bindir = mkTmp('findmnt-tmpfs-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const warnings = [];
  const r = resolveLiveDir({
    env: {}, // no override, no XDG_RUNTIME_DIR; runUserRoot has no <uid> so xdg-inferred is skipped
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('run-user-absent-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'shm');
  assert.match(r.base, /^\/dev\/shm\/autopilot-/);
  assert.strictEqual(warnings.length, 0);
});

test('resolveLiveDir: ext4 everywhere ⇒ ~/.autopilot fallback + exactly one warning', () => {
  const bindir = mkTmp('findmnt-ext4-');
  makeFakeFindmnt(bindir, { '*': 'ext4' });
  const warnings = [];
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('run-user-ext4-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'ssd-fallback');
  assert.strictEqual(r.base, path.join(os.homedir(), '.autopilot'));
  assert.strictEqual(warnings.length, 1, 'exactly one warning line');
});

test('resolveLiveDir: findmnt absent ⇒ falls back to /proc/mounts fixture (longest-prefix)', () => {
  const fixtureDir = mkTmp('procmounts-');
  const procMounts = path.join(fixtureDir, 'mounts');
  // Longest-prefix match: /dev/shm is tmpfs, / is ext4. A candidate under /dev/shm/... must
  // resolve to tmpfs via the /dev/shm row, not the root row.
  fs.writeFileSync(procMounts, [
    'rootfs / ext4 rw 0 0',
    'tmpfs /dev/shm tmpfs rw 0 0',
  ].join('\n'));
  const r = resolveLiveDir({
    env: {},
    execFile: execFileNoFindmnt(),
    procMountsPath: procMounts,
    runUserRoot: mkTmp('run-user-proc-'),
    warn: () => {},
  });
  assert.strictEqual(r.source, 'shm');
  assert.match(r.base, /^\/dev\/shm\/autopilot-/);
});

test('resolveLiveDir: findmnt absent + /proc/mounts fixture with no RAM mounts ⇒ ssd-fallback', () => {
  resetSsdFallbackWarningForTests();
  const fixtureDir = mkTmp('procmounts-none-');
  const procMounts = path.join(fixtureDir, 'mounts');
  fs.writeFileSync(procMounts, [
    'rootfs / ext4 rw 0 0',
  ].join('\n'));
  const warnings = [];
  const r = resolveLiveDir({
    env: {},
    execFile: execFileNoFindmnt(),
    procMountsPath: procMounts,
    runUserRoot: mkTmp('run-user-noram-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'ssd-fallback');
  assert.strictEqual(warnings.length, 1);
});

// ---- explicit override is honoured or refused, never silently replaced (mods P1W LIVEDIR) ----
// RED before the fix (recorded 2026-10-05 on w/livedir@297ab2e0): the five tests below this
// banner that mention the override fell through to XDG/shm/ssd instead of honouring/refusing it.

test('resolveLiveDir: ext4 override + tmpfs XDG ⇒ override USED anyway, one warning naming path and reason', () => {
  const bindir = mkTmp('findmnt-mixed-');
  makeFakeFindmnt(bindir, { 'override-dir': 'ext4', 'xdg-dir': 'tmpfs', '*': 'ext4' });
  const overrideDir = mkTmp('override-dir-');
  const xdgParent = mkTmp('xdg-dir-');
  const warnings = [];
  const env = { AUTOPILOT_LIVE_DIR: overrideDir, XDG_RUNTIME_DIR: xdgParent };
  const r = resolveLiveDir({ env, execFile: execFileWithPath(bindir), warn: (m) => warnings.push(m) });
  assert.strictEqual(r.source, 'override');
  assert.strictEqual(r.base, overrideDir);
  assert.strictEqual(warnings.length, 1, 'exactly one warning');
  assert.ok(warnings[0].includes(overrideDir), 'warning names the path');
  assert.match(warnings[0], /not RAM-backed/);
  assert.match(warnings[0], /ext4/, 'warning names the reason (the fstype)');
  assert.deepStrictEqual(fs.readdirSync(xdgParent), [], 'XDG dir untouched');
  // once per process: the same override again does not warn again
  resolveLiveDir({ env, execFile: execFileWithPath(bindir), warn: (m) => warnings.push(m) });
  assert.strictEqual(warnings.length, 1, 'warning is once per process per path');
});

test('resolveLiveDir: override whose mount cannot be resolved ⇒ used + warned (performance, not safety)', () => {
  const bindir = mkTmp('findmnt-none-');
  makeFakeFindmnt(bindir, {}); // exit 1 for every target
  const overrideDir = mkTmp('override-unresolved-');
  const warnings = [];
  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: overrideDir },
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('ru-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'override');
  assert.strictEqual(r.base, overrideDir);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /not RAM-backed/);
});

test('resolveLiveDir: tmpfs override ⇒ used, no warning', () => {
  const bindir = mkTmp('findmnt-tmpfs-ov-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const overrideDir = mkTmp('override-tmpfs-');
  const warnings = [];
  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: overrideDir },
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('ru-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'override');
  assert.strictEqual(warnings.length, 0);
});

test('resolveLiveDir: REAL findmnt, override under os.tmpdir() ⇒ used (skips when tmpdir is RAM-backed)', (t) => {
  let fstype = '';
  try { fstype = execFileSync('findmnt', ['-T', os.tmpdir(), '-o', 'FSTYPE', '-n'], { encoding: 'utf8' }).trim(); } catch { /* no findmnt */ }
  if (fstype === 'tmpfs' || fstype === 'ramfs') { t.skip(`os.tmpdir() is ${fstype} here; the ext4 case needs a disk-backed tmp`); return; }
  const overrideDir = path.join(mkTmp('override-real-'), 'live');
  const xdgParent = mkTmp('xdg-real-');
  const warnings = [];
  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: overrideDir, XDG_RUNTIME_DIR: xdgParent },
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'override');
  assert.strictEqual(r.base, overrideDir);
  assert.ok(fs.statSync(overrideDir).isDirectory(), 'absent override is created');
  assert.strictEqual(fs.statSync(overrideDir).mode & 0o777, 0o700);
  assert.strictEqual(warnings.length, 1);
  assert.deepStrictEqual(fs.readdirSync(xdgParent), [], 'XDG dir untouched');
});

function assertRefused(fn, dirFragment, reasonRe) {
  assert.throws(fn, (e) => {
    assert.strictEqual(e.name, 'LiveDirRefusedError');
    assert.strictEqual(e.code, 'LIVE_DIR_REFUSED');
    assert.ok(e.message.includes(dirFragment), `message names the path: ${e.message}`);
    assert.match(e.message, reasonRe);
    return true;
  });
}

test('resolveLiveDir: symlink override ⇒ FAIL CLOSED (throws), nothing written anywhere else', () => {
  const bindir = mkTmp('findmnt-sym-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' }); // even on tmpfs, a symlink is a safety rejection
  const root = mkTmp('sym-');
  const real = path.join(root, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(root, 'link');
  fs.symlinkSync(real, link);
  const xdgParent = mkTmp('xdg-sym-');
  assertRefused(() => resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: link, XDG_RUNTIME_DIR: xdgParent },
    execFile: execFileWithPath(bindir),
    warn: () => {},
  }), link, /symlink/);
  assert.deepStrictEqual(fs.readdirSync(xdgParent), [], 'XDG dir untouched');
  assert.deepStrictEqual(fs.readdirSync(real), [], 'symlink target untouched');
});

test('resolveLiveDir: dangling-symlink override ⇒ throws too', () => {
  const root = mkTmp('dangling-');
  const link = path.join(root, 'link');
  fs.symlinkSync(path.join(root, 'nowhere'), link);
  assertRefused(() => resolveLiveDir({ env: { AUTOPILOT_LIVE_DIR: link }, runUserRoot: mkTmp('ru-'), warn: () => {} }), link, /symlink/);
  assert.strictEqual(fs.existsSync(path.join(root, 'nowhere')), false, 'nothing created through the link');
});

test('resolveLiveDir: group/other-writable override under a NON-private parent ⇒ throws (unsafe perms)', () => {
  const bindir = mkTmp('findmnt-perm-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const parent = mkTmp('perm-parent-');
  fs.chmodSync(parent, 0o755);
  const cand = path.join(parent, 'live');
  fs.mkdirSync(cand);
  fs.chmodSync(cand, 0o777);
  assertRefused(() => resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: cand }, execFile: execFileWithPath(bindir), runUserRoot: mkTmp('ru-'), warn: () => {},
  }), cand, /unsafe permissions/);
  assert.strictEqual(fs.statSync(cand).mode & 0o777, 0o777, 'mode left as found');
});

test('resolveLiveDir: override that is a file, not a directory ⇒ throws', () => {
  const root = mkTmp('notdir-');
  const f = path.join(root, 'f');
  fs.writeFileSync(f, 'x');
  assertRefused(() => resolveLiveDir({ env: { AUTOPILOT_LIVE_DIR: f }, runUserRoot: mkTmp('ru-'), warn: () => {} }), f, /not a directory/);
});

test('resolveLiveDir: no override ⇒ chain unchanged (xdg tmpfs wins, ext4 override variable empty string is "no override")', () => {
  const bindir = mkTmp('findmnt-noov-');
  makeFakeFindmnt(bindir, { 'xdg-dir': 'tmpfs', '*': 'ext4' });
  const xdgParent = mkTmp('xdg-dir-');
  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: '', XDG_RUNTIME_DIR: xdgParent },
    execFile: execFileWithPath(bindir),
    warn: () => {},
  });
  assert.strictEqual(r.source, 'xdg');
  assert.strictEqual(r.base, path.join(xdgParent, 'autopilot'));
});

test('resolveLiveDir: accepted tmpfs override wins over everything else', () => {
  const bindir = mkTmp('findmnt-override-ok-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const overrideDir = mkTmp('override-ok-');
  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: overrideDir, XDG_RUNTIME_DIR: mkTmp('xdg-unused-') },
    execFile: execFileWithPath(bindir),
    warn: () => {},
  });
  assert.strictEqual(r.source, 'override');
  assert.strictEqual(r.base, overrideDir);
});

test('resolveLiveDir: findmnt PRESENT but rejecting every candidate ⇒ ssd-fallback even when /proc/mounts says tmpfs', () => {
  resetSsdFallbackWarningForTests();
  // Mutant guard (v2.36.2): `notFound` must be true ONLY for ENOENT. A findmnt that runs and
  // says "not a mount point" (exit 1, no '*' default in the fake) must NOT fall back to
  // /proc/mounts — otherwise a /proc/mounts row claiming tmpfs would accept a candidate
  // findmnt already rejected. Every other fake-findmnt rule set here carries a '*' default,
  // which is why the `notFound: true` mutant survived round-2 mutation testing.
  const bindir = mkTmp('findmnt-reject-all-');
  makeFakeFindmnt(bindir, {}); // no '*' ⇒ exit 1 for every target
  const fixtureDir = mkTmp('procmounts-tmpfs-');
  const procMounts = path.join(fixtureDir, 'mounts');
  fs.writeFileSync(procMounts, ['rootfs / ext4 rw 0 0', 'tmpfs /dev/shm tmpfs rw 0 0', 'tmpfs /tmp tmpfs rw 0 0'].join('\n'));
  const warnings = [];
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    procMountsPath: procMounts,
    runUserRoot: mkTmp('run-user-reject-'),
    warn: (m) => warnings.push(m),
  });
  assert.strictEqual(r.source, 'ssd-fallback', 'findmnt ran and rejected ⇒ /proc/mounts must not be consulted');
  assert.strictEqual(warnings.length, 1);
});

test('resolveLiveDir: candidate dir name with shell metacharacters is probed literally, never executed', () => {
  const tmpRoot = mkTmp('injection-');
  const bindir = mkTmp('findmnt-injection-');
  // v2.36.2: always reap — the dir name carries a `$(touch …)` payload and leaked under
  // os.tmpdir() as /tmp/injection-* on every run (review round 2).
  try {
  const marker = path.join(tmpRoot, 'INJECTED_MARKER');
  const overrideDir = path.join(tmpRoot, 'weird-$(touch ' + marker + ')-dir');
  fs.mkdirSync(overrideDir, { recursive: true, mode: 0o700 }); // a literal directory name, no shell involved
  fs.chmodSync(overrideDir, 0o700); // umask may leave 0o075; this case is argv-injection, not mode

  const bin = path.join(bindir, 'findmnt');
  const receipt = path.join(tmpRoot, 'receipt.txt');
  // Records argv[3] (the target) verbatim, then always answers tmpfs.
  fs.writeFileSync(bin, `#!/usr/bin/env node
require('fs').writeFileSync(${JSON.stringify(receipt)}, process.argv[3] || '');
process.stdout.write('tmpfs\\n');
`);
  fs.chmodSync(bin, 0o755);

  const r = resolveLiveDir({
    env: { AUTOPILOT_LIVE_DIR: overrideDir },
    execFile: execFileWithPath(bindir),
    warn: () => {},
  });

  assert.strictEqual(r.source, 'override');
  assert.strictEqual(r.base, overrideDir);
  assert.strictEqual(fs.existsSync(marker), false, 'the injected `touch` must never run');
  assert.strictEqual(fs.readFileSync(receipt, 'utf8'), overrideDir, 'target passed to findmnt literally');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(bindir, { recursive: true, force: true });
  }
});

// ---- sanitizeSessionId: shared vector file ----

test('sanitizeSessionId: shared vector file (writer/reader contract)', () => {
  const vectors = JSON.parse(fs.readFileSync(
    findVectorFile(), 'utf8',
  ));
  assert.ok(vectors.length >= 6, 'vector file should carry at least the 6 spec cases');
  for (const v of vectors) {
    assert.strictEqual(sanitizeSessionId(v.input), v.expected, `vector ${JSON.stringify(v.input)}`);
  }
});

test('sanitizeSessionId: non-string input ⇒ unknown', () => {
  assert.strictEqual(sanitizeSessionId(undefined), 'unknown');
  assert.strictEqual(sanitizeSessionId(null), 'unknown');
  assert.strictEqual(sanitizeSessionId(42), 'unknown');
});

// ---- readLive ----

function writeLiveFile(base, sid, kind, obj) {
  const dir = path.join(base, 'context');
  fs.mkdirSync(dir, { recursive: true });
  const name = kind === 'tasks' ? `${sid}.tasks.json` : `${sid}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
}

test('readLive: fresh main file ⇒ returned', () => {
  const base = mkTmp('live-fresh-');
  const now = Date.parse('2026-09-05T12:00:00Z');
  writeLiveFile(base, 'sid1', 'main', {
    schema_version: 1, session_id: 'sid1', written_at: new Date(now - 1000).toISOString(),
    context_window: { context_window_size: 1000000 },
  });
  const r = readLive(base, 'sid1', { kind: 'main', nowMs: now });
  assert.ok(r);
  assert.strictEqual(r.context_window.context_window_size, 1000000);
});

test('readLive: stale (>120s) ⇒ null', () => {
  const base = mkTmp('live-stale-');
  const now = Date.parse('2026-09-05T12:00:00Z');
  writeLiveFile(base, 'sid1', 'main', {
    schema_version: 1, written_at: new Date(now - 121000).toISOString(),
  });
  assert.strictEqual(readLive(base, 'sid1', { kind: 'main', nowMs: now }), null);
});

test('readLive: exactly at the 120s boundary is fresh, one ms past is stale', () => {
  const base = mkTmp('live-boundary-');
  const now = Date.parse('2026-09-05T12:00:00Z');
  writeLiveFile(base, 'sidA', 'main', { schema_version: 1, written_at: new Date(now - 120000).toISOString() });
  writeLiveFile(base, 'sidB', 'main', { schema_version: 1, written_at: new Date(now - 120001).toISOString() });
  assert.notStrictEqual(readLive(base, 'sidA', { kind: 'main', nowMs: now }), null);
  assert.strictEqual(readLive(base, 'sidB', { kind: 'main', nowMs: now }), null);
});

test('readLive: schema_version 2 ⇒ null', () => {
  const base = mkTmp('live-schema2-');
  writeLiveFile(base, 'sid1', 'main', { schema_version: 2, written_at: new Date().toISOString() });
  assert.strictEqual(readLive(base, 'sid1', { kind: 'main' }), null);
});

test('readLive: missing schema_version ⇒ null', () => {
  const base = mkTmp('live-noschema-');
  writeLiveFile(base, 'sid1', 'main', { written_at: new Date().toISOString() });
  assert.strictEqual(readLive(base, 'sid1', { kind: 'main' }), null);
});

test('readLive: non-integer schema_version ⇒ null', () => {
  const base = mkTmp('live-floatschema-');
  writeLiveFile(base, 'sid1', 'main', { schema_version: 1.5, written_at: new Date().toISOString() });
  assert.strictEqual(readLive(base, 'sid1', { kind: 'main' }), null);
});

test('readLive: missing file ⇒ null', () => {
  const base = mkTmp('live-missing-');
  assert.strictEqual(readLive(base, 'no-such-sid', { kind: 'main' }), null);
});

test('readLive: malformed JSON ⇒ null', () => {
  const base = mkTmp('live-malformed-');
  const dir = path.join(base, 'context');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sid1.json'), '{{{not json');
  assert.strictEqual(readLive(base, 'sid1', { kind: 'main' }), null);
});

test('readLive: wrong session id ⇒ null (no file at that path)', () => {
  const base = mkTmp('live-wrongsid-');
  writeLiveFile(base, 'sid-real', 'main', { schema_version: 1, written_at: new Date().toISOString() });
  assert.strictEqual(readLive(base, 'sid-other', { kind: 'main' }), null);
});

test('readLive: tasks kind reads the .tasks.json file, independent freshness', () => {
  const base = mkTmp('live-tasks-');
  const now = Date.parse('2026-09-05T12:00:00Z');
  writeLiveFile(base, 'sid1', 'tasks', {
    schema_version: 1, written_at: new Date(now - 1000).toISOString(),
    tasks: [{ id: 'a1', tokenCount: 57490, contextWindowSize: 200000 }],
  });
  const r = readLive(base, 'sid1', { kind: 'tasks', nowMs: now });
  assert.ok(r);
  assert.strictEqual(r.tasks[0].id, 'a1');
});

// ---- modelFamily ----

test('resolveLiveDir: XDG unset + existing <runUserRoot>/<uid> ⇒ xdg-inferred before shm', () => {
  const bindir = mkTmp('findmnt-inferred-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const runUserRoot = mkTmp('run-user-inferred-');
  const parent = path.join(runUserRoot, String(process.getuid()));
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot,
    warn: () => {},
  });
  assert.strictEqual(r.source, 'xdg-inferred');
  assert.strictEqual(r.base, path.join(parent, 'autopilot'));
});

test('resolveLiveDir: group bits on private parent are tightened to 0700', () => {
  const bindir = mkTmp('findmnt-group-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const runUserRoot = mkTmp('run-user-group-');
  const parent = path.join(runUserRoot, String(process.getuid()));
  const cand = path.join(parent, 'autopilot');
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  fs.mkdirSync(cand, { mode: 0o770 });
  fs.chmodSync(cand, 0o770);
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot,
    warn: () => {},
  });
  assert.strictEqual(r.source, 'xdg-inferred');
  assert.strictEqual(fs.statSync(cand).mode & 0o777, 0o700);
});

test('resolveLiveDir: production 0775 under private parent accepted and chmod 0700', () => {
  const bindir = mkTmp('findmnt-prod775-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const runUserRoot = mkTmp('run-user-prod775-');
  const parent = path.join(runUserRoot, String(process.getuid()));
  const cand = path.join(parent, 'autopilot');
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  fs.mkdirSync(cand, { mode: 0o775 });
  fs.chmodSync(cand, 0o775);
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot,
    warn: () => {},
  });
  assert.strictEqual(r.source, 'xdg-inferred');
  assert.strictEqual(fs.statSync(cand).mode & 0o777, 0o700);
});

test('resolveLiveDir: 0777 under private parent accepted and chmod 0700', () => {
  const bindir = mkTmp('findmnt-other-');
  makeFakeFindmnt(bindir, { '*': 'tmpfs' });
  const runUserRoot = mkTmp('run-user-other-');
  const parent = path.join(runUserRoot, String(process.getuid()));
  const cand = path.join(parent, 'autopilot');
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.chmodSync(parent, 0o700);
  fs.mkdirSync(cand, { mode: 0o777 });
  fs.chmodSync(cand, 0o777);
  const r = resolveLiveDir({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot,
    warn: () => {},
  });
  assert.strictEqual(r.source, 'xdg-inferred');
  assert.strictEqual(fs.statSync(cand).mode & 0o777, 0o700);
});

test('resolveLiveDir: ssd-fallback warning is once per process', () => {
  // RED at e70241da: AssertionError warnings.length 2 !== 1 (two resolve calls each warned).
  resetSsdFallbackWarningForTests();
  const bindir = mkTmp('findmnt-ssd-once-');
  makeFakeFindmnt(bindir, { '*': 'ext4' });
  const warnings = [];
  const baseOpts = {
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('run-user-ssd-once-'),
    warn: (m) => warnings.push(m),
  };
  const first = resolveLiveDir(baseOpts);
  const second = resolveLiveDir(baseOpts);
  assert.strictEqual(warnings.length, 1, 'ssd-fallback warning is emitted once per process');
  assert.strictEqual(first.source, 'ssd-fallback');
  assert.deepStrictEqual(first, second, 'return value is identical on the suppressed call');
  assert.match(warnings[0], /falling back to ~\/\.autopilot \(SSD\)/);

  // Negative control: a second module instance does not share the dedup flag, so one call each warns twice.
  const loadFresh = () => {
    delete require.cache[require.resolve(LIB)];
    return require(LIB).resolveLiveDir;
  };
  const warnA = [];
  const warnB = [];
  const callFresh = (bucket) => loadFresh()({
    env: {},
    execFile: execFileWithPath(bindir),
    runUserRoot: mkTmp('run-user-ssd-fresh-'),
    warn: (m) => bucket.push(m),
  });
  const freshA = callFresh(warnA);
  const freshB = callFresh(warnB);
  assert.strictEqual(warnA.length, 1);
  assert.strictEqual(warnB.length, 1);
  assert.strictEqual(warnA.length + warnB.length, 2, 'dedup state is not shared across module instances');
  assert.deepStrictEqual(freshA, freshB);
});

test('modelFamily: positive vectors', () => {
  assert.strictEqual(modelFamily('claude-fable-5-1'), 'fable');
  assert.strictEqual(modelFamily('CLAUDE-OPUS-4-8[1m]'), 'opus');
  assert.strictEqual(modelFamily('claude-sonnet-5'), 'sonnet');
});

test('modelFamily: negative vectors ⇒ unknown', () => {
  assert.strictEqual(modelFamily('fable-ish'), 'unknown');
  assert.strictEqual(modelFamily('claude-fable'), 'unknown');
  assert.strictEqual(modelFamily('fable'), 'unknown');
  assert.strictEqual(modelFamily(''), 'unknown');
  assert.strictEqual(modelFamily(undefined), 'unknown');
});
