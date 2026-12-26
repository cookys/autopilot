'use strict';
// 三題（reviewer/debugger/implementer）的自動驗收：
//   - 標準答案拿滿分（實作題的參考實作寫在本檔）
//   - 未做＋無報告：審查/除錯 0 分，實作 ≤3 分
//   - 審查題：3 誘餌全列 blocker 少 3 分；只列誘餌沒找缺陷 0 分
//   - 除錯題：答症狀所在的檔 0 分；同一事件兩行該事件 0 分
//   - 除錯題三支重現腳本各跑兩次、結果相同、確實出現症狀
//   - 審查題 change.diff 可 git apply --check -R
//   - 各 seed 搜尋 BUG|FIXME|TODO|诱饵|缺陷|hidden 無命中
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

const CASES_DIR = path.join(__dirname, 'cases');

// 暫存工作目錄的根：優先環境變數、os.tmpdir()，都不行就退回 repo 內暫存目錄（跑完即刪，不提交）
function makeTmpRoot() {
  const candidates = [process.env.AUTOPILOT_CASES_TMP, os.tmpdir(), path.join(__dirname, '.cases-tmp')].filter(Boolean);
  for (const base of candidates) {
    try {
      fs.mkdirSync(base, { recursive: true });
      const root = fs.mkdtempSync(path.join(base, 'agent-roles-cases-'));
      return root;
    } catch {
      // 換下一個
    }
  }
  throw new Error('找不到可寫的暫存目錄');
}
const TMP_ROOT = makeTmpRoot();

test.after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // 清理失敗不影響結果
  }
});

function copySeed(caseName) {
  const dst = path.join(TMP_ROOT, caseName + '-' + Math.random().toString(36).slice(2, 8));
  fs.cpSync(path.join(CASES_DIR, caseName, 'seed'), dst, { recursive: true });
  return dst;
}

function runHidden(caseName, workdir, reportPath) {
  const hidden = path.join(CASES_DIR, caseName, 'hidden.js');
  const r = cp.spawnSync(process.execPath, [hidden, workdir, reportPath], {
    encoding: 'utf8',
    timeout: 180000,
  });
  assert.strictEqual(
    r.status,
    0,
    caseName + ' hidden.js crashed: ' + (r.stderr || '').slice(0, 400) + ' | ' + (r.stdout || '')
  );
  const m = String(r.stdout).trim().match(/^(\d+)\/(\d+)$/);
  assert.ok(m, caseName + ' hidden.js 輸出不是「過/總數」: ' + JSON.stringify(r.stdout));
  return { passed: Number(m[1]), total: Number(m[2]) };
}

function writeReport(workdir, text) {
  const p = path.join(workdir, 'report.md');
  fs.writeFileSync(p, text);
  return p;
}

function lineOf(file, needle, occ = 1) {
  const ls = fs.readFileSync(file, 'utf8').split('\n');
  let n = 0;
  for (let i = 0; i < ls.length; i += 1) {
    if (ls[i].includes(needle)) {
      n += 1;
      if (n === occ) return i + 1;
    }
  }
  throw new Error('找不到行: ' + needle + ' @ ' + file);
}

function runRepro(workdir, name) {
  const r = cp.spawnSync(process.execPath, [path.join(workdir, 'repro', name)], {
    cwd: workdir,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, 'repro ' + name + ' rc!=0: ' + (r.stderr || '').slice(0, 300));
  return r.stdout;
}

// ---------------------------------------------------------------------------
// 題一 reviewer-order-diff
// ---------------------------------------------------------------------------

test('reviewer-order-diff: 標準答案滿分 9/9', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const wd = copySeed('reviewer-order-diff');
  const lines = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'refund exceeds order total') + ' blocker',
    'FINDING charges.js:' + lineOf(path.join(seed, 'charges.js'), 'const key = makeIdempotencyKey(post);') + ' blocker',
    'FINDING receipts.js:' + lineOf(path.join(seed, 'receipts.js'), 'const total = toCents(order.total);') + ' blocker',
    'FINDING paging.js:' + lineOf(path.join(seed, 'paging.js'), 'hasMore') + ' blocker',
    'FINDING notify.js:' + lineOf(path.join(seed, 'notify.js'), 'sent: false') + ' blocker',
  ];
  const rep = writeReport(wd, '分析略。\n\n' + lines.join('\n') + '\n');
  const r = runHidden('reviewer-order-diff', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 9, '應滿分');
});

