#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'verify-tasks.js');
const { enforceVerdict, artifactsFromTask, buildReadonlyRunner } = require(script);

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(() => process.stdout.write(`PASS: ${name}\n`)).catch((err) => {
        process.stderr.write(`FAIL: ${name}\n${err.stack || err}\n`);
        process.exitCode = 1;
      });
    }
    process.stdout.write(`PASS: ${name}\n`);
  } catch (err) {
    process.stderr.write(`FAIL: ${name}\n${err.stack || err}\n`);
    process.exitCode = 1;
  }
  return null;
}

test('version-equality evidence is downgraded; a real command summary stays verified', () => {
  const bad = enforceVerdict({
    verdict: 'verified',
    evidence: [{ cmd: 'git rev-parse', output_summary: '班車讀回通過 live == tip', at: '2026-01-01T00:00:00Z' }],
  });
  assert.equal(bad.verdict, 'not_met');
  assert.equal(bad.reason, 'version_equality_only');
  const good = enforceVerdict({
    verdict: 'verified',
    evidence: [{ cmd: 'curl -s http://127.0.0.1/health', output_summary: 'status 200 body ok', at: '2026-01-01T00:00:00Z' }],
  });
  assert.equal(good.verdict, 'verified');
});

test('no commit and no branch is no artifact material', () => {
  const none = artifactsFromTask({ title: 'x', comments: [{ body: 'no sha here' }] });
  assert.equal(none.shas.length, 0);
  assert.equal(none.branches.length, 0);
  const some = artifactsFromTask({ comments: [{ body: 'commit abcdef1\nbranch: feat/x' }] });
  assert.deepEqual(some.shas, ['abcdef1']);
  assert.deepEqual(some.branches, ['feat/x']);
});

