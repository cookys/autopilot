'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isolateTmp } = require('./lib/test-tmp');
isolateTmp('howr-');

const WRITER = path.join(__dirname, 'handoff-write.js');
const LEAK = ['', 'home', 'bob'].join('/'); // a path the leak scan rejects, built so the file holds none
const ID1 = '01M8Q7AVS0DF2PRNWNXBK7J5H8';

// Sandbox: handoff root, a fake `fleet` (FLEET_BIN), and a throwaway git repo as cwd. No real fleet is touched.
function sandbox({ resume, operator = 'ok', sleep = 0, envExtra = {} } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-write-'));
  const resumeFile = path.join(d, 'resume.txt');
  fs.writeFileSync(resumeFile, resume === undefined ? `IN_FLIGHT (2)\n  ${ID1} working x\n  01M8Q7AVS0DF2PRNWNXBK7J5H9 waiting y\nUNLANDED (0)\nNEEDS_REPLY (1)\n  msg-1 hi\n` : resume);
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh
[ "${sleep}" != "0" ] && sleep ${sleep}
case "$*" in
  *--check*) echo '{"last_operator":"${operator === 'ok' ? '請先做 P1。再來 P2。' : operator}"}' ;;
  *) cat "${resumeFile}" ;;
esac
`, { mode: 0o755 });
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => spawnSync('git', a, { cwd: repo, stdio: 'ignore' });
  g('init', '-q'); g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x');
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  const env = { ...process.env, AUTOPILOT_HANDOFF_ROOT: path.join(d, 'root'), FLEET_BIN: stub, AUTOPILOT_SCRUB_HOSTS: 'fakebox', ...envExtra };
  const run = (extra = []) => spawnSync(process.execPath, [WRITER, '--seat', 'pm--claude', '--role', 'pm', '--cwd', repo, ...extra], { env, encoding: 'utf8' });
  const seatDir = path.join(d, 'root', 'pm--claude');
  const read = (res) => fs.readFileSync(path.join(seatDir, JSON.parse(res.stdout).file), 'utf8');
  return { d, env, run, seatDir, read };
}
const fm = (text, key) => (new RegExp(`^${key}: (.*)$`, 'm').exec(text) || [])[1];

test('writes a handoff with frontmatter, bounded arrays and git state', () => {
  const sb = sandbox();
  const r = sb.run(['--trigger', 'manual', '--session-id', 'S1']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.strictEqual(fm(t, 'schema_version'), '1');
  assert.strictEqual(fm(t, 'seat'), 'pm--claude');
  assert.strictEqual(fm(t, 'seq'), '1');
  assert.strictEqual(fm(t, 'model_note'), 'missing');
  assert.strictEqual(fm(t, 'hub_truncated'), 'false');
  assert.match(t, /"IN_FLIGHT":\{"total":2,"shown":2/);
  assert.match(t, /"dirty_files":1/);
  assert.match(t, /"last_operator":"請先做 P1。 再來 P2。"/);
  assert.ok(Buffer.byteLength(t) < 12288);
});

test('each source heading carries observed_at', () => {
  const sb = sandbox();
  const t = sb.read(sb.run(['--trigger', 'manual']));
  assert.match(t, /### git \(status: ok, observed_at: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\)/);
  assert.match(t, /### fleet_resume \(status: ok, observed_at: \d{4}-\d{2}-\d{2}T/);
  const hw = require('./handoff-write.js');
  assert.strictEqual(hw.sourceObservedAt({ status: 'ok', observed_at: '2026-07-02T00:00:00Z' }, '2026-07-02T01:00:00Z'), '2026-07-02T00:00:00Z');
  assert.strictEqual(hw.sourceObservedAt({ status: 'ok' }, '2026-07-02T01:00:00Z'), '2026-07-02T01:00:00Z');
});

test('a source that times out degrades to unavailable and the file is still written (bad way 1)', () => {
  const sb = sandbox({ sleep: 3 });
  const r = sb.run(['--trigger', 'manual', '--source-timeout-ms', '300']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.match(t, /### fleet_resume \(status: unavailable, observed_at: /);
  assert.match(t, /timeout 300ms/);
  assert.match(t, /### git \(status: ok, observed_at: /);
});

test('the 查單 source gets its own 15 s default: a 5 s fleet read still lands, other sources keep 3 s', () => {
  const sb = sandbox({ sleep: 5 });
  const r = sb.run(['--trigger', 'manual']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.match(t, /### fleet_resume \(status: ok, observed_at: \d{4}-\d{2}-\d{2}T/);
  assert.match(t, /"IN_FLIGHT":\{"total":2,"shown":2/);
  assert.match(t, /### operator \(status: unavailable, observed_at: /);
  assert.match(t, /"reason":"timeout 3000ms"/);
});

test('AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS still takes precedence over the 15 s 查單 default', () => {
  const sb = sandbox({ sleep: 5, envExtra: { AUTOPILOT_HANDOFF_SOURCE_TIMEOUT_MS: '1500' } });
  const r = sb.run(['--trigger', 'manual']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.match(t, /### fleet_resume \(status: unavailable, observed_at: /);
  assert.match(t, /"reason":"timeout 1500ms"/);
});

test('an unreadable fleet read serves the last successful read as status cached, with its original time', () => {
  const sb = sandbox();
  const ok = sb.run(['--trigger', 'manual']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  const cacheFile = path.join(sb.seatDir, 'FLEET_RESUME_CACHE.json');
  assert.ok(fs.existsSync(cacheFile), 'a successful 查單 read stores the cache in the seat handoff dir');
  const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.ok(Number.isFinite(cached.at));
  assert.ok(Date.parse(cached.observed_at));
  // the fleet now fails the pm resume read (non-zero exit, no stdout); other sources stay fine
  fs.writeFileSync(path.join(sb.d, 'fleet'), `#!/bin/sh
