'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { validateJsonSchema, readJson } = require('./validate-json-schema.js');

const schema = readJson(path.join(__dirname, '..', 'schemas', 'plan-phases.schema.json'), 'plan-phases.schema');
const cli = path.join(__dirname, 'plan-phase-expand.js');
const OWNER = 'cookys/aimax395-team/autopilot--claude';
const FLEET = 'cookys/aimax395-team/fleet--claude';

function gitEnv() {
  const env = Object.assign({}, process.env);
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

function git(dir, args) {
  const result = spawnSync('git', args, { cwd: dir, env: gitEnv(), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function commitPlan(dir, rel, content) {
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 'T']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  git(dir, ['config', 'core.hooksPath', '/dev/null']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  git(dir, ['add', rel]);
  git(dir, ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'plan']);
  return git(dir, ['rev-parse', 'HEAD']).stdout.trim();
}

function withRepo(rel, content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-phase-'));
  try {
    const sha = commitPlan(dir, rel, content);
    return fn(dir, sha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assertValid(doc) {
  const result = validateJsonSchema(schema, doc);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
}

function run(dir, sha, rel, args) {
  const result = spawnSync(process.execPath, [cli, '--repo', dir, '--plan', rel + '@' + sha, '--json'].concat(args || []), {
    encoding: 'utf8',
    env: gitEnv()
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  if (result.status === 0 || result.status === 1) {
    const doc = JSON.parse(stdout);
    assertValid(doc);
    assert.equal(doc.schema, 'autopilot.plan-phases/1');
    assert.equal(doc.plan.path, rel);
    assert.equal(doc.plan.sha, sha);
    return { status: result.status, doc, stderr, stdout };
  }
  return { status: result.status, doc: null, stderr, stdout };
}

function codes(doc) {
  return doc.problems.map((problem) => ({ code: problem.code, step: problem.step }));
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function phase(over) {
  return Object.assign({
    id: 'P0',
    title: 'Title',
    size: 'S',
    deps: [],
    owner: OWNER,
    task: 'T',
    cap_deadline: '2026-11-24 12:00',
    target: '2026-11-19 20:00',
    used_by: 'used'
  }, over);
}

function phasesDoc(objs, prose) {
  const tick = '`'.repeat(3);
  const head = prose ? ['# Plan', '', prose, ''] : ['# Plan', ''];
  return head.concat([tick + 'phases']).concat(objs.map((obj) => JSON.stringify(obj))).concat([tick, '']).join('\n');
}

test('clean phases block has no problems and one data edge', () => {
  const rel = 'docs/2026-11-19-eval-plan.md';
  const content = phasesDoc([
    phase({
      id: 'P0',
      title: 'Eval',
      size: 'M',
      deps: [],
      task: '01M7RTVBCX2HS58QV1NFWZRNXW',
      cap_deadline: '2026-11-24 12:00',
      target: '2026-11-19 20:00',
      used_by: 'eval result read by the PM'
    }),
    phase({
      id: 'P5',
      title: 'Add plan-review',
      size: 'S',
      deps: [{ phase: 'P0', output: 'eval-verdict' }],
      conditional: 'P0',
      task: null,
      task_opens: 'at P1 merge',
      cap_deadline: '2026-11-27 06:00',
      target: '2026-11-20 12:00',
      used_by: 'x'
    })
  ], 'waiting on P2 is prose and not an edge.');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 0);
    assert.deepEqual(codes(result.doc), []);
    assert.equal(result.doc.source, 'phases_block');
    assert.equal(result.doc.plan.id, 'eval-plan');
    assert.equal(result.doc.plan.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex'));
    assert.deepEqual(result.doc.edges, [{
      from: 'P5',
      type: 'data',
      step: 'result',
      output: 'eval-verdict',
      to_phase: 'P0',
      to_task: null
    }]);
    assert.equal(result.doc.phases[1].task, null);
    assert.equal(result.doc.phases[1].task_opens, 'at P1 merge');
    assert.equal(result.doc.phases[0].owner, OWNER);
  });
});

test('phase dependency cycles', () => {
  const rel = 'cycle.md';
  const content = phasesDoc([
    phase({ id: 'P1', deps: [{ phase: 'P2', output: 'c' }] }),
    phase({ id: 'P2', deps: [{ phase: 'P3', output: 'a' }] }),
    phase({ id: 'P3', deps: [{ phase: 'P1', output: 'b' }] }),
    phase({ id: 'P4', deps: [{ phase: 'P4', output: 'd' }] })
  ]);
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [
      { code: 'dependency_cycle', step: 'P1' },
      { code: 'dependency_cycle', step: 'P4' }
    ]);
    assert.equal(result.doc.problems[0].explanation, 'P1 -> P2 -> P3 -> P1');
    assert.equal(result.doc.problems[1].explanation, 'P4 -> P4');
  });
});

test('missing owner and unresolved owner', () => {
  const rel = 'owners.md';
  const body = {
    title: 'Owned',
    size: 'M',
    deps: [],
    task: 'T',
    cap_deadline: '2026-11-24 12:00',
    used_by: 'used'
  };
  const content = phasesDoc([
    Object.assign({ id: 'A' }, body),
    Object.assign({ id: 'B', owner: 'bob' }, body),
    Object.assign({ id: 'C', owner: 'cookys/aimax395-team/ghost--claude' }, body)
  ]);
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [{ namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' }]
    });
    const result = run(dir, sha, rel, ['--directory', directory]);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [
      { code: 'owner_missing', step: 'A' },
      { code: 'owner_unresolved', step: 'B' },
      { code: 'owner_unresolved', step: 'C' }
    ]);
    assert.equal(result.doc.phases[0].owner, null);
    assert.equal(result.doc.phases[1].owner_text, 'bob');
    assert.equal(result.doc.phases[2].owner, null);
  });
});

test('dangling, untyped, and unknown task deps', () => {
  const rel = 'deps.md';
  const content = phasesDoc([
    phase({ id: 'P0', deps: [] }),
    phase({
      id: 'P1',
      deps: [
        { phase: 'GONE', output: 'o1' },
        { foo: 'bar' },
        { phase: 'P0', task: 'T', output: 'o2' },
        { task: 'NO-SUCH-TASK', output: 'o3' }
      ],
      conditional: 'MISSING'
    })
  ]);
  withRepo(rel, content, (dir, sha) => {
    const tasks = writeJson(dir, 'tasks.json', [
      { task_id: 'OTHER', state: 'open', assignee_addr: OWNER, schedule: { plan_ref: 'dep-plan', step: 'P0' } },
      { task_id: 'ALSO', state: 'open', assignee_addr: OWNER, schedule: { plan_ref: 'dep-plan', step: 'P1' } }
    ]);
    const result = run(dir, sha, rel, ['--check-tasks', tasks, '--plan-id', 'dep-plan']);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [
      { code: 'dep_unknown_phase', step: 'P1' },
      { code: 'dep_untyped', step: 'P1' },
      { code: 'dep_untyped', step: 'P1' },
      { code: 'dep_task_unknown', step: 'P1' },
      { code: 'dep_unknown_phase', step: 'P1' }
    ]);
    assert.deepEqual(result.doc.edges.map((edge) => ({ to_phase: edge.to_phase, to_task: edge.to_task, output: edge.output })), [
      { to_phase: 'GONE', to_task: null, output: 'o1' },
      { to_phase: null, to_task: 'NO-SUCH-TASK', output: 'o3' }
    ]);
  });
});

