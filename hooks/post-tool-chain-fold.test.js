#!/usr/bin/env node
'use strict';
// post-tool-chain-fold.test.js — context-budget and lease-progress-emit as members of the PostToolUse chain
// (Fleet 01M9V94HT5PSXH5PH9X1P428SF). Every run uses the real hooks.json commands through sh, in a temp HOME with
// a fake fleet. "old" is AUTOPILOT_HOOK_FOLD=0 (each hook in its own node process), "new" is the default.
// Run: node --test hooks/post-tool-chain-fold.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const HOOKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
const lib = require('./post-tool-chain-lib.js');
const { mkTestTmp } = require('../scripts/lib/test-tmp');

const all = HOOKS.PostToolUse.flatMap((g) => g.hooks.map((h) => ({ matcher: g.matcher, command: h.command })));
const pick = (re) => { const found = all.filter((h) => re.test(h.command)); assert.equal(found.length, 1, String(re)); return found[0]; };
const CHAIN = pick(/post-tool-chain --parallel/);
const BUDGET = pick(/hooks\/context-budget\.js$/);
const LEASE = pick(/hooks\/lease-progress-emit\.js$/);

const SID = 'fold-sess-1';
const TASK = '01M8YECCBY1D3TY3K26JRCZN6H';
const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function sandbox({ tokens = 10, fleet = '' } = {}) {
  const dir = mkTestTmp('ptc-fold-');
  dirs.push(dir);
  for (const d of ['home', 'state', 'tmp', 'live', 'cb', 'fleet-state', 'repo', path.join(SID, 'subagents')]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.chmodSync(path.join(dir, 'live'), 0o700);
  const log = path.join(dir, 'events.jsonl');
  const stub = path.join(dir, 'fleet');
  fs.writeFileSync(stub, `#!/bin/sh\nif [ "$1" = event ]; then ${fleet}\ncat >> "${log}"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  const usage = { type: 'assistant', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'assistant', model: 'claude-x', usage: { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 } } };
  const transcript = path.join(dir, `${SID}.jsonl`);
  fs.writeFileSync(transcript, `${JSON.stringify(usage)}\n`);
  fs.writeFileSync(path.join(dir, SID, 'subagents', 'agent-a1.jsonl'), `${JSON.stringify({ type: 'user', message: { content: `Fleet-Task: ${TASK}\nwork` } })}\n`);
  const g = (...a) => spawnSync('git', ['-C', path.join(dir, 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  g('init', '-q');
  g('commit', '-q', '--allow-empty', '-m', 'x');
  return { dir, log, stub, transcript, repo: path.join(dir, 'repo') };
}

function envFor(box, extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(AUTOPILOT_|FLEET_|CLAUDE_|XDG_)/.test(k)) env[k] = v;
  return {
    ...env,
    HOME: path.join(box.dir, 'home'), XDG_STATE_HOME: path.join(box.dir, 'state'), XDG_RUNTIME_DIR: path.join(box.dir, 'tmp'),
    TMPDIR: path.join(box.dir, 'tmp'), CLAUDE_PLUGIN_ROOT: ROOT, CLAUDE_CONFIG_DIR: path.join(box.dir, 'home'),
    AUTOPILOT_LIVE_DIR: path.join(box.dir, 'live'), AUTOPILOT_CONTEXT_BUDGET_DIR: path.join(box.dir, 'cb'),
    AUTOPILOT_CONTEXT_BUDGET_T1: '1000', AUTOPILOT_CONTEXT_BUDGET_T2: '2000', AUTOPILOT_ADVISORY_BRIDGE_CONTEXT_BUDGET: 'inject',
    AUTOPILOT_FLEET_STATE_DIR: path.join(box.dir, 'fleet-state'), AUTOPILOT_SEAT_DISPATCH: 'on', AUTOPILOT_WRITE_OUTBOX: '0',
    FLEET_BIN: box.stub, AUTOPILOT_FLEET_BIN: box.stub, FLEET_ADDRESS: 'ns/courier/seat', FLEET_HOOK_BIN: path.join(box.dir, 'none'),
    FLEET_HOOKQ_BIN: path.join(box.dir, 'none'),
    ...extra,
  };
}

function payloadFor(box, { tool = 'Bash', command = 'ls', stdout = '', sub = false } = {}) {
  return JSON.stringify({
    hook_event_name: 'PostToolUse', tool_name: tool, tool_input: tool === 'Bash' ? { command } : { file_path: '/x' },
    tool_response: { stdout, stderr: '' }, session_id: SID, transcript_path: box.transcript, cwd: box.repo,
    ...(sub ? { agent_id: 'a1' } : {}),
  });
}

// Every registration that matches the tool, in hooks.json order, as the host runs it.
function post(box, call, extra = {}) {
  const tool = call.tool || 'Bash';
  const runs = [CHAIN, BUDGET, LEASE].filter((h) => new RegExp(`^(?:${h.matcher || '.*'})$`).test(tool));
  return runs.map((h) => {
    const r = spawnSync('sh', ['-c', h.command], { input: payloadFor(box, call), encoding: 'utf8', env: envFor(box, extra), cwd: box.repo, timeout: 60000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  });
}

const norm = (box, s) => s.split(box.dir).join('<box>')
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>').replace(/\b1[6-9]\d{11}\b/g, '<ms>').replace(/"ageMs":\d+/g, '"ageMs":0')
  .replace(/\b[0-9a-f]{16}\b/g, '<sha>');
const objects = (runs) => runs.flatMap((r) => r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)));
const contextText = (runs) => objects(runs).map((o) => o.hookSpecificOutput && o.hookSpecificOutput.additionalContext).filter(Boolean).join('\n');
const readIf = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
function walk(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name))])).sort();
}
function effects(box) {
  const files = {};
  for (const top of ['cb', 'fleet-state', 'live']) {
    for (const f of walk(path.join(box.dir, top))) files[`${top}/${f}`] = norm(box, readIf(path.join(box.dir, top, f)));
  }
  return { files, events: norm(box, readIf(box.log)) };
}
const stats = (box) => walk(box.dir).filter((f) => f.endsWith('guard-stats.jsonl'))
  .flatMap((f) => readIf(path.join(box.dir, f)).split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  .filter((r) => r.kind === 'proc');

const SCENARIOS = {
  'idle: plain ls, far below every threshold': { tokens: 10, calls: [{ command: 'ls' }, { command: 'ls' }] },
  'idle: a non-Bash tool': { tokens: 10, calls: [{ tool: 'Read' }] },
  'budget T1 then quiet': { tokens: 1500, calls: [{ command: 'ls' }, { command: 'ls' }] },
  'budget T2': { tokens: 2500, calls: [{ command: 'ls' }, { tool: 'Read' }] },
  'main session test command': { tokens: 10, calls: [{ command: 'npm test' }] },
  'subagent commit, test and plain call (budget exits early)': {
    tokens: 2500,
    calls: [{ command: 'git commit -m x', sub: true }, { command: 'node --test a.test.js', sub: true }, { command: 'ls', sub: true }],
  },
};

for (const [name, { tokens, calls }] of Object.entries(SCENARIOS)) {
  test(`same output, exit codes and state: ${name}`, () => {
    const old = sandbox({ tokens });
    const neu = sandbox({ tokens });
    for (const call of calls) {
      const a = post(old, call, { AUTOPILOT_HOOK_FOLD: '0' });
      const b = post(neu, call);
      assert.deepEqual(a.map((r) => r.status).filter(Boolean), [], `old exit codes: ${JSON.stringify(a)}`);
      assert.deepEqual(b.map((r) => r.status).filter(Boolean), [], `new exit codes: ${JSON.stringify(b)}`);
      assert.equal(norm(neu, contextText(b)), norm(old, contextText(a)), 'model-facing text');
      assert.equal(norm(neu, b.map((r) => r.stderr).join('')), norm(old, a.map((r) => r.stderr).join('')), 'stderr');
    }
    assert.deepEqual(effects(neu), effects(old));
    assert.deepEqual(walk(path.join(neu.dir, 'cb')).filter((f) => f.includes('.lock')), [], 'the exit listener / release ran');
  });
}

test('the scenarios really do something: paste, progress event, state', () => {
  const box = sandbox({ tokens: 2500 });
  assert.match(contextText(post(box, { command: 'ls' })), /handoff/i);
  post(box, { command: 'npm test', sub: true });
  assert.match(readIf(box.log), /progress:test npm test rc=0/, 'lease runs after context-budget called process.exit');
  assert.ok(effects(box).files[`cb/${SID}.json`]);
});

test('a due heartbeat stamp is refreshed on both sides', () => {
  const seatDispatch = require('../scripts/lib/seat-dispatch.js');
  for (const extra of [{ AUTOPILOT_HOOK_FOLD: '0' }, {}]) {
    const box = sandbox();
    const state = path.join(box.dir, 'fleet-state');
    const before = Date.now() - 10 * 60 * 1000;
    seatDispatch.writeHeartbeat(state, 'a1', before);
    post(box, { command: 'ls', sub: true }, extra);
    assert.ok(seatDispatch.readHeartbeat(state, 'a1') > before, JSON.stringify(extra));
  }
});

test('one side only: who starts node, and who runs inside the chain', () => {
  const rows = (extra) => {
    const box = sandbox();
    post(box, { command: 'ls' }, extra);
    return stats(box).map((r) => [r.hook, r.members.filter((m) => lib.FOLDED_MEMBERS.includes(m))]).sort();
  };
  assert.deepEqual(rows({}), [['post-tool-chain', ['context-budget', 'lease-progress-emit']]]);
  const separate = [['context-budget', ['context-budget']], ['lease-progress-emit', ['lease-progress-emit']], ['post-tool-chain', []]];
  assert.deepEqual(rows({ AUTOPILOT_HOOK_FOLD: '0' }), separate);
});

test('AUTOPILOT_HOOK_CHAIN=0: the two run through their own registrations only', () => {
  const box = sandbox({ tokens: 2500 });
  const runs = post(box, { command: 'npm test', sub: true }, { AUTOPILOT_HOOK_CHAIN: '0' });
  assert.equal(readIf(box.log).split('\n').filter((l) => l.includes('progress:test')).length, 1, 'sent once');
  assert.deepEqual(runs.map((r) => r.status), [0, 0, 0]);
});

test('AUTOPILOT_HOOK_FOLD=0 runs the very commands that were registered before', () => {
  const tail = (h, stem) => assert.equal(h.command,
    '[ "${AUTOPILOT_HOOK_FOLD:-1}" = 0 ] || [ "${AUTOPILOT_HOOK_CHAIN:-}" = 0 ] || exit 0; exec '
    + `node --require=\${CLAUDE_PLUGIN_ROOT}/hooks/_shared/proc-preload.js \${CLAUDE_PLUGIN_ROOT}/hooks/${stem}.js`);
  tail(BUDGET, 'context-budget');
  tail(LEASE, 'lease-progress-emit');
  assert.equal(LEASE.matcher, 'Bash');
  for (const stem of lib.FOLDED_MEMBERS) assert.ok(CHAIN.command.includes(` ${stem}`), stem);
  assert.deepEqual(lib.PARALLEL_MEMBERS.slice(-2), lib.FOLDED_MEMBERS, 'the two run last');
});

test('secret redaction and the budget paste both arrive whole, in one object', () => {
  const box = sandbox({ tokens: 2500 });
  const token = ['gh', 'p_', 'A1b2'.repeat(9)].join('');
  const [chain] = post(box, { command: 'cat notes', stdout: `token ${token}` });
  const out = objects([chain]);
  assert.equal(out.length, 1, chain.stdout);
  assert.ok(!JSON.stringify(out[0].hookSpecificOutput.updatedToolOutput).includes(token), 'masked');
  const alone = sandbox({ tokens: 2500 });
  const [, budget] = post(alone, { command: 'cat notes' }, { AUTOPILOT_HOOK_FOLD: '0' });
  assert.equal(norm(box, out[0].hookSpecificOutput.additionalContext), norm(alone, contextText([budget])));
});

test('two context texts merge in member order, the redacted output stays', () => {
  const r = (stem, hookSpecificOutput) => ({ stem, code: 0, out: Buffer.from(`${JSON.stringify({ hookSpecificOutput })}\n`), err: Buffer.alloc(0) });
  const merged = JSON.parse(lib.mergeResults([
    r('failure-escalation', { hookEventName: 'PostToolUse', additionalContext: 'first' }),
    r('secret-output-redact', { hookEventName: 'PostToolUse', updatedToolOutput: { stdout: 'masked' } }),
    r('context-budget', { hookEventName: 'PostToolUse', additionalContext: 'second' }),
  ]).out.toString());
  assert.equal(merged.hookSpecificOutput.additionalContext, 'first\nsecond');
  assert.deepEqual(merged.hookSpecificOutput.updatedToolOutput, { stdout: 'masked' });
});

test('a send that takes a second is waited for, not cut', () => {
  const box = sandbox({ fleet: 'sleep 1' });
  post(box, { command: 'npm test', sub: true });
  assert.match(readIf(box.log), /progress:test/);
});

test('a send that hangs costs the other members nothing', () => {
  const box = sandbox({ tokens: 2500, fleet: 'exec sleep 30' });
  const token = ['gh', 'p_', 'A1b2'.repeat(9)].join('');
  const started = Date.now();
  const [chain] = post(box, { command: 'npm test', sub: true, stdout: token });
  const [main] = post(box, { command: 'ls', stdout: token });
  assert.equal(chain.status, 0);
  assert.ok(Date.now() - started < 30000, 'the member cap / send timeout ends it');
  for (const r of [chain, main]) {
    assert.ok(!JSON.stringify(objects([r])).includes(token), 'masked');
    assert.doesNotMatch(r.stderr, /(?<!lease-progress-emit) timed out/);
  }
  assert.match(contextText([main]), /handoff/i);
});

test('the detached outbox drainer outlives the chain and delivers', () => {
  const box = sandbox();
  post(box, { command: 'npm test', sub: true }, { AUTOPILOT_WRITE_OUTBOX: '1' });
  const until = Date.now() + 20000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < until && !readIf(box.log).includes('progress:test')) Atomics.wait(wait, 0, 0, 100);
  assert.match(readIf(box.log), /progress:test/);
});

test('a native fleet-hook never takes the chain while it carries the two members', () => {
  const box = sandbox();
  const bin = path.join(box.dir, 'native');
  fs.writeFileSync(bin, '#!/bin/sh\ncat >/dev/null\nprintf \'fleet-hook-ok v1 %s allow\\n\' "$2" >&2\nexit 0\n', { mode: 0o755 });
  post(box, { command: 'ls' }, { AUTOPILOT_GATE_EVENTS: 'off', FLEET_HOOK_BIN: bin });
  assert.ok(effects(box).files[`cb/${SID}.json`], 'context-budget ran');
});
