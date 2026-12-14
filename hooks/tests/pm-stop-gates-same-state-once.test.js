'use strict';
/**
 * pm-stop-gates-same-state-once — both PM Stop reminder gates must send an actionable reminder only once per
 * state (PM ruling 01M9K9EM79K96S5PTNVZQ6WQER): a repeat with the same hit signature writes one audit row
 * `verdict: repeat_suppressed` and no hint / no stdout; a changed signature (new task, task left, reason
 * changed) reminds again; a deleted signature file reminds once more.
 *
 * Sandbox like hooks/pm-p0-stop-gate.test.js: `fleet` is a temp-dir stub (FLEET_BIN), HOME / XDG_STATE_HOME /
 * AUTOPILOT_LIVE_DIR / AUTOPILOT_STOP_AUDIT point at that temp dir; the real fleet binary is never invoked.
 * The stub reads the task rows from FLEET_STDOUT_FILE so a scenario can change the hit set between runs.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const P0 = path.join(REPO, 'hooks', 'pm-p0-stop-gate.js');
const BACKLOG = path.join(REPO, 'hooks', 'pm-backlog-stop-gate.js');
const PM_ADDR = 'ns/courier/pm--claude';
const WAKE = '<channel source="fleet" from="ns/courier/x@u" message_id="01M8AAAAAAAAAAAAAAAAAAAAAA" kind="chat">ping</channel>';
let tpSeq = 0;
/** A transcript whose last user message is a fleet wake-up, so the backlog gate takes the hint path (advisory queue). */
function wakeTranscript(dir) {
  const p = path.join(dir, `t-${++tpSeq}.jsonl`);
  fs.writeFileSync(p, `${JSON.stringify({ type: 'user', message: { role: 'user', content: WAKE } })}\n`);
  return p;
}

const NOW = Date.now();
const STALE = new Date(NOW - 11 * 60 * 1000).toISOString();
const HOUR = 3600 * 1000;

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-same-state-'));
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/bin/sh
if [ "\$1" = "tasks" ]; then cat "\$FLEET_STDOUT_FILE"; exit 0; fi
if [ "\$1" = "pm" ]; then cat "\$FLEET_STDOUT_FILE"; exit 0; fi
if [ "\$1" = "task" ] && [ "\$2" = "show" ]; then
  f="\$STUB_DIR/show-\$3.json"
  if [ -f "\$f" ]; then cat "\$f"; exit 0; fi
  exit 1
fi
echo "unexpected \$*" >&2
exit 2
`);
  fs.chmodSync(bin, 0o755);
  return dir;
}

function envFor(dir, extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION|STUB)/.test(k)) delete env[k];
  return {
    ...env,
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    AUTOPILOT_LIVE_DIR: path.join(dir, 'live'),
    AUTOPILOT_STOP_AUDIT: path.join(dir, 'audit.jsonl'),
    AUTOPILOT_FLEET_ADDRESS: PM_ADDR,
    FLEET_BIN: path.join(dir, 'fleet'),
    AUTOPILOT_FLEET_READ_CACHE: '0',
    STUB_DIR: path.join(dir, 'stub'),
    PATH: process.env.PATH,
    ...extra,
  };
}

const auditRows = (dir) => (fs.existsSync(path.join(dir, 'audit.jsonl'))
  ? fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function queued(dir, session, gate) {
  const qdir = path.join(dir, 'live', 'advisory-queue');
  try {
    return fs.readdirSync(qdir)
      .filter((name) => name.startsWith(`${session}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name))
      .flatMap((name) => fs.readFileSync(path.join(qdir, name), 'utf8').split('\n').filter(Boolean).map(JSON.parse))
      .filter((x) => x.source === gate);
  } catch { return []; }
}

