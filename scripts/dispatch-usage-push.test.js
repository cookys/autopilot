'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('configured host uploads and sends its snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fleet');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconst fs=require('fs');\nfs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2))+'\\n');\nif(process.argv[2]==='upload') { const mode = fs.statSync(process.argv[3]).mode & 0o777; fs.writeFileSync(process.env.FAKE_MODE, mode.toString(8)); if (mode === 0o600) { console.error('refusing owner-only file'); process.exit(1); } console.log('${'a'.repeat(64)}'); }\n`, { mode: 0o755 });
  const env = { ...process.env, FLEET_BIN: fake, FAKE_LOG: log, FAKE_MODE: path.join(dir, 'mode'), XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: path.join(dir, 'xdg'), AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2, 'expected one upload and one send');
  assert.equal(calls[0][0], 'upload');
  assert.equal(calls[0][2], '--summary');
  assert.match(calls[0][3], /^dispatch-usage \S+ \d{4}-\d\d-\d\d$/);
  assert.deepEqual(calls[1], ['send', env.AUTOPILOT_USAGE_PUSH_TO, `${calls[0][3]} ref=${'a'.repeat(64)}`]);
  assert.equal(fs.readFileSync(env.FAKE_MODE, 'utf8'), '644');
  assert.equal(fs.existsSync(calls[0][1]), false, 'snapshot removed');

  const script = fs.readFileSync(path.join(__dirname, 'dispatch-usage-push.sh'), 'utf8');
  const chmod = 'chmod 0644 "$usage_tmp"\n';
  assert.equal(script.split(chmod).length, 2, 'expected exactly one chmod line');
  const broken = path.join(dir, 'broken-push.sh');
  fs.writeFileSync(broken, script.replace(chmod, ''));
  fs.symlinkSync(path.join(__dirname, 'dispatch-usage-report.js'), path.join(dir, 'dispatch-usage-report.js'));
  const red = spawnSync('bash', [broken], { env, encoding: 'utf8' });
  assert.equal(red.status, 1);
  assert.equal(red.stderr, 'dispatch-usage-push: upload failed\n');
  assert.equal(fs.readFileSync(env.FAKE_MODE, 'utf8'), '600');
  const redCalls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(redCalls.length, 3, 'negative control must stop after upload');
  assert.equal(fs.existsSync(redCalls[2][1]), false, 'negative-control snapshot removed');
  t.diagnostic(`positive control: exit ${r.status}, mode 644`);
  t.diagnostic(`negative control: exit ${red.status}, ${red.stderr.trim()}, mode 600`);
});

test('unconfigured host exits with one line and no fleet call', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'calls');
  const env = { ...process.env, FLEET_BIN: path.join(dir, 'no-fleet'), XDG_RUNTIME_DIR: dir };
  delete env.AUTOPILOT_USAGE_PUSH_TO;
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^dispatch-usage-push: AUTOPILOT_USAGE_PUSH_TO is unset; skipping\n$/);
  assert.equal(r.stderr, '');
  assert.equal(fs.existsSync(log), false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('report failure exits 1 without calling fleet and removes snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bad = path.join(dir, 'not-a-directory');
  fs.writeFileSync(bad, '');
  const env = { ...process.env, FLEET_BIN: path.join(dir, 'no-fleet'), XDG_RUNTIME_DIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: bad, AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'dispatch-usage-push: report failed\n');
  assert.deepEqual(fs.readdirSync(dir), ['not-a-directory']);
});

test('send failure exits 1 with a safe single line and removes snapshot', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fleet');
  fs.writeFileSync(fake, `#!/bin/bash\nif [[ $1 == upload ]]; then echo ${'b'.repeat(64)}; else echo secret >&2; exit 1; fi\n`, { mode: 0o755 });
  const env = { ...process.env, FLEET_BIN: fake, XDG_RUNTIME_DIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.equal(r.stderr, 'dispatch-usage-push: send failed\n');
  assert.deepEqual(fs.readdirSync(dir), ['fleet']);
});

test('user timer and service templates schedule the sender daily', () => {
  const service = fs.readFileSync(path.join(__dirname, 'systemd/dispatch-usage-push.service'), 'utf8');
  const timer = fs.readFileSync(path.join(__dirname, 'systemd/dispatch-usage-push.timer'), 'utf8');
  assert.match(service, /ExecStart=\/usr\/bin\/env bash @REPO_PATH@\/scripts\/dispatch-usage-push\.sh/);
  assert.match(timer, /^Unit=dispatch-usage-push\.service$/m);
  assert.match(timer, /^OnCalendar=daily$/m);
  assert.match(timer, /^Persistent=true$/m);
});

