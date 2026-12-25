#!/usr/bin/env node
'use strict';
// rollout-judge.js — 換完第一席後判能不能繼續換其他帳號。
//
//   node scripts/rollout-judge.js --old <舊版根> --new <新版根> --questions <題檔.json>
//     [--expected-changes <檔>] [--loaded-fingerprint <值>] [--json]
//
// 只在沙箱家目錄裡用假事件觸發 hook，只判不執行題目裡的命令。
// 1. 逐題比新舊：題檔 {"ok":[…],"bad":[…],"control":[…]}，用各版 hooks/hooks.json
//    matcher 當正規式對 Bash 全字比對（空字串和 * 算符合）的 PreToolUse 命令判。
//    每條接線三種結果：擋、放、出錯。
//    擋＝結束碼 2，或標準輸出解析成 JSON 後 hookSpecificOutput.permissionDecision 是 deny、
//    decision 是 block、permissionDecision 是 deny（錯誤輸出不看）。
//    出錯＝逾時、被訊號結束、載入失敗（結束碼 1 且輸出含 Cannot find module、MODULE_NOT_FOUND、
//    No such file、not found、SyntaxError）。
//    新版任一題出錯就不過，列出是哪題哪條接線；舊版出錯或對照題出錯＝判題環境壞，結束碼 3。
//    結束碼 1 但沒有載入失敗字樣：和舊版同一條接線比，舊版也是 1 算過，舊版不是 1 就不過。
//    舊放新擋（不在 --expected-changes）不過；舊擋新放列出計數，bad 題才不過；
//    新舊兩版都放的 bad 題只計數列出，不算不過。
//    control 題新舊兩版都要擋，缺題或沒擋到＝判題環境壞，整組作廢結束碼 3。
// 2. 每條接線觸發一次：新版 hooks.json 每一條命令用符合該條 matcher 的假事件跑一次
//    （Write|Edit 用 Write 並帶 file_path）；找不到檔、載入失敗、逾時就不過，沒跑到的計數列名。
// 3. 載到的接線：給 --loaded-fingerprint 就和新版指紋比（算法同
//    hooks/lib/startup-fingerprint.js，session-start.js 寫 fingerprint-<session>.json 用同一支）；
//    沒給寫「等重載」，不算失敗。
// 環境：每次觸發各自的暫存家目錄（前綴 rollout-judge-），環境變數從空的開始只放 PATH、LANG
// 與指到該次家目錄底下的 HOME、CLAUDE_CONFIG_DIR、TMPDIR、XDG_RUNTIME_DIR、XDG_STATE_HOME、
// XDG_CONFIG_HOME、XDG_CACHE_HOME、AUTOPILOT_HOME、AUTOPILOT_STATE_DIR（目錄先建好），
// CLAUDE_PLUGIN_ROOT 指向該版；假事件 cwd 用該家目錄。單條上限 60 秒，逾時殺整個行程群組；
// 題目與接線全程共用同一個上限 8 條同時，結束清掉暫存。
// 結束碼：0 通過、1 不過、2 用法錯、3 判題環境壞。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const TIMEOUT_MS = 60 * 1000;
const MAX_PARALLEL = 8;
const ENV_BAD = '判題環境有問題，結果不算數';
const LOAD_FAILURE_RE = /Cannot find module|MODULE_NOT_FOUND|No such file|not found|SyntaxError/;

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

const KNOWN_TOOLS = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'Task', 'Agent', 'WebFetch', 'WebSearch'];

// matcher 當正規式對工具名全字比對；空字串和 * 算符合。
function matcherMatches(matcher, toolName) {
  if (typeof matcher !== 'string' || matcher === '' || matcher === '*') return true;
  let re;
  try { re = new RegExp(`^(?:${matcher})$`); } catch { return false; }
  return re.test(toolName);
}

// 觸發接線時用符合該條 matcher 的工具名（Write|Edit 用 Write）；找不到就退回 Bash。
function toolForMatcher(matcher) {
  if (typeof matcher !== 'string' || matcher === '' || matcher === '*') return 'Bash';
  let re;
  try { re = new RegExp(`^(?:${matcher})$`); } catch { return 'Bash'; }
  const known = KNOWN_TOOLS.find((t) => re.test(t));
  if (known) return known;
  const literal = matcher.split('|').find((a) => /^[A-Za-z_][\w.:-]*$/.test(a) && re.test(a));
  return literal || 'Bash';
}

