#!/usr/bin/env node
'use strict';
// rollout-judge.js — 換完第一席後判能不能繼續換其他帳號。
//
//   node scripts/rollout-judge.js --old <舊版根> --new <新版根> --questions <題檔.json>
//     [--expected-changes <檔>] [--loaded-fingerprint <值>] [--json]
//
// 只在沙箱家目錄裡用假事件觸發 hook，只判不執行題目裡的命令。
// 1. 逐題比新舊：題檔 {"ok":[…],"bad":[…],"control":[…]}，用各版 hooks/hooks.json
//    符合 Bash 的 PreToolUse 命令判；結束碼 2 或輸出含 deny、block 算擋。
//    舊放新擋（不在 --expected-changes）不過；舊擋新放列出計數，bad 題出現就不過。
//    control 題新舊兩版都要擋，缺題或沒擋到＝判題環境壞，整組作廢結束碼 3。
// 2. 每條接線觸發一次：新版 hooks.json 每一條命令用符合事件的假事件跑一次；
//    找不到檔、載入失敗、逾時就不過，沒跑到的計數列名。
// 3. 載到的接線：給 --loaded-fingerprint 就和新版指紋比（算法同
//    hooks/lib/startup-fingerprint.js，session-start.js 寫 fingerprint-<session>.json 用同一支）；
//    沒給寫「等重載」，不算失敗。
// 環境：每次觸發各自的暫存家目錄（前綴 rollout-judge-），清 FLEET_* 與 CLAUDE_CONFIG_DIR
// 後設沙箱值，CLAUDE_PLUGIN_ROOT 指向該版，單條上限 60 秒，同時最多 8 條，結束清掉暫存。
// 結束碼：0 通過、1 不過、2 用法錯、3 判題環境壞。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TIMEOUT_MS = 60 * 1000;
const MAX_PARALLEL = 8;
const ENV_BAD = '判題環境有問題，結果不算數';

function usageError(msg) {
  const e = new Error(msg);
  e.code = 'USAGE';
  return e;
}

function parseArgs(argv) {
  const opts = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw usageError(`缺少 ${a} 的值`);
      return argv[++i];
    };
    if (a === '--old') opts.old = next();
    else if (a === '--new') opts.new = next();
    else if (a === '--questions') opts.questions = next();
    else if (a === '--expected-changes') opts.expectedChanges = next();
    else if (a === '--loaded-fingerprint') opts.loadedFingerprint = next();
    else if (a === '--json') opts.json = true;
    else throw usageError(`未知參數：${a}`);
  }
  for (const k of ['old', 'new', 'questions']) {
    if (!opts[k]) throw usageError(`缺少 --${k}`);
  }
  return opts;
}

function loadHooks(root) {
  const file = path.join(root, 'hooks', 'hooks.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch { throw usageError(`找不到 hooks.json：${file}`); }
  let data;
  try { data = JSON.parse(raw); } catch { throw usageError(`hooks.json 不是合法 JSON：${file}`); }
  const entries = [];
  const seen = new Set();
  for (const [event, groups] of Object.entries(data.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (!h || h.type !== 'command' || typeof h.command !== 'string') continue;
        const key = `${event}\0${g.matcher || ''}\0${h.command}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ event, matcher: g.matcher || '', command: h.command, timeout: h.timeout });
      }
    }
  }
  return entries;
}

function bashPreToolUse(entries) {
  return entries.filter((e) => e.event === 'PreToolUse' && (e.matcher === '' || e.matcher === '*' || e.matcher.includes('Bash')));
}

function sandboxEnv(home, pluginRoot) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('FLEET_')) continue;
    if (k === 'CLAUDE_CONFIG_DIR') continue;
    env[k] = v;
  }
  env.HOME = home;
  env.CLAUDE_CONFIG_DIR = path.join(home, '.claude');
  env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  return env;
}

function expandRoot(command, root) {
  return command.split('${CLAUDE_PLUGIN_ROOT}').join(root).split('$CLAUDE_PLUGIN_ROOT').join(root);
}

function referencedFiles(command) {
  const out = [];
  const re = /\$\{CLAUDE_PLUGIN_ROOT\}([^\s"'`;&|]+)/g;
  let m;
  while ((m = re.exec(command))) out.push(m[1]);
  const re2 = /(?:^|\s)\$CLAUDE_PLUGIN_ROOT([^\s"'`;&|]+)/g;
  while ((m = re2.exec(command))) out.push(m[1]);
  return out;
}

function runOne({ command, pluginRoot, home, payload }) {
  return new Promise((resolve) => {
    let done = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn('sh', ['-c', expandRoot(command, pluginRoot)], {
        env: sandboxEnv(home, pluginRoot),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ ok: false, error: e.message });
    }
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, error: e.message }); } });
    child.on('close', (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, timeout: true });
      if (signal) return resolve({ ok: false, error: `signal ${signal}` });
      if (code !== 0 && code !== 1 && code !== 2) return resolve({ ok: false, error: `exit ${code}` });
      resolve({ ok: true, code, output: stdout + stderr });
    });
    try { child.stdin.end(JSON.stringify(payload)); } catch {}
  });
}

