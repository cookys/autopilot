'use strict';

/**
 * Tests for scripts/lib/offload-target.js (plan 2026-12-20-ctl-dispatch-offload.md §4 P1):
 * env FLEET_TRAIN_BUILD_HOST wins over operator config dispatch.train_build_host;
 * neither set → null; a set-but-malformed value is a hard error (CLI exit 2), never
 * treated as unset; and the resolver is host-agnostic — it reads no hostname, so no
 * real host name appears in this suite and none is compared.
 *
 * Hermetic: every read pins AUTOPILOT_CONFIG_FILE to a temp fixture or a missing path
 * (lib calls pass the env explicitly; CLI runs get a minimal env), so no run touches
 * the host's real operator config. Test: node --test scripts/lib/offload-target.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIB = path.join(__dirname, 'offload-target.js');
const { resolveTarget, isValidSeatAddress, OffloadTargetError, ENV_NAME, CFG_KEY } = require(LIB);

// Scratch root: the first writable of the repo's usual tmp chain — os.tmpdir() ($TMPDIR or /tmp),
// then the RAM-backed /dev/shm (the repo's own runs-dir fallback, scripts/lib/runtime-paths.js),
// then the fast-disk root (AUTOPILOT_FAST_ROOT, else ~/.config/autopilot/fast-root, else
// /fast/<user>, the chain of lib/fast-tmp.sh). Hosts where the root fs is read-only or full
// still get a suite; normal hosts use plain /tmp exactly as before.
function scratchDir() {
  const cands = [os.tmpdir(), '/dev/shm'];
  const envFr = process.env.AUTOPILOT_FAST_ROOT;
  if (envFr && envFr !== 'off') cands.push(envFr);
  else {
    try {
      const fr = fs.readFileSync(path.join(os.homedir(), '.config', 'autopilot', 'fast-root'), 'utf8').split('\n')[0];
      if (fr && fr !== 'off') cands.push(fr);
    } catch (_e) { /* no fast-root file */ }
    let uname;
    try { uname = os.userInfo().username; } catch (_e) { uname = ''; }
    if (uname) cands.push(path.join('/fast', uname));
  }
  for (const c of cands) {
    try {
      fs.mkdirSync(c, { recursive: true });
      return fs.mkdtempSync(path.join(c, 'offload-target-test-'));
    } catch (_e) { /* not writable here: next candidate */ }
  }
  throw new Error('offload-target test: no writable scratch dir found');
}

const TMP = scratchDir();
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function writeConfig(name, body) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, body);
  return p;
}

// Synthetic seat addresses: no real host name is named or compared anywhere in this suite.
const VALID_A = 'ns-one/buildhost-seat/agent--claude';
const VALID_B = 'ns-two/buildhost-seat/agent--grok';
const NO_CONFIG = path.join(TMP, 'does-not-exist.json');

function runLib(args, extraEnv = {}) {
  const env = { PATH: process.env.PATH, ...extraEnv };
  for (const k of Object.keys(env)) {
    if (k.startsWith('AUTOPILOT_') && env[k] === undefined) delete env[k];
  }
  if (!env.AUTOPILOT_CONFIG_FILE) env.AUTOPILOT_CONFIG_FILE = NO_CONFIG;
  const r = spawnSync(process.execPath, [LIB, ...args], { encoding: 'utf8', env });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ── Source order: env first, config fallback, neither → null ─────────────────

test('env FLEET_TRAIN_BUILD_HOST wins over the operator config', () => {
  const cfg = writeConfig('cfg-b.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  const got = resolveTarget({ env: { [ENV_NAME]: VALID_A, AUTOPILOT_CONFIG_FILE: cfg } });
  assert.deepEqual(got, { target: VALID_A, source: 'env' });
});

test('operator config dispatch.train_build_host is the fallback', () => {
  const cfg = writeConfig('cfg-b.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  const got = resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfg } });
  assert.deepEqual(got, { target: VALID_B, source: 'config' });
});

test('unset everywhere → null (no offload target)', () => {
  assert.deepEqual(resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: NO_CONFIG } }), { target: null, source: null });
  const empty = writeConfig('cfg-empty.json', '{}');
  assert.deepEqual(resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: empty } }), { target: null, source: null });
  const noKey = writeConfig('cfg-nok.json', JSON.stringify({ dispatch: {} }));
  assert.deepEqual(resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: noKey } }), { target: null, source: null });
});

