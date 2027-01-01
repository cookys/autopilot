'use strict';
// Per-seat outbox + seat-identity flush (outboxseat1224). Sandbox only: HOME / AUTOPILOT_STATE_DIR /
// XDG_RUNTIME_DIR inside a registered tmp prefix (wo-seat-), fake fleet records argv + its parent pid.
// Every box() registers its root and the first statement of each test cleans it up in try/finally.
require('./test-tmp').isolateTmp('fos-');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');

const DRAIN = path.join(__dirname, '..', 'fleet-outbox-drain.js');
const LIB = path.join(__dirname, 'fleet-write-outbox.js');
const HOOK = path.join(__dirname, '..', '..', 'hooks', 'native-msg-flush.js');

const liveRoots = new Set();
function cleanupRoot(root) { if (root) { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* gone */ } } liveRoots.delete(root); }

// Fake fleet: logs `<ppid> $*` to sent.log. mode file: ok | hang (sleep 3600) | slow5 (sleep 5) |
// `<word>` e.g. `deny:unattributed` (stderr carries the word, rc 1).
function box() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-seat-'));
  liveRoots.add(root);
  const home = path.join(root, 'home');
  const state = path.join(root, 'state');
  const xdg = path.join(root, 'xdg');
  const fleet = path.join(root, 'fleet');
  const mode = path.join(root, 'mode');
  const log = path.join(root, 'sent.log');
  fs.writeFileSync(mode, 'ok');
  fs.writeFileSync(fleet, `#!/usr/bin/env bash
m=$(cat "${mode}")
case "\$m" in
  hang) echo \$\$ >> "${root}/hang.pids"; exec sleep 3600 ;;
  slow5) sleep 5 ;;
  slow07) sleep 0.7 ;;
  deny:*) echo "refused: \${m#deny:}" >&2; echo "\$*" >> "${root}/attempts"; exit 1 ;;
esac
echo "\$PPID \$*" >> "${log}"
`, { mode: 0o755 });
  const env = {
    PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: xdg, AUTOPILOT_STATE_DIR: state,
    AUTOPILOT_WRITE_OUTBOX_KICK: '0', AUTOPILOT_OUTBOX_BACKOFF_MIN_MS: '20', AUTOPILOT_OUTBOX_BACKOFF_MAX_MS: '80',
    AUTOPILOT_OUTBOX_SEND_TIMEOUT_MS: '300', AUTOPILOT_OUTBOX_IDLE_EXIT_MS: '15000', AUTOPILOT_HUB_BREAKER: '0',
  };
  const setMode = (m) => fs.writeFileSync(mode, m);
  const sent = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  const seatEnv = (seat) => ({ ...env, FLEET_SEAT: seat });
  const enqueue = (e, bin, argv) => require(LIB).enqueue({ bin, argv }, { env: e });
  const flush = (e, opts) => require(LIB).flushSeat(e, opts);
  const drain = (e) => spawnSync(process.execPath, [DRAIN], { env: e, encoding: 'utf8', timeout: 20000 });
  const seatDir = (seat) => path.join(state, 'fleet-write-outbox', require(LIB).seatName(seatEnv(seat)));
  const killHang = () => { try { for (const p of fs.readFileSync(path.join(root, 'hang.pids'), 'utf8').split('\n').filter(Boolean)) { try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ } } } catch { /* none */ } };
  return { root, home, state, xdg, fleet, env, setMode, sent, seatEnv, enqueue, flush, drain, seatDir, killHang };
}

// node:test runs tests concurrently: each test owns one box and cleans only its own root in a finally.
function withRoot(fn) {
  return async () => {
    const b = box();
    try { return await fn(b); } finally { cleanupRoot(b.root); }
  };
}

