'use strict';

// Tests for the CHANGELOG.md union-merge rule in .gitattributes: when two branches each add
// their own line under "## Unreleased", `git merge` keeps both lines instead of conflicting.
// Run: node --test scripts/tests/changelog-union.test.js
//
// Each case builds a throwaway repo under mkdtempSync(...'changelog-union-') seeded with the
// real .gitattributes of this repo (read-only copy), so the attribute under test is the shipped
// one. Negative control (case 2): the same scenario with the CHANGELOG line removed from the
// .gitattributes copy must conflict (non-zero exit, markers in the file) — case 1 is green
// because of the attribute, not by luck.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
// Flags every git call in this file carries: throwaway identity, host hooks never run.
const GIT_ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=/dev/null'];

const BASE_CHANGELOG = '# Changelog\n\n## Unreleased\n\n## 3.0.0-alpha.14\n- archived entry\n';
const LINE_A = '- branch-a entry under Unreleased';
const LINE_B = '- branch-b entry under Unreleased';

function git(cwd, args) {
  return spawnSync('git', [...GIT_ID, '-C', cwd, ...args], { encoding: 'utf8', timeout: 60000 });
}

function mustGit(cwd, args) {
  const r = git(cwd, args);
  assert.strictEqual(r.status, 0, `git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r;
}

// Throwaway repo: base CHANGELOG, two branches each adding their own line right under
// "## Unreleased", then the two branches merged. keepUnionAttr=false strips the CHANGELOG
// line from the .gitattributes copy (negative control). Returns the merge result.
function buildRepo(dir, keepUnionAttr) {
  const attr = fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8');
  fs.writeFileSync(
    path.join(dir, '.gitattributes'),
    keepUnionAttr ? attr : attr.split('\n').filter((l) => !l.startsWith('CHANGELOG.md')).join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), BASE_CHANGELOG);
  mustGit(dir, ['init', '-q']);
  mustGit(dir, ['add', '-A']);
  mustGit(dir, ['commit', '-qm', 'base']);
  mustGit(dir, ['branch', 'feat-a']);
  mustGit(dir, ['branch', 'feat-b']);
  for (const [branch, line] of [
    ['feat-a', LINE_A],
    ['feat-b', LINE_B],
  ]) {
    mustGit(dir, ['checkout', '-q', branch]);
    const p = path.join(dir, 'CHANGELOG.md');
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('## Unreleased\n', `## Unreleased\n${line}\n`));
    mustGit(dir, ['add', '-A']);
    mustGit(dir, ['commit', '-qm', line]);
  }
  mustGit(dir, ['checkout', '-q', 'feat-a']);
  return git(dir, ['merge', '--no-edit', 'feat-b']);
}

function changelogLines(dir) {
  return fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8').split('\n');
}

test('union merge keeps both branches\' lines under ## Unreleased', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-union-'));
  try {
    const merge = buildRepo(dir, true);
    assert.strictEqual(
      merge.status,
      0,
      `merge should succeed with merge=union: ${(merge.stderr || merge.stdout || '').trim()}`,
    );
    const lines = changelogLines(dir);
    assert.strictEqual(lines.filter((l) => l === LINE_A).length, 1, 'branch-a line appears exactly once');
    assert.strictEqual(lines.filter((l) => l === LINE_B).length, 1, 'branch-b line appears exactly once');
    for (const marker of ['<<<<<<<', '=======', '>>>>>>>']) {
      assert.ok(!lines.some((l) => l.startsWith(marker)), `no line starts with ${marker}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('control: without the CHANGELOG line in .gitattributes the same merge conflicts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'changelog-union-'));
  try {
    const merge = buildRepo(dir, false);
    assert.notStrictEqual(merge.status, 0, 'merge without merge=union must conflict');
    const lines = changelogLines(dir);
    assert.ok(lines.some((l) => l.startsWith('<<<<<<<')), 'the conflict really lands in CHANGELOG.md');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});