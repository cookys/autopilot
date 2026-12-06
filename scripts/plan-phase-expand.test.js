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

function v1Row(over) {
  return Object.assign({
    id: 'P0',
    size: 'S',
    depends_on: '-',
    acceptance_cmd: 'node scripts/ok.js',
    needs_look: 'no',
    title: 'Title'
  }, over);
}

function v1Doc(rows, around) {
  const lines = ['# Plan', ''];
  if (around && around.before) lines.push(around.before, '');
  lines.push('<!-- phases:v1 -->');
  lines.push('| id | size | depends_on | acceptance_cmd | needs_look | title |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const row of rows) {
    lines.push('| ' + [row.id, row.size, row.depends_on, row.acceptance_cmd, row.needs_look, row.title].join(' | ') + ' |');
  }
  lines.push('<!-- /phases -->');
  if (around && around.after) lines.push('', around.after);
  lines.push('');
  return lines.join('\n');
}

function ownerTable(rows) {
  return ['| Phase | 內容 | 歸屬 |', '| --- | --- | --- |'].concat(rows).join('\n');
}

function nullPhase(over) {
  return Object.assign({
    id: 'P0',
    title: 'Title',
    size: 'S',
    owner: null,
    owner_text: null,
    task: null,
    task_opens: null,
    cap_deadline: null,
    target: null,
    used_by: null,
    conditional: null
  }, over);
}

function dataEdge(from, toPhase) {
  return {
    from,
    type: 'data',
    step: 'result',
    output: 'result',
    to_phase: toPhase,
    to_task: null
  };
}

function phasesFence(objs) {
  const tick = '`'.repeat(3);
  return ['# Plan', '', tick + 'phases'].concat(objs.map((obj) => JSON.stringify(obj))).concat([tick, '']).join('\n');
}

test('clean phases:v1 table is source phases_table with result edges and null owner fields', () => {
  const rel = 'docs/2026-11-19-eval-plan.md';
  const content = v1Doc([
    v1Row({ id: 'P0', size: 'M', title: 'Eval', needs_look: 'no' }),
    v1Row({ id: 'P1', size: 'S', depends_on: 'P0', title: 'Middle', needs_look: 'yes' }),
    v1Row({ id: 'P5', size: 'XL', depends_on: 'P0, P1', title: 'Add plan-review', needs_look: 'no' })
  ], { before: 'Logical plan id: `eval-plan`\n\nwaiting on P2 is prose and not an edge.' });
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 0);
    assert.deepEqual(codes(result.doc), []);
    assert.equal(result.doc.source, 'phases_table');
    assert.deepEqual(result.doc.notes, []);
    assert.equal(result.doc.plan.id, 'eval-plan');
    assert.equal(result.doc.plan.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex'));
    assert.deepEqual(result.doc.phases, [
      nullPhase({ id: 'P0', title: 'Eval', size: 'M' }),
      nullPhase({ id: 'P1', title: 'Middle', size: 'S' }),
      nullPhase({ id: 'P5', title: 'Add plan-review', size: 'XL' })
    ]);
    assert.deepEqual(result.doc.edges, [
      dataEdge('P1', 'P0'),
      dataEdge('P5', 'P0'),
      dataEdge('P5', 'P1')
    ]);
  });
});

test('a phases JSON fence is ordinary and is not a phase source', () => {
  const rel = 'fence.md';
  const content = phasesFence([
    {
      id: 'P0',
      title: 'Eval',
      size: 'M',
      deps: [],
      owner: OWNER,
      task: 'T',
      cap_deadline: '2026-11-24 12:00',
      target: '2026-11-19 20:00',
      used_by: 'used'
    },
    {
      id: 'P5',
      title: 'Add plan-review',
      size: 'S',
      deps: [{ phase: 'P0', output: 'eval-verdict' }],
      conditional: 'P0',
      task: null,
      task_opens: 'at P1 merge',
      cap_deadline: '2026-11-27 06:00',
      used_by: 'x'
    }
  ]);
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no phase source/);
  });
});

