#!/usr/bin/env node
'use strict';
require('../lib/test-tmp').isolateTmp('vt-');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'verify-tasks.js');
const { enforceVerdict, artifactsFromTask, buildReadonlyRunner, extractJsonObject, applyActions, gitRevParse, collectProbes, requireProbeEvidence, workerPrompt } = require(script);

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
  if (args[2] === 'SHOWFAIL') process.exit(1);
  const p = process.env.SHOW_DIR + '/' + args[2] + '.json';
  process.stdout.write(fs.readFileSync(p, 'utf8'));
  process.exit(0);
}
if (args[0] === 'upload') {
  if (process.env.UPLOAD_MODE === 'fail') process.exit(1);
  if (process.env.UPLOAD_MODE === 'empty') process.exit(0);
  process.stdout.write('blob-ref-1\\n');
  process.exit(0);
}
process.exit(0);
`);
  const worker = path.join(dir, 'worker.js');
  fs.writeFileSync(worker, `
const fs = require('fs');
const args = process.argv.slice(2);
let prompt = '';
const i = args.indexOf('--prompt-file');
if (i >= 0) prompt = fs.readFileSync(args[i + 1], 'utf8');
else prompt = fs.readFileSync(0, 'utf8');
const id = (prompt.match(/TASK (\\S+)/) || [])[1] || '';
fs.appendFileSync(process.env.WORKER_LOG, id + ' ' + Date.now() + '\\n');
if (process.env.WORKER_COUNT_FILE) {
  let n = 0;
  try { n = Number(fs.readFileSync(process.env.WORKER_COUNT_FILE, 'utf8')) || 0; } catch (e) {}
  fs.writeFileSync(process.env.WORKER_COUNT_FILE, String(n + 1));
}
if (id === 'TIMEOUT') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
  process.exit(0);
}
if (id === 'S1' || id === 'S2') {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
}
const probes = [];
let cur = null;
for (const line of prompt.split('\\n')) {
  const m = line.match(/^PROBE (p\\d+) code=(\\d+)/);
  if (m) { cur = { id: m[1], code: m[2], cmd: '' }; continue; }
  if (cur && line.startsWith('cmd: ')) {
    cur.cmd = line.slice(5);
    const parts = cur.cmd.split(/\\s+/);
    const at = parts.indexOf('-C');
    cur.subcmd = at >= 0 ? (parts[at + 2] || '') : '';
  }
  if (cur && line === '---') { probes.push(cur); cur = null; }
}
const material = probes.find((p) => p.code === '0' && /^(show|merge-base|cat-file)$/.test(p.subcmd));
const logProbe = probes.find((p) => p.code === '0' && p.subcmd === 'log');
if (id === 'EMPTYLOG' && !logProbe) {
  process.stderr.write('EMPTYLOG log probe missing\\n');
  process.exit(1);
}
const probe = (id === 'EMPTYLOG' ? logProbe.id : (material && material.id)) || 'p-missing';
if (id === 'GREET') {
  process.stdout.write('I will look at this task now and then decide.\\n');
  process.stderr.write('permission required: headless run cannot ask for approval\\n');
  process.exit(0);
}
if (id === 'NOPROBE') {
  process.stdout.write(JSON.stringify({
    verdict: 'verified',
    evidence: [{ probe_id: 'no-such', cmd: 'git merge-base --is-ancestor', output_summary: 'code 0 ancestor', at: '2026-01-01T00:00:00.000Z' }],
    live: {}, missing: '', measured: '', wait_event: '', reason: '',
  }));
  process.exit(0);
}
const verified = JSON.stringify({
  verdict: 'verified',
  evidence: [{ probe_id: probe, cmd: 'curl -s http://127.0.0.1/health', output_summary: 'status 200 body ok', at: '2026-01-01T00:00:00.000Z' }],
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
  const git = path.join(dir, 'git.sh');
  fs.writeFileSync(git, `#!/bin/sh
has() {
  needle=$1
  shift
  for a in "$@"; do
    [ "$a" = "$needle" ] && return 0
  done
  return 1
}
if has log "$@"; then exit 0; fi
if has rev-parse "$@" && has HEAD "$@"; then printf 'abc1234\\n'; exit 0; fi
if has cat-file "$@"; then exit 0; fi
if has merge-base "$@"; then exit 0; fi
if has show "$@"; then printf 'abc1234\\nsubject\\n'; exit 0; fi
if has --verify "$@"; then printf 'abc1234\\n'; exit 0; fi
printf 'abc1234\\n'
`);
  fs.chmodSync(git, 0o755);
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
  fs.copyFileSync(bins.git, gitBin);
  fs.chmodSync(gitBin, 0o755);
  return { fleetBin, workerBin, gitBin };
}

function cli(dir, bins, wrap, listText, extra, extraEnv) {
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
      ...(extraEnv || {}),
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
putShow(bins.showDir, 'NOPROBE', withCommit);
putShow(bins.showDir, 'GREET', withCommit);
putShow(bins.showDir, 'EMPTY', { title: 'bare', comments: [{ body: 'nothing landed' }] });
putShow(bins.showDir, 'EMPTYLOG', withCommit);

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

test('uppercase LIVE == TIP is version_equality_only and unknown verdicts are rejected', () => {
  const upper = enforceVerdict({
    verdict: 'verified',
    evidence: [{ cmd: 'git rev-parse', output_summary: 'LIVE == TIP', at: '2026-01-01T00:00:00Z' }],
  });
  assert.equal(upper.verdict, 'not_met');
  assert.equal(upper.reason, 'version_equality_only');
  const bad = enforceVerdict({ verdict: 'ship_it', evidence: [] });
  assert.equal(bad.verdict, 'cannot_verify');
  assert.equal(bad.reason, 'bad_worker_output');
  assert.equal(extractJsonObject('noise {"verdict":"ship_it"} tail'), null);
  const kept = extractJsonObject('{"verdict":"not_met","reason":"x"}');
  assert.equal(kept.verdict, 'not_met');
});

test('cc-shim delivers the prompt on stdin', () => {
  const a = cli(dir, bins, wrap, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1', '--engine', 'qwen4']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'verified');
  assert.equal(a.rows[0].worker_spawned, true);
  assert.ok(a.workerLines.some((l) => l.startsWith('OK ')), a.workerLines.join('|'));
});

test('applyActions aborts on upload failure and on an empty upload ref', () => {
  const fail = cli(dir, bins, wrap, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1', '--apply'], { UPLOAD_MODE: 'fail' });
  assert.equal(fail.r.status, 0, fail.r.stderr);
  assert.deepEqual(fail.writes, ['upload --stdin']);
  const empty = cli(dir, bins, wrap, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1', '--apply'], { UPLOAD_MODE: 'empty' });
  assert.deepEqual(empty.writes, ['upload --stdin']);
  const ok = cli(dir, bins, wrap, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1', '--apply']);
  assert.ok(ok.writes.includes('upload --stdin'));
  assert.ok(ok.writes.some((l) => l.includes('attach') && l.includes('blob-ref-1')), ok.writes.join('|'));
  assert.ok(ok.writes.some((l) => l.startsWith('task result ')));
  const prevFleet = process.env.VERIFY_TASKS_FLEET;
  process.env.VERIFY_TASKS_FLEET = wrap.fleetBin;
  process.env.FLEET_LOG = path.join(dir, 'fleet-unit.log');
  process.env.UPLOAD_MODE = 'fail';
  fs.writeFileSync(process.env.FLEET_LOG, '');
  const ran = applyActions([
    { argv: ['upload', '--stdin'] },
    { argv: ['task', 'result', 'OK', 'done'], stdin: 'x' },
  ], 'evidence');
  assert.equal(ran.length, 1);
  assert.notEqual(ran[0].status, 0);
  if (prevFleet == null) delete process.env.VERIFY_TASKS_FLEET;
  else process.env.VERIFY_TASKS_FLEET = prevFleet;
  delete process.env.UPLOAD_MODE;
});

test('fleet task show failure is cannot_verify and gitRevParse drops non-zero status', () => {
  const a = cli(dir, bins, wrap, 'SHOWFAIL\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'cannot_verify');
  assert.equal(a.rows[0].reason, 'task_show_failed');
  assert.equal(a.rows[0].worker_spawned, false);
  assert.equal(a.workerLines.length, 0);
  const badGit = path.join(dir, 'git-bad.js');
  fs.writeFileSync(badGit, 'process.stdout.write("deadbeef\\n"); process.exit(1);\n');
  const badBin = path.join(dir, 'git-bad-bin');
  fs.writeFileSync(badBin, `#!/bin/sh\nexec "${process.execPath}" "${badGit}" "$@"\n`);
  fs.chmodSync(badBin, 0o755);
  const prev = process.env.VERIFY_TASKS_GIT;
  process.env.VERIFY_TASKS_GIT = badBin;
  assert.equal(gitRevParse('/repos/autopilot'), '');
  process.env.VERIFY_TASKS_GIT = wrap.gitBin;
  assert.equal(gitRevParse('/repos/autopilot'), 'abc1234');
  if (prev == null) delete process.env.VERIFY_TASKS_GIT;
  else process.env.VERIFY_TASKS_GIT = prev;
});

test('qwen4 with no resolved base url does not spawn a worker', () => {
  const list = path.join(dir, 'list-ep.tsv');
  const out = path.join(dir, 'out-ep.jsonl');
  const fleetLog = path.join(dir, 'fleet-ep.log');
  const workerLog = path.join(dir, 'worker-ep.log');
  fs.writeFileSync(list, 'OK\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n');
  fs.writeFileSync(fleetLog, '');
  fs.writeFileSync(workerLog, '');
  const r = spawnSync(process.execPath, [script, '--list', list, '--out', out, '--engine', 'qwen4', '--repos', 'autopilot=/repos/autopilot', '--jobs', '1'], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      VERIFY_TASKS_FLEET: wrap.fleetBin,
      VERIFY_TASKS_GIT: wrap.gitBin,
      FLEET_LOG: fleetLog,
      WORKER_LOG: workerLog,
      SHOW_DIR: bins.showDir,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(fs.readFileSync(out, 'utf8').trim());
  assert.equal(row.verdict, 'cannot_verify');
  assert.equal(row.reason, 'endpoint_unresolved');
  assert.equal(row.worker_spawned, false);
  assert.equal(fs.readFileSync(workerLog, 'utf8'), '');
});

function realGit(repo, args) {
  return spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
}

test('collectProbes reports is-ancestor code 0 when live is that commit', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-repo-'));
  assert.equal(realGit(repo, ['init']).status, 0);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\n');
  assert.equal(realGit(repo, ['add', 'f.txt']).status, 0);
  assert.equal(realGit(repo, ['commit', '-m', 'land']).status, 0);
  const sha = realGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
  const prev = process.env.VERIFY_TASKS_GIT;
  delete process.env.VERIFY_TASKS_GIT;
  const probes = collectProbes(
    { task_id: 'TASKLOCAL' },
    { shas: [sha], branches: [] },
    { demo: repo },
    { demo: sha },
  );
  if (prev == null) delete process.env.VERIFY_TASKS_GIT;
  else process.env.VERIFY_TASKS_GIT = prev;
  const anc = probes.find((p) => p.cmd.includes('merge-base') && p.cmd.includes('--is-ancestor') && p.cmd.includes(sha));
  assert.ok(anc, probes.map((p) => `${p.id} ${p.code} ${p.cmd}`).join('\n'));
  assert.equal(anc.code, 0);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('cat-file probe in a repo path containing log stays verified when output is empty', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-log-'));
  const prev = process.env.VERIFY_TASKS_GIT;
  process.env.VERIFY_TASKS_GIT = wrap.gitBin;
  const probes = collectProbes(
    { task_id: 'LOGPATH' },
    { shas: ['abcdef1'], branches: [] },
    { demo: repo },
    { demo: '' },
  );
  if (prev == null) delete process.env.VERIFY_TASKS_GIT;
  else process.env.VERIFY_TASKS_GIT = prev;
  const cat = probes.find((p) => p.code === 0 && p.cmd.includes(' cat-file '));
  assert.ok(cat, probes.map((p) => `${p.code} ${p.cmd}`).join('\n'));
  assert.equal(cat.output, '');
  assert.match(cat.cmd, /\blog\b/);
  const judged = requireProbeEvidence({
    verdict: 'verified',
    evidence: [{ probe_id: cat.id, cmd: cat.cmd, output_summary: '', at: '2026-01-01T00:00:00.000Z' }],
  }, probes);
  assert.equal(judged.verdict, 'verified');
  assert.equal(cat.subcmd, 'cat-file');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('citing an empty git log probe is evidence_not_from_probe', () => {
  const a = cli(dir, bins, wrap, 'EMPTYLOG\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'cannot_verify');
  assert.equal(a.rows[0].reason, 'evidence_not_from_probe');
  assert.equal(a.rows[0].worker_spawned, true);
});

test('verified evidence with an unknown probe_id is evidence_not_from_probe', () => {
  const a = cli(dir, bins, wrap, 'NOPROBE\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'cannot_verify');
  assert.equal(a.rows[0].reason, 'evidence_not_from_probe');
  assert.equal(a.rows[0].worker_spawned, true);
});

test('sha text with shell metacharacters is not passed to git argv', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-inject-'));
  const marker = path.join(repo, 'x');
  const cwdMarker = path.join(process.cwd(), 'x');
  const prev = process.env.VERIFY_TASKS_GIT;
  delete process.env.VERIFY_TASKS_GIT;
  const probes = collectProbes(
    { task_id: 'INJECT' },
    { shas: ['abc1234;touch x'], branches: [';touch x'] },
    { demo: repo },
    { demo: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  );
  if (prev == null) delete process.env.VERIFY_TASKS_GIT;
  else process.env.VERIFY_TASKS_GIT = prev;
  const joined = probes.map((p) => p.cmd).join('\n');
  assert.equal(joined.includes(';'), false, joined);
  assert.equal(joined.includes('touch'), false, joined);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(cwdMarker), false);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('no probe material skips the worker and a count file stays zero', () => {
  const countFile = path.join(dir, 'worker-count.txt');
  fs.writeFileSync(countFile, '0');
  const a = cli(dir, bins, wrap, 'EMPTY\tseat--claude\tnone\tFalse\tops--claude\tNone\n', ['--jobs', '1'], { WORKER_COUNT_FILE: countFile });
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'no_artifact');
  assert.equal(a.rows[0].worker_spawned, false);
  assert.equal(fs.readFileSync(countFile, 'utf8'), '0');
  assert.equal(a.workerLines.some((l) => l.startsWith('EMPTY ')), false);
});

test('greeting-only worker output is bad_worker_output with raw_tail', () => {
  const a = cli(dir, bins, wrap, 'GREET\tseat--claude\tall_judgment\tFalse\tops--claude\tNone\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].verdict, 'cannot_verify');
  assert.equal(a.rows[0].reason, 'bad_worker_output');
  assert.equal(typeof a.rows[0].raw_tail, 'string');
  assert.ok(a.rows[0].raw_tail.includes('I will look at this task now'), a.rows[0].raw_tail);
  assert.ok(a.rows[0].raw_tail.includes('permission required'), a.rows[0].raw_tail);
});

test('--help lists --live', () => {
  const r = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--live name=<sha-or-ref>/);
});

test('--live pins an older commit and live_source is flag', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-live-'));
  assert.equal(realGit(repo, ['init']).status, 0);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\n');
  assert.equal(realGit(repo, ['add', 'f.txt']).status, 0);
  assert.equal(realGit(repo, ['commit', '-m', 'old']).status, 0);
  const oldSha = realGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
  fs.writeFileSync(path.join(repo, 'f.txt'), 'b\n');
  assert.equal(realGit(repo, ['add', 'f.txt']).status, 0);
  assert.equal(realGit(repo, ['commit', '-m', 'new']).status, 0);
  const head = realGit(repo, ['rev-parse', 'HEAD']).stdout.trim();
  assert.notEqual(oldSha, head);
  const list = path.join(dir, 'list-live.tsv');
  const out = path.join(dir, 'out-live.jsonl');
  fs.writeFileSync(list, 'NA\tseat--claude\tnone\tFalse\tops--claude\tNone\n');
  const r = spawnSync(process.execPath, [
    script, '--list', list, '--out', out, '--jobs', '1',
    '--repos', `demo=${repo}`, '--live', `demo=${oldSha}`,
  ], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      VERIFY_TASKS_FLEET: wrap.fleetBin,
      VERIFY_TASKS_WORKER: wrap.workerBin,
      FLEET_LOG: path.join(dir, 'fleet-live.log'),
      WORKER_LOG: path.join(dir, 'worker-live.log'),
      SHOW_DIR: bins.showDir,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const row = JSON.parse(fs.readFileSync(out, 'utf8').trim());
  assert.equal(row.live.demo, oldSha);
  assert.notEqual(row.live.demo, head);
  assert.equal(row.live_source.demo, 'flag');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('--live of a missing ref exits non-zero and does not fall back to HEAD', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-tasks-live-miss-'));
  assert.equal(realGit(repo, ['init']).status, 0);
  fs.writeFileSync(path.join(repo, 'f.txt'), 'a\n');
  assert.equal(realGit(repo, ['add', 'f.txt']).status, 0);
  assert.equal(realGit(repo, ['commit', '-m', 'only']).status, 0);
  const list = path.join(dir, 'list-live-miss.tsv');
  const out = path.join(dir, 'out-live-miss.jsonl');
  fs.writeFileSync(list, 'NA\tseat--claude\tnone\tFalse\tops--claude\tNone\n');
  const r = spawnSync(process.execPath, [
    script, '--list', list, '--out', out, '--jobs', '1',
    '--repos', `demo=${repo}`, '--live', 'demo=refs/does-not-exist-verify-tasks',
  ], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: dir,
      TMPDIR: dir,
      VERIFY_TASKS_FLEET: wrap.fleetBin,
      VERIFY_TASKS_GIT: '/usr/bin/git',
      FLEET_LOG: path.join(dir, 'fleet-live-miss.log'),
      SHOW_DIR: bins.showDir,
    },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /did not resolve/);
  assert.equal(fs.existsSync(out), false);
  fs.rmSync(repo, { recursive: true, force: true });
});

test('checkout HEAD rows record live_source checkout_head', () => {
  const a = cli(dir, bins, wrap, 'NA\tseat--claude\tnone\tFalse\tops--claude\tNone\n', ['--jobs', '1']);
  assert.equal(a.r.status, 0, a.r.stderr);
  assert.equal(a.rows[0].live.autopilot, 'abc1234');
  assert.equal(a.rows[0].live_source.autopilot, 'checkout_head');
});

test('done_when array of text objects is printed as bullets', () => {
  const prompt = workerPrompt(
    { task_id: 'DW', requester: 'ops' },
    { title: 't', done_when: [{ text: 'A' }, { text: 'B' }] },
    { shas: [], branches: [] },
    {},
    [],
  );
  assert.match(prompt, /^- A$/m);
  assert.match(prompt, /^- B$/m);
  assert.equal(prompt.includes('[object Object]'), false);
});