case "$*" in
  *--check*) echo '{"last_operator":"先做 P1。"}' ;;
  *tasks*) echo '[]' ;;
  *) exit 7 ;;
esac
`, { mode: 0o755 });
  const bad = sb.run(['--trigger', 'manual']);
  assert.strictEqual(bad.status, 0, bad.stderr);
  const t = sb.read(bad);
  const m = /### fleet_resume \(status: cached, observed_at: (\S+)\)/.exec(t);
  assert.ok(m, `fleet_resume served from cache:\n${t.slice(0, 800)}`);
  const t1 = sb.read(ok);
  const orig = /### fleet_resume \(status: ok, observed_at: (\S+)\)/.exec(t1)[1];
  assert.strictEqual(m[1], orig, 'the cached source carries the ORIGINAL read time, not this run');
  assert.match(t, /"IN_FLIGHT":\{"total":2,"shown":2/);
  // the cached ticket ids are NOT a live 在途 basis: this run's index row carries no open_ids
  const rows = fs.readFileSync(path.join(sb.seatDir, 'index.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(rows[0].open_ids.length > 0, 'the live run recorded its open ids');
  assert.deepStrictEqual(rows[rows.length - 1].open_ids, []);
  assert.match(t, /work_cursor: /);
});

test('no cache yet and the fleet unreadable stays unavailable (no fake data)', () => {
  const sb = sandbox();
  fs.writeFileSync(path.join(sb.d, 'fleet'), `#!/bin/sh
case "$*" in
  *--check*) echo '{"last_operator":"先做 P1。"}' ;;
  *tasks*) echo '[]' ;;
  *) exit 7 ;;
