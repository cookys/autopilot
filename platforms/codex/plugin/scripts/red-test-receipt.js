#!/usr/bin/env node
'use strict';

/**
 * red-test-receipt.js — verify a fix-commit's regression test fails when the fix is reverted,
 * and emit / verify a tamper-evident red-test receipt JSON (Node built-ins only).
 *
 * Usage (generate):
 *   node scripts/red-test-receipt.js \
 *     --repo <dir> \
 *     --fix-commit <sha> \
 *     --test-cmd "<cmd>" \
 *     --test-name <name> \
 *     --out <receipt.json> \
 *     [--timeout <seconds>]
 *
 * Usage (check, for merge gate):
 *   node scripts/red-test-receipt.js \
 *     --check <receipt.json> \
 *     --fix-commit <sha> \
 *     [--repo <dir>]
 *
 * Behavior (generate):
 *   1. Opens a temporary detached git worktree under os.tmpdir() at --repo's HEAD (base_sha).
 *      The main checkout is never mutated.
 *   2. Runs `git revert --no-commit` for --fix-commit inside the detached worktree.
 *   3. Runs --test-cmd inside the detached worktree and counts failures from stdout+stderr:
 *      - node --test: `ℹ fail N` or TAP `# fail N` (N >= 1)
 *      - bash tests:  `FAIL` lines or `FAIL ... N failed` summary
 *      - pytest:      `N failed` summary line
 *   4. Always removes the temporary detached worktree and temp directory in finally.
 *   5. Writes receipt JSON to --out:
 *      { test_name, test_cmd, fix_commit, base_sha, fail_count, red_ok, reason, rc, generated_at }
 *      `red_ok` is true ONLY when test-cmd exits non-zero AND fail_count >= 1 AND not 0 tests/0 passed.
 *
 * Exit codes:
 *   0  generate: red_ok === true; check: receipt valid, fix_commit matches, red_ok === true
 *   1  generate: red_ok === false (receipt still written); check: mismatch / red_ok !== true / unreadable
 *   2  usage error / invalid arguments / invalid repo or commit (nothing written)
 */

const fs = require('fs');
// Paths treated as tests (kept at base when the fix is reverted).
const TEST_PATH_RE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rs|sh)$|(^|\/)test_[^/]*\.py$/;
const os = require('os');
const path = require('path');
const cp = require('child_process');

const GIT_TIMEOUT_MS = 30_000;
const DEFAULT_TEST_TIMEOUT_SEC = 120;
const MAX_BUFFER = 16 * 1024 * 1024;
const FULL_SHA_RE = /^[0-9a-f]{40,64}$/;

const REPO_SELECTING_GIT_VARS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
];

const NESTED_RUNNER_VARS = [
  'NODE_TEST_CONTEXT',
  'NODE_TEST_WORKER_ID',
];

function usage() {
  process.stdout.write(
    'Usage:\n' +
    '  node scripts/red-test-receipt.js --repo <dir> --fix-commit <sha> --test-cmd "<cmd>" --test-name <name> --out <receipt.json> [--revert-tests] [--timeout <sec>]\n' +
    '  node scripts/red-test-receipt.js --check <receipt.json> --fix-commit <sha> [--repo <dir>]\n' +
    '\n' +
    'Exit codes:\n' +
    '  0  red_ok=true (generate) or receipt verified (check)\n' +
    '  1  red_ok=false (generate, receipt written) or check rejected\n' +
    '  2  usage / invalid repo or commit\n'
  );
}

function makeCleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of REPO_SELECTING_GIT_VARS) {
    delete env[key];
  }
  for (const key of NESTED_RUNNER_VARS) {
    delete env[key];
  }
  return Object.assign(env, extra);
}

