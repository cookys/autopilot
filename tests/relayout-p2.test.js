'use strict';
// relayout-p2.js: runs only against temp fixture trees; the real repo is never touched.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const TOOL = path.resolve(process.env.RELAYOUT_P2_JS || path.join(__dirname, '../tools/migrate/relayout-p2.js'));
const KEEP_FILE = 'docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json';

function fixture(extra = []) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp2-'));
  const files = ['docs/plans/evidence/2026-10-01-x/a.json', 'docs/plans/evidence/2026-10-01-x/sub/b.log',
    'docs/plans/_archive/2026/08/evidence/2026-08-16-y/c.md', 'docs/projects/_archive/2026/08/2026-08-04-z/evidence/d.json',
    KEEP_FILE, 'docs/plans/2026-10-01-x.md', 'README.md', ...extra];
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), 'x ' + f + '\n'); }
  const g = (...a) => execFileSync('git', ['-C', d, ...a], { stdio: 'pipe' });
  g('init', '-q'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base');
  return d;
}
const run = (d, ...a) => spawnSync('node', [TOOL, '--root', d, ...a], { encoding: 'utf8' });
const status = (d) => execFileSync('git', ['-C', d, 'status', '--porcelain'], { encoding: 'utf8' });

// dry run: prints the list, moves nothing
{
  const d = fixture();
  const r = run(d, '--list');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /docs\/plans\/evidence\/2026-10-01-x\/a\.json -> evidence\/2026-10-01-x\/a\.json/);
  assert.match(r.stdout, /-> evidence\/_archive\/plans\/2026\/08\/2026-08-16-y\/c\.md/);
  assert.match(r.stdout, /-> evidence\/_archive\/projects\/2026\/08\/2026-08-04-z\/d\.json/);
  assert.match(r.stdout, /KEEP docs\/projects\/_archive\/2026\/08\/2026-08-04-platform-capability/);
  assert.match(r.stdout, /summary: moves=4 keep=1 problems=0/);
  assert.equal(status(d), '', 'dry run changed the tree');
}
// apply moves, second apply is a no-op
{
  const d = fixture();
  const r = run(d, '--apply');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(fs.existsSync(path.join(d, 'evidence/2026-10-01-x/sub/b.log')));
  assert.equal(execFileSync('git', ['-C', d, 'ls-files', 'docs/plans/evidence']).toString(), '');
  assert.ok(fs.existsSync(path.join(d, KEEP_FILE)), 'D9.7 receipt must stay');
  assert.ok(fs.existsSync(path.join(d, 'docs/plans/2026-10-01-x.md')));
  const before = status(d);
  const r2 = run(d, '--apply');
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /already migrated/);
  assert.equal(status(d), before, 're-run changed the tree');
}
// negative control: wrong layouts are reported, not moved
for (const [label, extra, kind] of [
  ['evidence segment in an unclaimed place', ['docs/guide/evidence/stray.json'], 'wrong-layout'],
  ['destination already present', ['evidence/2026-10-01-x/a.json'], 'dest-exists'],
]) {
  const d = fixture(extra);
  const r = run(d, '--apply');
  assert.equal(r.status, 1, label + '\n' + r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp('PROBLEM ' + kind), label);
  assert.match(r.stderr, /apply refused/, label);
  assert.ok(fs.existsSync(path.join(d, 'docs/plans/evidence/2026-10-01-x/a.json')), label + ': a file was moved');
  assert.equal(status(d), '', label + ': tree changed');
  assert.equal(run(d).status, 1, label + ': dry run must also flag it');
}
// bad input
assert.equal(spawnSync('node', [TOOL, '--bogus'], { encoding: 'utf8' }).status, 2);
console.log('relayout-p2: all passed');
