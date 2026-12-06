'use strict';
// ask-guard resolveSeat vs the hub breaker (review rcpt2 g2): a cached identity answers before the breaker is consulted,
// and a probe cut at its 500 ms cap reports soft (not hard) even when the caller's budget is the default 3000.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

for (const guardPath of ['../lib/ask-guard.js', '../../platforms/codex/plugin/hooks/lib/ask-guard.js']) {
  test(`ask-guard breaker interplay: ${guardPath}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-guard-brk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'fleet');
    fs.writeFileSync(bin, '#!/bin/sh\nsleep 1\necho ns/c/slow--claude\n', { mode: 0o755 });
    const env = { PATH: process.env.PATH, AUTOPILOT_LIVE_DIR: dir, FLEET_BIN: bin, CLAUDE_CODE_SESSION_ID: 'sid-g2-test' };
    const root = guardPath.startsWith('../lib') ? path.resolve(__dirname, '..', '..') : path.resolve(__dirname, '..', '..', 'platforms', 'codex', 'plugin');
    const breaker = require(path.join(root, 'scripts/lib/fleet-hub-breaker.js'));
    const cache = require(path.join(root, 'scripts/lib/fleet-identity-cache.js'));
    const guard = require(path.resolve(__dirname, guardPath));
    const fleetBin = require(path.join(root, 'scripts/lib/fleet-task.js')).bin(env);
    const stateFile = () => path.join(dir, 'fleet-hub-breaker', fs.readdirSync(path.join(dir, 'fleet-hub-breaker')).find((f) => f.endsWith('.json')));

    await t.test('cached identity answers while the breaker is hard-open and leaves no probe lock', () => {
      cache.put(env, 'sid-g2-test', fleetBin, 'ns/c/cached--claude');
      breaker.recordFailure(env, fleetBin, 'hard');
      assert.strictEqual(guard.seatAddressOf(env), 'ns/c/cached--claude');
      // expired window: begin() would hand out the probe lock; a cached answer must not take it
      const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      fs.writeFileSync(stateFile(), JSON.stringify({ ...s, down_until: 1 }));
      assert.strictEqual(guard.seatAddressOf(env), 'ns/c/cached--claude');
      assert.ok(!fs.existsSync(`${stateFile()}.probe`), 'probe lock leaked');
      cache.invalidate(env, 'sid-g2-test', fleetBin);
      fs.rmSync(path.join(dir, 'fleet-hub-breaker'), { recursive: true, force: true });
    });

    await t.test('a probe cut at 500 ms with the default budget reports soft', () => {
      breaker.recordFailure(env, fleetBin, 'hard');
      const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      fs.writeFileSync(stateFile(), JSON.stringify({ ...s, down_until: 1 }));
      assert.strictEqual(guard.seatAddressOf(env), '');
      assert.strictEqual(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).level, 'soft');
    });
  });
}
