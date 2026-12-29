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

// 假的 dispatch-review：記下被呼叫（invoked-<runner> + 參數，cwd 不在 repo 時另記
// invoked-<runner>@cwd）、量時戳（start/end-<runner>）、依環境變數吐 reviewed/no_verdict
// JSON 或垃圾。FAKE_HUGE_OUTPUT=1 時分塊吐 3MB 到 stderr 再吐 JSON 到 stdout
// （測 wrapper 等寫串流收尾才讀檔，不讀半截）。
const FAKE_DISPATCH = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : ''; };
const runner = get('--runner') || 'anon';
const dir = process.env.FAKE_DISPATCH_DIR;
fs.mkdirSync(dir, { recursive: true });
const cwdTag = process.cwd() !== process.env.FAKE_REPO_CWD ? '@cwd' : '';
fs.writeFileSync(path.join(dir, 'invoked-' + runner + cwdTag), JSON.stringify({ runner, args, cwd: process.cwd() }));
let status = process.env.FAKE_STATUS || 'reviewed';
let verdict = status === 'reviewed' ? (process.env.FAKE_VERDICT || 'SHIP-AS-IS') : null;
if (runner === (process.env.FAKE_OVERRIDE_RUNNER || '')) { status = 'no_verdict'; verdict = null; }
fs.writeFileSync(path.join(dir, 'start-' + runner), String(Date.now()));
const sleep = Number(process.env.FAKE_SLEEP_MS || 0);
const emit = () => {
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
};
if (process.env.FAKE_HUGE_OUTPUT) {
  // 分塊吐 3MB 到 stderr（log 檔）再吐 JSON 到 stdout：模擬大輸出的 reviewer，
  // 測 wrapper 等寫串流收尾才讀檔。一次性 write + 立即 exit 會讓 pipe 截斷。
  const CHUNK = 65536;
  let left = 3 * 1024 * 1024;
  const t = setInterval(() => {
    const n = Math.min(CHUNK, left);
    process.stderr.write('x'.repeat(n));
    left -= n;
    if (left <= 0) { clearInterval(t); setTimeout(emit, sleep); }
  }, 1);
} else {
  setTimeout(emit, sleep);
}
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
    FAKE_REPO_CWD: repo,
    ...fakeEnv,
  };
  const run = (args = [], opts = {}) => spawnSync(process.execPath, [SCRIPT,
    '--repo', repo, '--head', head, '--task', TASK, '--spec', spec,
    '--base', base, '--out', out, ...args],
  { encoding: 'utf8', env, timeout: 30000, cwd: opts.cwd || undefined });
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

// ---- round-1 findings 負對照（先紅後綠）--------------------------------------