test('conditional task present, skipped with verdict, missing verdict, and no task', () => {
  const rel = 'cond.md';
  const content = phasesDoc([
    phase({ id: 'P0' }),
    phase({ id: 'P1', conditional: 'P0' }),
    phase({ id: 'P2', conditional: 'P0' }),
    phase({ id: 'P3', conditional: 'P0' }),
    phase({ id: 'P4', conditional: 'P0', task: null, task_opens: 'later' })
  ]);
  withRepo(rel, content, (dir, sha) => {
    const tasks = writeJson(dir, 'tasks.json', {
      tasks: [
        { task_id: 'T0', state: 'open', assignee_addr: OWNER, schedule: { plan_ref: 'cond-plan', step: 'P0' } },
        { task_id: 'T1', state: 'open', assignee_addr: OWNER, schedule: { plan_ref: 'cond-plan', step: 'P1' } },
        { task_id: 'T2', state: 'cancelled', assignee_addr: OWNER, cancel_note: 'blocked by P0 verdict', schedule: { plan_ref: 'cond-plan', step: 'P2' } },
        { task_id: 'T3', state: 'canceled', assignee_addr: OWNER, cancel_note: 'user stopped P01', schedule: { plan_ref: 'cond-plan', step: 'P3' } }
      ]
    });
    const result = run(dir, sha, rel, ['--check-tasks', tasks, '--plan-id', 'cond-plan']);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [
      { code: 'conditional_verdict_missing', step: 'P3' },
      { code: 'phase_task_missing', step: 'P4' }
    ]);
    assert.deepEqual(result.doc.notes.map((note) => ({ code: note.code, step: note.step })), [
      { code: 'conditional_skipped', step: 'P2' }
    ]);
    assert.match(result.doc.problems[1].explanation, new RegExp(OWNER));
    assert.match(result.doc.problems[1].explanation, /cond-plan/);
  });
});

