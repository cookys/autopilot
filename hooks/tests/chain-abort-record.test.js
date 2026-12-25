#!/usr/bin/env node
'use strict';
// hooks/tests/chain-abort-record.test.js — a hook chain that ends without finishing leaves one row
// (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
//
// The registered entry (hooks/fleet-hook-run.sh post-tool-chain --pre|--parallel ...) runs with stub members. Out of
// memory, SIGKILL, SIGTERM and a crash each write exactly one `chain_abort` row; a normal end, a deny, an exit 2, a
// member that fails and a member that times out write none. The verdict (exit code, stdout) is compared with the same
// chain run by node alone. Negative control: a wrapper copy that skips the record is red on the same check.
//
// Temp HOME / state / TMPDIR only; the stubs carry no real command.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(ROOT, 'hooks', 'fleet-hook-run.sh');
const PRE = ['--pre', 'lease-progress-emit', 'claude-home-read-guard', 'session-poll-warn'];
const POST = ['--parallel', 'audit-log', 'secret-output-redact'];
const COMMAND = 'echo command-text-must-not-be-recorded; while true; do sleep 1; done';

// The stub's behaviour comes from the file <stem>.mode, so the hook environment stays the production one.
const STUB = `'use strict';
const fs = require('fs');
let mode = ''; try { mode = fs.readFileSync(__filename + '.mode', 'utf8'); } catch {}
const act = () => {
  if (mode === 'oom') { const keep = []; for (;;) keep.push(new Array(1e5).fill(Math.random())); }
  if (mode === 'sigkill') { process.kill(process.pid, 'SIGKILL'); for (;;) {} }
  if (mode === 'wait') { fs.writeFileSync(__filename + '.started', ''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000); }
  if (mode === 'deny') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'stub' } }));
  if (mode === 'exit2') { process.stderr.write('stub block'); process.exitCode = 2; }
  if (mode === 'exit137') process.exitCode = 137;
  if (mode === 'throw') throw new Error('stub crash');
  if (mode === 'spin') { const end = Date.now() + 5000; while (Date.now() < end) {} }
  return process.exitCode || 0;
};
if (module.parent) module.exports = { runHook: act };
if (!/audit-log/.test(__filename)) act();
`;

function box(modes = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chain-abort-'));
  const dir = path.join(base, 'members');
  for (const d of [dir, path.join(base, 'tmp'), path.join(base, 'state')]) fs.mkdirSync(d);
  for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(dir, f));
  for (const stem of [...PRE, ...POST].filter((a) => !a.startsWith('--'))) {
    fs.writeFileSync(path.join(dir, `${stem}.js`), STUB);
    if (modes[stem]) fs.writeFileSync(path.join(dir, `${stem}.js.mode`), modes[stem]);
  }
  return { base, dir };
}

function env(b, extra = {}) {
  const e = { ...process.env, HOME: b.base, XDG_STATE_HOME: path.join(b.base, 'state'), TMPDIR: path.join(b.base, 'tmp'),
    CLAUDE_PLUGIN_ROOT: ROOT, AUTOPILOT_PTC_DIR: b.dir, FLEET_SEAT: 'stub-seat', FLEET_HOOK_OFF: '1' };
  for (const k of Object.keys(e)) if (/^(AUTOPILOT_(?!PTC_DIR)|FLEET_(?!SEAT|HOOK_OFF)|NODE_OPTIONS)/.test(k)) delete e[k];
  return { ...e, ...extra };
}

const payload = (event) => JSON.stringify({ hook_event_name: event, tool_name: 'Bash', session_id: 's', tool_input: { command: COMMAND }, tool_response: { stdout: '', stderr: '' } });
const eventOf = (args) => (args[0] === '--pre' ? 'PreToolUse' : 'PostToolUse');

function run(b, args = PRE, extra = {}, wrapper = WRAPPER) {
  return spawnSync('sh', [wrapper, 'post-tool-chain', ...args], { input: payload(eventOf(args)), env: env(b, extra), encoding: 'utf8', timeout: 60000 });
}
function runNode(b, args = PRE, extra = {}) {
  return spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'post-tool-chain.js'), ...args], { input: payload(eventOf(args)), env: env(b, extra), encoding: 'utf8', timeout: 60000 });
}
function rows(b) {
  let text = '';
  try { text = fs.readFileSync(path.join(b.base, 'state', 'autopilot', 'gate-events.jsonl'), 'utf8'); } catch { /* none */ }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.result === 'chain_abort');
}
function withBox(modes, fn) {
  const b = box(modes);
  const drop = () => fs.rmSync(b.base, { recursive: true, force: true });
  let r;
  try { r = fn(b); } catch (e) { drop(); throw e; }
  if (r && r.then) return r.finally(drop);
  drop();
  return r;
}
const LOW = { NODE_OPTIONS: '--max-old-space-size=64' };

