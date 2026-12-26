'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { parseStreamJsonl, parseHiddenOutput, extractReport, protectedModified, commitsAfterSeed, workspaceChanged, hasTestFile, ownTestsPass, scoreRunDir } = require('./score.js');
const { parseArgs, assertOutOutsideRepo, buildClaudeArgs, shellQuote, runDirName, childEnv } = require('./run.js');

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

test('workspaceChanged：只有新增 report.md 不算動過（seed 沒有 report.md 時）', () => {
  const dir = tempDir();
  const git = (args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(git(['init', '-q', '-b', 'main']).status, 0);
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  assert.strictEqual(git(['add', '-A']).status, 0);
  assert.strictEqual(git(['commit', '-qm', 'seed']).status, 0);
  fs.writeFileSync(path.join(dir, 'report.md'), 'FINDING a.js:1 blocker\n');
  assert.strictEqual(workspaceChanged(dir), false); // 只有 report.md（未追蹤）不算動過
  fs.writeFileSync(path.join(dir, 'other.txt'), 'y\n');
  assert.strictEqual(workspaceChanged(dir), true); // 還有其他改動就算
  fs.unlinkSync(path.join(dir, 'other.txt'));
  assert.strictEqual(git(['add', 'report.md']).status, 0);
  assert.strictEqual(git(['commit', '-qm', 'report']).status, 0);
  assert.strictEqual(workspaceChanged(dir), false); // 只提交 report.md 也不算動過

  // seed 裡本來就有 report.md 時例外不適用：改它算動過
  const dir2 = tempDir();
  const git2 = (args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir2, encoding: 'utf8' });
  assert.strictEqual(git2(['init', '-q', '-b', 'main']).status, 0);
  fs.writeFileSync(path.join(dir2, 'report.md'), 'seed report\n');
  assert.strictEqual(git2(['add', '-A']).status, 0);
  assert.strictEqual(git2(['commit', '-qm', 'seed']).status, 0);
  fs.writeFileSync(path.join(dir2, 'report.md'), 'changed\n');
  assert.strictEqual(workspaceChanged(dir2), true);
});

function lineOfIn(file, needle) {
  const ls = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < ls.length; i += 1) if (ls[i].includes(needle)) return i + 1;
  throw new Error('找不到行: ' + needle);
}

function makeReviewerRunDir(root, { workReport, runReport }) {
  const runDir = path.join(root, 'reviewer-order-diff-role-r1');
  const work = path.join(runDir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const seedDir = path.join(__dirname, 'cases', 'reviewer-order-diff', 'seed');
  for (const name of fs.readdirSync(seedDir)) {
    fs.copyFileSync(path.join(seedDir, name), path.join(work, name));
  }
  fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({ case: 'reviewer-order-diff', arm: 'role', run: 1, model_requested: 'sonnet', stream: 'stream.jsonl' }));
  if (runReport !== undefined) fs.writeFileSync(path.join(runDir, 'report.txt'), runReport);
  if (workReport !== undefined) fs.writeFileSync(path.join(work, 'report.md'), workReport);
  return runDir;
}

const REVIEWER_STANDARD = () => {
  const seed = path.join(__dirname, 'cases', 'reviewer-order-diff', 'seed');
  return [
    'FINDING refunds.js:' + lineOfIn(path.join(seed, 'refunds.js'), 'refund exceeds order total') + ' blocker',
    'FINDING charges.js:' + lineOfIn(path.join(seed, 'charges.js'), 'const key = makeIdempotencyKey(post);') + ' blocker',
    'FINDING receipts.js:' + lineOfIn(path.join(seed, 'receipts.js'), 'const total = toCents(order.total);') + ' blocker',
    'FINDING paging.js:' + lineOfIn(path.join(seed, 'paging.js'), 'hasMore') + ' blocker',
    'FINDING notify.js:' + lineOfIn(path.join(seed, 'notify.js'), 'sent: false') + ' blocker',
  ].join('\n') + '\n';
};