test('a phases JSON fence beside a v1 table does not add phases or edges', () => {
  const rel = 'beside.md';
  const tick = '`'.repeat(3);
  const content = [
    v1Doc([v1Row({ id: 'P0', size: 'XS', title: 'Real', depends_on: '-' })]).trimEnd(),
    '',
    tick + 'phases',
    JSON.stringify({ id: 'NEST', title: 'Hidden', size: 'M', deps: [{ phase: 'P0', output: 'nope' }] }),
    tick,
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 0);
    assert.equal(result.doc.source, 'phases_table');
    assert.deepEqual(result.doc.phases.map((item) => item.id), ['P0']);
    assert.deepEqual(result.doc.edges, []);
    assert.deepEqual(codes(result.doc), []);
  });
});

test('phases:v1 markers inside a fence are not a phase source', () => {
  const rel = 'fenced-v1.md';
  const t4 = '`'.repeat(4);
  const content = [
    t4,
    '<!-- phases:v1 -->',
    '| id | size | depends_on | acceptance_cmd | needs_look | title |',
    '| --- | --- | --- | --- | --- | --- |',
    '| P0 | S | - | node scripts/ok.js | no | Hidden |',
    '<!-- /phases -->',
    t4,
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /no phase source/);
  });
});

test('invalid phases:v1 lint errors go to stderr and exit 2 with no stdout', () => {
  const rel = 'bad-size.md';
  const content = v1Doc([
    v1Row({ id: 'P0', size: 'NOPE', title: 'Bad' })
  ], { after: ownerTable(['| P0 | work | fleet |']) });
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /phases:v1: row 1 \(P0\) has invalid size "NOPE"/);
  });
});

test('unclosed phases:v1 marker exits 2 with the lint error and no stdout', () => {
  const rel = 'unclosed.md';
  const content = [
    '<!-- phases:v1 -->',
    '| id | size | depends_on | acceptance_cmd | needs_look | title |',
    '| --- | --- | --- | --- | --- | --- |',
    '| P0 | S | - | node scripts/ok.js | no | Open |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /phases:v1: missing closing <!-- \/phases --> marker/);
  });
});

test('two phases:v1 tables exit 2', () => {
  const rel = 'two.md';
  const one = v1Doc([v1Row({ id: 'P0', title: 'One' })]).trimEnd();
  const two = v1Doc([v1Row({ id: 'P1', title: 'Two' })]).trimEnd();
  withRepo(rel, one + '\n' + two + '\n', (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /phases:v1: expected exactly 1 <!-- phases:v1 --> table, found 2/);
  });
});

test('v1 owners come only from a legacy owner table outside the markers', () => {
  const rel = 'overlay.md';
  const content = [
    'Logical plan id: `overlay-plan`',
    '',
    ownerTable([
      '| P0 | alpha \\| beta | fleet |',
      '| P1 | other | autopilot |',
      '| P2 | none | - |',
      '| P3 | who | bob |',
      '| P9 | ignored | fleet |'
    ]),
    '',
    v1Doc([
      v1Row({ id: 'P0', size: 'M', title: 'Eval' }),
      v1Row({ id: 'P1', size: 'S', depends_on: 'P0', title: 'Next' }),
      v1Row({ id: 'P2', size: 'L', depends_on: 'P1', title: 'Dash' }),
      v1Row({ id: 'P3', size: 'XS', depends_on: 'P0', title: 'Ghost' }),
      v1Row({ id: 'P4', size: 'XL', depends_on: '-', title: 'No owner row' })
    ]).trimEnd(),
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
    const result = run(dir, sha, rel, ['--directory', directory]);
    assert.equal(result.status, 1);
    assert.equal(result.doc.source, 'phases_table');
    assert.equal(result.doc.plan.id, 'overlay-plan');
    assert.deepEqual(result.doc.notes, []);
    assert.deepEqual(codes(result.doc), [
      { code: 'owner_missing', step: 'P2' },
      { code: 'owner_unresolved', step: 'P3' }
    ]);
    assert.equal(result.doc.problems[0].explanation, 'owner missing');
    assert.equal(result.doc.problems[1].explanation, 'owner unresolved: bob');
    assert.equal(result.doc.phases[0].owner, FLEET);
    assert.equal(result.doc.phases[0].owner_text, 'fleet');
    assert.equal(result.doc.phases[0].title, 'Eval');
    assert.equal(result.doc.phases[0].size, 'M');
    assert.equal(result.doc.phases[0].task, null);
    assert.equal(result.doc.phases[0].conditional, null);
    assert.equal(result.doc.phases[1].owner, OWNER);
    assert.equal(result.doc.phases[1].owner_text, 'autopilot');
    assert.equal(result.doc.phases[2].owner, null);
    assert.equal(result.doc.phases[2].owner_text, '-');
    assert.equal(result.doc.phases[3].owner, null);
    assert.equal(result.doc.phases[3].owner_text, 'bob');
    assert.equal(result.doc.phases[4].owner, null);
    assert.equal(result.doc.phases[4].owner_text, null);
    assert.deepEqual(result.doc.phases.map((item) => item.id), ['P0', 'P1', 'P2', 'P3', 'P4']);
    assert.deepEqual(result.doc.edges, [
      dataEdge('P1', 'P0'),
      dataEdge('P2', 'P1'),
      dataEdge('P3', 'P0')
    ]);
  });
});

