'use strict';
// F8 (r8 loop g1): a breaker probe cut at its 500 ms cap must reopen the breaker soft, not hard: a slow but alive hub
// (answers in ~800 ms) would otherwise be locked out for good by decision-recall / fleet-task-ref probes.
require('./test-tmp').isolateTmp('pcs-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcs-'));
process.env.AUTOPILOT_LIVE_DIR = root;
delete process.env.AUTOPILOT_HUB_BREAKER;
const slow = path.join(root, 'slow-fleet');
fs.writeFileSync(slow, '#!/usr/bin/env bash\nsleep 1.2\necho "{}"\n', { mode: 0o755 });
const breaker = require('./fleet-hub-breaker.js');

function expireBreaker() {
  breaker.recordFailure(process.env, slow);
  const dir = path.join(root, 'fleet-hub-breaker');
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const file = path.join(dir, f);
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    s.down_until = Date.now() - 1000;
    fs.writeFileSync(file, JSON.stringify(s));
  }
}
function stateLevel() {
  const dir = path.join(root, 'fleet-hub-breaker');
  const f = fs.readdirSync(dir).find((n) => n.endsWith('.json'));
  return f ? JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).level || 'hard' : 'closed';
}

test('decision-recall probe cut at the cap reopens soft', () => {
  expireBreaker();
  const notes = [];
  require('./decision-recall.js').defaultFleetCards({ ...process.env, AUTOPILOT_DECISION_RECALL_FLEET_BIN: slow }, notes);
  assert.equal(stateLevel(), 'soft');
});

test('fleet-task-ref probe cut at the cap reopens soft', () => {
  breaker.recordSuccess(process.env, slow);
  expireBreaker();
  const r = require('./fleet-task-ref.js').checkTaskOpen('01ARZ3NDEKTSV4RRFFQ69G5FAV', { bin: slow });
  assert.equal(r.state, 'unavailable');
  assert.equal(stateLevel(), 'soft');
});
