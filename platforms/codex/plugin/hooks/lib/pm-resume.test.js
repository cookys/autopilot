'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { digestResume, buildResumeBlock } = require('./pm-resume.js');

test('digestResume over the cap prints category counts and five cards', () => {
  const cards = Array.from({ length: 8 }, (_, i) => `01M9DDEMGR00000000000000${i} card-${i} ${'x'.repeat(120)}`);
  const out = ['OVERFLOW 超出上限', ...cards, 'IN_FLIGHT', ...cards.slice(0, 6).map((c) => c.replace('card-', 'fly-'))].join('\n');
  const d = digestResume(out, { maxChars: 800 });
  assert.ok(d.length <= 800, String(d.length));
  assert.match(d, /OVERFLOW 8 張/);
  assert.match(d, /IN_FLIGHT 6 張/);
  assert.ok(d.includes('其餘自己查：fleet pm resume --seat <member> --role <role> --all'));
  assert.ok(!d.includes('card-7'));
  assert.ok(!out.slice(0, 400) || !d.startsWith(out.slice(0, 80)));
});

test('unknown resume state is one line and the cache is not printed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-resume-'));
  const env = { HOME: home, FLEET_ADDRESS: 'pm--claude@host', AUTOPILOT_HANDOFF_READER: 'legacy' };
  const ok = buildResumeBlock({ source: 'startup', session_id: 's1' }, {
    env,
    runner: () => ({ status: 0, stdout: 'IN_FLIGHT\nCACHE_MARKER_ROW\n', stderr: '' }),
  });
  assert.ok(ok.includes('CACHE_MARKER_ROW'));
  const bad = buildResumeBlock({ source: 'startup', session_id: 's2' }, {
    env,
    runner: () => ({ status: 1, stdout: '', stderr: 'boom detail\nCACHE_MARKER_ROW\n' }),
  });
  assert.strictEqual(bad.trim().split('\n').length, 1);
  assert.match(bad, /狀態未知（boom detail）/);
  assert.ok(!bad.includes('CACHE_MARKER_ROW'));
});
