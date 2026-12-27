'use strict';
// grok-boundary-stale-list.test.js — the list-only obligations of the grok dispatch-start stale
// record lister (Fleet-Task 01MAKYB4TMTV3W1E6EQFZS6BN2), plus the wiring pin. The library never
// deletes: every test asserts its candidates survive the run.
// Rides the L1 node --test pass (hooks/tests/run.sh globs scripts/lib/*.test.js).
// Every scratch root is built under TMPDIR (the suite runner contains L1 temp files there;
// manual runs export TMPDIR to a worktree-local dir because the seat sandbox may keep /tmp
// read-only). --root and --out always point into these temp dirs; nothing here touches the real
// big-tmp root, the real state dir, the real HOME, or any live dispatch.
// Not covered as a non-root account: the own-uid leg (chown needs root) — code review only,
// same note as the library header.
const { test, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LIB = path.join(__dirname, 'grok-boundary-stale-list.js');
// The wiring pin reads the real dispatch script; GBS_HETERO_SH lets a mutation demo point it
// at a doctored copy.
const HETERO = process.env.GBS_HETERO_SH || path.join(__dirname, '..', 'dispatch-hetero.sh');
const ROOTS = [];

function scratchRoot(prefix) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), prefix || 'gbsl-'));
  ROOTS.push(dir);
  return dir;
}
after(() => {
  for (const d of ROOTS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ } }
});

// A record file with the given name, last modified `ageSecsAgo` seconds ago (integer seconds so
// the expected ISO timestamp is exact). Content is always CONTENT_LEN bytes.
const CONTENT = 'strace-ish content\n';
const CONTENT_LEN = Buffer.byteLength(CONTENT);
function makeRecord(root, name, ageSecsAgo) {
  const full = path.join(root, name);
  fs.writeFileSync(full, CONTENT);
  const t = Math.floor(Date.now() / 1000) - ageSecsAgo;
  fs.utimesSync(full, t, t);
  return { full, mtimeSecs: t };
}

function runList(args, env) {
  const r = spawnSync(process.execPath, [LIB, ...args], { encoding: 'utf8', env: env || process.env });
  assert.strictEqual(r.status, 0, `lister exited ${r.status} (want 0): stdout=${r.stdout} stderr=${r.stderr}`);
  assert.strictEqual(r.stdout, '', 'stdout stays empty: it is the dispatch result channel');
  return r;
}

function readList(out) {
  return fs.readFileSync(out, 'utf8');
}

