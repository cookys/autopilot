'use strict';
// PM 01MB2KBE（單 01MB2472W6PVGZTNSCJP9RABNF）：用帳號池目錄的席，可以讀寫自己那個專案的 memory/，
// 跟預設設定目錄一致；別席、對話紀錄、設定、hooks、外掛、登入檔、連結或上層跳出去的照舊擋。全用假家。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-home-poolmem-')));
const home = path.join(temp, 'homes', 'seat');
const proj = path.join(temp, 'proj');
const otherProj = path.join(temp, 'other');
const out = path.join(temp, 'out');
const hashOf = (d) => d.replace(/[^a-zA-Z0-9]/g, '-');
const pool = path.join(home, '.claude-pools', 'team-a');
const otherPool = path.join(home, '.claude-pools', 'team-b');
const defaultCfg = path.join(home, '.claude');
for (const d of [proj, otherProj, out]) fs.mkdirSync(d, { recursive: true });
for (const cfg of [pool, otherPool, defaultCfg]) {
  for (const p of [proj, otherProj]) {
    fs.mkdirSync(path.join(cfg, 'projects', hashOf(p), 'memory'), { recursive: true });
    fs.writeFileSync(path.join(cfg, 'projects', hashOf(p), 'memory', 'MEMORY.md'), 'x\n');
    fs.writeFileSync(path.join(cfg, 'projects', hashOf(p), 's.jsonl'), '{}\n');
  }
  for (const d of ['hooks', 'plugins']) fs.mkdirSync(path.join(cfg, d), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'settings.json'), '{}\n');
  fs.writeFileSync(path.join(cfg, '.credentials.json'), '{"canary":"FAKE-ONLY"}');
}
Object.assign(process.env, {
  AUTOPILOT_CLAUDE_HOME_REDLINE_ACCOUNTS: '*', HOME: home, AUTOPILOT_CLAUDE_HOME_ROOTS: path.join(temp, 'homes'),
});
delete process.env.AUTOPILOT_CLAUDE_HOME_EXCEPTION;
const { handle } = require('./claude-home-read-guard.js');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));

function call(tool_name, tool_input, { cfg = pool, project = proj, cwd = proj } = {}) {
  if (cfg) process.env.CLAUDE_CONFIG_DIR = cfg; else delete process.env.CLAUDE_CONFIG_DIR;
  if (project) process.env.CLAUDE_PROJECT_DIR = project; else delete process.env.CLAUDE_PROJECT_DIR;
  return handle({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd });
}
const bash = (command, o) => call('Bash', { command }, o);
const write = (file_path, o) => call('Write', { file_path, content: 'x' }, o);
const denied = (r, why) => assert.equal(r?.hookSpecificOutput?.permissionDecision, 'deny', why);
const allowed = (r, why) => assert.equal(r, null, why);
const mem = path.join(pool, 'projects', hashOf(proj), 'memory');

test('own pool memory is readable and writable, same as the default config dir', () => {
  for (const [cfg, m] of [[pool, mem], [null, path.join(defaultCfg, 'projects', hashOf(proj), 'memory')]]) {
    const o = { cfg };
    allowed(write(path.join(m, 'new.md'), o), m);
    allowed(call('Edit', { file_path: path.join(m, 'MEMORY.md'), old_string: 'x', new_string: 'y' }, o), m);
    allowed(call('Read', { file_path: path.join(m, 'MEMORY.md') }, o), m);
    for (const c of [`cat ${m}/MEMORY.md`, `cp -a ${m} ${out}/bak`, `cp ${out}/a.md ${m}/a.md`, `mv ${m}/a.md ${m}/b.md`,
      `rm ${m}/a.md`, `printf x > ${m}/a.md`, `sed -i s/a/b/ ${m}/MEMORY.md`]) allowed(bash(c, o), c);
  }
});

test('without CLAUDE_PROJECT_DIR the project is the starting cwd', () => {
  allowed(write(path.join(mem, 'new.md'), { project: null }));
  denied(write(path.join(mem, 'new.md'), { project: null, cwd: otherProj }));
});

