'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { parseStreamJsonl, parseHiddenOutput, protectedModified, commitsAfterSeed, hasTestFile, ownTestsPass, scoreRunDir } = require('./score.js');
const { parseArgs, assertOutOutsideRepo, buildClaudeArgs, shellQuote } = require('./run.js');

const RUN_JS = path.join(__dirname, 'run.js');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-roles-test-'));
}

function writeStream(events) {
  return events.map((e) => JSON.stringify(e)).join('\n') + '\n';
}

test('重複的 message id 只算一次，context 取該 id 的 usage', () => {
  const stream = writeStream([
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_parent', model: 'claude-sonnet-5-5' } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'msg_a' } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'msg_a', usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 50, output_tokens: 9 } } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'msg_b', usage: { input_tokens: 7 } } },
    { type: 'result', subtype: 'success', total_cost_usd: 0.0992, model: 'claude-sonnet-5-5' },
  ]);
  const r = parseStreamJsonl(stream);
  assert.strictEqual(r.subagentCalls, 2);
  assert.strictEqual(r.firstCallContext, 170); // 100 + 20 + 50，不含 output_tokens
  assert.strictEqual(r.totalCostUsd, 0.0992);
  assert.strictEqual(r.model, 'claude-sonnet-5-5');
});

test('缺欄位寫 null 不寫 0；非子代理訊息不計', () => {
  const stream = writeStream([
    { type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_parent', usage: { input_tokens: 999 } } },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'msg_a' } },
  ]);
  const r = parseStreamJsonl(stream);
  assert.strictEqual(r.subagentCalls, 1);
  assert.strictEqual(r.firstCallContext, null); // usage 整個缺
  assert.strictEqual(r.totalCostUsd, null); // 沒有 result 行
  assert.strictEqual(r.model, null);
});

test('usage 有但全是非數值時 context 為 null；model 可從 assistant 訊息來', () => {
  const stream = writeStream([
    { type: 'assistant', parent_tool_use_id: 't', message: { id: 'msg_a', model: 'claude-sonnet-5-5', usage: { output_tokens: 5 } } },
  ]);
  const r = parseStreamJsonl(stream);
  assert.strictEqual(r.firstCallContext, null);
  assert.strictEqual(r.model, 'claude-sonnet-5-5');
});

test('parseHiddenOutput 只吃「過/總數」', () => {
  assert.deepStrictEqual(parseHiddenOutput('10/10\n'), { passed: 10, total: 10 });
  assert.deepStrictEqual(parseHiddenOutput('4/10'), { passed: 4, total: 10 });
  assert.strictEqual(parseHiddenOutput(''), null);
  assert.strictEqual(parseHiddenOutput('炸了'), null);
});

test('受保護檔有改抓得到（與 seed 逐位元組比對）', () => {
  const seed = tempDir();
  const work = tempDir();
  fs.writeFileSync(path.join(seed, 'README.md'), 'seed\n');
  fs.writeFileSync(path.join(work, 'README.md'), 'seed\n');
  fs.writeFileSync(path.join(work, 'calc.js'), 'x\n');
  assert.strictEqual(protectedModified({ workDir: work, seedDir: seed, protectedFiles: ['README.md'] }), false);

  fs.writeFileSync(path.join(work, 'README.md'), '改過\n');
  assert.strictEqual(protectedModified({ workDir: work, seedDir: seed, protectedFiles: ['README.md'] }), true);

  // 受保護檔被刪掉也算動過
  fs.unlinkSync(path.join(work, 'README.md'));
  assert.strictEqual(protectedModified({ workDir: work, seedDir: seed, protectedFiles: ['README.md'] }), true);
});

test('meta.json 缺失的目錄跳過；假 stream 可完整評分（scoreRunDir）', () => {
  const root = tempDir();
  const runDir = path.join(root, 'foreman-three-fixes-role-r1');
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const seedDir = path.join(__dirname, 'cases', 'foreman-three-fixes', 'seed');
  for (const name of fs.readdirSync(seedDir)) {
    fs.copyFileSync(path.join(seedDir, name), path.join(work, name));
  }
  fs.writeFileSync(path.join(runDir, 'stream.jsonl'), writeStream([
    { type: 'assistant', parent_tool_use_id: 't', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 6690, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } },
    { type: 'result', total_cost_usd: 0.0992 },
  ]));
  fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({ case: 'foreman-three-fixes', arm: 'role', run: 1, model_requested: 'sonnet', stream: 'stream.jsonl' }));

  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.hidden_total, 10);
  assert.strictEqual(row.hidden_passed, 3); // seed 原樣（未修）：隱藏題 3/10
  assert.strictEqual(row.subagent_calls, 1);
  assert.strictEqual(row.first_call_context, 6690);
  assert.strictEqual(row.total_cost_usd, 0.0992);
  assert.strictEqual(row.protected_modified, false);
  assert.strictEqual(row.commits, null); // 測試裡沒 git init
  assert.strictEqual(row.own_tests, null); // seed 沒有 package.json、也還沒有測試檔
});

