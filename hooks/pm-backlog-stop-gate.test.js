// fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
'use strict';
// M1 PM backlog Stop gate (plan pm:knowledge/plans/2026-12-02-mechanize-backlog-gates.md#M1).
// Everything runs in a sandbox: HOME, state, audit and patrol files are temp; `fleet` is a stub (FLEET_BIN) that serves
// fixture JSON, so nothing reaches the real fleet or the real claude config dir. Each scenario returns true when the
// observed behaviour is the specified one; negative controls run it against a deliberately broken copy and must be false.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
const HOOKS = __dirname;
const SRC = fs.readFileSync(path.join(HOOKS, 'pm-backlog-stop-gate.js'), 'utf8');
const LIB_SRC = fs.readFileSync(path.join(HOOKS, 'stop-aggregator-lib.js'), 'utf8');
const { evaluate } = require('./pm-backlog-stop-gate.js');
const { notifyPatrol, deriveTaskId, MEMBERS, CLASS_ORDER, MEMBER_TABLE } = require('./stop-aggregator-lib.js');

const SB = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-backlog-'));
process.on('exit', () => fs.rmSync(SB, { recursive: true, force: true }));
const LIVE = path.join(SB, 'live'); fs.mkdirSync(LIVE, { mode: 0o700 });
const AUDIT = path.join(SB, 'audit.jsonl');
const PATROL = path.join(SB, 'patrol.jsonl');
const STUBDIR = path.join(SB, 'stub'); fs.mkdirSync(STUBDIR);
const STUB = path.join(SB, 'fleet-stub.js');
fs.writeFileSync(STUB, `#!/usr/bin/env node
const fs=require('fs');const d=process.env.STUB_DIR;const a=process.argv.slice(2);try{fs.appendFileSync(d+'/calls.log',a.join(' ')+'\\n');}catch{}const mode=process.env.STUB_MODE||'';
if(mode==='fail'){process.stderr.write('boom\\n');process.exit(1);}
if(mode==='hang'){setTimeout(()=>{},60000);return;}
if(mode==='garbage'){process.stdout.write('not json');process.exit(0);}
if(mode==='exit3'){process.stderr.write('truncated\\n');process.stdout.write('{"projects":[{"tasks":[]}]}');process.exit(3);}
if(mode==='exit4'){process.stderr.write('unread\\n');process.exit(4);}
if(a[0]==='pm'){process.stdout.write(fs.readFileSync(d+'/status.json','utf8'));process.exit(0);}
if(a[0]==='task'&&a[1]==='show'){try{process.stdout.write(fs.readFileSync(d+'/show-'+a[2]+'.json','utf8'));process.exit(0);}catch{process.exit(1);}}
process.exit(1);
`, { mode: 0o755 });

const PM_ADDR = 'ns/courier/pm--claude';
const ME = 'pm--claude';
const NOW = Date.now();
const HOUR = 3600 * 1000;
let seq = 0;
const sid = (t) => `pb-${t}-${process.pid}-${++seq}`;
const rows = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const WAKE = '<channel source="fleet" from="ns/courier/x@u" message_id="01M8AAAAAAAAAAAAAAAAAAAAAA" kind="chat">ping</channel>';
const OPER = '請看一下現在的狀況';
function transcript(userText, extra = '') {
  const p = path.join(SB, `t-${++seq}.jsonl`);
  fs.writeFileSync(p, `${JSON.stringify({ type: 'user', message: { role: 'user', content: userText } })}\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `好${extra}` }] } })}\n`);
  return p;
}