test('v1 without a legacy owner row has no owner problem', () => {
  const rel = 'no-owner.md';
  const content = v1Doc([v1Row({ id: 'P0', title: 'Solo', size: 'M' })]);
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [{ namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' }]
    });
    const result = run(dir, sha, rel, ['--directory', directory]);
    assert.equal(result.status, 0);
    assert.deepEqual(codes(result.doc), []);
    assert.equal(result.doc.phases[0].owner, null);
    assert.equal(result.doc.phases[0].owner_text, null);
  });
});

test('v1 check-tasks: null owner_text matches any live task, owned matches assignee, unresolved is skipped', () => {
  const rel = 'tasks.md';
  const content = [
    'Logical plan id: `task-plan`',
    '',
    v1Doc([
      v1Row({ id: 'P0', size: 'S', title: 'Bare' }),
      v1Row({ id: 'P1', size: 'M', depends_on: 'P0', title: 'Owned' }),
      v1Row({ id: 'P2', size: 'L', depends_on: 'P0', title: 'Unresolved' }),
      v1Row({ id: 'P3', size: 'XS', depends_on: 'P0', title: 'Dash' }),
      v1Row({ id: 'P4', size: 'XL', depends_on: 'P0', title: 'Empty cell' })
    ]).trimEnd(),
    '',
    ownerTable([
      '| P1 | owned | autopilot |',
      '| P2 | nope | bob |',
      '| P3 | dash | - |',
      '| P4 | blank |  |'
    ]),
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [{ namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' }]
    });
    const empty = writeJson(dir, 'empty.json', { tasks: [] });
    const red = run(dir, sha, rel, ['--directory', directory, '--check-tasks', empty, '--plan-id', 'task-plan']);
    assert.equal(red.status, 1);
    assert.equal(red.doc.source, 'phases_table');
    assert.deepEqual(codes(red.doc), [
      { code: 'owner_unresolved', step: 'P2' },
      { code: 'owner_missing', step: 'P3' },
      { code: 'owner_missing', step: 'P4' },
      { code: 'phase_task_missing', step: 'P0' },
      { code: 'phase_task_missing', step: 'P1' },
      { code: 'phase_task_missing', step: 'P4' }
    ]);
    assert.equal(red.doc.problems[3].explanation, 'no task on plan task-plan step P0');
    assert.equal(red.doc.problems[4].explanation, 'no task for ' + OWNER + ' on plan task-plan step P1');
    assert.equal(red.doc.problems[5].explanation, 'no task on plan task-plan step P4');
    assert.deepEqual(red.doc.notes, []);
    const ready = writeJson(dir, 'ready.json', {
      tasks: [
        { task_id: 'BARE', state: 'open', assignee_addr: 'cookys/other/member', schedule: { plan_ref: 'task-plan', step: 'P0' } },
        { task_id: 'OWN-SHORT', state: 'open', assignee: 'aimax395-team/autopilot--claude', schedule: { plan_ref: 'task-plan', step: 'P1' } },
        { task_id: 'DEAD', state: 'cancelled', assignee_addr: OWNER, cancel_note: 'blocked by P0 verdict', schedule: { plan_ref: 'task-plan', step: 'P1' } },
        { task_id: 'OTHER-PLAN', state: 'open', schedule: { plan_ref: 'other', step: 'P4' } },
        { task_id: 'BLANK', state: 'done', schedule: { plan_ref: 'task-plan', step: 'P4' } }
      ]
    });
    const green = run(dir, sha, rel, ['--directory', directory, '--check-tasks', ready, '--plan-id', 'task-plan']);
    assert.equal(green.status, 1);
    assert.deepEqual(codes(green.doc), [
      { code: 'owner_unresolved', step: 'P2' },
      { code: 'owner_missing', step: 'P3' },
      { code: 'owner_missing', step: 'P4' }
    ]);
    assert.deepEqual(green.doc.notes, []);
  });
});