test('control: another project memory in the same pool stays denied, also after a cd there', () => {
  const m = path.join(pool, 'projects', hashOf(otherProj), 'memory');
  denied(write(path.join(m, 'x.md')));
  denied(write(path.join(m, 'x.md'), { cwd: otherProj }));
  for (const c of [`cp ${out}/a.md ${m}/a.md`, `cd ${otherProj} && cp ${out}/a.md ${m}/a.md`, `rm ${m}/MEMORY.md`]) denied(bash(c), c);
});

test('control: another pool stays denied, even for the same project', () => {
  const m = path.join(otherPool, 'projects', hashOf(proj), 'memory');
  denied(write(path.join(m, 'x.md')));
  denied(call('Read', { file_path: path.join(m, 'MEMORY.md') }));
  denied(bash(`cp -a ${m} ${out}/bak`));
});

test('control: transcripts stay write-denied', () => {
  const s = path.join(pool, 'projects', hashOf(proj), 's.jsonl');
  denied(write(s));
  for (const c of [`rm ${s}`, `printf x >> ${s}`, `cp ${out}/a ${s}`]) denied(bash(c), c);
  denied(write(path.join(pool, 'projects', hashOf(proj), 'memory-notes', 'x.md')));
});

test('control: settings, hooks, plugins and login files stay denied', () => {
  for (const f of ['settings.json', 'hooks/h.js', 'plugins/p.json', '.credentials.json', 'CLAUDE.md']) {
    denied(write(path.join(pool, f)), f);
    denied(bash(`cp ${out}/a ${pool}/${f}`), f);
  }
  denied(call('Read', { file_path: path.join(pool, '.credentials.json') }));
  denied(write(path.join(mem, '.credentials.json')));
});

test('control: a parent path out of memory stays denied', () => {
  for (const rel of ['../s.jsonl', '../../../settings.json', `../../${hashOf(otherProj)}/memory/x.md`]) {
    denied(write(`${mem}/${rel}`), rel);
    denied(bash(`cp ${out}/a ${mem}/${rel}`), rel);
  }
});

test('control: links out of memory stay denied', () => {
  const links = { cfgdir: pool, set: path.join(pool, 'settings.json'), mate: path.join(pool, 'projects', hashOf(otherProj), 'memory') };
  for (const [n, to] of Object.entries(links)) fs.symlinkSync(to, path.join(mem, n));
  try {
    for (const rel of ['cfgdir/settings.json', 'set', 'mate/x.md', 'mate/../s.jsonl']) {
      denied(write(`${mem}/${rel}`), rel);
      denied(bash(`cp ${out}/a ${mem}/${rel}`), rel);
    }
  } finally { for (const n of Object.keys(links)) fs.unlinkSync(path.join(mem, n)); }
});

test('control: memory, or the project dir, being a link elsewhere stays denied', () => {
  const third = path.join(temp, 'third'); fs.mkdirSync(third);
  const own = path.join(pool, 'projects', hashOf(third));
  const mate = path.join(pool, 'projects', hashOf(otherProj));
  const o = { project: third, cwd: third };
  fs.symlinkSync(mate, own);
  denied(write(path.join(own, 'memory', 'x.md'), o));
  fs.unlinkSync(own); fs.mkdirSync(own);
  fs.symlinkSync(path.join(mate, 'memory'), path.join(own, 'memory'));
  denied(write(path.join(own, 'memory', 'x.md'), o));
});

test('control: a config dir that is not a pool of this home stays read-only', () => {
  const deep = path.join(pool, 'nested');
  const inDefault = path.join(defaultCfg, 'cfg-x');
  for (const cfg of [deep, inDefault]) {
    const m = path.join(cfg, 'projects', hashOf(proj), 'memory');
    fs.mkdirSync(m, { recursive: true });
    denied(write(path.join(m, 'x.md'), { cfg }), cfg);
  }
});