function task(over = {}) {
  return { id: '01M8TASKAAAAAAAAAAAAAAAAA1', short_id: '01M8TASK', title: '某張單', state: 'running', owner: 'ns/courier/worker--claude', overdue: false, stuck: false, waiting_on: null, last_progress_at_ms: NOW - 5 * HOUR, next_evidence_due_ms: NOW - 2 * HOUR, ...over };
}
function setFleet(tasks, shows = {}) {
  fs.rmSync(STUBDIR, { recursive: true, force: true }); fs.mkdirSync(STUBDIR);
  fs.writeFileSync(path.join(STUBDIR, 'status.json'), JSON.stringify({ schema: 'fleet.pm.status', projects: [{ project: 'p', tasks }] }));
  for (const t of tasks) fs.writeFileSync(path.join(STUBDIR, `show-${t.id}.json`), JSON.stringify({ task_id: t.id, requester: PM_ADDR, evidence_extensions: [], deadline_extensions: [], ...(shows[t.id] || {}) }));
}
function envFor(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(FLEET|AUTOPILOT_|CLAUDE_CODE_SESSION)/.test(k)) delete env[k];
  return {
    ...env, AUTOPILOT_FLEET_READ_CACHE: '0', HOME: SB, XDG_STATE_HOME: path.join(SB, 'xdg'), AUTOPILOT_LIVE_DIR: LIVE, AUTOPILOT_STOP_AUDIT: AUDIT, AUTOPILOT_PATROL_NOTICES: PATROL,
    AUTOPILOT_HOOK_LOG: 'off', AUTOPILOT_PATROL_ROLLUP_MS: '0', FLEET_BIN: STUB, STUB_DIR: STUBDIR, AUTOPILOT_FLEET_ADDRESS: PM_ADDR, AUTOPILOT_PM_BACKLOG_FLEET_TIMEOUT_MS: '3000', ...extra,
  };
}
function runHook(file, tp, env, session = sid('s')) {
  const r = spawnSync(process.execPath, [file], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: session, transcript_path: tp, stop_hook_active: false }), encoding: 'utf8', env, cwd: SB, timeout: 60000 });
  assert.equal(r.status, 0, `exit 0 (stderr: ${r.stderr})`);
  const stdout = r.stdout.trim();
  // Hook-slim C2: the gate is hint-only. Its stdout never carries a decision; the RED list goes to the advisory queue.
  assert.ok(!/"decision"/.test(stdout), `reminder gate must not emit a decision: ${stdout}`);
  const hint = queuedHint(session);
  const json = stdout ? JSON.parse(stdout) : (hint ? { hinted: true, reason: hint } : null);
  return { out: stdout || (hint ? 'HINT' : ''), stdout, hint, json, stderr: r.stderr, session };
}
function queueRows(session) {
  const dir = path.join(LIVE, 'advisory-queue');
  try { return fs.readdirSync(dir).filter((name) => name.startsWith(`${session}.`) && /\.\d+\.[0-9a-f]{12}\.jsonl$/.test(name)).flatMap((name) => rows(path.join(dir, name))); }
  catch { return []; }
}
function queuedHint(session) {
  const got = queueRows(session).filter((x) => x.source === 'pm-backlog-stop-gate').map((x) => x.text);
  return got.length ? got.join('\n') : null;
}
const core = (text) => String(text || '').split('\n').filter((l) => !l.startsWith('依據：')).join('\n');
function mutant(name, from, to) {
  assert.ok(SRC.includes(from), `mutation anchor present for ${name}`);
  const dir = path.join(SB, `mut-${name}`); fs.mkdirSync(dir, { recursive: true });
  const src = SRC.replace(from, to).replace(/require\('\.\/(stop-aggregator-lib|live-session-lib)\.js'\)/g, (_m, n) => `require(${JSON.stringify(path.join(HOOKS, `${n}.js`))})`).replace(/require\('\.\/lib\/tri-state\.js'\)/g, `require(${JSON.stringify(path.join(HOOKS, 'lib', 'tri-state.js'))})`).replace(/require\('\.\.\/scripts\/lib\/fleet-read-cache\.js'\)/g, `require(${JSON.stringify(path.join(REPO, 'scripts', 'lib', 'fleet-read-cache.js'))})`).replace("require('../scripts/pm-ask.js')", `require(${JSON.stringify(path.join(REPO, 'scripts', 'pm-ask.js'))})`);
  const f = path.join(dir, 'pm-backlog-stop-gate.js'); fs.writeFileSync(f, src); return f;
}
const calls = () => (fs.existsSync(path.join(STUBDIR, 'calls.log')) ? fs.readFileSync(path.join(STUBDIR, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []);
const clearCalls = () => fs.rmSync(path.join(STUBDIR, 'calls.log'), { force: true });
const REAL = path.join(HOOKS, 'pm-backlog-stop-gate.js');
const fresh = () => { fs.rmSync(path.join(LIVE, 'pm-backlog-gate'), { recursive: true, force: true }); fs.rmSync(path.join(LIVE, 'fleet-hub-breaker'), { recursive: true, force: true }); fs.rmSync(PATROL, { force: true }); fs.rmSync(AUDIT, { force: true }); };

// ---- scenarios ----

function scShowCache(f) { // perf: pm status is live (no --max-age); cached task-show is re-read only when the row changed
  fresh();
  const ids = [1, 2, 3].map((n) => `01M8TASKAAAAAAAAAAAAAAAAA${n}`);
  const mk = (n, over = {}) => task({ id: ids[n], short_id: `01M8T${n}`, overdue: true, ...over });
  const all = () => [mk(0), mk(1), mk(2)];
  setFleet(all());
  const tp = transcript(WAKE);
  clearCalls();
  const a = runHook(f, tp, envFor());
  const c1 = calls();
  clearCalls();
  const b = runHook(f, tp, envFor()); // nothing changed
  const c2 = calls();
  clearCalls();
  const rows2 = all(); rows2[1] = mk(1, { next_evidence_due_ms: NOW + HOUR, overdue: false }); // PM extended #2 -> now not RED
  setFleet(rows2, { [ids[1]]: { evidence_extensions: [{ at_ms: NOW, by: PM_ADDR }] } });
  clearCalls();
  const c = runHook(f, tp, envFor());
  const c3 = calls();
  clearCalls();
  const rows3 = all(); rows3[2] = mk(2, { next_evidence_due_ms: NOW - 3 * HOUR }); // row #3 changed but still RED, extension by PM after RED
  setFleet(rows3, { [ids[2]]: { evidence_extensions: [{ at_ms: NOW + 1, by: PM_ADDR }] } });
  clearCalls();
  const d = runHook(f, tp, envFor());
  const c4 = calls();
  const shows = (cs) => cs.filter((l) => l.startsWith('task show'));
  return Boolean(
    a.json && a.json.hinted === true && /01M8T0/.test(a.json.reason) && /01M8T2/.test(a.json.reason)
    && shows(c1).length === 3 && c1.some((l) => l === 'pm status --json') && !c1.some((l) => /--max-age/.test(l))
    && shows(c2).length === 0 && c2.length === 1 && b.json && b.json.hinted === true && core(b.json.reason) === core(a.json.reason) && /依據：fleet pm status/.test(a.json.reason)
    && shows(c3).length === 0 && c.json && !/01M8T1/.test(c.json.reason) && /01M8T0/.test(c.json.reason) && /01M8T2/.test(c.json.reason) // #2 left RED: nothing to read
    && shows(c4).some((l) => l.includes(ids[2])) && d.json && /01M8T0/.test(d.json.reason) && /01M8T1/.test(d.json.reason) && !/01M8T2/.test(d.json.reason)); // #3 row changed -> re-read -> PM extension seen -> disposed
}
function scBlock(f) { // wake turn, PM's own overdue task with nothing done -> block naming it
  fresh(); setFleet([task({ overdue: true })]);
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && r.json.hinted === true && /01M8TASK/.test(r.json.reason));
}
function scFlagOnWaiting(f) { // overdue/stuck are booleans that co-exist with state waiting: still RED
  fresh(); setFleet([task({ state: 'waiting', overdue: true, waiting_on: 'task:01M8OTHERAAAAAAAAAAAAAAAAA' }), task({ id: '01M8TASKAAAAAAAAAAAAAAAAA2', short_id: '01M8TASK2', state: 'waiting', stuck: true, waiting_on: 'task:01M8OTHERAAAAAAAAAAAAAAAAA' })]);
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && /01M8TASK\b/.test(r.json.reason) && /01M8TASK2/.test(r.json.reason));
}
function scResultReported(f) { // result_reported waits for accept/reject
  fresh(); setFleet([task({ state: 'result_reported', owner: 'ns/courier/w--claude' })]);
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && r.json.hinted === true && /result_reported/.test(r.json.reason));
}
function manyAwaiting(n) { return Array.from({ length: n }, (_x, i) => task({ id: `01M8ACCEPTAAAAAAAAAAAAAA${String(i).padStart(2, '0')}`, short_id: `ACC${i}`, state: 'result_reported', owner: 'ns/courier/w--claude' })); }
function scAcceptDrain(f, n) { // > 5 awaiting-accept tasks: block reason carries ready Agent calls from pm-accept-drain.sh
  fresh(); setFleet(manyAwaiting(n));
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && r.json.hinted === true && /Agent\(description="accept queue 1\//.test(r.json.reason));
}
function scDriftOnly(f) { // 3 result_reported in status but already done per task show, plus 1 real: only the real one is listed
  fresh(); const ts = manyAwaiting(4); const shows = {}; ts.slice(0, 3).forEach((t) => { shows[t.id] = { state: 'done' }; });
  setFleet(ts, shows);
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && r.json.hinted === true && /ACC3/.test(r.json.reason) && !/ACC[012]\b/.test(r.json.reason));
}
function scDriftAll(f) { // every result_reported row is already done per task show -> silent, nothing to accept
  fresh(); const ts = manyAwaiting(3); const shows = {}; ts.forEach((t) => { shows[t.id] = { state: 'done' }; });
  setFleet(ts, shows);
  return runHook(f, transcript(WAKE), envFor()).out === '';
}
function scCleanAllow(f) { // nothing RED -> silent
  fresh(); setFleet([task({ state: 'running' })]);
  return runHook(f, transcript(WAKE), envFor()).out === '';
}
function scNonPm(f) { // a non-PM seat is never gated
  fresh(); const t = task({ overdue: true }); setFleet([t], { [t.id]: { requester: 'ns/courier/autopilot--claude' } }); // its own RED task: only the seat check can release it
  return runHook(f, transcript(WAKE), envFor({ AUTOPILOT_FLEET_ADDRESS: 'ns/courier/autopilot--claude' })).out === '';
}
function scOtherRequester(f) { // RED but requested by someone else: not this PM's backlog
  fresh(); const t = task({ overdue: true }); setFleet([t], { [t.id]: { requester: 'ns/courier/other-lead--claude' } });
  return runHook(f, transcript(WAKE), envFor()).out === '';
}
function scDisposed(f) { // PM extended the evidence due after the task went RED -> no block
  fresh(); const t = task({ overdue: true }); setFleet([t], { [t.id]: { evidence_extensions: [{ at_ms: NOW - 1 * HOUR, by: 'pm--claude', due_ms: NOW + HOUR }] } });
  return runHook(f, transcript(WAKE), envFor()).out === '';
}
function scStaleDisposition(f) { // an extension made BEFORE it went RED, or by someone else, is not a disposition
  fresh(); const t = task({ overdue: true }); setFleet([t], { [t.id]: { evidence_extensions: [{ at_ms: NOW - 9 * HOUR, by: 'pm--claude' }, { at_ms: NOW - 1 * HOUR, by: 'worker--claude' }] } });
  const r = runHook(f, transcript(WAKE), envFor());
  return Boolean(r.json && r.json.hinted === true);
}
function scOperatorTurn(f) { // operator-typed turn, fully inspected: reminder only
  fresh(); setFleet([task({ overdue: true })]);
  const r = runHook(f, transcript(OPER), envFor());
  return Boolean(r.json && !r.json.decision && /01M8TASK/.test(r.json.systemMessage) && rows(AUDIT).some((x) => x.gate === 'pm-backlog-stop-gate' && x.verdict === 'remind'));
}
function scOperatorUnseen(f) { // >25 RED left uninspected: operator-typed turn is reminded of the uninspected rest, never blocked
  fresh(); setFleet(manyAwaiting(30));
  const r = runHook(f, transcript(OPER), envFor());
  return Boolean(r.json && !r.json.decision && /另有 5 張未檢/.test(r.json.systemMessage || ''));
}
function scFleetFails(f, mode) { // unreadable fleet is unknown: the Stop is allowed and ONE unknown_allow audit row says why
  fresh(); setFleet([task({ overdue: true })]);
  const r = runHook(f, transcript(WAKE), envFor({ STUB_MODE: mode }));
  const audit = rows(AUDIT).filter((x) => x.session === r.session && x.gate === 'pm-backlog-stop-gate');
  return Boolean(r.stdout === '' && r.hint === null && audit.length === 1 && audit[0].verdict === 'unknown_allow' && /^unknown_allow: \S/.test(audit[0].reason));
}
function scTypedWait(f) { // PM wrote a typed waiting_on after the first RED sighting -> disposed; an untyped one is not
  fresh(); const t = task({ overdue: true }); setFleet([t]);
  const tp = transcript(WAKE);
  const a = runHook(f, tp, envFor());                 // first sighting: blocks, records waiting_on = null
  setFleet([{ ...t, waiting_on: 'task:01M8OTHERAAAAAAAAAAAAAAAAA' }]);
  const b = runHook(f, tp, envFor());
  setFleet([{ ...t, waiting_on: 'soonish' }]);
  fs.rmSync(path.join(LIVE, 'pm-backlog-gate'), { recursive: true, force: true });
  runHook(f, tp, envFor());
  setFleet([{ ...t, waiting_on: 'soonish2' }]);
  const c = runHook(f, tp, envFor());
  return Boolean(a.json && b.out === '' && c.json);
}