// ---- p0: fleet tasks --all --json from FLEET_STDOUT_FILE ----
function p0Task(id, over = {}) {
  return {
    id, priority: 'P0', state: 'running', ended_at_ms: null,
    requester_addr: PM_ADDR, waiting_on: '', last_progress_at: STALE,
    progress: '卡住', comments: [], next_evidence_due: new Date(NOW + HOUR).toISOString(), ...over,
  };
}
let p0Seq = 0;
const hintCounts = new Map(); // dir -> { session -> hints queued so far } (deltas per run)
function runP0(dir, tasks, envExtra = {}, session = `sess-p0-once-${++p0Seq}`) {
  const beforeAudit = auditRows(dir).length;
  const fixture = path.join(dir, `tasks-${++p0Seq}.json`);
  fs.writeFileSync(fixture, JSON.stringify(tasks));
  const env = envFor(dir, { FLEET_STDOUT_FILE: fixture, ...envExtra });
  delete env.AUTOPILOT_PM_P0_STOP_GATE;
  const r = spawnSync(process.execPath, [P0], { input: JSON.stringify({ session_id: session }), env, encoding: 'utf8' });
  assert.equal(r.status, 0, `exit 0 (stderr: ${r.stderr})`);
  assert.equal(r.stdout.trim(), '', 'a reminder gate writes nothing to stdout');
  // This run's rows only: the queue file and the audit log persist across runs, so count deltas.
  const hintsNow = queued(dir, session, 'pm-p0-stop-gate').length;
  const seen = hintCounts.get(dir) || {};
  const newHints = hintsNow - (seen[session] || 0);
  seen[session] = hintsNow;
  hintCounts.set(dir, seen);
  const audit = auditRows(dir).slice(beforeAudit).filter((x) => x.session === session && x.gate === 'pm-p0-stop-gate');
  return { session, newHints, audit };
}

const p0StateFile = (dir, session) => path.join(dir, '.local', 'state', 'fleet', 'pm-p0-stop-gate', `${session}.json`);