test('3MB stderr flood: wrapper waits for the piped file stream, JSON intact, exit 0', t => {
  // 負對照：reviewer 吐 > pipe buffer 的輸出（3MB 走 stderr → .log）。child close
  // 不等 destination 檔案寫完；wrapper 若提前讀檔會讀到半截 JSON → 誤報 exit 3。
  // （事件順序在部分環境下 stream close 早於 child close，這個測法是迴歸保險而非
  // 必然紅；順序反轉時由 send-review.js 的三事件齊合邏輯保證。）
  const f = fixture(t, { FAKE_HUGE_OUTPUT: '1' });
  const r = f.run(['--reviewer', 'codex:fake-model']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const raw = fs.readFileSync(path.join(f.out, 'codex-fake-model.json'), 'utf8');
  const parsed = JSON.parse(raw); // 半截會拋 → 紅
  assert.equal(parsed.status, 'reviewed');
  const log = fs.readFileSync(path.join(f.out, 'codex-fake-model.log'), 'utf8');
  assert.ok(log.length >= 3 * 1024 * 1024 - 1024, `log 要收齊 3MB（實際 ${log.length}）`);
});

test('relative --out from a foreign cwd: diff/spec still reach the reviewer (absolute paths)', t => {
  // 負對照：--out 給相對路徑、cwd 不在 repo。send-review 若把相對 diffFile/specFile
  // 傳給 reviewer（cwd=repo），reviewer 會在 repo 下找不到檔。
  const f = fixture(t);
  const relOut = 'rel-out';
  const r = spawnSync(process.execPath, [SCRIPT,
    '--repo', f.repo, '--head', f.head, '--task', TASK, '--spec', f.spec,
    '--base', f.base, '--out', relOut, '--reviewer', 'codex:fake-model'],
  { encoding: 'utf8', env: f.env, timeout: 30000, cwd: f.root });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const inv = JSON.parse(fs.readFileSync(path.join(f.fakeDir, 'invoked-codex'), 'utf8'));
  const diffFile = inv.args[inv.args.indexOf('--diff-file') + 1];
  const specFile = inv.args[inv.args.indexOf('--spec-file') + 1];
  assert.ok(path.isAbsolute(diffFile) && path.isAbsolute(specFile), `diff/spec 必須是絕對路徑: ${diffFile} ${specFile}`);
  const realOut = path.join(f.root, relOut);
  assert.ok(fs.existsSync(path.join(realOut, 'codex-fake-model.json')), '輸出檔要落在 caller cwd 解出的目錄');
  assert.ok(!fs.existsSync(path.join(f.repo, relOut)), '不能在 repo 下多建一份');
});

test('spawn error with stale SHIP-AS-IS file in --out: exit 3, stale file not consumed', t => {
  // 負對照：--out 重用目錄裡放一份舊的 SHIP-AS-IS JSON；dispatch 執行檔不可執行
  // （spawn error）。錯誤路徑若去讀既有檔，會誤報 exit 0。
  const f = fixture(t);
  fs.mkdirSync(f.out, { recursive: true });
  fs.writeFileSync(path.join(f.out, 'codex-stale.json'),
    JSON.stringify({ status: 'reviewed', verdict: 'SHIP-AS-IS', findings: '' }));
  const r = spawnSync(process.execPath, [SCRIPT,
    '--repo', f.repo, '--head', f.head, '--task', TASK, '--spec', f.spec,
    '--base', f.base, '--out', f.out, '--reviewer', 'codex:stale'],
  { encoding: 'utf8', env: { ...f.env, SEND_REVIEW_DISPATCH: path.join(f.root, 'nonexistent-dispatch') }, timeout: 30000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.ok(lines.includes('codex:stale exit_spawn -'), r.stdout);
  assert.ok(lines.some(l => l.startsWith('error:')), r.stdout);
});

test('colliding reviewer output names: exit 2, no reviewer started', t => {
  // 負對照：codex:org/model 與 codex:org_model 的檔名都換成 codex-org_model.json，
  // 平行寫同檔互踩。前置檢查要擋下，不起任何審查。
  const f = fixture(t);
  const r = f.run(['--reviewer', 'codex:org/model', '--reviewer', 'codex:org_model']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /檔名|碰撞|collision|同名/i);
  assert.deepEqual(f.invoked(), []);
});

test('diff larger than the default 1MB exec buffer: still dispatches', t => {
  // 負對照：產生 >1MB 的真實 diff（預設 execFileSync maxBuffer=1MB 會 kill git →
  // 誤 exit 2）。diff 走 src/ 大量行，排除 platforms/ 後仍 >1MB。
  const f = fixture(t);
  const git = (...a) => {
    const r = spawnSync('git', ['-C', f.repo, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  // 在 head 之上再加一個 commit，動 src/big.js ~1.6MB（每行 ~79 bytes × 20000 行）
  fs.writeFileSync(path.join(f.repo, 'src', 'big.js'), ('x'.repeat(78) + '\n').repeat(20000));
  git('add', '.');
  git('commit', '-q', '-m', 'big');
  const bigHead = git('rev-parse', 'HEAD');
  const r = spawnSync(process.execPath, [SCRIPT,
    '--repo', f.repo, '--head', bigHead, '--task', TASK, '--spec', f.spec,
    '--base', f.base, '--out', f.out, '--reviewer', 'codex:fake-model'],
  { encoding: 'utf8', env: f.env, timeout: 60000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const diff = fs.readFileSync(path.join(f.out, 'diff.txt'), 'utf8');
  assert.ok(diff.length > 1024 * 1024, `diff 應 >1MB（實際 ${diff.length}）`);
  assert.ok(diff.includes('src/big.js'), '大 diff 檔名要在');
});
