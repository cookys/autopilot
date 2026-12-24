'use strict';
require('../hooks/tests/isolate-self.js');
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
//   (7b) R2 liveness legs beyond the manifest: the per-ticket flock (held by a lane.sh /
//       dispatch-hetero child) and a fresh dispatch-ticket result file without a terminal field
//       (ticket-run.sh --fleet-task still running) each keep a running ticket out of R2; with
//       neither signal the ticket is still R2 (negative control).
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
const { spawn, spawnSync } = require('child_process');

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

test('local child liveness and unavailable source', () => {
  const dir = tempDir();
  try {
    const fixtures = fixture(dir, [{ task_id: T_R2, state: 'running', title: 'local child' }]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    const childBin = path.join(dir, 'child-source');
    const payload = path.join(dir, 'children.json');
    fs.writeFileSync(childBin, '#!/bin/sh\ncat "$CHILD_FIXTURE"\n', { mode: 0o755 });
    const env = { ...testEnv(dir), FLEET_BIN: fleet.bin, TICKET_RECONCILE_CHILD_BIN: childBin,
      CHILD_FIXTURE: payload, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs') };
    const read = () => byId(doc(runScript(['--seat', SEAT, '--json'], env)), T_R2);
    fs.writeFileSync(payload, JSON.stringify({ seats: [{ children: [{ task_id: T_R2 }] }] }));
    assert.strictEqual(read().rule, 'R5');
    fs.writeFileSync(payload, JSON.stringify({ seats: [] }));
    assert.strictEqual(read().rule, 'R2');
    env.TICKET_RECONCILE_CHILD_BIN = path.join(dir, 'missing');
    const failed = read();
    assert.strictEqual(failed.rule, 'R2');
    assert.match(failed.detail, /child: unknowable/);
    env.TICKET_RECONCILE_CHILD_BIN = childBin;
    fs.writeFileSync(childBin, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    assert.match(read().detail, /child: unknowable/);
    fs.writeFileSync(childBin, '#!/bin/sh\necho invalid\n', { mode: 0o755 });
    assert.match(read().detail, /child: unknowable/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// astra child-positive-evidence-loss negative control: one seat without a children array
// used to drop the WHOLE response (null -> unknowable), losing a live child of another
// seat and sending the ticket to R2. The fix must (a) keep the valid seats' evidence and
// (b) still refuse to read a response where NO seat is valid as "no children".
test('child seats: one malformed seat keeps the others; all-malformed stays unknowable', () => {
  const dir = tempDir();
  try {
    const fixtures = fixture(dir, [{ task_id: T_R2, state: 'running', title: 'local child' }]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    const childBin = path.join(dir, 'child-source');
    const payload = path.join(dir, 'children.json');
    fs.writeFileSync(childBin, '#!/bin/sh\ncat "$CHILD_FIXTURE"\n', { mode: 0o755 });
    const env = { ...testEnv(dir), FLEET_BIN: fleet.bin, TICKET_RECONCILE_CHILD_BIN: childBin,
      CHILD_FIXTURE: payload, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs') };
    const read = () => byId(doc(runScript(['--seat', SEAT, '--json'], env)), T_R2);
    // (a) a malformed seat sits FIRST, the seat carrying the live child second: the old
    // all-or-nothing code returned null here; the fix must read the child and stay R5.
    // Negative control: revert liveChildren to the all-or-nothing shape (some invalid ->
    // null) and this case goes unknowable/R2 — red.
    fs.writeFileSync(payload, JSON.stringify({
      seats: [
        { seat: 'broken' },
        { seat: 'ok', children: [{ task_id: T_R2 }] },
      ],
    }));
    const mixed = read();
    assert.strictEqual(mixed.rule, 'R5',
      `a valid seat next to a malformed one must keep its evidence (R5), got ${JSON.stringify(mixed)}`);
    assert.ok(/有活的本機 child/.test(mixed.detail || ''),
      `the local-child leg must be named, got: ${mixed.detail}`);
    // (b) every seat malformed: unreadable, never "no children" — the R2 detail must say
    // unknowable. Negative control: drop the all-invalid null guard and this flips to a
    // bare R2 (child: none) — red.
    fs.writeFileSync(payload, JSON.stringify({ seats: [{ seat: 'broken' }, null] }));
    const allBad = read();
    assert.match(allBad.detail || '', /child: unknowable/,
      `an all-malformed seats response is unknowable, got: ${allBad.detail}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// astra child-partial-absence: the astra child-positive-evidence-loss fix kept the valid
// seats' evidence but still flat-mapped them into a bare array, so a ticket the valid
// seats do NOT mention was classified R2 (definitive "no children") on a response that
// one unreadable seat made partial — unknowable evidence turned into an absence. The fix
// must report 判不出 for the unmatched ticket whenever ANY seat is unreadable, while the
// matched ticket keeps its positive R5. Negative control (case a): drop the partial flag
// (return valid.flatMap unconditionally) and the unmatched ticket flips to R2 — red.
test('child seats mixed-empty: unmatched ticket is unknowable, not R2', () => {
  const dir = tempDir();
  try {
    const fixtures = fixture(dir, [
      { task_id: T_R2, state: 'running', title: 'matched by a valid seat' },
      { task_id: T_R2_LIVE, state: 'running', title: 'matched by no seat' },
    ]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    const childBin = path.join(dir, 'child-source');
    const payload = path.join(dir, 'children.json');
    fs.writeFileSync(childBin, '#!/bin/sh\ncat "$CHILD_FIXTURE"\n', { mode: 0o755 });
    const env = { ...testEnv(dir), FLEET_BIN: fleet.bin, TICKET_RECONCILE_CHILD_BIN: childBin,
      CHILD_FIXTURE: payload, AUTOPILOT_DISPATCH_RUNS_DIR: path.join(dir, 'runs') };
    const read = (id) => byId(doc(runScript(['--seat', SEAT, '--json'], env)), id);
    // (a) a malformed seat FIRST, a valid seat carrying only T_R2 second: T_R2 keeps its
    // positive evidence (R5, 有活的本機 child); T_R2_LIVE is unmatched under a PARTIAL read
    // and must be 判不出, never a bare R2.
    fs.writeFileSync(payload, JSON.stringify({
      seats: [
        { seat: 'broken' },
        { seat: 'ok', children: [{ task_id: T_R2 }] },
      ],
    }));
    const matched = read(T_R2);
    assert.strictEqual(matched.rule, 'R5',
      `the matched ticket keeps its positive evidence (R5), got ${JSON.stringify(matched)}`);
    assert.ok(/有活的本機 child/.test(matched.detail || ''),
      `the local-child leg must be named, got: ${matched.detail}`);
    const unmatched = read(T_R2_LIVE);
    assert.strictEqual(unmatched.rule, 'R5',
      `an unmatched ticket under a partial read is unknowable (R5), got ${JSON.stringify(unmatched)}`);
    assert.match(unmatched.detail || '', /判不了/,
      `the unknowable detail must be named, got: ${unmatched.detail}`);
    // (b) fully readable response, the ticket mentioned by no seat: R2 is still correct —
    // the partial guard must not swallow the definitive absence.
    fs.writeFileSync(payload, JSON.stringify({ seats: [{ seat: 'ok', children: [{ task_id: T_R2 }] }] }));
    const full = read(T_R2_LIVE);
    assert.strictEqual(full.rule, 'R2',
      `a fully readable response still decides R2 for the unmatched ticket, got ${JSON.stringify(full)}`);
    assert.match(full.detail || '', /child: none/, `the R2 detail names child: none, got: ${full.detail}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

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
if [ "$cmd" = "task" ] && { [ "$sub" = "requeue" ] || [ "$sub" = "close" ] || [ "$sub" = "comment" ] || [ "$sub" = "progress" ]; }; then
  printf '%s\\n' "$*" >> "${log}"
  if [ "\${FAKE_FLEET_FAIL_STATE:-0}" = "1" ] || [ "\${FAKE_FLEET_FAIL_VERB:-}" = "$sub" ]; then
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

// A crashed dispatch manifest: a pid that is dead by the time the script probes it (a spawned
// node child that has already been reaped — spawnSync waits, so the pid is gone), scope_unit
// null (no systemd scope: the probe returns 'n/a'). This is the r2-dead-pid-no-scope-unknowable
// case: pid dead + scope probe unavailable must read as dead (R2), never 'unknowable' (R5).
function deadRunManifest(dir, taskId) {
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(Number.isInteger(child.pid) && child.pid > 0, 'fixture could not obtain a pid');
  let alive = true;
  try {
    process.kill(child.pid, 0); // the reaped child must already be gone
  } catch (err) {
    alive = err && err.code === 'ESRCH' ? false : true;
  }
  assert.strictEqual(alive, false, `fixture pid ${child.pid} unexpectedly alive`);
  const id = `test-${Date.now()}-r2dead`;
  fs.writeFileSync(path.join(runsDir, `${id}.manifest.json`), JSON.stringify({
    schema: 1, run_id: id, role: 'implementer', runner: 'codex', model: 'm',
    started_at: new Date().toISOString(), ended_at: null, pid: child.pid,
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
  let runsDir = opts.liveRun ? liveManifest(dir, opts.liveRun) : path.join(dir, 'runs-empty');
  if (opts.deadRun) runsDir = deadRunManifest(dir, opts.deadRun);
  fs.mkdirSync(runsDir, { recursive: true });
  // A raw --all payload (bare JSON array, warning-decorated array, ...) replaces the default
  // object fixture when the test needs a shape sliceJson alone cannot parse.
  if (opts.allRaw != null) fs.writeFileSync(fx.allFixture, opts.allRaw);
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
  assert.strictEqual(byId(d, T_R1_TYPED).subcategory, 'wait_peer');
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
  assert.strictEqual(byId(d, T_R2_LIVE).subcategory, 'in_progress');

  // An open child ticket keeps its parent out of R2.
  const s2 = setup({ children: [{ task_id: '01M9QPJX0BMPDV05C4341NRAB1', state: 'running', parent_task_id: T_R2, title: '子單' }] });
  const d2 = doc(runScript(['--seat', SEAT, '--json'], s2.baseEnv));
  const row2 = byId(d2, T_R2);
  assert.strictEqual(row2.rule, 'R5');
  // The detail must say the child leg fired — a parse failure (判不出) also yields R5, so
  // asserting the rule alone would mask a broken child read.
  assert.ok(/有未結子單/.test(row2.detail || ''), `child leg must be named, not 判不出: ${row2.detail}`);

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
  // ancestor of itself): R5. The detail must name the non-ancestor branch, not the generic
  // residual: if findMerge missed the merge, the row would read 無規則命中 and this assertion
  // would go red.
  const s3 = setup();
  const d3 = doc(runScript(['--seat', SEAT, '--repo', s3.repo.work, '--live-ref', 'HEAD~2', '--json'], s3.baseEnv));
  const row3 = byId(d3, T_R3);
  assert.strictEqual(row3.rule, 'R5');
  assert.ok(/不是 HEAD~2 的祖先/.test(row3.detail || ''), `detail must name the non-ancestor live ref: ${row3.detail}`);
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

// A live flock hold on <lockDir>/autopilot-ticket-<id>.lock (the lane lock dispatch-hetero.sh
// takes via util-linux flock). The hold must outlive the spawn: `sleep 60` keeps the fd open
// across the reconcile run. Returns false when no util-linux flock is on the host.
function holdTicketLock(dir, taskId) {
  const lockDir = path.join(dir, 'ticket-locks');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `autopilot-ticket-${taskId}.lock`);
  const free = spawnSync('flock', ['-n', lockPath, '-c', 'true'], { stdio: 'ignore' });
  if (free.error) return false;
  // util-linux semantics: exit 0 on successful acquire of a FREE lock, exit 1 on conflict.
  assert.strictEqual(free.status, 0, 'flock -n -c true on a free lock file must exit 0 — is this util-linux flock?');
  // Detached + stdio ignored: spawnSync must NOT wait for the holder (it would outlive the
  // reconcile run); the lock fd stays open until `sleep 60` exits on its own.
  const held = spawn('flock', ['-n', lockPath, '-c', 'sleep 60'], { stdio: 'ignore', detached: true });
  held.unref();
  return true;
}

// A dispatch-ticket result file (ticket-run.sh's terminal-state document via --out) with NO
// terminal field: the run is in flight. `doc` overrides the written JSON (defaults to the
// property-less in-flight shape); maxAgeMs back-dates the mtime (0 = fresh).
function freshJobFile(runsDir, taskId, doc = { task: taskId, branch: 'feat/x', steps: [] }, maxAgeMs = 0) {
  fs.mkdirSync(runsDir, { recursive: true });
  const p = path.join(runsDir, `dispatch-ticket-${taskId}.json`);
  fs.writeFileSync(p, JSON.stringify(doc));
  if (maxAgeMs > 0) {
    const t = new Date(Date.now() - maxAgeMs);
    fs.utimesSync(p, t, t);
  }
  return p;
}

// A held lane lock (dispatch-hetero.sh): <lockDir>/autopilot-ticket-<id>.lock EXISTS, its pid
// line names THIS live test process, and an external OFD holds the flock on it. The reconcile
// probe must read HELD off a read-only inherited descriptor without creating anything. The
// holder is a detached `flock -n <path> -c 'sleep 30'` (util-linux opens the path itself and
// keeps the OFD locked until sleep exits). Returns false when no util-linux flock is on the host.
function holdTicketLockExternal(dir, lockDirName, taskId) {
  const lockDir = path.join(dir, lockDirName);
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `autopilot-ticket-${taskId}.lock`);
  const fd = fs.openSync(lockPath, 'w');
  try {
    fs.writeSync(fd, `${process.pid}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const holder = spawn('flock', ['-n', lockPath, '-c', 'sleep 30'], { stdio: 'ignore', detached: true });
    holder.unref();
    return true;
  } catch {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    return false;
  }
}

test('(7b) R2 liveness legs: held ticket lock and fresh terminal-less result file keep the ticket out of R2; neither signal is still R2', () => {
  // (a) the per-ticket flock held by a lane.sh / dispatch-hetero child: NOT R2.
  const s1 = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 鎖被持有' }] });
  if (!holdTicketLock(s1.dir, T_R2)) {
    console.warn('(7b) skipped: no util-linux flock on this host');
  } else {
    const env1 = { ...s1.baseEnv, AUTOPILOT_TICKET_LOCK_DIR: path.join(s1.dir, 'ticket-locks') };
    const d1 = doc(runScript(['--seat', SEAT, '--json'], env1));
    const row1 = byId(d1, T_R2);
    assert.strictEqual(row1.rule, 'R5', `held ticket lock must keep the ticket out of R2, got ${row1.rule}: ${row1.detail}`);
    assert.ok(/鎖/.test(row1.detail || ''), `detail must name the lock leg, got: ${row1.detail}`);
  }

  // (b) a fresh dispatch-ticket result file with no terminal field (ticket-run in flight): NOT R2.
  // setup() points AUTOPILOT_DISPATCH_RUNS_DIR at the runs dir it created (runs-empty when no
  // liveRun fixture is given) — the result file must land THERE, the dir the script reads.
  const s2 = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 結果檔在跑' }] });
  freshJobFile(s2.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2);
  const d2 = doc(runScript(['--seat', SEAT, '--json'], s2.baseEnv));
  const row2 = byId(d2, T_R2);
  assert.strictEqual(row2.rule, 'R5', `fresh terminal-less result file must keep the ticket out of R2, got ${row2.rule}: ${row2.detail}`);
  assert.ok(/dispatch-ticket/.test(row2.detail || ''), `detail must name the result-file leg, got: ${row2.detail}`);

  // (c) negative control: no lock, no result file -> still R2 (the fix must not swallow it).
  const d3 = doc(runScript(['--seat', SEAT, '--json'], setup().baseEnv));
  assert.strictEqual(byId(d3, T_R2).rule, 'R2', 'without lock/result signals the ticket must still be R2');

  // (d) the freshness window: a result file older than 2h does NOT vouch for liveness.
  const s4 = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 結果檔太舊' }] });
  freshJobFile(s4.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2, undefined, 3 * 60 * 60 * 1000);
  const d4 = doc(runScript(['--seat', SEAT, '--json'], s4.baseEnv));
  assert.strictEqual(byId(d4, T_R2).rule, 'R2', 'a result file older than 2h must not keep the ticket out of R2');

  // (e) terminal-presence: a fresh file whose doc DOES carry its own `terminal` property —
  // null, empty string, blank, a non-string (number/bool) — or is a JSON primitive/array, does
  // NOT vouch for liveness: the ticket is R2, not swallowed into R5. ticket-run.sh's write_state
  // always writes `terminal` (the first flush already carries "running"), so any doc WITH the
  // property is past the pre-flush window; a property-less object is the in-flight shape.
  const terminalCases = [
    ['terminal: null', { task: T_R2, terminal: null }],
    ['terminal: empty string', { task: T_R2, terminal: '' }],
    ['terminal: blank string', { task: T_R2, terminal: '   ' }],
    ['terminal: number', { task: T_R2, terminal: 42 }],
    ['terminal: bool', { task: T_R2, terminal: true }],
  ];
  for (const [label, doc2] of terminalCases) {
    const s = setup({ tasks: [{ task_id: T_R2, state: 'running', title: `R2 ${label}` }] });
    freshJobFile(s.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2, doc2);
    const d = doc(runScript(['--seat', SEAT, '--json'], s.baseEnv));
    const row = byId(d, T_R2);
    assert.strictEqual(row.rule, 'R2', `${label} must NOT keep the ticket out of R2, got ${row.rule}: ${row.detail}`);
  }
  // A JSON primitive / array doc is not a result document: it cannot vouch for liveness.
  const sPrim = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 陣列結果檔' }] });
  freshJobFile(sPrim.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2, [{ task: T_R2 }]);
  const dPrim = doc(runScript(['--seat', SEAT, '--json'], sPrim.baseEnv));
  assert.strictEqual(byId(dPrim, T_R2).rule, 'R2', 'an array result doc must NOT keep the ticket out of R2');
  // A null doc (JSON `null`) likewise.
  const sNull = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 null 結果檔' }] });
  freshJobFile(sNull.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2, null);
  const dNull = doc(runScript(['--seat', SEAT, '--json'], sNull.baseEnv));
  assert.strictEqual(byId(dNull, T_R2).rule, 'R2', 'a null result doc must NOT keep the ticket out of R2');
  // Positive control: the property-less object (ticket-run's pre-first-flush window) still vouches.
  const sRun = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 無 terminal 屬性的結果檔' }] });
  freshJobFile(sRun.baseEnv.AUTOPILOT_DISPATCH_RUNS_DIR, T_R2, { task: T_R2, steps: [] });
  const dRun = doc(runScript(['--seat', SEAT, '--json'], sRun.baseEnv));
  assert.strictEqual(byId(dRun, T_R2).rule, 'R5', 'a property-less result doc must still keep the ticket out of R2');
});

// (13) r2-lock-probe-creates-file: the pathname form `flock -n <path> -c true` CREATES the lock
// file when it is absent, so a dry reconcile left a persistent `autopilot-ticket-<id>.lock` for
// every running ticket it probed in an otherwise empty lock dir. The probe must open an EXISTING
// file without creation (ENOENT -> not held), take the verdict off the inherited descriptor, and
// close it in a finally block.
test('(13) R2 lock probe: an initially empty lock dir stays empty after a dry reconcile; an externally held lock is still read HELD', () => {
  // (a) empty lock dir: the dry run must not create the probe file (dry leaves no residue).
  const s1 = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 空鎖目錄' }] });
  const lockDir = path.join(s1.dir, 'ticket-locks-empty');
  fs.mkdirSync(lockDir, { recursive: true });
  const env1 = { ...s1.baseEnv, AUTOPILOT_TICKET_LOCK_DIR: lockDir };
  const d1 = doc(runScript(['--seat', SEAT, '--json'], env1));
  const row1 = byId(d1, T_R2);
  assert.strictEqual(row1.rule, 'R2', `an absent lock file is not held, got ${row1.rule}: ${row1.detail}`);
  assert.deepStrictEqual(fs.readdirSync(lockDir), [],
    `dry reconcile must leave the lock dir empty, found: ${fs.readdirSync(lockDir).join(', ')}`);

  // (b) positive control: a lock file that exists and is EXTERNALLY held (pid line + live OFD
  // flock) reads HELD — the no-creation probe must not lose the held verdict.
  const s2 = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 鎖被外部持有' }] });
  const lockDir2 = path.join(s2.dir, 'ticket-locks-held');
  if (!holdTicketLockExternal(s2.dir, 'ticket-locks-held', T_R2)) {
    console.warn('(13b) skipped: no util-linux flock on this host');
  } else {
    const env2 = { ...s2.baseEnv, AUTOPILOT_TICKET_LOCK_DIR: lockDir2 };
    const d2 = doc(runScript(['--seat', SEAT, '--json'], env2));
    const row2 = byId(d2, T_R2);
    assert.strictEqual(row2.rule, 'R5', `an externally held lock must read HELD, got ${row2.rule}: ${row2.detail}`);
    assert.ok(/鎖/.test(row2.detail || ''), `detail must name the lock leg, got: ${row2.detail}`);
    assert.deepStrictEqual(fs.readdirSync(lockDir2), [`autopilot-ticket-${T_R2}.lock`],
      `the probe must not create extra files, found: ${fs.readdirSync(lockDir2).join(', ')}`);
  }
});

// (14) r2-lock-open-blocks: an EXISTING FIFO at the lock path with NO writer — openSync(O_RDONLY)
// on a writerless FIFO blocks in the kernel forever, before the 5 s flock timeout could apply and
// hanging reconciliation. The probe must open with O_NONBLOCK (the open returns immediately) and
// reject non-regular descriptors via fstatSync (not held -> R2). runScript's spawnSync timeout is
// the anti-hang backstop: before the fix the child never finishes and status is null.
test('(14) R2: a writerless FIFO at the lock path is not held and reconcile finishes inside 5 s', () => {
  const s = setup({ tasks: [{ task_id: T_R2, state: 'running', title: 'R2 FIFO 鎖' }] });
  const lockDir = path.join(s.dir, 'ticket-locks-fifo');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockPath = path.join(lockDir, `autopilot-ticket-${T_R2}.lock`);
  const mk = spawnSync('mkfifo', [lockPath], { encoding: 'utf8' });
  assert.strictEqual(mk.error, undefined, `mkfifo unavailable: ${mk.error || ''}`);
  assert.strictEqual(mk.status, 0, `mkfifo failed: ${mk.stderr}`);
  const t0 = Date.now();
  const r = runScript(['--seat', SEAT, '--json'], { ...s.baseEnv, AUTOPILOT_TICKET_LOCK_DIR: lockDir });
  const elapsed = Date.now() - t0;
  assert.notStrictEqual(r.status, null,
    `reconcile hung on the writerless FIFO (spawnSync timeout hit) — elapsed ${elapsed} ms`);
  assert.ok(elapsed < 5000, `reconcile must finish inside 5 s, took ${elapsed} ms`);
  const d = doc(r);
  const row = byId(d, T_R2);
  assert.strictEqual(row.rule, 'R2', `a writerless FIFO is not held, got ${row.rule}: ${row.detail}`);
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


// ---- Q3 fix-round regressions (01M9QPJX0BMPDV05C4341NRERF) -------------------------------
// Each of (9)-(12) pins one MUST-FIX: reverting that fix turns the test red.

const T_R2_DEAD = '01M9QPJX0BMPDV05C4341NRA19';
const T_R3_SIDE = '01M9QPJX0BMPDV05C4341NRA20';

// (9) r2-dead-pid-no-scope-unknowable: a crashed dispatch manifest — pid dead, scope_unit null
// so the scope probe answers 'n/a' — is a DEAD run, so a running ticket whose only manifest is
// that one is R2. Before the fix runVerdict required scope === 'inactive' and fell through to
// 'unknowable' (R5 判不了), misclassifying crashed dispatches.
test('(9) R2: a dead-pid manifest with no systemd scope (probe n/a) reads dead, so the ticket is R2', () => {
  const { baseEnv } = setup({
    deadRun: T_R2_DEAD,
    tasks: [{ task_id: T_R2_DEAD, state: 'running', title: 'R2 崩掉的行程' }],
  });
  const d = doc(runScript(['--seat', SEAT, '--json'], baseEnv));
  const row = byId(d, T_R2_DEAD);
  assert.strictEqual(row.rule, 'R2', `dead-pid/no-scope manifest must read dead (R2), got ${row.rule}: ${row.detail}`);
  assert.ok(!/判不了/.test(row.detail || ''), `detail must not claim 判不了: ${row.detail}`);
});

// (10) r2-child-tickets-array-slice: `fleet tasks --all --json` may return a BARE JSON array
// (with or without warning noise). fleetRead.sliceJson only slices '{...}', so before the fix
// every such payload read as "判不出" (kids === null -> R5) and the Array.isArray(doc) branch
// was unreachable: R2 was blocked for every orphaned running ticket. A decorated single-element
// array is the trap: sliceJson "succeeds" by unwrapping the one element (no .tasks), so the rule
// stays R5 while the detail says 判不出 — only a detail assertion turns that red.
test('(10) R2: a bare JSON array from fleet tasks --all is parsed (empty, with children, decorated)', () => {
  // Empty bare array: no children, so the running ticket reaches R2.
  const s1 = setup({ allRaw: '[]' });
  const d1 = doc(runScript(['--seat', SEAT, '--json'], s1.baseEnv));
  const row1 = byId(d1, T_R2);
  assert.strictEqual(row1.rule, 'R2',
    `bare [] must parse as no children (R2), got: ${JSON.stringify(row1)}`);

  // Warning-decorated EMPTY array: the noise must not defeat the parse — R2, not 判不出 R5.
  const s1b = setup({ allRaw: 'warning: noise\n[]\n' });
  const d1b = doc(runScript(['--seat', SEAT, '--json'], s1b.baseEnv));
  const row1b = byId(d1b, T_R2);
  assert.strictEqual(row1b.rule, 'R2',
    `decorated [] must parse as no children (R2), got: ${JSON.stringify(row1b)}`);

  // Bare array WITH an open child of T_R2: the child leg must fire (R5 有未結子單), proving the
  // array was parsed rather than misread as unreadable.
  const child = { task_id: '01M9QPJX0BMPDV05C4341NRAB2', state: 'running', parent_task_id: T_R2, title: '子單' };
  const s2 = setup({ allRaw: JSON.stringify([child]) });
  const d2 = doc(runScript(['--seat', SEAT, '--json'], s2.baseEnv));
  const row2 = byId(d2, T_R2);
  assert.strictEqual(row2.rule, 'R5',
    `bare array child must keep the parent out of R2, got: ${JSON.stringify(row2)}`);
  assert.ok(/有未結子單/.test(row2.detail || ''), `bare-array child leg must be named, not 判不出: ${row2.detail}`);

  // Warning-decorated bare array: the noise must not defeat the parse.
  const s3 = setup({ allRaw: `warning: noise\n${JSON.stringify([child])}\n` });
  const d3 = doc(runScript(['--seat', SEAT, '--json'], s3.baseEnv));
  const row3 = byId(d3, T_R2);
  assert.strictEqual(row3.rule, 'R5',
    `decorated bare array child must be parsed, got: ${JSON.stringify(row3)}`);
  assert.ok(/有未結子單/.test(row3.detail || ''), `decorated-array child leg must be named, not 判不出: ${row3.detail}`);

  // Warning-decorated MULTI-element bare array: sliceJson would slice `{`..`}` only, which never
  // matches an array payload — the row must still classify on the parsed children.
  const other = { task_id: '01M9QPJX0BMPDV05C4341NRAB3', state: 'done', parent_task_id: '01M9QPJX0BMPDV05C4341NRA99' };
  const s4 = setup({ allRaw: `warning: noise\n${JSON.stringify([child, other])}\n` });
  const d4 = doc(runScript(['--seat', SEAT, '--json'], s4.baseEnv));
  const row4 = byId(d4, T_R2);
  assert.strictEqual(row4.rule, 'R5',
    `decorated multi-element array child must be parsed, got: ${JSON.stringify(row4)}`);
  assert.ok(/有未結子單/.test(row4.detail || ''), `multi-element child leg must be named, not 判不出: ${row4.detail}`);
});

// (11) r3-find-merge-head-only: findMerge ran `git log --merges` with no ref, walking local HEAD
// only. A merge commit reachable from --live-ref (origin/develop ahead of or diverged from the
// checked-out branch) but not from HEAD was missed, so the merged-and-live ticket fell through
// to R4/R5 instead of R3.
// (11b) r3-find-merge-skips-non-ancestor: with a --live-ref that RESOLVES, findMerge queried only
// `git log <liveRef> --merges` and never fell back to --all, so a merge on another branch that is
// not yet an ancestor of --live-ref returned null — the !isAncestor residual branch was dead code
// for valid refs, its detail was dropped, and a merged-but-not-live ticket with a near-duplicate
// title fell through to R4.
test('(11) R3: a merge reachable only from --live-ref (not from HEAD) is found and classified R3', () => {
  const s = setup({ tasks: [
    { task_id: T_R3_SIDE, state: 'result_reported', title: 'R3 只在 live ref 上的合併' },
  ] });
  const { repo, env, baseEnv } = s;
  const w = repo.work;
  // A feature branch carrying T_R3_SIDE, merged into a side branch OFF develop (so develop has
  // moved and the merge is a real --no-ff merge), then HEAD parked on develop. The merge is
  // reachable from live-side but NOT from HEAD's walk.
  git(['checkout', '-q', '-b', 'feat/r3side'], w, env);
  fs.writeFileSync(path.join(w, 'r3side.txt'), 'side\n');
  git(['add', 'r3side.txt'], w, env);
  git(['commit', '-qm', `side feature\n\nFleet-Task: ${T_R3_SIDE}\n`], w, env);
  git(['checkout', '-q', 'develop'], w, env);
  fs.writeFileSync(path.join(w, 'dev-move.txt'), 'dev\n');
  git(['add', 'dev-move.txt'], w, env);
  git(['commit', '-qm', 'develop moves on'], w, env);
  git(['checkout', '-q', '-b', 'live-side'], w, env);
  git(['merge', '--no-ff', '-m', `Merge feat/r3side\n\nFleet-Task: ${T_R3_SIDE}\n`, 'feat/r3side'], w, env);
  git(['checkout', '-q', 'develop'], w, env); // HEAD: develop, no r3side merge

  // HEAD-only walk would miss it -> before the fix: R5 (無規則命中). With the fix, --live-ref
  // live-side is searched first, the merge is found, and it is an ancestor of live-side -> R3.
  const d = doc(runScript(['--seat', SEAT, '--repo', w, '--live-ref', 'live-side', '--json'], baseEnv));
  const row = byId(d, T_R3_SIDE);
  assert.strictEqual(row.rule, 'R3', `merge reachable only from --live-ref must be R3, got ${row.rule}: ${row.detail}`);
  assert.ok((row.detail || '').includes('live-side'), `detail should name the live ref: ${row.detail}`);

  // The --all fallback leg: with no --live-ref, a merged-but-not-HEAD commit must still be
  // found (-> R5 已合併但未給 --live-ref), never missed as "無規則命中".
  const dAll = doc(runScript(['--seat', SEAT, '--repo', w, '--json'], baseEnv));
  const rowAll = byId(dAll, T_R3_SIDE);
  assert.strictEqual(rowAll.rule, 'R5', `--all fallback must still find the merge, got ${rowAll.rule}: ${rowAll.detail}`);
  assert.ok((rowAll.detail || '').includes('已合併'), `detail should say merged, got: ${rowAll.detail}`);
});

// (11b) r3-find-merge-skips-non-ancestor: a ticket merged on a branch that is NOT an ancestor of
// a valid --live-ref, with a near-duplicate title of another open ticket. Before the fix, the
// live-ref-only walk missed the merge, findMerge returned null, and R4 swallowed the row; the
// 已合併但合并提交不是 <liveRef> 的祖先 detail was unreachable. After the fix the --all fallback
// finds the merge and the residual branch names it.
test('(11b) R3: a merged ticket not yet an ancestor of a valid --live-ref stays R5 (non-ancestor detail), never R4', () => {
  const T_DUP_A = '01M9QPJX0BMPDV05C4341NRA21';
  const T_DUP_B = '01M9QPJX0BMPDV05C4341NRA22';
  const s = setup({ tasks: [
    { task_id: T_DUP_A, state: 'result_reported', title: 'refactor parser error handling path' },
    { task_id: T_DUP_B, state: 'result_reported', title: 'refactor parser error handling' }, // Jaccard >= 0.6 with A
  ] });
  const { repo, env, baseEnv } = s;
  const w = repo.work;
  // Merge T_DUP_A on develop, but park a valid live-ref on the commit BEFORE the merge: the
  // merge exists (findable via --all) yet is not an ancestor of --live-ref.
  git(['checkout', '-q', '-b', 'feat/dup'], w, env);
  fs.writeFileSync(path.join(w, 'dup.txt'), 'dup\n');
  git(['add', 'dup.txt'], w, env);
  git(['commit', '-qm', `dup feature\n\nFleet-Task: ${T_DUP_A}\n`], w, env);
  git(['checkout', '-q', '-b', 'live-old', 'HEAD~1'], w, env); // valid ref, predates the merge
  git(['checkout', '-q', 'develop'], w, env);
  git(['merge', '--no-ff', '-m', `Merge feat/dup\n\nFleet-Task: ${T_DUP_A}\n`, 'feat/dup'], w, env);

  const d = doc(runScript(['--seat', SEAT, '--repo', w, '--live-ref', 'live-old', '--json'], baseEnv));
  const row = byId(d, T_DUP_A);
  assert.strictEqual(row.rule, 'R5',
    `merged-but-not-ancestor must stay R5 residual, not fall through to R4: ${JSON.stringify(row)}`);
  assert.ok(/已合併/.test(row.detail || '') && /不是 live-old 的祖先/.test(row.detail || ''),
    `detail must name the non-ancestor live ref: ${row.detail}`);
});

// (12) r3-readback-not-met-undefined: a readback rail that exits 0 with a not_all_met verdict is
// a RULING (criteria unmet), not an execution failure. Before the fix runReadback returned
// { ok: false } with no error property, so applyPass printed "讀回跑不出來（undefined）".
test('(12) R3 apply: a not_all_met readback (exit 0) is residual with a not_all_met detail, not "跑不出來（undefined）"', () => {
  const s = setup();
  const stubDir = path.join(s.dir, 'stub-bin12');
  fs.mkdirSync(stubDir, { recursive: true });
  const stub = path.join(stubDir, 'bash');
  fs.writeFileSync(stub, `#!/bin/bash
echo '{"schema":"readback-verdict/1","task":"x","status":"verdict","engine":"e","turns":1,"criteria":[{"n":1,"text":"t","reading":"r","matches":false,"missing_step":null,"recommend":{"action":"send_back","waiting_on":null}}],"commands_run":[],"rejected_requests":[],"error":null}'
exit 0
`, { mode: 0o755 });
  const env = { ...s.baseEnv, PATH: `${stubDir}:${s.baseEnv.PATH}` };
  const d = doc(runScript(['--seat', SEAT, '--repo', s.repo.work, '--live-ref', 'HEAD', '--apply', '--json'], env));
  const row = byId(d, T_R3);
  assert.strictEqual(row.rule, 'R5', `not_all_met must downgrade to residual R5, got ${row.rule}`);
  assert.ok((row.detail || '').includes('not_all_met'), `detail must name not_all_met, got: ${row.detail}`);
  assert.ok(!/undefined/.test(row.detail || ''), `detail must not contain undefined: ${row.detail}`);
  assert.ok(!/跑不出來/.test(row.detail || ''), `detail must not claim the rail could not run: ${row.detail}`);
});

test('R5 dispositions classify four distinct cases and audit both actions', () => {
  const dir = tempDir();
  try {
    const rows = [
      { task_id: 'peer', state: 'waiting', waiting_on: 'person:tw/courier/peer', title: 'peer' },
      { task_id: 'release', state: 'waiting', waiting_on: 'release:widget@abc', title: 'release' },
      { task_id: 'missing', state: 'result_reported', done_when_items: [{ text: 'proof', evidence: null }], title: 'missing' },
      { task_id: 'backlog', state: 'task_accepted', title: 'backlog' },
      { task_id: 'other', state: 'result_reported', title: 'other' },
    ];
    const fixtures = fixture(dir, rows);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    const env = { ...testEnv(dir), FLEET_BIN: fleet.bin };
    const result = doc(runScript(['--seat', SEAT, '--json'], env));
    assert.deepStrictEqual(result.summary.R5_sub, { wait_peer: 1, wait_release: 1, no_evidence: 1, backlog: 1, in_progress: 0, other: 1 });
    assert.deepStrictEqual(result.rows.map(r => r.subcategory), ['wait_peer', 'wait_release', 'no_evidence', 'backlog', 'other']);
    const output = runScript(['--seat', SEAT], env).stdout;
    assert.match(output, /backlog_ids=\["backlog"\]/);
    assert.match(output, /other_ratio=20\.00%/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('R5 apply records missing evidence and release wait actions', () => {
  const dir = tempDir();
  try {
    const env = testEnv(dir);
    env.XDG_RUNTIME_DIR = path.join(dir, 'xdg');
    const repo = fakeRepo(dir, env);
    const fixtures = fixture(dir, [
      { task_id: T_R3, state: 'task_accepted', title: 'merged' },
      { task_id: 'missing', state: 'result_reported', title: 'proof', done_when_items: [{ text: 'criterion alpha', evidence: null }] },
    ]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    env.FLEET_BIN = fleet.bin;
    const result = doc(runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', `${repo.mergeSha}^1`, '--apply', '--json'], env));
    assert.strictEqual(byId(result, T_R3).subcategory, 'wait_release');
    assert.strictEqual(byId(result, 'missing').subcategory, 'no_evidence');
    const calls = fs.readFileSync(fleet.log, 'utf8');
    assert.match(calls, /task progress .*waiting --waiting-on release:widget@/);
    assert.match(calls, /task comment missing .*criterion alpha/);
    assert.match(calls, /task requeue missing/);
    const audit = fs.readFileSync(result.audit_file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepStrictEqual(audit.map(x => x.action), ['progress', 'comment', 'requeue']);
    assert.ok(audit.every(x => x.ok));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R5 requires a nonblank evidence reference', () => {
  const dir = tempDir();
  try {
    const items = [
      { text: 'blank ref', evidence: null, ref: ' ' },
      { text: 'empty object', evidence: {} },
      { text: 'blank evidence', evidence: '  ' },
      { text: 'valid evidence', evidence: 'abc' },
      { text: 'valid ref', ref: 'def' },
    ];
    const fixtures = fixture(dir, [{ task_id: 'missing', state: 'result_reported', title: 'proof', done_when_items: items }]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    const env = { ...testEnv(dir), FLEET_BIN: fleet.bin, XDG_RUNTIME_DIR: path.join(dir, 'xdg') };
    const result = doc(runScript(['--seat', SEAT, '--apply', '--json'], env));
    const row = byId(result, 'missing');
    assert.strictEqual(row.subcategory, 'no_evidence');
    assert.deepStrictEqual(row.missing, ['blank ref', 'empty object', 'blank evidence']);
    assert.match(fs.readFileSync(fleet.log, 'utf8'), /task requeue missing/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('failed progress and requeue audits do not claim the requested state', () => {
  const dir = tempDir();
  try {
    const env = testEnv(dir);
    env.XDG_RUNTIME_DIR = path.join(dir, 'xdg');
    const repo = fakeRepo(dir, env);
    const fixtures = fixture(dir, [
      { task_id: T_R3, state: 'task_accepted', title: 'merged' },
      { task_id: 'missing', state: 'result_reported', title: 'proof', done_when_items: [{ text: 'proof', evidence: null }] },
      { task_id: 'waiting', state: 'waiting', title: 'untyped wait' },
    ]);
    const fleet = fakeFleet(dir, fixtures.fixture, fixtures.allFixture);
    env.FLEET_BIN = fleet.bin;
    for (const verb of ['progress', 'requeue']) {
      env.FAKE_FLEET_FAIL_VERB = verb;
      const result = doc(runScript(['--seat', SEAT, '--repo', repo.work, '--live-ref', `${repo.mergeSha}^1`, '--apply', '--json'], env));
      const audit = fs.readFileSync(result.audit_file, 'utf8').trim().split('\n').map(JSON.parse);
      const failed = audit.filter(x => !x.ok);
      assert.ok(failed.some(x => verb === 'progress' ? x.action === 'progress' : x.action === 'requeue'));
      for (const entry of failed) assert.strictEqual(entry.after, 'unknown');
      fs.unlinkSync(result.audit_file);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
