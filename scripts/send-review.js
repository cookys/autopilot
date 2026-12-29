#!/usr/bin/env node
'use strict';

// send-review.js — 把「手動送審」做成一次呼叫。它是 scripts/dispatch-review.sh 的
// 包裝，審查邏輯一行都不複製：每家 reviewer 都是一次完整的 dispatch-review.sh 呼叫
// （--runner --model --diff-file --spec-file --head-sha --fleet-task --timeout 20m，
// cwd 設為 --repo），本腳本只做前置檢查、diff/spec 組裝、平行派發與 verdict 合成。
//
// USAGE:
//   node scripts/send-review.js --repo <git 樹> --head <提交> --task <26 碼單號> --spec <任務書>
//       [--base <參照>]                  預設 origin/develop
//       [--reviewer <runner>:<model>]   可重複；預設 codex:gpt-6.1-terra
//       [--extra <附加一行>]            插在任務書與固定尾行之間
//       [--out <目錄>]                  預設 mkdtemp（send-review-*）
//
// BEHAVIOR（寫死）:
//   1. --head 在 --repo 解析成 40 碼；解析不到、單號不是 26 碼 Crockford base32、
//      任務書不存在 → 印一行原因到 stderr，exit 2，不起任何審查（out 目錄也不建）。
//   2. diff = git -C <repo> diff <base>...<head> -- . ':(exclude)platforms'；空 → exit 2。
//   3. spec 檔 = 任務書 + （--extra 一行）+ 固定尾行（每條 finding 三欄格式要求）。
//      寫成 <out>/diff.txt 與 <out>/spec.txt。
//   4. 每家 reviewer 平行跑 dispatch-review.sh；stdout 寫 <out>/<runner>-<model>.json，
//      stderr 寫同名的 .log（model 檔名裡的 / 換 _）。
//   5. 每家印一行 `<runner>:<model> <status> <verdict|->`，其後印 findings（每家最多
//      2000 字）或 error；最後一行印輸出目錄。
//   6. exit 0 = 每家都 reviewed 且 SHIP-AS-IS；exit 1 = 任一家 FIX-THEN-SHIP 或其他
//      非 SHIP-AS-IS 結論；exit 3 = 任一家沒有結論（status 非 reviewed、輸出不是 JSON）。
//      3 優先於 1。
//
// SEAM: SEND_REVIEW_DISPATCH 指向假的 dispatch-review 腳本（測試用）。
// 只用到 Node 內建模組（Node >= 20.10）。Test: scripts/send-review.test.js。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const DEFAULT_REVIEWER = 'codex:gpt-6.1-terra';
const DEFAULT_BASE = 'origin/develop';
const REVIEW_TIMEOUT = '20m';
const FINDINGS_LIMIT = 2000;
const FINDINGS_TRAILER = 'Under every finding put three separate lines: `class: <label>`, `class_sites: ["path:line"]`, `failure_scenario: <one sentence>`';
const TASK_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const USAGE = 'usage: send-review.js --repo <git 樹> --head <提交> --task <26 碼單號> --spec <任務書> [--base <參照>] [--reviewer <runner>:<model>]... [--extra <一行>] [--out <目錄>]';

function fail(reason) {
  process.stderr.write(`send-review: ${reason}\n`);
  process.exit(2);
}

function firstLine(s) {
  const l = String(s || '').trim().split('\n')[0];
  return l || '（無訊息）';
}

