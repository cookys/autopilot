'use strict';
// Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6: the compaction ends a prompt cycle, an auto compaction records where the
// session really compacts, the handoff outcome and the compaction source are logged (reason codes only).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lib = require('./context-budget-lib.js');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const LEAK = ['', 'home', 'bob'].join('/'); // a path the leak scan rejects, built so the file itself holds none
const HOOK = path.join(__dirname, 'state-checkpoint.js');
// Fake routing table for the local-engine compaction instruction (Fleet-Task 01MB7NKCTNZN7T3Q8DSC1YJ1GW):
// one local row (name / key / alias all match) and one cloud row (never matches).
const FAKE_TABLE = { implementer_engines: {
  localbox: { key: 'localbox', model: 'lb-model', aliases: ['lb-model', 'localbox-alias'], local: true, endpoint: 'lb' },
  cloudbox: { key: 'cloudbox', model: 'cb-model', local: false },
} };

function box({ operator = 'ok', cacheRead = 150000, model = null, routingTable = 'fake' } = {}) {
  const d = mkTestTmp('ckpt-cycle-');
  const home = path.join(d, 'home'); fs.mkdirSync(home);
  const budget = path.join(d, 'budget'); fs.mkdirSync(budget);
  const sid = 'sess-cycle';
  const sidDir = path.join(d, sid); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  const assistant = model ? { model, content: 'ok' } : { content: 'ok' };
  const rows = [{ type: 'user', message: { content: operator === 'leak' ? `看 ${LEAK}/x` : '做 P1' } },
    { type: 'assistant', message: { ...assistant, usage: { input_tokens: 10, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: 7000, output_tokens: 5 } } }];
  fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const stub = path.join(d, 'fleet'); fs.writeFileSync(stub, '#!/bin/sh\necho ""\n', { mode: 0o755 });
  const stateFile = path.join(budget, `${sid}.json`);
  const env = { ...process.env, HOME: home, TMPDIR: '/tmp', AUTOPILOT_CONTEXT_BUDGET_DIR: budget, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, FLEET_SEAT: 'lane--claude', AUTOPILOT_LIVE_DIR: path.join(d, 'live'), AUTOPILOT_SCRUB_HOSTS: 'fakebox' };
  delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.AUTOPILOT_PRECOMPACT_STDOUT; // stdout assertions must not inherit an ambient silencer
  const rtFile = path.join(d, 'routing-table.json');
  if (routingTable === 'fake') { fs.writeFileSync(rtFile, JSON.stringify(FAKE_TABLE)); env.AUTOPILOT_ROUTING_TABLE_PATH = rtFile; }
  else if (routingTable === 'missing') env.AUTOPILOT_ROUTING_TABLE_PATH = path.join(d, 'no-such-routing-table.json');
  const run = (event, extra = {}) => spawnSync(process.execPath, [HOOK], { env, cwd: d, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, session_id: sid, transcript_path: tp, cwd: d, ...extra }) });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const log = () => fs.readFileSync(path.join(home, '.autopilot', '.state-checkpoint.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const rowsOf = () => { try { return fs.readFileSync(path.join(d, 'root', 'lane--claude', 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  const seed = (st) => fs.writeFileSync(stateFile, JSON.stringify(st));
  return { run, state, log, rowsOf, seed };
}
const busy = () => ({ calls: 40, observedMax: 300000, lastContext: 250000, lastT2Context: 250000, knownModel: 'm1', tierPrompted: { t2: 2, t3: true }, machineHandoff: { attempts: 3, exhausted: true }, landFire: { t2: { at: 1, ctx: 250000, blocks: 2 } } });

test('PostCompact drops the prompt counters and keeps every other field', () => {
  const b = box(); b.seed(busy());
  assert.equal(b.run('PostCompact', { compact_summary: 'x' }).status, 0);
  const st = b.state();
  assert.equal(st.tierPrompted, undefined);
  assert.equal(st.machineHandoff, undefined);
  assert.equal(st.landFire, undefined);
  assert.equal(st.calls, 40); assert.equal(st.observedMax, 300000); assert.equal(st.knownModel, 'm1'); assert.equal(st.lastContext, 250000);
  assert.equal(st.postCompactGen, 1);
});

test('PreCompact also ends the cycle (PostCompact may never arrive)', () => {
  const b = box(); b.seed(busy());
  b.run('PreCompact', { trigger: 'auto' });
  const st = b.state();
  assert.equal(st.tierPrompted, undefined); assert.equal(st.machineHandoff, undefined);
  assert.equal(st.calls, 40);
});

test('auto PreCompact records the observed compaction size; manual and unknown record nothing', () => {
  for (const [trig, want] of [['auto', 157010], ['manual', undefined], [undefined, undefined]]) {
    const b = box(); b.seed(busy());
    b.run('PreCompact', trig ? { trigger: trig } : {});
    assert.equal(b.state().observedCompactAt, want, `trigger=${trig}`);
  }
});

test('an observation below the floor is a misread and never replaces the last good one', () => {
  const b = box({ cacheRead: 33000 }); b.seed({ ...busy(), observedCompactAt: 167000 });
  b.run('PreCompact', { trigger: 'auto' });
  assert.equal(b.state().observedCompactAt, 167000);
});

test('the compaction source reaches the log start/final records and the handoff index row (unknown when absent)', () => {
  for (const [trig, want] of [['auto', 'auto'], ['manual', 'manual'], [undefined, 'unknown']]) {
    const b = box(); b.seed(busy());
    b.run('PreCompact', trig ? { trigger: trig } : {});
    const recs = b.log();
    assert.equal(recs.find((r) => r.status === 'start').compact_trigger, want);
    assert.equal(recs.find((r) => r.status === 'seat_handoff').compact_trigger, want);
    assert.equal(b.rowsOf().pop().compact_trigger, want);
  }
});

test('a leak in the last operator message still leaves a handoff; the log carries reason codes, never the content', () => {
  const b = box({ operator: 'leak' }); b.seed(busy());
  b.run('PreCompact', { trigger: 'auto' });
  assert.equal(b.rowsOf().length, 1, 'a handoff file was written');
  const rec = b.log().find((r) => r.status === 'seat_handoff');
  assert.equal(rec.result, 'degraded');
  assert.deepEqual(rec.codes, ['last_operator_scrub']);
  assert.ok(!JSON.stringify(b.log()).includes(LEAK));
});

test('observedAcw: no observation, a manual-sized or high observation leave the compaction point alone', () => {
  assert.equal(lib.observedAcw({}, 350000, 200000), 350000);
  assert.equal(lib.observedAcw({ observedCompactAt: 40000 }, 350000, 200000), 350000, 'below the floor is noise');
  assert.equal(lib.observedAcw({ observedCompactAt: 330000 }, 350000, 1000000), 350000, 'within 5% of the configured point');
  assert.equal(lib.observedAcw({ observedCompactAt: 167000 }, 350000, 200000), 200000, 'observed + 33000 buffer');
  assert.equal(lib.observedAcw({ observedCompactAt: 167000 }, undefined, 1000000), 200000);
});

test('observed compaction pulls T2 below the real compaction point (a3b: 167k vs a 350k setting)', () => {
  const cfg = { t1: 100000, t2: 150000, t3: 190000, t2Ratio: 0.857, gap: 17000 };
  const base = lib.tiersForKnownWindow(cfg, 1000000, 'x', 350000);
  const obs = lib.tiersForKnownWindow(cfg, 1000000, 'x', lib.observedAcw({ observedCompactAt: 167000 }, 350000, 1000000));
  assert.ok(base.t2 > 167000, `before: t2 ${base.t2} never reached`);
  assert.ok(obs.t2 < 167000, `after: t2 ${obs.t2} is below the compaction at 167000`);
});

// Fleet-Task 01MB7NKCTNZN7T3Q8DSC1YJ1GW: an auto PreCompact on a local engine appends a plain-text
// word-limit instruction as the LAST stdout section (a plain stdout is merged into the compaction
// instructions per the hooks docs). Cloud, unresolvable-model and manual triggers must not print it.
test('auto PreCompact on a local engine appends the 3000-word instruction after the checkpoint note (row name, key and alias all match)', () => {
  for (const m of ['localbox', 'lb-model', 'localbox-alias']) {
    const b = box({ model: m }); b.seed(busy());
    const r = b.run('PreCompact', { trigger: 'auto' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('3000 words'), `model ${m}: instruction missing from stdout:\n${r.stdout}`);
    const iNote = r.stdout.indexOf('Preserve the following workflow state');
    const iInstr = r.stdout.indexOf('3000 words');
    assert.ok(iNote >= 0, `model ${m}: checkpoint note still present:\n${r.stdout}`);
    assert.ok(iInstr > iNote, `model ${m}: the instruction is the last section (note@${iNote} instruction@${iInstr})`);
    assert.ok(r.stdout.includes('in-flight'), `model ${m}: the instruction keeps the in-flight tickets`);
  }
});

test('auto PreCompact on a cloud model prints no instruction (cloud stdout unchanged)', () => {
  const b = box({ model: 'cb-model' }); b.seed(busy());
  const r = b.run('PreCompact', { trigger: 'auto' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('3000 words'), r.stdout);
  assert.ok(r.stdout.includes('Preserve the following workflow state'), 'the normal checkpoint note still goes out');
});

test('auto PreCompact with no model on the last assistant message prints no instruction', () => {
  const b = box(); b.seed(busy());
  const r = b.run('PreCompact', { trigger: 'auto' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('3000 words'), r.stdout);
});

test('manual PreCompact on a local engine prints no instruction', () => {
  const b = box({ model: 'localbox' }); b.seed(busy());
  const r = b.run('PreCompact', { trigger: 'manual' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('3000 words'), r.stdout);
});

test('an unreadable routing table means no instruction (fail-open to cloud behavior)', () => {
  const b = box({ model: 'localbox', routingTable: 'missing' }); b.seed(busy());
  const r = b.run('PreCompact', { trigger: 'auto' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('3000 words'), r.stdout);
});

// Fleet-Task 01MBB9GFFG98CMNZCZ2TWT0GFH: lastAssistantModel reads the transcript tail BACKWARD (a 1 MiB
// window that grows x4) instead of scanning the whole file forward, so the local-engine instruction still
// names the LAST assistant record. These pin that the backward pick is the newest assistant record: an
// older assistant with another model must not win, a trailing user message must not stop the search, and
// a record pushed past the first window must still be found after the window grows.
function tailBox(rows) {
  const d = mkTestTmp('ckpt-tail-');
  const home = path.join(d, 'home'); fs.mkdirSync(home);
  const budget = path.join(d, 'budget'); fs.mkdirSync(budget);
  const sid = 'sess-tail';
  const sidDir = path.join(d, sid); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const stub = path.join(d, 'fleet'); fs.writeFileSync(stub, '#!/bin/sh\necho ""\n', { mode: 0o755 });
  const rtFile = path.join(d, 'routing-table.json'); fs.writeFileSync(rtFile, JSON.stringify(FAKE_TABLE));
  const env = { ...process.env, HOME: home, TMPDIR: '/tmp', AUTOPILOT_CONTEXT_BUDGET_DIR: budget, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, FLEET_SEAT: 'lane--claude', AUTOPILOT_LIVE_DIR: path.join(d, 'live'), AUTOPILOT_SCRUB_HOSTS: 'fakebox', AUTOPILOT_ROUTING_TABLE_PATH: rtFile };
  delete env.FLEET_ADDRESS; delete env.AUTOPILOT_FLEET_ADDRESS;
  delete env.AUTOPILOT_PRECOMPACT_STDOUT;
  const run = () => spawnSync(process.execPath, [HOOK], { env, cwd: d, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'PreCompact', session_id: sid, transcript_path: tp, cwd: d, trigger: 'auto' }) });
  return { run };
}
const asst = (model) => ({ type: 'assistant', message: { model, content: 'a', usage: { input_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1, output_tokens: 1 } } });
const usr = (text) => ({ type: 'user', message: { content: text } });

test('backward tail pick: the LAST assistant record wins over older ones and a trailing user message', () => {
  // Older assistant is cloud, the newest is local, a user message follows: the instruction must fire.
  const b = tailBox([asst('cb-model'), asst('cb-model'), asst('localbox'), usr('trailing user')]);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('3000 words'), `expected the newest assistant (localbox) to win:\n${r.stdout}`);
});

test('backward tail pick: a cloud LAST assistant is not overridden by an older local one', () => {
  // Older assistant is local, the newest is cloud: walking further back would wrongly fire the instruction.
  const b = tailBox([asst('localbox'), asst('cb-model'), usr('trailing')]);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('3000 words'), r.stdout);
});

test('backward tail pick: a record past the first 1 MiB window is found after the window grows', () => {
  // ~1.6 MB of user filler AFTER the only (local) assistant record pushes it beyond the first window.
  const rows = [asst('localbox')];
  for (let i = 0; i < 1600; i++) rows.push(usr('y'.repeat(1000)));
  const b = tailBox(rows);
  const r = b.run();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('3000 words'), 'the grown window should still find the record');
});
