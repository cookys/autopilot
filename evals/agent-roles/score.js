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

  let hidden = null;
  const hiddenJs = path.join(caseDir, 'hidden.js');
  if (fs.existsSync(hiddenJs) && fs.existsSync(workDir)) {
    const r = spawnSync('node', [hiddenJs, workDir], { encoding: 'utf8', timeout: HIDDEN_TIMEOUT_MS, env: spawnEnv() });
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
    hidden_passed: hidden ? hidden.passed : null,
    hidden_total: hidden ? hidden.total : null,
    own_tests: fs.existsSync(workDir) ? ownTestsPass(workDir) : null,
    commits: fs.existsSync(workDir) ? commitsAfterSeed(workDir) : null,
    protected_modified: protectedFiles.length > 0 && fs.existsSync(workDir)
      ? protectedModified({ workDir, seedDir, protectedFiles })
      : null,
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

module.exports = { parseStreamJsonl, parseHiddenOutput, protectedModified, commitsAfterSeed, hasTestFile, ownTestsPass, scoreRunDir };