// git -C <repo> ... 的成功/失敗包裝（失敗回傳 stderr 第一行）。maxBuffer 給到 1GB：
// diff 動輒超過 Node 預設 1MB，被 ENOBUFS 殺掉會把有效審查誤報成 exit 2。
const GIT_MAX_BUFFER = 1024 * 1024 * 1024;
function git(repo, ...cmd) {
  try {
    return { ok: true, stdout: execFileSync('git', ['-C', repo, ...cmd], { encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER }) };
  } catch (e) {
    return { ok: false, stderr: e.stderr ? String(e.stderr) : String(e.message) };
  }
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// ---- 解析參數 ---------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = { repo: '', head: '', task: '', spec: '', base: DEFAULT_BASE, extra: '', out: '', reviewers: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const take = () => {
    if (i + 1 >= argv.length) fail(`${a} 需要參數`);
    return argv[++i];
  };
  switch (a) {
    case '--repo': opt.repo = take(); break;
    case '--head': opt.head = take(); break;
    case '--task': opt.task = take(); break;
    case '--spec': opt.spec = take(); break;
    case '--base': opt.base = take(); break;
    case '--reviewer': opt.reviewers.push(take()); break;
    case '--extra': opt.extra = take(); break;
    case '--out': opt.out = take(); break;
    case '--help':
    case '-h':
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
      break;
    default:
      fail(`不認得的參數: ${a}（${USAGE}）`);
  }
}
for (const req of ['repo', 'head', 'task', 'spec']) {
  if (!opt[req]) fail(`缺少 --${req}（${USAGE}）`);
}
if (!opt.reviewers.length) opt.reviewers = [DEFAULT_REVIEWER];
const reviewers = [];
for (const r of opt.reviewers) {
  const i = r.indexOf(':');
  if (i < 1 || !r.slice(i + 1)) fail(`--reviewer 要 <runner>:<model>（拿到 '${r}'）`);
  reviewers.push({ runner: r.slice(0, i), model: r.slice(i + 1) });
}

// ---- 前置檢查（全部通過前不起任何審查）-------------------------------------
const resolved = git(opt.repo, 'rev-parse', '--verify', `${opt.head}^{commit}`);
if (!resolved.ok) {
  fail(`--head '${opt.head}' 在 ${opt.repo} 解析不到提交 — ${firstLine(resolved.stderr)}`);
}
const headSha = resolved.stdout.trim();
if (!/^[0-9a-f]{40}$/.test(headSha)) fail(`--head 解析結果不是 40 碼: ${headSha}`);
if (!TASK_RE.test(opt.task)) fail(`--task '${opt.task}' 不是 26 碼 Crockford base32 單號`);
let specRaw;
try {
  specRaw = fs.readFileSync(opt.spec, 'utf8');
} catch (e) {
  fail(`任務書不存在: ${opt.spec}`);
}

// ---- diff / spec 組裝 --------------------------------------------------------
const diffRes = git(opt.repo, 'diff', `${opt.base}...${headSha}`, '--', '.', ':(exclude)platforms');
if (!diffRes.ok) fail(`diff 算不出來（base ${opt.base}）— ${firstLine(diffRes.stderr)}`);
const diff = diffRes.stdout;
if (!diff.trim()) fail(`差異為空: ${opt.base}...${headSha}（排除 platforms 後沒有改動）`);

// --out 先解成絕對路徑：child 的 cwd 是 --repo，相對路徑會指到不同檔案。
let outDir = path.resolve(opt.out || fs.mkdtempSync(path.join(os.tmpdir(), 'send-review-')));
try {
  fs.mkdirSync(outDir, { recursive: true });
} catch (e) {
  fail(`--out 建不出來: ${outDir}（${e.message}）`);
}
const diffFile = path.join(outDir, 'diff.txt');
const specFile = path.join(outDir, 'spec.txt');
fs.writeFileSync(diffFile, diff);
const specParts = [specRaw];
if (opt.extra) specParts.push(opt.extra);
specParts.push(FINDINGS_TRAILER);
fs.writeFileSync(specFile, specParts.join('\n') + '\n');

// ---- 每家 reviewer 平行派發 ---------------------------------------------------
const dispatchBin = process.env.SEND_REVIEW_DISPATCH || path.join(__dirname, 'dispatch-review.sh');

// 檔名碰撞檢查：codex:org/model 與 codex:org_model 都換成 codex-org_model.*，
// 平行寫同檔會互踩。派發前擋下（exit 2，不起任何審查）。
{
  const seen = new Map();
  for (const { runner, model } of reviewers) {
    const base = `${runner}-${model.replace(/\//g, '_')}`;
    if (seen.has(base)) {
      fail(`--reviewer 檔名碰撞: '${seen.get(base)}' 與 '${runner}:${model}' 都寫 ${base}.json/.log`);
    }
    seen.set(base, `${runner}:${model}`);
  }
}

