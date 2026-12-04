'use strict';
// PM 01M8TEEK5D: unset engine → implementer (and --tree) is grok-4.7 low;
// foreman is sonnet 5.5. --model stays a data-class probe. A project row still wins.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const RESOLVE = path.join(ROOT, 'scripts', 'resolve-dispatch.sh');

function run(args, extraEnv = {}) {
  const out = execFileSync('bash', [RESOLVE, ...args], {
    cwd: ROOT,
    env: { ...process.env, AUTOPILOT_POOL_MECH_ROUTE: '0', ...extraEnv },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('unset engine: implementer and --tree resolve to grok-4.7 low', () => {
  for (const args of [['--role', 'implementer'], ['--role', 'implementer', '--tree']]) {
    const got = run(args);
    assert.match(got.model, /grok-4\.7/, args.join(' '));
    assert.equal(got.source, 'default');
    if (Object.prototype.hasOwnProperty.call(got, 'effort')) assert.equal(got.effort, 'low');
  }
});

test('unset engine: foreman resolves to sonnet 5.5', () => {
  const got = run(['--role', 'foreman']);
  assert.match(got.model, /sonnet/);
  assert.match(got.model, /5\.5|5-5/);
  assert.equal(got.source, 'default');
});

test('--model probe does not replace the resolved engine', () => {
  const got = run(['--role', 'implementer', '--model', 'opus']);
  assert.match(got.model, /grok-4\.7/);
  assert.equal(got.source, 'default');
  assert.notEqual(got.model, 'opus');
});

test('project override still wins over the implementer default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-ov-'));
  const file = path.join(dir, 'routing.md');
  fs.writeFileSync(file, '| Role | Model | Mode |\n|------|-------|------|\n| implementer | opus | plan |\n');
  try {
    const got = run(['--role', 'implementer'], { MODEL_ROUTING_CONFIG_OVERRIDE: file });
    assert.equal(got.model, 'opus');
    assert.equal(got.mode, 'plan');
    assert.equal(got.source, 'project');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