// Rewrite every queued row's ts to `hours` ago: in production flushSeat runs in a hook process that started
// AFTER the rows were queued, so the rows predate that process (performance.timeOrigin); a same-process flush
// has fresh rows, which the supersede guard must keep.
function backdateOutbox(b, seat, hours) {
  const f = path.join(b.seatDir(seat), 'outbox.jsonl');
  const rows = require(LIB).readJsonl(f);
  for (const r of rows) r.ts = Date.now() - hours * 60 * 60 * 1000;
  fs.writeFileSync(f, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
}

test('1. two seats each queue one row: seat A flush sends only A, B row stays pending', withRoot((b) => {
  assert.equal(b.enqueue(b.seatEnv('seat-a'), b.fleet, ['task', 'update', 'TA', 'one']).ok, true);
  assert.equal(b.enqueue(b.seatEnv('seat-b'), b.fleet, ['task', 'update', 'TB', 'two']).ok, true);
  b.flush(b.seatEnv('seat-a'), { maxRows: 5, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.slice(l.indexOf(' '))), [' task update TA one']);
  assert.equal(require(LIB).pending(b.seatEnv('seat-b')).length, 1);
}));

test('2. seat rows are started by the flushSeat process itself; the background drainer sends none', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  b.enqueue(env, b.fleet, ['send', 'ns/c/pm', 'hello']);
  const wrapper = `const o=require(${JSON.stringify(LIB)});process.stdout.write(String(process.pid));o.flushSeat(process.env,{maxRows:5,budgetMs:5000});`;
  const r = spawnSync(process.execPath, ['-e', wrapper], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(r.stdout.trim());
  assert.ok(pid > 0, 'wrapper pid');
  assert.deepEqual(b.sent().map((l) => l.split(' ').slice(1).join(' ')), ['task update T1 one', 'send ns/c/pm hello']);
  assert.ok(b.sent().every((l) => Number(l.split(' ')[0]) === pid), `fake fleet parent pid must be the flushSeat wrapper ${pid}`);
  // drainer: only seat rows present -> nothing sent
  b.enqueue(env, b.fleet, ['task', 'update', 'T2', 'two']);
  b.drain(env);
  assert.equal(b.sent().length, 2);
  assert.equal(require(LIB).pending(env).length, 1);
}));

test('3. only seat rows left: the background drainer exits within 3 s', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [DRAIN], { env, encoding: 'utf8', timeout: 20000 });
  const wall = Date.now() - t0;
  assert.equal(r.status, 0, r.stderr);
  assert.ok(wall < 3000, `drainer wall ${wall} ms`);
  assert.deepEqual(b.sent(), []);
  assert.equal(require(LIB).pending(env).length, 1);
}));

test('4. three task updates for one task send only the last; three task comments all send in order', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'first']);
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'second']);
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'third']);
  b.enqueue(env, b.fleet, ['task', 'comment', 'T1', 'c1']);
  b.enqueue(env, b.fleet, ['task', 'comment', 'T1', 'c2']);
  b.enqueue(env, b.fleet, ['task', 'comment', 'T1', 'c3']);
  // The flush runs in a process newer than the queued rows, as the hook process is in production.
  backdateOutbox(b, 'seat-a', 1);
  // maxRows large enough for all six, but only four sends happen (two updates superseded)
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.slice(l.indexOf(' '))), [
    ' task update T1 third', ' task comment T1 c1', ' task comment T1 c2', ' task comment T1 c3',
  ]);
  assert.equal(require(LIB).pending(env).length, 0);
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 4, 'superseded rows are not resent');
}));

test('5. task_terminal and not_assignee dead-letter at once; task_unknown waits for 8 fails past 24 h', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  const deadFile = path.join(b.seatDir('seat-a'), 'dead.jsonl');
  const deadCount = () => require(LIB).readJsonl(deadFile).length;
  // One row per flush, so each mode change matches exactly the row being sent. Terminal words: the task is
  // finished or the seat is not the assignee — the row can never succeed, dead-letter at once.
  for (const word of ['task_terminal', 'not_assignee']) {
    b.enqueue(env, b.fleet, ['task', 'update', `T-${word}`, 'x']);
    b.setMode(`deny:${word}`);
    b.flush(env, { maxRows: 5, budgetMs: 5000 });
  }
  assert.equal(deadCount(), 2, `terminal refusals dead-letter at once: ${JSON.stringify(require(LIB).readJsonl(deadFile))}`);
  // task_unknown is NOT terminal: a hub cut off from the seat, or one that has not received the task yet,
  // answers it too. Refused once, then the hub recovers -> the row is sent.
  b.enqueue(env, b.fleet, ['task', 'update', 'T-unknown-recover', 'x']);
  b.setMode('deny:task_unknown');
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.equal(require(LIB).pending(env).length, 1, 'task_unknown row stays pending after the first refusal');
  b.setMode('ok');
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.ok(b.sent().some((l) => l.includes('T-unknown-recover')), 'row sent once the hub recovers');
  // Refused task_unknown every time: abandoned only at >= 8 fails AND older than 24 h.
  b.enqueue(env, b.fleet, ['task', 'update', 'T-unknown-stuck', 'x']);
  b.setMode('deny:task_unknown');
  backdateOutbox(b, 'seat-a', 25);
  for (let i = 0; i < 7; i++) b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.equal(deadCount(), 2, '7 refusals do not dead-letter the row yet');
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.equal(deadCount(), 3, 'the 8th refusal dead-letters the row');
  assert.equal(require(LIB).pending(env).length, 0, 'nothing pending: the stuck row is abandoned');
  const stuck = require(LIB).readJsonl(deadFile).find((d) => d.argv && d.argv[2] === 'T-unknown-stuck');
  assert.ok(stuck && typeof stuck.reason === 'string' && stuck.reason.includes('task_unknown'), 'dead entry carries the task_unknown reason');
  b.setMode('ok');
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  assert.deepEqual(b.sent().filter((l) => l.includes('T-unknown-stuck')), [], 'no dead row is resent on the second flush');
}));

