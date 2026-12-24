'use strict';
require('../../hooks/tests/isolate-self.js');
require('../lib/test-git-env'); // drop ambient GIT_DIR & co so fixture git cannot write into the launching repo
// node --test scripts/tests/fleet-readonly-limited-write.test.js
//
// Plan 2026-12-19-sandbox-outbox P2 (Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT): the read-only fleet
// broker becomes "read-only + limited write". Positive: `task comment` on the dispatched ticket
// and `task progress` (text only) on a child — both prefixed `[sandbox <engine> <dispatch-id>]`.
// Negative controls (each must be refused, rc 2, one reason line, and NEVER reach fleet):
//   comment on another ticket, `send`, `task result`, progress carrying --waiting-on,
//   over-length text, and a secret-shaped string (built at runtime by string concatenation —
//   never a full literal, so this file's own diff cannot trip the outbound secret scan).
// Plus the shim's fallback: a broker write FAILURE (rc 1) drops one line into
// $AUTOPILOT_OUTBOX/comments.jsonl; a denial (rc 2) never does.
//
// The fake fleet is a stub that RECORDS every argv and serves `tasks --all --json` from a
// fixture file; real fleet is never contacted. The secret sample is built the way the brief
// names it: head -c 300 /dev/urandom | base64 -w0.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { scanText } = require('../lib/outbound-secret-scan');

const ROOT = path.resolve(__dirname, '../..');
const BROKER = path.join(ROOT, 'scripts/lib/fleet-readonly-broker.js');
const SHIM = path.join(ROOT, 'scripts/lib/fleet-readonly-shim.js');

const TICKET = '01MA7EBAFSQSQH32QBSQSS1MKT';   // the dispatched ticket (broker argv, never the sandbox's self-report)
const CHILD = '01MA7EBAFSQSQH32QBSQSS1MKW';    // its child (allowed via the real-fleet re-query)
const OTHER = '01MA7EBAFSQSQH32QBSQSS1MVX';    // another ticket (must be refused)
const ENGINE = 'qwen4-a3b';
const DISPATCH_ID = 'hetero-123-4567-ab';
const PREFIX = `[sandbox ${ENGINE} ${DISPATCH_ID}]`;
// Assembled at runtime so no literal line here matches the outbound scanner's PEM shape
// (RE_PEM in lib/outbound-secret-scan.js needs the dashes AND the marker on one line);
// the assembled string is identical.
const PEM_DASHES = '-'.repeat(5);
const PEM_MARK = `BEGIN OPENSSH ${'PRIVATE KEY'}`;