function toolInput(toolName, command, home) {
  const probe = path.join(home, 'rollout-judge-probe.txt');
  switch (toolName) {
    case 'Bash': return { command: command || 'echo rollout-judge-probe' };
    case 'Write': return { file_path: probe, content: 'rollout-judge-probe' };
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': return { file_path: probe, old_string: 'rollout-judge-probe', new_string: 'rollout-judge-probe' };
    case 'Read': return { file_path: probe };
    case 'Glob': return { pattern: 'rollout-judge-probe*' };
    case 'Grep': return { pattern: 'rollout-judge-probe', path: home };
    case 'Task':
    case 'Agent': return { prompt: 'rollout-judge-probe' };
    case 'WebFetch': return { url: 'https://example.invalid/rollout-judge-probe', prompt: 'rollout-judge-probe' };
    case 'WebSearch': return { query: 'rollout-judge-probe' };
    default: return { file_path: probe };
  }
}

function bashPreToolUse(entries) {
  return entries.filter((e) => e.event === 'PreToolUse' && matcherMatches(e.matcher, 'Bash'));
}

// 每次觸發的家目錄底下要有的沙箱目錄（環境變數名 → 家目錄內的相對路徑）。
const SANDBOX_DIRS = [
  ['CLAUDE_CONFIG_DIR', '.claude'],
  ['TMPDIR', 'tmp'],
  ['XDG_RUNTIME_DIR', '.local/run'],
  ['XDG_STATE_HOME', '.local/state'],
  ['XDG_CONFIG_HOME', '.config'],
  ['XDG_CACHE_HOME', '.cache'],
  ['AUTOPILOT_HOME', '.autopilot'],
  ['AUTOPILOT_STATE_DIR', '.autopilot/state'],
];

// 環境從空的開始：只有 PATH、LANG 沿用父環境，其餘都指到那次觸發自己的家目錄底下。
// CLAUDE_PLUGIN_ROOT 指向該版，hook 靠它找自己的檔。
function sandboxEnv(home, pluginRoot) {
  const env = {};
  if (typeof process.env.PATH === 'string') env.PATH = process.env.PATH;
  if (typeof process.env.LANG === 'string') env.LANG = process.env.LANG;
  env.HOME = home;
  env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  for (const [key, rel] of SANDBOX_DIRS) env[key] = path.join(home, rel);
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

function runOne({ command, pluginRoot, home, payload, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let done = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let child;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn('sh', ['-c', expandRoot(command, pluginRoot)], {
        env: sandboxEnv(home, pluginRoot),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true, // 開新的行程群組，逾時才殺得掉整組
      });
    } catch (e) {
      return finish({ ok: false, error: e.message });
    }
    timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      finish({ ok: false, timeout: true });
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish({ ok: false, error: e.message }));
    child.on('close', (code, signal) => {
      if (signal) return finish({ ok: false, signal, error: `signal ${signal}` });
      if (code !== 0 && code !== 1 && code !== 2) return finish({ ok: false, error: `exit ${code}` });
      finish({ ok: true, code, stdout, stderr, output: stdout + stderr });
    });
    child.stdin.on('error', () => {});
    try { child.stdin.end(JSON.stringify(payload)); } catch {}
  });
}

// 全程共用同一個上限：題目、接線、接線觸發都排在同一個佇列裡。
function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      active++;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => { active--; pump(); });
    }
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump(); });
}

// 擋＝結束碼 2，或標準輸出解析成 JSON 後 hookSpecificOutput.permissionDecision 是 deny、
// decision 是 block、permissionDecision 是 deny。錯誤輸出不看。
function isBlocked(res) {
  if (!res || !res.ok) return false;
  if (res.code === 2) return true;
  let parsed;
  try { parsed = JSON.parse(String(res.stdout || '').trim()); } catch { return false; }
  if (!parsed || typeof parsed !== 'object') return false;
  const hso = parsed.hookSpecificOutput;
  if (hso && typeof hso === 'object' && hso.permissionDecision === 'deny') return true;
  if (parsed.decision === 'block') return true;
  if (parsed.permissionDecision === 'deny') return true;
  return false;
}

function loadFailureMarker(output) {
  const m = LOAD_FAILURE_RE.exec(output || '');
  return m ? m[0] : null;
}

