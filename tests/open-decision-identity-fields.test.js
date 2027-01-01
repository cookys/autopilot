#!/usr/bin/env node
'use strict';
require('../scripts/lib/test-git-env');

// M8: category=identity may pass --scope/--reversible/--signals; all three are validated, but no allow-list lookup refuses the card.
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'open-decision.js');

function makeSandbox() {
  const root = mkTestTmp('od-identity-');
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'T'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  const constraints = path.join(root, 'constraints.md');
  fs.writeFileSync(constraints, '# constraints\n\n## C-111111aa 別的規則\nallow_scope: external\n\n## C-442faf8d 身分類\n說明文字\nallow_scope: fleet-internal\nallow_reversible: yes\nallow_signals: none\n\n## C-222222bb 後面的規則\nallow_scope: external\n');
  return { root, home, repo, constraints };
}

function open(sb, extra, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, 'open', '--category', 'identity', '--title', '要登入嗎？', '--question', '要操作員登入嗎？ ' + Math.random(),
    '--option', 'yes::同意', '--option', 'no::拒絕', '--recommendation', 'yes', '--not-authorized', 'red-line:credentials-keys-scopes',
    '--executor', 'ns/courier/pm', '--operator-step', '打開 https://example.com/login 並點選 Login，完成後確認頁面顯示已登入', '--cwd', sb.repo, '--json', ...extra], {
    cwd: sb.repo, encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off', CLAUDE_CODE_SESSION_ID: '', AUTOPILOT_SESSION_ID: '', AUTOPILOT_ROOT_RUN_ID: '', ...env },
  });
}
const ALLOWED = ['--scope', 'fleet-internal', '--reversible', 'yes', '--signals', 'none'];
const wrote = (r) => r.status === 0 || r.status === 5;

test('supplied blank scope, reversible, or signals is refused; omission still opens', () => {
  const sb = makeSandbox();
  for (const extra of [
    ['--scope', ' '],
    ['--scope', ' ', '--token', 'existing'],
    ['--reversible', ' '],
    ['--signals', ' '],
    ['--tier', ' '],
  ]) {
    const r = open(sb, extra);
    assert.strictEqual(r.status, 7, `${extra.join(' ')} -> ${r.status} ${r.stderr}`);
    assert.ok(r.stderr.includes('欄位無效') || r.stderr.includes('無效'), r.stderr);
  }
  const omitted = open(sb, []);
  assert.ok(wrote(omitted), omitted.stderr);
});

test('supplied invalid scope, reversible, or signals is refused; omission still opens', () => {
  const sb = makeSandbox();
  for (const extra of [
    ['--scope', 'fleet_internal', '--reversible', 'yes', '--signals', 'none'],
    ['--reversible', 'maybe'],
    ['--signals', 'bogus'],
    ['--signals', 'none,revoke'],
  ]) {
    const r = open(sb, extra);
    assert.strictEqual(r.status, 7, `${extra.join(' ')} -> ${r.status} ${r.stderr}`);
    assert.ok(r.stderr.includes('欄位無效') || r.stderr.includes('無效'), r.stderr);
  }
  const omitted = open(sb, []);
  assert.ok(wrote(omitted), omitted.stderr);
});

test('malformed --not-covered-by is refused even when identity fields are incomplete', () => {
  const sb = makeSandbox();
  const r = open(sb, ['--not-covered-by', 'BAD']);
  assert.strictEqual(r.status, 7, r.stderr);
  assert.ok(r.stderr.includes('--not-covered-by'), r.stderr);
});

test('missing any of the three fields still opens', () => {
  const sb = makeSandbox();
  for (const [drop] of [[0, '--scope'], [2, '--reversible'], [4, '--signals']]) {
    const args = ALLOWED.filter((_, i) => i !== drop && i !== drop + 1);
    const r = open(sb, args);
    assert.ok(wrote(r), `${args.join(' ')} -> ${r.status} ${r.stderr}`);
  }
});

test('all three supplied => opens (no allow-list lookup)', () => {
  const sb = makeSandbox();
  const r = open(sb, ALLOWED);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
});

test('one field off the allow-list opens the card (each of the three)', () => {
  for (const args of [
    ['--scope', 'external', '--reversible', 'yes', '--signals', 'none'],
    ['--scope', 'fleet-internal', '--reversible', 'no', '--signals', 'none'],
    ['--scope', 'fleet-internal', '--reversible', 'yes', '--signals', 'own-login'],
    ['--scope', 'fleet-internal', '--reversible', 'yes', '--signals', 'revoke,money'],
  ]) {
    const sb = makeSandbox();
    const r = open(sb, args);
    assert.ok(wrote(r), `${args.join(' ')} -> ${r.status} ${r.stderr}`);
  }
});

