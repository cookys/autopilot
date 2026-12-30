'use strict';
require('./lib/test-git-env'); // fixture repos must not run the account's global git config

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const PLAN_TO_TASKS = path.join(__dirname, 'plan-to-tasks.js');

function planFile(rows) {
  return [
    '# Deliverables-Only Plan',
    '',
    '<!-- phases:v1 -->',
    '| id | size | depends_on | acceptance_cmd | needs_look | title |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '<!-- /phases -->',
    '',
  ].join('\n');
}

function setupFixture(planContent) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-to-tasks-test-'));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'docs', 'plans'), { recursive: true });
  const planRel = 'docs/plans/2026-12-12-deliverables.md';
  const planAbs = path.join(repoDir, planRel);
  fs.writeFileSync(planAbs, planContent, 'utf8');

  spawnSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  spawnSync('git', ['add', planRel], { cwd: repoDir, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).stdout.trim();
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(planAbs)).digest('hex');
  const receiptPath = path.join(tmpDir, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify({ commit, path: planRel, sha256, verdict: 'READY' }), 'utf8');

  const fleetLog = path.join(tmpDir, 'fleet-calls.log');
  const tasksFile = path.join(tmpDir, 'tasks.json');
  fs.writeFileSync(tasksFile, '[]', 'utf8');
  const fakeFleet = path.join(tmpDir, 'fake-fleet.sh');
  fs.writeFileSync(
    fakeFleet,
    `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${fleetLog}"
if [[ "\${1:-}" == "lock" ]]; then
  exit 0
fi
if [[ "\${1:-}" == "tasks" ]]; then
  cat "${tasksFile}"
  exit 0
fi
if [[ "\${1:-}" == "dispatch" ]]; then
  shift 2
  body="\${*: -1}"
  id="T-\$(( \$(node -e "console.log(JSON.parse(require('fs').readFileSync('${tasksFile}','utf8')).length)") + 1 ))"
  node -e "
    const fs = require('fs');
    const state = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    state.push({ task_id: process.argv[2], title: process.argv[3].split('\\n')[0], body: process.argv[3] });
    fs.writeFileSync(process.argv[1], JSON.stringify(state));
  " "${tasksFile}" "$id" "$body"
  echo "$id"
  exit 0
fi
if [[ "\${1:-}" == "task" ]]; then
  # run-record path (PM ruling 01MB00HT0CS4ETQY28QCA86QNG): task progress writes succeed; the call is logged above.
  exit 0
fi
echo "unexpected fleet call: $*" >&2
exit 1
`,
    { mode: 0o755 }
  );

  return { tmpDir, repoDir, planRel, receiptPath, fleetLog, tasksFile, fakeFleet };
}

function runPlanToTasks(fx, extraEnv, extraArgs) {
  return spawnSync(process.execPath, [PLAN_TO_TASKS, '--receipt', fx.receiptPath, '--repo', fx.repoDir, ...(extraArgs || [])], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PLAN_TO_TASKS_FLEET_BIN: fx.fakeFleet,
      PLAN_TO_TASKS_ASSIGNEE: 'test/courier/member',
      ...(extraEnv || {}),
    },
  });
}

function tasks(fx) {
  return JSON.parse(fs.readFileSync(fx.tasksFile, 'utf8'));
}

