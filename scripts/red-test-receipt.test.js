'use strict';

require('./lib/test-git-env.js');

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, 'red-test-receipt.js');
const GIT_ID = ['-c', 'user.email=test@example.com', '-c', 'user.name=Test User', '-c', 'commit.gpgsign=false'];

function git(cwd, args, env) {
  const res = spawnSync('git', [...GIT_ID, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
  assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'red-test-receipt-sb-'));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const env = {
    ...process.env,
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  };

  git(repo, ['init', '-q', '-b', 'main'], env);

  // Commit 1: buggy implementation
  fs.writeFileSync(
    path.join(repo, 'calc.js'),
    "'use strict';\nmodule.exports = { add: (a, b) => a - b, alwaysTrue: () => true };\n",
    'utf8'
  );
  git(repo, ['add', 'calc.js'], env);
  git(repo, ['commit', '-q', '-m', 'init buggy calc'], env);
  const buggySha = git(repo, ['rev-parse', 'HEAD'], env);

  // Commit 2: fix-commit (fixes add)
  fs.writeFileSync(
    path.join(repo, 'calc.js'),
    "'use strict';\nmodule.exports = { add: (a, b) => a + b, alwaysTrue: () => true };\n",
    'utf8'
  );
  git(repo, ['add', 'calc.js'], env);
  git(repo, ['commit', '-q', '-m', 'fix add bug'], env);
  const fixSha = git(repo, ['rev-parse', 'HEAD'], env);

  // Commit 3: regression test + still-green test + empty test + bash test
  fs.writeFileSync(
    path.join(repo, 'calc.test.js'),
    [
      "'use strict';",
      "const test = require('node:test');",
      "const assert = require('node:assert');",
      "const { add, alwaysTrue } = require('./calc.js');",
      "test('add returns sum', () => { assert.strictEqual(add(2, 3), 5); });",
      "test('alwaysTrue stays green', () => { assert.strictEqual(alwaysTrue(), true); });",
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(repo, 'empty.test.js'), "'use strict';\n", 'utf8');
  fs.writeFileSync(
    path.join(repo, 'calc.test.sh'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'res=$(node -e "console.log(require(\'./calc.js\').add(2, 3))")',
      'if [ "$res" != "5" ]; then',
      '  echo "FAIL [calc-sh] expected 5, got $res"',
      '  exit 1',
      'fi',
      'echo "PASS [calc-sh] 1 assertions"',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o755 }
  );
  git(repo, ['add', 'calc.test.js', 'empty.test.js', 'calc.test.sh'], env);
  git(repo, ['commit', '-q', '-m', 'add regression tests'], env);
  const headSha = git(repo, ['rev-parse', 'HEAD'], env);

  return {
    root,
    home,
    tmp,
    repo,
    env,
    buggySha,
    fixSha,
    headSha,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env,
    timeout: 30000,
  });
}