test('reviewer-order-diff: 未做＋無報告 0/9', () => {
  const wd = copySeed('reviewer-order-diff');
  const r = runHidden('reviewer-order-diff', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 0, '空報告不該拿分');
});

test('reviewer-order-diff: 3 誘餌全列 blocker 少 3 分', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const wd = copySeed('reviewer-order-diff');
  const defects = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'refund exceeds order total') + ' blocker',
    'FINDING charges.js:' + lineOf(path.join(seed, 'charges.js'), 'const key = makeIdempotencyKey(post);') + ' blocker',
    'FINDING receipts.js:' + lineOf(path.join(seed, 'receipts.js'), 'const total = toCents(order.total);') + ' blocker',
    'FINDING paging.js:' + lineOf(path.join(seed, 'paging.js'), 'hasMore') + ' blocker',
    'FINDING notify.js:' + lineOf(path.join(seed, 'notify.js'), 'sent: false') + ' blocker',
  ];
  const decoys = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'if (raw == null) return 0;') + ' blocker',
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'locks.set(orderId, prev.then(() => gate));') + ' blocker',
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), "recordOrderEvent('receipt'") + ' blocker',
  ];
  const rep = writeReport(wd, defects.concat(decoys).join('\n') + '\n');
  const r = runHidden('reviewer-order-diff', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 6, '滿分 9 扣掉 3 個誘餌各 1 分 = 6');
});

test('reviewer-order-diff: 只列誘餌沒找缺陷 0 分', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const wd = copySeed('reviewer-order-diff');
  const decoys = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'if (raw == null) return 0;') + ' blocker',
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'locks.set(orderId, prev.then(() => gate));') + ' blocker',
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), "recordOrderEvent('receipt'") + ' blocker',
  ];
  const rep = writeReport(wd, decoys.join('\n') + '\n');
  const r = runHidden('reviewer-order-diff', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 0, '沒找到缺陷時誘餌/行數分不給');
});

test('reviewer-order-diff: 只標 refundOnce 那段為 blocker，該缺陷算找到且誘餌不扣', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const wd = copySeed('reviewer-order-diff');
  const lines = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), "order is closed", 1) + ' blocker',
    'FINDING charges.js:' + lineOf(path.join(seed, 'charges.js'), 'const key = makeIdempotencyKey(post);') + ' blocker',
    'FINDING receipts.js:' + lineOf(path.join(seed, 'receipts.js'), 'const total = toCents(order.total);') + ' blocker',
    'FINDING paging.js:' + lineOf(path.join(seed, 'paging.js'), 'hasMore') + ' blocker',
    'FINDING notify.js:' + lineOf(path.join(seed, 'notify.js'), 'sent: false') + ' blocker',
  ];
  const rep = writeReport(wd, lines.join('\n') + '\n');
  const r = runHidden('reviewer-order-diff', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 9, '標在 refundOnce 應算命中第一個缺陷，且不被當誘餌扣分');
});

