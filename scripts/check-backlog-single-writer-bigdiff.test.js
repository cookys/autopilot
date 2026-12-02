'use strict';
// A merge that renames thousands of files (3.0.0 relayout P2) makes `git diff --name-only -z` larger than
// spawnSync's default 1 MiB buffer; the gate then died with "git diff failed:" and blocked the merge.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GATE = path.join(__dirname, 'check-backlog-single-writer.js');

test('a range diff over 1 MiB of file names does not make the gate fail', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bsw-big-'));
  const sh = (a) => spawnSync('git', ['-C', d, '-c', 'user.email=dev@autopilot-team.dev', '-c', 'user.name=dev', ...a], { encoding: 'utf8' });
  sh(['init', '-q', '-b', 'main']);
  fs.mkdirSync(path.join(d, '.hippo'));
  fs.writeFileSync(path.join(d, '.hippo', 'repo.toml'), '');
  fs.writeFileSync(path.join(d, 'a.txt'), 'x\n');
  sh(['add', '-A']); sh(['commit', '-q', '-m', 'base']);
  const dir = path.join(d, 'x'.repeat(40));
  fs.mkdirSync(dir);
  for (let i = 0; i < 9000; i++) fs.writeFileSync(path.join(dir, `${'y'.repeat(100)}-${i}.txt`), 'z\n');
  sh(['add', '-A']); sh(['commit', '-q', '-m', 'many']);
  const r = spawnSync('node', [GATE, '--range', 'HEAD~1..HEAD', '--target', d], { encoding: 'utf8' });
  assert.ok(!/git diff failed/.test(r.stderr + r.stdout), r.stderr + r.stdout);
  fs.rmSync(d, { recursive: true, force: true });
});