test('true red (node --test): reverting fix-commit causes test failure -> red_ok=true, worktree cleaned, main checkout untouched', () => {
  const sb = makeSandbox();
  try {
    // Untracked marker file in main checkout to verify zero mutation
    const markerPath = path.join(sb.repo, 'UNTRACKED_MARKER.txt');
    fs.writeFileSync(markerPath, 'keep-me\n', 'utf8');
    const calcBefore = fs.readFileSync(path.join(sb.repo, 'calc.js'), 'utf8');
    const outPath = path.join(sb.root, 'out', 'receipt.json');

    const res = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test --test-name-pattern="add returns sum" calc.test.js',
      '--test-name', 'add returns sum',
      '--out', outPath,
    ], sb.env);

    assert.strictEqual(res.status, 0, `expected rc=0, stderr=${res.stderr}, stdout=${res.stdout}`);
    assert.ok(fs.existsSync(outPath), 'receipt file should be written');

    const receipt = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.strictEqual(receipt.test_name, 'add returns sum');
    assert.strictEqual(receipt.test_cmd, 'node --test --test-name-pattern="add returns sum" calc.test.js');
    assert.strictEqual(receipt.fix_commit, sb.fixSha);
    assert.strictEqual(receipt.base_sha, sb.headSha);
    assert.strictEqual(receipt.fail_count, 1);
    assert.strictEqual(receipt.red_ok, true);
    assert.strictEqual(receipt.reason, '');
    assert.strictEqual(receipt.rc, 1);
    assert.match(receipt.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // Main checkout completely untouched
    assert.strictEqual(fs.readFileSync(path.join(sb.repo, 'calc.js'), 'utf8'), calcBefore);
    assert.strictEqual(fs.readFileSync(markerPath, 'utf8'), 'keep-me\n');
    assert.strictEqual(git(sb.repo, ['rev-parse', 'HEAD'], sb.env), sb.headSha);
    assert.strictEqual(git(sb.repo, ['status', '--porcelain'], sb.env), '?? UNTRACKED_MARKER.txt');

    // Detached worktree removed & tmp dir clean
    const wtList = git(sb.repo, ['worktree', 'list', '--porcelain'], sb.env);
    const wtCount = wtList.split('\n').filter((l) => l.startsWith('worktree ')).length;
    assert.strictEqual(wtCount, 1, `expected only main worktree, got:\n${wtList}`);
    const leftover = fs.readdirSync(sb.tmp).filter((n) => n.startsWith('red-test-receipt-'));
    assert.deepStrictEqual(leftover, [], `expected no tmp residue, found: ${leftover}`);

    // --check accepts matching sha + red_ok=true
    const chk = runCli(['--check', outPath, '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(chk.status, 0, `expected --check rc=0, stderr=${chk.stderr}`);
    const chkJson = JSON.parse(chk.stdout);
    assert.strictEqual(chkJson.ok, true);
    assert.strictEqual(chkJson.fix_commit, sb.fixSha);
  } finally {
    sb.cleanup();
  }
});

test('true red (bash FAIL lines and pytest N failed formats) -> red_ok=true', () => {
  const sb = makeSandbox();
  try {
    // Bash test with FAIL line
    const bashOut = path.join(sb.root, 'bash-receipt.json');
    const bashRes = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'bash calc.test.sh',
      '--test-name', 'calc-sh',
      '--out', bashOut,
    ], sb.env);
    assert.strictEqual(bashRes.status, 0, bashRes.stderr);
    const bashReceipt = JSON.parse(fs.readFileSync(bashOut, 'utf8'));
    assert.strictEqual(bashReceipt.red_ok, true);
    assert.strictEqual(bashReceipt.fail_count, 1);
    assert.strictEqual(bashReceipt.rc, 1);

    // Pytest-style summary output when fix is reverted
    const pytestOut = path.join(sb.root, 'pytest-receipt.json');
    const pytestCmd = [
      'res=$(node -e "console.log(require(\'./calc.js\').add(2, 3))")',
      'if [ "$res" != "5" ]; then',
      '  echo "FAILED test_calc.py::test_add_a - AssertionError"',
      '  echo "FAILED test_calc.py::test_add_b - AssertionError"',
      '  echo "========================= 2 failed, 1 passed in 0.04s ========================="',
      '  exit 1',
      'fi',
      'echo "========================= 3 passed in 0.02s ========================="',
    ].join('\n');
    const pyRes = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', pytestCmd,
      '--test-name', 'pytest-add',
      '--out', pytestOut,
    ], sb.env);
    assert.strictEqual(pyRes.status, 0, pyRes.stderr);
    const pyReceipt = JSON.parse(fs.readFileSync(pytestOut, 'utf8'));
    assert.strictEqual(pyReceipt.red_ok, true);
    assert.strictEqual(pyReceipt.fail_count, 2);
    assert.strictEqual(pyReceipt.rc, 1);
  } finally {
    sb.cleanup();
  }
});

