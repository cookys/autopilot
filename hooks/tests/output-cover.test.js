#!/usr/bin/env node
'use strict';
// hooks/tests/output-cover.test.js — when the output masking does not finish, the output is replaced, not shown as it came
// (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q; hooks/secret-output-redact.js, hooks/post-tool-chain-lib.js, hooks/fleet-hook-run.sh).
//
// The registered entry runs with stub members that hang, throw or kill the chain. Temp HOME; the output is a fake word.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const MASK = 'secret-output-redact';
const CAP = 'pm-output-cap';
const RAW = 'raw-word-7';
const COVER = '輸出遮罩沒有完成，這次的輸出不顯示。命令已經跑過；要看結果，請縮小輸出再查一次。';
const BODY = {
  spin: 'for (;;) {}',
  throw: "throw new Error('stub crash');",
  sigkill: "process.kill(process.pid, 'SIGKILL'); for (;;) {}",
  rewrite: `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { stdout: 'cut ${RAW}', stderr: '' } } }));`,
  none: '',
};

function run({ mask, cap = 'none', root = ROOT, extra = {}, tool = 'Bash' }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'output-cover-'));
  try {
    const dir = path.join(base, 'members');
    for (const d of [dir, path.join(base, 'tmp'), path.join(base, 'state')]) fs.mkdirSync(d);
    for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(dir, f));
    fs.writeFileSync(path.join(dir, `${MASK}.js`), `${BODY[mask]}\n`);
    fs.writeFileSync(path.join(dir, `${CAP}.js`), `${BODY[cap]}\n`);
    const env = { ...process.env, HOME: base, XDG_STATE_HOME: path.join(base, 'state'), XDG_CONFIG_HOME: path.join(base, 'config'), TMPDIR: path.join(base, 'tmp'), CLAUDE_PLUGIN_ROOT: root };
    for (const k of Object.keys(env)) if (/^(AUTOPILOT_|FLEET_|NODE_OPTIONS)/.test(k)) delete env[k];
    const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: tool, session_id: 's', tool_input: { command: 'echo hi' },
      tool_response: { stdout: RAW, stderr: RAW, interrupted: false, isImage: false } });
    const r = spawnSync('sh', [path.join(root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', '--parallel', MASK, CAP],
      { input, env: { ...env, AUTOPILOT_PTC_DIR: dir, AUTOPILOT_HOOK_PM_OUTPUT_CAP: '1', FLEET_HOOK_OFF: '1', ...extra }, encoding: 'utf8', timeout: 60000 });
    let rows = [];
    try { rows = fs.readFileSync(path.join(base, 'state', 'autopilot', 'gate-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none */ }
    return { r, rows, out: r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput?.updatedToolOutput : undefined };
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}
function covered({ r, out }, what) {
  assert.strictEqual(r.status, 0, `${what}: ${r.signal} ${r.stderr}`);
  assert.deepStrictEqual(out, { stdout: COVER, stderr: '', interrupted: false, isImage: false }, what);
  assert.ok(!r.stdout.includes(RAW), what);
}
const LIMIT = { AUTOPILOT_PTC_TIMEOUT_MS: '1500' };

function memberUnfinished(root) {
  for (const mask of ['spin', 'throw']) for (const chain of ['1', '0']) for (const cap of ['none', 'rewrite']) {
    const what = `${mask} chain=${chain} cap=${cap}`;
    const got = run({ mask, cap, root, extra: { ...LIMIT, AUTOPILOT_HOOK_CHAIN: chain } });
    covered(got, what);
    const row = got.rows.find((x) => x.result === 'guard_incomplete');
    assert.deepStrictEqual([row?.gate, row?.why], [MASK, mask === 'spin' ? 'timeout' : 'crash'], what);
  }
}
test('the masking times out or crashes: the output is replaced, also when another member rewrote it', () => memberUnfinished(ROOT));

function chainDies(root) {
  covered(run({ mask: 'sigkill', root }), 'killed while masking');
  covered(run({ mask: 'rewrite', cap: 'sigkill', root }), 'masked, then killed before the result was out');
  covered(run({ mask: 'sigkill', root, extra: { AUTOPILOT_GATE_EVENTS: 'off' } }), 'events off');
  covered(run({ mask: 'sigkill', root, extra: { AUTOPILOT_SH_EARLY_EXIT: '0' } }), 'early exit off');
}
test('the chain dies before the masked output is out: replaced by the shell', () => chainDies(ROOT));

test('nothing is replaced when there was nothing to mask, when masking is off, or for another tool', () => {
  const idle = run({ mask: 'none' });
  assert.deepStrictEqual([idle.r.status, idle.r.stdout], [0, '']);
  assert.strictEqual(run({ mask: 'none', cap: 'sigkill' }).out, undefined, 'the masking had finished');
  assert.strictEqual(run({ mask: 'sigkill', tool: 'Edit' }).out, undefined, 'another tool');
  for (const mask of ['spin', 'sigkill']) {
    assert.strictEqual(run({ mask, extra: { ...LIMIT, AUTOPILOT_BASH_GUARD_SECRET_MODE: 'off' } }).out, undefined, `off, ${mask}`);
  }
});

test('the hook itself: an exception while masking replaces the output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-cover-pre-'));
  try {
    const preload = path.join(dir, 'p.js');
    fs.writeFileSync(preload, `require(${JSON.stringify(path.join(ROOT, 'hooks/_shared/secret-patterns.js'))}).redactOutput = () => { throw new RangeError('stack'); };\n`);
    const go = (input) => spawnSync(process.execPath, ['--require', preload, path.join(ROOT, 'hooks', `${MASK}.js`)],
      { input, env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_BASH_GUARD_SECRET_MODE: '' }, encoding: 'utf8' });
    const r = go(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_response: { stdout: RAW, stderr: RAW, extra: 1 } }));
    assert.deepStrictEqual(JSON.parse(r.stdout).hookSpecificOutput.updatedToolOutput, { stdout: COVER, stderr: '', extra: 1 });
    const bad = go('{not json');
    assert.deepStrictEqual([bad.status, bad.stdout], [0, '']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.ok(fs.readFileSync(path.join(ROOT, 'hooks/fleet-hook-run.sh'), 'utf8').includes(`"stdout":"${COVER}"`), 'the shell has the same text');
});

test('the secret-print guard has five seconds', () => {
  assert.strictEqual(require(path.join(ROOT, 'hooks/post-tool-chain-lib.js')).PRE_SPEC['depth0-delegate-gate'].timeoutMs, 5000);
});

test('negative controls: broken copies are red on the same checks', () => {
  const cases = [
    ['hooks/post-tool-chain-lib.js', "|| stem === INCOMPLETE_COVERS;", ';', memberUnfinished],
    ['hooks/post-tool-chain-lib.js', '  if (cover) merged', '  if (false) merged', memberUnfinished],
    ['hooks/fleet-hook-run.sh', 'chain_covers() {\n', 'chain_covers() {\n  return 1\n', chainDies],
  ];
  for (const [file, from, to, check] of cases) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-cover-tree-'));
    try {
      for (const d of ['hooks', 'scripts/lib']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !/\.test\.|\/tests(\/|$)/.test(f) });
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      assert.ok(text.includes(from), from);
      fs.writeFileSync(path.join(root, file), text.replace(from, () => to));
      assert.throws(() => check(root), assert.AssertionError, from);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});