// unattributed means THIS process has no seat identity: retrying other rows now would fail the same way,
// so flushSeat stops for the whole pass, keeps every row, counts no refusal and dead-letters nothing.
test('5b. unattributed: flushSeat sends once and stops, every row stays pending, nothing counted', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  for (const t of ['T1', 'T2', 'T3']) b.enqueue(env, b.fleet, ['task', 'update', t, 'x']);
  b.setMode('deny:unattributed');
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  const attempts = fs.existsSync(path.join(b.root, 'attempts')) ? fs.readFileSync(path.join(b.root, 'attempts'), 'utf8').split('\n').filter(Boolean) : [];
  assert.equal(attempts.length, 1, 'one send attempt, then the flush stops');
  assert.equal(require(LIB).pending(env).length, 3, 'every row stays pending');
  const dead = path.join(b.seatDir('seat-a'), 'dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '', 'nothing dead-lettered');
  const failsFile = path.join(b.seatDir('seat-a'), 'flush-fails.json');
  const failsRaw = fs.existsSync(failsFile) ? fs.readFileSync(failsFile, 'utf8') : '{}';
  assert.deepEqual(JSON.parse(failsRaw), {}, 'no refusal counted');
  b.setMode('ok');
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 3, 'all rows delivered after recovery');
}));

test('5c. progress text mentioning task_terminal with another refusal reason is not dead-lettered', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  b.setMode('deny:progress task_terminal watcher'); // reason field is "progress", the word appears only in the text
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  const dead = path.join(b.seatDir('seat-a'), 'dead.jsonl');
  assert.ok(!fs.existsSync(dead) || fs.readFileSync(dead, 'utf8') === '', 'nothing dead-lettered');
  assert.equal(require(LIB).pending(env).length, 1, 'the row stays pending');
}));

test('6. hub unresponsive: row stays pending; after recovery it is sent exactly once', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  b.setMode('hang');
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  b.killHang();
  assert.deepEqual(b.sent(), []);
  assert.equal(require(LIB).pending(env).length, 1);
  b.setMode('ok');
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.slice(l.indexOf(' '))), [' task update T1 one']);
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.equal(b.sent().length, 1, 'sent exactly once');
}));

test('7. a 5 s fake fleet: flushSeat returns within 2.6 s', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  b.setMode('slow5');
  const t0 = Date.now();
  b.flush(env, { maxRows: 5, budgetMs: 2000 });
  const wall = Date.now() - t0;
  b.killHang();
  assert.ok(wall < 2600, `flushSeat wall ${wall} ms`);
  assert.equal(require(LIB).pending(env).length, 1, 'timed-out row stays pending');
}));

test('8. after XDG_RUNTIME_DIR is removed entirely, unsent rows survive and are delivered', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  fs.rmSync(b.xdg, { recursive: true, force: true });
  assert.equal(require(LIB).pending(env).length, 1);
  b.flush(env, { maxRows: 5, budgetMs: 5000 });
  assert.deepEqual(b.sent().map((l) => l.slice(l.indexOf(' '))), [' task update T1 one']);
}));

test('9. seat names with slash, .., or empty string all land inside fleet-write-outbox', withRoot((b) => {
  for (const seat of ['ns/c/seat', '..', '']) {
    const env = b.seatEnv(seat);
    assert.equal(b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'x']).ok, true, `enqueue for seat ${JSON.stringify(seat)}`);
    const d = require(LIB).seatDir(env);
    const base = path.join(b.state, 'fleet-write-outbox');
    assert.equal(path.dirname(d), base, `seat ${JSON.stringify(seat)} dir ${d} must be directly under ${base}`);
    assert.ok(!d.includes('..'), `no .. segment in ${d}`);
  }
  // empty seat and '..' collapse to _noseat, slash sanitises to ns_c_seat
  assert.equal(require(LIB).seatName(b.seatEnv('')), '_noseat');
  assert.equal(require(LIB).seatName(b.seatEnv('..')), '_noseat');
  assert.equal(require(LIB).seatName(b.seatEnv('ns/c/seat')), 'ns_c_seat');
}));