test('p0: the same stalled batch reminds once; the second run is repeat_suppressed', () => {
  const dir = sandbox();
  const tasks = [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1')];
  const a = runP0(dir, tasks, {}, 'sess-p0-repeat');
  assert.equal(a.newHints, 1, 'first run hints');
  assert.equal(a.audit.filter((x) => x.verdict === 'hint').length, 1);
  const b = runP0(dir, tasks, {}, 'sess-p0-repeat');
  assert.equal(b.newHints, 0, 'same signature: no second hint');
  assert.ok(b.audit.some((x) => x.verdict === 'repeat_suppressed'), 'audit row repeat_suppressed');
  assert.equal(b.audit.filter((x) => x.verdict === 'hint').length, 0);
});

test('p0: a second stalled task changes the signature and reminds again', () => {
  const dir = sandbox();
  runP0(dir, [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1')], {}, 'sess-p0-grow');
  const b = runP0(dir, [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1'), p0Task('01M9P0BBBBBBBBBBBBBBBBBBB2')], {}, 'sess-p0-grow');
  assert.equal(b.newHints, 1, 'new hit: remind again');
  assert.ok(b.audit.some((x) => x.verdict === 'hint'));
  assert.equal(b.audit.filter((x) => x.verdict === 'repeat_suppressed').length, 0);
});

test('p0: the same task changing how it stalled (stale -> due past) changes the signature and reminds again', () => {
  const dir = sandbox();
  runP0(dir, [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1')], {}, 'sess-p0-why');
  const b = runP0(dir, [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1', { next_evidence_due: new Date(NOW - HOUR).toISOString() })], {}, 'sess-p0-why');
  assert.equal(b.newHints, 1, 'reason changed: remind again');
  assert.equal(b.audit.filter((x) => x.verdict === 'repeat_suppressed').length, 0);
});

test('p0: negative control — deleting the signature file makes the same batch remind once more', () => {
  const dir = sandbox();
  const tasks = [p0Task('01M9P0AAAAAAAAAAAAAAAAAA1')];
  const a = runP0(dir, tasks, {}, 'sess-p0-neg');
  assert.equal(a.newHints, 1);
  const sigFile = p0StateFile(dir, a.session);
  assert.ok(fs.existsSync(sigFile), 'signature file exists (0600 dir)');
  assert.equal(fs.statSync(sigFile).mode & 0o777, 0o600, 'signature file mode 0600');
  fs.rmSync(sigFile);
  const b = runP0(dir, tasks, {}, 'sess-p0-neg');
  // The reminder fired again: one new `hint` audit row. (The advisory-queue row may still be deduped by
  // tri-state's own 10-minute marker; the audit row is the evidence the gate reminded.)
  assert.equal(b.audit.filter((x) => x.verdict === 'hint').length, 1, 'deleted signature: remind once more');
  assert.equal(b.audit.filter((x) => x.verdict === 'repeat_suppressed').length, 0);
});

// ---- backlog: fleet pm status + task show from STUB_DIR ----
function backlogTask(id, shortId, over = {}) {
  return { id, short_id: shortId, title: '某張單', state: 'running', owner: 'ns/courier/worker--claude', overdue: true, stuck: false, waiting_on: null, last_progress_at_ms: NOW - 5 * HOUR, next_evidence_due_ms: NOW - 2 * HOUR, ...over };
}
function setBacklogFleet(dir, tasks) {
  const stubDir = path.join(dir, 'stub');
  fs.rmSync(stubDir, { recursive: true, force: true });
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'status.json'), JSON.stringify({ schema: 'fleet.pm.status', projects: [{ project: 'p', tasks }] }));
  for (const t of tasks) {
    fs.writeFileSync(path.join(stubDir, `show-${t.id}.json`), JSON.stringify({ task_id: t.id, requester: PM_ADDR, evidence_extensions: [], deadline_extensions: [] }));
  }
}
let bkSeq = 0;
function runBacklog(dir, tasks, envExtra = {}, session = `sess-bk-once-${++bkSeq}`) {
  setBacklogFleet(dir, tasks);
  const beforeAudit = auditRows(dir).length;
  const beforeHints = queued(dir, session, 'pm-backlog-stop-gate').length;
  const env = envFor(dir, { FLEET_STDOUT_FILE: path.join(dir, 'stub', 'status.json'), AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS: '3000', ...envExtra });
  // A fleet wake-up transcript: the gate then queues the hint (advisory queue) instead of a systemMessage on stdout.
  const r = spawnSync(process.execPath, [BACKLOG], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: session, transcript_path: wakeTranscript(dir), stop_hook_active: false }), env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `exit 0 (stderr: ${r.stderr})`);
  assert.ok(!/"decision"/.test(r.stdout), 'reminder gate must not emit a decision');
  assert.equal(r.stdout.trim(), '', 'wake-turn reminders go to the advisory queue, never stdout');
  // This run's rows only: the queue file and the audit log persist across runs, so count deltas.
  const newHints = queued(dir, session, 'pm-backlog-stop-gate').length - beforeHints;
  const audit = auditRows(dir).slice(beforeAudit).filter((x) => x.session === session && x.gate === 'pm-backlog-stop-gate');
  return { session, newHints, audit };
}

test('backlog: the same RED batch reminds once; the second run is repeat_suppressed', () => {
  const dir = sandbox();
  const tasks = [backlogTask('01M8BKAAAAAAAAAAAAAAAAAA1', '01M8BK1')];
  const a = runBacklog(dir, tasks, {}, 'sess-bk-repeat');
  assert.equal(a.newHints, 1, 'first run hints');
  assert.match(queued(dir, 'sess-bk-repeat', 'pm-backlog-stop-gate')[0].text, /01M8BK1/);
  const b = runBacklog(dir, tasks, {}, 'sess-bk-repeat');
  assert.equal(b.newHints, 0, 'same signature: no second hint');
  assert.ok(b.audit.some((x) => x.verdict === 'repeat_suppressed'), 'audit row repeat_suppressed');
});

test('backlog: a second RED task changes the signature and reminds again', () => {
  const dir = sandbox();
  runBacklog(dir, [backlogTask('01M8BKAAAAAAAAAAAAAAAAAA1', '01M8BK1')], {}, 'sess-bk-grow');
  const b = runBacklog(dir, [backlogTask('01M8BKAAAAAAAAAAAAAAAAAA1', '01M8BK1'), backlogTask('01M8BKBBBBBBBBBBBBBBBBBB2', '01M8BK2')], {}, 'sess-bk-grow');
  assert.equal(b.newHints, 1, 'new hit: remind again');
  assert.equal(b.audit.filter((x) => x.verdict === 'repeat_suppressed').length, 0);
});

test('backlog: negative control — deleting the signature file makes the same batch remind once more', () => {
  const dir = sandbox();
  const tasks = [backlogTask('01M8BKAAAAAAAAAAAAAAAAAA1', '01M8BK1')];
  const a = runBacklog(dir, tasks, {}, 'sess-bk-neg');
  assert.equal(a.newHints, 1);
  const sigFile = path.join(dir, 'live', 'pm-backlog-gate', 'pm--claude.json');
  assert.ok(fs.existsSync(sigFile), 'seat state file exists');
  fs.rmSync(sigFile); // whole seat state file gone: last_remind_sig lost
  const b = runBacklog(dir, tasks, {}, 'sess-bk-neg');
  // The reminder fired again: one new `hint` audit row (the queue row may be deduped by tri-state's 10-min marker).
  assert.equal(b.audit.filter((x) => x.verdict === 'hint').length, 1, 'deleted signature: remind once more');
  assert.equal(b.audit.filter((x) => x.verdict === 'repeat_suppressed').length, 0);
});