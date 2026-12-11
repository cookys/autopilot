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

test('dropResumeNoise keeps an IN_FLIGHT title that mentions fleet-courierd', () => {
  const line = 'IN_FLIGHT 01M9DDEMGR0000000000000001 fix fleet-courierd socket';
  const out = require('./pm-resume.js').dropResumeNoise([
    'ts=1 fleet-courierd: warning: courier socket is stale',
    'fleet-courierd: warning: delivery delayed',
    line,
    'COUNTS 0 張',
  ].join('\n'));
  assert.ok(out.includes(line));
  assert.ok(!/fleet-courierd:\s*warning/i.test(out));
});

test('exit 0 stdout that strips to empty is a clean resume, not a failure', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-resume-empty-'));
  const env = { HOME: home, FLEET_ADDRESS: 'pm--claude@host', AUTOPILOT_HANDOFF_READER: 'legacy' };
  const out = buildResumeBlock({ source: 'startup', session_id: 'empty-strip' }, {
    env,
    runner: () => ({ status: 0, stdout: 'COUNTS 0 張\nHANDOFF 0 張\nPLAN_GAPS 0 張\n', stderr: '' }),
  });
  assert.match(out, /<fleet-pm-resume seat="pm--claude" role="pm">/);
  assert.match(out, /fleet pm resume：無待辦/);
  assert.ok(!out.includes('結束碼'));
  assert.ok(!out.includes('狀態未知'));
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

test('compact SessionStart does not reprint a dozen empty COUNTS 0 張 rows', () => {
  const cats = ['COUNTS', 'HANDOFF', 'PLAN_GAPS', 'RESOURCES', 'RULINGS', 'PLANS', 'ACCEPT_BACKLOG', 'WAITING', 'CONSOLE', 'UNLANDED', 'DECISIONS', 'UNANSWERED'];
  const lines = [...cats, 'IN_FLIGHT'];
  for (let i = 0; i < 8; i++) lines.push(`01M9DDEMGR00000000000000${String(i).padStart(2, '0')} card ${'x'.repeat(80)}`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-resume-zeros-'));
  const env = { HOME: home, PATH: process.env.PATH, FLEET_ADDRESS: 'ns/courier/pm--claude', AUTOPILOT_HANDOFF_READER: 'legacy' };
  const out = buildResumeBlock({ source: 'compact', session_id: 'zeros' }, {
    env,
    runner: () => ({ status: 0, stdout: lines.join('\n'), stderr: '' }),
  });
  const zeros = out.split(/\r?\n/).filter((l) => /^[A-Z][A-Z_]+ 0 張$/.test(l));
  assert.deepStrictEqual(zeros, []);
  assert.match(out, /IN_FLIGHT/);
  assert.match(out, /01M9DDEMGR0000000000000000/);
});

test('dropResumeNoise drops only bare zero-count rows; a title or a non-zero row ending in 0 張 stays', () => {
  const { dropResumeNoise } = require('./pm-resume.js');
  const keepA = 'IN_FLIGHT 01M9DDEMGR0000000000000001 trim COUNTS 0 張';
  const keepB = 'COUNTS IN_FLIGHT 2 張 HANDOFF 0 張';
  const out = dropResumeNoise(['HANDOFF 0 張', 'AWAITING_MY_ACCEPT 0 張', keepA, keepB].join('\n'));
  assert.ok(!/^HANDOFF 0 張$/m.test(out), out);
  assert.ok(!/^AWAITING_MY_ACCEPT 0 張$/m.test(out), out);
  assert.ok(out.includes(keepA), out);
  assert.ok(out.includes(keepB), out);
});
