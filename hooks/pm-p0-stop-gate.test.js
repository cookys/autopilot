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

let runSeq = 0;
// Hook-slim C2: the gate is hint-only. stdout never carries a decision; a stalled P0 is one row in the advisory queue.
function queued(dir, session) {
  const qdir = path.join(dir, 'live', 'advisory-queue');
  try { return fs.readdirSync(qdir).filter((name) => name.startsWith(`${session}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name)).flatMap((name) => fs.readFileSync(path.join(qdir, name), 'utf8').split('\n').filter(Boolean).map(JSON.parse)); }
  catch { return []; }
}
function run(dir, tasks, envExtra = {}, payloadExtra = {}) {
  const fixture = path.join(dir, 'tasks.json');
  if (tasks !== undefined) fs.writeFileSync(fixture, typeof tasks === 'string' ? tasks : JSON.stringify(tasks));
  const payload = { session_id: `sess-p0-${++runSeq}`, ...payloadExtra };
  const env = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'),
    AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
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
  const out = (r.stdout || '').trim();
  assert.equal(out, '', 'a reminder gate writes nothing to stdout (no decision, no block)');
  const hints = queued(dir, payload.session_id).filter((x) => x.source === 'pm-p0-stop-gate').map((x) => x.text);
  const json = hints.length ? { hinted: true, reason: hints.join('\n') } : null;
  return { status: r.status, json, out, errLines, audit: dir, session: payload.session_id };
}

function auditRows(dir) {
  const p = path.join(dir, 'audit.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('stalled P0 requested by the PM is hinted (not blocked), names the four dispositions and cites the read', () => {
  const dir = sandbox();
  const r = run(dir, [task({})]);
  assert.equal(r.status, 0);
  assert.equal(r.json.hinted, true);
  assert.match(r.json.reason, /01M9P0TASKAAAAAAAAAAAAAAAA1/);
  assert.match(r.json.reason, new RegExp(STALE));
  assert.match(r.json.reason, /卡在核對範圍/);
  assert.match(r.json.reason, /waiting_on=/);
  assert.match(r.json.reason, /裁定/);
  assert.match(r.json.reason, /改派/);
  assert.match(r.json.reason, /預授 go/);
  assert.match(r.json.reason, /救席/);
  assert.match(r.json.reason, /依據：fleet tasks --all --json（讀取快取） 產生於 \d\d:\d\d:\d\d（\d+ 秒前）$/);
  assert.ok(auditRows(dir).some((row) => row.gate === 'pm-p0-stop-gate' && row.verdict === 'hint' && row.hint === 'queued' && Number.isFinite(row.evidence_at_ms)));
  assert.equal(r.errLines.length, 0);
});

test('waiting_on person:...pm--claude is hinted even when the requester is not the PM', () => {
  const dir = sandbox();
  const r = run(dir, [task({
    requester_addr: 'cookys/hostx/worker--claude',
    waiting_on: 'person:cookys/hostx/pm--claude',
  })]);
  assert.equal(r.json.hinted, true);
  assert.match(r.json.reason, /person:cookys\/hostx\/pm--claude/);
});

test('a fresh P0 allows', () => {
  const dir = sandbox();
  const r = run(dir, [task({ last_progress_at: FRESH })]);
  assert.equal(r.json, null);
  assert.equal(r.out, '');
});

test('next_evidence_due in the past is hinted even with fresh progress', () => {
  const dir = sandbox();
  const r = run(dir, [task({ last_progress_at: FRESH, next_evidence_due: PAST_DUE })]);
  assert.equal(r.json.hinted, true);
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

test('hub failure is unknown: allowed, no hint, one unknown_allow audit row (exit 3/4, timeout, bad JSON, non-array)', () => {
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
    assert.equal(r.json, null, c.body);
    const audit = auditRows(dir).filter((row) => row.gate === 'pm-p0-stop-gate');
    assert.deepEqual(audit.map((row) => row.verdict), ['unknown_allow'], c.body);
    assert.match(audit[0].reason, /^unknown_allow: \S/);
  }
});

test('25 consecutive stops of one session never block; the same list is hinted once per 10 minutes', () => {
  const dir = sandbox();
  for (let i = 0; i < 25; i += 1) {
    const r = run(dir, [task({})], {}, { session_id: 'sess-same', ...(i % 2 === 0 ? { stop_hook_active: true } : {}) });
    assert.equal(r.status, 0, `run ${i}`);
  }
  assert.equal(queued(dir, 'sess-same').length, 1);
  const verdicts = auditRows(dir).map((row) => row.hint);
  assert.equal(verdicts.filter((v) => v === 'queued').length, 1);
  // Same-state-once: the 24 repeats never reach the advisory queue; each writes one repeat_suppressed row.
  assert.equal(auditRows(dir).filter((row) => row.verdict === 'repeat_suppressed').length, 24);
});

test('negative control: a gate that blocks again (decision on stdout) is caught by the stdout assert', () => {
  const dir = sandbox();
  const file = path.join(dir, 'pm-p0-stop-gate.js');
  const mutated = SRC.replace("auditRow(env, payload, 'hint', reason, { hint: queued, evidence_at_ms: st.readAtMs });\n  return null;", "return { decision: 'block', reason };")
    .replace("require('../scripts/lib/fleet-read-cache.js')", `require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'fleet-read-cache.js'))})`)
    .replace(/require\('\.\/lib\/tri-state\.js'\)/g, `require(${JSON.stringify(path.join(__dirname, 'lib', 'tri-state.js'))})`);
  assert.notEqual(mutated, SRC);
  fs.writeFileSync(file, mutated);
  fs.copyFileSync(path.join(__dirname, 'stop-aggregator-lib.js'), path.join(dir, 'stop-aggregator-lib.js'));
  // The lib resolves ./_shared/gate-registry.js (and hook-log.js) relative to itself; the mutant sandbox needs the tree too.
  fs.cpSync(path.join(__dirname, '_shared'), path.join(dir, '_shared'), { recursive: true });
  const fixture = path.join(dir, 'tasks.json');
  fs.writeFileSync(fixture, JSON.stringify([task({})]));
  const r = spawnSync(process.execPath, [file], { input: JSON.stringify({ session_id: 'neg' }), encoding: 'utf8', env: { ...process.env, HOME: dir, XDG_STATE_HOME: path.join(dir, 'state'), AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
    AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'), AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude', FLEET_BIN: path.join(dir, 'fleet'), AUTOPILOT_FLEET_READ_CACHE: '0', FLEET_STDOUT_FILE: fixture } });
  assert.match(r.stdout, /"decision":"block"/, 'the mutant blocks, so the run() assert on empty stdout is a live check');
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
    'function selectStalled(tasks, nowMs = Date.now(), leaseProgress = null) {',
    'function selectStalled(tasks, nowMs = Date.now(), leaseProgress = null) { return []; void tasks; void nowMs; void leaseProgress;',
  ).replace("require('../scripts/lib/fleet-read-cache.js')", `require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'fleet-read-cache.js'))})`)
    .replace(/require\('\.\/lib\/tri-state\.js'\)/g, `require(${JSON.stringify(path.join(__dirname, 'lib', 'tri-state.js'))})`);
  assert.notEqual(mutated, SRC);
  const dir = sandbox();
  const file = path.join(dir, 'pm-p0-stop-gate.js');
  fs.writeFileSync(file, mutated);
  fs.copyFileSync(path.join(__dirname, 'stop-aggregator-lib.js'), path.join(dir, 'stop-aggregator-lib.js'));
  // The lib resolves ./_shared/gate-registry.js (and hook-log.js) relative to itself; the mutant sandbox needs the tree too.
  fs.cpSync(path.join(__dirname, '_shared'), path.join(dir, '_shared'), { recursive: true });
  const fixture = path.join(dir, 'tasks.json');
  fs.writeFileSync(fixture, JSON.stringify([task({})]));
  const r = spawnSync(process.execPath, [file], {
    input: JSON.stringify({ session_id: 'mut' }),
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: dir,
      XDG_STATE_HOME: path.join(dir, 'state'),
      AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'),
      AUTOPILOT_FLEET_ADDRESS: 'cookys/hostx/pm--claude',
      FLEET_BIN: path.join(dir, 'fleet'),
      AUTOPILOT_FLEET_READ_CACHE: '0',
      AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
      FLEET_STDOUT_FILE: fixture,
    },
  });
  assert.equal((r.stdout || '').trim(), '');
  assert.equal(queued(dir, 'mut').length, 0, 'the mutant queues no hint; the real hook does (first test)');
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

test('lease progress events: fresh progress:commit/progress:test suppresses reminder; stale (>10 min) still fires', () => {
  const dir = sandbox();
  const stateDir = path.join(dir, 'fleet-state');
  fs.mkdirSync(stateDir, { recursive: true });
  const now = Date.now();
  const staleIso = new Date(now - 20 * 60 * 1000).toISOString();

  // 1. Fresh progress:commit event -> no reminder
  fs.writeFileSync(path.join(stateDir, 'agent-events.jsonl'), JSON.stringify({
    schema: 'autopilot.agent-event/1',
    ts: now - 2 * 60 * 1000,
    state: 'stage',
    task_id: 'T-FRESH-COMMIT',
    detail: 'progress:commit abcdef1234567890',
  }) + '\n');
  let r = run(dir, [task({ id: 'T-FRESH-COMMIT', last_progress_at: staleIso })], { AUTOPILOT_FLEET_STATE_DIR: stateDir });
  assert.equal(r.status, 0);
  assert.equal(r.json, null, 'fresh progress:commit must suppress reminder');

  // 2. Fresh progress:test event -> no reminder
  fs.writeFileSync(path.join(stateDir, 'agent-events.jsonl'), JSON.stringify({
    schema: 'autopilot.agent-event/1',
    ts: now - 3 * 60 * 1000,
    state: 'stage',
    task_id: 'T-FRESH-TEST',
    detail: 'progress:test node --test rc=0',
  }) + '\n');
  r = run(dir, [task({ id: 'T-FRESH-TEST', last_progress_at: staleIso })], { AUTOPILOT_FLEET_STATE_DIR: stateDir });
  assert.equal(r.status, 0);
  assert.equal(r.json, null, 'fresh progress:test must suppress reminder');

  // 3. Stale (>10 min) progress:commit event -> reminder still fires
  fs.writeFileSync(path.join(stateDir, 'agent-events.jsonl'), JSON.stringify({
    schema: 'autopilot.agent-event/1',
    ts: now - 15 * 60 * 1000,
    state: 'stage',
    task_id: 'T-STALE-COMMIT',
    detail: 'progress:commit abcdef1234567890',
  }) + '\n');
  r = run(dir, [task({ id: 'T-STALE-COMMIT', last_progress_at: staleIso })], { AUTOPILOT_FLEET_STATE_DIR: stateDir });
  assert.equal(r.status, 0);
  assert.equal(r.json && r.json.hinted, true, 'stale (>10 min) progress:commit must still fire reminder');
});
