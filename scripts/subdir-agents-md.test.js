'use strict';
// scripts/lib/subdir-agents-md.js: prepend "read <subdir>/AGENTS.md first" to a
// dispatch brief when its scope touches a subdirectory that ships an AGENTS.md
// (BL-0387). Run: node --test scripts/subdir-agents-md.test.js < /dev/null
require('./lib/test-tmp').isolateTmp('sam-');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const TOOL = path.join(__dirname, 'lib', 'subdir-agents-md.js');
const LIB = require(path.join(__dirname, 'lib', 'subdir-agents-md.js'));

function mkrepo(dirs) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'subdir-agents-md-'));
  for (const d of dirs) {
    fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, d, 'AGENTS.md'), '# subdir rules\n');
  }
  return repo;
}

function runTool(repo, briefText) {
  const brief = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'subdir-agents-md-brief-')), 'brief.txt');
  const out = brief + '.out';
  fs.writeFileSync(brief, briefText);
  const stdout = execFileSync(process.execPath, [TOOL, '--repo-root', repo, '--prompt-file', brief, '--out', out], { encoding: 'utf8' });
  return { result: JSON.parse(stdout.trim().split('\n').pop()), out: fs.readFileSync(out, 'utf8') };
}

test('negative control: scripts/ scope without the line gets it prepended', () => {
  const repo = mkrepo(['scripts']);
  const { result, out } = runTool(repo, 'Fix scripts/foo.sh\n');
  assert.equal(result.changed, true);
  assert.deepEqual(result.subdirs, ['scripts']);
  assert.ok(out.startsWith('Read scripts/AGENTS.md first'), out);
  assert.ok(out.includes('Fix scripts/foo.sh'));
});

test('no scope touch: brief is byte-identical', () => {
  const repo = mkrepo(['scripts']);
  const { result, out } = runTool(repo, 'Write a haiku about autumn.\n');
  assert.equal(result.changed, false);
  assert.equal(out, 'Write a haiku about autumn.\n');
});

test('already carrying the line: not duplicated', () => {
  const repo = mkrepo(['scripts']);
  const brief = 'Read scripts/AGENTS.md first\nFix scripts/foo.sh\n';
  const { result, out } = runTool(repo, brief);
  assert.equal(result.changed, false);
  assert.equal(out, brief);
});

test('directory without AGENTS.md is ignored', () => {
  const repo = mkrepo(['scripts']);
  fs.mkdirSync(path.join(repo, 'plain'), { recursive: true });
  const { result, out } = runTool(repo, 'Touch plain/thing.txt\n');
  assert.equal(result.changed, false);
  assert.equal(out, 'Touch plain/thing.txt\n');
});

test('dispatch-author.sh wires the prepend for codex/agy before the wrap', () => {
  const src = fs.readFileSync(path.join(__dirname, 'dispatch-author.sh'), 'utf8');
  const call = src.indexOf('lib/subdir-agents-md.js');
  assert.ok(call > 0, 'dispatch-author.sh calls subdir-agents-md.js');
  assert.ok(call < src.indexOf('PROMPT_FILE_ORIG="$PROMPT_FILE"'), 'prepend runs before the author wrap');
  assert.ok(src.includes('"$RUNNER" = "codex"'), 'gated to codex');
  assert.ok(src.includes('"$RUNNER" = "agy"'), 'gated to agy');
});

test('computePrepend handles multiple subdirs in stable order', () => {
  const repo = mkrepo(['skills', 'scripts']);
  const { lines, subdirs } = LIB.computePrepend('Edit skills/x.md and scripts/y.sh\n', repo);
  assert.deepEqual(subdirs, ['scripts', 'skills']);
  assert.deepEqual(lines, ['Read scripts/AGENTS.md first', 'Read skills/AGENTS.md first']);
});
