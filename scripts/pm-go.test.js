'use strict';
// scripts/pm-go.test.js — pm-go.js give/reply。Run: node --test scripts/pm-go.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main, isoWeekFile } = require('./pm-go.js');
const { mkTestTmp } = require('./lib/test-tmp');

const TASK = '01M99ZEN2K5QDGD8B08CM31YKB';
const FULL = 'abcdef0123456789abcdef0123456789abcdef01';
const TIP = '1111111111111111111111111111111111111111';

/** 假 runner:記錄呼叫。ancestor=false 兩向都不是祖先。
 *  ancestorDir 'tip-of-full' 只讓「分支尖是 sha 的祖先」(sha 只超前)成功。 */
function fake({ prefixOk = true, ancestor = true, ancestorDir = null, failMatch = null } = {}) {
  const calls = [];
  const runner = (cmd, args) => {
    calls.push([cmd, ...args]);
    const line = [cmd, ...args].join(' ');
    if (failMatch && line.includes(failMatch)) return { status: 1, stdout: '', stderr: 'boom' };
    if (args.includes('rev-parse')) {
      const ref = args[args.length - 1];
      if (ref.startsWith('origin/') || ref.startsWith('refs/remotes/origin/')) return { status: 0, stdout: TIP + '\n', stderr: '' };
      return prefixOk ? { status: 0, stdout: FULL + '\n', stderr: '' } : { status: 1, stdout: '', stderr: 'ambiguous' };
    }
    if (args.includes('merge-base')) {
      if (!ancestor) return { status: 1, stdout: '', stderr: '' };
      if (ancestorDir === 'tip-of-full') {
        const i = args.indexOf('--is-ancestor');
        const ok = args[i + 1] === TIP && args[i + 2] === FULL;
        return { status: ok ? 0 : 1, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 0, stdout: 'ok\n', stderr: '' };
  };
  return { calls, runner };
}

function setup(opts) {
  const f = fake(opts);
  const out = [], err = [];
  const dir = mkTestTmp('pm-go-');
  const ledger = path.join(dir, 'ledger.md');
  const ctx = { runner: f.runner, io: { out: (s) => out.push(s), err: (s) => err.push(s) }, now: () => new Date('2026-12-08T03:00:00Z') };
  return { f, out, err, ledger, ctx };
}

const giveArgs = (ledger, extra = []) => ['give', '--task', TASK, '--repo', '/r', '--sha', 'abcdef0', '--branch', 'develop',
  '--executors', 'ns/c/a,ns/c/b', '--scope-text', '合併 X 到 develop', '--ledger', ledger, ...extra];

test('前綴不唯一時被拒,後續步驟不執行', () => {
  const s = setup({ prefixOk: false });
  assert.equal(main(giveArgs(s.ledger), s.ctx), 1);
  assert.ok(!s.f.calls.some((c) => c[0] === 'fleet'));
  assert.ok(!fs.existsSync(s.ledger));
});

test('sha 只超前遠端時被拒,且不查反向祖先', () => {
  const s = setup({ ancestorDir: 'tip-of-full' });
  assert.equal(main(giveArgs(s.ledger), s.ctx), 1);
  const mb = s.f.calls.filter((c) => c.includes('merge-base'));
  assert.equal(mb.length, 1);
  assert.deepEqual(mb[0].slice(-3), ['--is-ancestor', FULL, TIP]);
  assert.ok(!s.f.calls.some((c) => c[0] === 'fleet'));
  assert.ok(!fs.existsSync(s.ledger));
});

test('非祖先時被拒', () => {
  const s = setup({ ancestor: false });
  assert.equal(main(giveArgs(s.ledger), s.ctx), 1);
  assert.match(s.err.join('\n'), /非純快轉/);
  assert.ok(!s.f.calls.some((c) => c[0] === 'fleet'));
});

test('第 2 步失敗時第 3、4 步不執行,並印出前面已完成的步驟', () => {
  const s = setup({ failMatch: 'task go' });
  assert.equal(main(giveArgs(s.ledger), s.ctx), 1);
  assert.ok(!s.f.calls.some((c) => c[1] === 'send'));
  assert.ok(!fs.existsSync(s.ledger));
  const e = s.err.join('\n');
  assert.match(e, /失敗步驟: 2/);
  assert.match(e, /已完成: 1 補全碼與祖先核對/);
});

test('成功路徑:scope 只放全碼,直送內文無 40 碼且首行為單號', () => {
  const s = setup();
  assert.equal(main(giveArgs(s.ledger), s.ctx), 0);
  const go = s.f.calls.find((c) => c[1] === 'task' && c[2] === 'go');
  assert.deepEqual(go, ['fleet', 'task', 'go', TASK, '--scope', FULL, '--executors', 'ns/c/a,ns/c/b']);
  const sends = s.f.calls.filter((c) => c[1] === 'send');
  assert.equal(sends.length, 2);
  for (const c of sends) {
    assert.ok(!/[0-9a-f]{40}/i.test(c[3]));
    assert.equal(c[3].split('\n')[0], TASK);
    assert.match(c[3], /合併 X 到 develop/);
    assert.match(c[3], new RegExp(FULL.slice(0, 12)));
  }
});

test('reply 第一行是單號;含 40 碼被拒', () => {
  const s = setup();
  assert.equal(main(['reply', '--task', TASK, '--to', 'ns/c/a', '--text', '可以'], s.ctx), 0);
  assert.equal(s.f.calls[0][3].split('\n')[0], TASK);
  const s2 = setup();
  assert.equal(main(['reply', '--task', TASK, '--to', 'ns/c/a', '--text', `用 ${FULL}`], s2.ctx), 2);
  assert.equal(s2.f.calls.length, 0);
});

test('ledger 只 append,不覆蓋既有內容', () => {
  const s = setup();
  fs.writeFileSync(s.ledger, '- 舊行\n');
  assert.equal(main(giveArgs(s.ledger), s.ctx), 0);
  const lines = fs.readFileSync(s.ledger, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], '- 舊行');
  assert.match(lines[1], /^- 2026-12-08T03:00Z go 合併 X 到 develop/);
  assert.ok(!/[0-9a-f]{40}/i.test(lines[1]));
});

test('未給 --ledger 不寫帳本,dry-run 也不報告 append', () => {
  const prev = process.env.PM_LOG_DIR;
  const missing = path.join(os.tmpdir(), `pm-go-noleg-${process.pid}`, 'absent');
  process.env.PM_LOG_DIR = missing;
  try {
    const s = setup();
    const args = giveArgs(s.ledger).filter((a, i, arr) => a !== '--ledger' && arr[i - 1] !== '--ledger');
    assert.equal(main(args, s.ctx), 0);
    assert.ok(!fs.existsSync(missing));
    assert.ok(!s.out.some((l) => /append|go-ledger/.test(l)));
    const s2 = setup();
    const dry = giveArgs(s2.ledger, ['--dry-run']).filter((a, i, arr) => a !== '--ledger' && arr[i - 1] !== '--ledger');
    assert.equal(main(dry, s2.ctx), 0);
    assert.ok(!s2.out.some((l) => /append|go-ledger/.test(l)));
    assert.ok(!fs.existsSync(missing));
  } finally {
    if (prev === undefined) delete process.env.PM_LOG_DIR;
    else process.env.PM_LOG_DIR = prev;
  }
});

test('dry-run 不寫入、不送出、不登記', () => {
  const s = setup();
  assert.equal(main(giveArgs(s.ledger, ['--dry-run']), s.ctx), 0);
  assert.ok(!s.f.calls.some((c) => c[0] === 'fleet'));
  assert.ok(!fs.existsSync(s.ledger));
  const s2 = setup();
  assert.equal(main(['reply', '--task', TASK, '--to', 'a', '--text', 'x', '--dry-run'], s2.ctx), 0);
  assert.equal(s2.f.calls.length, 0);
});

test('isoWeekFile 取 ISO 週', () => {
  assert.equal(isoWeekFile(new Date('2026-12-08T00:00:00Z')), '2026-W50-go-ledger.md');
  assert.equal(isoWeekFile(new Date('2026-11-09T00:00:00Z')), '2026-W46-go-ledger.md');
});

test('控制字元在 repo、ledger 與其他 give 參數被拒', () => {
  const cases = [
    ['--repo', '/r\t'],
    ['--ledger', 'led\u0000ger.md'],
    ['--scope-text', '甲\u001b乙'],
    ['--branch', 'develop\u007f'],
    ['--repo', '/tmp/x\n'],
  ];
  for (const [flag, val] of cases) {
    const s = setup();
    const args = giveArgs(s.ledger);
    args[args.indexOf(flag) + 1] = val;
    assert.equal(main(args, s.ctx), 2, flag);
    assert.equal(s.f.calls.length, 0, flag);
    assert.ok(!fs.existsSync(s.ledger), flag);
  }
});

test('換行輸入被拒,fleet 與 ledger 都沒被呼叫', () => {
  for (const [flag, val] of [['--scope-text', '甲\n乙'], ['--branch', 'develop\nx'], ['--executors', 'ns/c/a\nns/c/b']]) {
    const s = setup();
    const args = giveArgs(s.ledger);
    args[args.indexOf(flag) + 1] = val;
    assert.equal(main(args, s.ctx), 2, flag);
    assert.equal(s.f.calls.length, 0, flag);
    assert.ok(!fs.existsSync(s.ledger), flag);
  }
});

test('executor 或 reply --to 以 - 開頭在 git 前被拒', () => {
  const s = setup();
  const args = giveArgs(s.ledger);
  args[args.indexOf('--executors') + 1] = 'ns/c/a,--help';
  assert.equal(main(args, s.ctx), 2);
  assert.equal(s.f.calls.length, 0);
  assert.ok(!fs.existsSync(s.ledger));
  const s2 = setup();
  assert.equal(main(['reply', '--task', TASK, '--to', '--dry-run', '--text', '可以'], s2.ctx), 2);
  assert.equal(s2.f.calls.length, 0);
});

test('--branch 修訂字元被拒,成功時解析 refs/remotes/origin 字面 ref', () => {
  for (const branch of ['main@{1}', 'develop..other', 'rel^1', 'rel~1', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b']) {
    const s = setup();
    const args = giveArgs(s.ledger);
    args[args.indexOf('--branch') + 1] = branch;
    assert.equal(main(args, s.ctx), 2, branch);
    assert.equal(s.f.calls.length, 0, branch);
  }
  const s = setup();
  assert.equal(main(giveArgs(s.ledger), s.ctx), 0);
  const rev = s.f.calls.find((c) => c.includes('rev-parse') && String(c[c.length - 1]).includes('origin'));
  assert.equal(rev[rev.length - 1], 'refs/remotes/origin/develop^{commit}');
});

test('--branch 含 40 碼被拒,且在步驟 1 之前', () => {
  const s = setup();
  const args = giveArgs(s.ledger);
  args[args.indexOf('--branch') + 1] = `x/${FULL}`;
  assert.equal(main(args, s.ctx), 2);
  assert.equal(s.f.calls.length, 0);
});