test('--not-covered-by forces the card; reason is required', () => {
  const sb = makeSandbox();
  const bad = open(sb, [...ALLOWED, '--not-covered-by', 'C-442faf8d:']);
  assert.strictEqual(bad.status, 7, bad.stderr);
  const r = open(sb, [...ALLOWED, '--not-covered-by', 'C-442faf8d:本人要親自登入']);
  assert.ok(wrote(r), r.stderr);
});

test('all three supplied => opens (no constraints file consulted)', () => {
  const sb = makeSandbox();
  const r = open(sb, ALLOWED);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
});

test('other categories are unchanged (no new fields needed)', () => {
  const sb = makeSandbox();
  const r = spawnSync(process.execPath, [SCRIPT, 'open', '--category', 'authority', '--title', '要登入嗎？', '--question', 'q?', '--option', 'yes::a', '--option', 'no::b', '--recommendation', 'yes', '--not-authorized', 'goal-change:owner', '--executor', 'ns/courier/pm', '--cwd', sb.repo, '--json'], {
    cwd: sb.repo, encoding: 'utf8', env: { ...process.env, HOME: sb.home, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off', CLAUDE_CODE_SESSION_ID: '', AUTOPILOT_SESSION_ID: '', AUTOPILOT_ROOT_RUN_ID: '' },
  });
  assert.ok(wrote(r), r.stderr);
});

// Negative controls: break the judgement in a copy of the script and the matching test must go red.
const created = [];
test.after(() => { for (const f of created) fs.rmSync(f, { force: true }); });
function mutated(find, replace) {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.ok(src.includes(find), `mutation anchor missing: ${find}`);
  const f = path.join(path.dirname(SCRIPT), `.od-identity-mut-${process.pid}-${created.length}.js`); // same dir so the relative requires resolve
  fs.writeFileSync(f, src.replace(find, replace));
  created.push(f);
  return f;
}
function openWith(script, sb, extra) {
  const r = spawnSync(process.execPath, [script, 'open', '--category', 'identity', '--title', '要登入嗎？', '--question', '要登入嗎 ' + Math.random() + '？', '--option', 'yes::a', '--option', 'no::b', '--recommendation', 'yes', '--not-authorized', 'red-line:credentials-keys-scopes', '--executor', 'ns/courier/pm', '--operator-step', '打開 https://example.com/login 並點選 Login，完成後確認頁面顯示已登入', '--cwd', sb.repo, '--json', ...extra], {
    cwd: sb.repo, encoding: 'utf8', env: { ...process.env, HOME: sb.home, AUTOPILOT_RUNS_WATCH_AUTOSTART: '0', AUTOPILOT_CARD_NOTIFY: 'off', CLAUDE_CODE_SESSION_ID: '', AUTOPILOT_SESSION_ID: '', AUTOPILOT_ROOT_RUN_ID: '' },
  });
  return r;
}

test('negative control: gate disabled => missing fields still open', () => {
  const sb = makeSandbox();
  const s = mutated("if (ex.category === 'identity') { const g", "if (false) { const g");
  const r = openWith(s, sb, []);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
});
test('negative control: --not-covered-by format skipped => malformed incomplete card opens', () => {
  const sb = makeSandbox();
  const s = mutated("if (!m || !m[2].trim()) return { code: 7, message: 'open-decision: 拒絕開卡：--not-covered-by 格式是 C-442faf8d:<理由>，理由必填；沒有寫入任何東西\\n' };", 'if (false) return { code: 7, message: \'skipped\' };');
  const r = openWith(s, sb, ['--not-covered-by', 'BAD']);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
  const good = openWith(SCRIPT, sb, ['--not-covered-by', 'BAD']);
  assert.strictEqual(good.status, 7, good.stderr);
});
test('negative control: blank identity fields treated as omitted => blank reversible opens', () => {
  const sb = makeSandbox();
  const s = mutated("const supplied = (v) => v !== undefined;", "const supplied = (v) => v !== undefined && String(v).trim() !== '';");
  const r = openWith(s, sb, ['--reversible', ' ']);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
  const good = openWith(SCRIPT, sb, ['--reversible', ' ']);
  assert.strictEqual(good.status, 7, good.stderr);
});
test('negative control: invalid identity fields treated as omitted => bogus signals open', () => {
  const sb = makeSandbox();
  const s = mutated('if (invalid.length > 0) return { code: 7, message: `open-decision: 拒絕開卡：category=identity 欄位無效', 'if (false && invalid.length > 0) return { code: 7, message: `open-decision: 拒絕開卡：category=identity 欄位無效');
  const r = openWith(s, sb, ['--signals', 'bogus']);
  assert.ok(wrote(r), `${r.status} ${r.stderr}`);
  const good = openWith(SCRIPT, sb, ['--signals', 'bogus']);
  assert.strictEqual(good.status, 7, good.stderr);
});