// ── case 1: four stale records (one per extension) are listed, never deleted ─────────────────
test('stale records older than 24h are listed oldest-first with a count line, and every file survives', () => {
  const root = scratchRoot();
  const out = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const made = [
    { rec: makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd', 48 * 3600) }, // oldest
    { rec: makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.pos', 30 * 3600) },
    { rec: makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.part', 26 * 3600) },
    { rec: makeRecord(root, 'dispatch-hetero-grok-boundary-ab12cd.pos.tmp', 25 * 3600) },
  ];
  const r = runList(['--root', root, '--out', out]);
  for (const m of made) assert.ok(fs.existsSync(m.rec.full), `must survive (list-only): ${m.rec.full}`);
  const lines = readList(out).split('\n').filter((l) => l !== '');
  assert.deepStrictEqual(lines, made.map((m) => m.rec.full), 'list holds the four full paths, oldest first, no header');
  assert.match(r.stderr, /listed 4 stale grok boundary record\(s\)/, 'count on stderr');
  assert.ok(r.stderr.includes(`${4 * CONTENT_LEN} bytes total`), `total bytes on stderr: ${r.stderr}`);
  assert.ok(r.stderr.includes(new Date(made[0].rec.mtimeSecs * 1000).toISOString()), `oldest mtime ISO on stderr: ${r.stderr}`);
  assert.ok(r.stderr.includes(root), `root on stderr: ${r.stderr}`);
  assert.ok(r.stderr.includes(out), `list path on stderr: ${r.stderr}`);
  assert.match(r.stderr, /nothing was deleted/, 'the line says nothing was deleted');
});

// ── case 2: fresh, wrong-shaped and symlinked files are not listed and survive ────────────────
test('records younger than 24h, names outside the shape, and symlinks are not listed and survive', () => {
  const root = scratchRoot();
  const out = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const fresh = makeRecord(root, 'dispatch-hetero-grok-boundary-zz9yy8', 3600); // 1 h
  const edge = makeRecord(root, 'dispatch-hetero-grok-boundary-zz9yy9', 23 * 3600 + 59 * 60); // 23h59m
  const odd = [
    makeRecord(root, 'dispatch-hetero-grok-boundary-notes.txt', 48 * 3600), // prose, not the mktemp shape
    makeRecord(root, 'dispatch-hetero-grok-boundary-abc', 48 * 3600), // 3 chars, mktemp XXXXXX is 6
    makeRecord(root, 'dispatch-hetero-grok-boundary-123456.tar.gz', 48 * 3600), // right length, wrong sidecar
  ];
  const outside = scratchRoot('gbsl-outside-');
  const target = path.join(outside, 'precious');
  fs.writeFileSync(target, 'do not touch');
  const t = Math.floor(Date.now() / 1000) - 48 * 3600;
  fs.utimesSync(target, t, t);
  const link = path.join(root, 'dispatch-hetero-grok-boundary-sy1234');
  fs.symlinkSync(target, link);
  fs.lutimesSync(link, t, t);
  const r = runList(['--root', root, '--out', out]);
  for (const m of [fresh, edge, ...odd]) assert.ok(fs.existsSync(m.full), `must survive: ${m.full}`);
  assert.strictEqual(readList(out), '', 'nothing stale: the list is empty');
  assert.strictEqual(r.stderr, '', 'nothing listed: no stderr line');
  assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the symlink itself survives');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'do not touch', 'the target is never touched');
});

// ── case 3: with nothing stale the list is rewritten empty, so no past list survives ──────────
test('a past list does not survive: with nothing stale the list is rewritten empty, silently', () => {
  const root = scratchRoot();
  const out = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const stale = makeRecord(root, 'dispatch-hetero-grok-boundary-pp22qq', 25 * 3600);
  runList(['--root', root, '--out', out]);
  assert.deepStrictEqual(readList(out).split('\n').filter((l) => l !== ''), [stale.full], 'first run lists it');
  fs.rmSync(stale.full); // the test removes its own fixture; the library never does
  const r = runList(['--root', root, '--out', out]);
  assert.strictEqual(readList(out), '', 'the stale list was replaced by an empty file');
  assert.strictEqual(r.stderr, '', 'nothing stale: no stderr line');
});

// ── case 4: a missing or symlinked root lists nothing and leaves the list file untouched ──────
test('a missing root is a silent no-op; a symlinked root lists nothing and rewrites no list', () => {
  const ghost = path.join(scratchRoot('gbsl-ghost-'), 'never-created');
  const out1 = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const r = runList(['--root', ghost, '--out', out1]);
  assert.strictEqual(r.stderr, '', 'a missing root prints nothing');
  assert.ok(!fs.existsSync(out1), 'a missing root rewrites no list');
  const real = scratchRoot('gbsl-realroot-');
  makeRecord(real, 'dispatch-hetero-grok-boundary-rr44ee', 25 * 3600);
  const out2 = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const link = path.join(scratchRoot('gbsl-linkroot-'), 'rootlink');
  fs.symlinkSync(real, link);
  const r2 = runList(['--root', link, '--out', out2]);
  assert.ok(fs.existsSync(path.join(real, 'dispatch-hetero-grok-boundary-rr44ee')), 'records under a symlinked root survive');
  assert.match(r2.stderr, /not a real directory/, 'a symlinked root gets one note');
  assert.ok(!fs.existsSync(out2), 'a symlinked root rewrites no list');
});

// ── case 5: usage errors exit 2 and touch nothing ─────────────────────────────────────────────
test('a usage error exits 2 and lists nothing', () => {
  const root = scratchRoot();
  const out = path.join(scratchRoot('gbsl-out-'), 'stale.list');
  const f = makeRecord(root, 'dispatch-hetero-grok-boundary-uu55ff', 25 * 3600);
  for (const args of [
    ['--root', root, '--max', '5'], // --max is gone: the lister never caps deletions
    ['--root', root, '--proc-root', '/proc'], // --proc-root is gone: no process scan
    ['--root', root, '--age-secs', 'zero'],
    ['--root'],
  ]) {
    const r = spawnSync(process.execPath, [LIB, ...args], { encoding: 'utf8' });
    assert.strictEqual(r.status, 2, `want exit 2 for ${args.join(' ')}: stderr=${r.stderr}`);
    assert.strictEqual(r.stdout, '');
  }
  assert.ok(fs.existsSync(f.full), 'a refused invocation changes nothing');
  assert.ok(!fs.existsSync(out), 'a refused invocation writes no list');
});

// ── case 6: a pre-existing tmp path (planted symlink) fails writeList with EEXIST, nothing touched ──
test('writeList fails with EEXIST when the tmp path already exists, and touches neither target nor list', () => {
  const { writeList } = require('./grok-boundary-stale-list.js');
  const dir = scratchRoot('gbsl-wx-');
  const out = path.join(dir, 'stale.list');
  const victim = path.join(dir, 'precious');
  fs.writeFileSync(victim, 'do not touch');
  const tmp = `${out}.${process.pid}.tmp`;
  fs.symlinkSync(victim, tmp);
  assert.throws(() => writeList(out, []), { code: 'EEXIST' }, 'a pre-existing tmp path must fail with EEXIST');
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'do not touch', 'the symlink target is never touched');
  assert.ok(!fs.existsSync(out), 'no list is written when the tmp write fails');
});

// ── the library source holds no deletion call of any kind ─────────────────────────────────────
test('the library source contains no unlink, rmSync, rmdir or truncate', () => {
  const src = fs.readFileSync(LIB, 'utf8');
  for (const word of ['unlink', 'rmSync', 'rmdir', 'truncate']) {
    assert.ok(!src.includes(word), `the source must not contain ${word}`);
  }
});

// ── the default --out is stateDir()/grok-boundary-stale.list ──────────────────────────────────
test('without --out the list lands in the state dir', () => {
  const root = scratchRoot();
  const state = scratchRoot('gbsl-state-');
  const rec = makeRecord(root, 'dispatch-hetero-grok-boundary-ee77rr', 25 * 3600);
  const r = runList(['--root', root], { ...process.env, AUTOPILOT_STATE_DIR: state });
  const out = path.join(state, 'grok-boundary-stale.list');
  assert.deepStrictEqual(readList(out).split('\n').filter((l) => l !== ''), [rec.full]);
  assert.ok(r.stderr.includes(out), `the stderr line names the default list path: ${r.stderr}`);
});

// ── the wiring: dispatch-hetero.sh lists at grok dispatch start ───────────────────────────────
test('dispatch-hetero.sh lists stale records at grok dispatch start, guarded, before the detach branch', () => {
  const src = fs.readFileSync(HETERO, 'utf8');
  // The function exists, is grok-only, and tolerates any failure of the library. Slice its
  // body by hand (the `${IS_GROK:-0}` brace would break a `[^}]*` regex).
  const defIdx = src.indexOf('grok_boundary_list_stale() {');
  assert.ok(defIdx !== -1, 'no grok_boundary_list_stale function found');
  const endIdx = src.indexOf('\n}\n', defIdx);
  assert.ok(endIdx !== -1, 'the list function never closes');
  const fnBody = src.slice(defIdx, endIdx);
  assert.match(fnBody, /IS_GROK/, 'the lister must be grok-only');
  assert.match(fnBody, /node "\$SELF_DIR\/lib\/grok-boundary-stale-list\.js"/, 'the lister must call the library');
  assert.match(fnBody, /timeout 5 node "\$SELF_DIR\/lib\/grok-boundary-stale-list\.js"/, 'the list call must carry the 5s cap (kbound2)');
  assert.match(fnBody, /\|\| true/, 'the list call must tolerate failure');
  // The call sits at the top level of the dispatch flow, before the detach decision, so it
  // runs exactly once per invocation (the detached child never re-runs the top level). The
  // file holds more than one `if detach_on` branch; the pin means the one right after the call.
  const callIdx = src.indexOf('\ngrok_boundary_list_stale\n');
  assert.ok(callIdx !== -1, 'no top-level grok_boundary_list_stale call found');
  const detachIdx = src.indexOf('if detach_on && [ -n "$LEDGER" ]', callIdx);
  assert.ok(detachIdx !== -1, 'detach branch anchor moved; update this pin');
  assert.ok(callIdx < detachIdx, 'the list must run before the detach branch');
});