esac
`, { mode: 0o755 });
  const r = sb.run(['--trigger', 'manual']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.match(t, /### fleet_resume \(status: unavailable, observed_at: /);
  assert.ok(!t.includes('status: cached'));
});

test('liveUnion skips cached sources: their ticket ids are not a live 在途 basis', () => {
  const { liveUnion } = require('./lib/handoff-note-validate.js');
  const id = '01M8Q7AVS0DF2PRNWNXBK7J5H8';
  const cached = liveUnion({
    sources: { fleet_resume: { status: 'cached', observed_at: '2026-12-01T00:00:00Z', reason: 'x', sections: { IN_FLIGHT: { total: 1, shown: 1, rows: [`${id} working x`] } } } },
    open_ids: [],
  });
  assert.strictEqual(cached.ids.size, 0);
  assert.strictEqual(cached.unavailable, true);
  const live = liveUnion({
    sources: { fleet_resume: { status: 'ok', sections: { IN_FLIGHT: { total: 1, shown: 1, rows: [`${id} working x`] } } } },
    open_ids: [],
  });
  assert.ok(live.ids.has(id));
  assert.strictEqual(live.unavailable, false);
});

test('hub_truncated is set when the resume output says 已截斷 (bad way 2)', () => {
  const sb = sandbox({ resume: 'IN_FLIGHT (500)\n  01M8Q7AVS0DF2PRNWNXBK7J5H8 x\n（已截斷，只列前 500 筆）\n' });
  const t = sb.read(sb.run(['--trigger', 'manual']));
  assert.strictEqual(fm(t, 'hub_truncated'), 'true');
  assert.match(t, /"IN_FLIGHT":\{"total":500,"shown":/);
  const clean = sandbox();
  assert.strictEqual(fm(clean.read(clean.run(['--trigger', 'manual'])), 'hub_truncated'), 'false');
});

test('in_flight is capped at 20 rows but the total is kept', () => {
  const rows = Array.from({ length: 30 }, (_, i) => `  row${i} x`).join('\n');
  const sb = sandbox({ resume: `IN_FLIGHT (30)\n${rows}\n` });
  const t = sb.read(sb.run(['--trigger', 'manual']));
  assert.match(t, /"IN_FLIGHT":\{"total":30,"shown":20/);
});

test('precompact carries the previous model section and makes no new one (bad way 3)', () => {
  const sb = sandbox();
  const note = path.join(sb.d, 'note.md');
  fs.writeFileSync(note, '意圖：交接 P1\n下一步：P2\n');
  const first = sb.run(['--trigger', 'stop', '--model-note-file', note]);
  const t1 = sb.read(first);
  assert.strictEqual(fm(t1, 'model_note'), 'present');
  const second = sb.run(['--trigger', 'precompact']);
  assert.strictEqual(second.status, 0, second.stderr);
  const t2 = sb.read(second);
  assert.strictEqual(fm(t2, 'model_note'), 'carried');
  assert.strictEqual(fm(t2, 'carried_from'), '1');
  assert.strictEqual(t2.split('## 模型段\n')[1].trim(), '意圖：交接 P1\n下一步：P2');
  assert.strictEqual(t2.split('## 模型段').length, 2);
  // a seat that never had a note: precompact marks it missing, and writes no model section
  const bare = sandbox();
  const t3 = bare.read(bare.run(['--trigger', 'precompact']));
  assert.strictEqual(fm(t3, 'model_note'), 'missing');
  assert.ok(!t3.includes('## 模型段'));
});

test('scrub rejects with the position, writes nothing, and does not mask (bad way 5)', () => {
  const sb = sandbox({ operator: '連到 fakebox 失敗' });
  const r = sb.run(['--trigger', 'manual']);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /last_operator:1:\d+ hostname "fakebox"/);
  assert.strictEqual(fs.existsSync(path.join(sb.seatDir, 'LATEST')), false);

  const sb2 = sandbox();
  const note = path.join(sb2.d, 'n.md');
  fs.writeFileSync(note, `第一行\n見 ${sb2.d}/x 與 fakebox 和 192.168.0.5\n`);
  const r2 = sb2.run(['--trigger', 'manual', '--model-note-file', note]);
  assert.strictEqual(r2.status, 2);
  assert.match(r2.stderr, /model_note:2:\d+ hostname "fakebox"/);
  assert.match(r2.stderr, /model_note:2:\d+ ipv4 "192\.168\.0\.5"/);
});

test('normal paths and version numbers in a model note pass untouched (bad way 5)', () => {
  const sb = sandbox();
  const note = path.join(sb.d, 'n.md');
  const body = '看 ~/.local/state/autopilot 與 settings.local.json，版本 10.2.1 / 3.0.0-alpha.7';
  fs.writeFileSync(note, body);
  const r = sb.run(['--trigger', 'manual', '--model-note-file', note]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(sb.read(r).includes(body));
});

test('expected_prev_seq and event_id pass through the CLI', () => {
  const sb = sandbox();
  assert.strictEqual(sb.run(['--trigger', 'manual', '--expected-prev-seq', '0', '--event-id', 'E1']).status, 0);
  const dup = sb.run(['--trigger', 'manual', '--expected-prev-seq', '0', '--event-id', 'E1']);
  assert.strictEqual(dup.status, 0);
  assert.strictEqual(JSON.parse(dup.stdout).duplicate, true);
  const stale = sb.run(['--trigger', 'manual', '--expected-prev-seq', '0', '--event-id', 'E2']);
  assert.strictEqual(stale.status, 1);
  assert.match(stale.stdout, /stale_prev_seq/);
});

test('bad seat name is a usage error', () => {
  const r = spawnSync(process.execPath, [WRITER, '--seat', '../x', '--role', 'pm', '--trigger', 'manual'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 3);
});

test('機械段在途 lists RUNNING dispatches, background ids, schedules, and typed waiting_on; missing sources stay unknown', () => {
  const { inFlightSource } = require('./lib/handoff-profiles/common.js');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ho-inflight-'));
  const runs = path.join(d, 'runs');
  fs.mkdirSync(runs);
  fs.writeFileSync(path.join(runs, 'run-live.manifest.json'), JSON.stringify({ run_id: 'run-live', started_at: '2026-01-01T00:00:00Z' }));
  fs.writeFileSync(path.join(runs, 'run-done.manifest.json'), JSON.stringify({ run_id: 'run-done', started_at: '2026-01-01T00:00:00Z', ended_at: '2026-01-01T00:01:00Z' }));
  const bg = path.join(d, 'bg.json');
  const sched = path.join(d, 'sched.json');
  fs.writeFileSync(bg, JSON.stringify({ S1: ['cmd-9'] }));
  fs.writeFileSync(sched, JSON.stringify(['sched-2']));
  const stub = path.join(d, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh
echo '[{"task_id":"T1","waiting_on":{"kind":"impl"}},{"task_id":"T2","waiting_on":"plain"}]'
`, { mode: 0o755 });
  const section = inFlightSource({
    timeoutMs: 3000, cwd: d, sessionId: 'S1',
    env: { ...process.env, FLEET_BIN: stub, AUTOPILOT_DISPATCH_RUNS_DIR: runs, HANDOFF_BG_COMMANDS_FILE: bg, HANDOFF_SCHEDULES_FILE: sched },
  });
  assert.deepStrictEqual(section.dispatch_running, ['run-live']);
  assert.deepStrictEqual(section.background_commands, ['cmd-9']);
  assert.deepStrictEqual(section.schedules, ['sched-2']);
  assert.deepStrictEqual(section.waiting_on, [{ task_id: 'T1', waiting_on: { kind: 'impl' } }]);
  const missing = inFlightSource({ timeoutMs: 500, cwd: d, env: { ...process.env, FLEET_BIN: path.join(d, 'no-such-fleet') } });
  assert.strictEqual(missing.dispatch_running, 'unknown');
  assert.strictEqual(missing.background_commands, 'unknown');
  assert.strictEqual(missing.schedules, 'unknown');
  assert.strictEqual(missing.waiting_on, 'unknown');
  const sb = sandbox();
  sb.env.AUTOPILOT_DISPATCH_RUNS_DIR = runs;
  sb.env.HANDOFF_BG_COMMANDS_FILE = bg;
  sb.env.HANDOFF_SCHEDULES_FILE = sched;
  sb.env.FLEET_BIN = stub;
  const text = sb.read(sb.run(['--trigger', 'manual', '--session-id', 'S1']));
  assert.match(text, /### 在途 \(status: /);
  assert.match(text, /run-live/);
  assert.match(text, /cmd-9/);
});