function runGit(repoDir, args, env) {
  return cp.spawnSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    env,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function parseTestOutput(rawOutput) {
  const clean = stripAnsi(rawOutput);
  const lines = clean.split(/\r?\n/);

  let nodeSawSummary = false;
  let nodeTests = 0;
  let nodePass = 0;
  let nodeFail = 0;

  let pytestSawSummary = false;
  let pytestFail = 0;

  let bashSawSummary = false;
  let bashSummaryFail = 0;
  let bashFailLines = 0;

  let zeroTestsSignal = false;

  for (const line of lines) {
    // 1. node --test (spec: "ℹ tests/pass/fail N", TAP: "# tests/pass/fail N")
    let m = /^\s*(?:ℹ|#)\s*tests\s+(\d+)\s*$/.exec(line);
    if (m) {
      nodeSawSummary = true;
      nodeTests += Number.parseInt(m[1], 10);
      continue;
    }
    m = /^\s*(?:ℹ|#)\s*pass\s+(\d+)\s*$/.exec(line);
    if (m) {
      nodeSawSummary = true;
      nodePass += Number.parseInt(m[1], 10);
      continue;
    }
    m = /^\s*(?:ℹ|#)\s*fail\s+(\d+)\s*$/.exec(line);
    if (m) {
      nodeSawSummary = true;
      nodeFail += Number.parseInt(m[1], 10);
      continue;
    }

    // 2. Zero-test / empty-filter signals across runners
    if (
      /^\s*collected\s+0\s+items\b/i.test(line) ||
      /\bno\s+tests\s+ran\b/i.test(line) ||
      /\b0\s+selected\b/i.test(line) ||
      /^\s*(?:PASS|OK)\b.*\b0\s+(?:assertions|tests|passed)\b/i.test(line) ||
      /^\s*0\s+tests?\b/i.test(line) ||
      /^\s*0\s+passed\s*(?:,?\s*0\s+failed)?\s*$/i.test(line) ||
      /\b0\s+passed\s+in\s+\d/i.test(line)
    ) {
      zeroTestsSignal = true;
    }

    // 3. Bash test summary line: "FAIL [name] N passed, M failed"
    m = /^\s*FAIL\b.*\b(\d+)\s+failed\b/i.exec(line);
    if (m) {
      bashSawSummary = true;
      bashSummaryFail += Number.parseInt(m[1], 10);
      continue;
    }

    // 4. Bash test individual FAIL line: "FAIL ...", "FAIL: ...", "FAIL[...]"
    if (/^\s*FAIL(?:\s|:|\[|$)/.test(line)) {
      bashFailLines += 1;
      continue;
    }

    // 5. Umbrella bash runner summary: "❌ N / M test files FAILED:"
    m = /^\s*❌\s*(\d+)\s*\/\s*\d+\s+test files FAILED\b/.exec(line);
    if (m) {
      bashSawSummary = true;
      bashSummaryFail += Number.parseInt(m[1], 10);
      continue;
    }

    // 6. Pytest summary line: "=== 2 failed, 1 passed in 0.03s ===" or "1 failed in 0.01s"
    if (/(?:={2,}.*\bin\s+\d+(?:\.\d+)?s\b.*={2,}|^\s*\d+\s+(?:failed|passed|errors?|skipped|deselected)\b.*\bin\s+\d+(?:\.\d+)?s\b)/i.test(line)) {
      pytestSawSummary = true;
      const fm = /\b(\d+)\s+failed\b/i.exec(line);
      if (fm) pytestFail += Number.parseInt(fm[1], 10);
      if (!fm && /\b0\s+passed\b/i.test(line)) zeroTestsSignal = true;
      continue;
    }
  }

  if (nodeSawSummary && nodeTests === 0) {
    return {
      failCount: 0,
      zeroTests: true,
      source: 'node-test',
      nodeTests,
      nodePass,
      nodeFail,
    };
  }

  let failCount = 0;
  let source = 'none';

  if (nodeSawSummary && nodeFail > 0) {
    failCount = nodeFail;
    source = 'node-test';
  } else if (pytestSawSummary && pytestFail > 0) {
    failCount = pytestFail;
    source = 'pytest';
  } else if (bashSawSummary) {
    failCount = bashSummaryFail;
    source = 'bash-summary';
  } else if (bashFailLines > 0) {
    failCount = bashFailLines;
    source = 'bash-fail-lines';
  } else {
    // Fallback for plain pytest-style "N failed" summary line without duration suffix
    for (const line of lines) {
      const fm = /^\s*(?:=+\s*)?(\d+)\s+failed(?:\s*,|\s*=+|\s*$)/i.exec(line);
      if (fm) {
        const n = Number.parseInt(fm[1], 10);
        if (n > 0) {
          failCount += n;
          source = 'pytest';
        }
      }
    }
  }

  const zeroTests = zeroTestsSignal && failCount === 0;
  return { failCount, zeroTests, source, nodeTests, nodePass, nodeFail };
}

function evaluateRedResult(rc, rawOutput) {
  const parsed = parseTestOutput(rawOutput);
  if (rc === 0) {
    const reason = parsed.zeroTests
      ? 'test command exited 0 with 0 tests / 0 passed'
      : 'test command exited 0 (tests still pass after reverting fix-commit)';
    return { red_ok: false, fail_count: parsed.failCount, reason };
  }
  if (parsed.zeroTests) {
    return {
      red_ok: false,
      fail_count: 0,
      reason: `no tests executed (0 tests / 0 passed; rc=${rc})`,
    };
  }
  if (parsed.failCount < 1) {
    return {
      red_ok: false,
      fail_count: 0,
      reason: `test command exited non-zero (rc=${rc}) but no test failure count found in output`,
    };
  }
  return {
    red_ok: true,
    fail_count: parsed.failCount,
    reason: '',
  };
}

function writeJsonAtomic(outPath, obj) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const stagePath = `${abs}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(stagePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.renameSync(stagePath, abs);
  } catch (err) {
    try { fs.rmSync(stagePath, { force: true }); } catch {}
    throw err;
  }
}

function resolveCommit(repoDir, ref, gitEnv, label) {
  const res = runGit(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`], gitEnv);
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    const err = new Error(`${label} not found or not a commit: ${ref}${detail ? ` (${detail})` : ''}`);
    err.exitCode = 2;
    throw err;
  }
  return res.stdout.trim();
}

function resolveRepoTop(repoDir, gitEnv) {
  if (!fs.existsSync(repoDir)) {
    const err = new Error(`repo directory does not exist: ${repoDir}`);
    err.exitCode = 2;
    throw err;
  }
  const res = runGit(repoDir, ['rev-parse', '--show-toplevel'], gitEnv);
  if (res.status !== 0) {
    const err = new Error(`not a git repository: ${repoDir}`);
    err.exitCode = 2;
    throw err;
  }
  return fs.realpathSync(res.stdout.trim());
}

function generateReceipt(opts) {
  const gitEnv = makeCleanEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: ':' });
  const testEnv = makeCleanEnv();
  const repoTop = resolveRepoTop(opts.repo, gitEnv);
  const baseSha = resolveCommit(repoTop, 'HEAD', gitEnv, 'HEAD');
  const fixCommit = resolveCommit(repoTop, opts.fixCommit, gitEnv, '--fix-commit');

  // Detect merge commit so git revert knows mainline parent (-m 1)
  const parentsRes = runGit(repoTop, ['rev-list', '--parents', '-n', '1', fixCommit], gitEnv);
  const parentTokens = parentsRes.status === 0 ? parentsRes.stdout.trim().split(/\s+/) : [];
  const isMergeCommit = parentTokens.length > 2;

  const timeoutSec = opts.timeoutSec || DEFAULT_TEST_TIMEOUT_SEC;

  let tmpRoot = '';
  let wtDir = '';
  let receipt;

  try {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'red-test-receipt-'));
    wtDir = path.join(tmpRoot, 'wt');

    const addRes = runGit(repoTop, ['worktree', 'add', '--detach', wtDir, baseSha], gitEnv);
    if (addRes.status !== 0) {
      const detail = (addRes.stderr || addRes.stdout || '').trim();
      receipt = {
        test_name: opts.testName,
        test_cmd: opts.testCmd,
        fix_commit: fixCommit,
        base_sha: baseSha,
        fail_count: 0,
        red_ok: false,
        reason: `git worktree add failed: ${detail || `rc=${addRes.status}`}`,
        rc: null,
        generated_at: new Date().toISOString(),
      };
    } else {
      const revertArgs = isMergeCommit
        ? ['revert', '--no-commit', '-m', '1', fixCommit]
        : ['revert', '--no-commit', fixCommit];
      const revRes = runGit(wtDir, revertArgs, gitEnv);

      if (revRes.status !== 0) {
        const detail = (revRes.stderr || revRes.stdout || '').trim().split(/\r?\n/)[0] || '';
        receipt = {
          test_name: opts.testName,
          test_cmd: opts.testCmd,
          fix_commit: fixCommit,
          base_sha: baseSha,
          fail_count: 0,
          red_ok: false,
          reason: `git revert --no-commit failed: ${detail || `rc=${revRes.status}`}`,
          rc: null,
          generated_at: new Date().toISOString(),
        };
      } else {
        // A fix commit normally carries its own tests: reverting them too would run the OLD tests
        // against the old code and read green. Keep the fix commit's test files at base (the new
        // tests) unless --revert-tests asks for the whole commit.
        if (!opts.revertTests) {
          const diffArgs = isMergeCommit
            ? ['diff', '--name-only', `${fixCommit}^1`, fixCommit]
            : ['diff', '--name-only', `${fixCommit}^`, fixCommit];
          const names = (runGit(wtDir, diffArgs, gitEnv).stdout || '').split(/\r?\n/).filter(Boolean);
          const tests = names.filter((f) => TEST_PATH_RE.test(f));
          for (const f of tests) {
            const exists = runGit(wtDir, ['cat-file', '-e', `${baseSha}:${f}`], gitEnv).status === 0;
            if (exists) runGit(wtDir, ['checkout', baseSha, '--', f], gitEnv);
          }
        }
        const testRes = cp.spawnSync('bash', ['-c', opts.testCmd], {
          cwd: wtDir,
          encoding: 'utf8',
          env: testEnv,
          timeout: timeoutSec * 1000,
          maxBuffer: MAX_BUFFER,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let verdict;
        let rc;
        if (testRes.error && testRes.error.code === 'ETIMEDOUT') {
          rc = 124;
          verdict = {
            red_ok: false,
            fail_count: 0,
            reason: `test command timed out after ${timeoutSec}s`,
          };
        } else if (testRes.error) {
          rc = null;
          verdict = {
            red_ok: false,
            fail_count: 0,
            reason: `test command failed to spawn: ${testRes.error.message}`,
          };
        } else if (testRes.status === null && testRes.signal) {
          rc = null;
          verdict = {
            red_ok: false,
            fail_count: 0,
            reason: `test command terminated by signal ${testRes.signal}`,
          };
        } else {
          rc = testRes.status;
          const combined = `${testRes.stdout || ''}\n${testRes.stderr || ''}`;
          verdict = evaluateRedResult(rc, combined);
        }

        receipt = {
          test_name: opts.testName,
          test_cmd: opts.testCmd,
          fix_commit: fixCommit,
          base_sha: baseSha,
          fail_count: verdict.fail_count,
          red_ok: verdict.red_ok,
          reason: verdict.reason,
          rc,
          generated_at: new Date().toISOString(),
        };
      }
    }
  } finally {
    let kept = false;
    if (wtDir) {
      const rem = runGit(repoTop, ['worktree', 'remove', '--force', wtDir], gitEnv);
      if (rem.status !== 0 && fs.existsSync(wtDir)) {
        process.stderr.write(`warning: worktree not removed, kept at ${wtDir}: ${(rem.stderr || rem.stdout || '').trim().split(/\r?\n/)[0] || 'unknown error'}\n`);
        kept = true;
      }
    }
    if (tmpRoot && !kept) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  writeJsonAtomic(opts.out, receipt);
  return receipt;
}

function checkReceipt(opts) {
  let expectedFix = opts.fixCommit;
  if (opts.repo) {
    const gitEnv = makeCleanEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: ':' });
    const repoTop = resolveRepoTop(opts.repo, gitEnv);
    expectedFix = resolveCommit(repoTop, opts.fixCommit, gitEnv, '--fix-commit');
  } else {
    expectedFix = String(expectedFix).trim().toLowerCase();
  }

  let raw;
  try {
    raw = fs.readFileSync(opts.check, 'utf8');
  } catch (err) {
    return { ok: false, reason: `cannot read receipt: ${err.message}` };
  }

  let receipt;
  try {
    receipt = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `receipt is not valid JSON: ${err.message}` };
  }

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, reason: 'receipt must be a JSON object' };
  }

  if (typeof receipt.fix_commit !== 'string' || !FULL_SHA_RE.test(receipt.fix_commit)) {
    return { ok: false, reason: 'receipt fix_commit is missing or not a full commit SHA' };
  }

  if (typeof receipt.base_sha !== 'string' || !FULL_SHA_RE.test(receipt.base_sha)) {
    return { ok: false, reason: 'receipt base_sha is missing or not a full commit SHA' };
  }

  if (receipt.fix_commit !== expectedFix) {
    return {
      ok: false,
      reason: `fix_commit mismatch: receipt has ${receipt.fix_commit}, expected ${expectedFix}`,
    };
  }

  if (receipt.red_ok !== true) {
    const detail = typeof receipt.reason === 'string' && receipt.reason ? ` (${receipt.reason})` : '';
    return { ok: false, reason: `receipt red_ok is not true${detail}` };
  }

  if (!Number.isInteger(receipt.fail_count) || receipt.fail_count < 1) {
    return { ok: false, reason: `receipt fail_count must be an integer >= 1 (got ${receipt.fail_count})` };
  }

  if (!Number.isInteger(receipt.rc) || receipt.rc === 0) {
    return { ok: false, reason: `receipt rc must be a non-zero integer (got ${receipt.rc})` };
  }

  if (typeof receipt.test_name !== 'string' || receipt.test_name.length === 0) {
    return { ok: false, reason: 'receipt test_name is missing' };
  }

  if (typeof receipt.test_cmd !== 'string' || receipt.test_cmd.length === 0) {
    return { ok: false, reason: 'receipt test_cmd is missing' };
  }

  return {
    ok: true,
    fix_commit: receipt.fix_commit,
    base_sha: receipt.base_sha,
    test_name: receipt.test_name,
    fail_count: receipt.fail_count,
    rc: receipt.rc,
  };
}

