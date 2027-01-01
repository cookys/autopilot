'use strict';
require('./lib/test-tmp').isolateTmp('dp-');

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

const HETERO = path.join(__dirname, 'dispatch-hetero.sh');

function heteroLines() {
  return fs.readFileSync(HETERO, 'utf8').split('\n');
}

function sliceBetween(startPred, endPred) {
  const lines = heteroLines();
  const start = lines.findIndex(startPred);
  const end = lines.findIndex((line, i) => i > start && endPred(line));
  assert.ok(start >= 0 && end > start, `slice ${start}..${end}`);
  return lines.slice(start, end).join('\n');
}

function bash(script, extra) {
  return spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    cwd: extra && extra.cwd,
    env: { ...process.env, ...(extra && extra.env) },
  });
}

test('precheck invocation keeps a non-zero exit under set -e and keeps the remedy', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-node-'));
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho \'remedy: pass --campaign\' >&2\nexit 2\n');
  fs.chmodSync(path.join(bin, 'node'), 0o755);
  const body = sliceBetween(
    (l) => l.includes('_pc_json="$(mktemp'),
    (l) => l.includes('if [ "$_pc_rc" -eq 2 ]'),
  );
  const ran = bash([
    'set -e',
    '_pc_args=()',
    body,
    'echo "RC:${_pc_rc}"',
    'echo "ERR:$(cat "$_pc_err")"',
  ].join('\n'), {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      AUTOPILOT_ACCOUNTS_DIR: process.env.AUTOPILOT_ACCOUNTS_DIR || '',
    },
  });
  assert.equal(ran.status, 0, ran.stderr || ran.stdout);
  assert.match(ran.stdout, /RC:2/);
  assert.match(ran.stdout, /remedy: pass --campaign/);
});

test('a relative git-common-dir is resolved against PWD, including a bare repo', () => {
  const body = sliceBetween(
    (l) => l.startsWith('_pc_common="$(git rev-parse --git-common-dir'),
    (l) => l.startsWith('_pc_json='),
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-wt-'));
  spawnSync('git', ['init', '-q', root], { encoding: 'utf8' });
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  const fromSub = bash([
    'set -e',
    '_pc_args=()',
    'DISPATCH_RUN_ID=run1',
    body,
    'printf "%s\\n" "$_pc_common"',
  ].join('\n'), { cwd: sub });
  assert.equal(fromSub.status, 0, fromSub.stderr);
  assert.equal(path.resolve(fromSub.stdout.trim()), path.join(root, '.git'));

  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-bare-'));
  spawnSync('git', ['init', '-q', '--bare', bare], { encoding: 'utf8' });
  const fromBare = bash([
    'set -e',
    '_pc_args=()',
    'DISPATCH_RUN_ID=run1',
    body,
    'echo OK',
    'printf "%s\\n" "$_pc_common"',
  ].join('\n'), { cwd: bare });
  assert.equal(fromBare.status, 0, fromBare.stderr);
  assert.match(fromBare.stdout, /^OK\n/);
  assert.equal(path.resolve(bare, fromBare.stdout.split('\n')[1]), path.resolve(bare));
});

test('a missing, broken, or crashing managed-path check fail-opens in one line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precheck-managed-'));
  const missing = path.join(dir, 'nope.json');
  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{');
  const badRe = path.join(dir, 're.json');
  fs.writeFileSync(badRe, JSON.stringify({ managed: ['scripts/'], non_managed_patterns: ['('] }));
  for (const file of [missing, badJson, badRe]) {
    const ran = spawnSync(process.execPath, [
      SCRIPT, '--managed-paths', file, '--size', 'S', '--mission-mode', 'off', '--runner', 'grok',
    ], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stderr);
    const lines = ran.stderr.split('\n').filter(Boolean);
    assert.equal(lines.filter((l) => !l.includes('未帶 --timeout')).length, 1, ran.stderr);
    assert.equal(lines.every((l) => l.startsWith('precheck: ') && !l.includes('    at ')), true, ran.stderr);
    assert.equal(JSON.parse(ran.stdout).timeout, '20m');
    assert.equal(JSON.parse(ran.stdout).ok, true);
  }
  const crashed = runPrecheck({
    missionMode: 'off',
    size: 'S',
    paths: ['scripts/dispatch-precheck.js'],
    plansDir: dir,
    gate: {
      get managed() { throw new Error('check crashed'); },
      nonManaged: [],
    },
  });
  assert.equal(crashed.ok, true);
  assert.equal(crashed.timeout, '20m');
  assert.equal(crashed.logs.length, 1);
  assert.match(crashed.logs[0], /check crashed/);
  assert.equal(crashed.logs[0].includes('\n'), false);
});

test('main fail-opens with one stderr line when a check throws', () => {
  const mod = require('./dispatch-precheck.js');
  const orig = mod.runPrecheck;
  mod.runPrecheck = () => { throw new Error('check crashed\n    at fake'); };
  let err = '';
  const write = process.stderr.write;
  process.stderr.write = (chunk) => { err += chunk; return true; };
  try {
    assert.equal(mod.main(['--size', 'S', '--mission-mode', 'off']), 0);
  } finally {
    process.stderr.write = write;
    mod.runPrecheck = orig;
  }
  assert.equal(err, 'precheck: check crashed\n');
});
