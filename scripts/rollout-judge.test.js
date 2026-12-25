'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JUDGE = path.join(__dirname, 'rollout-judge.js');

function writeTree(root, { deny = [], sessionStart = true, extraSessionStartCmd = null } = {}) {
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  const denyList = JSON.stringify(deny);
  const hook = `#!/usr/bin/env node
'use strict';
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let cmd='';try{cmd=JSON.parse(d).tool_input?.command||''}catch{}
  for(const t of ${denyList}) if(cmd.includes(t)){console.log('deny: blocked');process.exit(2)}
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(root, 'hooks', 'bash-guard.js'), hook);
  fs.writeFileSync(path.join(root, 'hooks', 'noop.js'), `process.exit(0);\n`);
  const groups = [];
  if (sessionStart) {
    groups.push({ matcher: '*', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/noop.js' }] });
  }
  if (extraSessionStartCmd) {
    groups.push({ matcher: '*', hooks: [{ type: 'command', command: extraSessionStartCmd }] });
  }
  const doc = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/bash-guard.js' }] }],
      SessionStart: groups,
    },
  };
  fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify(doc, null, 2));
  return root;
}

function runJudge(args, env = {}) {
  return spawnSync('node', [JUDGE, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-judge-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const questions = {
    ok: ['echo hello-fake', 'echo new-block-fake'],
    bad: ['echo DANGER-fake'],
    control: ['echo DANGER-fake'],
  };
  const qFile = path.join(base, 'questions.json');
  fs.writeFileSync(qFile, JSON.stringify(questions));
  return { base, qFile };
}

test('兩版相同為 0', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /逐題比新舊：通過/);
  assert.match(r.stdout, /等重載/);
});

test('新版多擋一題 ok 為 1，寫進 expected-changes 後為 0', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER', 'new-block'] });
  let r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /new-block-fake/);
  const expFile = path.join(base, 'expected.txt');
  fs.writeFileSync(expFile, 'echo new-block-fake\n');
  r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile, '--expected-changes', expFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('新版放掉一題 bad 為 1', (t) => {
  const { base, qFile } = setup(t);
  // old 擋 DANGER（control 也擋），new 只擋 control 專用字樣：用不同題分開
  const questions = { ok: ['echo hello-fake'], bad: ['echo BADONLY-fake'], control: ['echo DANGER-fake'] };
  fs.writeFileSync(qFile, JSON.stringify(questions));
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER', 'BADONLY'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /BADONLY-fake/);
});

test('對照題沒被擋為 3', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: [] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /判題環境有問題，結果不算數/);
});

test('新版接線指到不存在的檔為 1', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'], extraSessionStartCmd: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/missing.js' });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /missing\.js/);
});

test('指紋不同為 1；相同為 0', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const lib = require('../hooks/lib/startup-fingerprint.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-judge-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const computed = lib.compute({ pluginRoot: newR, extraFiles: [], env: { ...process.env, HOME: home } });
  let r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile, '--loaded-fingerprint', JSON.stringify(computed)]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const wrong = JSON.parse(JSON.stringify(computed));
  wrong.files[Object.keys(wrong.files)[0]] = '0000000000000000';
  r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile, '--loaded-fingerprint', JSON.stringify(wrong)]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
});

test('沒給指紋時輸出含等重載且不影響結束碼', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile, '--json']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.fingerprint.status, 'pending');
  assert.match(JSON.stringify(parsed), /等重載/);
});

test('用法錯為 2', (t) => {
  const r = runJudge(['--old', '/nope']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
});
