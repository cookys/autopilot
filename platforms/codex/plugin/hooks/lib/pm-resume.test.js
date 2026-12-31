'use strict';
require('../../scripts/lib/test-tmp').isolateTmp('pr-');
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

test('dropResumeNoise removes empty zero-count sections and repeated headers without changing populated sections', () => {
  const { dropResumeNoise } = require('./pm-resume.js');
  const populated = [
    'COUNTS 1 張',
    'waiting=334 as_of=2026-01-01T00:00:00Z',
    'RESOURCES 3 張',
    'resource one',
    'resource two',
    'resource three',
    'ODDITY 0 張',
    'detail that makes this section non-empty',
    'IN_FLIGHT 1 張',
    '01M9JGGC86QZG68P7YXQS9DZ87 resume drop empty',
  ];
  const empty = [
    'HANDOFF 0 張',
    'BALL 0 張',
    'ACCEPT_BACKLOG 0 張',
    'AWAITING_MY_ACCEPT 0 張',
    'WAITING_ON_ME 0 張',
  ];
  // The dropped shapes cover the ZERO_COUNT_RE separators: tab, U+3000, and trailing fields after 張.
  const zeros = [
    'HANDOFF 0 張',
    'COUNTS 0 張',
    'COUNTS\t0\t張',
    'COUNTS　0　張',
    'COUNTS 0 張\textra',
    'COUNTS 0 張 field',
    'BALL 0 張',
    'ACCEPT_BACKLOG 0 張',
    'AWAITING_MY_ACCEPT 0 張',
    'WAITING_ON_ME 0 張　note',
  ];
  const raw = [...zeros, ...empty, ...Array.from({ length: 17 }, () => 'COUNTS 0 張'), ...populated].join('\n');
  const out = dropResumeNoise(raw);
  console.log(`resume empty-section fixture before ${Buffer.byteLength(raw)} bytes after ${Buffer.byteLength(out)} bytes`);
  for (const z of zeros) assert.ok(!out.includes(z), out);
  for (const header of empty) assert.ok(!out.includes(header), out);
  assert.ok(!/^COUNTS 0 張/m.test(out), out);
  // The zero-count header ODDITY 0 張 is kept only because dropResumeNoise promotes a pending zero row when
  // the section that follows it is non-empty; the strictEqual below pins that retention contract.
  assert.strictEqual(out, populated.join('\n'));
});

test('dropResumeNoise drops zero-count rows with tabs, ideographic spaces, or trailing fields', () => {
  const { dropResumeNoise } = require('./pm-resume.js');
  const keep = ['COUNTS 1 張', 'waiting=334 as_of=2026-01-01T00:00:00Z', 'RESOURCES 1 張', 'BALL 1 張'];
  const zeros = [
    'HANDOFF 0 張',
    'COUNTS 0 張',
    'COUNTS\t0\t張',
    'COUNTS\u30000\u3000張',
    'COUNTS 0 張\textra',
    'BALL 0 張',
    'ACCEPT_BACKLOG 0 張',
    'AWAITING_MY_ACCEPT 0 張',
    'WAITING_ON_ME 0 張\u3000note',
  ];
  const out = dropResumeNoise([...zeros, ...keep, ...Array.from({ length: 20 }, () => 'COUNTS 0 張')].join('\n'));
  for (const z of zeros) assert.ok(!out.includes(z.replace(/\s+/g, ' ').slice(0, 8)), JSON.stringify(z) + ' in output: ' + out);
  for (const z of ['HANDOFF 0', 'BALL 0', 'ACCEPT_BACKLOG 0', 'AWAITING_MY_ACCEPT 0', 'WAITING_ON_ME 0']) {
    assert.ok(!out.includes(z), out);
  }
  assert.ok(!/^COUNTS\b.*\b0\s*張/m.test(out), out);
  for (const k of keep) assert.ok(out.includes(k), out);
});

test('a read of 500 failing cards injects one reason line', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-resume-dump-'));
  const env = { HOME: home, FLEET_ADDRESS: 'pm--claude@host', AUTOPILOT_HANDOFF_READER: 'legacy' };
  const stdout = Array.from({ length: 520 }, (_, i) => `讀取失敗：card ${i} ENOBUFS`).join('\n');
  const out = buildResumeBlock({ source: 'startup', session_id: 'dump' }, {
    env,
    runner: () => ({ status: 0, stdout, stderr: '' }),
  });
  assert.strictEqual(out.trim().split('\n').length, 1, out);
  assert.match(out, /讀取失敗/);
  assert.ok(!out.includes('card 10'));
});

test('each resume category keeps at most RESUME_CATEGORY_MAX_LINES rows', () => {
  const { dropResumeNoise, RESUME_CATEGORY_MAX_LINES } = require('./pm-resume.js');
  const rows = Array.from({ length: 80 }, (_, i) => `IN_FLIGHT 01M9DDEMGR0000000000${String(i).padStart(6, '0')} card ${i}`);
  const out = dropResumeNoise(rows.join('\n'));
  const body = out.split('\n').filter((l) => l.startsWith('IN_FLIGHT ') && !l.includes('已省略'));
  assert.ok(body.length <= RESUME_CATEGORY_MAX_LINES, `${body.length} > ${RESUME_CATEGORY_MAX_LINES}`);
  assert.match(out, /已省略/);
});

test('600 cards plus zero-count rows shrink the injected resume by half', () => {
  const { prepareResumeText } = require('./pm-resume.js');
  const cards = Array.from({ length: 600 }, (_, i) => `IN_FLIGHT 01M9DDEMGR0000000000${String(i).padStart(6, '0')} title ${i} ${'x'.repeat(40)}`);
  const zeros = [];
  for (let i = 0; i < 40; i++) {
    zeros.push('COUNTS 0 張', 'HANDOFF\t0\t張', 'BALL 0 張\tfield', 'ACCEPT_BACKLOG\u30000\u3000張', 'AWAITING_MY_ACCEPT 0 張 extra', 'WAITING_ON_ME 0 張');
  }
  const raw = [...zeros, ...cards, 'COUNTS 1 張', 'RESOURCES 1 張'].join('\n');
  const slim = prepareResumeText(raw);
  const before = Buffer.byteLength(raw);
  const after = Buffer.byteLength(slim);
  console.log(`resume fixture before ${before} bytes after ${after} bytes`);
  assert.ok(after * 2 < before, `after ${after} before ${before}`);
  assert.ok(slim.includes('COUNTS 1 張'));
  assert.ok(!slim.includes('HANDOFF'));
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

test('member@host FLEET_ADDRESS keeps its member and role, with no verified address', () => {
  const { resolveSeat } = require('./pm-resume.js');
  const a = resolveSeat({}, { FLEET_ADDRESS: 'pm--claude@host' });
  assert.deepStrictEqual(a, { member: 'pm--claude', role: 'pm' });
  const b = resolveSeat({}, { AUTOPILOT_FLEET_ADDRESS: 'hangar--claude@host' });
  assert.deepStrictEqual(b, { member: 'hangar--claude', role: 'lead' });
  const c = resolveSeat({}, { FLEET_ADDRESS: 'ns/cr/pm--claude@host' });
  assert.strictEqual(c.address, 'ns/cr/pm--claude');
});
