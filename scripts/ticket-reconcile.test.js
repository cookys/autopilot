'use strict';
// ticket-reconcile.test.js — five rules over one fake fleet and one fake git repo.
//   (1) R1: a waiting ticket with no named wait (empty, and an untyped bare address) is R1;
//       a typed wait (person:) is not; a done ticket is skipped entirely.
//   (2) R2: a running ticket with no live dispatch run, no open child and no watch is R2;
//       a running ticket WITH an alive run manifest is R5 (有活的派工行程); an unreadable
//       --all read with no run hit is R5 (判不出), never R2.
//   (3) R3: a merged ticket whose merge commit is an ancestor of --live-ref is R3; with --apply
//       the readback rail runs (fake) and all_met hands the ticket in (`task close`), while a
//       not-all_met readback downgrades the ticket to R5 residual. A merge commit that is NOT
//       an ancestor of --live-ref is R5.
//   (4) R4: two open tickets whose titles share >= 0.6 normalized-token Jaccard are listed as
//       merge candidates and never acted on (fake fleet log stays empty under --apply).
//   (5) balance: TOTAL = R1+..+R5 on the text and --json output of every case.
//   (6) apply: every action appends one {at,task,rule,before,after,ok} audit line to
//       $XDG_RUNTIME_DIR/autopilot/ticket-reconcile.audit.jsonl.
//   (7) dry: no state-changing fleet verb is called (the fake fleet logs argv; the log stays
//       empty). --apply is the only write path.
// Negative control (8): with the R1 typed check forced to always-true, the R1 case's waiting
//       ticket with a person: wait would classify R1 — the assertion on R5 is what turns red.
//       Implemented here by a fixture where the same ticket shape flips: see test (8).
// Sandbox HOME and GIT_CONFIG_GLOBAL point at the temp dir; the fake fleet logs every argv.
const test = require('node:test');
const assert = require('node:assert');
require('./lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'ticket-reconcile.js');
const SEAT = 'tw/courier/member';
const T_R1 = '01M9QPJX0BMPDV05C4341NRA11';
const T_R1_TYPED = '01M9QPJX0BMPDV05C4341NRA12';
const T_R2 = '01M9QPJX0BMPDV05C4341NRA13';
const T_R2_LIVE = '01M9QPJX0BMPDV05C4341NRA14';
const T_R3 = '01M9QPJX0BMPDV05C4341NRA15';
const T_R4_A = '01M9QPJX0BMPDV05C4341NRA16';
const T_R4_B = '01M9QPJX0BMPDV05C4341NRA17';
const T_DONE = '01M9QPJX0BMPDV05C4341NRA18';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-test-'));
}

