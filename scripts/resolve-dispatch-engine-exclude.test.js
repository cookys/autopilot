'use strict';

/**
 * Tests for the operator engine-exclusion list (dispatch.engine_exclude) read by
 * scripts/lib/engine-exclude.js and applied by scripts/resolve-dispatch.sh.
 * Run: node --test scripts/resolve-dispatch-engine-exclude.test.js
 *
 * Negative control first (red baseline): with no list set, the kimi project-override
 * row emits kimi — the host that must not try kimi is real in this fixture. Then the
 * fix: with the list set, resolve's result never contains kimi.
 *
 * Hermetic: every run pins AUTOPILOT_CONFIG_FILE (never the host's real operator
 * config), AUTOPILOT_LOCAL_FIRST=0 (no local probe), AUTOPILOT_POOL_MECH_ROUTE=0
 * (no pool/load route, no fleet call) and MODEL_ROUTING_CONFIG_OVERRIDE.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');
const LIB = path.join(ROOT, 'scripts', 'lib', 'engine-exclude.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-exclude-test-'));
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function writeFixture(name, body) {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, body);
  return p;
}

const KIMI_ROW_CONFIG = writeFixture('override-kimi.md',
  '| Role | Model | Mode |\n|------|-------|------|\n| implementer | kimi-code/kimi-for-coding | default |\n');
const NO_ROW_CONFIG = writeFixture('override-empty.md', '| Role | Model | Mode |\n|------|-------|------|\n');
const EMPTY_CFG = writeFixture('cfg-empty.json', '{}\n');
const KIMI_CFG = writeFixture('cfg-kimi.json',
  JSON.stringify({ dispatch: { engine_exclude: ['kimi'] } }) + '\n');
const GLIMMER_CFG = writeFixture('cfg-glimmer.json',
  JSON.stringify({ dispatch: { engine_exclude: ['glimmer-1.5'] } }) + '\n');

// Strip ambient host variables that could shift the chain before the paths under
// test (a private lane would refuse the kimi row at the private-model-ok gate; a
// pool account would pool-route first).
const STRIP = ['AUTOPILOT_LANE', 'AUTOPILOT_ACCOUNT', 'CLAUDE_CONFIG_DIR',
  'AUTOPILOT_POOL_MECH_ROUTE_CONFIG', 'AUTOPILOT_QUOTA_JSON_FILE', 'AUTOPILOT_MECH_ROUTE_EXCLUDE'];
function hermeticEnv(extra) {
  const env = { ...process.env };
  for (const k of STRIP) delete env[k];
  return { ...env, ...extra };
}

function run(args, extraEnv = {}) {
  const r = spawnSync('bash', [RESOLVE, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: hermeticEnv({
      AUTOPILOT_LOCAL_FIRST: '0',
      AUTOPILOT_POOL_MECH_ROUTE: '0',
      MODEL_ROUTING_CONFIG_OVERRIDE: NO_ROW_CONFIG,
      ...extraEnv,
    }),
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function lastJson(text) {
  const line = text.trim().split(/\n/).reverse().find((l) => l.trim().startsWith('{'));
  return line ? JSON.parse(line) : null;
}

function lib(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [LIB, ...args], {
    encoding: 'utf8',
    env: hermeticEnv({ AUTOPILOT_CONFIG_FILE: KIMI_CFG, ...extraEnv }),
  });
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ── Negative control (red baseline): no list -> kimi IS the resolved seat ────

test('negative control: without a list the kimi override row emits kimi', () => {
  const got = run(['--role', 'implementer'], {
    MODEL_ROUTING_CONFIG_OVERRIDE: KIMI_ROW_CONFIG,
    AUTOPILOT_CONFIG_FILE: EMPTY_CFG,
  });
  assert.equal(got.rc, 0);
  const seat = lastJson(got.stdout);
  assert.equal(seat.source, 'project');
  assert.match(seat.model, /kimi/i);
});

test('missing config file means no exclusions', () => {
  const got = run(['--role', 'implementer'], {
    MODEL_ROUTING_CONFIG_OVERRIDE: KIMI_ROW_CONFIG,
    AUTOPILOT_CONFIG_FILE: path.join(TMP, 'does-not-exist.json'),
  });
  assert.equal(got.rc, 0);
  assert.match(lastJson(got.stdout).model, /kimi/i);
});

// ── The fix: list set -> resolve's result never contains kimi ────────────────

test('exclusion list set: resolve result contains no kimi; the override row falls through', () => {
  const got = run(['--role', 'implementer'], {
    MODEL_ROUTING_CONFIG_OVERRIDE: KIMI_ROW_CONFIG,
    AUTOPILOT_CONFIG_FILE: KIMI_CFG,
  });
  assert.equal(got.rc, 0);
  assert.doesNotMatch(got.stdout, /kimi/i);
  const seat = lastJson(got.stdout);
  assert.equal(seat.source, 'default');
  assert.equal(seat.model, 'glimmer-1.5');
  assert.match(got.stderr, /excluded engine/i);
});

test('exclusion list set: excluded default seat exits 3 with a reason (legacy and tree)', () => {
  for (const args of [['--role', 'implementer'], ['--role', 'implementer', '--tree']]) {
    const got = run(args, { AUTOPILOT_CONFIG_FILE: GLIMMER_CFG });
    assert.equal(got.rc, 3, args.join(' '));
    assert.match(got.stderr, /engine_excluded/, args.join(' '));
    assert.doesNotMatch(got.stdout, /kimi|glimmer/i, args.join(' '));
  }
});

test('explicit --engine is not filtered (documented boundary)', () => {
  // The glimmer row reads its gateway URL from url_env; a sink URL is enough
  // for the resolve-time readiness check (no network call happens here).
  const got = run(['--role', 'implementer', '--engine', 'glimmer-1.5'], {
    AUTOPILOT_CONFIG_FILE: GLIMMER_CFG,
    AUTOPILOT_ENDPOINT_LLMGW_URL: 'http://127.0.0.1:9/v1',
  });
  assert.equal(got.rc, 0);
  assert.equal(lastJson(got.stdout).model, 'glimmer-1.5');
});

// ── Hard error: a malformed list is never silently ignored ───────────────────

test('malformed exclusion list fails closed (exit 2)', () => {
  const notArray = writeFixture('cfg-notarray.json',
    JSON.stringify({ dispatch: { engine_exclude: 'kimi' } }) + '\n');
  const got = run(['--role', 'implementer'], {
    MODEL_ROUTING_CONFIG_OVERRIDE: KIMI_ROW_CONFIG,
    AUTOPILOT_CONFIG_FILE: notArray,
  });
  assert.equal(got.rc, 2);
  assert.match(got.stderr, /malformed/);
  const badJson = writeFixture('cfg-badjson.json', '{not json');
  const got2 = run(['--role', 'implementer'], { AUTOPILOT_CONFIG_FILE: badJson });
  assert.equal(got2.rc, 2);
});

// ── Matching semantics (lib unit) ────────────────────────────────────────────

test('check: kimi retires kimi spellings, runner and engine, not other engines', () => {
  for (const args of [
    ['--model', 'kimi-code/kimi-for-coding'],
    ['--model', 'kimi-for-coding'],
    ['--model', 'kimi-code-k3'],
    ['--model', 'kimi'],
    ['--runner', 'kimi'],
    ['--engine', 'kimi'],
    ['--model', 'grok-4.7', '--runner', 'kimi'],
  ]) assert.equal(lib(['check', ...args]).rc, 0, args.join(' '));
  for (const args of [
    ['--model', 'grok-4.7', '--runner', 'grok'],
    ['--model', 'Qwen4-35B-A3B', '--runner', 'cc-shim', '--endpoint', 'qwen4_35b_local'],
    ['--model', 'glm-5.3'],
    ['--model', 'MiniMax-M3.1-Flash'],
  ]) assert.equal(lib(['check', ...args]).rc, 1, args.join(' '));
});

test('check: endpoint matching is exact, not boundary', () => {
  assert.equal(lib(['check', '--endpoint', 'kimi']).rc, 0);
  assert.equal(lib(['check', '--endpoint', 'kimi-local']).rc, 1);
});

test('check: boundary rule — a digit continuation is not a boundary, -// is', () => {
  const qwenOnly = writeFixture('cfg-qwen-only.json',
    JSON.stringify({ dispatch: { engine_exclude: ['qwen'] } }) + '\n');
  // qwen4-... : "qwen" is followed by a digit, not -// -> no match.
  assert.equal(lib(['check', '--model', 'qwen4-35b-a3b'], { AUTOPILOT_CONFIG_FILE: qwenOnly }).rc, 1);
  // qwen-local / qwen/code : the -// boundary matches.
  assert.equal(lib(['check', '--model', 'qwen-local'], { AUTOPILOT_CONFIG_FILE: qwenOnly }).rc, 0);
  assert.equal(lib(['check', '--model', 'qwen/code'], { AUTOPILOT_CONFIG_FILE: qwenOnly }).rc, 0);
});

test('check --json reads the seat object; bad seat input is exit 2', () => {
  assert.equal(lib(['check', '--json', JSON.stringify({ model: 'kimi-for-coding', runner: 'kimi' })]).rc, 0);
  assert.equal(lib(['check', '--json', JSON.stringify({ model: 'grok-4.7', runner: 'grok' })]).rc, 1);
  assert.equal(lib(['check', '--json', '[1,2]']).rc, 2);
  assert.equal(lib(['check', '--json', 'not json']).rc, 2);
  assert.equal(lib(['check']).rc, 2);
});

test('list: empty config prints nothing; entries print one per line', () => {
  assert.equal(lib(['list'], { AUTOPILOT_CONFIG_FILE: EMPTY_CFG }).stdout, '');
  assert.equal(lib(['list']).stdout.trim(), 'kimi');
  assert.equal(lib(['list'], { AUTOPILOT_CONFIG_FILE: path.join(TMP, 'nope.json') }).rc, 0);
});

test('malformed entries fail closed in the lib', () => {
  const bad = writeFixture('cfg-entry-bad.json',
    JSON.stringify({ dispatch: { engine_exclude: ['kimi*', 'a b', ''] } }) + '\n');
  assert.equal(lib(['list'], { AUTOPILOT_CONFIG_FILE: bad }).rc, 2);
  const badShape = writeFixture('cfg-dispatch-shape.json',
    JSON.stringify({ dispatch: [] }) + '\n');
  assert.equal(lib(['list'], { AUTOPILOT_CONFIG_FILE: badShape }).rc, 2);
});