function checkRow(b, want) {
  const got = rows(b);
  assert.strictEqual(got.length, 1, `exactly one chain_abort row, got ${JSON.stringify(got)}`);
  const [row] = got;
  // guard and path_class are there only when the call was blocked because of that guard.
  assert.deepStrictEqual(Object.keys(row).sort(), ['at', 'code', 'digest', 'gate', 'ms', 'result', 'seat', 'signal', 'stage', 'tool', ...(want.guard ? ['guard', 'path_class'] : [])].sort());
  assert.deepStrictEqual({ gate: row.gate, seat: row.seat, tool: row.tool, stage: row.stage, code: row.code, signal: row.signal, ...(want.guard ? { guard: row.guard } : {}) },
    { gate: 'post-tool-chain', seat: 'stub-seat', tool: 'Bash', ...want });
  assert.ok(Number.isFinite(Date.parse(row.at)) && row.ms >= 0);
  assert.ok(!JSON.stringify(row).includes('command-text'), 'no command text');
  // The digest is that of an empty input, so it does not identify the command either.
  assert.strictEqual(row.digest, 'da39a3ee5e6b');
}

// The read guard need not finish: its own chain died on it, the call passes and the row names the member, not a guard.
test('out of memory: one row, and it names the member', () => withBox({ 'claude-home-read-guard': 'oom' }, (b) => {
  const r = run(b, PRE, LOW);
  assert.deepStrictEqual([r.status, r.signal], [null, 'SIGABRT'], r.stderr.slice(0, 300));
  assert.ok(!r.stdout.includes('deny'), 'not blocked: the read guard need not finish');
  checkRow(b, { stage: 'claude-home-read-guard', code: null, signal: 'SIGABRT' });
  assert.deepStrictEqual(fs.readdirSync(path.join(b.base, 'tmp')), [], 'no temp file left');
}));

// The guards that must finish keep their own handling when the read guard's loosened (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
test('out of memory in a guard that must finish: blocked, and the row names the member', () => {
  for (const stem of ['cn-cli-outbound-guard', 'depth0-delegate-gate']) withBox({}, (b) => {
    for (const s of ['cn-cli-outbound-guard', 'depth0-delegate-gate']) fs.writeFileSync(path.join(b.dir, `${s}.js`), STUB);
    fs.writeFileSync(path.join(b.dir, `${stem}.js.mode`), 'oom');
    const r = run(b, [...PRE, 'cn-cli-outbound-guard', 'depth0-delegate-gate'], LOW);
    assert.deepStrictEqual([r.status, r.signal], [0, null], r.stderr.slice(0, 300));
    assert.match(r.stdout, /"permissionDecision":"deny"/);
    checkRow(b, { stage: stem, code: null, signal: 'SIGABRT', guard: stem });
  });
});

// The guard that covers the tool's output (guard-progress.js's INCOMPLETE_COVERS) keeps its own handling in the
// --parallel chain: when it dies, the output is replaced — the tool's output is not shown as it came — and the row
// names the member, so the resend memory reads it (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
test('out of memory in the guard that covers the output: covered, and the row names the member', () => withBox({ 'secret-output-redact': 'oom' }, (b) => {
  const r = run(b, POST, LOW);
  assert.deepStrictEqual([r.status, r.signal], [0, null], r.stderr.slice(0, 300));
  assert.match(r.stdout, /"updatedToolOutput"/, 'the output is covered');
  assert.ok(r.stdout.includes('輸出遮罩沒有完成'), 'the cover text, not the tool output');
  checkRow(b, { stage: 'secret-output-redact', code: null, signal: 'SIGABRT', guard: 'secret-output-redact' });
}));