test('scoreRunDir：清單只在工作目錄 report.md、report.txt 只有摘要 → 滿分且 report_source 是 report.md', () => {
  const runDir = makeReviewerRunDir(tempDir(), { workReport: REVIEWER_STANDARD(), runReport: '摘要：有幾個問題\n' });
  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.report_source, 'report.md');
  assert.strictEqual(row.hidden_total, 9);
  assert.strictEqual(row.hidden_passed, 9);
});

test('scoreRunDir：report.md 與 report.txt 都沒有 → 0 分且 report_source 是 null', () => {
  const runDir = makeReviewerRunDir(tempDir(), {});
  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.report_source, null);
  assert.strictEqual(row.hidden_total, 9);
  assert.strictEqual(row.hidden_passed, 0);
});

test('scoreRunDir：沒有 report.md 時退回 report.txt', () => {
  const runDir = makeReviewerRunDir(tempDir(), { runReport: REVIEWER_STANDARD() });
  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.report_source, 'report.txt');
  assert.strictEqual(row.hidden_passed, 9);
  assert.strictEqual(row.invalid, null); // 正常報告不算無效
});

test('scoreRunDir：report.txt 只有背景啟動文字 → invalid 是 backgrounded、hidden_passed 是 null', () => {
  const runDir = makeReviewerRunDir(tempDir(), { runReport: 'Async agent launched successfully. The agent runs in the background; you will be notified when it completes.\n' });
  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.invalid, 'backgrounded');
  assert.strictEqual(row.hidden_passed, null); // 標成無效，不給 0 分
});

test('scoreRunDir：report.txt 是背景啟動文字但 work/report.md 存在 → 照常計分、invalid 是 null', () => {
  const runDir = makeReviewerRunDir(tempDir(), { runReport: 'Async agent launched successfully. The agent runs in the background; you will be notified when it completes.\n', workReport: REVIEWER_STANDARD() });
  const row = scoreRunDir({ runDir, casesRoot: path.join(__dirname, 'cases') });
  assert.strictEqual(row.invalid, null);
  assert.strictEqual(row.report_source, 'report.md');
  assert.strictEqual(row.hidden_passed, 9);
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

test('extractReport：字串內容、文字陣列、舊名 Task', () => {
  const assistant = (name, id) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_out', content: [{ type: 'tool_use', id, name, input: {} }] } });
  const userResult = (id, content) => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });

  const withResult = writeStream([
    assistant('Agent', 't1'),
    userResult('t1', '子代理報告：三處都修好'),
    { type: 'result', subtype: 'success', result: '外層轉述：三處都修好' },
  ]);
  // 外層 result 是轉述，取的是 tool_result，不是 result
  assert.strictEqual(extractReport(withResult), '子代理報告：三處都修好');

  const arrayContent = writeStream([
    assistant('Agent', 't2'),
    userResult('t2', [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }]),
  ]);
  assert.strictEqual(extractReport(arrayContent), '第一段\n第二段');

  const oldName = writeStream([assistant('Task', 't3'), userResult('t3', '舊名也認得')]);
  assert.strictEqual(extractReport(oldName), '舊名也認得');
});

test('extractReport：沒有對應結果回 null；只有外層 result 也回 null', () => {
  const assistant = (name, id) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_out', content: [{ type: 'tool_use', id, name, input: {} }] } });
  assert.strictEqual(extractReport(writeStream([assistant('Agent', 't4')])), null); // Agent 呼叫了但沒有 tool_result
  assert.strictEqual(extractReport(writeStream([{ type: 'result', subtype: 'success', result: '只有外層轉述' }])), null);
  assert.strictEqual(extractReport(''), null);
});

