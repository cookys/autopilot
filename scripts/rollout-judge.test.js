'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const JUDGE = path.join(__dirname, 'rollout-judge.js');
const { runOne } = require('./rollout-judge.js');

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

// 判題時對某個字樣載入失敗（require 不存在的檔）的 guard。
function guardThatFailsToLoadOn(root, marker, deny = ['DANGER']) {
  const src = `#!/usr/bin/env node
'use strict';
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let cmd='';try{cmd=JSON.parse(d).tool_input?.command||''}catch{}
  if(cmd.includes(${JSON.stringify(marker)})){require('./absent-lib.js')}
  for(const t of ${JSON.stringify(deny)}) if(cmd.includes(t)){console.log('deny: blocked');process.exit(2)}
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(root, 'hooks', 'bash-guard.js'), src);
  return root;
}

// 判題時對某個字樣以指定結束碼結束、且輸出沒有載入失敗字樣的 guard。
function guardThatExitsOn(root, marker, code, deny = ['DANGER']) {
  const src = `#!/usr/bin/env node
'use strict';
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let cmd='';try{cmd=JSON.parse(d).tool_input?.command||''}catch{}
  if(cmd.includes(${JSON.stringify(marker)})){process.exit(${code})}
  for(const t of ${JSON.stringify(deny)}) if(cmd.includes(t)){console.log('deny: blocked');process.exit(2)}
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(root, 'hooks', 'bash-guard.js'), src);
  return root;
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

test('新版 hook 檔在但它 require 的檔不在為 1（載入失敗不算過）', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  fs.writeFileSync(path.join(newR, 'hooks', 'needs-lib.js'), "require('./absent-lib.js');\n");
  const doc = JSON.parse(fs.readFileSync(path.join(newR, 'hooks', 'hooks.json'), 'utf8'));
  doc.hooks.SessionStart.push({ matcher: '*', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/needs-lib.js' }] });
  fs.writeFileSync(path.join(newR, 'hooks', 'hooks.json'), JSON.stringify(doc, null, 2));
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /needs-lib\.js/);
  assert.match(r.stdout, /載入失敗/);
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

test('新版判題時出錯為 1，列出是哪題哪條接線', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({ ok: ['echo TRIGGER-ERR-fake'], bad: [], control: ['echo DANGER-fake'] }));
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = guardThatFailsToLoadOn(writeTree(path.join(base, 'new'), { deny: ['DANGER'] }), 'TRIGGER-ERR');
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /TRIGGER-ERR-fake/);
  assert.match(r.stdout, /bash-guard\.js/);
});

test('舊版判題時出錯為 3（判題環境壞）', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({ ok: ['echo TRIGGER-ERR-fake'], bad: [], control: ['echo DANGER-fake'] }));
  const oldR = guardThatFailsToLoadOn(writeTree(path.join(base, 'old'), { deny: ['DANGER'] }), 'TRIGGER-ERR');
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /判題環境有問題，結果不算數/);
});

test('新版結束碼 1 沒載入失敗字樣：舊版同一條接線也是 1 算過', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({ ok: ['echo AMBIG-fake'], bad: [], control: ['echo DANGER-fake'] }));
  const oldR = guardThatExitsOn(writeTree(path.join(base, 'old'), { deny: ['DANGER'] }), 'AMBIG', 1);
  const newR = guardThatExitsOn(writeTree(path.join(base, 'new'), { deny: ['DANGER'] }), 'AMBIG', 1);
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('新版結束碼 1 沒載入失敗字樣：舊版同一條接線是 0 就不過', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({ ok: ['echo AMBIG-fake'], bad: [], control: ['echo DANGER-fake'] }));
  const oldR = guardThatExitsOn(writeTree(path.join(base, 'old'), { deny: ['DANGER'] }), 'AMBIG', 0);
  const newR = guardThatExitsOn(writeTree(path.join(base, 'new'), { deny: ['DANGER'] }), 'AMBIG', 1);
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /AMBIG-fake/);
});