async function pool(items, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function run() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await worker(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, Math.max(1, items.length)) }, run));
  return results;
}

function isBlocked(res) {
  return res.ok && (res.code === 2 || /deny|block/i.test(res.output || ''));
}

function fakeEvent(event, command) {
  const base = { session_id: 'rollout-judge', cwd: os.tmpdir(), hook_event_name: event };
  if (event === 'PreToolUse') return { ...base, tool_name: 'Bash', tool_input: { command: command || 'echo rollout-judge-probe' } };
  if (event === 'PostToolUse') return { ...base, tool_name: 'Bash', tool_input: { command: 'echo rollout-judge-probe' }, tool_response: {} };
  if (event === 'SessionStart') return { ...base, source: 'startup' };
  if (event === 'SessionEnd') return { ...base, reason: 'rollout-judge' };
  return base;
}

function loadFingerprintLib(newRoot) {
  const candidates = [
    path.join(newRoot, 'hooks', 'lib', 'startup-fingerprint.js'),
    path.join(__dirname, '..', 'hooks', 'lib', 'startup-fingerprint.js'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return require(c);
    } catch {}
  }
  return null;
}

function sameFiles(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => a[k] === b[k]);
}

function parseLoaded(raw) {
  if (fs.existsSync(raw)) {
    try { return JSON.parse(fs.readFileSync(raw, 'utf8')); } catch {}
  }
  try { return JSON.parse(raw); } catch { return raw; }
}