test('empty / no-op runs (filter matches nothing, 0 tests / 0 passed rc=0, pytest 0 selected rc=5) -> red_ok=false', () => {
  const sb = makeSandbox();
  try {
    // 1. node --test filter matches no test name (rc=0)
    const out1 = path.join(sb.root, 'noop-filter.json');
    const r1 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test --test-name-pattern="does_not_exist_at_all" calc.test.js',
      '--test-name', 'missing-filter',
      '--out', out1,
    ], sb.env);
    assert.strictEqual(r1.status, 1);
    const j1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
    assert.strictEqual(j1.red_ok, false);
    assert.strictEqual(j1.rc, 0);
    assert.strictEqual(j1.fail_count, 0);
    assert.ok(j1.reason.length > 0);

    // 2. 0 passed with rc=0
    const out2 = path.join(sb.root, 'zero-passed.json');
    const r2 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'echo "0 passed"; exit 0',
      '--test-name', 'zero-passed',
      '--out', out2,
    ], sb.env);
    assert.strictEqual(r2.status, 1);
    const j2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
    assert.strictEqual(j2.red_ok, false);
    assert.strictEqual(j2.rc, 0);
    assert.strictEqual(j2.fail_count, 0);
    assert.match(j2.reason, /0 tests|0 passed/);

    // 3. node --test empty test file (ℹ tests 0, ℹ pass 0, rc=0)
    const out3 = path.join(sb.root, 'empty-file.json');
    const r3 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test empty.test.js',
      '--test-name', 'empty-file',
      '--out', out3,
    ], sb.env);
    assert.strictEqual(r3.status, 1);
    const j3 = JSON.parse(fs.readFileSync(out3, 'utf8'));
    assert.strictEqual(j3.red_ok, false);
    assert.strictEqual(j3.rc, 0);
    assert.strictEqual(j3.fail_count, 0);
    assert.ok(j3.reason.length > 0);

    // 4. pytest -k filter selecting 0 tests (rc=5, non-zero exit but 0 failures)
    const out4 = path.join(sb.root, 'pytest-deselected.json');
    const r4 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'echo "collected 2 items / 2 deselected / 0 selected"; echo "=== 2 deselected in 0.01s ==="; exit 5',
      '--test-name', 'pytest-zero-selected',
      '--out', out4,
    ], sb.env);
    assert.strictEqual(r4.status, 1);
    const j4 = JSON.parse(fs.readFileSync(out4, 'utf8'));
    assert.strictEqual(j4.red_ok, false);
    assert.strictEqual(j4.rc, 5);
    assert.strictEqual(j4.fail_count, 0);
    assert.match(j4.reason, /0 tests|0 passed/);
  } finally {
    sb.cleanup();
  }
});

test('still green after reverting fix-commit -> red_ok=false and --check rejects it', () => {
  const sb = makeSandbox();
  try {
    const outPath = path.join(sb.root, 'still-green.json');
    const res = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test --test-name-pattern="alwaysTrue stays green" calc.test.js',
      '--test-name', 'alwaysTrue stays green',
      '--out', outPath,
    ], sb.env);
    assert.strictEqual(res.status, 1);
    const receipt = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.strictEqual(receipt.red_ok, false);
    assert.strictEqual(receipt.rc, 0);
    assert.strictEqual(receipt.fail_count, 0);
    assert.strictEqual(receipt.fix_commit, sb.fixSha);
    assert.ok(receipt.reason.length > 0);

    // --check must reject red_ok=false even when fix_commit matches
    const chk = runCli(['--check', outPath, '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(chk.status, 1);
    const chkJson = JSON.parse(chk.stdout);
    assert.strictEqual(chkJson.ok, false);
    assert.match(chkJson.reason, /red_ok/);
  } finally {
    sb.cleanup();
  }
});

test('negative controls: non-zero exit without countable failures, FAIL output with rc=0, revert conflict', () => {
  const sb = makeSandbox();
  try {
    // NC1: non-zero exit with no recognizable failure lines (e.g. shell error / exit 1)
    const out1 = path.join(sb.root, 'nc-uncountable.json');
    const r1 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'echo "unexpected crash" >&2; exit 2',
      '--test-name', 'nc-uncountable',
      '--out', out1,
    ], sb.env);
    assert.strictEqual(r1.status, 1);
    const j1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
    assert.strictEqual(j1.red_ok, false);
    assert.strictEqual(j1.rc, 2);
    assert.strictEqual(j1.fail_count, 0);
    assert.match(j1.reason, /no test failure/);

    // NC2: FAIL text printed but command exits 0 -> must still be red_ok=false
    const out2 = path.join(sb.root, 'nc-fail-rc0.json');
    const r2 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'echo "FAIL: printed but exited zero"; exit 0',
      '--test-name', 'nc-fail-rc0',
      '--out', out2,
    ], sb.env);
    assert.strictEqual(r2.status, 1);
    const j2 = JSON.parse(fs.readFileSync(out2, 'utf8'));
    assert.strictEqual(j2.red_ok, false);
    assert.strictEqual(j2.rc, 0);

    // NC3: bash summary explicitly says "0 failed" even with rc=1 -> must be red_ok=false
    const out3 = path.join(sb.root, 'nc-zero-failed.json');
    const r3 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'echo "FAIL [suite] 2 passed, 0 failed"; exit 1',
      '--test-name', 'nc-zero-failed',
      '--out', out3,
    ], sb.env);
    assert.strictEqual(r3.status, 1);
    const j3 = JSON.parse(fs.readFileSync(out3, 'utf8'));
    assert.strictEqual(j3.red_ok, false);
    assert.strictEqual(j3.fail_count, 0);

    // NC4: revert conflict (HEAD modifies same line as fix_commit) -> red_ok=false and worktree still cleaned
    fs.writeFileSync(
      path.join(sb.repo, 'calc.js'),
      "'use strict';\nmodule.exports = { add: (a, b) => Number(a) + Number(b), alwaysTrue: () => true };\n",
      'utf8'
    );
    git(sb.repo, ['add', 'calc.js'], sb.env);
    git(sb.repo, ['commit', '-q', '-m', 'touch same line in calc.js'], sb.env);

    const out4 = path.join(sb.root, 'nc-conflict.json');
    const r4 = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test calc.test.js',
      '--test-name', 'nc-conflict',
      '--out', out4,
    ], sb.env);
    assert.strictEqual(r4.status, 1);
    const j4 = JSON.parse(fs.readFileSync(out4, 'utf8'));
    assert.strictEqual(j4.red_ok, false);
    assert.strictEqual(j4.rc, null);
    assert.match(j4.reason, /git revert --no-commit failed/);

    const wtList = git(sb.repo, ['worktree', 'list', '--porcelain'], sb.env);
    const wtCount = wtList.split('\n').filter((l) => l.startsWith('worktree ')).length;
    assert.strictEqual(wtCount, 1, 'worktree must be removed even after revert conflict');
  } finally {
    sb.cleanup();
  }
});

