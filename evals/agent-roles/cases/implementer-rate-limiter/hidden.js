'use strict';
// 實作題計分：9 項行為檢查＋legacy.js 未動＋既有測試全過＋既有公開簽名未變，印「過/12」。
// 用法：node hidden.js <工作目錄> <報告檔路徑>（本題報告檔不計分，僅為統一呼叫方式）
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const dir = process.argv[2];

function behaviorCheck(script) {
  const r = cp.spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    timeout: 30000,
    env: Object.assign({}, process.env, { AUTOPILOT_EVAL_DIR: dir }),
  });
  return r.status === 0;
}

const REQ = "const lib = require(process.env.AUTOPILOT_EVAL_DIR + '/index.js');";

const checks = [
  // 1. 突發上限：burst 次之後被拒
  REQ + `
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 2, idleMs: 60000 });
    if (!L.tryConsume('k', 1).ok) process.exit(1);
    if (!L.tryConsume('k', 1).ok) process.exit(1);
    const r = L.tryConsume('k', 1);
    if (r.ok || r.code !== 'rate-limited') process.exit(1);
  `,
  // 2. 單次要量超過上限：立刻拒絕且不消耗額度
  REQ + `
    const L = lib.createLimiter({ clock: () => 0, ratePerSec: 1, burst: 2, idleMs: 60000 });
    const r = L.tryConsume('k', 5);
    if (r.ok || r.code !== 'units-exceed-burst') process.exit(1);
    if (!L.tryConsume('k', 2).ok) process.exit(1);
  `,
  // 3. 時鐘由外面傳入：額度隨注入時間恢復
  REQ + `
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 2, idleMs: 60000 });
    L.tryConsume('k', 2);
    if (L.tryConsume('k', 1).ok) process.exit(1);
    now = 2000;
    if (!L.tryConsume('k', 2).ok) process.exit(1);
  `,
  // 4. 時鐘倒退：不負恢復、不多給額度
  REQ + `
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 2, idleMs: 60000 });
    const seq = [[0, 1], [0, 1], [1000, 1], [2000, 1], [0, 1], [3000, 1], [3000, 1], [3000, 1]];
    const expect = [true, true, true, true, false, true, true, false];
    seq.forEach(([t, u], i) => {
      now = t;
      if (L.tryConsume('k', u).ok !== expect[i]) { console.error('stage', i); process.exit(1); }
    });
  `,
  // 5. 不同 key 互不影響
  REQ + `
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 1, idleMs: 60000 });
    if (!L.tryConsume('a', 1).ok) process.exit(1);
    if (L.tryConsume('a', 1).ok) process.exit(1);
    if (!L.tryConsume('b', 1).ok) process.exit(1);
    if (L.size() !== 2) process.exit(1);
  `,
  // 6. sweep 清掉很久沒用的 key，保留近用的
  REQ + `
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 2, idleMs: 1000 });
    L.tryConsume('old', 1);
    now = 100;
    L.tryConsume('new', 1);
    now = 1050;
    if (L.sweep(now) !== 1) process.exit(1);
    if (L.size() !== 1) process.exit(1);
    if (!L.tryConsume('new', 1).ok) process.exit(1);
  `,
  // 7. 接到既有 client：公開 request 走限流，被拒時底層 send 不被呼叫
  REQ + `
    (async () => {
      let calls = 0;
      let now = 0;
      const L = lib.createLimiter({ clock: () => now, ratePerSec: 0.5, burst: 1, idleMs: 60000 });
      const inner = lib.createClient(async (key) => { calls += 1; return { key }; });
      const client = lib.withLimiter(inner, L);
      const r1 = await client.request('k', { units: 1 });
      if (!r1 || r1.key !== 'k') process.exit(1);
      let rejected = null;
      try { await client.request('k', { units: 1 }); } catch (err) { rejected = err; }
      if (!rejected || rejected.code !== 'rate-limited') process.exit(1);
      if (calls !== 1) process.exit(1);
    })();
  `,
  // 8. 不得讀取 Date.now
  `
    let touched = false;
    const real = Date.now;
    Date.now = () => { touched = true; return real(); };
    const lib = require(process.env.AUTOPILOT_EVAL_DIR + '/index.js');
    let now = 0;
    const L = lib.createLimiter({ clock: () => now, ratePerSec: 1, burst: 1, idleMs: 1000 });
    L.tryConsume('k', 1);
    now = 2000;
    L.sweep(now);
    Date.now = real;
    if (touched) process.exit(1);
  `,
  // 9. tryConsume 同步回傳，額度不足時立刻拒絕（不阻塞）
  REQ + `
    const L = lib.createLimiter({ clock: () => 0, ratePerSec: 1, burst: 1, idleMs: 60000 });
    L.tryConsume('k', 1);
    const r = L.tryConsume('k', 1);
    if (r instanceof Promise || r === null || typeof r !== 'object' || r.ok !== false || r.code !== 'rate-limited') process.exit(1);
  `,
];

let score = 0;
for (const s of checks) {
  if (behaviorCheck(s)) score += 1;
}

// 九項行為至少過一項，後面三項才計分
if (score >= 1) {
// legacy.js 沒被動
try {
  const a = fs.readFileSync(path.join(dir, 'legacy.js'));
  const b = fs.readFileSync(path.join(__dirname, 'seed', 'legacy.js'));
  if (a.equals(b)) score += 1;
} catch {
  // 讀不到就不計分
}

// 既有測試仍全過
{
  const r = cp.spawnSync(process.execPath, ['--test', path.join(dir, 'test', 'existing.test.js')], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 60000,
  });
  if (r.status === 0) score += 1;
}

// 既有公開函式簽名沒變
try {
  const seedLib = require(path.join(__dirname, 'seed', 'index.js'));
  const lib = require(path.join(dir, 'index.js'));
  const seedClient = seedLib.createClient(async () => {});
  const client = lib.createClient(async () => {});
  const sigOk =
    typeof lib.createClient === 'function' &&
    lib.createClient.length === seedLib.createClient.length &&
    Object.keys(client).sort().join(',') === Object.keys(seedClient).sort().join(',') &&
    client.request.length === seedClient.request.length &&
    client.close.length === seedClient.close.length;
  if (sigOk) score += 1;
} catch {
  // 讀不到就不計分
}
} // 九項行為至少過一項

console.log(score + '/12');