test('missing cap_deadline and used_by', () => {
  const rel = 'gaps.md';
  const content = phasesDoc([
    phase({ id: 'P9', size: 'L', cap_deadline: null, used_by: null, target: null })
  ]);
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [
      { code: 'cap_deadline_missing', step: 'P9' },
      { code: 'used_by_missing', step: 'P9' }
    ]);
  });
});

test('owner task check is red then green when the scheduled task appears', () => {
  const rel = 'rg.md';
  const content = phasesDoc([phase({ id: 'P0' })]);
  withRepo(rel, content, (dir, sha) => {
    const empty = writeJson(dir, 'empty.json', { tasks: [] });
    const red = run(dir, sha, rel, ['--check-tasks', empty, '--plan-id', 'rg-plan']);
    assert.equal(red.status, 1);
    assert.deepEqual(codes(red.doc), [{ code: 'phase_task_missing', step: 'P0' }]);
    const ready = writeJson(dir, 'ready.json', {
      tasks: [{
        task_id: 'T1',
        state: 'open',
        assignee: 'aimax395-team/autopilot--claude',
        schedule: { plan_ref: 'rg-plan', step: 'P0' }
      }]
    });
    const green = run(dir, sha, rel, ['--check-tasks', ready, '--plan-id', 'rg-plan']);
    assert.equal(green.status, 0);
    assert.deepEqual(codes(green.doc), []);
  });
});

test('wrong assignee_addr does not match a short assignee', () => {
  const rel = 'wrong.md';
  const content = phasesDoc([phase({ id: 'P0' })]);
  withRepo(rel, content, (dir, sha) => {
    const tasks = writeJson(dir, 'tasks.json', [{
      task_id: 'T1',
      state: 'open',
      assignee: 'aimax395-team/autopilot--claude',
      assignee_addr: 'cookys/other/member',
      schedule: { plan_ref: 'rg-plan', step: 'P0' }
    }]);
    const result = run(dir, sha, rel, ['--check-tasks', tasks, '--plan-id', 'rg-plan']);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [{ code: 'phase_task_missing', step: 'P0' }]);
  });
});

test('waiting on P2 prose creates no edge', () => {
  const rel = 'wait.md';
  const content = phasesDoc([
    phase({ id: 'P1', title: 'waiting on P2', used_by: 'waiting on P2', deps: [] }),
    phase({ id: 'P2', title: 'Later', deps: [] })
  ], 'The narrative says waiting on P2 before the block.');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 0);
    assert.deepEqual(result.doc.edges, []);
    assert.deepEqual(result.doc.phases.map((item) => item.id), ['P1', 'P2']);
  });
});

