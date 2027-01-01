'use strict';
require('./test-tmp').isolateTmp('dc-');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build, main } = require('./dispatch-command.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'disp-cmd-'));
const brief = path.join(tmp, 'brief.md');
fs.writeFileSync(brief, 'Lane: autopilot\nTask: x\n');

function withStderr(fn) {
  const chunks = [];
  const orig = process.stderr.write;
  process.stderr.write = (s) => { chunks.push(String(s)); return true; };
  try { return { code: fn(), stderr: chunks.join('') }; }
  finally { process.stderr.write = orig; }
}

const json = (extra) => JSON.stringify({ role: 'implementer', ...extra });

test('build keeps a well-formed runner, endpoint, and model', () => {
  const out = build({ json: json({ runner: 'cc-shim', endpoint: 'minimax', model: 'MiniMax-M3' }), promptFile: brief, branch: 'feat/ok', repoDir: tmp });
  assert.match(out.command, /--runner cc-shim --endpoint minimax --model MiniMax-M3$/);
});

test('build throws when runner, endpoint, or model is present but not an allowlisted string', () => {
  for (const extra of [
    { runner: 'grok:fast' },
    { endpoint: 'minimax:west' },
    { model: 'org/model:tag' },
    { model: '-flash' },
    { runner: 1 },
    { endpoint: { id: 'minimax' } },
    { model: ['MiniMax-M3'] },
  ]) {
    assert.throws(() => build({ json: json(extra), promptFile: brief, branch: 'feat/ok', repoDir: tmp }), /unsafe/, JSON.stringify(extra));
  }
});

test('SAFE rejects a leading dash on branch and prompt-file paths', () => {
  assert.throws(() => build({ json: json({}), promptFile: brief, branch: '-rf', repoDir: tmp }), /unsafe branch/);
  assert.throws(() => build({ json: json({}), promptFile: '-brief.md', branch: 'feat/ok', repoDir: tmp }), /unsafe prompt file/);
  const out = build({ json: json({}), promptFile: 'briefs/task.md', branch: 'feat/ok-name', repoDir: tmp });
  assert.match(out.command, /--branch feat\/ok-name --no-campaign --prompt-file briefs\/task\.md$/);
});

test('main returns 2 for an unknown flag or a flag with no value', () => {
  const missing = withStderr(() => main(['--json', json({}), '--prompt-file']));
  assert.strictEqual(missing.code, 2);
  assert.match(missing.stderr, /dispatch-command/);
  const unknown = withStderr(() => main(['--json', json({}), '--prompt', brief]));
  assert.strictEqual(unknown.code, 2);
  assert.match(unknown.stderr, /dispatch-command/);
  const shifted = withStderr(() => main(['--bogus', '--json', json({}), '--prompt-file', brief]));
  assert.strictEqual(shifted.code, 2);
});
