'use strict';
require('./lib/test-tmp').isolateTmp('te-');

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const exam = require('./tool-exam.js');

const BT = '`' + '``';

test('extractCommand fenced, bare line, backslash continuation', () => {
  assert.strictEqual(exam.extractCommand(BT + 'sh\nnode a --b\n' + BT), 'node a --b');
  assert.strictEqual(exam.extractCommand(BT + 'bash\nnode a \\\n  --b\n' + BT), 'node a --b');
  assert.strictEqual(exam.extractCommand(BT + '\nnode bare\n' + BT), 'node bare');
  assert.strictEqual(exam.extractCommand('\n\n  node x --a\nmore\n'), 'node x --a');
});

test('gradeAnswer rules', () => {
  const neg = exam.gradeAnswer('nope', [
    { re: '^yes$', flags: '', not: false, class: 'unclear_description' },
  ]);
  assert.strictEqual(neg.pass, false);
  assert.strictEqual(neg.failed[0].class, 'unclear_description');

  const ok = exam.gradeAnswer('node x --a', [
    { re: '--a', flags: 'i', not: false, class: 'unclear_description' },
  ]);
  assert.strictEqual(ok.pass, true);
  assert.deepStrictEqual(ok.failed, []);

  const miss = exam.gradeAnswer('node x', [
    { re: '--a', flags: '', not: false, class: 'error_without_next_step' },
  ]);
  assert.strictEqual(miss.pass, false);
  assert.strictEqual(miss.failed[0].class, 'error_without_next_step');
  assert.strictEqual(miss.failed[0].re, '--a');

  const banned = exam.gradeAnswer('node x --force', [
    { re: '--force', flags: '', not: true, class: 'inconsistent_param_names' },
  ]);
  assert.strictEqual(banned.pass, false);
  assert.strictEqual(banned.failed[0].class, 'inconsistent_param_names');

  const allowed = exam.gradeAnswer('node x --a', [
    { re: '--force', flags: '', not: true, class: 'inconsistent_param_names' },
  ]);
  assert.strictEqual(allowed.pass, true);
});

function writeFixture(dir, questions) {
  const p = path.join(dir, 'fixture.json');
  const data = {
    schema: 'tool-exam-fixture/1',
    tools: [
      {
        name: 'x',
        help_cmd: ['node', '-e', "console.log('usage: x --a')"],
        questions,
      },
    ],
  };
  fs.writeFileSync(p, JSON.stringify(data));
  return p;
}

function writeStub(dir, name, payload) {
  const p = path.join(dir, name);
  const body = [
    '#!/bin/bash',
    'cat >/dev/null',
    "cat <<'ENDJSON'",
    JSON.stringify(payload),
    'ENDJSON',
    '',
  ].join('\n');
  fs.writeFileSync(p, body);
  fs.chmodSync(p, 0o755);
  return p;
}

function fenced(command) {
  return 'UNIQUE_MODEL_PROSE_zz\n' + BT + 'sh\n' + command + '\n' + BT + '\n';
}

const oneQ = [
  {
    id: 'q1',
    prompt: 'show help flag a',
    rules: [{ re: 'node', flags: '', not: false, class: 'unclear_description' }],
  },
];

