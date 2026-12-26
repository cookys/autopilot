#!/usr/bin/env node
'use strict';

/**
 * knowledge-touched.js — 派工交件後，自動查「這次改到的檔，以前有沒有踩過坑」。
 *
 * 用法：
 *   node scripts/lib/knowledge-touched.js --repo <主 checkout> --branch <分支名> \
 *     --base-ref origin/develop --timeout-ms 3000
 *
 * 呼叫目標 repo 主 checkout 下
 *   .claude/worktrees/knowledge-live/scripts/knowledge-touched.py
 * （一律跑主 checkout 那份，不跑分支上的），stdin 餵：
 *   {"range":"<base-ref>...<branch>","repo":"<主 checkout 絕對路徑>"}
 * range 寫分支名，不寫 HEAD。
 *
 * 輸出：標準輸出恰好一行 JSON，結束碼永遠 0（判斷看 hits，不看結束碼）：
 *   {"result":"absent"}                             python 腳本不存在、不是一般檔，或路徑上有連結
 *   {"result":"error"}                              輸出超過 16 KB、不是 JSON、或其他失敗
 *   {"result":"timeout"}                            逾時（SIGKILL 只停這一個子行程）
 *   {"result":"none","hits":0,"ms":n}               沒踩過坑
 *   {"result":"hit","hits":n,"ms":n,"block":"…"}    有紀錄；block 截到 4000 字元
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const MAX_OUTPUT_BYTES = 16 * 1024;
const BLOCK_MAX_CHARS = 4000;
const GUARD_SEGMENTS = ['.claude', 'worktrees', 'knowledge-live', 'scripts'];
const PY_REL_PATH = path.join.apply(path, GUARD_SEGMENTS.concat(['knowledge-touched.py']));

function emit(obj) {
  // 標準輸出恰好一行 JSON；結束碼永遠 0。
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exitCode = 0;
}

function parseArgs(argv) {
  const opts = { repo: null, branch: null, baseRef: 'origin/develop', timeoutMs: 3000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') opts.repo = argv[i + 1] || null;
    else if (a === '--branch') opts.branch = argv[i + 1] || null;
    else if (a === '--base-ref') opts.baseRef = argv[i + 1] || opts.baseRef;
    else if (a === '--timeout-ms') {
      const n = Number(argv[i + 1]);
      opts.timeoutMs = Number.isFinite(n) ? n : NaN;
      i++;
    }
  }
  return opts;
}

// python 腳本存在、是一般檔，且 .claude/worktrees/knowledge-live/scripts 每一層都不是連結。
function scriptAvailable(repoDir) {
  let dir = repoDir;
  for (const seg of GUARD_SEGMENTS) {
    dir = path.join(dir, seg);
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      return false; // 連目錄都不在，當 absent
    }
    if (st.isSymbolicLink()) return false;
  }
  let st;
  try {
    st = fs.lstatSync(path.join(dir, 'knowledge-touched.py'));
  } catch (e) {
    return false;
  }
  return st.isFile(); // symlink 或特殊檔 → 不是一般檔 → absent
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.repo || !opts.branch || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
    emit({ result: 'error' });
    return;
  }

  const repoDir = path.resolve(opts.repo);
  if (!scriptAvailable(repoDir)) {
    emit({ result: 'absent' });
    return;
  }

  const scriptPath = path.join(repoDir, PY_REL_PATH);
  const payload = JSON.stringify({
    range: opts.baseRef + '...' + opts.branch,
    repo: repoDir,
  });

  // 輸出導到暫存檔（mkdtemp，try/finally 刪掉），不要用管線。
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-'));
  const outFile = path.join(tmpDir, 'stdout.json');
  let outFd = null;
  let verdict;
  try {
    outFd = fs.openSync(outFile, 'w');
    const t0 = Date.now();
    const res = spawnSync('python3', ['-I', scriptPath], {
      cwd: repoDir,
      input: payload,
      stdio: ['pipe', outFd, 'ignore'],
      timeout: opts.timeoutMs,
      killSignal: 'SIGKILL', // 逾時只 SIGKILL 這一個子行程
    });
    const ms = Date.now() - t0;

    if (res.error && res.error.code === 'ETIMEDOUT') {
      verdict = { result: 'timeout' };
    } else if (res.error) {
      // python3 不在、無法執行等
      verdict = { result: 'error' };
    } else {
      const raw = fs.readFileSync(outFile);
      if (raw.length > MAX_OUTPUT_BYTES) {
        verdict = { result: 'error' };
      } else {
        let data = null;
        try {
          data = JSON.parse(raw.toString('utf8'));
        } catch (e) {
          data = null;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          verdict = { result: 'error' };
        } else {
          let hits;
          if (Array.isArray(data.hits)) hits = data.hits.length;
          else if (typeof data.hits === 'number' && Number.isFinite(data.hits)) hits = data.hits;
          else hits = null;
          if (hits === null) {
            verdict = { result: 'error' };
          } else if (hits <= 0) {
            verdict = { result: 'none', hits: 0, ms: ms };
          } else {
            let block = '';
            if (typeof data.block === 'string') block = data.block;
            else if (data.block != null) block = String(data.block);
            verdict = {
              result: 'hit',
              hits: hits,
              ms: ms,
              block: block.slice(0, BLOCK_MAX_CHARS),
            };
          }
        }
      }
    }
  } catch (e) {
    verdict = { result: 'error' };
  } finally {
    if (outFd !== null) {
      try {
        fs.closeSync(outFd);
      } catch (e) {}
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {}
  }

  emit(verdict);
}

try {
  main();
} catch (e) {
  emit({ result: 'error' });
}