test('empty env value or empty/null config value counts as unset, not malformed', () => {
  const cfg = writeConfig('cfg-null.json', JSON.stringify({ dispatch: { train_build_host: null } }));
  assert.deepEqual(resolveTarget({ env: { [ENV_NAME]: '  ', AUTOPILOT_CONFIG_FILE: cfg } }), { target: null, source: null });
  const cfgEmpty = writeConfig('cfg-emptystr.json', JSON.stringify({ dispatch: { train_build_host: '' } }));
  assert.deepEqual(resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfgEmpty } }), { target: null, source: null });
});

// ── Hard error: a set-but-malformed value is never treated as unset ──────────

test('malformed env value throws and never falls back to a valid config', () => {
  const cfg = writeConfig('cfg-b.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  for (const bad of ['only-two/segments', 'a/b/c/d', 'a//c', '/b/c', 'a/b/', 'a b/c/d', 'a/b/c@session']) {
    assert.throws(
      () => resolveTarget({ env: { [ENV_NAME]: bad, AUTOPILOT_CONFIG_FILE: cfg } }),
      OffloadTargetError, bad);
  }
});

test('malformed config value throws (string, non-string, corrupt file, bad dispatch shape)', () => {
  for (const [name, body] of [
    ['str', JSON.stringify({ dispatch: { train_build_host: 'ns/courier' } })],
    ['num', JSON.stringify({ dispatch: { train_build_host: 123 } })],
    ['obj', JSON.stringify({ dispatch: { train_build_host: { ns: 'a' } } })],
    ['badjson', '{not json'],
    ['dispatch-array', JSON.stringify({ dispatch: [] })],
    ['not-object', '[1,2]'],
  ]) {
    const cfg = writeConfig(`cfg-bad-${name}.json`, body);
    assert.throws(
      () => resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfg } }),
      OffloadTargetError, name);
  }
});

// ── Regression: non-string values are never coerced, never silently unset ────
// target-type-coercion: String(["a/b/c"]) used to pass segment validation and be
// accepted as a valid target; String([]) used to trim to '' and count as unset,
// keeping dispatches local on a malformed declaration.

test('regression: a configured array value hard-errors, never coerced to a target', () => {
  // ["a/b/c"] stringifies to "a/b/c" — the old coercion would have accepted it.
  const cfgArr = writeConfig('cfg-arr.json', JSON.stringify({ dispatch: { train_build_host: ['a/b/c'] } }));
  assert.throws(
    () => resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfgArr } }),
    (err) => err instanceof OffloadTargetError && /not a full seat address/.test(err.message),
    'array config value must be a hard error, not a coerced target');
  // An array that stringifies to a VALID address must still be refused: set-but-non-string.
  const cfgValid = writeConfig('cfg-arr-valid.json', JSON.stringify({ dispatch: { train_build_host: [VALID_A] } }));
  assert.throws(
    () => resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfgValid } }),
    OffloadTargetError,
    'a one-element array holding a valid address is still a non-string, never a target');
  // Empty array: String([]) used to trim to '' and count as unset (silently local);
  // set-but-malformed now hard-errors.
  const cfgEmpty = writeConfig('cfg-arr-empty.json', JSON.stringify({ dispatch: { train_build_host: [] } }));
  assert.throws(
    () => resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfgEmpty } }),
    OffloadTargetError,
    '[] is set-but-malformed, never unset');
});

test('regression: a non-string env value hard-errors, never coerced', () => {
  // Env is string-typed in practice, but a caller passing a non-string env object
  // must get the same hard error as a malformed string — no String() coercion.
  for (const bad of [['a/b/c'], ['ns-one', 'buildhost-seat', 'agent--claude'], [], 123, true]) {
    assert.throws(
      () => resolveTarget({ env: { [ENV_NAME]: bad, AUTOPILOT_CONFIG_FILE: NO_CONFIG } }),
      OffloadTargetError, JSON.stringify(bad));
  }
  // A non-string env value must not fall through to a valid config either.
  const cfg = writeConfig('cfg-envarr.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  assert.throws(
    () => resolveTarget({ env: { [ENV_NAME]: ['a/b/c'], AUTOPILOT_CONFIG_FILE: cfg } }),
    OffloadTargetError,
    'non-string env value hard-errors, never falls back to config');
});