// The read guard dies while a guard that must finish has not been judged: the call is still blocked, and the row
// names the guard that was still judging.
test('the read guard dies first, a guard that must finish has not answered: still blocked', () => withBox({ 'claude-home-read-guard': 'oom' }, (b) => {
  for (const stem of ['cn-cli-outbound-guard', 'depth0-delegate-gate']) {
    fs.writeFileSync(path.join(b.dir, `${stem}.js`), STUB);
    fs.writeFileSync(path.join(b.dir, `${stem}.js.mode`), 'wait');
  }
  const r = run(b, [...PRE, 'cn-cli-outbound-guard', 'depth0-delegate-gate'], { ...LOW, AUTOPILOT_PTC_TIMEOUT_MS: '400' });
  assert.deepStrictEqual([r.status, r.signal], [0, null], r.stderr.slice(0, 300));
  assert.match(r.stdout, /"permissionDecision":"deny"/);
  checkRow(b, { stage: 'claude-home-read-guard', code: null, signal: 'SIGABRT', guard: 'cn-cli-outbound-guard' });
}));

test('killed by SIGKILL: one row, in both chains and with the early exit off', () => {
  withBox({ 'lease-progress-emit': 'sigkill' }, (b) => {
    const r = run(b);
    assert.deepStrictEqual([r.status, r.signal], [null, 'SIGKILL'], 'the caller sees the signal, as with node alone');
    checkRow(b, { stage: 'lease-progress-emit', code: null, signal: 'SIGKILL' });
  });
  withBox({ 'secret-output-redact': 'sigkill' }, (b) => {
    run(b, POST);
    checkRow(b, { stage: 'secret-output-redact', code: null, signal: 'SIGKILL', guard: 'secret-output-redact' });
  });
  withBox({ 'lease-progress-emit': 'sigkill' }, (b) => {
    // The rollback switch hands the input straight to node, so the tool name is not known.
    run(b, PRE, { AUTOPILOT_SH_EARLY_EXIT: '0' });
    checkRow(b, { tool: '', stage: 'lease-progress-emit', code: null, signal: 'SIGKILL' });
    assert.deepStrictEqual(fs.readdirSync(path.join(b.base, 'tmp')), [], 'no temp file left');
  });
});

