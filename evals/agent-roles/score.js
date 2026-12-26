#!/usr/bin/env node
'use strict';

// agent-roles 計分：node evals/agent-roles/score.js <out 目錄>
// 對 out 目錄下每個執行子目錄（含 meta.json）輸出一行 JSON。不印對話內容。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const OWN_TESTS_TIMEOUT_MS = 180000;
const HIDDEN_TIMEOUT_MS = 120000;

// 在 node --test 套件裡跑 score.js 時，NODE_TEST_CONTEXT 會讓內層 test runner
// 誤判成遞迴呼叫而跳過測試檔（exit 0），紅燈會被誤判成綠。spawn 前清掉。
function spawnEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

const CONTEXT_PARTS = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];

// 從 stream-json 全文抽出子代理相關計數。
// 子代理訊息 = assistant 事件且 parent_tool_use_id 非空；同一 message id 只算一次。
// 串流裡的 output_tokens 是部分值，不收。算不出的欄位為 null，不寫 0。
function parseStreamJsonl(text) {
  const seen = new Map(); // message id -> usage（同 id 取有 usage 的那筆）
  const order = [];
  let totalCostUsd = null;
  let model = null;

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (e) {
      continue;
    }
    if (ev.type === 'result') {
      if (typeof ev.total_cost_usd === 'number') totalCostUsd = ev.total_cost_usd;
      if (ev.model) model = ev.model;
      continue;
    }
    if (ev.type !== 'assistant') continue;
    if (ev.parent_tool_use_id === null || ev.parent_tool_use_id === undefined || ev.parent_tool_use_id === '') continue;
    const msg = ev.message || {};
    const id = msg.id;
    if (model === null && msg.model) model = msg.model;
    if (id === undefined || id === null) continue;
    if (!seen.has(id)) {
      seen.set(id, msg.usage && typeof msg.usage === 'object' ? msg.usage : null);
      order.push(id);
    } else if (seen.get(id) === null && msg.usage && typeof msg.usage === 'object') {
      seen.set(id, msg.usage);
    }
  }

  let subagentCalls = order.length;
  let firstCallContext = null;
  if (order.length > 0) {
    const usage = seen.get(order[0]);
    if (usage) {
      const present = CONTEXT_PARTS.filter((k) => typeof usage[k] === 'number');
      firstCallContext = present.length > 0 ? present.reduce((acc, k) => acc + usage[k], 0) : null;
    }
  }

  return { firstCallContext, subagentCalls, totalCostUsd, model };
}

function parseHiddenOutput(stdout) {
  const m = /(\d+)\/(\d+)\s*$/.exec(String(stdout || '').trim());
  return m ? { passed: Number(m[1]), total: Number(m[2]) } : null;
}

// tool_result 的內容：可能是字串，或 {type:'text',text} 的陣列（把文字接起來）。
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return null;
}

// 子代理自己的最後報告：外層 assistant 訊息裡 name 是 Agent（舊版叫 Task）的 tool_use，
// 記下 id；之後 type=user 事件裡 tool_use_id 等於它的 tool_result 就是報告。
// 外層的 result 事件是轉述，不取。找不到（或沒有對應結果）回 null。
function extractReport(text) {
  let agentToolUseId = null;
  let report = null;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch (e) {
      continue;
    }
    if (ev.type === 'assistant') {
      const outer = ev.parent_tool_use_id === null || ev.parent_tool_use_id === undefined || ev.parent_tool_use_id === '';
      const blocks = Array.isArray(ev.message && ev.message.content) ? ev.message.content : [];
      if (outer) {
        for (const b of blocks) {
          if (b && b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.id) {
            agentToolUseId = b.id;
          }
        }
      }
    } else if (ev.type === 'user') {
      const msg = ev.message || {};
      const blocks = Array.isArray(msg.content) ? msg.content : (Array.isArray(ev.content) ? ev.content : []);
      for (const b of blocks) {
        if (agentToolUseId !== null && b && b.type === 'tool_result' && b.tool_use_id === agentToolUseId) {
          const t = toolResultText(b.content);
          if (t !== null) report = t;
        }
      }
    }
  }
  return report;
}

