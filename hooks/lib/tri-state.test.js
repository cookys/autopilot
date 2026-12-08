'use strict';
// hooks/lib/tri-state.js: freshness boundary, total gate, evidence line, hint dedupe. Temp live dir only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-state-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));
process.env.AUTOPILOT_LIVE_DIR = path.join(SB, 'live');
fs.mkdirSync(process.env.AUTOPILOT_LIVE_DIR, { mode: 0o700 });
const tri = require('./tri-state.js');
const NOW = 1796688000000;

test('fresh: 60 s is the limit; a read from the future is not evidence', () => {
  assert.equal(tri.fresh(NOW - 60000, NOW), true);
  assert.equal(tri.fresh(NOW - 60001, NOW), false);
  assert.equal(tri.fresh(NOW + 5000, NOW), false);
  assert.equal(tri.fresh(undefined, NOW), false);
  assert.equal(tri.fresh(NaN, NOW), false);
});

test('judgeBlock: unknown wins; evidence must be fresh when given or required', () => {
  assert.equal(tri.judgeBlock({ unknown: true, evidence_at_ms: NOW }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({ evidence_at_ms: NOW - 1000 }, NOW).verdict, 'block');
  assert.equal(tri.judgeBlock({ evidence_at_ms: NOW - 90000 }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({}, NOW).verdict, 'block');
  assert.equal(tri.judgeBlock({ requireEvidence: true }, NOW).verdict, 'unknown');
  assert.equal(tri.judgeBlock({ requireEvidence: true, evidence_at_ms: NOW - 1000 }, NOW).verdict, 'block');
});

test('evidenceLine names the source, the wall time and the age', () => {
  assert.match(tri.evidenceLine('tasks.json', NOW - 42000, NOW), /^依據：tasks\.json 產生於 \d\d:\d\d:\d\d（42 秒前）$/);
});

test('hint: queued once per 10 minutes per session and content; another session or content is queued', () => {
  const q = (s) => { try { return fs.readFileSync(path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue', `${s}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW + 9 * 60000 }), 'deduped');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'B', nowMs: NOW + 1 }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's2', gate: 'g', text: 'A', nowMs: NOW }), 'queued');
  assert.equal(tri.hint(process.env, { session: 's1', gate: 'g', text: 'A', nowMs: NOW + 10 * 60000 }), 'queued');
  assert.equal(tri.hint(process.env, { session: '', gate: 'g', text: 'A' }), 'skipped');
  assert.deepEqual(q('s1').map((r) => r.text), ['A', 'B', 'A']);
  assert.equal(q('s1')[0].source, 'g');
  assert.ok(Number.isFinite(Date.parse(q('s1')[0].ts)), 'advisory-relay drops rows without a parseable ts');
  assert.equal(q('s2').length, 1);
});

test('hint: two processes for one session both keep a row', async () => {
  const driver = path.join(SB, 'hint-race.js');
  fs.writeFileSync(driver, `'use strict';
const tri = require(${JSON.stringify(path.join(__dirname, 'tri-state.js'))});
const start = Number(process.env.RACE_AT);
while (Date.now() < start) {}
process.stdout.write(tri.hint(process.env, {
  session: process.env.RACE_SESSION,
  gate: process.env.RACE_GATE,
  text: process.env.RACE_TEXT,
  nowMs: Number(process.env.RACE_NOW),
}));
`);
  const textsOf = (session) => {
    try {
      return fs.readFileSync(path.join(process.env.AUTOPILOT_LIVE_DIR, 'advisory-queue', `${session}.jsonl`), 'utf8')
        .split('\n').filter(Boolean).map((l) => JSON.parse(l).text);
    } catch { return []; }
  };
  const N = 40;
  for (let i = 0; i < N; i++) {
    const session = `conc${i}`;
    const startAt = Date.now() + 30;
    const outs = await new Promise((resolve, reject) => {
      let pending = 2;
      const got = [];
      const timer = setTimeout(() => reject(new Error(`race children hung at ${i}`)), 8000);
      for (const [gate, text] of [['gateA', `A${i}`], ['gateB', `B${i}`]]) {
        const c = spawn(process.execPath, [driver], {
          env: {
            ...process.env,
            HOME: SB,
            RACE_AT: String(startAt),
            RACE_SESSION: session,
            RACE_NOW: String(NOW),
            RACE_GATE: gate,
            RACE_TEXT: text,
          },
          timeout: 5000,
        });
        let buf = '';
        c.stdout.on('data', (d) => { buf += d; });
        c.on('close', () => {
          got.push(buf.trim());
          if (--pending === 0) { clearTimeout(timer); resolve(got); }
        });
      }
    });
    assert.deepEqual(outs.sort(), ['queued', 'queued'], `iteration ${i} statuses ${outs.join(',')}`);
    assert.deepEqual(textsOf(session).sort(), [`A${i}`, `B${i}`], `lost update on iteration ${i}`);
  }
});

test('auditUnknownAllow writes one unknown_allow row', () => {
  const audit = path.join(SB, 'audit.jsonl');
  assert.equal(tri.auditUnknownAllow({ AUTOPILOT_STOP_AUDIT: audit }, 'some-gate', 'timeout', { age_ms: 75000 }), true);
  const row = JSON.parse(fs.readFileSync(audit, 'utf8').trim());
  assert.equal(row.verdict, 'unknown_allow');
  assert.equal(row.gate, 'some-gate');
  assert.equal(row.age_ms, 75000);
  assert.match(row.reason, /^unknown_allow: timeout$/);
});

test('shared Stop reminder cold-read budget: defaults to STOP_REMINDER_BUDGET_MS and honours an existing deadline', () => {
  assert.equal(tri.stopReminderDeadline({}, NOW), NOW + tri.STOP_REMINDER_BUDGET_MS);
  assert.equal(tri.stopReminderLeftMs({}, NOW), tri.STOP_REMINDER_BUDGET_MS);
  assert.equal(tri.stopReminderDeadline({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW + 75) }, NOW), NOW + 75);
  assert.equal(tri.stopReminderLeftMs({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW + 75) }, NOW), 75);
  assert.equal(tri.stopReminderLeftMs({ [tri.STOP_REMINDER_DEADLINE_ENV]: String(NOW - 50) }, NOW), 0);
});