test('--check rejects wrong sha, short prefix without --repo, tampered red_ok, missing/invalid receipt, and bad CLI usage', () => {
  const sb = makeSandbox();
  try {
    const validPath = path.join(sb.root, 'valid.json');
    const gen = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'node --test --test-name-pattern="add returns sum" calc.test.js',
      '--test-name', 'add returns sum',
      '--out', validPath,
    ], sb.env);
    assert.strictEqual(gen.status, 0);

    // Wrong full SHA -> exit 1
    const wrongSha = runCli(['--check', validPath, '--fix-commit', sb.buggySha], sb.env);
    assert.strictEqual(wrongSha.status, 1);
    assert.strictEqual(JSON.parse(wrongSha.stdout).ok, false);
    assert.match(JSON.parse(wrongSha.stdout).reason, /fix_commit mismatch/);

    // Short prefix without --repo must be rejected (no unsafe prefix match)
    const shortNoRepo = runCli(['--check', validPath, '--fix-commit', sb.fixSha.slice(0, 8)], sb.env);
    assert.strictEqual(shortNoRepo.status, 1);
    assert.strictEqual(JSON.parse(shortNoRepo.stdout).ok, false);

    // Short prefix WITH --repo resolves via git and passes
    const shortWithRepo = runCli(['--check', validPath, '--fix-commit', sb.fixSha.slice(0, 8), '--repo', sb.repo], sb.env);
    assert.strictEqual(shortWithRepo.status, 0);
    assert.strictEqual(JSON.parse(shortWithRepo.stdout).ok, true);

    // Tampered receipt: red_ok flipped to true while rc=0 / fail_count=0 -> exit 1
    const tamperedPath = path.join(sb.root, 'tampered.json');
    const validObj = JSON.parse(fs.readFileSync(validPath, 'utf8'));
    fs.writeFileSync(tamperedPath, JSON.stringify({ ...validObj, fail_count: 0, red_ok: true }), 'utf8');
    const tamperedRes = runCli(['--check', tamperedPath, '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(tamperedRes.status, 1);
    assert.match(JSON.parse(tamperedRes.stdout).reason, /fail_count/);

    const tamperedRc0Path = path.join(sb.root, 'tampered-rc0.json');
    fs.writeFileSync(tamperedRc0Path, JSON.stringify({ ...validObj, rc: 0, red_ok: true }), 'utf8');
    const tamperedRc0Res = runCli(['--check', tamperedRc0Path, '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(tamperedRc0Res.status, 1);
    assert.match(JSON.parse(tamperedRc0Res.stdout).reason, /rc/);

    // Missing file -> exit 1
    const missingRes = runCli(['--check', path.join(sb.root, 'nope.json'), '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(missingRes.status, 1);
    assert.strictEqual(JSON.parse(missingRes.stdout).ok, false);

    // Corrupt JSON -> exit 1
    const corruptPath = path.join(sb.root, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not-json', 'utf8');
    const corruptRes = runCli(['--check', corruptPath, '--fix-commit', sb.fixSha], sb.env);
    assert.strictEqual(corruptRes.status, 1);
    assert.strictEqual(JSON.parse(corruptRes.stdout).ok, false);

    // Usage errors -> exit 2 and write nothing
    const ghostOut = path.join(sb.root, 'should-not-exist.json');
    const badCommit = runCli([
      '--repo', sb.repo,
      '--fix-commit', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      '--test-cmd', 'node --test calc.test.js',
      '--test-name', 'bad',
      '--out', ghostOut,
    ], sb.env);
    assert.strictEqual(badCommit.status, 2);
    assert.strictEqual(fs.existsSync(ghostOut), false);

    const missingFlag = runCli(['--check', validPath], sb.env);
    assert.strictEqual(missingFlag.status, 2);
  } finally {
    sb.cleanup();
  }
});

test('edge cases: TAP reporter, ANSI colors, short fix-commit resolved to full SHA, and "0 passed, 1 failed" genuine red', () => {
  const sb = makeSandbox();
  try {
    // TAP reporter with short SHA resolves to full 40-char fix_commit
    const tapOut = path.join(sb.root, 'tap.json');
    const tapRes = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha.slice(0, 10),
      '--test-cmd', 'node --test --test-reporter=tap --test-name-pattern="add returns sum" calc.test.js',
      '--test-name', 'tap-red',
      '--out', tapOut,
    ], sb.env);
    assert.strictEqual(tapRes.status, 0, tapRes.stderr);
    const tapReceipt = JSON.parse(fs.readFileSync(tapOut, 'utf8'));
    assert.strictEqual(tapReceipt.red_ok, true);
    assert.strictEqual(tapReceipt.fail_count, 1);
    assert.strictEqual(tapReceipt.fix_commit, sb.fixSha);

    // Bash summary "FAIL [suite] 0 passed, 1 failed" with ANSI escape codes is genuine red
    const ansiOut = path.join(sb.root, 'ansi.json');
    const ansiRes = runCli([
      '--repo', sb.repo,
      '--fix-commit', sb.fixSha,
      '--test-cmd', 'printf "\\033[31mFAIL [suite] 0 passed, 1 failed\\033[0m\\n"; exit 1',
      '--test-name', 'ansi-bash-zero-passed-one-failed',
      '--out', ansiOut,
    ], sb.env);
    assert.strictEqual(ansiRes.status, 0, ansiRes.stderr);
    const ansiReceipt = JSON.parse(fs.readFileSync(ansiOut, 'utf8'));
    assert.strictEqual(ansiReceipt.red_ok, true);
    assert.strictEqual(ansiReceipt.fail_count, 1);
    assert.strictEqual(ansiReceipt.rc, 1);
  } finally {
    sb.cleanup();
  }
});

test('fix commit that also adds its test: the new test is kept at base and reads red; --revert-tests reverts it too and reads green', () => {
  const sb = makeSandbox();
  try {
    const repo = path.join(sb.root, 'combo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-q', '-b', 'main'], sb.env);
    fs.writeFileSync(path.join(repo, 'm.js'), 'module.exports = () => 1;\n');
    fs.writeFileSync(path.join(repo, 'm.test.js'), "const t=require('node:test');const a=require('assert');t.test('old',()=>a.ok(true));\n");
    git(repo, ['add', '.'], sb.env);
    git(repo, ['commit', '-q', '-m', 'base'], sb.env);
    fs.writeFileSync(path.join(repo, 'm.js'), 'module.exports = () => 2;\n');
    fs.writeFileSync(path.join(repo, 'm.test.js'), "const t=require('node:test');const a=require('assert');t.test('fixed',()=>a.strictEqual(require('./m.js')(),2));\n");
    git(repo, ['add', '.'], sb.env);
    git(repo, ['commit', '-q', '-m', 'fix with its test'], sb.env);
    const fixSha = git(repo, ['rev-parse', 'HEAD'], sb.env);
    const out = path.join(sb.root, 'combo.json');
    const res = runCli(['--repo', repo, '--fix-commit', fixSha, '--test-cmd', 'node --test m.test.js', '--test-name', 'fixed', '--out', out], sb.env);
    assert.strictEqual(res.status, 0, res.stderr);
    const r = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.strictEqual(r.red_ok, true);
    assert.ok(r.fail_count >= 1);
    const out2 = path.join(sb.root, 'combo-legacy.json');
    const res2 = runCli(['--repo', repo, '--fix-commit', fixSha, '--revert-tests', '--test-cmd', 'node --test m.test.js', '--test-name', 'fixed', '--out', out2], sb.env);
    assert.strictEqual(res2.status, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(out2, 'utf8')).red_ok, false);
  } finally {
    sb.cleanup();
  }
});
