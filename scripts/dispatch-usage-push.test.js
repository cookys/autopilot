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
  const env = { ...process.env, FLEET_BIN: fake, FAKE_LOG: log, FAKE_MODE: path.join(dir, 'mode'), XDG_RUNTIME_DIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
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
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state });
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
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.map(c => c.a[0]), ['upload', 'send']);
});

// ---- the pack channel also lands on a fleet task's comments, so a busy seat's 50-message recent window cannot lose it ----
const PUSH_TASK = '01M9DWW1Q36JCQ6TQKVRPDHSE2';

test('AUTOPILOT_USAGE_PUSH_TASK set: every sent ref is also written to the task comments', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const now = new Date();
  const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  fs.writeFileSync(path.join(state, `skill-usage-${ym}.jsonl`), JSON.stringify({ schema: 'skill_usage/1', ts: now.toISOString(), seat: 'a/b/c', host: 'h', skill: 'dev-flow', session_id: 's', task_id: null }) + '\n');
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state, AUTOPILOT_USAGE_PUSH_TASK: PUSH_TASK });
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map(JSON.parse);
  const comments = calls.filter(c => c.a[0] === 'task' && c.a[1] === 'comment');
  const sends = calls.filter(c => c.a[0] === 'send');
  assert.equal(comments.length, 2, 'snapshot and rows each leave one comment');
  // The comment text is byte-identical to the message that went to the address (argv: task comment <id> <text>).
  assert.deepEqual(comments.map(c => c.a[3]), sends.map(s => s.a[2]));
  assert.ok(comments.every(c => c.a[2] === PUSH_TASK), 'comment is addressed to the configured task');
  assert.ok(comments.every(c => /^(dispatch-usage|usage-rows) \S+ \d{4}-\d\d-\d\d ref=[0-9a-f]{64}$/.test(c.a[3])), 'ref stays parseable');
  assert.equal(r.stderr, '', 'a successful comment must be silent');
});

test('AUTOPILOT_USAGE_PUSH_TASK unset: no task comment is sent (behaviour unchanged)', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-push-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, 'state');
  fs.mkdirSync(state);
  const env = pushEnv(dir, { AUTOPILOT_STATE_DIR: state });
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
  fs.writeFileSync(fake, `#!/bin/bash\nif [[ $1 == upload ]]; then echo ${'c'.repeat(64)}; exit 0; fi\nif [[ $1 == task ]]; then echo "fleet: task not found" >&2; exit 1; fi\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, FLEET_BIN: fake, XDG_RUNTIME_DIR: dir, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs'), AUTOPILOT_USAGE_PUSH_TO: 'example/host/hangar', AUTOPILOT_USAGE_PUSH_TASK: PUSH_TASK, AUTOPILOT_STATE_DIR: path.join(dir, 'state-empty') };
  const r = spawnSync('bash', [path.join(__dirname, 'dispatch-usage-push.sh')], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, `comment failure must not change the exit code: ${r.stderr}`);
  assert.equal(r.stderr, 'dispatch-usage-push: task comment failed\n');
});