function parseArgs(argv) {
  const opts = {
    repo: null,
    fixCommit: null,
    testCmd: null,
    testName: null,
    out: null,
    check: null,
    timeoutSec: DEFAULT_TEST_TIMEOUT_SEC,
    help: false,
  };

  const takeValue = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      const err = new Error(`missing value for ${flag}`);
      err.exitCode = 2;
      throw err;
    }
    const v = argv[idx + 1];
    if (v === '') {
      const err = new Error(`empty value for ${flag}`);
      err.exitCode = 2;
      throw err;
    }
    return v;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        opts.help = true;
        break;
      case '--repo':
        opts.repo = takeValue(arg, i);
        i++;
        break;
      case '--fix-commit':
        opts.fixCommit = takeValue(arg, i);
        i++;
        break;
      case '--test-cmd':
        opts.testCmd = takeValue(arg, i);
        i++;
        break;
      case '--revert-tests':
        opts.revertTests = true;
        break;
      case '--test-name':
        opts.testName = takeValue(arg, i);
        i++;
        break;
      case '--out':
        opts.out = takeValue(arg, i);
        i++;
        break;
      case '--check':
        opts.check = takeValue(arg, i);
        i++;
        break;
      case '--timeout': {
        const raw = takeValue(arg, i);
        i++;
        const sec = Number(raw);
        if (!Number.isInteger(sec) || sec <= 0) {
          const err = new Error(`--timeout must be a positive integer (got ${raw})`);
          err.exitCode = 2;
          throw err;
        }
        opts.timeoutSec = sec;
        break;
      }
      default: {
        const err = new Error(`unknown argument: ${arg}`);
        err.exitCode = 2;
        throw err;
      }
    }
  }

  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`red-test-receipt: ${err.message}\n`);
    return err.exitCode || 2;
  }

  if (opts.help) {
    usage();
    return 0;
  }

  if (opts.check !== null) {
    if (opts.testCmd !== null || opts.testName !== null || opts.out !== null) {
      process.stderr.write('red-test-receipt: --check cannot be combined with --test-cmd, --test-name, or --out\n');
      return 2;
    }
    if (!opts.fixCommit) {
      process.stderr.write('red-test-receipt: --check requires --fix-commit <sha>\n');
      return 2;
    }
    try {
      const result = checkReceipt(opts);
      process.stdout.write(JSON.stringify(result) + '\n');
      if (!result.ok) {
        process.stderr.write(`red-test-receipt --check failed: ${result.reason}\n`);
        return 1;
      }
      return 0;
    } catch (err) {
      process.stderr.write(`red-test-receipt: ${err.message}\n`);
      return err.exitCode || 2;
    }
  }

  const missing = [];
  if (!opts.repo) missing.push('--repo');
  if (!opts.fixCommit) missing.push('--fix-commit');
  if (!opts.testCmd) missing.push('--test-cmd');
  if (!opts.testName) missing.push('--test-name');
  if (!opts.out) missing.push('--out');
  if (missing.length > 0) {
    process.stderr.write(`red-test-receipt: missing required flag(s): ${missing.join(', ')}\n`);
    return 2;
  }

  try {
    const receipt = generateReceipt(opts);
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n');
    return receipt.red_ok ? 0 : 1;
  } catch (err) {
    process.stderr.write(`red-test-receipt: ${err.message}\n`);
    return err.exitCode || 2;
  }
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  parseTestOutput,
  evaluateRedResult,
  generateReceipt,
  checkReceipt,
  parseArgs,
  main,
};
