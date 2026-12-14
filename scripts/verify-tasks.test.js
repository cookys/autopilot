'use strict';

// Finding tests for verify-tasks.js. HOME and TMPDIR are throwaway dirs.
// Run: timeout 300 node --test scripts/verify-tasks.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'verify-tasks.js');
const usageScript = path.join(__dirname, 'seat-usage-by-model.js');
const {
  planActions, artifactsFromTask, buildReadonlyRunner, runWorker,
} = require(script);

test('not_met reopens on the original task and never dispatches a correction child', () => {
  const row = { task_id: 'T1', seat: 'seat--claude' };
  const notMet = planActions(row, {
    verdict: 'not_met',
    evidence: [{ cmd: 'git status' }],
    missing: 'missing-marker-xyz',
    measured: 'measured-abc',
  });
  // No dispatch of any kind: a not_met row is fixed on the original task.
  assert.equal(
    notMet.actions.filter((a) => a.argv[0] === 'dispatch').length,
    0,
    JSON.stringify(notMet.actions),
  );
  assert.equal(
    notMet.actions.some((a) => /correction/i.test(a.note || '')),
    false,
  );
  // One comment on the original, carrying what is still missing.
  const comments = notMet.actions.filter((a) => a.argv[0] === 'task' && a.argv[1] === 'comment');
  assert.equal(comments.length, 1);
  assert.deepEqual(comments[0].argv.slice(0, 3), ['task', 'comment', 'T1']);
  assert.match(comments[0].argv[3], /^\[verify-tasks not_met\] 沿用本單與既有提交修正，缺：/);
  assert.match(comments[0].argv[3], /missing-marker-xyz/);
  // The comment body must fit the fleet CLI's 4,000-byte cap even when the
  // missing list is long and multibyte (clipping happens on character bounds).
  const long = planActions(row, {
    verdict: 'not_met',
    evidence: [],
    missing: '缺'.repeat(3000),
  });
  assert.ok(Buffer.byteLength(long.actions[0].argv[3], 'utf8') <= 4000);
  // The wait is still cleared so the original goes back to running.
  const clearWait = notMet.actions.filter((a) => a.argv[0] === 'task' && a.argv.includes('clear-wait'));
  assert.equal(clearWait.length, 1);
  assert.equal(notMet.needs_pm_accept, false);
});

test('verified does not comment on the task', () => {
  const row = { task_id: 'T1', seat: 'seat--claude', requester: 'pm--claude' };
  const verified = planActions(row, { verdict: 'verified', measured: 'm' });
  // Negative control: the comment path is only for not_met.
  assert.equal(verified.actions.filter((a) => a.argv[0] === 'task' && a.argv[1] === 'comment').length, 0);
  assert.equal(verified.actions.filter((a) => a.argv[0] === 'dispatch').length, 0);
});

test('unvalidated-json-shape: planActions and artifactsFromTask fail closed', () => {
  const nullEv = planActions(
    { task_id: 'T1', seat: 'seat--claude' },
    { verdict: 'not_met', evidence: [null], missing: 'x', measured: 'y' },
  );
  assert.equal(nullEv.actions.length, 2);
  assert.match(nullEv.actions[0].argv[3], /缺：x$/);
  const strEv = planActions(
    { task_id: 'T1', seat: 'seat--claude' },
    { verdict: 'not_met', evidence: 'not-an-array' },
  );
  assert.match(strEv.actions[0].argv[3], /缺：$/);
  const arts = artifactsFromTask({ comments: [null, { body: 'commit abcdef1' }] });
  assert.deepEqual(arts.shas, ['abcdef1']);
});

test('unvalidated-json-shape: seat-usage skips a null JSONL line', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-null-'));
  const cfg = path.join(home, '.claude', 'projects', 'seat-a');
  fs.mkdirSync(cfg, { recursive: true });
  const ts = new Date().toISOString();
  const good = JSON.stringify({
    timestamp: ts,
    sessionId: 's',
    message: { model: 'm', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  });
  fs.writeFileSync(path.join(cfg, 'a.jsonl'), `null\n${good}\n`);
  const env = { ...process.env, HOME: home, PATH: '/usr/bin:/bin' };
  delete env.CLAUDE_CONFIG_DIR;
  const r = spawnSync(process.execPath, [usageScript, '--hours', '24', '--json'], {
    encoding: 'utf8',
    env,
  });
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  const body = JSON.parse(r.stdout);
  assert.equal(body.rows.length, 1);
  assert.equal(body.rows[0].messages, 1);
});

test('verify-tasks-cc-shim-cwd: launch.cwd is scratch and spawn uses it', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-cwd-'));
  const promptFile = path.join(scratch, 'prompt.txt');
  fs.writeFileSync(promptFile, 'TASK CWD\n');
  const fake = path.join(scratch, 'fake-claude.js');
  fs.writeFileSync(fake, "process.stdout.write(process.cwd());\n");
  try {
    const launch = buildReadonlyRunner({
      engine: 'qwen4',
      promptFile,
      cwd: scratch,
      baseUrl: 'http://127.0.0.1:9',
      token: 't',
    });
    assert.equal(launch.cwd, scratch);
    assert.equal(launch.runner, 'cc-shim');
    const ran = await runWorker({ ...launch, bin: process.execPath, args: [fake] }, promptFile, 10);
    assert.equal(ran.out.trim(), scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('verify-tasks-scratch-leak: unresolved endpoint leaves no verify-tasks dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-leak-'));
  const showDir = path.join(dir, 'show');
  fs.mkdirSync(showDir);
  fs.writeFileSync(path.join(showDir, 'OK.json'), JSON.stringify({
    title: 't',
    comments: [{ body: 'commit abcdef1\nbranch: feat/x' }],
  }));
  const fleet = path.join(dir, 'fleet.js');
  fs.writeFileSync(fleet, `
const fs = require('fs');
const id = process.argv[4];
process.stdout.write(fs.readFileSync(process.env.SHOW_DIR + '/' + id + '.json', 'utf8'));
`);
  const fleetBin = path.join(dir, 'fleet-bin');
  fs.writeFileSync(fleetBin, `#!/bin/sh\nexec "${process.execPath}" "${fleet}" "$@"\n`);
  fs.chmodSync(fleetBin, 0o755);
  const git = path.join(dir, 'git.sh');
  fs.writeFileSync(git, '#!/bin/sh\nprintf abc1234\\n\n');
  fs.chmodSync(git, 0o755);
  const list = path.join(dir, 'list.tsv');
  const out = path.join(dir, 'out.jsonl');
  fs.writeFileSync(list, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n');
  const r = spawnSync(process.execPath, [
    script, '--list', list, '--out', out, '--engine', 'qwen4',
    '--repos', 'autopilot=/repos/autopilot', '--jobs', '1',
  ], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      VERIFY_TASKS_FLEET: fleetBin,
      VERIFY_TASKS_GIT: git,
      SHOW_DIR: showDir,
    },
  });
  const leaked = fs.readdirSync(dir).filter((n) => n.startsWith('verify-tasks-'));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(r.stdout.trim());
  assert.equal(row.reason, 'endpoint_unresolved');
  assert.equal(row.worker_spawned, false);
  assert.deepEqual(leaked, []);
});
