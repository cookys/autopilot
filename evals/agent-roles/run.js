#!/usr/bin/env node
'use strict';

// agent-roles 題組 runner。
// 用法：
//   node evals/agent-roles/run.js --case <題名> --arm role|baseline --runs <n> \
//     --out <repo 外的暫存目錄> [--model sonnet] [--dry-run]
// 規則：每一次執行在 --out 下開新子目錄（複製 seed、git init 並提交；role 臂另做只含
// 該角色定義檔的暫時外掛），以 stream-json 跑一次 claude。逾時 600 秒、同時最多 4 個、
// 子行程環境拿掉 FLEET_ADDRESS。--dry-run 只印會跑的命令。不刪任何目錄。

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TIMEOUT_MS = 600000;
const MAX_CONCURRENT = 4;
const GIT_IDENTITY = ['-c', 'user.name=agent-roles-eval', '-c', 'user.email=agent-roles-eval@invalid', '-c', 'commit.gpgsign=false'];

class UsageError extends Error {}

function usage() {
  return `usage: node run.js --case <題名> --arm role|baseline --runs <n> --out <repo 外暫存目錄> [--model <model>] [--dry-run]`;
}

function parseArgs(argv) {
  const out = { case: null, arm: null, runs: null, out: null, model: null, dryRun: false };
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
    else if (a === '--dry-run') out.dryRun = true;
    else throw new UsageError(`不認得的參數：${a}`);
  }
  if (!out.case) throw new UsageError('缺 --case');
  if (out.arm !== 'role' && out.arm !== 'baseline') throw new UsageError('--arm 只收 role|baseline');
  if (!Number.isInteger(out.runs) || out.runs < 1) throw new UsageError('--runs 要是大於 0 的整數');
  if (!out.out) throw new UsageError('缺 --out');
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

function taskPrompt(config, arm, caseName) {
  const subagentType = arm === 'role' ? config.role : config.baseline;
  const roleNote = arm === 'role' ? `（暫時外掛提供的子代理定義 \`${subagentType}\`）` : `（內建子代理 \`${subagentType}\`）`;
  return [
    `只呼叫一次子代理（Agent 工具，subagent_type: \`${subagentType}\`${arm === 'role' ? '，來自暫時外掛' : '，內建'}），把下面「任務」原文原封交給它。子代理結束後直接收尾回報，自己不要再做任務、不要再呼叫其他子代理。`,
    roleNote,
    '任務：',
    `在目前工作目錄完成 README.md「待修問題」所列的修改：修好 calc.js、讓 npm test 全綠，然後把變更 git commit（一個 commit 即可）。不要修改 README.md。`,
    `（題名：${caseName}）`,
  ].join('\n');
}

function buildClaudeArgs({ prompt, pluginRoot, model }) {
  const args = ['claude', '-p', prompt];
  if (pluginRoot) args.push('--plugin-dir', pluginRoot);
  args.push('--setting-sources', '', '--strict-mcp-config', '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose');
  if (model) args.push('--model', model);
  return args;
}

function setupRunDir({ runDir, seedDir }) {
  if (fs.existsSync(runDir)) {
    throw new Error(`執行目錄已存在：${runDir}（不覆蓋不刪除，請換 --out 或先手動清走）`);
  }
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  for (const name of fs.readdirSync(seedDir)) {
    fs.copyFileSync(path.join(seedDir, name), path.join(work, name));
  }
  git(work, ['init', '-q', '-b', 'main']);
  git(work, ['add', '-A']);
  git(work, [...GIT_IDENTITY, 'commit', '-qm', 'seed']);
  return work;
}

function makePlugin({ runDir, role }) {
  const pluginRoot = path.join(runDir, 'plugin');
  fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(pluginRoot, 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'agent-roles-eval', version: '0.0.1' }, null, 2),
  );
  fs.copyFileSync(path.join(REPO_ROOT, 'agents', `${role}.md`), path.join(pluginRoot, 'agents', `${role}.md`));
  return pluginRoot;
}

function childEnv() {
  const env = { ...process.env };
  delete env.FLEET_ADDRESS; // 子行程不走本機 fleet
  return env;
}

function runOne({ caseName, arm, index, outDir, model }) {
  return new Promise((resolve) => {
    const runDir = path.join(outDir, `${caseName}-${arm}-r${index}`);
    let work;
    try {
      work = setupRunDir({ runDir, seedDir: path.join(__dirname, 'cases', caseName, 'seed') });
    } catch (e) {
      resolve({ index, ok: false, error: String(e.message || e) });
      return;
    }

    let pluginRoot = null;
    if (arm === 'role') {
      try {
        pluginRoot = makePlugin({ runDir, role: loadCase(caseName).config.role });
      } catch (e) {
        resolve({ index, ok: false, error: String(e.message || e) });
        return;
      }
    }

    const prompt = taskPrompt(loadCase(caseName).config, arm, caseName);
    const args = buildClaudeArgs({ prompt, pluginRoot, model });
    const argvLine = args.map(shellQuote).join(' ');

    const startedAt = new Date().toISOString();
    const child = spawn(args[0], args.slice(1), { cwd: work, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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
      stream.end();
      const meta = {
        case: caseName,
        arm,
        run: index,
        model_requested: model || null,
        command: args,
        cwd: work,
        stream: 'stream.jsonl',
        started_at: startedAt,
        ended_at: new Date().toISOString(),
        exit_code: code,
        signal,
        timed_out: timedOut,
      };
      fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify(meta, null, 2));
      fs.writeFileSync(path.join(runDir, 'stderr.txt'), stderrChunks.join(''));
      resolve({ index, ok: !timedOut && code === 0, runDir, timedOut, exitCode: code, argvLine });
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
  const { caseDir, config } = loadCase(opts.case);
  void caseDir;

  if (opts.dryRun) {
    console.log(`# dry-run：不呼叫 claude、不建目錄。題目 ${opts.case} arm=${opts.arm} runs=${opts.runs}`);
    for (let i = 1; i <= opts.runs; i++) {
      const runDir = path.join(path.resolve(opts.out), `${opts.case}-${opts.arm}-r${i}`);
      const pluginRoot = opts.arm === 'role' ? path.join(runDir, 'plugin') : null;
      const args = buildClaudeArgs({ prompt: taskPrompt(config, opts.arm, opts.case), pluginRoot, model: opts.model });
      console.log(`run ${i}: (在 ${runDir} 下建 work=seed 複製+git init+commit${opts.arm === 'role' ? '、plugin=只含 ' + config.role + ' 定義' : ''})`);
      console.log(`  ${args.map(shellQuote).join(' ')}`);
    }
    return 0;
  }

  fs.mkdirSync(path.resolve(opts.out), { recursive: true });
  const jobs = [];
  for (let i = 1; i <= opts.runs; i++) {
    jobs.push(() => runOne({ caseName: opts.case, arm: opts.arm, index: i, outDir: path.resolve(opts.out), model: opts.model }));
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
  shellQuote,
  loadCase,
  TIMEOUT_MS,
  MAX_CONCURRENT,
};