describe('plan-to-tasks deliverables-only', () => {
  let fx;

  afterEach(() => {
    if (fx) fs.rmSync(fx.tmpDir, { recursive: true, force: true });
    fx = undefined;
  });

  it('(a) folds an acceptance-less phase into its dependent host: one task, Includes line, host queues after the folded deps', () => {
    fx = setupFixture(planFile([
      '| P1 | S | - | - | no | Prep work |',
      '| P2 | S | P1 | node -e "process.exit(0)" | no | Real deliverable |',
    ]));

    const res = runPlanToTasks(fx);
    assert.equal(res.status, 0, res.stderr);

    const list = tasks(fx);
    assert.equal(list.length, 1, 'only the host phase gets a task');

    const host = list[0];
    assert.match(host.body, /Includes: P1\n/, 'host body lists the folded phase');
    assert.match(host.body, /^Title: Real deliverable \+ Prep work$/m, 'title joins host and folded titles with " + "');
    assert.match(host.body, /^Plan: docs\/plans\/2026-12-12-deliverables\.md@\w+ Phase: P2$/m, 'marker line names the host');
    assert.match(host.body, /^Acceptance: node -e "process\.exit\(0\)"$/m, 'host keeps its own acceptance');

    // P1 had no deps; the host inherits nothing extra. A second plan shape covers the dep hand-off:
    const fx2 = setupFixture(planFile([
      '| P0 | S | - | node -e "process.exit(0)" | no | Foundation |',
      '| P1 | S | P0 | - | no | Prep work |',
      '| P2 | S | P1 | node -e "process.exit(0)" | no | Real deliverable |',
    ]));
    try {
      const res2 = runPlanToTasks(fx2);
      assert.equal(res2.status, 0, res2.stderr);
      const list2 = tasks(fx2);
      assert.equal(list2.length, 2, 'P0 and P2 (host) get tasks; P1 does not');
      const host2 = list2.find((t) => /Phase: P2/.test(t.body || t.title));
      assert.ok(host2, 'host task exists');
      assert.match(host2.body, /Includes: P1/);
      const log = fs.readFileSync(fx2.fleetLog, 'utf8');
      // The P2 dispatch call is the second dispatch line; the body (with Includes: P1) follows it.
      const dispatchLines = log.split('\n').filter((l) => l.startsWith('dispatch '));
      assert.equal(dispatchLines.length, 2, 'two dispatches: P0 then host P2');
      const hostCall = dispatchLines[1];
      // P1's dependency (P0) is taken over by the host: --after names P0's task (T-1), not P1 (which has no task).
      assert.match(hostCall, /--queue --after T-1 /, 'host queues after the folded phase\'s dependency');
      assert.ok(!/--after T-2\b/.test(hostCall), 'host does not queue after the folded phase itself');
    } finally {
      fs.rmSync(fx2.tmpDir, { recursive: true, force: true });
    }
  });

  it('(b) negative control: a plan where every phase has acceptance keeps one task per row (unchanged behavior)', () => {
    fx = setupFixture(planFile([
      '| P1 | S | - | node -e "process.exit(0)" | no | First |',
      '| P2 | S | P1 | node -e "process.exit(0)" | yes | Second |',
      '| P3 | M | P1, P2 | node -e "process.exit(0)" | no | Third |',
    ]));

    const res = runPlanToTasks(fx);
    assert.equal(res.status, 0, res.stderr);
    const list = tasks(fx);
    assert.equal(list.length, 3, 'one task per row when every phase has acceptance');
    for (const id of ['P1', 'P2', 'P3']) {
      assert.ok(list.some((t) => new RegExp(`Phase: ${id}`).test(t.body)), `task for ${id} exists`);
      assert.ok(!list.some((t) => /Includes:/.test(t.body || '')), `no Includes line when nothing is folded`);
    }
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.count, 3);
  });

  it('(d) a rerun reads Includes from the body of an existing host whose title is only the Plan line, and a later phase that depends on the folded id queues after that host', () => {
    fx = setupFixture(planFile([
      '| P1 | S | - | - | no | Prep work |',
      '| P2 | S | P1 | node -e "process.exit(0)" | no | Real deliverable |',
      '| P3 | S | P1 | node -e "process.exit(0)" | no | Second deliverable |',
    ]));
    const planLine = `Plan: ${fx.planRel}@abcdef123456 Phase: P2`;
    const hostBody = [planLine, 'Role: implementer | Size: S | Needs-Look: no', 'Includes: P1', 'Title: Real deliverable + Prep work', 'Acceptance: x'].join('\n');
    fs.writeFileSync(fx.tasksFile, JSON.stringify([{ task_id: 'T-HOST', title: planLine, body: hostBody }]));

    const res = runPlanToTasks(fx);
    assert.equal(res.status, 0, res.stderr);
    const dispatchLines = fs.readFileSync(fx.fleetLog, 'utf8').split('\n').filter((l) => l.startsWith('dispatch '));
    assert.equal(dispatchLines.length, 1, 'only P3 is new; the host P2 already exists');
    assert.match(dispatchLines[0], /--queue --after T-HOST /, 'P3 depends on folded P1, so it queues after the host task');
  });

  it('(c) an acceptance-less phase with no dependent deliverable gets no task and a stderr warning', () => {
    fx = setupFixture(planFile([
      '| P1 | S | - | - | no | Orphan prep |',
      '| P2 | S | - | node -e "process.exit(0)" | no | Independent deliverable |',
    ]));

    const res = runPlanToTasks(fx);
    assert.equal(res.status, 0, `exit code unchanged, stderr was: ${res.stderr}`);
    assert.match(
      res.stderr,
      /plan-to-tasks: phase P1 has no acceptance and no dependent deliverable; folded into nothing/
    );
    const list = tasks(fx);
    assert.equal(list.length, 1, 'only P2 gets a task');
    assert.ok(list.some((t) => /Phase: P2/.test(t.body)));
    assert.ok(!list.some((t) => /P1/.test(t.body || '')), 'no task mentions the orphan phase');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.count, 1);
    assert.deepEqual(Object.keys(parsed.tasks).sort(), ['P2']);
  });

  // Run-record (PM ruling 01MB00HT0CS4ETQY28QCA86QNG, stopgap B): with an original task (--parent),
  // every phase that would have been dispatched is recorded on it with ONE task_progress — no child
  // task is opened, and the output tasks map carries the parent id for every phase.
  it('(e) --parent records every phase on the original task: zero dispatches, one task progress each, tasks map all the parent id', () => {
    fx = setupFixture(planFile([
      '| P1 | S | - | node -e "process.exit(0)" | no | First |',
      '| P2 | S | P1 | node -e "process.exit(0)" | yes | Second |',
      '| P3 | M | P1, P2 | node -e "process.exit(0)" | no | Third |',
    ]));
    const PARENT = '01MB00HT0CS4ETQY28QCA86QNG';
    const res = runPlanToTasks(fx, null, ['--parent', PARENT]);
    assert.equal(res.status, 0, res.stderr);
    const lines = fs.readFileSync(fx.fleetLog, 'utf8').split('\n').filter((l) => l !== '');
    const dispatchLines = lines.filter((l) => l.startsWith('dispatch '));
    assert.equal(dispatchLines.length, 0, 'no child task is dispatched when an original task exists');
    const progressLines = lines.filter((l) => l.startsWith('task progress '));
    assert.equal(progressLines.length, 3, 'one task progress per phase that would have been dispatched');
    for (const id of ['P1', 'P2', 'P3']) {
      assert.ok(
        lines.includes(`task progress ${PARENT} running [run-record] engine=plan-to-tasks run=${id} result=phase_recorded commit=- phase=${id}`),
        `progress record for ${id} on the original task; log was:\n${lines.join('\n')}`
      );
      assert.ok(res.stderr.includes(`run-record: wrote task_progress on original task ${PARENT}; no child task opened (phase ${id})`));
    }
    assert.ok(!res.stderr.includes('no original task found'), 'the reason line belongs to the no-parent path only');
    assert.ok(!lines.some((l) => l.includes('--parent')), 'no --parent flag ever reaches fleet');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.count, 3);
    assert.deepEqual(parsed.tasks, { P1: PARENT, P2: PARENT, P3: PARENT });
    assert.deepEqual(tasks(fx), [], 'no child task was created in the fleet state');
  });
});