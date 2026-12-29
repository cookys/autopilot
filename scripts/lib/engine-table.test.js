'use strict';

/**
 * Tests for scripts/lib/engine-table.js — the engine dispatch table
 * (引擎派工表, Fleet-Task 01MB00Q4N1XYQC8Z3HES2QKA5Y).
 * Run: node scripts/lib/engine-table.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RUNNER_FAMILY,
  REVIEWER_FAMILY_EXCLUDE,
  normRunner,
  isClaudeModel,
  engineFamilyOf,
  buildEngineTable,
  engineOrderRank,
  isEngineAvailable,
} = require('./engine-table.js');

// --- the ordering table ---------------------------------------------------------------------

test('buildEngineTable: non-string models are dropped and never take part in the ordering', () => {
  const pools = {
    ok: { key: 'ok', runner: 'grok', model: 'grok-4.7' },
    nul: { key: 'nul', runner: 'x', model: null },
    num: { key: 'num', runner: 'x', model: 42 },
    obj: { key: 'obj', runner: 'x', model: {} },
    arr: { key: 'arr', runner: 'x', model: [] },
    bool: { key: 'bool', runner: 'x', model: true },
    missing: { key: 'missing', runner: 'x' },
  };
  const table = buildEngineTable(pools);
  // Second-round review rule: a non-string model is dropped outright — the key
  // never appears in the order, no row is built for it.
  assert.deepEqual(table.order, ['ok']);
  assert.deepEqual(table.rows.map((r) => r.key), ['ok']);
  assert.deepEqual([...table.byKey.keys()], ['ok']);
});

test('buildEngineTable: rows keep first-seen pool order; order de-duplicates engine keys', () => {
  const pools = {
    'grok-cli': { key: 'grok', runner: 'grok', model: 'grok-4.7' },
    'grok-cli(alias 2)': { key: 'grok', runner: 'grok', model: 'grok-4.7' },
    glm: { key: 'glm', runner: 'cc-shim', endpoint: 'glm', model: 'glm-5.3' },
    junk: 'not-an-object',
    nokey: { runner: 'x', model: 'm' },
    emptykey: { key: '', runner: 'x', model: 'm' },
  };
  const table = buildEngineTable(pools);
  assert.deepEqual(table.order, ['grok', 'glm']);
  // Both grok alias entries are rows (the caller de-duplicates by key); the
  // junk / keyless / empty-key entries are skipped.
  assert.deepEqual(table.rows.map((r) => r.name), ['grok-cli', 'grok-cli(alias 2)', 'glm']);
  assert.equal(table.byKey.get('grok').name, 'grok-cli', 'first-seen entry wins byKey');
  assert.equal(table.rows[2].entry.endpoint, 'glm', 'rows carry the full pool entry');
});

test('buildEngineTable: an empty-string model is still a string and stays in the table', () => {
  const table = buildEngineTable({ seat: { key: 'seat', runner: 'x', model: '' } });
  assert.deepEqual(table.order, ['seat']);
});

test('buildEngineTable: unusable input yields an empty table, never a throw', () => {
  for (const input of [null, undefined, [], 'pools', 42]) {
    const table = buildEngineTable(input);
    assert.deepEqual(table.order, []);
    assert.deepEqual(table.rows, []);
    assert.equal(table.byKey.size, 0);
  }
});

test('engineOrderRank: listed keys rank by position; keys the list never heard of rank last', () => {
  const order = ['agy', 'grok', 'glm'];
  assert.equal(engineOrderRank('agy', order), 0);
  assert.equal(engineOrderRank('grok', order), 1);
  assert.equal(engineOrderRank('glm', order), 2);
  assert.equal(engineOrderRank('codex', order), Infinity);
  assert.equal(engineOrderRank('agy', null), Infinity, 'a non-list order ranks nothing');
  assert.equal(engineOrderRank(undefined, order), Infinity);
});

test('isEngineAvailable: the role allowlist minus the exclusions decides availability', () => {
  const roles = { implementer: ['agy', 'grok', 'kimi'], reviewer: ['agy'] };
  const excluded = new Set(['kimi']);
  assert.equal(isEngineAvailable('agy', { roles, role: 'implementer', excluded }), true);
  assert.equal(isEngineAvailable('kimi', { roles, role: 'implementer', excluded }), false, 'excluded');
  assert.equal(isEngineAvailable('codex', { roles, role: 'implementer', excluded }), false, 'not in the role list');
  assert.equal(isEngineAvailable('agy', { roles, role: 'author', excluded }), false, 'role list absent');
  assert.equal(isEngineAvailable('', { roles, role: 'implementer', excluded }), false);
  assert.equal(isEngineAvailable(null, { roles, role: 'implementer', excluded }), false);
  assert.equal(isEngineAvailable(7, { roles, role: 'implementer', excluded }), false);
});

// --- the moved classification knowledge -------------------------------------------------------

test('normRunner: codex-cli normalizes to codex; non-strings are empty', () => {
  assert.equal(normRunner('codex-cli'), 'codex');
  assert.equal(normRunner(' codex '), 'codex');
  assert.equal(normRunner('agy'), 'agy');
  assert.equal(normRunner(42), '');
  assert.equal(normRunner(undefined), '');
});

test('isClaudeModel: claude-family models only', () => {
  assert.equal(isClaudeModel('claude-opus-5-5-medium'), true);
  assert.equal(isClaudeModel('claude'), true);
  assert.equal(isClaudeModel('gemini-helium-low'), false);
  assert.equal(isClaudeModel(''), false);
  assert.equal(isClaudeModel(null), false);
});

test('RUNNER_FAMILY: the runner -> engine classification map', () => {
  assert.equal(RUNNER_FAMILY.codex, 'codex');
  assert.equal(RUNNER_FAMILY.opencode, 'opencode-go');
  assert.equal(RUNNER_FAMILY.pi, 'minimax', 'the pi runner drives the MiniMax account');
  assert.equal(RUNNER_FAMILY.qoder, 'qoder-cn');
});

test('REVIEWER_FAMILY_EXCLUDE: agy and agyclaude are different families', () => {
  assert.deepEqual([...REVIEWER_FAMILY_EXCLUDE.agy], ['agy']);
  assert.deepEqual([...REVIEWER_FAMILY_EXCLUDE.glm], ['glm']);
  assert.deepEqual([...REVIEWER_FAMILY_EXCLUDE.agyclaude], ['agyclaude']);
});

test('engineFamilyOf: runner-level classification (moved from pace-select.js)', () => {
  const pools = {
    grok: { key: 'grok', runner: 'grok', model: 'grok-4.7' },
    'deepseek-seat': { key: 'deepseek-flash', runner: 'opencode', model: 'deepseek-flash' },
  };
  assert.equal(engineFamilyOf({ runner: 'codex', model: 'gpt-6.1-astra' }, pools), 'codex');
  assert.equal(engineFamilyOf({ runner: 'codex', model: 'gpt-6.1-terra' }, pools), 'codex');
  assert.equal(engineFamilyOf({ runner: 'agy', model: 'gemini-helium-low' }, pools), 'agy');
  assert.equal(engineFamilyOf({ runner: 'agy', model: 'claude-opus-5-5-medium' }, pools), 'agyclaude');
  assert.equal(engineFamilyOf({ runner: 'local', model: 'glimmer-1.5' }, pools), 'local');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'qwen_local', model: 'qwen4-a3b' }, pools), 'local');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'glm', model: 'glm-5.3' }, pools), 'glm');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M4' }, pools), 'minimax');
  assert.equal(engineFamilyOf({ runner: 'cc-shim', model: 'x' }, pools), 'unknown_engine', 'shim without endpoint');
  assert.equal(engineFamilyOf({ runner: 'mystery', model: 'mystery-1' }, pools), 'unknown_engine');
  assert.equal(engineFamilyOf({ runner: '', model: '' }, pools), 'unknown_engine');
  assert.equal(engineFamilyOf(null), 'unknown_engine');
  // One runner can serve several engines: the pool table names the key.
  assert.equal(engineFamilyOf({ runner: 'opencode', model: 'deepseek-flash' }, pools), 'deepseek-flash');
});