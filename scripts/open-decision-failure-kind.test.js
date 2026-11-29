'use strict';
require('./lib/test-git-env');
// Delivery failures are told apart (PM 01M85R084V ruling A): env (nothing reached the peer) vs rejected (the peer or hub refused).
const test = require('node:test');
const assert = require('node:assert');
const { receiptLine, failureKind } = require('./open-decision.js');

const ENV = ['no fleet binary', 'spawnSync fleet ETIMEDOUT', 'fleet send exit 1: hub unreachable', 'fleet send exit 1: connect ECONNREFUSED /run/fleet.sock', 'hook_budget'];
const REJECTED = ['fleet send exit 1: not_assignee', 'fleet send exit 2: no output', 'fleet send exit 0 but stdout is not JSON', 'fleet send exit 0 but the output has no ok:true + message_id'];

test('env failures are classified env', () => { for (const e of ENV) assert.strictEqual(failureKind(e), 'env', e); });
test('refusals are classified rejected', () => { for (const e of REJECTED) assert.strictEqual(failureKind(e), 'rejected', e); });

test('the 未送達 line prints the kind for each', () => {
  const line = (error) => receiptLine({ status: 'failed', id: 'd-12345678', executor: 'ns/c/m', error, attempts: 1 });
  assert.match(line(ENV[0]), /\[環境類\]/);
  assert.match(line(REJECTED[0]), /\[對方拒收類\]/);
});

test('redeliver --classify counts parked cards by kind and sends nothing', () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const cp = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odfk-'));
  cp.spawnSync('git', ['init', '-q', dir]);
  const od = path.join(__dirname, 'open-decision.js');
  const env = { ...process.env, HOME: dir, AUTOPILOT_STATE_DIR: path.join(dir, 'state'), FLEET_BIN: '/nonexistent/fleet' };
  const r = cp.spawnSync('node', [od, 'redeliver', '--classify', '--cwd', dir], { encoding: 'utf8', env });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /pending_dispatch cards: 0; 環境類 0; 對方拒收類 0/);
});