function testEnv(dir) {
  const env = {
    ...process.env,
    HOME: dir,
    GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.GIT_DIR;
  return env;
}

const GIT_ID = ['git', '-c', 'user.name=t', '-c', 'user.email=t@t'];

function git(args, cwd, env) {
  const result = spawnSync(GIT_ID[0], [...GIT_ID.slice(1), ...args], {
    cwd, encoding: 'utf8', env, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// Fake fleet: `tasks --assignee` cats the fixture (warning noise on stdout to prove the JSON
// slice); `tasks --all` cats the children fixture; `task requeue|close` appends the argv to the
// log and exits 0 (or fails when FAKE_FLEET_FAIL_STATE=1). Every other verb is refused loudly.
function fakeFleet(dir, fixture, allFixture) {
  const bin = path.join(dir, 'fake-fleet.sh');
  const log = path.join(dir, 'fleet.log');
  fs.writeFileSync(bin, `#!/bin/bash
set -u
cmd="\${1:-}"
sub="\${2:-}"
if [ "$cmd" = "tasks" ] && [ "$sub" = "--assignee" ]; then
  echo "warning: noise before the JSON"
  cat "${fixture}"
  exit 0
fi
if [ "$cmd" = "tasks" ] && [ "$sub" = "--all" ]; then
  cat "${allFixture}"
  exit 0
fi
if [ "$cmd" = "task" ] && { [ "$sub" = "requeue" ] || [ "$sub" = "close" ]; }; then
  printf '%s\\n' "$*" >> "${log}"
  if [ "\${FAKE_FLEET_FAIL_STATE:-0}" = "1" ]; then
    echo "fleet: refusing state call" >&2
    exit 1
  fi
  exit 0
fi
echo "unexpected fake fleet call: $*" >&2
exit 1
`, { mode: 0o755 });
  return { bin, log };
}

// Fake repo: develop with one --no-ff merge carrying `Fleet-Task: T_R3`, plus a second commit
// AFTER the merge so HEAD~1 does not contain it (the negative control for the ancestry leg).
function fakeRepo(dir, env) {
  const work = path.join(dir, 'widget');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'develop', work], dir, env);
  fs.writeFileSync(path.join(work, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], work, env);
  git(['commit', '-qm', 'base'], work, env);
  git(['checkout', '-q', '-b', 'feat/r3'], work, env);
  fs.writeFileSync(path.join(work, 'r3.txt'), 'feature\n');
  git(['add', 'r3.txt'], work, env);
  git(['commit', '-qm', `feature\n\nFleet-Task: ${T_R3}\n`], work, env);
  git(['checkout', '-q', 'develop'], work, env);
  git(['merge', '--no-ff', '-m', `Merge feat/r3\n\nFleet-Task: ${T_R3}\n`, 'feat/r3'], work, env);
  const mergeSha = git(['rev-parse', 'HEAD'], work, env);
  fs.writeFileSync(path.join(work, 'after.txt'), 'after\n');
  git(['add', 'after.txt'], work, env);
  git(['commit', '-qm', 'after the merge'], work, env);
  return { work, mergeSha };
}

// A dispatch manifest for T_R2_LIVE whose pid is a process that is alive for the whole test:
// the test spawns the script as a child, so the child's own pid is the one to stamp — the
// manifest is written before the child runs and the child probes it while the test process
// (the manifest writer's parent) is still alive. process.pid of the TEST process is alive by
// construction while the assertion runs.
function liveManifest(dir, taskId) {
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const id = `test-${Date.now()}-r2live`;
  fs.writeFileSync(path.join(runsDir, `${id}.manifest.json`), JSON.stringify({
    schema: 1, run_id: id, role: 'implementer', runner: 'codex', model: 'm',
    started_at: new Date().toISOString(), ended_at: null, pid: process.pid,
    fleet_task: taskId, scope_unit: null,
  }));
  return runsDir;
}

function fixture(dir, tasks, children = []) {
  const p = path.join(dir, 'tasks-fixture.json');
  fs.writeFileSync(p, JSON.stringify({ envelope: { complete: true }, tasks }, null, 2));
  const a = path.join(dir, 'tasks-all-fixture.json');
  fs.writeFileSync(a, JSON.stringify({ envelope: { complete: true }, tasks: children }, null, 2));
  return { fixture: p, allFixture: a };
}

function baseTasks() {
  return [
    { task_id: T_R1, state: 'waiting', title: 'R1 無等待對象' },
    { task_id: T_R1_TYPED, state: 'waiting', waiting_on: { raw: 'person:tw/courier/member' }, title: 'R1 typed 不算' },
    { task_id: T_R2, state: 'running', title: 'R2 孤兒行程' },
    { task_id: T_R2_LIVE, state: 'running', title: 'R2 有活行程' },
    { task_id: T_R3, state: 'result_reported', title: 'R3 已合併讀回' },
    { task_id: T_R4_A, state: 'waiting', waiting_on: { raw: 'person:tw/courier/member' }, title: 'refactor parser error handling path' },
    { task_id: T_R4_B, state: 'waiting', waiting_on: { raw: 'person:tw/courier/member' }, title: 'refactor parser error handling' },
    { task_id: T_DONE, state: 'done', title: '已結的單' },
  ];
}

function setup(opts = {}) {
  const dir = tempDir();
  const env = testEnv(dir);
  const repo = fakeRepo(dir, env);
  const tasks = opts.tasks || baseTasks();
  const children = opts.children || [];
  const fx = fixture(dir, tasks, children);
  const fleet = fakeFleet(dir, fx.fixture, fx.allFixture);
  const runsDir = opts.liveRun ? liveManifest(dir, opts.liveRun) : path.join(dir, 'runs-empty');
  fs.mkdirSync(runsDir, { recursive: true });
  const baseEnv = {
    ...env,
    FLEET_BIN: fleet.bin,
    XDG_RUNTIME_DIR: path.join(dir, 'xdg'),
    AUTOPILOT_DISPATCH_RUNS_DIR: runsDir,
  };
  return { dir, env, baseEnv, repo, fleet, runsDir };
}

function runScript(args, env, extra = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 60000 });
}