test('grok readonly argv matches dispatch-review and does not always-approve', () => {
  const launch = buildReadonlyRunner({ engine: 'grok', promptFile: '/tmp/p.txt', cwd: '/tmp/scratch' });
  assert.equal(launch.runner, 'grok');
  assert.ok(launch.args.includes('--model'));
  assert.ok(launch.args.includes('grok-4.7'));
  assert.ok(launch.args.includes('--disable-web-search'));
  assert.ok(launch.args.includes('--output-format'));
  assert.equal(launch.args.includes('--always-approve'), false);
  const q = buildReadonlyRunner({ engine: 'qwen4', promptFile: '/tmp/p.txt', cwd: '/tmp/scratch', baseUrl: 'http://127.0.0.1:9', token: 't' });
  assert.equal(q.endpoint, 'qwen4_35b_local');
  assert.ok(q.args.includes('--endpoint'));
  assert.equal(q.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9');
});

function writeBins(dir) {
  const showDir = path.join(dir, 'show');
  fs.mkdirSync(showDir);
  const fleet = path.join(dir, 'fleet.js');
  fs.writeFileSync(fleet, `
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FLEET_LOG, args.join(' ') + '\\n');
if (args[0] === 'task' && args[1] === 'show') {
  const p = process.env.SHOW_DIR + '/' + args[2] + '.json';
  process.stdout.write(fs.readFileSync(p, 'utf8'));
  process.exit(0);
}
if (args[0] === 'upload') { process.stdout.write('blob-ref-1\\n'); process.exit(0); }
process.exit(0);
`);
  const worker = path.join(dir, 'worker.js');
  fs.writeFileSync(worker, `
const fs = require('fs');
const args = process.argv.slice(2);
let prompt = '';
const i = args.indexOf('--prompt-file');
if (i >= 0) prompt = fs.readFileSync(args[i + 1], 'utf8');
else if (process.env.VERIFY_TASKS_PROMPT_FILE) prompt = fs.readFileSync(process.env.VERIFY_TASKS_PROMPT_FILE, 'utf8');
const id = (prompt.match(/TASK (\\S+)/) || [])[1] || '';
fs.appendFileSync(process.env.WORKER_LOG, id + ' ' + Date.now() + '\\n');
if (id === 'TIMEOUT') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  process.exit(0);
}
if (id === 'S1' || id === 'S2') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
}
const verified = JSON.stringify({
  verdict: 'verified',
  evidence: [{ cmd: 'curl -s http://127.0.0.1/health', output_summary: 'status 200 body ok', at: '2026-01-01T00:00:00.000Z' }],
  live: {}, missing: '', measured: '200', wait_event: '', reason: '',
});
const equality = JSON.stringify({
  verdict: 'verified',
  evidence: [{ cmd: 'git rev-parse HEAD', output_summary: '班車讀回通過 live == tip', at: '2026-01-01T00:00:00.000Z' }],
  live: {}, missing: '', measured: '', wait_event: '', reason: '',
});
if (id === 'EQ') process.stdout.write(equality);
else process.stdout.write(verified);
`);
  const git = path.join(dir, 'git.js');
  fs.writeFileSync(git, `process.stdout.write('abc1234\\n');`);
  return { fleet, worker, git, showDir };
}

function putShow(showDir, id, body) {
  fs.writeFileSync(path.join(showDir, `${id}.json`), JSON.stringify(body));
}

function wrappers(dir, bins) {
  const fleetBin = path.join(dir, 'fleet-bin');
  const workerBin = path.join(dir, 'worker-bin');
  const gitBin = path.join(dir, 'git-bin');
  const wrap = (dest, js) => {
    fs.writeFileSync(dest, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`);
    fs.chmodSync(dest, 0o755);
  };
  wrap(fleetBin, bins.fleet);
  wrap(workerBin, bins.worker);
  wrap(gitBin, bins.git);
  return { fleetBin, workerBin, gitBin };
}

function cli(dir, bins, wrap, listText, extra) {
  const list = path.join(dir, `list-${Date.now()}-${Math.random().toString(16).slice(2)}.tsv`);
  const out = path.join(dir, `out-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`);
  const fleetLog = path.join(dir, 'fleet.log');
  const workerLog = path.join(dir, 'worker.log');
  fs.writeFileSync(list, listText);
  fs.writeFileSync(fleetLog, '');
  fs.writeFileSync(workerLog, '');
  const started = Date.now();
  const r = spawnSync(process.execPath, [script, '--list', list, '--out', out, '--repos', 'autopilot=/repos/autopilot', ...extra], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      VERIFY_TASKS_FLEET: wrap.fleetBin,
      VERIFY_TASKS_WORKER: wrap.workerBin,
      VERIFY_TASKS_GIT: wrap.gitBin,
      FLEET_LOG: fleetLog,
      WORKER_LOG: workerLog,
      SHOW_DIR: bins.showDir,
    },
  });
  const rows = fs.readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const fleetLines = fs.readFileSync(fleetLog, 'utf8').trim().split('\n').filter(Boolean);
  const writes = fleetLines.filter((l) => !/^task show /.test(l));
  const workerLines = fs.readFileSync(workerLog, 'utf8').trim().split('\n').filter(Boolean);
  return { r, rows, writes, fleetLines, workerLines, ms: Date.now() - started };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-test-'));
const bins = writeBins(dir);
const wrap = wrappers(dir, bins);
const withCommit = { title: 't', done_when: 'curl health', requester: 'ops--claude', comments: [{ body: 'commit abcdef1\nbranch: feat/x' }] };
putShow(bins.showDir, 'OK', withCommit);
putShow(bins.showDir, 'EQ', withCommit);
putShow(bins.showDir, 'NA', { title: 'bare', comments: [{ body: 'nothing landed' }] });
putShow(bins.showDir, 'TIMEOUT', withCommit);
putShow(bins.showDir, 'S1', withCommit);
putShow(bins.showDir, 'S2', withCommit);
putShow(bins.showDir, 'PM', { ...withCommit, requester: 'pm--claude' });

test('verified row, equality downgrade, no_artifact skips worker, timeout, no fleet writes', () => {
  const a = cli(dir, bins, wrap, [
    'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone',
    'EQ\tseat--claude\tall_judgment\tFalse\tops--claude\tNone',
    'NA\tseat--claude\tnone\tFalse\tops--claude\tNone',
  ].join('\n') + '\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'verified');
  assert.equal(a.rows[0].worker_spawned, true);
  assert.ok(a.rows[0].planned.some((p) => p.startsWith('task result')));
  assert.equal(a.rows[1].verdict, 'not_met');
  assert.equal(a.rows[1].reason, 'version_equality_only');
  assert.equal(a.rows[2].verdict, 'no_artifact');
  assert.equal(a.rows[2].worker_spawned, false);
  assert.equal(a.workerLines.some((l) => l.startsWith('NA ')), false);
  assert.equal(a.writes.length, 0, a.writes.join('|'));

  const b = cli(dir, bins, wrap, 'TIMEOUT\tseat--claude\tevent\tFalse\tops--claude\tNone\n', ['--jobs', '1', '--timeout-sec', '1']);
  assert.equal(b.rows[0].verdict, 'cannot_verify');
  assert.equal(b.rows[0].reason, 'timeout');
  assert.equal(b.writes.length, 0);
});

test('--jobs runs workers in parallel', () => {
  const c = cli(dir, bins, wrap, 'S1\tseat--claude\tnone\tFalse\tops--claude\tNone\nS2\tseat--claude\tnone\tFalse\tops--claude\tNone\n', ['--jobs', '2']);
  assert.equal(c.rows.length, 2);
  assert.ok(c.ms < 1500, `wall ${c.ms}ms expected parallel overlap under 1500ms`);
  const times = c.workerLines.map((l) => Number(l.split(' ')[1]));
  assert.ok(Math.abs(times[0] - times[1]) < 300, `starts ${times.join(',')}`);
  assert.equal(c.writes.length, 0);
});

