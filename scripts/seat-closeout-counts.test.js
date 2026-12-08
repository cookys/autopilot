'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const now = '2026-11-08T00:00:00Z';
const secret = 'FAKE_PRIVATE_8d17ac';
const header = 'seat days sessions dev-flow finish-flow quality-pipeline hetero-review handoff skill_other subagents dispatch_hetero dispatch_author wt_merge git_merge worktree_add worktree_remove residue_sweep scratch_closeout finish_hygiene reap_dispatch engine_implement_review session_mode_level lines_bad'.split(' ');
const tool = (name, input) => ({ type: 'tool_use', name, input });
const bash = command => tool('Bash', { command });
const row = (content, timestamp = now, type = 'assistant') =>
  JSON.stringify({ type, timestamp, message: { content } });

function fixture(t, files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'fake-closeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, rows] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), rows.join('\n') + '\n');
  }
  return dir;
}

function run(...args) {
  return spawnSync(process.execPath, [path.join(__dirname, 'seat-closeout-counts.js'), ...args],
    { encoding: 'utf8' });
}

test('counts each column and emits only the requested TSV', t => {
  const skills = ['dev-flow', 'finish-flow', 'quality-pipeline', 'hetero-review', 'handoff', 'custom'];
  const commands = ['dispatch-author', 'dispatch-hetero', 'wt-merge', 'git -C fake merge topic',
    'git worktree add fake', 'git worktree remove fake', 'repo-residue-sweep', 'scratch-closeout',
    'finish-hygiene-check', 'reap-dispatch-branches reap-dispatch-worktrees',
    'node bin/autopilot.js engine implement-review --campaign-contract c.json',
    'node scripts/session-mode.js set --level l5 --size XS', 'node scripts/session-mode.js set --new-task --size XS', 'echo ' + secret];
  const dir = fixture(t, {
    'active.jsonl': [row([{ type: 'text', text: secret }, tool('Agent', {}),
      ...skills.map(skill => tool('Skill', { skill: 'autopilot:' + skill })), ...commands.map(bash)],
    '2026-11-01T00:00:00Z'), row([tool('Task', {})], now, 'user'), 'broken json'],
    'old.jsonl': [row([tool('Task', {})], '2026-10-31T23:59:59Z')],
    'future.jsonl': [row([tool('Task', {})], '2026-11-08T00:00:01Z')],
  });
  const data = ['demo', 7, ...Array(21).fill(1)].join('\t');
  for (const withHeader of [false, true]) {
    const result = run('--dir', dir, '--seat', 'demo', '--now', now, ...(withHeader ? ['--header'] : []));
    assert.equal(result.status, 0);
    assert.ok(!result.stdout.includes(secret));
    assert.equal(result.stdout, (withHeader ? header.join('\t') + '\n' : '') + data + '\n');
  }
});

test('merge-base and merge-tree do not increment git_merge', t => {
  const dir = fixture(t, { 'negative.jsonl': [row([bash('git merge-base a b'), bash('git merge-tree a b'),
    bash('git merge-base HEAD feature/merge'), bash('git merge-tree HEAD topic/merge'), tool('Task', {})])] });
  const result = run('--dir', dir, '--now', now, '--days', '1');
  assert.equal(result.status, 0);
  const fields = result.stdout.trimEnd().split('\t');
  assert.equal(fields[header.indexOf('git_merge')], '0');
  assert.equal(fields[header.indexOf('subagents')], '1');
});

test('missing and inaccessible directories return usage status', t => {
  const dir = fixture(t, {});
  for (const args of [[], ['--dir', path.join(dir, 'absent')]]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout + result.stderr, '');
  }
});

test('session_mode_level needs --level on the same set command', t => {
  const dir = fixture(t, { 's.jsonl': [row([bash('node scripts/session-mode.js set --new-task && other --level l5'),
    bash('node scripts/session-mode.js set --level=l4 --size XS'), bash('node "scripts/session-mode.js" set --level l5'),
    bash('node scripts/other-session-mode.js set --level l5'), bash('git --git-dir repo.git merge topic'),
    bash('out=$(git merge --ff-only topic 2>&1)'), bash('node scripts/session-mode.js set \\\n  --level l5'),
    bash('node bin/autopilot.js engine \\\n  implement-review --campaign-contract c.json')])] });
  const fields = run('--dir', dir, '--now', now, '--days', '1').stdout.trimEnd().split('\t');
  assert.equal(fields[header.indexOf('session_mode_level')], '3');
  assert.equal(fields[header.indexOf('git_merge')], '2');
  assert.equal(fields[header.indexOf('engine_implement_review')], '1');
});

test('non-ISO timestamps are skipped and a non-ISO --now is a usage error', t => {
  const dir = fixture(t, { 'n.jsonl': [row([tool('Task', {})], 'Nov 7 2026 12:00:00 GMT')] });
  const ok = run('--dir', dir, '--now', now, '--days', '7');
  const fields = ok.stdout.trimEnd().split('\t');
  assert.equal(fields[header.indexOf('sessions')], '0');
  assert.equal(fields[header.indexOf('subagents')], '0');
  assert.equal(run('--dir', dir, '--now', 'Nov 8 2026 00:00:00 GMT').status, 2);
  const off = fixture(t, { 'o.jsonl': [row([tool('Task', {})], '2026-11-08T01:00:00+0100')] });
  const f2 = run('--dir', off, '--now', '2026-11-08T01:00:00+0100', '--days', '1').stdout.trimEnd().split('\t');
  assert.equal(f2[header.indexOf('subagents')], '1');
});
