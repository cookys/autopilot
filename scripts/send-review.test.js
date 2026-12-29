// send-review.test.js — scripts/send-review.js 的行為測試。
// 暫存 git repo（base 提交 + head 提交，src/ 與 platforms/ 各改一個檔案），
// 用 SEND_REVIEW_DISPATCH 指到假的 dispatch-review 腳本（只用到內建模組）。
// 負對照：壞單號 / 空差異 / 非 JSON 輸出都是「故意弄壞」的案例，必須紅（exit 2/3）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'send-review.js');
const TASK = '01MAYTB7W5ZSGPVS2T8K2JFXVD'; // 26 碼 Crockford base32
const TRAILER = 'Under every finding put three separate lines: `class: <label>`, `class_sites: ["path:line"]`, `failure_scenario: <one sentence>`';

// 假的 dispatch-review：記下被呼叫（invoked-<runner> + 參數）、量時戳（start/end-<runner>）、
// 依環境變數吐 reviewed/no_verdict JSON 或垃圾。
const FAKE_DISPATCH = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const runner = get('--runner') || 'anon';
const dir = process.env.FAKE_DISPATCH_DIR;
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'invoked-' + runner), JSON.stringify({ runner, args }));
let status = process.env.FAKE_STATUS || 'reviewed';
let verdict = status === 'reviewed' ? (process.env.FAKE_VERDICT || 'SHIP-AS-IS') : null;
if (runner === (process.env.FAKE_OVERRIDE_RUNNER || '')) { status = 'no_verdict'; verdict = null; }
fs.writeFileSync(path.join(dir, 'start-' + runner), String(Date.now()));
const sleep = Number(process.env.FAKE_SLEEP_MS || 0);
setTimeout(() => {
  fs.writeFileSync(path.join(dir, 'end-' + runner), String(Date.now()));
  const findings = status === 'reviewed' && verdict !== 'SHIP-AS-IS' ? 'src/a.js:1 ' + 'finding '.repeat(400) : '';
  if (process.env.FAKE_GARBAGE) {
    process.stdout.write('this is not json\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    runner, model: get('--model'), status, verdict, findings,
    no_finding_proof: null, raw_log: '', error: status === 'reviewed' ? null : 'fake: no verdict', usage: null,
  }) + '\\n');
  process.exit(status === 'reviewed' ? 0 : 1);
}, sleep);
`;

function fixture(t, fakeEnv = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'send-review-test-'));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const fakeDir = path.join(root, 'fake-calls');
  fs.mkdirSync(fakeDir, { recursive: true });
  const fake = path.join(root, 'fake-dispatch.js');
  fs.writeFileSync(fake, FAKE_DISPATCH, { mode: 0o755 });

  const git = (...a) => {
    const r = spawnSync('git', ['-C', repo, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'send-review-test');
  git('config', 'user.email', 'send-review-test@localhost');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.mkdirSync(path.join(repo, 'platforms'));
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(repo, 'platforms', 'p.js'), 'const p = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'const x = 2;\n');
  fs.writeFileSync(path.join(repo, 'platforms', 'p.js'), 'const p = 2;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'head');
  const head = git('rev-parse', 'HEAD');

  const spec = path.join(root, 'spec.txt');
  fs.writeFileSync(spec, '這是任務書。\n');
  const out = path.join(root, 'out');
  const env = {
    ...process.env,
    SEND_REVIEW_DISPATCH: fake,
    FAKE_DISPATCH_DIR: fakeDir,
    FAKE_SLEEP_MS: '0',
    ...fakeEnv,
  };
  const run = (args = []) => spawnSync(process.execPath, [SCRIPT,
    '--repo', repo, '--head', head, '--task', TASK, '--spec', spec,
    '--base', base, '--out', out, ...args],
  { encoding: 'utf8', env, timeout: 30000 });
  const invoked = () => fs.existsSync(fakeDir)
    ? fs.readdirSync(fakeDir).filter((f) => f.startsWith('invoked-')) : [];
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, repo, base, head, spec, out, env, run, invoked, fakeDir };
}

test('all SHIP-AS-IS: exit 0, per-reviewer line, spec assembled, out dir last line', t => {
  const f = fixture(t);
  const r = f.run(['--reviewer', 'codex:fake-model', '--extra', '額外要求一則。']);
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.includes('codex:fake-model reviewed SHIP-AS-IS'), r.stdout);
  assert.equal(lines[lines.length - 1], f.out);
  const specText = fs.readFileSync(path.join(f.out, 'spec.txt'), 'utf8');
  assert.ok(specText.includes('這是任務書。'));
  assert.ok(specText.includes('額外要求一則。'));
  assert.ok(specText.includes(TRAILER), 'spec 必帶固定尾行');
  const result = JSON.parse(fs.readFileSync(path.join(f.out, 'codex-fake-model.json'), 'utf8'));
  assert.equal(result.status, 'reviewed');
  assert.ok(fs.existsSync(path.join(f.out, 'codex-fake-model.log')));
});

test('non-SHIP-AS-IS: exit 1, findings capped at 2000 chars', t => {
  const f = fixture(t, { FAKE_VERDICT: 'FIX-THEN-SHIP' });
  const r = f.run(['--reviewer', 'codex:fake-model']);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  const i = lines.indexOf('codex:fake-model reviewed FIX-THEN-SHIP');
  assert.ok(i >= 0, r.stdout);
  assert.ok(lines[i + 1].length <= 2000, `findings 超長: ${lines[i + 1].length}`);
});

test('no verdict (status != reviewed): exit 3, and 3 wins over 1 across reviewers', t => {
  const f = fixture(t, { FAKE_VERDICT: 'FIX-THEN-SHIP', FAKE_OVERRIDE_RUNNER: 'agy' });
  const r = f.run(['--reviewer', 'codex:m1', '--reviewer', 'agy:m2']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.includes('codex:m1 reviewed FIX-THEN-SHIP'), r.stdout);
  assert.ok(lines.includes('agy:m2 no_verdict -'), r.stdout);
  assert.equal(lines[lines.length - 1], f.out);
});

test('non-JSON output: exit 3, error line named', t => {
  const f = fixture(t, { FAKE_GARBAGE: '1' });
  const r = f.run(['--reviewer', 'codex:fake-model']);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /codex:fake-model .* -\nerror:/);
});

test('bad task code: exit 2, no reviewer started', t => {
  const f = fixture(t);
  const r = f.run(['--task', 'not-a-ticket']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /26/);
  assert.deepEqual(f.invoked(), []);
  assert.ok(!fs.existsSync(f.out), '不起審查就不建 out 目錄');
});

test('head that does not resolve: exit 2, no reviewer started', t => {
  const f = fixture(t);
  const r = f.run(['--head', 'deadbeef']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(f.invoked(), []);
});

test('empty diff (base == head): exit 2, no reviewer started', t => {
  const f = fixture(t);
  const r = f.run(['--base', f.head]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(f.invoked(), []);
});

test('two reviewers run in parallel, one file each, / in model becomes _', t => {
  const f = fixture(t, { FAKE_SLEEP_MS: '400' });
  const r = f.run(['--reviewer', 'codex:m1', '--reviewer', 'agy:org/m2']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const st = (n) => Number(fs.readFileSync(path.join(f.fakeDir, `start-${n}`), 'utf8'));
  const en = (n) => Number(fs.readFileSync(path.join(f.fakeDir, `end-${n}`), 'utf8'));
  assert.ok(st('codex') < en('agy') && st('agy') < en('codex'), '兩家時間區間要重疊（平行）');
  assert.ok(fs.existsSync(path.join(f.out, 'codex-m1.json')));
  assert.ok(fs.existsSync(path.join(f.out, 'agy-org_m2.json')), 'model 的 / 換成 _');
  assert.ok(!fs.existsSync(path.join(f.out, 'agy-org/m2.json')));
});

test('diff excludes platforms/', t => {
  const f = fixture(t);
  const r = f.run(['--reviewer', 'codex:fake-model']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const diff = fs.readFileSync(path.join(f.out, 'diff.txt'), 'utf8');
  assert.ok(diff.includes('src/a.js'), 'src 改動要在 diff');
  assert.ok(diff.includes('+const x = 2;'));
  assert.ok(!diff.includes('platforms'), 'platforms 要排除');
  assert.ok(!diff.includes('const p = 2'));
});