test('10. flushSeat writing done while another process compacts 200 times: no row sent twice or lost', withRoot(async (b) => {
  const env = b.seatEnv('seat-a');
  for (let i = 0; i < 30; i++) b.enqueue(env, b.fleet, ['task', 'update', `T${i}`, `row${i}`]);
  // Compact continuously in the background while the flushes run. The loop stops when the queue is empty
  // AND no append is in flight (a spin on the append lock), so a flush's done marks can never be re-read
  // as pending after a compact; each compact that runs between two flushes is a genuine race.
  const compactLoop = `const d=require(${JSON.stringify(DRAIN)});for(let i=0;i<200;i++){d.compact(process.env);if(!require(${JSON.stringify(LIB)}).pending(process.env).length)break;}`;
  const comp = spawn(process.execPath, ['-e', compactLoop], { env, stdio: 'ignore' });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // let the compactor start first
  for (let i = 0; i < 6; i++) {
    b.flush(env, { maxRows: 10, budgetMs: 5000 });
    if (!require(LIB).pending(env).length) break;
  }
  await new Promise((res) => comp.on('exit', res));
  assert.equal(b.sent().length, 30, `expected 30 sends, got ${b.sent().length}`);
  assert.equal(new Set(b.sent()).size, 30, 'no duplicate sends');
  assert.equal(require(LIB).pending(env).length, 0, 'no row lost');
}));

// Budget exhaustion is OUR budget, not a hub verdict: a send cut short by the deadline is given back with
// breaker.release (no failure recorded, breaker stays closed) and the row waits for the next flush.
test('11. budget 2 s, each send 0.7 s: the third row waits for the next flush, breaker stays closed, nothing sent twice', withRoot((b) => {
  const env = { ...b.seatEnv('seat-a'), AUTOPILOT_HUB_BREAKER: '1' };
  for (const t of ['T1', 'T2', 'T3']) b.enqueue(env, b.fleet, ['task', 'update', t, 'x']);
  b.setMode('slow07');
  b.flush(env, { maxRows: 10, budgetMs: 2000 });
  const first = b.sent().length;
  assert.ok(first >= 1 && first <= 2, `first flush sends 1-2 rows within the budget, got ${first}`);
  assert.equal(require(LIB).pending(env).length, 3 - first, 'the row the budget cut short stays queued');
  const bdir = path.join(b.xdg, 'autopilot', 'fleet-hub-breaker');
  const states = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter((f) => f.endsWith('.json')) : [];
  assert.equal(states.length, 0, 'no breaker state written: a budget cut is not a hub failure');
  b.setMode('ok');
  b.flush(env, { maxRows: 10, budgetMs: 5000 });
  assert.equal(b.sent().length, 3, 'every row delivered in the end');
  assert.equal(new Set(b.sent()).size, 3, 'each row sent exactly once');
  assert.equal(require(LIB).pending(env).length, 0);
}));

// wroteTask says the seat JUST wrote progress/result for that task through the tool that fired the hook, so
// queued updates for it are stale — but only if they predate this process: a row enqueued after this process
// started may carry newer content than that write, and must survive.
test('12. wroteTask supersedes only rows older than this process start; a newer row survives', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'fresh']); // enqueued by THIS process, so newer than its start
  let res = b.flush(env, { maxRows: 5, budgetMs: 5000, wroteTask: 'T1' });
  assert.equal(res.superseded, 0, 'a row newer than process start is not superseded by wroteTask');
  assert.deepEqual(b.sent().map((l) => l.slice(l.indexOf(' '))), [' task update T1 fresh']);
  b.enqueue(env, b.fleet, ['task', 'update', 'T2', 'stale']);
  backdateOutbox(b, 'seat-a', 1); // older than this process start, like the rows a hook process inherits
  res = b.flush(env, { maxRows: 5, budgetMs: 5000, wroteTask: 'T2' });
  assert.equal(res.superseded, 1, 'a row older than process start is superseded by wroteTask');
  assert.equal(b.sent().length, 1, 'the stale row is not sent');
  assert.equal(require(LIB).pending(env).length, 0);
}));