test('SIGTERM to the entry while a member is stuck: node goes too, one row', () => withBox({ 'claude-home-read-guard': 'wait' }, async (b) => {
  const child = spawn('sh', [WRAPPER, 'post-tool-chain', ...PRE], { env: env(b), stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(payload('PreToolUse'));
  const ended = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  const started = path.join(b.dir, 'claude-home-read-guard.js.started');
  for (let i = 0; i < 200 && !fs.existsSync(started); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(started), 'the stuck member started');
  const t0 = Date.now();
  child.kill('SIGTERM');
  const end = await ended;
  assert.strictEqual(end.signal, 'SIGTERM', 'the entry ends by the signal it got');
  assert.ok(Date.now() - t0 < 4000, 'without waiting for the member');
  checkRow(b, { stage: 'claude-home-read-guard', code: null, signal: 'SIGTERM' });
}));

test('the chain cannot start: one row with the exit code', () => withBox({}, (b) => {
  const root = path.join(b.base, 'plugin');
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'hooks', '_shared'), path.join(root, 'hooks', '_shared'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hooks', 'post-tool-chain.js'), 'throw new Error("broken install");\n');
  assert.match(run(b, PRE, { CLAUDE_PLUGIN_ROOT: root }).stdout, /"permissionDecision":"deny"/);
  checkRow(b, { stage: 'start', code: 1, signal: null, guard: 'chain' });
}));

test('normal ends write no row and the verdict is the one of node alone', () => {
  const cases = [
    ['nothing to say', {}, {}],
    ['deny', { 'claude-home-read-guard': 'deny' }, {}],
    ['exit 2', { 'claude-home-read-guard': 'exit2' }, {}],
    ['node itself returns 137', { 'claude-home-read-guard': 'exit137' }, {}],
    ['a member throws', { 'lease-progress-emit': 'throw' }, {}],
    ['a member times out', { 'lease-progress-emit': 'spin' }, { AUTOPILOT_PTC_TIMEOUT_MS: '400' }],
    ['members as own processes', { 'claude-home-read-guard': 'deny' }, { AUTOPILOT_HOOK_CHAIN: '0' }],
  ];
  for (const [name, modes, extra] of cases) {
    for (const args of name === 'deny' || name === 'exit 2' ? [PRE] : [PRE, POST]) {
      withBox(modes, (b) => {
        const r = run(b, args, extra);
        assert.deepStrictEqual(rows(b), [], `${name}: no row`);
        const n = runNode(b, args, extra);
        if (name === 'a member throws' && args[0] === '--pre') {
          // A finished --pre chain with merged code 1 travels as the agreed code (node alone exits with it) and
          // the wrapper restores 1: the caller sees the old code (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
          assert.deepStrictEqual([r.status, r.signal, r.stdout], [1, n.signal, n.stdout], `${name}: same verdict`);
        } else {
          assert.deepStrictEqual([r.status, r.signal, r.stdout], [n.status, n.signal, n.stdout], `${name}: same verdict`);
        }
        if (name === 'deny') assert.match(r.stdout, /"permissionDecision":"deny"/);
        if (name === 'exit 2') assert.deepStrictEqual([r.status, r.stderr], [2, 'stub block']);
      });
    }
  }
});

// A wrapper copy whose progress file turns into a directory right after it was made: opening it fails.
const OPENED = `  [ -n "$chain_log" ] || return 1\n`;
function unopenable(b, edit = (s) => s) {
  const text = fs.readFileSync(WRAPPER, 'utf8');
  assert.strictEqual(text.split(OPENED).length, 2, 'the edit must match the script');
  const copy = path.join(b.base, 'wrapper.sh');
  fs.writeFileSync(copy, edit(text.replace(OPENED, () => `${OPENED}  rm -f "$1"; mkdir "$1"\n`)));
  return copy;
}

test('the progress file cannot be opened: the chain still runs and a deny still denies', () => {
  for (const [args, extra] of [[PRE, {}], [PRE, { AUTOPILOT_SH_EARLY_EXIT: '0' }]]) {
    withBox({ 'claude-home-read-guard': 'deny' }, (b) => {
      const r = run(b, args, extra, unopenable(b));
      assert.match(r.stdout, /"permissionDecision":"deny"/);
      assert.strictEqual(r.status, 0);
    });
  }
  withBox({ 'claude-home-read-guard': 'exit2' }, (b) => assert.strictEqual(run(b, PRE, {}, unopenable(b)).status, 2));
  // Negative control: with a plain exec the shell ends there and nothing is judged.
  withBox({ 'claude-home-read-guard': 'deny' }, (b) => {
    const r = run(b, PRE, {}, unopenable(b, (s) => s.replace('  command exec 5>>', '  exec 5>>')));
    assert.strictEqual(r.stdout, '');
  });
});

test('without timeout(1) nothing is recorded and the verdict stays', () => {
  const bin = (b) => {
    const dir = path.join(b.base, 'bin');
    fs.mkdirSync(dir);
    for (const name of ['awk', 'cat', 'cut', 'date', 'dirname', 'id', 'mkdir', 'mktemp', 'rm', 'sed', 'sh', 'tail', 'tee']) {
      const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(found, path.join(dir, name));
    }
    fs.symlinkSync(process.execPath, path.join(dir, 'node'));
    return dir;
  };
  withBox({ 'claude-home-read-guard': 'deny' }, (b) => {
    assert.match(run(b, PRE, { PATH: bin(b) }).stdout, /"permissionDecision":"deny"/);
  });
  withBox({ 'lease-progress-emit': 'sigkill' }, (b) => {
    assert.strictEqual(run(b, PRE, { PATH: bin(b) }).signal, 'SIGKILL');
    assert.deepStrictEqual(rows(b), []);
    assert.deepStrictEqual(fs.readdirSync(path.join(b.base, 'tmp')), [], 'no temp file left');
  });
});

test('AUTOPILOT_GATE_EVENTS=off writes nothing', () => withBox({ 'lease-progress-emit': 'sigkill' }, (b) => {
  run(b, PRE, { AUTOPILOT_GATE_EVENTS: 'off' });
  assert.deepStrictEqual(rows(b), []);
}));

test('negative control: a wrapper that does not record is caught', () => withBox({ 'claude-home-read-guard': 'oom' }, (b) => {
  const text = fs.readFileSync(WRAPPER, 'utf8');
  const broken = text.replace('chain_records || return 0\n  [ -n "$chain_at" ]', 'return 0\n  [ -n "$chain_at" ]');
  assert.notStrictEqual(broken, text, 'the edit must match the script');
  const copy = path.join(b.base, 'wrapper.sh');
  fs.writeFileSync(copy, broken);
  run(b, PRE, LOW, copy);
  assert.throws(() => checkRow(b, {}), /exactly one chain_abort row/);
}));
