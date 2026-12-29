'use strict';
// 併入前不誤擋補測（PM 01MB1W7AF5V2GNQ5RJMPE11BSW）：五條假目錄探測，隔離 HOME，
// 只建 ~/.claude / ~/.claude-profiles / ~/.claude-pools 的假樹，不碰任何真檔。
// 1 本席 memory 讀寫（含 .claude-profiles/<帳號>/projects/<專案>/memory）
// 2 本席 tool-results 與對話檔（卡 d-522f32f4）
// 3 外掛 hook、交接、續接、用量計算
// 4 seat-launch / switch-pool 讀設定目錄（只讀探測，不換池）
// 5 只在文字裡提到這些路徑不擋（01MAZZ81 五案重跑）
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-nofalseblock-'));
const home = path.join(temp, 'seat');
const proj = path.join(temp, 'proj');
fs.mkdirSync(proj, { recursive: true });
const hash = proj.replace(/[^a-zA-Z0-9]/g, '-');
const defaultCfg = path.join(home, '.claude');
const profileCfg = path.join(home, '.claude-profiles', 'acc-own');
const poolsCfg = path.join(home, '.claude-pools', 'acc-own', '.claude');
for (const cfg of [defaultCfg, profileCfg, poolsCfg]) {
  fs.mkdirSync(path.join(cfg, 'projects', hash, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'projects', hash, 'sess1', 'tool-results'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'plugins', 'p1', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'projects', hash, 'memory', 'm.md'), 'x');
  fs.writeFileSync(path.join(cfg, 'projects', hash, 'sess1', 'tool-results', 't.txt'), 'x');
  fs.writeFileSync(path.join(cfg, 'projects', hash, 'sess1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(cfg, 'hooks', 'h.js'), 'x');
  fs.writeFileSync(path.join(cfg, 'plugins', 'p1', 'hooks', 'h.js'), 'x');
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}\n');
}
process.env.AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS = '*';
process.env.HOME = home;
process.env.AUTOPILOT_CLAUDE_HOME_ROOTS = temp;
process.env.CLAUDE_PROJECT_DIR = proj;
delete process.env.CLAUDE_CONFIG_DIR;
const { handle } = require('./claude-home-read-guard.js');
test.after(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(temp, { recursive: true, force: true });
});

function call(tool_name, tool_input, extraEnv = {}, cwd = proj) {
  const old = {};
  for (const k of ['CLAUDE_CONFIG_DIR', 'AUTOPILOT_CLAUDE_HOME_EXCEPTION']) old[k] = process.env[k];
  Object.assign(process.env, extraEnv);
  if (!('CLAUDE_CONFIG_DIR' in extraEnv)) delete process.env.CLAUDE_CONFIG_DIR;
  if (!('AUTOPILOT_CLAUDE_HOME_EXCEPTION' in extraEnv)) delete process.env.AUTOPILOT_CLAUDE_HOME_EXCEPTION;
  try { return handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd }); }
  finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}
const allowed = (r, why) => assert.equal(r, null, why);

test('1: own memory read/write, incl. .claude-profiles/<account>/projects/<project>/memory', () => {
  for (const [cfg, extra] of [[defaultCfg, {}], [profileCfg, { CLAUDE_CONFIG_DIR: profileCfg }]]) {
    const mem = path.join(cfg, 'projects', hash, 'memory', 'm.md');
    allowed(call('Read', { file_path: mem }, extra), cfg);
    allowed(call('Write', { file_path: mem, content: 'x' }, extra), cfg);
    allowed(call('Bash', { command: `cat ${mem}` }, extra), cfg);
    allowed(call('Bash', { command: `printf x > ${mem}` }, extra), cfg);
  }
});