// ---- the ledger rows bundle (skill-usage + dispatch-usage rows) goes by the same upload + send ---------------
function pushEnv(dir, extra) {
  const fake = path.join(dir, 'fleet');
  fs.writeFileSync(fake, `#!/usr/bin/env node\nconst fs=require('fs');\nconst a=process.argv.slice(2);\nconst rec={a};\nif(a[0]==='upload'){rec.body=fs.readFileSync(a[1],'utf8');console.log(require('crypto').createHash('sha256').update(a[1]).digest('hex'));}\nfs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(rec)+'\\n');\n`, { mode: 0o755 });
  return { ...process.env, FLEET_BIN: fake, FAKE_LOG: path.join(dir, 'calls'), XDG_RUNTIME_DIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', ...extra };
}

test('rows bundle: a second upload and send carry the in-window skill and dispatch rows', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const ym2 = ym.replace('-', '');
  fs.writeFileSync(path.join(state, `skill-usage-${ym}.jsonl`), JSON.stringify({ schema: 'skill_usage/1', ts: now.toISOString(), seat: 'a/b/c', host: 'h', skill: 'dev-flow', session_id: 's', task_id: null }) + '\n');
  fs.writeFileSync(path.join(state, `dispatch-usage-${ym2}.jsonl`), JSON.stringify({ schema: 'dispatch_usage/1', run_id: 'r1', started_at: Math.floor(now.getTime() / 1000), ended_at: Math.floor(now.getTime() / 1000), status: 'committed', runner: 'grok', model: 'm' }) + '\n');
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state, XDG_STATE_HOME: path.join(dir, 'xdg') });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send', 'upload', 'send']);
  assert.match(calls[2].a[3], /^usage-rows \S+ \d{4}-\d\d-\d\d$/);
  assert.equal(calls[3].a[1], 'example/host/hangar');
  assert.match(calls[3].a[2], /^usage-rows \S+ \d{4}-\d\d-\d\d ref=[0-9a-f]{64}$/);
  const rows = calls[2].body.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(x => x.schema).sort(), ['dispatch_usage/1', 'skill_usage/1']);
  assert.equal(fs.existsSync(calls[2].a[1]), false, 'rows bundle removed');
});

test('rows bundle negative: no rows means no second upload or send', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state, XDG_STATE_HOME: path.join(dir, 'xdg') });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send']);
});

// ---- the pack channel also lands on a fleet task's comments, so a busy seat's 50-message recent window cannot lose it ----
const PUSH_TASK = '01M9DWW1Q36JCQ6TQKVRPDHSE2';

test('AUTOPILOT_USAGE_PUSH_TASK set: refs go to the task comments only, no message is sent', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  fs.writeFileSync(path.join(state, `skill-usage-${ym}.jsonl`), JSON.stringify({ schema: 'skill_usage/1', ts: now.toISOString(), seat: 'a/b/c', host: 'h', skill: 'dev-flow', session_id: 's', task_id: null }) + '\n');
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state, XDG_STATE_HOME: path.join(dir, 'xdg'), AUTOPILOT_USAGE_PUSH_TASK: PUSH_TASK });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  const comments = calls.filter(c => c.a[0] === 'task' && c.a[1] === 'comment');
  const sends = calls.filter(c => c.a[0] === 'send');
  assert.equal(comments.length, 2, 'snapshot and rows each leave one comment');
  assert.equal(sends.length, 0, 'a commented ref must not also wake the receiving seat');
  assert.ok(comments.every(c => c.a[2] === PUSH_TASK), 'comment is addressed to the configured task');
  assert.ok(comments.every(c => /^(dispatch-usage|usage-rows) \S+ \d{4}-\d\d-\d\d ref=[0-9a-f]{64}$/.test(c.a[3])), 'ref stays parseable');
  assert.equal(r.stderr, '', 'a successful comment must be silent');
});

test('AUTOPILOT_USAGE_PUSH_TASK unset: no task comment is sent (behaviour unchanged)', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state, XDG_STATE_HOME: path.join(dir, 'xdg') });
  delete env.AUTOPILOT_USAGE_PUSH_TASK;
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send'], 'no comment call at all');
  assert.equal(r.stderr, '');
});

