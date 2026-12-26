#!/usr/bin/env node
'use strict';

// agent-roles 題組 runner。
// 用法：
//   node evals/agent-roles/run.js --case <題名> --arm role|baseline --runs <n> \
//     --out <repo 外的暫存目錄> [--model sonnet] [--agent-file <候選角色檔>] [--label <名稱>] [--dry-run]
// 規則：每一次執行在 --out 下開新子目錄（遞迴複製 seed、git init、設定本機 git 身份並提交；
// role 臂另做只含該角色定義檔的暫時外掛），以 stream-json 跑一次 claude。命令帶
// --allowedTools（取自 case.json）。任務不寫死在程式裡：外層提示只叫子代理去讀
// case.json 的 brief，工作目錄以參數帶入。結束後從 stream.jsonl 取子代理自己的最後報告
// 存成該目錄的 report.txt（取不到不建檔）。--agent-file 把候選角色檔換進暫時外掛；
// --label 進執行目錄名與 meta。逾時 600 秒、同時最多 4 個、子行程環境拿掉 FLEET_ADDRESS。
// --dry-run 只印會跑的命令。不刪任何目錄。
// 帳號檢查層與 evals/context-budget-t2/run-t2-eval.js 同一套（scripts/lib/eval-account.js）：
// --dry-run 不需要帳號；任何 spawn 之前先 gate，註冊表壞掉整支退出；有註冊表且 active 時
// claude 經 claude-account.js exec 帶 alias token，否則照舊直接跑。spawn 失敗（如 PATH 沒有
// claude）記成該次執行 ok:false，不讓整支程式垮掉。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

