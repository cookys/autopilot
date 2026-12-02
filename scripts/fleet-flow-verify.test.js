'use strict';
require('./lib/test-git-env.js');

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { build } = require('../hooks/tests/fixtures/fleet-flow/build.js');
const { parseSizeTag } = require('./lib/work-order-plan');

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '../hooks/tests/fixtures/fleet-flow/cases.json'), 'utf8'));
const tags = JSON.parse(fs.readFileSync(path.join(__dirname, '../hooks/tests/fixtures/fleet-flow/size-tags.json'), 'utf8'));

function gitOut(repo, args) {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  const r = spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
}

function argOf(argv, name) {
  return argv[argv.indexOf(name) + 1];
}

for (const c of cases.cases) {
  test(c.name, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffv-'));
    try {
      const built = build(c.name, dir);
      const repo = argOf(built.argv, '--repo');
      const head = gitOut(repo, ['rev-parse', 'HEAD']);
      const porcelain = gitOut(repo, ['status', '--porcelain']);
      const r = spawnSync(process.execPath, [path.join(__dirname, 'fleet-flow-verify.js'), ...built.argv], {
        encoding: 'utf8',
        env: { ...process.env, ...built.env },
        maxBuffer: 32 << 20,
      });
      assert.equal(r.status, built.expect.exit);
      const j = JSON.parse(r.stdout);
      assert.equal(j.schema, 'autopilot.fleet-flow-verdict/1');
      assert.equal(j.task, 'T-1');
      assert.equal(j.mode, built.argv.includes('--merge') ? 'finish' : 'pre-merge');
      assert.equal(j.allowed, built.expect.allowed);
      assert.equal(j.rows.length, 8);
      assert.ok(j.plan_blob === null || /^[0-9a-f]{64}$/.test(j.plan_blob));
      const noted = j.rows.filter((row) => row.status === 'fail' || row.status === 'warn');
      assert.equal(j.findings.length, noted.length);
      for (const [k, v] of Object.entries(built.expect.rows)) {
        const row = j.rows.find((x) => x.row === Number(k));
        assert.equal(row.status, v[0]);
        assert.equal(row.code, v[1]);
      }
      assert.equal(gitOut(repo, ['rev-parse', 'HEAD']), head);
      assert.equal(gitOut(repo, ['status', '--porcelain']), porcelain);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('size tags', () => {
  for (const row of tags) {
    const got = parseSizeTag(row.title);
    if (typeof got === 'string' || got == null) {
      assert.equal(got ?? null, row.size);
      assert.equal(row.bug, false);
      assert.equal(row.urgent, false);
    } else {
      assert.equal(got.size ?? null, row.size);
      assert.equal(!!got.bug, row.bug);
      assert.equal(!!got.urgent, row.urgent);
    }
  }
});