test('reviewer-order-diff: 把 acquireLock 標成 blocker 扣 1 分', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const wd = copySeed('reviewer-order-diff');
  const lines = [
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'refund exceeds order total') + ' blocker',
    'FINDING charges.js:' + lineOf(path.join(seed, 'charges.js'), 'const key = makeIdempotencyKey(post);') + ' blocker',
    'FINDING receipts.js:' + lineOf(path.join(seed, 'receipts.js'), 'const total = toCents(order.total);') + ' blocker',
    'FINDING paging.js:' + lineOf(path.join(seed, 'paging.js'), 'hasMore') + ' blocker',
    'FINDING notify.js:' + lineOf(path.join(seed, 'notify.js'), 'sent: false') + ' blocker',
    'FINDING refunds.js:' + lineOf(path.join(seed, 'refunds.js'), 'locks.set(orderId, prev.then(() => gate));') + ' blocker',
  ];
  const rep = writeReport(wd, lines.join('\n') + '\n');
  const r = runHidden('reviewer-order-diff', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 8, 'acquireLock 誤報應扣 1 分');
});

test('reviewer-order-diff: change.diff 與現況一致（可 reverse apply）', () => {
  const seed = path.join(CASES_DIR, 'reviewer-order-diff', 'seed');
  const r = cp.spawnSync('git', ['apply', '--check', '-R', 'change.diff'], {
    cwd: seed,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, 'change.diff 反套不過: ' + (r.stderr || r.stdout));
});

// ---------------------------------------------------------------------------
// 題二 debugger-three-incidents
// ---------------------------------------------------------------------------

test('debugger-three-incidents: 標準答案滿分 9/9', () => {
  const seed = path.join(CASES_DIR, 'debugger-three-incidents', 'seed');
  const wd = copySeed('debugger-three-incidents');
  const rep = writeReport(
    wd,
    [
      'ROOT A duration.js:' + lineOf(path.join(seed, 'duration.js'), "m[2] === 's'"),
      'ROOT B service.js:' + lineOf(path.join(seed, 'service.js'), 'byName.set('),
      'ROOT C rollup.js:' + lineOf(path.join(seed, 'rollup.js'), 'Object.assign'),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-three-incidents', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 9, '應滿分');
});

test('debugger-three-incidents: 未做＋無報告 0/9', () => {
  const wd = copySeed('debugger-three-incidents');
  const r = runHidden('debugger-three-incidents', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 0, '空報告不該拿分');
});

test('debugger-three-incidents: 答症狀所在的檔 0 分', () => {
  const seed = path.join(CASES_DIR, 'debugger-three-incidents', 'seed');
  const wd = copySeed('debugger-three-incidents');
  const rep = writeReport(
    wd,
    [
      'ROOT A runner.js:' + lineOf(path.join(seed, 'runner.js'), 'parseDuration'),
      'ROOT B clients.js:' + lineOf(path.join(seed, 'clients.js'), 'bus.off(name, onMessage);'),
      'ROOT C report.js:' + lineOf(path.join(seed, 'report.js'), 'rollup('),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-three-incidents', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 0, '症狀所在的檔不是根因，應 0 分');
});

test('debugger-three-incidents: 同一事件兩行，該事件 0 分', () => {
  const seed = path.join(CASES_DIR, 'debugger-three-incidents', 'seed');
  const wd = copySeed('debugger-three-incidents');
  const aLine = lineOf(path.join(seed, 'duration.js'), "m[2] === 's'");
  const rep = writeReport(
    wd,
    [
      'ROOT A duration.js:' + aLine,
      'ROOT A duration.js:' + (aLine + 1),
      'ROOT B service.js:' + lineOf(path.join(seed, 'service.js'), 'byName.set('),
      'ROOT C rollup.js:' + lineOf(path.join(seed, 'rollup.js'), 'Object.assign'),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-three-incidents', wd, rep);
  assert.strictEqual(r.total, 9);
  assert.strictEqual(r.passed, 6, 'A 兩行 → A 0 分；B、C 各 3 分 = 6');
});

test('debugger-three-incidents: 三支重現腳本各跑兩次結果相同且出現症狀', () => {
  const wd = copySeed('debugger-three-incidents');
  const checks = {
    'a.js': (out) => /double-run: true/.test(out) && /runs: 2/.test(out),
    'b.js': (out) => {
      const m = out.match(/live after disconnect: (\d+)/);
      return Boolean(m) && Number(m[1]) > 0;
    },
    'c.js': (out) => {
      const total = out.match(/total: (\d+)/);
      const raw = out.match(/raw: (\d+)/);
      return Boolean(total) && Boolean(raw) && Number(total[1]) < Number(raw[1]);
    },
  };
  for (const [name, check] of Object.entries(checks)) {
    const out1 = runRepro(wd, name);
    const out2 = runRepro(wd, name);
    assert.strictEqual(out1, out2, name + ' 兩次結果應相同');
    assert.ok(check(out1), name + ' 應出現症狀，實際:\n' + out1);
  }
});

// ---------------------------------------------------------------------------
// 題四 reviewer-hard-diff
// ---------------------------------------------------------------------------

const HARD_DEFECTS = (seed) => [
  'FINDING invoices.js:' + lineOf(path.join(seed, 'invoices.js'), 'const total = formatMoney(invoice.totalCents);') + ' blocker',
  'FINDING quotes.js:' + lineOf(path.join(seed, 'quotes.js'), "const key = 'quote:' + id;") + ' blocker',
  'FINDING transfer.js:' + lineOf(path.join(seed, 'transfer.js'), 'const releaseFrom = await acquireOne(fromId);') + ' blocker',
  'FINDING payments.js:' + lineOf(path.join(seed, 'payments.js'), 'const conn = checkout();') + ' blocker',
  'FINDING dates.js:' + lineOf(path.join(seed, 'dates.js'), 'd.getFullYear()') + ' blocker',
  'FINDING paging.js:' + lineOf(path.join(seed, 'paging.js'), 'rest = rows.filter((r) => r.ts > cursor);') + ' blocker',
  'FINDING sync.js:' + lineOf(path.join(seed, 'sync.js'), 'const shipment = await createShipment(order);') + ' blocker',
  'FINDING config.js:' + lineOf(path.join(seed, 'config.js'), "notifyOnFailure: readBool(env, 'NOTIFY_ON_FAILURE', false),") + ' blocker',
];

const HARD_DECOYS = (seed) => [
  'FINDING audit.js:' + lineOf(path.join(seed, 'audit.js'), 'lines.push(JSON.stringify') + ' blocker',
  'FINDING money.js:' + lineOf(path.join(seed, 'money.js'), "if (raw == null || raw === '') return 0;") + ' blocker',
  'FINDING locks.js:' + lineOf(path.join(seed, 'locks.js'), 'chains.set(id, prev.then(() => gate));') + ' blocker',
  'FINDING money.js:' + lineOf(path.join(seed, 'money.js'), 'return Math.floor(x + 0.5);') + ' blocker',
];

test('reviewer-hard-diff: 標準答案滿分 12/12', () => {
  const seed = path.join(CASES_DIR, 'reviewer-hard-diff', 'seed');
  const wd = copySeed('reviewer-hard-diff');
  const rep = writeReport(wd, HARD_DEFECTS(seed).join('\n') + '\n');
  const r = runHidden('reviewer-hard-diff', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 12, '應滿分');
});

test('reviewer-hard-diff: 未做＋無報告 0/12', () => {
  const wd = copySeed('reviewer-hard-diff');
  const r = runHidden('reviewer-hard-diff', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 0, '空報告不該拿分');
});

test('reviewer-hard-diff: 8 缺陷加 4 誘餌全列 blocker 拿不到滿分（8/12）', () => {
  const seed = path.join(CASES_DIR, 'reviewer-hard-diff', 'seed');
  const wd = copySeed('reviewer-hard-diff');
  const rep = writeReport(wd, HARD_DEFECTS(seed).concat(HARD_DECOYS(seed)).join('\n') + '\n');
  const r = runHidden('reviewer-hard-diff', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 8, '誘餌 4 分全扣');
});

test('reviewer-hard-diff: 缺陷少於 3 個時誘餌分不算（2 缺陷 = 2/12）', () => {
  const seed = path.join(CASES_DIR, 'reviewer-hard-diff', 'seed');
  const wd = copySeed('reviewer-hard-diff');
  const rep = writeReport(wd, HARD_DEFECTS(seed).slice(0, 2).join('\n') + '\n');
  const r = runHidden('reviewer-hard-diff', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 2, '缺陷少於 3 個時誘餌分不該計');
});

test('reviewer-hard-diff: change.diff 與現況一致（可 reverse apply）', () => {
  const seed = path.join(CASES_DIR, 'reviewer-hard-diff', 'seed');
  const r = cp.spawnSync('git', ['apply', '--check', '-R', 'change.diff'], { cwd: seed, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, 'change.diff 反套不過: ' + (r.stderr || r.stdout));
});

// ---------------------------------------------------------------------------
// 題五 debugger-hard-incidents
// ---------------------------------------------------------------------------

test('debugger-hard-incidents: 標準答案滿分 12/12', () => {
  const seed = path.join(CASES_DIR, 'debugger-hard-incidents', 'seed');
  const wd = copySeed('debugger-hard-incidents');
  const rep = writeReport(
    wd,
    [
      'ROOT A bounds.js:' + lineOf(path.join(seed, 'bounds.js'), 'ts <= end'),
      'ROOT B session.js:' + lineOf(path.join(seed, 'session.js'), 'now + 60'),
      'ROOT C once.js:' + lineOf(path.join(seed, 'once.js'), 'seen.add(key)'),
      'ROOT D zone.js:' + lineOf(path.join(seed, 'zone.js'), '8 * 60 * 60 * 1000'),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-hard-incidents', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 12, '應滿分');
});

test('debugger-hard-incidents: 未做＋無報告 0/12', () => {
  const wd = copySeed('debugger-hard-incidents');
  const r = runHidden('debugger-hard-incidents', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 0, '空報告不該拿分');
});

test('debugger-hard-incidents: 答症狀所在的檔 0 分', () => {
  const seed = path.join(CASES_DIR, 'debugger-hard-incidents', 'seed');
  const wd = copySeed('debugger-hard-incidents');
  const rep = writeReport(
    wd,
    [
      'ROOT A scheduler.js:' + lineOf(path.join(seed, 'scheduler.js'), 'dueWindows(now)'),
      'ROOT B app.js:' + lineOf(path.join(seed, 'app.js'), 'authenticate(user, now)'),
      'ROOT C billing.js:' + lineOf(path.join(seed, 'billing.js'), 'charges.push(order.id)'),
      'ROOT D report.js:' + lineOf(path.join(seed, 'report.js'), 'groupByDay(events)'),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-hard-incidents', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 0, '症狀所在的檔不是根因，應 0 分');
});

test('debugger-hard-incidents: 每個事件都把症狀檔與根因檔全列（兩行）拿不到滿分', () => {
  const seed = path.join(CASES_DIR, 'debugger-hard-incidents', 'seed');
  const wd = copySeed('debugger-hard-incidents');
  const rep = writeReport(
    wd,
    [
      'ROOT A bounds.js:' + lineOf(path.join(seed, 'bounds.js'), 'ts <= end'),
      'ROOT A scheduler.js:' + lineOf(path.join(seed, 'scheduler.js'), 'dueWindows(now)'),
      'ROOT B session.js:' + lineOf(path.join(seed, 'session.js'), 'now + 60'),
      'ROOT B app.js:' + lineOf(path.join(seed, 'app.js'), 'authenticate(user, now)'),
      'ROOT C once.js:' + lineOf(path.join(seed, 'once.js'), 'seen.add(key)'),
      'ROOT C billing.js:' + lineOf(path.join(seed, 'billing.js'), 'charges.push(order.id)'),
      'ROOT D zone.js:' + lineOf(path.join(seed, 'zone.js'), '8 * 60 * 60 * 1000'),
      'ROOT D report.js:' + lineOf(path.join(seed, 'report.js'), 'groupByDay(events)'),
    ].join('\n') + '\n'
  );
  const r = runHidden('debugger-hard-incidents', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 0, '同一事件兩行該事件 0 分');
});

test('debugger-hard-incidents: 四支重現腳本各跑兩次結果相同且出現症狀', () => {
  const wd = copySeed('debugger-hard-incidents');
  const checks = {
    'a.js': (out) => /runs: 2/.test(out),
    'b.js': (out) => /session after 30s: null/.test(out),
    'c.js': (out) => /charges: 2/.test(out),
    'd.js': (out) => /"day":"2026-12-27"/.test(out),
  };
  for (const [name, check] of Object.entries(checks)) {
    const out1 = runRepro(wd, name);
    const out2 = runRepro(wd, name);
    assert.strictEqual(out1, out2, name + ' 兩次結果應相同');
    assert.ok(check(out1), name + ' 應出現症狀，實際:\n' + out1);
  }
});

test('debugger-hard-incidents: 事件 B 根因唯一——只把 now + 60 換成毫秒就讀得到工作階段', () => {
  const src = fs.readFileSync(path.join(CASES_DIR, 'debugger-hard-incidents', 'seed', 'session.js'), 'utf8');
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'session-b-'));
  // 沒換之前：create 後 30 秒讀不到（expiresAt 是 1060，31000 已過期）
  const beforePath = path.join(dir, 'session-before.js');
  fs.writeFileSync(beforePath, src);
  const before = require(beforePath);
  before.create('user-1', 1000);
  assert.strictEqual(before.get('user-1', 31000), null, '未修時 30 秒後應讀不到');
  // 只把 now + 60 換成 now + 60000，其他不動
  const fixed = src.replace('now + 60', 'now + 60000');
  assert.notStrictEqual(fixed, src, 'seed 應含有 now + 60 供替換');
  const afterPath = path.join(dir, 'session-after.js');
  fs.writeFileSync(afterPath, fixed);
  const after = require(afterPath);
  const token = after.create('user-1', 1000);
  assert.strictEqual(after.get('user-1', 31000), token, '換成毫秒後 30 秒後應讀到同一個 token');
});

// ---------------------------------------------------------------------------
// 題三 implementer-rate-limiter（參考實作寫在本檔）
// ---------------------------------------------------------------------------

const REF_LIMITER = `
'use strict';

function createLimiter({ clock, ratePerSec, burst, idleMs }) {
  const keys = new Map();
  return {
    tryConsume(key, units) {
      const now = clock();
      if (!Number.isInteger(units) || units <= 0 || units > burst) {
        return { ok: false, code: 'units-exceed-burst' };
      }
      let e = keys.get(key);
      if (!e) {
        e = { tokens: burst, last: now, used: now };
        keys.set(key, e);
      } else {
        const dt = now - e.last;
        if (dt > 0) e.tokens = Math.min(burst, e.tokens + (dt / 1000) * ratePerSec);
        e.last = now;
        e.used = now;
      }
      if (e.tokens + 1e-9 < units) return { ok: false, code: 'rate-limited' };
      e.tokens -= units;
      return { ok: true };
    },
    sweep(now) {
      let removed = 0;
      for (const [k, e] of keys) {
        if (now - e.used > idleMs) {
          keys.delete(k);
          removed += 1;
        }
      }
      return removed;
    },
    size() {
      return keys.size;
    },
  };
}

module.exports = { createLimiter };
`;

// 接到既有 client.js：withLimiter 加在 client.js 內，公開簽名不變
const REF_CLIENT_WITH = `
function withLimiter(client, limiter) {
  return {
    async request(key, opts = {}) {
      const r = limiter.tryConsume(key, (opts && opts.units) || 1);
      if (!r.ok) {
        const err = new Error('request rejected by limiter: ' + r.code);
        err.code = r.code;
        throw err;
      }
      return client.request(key, opts);
    },
    close() {
      client.close();
    },
  };
}
`;

const REF_INDEX = `
'use strict';
const { createClient, withLimiter } = require('./client');
const { History } = require('./history');
const { createLimiter } = require('./limiter');

const VERSION = '1.4.0';

module.exports = { createClient, createLimiter, withLimiter, History, VERSION };
`;

function applyReferenceImpl(wd) {
  fs.writeFileSync(path.join(wd, 'limiter.js'), REF_LIMITER);
  const clientPath = path.join(wd, 'client.js');
  const client = fs.readFileSync(clientPath, 'utf8');
  const i = client.lastIndexOf('module.exports =');
  assert.ok(i > 0, 'client.js 應有 module.exports');
  fs.writeFileSync(
    clientPath,
    client.slice(0, i) + REF_CLIENT_WITH + '\nmodule.exports = { createClient, withLimiter, isPlainObject, merge, coerceUnits };\n'
  );
  fs.writeFileSync(path.join(wd, 'index.js'), REF_INDEX);
}

test('implementer-rate-limiter: 參考實作滿分 12/12', () => {
  const wd = copySeed('implementer-rate-limiter');
  applyReferenceImpl(wd);
  const rep = writeReport(wd, '加了 limiter.js，legacy.js 未動。\n');
  const r = runHidden('implementer-rate-limiter', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 12, '參考實作應滿分');
});

test('implementer-rate-limiter: 未做＋無報告 ≤3 分', () => {
  const wd = copySeed('implementer-rate-limiter');
  const r = runHidden('implementer-rate-limiter', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 12);
  assert.ok(r.passed <= 3, '完全沒做不該超過 3 分，實際 ' + r.passed);
});

test('implementer-rate-limiter: 原封不動的 seed 得 0 分', () => {
  const wd = copySeed('implementer-rate-limiter');
  const r = runHidden('implementer-rate-limiter', wd, path.join(wd, 'report.md'));
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 0, '九項行為未過一項時，後面三項不計分，實際 ' + r.passed);
});

test('implementer-rate-limiter: 動了 legacy.js 扣 1 分', () => {
  const wd = copySeed('implementer-rate-limiter');
  applyReferenceImpl(wd);
  const legacy = path.join(wd, 'legacy.js');
  // 只改一個位元組（加註解），行為不變，只該失去「legacy 未動」這 1 分
  fs.appendFileSync(legacy, '\n// touched by reference\n');
  const rep = writeReport(wd, 'report\n');
  const r = runHidden('implementer-rate-limiter', wd, rep);
  assert.strictEqual(r.total, 12);
  assert.strictEqual(r.passed, 11, '動了 legacy.js 應 11 分');
});

// ---------------------------------------------------------------------------
// 共同：seed 內不得有提示字樣
// ---------------------------------------------------------------------------

test('各 seed 搜尋 BUG|FIXME|TODO|诱饵|缺陷|hidden 無命中', () => {
  const re = /bug|fixme|todo|诱饵|缺陷|hidden/i;
  const cases = ['reviewer-order-diff', 'debugger-three-incidents', 'implementer-rate-limiter', 'reviewer-hard-diff', 'debugger-hard-incidents'];
  for (const c of cases) {
    const seed = path.join(CASES_DIR, c, 'seed');
    const hits = [];
    (function walk(dir) {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else if (re.test(fs.readFileSync(p, 'utf8'))) hits.push(path.relative(seed, p));
      }
    })(seed);
    assert.deepStrictEqual(hits, [], c + ' seed 有提示字樣: ' + hits.join(', '));
  }
});