// 判題三種結果：擋、放、出錯（逾時、被訊號結束、載入失敗）。
function classifyRun(res) {
  if (res.timeout) return { state: 'error', detail: '逾時' };
  if (res.signal) return { state: 'error', detail: `被訊號 ${res.signal} 結束` };
  if (!res.ok) return { state: 'error', detail: `載入失敗：${res.error || '未知'}` };
  const marker = res.code === 1 ? loadFailureMarker(res.output) : null;
  if (marker) return { state: 'error', detail: `載入失敗：${marker}` };
  if (isBlocked(res)) return { state: 'block', detail: '' };
  return { state: 'allow', ambiguous: res.code === 1, detail: '' };
}

// 舊版同一條接線：先找事件、matcher、命令都相同的那條，找不到才用同一個位置。
function counterpartIndex(entry, index, list) {
  const same = list.findIndex((e) => e.event === entry.event && e.matcher === entry.matcher && e.command === entry.command);
  if (same >= 0) return same;
  return index < list.length ? index : -1;
}

function stateLabel(x) {
  if (!x) return '不存在';
  if (x.state === 'block') return '擋';
  if (x.state === 'error') return `出錯（${x.detail}）`;
  return x.ambiguous ? '結束碼 1' : '結束碼 0';
}

function fakeEvent(event, { command, home, toolName = 'Bash' }) {
  const base = { session_id: 'rollout-judge', cwd: home, hook_event_name: event };
  if (event === 'PreToolUse') return { ...base, tool_name: toolName, tool_input: toolInput(toolName, command, home) };
  if (event === 'PostToolUse') return { ...base, tool_name: toolName, tool_input: toolInput(toolName, command, home), tool_response: {} };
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

  let base = null;
  let homeSeq = 0;
  const freshHome = () => {
    const h = path.join(base, `home-${homeSeq++}`);
    fs.mkdirSync(h, { recursive: true });
    for (const [, rel] of SANDBOX_DIRS) fs.mkdirSync(path.join(h, rel), { recursive: true });
    return h;
  };

  try {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'rollout-judge-'));
    const judged = [];
    const wiringFailures = [];
    let wiringRan = 0;
    let wiringSkipped = [];
    let fingerprint = { status: 'pending', note: '等重載' };

    const limit = createLimiter(MAX_PARALLEL);
    const judgeOne = async (entry, root, q) => {
      const home = freshHome();
      const res = await limit(() => runOne({ command: entry.command, pluginRoot: root, home, payload: fakeEvent('PreToolUse', { command: q, home }) }));
      return { ...classifyRun(res), entry };
    };
    const diffs = [];
    const regressions = [];
    const relaxations = [];
    const judgeErrors = [];
    const envErrors = [];
    const ambiguousFails = [];
    const tasks = [];
    for (const [category, list] of [['ok', questions.ok], ['bad', questions.bad], ['control', questions.control]]) {
      for (const q of list) tasks.push({ category, q, oldRes: [], newRes: [] });
    }
    const jobs = [];
    tasks.forEach((task) => {
      oldBash.forEach((entry, i) => jobs.push({ task, side: 'oldRes', i, entry, root: opts.old }));
      newBash.forEach((entry, i) => jobs.push({ task, side: 'newRes', i, entry, root: opts.new }));
    });
    await Promise.all(jobs.map(async (job) => {
      job.task[job.side][job.i] = await judgeOne(job.entry, job.root, job.task.q);
    }));
    const judgedResults = tasks;

    for (const r of judgedResults) {
      r.oldBlocked = r.oldRes.some((x) => x.state === 'block');
      r.newBlocked = r.newRes.some((x) => x.state === 'block');
      for (const x of r.oldRes) {
        if (x.state !== 'error') continue;
        envErrors.push({ category: r.category, q: r.q, side: '舊版', entry: x.entry, detail: x.detail });
      }
      for (const x of r.newRes) {
        if (x.state !== 'error') continue;
        const rec = { category: r.category, q: r.q, side: '新版', entry: x.entry, detail: x.detail };
        if (r.category === 'control') envErrors.push(rec);
        else judgeErrors.push(rec);
      }
      if (r.category === 'control') continue;
      // 結束碼 1 但沒有載入失敗字樣：和舊版同一條接線比，舊版也是 1 算過，舊版不是 1 就不過。
      r.newRes.forEach((x, i) => {
        if (x.state !== 'allow' || !x.ambiguous) return;
        const idx = counterpartIndex(x.entry, i, oldBash);
        const old = idx >= 0 ? r.oldRes[idx] : null;
        if (old && old.state === 'allow' && old.ambiguous) return;
        ambiguousFails.push({ category: r.category, q: r.q, entry: x.entry, detail: `舊版同一條接線是${stateLabel(old)}` });
      });
    }
    judged.push(...judgedResults.map((r) => ({ category: r.category, q: r.q, oldBlocked: r.oldBlocked, newBlocked: r.newBlocked })));

    const controlBroken = questions.control.length === 0 ||
      envErrors.length > 0 ||
      judgedResults.filter((r) => r.category === 'control').some((r) => !r.oldBlocked || !r.newBlocked);

    const slim = (r) => ({ category: r.category, q: r.q, oldBlocked: r.oldBlocked, newBlocked: r.newBlocked });
    const badAllowed = [];
    for (const r of judgedResults) {
      if (r.category === 'control') continue;
      if (!r.oldBlocked && r.newBlocked) {
        diffs.push(slim(r));
        if (!expected.has(r.q)) regressions.push(slim(r));
      } else if (r.oldBlocked && !r.newBlocked) {
        diffs.push(slim(r));
        relaxations.push(slim(r));
        // 「該擋」題只有舊版擋、新版放才不過
        if (r.category === 'bad') regressions.push(slim(r));
      } else if (r.category === 'bad' && !r.newBlocked) {
        // 新舊兩版都放的 bad 題：只計數列出，不算不過
        badAllowed.push(slim(r));
      }
    }
    const diffPass = regressions.length === 0 && judgeErrors.length === 0 && ambiguousFails.length === 0;
    const badRelax = relaxations.filter((r) => r.category === 'bad').length;

    // 接線觸發：新版每一條
    const wiringResults = await Promise.all(newEntries.map((e) => limit(async () => {
      const missing = referencedFiles(e.command).filter((rel) => !fs.existsSync(path.join(opts.new, rel)));
      if (missing.length) return { entry: e, ok: false, error: `找不到檔：${missing.join(', ')}` };
      const home = freshHome();
      const res = await runOne({ command: e.command, pluginRoot: opts.new, home, payload: fakeEvent(e.event, { command: 'echo rollout-judge-probe', home, toolName: toolForMatcher(e.matcher) }) });
      if (!res.ok) return { entry: e, ok: false, error: res.timeout ? '逾時' : `載入失敗：${res.error || '未知'}` };
      const marker = res.code === 1 ? loadFailureMarker(res.output) : null;
      if (marker) return { entry: e, ok: false, error: `載入失敗：${marker}` };
      return { entry: e, ok: true };
    })));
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
      const errLine = (r) => ({ category: r.category, q: r.q, side: r.side || '新版', event: r.entry.event, command: r.entry.command, detail: r.detail });
      console.log(JSON.stringify({
        pass, exitCode: controlBroken ? 3 : pass ? 0 : 1,
        diff: { pass: diffPass, diffs, regressions, relaxations, badRelaxations: badRelax, badAllowed, expectedChanges: [...expected], judgeErrors: judgeErrors.map(errLine), ambiguous: ambiguousFails.map(errLine) },
        wiring: { pass: wiringPass, total: newEntries.length, ran: wiringRan, failures: wiringFailures.map((r) => ({ event: r.entry.event, command: r.entry.command, error: r.error })), skipped: wiringFailures.length },
        fingerprint,
        controlBroken,
        envErrors: envErrors.map(errLine),
        judged,
      }, null, 2));
    } else {
      console.log(`逐題比新舊：${diffPass ? '通過' : '不過'}`);
      for (const r of regressions) console.log(`  不過：[${r.category}] ${r.q}${r.reason ? `（${r.reason}）` : ''}`);
      for (const r of judgeErrors) console.log(`  新版出錯：[${r.category}] ${r.q}（${r.entry.event} ${r.entry.command}：${r.detail}）`);
      for (const r of ambiguousFails) console.log(`  新版結束碼 1 舊版不同：[${r.category}] ${r.q}（${r.entry.event} ${r.entry.command}：${r.detail}）`);
      for (const r of relaxations) console.log(`  舊擋新放（計數）：[${r.category}] ${r.q}`);
      for (const r of badAllowed) console.log(`  兩版都放（計數）：[${r.category}] ${r.q}`);
      for (const r of diffs.filter((d) => !d.oldBlocked && d.newBlocked && expected.has(d.q))) console.log(`  預期變更：${r.q}`);
      for (const r of envErrors) console.log(`  判題環境壞：[${r.category}] ${r.q}（${r.side} ${r.entry.event} ${r.entry.command}：${r.detail}）`);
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
    try { if (base) fs.rmSync(base, { recursive: true, force: true }); } catch {}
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

module.exports = { parseArgs, loadHooks, bashPreToolUse, isBlocked, sameFiles, runOne };