test('regression: an inaccessible operator config is a hard error, not unset', () => {
  // The old existsSync gate returned false for ANY stat failure, so an
  // inaccessible path (parent denying traversal) silently resolved as unset
  // and kept dispatches local. The resolver now reads directly and only
  // ENOENT means unset, so every non-ENOENT failure surfaces as a hard error.
  // Repro: a directory where the config file belongs — readFileSync fails with
  // EISDIR (never ENOENT), which must hard-error, not fall through to unset.
  const asDir = path.join(TMP, 'config-as-dir.json');
  fs.mkdirSync(asDir, { recursive: true });
  assert.throws(
    () => resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: asDir } }),
    (err) => err instanceof OffloadTargetError && /operator config unreadable/.test(err.message),
    'an unreadable config path is a hard error, never treated as unset');
  // Traversal-denied parent: only when this uid can reproduce the denial (non-root;
  // root bypasses permission bits). The point is behavioral, not a pinned uid: a
  // path whose open fails for any reason must throw, never resolve as unset.
  const deniedParent = path.join(TMP, 'denied-parent');
  fs.mkdirSync(deniedParent, { recursive: true });
  const blocked = path.join(deniedParent, 'blocked');
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, 'config.json'), JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  try {
    fs.chmodSync(deniedParent, 0o000);
    const cfgPath = path.join(blocked, 'config.json');
    let outcome;
    try {
      outcome = { ok: true, value: resolveTarget({ env: { AUTOPILOT_CONFIG_FILE: cfgPath } }) };
    } catch (err) {
      outcome = { ok: false, err };
    }
    if (outcome.ok) {
      // Still readable (running as a uid that ignores permission bits): resolution
      // must succeed with the config value, never silently unset.
      assert.deepEqual(outcome.value, { target: VALID_B, source: 'config' });
    } else {
      assert.ok(outcome.err instanceof OffloadTargetError, 'denied config path throws OffloadTargetError');
      assert.match(outcome.err.message, /operator config unreadable/, 'denied config path never reports unset');
    }
  } finally {
    fs.chmodSync(deniedParent, 0o755);
  }
});

test('malformed env value is a hard error in CLI mode (exit 2, message on stderr)', () => {
  const r = runLib([], { [ENV_NAME]: 'a/b/c/d' });
  assert.equal(r.rc, 2);
  assert.match(r.stderr, /not a full seat address ns\/courier\/member/);
  assert.match(r.stderr, /hard error, never treated as unset/);
  assert.equal(r.stdout, '');
});

// ── CLI mode: prints one JSON object, exit 0 ─────────────────────────────────

test('CLI: env set → prints { target, source: "env" } and exits 0', () => {
  const r = runLib([], { [ENV_NAME]: VALID_A });
  assert.equal(r.rc, 0);
  assert.deepEqual(JSON.parse(r.stdout), { target: VALID_A, source: 'env' });
});

test('CLI: config fallback and unset → source "config" / target null', () => {
  const cfg = writeConfig('cfg-cli.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  const r1 = runLib([], { AUTOPILOT_CONFIG_FILE: cfg });
  assert.equal(r1.rc, 0);
  assert.deepEqual(JSON.parse(r1.stdout), { target: VALID_B, source: 'config' });
  const r2 = runLib([]);
  assert.equal(r2.rc, 0);
  assert.deepEqual(JSON.parse(r2.stdout), { target: null, source: null });
});

// ── Segment validation and host-agnosticism ─────────────────────────────────

test('isValidSeatAddress: exactly three seat-addr-shaped segments', () => {
  for (const ok of ['ns/courier/member', 'ns-one/buildhost-seat/agent--claude', 'a.b/c_d/e-f']) {
    assert.ok(isValidSeatAddress(ok), ok);
  }
  for (const bad of ['ns/courier', 'a/b/c/d', 'a//c', '/b/c', 'a/b/', 'a b/c/d', '', 'ns/courier/member@session', 42, null, undefined]) {
    assert.ok(!isValidSeatAddress(bad), String(bad));
  }
});

test('host-agnostic: the module never reads or compares a hostname (engine_exclude precedent)', () => {
  const src = fs.readFileSync(LIB, 'utf8');
  // The code may state the rule in comments, but it must never require the os module or call
  // any .hostname() — the declaration is per-host, the code is host-agnostic.
  assert.doesNotMatch(src, /require\(['"]os['"]\)/);
  assert.doesNotMatch(src, /\.hostname\s*\(/);
  // Same env+config inputs give the same result no matter which host runs them.
  const cfg = writeConfig('cfg-same.json', JSON.stringify({ dispatch: { train_build_host: VALID_B } }));
  assert.deepEqual(
    resolveTarget({ env: { [ENV_NAME]: VALID_A, AUTOPILOT_CONFIG_FILE: cfg } }),
    resolveTarget({ env: { [ENV_NAME]: VALID_A, AUTOPILOT_CONFIG_FILE: cfg } }));
});