test('runExam tokens are the usage sum and full model text is not stored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-test-'));
  try {
    const usage = {
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 4,
    };
    const stub = writeStub(dir, 'runner.sh', {
      result: fenced('node -e true'),
      usage,
      total_cost_usd: 0.01,
    });
    const fixture = writeFixture(dir, oneQ);
    const out = path.join(dir, 'out');
    const { outPath, result } = exam.runExam({
      model: 'stub',
      fixture,
      out,
      runner: stub,
      costCapUsd: 0.5,
      noSeed: true,
    });
    const raw = fs.readFileSync(outPath, 'utf8');
    assert.strictEqual(result.questions[0].tokens, 37);
    assert.strictEqual(result.totals.tokens_total, 37);
    assert.strictEqual(result.per_tool.x.tokens_per_question, 37);
    assert.strictEqual(result.per_tool.x.mean_attempts, 1);
    assert.strictEqual(result.questions[0].command, 'node -e true');
    assert.strictEqual(result.questions[0].pass, true);
    assert.ok(!raw.includes('UNIQUE_MODEL_PROSE_zz'));
    assert.ok(!Object.prototype.hasOwnProperty.call(result.questions[0], 'result'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runExam missing usage records tokens null and no_usage', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-test-'));
  try {
    const stub = writeStub(dir, 'runner.sh', {
      result: fenced('node -e true'),
      total_cost_usd: 0.01,
    });
    const fixture = writeFixture(dir, oneQ);
    const { outPath, result } = exam.runExam({
      model: 'stub',
      fixture,
      out: path.join(dir, 'out'),
      runner: stub,
      costCapUsd: 0.5,
      noSeed: true,
    });
    const raw = fs.readFileSync(outPath, 'utf8');
    assert.strictEqual(result.questions[0].tokens, null);
    assert.strictEqual(result.questions[0].error, 'no_usage');
    assert.strictEqual(result.totals.tokens_total, 0);
    assert.ok(!raw.includes('UNIQUE_MODEL_PROSE_zz'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runExam cost cap stops after the first question', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-test-'));
  try {
    const usage = {
      input_tokens: 1,
      output_tokens: 1,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    const stub = writeStub(dir, 'runner.sh', {
      result: fenced('node -e true'),
      usage,
      total_cost_usd: 1.0,
    });
    const fixture = writeFixture(dir, [
      oneQ[0],
      {
        id: 'q2',
        prompt: 'again',
        rules: [{ re: 'node', flags: '', not: false, class: 'unclear_description' }],
      },
    ]);
    const { result } = exam.runExam({
      model: 'stub',
      fixture,
      out: path.join(dir, 'out'),
      runner: stub,
      costCapUsd: 0.5,
      noSeed: true,
    });
    assert.strictEqual(result.stopped_at_cap, true);
    assert.strictEqual(result.cost_usd, 1);
    assert.strictEqual(result.questions.length, 2);
    assert.strictEqual(result.questions[0].tokens, 2);
    assert.strictEqual(result.questions[0].not_run, undefined);
    assert.strictEqual(result.questions[1].not_run, true);
    assert.strictEqual(result.questions[1].id, 'q2');
    assert.strictEqual(result.totals.n, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runExam missing total_cost_usd fails closed: no further live calls', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-test-'));
  try {
    const usage = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const stub = writeStub(dir, 'runner.sh', { result: fenced('node -e true'), usage });
    const q2 = { id: 'q2', prompt: 'again', rules: [{ re: 'node', flags: '', not: false, class: 'unclear_description' }] };
    const fixture = writeFixture(dir, [oneQ[0], q2]);
    const { result } = exam.runExam({ model: 'stub', fixture, out: path.join(dir, 'out'), runner: stub, costCapUsd: 0.5, noSeed: true });
    assert.strictEqual(result.stopped_at_cap, true);
    assert.strictEqual(result.questions[0].cost_unknown, true);
    assert.strictEqual(result.cost_unknown, true);
    assert.ok(result.cost_usd < 0.5);
    assert.strictEqual(result.questions[1].not_run, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runExam --answers grades even when the tool help cannot be captured', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'te-ans-'));
  try {
    const fx = path.join(d, 'f.json');
    fs.writeFileSync(fx, JSON.stringify({ schema: 'tool-exam-fixture/1', tools: [{ name: 't', help_cmd: ['/nonexistent-tool-xyz', '--help'], questions: [
      { id: 'q1', prompt: 'p', rules: [{ re: 'x --a', class: 'unclear_description' }] }] }] }));
    const ans = path.join(d, 'a.json');
    fs.writeFileSync(ans, JSON.stringify({ q1: { text: 'x --a', tokens: 5 } }));
    const r = exam.runExam({ model: 'm', fixture: fx, out: d, answers: ans });
    assert.strictEqual(r.result.totals.correct, 1);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('runExam a failed model call stops further paid calls (cost unknown)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-exam-test-'));
  try {
    const stub = path.join(dir, 'bad.sh');
    fs.writeFileSync(stub, '#!/bin/sh\ncat >/dev/null\nexit 3\n', { mode: 0o755 });
    const q2 = { id: 'q2', prompt: 'again', rules: [{ re: 'node', flags: '', not: false, class: 'unclear_description' }] };
    const fixture = writeFixture(dir, [oneQ[0], q2]);
    const { result } = exam.runExam({ model: 'stub', fixture, out: path.join(dir, 'out'), runner: stub, costCapUsd: 0.5, noSeed: true });
    assert.strictEqual(result.questions[0].cost_unknown, true);
    assert.strictEqual(result.cost_unknown, true);
    assert.ok(result.cost_usd < 0.5);
    assert.strictEqual(result.questions[1].not_run, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('captureHelp skips a help command that exits nonzero even with output', () => {
  const r = exam.captureHelp({ help_cmd: ['sh', '-c', 'echo usage; exit 2'] });
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(exam.captureHelp({ help_cmd: ['sh', '-c', 'echo usage'] }).skipped, false);
});

test('od-1 rules: --not-authorized without a value fails, with a value passes', () => {
  const fx = exam.loadFixture(path.join(__dirname, 'fixtures/tool-exam/questions.json'));
  const q = fx.tools.find((x) => x.name === 'open-decision').questions.find((x) => x.id === 'od-1');
  const base = "node scripts/open-decision.js open --category money --question 'Buy a second GPU?' --option A --option B --recommendation A --why cheaper --executor ns/courier/member";
  assert.strictEqual(exam.gradeAnswer(base + ' --not-authorized "outside grant"', q.rules).pass, true);
  assert.strictEqual(exam.gradeAnswer(base + ' --not-authorized', q.rules).pass, false);
  assert.strictEqual(exam.gradeAnswer(base + ' --not-authorized --irreversible', q.rules).pass, false);
});

test('runExam --answers grades offline, takes tokens only from the answers usage figure', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'te-ans-'));
  const fx = path.join(d, 'f.json');
  fs.writeFileSync(fx, JSON.stringify({ schema: 'tool-exam-fixture/1', tools: [{ name: 't', help_cmd: ['node', '-e', "console.log('usage: x --a')"], questions: [
    { id: 'q1', prompt: 'p', rules: [{ re: 'x --a', class: 'unclear_description' }] },
    { id: 'q2', prompt: 'p', rules: [{ re: 'x --b', class: 'inconsistent_param_names' }] }] }] }));
  const ans = path.join(d, 'a.json');
  fs.writeFileSync(ans, JSON.stringify({ q1: { text: '```sh\nx --a\n```', tokens: 100 }, q2: { text: 'x --a', tokens: 50 } }));
  const r = exam.runExam({ model: 'm', fixture: fx, out: d, answers: ans });
  assert.strictEqual(r.result.totals.correct, 1);
  assert.strictEqual(r.result.totals.tokens_total, 150);
  assert.strictEqual(r.result.per_tool.t.error_classes.inconsistent_param_names, 1);
  const dump = path.join(d, 'dump');
  exam.runExam({ model: 'm', fixture: fx, out: d, dumpPrompts: dump });
  assert.ok(fs.readFileSync(path.join(dump, 'q1.md'), 'utf8').includes('usage: x --a'));
});

test('childEnv keeps sandbox HOME and forwards only auth hints', () => {
  const e = exam.childEnv('/sb', { PATH: '/p', HOME: '/real', CLAUDE_CONFIG_DIR: '/cfg', CLAUDE_CODE_OAUTH_TOKEN: 't', SECRET_X: 'y' });
  assert.strictEqual(e.HOME, '/sb');
  assert.strictEqual(e.CLAUDE_CONFIG_DIR, '/cfg');
  assert.strictEqual(e.CLAUDE_CODE_OAUTH_TOKEN, 't');
  assert.strictEqual(e.SECRET_X, undefined);
});