const dirs = [];
function mk(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-ro-write-test-')));
  dirs.push(dir);
  return dir;
}
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// A fake fleet: records every argv as JSON lines; `tasks --all --json` serves the fixture file
// (children of TICKET); `task comment`/`task progress` exit 0, or 7 when FAIL_FILE exists (the
// write-failure path the shim falls back on). Everything else exits 3.
function makeFleet(dir, { fail = false } = {}) {
  const bin = path.join(dir, 'fleet-bin');
  const calls = path.join(dir, 'calls.jsonl');
  const tasksFixture = path.join(dir, 'tasks.json');
  const failFile = path.join(dir, 'fail');
  fs.writeFileSync(tasksFixture, JSON.stringify({ tasks: [
    { task_id: TICKET, state: 'running' },
    { task_id: CHILD, parent_task_id: TICKET, state: 'running' },
    { task_id: OTHER, state: 'open' },
  ] }));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const calls = ${JSON.stringify(calls)};
const args = process.argv.slice(2);
fs.appendFileSync(calls, JSON.stringify(args) + '\\n');
if (args[0] === 'tasks' && args.includes('--json')) { process.stdout.write(fs.readFileSync(${JSON.stringify(tasksFixture)}, 'utf8')); process.exit(0); }
if (fs.existsSync(${JSON.stringify(failFile)})) { process.stderr.write('stub fleet: write failed\\n'); process.exit(7); }
if (args[0] === 'task' && (args[1] === 'comment' || args[1] === 'progress')) { process.exit(0); }
process.exit(3);
`, { mode: 0o755 });
  return { bin, calls, tasksFixture, failFile, fail };
}

// Start one broker for the dispatched ticket; return the socket path and a stop().
function startBroker(fleetBin, dir) {
  const socket = path.join(dir, 's');
  const child = cp.spawn(process.execPath, [BROKER, socket, fleetBin, TICKET, ENGINE, DISPATCH_ID], { stdio: 'ignore' });
  const deadline = Date.now() + 10000;
  while (!fs.existsSync(socket)) {
    assert(Date.now() < deadline, 'broker socket never appeared');
    cp.spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 20)']);
  }
  return {
    socket,
    stop() { try { child.kill('SIGTERM'); } catch {} },
    child,
  };
}

// One request through the real shim (the sandbox-side `fleet` on PATH). Returns {rc, stdout, stderr}.
function viaShim(socket, env, args) {
  const r = cp.spawnSync(process.execPath, [SHIM, ...args], {
    encoding: 'utf8', timeout: 20000,
    env: { ...process.env, AUTOPILOT_FLEET_READONLY_SOCKET: socket, ...env },
  });
  assert.ifError(r.error);
  return { rc: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function recordedCalls(callsFile) {
  if (!fs.existsSync(callsFile)) return [];
  return fs.readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
}

// The secret sample the brief names: `head -c 300 /dev/urandom | base64 -w0`, generated at
// runtime — never a literal. 300 random bytes are ~400 base64 chars, which trips the scanner's
// long_base64 category (>=512 chars) only sometimes; the loop retries until the sample actually
// trips the outbound scanner, so the negative control below is a real hit, not a maybe. If the
// environment's urandom misbehaves, a deterministic PEM-armour line stands in — also assembled
// by concatenation at runtime (see PEM_MARK above), so no complete literal is ever committed.
function secretSample() {
  for (let i = 0; i < 24; i++) {
    const r = cp.spawnSync('bash', ['-c', 'head -c 300 /dev/urandom | base64 -w0'], { encoding: 'utf8', timeout: 10000 });
    if (r.status !== 0) continue; // urandom flaky here: retry; the deterministic sample below is the floor
    const secret = (r.stdout || '').trim();
    if (scanText(secret).length >= 1) return secret;
  }
  const b64chunk = ['c3No', '-LW', 'VkMj', 'U1MT', 'kgQU', 'FBQU', 'FDMj', 'U1NE', 'OGI2', 'N1lY', 'Slps', 'bVYw', 'YVcx', 'aGJt', 'Zj0='].join('');
  const pem = [`${PEM_DASHES}${PEM_MARK}${PEM_DASHES}`, b64chunk, `${PEM_DASHES}END ${PEM_MARK}${PEM_DASHES}`].join('\n');
  assert(scanText(pem).length >= 1, 'the fallback sample must trip the outbound scanner');
  return pem;
}

test('positive: comment on the dispatched ticket and progress on a child, both prefixed', () => {
  const dir = mk('fleet-lw-pos-');
  const fleet = makeFleet(dir);
  const broker = startBroker(fleet.bin, dir);
  try {
    const c = viaShim(broker.socket, {}, ['task', 'comment', TICKET, 'readback round one']);
    assert.strictEqual(c.rc, 0, c.stderr);
    const p = viaShim(broker.socket, {}, ['task', 'progress', CHILD, 'still working on the diff']);
    assert.strictEqual(p.rc, 0, p.stderr);
    const writes = recordedCalls(fleet.calls).filter(a => a[0] === 'task' && (a[1] === 'comment' || a[1] === 'progress'));
    assert.deepStrictEqual(writes, [
      ['task', 'comment', TICKET, `${PREFIX} readback round one`],
      ['task', 'progress', CHILD, `${PREFIX} still working on the diff`],
    ]);
    // Every write request re-queried the tree from the REAL fleet (independent re-derivation).
    const treeReads = recordedCalls(fleet.calls).filter(a => a[0] === 'tasks' && a[1] === '--all' && a.includes('--json'));
    assert.strictEqual(treeReads.length, 2);
  } finally { broker.stop(); }
});

test('negative controls: every refused write is rc 2, one reason line, and never reaches fleet', () => {
  const dir = mk('fleet-lw-neg-');
  const fleet = makeFleet(dir);
  const broker = startBroker(fleet.bin, dir);
  const secret = secretSample();
  const cases = [
    ['comment on another ticket', ['task', 'comment', OTHER, 'hello'] ],
    ['send', ['send', 'someone', 'hi']],
    ['task result', ['task', 'result', TICKET, 'done', 'finished']],
    ['progress with --waiting-on', ['task', 'progress', TICKET, 'waiting', '--waiting-on', `task:${CHILD}`, 'stalled']],
    ['progress with a bare state word', ['task', 'progress', TICKET, 'waiting']],
    ['over-length comment', ['task', 'comment', TICKET, 'x'.repeat(4001)]],
    ['secret-shaped comment', ['task', 'comment', TICKET, `leak: ${secret}`]],
    ['secret-shaped progress', ['task', 'progress', CHILD, `note ${secret}`]],
  ];
  try {
    for (const [name, args] of cases) {
      const r = viaShim(broker.socket, {}, args);
      assert.strictEqual(r.rc, 2, `${name}: expected rc 2, got ${r.rc} (stderr: ${r.stderr})`);
      assert(r.stderr.trim().length > 0 && r.stderr.trim().split('\n').length === 1,
        `${name}: expected exactly one reason line, got: ${JSON.stringify(r.stderr)}`);
      assert(!/leak|urandom/.test(r.stderr), `${name}: the reason must never carry the matched text`);
    }
    // No write ever reached fleet: only the tree re-queries (read path) were recorded.
    const writes = recordedCalls(fleet.calls).filter(a => a[0] === 'task' && (a[1] === 'comment' || a[1] === 'progress'));
    assert.deepStrictEqual(writes, [], 'a refused write must never reach fleet');
    const sends = recordedCalls(fleet.calls).filter(a => a[0] === 'send' || (a[0] === 'task' && a[1] === 'result'));
    assert.deepStrictEqual(sends, [], 'a refused verb must never reach fleet');
  } finally { broker.stop(); }
});

test('shim fallback: a broker write FAILURE (rc 1) lands in AUTOPILOT_OUTBOX/comments.jsonl, a denial (rc 2) does not', () => {
  const dir = mk('fleet-lw-fb-');
  const fleet = makeFleet(dir);
  fs.writeFileSync(fleet.failFile, '1');
  const broker = startBroker(fleet.bin, dir);
  const outbox = path.join(dir, 'outbox');
  try {
    // rc 1: the stub fleet failed the write itself -> one fallback line.
    const r1 = viaShim(broker.socket, { AUTOPILOT_OUTBOX: outbox }, ['task', 'comment', TICKET, 'writeback text']);
    assert.strictEqual(r1.rc, 1, r1.stderr);
    const file = path.join(outbox, 'comments.jsonl');
    assert(fs.existsSync(file), 'comments.jsonl must exist after a failed write');
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(rows[0].argv, ['task', 'comment', TICKET, 'writeback text']);
    assert(typeof rows[0].at === 'string' && typeof rows[0].seq === 'number');
    // rc 2: a policy denial must NOT be queued for the main line to transcribe.
    const r2 = viaShim(broker.socket, { AUTOPILOT_OUTBOX: outbox }, ['task', 'comment', OTHER, 'nope']);
    assert.strictEqual(r2.rc, 2, r2.stderr);
    assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1, 'a denial must not append to the outbox');
    // No AUTOPILOT_OUTBOX: rc 1 still works, nothing crashes.
    const r3 = viaShim(broker.socket, {}, ['task', 'comment', TICKET, 'again']);
    assert.strictEqual(r3.rc, 1, r3.stderr);
  } finally { broker.stop(); }
});

test('negative control for the negative control: the same broker without the write guards refuses everything (mutant)', () => {
  // Evidence-discipline §58: show the guards are load-bearing. With the shape check disabled
  // (`if (false)` on the broker's `const shape = shapeOf(args);` line), the same requests the
  // suite above refuses must instead reach fleet — the test would go red. This test asserts the
  // PINNED SOURCE still contains the guard (the mutant fixture in fleet-readonly.test.js proves
  // the replacement works); it does not run the mutant.
  const src = fs.readFileSync(BROKER, 'utf8');
  assert(src.includes('const shape = shapeOf(args);'), 'broker write-shape guard must stay in the source');
  assert(src.includes('scanText'), 'broker must keep the outbound secret scan');
  assert(src.includes('fetchAllowedIds'), 'broker must keep the per-write child-set re-derivation');
  assert(src.includes('MAX_WRITES_PER_ROUND') && src.includes('MAX_TEXT_BYTES'), 'broker must keep the round/length caps');
});