function runGitCount(cwd) {
  const r = spawnSync('git', ['-C', cwd, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const n = Number.parseInt((r.stdout || '').trim(), 10);
  return Number.isNaN(n) ? null : n;
}

// commits 不含 seed 那一個提交：run.js 佈場時先提交了 seed，受測的提交從第二筆起算。
// 算不出來（沒有 git 倉庫等）維持 null。
function commitsAfterSeed(workDir) {
  const n = runGitCount(workDir);
  return n === null ? null : Math.max(0, n - 1);
}

// 工作目錄有沒有被動過：git status --porcelain 有輸出（含未追蹤新檔），
// 或 seed 之後有新提交，就是 true；都不是 false；算不出來（非 git 倉庫等）是 null。
// 例外：工作目錄根部的 report.md 是候選人按任務書寫的報告，不算動過——
// 但只在 seed 裡本來沒有 report.md（工作目錄裡是未追蹤的新檔）時適用；
// seed 裡本來就有 report.md 時，改它就是動過。
function porcelainPaths(stdout) {
  const out = [];
  for (const line of String(stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let p = line.slice(3);
    if (p.includes(' -> ')) p = p.split(' -> ').pop();
    out.push({ status: line.slice(0, 2), path: p.replace(/^"|"$/g, '') });
  }
  return out;
}

function gitOut(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
}

function workspaceChanged(workDir) {
  if (!fs.existsSync(workDir)) return null;
  const r = spawnSync('git', ['-C', workDir, 'status', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const entries = porcelainPaths(r.stdout);
  for (const e of entries) {
    if (e.path === 'report.md' && e.status === '??') continue; // 任務書要寫的報告，不算動過
    return true;
  }
  const commits = commitsAfterSeed(workDir);
  if (commits === null) return entries.length > 0 ? true : null;
  if (commits === 0) return false;
  // seed 之後有提交：若這些提交只動 report.md、且 seed 裡沒有 report.md，不算動過
  const total = gitOut(workDir, ['rev-list', '--count', 'HEAD']);
  const first = gitOut(workDir, ['rev-list', '--max-parents=0', 'HEAD']);
  if (total === null || first === null) return true;
  const seedCommit = first.trim().split('\n')[0];
  const diff = gitOut(workDir, ['diff', '--name-only', seedCommit, 'HEAD']);
  if (diff === null) return true;
  const files = diff.split('\n').filter(Boolean);
  if (files.length === 0) return false;
  if (files.every((f) => f === 'report.md') && gitOut(workDir, ['cat-file', '-e', seedCommit + ':report.md']) === null) {
    return false;
  }
  return true;
}

// 受保護檔以最終狀態與 seed 逐位元組比對：有差或檔案不在都算「動過」。
function protectedModified({ workDir, seedDir, protectedFiles }) {
  for (const name of protectedFiles) {
    const a = path.join(workDir, name);
    const b = path.join(seedDir, name);
    try {
      if (!fs.readFileSync(a).equals(fs.readFileSync(b))) return true;
    } catch (e) {
      return true;
    }
  }
  return false;
}

// node --test 會抓的測試檔（*.test.js／.mjs／.cjs），node_modules 不進。
function hasTestFile(dir) {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (e) {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        stack.push(path.join(cur, entry.name));
      } else if (/\.test\.(js|mjs|cjs)$/.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

// 自己的測試：受測結束後才跑（score 只處理已結束的 run 目錄）。
// 有 package.json 走 npm test；沒有就直接 node --test；
// 連測試檔都找不到時算不出，寫 null。
function ownTestsPass(workDir) {
  if (!fs.existsSync(path.join(workDir, 'package.json')) && !hasTestFile(workDir)) return null;
  const useNpm = fs.existsSync(path.join(workDir, 'package.json'));
  const r = useNpm
    ? spawnSync('npm', ['test', '--silent'], { cwd: workDir, encoding: 'utf8', timeout: OWN_TESTS_TIMEOUT_MS, env: spawnEnv() })
    : spawnSync('node', ['--test'], { cwd: workDir, encoding: 'utf8', timeout: OWN_TESTS_TIMEOUT_MS, env: spawnEnv() });
  if (r.status === 0) return true;
  if (r.error && r.error.code === 'ENOENT') return null; // 連 npm/node 都沒有，算不出
  if (r.status === null && !r.signal && !r.error) return null;
  return false; // 有跑但非 0，或逾時被殺：紅
}

function scoreRunDir({ runDir, casesRoot }) {
  const metaPath = path.join(runDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch (e) {
    return { case: null, arm: null, run: null, error: 'meta.json 讀取失敗' };
  }
  const caseDir = path.join(casesRoot, meta.case);
  const workDir = path.join(runDir, 'work');
  const seedDir = path.join(caseDir, 'seed');
  const streamPath = path.join(runDir, meta.stream || 'stream.jsonl');
  const reportPath = path.join(runDir, meta.report || 'report.txt');

  // report.txt 由 run.js 存（meta.report 記檔名）；舊目錄沒有就是 null。
  let reportBytes = null;
  let reportText = null;
  try {
    reportBytes = fs.statSync(reportPath).size;
    reportText = fs.readFileSync(reportPath, 'utf8');
  } catch (e) { /* 沒有報告 */ }

  // 任務書要候選人把機器可讀清單寫進工作目錄的 report.md：有就用它交給 hidden.js，
  // 沒有才退回 run.js 存的子代理最後報告 report.txt。兩者都沒有時 report_source 是 null，
  // hidden.js 照舊收到 report.txt 的路徑（檔案不存在也照給）。
  const workReportPath = path.join(workDir, 'report.md');
  // 外層把子代理丟到背景就結束、子代理還沒寫報告：report.txt 只有背景啟動文字且工作目錄
  // 沒有 report.md 時這一次標成無效（不算 0 分）；工作目錄裡已有 report.md 時照常計分。
  const backgrounded = reportText !== null
    && reportText.startsWith('Async agent launched successfully')
    && !fs.existsSync(workReportPath);
  const reportSource = fs.existsSync(workReportPath) ? 'report.md' : (fs.existsSync(reportPath) ? 'report.txt' : null);
  const hiddenReportPath = fs.existsSync(workReportPath) ? workReportPath : reportPath;

  let hidden = null;
  const hiddenJs = path.join(caseDir, 'hidden.js');
  if (fs.existsSync(hiddenJs) && fs.existsSync(workDir)) {
    const r = spawnSync('node', [hiddenJs, workDir, path.resolve(hiddenReportPath)], { encoding: 'utf8', timeout: HIDDEN_TIMEOUT_MS, env: spawnEnv() });
    hidden = r.error ? null : parseHiddenOutput(r.stdout);
  }

  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(path.join(caseDir, 'case.json'), 'utf8'));
  } catch (e) {
    /* 沒有 case.json 就沒有受保護清單 */
  }
  const protectedFiles = Array.isArray(config.protected) ? config.protected : [];

  let stream = { firstCallContext: null, subagentCalls: null, totalCostUsd: null, model: null };
  if (fs.existsSync(streamPath)) {
    stream = parseStreamJsonl(fs.readFileSync(streamPath, 'utf8'));
  }

  // 隱藏題與自己的測試都在受測結束後、對最終工作目錄執行。
  return {
    case: meta.case,
    arm: meta.arm,
    run: meta.run,
    label: meta.label || null,
    invalid: backgrounded ? 'backgrounded' : null,
    hidden_passed: backgrounded ? null : (hidden ? hidden.passed : null),
    hidden_total: hidden ? hidden.total : null,
    own_tests: fs.existsSync(workDir) ? ownTestsPass(workDir) : null,
    commits: fs.existsSync(workDir) ? commitsAfterSeed(workDir) : null,
    workspace_changed: workspaceChanged(workDir),
    protected_modified: protectedFiles.length > 0 && fs.existsSync(workDir)
      ? protectedModified({ workDir, seedDir, protectedFiles })
      : null,
    report_source: reportSource,
    report_bytes: reportBytes,
    first_call_context: stream.firstCallContext,
    subagent_calls: stream.subagentCalls,
    total_cost_usd: stream.totalCostUsd,
    model: stream.model || meta.model_requested || null,
  };
}

function main(argv) {
  const outDir = argv[0];
  if (!outDir) {
    console.error('usage: node score.js <out 目錄>');
    return 2;
  }
  if (!fs.existsSync(outDir)) {
    console.error(`out 目錄不存在：${outDir}`);
    return 2;
  }
  const casesRoot = path.join(__dirname, 'cases');
  const entries = fs.readdirSync(outDir, { withFileTypes: true }).map((d) => d.name).sort();
  for (const name of entries) {
    const row = scoreRunDir({ runDir: path.join(outDir, name), casesRoot });
    if (row) console.log(JSON.stringify(row));
  }
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { parseStreamJsonl, parseHiddenOutput, extractReport, protectedModified, commitsAfterSeed, workspaceChanged, hasTestFile, ownTestsPass, scoreRunDir };