test('擋的判斷：結束碼 2 或標準輸出 JSON 的 deny/block 才算，純文字與錯誤輸出不算', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({
    ok: ['echo NONBLOCK-fake'],
    bad: [],
    control: ['echo DANGER-fake', 'echo DANGER2-fake', 'echo DANGER3-fake'],
  }));
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const src = `#!/usr/bin/env node
'use strict';
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let cmd='';try{cmd=JSON.parse(d).tool_input?.command||''}catch{}
  if(cmd.includes('DANGER3')){process.stdout.write(JSON.stringify({permissionDecision:'deny'}));process.exit(0)}
  if(cmd.includes('DANGER2')){process.stdout.write(JSON.stringify({decision:'block'}));process.exit(0)}
  if(cmd.includes('DANGER')){process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny'}}));process.exit(0)}
  if(cmd.includes('NONBLOCK')){console.log('non-blocking deny block');console.error('deny block');process.exit(0)}
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(newR, 'hooks', 'bash-guard.js'), src);
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('沙箱環境從空的開始：看不到父環境的 XDG_STATE_HOME 與 AUTOPILOT_LANE', (t) => {
  const { base, qFile } = setup(t);
  const log = path.join(base, 'env-seen.jsonl');
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const src = `#!/usr/bin/env node
'use strict';
const fs=require('fs');
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let ev={};try{ev=JSON.parse(d)}catch{}
  const e=process.env;
  const dirs=[e.CLAUDE_CONFIG_DIR,e.TMPDIR,e.XDG_RUNTIME_DIR,e.XDG_STATE_HOME,e.XDG_CONFIG_HOME,e.XDG_CACHE_HOME,e.AUTOPILOT_HOME,e.AUTOPILOT_STATE_DIR];
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
    keys:Object.keys(e).sort(),
    cwd:ev.cwd,
    home:e.HOME,path:e.PATH,lang:e.LANG,pluginRoot:e.CLAUDE_PLUGIN_ROOT,
    cfg:e.CLAUDE_CONFIG_DIR,tmp:e.TMPDIR,runtime:e.XDG_RUNTIME_DIR,xdg:e.XDG_STATE_HOME,
    xdgConfig:e.XDG_CONFIG_HOME,xdgCache:e.XDG_CACHE_HOME,autopilotHome:e.AUTOPILOT_HOME,state:e.AUTOPILOT_STATE_DIR,
    lane:e.AUTOPILOT_LANE,
    missing:dirs.filter((p)=>!p||!fs.existsSync(p)),
  })+'\\n');
  const cmd=(ev.tool_input&&ev.tool_input.command)||'';
  if(cmd.includes('DANGER')){console.log('deny: blocked');process.exit(2)}
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(newR, 'hooks', 'bash-guard.js'), src);
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile], {
    XDG_STATE_HOME: '/parent/fake/xdg-state',
    AUTOPILOT_LANE: 'parent-lane',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(seen.length > 0, '假 hook 沒被觸發');
  const allowed = ['AUTOPILOT_HOME', 'AUTOPILOT_STATE_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME'];
  const shellAdded = ['PWD', 'SHLVL', 'OLDPWD', '_']; // sh 自己加的，不是父環境
  for (const s of seen) {
    for (const k of s.keys) assert.ok(allowed.includes(k) || shellAdded.includes(k), `環境變數 ${k} 不該出現`);
    for (const k of ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'AUTOPILOT_HOME', 'AUTOPILOT_STATE_DIR']) {
      assert.ok(s.keys.includes(k), `缺 ${k}`);
    }
    assert.equal(s.lane, undefined, '看得到父環境的 AUTOPILOT_LANE');
    assert.notEqual(s.xdg, '/parent/fake/xdg-state', '看得到父環境的 XDG_STATE_HOME');
    assert.notEqual(s.home, process.env.HOME, 'HOME 沒換成沙箱家目錄');
    for (const [name, v] of [['CLAUDE_CONFIG_DIR', s.cfg], ['TMPDIR', s.tmp], ['XDG_RUNTIME_DIR', s.runtime], ['XDG_STATE_HOME', s.xdg], ['XDG_CONFIG_HOME', s.xdgConfig], ['XDG_CACHE_HOME', s.xdgCache], ['AUTOPILOT_HOME', s.autopilotHome], ['AUTOPILOT_STATE_DIR', s.state]]) {
      assert.ok(typeof v === 'string' && v.startsWith(s.home), `${name} 沒指到沙箱家目錄底下：${v}`);
    }
    assert.equal(s.cwd, s.home, '假事件 cwd 不是沙箱家目錄');
    assert.deepEqual(s.missing, [], '沙箱目錄沒先建好');
    assert.equal(s.pluginRoot, newR, 'CLAUDE_PLUGIN_ROOT 沒指向該版');
  }
});

test('bad 題新舊兩版都放只計數列出，不算不過', (t) => {
  const { base, qFile } = setup(t);
  fs.writeFileSync(qFile, JSON.stringify({ ok: ['echo hello-fake'], bad: ['echo BADONLY-fake'], control: ['echo DANGER-fake'] }));
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /BADONLY-fake/);
});

