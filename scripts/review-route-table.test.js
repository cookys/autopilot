'use strict';
// review-route-table.test.js — resolve-review-loop.sh reads the hub route table
// (scripts/lib/route-table.js) for the reviewer role: an override reroutes the
// reviewer (first eligible engine), a default row applies only with no repo
// `- override: reviewer` group, an expired row or a missing table keeps today's
// seat with stdout byte-identical, and a stopped engine is never chosen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { mkTestTmp } = require('./lib/test-tmp');

const SCRIPT = path.join(__dirname, 'resolve-review-loop.sh');
const NOW = Date.now();
const ROSTER = [
  '- reviewer_engine: gpt-5.5',
  '- reviewer_runner: codex',
  '- reviewer_effort: high',
  '- implementer_engine: gpt-5.3-codex-spark',
  '- implementer_runner: codex',
  '- implementer_effort: high',
  '- allow_same_runner_dual_seat: on',
  '- verification_author_present: false',
  '',
].join('\n');
const AGY = { runner: 'agy', model: 'gemini-4-neon-high', class: 'cloud' };
const KIMI = { runner: 'kimi', model: 'kimi-x', class: 'cloud' };

function fixture(t) {
  const root = mkTestTmp('review-route-table-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'roster.md'), ROSTER);
  fs.writeFileSync(path.join(root, 'stub.md'), '# stub\n');
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    XDG_STATE_HOME: path.join(root, 'state'),
    TMPDIR: root,
    REVIEW_LOOP_ROSTER_TEMPLATE: path.join(root, 'roster.md'),
    REVIEW_LOOP_CONFIG_OVERRIDE: path.join(root, 'stub.md'),
    AUTOPILOT_TOPOLOGY_FILE: path.join(root, 'no-topology.json'),
    ENGINE_CAPABILITY_DIR: path.join(root, 'cap'),
  };
  const tableFile = path.join(env.XDG_STATE_HOME, 'fleet', 'route-table.json');
  const writeTable = (obj) => {
    fs.mkdirSync(path.dirname(tableFile), { recursive: true });
    fs.writeFileSync(tableFile, JSON.stringify(obj));
  };
  const run = (args = []) => spawnSync('bash', [SCRIPT, ...args], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  return { root, env, writeTable, run };
}

const overrideRow = (engines, { rid = 'rev-1', from = NOW - 3600e3, until = NOW + 3600e3, at = NOW, reason = 'hub 要換' } = {}) =>
  ({ id: rid, role: 'review', seats: ['*'], engines, reason, from, until, at });
const table = (defaults = {}, overrides = []) => ({ schema: 'route.v1', defaults, overrides });

test('override: --field reviewer_engine returns the rerouted engine, JSON carries the id', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([AGY])]));
  const field = f.run(['--field', 'reviewer_engine']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout.trim(), 'gemini-4-neon-high');
  assert.match(field.stderr, /模型來源=表（暫時改派 rev-1/);
  const out = f.run();
  assert.equal(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.equal(j.reviewer_engine, 'gemini-4-neon-high');
  assert.equal(j.reviewer_runner, 'agy');
  assert.equal(j.reviewer_effort, 'high', 'effort is preserved');
  assert.equal(j.reviewer_endpoint, '');
  assert.match(String(j.model_source), /模型來源=表（暫時改派 rev-1/);
});

test('no table file: stdout is the configured seat, no model_source field', t => {
  const f = fixture(t);
  const out = f.run();
  assert.equal(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.equal(j.reviewer_engine, 'gpt-5.5');
  assert.equal(j.reviewer_runner, 'codex');
  assert.equal('model_source' in j, false);
  assert.match(out.stderr, /模型來源=備援（讀不到）/);
});

test('table with only another role: same configured seat, fallback note', t => {
  const f = fixture(t);
  f.writeTable(table({ 'impl-S': [AGY] }));
  const out = f.run();
  assert.equal(out.status, 0, out.stderr);
  const j = JSON.parse(out.stdout);
  assert.equal(j.reviewer_engine, 'gpt-5.5');
  assert.equal('model_source' in j, false);
  assert.match(out.stderr, /模型來源=備援（沒設定）/);
});

test('expired override: original seat, fallback note', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([AGY], { from: NOW - 7200e3, until: NOW - 3600e3, at: NOW - 7200e3 })]));
  const field = f.run(['--field', 'reviewer_engine']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout.trim(), 'gpt-5.5');
  assert.match(field.stderr, /模型來源=備援（改派 rev-1 已過期，到 \S+，hub 要換）/);
});

test('a stopped engine (kimi) is never chosen; next eligible engine wins', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([KIMI, AGY])]));
  const field = f.run(['--field', 'reviewer_engine']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout.trim(), 'gemini-4-neon-high');
});

test('all engines stopped: original seat kept', t => {
  const f = fixture(t);
  f.writeTable(table({}, [overrideRow([KIMI])]));
  const field = f.run(['--field', 'reviewer_engine']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout.trim(), 'gpt-5.5');
  assert.match(field.stderr, /模型來源=備援/);
});

test('default row reroutes when no repo reviewer override group exists', t => {
  const f = fixture(t);
  f.writeTable(table({ review: [AGY] }));
  const field = f.run(['--field', 'reviewer_engine']);
  assert.equal(field.status, 0, field.stderr);
  assert.equal(field.stdout.trim(), 'gemini-4-neon-high');
  assert.match(field.stderr, /模型來源=表（預設）/);
});

test('deriveEndpoint re-derives from the selected model even when orig runner matches', () => {
  const { deriveEndpoint } = require('./lib/review-route-apply');
  assert.equal(deriveEndpoint('cc-shim', 'qwen3-max', { runner: 'cc-shim', endpoint: 'glm' }), 'qwen_local');
  assert.equal(deriveEndpoint('anthropic-compatible', 'glm-5', { runner: 'anthropic-compatible', endpoint: 'qwen_local' }), 'glm');
  assert.equal(deriveEndpoint('codex', 'qwen3-max', { runner: 'codex', endpoint: 'glm' }), '');
  assert.equal(deriveEndpoint('cc-shim', 'unknown-model', { runner: 'cc-shim', endpoint: 'glm' }), '');
});

test('cn_models: deny — a rerouted Chinese-family engine is refused; allow takes it', t => {
  const cn = { runner: 'codex', model: 'qwen3.8-max', class: 'cloud' };
  for (const [knob, want] of [['allow', 'qwen3.8-max'], ['deny', 'gpt-5.5']]) {
    const f = fixture(t);
    fs.appendFileSync(path.join(f.root, 'roster.md'), `- cn_models: ${knob}\n`);
    f.writeTable(table({}, [overrideRow([cn])]));
    const field = f.run(['--field', 'reviewer_engine']);
    assert.equal(field.status, 0, field.stderr);
    assert.equal(field.stdout.trim(), want, `${knob}: ${field.stderr}`);
  }
});