function runReviewer({ runner, model }) {
  const fileBase = `${runner}-${model.replace(/\//g, '_')}`;
  const jsonPath = path.join(outDir, `${fileBase}.json`);
  const logPath = path.join(outDir, `${fileBase}.log`);
  // 先清掉可能殘留的舊結果：spawn 失敗或寫檔延遲時，錯誤路徑不能讀到上一輪的檔。
  for (const p of [jsonPath, logPath]) {
    try { fs.unlinkSync(p); } catch { /* 不存在就好 */ }
  }
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(dispatchBin, [
        '--runner', runner,
        '--model', model,
        '--diff-file', diffFile,
        '--spec-file', specFile,
        '--head-sha', headSha,
        '--fleet-task', opt.task,
        '--timeout', REVIEW_TIMEOUT,
      ], { cwd: opt.repo, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ runner, model, rc: null, spawnError: e.message, parsed: null, jsonPath, logPath });
      return;
    }
    const outStream = fs.createWriteStream(jsonPath);
    const errStream = fs.createWriteStream(logPath);
    child.stdout.pipe(outStream);
    child.stderr.pipe(errStream);
    // 讀檔時機：destination 兩條 'close'（寫完）與 child 'close'/'error'（結束）都到
    // 之後才 resolve。事件順序不保證（大輸出時 stream close 可能早於 child close），
    // 所以各自記狀態、湊齊才讀。錯誤路徑一律不讀檔：殘留舊檔不算數。
    const state = { streamsDone: 0, childDone: false, childRc: null, spawnError: null };
    const tryResolve = () => {
      if (state.streamsDone < 2 || !state.childDone) return;
      let parsed = null;
      if (!state.spawnError) {
        let raw = '';
        try { raw = fs.readFileSync(jsonPath, 'utf8'); } catch { raw = ''; }
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
      }
      resolve({ runner, model, rc: state.childRc, spawnError: state.spawnError, parsed, jsonPath, logPath });
    };
    outStream.on('close', () => { state.streamsDone++; tryResolve(); });
    errStream.on('close', () => { state.streamsDone++; tryResolve(); });
    child.on('close', (code) => { state.childRc = code; state.childDone = true; tryResolve(); });
    child.on('error', (e) => { state.spawnError = e.message; state.childRc = null; state.childDone = true; tryResolve(); });
  });
}

Promise.all(reviewers.map((r) => runReviewer(r))).then((results) => {
  // ---- 回報與 exit 合成 ----------------------------------------------------------
  const lines = [];
  for (const r of results) {
    if (r.parsed) {
      lines.push(`${r.runner}:${r.model} ${r.parsed.status || 'unknown'} ${r.parsed.verdict || '-'}`);
      const findings = r.parsed.findings ? String(r.parsed.findings) : '';
      if (findings.trim()) {
        lines.push(truncate(findings, FINDINGS_LIMIT));
      } else if (r.parsed.error) {
        lines.push(`error: ${r.parsed.error}`);
      }
    } else if (r.spawnError) {
      lines.push(`${r.runner}:${r.model} exit_spawn -`);
      lines.push(`error: dispatch 起不來（${r.spawnError}）`);
    } else {
      lines.push(`${r.runner}:${r.model} exit_${r.rc ?? 'spawn'} -`);
      lines.push(`error: 輸出不是 JSON（rc=${r.rc}，log: ${r.logPath}）`);
    }
  }
  lines.push(outDir);
  process.stdout.write(lines.join('\n') + '\n');

  let code = 0;
  for (const r of results) {
    const j = r.parsed;
    if (!j || j.status !== 'reviewed' || !j.verdict) { code = 3; break; }
    if (j.verdict !== 'SHIP-AS-IS') code = 1;
  }
  process.exit(code);
});
