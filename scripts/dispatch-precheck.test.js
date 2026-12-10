'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  runPrecheck,
  parseScope,
  SIBLING_REF_WARNING,
  MERGE_WORKAROUND,
  MISSION_REMEDY,
} = require('./dispatch-precheck.js');

const SCRIPT = path.join(__dirname, 'dispatch-precheck.js');

function plansWith(scopePaths) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-plans-'));
  const listed = scopePaths.map((p) => p).join(', ');
  fs.writeFileSync(path.join(dir, 'plan.md'), [
    '```yaml',
    'scope:',
    `  - { id: P6, repo: autopilot, paths: [${listed}] }`,
    '```',
    '',
  ].join('\n'));
  return dir;
}

test('mission enforce names both remedies and does not fire when a path is chosen', () => {
  const refused = runPrecheck({ missionMode: 'enforce' });
  assert.equal(refused.ok, false);
  assert.equal(refused.block.code, 'mission_enforce');
  assert.match(refused.block.message, /--campaign <id>/);
  assert.match(refused.block.message, /--no-campaign/);
  assert.equal(MISSION_REMEDY.includes('--campaign <id>'), true);
  assert.equal(runPrecheck({ missionMode: 'enforce', noCampaign: true }).ok, true);
  assert.equal(runPrecheck({ missionMode: 'enforce', campaign: 'campaign-v1-abc' }).ok, true);
  assert.equal(runPrecheck({ missionMode: 'off' }).block, null);
  assert.equal(runPrecheck({ missionMode: 'shadow' }).block, null);
});

test('another worktree warns that a ref move voids the round and does not block', () => {
  const hit = runPrecheck({ worktreeCount: 2, missionMode: 'off' });
  assert.equal(hit.ok, true);
  assert.equal(hit.sibling_ref_warning, SIBLING_REF_WARNING);
  assert.ok(hit.warnings.includes(SIBLING_REF_WARNING));
  const one = runPrecheck({ worktreeCount: 1, missionMode: 'off' });
  assert.equal(one.sibling_ref_warning, null);
});

test('merge -F workaround is the documented no-commit then commit -F path', () => {
  const result = runPrecheck({ missionMode: 'off' });
  assert.match(result.merge_workaround, /merge --no-commit/);
  assert.match(result.merge_workaround, /commit -F/);
  assert.equal(result.merge_workaround, MERGE_WORKAROUND);
  assert.equal(result.warnings.includes(MERGE_WORKAROUND), false);
});

test('managed path without a scope plan warns and does not block; a covering plan is quiet', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-empty-'));
  const missing = runPrecheck({
    missionMode: 'off',
    plansDir: empty,
    paths: ['scripts/dispatch-precheck.js'],
  });
  assert.equal(missing.ok, true);
  assert.ok(missing.warnings.some((w) => w.includes('缺計畫檔') && w.includes('scripts/dispatch-precheck.js') && w.includes('不擋')));
  const covered = runPrecheck({
    missionMode: 'off',
    plansDir: plansWith(['scripts/dispatch-precheck.js']),
    paths: ['scripts/dispatch-precheck.js'],
  });
  assert.equal(covered.warnings.some((w) => w.includes('缺計畫檔')), false);
  const testFile = runPrecheck({
    missionMode: 'off',
    plansDir: empty,
    paths: ['scripts/dispatch-precheck.test.js'],
  });
  assert.equal(testFile.warnings.some((w) => w.includes('缺計畫檔')), false);
});

test('S without --timeout warns and applies 20m high, never silent 9m', () => {
  const result = runPrecheck({ missionMode: 'off', size: 'S', runner: 'grok' });
  assert.equal(result.ok, true);
  assert.equal(result.timeout_applied, true);
  assert.equal(result.timeout, '20m');
  assert.equal(result.effort, 'high');
  assert.equal(result.effort_applied, true);
  assert.ok(result.warnings.some((w) => w.includes('9m') && w.includes('20m')));
});

test('XS keeps 9m with no size warning; an explicit timeout is left alone', () => {
  const xs = runPrecheck({ missionMode: 'off', size: 'XS', runner: 'agy' });
  assert.equal(xs.timeout, '9m');
  assert.equal(xs.timeout_applied, false);
  assert.equal(xs.warnings.some((w) => w.includes('9m')), false);
  assert.equal(xs.block, null);
  const pinned = runPrecheck({
    missionMode: 'off', size: 'S', timeoutSupplied: true, timeout: '9m', runner: 'grok',
  });
  assert.equal(pinned.timeout_applied, false);
  assert.equal(pinned.timeout, '9m');
  assert.equal(pinned.effort_applied, false);
});

test('M on neon is refused; M on another runner gets 45m; L is split first', () => {
  const neon = runPrecheck({ missionMode: 'off', size: 'M', runner: 'agy' });
  assert.equal(neon.ok, false);
  assert.equal(neon.block.code, 'neon_size');
  assert.match(neon.block.message, /不派 neon/);
  assert.match(neon.block.message, /拆成 S/);
  const grok = runPrecheck({ missionMode: 'off', size: 'M', runner: 'grok' });
  assert.equal(grok.ok, true);
  assert.equal(grok.timeout, '45m');
  assert.equal(grok.effort, 'high');
  const large = runPrecheck({ missionMode: 'off', size: 'L', runner: 'grok' });
  assert.equal(large.block.code, 'size_split');
  assert.match(large.block.message, /先拆/);
  const xl = runPrecheck({ missionMode: 'off', size: 'XL', runner: 'codex' });
  assert.equal(xl.block.code, 'size_split');
});

test('a small-tool brief records review cap 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-rec-'));
  const record = path.join(dir, 'run.json');
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(brief, 'Size: S\nTool-Class: 小工具\nScope: docs/readme.md\n');
  const ran = spawnSync(process.execPath, [
    SCRIPT,
    '--brief', brief,
    '--mission-mode', 'off',
    '--runner', 'grok',
    '--record-out', record,
    '--plans-dir', dir,
  ], { encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  const out = JSON.parse(ran.stdout);
  assert.equal(out.review_cap, 2);
  assert.equal(out.timeout, '20m');
  assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).review_cap, 2);
  const plain = runPrecheck({ missionMode: 'off', briefText: 'Size: XS\n' });
  assert.equal(plain.review_cap, null);
});

test('scope parser reads the phase paths list', () => {
  const items = parseScope('```yaml\nscope:\n  - { id: P6, repo: autopilot, paths: [scripts/a.js, scripts/b.js] }\n```\n');
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].paths, ['scripts/a.js', 'scripts/b.js']);
});