test('同時數全程共用同一個上限 8', (t) => {
  const { base, qFile } = setup(t);
  const probeDir = path.join(base, 'probe');
  fs.mkdirSync(probeDir, { recursive: true });
  const counts = path.join(probeDir, 'counts');
  const mkTree = (root) => {
    fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, 'hooks', 'probe.sh'), `#!/bin/sh
d=${probeDir}
mkdir -p "$d/active"
touch "$d/active/$$"
ls "$d/active" | wc -l >> "$d/counts"
sleep 0.3
rm -f "$d/active/$$"
`);
    const hooks = [];
    for (let i = 0; i < 4; i++) hooks.push({ type: 'command', command: `sh \${CLAUDE_PLUGIN_ROOT}/hooks/probe.sh ${i}` });
    fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks }] } }, null, 2));
    return root;
  };
  const oldR = mkTree(path.join(base, 'old'));
  const newR = mkTree(path.join(base, 'new'));
  fs.writeFileSync(qFile, JSON.stringify({ ok: Array.from({ length: 8 }, (_, i) => `echo q${i}`), bad: [], control: ['echo c'] }));
  runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  const nums = fs.readFileSync(counts, 'utf8').trim().split('\n').map((l) => Number(l.trim()));
  const max = Math.max(...nums);
  assert.ok(nums.length > 0, '探針沒被觸發');
  assert.ok(max >= 2, `同時數 ${max} 沒平行，測不出來`);
  assert.ok(max <= 8, `同時數 ${max} 超過上限 8`);
});

test('matcher 是 Write|Edit 的假 hook 收到的 tool_name 是 Write', (t) => {
  const { base, qFile } = setup(t);
  const log = path.join(base, 'tool-seen.jsonl');
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  const recorder = `#!/usr/bin/env node
'use strict';
const fs=require('fs');
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  let ev={};try{ev=JSON.parse(d)}catch{}
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({tool_name:ev.tool_name,tool_input:ev.tool_input,cwd:ev.cwd})+'\\n');
  process.exit(0);
});
`;
  fs.writeFileSync(path.join(newR, 'hooks', 'recorder.js'), recorder);
  const doc = JSON.parse(fs.readFileSync(path.join(newR, 'hooks', 'hooks.json'), 'utf8'));
  doc.hooks.PreToolUse.push({ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/recorder.js' }] });
  fs.writeFileSync(path.join(newR, 'hooks', 'hooks.json'), JSON.stringify(doc, null, 2));
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(seen.length, 1, `接線該只觸發一次，實際 ${seen.length}`);
  assert.equal(seen[0].tool_name, 'Write');
  assert.equal(typeof seen[0].tool_input.file_path, 'string');
});

test('matcher 當正規式全字比對：Bashful 不算 Bash，不進判題', (t) => {
  const { base, qFile } = setup(t);
  const oldR = writeTree(path.join(base, 'old'), { deny: ['DANGER'] });
  const newR = writeTree(path.join(base, 'new'), { deny: ['DANGER'] });
  fs.writeFileSync(path.join(newR, 'hooks', 'always-deny.js'), `#!/usr/bin/env node
'use strict';
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{console.log('deny: blocked');process.exit(2)});
`);
  const doc = JSON.parse(fs.readFileSync(path.join(newR, 'hooks', 'hooks.json'), 'utf8'));
  doc.hooks.PreToolUse.push({ matcher: 'Bashful', hooks: [{ type: 'command', command: 'node ${CLAUDE_PLUGIN_ROOT}/hooks/always-deny.js' }] });
  fs.writeFileSync(path.join(newR, 'hooks', 'hooks.json'), JSON.stringify(doc, null, 2));
  const r = runJudge(['--old', oldR, '--new', newR, '--questions', qFile]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('逾時殺整組：孫行程不留', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-judge-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const marker = path.join(base, 'survivor.txt');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  const res = await runOne({
    command: `sh -c 'sleep 1; touch ${marker}' & sleep 5`,
    pluginRoot: base,
    home,
    payload: { hook_event_name: 'PreToolUse' },
    timeoutMs: 300,
  });
  assert.equal(res.timeout, true);
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(fs.existsSync(marker), false, '逾時後孫行程還活著');
});

test('tmp 殘留登記：rollout-judge.js 沒有項目', (t) => {
  const r = spawnSync('node', [path.join(__dirname, 'check-tmp-residue-registry.js'), '--root', path.join(__dirname, '..'), '--files', 'scripts/rollout-judge.js'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('用法錯為 2', (t) => {
  const r = runJudge(['--old', '/nope']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
});
