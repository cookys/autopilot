'use strict';
// scripts/lib/knowledge-touched.js: after a dispatch commit lands, ask the target repo's
// main checkout (.claude/worktrees/knowledge-live/scripts/knowledge-touched.py) whether the
// files this round touched have prior records. Every case here runs against a temp repo
// with a fake python script; the tool itself is spawned as a child and must always exit 0
// with exactly one line of JSON on stdout.
// Run: node --test scripts/lib/knowledge-touched.test.js < /dev/null
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TOOL = path.join(__dirname, 'knowledge-touched.js');
const PY_REL = path.join('.claude', 'worktrees', 'knowledge-live', 'scripts', 'knowledge-touched.py');
const BRANCH = 'feat/touched-demo';

// A temp "main checkout" dir holding the fake knowledge python at its real relative path.
// The body decides what the fake python prints (or does); tests clean the base dir up.
function mkrepo(body, t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-repo-'));
  const repo = path.join(base, 'repo');
  const pyDir = path.join(repo, PY_REL);
  fs.mkdirSync(path.dirname(pyDir), { recursive: true });
  fs.writeFileSync(pyDir, body);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return repo;
}

// Spawn the tool against `repo`; assert the always-true contract (exit 0, one JSON line)
// and return the parsed verdict. Extra argv and env ride along.
function runTool(repo, t, extraArgs, env) {
  const res = spawnSync(process.execPath, [
    TOOL, '--repo', repo, '--branch', BRANCH, ...(extraArgs || []),
  ], { encoding: 'utf8', env: { ...process.env, ...(env || {}) } });
  assert.equal(res.status, 0, `tool always exits 0 (got ${res.status}, stderr: ${res.stderr})`);
  const lines = res.stdout.split('\n').filter((l) => l.length > 0);
  assert.equal(lines.length, 1, `stdout is exactly one line, got: ${JSON.stringify(res.stdout)}`);
  return JSON.parse(lines[0]);
}

const SLEEP_BODY = 'import time\ntime.sleep(30)\n';

test('missing_script_reads_absent', (t) => {
  // No .claude tree at all.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-bare-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  assert.deepEqual(runTool(repo, t), { result: 'absent' });
});

test('hit_array_hits_counted', (t) => {
  const repo = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "坑一：\\n坑二：\\n坑三：", "hits": ["a.js", "b.js", "c.js"], "ms": 3}))\n',
    t,
  );
  const verdict = runTool(repo, t);
  assert.equal(verdict.result, 'hit');
  assert.equal(verdict.hits, 3, 'array hits become its length');
  assert.equal(verdict.block, '坑一：\n坑二：\n坑三：');
  assert.ok(Number.isInteger(verdict.ms) && verdict.ms >= 0, `ms is an elapsed count, got ${verdict.ms}`);
});

test('hit_number_hits_taken_as_is', (t) => {
  const repo = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "一筆舊紀錄", "hits": 7, "ms": 1}))\n',
    t,
  );
  const verdict = runTool(repo, t);
  assert.equal(verdict.result, 'hit');
  assert.equal(verdict.hits, 7, 'number hits are used as the count');
  assert.equal(verdict.block, '一筆舊紀錄');
  assert.ok(Number.isInteger(verdict.ms) && verdict.ms >= 0);
});

test('zero_hits_none', (t) => {
  const repo = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "", "hits": [], "ms": 1}))\n',
    t,
  );
  const empty = runTool(repo, t);
  assert.equal(empty.result, 'none');
  assert.equal(empty.hits, 0);
  assert.ok(Number.isInteger(empty.ms) && empty.ms >= 0);
  // A numeric 0 is the same verdict.
  const repo2 = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "", "hits": 0, "ms": 1}))\n',
    t,
  );
  const zero = runTool(repo2, t);
  assert.equal(zero.result, 'none');
  assert.equal(zero.hits, 0);
});

test('slow_script_times_out', (t) => {
  const repo = mkrepo(SLEEP_BODY, t);
  const started = Date.now();
  const verdict = runTool(repo, t, ['--timeout-ms', '300']);
  const elapsed = Date.now() - started;
  assert.deepEqual(verdict, { result: 'timeout' });
  assert.ok(elapsed < 20000, `tool returns well before the 30s sleep ends (took ${elapsed}ms)`);
});

test('non_json_output_reads_error', (t) => {
  const repo = mkrepo('print("this is not json")\n', t);
  const verdict = runTool(repo, t);
  assert.deepEqual(verdict, { result: 'error' });
});

