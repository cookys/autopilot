'use strict';
/**
 * pm-p0-stop-gate tests. Fleet is a temp-dir stub (FLEET_BIN). HOME, XDG_STATE_HOME and
 * AUTOPILOT_STOP_AUDIT point at that temp dir. The real fleet binary is never invoked.
 *
 * Negative control: `brokenSelect` rewrites selectStalled so it returns []. The stalled-P0
 * fixture then allows. That is the red case; the real module blocks the same fixture.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'pm-p0-stop-gate.js');
const SRC = fs.readFileSync(HOOK, 'utf8');
const { selectStalled } = require('./pm-p0-stop-gate.js');

const NOW = Date.now();
const STALE = new Date(NOW - 11 * 60 * 1000).toISOString();
const FRESH = new Date(NOW - 60 * 1000).toISOString();
const PAST_DUE = new Date(NOW - 60 * 1000).toISOString();
const FUTURE_DUE = new Date(NOW + 60 * 60 * 1000).toISOString();

function task(over) {
  return {
    id: '01M9P0TASKAAAAAAAAAAAAAAAA1',
    priority: 'P0',
    state: 'running',
    ended_at_ms: null,
    requester_addr: 'cookys/hostx/pm--claude',
    waiting_on: '',
    last_progress_at: STALE,
    progress: '卡在核對範圍\n第二行不進摘要',
    comments: [],
    next_evidence_due: FUTURE_DUE,
    ...over,
  };
}

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-p0-stop-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "\$1" = "hang" ]; then sleep 30; exit 0; fi
if [ "\$1" = "tasks" ]; then
  if [ -n "\$FLEET_STDOUT_FILE" ]; then cat "\$FLEET_STDOUT_FILE"; fi
  exit "\${FLEET_EXIT:-0}"
fi
echo "unexpected \$*" >&2
exit 2
`);
  fs.chmodSync(bin, 0o755);
  return dir;
}

function run(dir, tasks, envExtra = {}, payloadExtra = {}) {
  const fixture = path.join(dir, 'tasks.json');
  if (tasks !== undefined) fs.writeFileSync(fixture, typeof tasks === 'string' ? tasks : JSON.stringify(tasks));
  const payload = { session_id: 'sess-p0', ...payloadExtra };
  const env = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'),
    AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude',
    FLEET_BIN: path.join(dir, 'fleet'),
    AUTOPILOT_FLEET_READ_CACHE: '0',
    FLEET_STDOUT_FILE: fixture,
    FLEET_EXIT: '0',
    PATH: process.env.PATH,
    ...envExtra,
  };
  delete env.AUTOPILOT_PM_P0_STOP_GATE;
  if (envExtra.AUTOPILOT_PM_P0_STOP_GATE !== undefined) env.AUTOPILOT_PM_P0_STOP_GATE = envExtra.AUTOPILOT_PM_P0_STOP_GATE;
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(payload), env, encoding: 'utf8' });
  const errLines = (r.stderr || '').split('\n').filter((l) => l.length > 0);
  let json = null;
  const out = (r.stdout || '').trim();
  if (out) json = JSON.parse(out);
  return { status: r.status, json, out, errLines, audit: dir };
}

function auditRows(dir) {
  const p = path.join(dir, 'audit.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('stalled P0 requested by the PM blocks and names the four dispositions', () => {
  const dir = sandbox();
  const r = run(dir, [task({})]);
  assert.equal(r.status, 0);
  assert.equal(r.json.decision, 'block');
  assert.match(r.json.reason, /01M9P0TASKAAAAAAAAAAAAAAAA1/);
  assert.match(r.json.reason, new RegExp(STALE));
  assert.match(r.json.reason, /卡在核對範圍/);
  assert.match(r.json.reason, /waiting_on=/);
  assert.match(r.json.reason, /裁定/);
  assert.match(r.json.reason, /改派/);
  assert.match(r.json.reason, /預授 go/);
  assert.match(r.json.reason, /救席/);
  assert.equal(r.errLines.length, 0);
});

test('waiting_on person:...pm--claude blocks even when the requester is not the PM', () => {
  const dir = sandbox();
  const r = run(dir, [task({
    requester_addr: 'cookys/hostx/worker--claude',
    waiting_on: 'person:cookys/hostx/pm--claude',
  })]);
  assert.equal(r.json.decision, 'block');
  assert.match(r.json.reason, /person:cookys\/hostx\/pm--claude/);
});

test('a fresh P0 allows', () => {
  const dir = sandbox();
  const r = run(dir, [task({ last_progress_at: FRESH })]);
  assert.equal(r.json, null);
  assert.equal(r.out, '');
});

test('next_evidence_due in the past blocks even with fresh progress', () => {
  const dir = sandbox();
  const r = run(dir, [task({ last_progress_at: FRESH, next_evidence_due: PAST_DUE })]);
  assert.equal(r.json.decision, 'block');
});

test('non-PM requester and waiting_on elsewhere allows', () => {
  const dir = sandbox();
  const r = run(dir, [task({
    requester_addr: 'cookys/hostx/worker--claude',
    waiting_on: 'person:cookys/hostx/worker--claude',
  })]);
  assert.equal(r.json, null);
});

test('P1 and null priority allow', () => {
  const dir = sandbox();
  assert.equal(run(dir, [task({ priority: 'P1' })]).json, null);
  assert.equal(run(dir, [task({ priority: null })]).json, null);
});

test('ended cancelled and done allow', () => {
  const dir = sandbox();
  assert.equal(run(dir, [task({ state: 'cancelled' })]).json, null);
  assert.equal(run(dir, [task({ state: 'done' })]).json, null);
  assert.equal(run(dir, [task({ ended_at_ms: NOW - 1000 })]).json, null);
});

test('a non-PM seat allows and does not need a fleet answer', () => {
  const dir = sandbox();
  const r = run(dir, [task({})], { AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/worker--claude', FLEET_EXIT: '9' });
  assert.equal(r.json, null);
  assert.equal(r.errLines.length, 0);
});

test('hub failure blocks as 狀態未知 (exit 3/4, timeout, bad JSON, non-array)', () => {
  const cases = [
    { env: { FLEET_EXIT: '3' }, body: '[]' },
    { env: { FLEET_EXIT: '4' }, body: '' },
    { env: { FLEET_BIN_MODE: 'hang' }, body: '[]', timeout: '200' },
    { env: {}, body: '{not json' },
    { env: {}, body: '{"tasks":[]}' },
  ];
  for (const c of cases) {
    const dir = sandbox();
    if (c.env.FLEET_BIN_MODE === 'hang') {
      fs.writeFileSync(path.join(dir, 'fleet'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    }
    const extra = { ...c.env };
    delete extra.FLEET_BIN_MODE;
    if (c.timeout) extra.AUTOPILOT_PM_P0_FLEET_TIMEOUT_MS = c.timeout;
    const r = run(dir, c.body, extra);
    assert.equal(r.status, 0, c.body);
    assert.equal(r.json && r.json.decision, 'block', c.body);
    assert.equal(r.json.stop_unknown, true, c.body);
    assert.match(r.json.reason, /狀態未知/);
    assert.match(r.json.reason, /重讀或查 counts/);
    assert.ok(auditRows(dir).some((row) => row.gate === 'pm-p0-stop-gate' && row.verdict === 'block'));
  }
});

test('25 consecutive stops all block, including stop_hook_active', () => {
  const dir = sandbox();
  for (let i = 0; i < 25; i += 1) {
    const r = run(dir, [task({})], {}, i % 2 === 0 ? { stop_hook_active: true } : {});
    assert.equal(r.json && r.json.decision, 'block', `run ${i}`);
  }
});

test('override env allows and writes an audit row', () => {
  const dir = sandbox();
  const r = run(dir, [task({})], { AUTOPILOT_PM_P0_STOP_GATE: 'off' });
  assert.equal(r.json, null);
  assert.equal(r.errLines.length, 0);
  assert.ok(auditRows(dir).some((row) => row.verdict === 'override' && row.gate === 'pm-p0-stop-gate'));
});

test('selectStalled: no timestamps counts as stalled; a comment newer than 10 min does not', () => {
  const bare = task({ last_progress_at: null, next_evidence_due: null, comments: [] });
  assert.equal(selectStalled([bare], NOW).length, 1);
  const commented = task({
    last_progress_at: STALE,
    comments: [{ at: FRESH, text: '剛回過' }],
  });
  assert.equal(selectStalled([commented], NOW).length, 0);
});

test('negative control: a selectStalled that returns [] lets the stalled P0 through', () => {
  // Mutation drops every stalled row. The same fixture blocks under the real hook (test above).
  const mutated = SRC.replace(
    'function selectStalled(tasks, nowMs = Date.now()) {',
    'function selectStalled(tasks, nowMs = Date.now()) { return []; void tasks; void nowMs;',
  ).replace("require('../scripts/lib/fleet-read-cache.js')", `require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'fleet-read-cache.js'))})`);
  assert.notEqual(mutated, SRC);
  const dir = sandbox();
  const file = path.join(dir, 'pm-p0-stop-gate.js');
  fs.writeFileSync(file, mutated);
  fs.copyFileSync(path.join(__dirname, 'stop-aggregator-lib.js'), path.join(dir, 'stop-aggregator-lib.js'));
  const fixture = path.join(dir, 'tasks.json');
  fs.writeFileSync(fixture, JSON.stringify([task({})]));
  const r = spawnSync(process.execPath, [file], {
    input: '{}',
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: path.join(dir, 'state'),
      AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'),
      AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude',
      FLEET_BIN: path.join(dir, 'fleet'),
      AUTOPILOT_FLEET_READ_CACHE: '0',
      FLEET_STDOUT_FILE: fixture,
    },
  });
  assert.equal((r.stdout || '').trim(), '');
  assert.equal(r.status, 0);
});

test('selectStalled: waiting_on person:<...>/pm--claude-helper is not the PM seat', () => {
  const { selectStalled: sel } = require('./pm-p0-stop-gate.js');
  const mk = (w) => [{ priority: 'P0', state: 'waiting', requester_addr: 'ns/c/worker--claude', waiting_on: w, task_id: 'T' }];
  assert.equal(sel(mk('person:ns/c/pm--claude-helper msg:X')).length, 0);
  assert.equal(sel(mk('person:ns/c/pm--claude msg:X')).length, 1);
});

test('selectStalled: person:ns/workerpm--claude and a row without state do not block', () => {
  const { selectStalled: sel } = require('./pm-p0-stop-gate.js');
  assert.equal(sel([{ priority: 'P0', state: 'waiting', requester_addr: 'ns/c/w--claude', waiting_on: 'person:ns/workerpm--claude', task_id: 'T' }]).length, 0);
  assert.equal(sel([{ priority: 'P0', requester_addr: 'ns/c/pm--claude', task_id: 'T' }]).length, 0);
});