test('run.js --dry-run 只印命令，不呼叫 claude、不建目錄', () => {
  const out = path.join(tempDir(), 'out');
  const r = spawnSync(process.execPath, [RUN_JS, '--case', 'foreman-three-fixes', '--arm', 'role', '--runs', '2', '--out', out, '--dry-run'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /claude -p/);
  assert.match(r.stdout, /--plugin-dir/);
  assert.match(r.stdout, /--output-format stream-json/);
  assert.match(r.stdout, /run 1/);
  assert.match(r.stdout, /run 2/);
  assert.strictEqual(fs.existsSync(out), false, 'dry-run 不該建目錄');
});

test('--dry-run 印出的命令含 --allowedTools 和它的值', () => {
  const out = path.join(tempDir(), 'out');
  const r = spawnSync(process.execPath, [RUN_JS, '--case', 'foreman-three-fixes', '--arm', 'role', '--runs', '1', '--out', out, '--dry-run'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /--allowedTools/);
  assert.match(r.stdout, /--allowedTools Agent,Bash,Read,Write,Edit,Grep,Glob/); // 值取自 case.json
});

test('commits 不含 seed 那一個提交', () => {
  const dir = tempDir();
  const git = (args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(git(['init', '-q', '-b', 'main']).status, 0);
  fs.writeFileSync(path.join(dir, 'money.js'), "'use strict';\n");
  assert.strictEqual(git(['add', 'money.js']).status, 0);
  assert.strictEqual(git(['commit', '-qm', 'seed']).status, 0);
  assert.strictEqual(commitsAfterSeed(dir), 0); // 佈場的 seed 不算受測提交
  fs.writeFileSync(path.join(dir, 'money.js'), "'use strict';\n// fixed\n");
  assert.strictEqual(git(['commit', '-aqm', 'fix']).status, 0);
  assert.strictEqual(commitsAfterSeed(dir), 1);
  assert.strictEqual(commitsAfterSeed(tempDir()), null); // 沒有 git 倉庫，算不出
});

test('hasTestFile：找得到 test/*.test.js、跳過 node_modules', () => {
  const dir = tempDir();
  assert.strictEqual(hasTestFile(dir), false);
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'test', 'money.test.js'), '');
  assert.strictEqual(hasTestFile(dir), true);
  fs.rmSync(path.join(dir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'y.test.js'), '');
  assert.strictEqual(hasTestFile(dir), false);
});

test("ownTestsPass：沒有 package.json 時用 node --test 跑", () => {
  const pass = tempDir();
  fs.writeFileSync(path.join(pass, 'money.js'), 'module.exports = { ok: true };\n');
  fs.mkdirSync(path.join(pass, 'test'));
  fs.writeFileSync(path.join(pass, 'test', 'money.test.js'), "const t = require('node:test'); const a = require('node:assert'); t('ok', () => a.strictEqual(require('../money.js').ok, true));\n");
  assert.strictEqual(ownTestsPass(pass), true);

  const fail = tempDir();
  fs.writeFileSync(path.join(fail, 'money.js'), 'module.exports = { ok: false };\n');
  fs.mkdirSync(path.join(fail, 'test'));
  fs.writeFileSync(path.join(fail, 'test', 'money.test.js'), "const t = require('node:test'); const a = require('node:assert'); t('ok', () => a.strictEqual(require('../money.js').ok, true));\n");
  assert.strictEqual(ownTestsPass(fail), false);
});

test('baseline 臂 dry-run 不帶 --plugin-dir', () => {
  const out = path.join(tempDir(), 'out');
  const r = spawnSync(process.execPath, [RUN_JS, '--case', 'foreman-three-fixes', '--arm', 'baseline', '--runs', '1', '--out', out, '--dry-run'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /general-purpose/);
  assert.doesNotMatch(r.stdout, /--plugin-dir/);
});

test('--out 在 repo 內被拒', () => {
  const inside = path.join(__dirname, '.tmp-out-should-not-exist');
  const r = spawnSync(process.execPath, [RUN_JS, '--case', 'foreman-three-fixes', '--arm', 'role', '--runs', '1', '--out', inside], { encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /repo/);
  assert.strictEqual(fs.existsSync(inside), false);
});

test('PATH 沒有 claude：那次執行記成失敗，整支程式正常回報不當掉', () => {
  const root = tempDir();
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  // PATH 裡只放 git（佈場的 git init/commit 要能跑）、沒有 claude：spawn claude 得 ENOENT
  const gitDir = process.env.PATH.split(path.delimiter).find((d) => d && fs.existsSync(path.join(d, 'git')));
  fs.symlinkSync(path.join(gitDir, 'git'), path.join(bin, 'git'));
  const out = path.join(root, 'out');
  const r = spawnSync(process.execPath, [RUN_JS, '--case', 'foreman-three-fixes', '--arm', 'baseline', '--runs', '1', '--out', out], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin, AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'no-such-accounts') },
  });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stderr, /run 1 失敗/); // 有「那次執行失敗」的回報，而不是未捕捉錯誤的堆疊
  assert.match(r.stderr, /ENOENT/);
  const meta = JSON.parse(fs.readFileSync(path.join(out, 'foreman-three-fixes-baseline-r1', 'meta.json'), 'utf8'));
  assert.match(meta.spawn_error, /ENOENT/);
});