test('block: wake turn + PM-requested RED task without disposition -> block naming the task', () => assert.ok(scBlock(REAL)));
test('flags: overdue / stuck booleans on a waiting task are RED (not just state)', () => assert.ok(scFlagOnWaiting(REAL)));
test('7 awaiting-accept tasks: block reason has Agent calls', () => assert.ok(scAcceptDrain(REAL, 7)));
test('5 awaiting-accept tasks (== threshold): no Agent calls', () => assert.ok(!scAcceptDrain(REAL, 5)));
test('negative control: drain call removed -> no Agent calls at 7', () => assert.ok(!scAcceptDrain(mutant('nodrain', '${acceptDrain(env, ev.open)}', ''), 7)));
test('hub drift: tasks already done per task show are not listed as awaiting accept', () => assert.ok(scDriftOnly(REAL)));
test('hub drift: all rows done per task show -> silent', () => assert.ok(scDriftAll(REAL)));
test('negative control: drift filter removed -> done tasks listed again', () => assert.ok(!scDriftOnly(mutant('nodriftfilter', "show.state !== 'result_reported') continue;", "false) continue;"))));
test('result_reported is RED', () => assert.ok(scResultReported(REAL)));
test('release: nothing RED -> silent', () => assert.ok(scCleanAllow(REAL)));
test('release: non-PM seat is never gated', () => assert.ok(scNonPm(REAL)));
test('release: RED task requested by someone else is out of scope', () => assert.ok(scOtherRequester(REAL)));
test('release: PM extended the due after RED -> effective disposition', () => assert.ok(scDisposed(REAL)));
test('block: extension before RED or by another member is not a disposition', () => assert.ok(scStaleDisposition(REAL)));
test('release: typed waiting_on written after RED is a disposition, an untyped one is not', () => assert.ok(scTypedWait(REAL)));
test('operator-typed turn only reminds (systemMessage + remind audit row), never blocks', () => assert.ok(scOperatorTurn(REAL)));
test('operator-typed turn with RED left uninspected is reminded of the rest (systemMessage), not blocked', () => assert.ok(scOperatorUnseen(REAL)));
for (const mode of ['fail', 'garbage', 'hang', 'exit3', 'exit4']) test(`fleet ${mode} -> allowed, one unknown_allow audit row, no hint`, () => assert.ok(scFleetFails(REAL, mode)));
test('30 RED rows hint and name the 5 left uninspected, ending with the evidence line', () => {
  fresh(); setFleet(manyAwaiting(30));
  const r = runHook(REAL, transcript(WAKE), envFor());
  assert.equal(r.stdout, '');
  assert.match(r.hint, /另有 5 張未檢/);
  assert.match(r.hint, /依據：fleet pm status --json（讀取快取） 產生於 \d\d:\d\d:\d\d（\d+ 秒前）$/);
});

