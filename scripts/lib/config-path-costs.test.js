'use strict';
// config-path.js cost ledger paths: the default ledger lives outside the Claude config dir; a legacy
// <config dir>/metrics/costs.jsonl is merged by readers only when cost-ledgers.list registered it.
require('./test-tmp').isolateTmp('cpc-');
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { costsFileOf, costsFilesOf, legacyCostsFileOf, registerLedger } = require('./config-path.js');
const { sumTodayTierSpend, createTierSpendReader } = require('./brain-spend.js');
const { createCostReader } = require('../../src/status/runs-watch.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'costs-path-'));
const hash12 = (dir) => crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 12);

test('default ledger without CLAUDE_CONFIG_DIR is <state>/autopilot/costs/default.jsonl', () => {
  const home = tmp();
  assert.strictEqual(costsFileOf({ env: {}, home }), path.join(home, '.local', 'state', 'autopilot', 'costs', 'default.jsonl'));
  assert.strictEqual(costsFileOf({ env: { CLAUDE_CONFIG_DIR: '' }, home }), path.join(home, '.local', 'state', 'autopilot', 'costs', 'default.jsonl'));
  const state = path.join(home, 'st');
  assert.strictEqual(costsFileOf({ env: { XDG_STATE_HOME: state }, home }), path.join(state, 'autopilot', 'costs', 'default.jsonl'));
});

test('default ledger with CLAUDE_CONFIG_DIR is p-<12 hex of sha256(resolved dir)>.jsonl, never under the config dir', () => {
  const home = tmp();
  const cfg = path.join(home, 'prof');
  const f = costsFileOf({ env: { CLAUDE_CONFIG_DIR: cfg }, home });
  assert.strictEqual(f, path.join(home, '.local', 'state', 'autopilot', 'costs', `p-${hash12(cfg)}.jsonl`));
  assert.strictEqual(f.startsWith(cfg + path.sep), false);
  assert.strictEqual(costsFileOf({ env: { CLAUDE_CONFIG_DIR: cfg + '/' }, home }), f);
});

test('AUTOPILOT_COSTS_FILE wins and names exactly one file', () => {
  const home = tmp();
  const env = { AUTOPILOT_COSTS_FILE: path.join(home, 'x.jsonl'), CLAUDE_CONFIG_DIR: path.join(home, 'prof') };
  registerLedger(path.resolve(legacyCostsFileOf({ env, home })), { env, home });
  assert.strictEqual(costsFileOf({ env, home }), env.AUTOPILOT_COSTS_FILE);
  assert.deepStrictEqual(costsFilesOf({ env, home }), [env.AUTOPILOT_COSTS_FILE]);
});

test('costsFilesOf adds the legacy ledger only when cost-ledgers.list registered it', () => {
  const home = tmp();
  const cfg = path.join(home, 'prof');
  const env = { CLAUDE_CONFIG_DIR: cfg };
  const legacy = path.join(cfg, 'metrics', 'costs.jsonl');
  const primary = costsFileOf({ env, home });
  assert.deepStrictEqual(costsFilesOf({ env, home }), [primary]);
  registerLedger(legacy, { env, home });
  assert.deepStrictEqual(costsFilesOf({ env, home }), [primary, legacy]);
  // the writer registering its new path does not duplicate anything
  registerLedger(primary, { env, home });
  assert.deepStrictEqual(costsFilesOf({ env, home }), [primary, legacy]);
});

test('readers merge a listed legacy ledger and the new one, each row counted once', () => {
  const home = tmp();
  const cfg = path.join(home, 'prof');
  const env = { CLAUDE_CONFIG_DIR: cfg, HOME: home };
  const legacy = path.join(cfg, 'metrics', 'costs.jsonl');
  const primary = costsFileOf({ env, home });
  const ts = new Date().toISOString();
  const row = (session, usd) => `${JSON.stringify({ ts, session, model: 'claude-opus-4-6', cost_usd: usd })}\n`;
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.mkdirSync(path.dirname(primary), { recursive: true });
  fs.writeFileSync(legacy, row('old', 2));
  fs.writeFileSync(primary, row('new', 3));
  const tiers = new Set(['brain']);

  // not listed: the legacy ledger is not read
  assert.strictEqual(createCostReader(env).summary(Date.now(), []).host_today_usd, 3);
  assert.strictEqual(sumTodayTierSpend(costsFilesOf({ env, home }), tiers), 3);

  registerLedger(legacy, { env, home });
  registerLedger(primary, { env, home });
  const files = costsFilesOf({ env, home });
  assert.deepStrictEqual(files, [primary, legacy]);
  assert.strictEqual(createCostReader(env).summary(Date.now(), []).host_today_usd, 5);
  assert.strictEqual(sumTodayTierSpend(files, tiers), 5);
  const r = createTierSpendReader(files).read();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.todaySpend(tiers), 5);
  // a session split across both ledgers sums, and a second summary does not double it
  fs.appendFileSync(legacy, row('new', 1));
  const reader = createCostReader(env);
  const first = reader.summary(Date.now(), ['new', 'old']);
  const second = reader.summary(Date.now(), ['new', 'old']);
  assert.strictEqual(first.sessions.new.session_usd, 4);
  assert.deepStrictEqual(second, { ...first, host_today_as_of: second.host_today_as_of, sessions: { new: { session_usd: 4, as_of: second.host_today_as_of }, old: { session_usd: 2, as_of: second.host_today_as_of } } });
  assert.strictEqual(second.host_today_usd, 6);
});
