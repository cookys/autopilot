'use strict';
// closeSession must stay under the SessionEnd hook timeout (30 s) even when every `fleet child end` hangs.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { closeSession } = require('../lib/child-close.js');

function fixture(nAgents) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-budget-'));
  const sid = 'sess-1';
  const dir = path.join(root, sid, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < nAgents; i++) fs.writeFileSync(path.join(dir, `agent-a${i}.jsonl`), '');
  const bin = path.join(root, 'fleet-hang');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 5\n', { mode: 0o755 });
  return { root, bin, payload: { session_id: sid, transcript_path: path.join(root, `${sid}.jsonl`) } };
}

test('a hanging fleet binary stops the loop at the total budget', () => {
  const f = fixture(10);
  const t0 = Date.now();
  const n = closeSession(f.payload, { bin: f.bin, address: 'ns/c/m', result: 'session_end', budgetMs: 1200, perCallMs: 500 });
  const took = Date.now() - t0;
  fs.rmSync(f.root, { recursive: true, force: true });
  assert.ok(n < 10, `stopped early (n=${n})`);
  assert.ok(took < 2500, `took ${took} ms, budget 1200`);
});

test('control: an unbounded budget walks every child and runs past the bounded case', () => {
  const f = fixture(4);
  const t0 = Date.now();
  const n = closeSession(f.payload, { bin: f.bin, address: 'ns/c/m', result: 'session_end', budgetMs: Infinity, perCallMs: 500 });
  const took = Date.now() - t0;
  fs.rmSync(f.root, { recursive: true, force: true });
  assert.strictEqual(n, 4);
  assert.ok(took >= 1800, `took ${took} ms`);
});

test('a fast binary closes every child within the default budget', () => {
  const f = fixture(5);
  fs.writeFileSync(f.bin, '#!/bin/sh\nexit 0\n');
  const n = closeSession(f.payload, { bin: f.bin, address: 'ns/c/m', result: 'session_end' });
  fs.rmSync(f.root, { recursive: true, force: true });
  assert.strictEqual(n, 5);
});