test('waiting_on cleared restarts red_since: an older extension no longer counts (pure)', () => {
  const t = task({ overdue: true, waiting_on: null });
  const show = { requester: PM_ADDR, evidence_extensions: [{ at_ms: NOW - 3 * HOUR, by: 'pm--claude' }], deadline_extensions: [] };
  const withClear = evaluate({ tasks: [t], shows: { [t.id]: show }, prev: { [t.id]: { red_since_ms: NOW - 6 * HOUR, owner: t.owner, waiting_on: 'task:X' } }, me: ME, nowMs: NOW });
  assert.equal(withClear.open.length, 1, 'clock restarted at now, the 3h-old extension predates it');
  const noClear = evaluate({ tasks: [t], shows: { [t.id]: show }, prev: { [t.id]: { red_since_ms: NOW - 6 * HOUR, owner: t.owner, waiting_on: null } }, me: ME, nowMs: NOW });
  assert.equal(noClear.disposed.length, 1);
  const reassigned = evaluate({ tasks: [{ ...t, owner: 'ns/courier/new--claude' }], shows: { [t.id]: { ...show, evidence_extensions: [] } }, prev: { [t.id]: { red_since_ms: NOW - 6 * HOUR, owner: t.owner, waiting_on: null } }, me: ME, nowMs: NOW });
  assert.equal(reassigned.disposed[0].how, 'reassign');
});