test('worker profile degrades when fleet is missing and still writes', () => {
  const sb = sandbox();
  const env = { ...sb.env, FLEET_BIN: path.join(sb.d, 'no-such-fleet') };
  const r = spawnSync(process.execPath, [WRITER, '--seat', 'lane--claude', '--role', 'worker', '--trigger', 'seat-close', '--cwd', path.join(sb.d, 'repo')], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const t = fs.readFileSync(path.join(sb.d, 'root', 'lane--claude', JSON.parse(r.stdout).file), 'utf8');
  assert.match(t, /### tasks \(status: unavailable, observed_at: /);
  assert.match(t, /### git \(status: ok, observed_at: /);
});

test('worker --transcript-path reaches last_operator through handoff-write.write() (non-empty)', () => {
  const sb = sandbox();
  const sidDir = path.join(sb.d, 'S1'); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  fs.writeFileSync(tp, [
    JSON.stringify({ type: 'user', message: { content: '先做 P1' } }),
    JSON.stringify({ type: 'assistant', message: { content: 'ok' } }),
    JSON.stringify({ type: 'user', message: { content: '最後一則指示：先做 P2' } }),
  ].join('\n') + '\n');
  // Intercept the profile collect inside write() (same module cache) to observe last_operator,
  // which is scrub-gated but not rendered into the file for workers.
  const worker = require('./lib/handoff-profiles/worker.js');
  const orig = worker.collect;
  const seen = [];
  worker.collect = (...a) => { const r = orig(...a); seen.push(r.last_operator); return r; };
  try {
    const r = require('./handoff-write.js').write({
      seat: 'lane--claude', role: 'worker', trigger: 'manual', session_id: 'S1',
      transcriptPath: tp, cwd: path.join(sb.d, 'repo'), env: sb.env, timeoutMs: 3000,
    });
    assert.strictEqual(r.exit, 0, r.error);
    assert.deepStrictEqual(seen, ['最後一則指示：先做 P2']);
  } finally { worker.collect = orig; }
});

test('worker profile reads the real fleet tasks shape (task_id/state), open ones only', () => {
  const sb = sandbox();
  const stub = path.join(sb.d, 'fleet-tasks');
  const rows = [{ task_id: ID1, state: 'running', title: 'open one', assignee: 'lane--claude' }, { task_id: '01M8Q7AVS0DF2PRNWNXBK7J5H9', state: 'done', title: 'closed', assignee: 'lane--claude' }];
  fs.writeFileSync(stub, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(rows)}\nEOF\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [WRITER, '--seat', 'lane--claude', '--role', 'worker', '--trigger', 'manual', '--cwd', path.join(sb.d, 'repo')], { env: { ...sb.env, FLEET_BIN: stub, FLEET_ADDRESS: 'ns/courier/lane--claude' }, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  const t = fs.readFileSync(path.join(sb.d, 'root', 'lane--claude', JSON.parse(r.stdout).file), 'utf8');
  assert.match(t, /### tasks \(status: ok, observed_at: /);
  assert.ok(t.includes(ID1) && !t.includes('01M8Q7AVS0DF2PRNWNXBK7J5H9'), t);
});

// --- Fleet-Task 01MAPK8T7Z66BY1H4NH3ZA7KK6: an automatic write must leave a file; the compaction source is recorded ---
const lastIndexRow = (sb) => JSON.parse(fs.readFileSync(path.join(sb.seatDir, 'index.jsonl'), 'utf8').trim().split('\n').pop());

test('precompact: a scrub hit in last_operator still writes a content-free handoff, marked missing', () => {
  const sb = sandbox({ operator: `看 ${LEAK}/secret 的檔` });
  const r = sb.run(['--trigger', 'precompact', '--compact-trigger', 'auto', '--session-id', 'S1']);
  assert.strictEqual(r.status, 0, r.stderr);
  const t = sb.read(r);
  assert.ok(!t.includes(LEAK), 'blocked content must not be written');
  assert.match(fm(t, 'missing'), /last_operator_scrub/);
  assert.deepStrictEqual(lastIndexRow(sb).missing, ['last_operator_scrub']);
  assert.deepStrictEqual(JSON.parse(r.stdout).missing, ['last_operator_scrub']);
});

test('manual trigger still refuses a scrub hit and writes nothing', () => {
  const sb = sandbox({ operator: `看 ${LEAK}/secret 的檔` });
  const r = sb.run(['--trigger', 'manual', '--session-id', 'S1']);
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /reason_code=scrub_rejected/);
  assert.ok(!fs.existsSync(path.join(sb.seatDir, 'index.jsonl')));
});

test('precompact worker: transcript with no user message writes a handoff marked missing; a failure prints a reason code only', () => {
  const sb = sandbox();
  const sidDir = path.join(sb.d, 'S1'); fs.mkdirSync(sidDir);
  const tp = path.join(sidDir, 'transcript.jsonl');
  fs.writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { content: 'ok' } }) + '\n');
  const args = ['--seat', 'lane--claude', '--role', 'worker', '--cwd', path.join(sb.d, 'repo'), '--session-id', 'S1', '--transcript-path', tp];
  const run = (trig) => spawnSync(process.execPath, [WRITER, ...args, '--trigger', trig], { env: sb.env, encoding: 'utf8' });
  const ok = run('precompact');
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.deepStrictEqual(JSON.parse(ok.stdout).missing, ['last_operator_unavailable']);
  const bad = run('manual');
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /reason_code=last_operator_unavailable/);
});

test('compact trigger lands in the index row: auto, manual, and unknown when absent or odd', () => {
  for (const [args, want] of [[['--compact-trigger', 'auto'], 'auto'], [['--compact-trigger', 'manual'], 'manual'], [[], 'unknown'], [['--compact-trigger', 'weird'], 'unknown']]) {
    const sb = sandbox();
    const r = sb.run(['--trigger', 'precompact', '--session-id', 'S1', ...args]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(lastIndexRow(sb).compact_trigger, want);
  }
  const sb = sandbox();
  sb.run(['--trigger', 'manual', '--session-id', 'S1']);
  assert.strictEqual('compact_trigger' in lastIndexRow(sb), false, 'only precompact rows carry the column');
});