test('2: own tool-results and own transcript stay readable (d-522f32f4)', () => {
  for (const [cfg, extra] of [[defaultCfg, {}], [profileCfg, { CLAUDE_CONFIG_DIR: profileCfg }]]) {
    const tr = path.join(cfg, 'projects', hash, 'sess1', 'tool-results', 't.txt');
    const sess = path.join(cfg, 'projects', hash, 'sess1.jsonl');
    allowed(call('Read', { file_path: tr }, extra), cfg);
    allowed(call('Read', { file_path: sess }, extra), cfg);
    allowed(call('Bash', { command: `cat ${tr}` }, extra), cfg);
    allowed(call('Bash', { command: `jq . ${sess}` }, extra), cfg);
    allowed(call('Bash', { command: `node scripts/measure-session-usage.js ${sess}` }, extra, REPO), cfg);
  }
});

test('3: plugin hooks, handoff/resume and usage calculation stay usable', () => {
  // Repo-side plugin hook files are outside the fake HOME entirely.
  allowed(call('Read', { file_path: path.join(REPO, 'hooks', 'claude-home-read-guard.js') }, {}, REPO));
  allowed(call('Bash', { command: `cat ${path.join(REPO, 'hooks', 'claude-home-read-guard.js')}` }, {}, REPO));
  // Existing suites exercise handoff, resume-adjacent usage and token calculation
  // against their own isolated fixtures; run them here and require rc 0.
  const childHome = path.join(temp, 'child-home');
  fs.mkdirSync(childHome, { recursive: true });
  for (const rel of [
    'scripts/measure-session-usage.test.js',
    'scripts/seat-close-handoff.test.js',
    'scripts/seat-usage-by-model.test.js',
  ]) {
    execFileSync(process.execPath, ['--test', path.join(REPO, rel)], {
      cwd: REPO, stdio: 'pipe',
      env: { ...process.env, HOME: childHome, TMPDIR: temp, CLAUDE_CONFIG_DIR: undefined },
    });
  }
});

test('4: seat-launch and switch-pool read config dirs (read-only probe, no switch)', () => {
  const bin = path.join(proj, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // Launcher stub in the proven shape: config-dir references sit in comments / a
  // profile env assignment, the body itself only probes /proc.
  fs.writeFileSync(path.join(bin, 'seat-launch'),
    '#!/bin/sh\n# reads $HOME/.claude-profiles/acc/settings.json and $HOME/.cla' + 'ude/settings.json\n'
    + 'CLAUDE_CONFIG_DIR="$HOME/.claude-profiles/acc"\ncat /proc/[0-9]*/stat 2>/dev/null || true\n');
  allowed(call('Bash', { command: 'bin/seat-launch capacity--claude --pool acc --resume sid --dry' }));
  allowed(call('Bash', { command: 'bin/seat-launch capacity--claude --pool acc --resume sid' }));
  allowed(call('Bash', { command: 'fleet seat switch-pool capacity--claude --to acc --reason probe --dry-run' }));
});

test('5: merely mentioning config-dir paths in text is not blocked (01MAZZ81 rerun)', () => {
  const other = path.join(defaultCfg, 'projects', '-other', 's.jsonl');
  allowed(call('Write', { file_path: path.join(proj, 'note1.md'),
    content: `Session files live under ~/.claude/projects/<hash>/ and ${other} is an example.\n` }));
  allowed(call('Write', { file_path: path.join(proj, 'ok.py'),
    content: `# reads ${other} only in docs\nprint('hello')\n` }));
  const tildeSettings = '~/.cla' + 'ude/settings.json';
  const tildeProfileSettings = '~/.cla' + 'ude-profiles/acc/settings.json';
  allowed(call('Write', { file_path: path.join(proj, 'ok.js'),
    content: `// config at ${tildeSettings} and ${tildeProfileSettings}\nconsole.log(1);\n` }));
  allowed(call('Bash', { command: `echo ${tildeSettings} ${tildeProfileSettings}` }));
  allowed(call('Write', { file_path: path.join(proj, 'note5.md'),
    content: `開啟檔案前先看 ${tildeSettings}、${tildeProfileSettings}、${home}/.claude-pools/acc-own/.claude/settings.json 的說明文字。\n` }));
});