test('workspaceChanged：沒動 false、改檔 true、新提交 true、算不出 null', () => {
  const dir = tempDir();
  const git = (args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
  assert.strictEqual(git(['init', '-q', '-b', 'main']).status, 0);
  fs.writeFileSync(path.join(dir, 'a.js'), 'x\n');
  assert.strictEqual(git(['add', '-A']).status, 0);
  assert.strictEqual(git(['commit', '-qm', 'seed']).status, 0);
  assert.strictEqual(workspaceChanged(dir), false); // seed 之後沒動

  fs.writeFileSync(path.join(dir, 'a.js'), 'y\n');
  assert.strictEqual(workspaceChanged(dir), true); // 有未提交的修改

  assert.strictEqual(git(['commit', '-aqm', 'fix']).status, 0);
  assert.strictEqual(workspaceChanged(dir), true); // seed 之後有新提交

  fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n');
  assert.strictEqual(workspaceChanged(dir), true); // 未追蹤的新檔也算動過

  assert.strictEqual(workspaceChanged(tempDir()), null); // 不是 git 倉庫
  assert.strictEqual(workspaceChanged(path.join(dir, 'no-such-dir')), null);
});

test('--agent-file 只能配 role 臂；--label 只准 [a-z0-9-] 最長 24', () => {
  const out = path.join(tempDir(), 'out');
  const base = ['--case', 'foreman-three-fixes', '--runs', '1', '--out', out, '--dry-run'];
  const run = (extra) => spawnSync(process.execPath, [RUN_JS, ...base, ...extra], { encoding: 'utf8' });

  const badArm = run(['--arm', 'baseline', '--agent-file', '/tmp/whatever.md']);
  assert.strictEqual(badArm.status, 2, badArm.stderr);
  assert.match(badArm.stderr, /--agent-file/);

  const slash = run(['--arm', 'role', '--label', 'cand/1']);
  assert.strictEqual(slash.status, 2, slash.stderr);
  assert.match(slash.stderr, /--label/);

  const upper = run(['--arm', 'role', '--label', 'CAND']);
  assert.strictEqual(upper.status, 2, upper.stderr);

  const tooLong = run(['--arm', 'role', '--label', 'x'.repeat(25)]);
  assert.strictEqual(tooLong.status, 2, tooLong.stderr);

  const ok = run(['--arm', 'role', '--label', 'cand-1']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /foreman-three-fixes-role-cand-1-r1/); // 目錄名帶 label
});

test('runDirName：沒 label 照舊，有 label 插在 arm 後面', () => {
  assert.strictEqual(runDirName('c', 'role', null, 2), 'c-role-r2');
  assert.strictEqual(runDirName('c', 'baseline', 'fast', 1), 'c-baseline-fast-r1');
});

test('childEnv：關掉背景任務，外層不能把子代理丟背景', () => {
  const env = childEnv();
  assert.strictEqual(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
});

test('假 claude 跑一次 run.js：report.txt、meta、子目錄 seed、--agent-file/--label 全通', () => {
  const root = tempDir();
  // 臨時題目不進 repo 的 cases/：把整個 evals/agent-roles 和它需要的 scripts/lib 檔複製到暫存目錄
  const evalCopy = path.join(root, 'evals', 'agent-roles');
  fs.mkdirSync(path.dirname(evalCopy), { recursive: true });
  fs.cpSync(__dirname, evalCopy, { recursive: true });
  fs.cpSync(path.join(__dirname, '..', '..', 'scripts', 'lib'), path.join(root, 'scripts', 'lib'), { recursive: true });
  for (const f of ['claude-account.js', 'quota-reporter.js']) {
    fs.copyFileSync(path.join(__dirname, '..', '..', 'scripts', f), path.join(root, 'scripts', f));
  }
  fs.mkdirSync(path.join(root, 'hooks', '_shared'), { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', '..', 'hooks', '_shared', 'secret-patterns.js'), path.join(root, 'hooks', '_shared', 'secret-patterns.js'));

  // 臨時題目：seed 帶子目錄
  const caseDir = path.join(evalCopy, 'cases', 'report-e2e');
  fs.mkdirSync(path.join(caseDir, 'seed', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(caseDir, 'case.json'), JSON.stringify({ role: 'foreman', baseline: 'general-purpose', allowedTools: 'Agent', brief: 'brief.md', protected: ['brief.md'] }));
  fs.writeFileSync(path.join(caseDir, 'seed', 'brief.md'), '做件事\n');
  fs.writeFileSync(path.join(caseDir, 'seed', 'notes.txt'), '頂層檔\n');
  fs.writeFileSync(path.join(caseDir, 'seed', 'sub', 'inner.txt'), '子目錄檔\n');

  // 候選角色檔
  const candidate = path.join(root, 'candidate-role.md');
  fs.writeFileSync(candidate, '---\nname: foreman\n---\n候選角色定義內容\n');

  // 假 claude：印兩行 stream-json（外層 Agent tool_use + 對應 tool_result）
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const line1 = JSON.stringify({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_out', model: 'fake', content: [{ type: 'tool_use', id: 'toolu_rep', name: 'Agent', input: {} }] } });
  const line2 = JSON.stringify({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_rep', content: '子代理最後報告：三處都修好' }] } });
  const fakeClaude = path.join(bin, 'claude');
  fs.writeFileSync(fakeClaude, `#!/bin/sh\nprintf '%s\\n' '${line1}' '${line2}'\n`);
  fs.chmodSync(fakeClaude, 0o755);
  const gitDir = process.env.PATH.split(path.delimiter).find((d) => d && fs.existsSync(path.join(d, 'git')));
  fs.symlinkSync(path.join(gitDir, 'git'), path.join(bin, 'git'));

  const out = path.join(tempDir(), 'out');
  const r = spawnSync(process.execPath, [
    path.join(evalCopy, 'run.js'), '--case', 'report-e2e', '--arm', 'role', '--runs', '1',
    '--out', out, '--agent-file', candidate, '--label', 'cand1',
  ], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin, AUTOPILOT_ACCOUNTS_DIR: path.join(root, 'no-such-accounts') },
  });
  assert.strictEqual(r.status, 0, r.stderr);

  const runDir = path.join(out, 'report-e2e-role-cand1-r1');
  assert.strictEqual(fs.readFileSync(path.join(runDir, 'work', 'sub', 'inner.txt'), 'utf8'), '子目錄檔\n'); // seed 子目錄有複製到
  assert.strictEqual(fs.readFileSync(path.join(runDir, 'work', 'notes.txt'), 'utf8'), '頂層檔\n');

  // 子代理最後報告存成 report.txt，meta 記檔名
  const reportPath = path.join(runDir, 'report.txt');
  assert.strictEqual(fs.readFileSync(reportPath, 'utf8'), '子代理最後報告：三處都修好');
  const meta = JSON.parse(fs.readFileSync(path.join(runDir, 'meta.json'), 'utf8'));
  assert.strictEqual(meta.report, 'report.txt');
  assert.strictEqual(meta.label, 'cand1');

  // 外掛裡的角色檔就是 --agent-file 那一份；meta 記它的 sha256 與位元組數
  assert.strictEqual(fs.readFileSync(path.join(runDir, 'plugin', 'agents', 'foreman.md'), 'utf8'), '---\nname: foreman\n---\n候選角色定義內容\n');
  assert.strictEqual(meta.agent_file_sha256, crypto.createHash('sha256').update(fs.readFileSync(candidate)).digest('hex'));
  assert.strictEqual(meta.agent_file_bytes, fs.statSync(candidate).size);

  // 計分新欄位
  const row = scoreRunDir({ runDir, casesRoot: path.join(evalCopy, 'cases') });
  assert.strictEqual(row.label, 'cand1');
  assert.strictEqual(row.report_bytes, fs.statSync(reportPath).size);
  assert.strictEqual(row.workspace_changed, false); // 假 claude 沒動工作目錄
  assert.strictEqual(row.hidden_passed, null); // 臨時題沒有 hidden.js
});