// The first row's timeout is a hub verdict — it had the full remaining budget to answer — so it is reported
// to the breaker even when our own budget is below the seat-send cap. Later rows cut short stay unreported.
test('13. first row cut short by a small budget is still reported to the breaker', withRoot((b) => {
  const env = { ...b.seatEnv('seat-a'), AUTOPILOT_HUB_BREAKER: '1' };
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  b.setMode('slow5'); // 5 s send against a 1 s budget: the spawn times out
  b.flush(env, { maxRows: 5, budgetMs: 1000 });
  b.killHang();
  const bdir = path.join(b.xdg, 'autopilot', 'fleet-hub-breaker');
  const states = fs.existsSync(bdir) ? fs.readdirSync(bdir).filter((f) => f.endsWith('.json')) : [];
  assert.equal(states.length, 1, 'the first row timeout is recorded as a hub failure');
  assert.equal(require(LIB).pending(env).length, 1, 'the timed-out row stays pending');
}));

// The hook starts the detached drainer only when an identity-free row is pending: it runs unattributed, so a
// seat-only remainder is useless to it. kick() writes kick.stamp before spawning, and nothing else writes it.
test('14. native-msg-flush kicks the drainer only when an identity-free row is pending', withRoot((b) => {
  const seatEnv = b.seatEnv('seat-a'); // KICK=0: the enqueues themselves must not kick
  const hookEnv = { ...seatEnv };
  delete hookEnv.AUTOPILOT_WRITE_OUTBOX_KICK; // the hook child may kick
  const stamp = path.join(b.seatDir('seat-a'), 'kick.stamp');
  const run = () => spawnSync(process.execPath, [HOOK], { env: hookEnv, input: '{}', encoding: 'utf8', timeout: 20000 });
  for (let i = 1; i <= 4; i++) b.enqueue(seatEnv, b.fleet, ['task', 'update', `T${i}`, 'x']); // seat rows only
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(b.sent().length, 3, 'flushSeat sent 3 of the 4 seat rows in-process');
  assert.equal(require(LIB).pending(seatEnv).length, 1);
  assert.ok(!fs.existsSync(stamp), 'seat-only remainder: the drainer is not kicked');
  b.enqueue(seatEnv, b.fleet, ['events', 'emit', 'e1']); // identity-free row: the drainer has work now
  const r2 = run();
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(fs.existsSync(stamp), 'an identity-free row pending: the drainer is kicked');
}));

test('negative control: dropping the needsSeat filter makes the drainer send seat rows (red)', withRoot((b) => {
  const env = b.seatEnv('seat-a');
  const src = fs.readFileSync(DRAIN, 'utf8').split("require('./lib/").join(`require('${path.join(__dirname)}/`);
  const needle = 'const rows = outbox.pending(env).filter((r) => !outbox.needsSeat(r));';
  assert.ok(src.includes(needle));
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-seat-mut-')), 'drain-mutant.js');
  const mutRoot = path.dirname(f);
  fs.writeFileSync(f, src.replace(needle, 'const rows = outbox.pending(env);'));
  b.enqueue(env, b.fleet, ['task', 'update', 'T1', 'one']);
  spawnSync(process.execPath, [f], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(b.sent().length, 1, 'mutant drainer sent the seat row, which proves test 2 can fail');
  cleanupRoot(mutRoot);
}));

test('negative control: a shared (non-per-seat) directory makes seat A flush send seat B rows (red)', withRoot((b) => {
  const src = fs.readFileSync(LIB, 'utf8').replace(/require\('\.\//g, `require('${path.join(__dirname)}/`);
  const needle = "return path.join(stateDir(env), 'fleet-write-outbox', seatName(env));";
  assert.ok(src.includes(needle));
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wo-seat-mut-')), 'outbox-mutant.js');
  const mutRoot = path.dirname(f);
  fs.writeFileSync(f, src.replace(needle, "return path.join(stateDir(env), 'fleet-write-outbox', '_shared');"));
  const enqueueMut = (seat, argv) => require(f).enqueue({ bin: b.fleet, argv }, { env: b.seatEnv(seat) });
  enqueueMut('seat-a', ['task', 'update', 'TA', 'one']);
  enqueueMut('seat-b', ['task', 'update', 'TB', 'two']);
  require(f).flushSeat(b.seatEnv('seat-a'), { maxRows: 5, budgetMs: 5000 });
  assert.equal(b.sent().length, 2, 'mutant sent both seats rows from one flush, which proves test 1 can fail');
  cleanupRoot(mutRoot);
}));