test('a failing task comment only warns: the push still exits 0', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'fleet');
  fs.writeFileSync(fake, `#!/bin/bash\nif [[ $1 == upload ]]; then echo ${'c'.repeat(64)}; exit 0; fi\nif [[ $1 == task ]]; then echo "fleet: task not found" >&2; exit 1; fi\necho "$1" >> "$(dirname "$0")/sent"\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, FLEET_BIN: fake, XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: path.join(dir, 'xdg'), AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_USAGE_PUSH_TASK: PUSH_TASK, AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, `comment failure must not change the exit code: ${r.stderr}`);
  assert.equal(r.stderr, 'dispatch-usage-push: task comment failed\n');
  assert.equal(fs.readFileSync(path.join(dir, 'sent'), 'utf8'), 'send\n', 'a failed comment falls back to a message so the ref is not lost');
});

// ---- the hook-usage rows bundle: a third upload+send, seeded from guard-stats --------------------

// Seeds one guard-stats row set for the current hour and returns an env whose XDG state dir holds it.
function hookState(dir, extra = {}) {
  const xdg = path.join(dir, 'xdg');
  const auto = path.join(xdg, 'autopilot');
  fs.mkdirSync(auto, { recursive: true });
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(auto, 'guard-stats.jsonl'), `${JSON.stringify({ hook: 'probe-guard', result: 'block', seconds: 0.5, at, seat: 'pm--claude', cpu_user_s: 0.2, cpu_sys_s: 0.1 })}\n`);
  return { xdg, auto, at };
}

function baseEnv(dir, fakeLogEnv, extra = {}) {
  return { ...process.env, XDG_RUNTIME_DIR: dir, ...fakeLogEnv, ...extra };
}

test('hook-usage bundle: a third upload and send carry the hourly rows', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  hookState(dir);
  // Ledger rows seeded too: all three packages must go out in one run.
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  fs.writeFileSync(path.join(state, `skill-usage-${ym}.jsonl`), JSON.stringify({ schema: 'skill_usage/1', ts: now.toISOString(), seat: 'a/b/c', host: 'h', skill: 'dev-flow', session_id: 's', task_id: null }) + '\n');
  const env = pushEnv(dir, { XDG_STATE_HOME: path.join(dir, 'xdg'), AUTOPILOT_STATE_DIR: state });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send', 'upload', 'send', 'upload', 'send'], 'three packages, each uploaded and sent');
  assert.match(calls[4].a[3], /^hook-usage \S+ \d{4}-\d\d-\d\d$/);
  assert.match(calls[5].a[2], /^hook-usage \S+ \d{4}-\d\d-\d\d ref=[0-9a-f]{64}$/);
  const rows = calls[4].body.trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].schema, 'hook_usage/1');
  assert.equal(rows[0].hook, 'probe-guard');
  assert.equal(rows[0].runs, 1);
  assert.equal(fs.existsSync(calls[4].a[1]), false, 'hook bundle removed');
  // 反例: dropping the hook-usage block from dispatch-usage-push.sh leaves four calls and this case
  // goes red; changing the summary prefix breaks the regex assertions.
});

test('hook-usage failure only warns: the first two packages still go out, exit code unchanged', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Seed the ledger rows so the second package fires; then make the rollup's export fail (the state
  // home for XDG_STATE_HOME is a regular file, so mkdir(hook-usage) under it fails).
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  fs.writeFileSync(path.join(state, `skill-usage-${ym}.jsonl`), JSON.stringify({ schema: 'skill_usage/1', ts: now.toISOString(), seat: 'a/b/c', host: 'h', skill: 'dev-flow', session_id: 's', task_id: null }) + '\n');
  const notADir = path.join(dir, 'blocker');
  fs.writeFileSync(notADir, '');
  const env = pushEnv(dir, { XDG_STATE_HOME: notADir, AUTOPILOT_STATE_DIR: state });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, `hook failure must not change the exit code: ${r.stderr}`);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send', 'upload', 'send'], 'first two packages unaffected');
  assert.equal(r.stderr, 'dispatch-usage-push: hook-usage export failed\n');
  // 反例: replacing the warn branch (`hook-usage export failed`) with an exit 1 turns the status
  // assertion red; silencing the warning breaks the stderr assertion.
});

test('--roll-only: rolls without AUTOPILOT_USAGE_PUSH_TO and without any fleet call', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { auto } = hookState(dir);
  const log = path.join(dir, 'calls');
  const env = baseEnv(dir, { FLEET_BIN: path.join(dir, 'no-fleet'), FAKE_LOG: log, XDG_STATE_HOME: path.join(dir, 'xdg') });
  delete env.AUTOPILOT_USAGE_PUSH_TO;
  delete env.AUTOPILOT_STATE_DIR;
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh'), '--roll-only'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(log), false, 'no fleet invocation at all');
  const day = new Date().toISOString().slice(0, 10);
  const rows = fs.readFileSync(path.join(auto, 'hook-usage', `${day}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].runs, 1, 'the roll actually ran');
  // 反例: removing the --roll-only branch makes the script print the unset-skip line and leave no
  // hook-usage day file — both assertions go red.
});

test('hook-usage systemd templates run the roll-only path hourly', () => {
  const service = fs.readFileSync(path.join(__dirname, 'systemd/hook-usage-rollup.service'), 'utf8');
  const timer = fs.readFileSync(path.join(__dirname, 'systemd/hook-usage-rollup.timer'), 'utf8');
  assert.match(service, /ExecStart=\/usr\/bin\/env bash @REPO_PATH@\/scripts\/dispatch-usage-push\.sh --roll-only/);
  // The metrics push rides the same hourly unit. The leading `-` is load-bearing: a failed send must
  // not mark the rollup service failed.
  assert.match(service, /^ExecStart=-\/usr\/bin\/env timeout 60 node @REPO_PATH@\/scripts\/usage-metrics-push\.js$/m);
  assert.match(timer, /^Unit=hook-usage-rollup\.service$/m);
  assert.match(timer, /^OnCalendar=hourly$/m);
  assert.match(timer, /^Persistent=true$/m);
  // 反例: pointing the timer's Unit= at dispatch-usage-push.service (or dropping --roll-only from the
  // service's ExecStart) makes the upload run hourly instead of the roll — both matches go red.
  // 反例: dropping the leading `-` from the usage-metrics-push ExecStart (or the line itself) turns
  // the new match red.
});