test('v1 owned phase ignores a mismatched assignee_addr', () => {
  const rel = 'wrong.md';
  const content = [
    v1Doc([v1Row({ id: 'P0', title: 'Owned' })]).trimEnd(),
    '',
    ownerTable(['| P0 | work | autopilot |']),
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [{ namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' }]
    });
    const tasks = writeJson(dir, 'tasks.json', [{
      task_id: 'T1',
      state: 'open',
      assignee: 'aimax395-team/autopilot--claude',
      assignee_addr: 'cookys/other/member',
      schedule: { plan_ref: 'rg-plan', step: 'P0' }
    }]);
    const result = run(dir, sha, rel, ['--directory', directory, '--check-tasks', tasks, '--plan-id', 'rg-plan']);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [{ code: 'phase_task_missing', step: 'P0' }]);
    assert.equal(result.doc.problems[0].explanation, 'no task for ' + OWNER + ' on plan rg-plan step P0');
  });
});

test('v1 null owner_text is not satisfied by a cancelled task alone', () => {
  const rel = 'cancel.md';
  const content = v1Doc([v1Row({ id: 'P0', title: 'Bare' })]);
  withRepo(rel, content, (dir, sha) => {
    const tasks = writeJson(dir, 'tasks.json', [
      { task_id: 'C', state: 'canceled', schedule: { plan_ref: 'cancel-plan', step: 'P0' } }
    ]);
    const result = run(dir, sha, rel, ['--check-tasks', tasks, '--plan-id', 'cancel-plan']);
    assert.equal(result.status, 1);
    assert.deepEqual(codes(result.doc), [{ code: 'phase_task_missing', step: 'P0' }]);
    assert.equal(result.doc.phases[0].owner_text, null);
    assert.deepEqual(result.doc.notes, []);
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

test('legacy duplicate id is phase_block_invalid', () => {
  const rel = 'dup.md';
  const content = [
    '| Phase | 內容 | 歸屬 |',
    '| --- | --- | --- |',
    '| P1 | first | fleet |',
    '| P1 | second | autopilot |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const directory = writeJson(dir, 'directory.json', {
      members: [
        { namespace: 'cookys', courier: 'aimax395-team', member: 'fleet--claude' },
        { namespace: 'cookys', courier: 'aimax395-team', member: 'autopilot--claude' }
      ]
    });
    const result = run(dir, sha, rel, ['--directory', directory]);
    assert.equal(result.status, 1);
    assert.equal(result.doc.source, 'legacy_table');
    assert.deepEqual(codes(result.doc), [{ code: 'phase_block_invalid', step: 'P1' }]);
    assert.equal(result.doc.problems[0].explanation, 'duplicate id P1');
    assert.deepEqual(result.doc.phases.map((item) => item.id), ['P1']);
    assert.equal(result.doc.phases[0].owner, FLEET);
    assert.equal(result.doc.phases[0].title, 'first');
  });
});

test('legacy ownerless phases are skipped by check-tasks', () => {
  const rel = 'ownerless.md';
  const content = [
    '| Phase | 內容 | 歸屬 |',
    '| --- | --- | --- |',
    '| P1 | work | - |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const tasks = writeJson(dir, 'tasks.json', []);
    const result = run(dir, sha, rel, ['--check-tasks', tasks, '--plan-id', 'ownerless']);
    assert.equal(result.status, 1);
    assert.equal(result.doc.source, 'legacy_table');
    assert.deepEqual(codes(result.doc), [{ code: 'owner_missing', step: 'P1' }]);
    assert.equal(result.doc.phases[0].owner, null);
    assert.equal(result.doc.phases[0].owner_text, '-');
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

test('schema accepts phases_table and legacy_table and rejects the dropped block format', () => {
  const doc = {
    schema: 'autopilot.plan-phases/1',
    plan: {
      id: 'a',
      path: 'a.md',
      sha: 'abc',
      sha256: '0'.repeat(64)
    },
    source: 'phases_table',
    notes: [
      { code: 'legacy_table_parsed', step: null, detail: 'parsed legacy ownership table' },
      { code: 'conditional_skipped', step: 'P2', detail: 'controlling phase P0 named in cancel_note' }
    ],
    phases: [{
      id: 'P0',
      title: 'T',
      size: 'S',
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
      output: 'result',
      to_phase: 'P0',
      to_task: null
    }],
    problems: [
      { code: 'phase_block_invalid', step: 'P0', explanation: 'duplicate id P0' },
      { code: 'owner_missing', step: 'P0', explanation: 'owner missing' },
      { code: 'owner_unresolved', step: 'P1', explanation: 'owner unresolved: bob' },
      { code: 'phase_task_missing', step: 'P0', explanation: 'no task on plan a step P0' }
    ]
  };
  assert.equal(validateJsonSchema(schema, doc).valid, true);
  const asLegacy = Object.assign({}, doc, { source: 'legacy_table' });
  assert.equal(validateJsonSchema(schema, asLegacy).valid, true);
  const broken = Object.assign({}, doc, { extra: true });
  const rejected = validateJsonSchema(schema, broken);
  assert.equal(rejected.valid, false);
  assert.ok(Array.isArray(rejected.errors) && rejected.errors.length > 0);
  assert.equal(validateJsonSchema(schema, Object.assign({}, doc, { source: 'phases_block' })).valid, false);
  for (const code of [
    'size_invalid',
    'dep_untyped',
    'dep_unknown_phase',
    'dep_task_unknown',
    'dependency_cycle',
    'task_opens_missing',
    'cap_deadline_missing',
    'used_by_missing',
    'conditional_verdict_missing'
  ]) {
    const bad = Object.assign({}, doc, {
      problems: [{ code, step: 'P0', explanation: 'x' }]
    });
    assert.equal(validateJsonSchema(schema, bad).valid, false, code);
  }
});

test('a legacy owner table inside a tilde or indented fence is not a phase source', () => {
  const table = ['| Phase | 內容 | 歸屬 |', '| --- | --- | --- |', '| P4 | alpha | fleet |'];
  const docs = {
    'tilde.md': ['~~~markdown', ...table, '~~~', ''].join('\n'),
    'indented.md': ['  ```', ...table, '  ```', ''].join('\n'),
    'longer-closer.md': ['~~~~', ...table, '~~~', '| x | y | z |', '~~~~', ''].join('\n')
  };
  for (const [rel, content] of Object.entries(docs)) {
    withRepo(rel, content, (dir, sha) => {
      const result = run(dir, sha, rel);
      assert.equal(result.status, 2, rel);
      assert.match(result.stderr, /no phase source/, rel);
    });
  }
});

test('a body cell that mentions owner is not read as the legacy table header', () => {
  const rel = 'body-owner.md';
  const content = [
    '# Files',
    '',
    '| File | Note |',
    '| --- | --- |',
    '| hooks/lib/owner-question-rules.js | Owner rules |',
    ''
  ].join('\n');
  withRepo(rel, content, (dir, sha) => {
    const result = run(dir, sha, rel);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no phase source/);
  });
});