test('oversized_output_reads_error', (t) => {
  const repo = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "x" * 20000, "hits": 1, "ms": 1}))\n',
    t,
  );
  const verdict = runTool(repo, t);
  assert.deepEqual(verdict, { result: 'error' }, 'stdout over 16 KB is an error, not a hit');
});

test('symlink_in_path_reads_absent', (t) => {
  // `.claude` itself is a symlink to a real tree that does hold the script: following it
  // would answer none/timeout, so absent proves the link check fires. Sleep body + 300ms
  // timeout: any spawn shows up as timeout instead.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const real = path.join(base, 'real-claude');
  fs.mkdirSync(path.join(real, 'worktrees', 'knowledge-live', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(real, 'worktrees', 'knowledge-live', 'scripts', 'knowledge-touched.py'), SLEEP_BODY);
  fs.mkdirSync(repo, { recursive: true });
  fs.symlinkSync(real, path.join(repo, '.claude'));
  assert.deepEqual(runTool(repo, t, ['--timeout-ms', '300']), { result: 'absent' });

  // Same story one level down: `worktrees` is the symlink.
  const repo2 = path.join(base, 'repo2');
  const real2 = path.join(base, 'real-wt');
  fs.mkdirSync(path.join(real2, 'knowledge-live', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(real2, 'knowledge-live', 'scripts', 'knowledge-touched.py'), SLEEP_BODY);
  fs.mkdirSync(path.join(repo2, '.claude'), { recursive: true });
  fs.symlinkSync(real2, path.join(repo2, '.claude', 'worktrees'));
  assert.deepEqual(runTool(repo2, t, ['--timeout-ms', '300']), { result: 'absent' });
});

test('non_regular_script_reads_absent', (t) => {
  // The script path is a directory, not a regular file.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-dir-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, PY_REL), { recursive: true });
  assert.deepEqual(runTool(repo, t, ['--timeout-ms', '300']), { result: 'absent' });

  // The script is a symlink to a real file: lstat says symlink, not regular file.
  const repo2 = path.join(base, 'repo2');
  const real = path.join(base, 'real-py');
  fs.mkdirSync(path.join(repo2, '.claude', 'worktrees', 'knowledge-live', 'scripts'), { recursive: true });
  fs.writeFileSync(real, SLEEP_BODY);
  fs.symlinkSync(real, path.join(repo2, PY_REL));
  assert.deepEqual(runTool(repo2, t, ['--timeout-ms', '300']), { result: 'absent' });
});

test('stdin_range_is_branch_name_and_repo_is_main_checkout', (t) => {
  // The fake python dumps the exact JSON it received so the test can pin the range and
  // the repo path the tool actually sent.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-touched-cap-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'repo');
  const pyDir = path.join(repo, PY_REL);
  fs.mkdirSync(path.dirname(pyDir), { recursive: true });
  const cap = path.join(base, 'captured.json');
  fs.writeFileSync(pyDir,
    'import sys, json, os\n' +
    'data = json.load(sys.stdin)\n' +
    'with open(os.environ["KT_CAPTURE"], "w") as f:\n' +
    '    json.dump(data, f)\n' +
    'print(json.dumps({"block": "", "hits": 0, "ms": 1}))\n');
  const verdict = runTool(repo, t, [], { KT_CAPTURE: cap });
  assert.equal(verdict.result, 'none', 'fake python ran and answered zero hits');
  const captured = JSON.parse(fs.readFileSync(cap, 'utf8'));
  assert.equal(captured.range, `origin/develop...${BRANCH}`, 'range is <base-ref>...<branch name>');
  assert.ok(!captured.range.includes('HEAD'), 'range never carries HEAD');
  assert.equal(captured.repo, path.resolve(repo), 'repo is the main checkout absolute path');
  assert.ok(path.isAbsolute(captured.repo));

  // A non-default --base-ref flows into the range the same way.
  const cap2 = path.join(base, 'captured2.json');
  runTool(repo, t, ['--base-ref', 'main'], { KT_CAPTURE: cap2 });
  const captured2 = JSON.parse(fs.readFileSync(cap2, 'utf8'));
  assert.equal(captured2.range, `main...${BRANCH}`);
});

test('hit_block_truncated_to_4000_chars', (t) => {
  const repo = mkrepo(
    'import sys, json\n' +
    'json.load(sys.stdin)\n' +
    'print(json.dumps({"block": "x" * 5000, "hits": ["only"], "ms": 1}))\n',
    t,
  );
  const verdict = runTool(repo, t);
  assert.equal(verdict.result, 'hit');
  assert.equal(verdict.hits, 1);
  assert.equal(verdict.block.length, 4000, 'block is cut at 4,000 characters');
});