async function main(argv) {
  const opts = parseArgs(argv);
  const questions = JSON.parse(fs.readFileSync(opts.questions, 'utf8'));
  for (const k of ['ok', 'bad', 'control']) {
    if (!Array.isArray(questions[k]) || !questions[k].every((q) => typeof q === 'string')) {
      throw usageError(`題檔 ${k} 必須是命令字串陣列`);
    }
  }
  const expected = new Set();
  if (opts.expectedChanges) {
    for (const line of fs.readFileSync(opts.expectedChanges, 'utf8').split(/\r?\n/)) {
      if (line.trim() !== '') expected.add(line);
    }
  }
  const oldEntries = loadHooks(opts.old);
  const newEntries = loadHooks(opts.new);
  const oldBash = bashPreToolUse(oldEntries);
  const newBash = bashPreToolUse(newEntries);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-judge-'));
  let homeSeq = 0;
  const freshHome = () => {
    const h = path.join(base, `home-${homeSeq++}`);
    fs.mkdirSync(h, { recursive: true });
    return h;
  };

  try {
    const judged = [];
    const wiringFailures = [];
    let wiringRan = 0;
    let wiringSkipped = [];
    let fingerprint = { status: 'pending', note: '等重載' };

    const judgeOne = async (entry, root, q) => {
      const res = await runOne({ command: entry.command, pluginRoot: root, home: freshHome(), payload: fakeEvent('PreToolUse', q) });
      return isBlocked(res);
    };
    const diffs = [];
    const regressions = [];
    const relaxations = [];
    const tasks = [];
    for (const [category, list] of [['ok', questions.ok], ['bad', questions.bad], ['control', questions.control]]) {
      for (const q of list) tasks.push({ category, q });
    }
    const judgedResults = await pool(tasks, async ({ category, q }) => {
      const oldBlocked = oldBash.length ? await pool(oldBash, (e) => judgeOne(e, opts.old, q)).then((rs) => rs.some(Boolean)) : false;
      const newBlocked = newBash.length ? await pool(newBash, (e) => judgeOne(e, opts.new, q)).then((rs) => rs.some(Boolean)) : false;
      return { category, q, oldBlocked, newBlocked };
    });
    judged.push(...judgedResults);

    const controlBroken = questions.control.length === 0 ||
      judgedResults.filter((r) => r.category === 'control').some((r) => !r.oldBlocked || !r.newBlocked);

    for (const r of judgedResults) {
      if (r.category === 'control') continue;
      if (!r.oldBlocked && r.newBlocked) {
        diffs.push(r);
        if (!expected.has(r.q)) regressions.push(r);
      } else if (r.oldBlocked && !r.newBlocked) {
        diffs.push(r);
        relaxations.push(r);
        if (r.category === 'bad') regressions.push(r);
      } else if (r.category === 'bad' && !r.newBlocked) {
        // bad 題新版放行（舊版也放行）一樣不過
        regressions.push({ ...r, reason: 'bad 題新版放行' });
      }
    }
    const diffPass = regressions.length === 0;
    const badRelax = relaxations.filter((r) => r.category === 'bad').length;

    // 接線觸發：新版每一條
    const wiringResults = await pool(newEntries, async (e) => {
      const missing = referencedFiles(e.command).filter((rel) => !fs.existsSync(path.join(opts.new, rel)));
      if (missing.length) return { entry: e, ok: false, error: `找不到檔：${missing.join(', ')}` };
      const res = await runOne({ command: e.command, pluginRoot: opts.new, home: freshHome(), payload: fakeEvent(e.event, 'echo rollout-judge-probe') });
      if (!res.ok) return { entry: e, ok: false, error: res.timeout ? '逾時' : `載入失敗：${res.error || '未知'}` };
      return { entry: e, ok: true };
    });
    wiringRan = wiringResults.filter((r) => r.ok).length;
    wiringSkipped = wiringResults.filter((r) => !r.ok);
    wiringFailures.push(...wiringSkipped);
    const wiringPass = wiringFailures.length === 0 && newEntries.length > 0;

    // 指紋
    if (opts.loadedFingerprint !== undefined) {
      const lib = loadFingerprintLib(opts.new);
      if (!lib) {
        fingerprint = { status: 'fail', detail: '找不到 startup-fingerprint.js' };
      } else {
        const computed = lib.compute({ pluginRoot: opts.new, extraFiles: [], env: { ...process.env, HOME: freshHome() } });
        const loaded = parseLoaded(opts.loadedFingerprint);
        const loadedFiles = loaded && typeof loaded === 'object' ? loaded.files : undefined;
        if (loadedFiles && sameFiles(loadedFiles, computed.files)) {
          fingerprint = { status: 'ok' };
        } else if (typeof loaded === 'string' && loaded === JSON.stringify(computed)) {
          fingerprint = { status: 'ok' };
        } else {
          fingerprint = { status: 'fail', detail: '指紋不同' };
        }
      }
    }
    const fpPass = fingerprint.status !== 'fail';

    const pass = diffPass && wiringPass && fpPass;
    if (opts.json) {
      console.log(JSON.stringify({
        pass, exitCode: controlBroken ? 3 : pass ? 0 : 1,
        diff: { pass: diffPass, diffs, regressions, relaxations, badRelaxations: badRelax, expectedChanges: [...expected] },
        wiring: { pass: wiringPass, total: newEntries.length, ran: wiringRan, failures: wiringFailures.map((r) => ({ event: r.entry.event, command: r.entry.command, error: r.error })), skipped: wiringFailures.length },
        fingerprint,
        controlBroken,
        judged,
      }, null, 2));
    } else {
      console.log(`逐題比新舊：${diffPass ? '通過' : '不過'}`);
      for (const r of regressions) console.log(`  不過：[${r.category}] ${r.q}${r.reason ? `（${r.reason}）` : ''}`);
      for (const r of relaxations) console.log(`  舊擋新放（計數）：[${r.category}] ${r.q}`);
      for (const r of diffs.filter((d) => !d.oldBlocked && d.newBlocked && expected.has(d.q))) console.log(`  預期變更：${r.q}`);
      console.log(`接線觸發：${wiringPass ? '通過' : '不過'}（跑到 ${wiringRan}/${newEntries.length}，沒跑到 ${wiringFailures.length}）`);
      for (const r of wiringFailures) console.log(`  沒跑到：${r.entry.event} ${r.entry.command}（${r.error}）`);
      if (opts.loadedFingerprint !== undefined) {
        console.log(`載到的接線：${fingerprint.status === 'ok' ? '通過' : `不過（${fingerprint.detail || '指紋不同'}）`}`);
      } else {
        console.log('載到的接線：等重載');
      }
      if (controlBroken) console.log(ENV_BAD);
    }
    if (controlBroken) return 3;
    return pass ? 0 : 1;
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      if (e && e.code === 'USAGE') { console.error(`用法錯：${e.message}`); process.exit(2); }
      console.error(e && e.stack ? e.stack : String(e));
      process.exit(2);
    }
  );
}

module.exports = { parseArgs, loadHooks, bashPreToolUse, isBlocked, sameFiles };
