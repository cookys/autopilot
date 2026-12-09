'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK = path.join(__dirname, 'task-boundary-clear.js');

function setup(ctxTokens, cb, { busy = false, waiting = false, throwProbe = false, nonObject = false, address = 'cookys/h/worker--claude', stamp = false } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'tbc-'));
  const stDir = path.join(dir, 'state');
  fs.mkdirSync(stDir, { recursive: true });
  fs.mkdirSync(path.join(dir, '.autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.autopilot', 'config.json'), JSON.stringify({ context_budget: { auto_restart: true, ...cb } }));
  // lastContext is deliberately stale (tiny): the Stop path must measure the transcript instead
  fs.writeFileSync(path.join(stDir, 'sid1.json'), JSON.stringify({ lastContext: 1000 }));
  const tr = path.join(dir, 't.jsonl');
  fs.writeFileSync(tr, JSON.stringify({ type: 'assistant', message: { role: 'assistant', usage: { input_tokens: 10, cache_read_input_tokens: ctxTokens - 10, cache_creation_input_tokens: 0, output_tokens: 5 } } }) + '\n');
  const log = path.join(dir, 'argv.log');
  const bin = path.join(dir, 'fleet');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n${waiting ? "if (process.argv[2] === 'tasks') console.log(JSON.stringify([{ task_id: 'T1', waiting_on: { kind: 'person', target: 'x' } }]));\n" : ''}`, { mode: 0o755 });
  const bg = path.join(dir, 'bg.json');
  if (busy) fs.writeFileSync(bg, JSON.stringify({ ids: ['bg1'] }));
  const env = { ...process.env, HOME: dir, CLAUDE_CONFIG_DIR: dir, AUTOPILOT_CONTEXT_BUDGET_DIR: stDir, FLEET_BIN: bin, FLEET_ADDRESS: address, CLAUDE_CODE_SESSION_ID: 'sid1' };
  if (throwProbe || nonObject) {
    const pre = path.join(dir, 'pre.js');
    const common = path.join(__dirname, '..', 'scripts/lib/handoff-profiles/common.js');
    fs.writeFileSync(pre, `const c=require(${JSON.stringify(common)});c.inFlightSource=()=>{${throwProbe ? "throw new Error('probe')" : "return 'x'"}};`);
    env.NODE_OPTIONS = `--require ${pre}`;
  }
  if (stamp) fs.writeFileSync(path.join(stDir, 'autorestart-worker--claude.stamp'), String(Date.now()));
  if (busy) env.HANDOFF_BG_COMMANDS_FILE = bg;
  const go = (payload) => spawnSync('node', [HOOK], { input: JSON.stringify({ session_id: 'sid1', transcript_path: tr, ...payload }), encoding: 'utf8', env });
  const done = (result = 'done') => go({ tool_name: 'mcp__fleet__task_result', tool_input: { result } });
  const stop = () => go({ hook_event_name: 'Stop' });
  const argv = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a[0] === 'seat') : []);
  const state = () => JSON.parse(fs.readFileSync(path.join(stDir, 'sid1.json'), 'utf8'));
  return { dir, go, done, stop, argv, state, bg };
}

test('done only marks; the clear waits for the Stop (turn end) and uses the live transcript size', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    assert.deepEqual(t.argv(), [], 'PostToolUse must not clear');
    assert.ok(t.state().boundaryPending);
    t.stop();
    assert.equal(t.argv().length, 1);
    assert.equal(t.argv()[0][1], 'clear');
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('negative control: in-flight work (background command) blocks the clear; it fires at the Stop after it ends', () => {
  const t = setup(130_000, {}, { busy: true });
  try {
    t.done();
    t.stop();
    assert.deepEqual(t.argv(), [], 'busy: no clear');
    assert.ok(t.state().boundaryPending, 'the mark stays for the next Stop');
    fs.writeFileSync(t.bg, JSON.stringify({ ids: [] }));
    t.stop();
    assert.equal(t.argv().length, 1);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('below 120k at the Stop: no clear (negative control); only done marks; threshold tunable; whitelist gates it', () => {
  const lo = setup(100_000, {});
  const inp = setup(130_000, {});
  const hiMin = setup(130_000, { boundary_clear_min: 200_000 });
  const off = setup(130_000, { auto_restart_include: ['other--claude'] });
  try {
    lo.done(); lo.stop(); assert.deepEqual(lo.argv(), []);
    inp.done('in_progress'); inp.done('failed'); inp.stop(); assert.deepEqual(inp.argv(), []);
    hiMin.done(); hiMin.stop(); assert.deepEqual(hiMin.argv(), []);
    off.done(); off.stop(); assert.deepEqual(off.argv(), []);
  } finally { for (const x of [lo, inp, hiMin, off]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('(a) after done only a typed waiting_on is pending: the Stop still clears', () => {
  const t = setup(130_000, {}, { waiting: true });
  try {
    t.done(); t.stop();
    assert.equal(t.argv().length, 1);
    assert.equal(t.state().boundaryPending, undefined);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('(c) probe throws or returns a non-object: fail-closed, no clear, mark kept', () => {
  for (const o of [{ throwProbe: true }, { nonObject: true }]) {
    const t = setup(130_000, {}, o);
    try {
      t.done(); t.stop();
      assert.deepEqual(t.argv(), []);
      assert.ok(t.state().boundaryPending);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('(d) skip-cooldown keeps the mark; skip-below-min drops it', () => {
  const cd = setup(130_000, {}, { stamp: true });
  const lo = setup(100_000, {});
  try {
    cd.done(); cd.stop();
    assert.deepEqual(cd.argv(), []);
    assert.ok(cd.state().boundaryPending, 'cooldown keeps the mark');
    lo.done(); lo.stop();
    assert.equal(lo.state().boundaryPending, undefined);
  } finally { for (const x of [cd, lo]) fs.rmSync(x.dir, { recursive: true, force: true }); }
});

test('(d2) failed courier call keeps the mark', () => {
  const t = setup(130_000, {});
  try {
    fs.writeFileSync(path.join(t.dir, 'fleet'), '#!/usr/bin/env node\nprocess.exit(1);\n', { mode: 0o755 });
    t.done(); t.stop();
    assert.ok(t.state().boundaryPending);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});

test('(e) exclude matches a full fleet address or an @suffix on either side', () => {
  for (const [ex, addr] of [['cookys/h/worker--claude', 'cookys/h/worker--claude'], ['worker--claude@abc', 'cookys/h/worker--claude@gen2'], ['worker--claude', 'cookys/h/worker--claude@gen2']]) {
    const t = setup(130_000, { auto_restart_exclude: [ex] }, { address: addr });
    try {
      t.done(); t.stop();
      assert.deepEqual(t.argv(), [], `${ex} vs ${addr}`);
    } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
  }
});

test('(f) a payload with no event name never clears', () => {
  const t = setup(130_000, {});
  try {
    t.done();
    t.go({});
    assert.deepEqual(t.argv(), []);
    assert.ok(t.state().boundaryPending);
  } finally { fs.rmSync(t.dir, { recursive: true, force: true }); }
});