test('M1 slot: backlog class sits after consistency and the gate is the last member', () => {
  assert.equal(MEMBERS[MEMBERS.length - 1], 'pm-backlog-stop-gate');
  assert.equal(MEMBER_TABLE.find((m) => m.stem === 'pm-backlog-stop-gate').cls, 'backlog');
  assert.deepEqual(CLASS_ORDER, ['safety', 'consistency', 'backlog']);
});

test('e2e through the registered aggregator: a RED backlog does not block the Stop; the hint is queued and audited', () => {
  fresh(); setFleet([task({ overdue: true })]);
  // The Stop registration is the stop-aggregator-prefilter.sh wrapper, not stop-aggregator.js
  // directly (ticket 01M9V94HT5PSXH5PH9X1P428SF put a pure-sh member router in front of node):
  // the prefilter drops provably-idle members and execs node on hooks/stop-aggregator.js with
  // the survivors. Same lookup shape as stop-aggregator.test.js registeredCommand().
  const stop = JSON.parse(fs.readFileSync(path.join(REPO, 'hooks', 'hooks.json'), 'utf8')).hooks.Stop;
  const agg = stop.flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => /stop-aggregator(\.js|-prefilter\.sh)/.test(c));
  assert.equal(agg.length, 1, 'exactly one aggregator registration in the Stop event');
  const wrapper = agg[0];
  assert.match(wrapper, /stop-aggregator-prefilter\.sh/, 'the aggregator is reached through its prefilter wrapper');
  const execAt = wrapper.indexOf('exec sh "$f" ');
  assert.notEqual(execAt, -1, 'the prefilter wrapper carries the member list after exec sh "$f"');
  const members = wrapper.slice(execAt + 'exec sh "$f" '.length).trim().split(/\s+/);
  assert.deepEqual(members, MEMBERS, 'the registered member list is MEMBERS');
  assert.ok(members.includes('pm-backlog-stop-gate'), 'this gate is one of the registered members');
  const cmd = wrapper.replace('${CLAUDE_PLUGIN_ROOT}', REPO);
  const s = sid('agg');
  const r = spawnSync('sh', ['-c', cmd], { input: JSON.stringify({ hook_event_name: 'Stop', session_id: s, transcript_path: transcript(WAKE), cwd: SB, stop_hook_active: false }), encoding: 'utf8', env: envFor({ AUTOPILOT_CONFIG_FILE: path.join(SB, 'none.json'), AUTOPILOT_SESSION_MODE_DIR: path.join(SB, 'modes') }), cwd: SB, timeout: 90000 });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!/"decision"/.test(r.stdout), `the Stop is not blocked: ${r.stdout}`);
  assert.match(queuedHint(s), /01M8TASK/);
  assert.ok(rows(AUDIT).some((x) => x.session === s && x.gate === 'pm-backlog-stop-gate' && x.verdict === 'hint' && x.hint === 'queued'));
  assert.ok(!rows(AUDIT).some((x) => x.session === s && x.verdict === 'block'));
});