let evalAccount = null;
try { evalAccount = require('../../scripts/lib/eval-account.js'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }

// extractReport 由 score.js 匯出（有單元測試），run.js 只負責呼叫與存檔。
const { extractReport } = require('./score.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TIMEOUT_MS = 600000;
const MAX_CONCURRENT = 4;
const PLUGIN_NAME = 'agent-roles-eval';

class UsageError extends Error {}

function usage() {
  return `usage: node run.js --case <題名> --arm role|baseline --runs <n> --out <repo 外暫存目錄> [--model <model>] [--agent-file <路徑>] [--label <名稱>] [--dry-run]（--model 預設 sonnet）`;
}

function parseArgs(argv) {
  const out = { case: null, arm: null, runs: null, out: null, model: 'sonnet', dryRun: false, agentFile: null, label: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const take = (name) => {
      if (argv[i + 1] === undefined) throw new UsageError(`缺 ${name} 的值`);
      return argv[++i];
    };
    if (a === '--case') out.case = take(a);
    else if (a === '--arm') out.arm = take(a);
    else if (a === '--runs') out.runs = Number(take(a));
    else if (a === '--out') out.out = take(a);
    else if (a === '--model') out.model = take(a);
    else if (a === '--agent-file') out.agentFile = take(a);
    else if (a === '--label') out.label = take(a);
    else if (a === '--dry-run') out.dryRun = true;
    else throw new UsageError(`不認得的參數：${a}`);
  }
  if (!out.case) throw new UsageError('缺 --case');
  if (out.arm !== 'role' && out.arm !== 'baseline') throw new UsageError('--arm 只收 role|baseline');
  if (!Number.isInteger(out.runs) || out.runs < 1) throw new UsageError('--runs 要是大於 0 的整數');
  if (!out.out) throw new UsageError('缺 --out');
  if (out.agentFile && out.arm !== 'role') throw new UsageError('--agent-file 只能和 --arm role 一起用');
  if (out.label !== null && !/^[a-z0-9-]{1,24}$/.test(out.label)) throw new UsageError('--label 只准 [a-z0-9-]，最長 24');
  return out;
}

function assertOutOutsideRepo(outPath) {
  const abs = path.resolve(outPath);
  const rel = path.relative(REPO_ROOT, abs);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new UsageError(
      `--out 在 repo 內（${abs}）：原始輸出含對話，不能進公開 repo，請用 repo 外的暫存目錄`,
    );
  }
  return abs;
}

function shellQuote(s) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失敗（exit ${r.status}）：${(r.stderr || '').trim()}`);
  }
  return r;
}

function loadCase(caseName) {
  const caseDir = path.join(__dirname, 'cases', caseName);
  const caseJson = path.join(caseDir, 'case.json');
  if (!fs.existsSync(caseJson)) {
    throw new UsageError(`找不到題目 ${caseName}（${caseJson} 不存在）`);
  }
  return { caseDir, seedDir: path.join(caseDir, 'seed'), config: JSON.parse(fs.readFileSync(caseJson, 'utf8')) };
}

// 角色臂的子代理型別來自暫時外掛，型別為 <外掛名>:<角色>；baseline 用內建型別。
function subagentTypeFor(config, arm) {
  return arm === 'role' ? `${PLUGIN_NAME}:${config.role}` : config.baseline;
}

// 任務不寫死在程式裡：交給子代理的內容固定是「讀 <工作目錄>/<brief> 照做」，
// brief 檔名取自 case.json。外層提示用英文，只負責把任務原文原封轉交。
function taskPrompt({ workDir, brief, subagentType, model }) {
  const subagentPrompt = `讀 ${workDir}/${brief} 照做，工作目錄 ${workDir}`;
  return `Call the Agent tool exactly once with subagent_type "${subagentType}", model ${model}, prompt: "${subagentPrompt}". Wait for it, then repeat its final report verbatim.`;
}

function buildClaudeArgs({ prompt, pluginRoot, model, allowedTools }) {
  const args = ['claude', '-p', prompt];
  if (pluginRoot) args.push('--plugin-dir', pluginRoot);
  if (allowedTools) args.push('--allowedTools', allowedTools);
  args.push('--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose');
  if (model) args.push('--model', model);
  return args;
}

// 執行目錄名：<題>-<arm>-r<次>；給 --label 時是 <題>-<arm>-<label>-r<次>。
function runDirName(caseName, arm, label, index) {
  return `${caseName}-${arm}${label ? `-${label}` : ''}-r${index}`;
}

function setupRunDir({ runDir, seedDir }) {
  if (fs.existsSync(runDir)) {
    throw new Error(`執行目錄已存在：${runDir}（不覆蓋不刪除，請換 --out 或先手動清走）`);
  }
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.cpSync(seedDir, work, { recursive: true }); // 遞迴複製，seed 可以有子目錄
  git(work, ['init', '-q', '-b', 'main']);
  // 身份設在工作目錄的本機設定，受測子代理才提交得了。
  git(work, ['config', 'user.name', 'agent-roles-eval']);
  git(work, ['config', 'user.email', 'agent-roles-eval@example.invalid']);
  git(work, ['config', 'commit.gpgsign', 'false']);
  git(work, ['config', 'core.hooksPath', '/dev/null']); // 主機的全域提交掛鉤不該影響題目
  git(work, ['add', '-A']);
  git(work, ['commit', '-qm', 'seed']);
  return work;
}

// 暫時外掛只含一個角色定義檔：給了 agentFile（--agent-file 的候選角色檔）就用它，
// 沒給照舊用 repo 裡的 agents/<role>.md。回傳實際用的來源路徑供 meta 記錄。
function makePlugin({ runDir, role, agentFile }) {
  const pluginRoot = path.join(runDir, 'plugin');
  const source = agentFile || path.join(REPO_ROOT, 'agents', `${role}.md`);
  fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: PLUGIN_NAME, version: '0.0.1' }, null, 2),
  );
  fs.copyFileSync(source, path.join(pluginRoot, 'agents', `${role}.md`));
  return { pluginRoot, source };
}

function childEnv() {
  const env = { ...process.env };
  delete env.FLEET_ADDRESS; // 子行程不走本機 fleet
  // 外層把子代理丟到背景會先結束、子代理還沒寫報告，這一次就被當 0 分；關掉背景任務避免這種廢 run。
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  return env;
}

function runOne({ caseName, arm, index, outDir, model, accountActive, agentFile, label }) {
  return new Promise((resolve) => {
    const runDir = path.join(outDir, runDirName(caseName, arm, label, index));
    let config;
    let work;
    try {
      ({ config } = loadCase(caseName));
      work = setupRunDir({ runDir, seedDir: path.join(__dirname, 'cases', caseName, 'seed') });
    } catch (e) {
      resolve({ index, ok: false, error: String(e.message || e) });
      return;
    }

    let pluginRoot = null;
    let agentFileMeta = null; // 實際用的角色檔指紋；baseline 維持 null
    if (arm === 'role') {
      try {
        const plugin = makePlugin({ runDir, role: config.role, agentFile });
        pluginRoot = plugin.pluginRoot;
        const buf = fs.readFileSync(plugin.source);
        agentFileMeta = {
          agent_file_sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          agent_file_bytes: buf.length,
        };
      } catch (e) {
        resolve({ index, ok: false, error: String(e.message || e) });
        return;
      }
    }

    const prompt = taskPrompt({ workDir: work, brief: config.brief, subagentType: subagentTypeFor(config, arm), model });
    const args = buildClaudeArgs({ prompt, pluginRoot, model, allowedTools: config.allowedTools });
    const argvLine = args.map(shellQuote).join(' ');

    const startedAt = new Date().toISOString();
    // active 時與 run-t2-eval.js 同一寫法：claude 經 claude-account.js exec 帶 alias token。
    const spec = accountActive ? evalAccount.wrap('claude', args.slice(1), 'agent-roles-eval') : { cmd: args[0], args: args.slice(1) };
    let spawnError = null;
    const child = spawn(spec.cmd, spec.args, { cwd: work, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    // spawn 失敗（例如 PATH 裡沒有 claude）：記成這一次的失敗原因，不讓整支程式垮掉。
    child.on('error', (e) => { spawnError = e; });
    const streamPath = path.join(runDir, 'stream.jsonl');
    const stream = fs.createWriteStream(streamPath);
    const stderrChunks = [];
    child.stdout.pipe(stream);
    child.stderr.on('data', (d) => stderrChunks.push(d));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) { /* 已退出 */ }
      }, 5000).unref();
    }, TIMEOUT_MS);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      let settled = false;
      // stream.jsonl 要等寫檔串流 flush 完才能讀：meta、報告、resolve 全部挪到這之後。
      const finish = () => {
        if (settled) return;
        settled = true;
        let report = null;
        try {
          report = extractReport(fs.readFileSync(streamPath, 'utf8'));
        } catch (e) { /* stream 讀不到就當沒有報告 */ }
        const meta = {
          case: caseName,
          arm,
          run: index,
          label: label || null,
          model_requested: model || null,
          agent_file_sha256: agentFileMeta ? agentFileMeta.agent_file_sha256 : null,
          agent_file_bytes: agentFileMeta ? agentFileMeta.agent_file_bytes : null,
          report: report === null ? null : 'report.txt',
          command: args,
          cwd: work,
          stream: 'stream.jsonl',
          started_at: startedAt,
          ended_at: new Date().toISOString(),
          exit_code: code,
          signal,
          timed_out: timedOut,
        };
        if (spawnError) meta.spawn_error = String(spawnError.message || spawnError);
        if (report !== null) fs.writeFileSync(path.join(runDir, 'report.txt'), report);
        fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2));
        fs.writeFileSync(path.join(runDir, 'stderr.txt'), stderrChunks.join(''));
        resolve({
          index,
          ok: !spawnError && !timedOut && code === 0,
          error: spawnError ? `spawn ${spec.cmd} 失敗：${spawnError.message || spawnError}` : undefined,
          runDir,
          timedOut,
          exitCode: code,
          argvLine,
        });
      };
      stream.on('error', finish); // 寫檔出錯也要收尾，不能掛著不 resolve
      stream.end(finish);
    });
  });
}

async function runPool(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return results;
}

async function main(argv) {
  const opts = parseArgs(argv);
  assertOutOutsideRepo(opts.out);
  const { config } = loadCase(opts.case);

  if (opts.dryRun) {
    console.log(`# dry-run：不呼叫 claude、不建目錄。題目 ${opts.case} arm=${opts.arm} runs=${opts.runs}${opts.label ? ` label=${opts.label}` : ''}`);
    for (let i = 1; i <= opts.runs; i++) {
      const runDir = path.join(path.resolve(opts.out), runDirName(opts.case, opts.arm, opts.label, i));
      const pluginRoot = opts.arm === 'role' ? path.join(runDir, 'plugin') : null;
      const prompt = taskPrompt({
        workDir: path.join(runDir, 'work'),
        brief: config.brief,
        subagentType: subagentTypeFor(config, opts.arm),
        model: opts.model,
      });
      const args = buildClaudeArgs({ prompt, pluginRoot, model: opts.model, allowedTools: config.allowedTools });
      console.log(`run ${i}: (在 ${runDir} 下建 work=seed 複製+git init+本機 git 身份+commit${opts.arm === 'role' ? '、plugin=只含 ' + config.role + ' 定義' + (opts.agentFile ? `（用 ${opts.agentFile}）` : '') : ''})`);
      console.log(`  ${args.map(shellQuote).join(' ')}`);
    }
    return 0;
  }

  // 帳號檢查層（與 run-t2-eval.js 同一套、同樣的拒絕方式）：任何 spawn 之前 gate。
  // helper 缺失或註冊表壞掉都在這裡退出，什麼都不啟動；--dry-run 在上面已先返回，不需要帳號。
  let accountActive = false;
  if (!evalAccount) {
    console.error('eval-account: the account-layer helper is missing; refusing to start (nothing was spawned)');
    return 2;
  }
  const g = evalAccount.gate('agent-roles-eval');
  if (g.state === 'broken') return g.exit;
  accountActive = g.state === 'active';

  fs.mkdirSync(path.resolve(opts.out), { recursive: true });
  const jobs = [];
  for (let i = 1; i <= opts.runs; i++) {
    jobs.push(() => runOne({
      caseName: opts.case,
      arm: opts.arm,
      index: i,
      outDir: path.resolve(opts.out),
      model: opts.model,
      accountActive,
      agentFile: opts.agentFile,
      label: opts.label,
    }));
  }
  const results = await runPool(jobs, MAX_CONCURRENT);
  let ok = true;
  for (const r of results) {
    if (!r.ok) {
      ok = false;
      console.error(`run ${r.index} 失敗：${r.error || (r.timedOut ? '逾時 600s' : `exit ${r.exitCode}`)}`);
    }
  }
  return ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e instanceof UsageError ? `${usage()}\n${e.message}` : e.stack || String(e));
      process.exit(e instanceof UsageError ? 2 : 1);
    });
}

module.exports = {
  REPO_ROOT,
  parseArgs,
  assertOutOutsideRepo,
  buildClaudeArgs,
  taskPrompt,
  subagentTypeFor,
  shellQuote,
  childEnv,
  loadCase,
  runDirName,
  TIMEOUT_MS,
  MAX_CONCURRENT,
};