function doc(r) {
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`script output is not one JSON object (rc ${r.status}): ${r.stdout}\n${r.stderr}`);
  }
}

function byId(d, id) {
  const row = d.rows.find((x) => x.task_id === id);
  assert.ok(row, `no row for ${id} in ${JSON.stringify(d.rows)}`);
  return row;
}

test('(1) R1: empty and untyped waits are R1; a typed person: wait is not; done is skipped', () => {
  const { baseEnv, fleet } = setup();
  const r = runScript(['--seat', SEAT, '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const d = doc(r);
  assert.strictEqual(byId(d, T_R1).rule, 'R1');
  assert.strictEqual(byId(d, T_R1_TYPED).rule, 'R5');
  assert.strictEqual(d.rows.some((x) => x.task_id === T_DONE), false, 'terminal tickets are not listed');
  assert.ok(!fs.existsSync(fleet.log), 'dry must not call any state verb');
});

test('(2) R2: no live run/child/watch is R2; an alive run manifest is R5; unreadable --all is R5', () => {
  const { baseEnv } = setup({ liveRun: T_R2_LIVE });
  const r = runScript(['--seat', SEAT, '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const d = doc(r);
  assert.strictEqual(byId(d, T_R2).rule, 'R2');
  assert.strictEqual(byId(d, T_R2_LIVE).rule, 'R5');

  // An open child ticket keeps its parent out of R2.
  const s2 = setup({ children: [{ task_id: '01M9QPJX0BMPDV05C4341NRAB1', state: 'running', parent_task_id: T_R2, title: '子單' }] });
  const d2 = doc(runScript(['--seat', SEAT, '--json'], s2.baseEnv));
  assert.strictEqual(byId(d2, T_R2).rule, 'R5');

  // --all unreadable (fixture is not JSON) with no run hit: 判不出, not R2.
  const s3 = setup();
  fs.writeFileSync(s3.baseEnv.FLEET_BIN.replace('fake-fleet.sh', 'tasks-all-fixture.json'), 'not json');
  const d3 = doc(runScript(['--seat', SEAT, '--json'], s3.baseEnv));
  assert.strictEqual(byId(d3, T_R2).rule, 'R5');
});

test('(3) R3: merged-and-live is R3; apply hands in on all_met, downgrades to R5 otherwise; non-ancestor is R5', () => {
  const { baseEnv, repo, fleet } = setup();
  // dry: R3 listed, nothing written.
  const dry = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD', '--json'], baseEnv);
  assert.strictEqual(dry.status, 0, dry.stderr);
  const dd = doc(dry);
  assert.strictEqual(byId(dd, T_R3).rule, 'R3');
  assert.ok(!fs.existsSync(fleet.log));

  // apply, readback all_met: `task close` is called and audited. Fake the rail by pointing
  // READBACK via a stub bash script? The script hardcodes scripts/dispatch-readback.sh; the
  // test therefore relies on the real rail being absent-or-failing: it exits 2 (precondition),
  // which is "跑不出來" -> R5. To exercise the all_met path we stub bash on PATH.
  const stubDir = path.join(repo.work, '..', 'stub-bin');
  fs.mkdirSync(stubDir);
  const stub = path.join(stubDir, 'bash');
  fs.writeFileSync(stub, `#!/bin/bash
# Stub rail: prints an all_met verdict for --task, a not-all_met one when STUB_NOT_MET=1.
if [ "\${STUB_NOT_MET:-0}" = "1" ]; then
  echo '{"schema":"readback-verdict/1","task":"x","status":"verdict","engine":"e","turns":1,"criteria":[{"n":1,"text":"t","reading":"r","matches":false,"missing_step":null,"recommend":{"action":"send_back","waiting_on":null}}],"commands_run":[],"rejected_requests":[],"error":null}'
  exit 0
fi
echo '{"schema":"readback-verdict/1","task":"x","status":"verdict","engine":"e","turns":1,"criteria":[{"n":1,"text":"t","reading":"r","matches":true,"missing_step":null,"recommend":{"action":"deliverable","waiting_on":null}}],"commands_run":[],"rejected_requests":[],"error":null}'
exit 0
`, { mode: 0o755 });
  const envMet = { ...baseEnv, PATH: `${stubDir}:${baseEnv.PATH}` };
  const ap = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD', '--apply', '--json'], envMet);
  assert.strictEqual(ap.status, 0, ap.stdout + ap.stderr);
  const da = doc(ap);
  assert.strictEqual(byId(da, T_R3).rule, 'R3');
  assert.strictEqual(byId(da, T_R3).applied, true);
  const log = fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(log.some((l) => l.includes(`task close ${T_R3}`)), `expected a close call: ${log.join('|')}`);

  // apply, readback not all_met: residual R5, no state call for it.
  const s2 = setup();
  const envNot = { ...s2.baseEnv, PATH: `${stubDir}:${s2.baseEnv.PATH}`, STUB_NOT_MET: '1' };
  const dn = doc(runScript(['--seat', SEAT, '--repo', s2.repo.work, '--live-ref', 'HEAD', '--apply', '--json'], envNot));
  assert.strictEqual(byId(dn, T_R3).rule, 'R5');

  // merge commit not an ancestor of --live-ref HEAD~2 (HEAD~1 is the merge commit itself, an
  // ancestor of itself): R5.
  const s3 = setup();
  const d3 = doc(runScript(['--seat', SEAT, '--repo', s3.repo.work, '--live-ref', 'HEAD~2', '--json'], s3.baseEnv));
  assert.strictEqual(byId(d3, T_R3).rule, 'R5');
});

test('(4) R4: near-duplicate titles are merge candidates and never acted on', () => {
  const { baseEnv, fleet } = setup();
  const r = runScript(['--seat', SEAT, '--json'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  const d = doc(r);
  const a = byId(d, T_R4_A);
  const b = byId(d, T_R4_B);
  assert.strictEqual(a.rule, 'R4');
  assert.strictEqual(b.rule, 'R4');
  assert.ok(a.detail.includes(T_R4_B) && b.detail.includes(T_R4_A), `expected both ids named: ${a.detail} / ${b.detail}`);
  // --apply must not touch R4 tickets: the only state calls are R1/R2/R3 ones.
  const ap = runScript(['--seat', SEAT, '--apply', '--json'], baseEnv);
  const da = doc(ap);
  assert.strictEqual(byId(da, T_R4_A).applied, undefined);
  assert.strictEqual(byId(da, T_R4_B).applied, undefined);
  const log = fs.existsSync(fleet.log) ? fs.readFileSync(fleet.log, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.ok(!log.some((l) => l.includes(T_R4_A) || l.includes(T_R4_B)), `R4 acted on: ${log.join('|')}`);
});

test('(5) balance: TOTAL = R1+R2+R3+R4+R5 on text and --json output', () => {
  const { baseEnv, repo } = setup();
  const t = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD'], baseEnv);
  assert.strictEqual(t.status, 0, t.stderr);
  const m = t.stdout.trim().split('\n').pop().match(/^TOTAL=(\d+) R1=(\d+) R2=(\d+) R3=(\d+) R4=(\d+) R5=(\d+)$/);
  assert.ok(m, `last line is not the balance line: ${t.stdout.trim().split('\n').pop()}`);
  const [, total, r1, r2, r3, r4, r5] = m.map(Number);
  assert.strictEqual(r1 + r2 + r3 + r4 + r5, total);
  const d = doc(runScript(['--seat', SEAT, '--json'], baseEnv));
  assert.strictEqual(d.summary.total, d.summary.R1 + d.summary.R2 + d.summary.R3 + d.summary.R4 + d.summary.R5);
  assert.strictEqual(d.balance_ok, true);
});

test('(6) apply: every action appends one audit line {at,task,rule,before,after,ok}', () => {
  const { baseEnv, dir } = setup({ liveRun: T_R2_LIVE });
  const audit = path.join(dir, 'xdg', 'autopilot', 'ticket-reconcile.audit.jsonl');
  const r = runScript(['--seat', SEAT, '--apply'], baseEnv);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(audit), 'audit file not written under $XDG_RUNTIME_DIR/autopilot');
  const lines = fs.readFileSync(audit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.length >= 2, `expected >= 2 audit lines (R1+R2), got ${lines.length}`);
  for (const e of lines) {
    assert.ok(typeof e.at === 'string' && e.at.length > 0, 'audit entry missing at');
    assert.ok(/^[0-9A-HJKMNP-TV-Z]{26}$/.test(e.task), `audit entry bad task: ${e.task}`);
    assert.ok(e.rule === 'R1' || e.rule === 'R2' || e.rule === 'R3', `unexpected rule in audit: ${e.rule}`);
    assert.ok(typeof e.before === 'string');
    assert.ok(typeof e.after === 'string');
    assert.strictEqual(typeof e.ok, 'boolean');
  }
  const rules = lines.map((e) => e.rule).sort();
  // T_R1 (waiting, no named wait) and T_R2 (running, no live run) are the only two rows that
  // reach apply: T_R2_LIVE has a live run manifest (R5), T_R4_A/B are waiting-with-typed-wait
  // (R5), T_R3 is result_reported with no merge evidence passed (no --repo), T_DONE is terminal.
  assert.deepStrictEqual(rules, ['R1', 'R2']);
  // stdout carries one audit line per action.
  const auditLines = r.stdout.trim().split('\n').filter((l) => l.startsWith('audit '));
  assert.strictEqual(auditLines.length, lines.length);
});

test('(7) dry: no state-changing fleet verb is called (argv log stays empty)', () => {
  const { baseEnv, fleet, repo } = setup();
  const r = runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', 'HEAD'], baseEnv);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(fleet.log), `dry called a state verb: ${fs.existsSync(fleet.log) ? fs.readFileSync(fleet.log, 'utf8') : ''}`);
});

test('(8) negative control: an untyped bare seat address is NOT a typed wait (R1 fires); forcing the typed check true would misclassify it', () => {
  // The control the task asks for: R1's typed judgement. Here the fixture proves the check is
  // real — `person:...` (typed) stays R5 while an empty/bare wait is R1. If the typed check were
  // forced to always-true (every wait "named"), the T_R1 row would leave R1 and this assertion
  // would go red; if forced to always-false, T_R1_TYPED would join R1 and its assertion would
  // go red. Both directions are pinned by (1)+(8).
  const { baseEnv } = setup({
    tasks: [
      { task_id: T_R1, state: 'waiting', title: 'bare address wait, not typed' },
      { task_id: T_R1_TYPED, state: 'waiting', waiting_on: { raw: 'tw/courier/member' }, title: 'bare seat address (no scheme)' },
    ],
  });
  const d = doc(runScript(['--seat', SEAT, '--json'], baseEnv));
  assert.strictEqual(byId(d, T_R1).rule, 'R1');
  assert.strictEqual(byId(d, T_R1_TYPED).rule, 'R1'); // a bare address is not one of the typed forms
  // ...and the typed form itself must NOT be R1 (the always-true failure direction):
  const d2 = doc(runScript(['--seat', SEAT, '--json'], setup({
    tasks: [{ task_id: T_R1_TYPED, state: 'waiting', waiting_on: { raw: 'task:01M9QPJX0BMPDV05C4341NRA11@merged' }, title: 'typed task wait' }],
  }).baseEnv));
  assert.strictEqual(byId(d2, T_R1_TYPED).rule, 'R5');
});