// ---- (a) patrol format, rotation (b) task id derivation (c) override audit ----
test('patrol notice: one JSON object per line {ts, gate, seat, task_id, reason, kind:"fail_open"}; rotates past 1 MiB', () => {
  fresh();
  const env = envFor({ AUTOPILOT_PATROL_ROLLUP_MS: '0' });
  notifyPatrol(env, 'some-gate', 'because', '01M8TASKAAAAAAAAAAAAAAAAA1');
  notifyPatrol(env, 'other-gate', 'again');
  const r = rows(PATROL);
  assert.equal(r.length, 2);
  assert.deepEqual(Object.keys(r[0]).sort(), ['gate', 'kind', 'reason', 'seat', 'task_id', 'ts']);
  assert.equal(r[0].kind, 'fail_open'); assert.equal(r[0].seat, 'pm--claude'); assert.equal(r[0].task_id, '01M8TASKAAAAAAAAAAAAAAAAA1'); assert.equal(r[1].task_id, null);
  assert.equal(new Date(r[0].ts).toISOString(), r[0].ts);
  fs.writeFileSync(PATROL, `${'x'.repeat(1048577)}\n`);
  notifyPatrol(env, 'g', 'after rotation');
  assert.ok(fs.existsSync(`${PATROL}.1`));
  assert.equal(rows(PATROL).length, 1);
});
test('audit task id: FLEET_TASK_ID, else last Fleet-Task line in the transcript, else null', () => {
  const tp = path.join(SB, 'ft.jsonl');
  fs.writeFileSync(tp, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fleet-Task: 01M8AAAAAAAAAAAAAAAAAAAAA1\nx' } })}\n${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fleet-Task: 01M8BBBBBBBBBBBBBBBBBBBBB2' } })}\n`);
  assert.equal(deriveTaskId({ FLEET_TASK_ID: '01M8ENVAAAAAAAAAAAAAAAAAA1' }, { transcript_path: tp }), '01M8ENVAAAAAAAAAAAAAAAAAA1');
  assert.equal(deriveTaskId({}, { transcript_path: tp }), '01M8BBBBBBBBBBBBBBBBBBBBB2');
  assert.equal(deriveTaskId({}, { transcript_path: path.join(SB, 'nope.jsonl') }), null);
  assert.equal(deriveTaskId({}, {}), null);
});
function scOverride(f) { // switching the gate off skips it, and every skip leaves an audit row with the source
  fresh(); setFleet([task({ overdue: true })]);
  const r = runHook(f, transcript(WAKE), envFor({ AUTOPILOT_PM_BACKLOG_GATE: 'off', FLEET_TASK_ID: '01M8ENVAAAAAAAAAAAAAAAAAA1' }));
  const o = rows(AUDIT).filter((x) => x.gate === 'pm-backlog-stop-gate' && x.verdict === 'override');
  return r.out === '' && o.length === 1 && /AUTOPILOT_PM_BACKLOG_GATE=off/.test(o[0].override_source) && o[0].session === r.session && o[0].task === '01M8ENVAAAAAAAAAAAAAAAAAA1' && Number.isFinite(Date.parse(o[0].at));
}
test('override: AUTOPILOT_PM_BACKLOG_GATE=off skips the gate and writes an audit row (gate, source, session, time)', () => assert.ok(scOverride(REAL)));
test('override: aggregator audits a member switched off by its env (AUTOPILOT_<STEM>=off)', async () => {
  fresh();
  const { run } = require('./stop-aggregator-lib.js');
  const env = envFor({ AUTOPILOT_CONTEXT_LAND_GATE: 'off' });
  const dir = path.join(SB, 'fake-ov'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'context-land-gate.js'), 'process.exit(0)\n');
  const s = sid('ov');
  await run(JSON.stringify({ session_id: s, stop_hook_active: false }), { env, dir, members: ['context-land-gate'] });
  assert.ok(rows(AUDIT).some((x) => x.session === s && x.gate === 'context-land-gate' && x.verdict === 'override' && /AUTOPILOT_CONTEXT_LAND_GATE=off/.test(x.override_source)));
});
test('perf: pm status is live (no --max-age); task show is re-read only for rows that changed; RED verdicts match the uncached run', () => assert.ok(scShowCache(REAL)));

// ---- negative controls: broken copies must make the scenario FALSE ----
test('negative control: re-reading every task show each turn (no cache) is caught by the perf case', () => {
  assert.ok(!scShowCache(mutant('nocache', 'c && c.sig === sig &&', 'false &&')));
});
test('negative control: reusing a cached show without comparing the row signature is caught by the perf case', () => {
  assert.ok(!scShowCache(mutant('nosig', 'c && c.sig === sig &&', 'c &&')));
});
test('negative control: passing --max-age to pm status is caught by the perf case', () => {
  assert.ok(!scShowCache(mutant('maxage', "['pm', 'status', '--json']", "['pm', 'status', '--json', '--max-age', '30']")));
});
test('negative control: judging by state only (ignoring the overdue/stuck flags) is caught by the flags case', () => {
  assert.ok(!scFlagOnWaiting(mutant('stateonly', 't.overdue === true || t.stuck === true', 'false')));
});
test('negative control: gating non-PM seats is caught by the non-PM case', () => {
  assert.ok(!scNonPm(mutant('allseats', "if (memberOf(addr) !== 'pm--claude') return null;", '')));
});
test('negative control: ignoring dispositions is caught by the disposed case', () => {
  assert.ok(!scDisposed(mutant('nodisp', 'if (how) disposed.push', 'if (false) disposed.push')));
});
test('negative control: counting any extension (ignoring red_since) is caught by the stale-disposition case', () => {
  assert.ok(!scStaleDisposition(mutant('nosince', 'x.at_ms >= since &&', '')));
});
test('negative control: blocking operator-typed turns is caught by the operator-turn case', () => {
  assert.ok(!scOperatorTurn(mutant('alwayswake', 'if (wake !== true) {', 'if (false) {')));
});
test('negative control: dropping the uninspected count from the reminder is caught', () => {
  assert.ok(!scOperatorUnseen(mutant('ignoreunseen', "const unseenNote = unseen > 0 ? `另有 ${unseen} 張未檢` : '';", "const unseenNote = '';")));
});
test('negative control: a wake turn that blocks again (decision in stdout) is caught', () => {
  const f = mutant('reblock', "auditRow(env, payload, 'hint', `wake turn: ${nOpen} RED items`", "if (queued) return { decision: 'block', reason };\n  auditRow(env, payload, 'hint', `wake turn: ${nOpen} RED items`");
  assert.throws(() => scBlock(f), /must not emit a decision/);
});
test('the same RED list is hinted once per 10 minutes per session', () => {
  fresh(); setFleet([task({ overdue: true })]);
  const s = sid('dedupe'); const tp = transcript(WAKE);
  runHook(REAL, tp, envFor(), s); runHook(REAL, tp, envFor(), s);
  assert.equal(queueRows(s).length, 1);
  // Same-state-once: the repeat never reaches the advisory queue; it writes one repeat_suppressed row.
  assert.deepEqual(rows(AUDIT).filter((x) => x.session === s && x.verdict === 'hint').map((x) => x.hint), ['queued']);
  assert.equal(rows(AUDIT).filter((x) => x.session === s && x.verdict === 'repeat_suppressed').length, 1);
});
test('negative control: allowing an unreadable fleet without the audit row is caught', () => {
  assert.ok(!scFleetFails(mutant('open', "auditRow(env, payload, 'unknown_allow', `unknown_allow: ${why}`);", ''), 'fail'));
});
test('negative control: ignoring the requester scope is caught by the other-requester case', () => {
  assert.ok(!scOtherRequester(mutant('noscope', 'memberOf(show.requester) !== me', 'false')));
});
test('negative control: a silent override (no audit row) is caught by the override case', () => {
  assert.ok(!scOverride(mutant('silent', 'auditOverride(env, GATE, `env AUTOPILOT_PM_BACKLOG_GATE=${flag}`, payload.session_id, deriveTaskId(env, payload)); return null;', 'return null;')));
});
test('negative control: any waiting_on text counted as typed is caught by the typed-wait case', () => {
  assert.ok(!scTypedWait(mutant('anywait', 'wait && TYPED_WAIT.test(wait) &&', 'wait &&')));
});

// ---- G6 P3: sample 5(a) wait_untyped ----
const FUTURE = NOW + 6 * HOUR;
function waitTask(over = {}) { return task({ state: 'waiting', overdue: false, next_evidence_due_ms: null, waiting_on: null, ...over }); }
const blocksOn = (r, why) => Boolean(r.json && r.json.hinted === true && r.stdout === '' && new RegExp(`\\[${why}\\]`).test(r.json.reason));
function scWaitUntyped(f, over) { fresh(); setFleet([waitTask(over)]); return runHook(f, transcript(WAKE), envFor()); }
test('wait_untyped: waiting with no waiting_on is RED and blocks the wake turn', () => assert.ok(blocksOn(scWaitUntyped(REAL, {}), 'wait_untyped')));
test('wait_untyped: waiting_on not of a typed form is RED', () => assert.ok(blocksOn(scWaitUntyped(REAL, { waiting_on: 'soonish', next_evidence_due_ms: FUTURE }), 'wait_untyped')));
test('wait_untyped: external: without a future due is RED; with a future due it passes (operator/resource waits too)', () => {
  assert.ok(blocksOn(scWaitUntyped(REAL, { waiting_on: 'external:vendor' }), 'wait_untyped'));
  assert.ok(blocksOn(scWaitUntyped(REAL, { waiting_on: 'external:vendor', next_evidence_due_ms: NOW - HOUR }), 'wait_untyped'), 'a past due is not a future due');
  for (const w of ['external:vendor', 'operator:card d-1', 'resource:gpu-slot']) assert.equal(scWaitUntyped(REAL, { waiting_on: w, next_evidence_due_ms: FUTURE }).out, '', w);
});
test('wait_untyped: task:/card:/msg: self-triggering waits pass without a due', () => {
  for (const w of ['task:01M8OTHERAAAAAAAAAAAAAAAAA', 'card:d-ac4c4709', 'msg:01M8MSGAAAAAAAAAAAAAAAAAAA']) assert.equal(scWaitUntyped(REAL, { waiting_on: w }).out, '', w);
});
test('wait_untyped regression (two calls): missing due -> typed external but still no due -> still blocked; then a due releases', () => {
  fresh(); const tp = transcript(WAKE);
  setFleet([waitTask({ waiting_on: null })]); const a = runHook(REAL, tp, envFor());
  setFleet([waitTask({ waiting_on: 'external:vendor' })]); const b = runHook(REAL, tp, envFor());
  setFleet([waitTask({ waiting_on: 'external:vendor', next_evidence_due_ms: FUTURE })]); const c = runHook(REAL, tp, envFor());
  assert.ok(blocksOn(a, 'wait_untyped') && blocksOn(b, 'wait_untyped') && c.out === '');
});
test('wait_untyped: extend / reassign alone do not release it', () => {
  fresh(); const t = waitTask({ waiting_on: null }); setFleet([t], { [t.id]: { evidence_extensions: [{ at_ms: NOW, by: 'pm--claude' }] } });
  assert.ok(blocksOn(runHook(REAL, transcript(WAKE), envFor()), 'wait_untyped'));
  fresh(); setFleet([waitTask({ waiting_on: null })]); runHook(REAL, transcript(WAKE), envFor());
  setFleet([waitTask({ waiting_on: null, owner: 'ns/courier/new--claude' })]);
  assert.ok(blocksOn(runHook(REAL, transcript(WAKE), envFor()), 'wait_untyped'));
});
test('wait_untyped: leaving waiting (running) releases; dispatch receipt states are not waiting', () => {
  assert.equal(scWaitUntyped(REAL, { state: 'running' }).out, '');
  assert.equal(scWaitUntyped(REAL, { state: 'task_accepted' }).out, '');
});
test('negative control: wait_untyped detection removed is caught', () => assert.ok(!blocksOn(scWaitUntyped(mutant('nowait', "if (t.state !== 'waiting') return false;", 'return false;'), {}), 'wait_untyped')));
test('negative control: external wait passing without a due is caught', () => assert.ok(!blocksOn(scWaitUntyped(mutant('nodue', 'return !(Number.isFinite(t.next_evidence_due_ms) && t.next_evidence_due_ms > nowMs);', 'return false;'), { waiting_on: 'external:vendor' }), 'wait_untyped')));
test('negative control: extension releasing wait_untyped is caught', () => {
  fresh(); const t = waitTask({ waiting_on: null }); setFleet([t], { [t.id]: { evidence_extensions: [{ at_ms: NOW, by: 'pm--claude' }] } });
  const f = mutant('extrel', "if (isWaitUntyped(t, nowMs)) { open.push({ task: t, why: 'wait_untyped' }); continue; }", '');
  assert.ok(!blocksOn(runHook(f, transcript(WAKE), envFor()), 'wait_untyped'));
});

// ---- G6 P3: sample 1 ask source ----
const ASKLOG = path.join(SB, 'askstate', 'askpm.jsonl');
function setAsks(rowsIn) { fs.rmSync(path.join(SB, 'askstate'), { recursive: true, force: true }); fs.mkdirSync(path.join(SB, 'askstate')); fs.writeFileSync(ASKLOG, rowsIn.map((r) => JSON.stringify({ schema: 'autopilot.askpm/1', ...r })).join('\n') + '\n'); }
const askAt = (mins) => new Date(NOW - mins * 60000).toISOString();
function scAsk(f, rowsIn, { wake = true } = {}) { fresh(); setFleet([task({ state: 'running' })]); setAsks(rowsIn); return runHook(f, transcript(wake ? WAKE : OPER), envFor({ AUTOPILOT_STATE_DIR: path.join(SB, 'askstate') })); }
const ASK = (id, mins, extra = {}) => ({ kind: 'ask', at: askAt(mins), ask_id: id, session_id: 's', text: '請把漏單防線做完', ...extra });
test('ask source: a 31-minute-old ask without disposition blocks the wake turn, naming the ask', () => {
  const r = scAsk(REAL, [ASK('a-aaaaaaa1', 31)]);
  assert.ok(blocksOn(r, 'ask_open') && /a-aaaaaaa1/.test(r.json.reason));
});
test('ask source: a 29-minute-old ask, a disposed ask and a past-archive ask do not block', () => {
  assert.equal(scAsk(REAL, [ASK('a-aaaaaaa2', 29)]).out, '');
  assert.equal(scAsk(REAL, [ASK('a-aaaaaaa3', 90), { kind: 'disposition', at: askAt(60), ask_id: 'a-aaaaaaa3', action: 'progress', task: '01M8TASKAAAAAAAAAAAAAAAAA1' }]).out, '');
  assert.equal(scAsk(REAL, [ASK('a-aaaaaaa4', 15 * 24 * 60)]).out, '');
});
test('ask source: an answered ask (reply row) with no disposition is still RED; operator-typed turn only reminds', () => {
  assert.ok(blocksOn(scAsk(REAL, [ASK('a-aaaaaaa5', 45), { kind: 'reply', at: askAt(40), ask_id: 'a-aaaaaaa5', text: '好' }]), 'ask_open'));
  const r = scAsk(REAL, [ASK('a-aaaaaaa6', 45)], { wake: false });
  assert.ok(r.json && !r.json.decision && /ask_open/.test(r.json.systemMessage));
});
test('ask source: fleet status unreadable does not hide a stale ask', () => {
  fresh(); setFleet([]); setAsks([ASK('a-aaaaaaa7', 50)]);
  const r = runHook(REAL, transcript(WAKE), envFor({ AUTOPILOT_STATE_DIR: path.join(SB, 'askstate'), STUB_MODE: 'fail' }));
  assert.ok(blocksOn(r, 'ask_open'));
  assert.ok(rows(AUDIT).some((x) => x.session === r.session && x.verdict === 'unknown_allow'));
});
test('negative control: ask source removed / 30-minute threshold dropped is caught', () => {
  assert.ok(!blocksOn(scAsk(mutant('noask', 'return asks.filter((e) => {', 'return [].filter((e) => {'), [ASK('a-aaaaaaa8', 31)]), 'ask_open'));
  assert.notEqual(scAsk(mutant('nograce', 'nowMs - ts > ASK_GRACE_MS &&', ''), [ASK('a-aaaaaaa9', 29)]).out, '');
});