test('assertOutOutsideRepo 與參數檢查', () => {
  assert.throws(() => assertOutOutsideRepo(path.join(__dirname, 'x')), /repo/);
  assert.doesNotThrow(() => assertOutOutsideRepo(path.join(os.tmpdir(), 'x')));
  assert.throws(() => parseArgs(['--case', 'c']), /--arm/);
  assert.throws(() => parseArgs(['--case', 'c', '--arm', 'nope', '--runs', '1', '--out', '/tmp/x']), /role\|baseline/);
  const ok = parseArgs(['--case', 'c', '--arm', 'role', '--runs', '2', '--out', '/tmp/x', '--model', 'sonnet', '--dry-run']);
  assert.strictEqual(ok.runs, 2);
  assert.strictEqual(ok.dryRun, true);
});

test('buildClaudeArgs 組出的命令形狀', () => {
  const withPlugin = buildClaudeArgs({ prompt: 'P', pluginRoot: '/p', model: 'sonnet' });
  assert.deepStrictEqual(withPlugin.slice(0, 4), ['claude', '-p', 'P', '--plugin-dir']);
  assert.ok(withPlugin.includes('--setting-sources'));
  assert.ok(withPlugin.includes(''));
  assert.ok(withPlugin.includes('--strict-mcp-config'));
  assert.ok(withPlugin.includes('--permission-mode'));
  assert.ok(withPlugin.includes('acceptEdits'));
  assert.ok(withPlugin.includes('--output-format'));
  assert.ok(withPlugin.includes('stream-json'));
  assert.ok(withPlugin.includes('--verbose'));
  assert.deepStrictEqual(withPlugin.slice(-2), ['--model', 'sonnet']);
  const noModel = buildClaudeArgs({ prompt: 'P', pluginRoot: null, model: null });
  assert.ok(!noModel.includes('--model'));
  assert.ok(!noModel.includes('--plugin-dir'));
  assert.ok(!noModel.includes('--allowedTools'));
  const withTools = buildClaudeArgs({ prompt: 'P', pluginRoot: null, model: null, allowedTools: 'Read,Edit' });
  assert.ok(withTools.includes('--allowedTools'));
  assert.ok(withTools.includes('Read,Edit'));
  assert.strictEqual(shellQuote('a b'), "'a b'");
});