test('legacy table is red for P5 then green, and escaped pipes stay in the cell', () => {
  const rel = 'legacy.md';
  const content = [
    '# Legacy',
    '',
    'Logical plan id: `leg-plan`',
    '',
    'waiting on P2',
    '',
    '| Phase | 內容 | 歸屬 |',
    '| --- | --- | --- |',
    '| P4 | alpha \\| beta | fleet |',
    '| P5 | other | autopilot |',
    ''
  ].join('\n');
  const directoryDoc = {
    members: [
      { namespace: 'cookys', courier: 'aimax395-team', member: 'fleet--claude' },
      { namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' },
      { namespace: 'cookys', courier: 'aimax395-team', member: 'fleet--claude#hidden' }
    ]
  };
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', directoryDoc);
    const p4 = {
      task_id: 'F4',
      state: 'open',
      assignee_addr: FLEET,
      schedule: { plan_ref: 'leg-plan', step: 'P4' }
    };
    const redFile = writeJson(dir, 'red.json', { tasks: [p4] });
    const red = run(dir, sha, rel, ['--directory', directory, '--check-tasks', redFile]);
    assert.equal(red.status, 1);
    assert.equal(red.doc.source, 'legacy_table');
    assert.equal(red.doc.plan.id, 'leg-plan');
    assert.deepEqual(red.doc.edges, []);
    assert.deepEqual(codes(red.doc), [{ code: 'phase_task_missing', step: 'P5' }]);
    assert.deepEqual(red.doc.notes.map((note) => ({ code: note.code, step: note.step })), [
      { code: 'legacy_table_parsed', step: null }
    ]);
    assert.equal(red.doc.phases[0].title, 'alpha | beta');
    assert.equal(red.doc.phases[0].owner, FLEET);
    assert.equal(red.doc.phases[1].owner, OWNER);
    assert.equal(red.doc.phases[0].size, null);
    const greenFile = writeJson(dir, 'green.json', {
      tasks: [p4, {
        task_id: 'A5',
        state: 'open',
        assignee_addr: OWNER,
        schedule: { plan_ref: 'leg-plan', step: 'P5' }
      }]
    });
    const green = run(dir, sha, rel, ['--directory', directory, '--check-tasks', greenFile]);
    assert.equal(green.status, 0);
    assert.deepEqual(codes(green.doc), []);
    assert.equal(green.doc.notes[0].code, 'legacy_table_parsed');
  });
});

test('ambiguous legacy owner is unresolved', () => {
  const rel = 'ambig.md';
  const content = [
    '| Phase | 內容 | 歸屬 |',
    '| --- | --- | --- |',
    '| P1 | work | autopilot |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [
        { namespace: 'cookys', courier: 'a', member: 'autopilot--claude' },
        { namespace: 'cookys', courier: 'b', member: 'autopilot--grok' }
      ]
    });
    const result = run(dir, sha, rel, ['--directory', directory]);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [{ code: 'owner_unresolved', step: 'P1' }]);
    assert.equal(result.doc.phases[0].owner, null);
    assert.equal(result.doc.phases[0].owner_text, 'autopilot');
    assert.equal(result.doc.source, 'legacy_table');
  });
});

test('a phases fence nested in a longer markdown fence is ignored', () => {
  const rel = 'nested.md';
  const t3 = '`'.repeat(3);
  const t4 = '`'.repeat(4);
  const content = [
    t4 + 'markdown',
    t3 + 'phases',
    JSON.stringify(phase({ id: 'NEST', title: 'Hidden' })),
    t3,
    t4,
    t3 + 'phases',
    JSON.stringify(phase({ id: 'P0', title: 'Real' })),
    t3,
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 0);
    assert.equal(result.doc.source, 'phases_block');
    assert.deepEqual(result.doc.phases.map((item) => item.id), ['P0']);
    assert.deepEqual(codes(result.doc), []);
  });
});

test('phases:v1 without a phases block exits 2', () => {
  const rel = 'v1.md';
  const content = [
    '<!-- phases:v1 -->',
    '',
    '| Phase | Owner |',
    '| --- | --- |',
    '| P1 | fleet |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.includes('phases:v1 table: use scripts/plan-to-tasks.js --coverage'));
  });
});

test('a plan with no phase source exits 2', () => {
  const rel = 'empty.md';
  withRepo(rel, '# Nothing here\n\nJust prose.\n', (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no phase source/);
  });
});

test('schema rejects an extra key and accepts a complete document', () => {
  const doc = {
    schema: 'autopilot.plan-phases/1',
    plan: {
      id: 'a',
      path: 'a.md',
      sha: 'abc',
      sha256: '0'.repeat(64)
    },
    source: 'legacy_table',
    notes: [{ code: 'legacy_table_parsed', step: null, detail: 'parsed legacy ownership table' }],
    phases: [{
      id: 'P0',
      title: 'T',
      size: null,
      owner: null,
      owner_text: null,
      task: null,
      task_opens: null,
      cap_deadline: null,
      target: null,
      used_by: null,
      conditional: null
    }],
    edges: [{
      from: 'P1',
      type: 'data',
      step: 'result',
      output: 'o',
      to_phase: 'P0',
      to_task: null
    }],
    problems: [{ code: 'owner_missing', step: 'P0', explanation: 'owner missing' }]
  };
  assert.equal(validateJsonSchema(schema, doc).valid, true);
  const broken = Object.assign({}, doc, { extra: true });
  const rejected = validateJsonSchema(schema, broken);
  assert.equal(rejected.valid, false);
  assert.ok(Array.isArray(rejected.errors) && rejected.errors.length > 0);
});
