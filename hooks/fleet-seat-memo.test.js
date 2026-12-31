'use strict';
// A failed whoami lookup must not be memoized: the next call for the same session retries and sees the recovered courier.
require('../scripts/lib/test-tmp').isolateTmp('fsm-');
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const ftPath = require.resolve(path.join(__dirname, '..', 'scripts', 'lib', 'fleet-task.js'));
const real = require(ftPath);
let answer = { ok: false };
require.cache[ftPath].exports = { ...real, whoamiSession: () => answer, ownerAddress: () => '' };
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');

test('failed lookup is retried; a real answer is memoized', () => {
  for (const k of ['FLEET_ADDRESS', 'AUTOPILOT_FLEET_ADDRESS']) delete process.env[k];
  process.env.CLAUDE_CODE_SESSION_ID = 'memo-test-session';
  process.env.XDG_RUNTIME_DIR = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'fsm-'));
  assert.strictEqual(resolveFleetSeat({}), '', 'courier down: no answer');
  answer = { ok: true, address: 'ns/courier/pm--claude' };
  assert.strictEqual(resolveFleetSeat({}), 'pm', 'courier back: retried, not pinned to the failed lookup');
  answer = { ok: false };
  assert.strictEqual(resolveFleetSeat({}), 'pm', 'a real answer stays memoized');
});
