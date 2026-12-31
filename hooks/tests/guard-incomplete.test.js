#!/usr/bin/env node
'use strict';
// hooks/tests/guard-incomplete.test.js — a guard that must finish and does not, blocks the call
// (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q; hooks/_shared/guard-progress.js).
//
// The registered entry (hooks/fleet-hook-run.sh post-tool-chain --pre ...) runs with stub members that hang, throw, run
// out of memory or are killed. Negative controls run the same checks on broken copies of the tree.
// Temp HOME / state / TMPDIR only; the stubs carry no real command.
require('../../scripts/lib/test-tmp').isolateTmp('gi-');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DENIES = ['cn-cli-outbound-guard', 'depth0-delegate-gate']; // must finish: an unfinished call is blocked
const GUARD = 'claude-home-read-guard'; // no longer in the set: an unfinished call is allowed with a timeout record
const GUARDS = [...DENIES, GUARD];
const PRE = ['--pre', 'lease-progress-emit', ...GUARDS, 'session-poll-warn'];
const LATER = 'while true; do sleep 1; done && echo hi'; // session-poll-warn is loaded only for a command with sleep and while/until
const REASON = '檢查逾時，請把命令拆短或寫明確路徑再跑';

// Behaviour comes from <stem>.js.mode; the guard's reports go through the real module.
const STUB = `'use strict';
const fs = require('fs');
let mode = ''; try { mode = fs.readFileSync(__filename + '.mode', 'utf8'); } catch {}
fs.appendFileSync(process.env.HOME + '/order', require('path').basename(__filename, '.js') + '\\n');
let progress = { report() {} }; try { progress = require(process.env.CLAUDE_PLUGIN_ROOT + '/hooks/_shared/guard-progress.js'); } catch {}
for (const step of mode.split('+')) {
  if (step === 'settled') progress.report({ settled: true });
  if (step === 'class') progress.report({ path_class: 'ancestor' });
  if (step === 'oom') { const keep = []; for (;;) keep.push(new Array(1e5).fill(Math.random())); }
  if (step === 'sigkill') { process.kill(process.pid, 'SIGKILL'); for (;;) {} }
  if (step === 'fifo') fs.readFileSync(process.env.HOME + '/fifo');
  if (step === 'deny') process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'stub said no' } }));
  if (step === 'exit2') { process.stderr.write('stub block'); process.exit(2); }
  if (step === 'throw') throw new Error('stub crash');
  if (step === 'spin') for (;;) {}
}
`;

function withBox(modes, fn, root = ROOT) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-incomplete-'));
  let r;
  try {
    const dir = path.join(base, 'members');
    for (const d of [dir, path.join(base, 'tmp'), path.join(base, 'state')]) fs.mkdirSync(d);
    for (const f of ['gates-registry.tsv', 'gates-nongate.txt']) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(dir, f));
    for (const stem of PRE.slice(1)) {
      fs.writeFileSync(path.join(dir, `${stem}.js`), STUB);
      if (modes[stem]) fs.writeFileSync(path.join(dir, `${stem}.js.mode`), modes[stem]);
    }
    spawnSync('mkfifo', [path.join(base, 'fifo')]);
    r = fn({ base, dir, root });
  } catch (e) { fs.rmSync(base, { recursive: true, force: true }); throw e; }
  if (r && r.finally) return r.finally(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.rmSync(base, { recursive: true, force: true });
  return r;
}

function env(b, extra = {}) {
  const e = { ...process.env, HOME: b.base, XDG_STATE_HOME: path.join(b.base, 'state'), TMPDIR: path.join(b.base, 'tmp'),
    CLAUDE_PLUGIN_ROOT: b.root, AUTOPILOT_PTC_DIR: b.dir, FLEET_SEAT: 'stub-seat', FLEET_HOOK_OFF: '1' };
  for (const k of Object.keys(e)) if (/^(AUTOPILOT_(?!PTC_DIR)|FLEET_(?!SEAT|HOOK_OFF)|NODE_OPTIONS)/.test(k)) delete e[k];
  return { ...e, ...extra };
}

function run(b, extra = {}, { tool = 'Bash', event = 'PreToolUse', wrapper } = {}) {
  const input = JSON.stringify({ hook_event_name: event, tool_name: tool, session_id: 's', tool_input: { command: LATER } });
  return spawnSync('sh', [wrapper || path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', ...PRE], { input, env: env(b, extra), encoding: 'utf8', timeout: 60000 });
}
// The async twin: restoreAt runs 300 ms into the run, while the synchronous run above would already be stuck.
function runAsync(b, extra = {}, { tool = 'Bash', event = 'PreToolUse', wrapper, restoreAt } = {}) {
  const input = JSON.stringify({ hook_event_name: event, tool_name: tool, session_id: 's', tool_input: { command: LATER } });
  const child = spawn('sh', [wrapper || path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', ...PRE], { env: env(b, extra) });
  const timer = restoreAt ? setTimeout(restoreAt, 300) : undefined;
  let out = '', err = '';
  child.stdout.on('data', (d) => out += d);
  child.stderr.on('data', (d) => err += d);
  return new Promise((resolve) => {
    child.on('close', (status, signal) => { if (timer) clearTimeout(timer); resolve({ status, signal, stdout: out, stderr: err }); });
    child.stdin.end(input);
  });
}
function rows(b) {
  try { return fs.readFileSync(path.join(b.base, 'state', 'autopilot', 'gate-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
const decision = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : {});
function blocked(r, what) {
  assert.strictEqual(r.status, 0, `${what}: ${r.signal} ${r.stderr.slice(0, 300)}`);
  assert.deepStrictEqual([decision(r).permissionDecision, decision(r).permissionDecisionReason], ['deny', REASON], what);
}
const passes = (r, what) => { assert.ok(r.status !== 2, what); assert.strictEqual(decision(r).permissionDecision, undefined, what); };
const SHORT = { AUTOPILOT_PTC_TIMEOUT_MS: '500' };

// A wrapper copy with the chain limit cut to one second.
function shortLimit(b, edit = (s) => s) {
  const text = fs.readFileSync(path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'utf8');
  assert.strictEqual(text.split('chain_limit_s=90\n').length, 2, 'the limit is 90 s');
  const wrapper = path.join(b.base, 'wrapper.sh');
  fs.writeFileSync(wrapper, edit(text.replace('chain_limit_s=90\n', 'chain_limit_s=1\n')));
  return wrapper;
}

function timedOutOrCrashed(root) {
  for (const guard of DENIES) for (const [mode, why] of [['spin', 'timeout'], ['throw', 'crash']]) for (const chain of ['1', '0']) {
    withBox({ [guard]: mode }, (b) => {
      const what = `${guard} ${mode} chain=${chain}`;
      blocked(run(b, { ...SHORT, ...(mode === 'throw' ? { AUTOPILOT_PTC_TIMEOUT_MS: '5000' } : {}), AUTOPILOT_HOOK_CHAIN: chain }), what);
      const row = rows(b).find((x) => x.result === 'guard_incomplete');
      assert.deepStrictEqual([row?.gate, row?.why, row?.path_class], [guard, why, 'not_parsed'], what);
    }, root);
  }
}
test('a guard that must finish and does not blocks, in the chain and as its own process', () => timedOutOrCrashed(ROOT));

// PM 01MAMMZCG48GFQ4N274SKRSXD9: the read guard is not in the set — an unfinished read guard lets the call
// through and leaves one timeout record (the ordinary non-must-finish row), not a guard_incomplete row.
function readGuardUnfinished(root) {
  for (const [mode, why] of [['spin', 'timeout'], ['throw', 'crash']]) for (const chain of ['1', '0']) {
    withBox({ [GUARD]: mode }, (b) => {
      const what = `${GUARD} ${mode} chain=${chain}`;
      passes(run(b, { ...SHORT, ...(mode === 'throw' ? { AUTOPILOT_PTC_TIMEOUT_MS: '5000' } : {}), AUTOPILOT_HOOK_CHAIN: chain }), what);
      const row = rows(b).find((x) => x.gate === GUARD);
      if (mode === 'spin') assert.deepStrictEqual([row?.result, row?.why], ['allow', 'timeout'], what);
      else assert.strictEqual(row?.result, 'warn', what);
      assert.strictEqual(rows(b).find((x) => x.result === 'guard_incomplete'), undefined, what);
    }, root);
  }
}
test('the read guard that times out or crashes: the call passes, one timeout record, no incomplete row', () => readGuardUnfinished(ROOT));

test('the class the guard had seen is in the row for a guard that must finish, and nowhere for the read guard', () => {
  for (const chain of ['1', '0']) withBox({ 'cn-cli-outbound-guard': 'class+spin' }, (b) => {
    blocked(run(b, { ...SHORT, AUTOPILOT_PTC_TIMEOUT_MS: '1500', AUTOPILOT_HOOK_CHAIN: chain }), `${chain} cn`);
    assert.strictEqual(rows(b).find((x) => x.result === 'guard_incomplete').path_class, 'ancestor', chain);
  });
  for (const chain of ['1', '0']) withBox({ [GUARD]: 'class+spin' }, (b) => {
    passes(run(b, { ...SHORT, AUTOPILOT_PTC_TIMEOUT_MS: '1500', AUTOPILOT_HOOK_CHAIN: chain }), `${chain} read`);
    assert.ok(!JSON.stringify(rows(b)).includes('ancestor'), `${chain} no class is recorded for the read guard`);
  });
});

function chainDies(root) {
  for (const [mode, extra, signal] of [['oom', { NODE_OPTIONS: '--max-old-space-size=64' }, 'SIGABRT'], ['sigkill', {}, 'SIGKILL']]) {
    // A guard that must finish is still judging when the chain dies: the shell blocks and names the guard.
    withBox({ 'depth0-delegate-gate': mode }, (b) => {
      blocked(run(b, extra), `depth0 ${mode}`);
      const row = rows(b).find((x) => x.result === 'chain_abort');
      assert.deepStrictEqual([row.stage, row.guard, row.path_class, row.signal], ['depth0-delegate-gate', 'depth0-delegate-gate', 'not_parsed', signal]);
      assert.deepStrictEqual(fs.readdirSync(path.join(b.base, 'tmp')), [], 'no temp file left');
    }, root);
    // The read guard is judging when the chain dies: the call passes; the row names the member, not a guard.
    withBox({ [GUARD]: mode }, (b) => {
      passes(run(b, extra), `${GUARD} ${mode}`);
      const row = rows(b).find((x) => x.result === 'chain_abort');
      assert.deepStrictEqual([row.stage, row.guard, row.path_class, row.signal], [GUARD, undefined, undefined, signal]);
      assert.deepStrictEqual(fs.readdirSync(path.join(b.base, 'tmp')), [], 'no temp file left');
    }, root);
  }
}
test('the chain dies while a guard is judging: blocked only when a guard that must finish was judging', () => chainDies(ROOT));

test('blocked without the events, without a progress file, and with the early exit off', () => {
  const dies = { 'depth0-delegate-gate': 'sigkill' };
  withBox(dies, (b) => { blocked(run(b, { AUTOPILOT_GATE_EVENTS: 'off' }), 'events off'); assert.deepStrictEqual(rows(b), []); });
  withBox(dies, (b) => blocked(run(b, { AUTOPILOT_SH_EARLY_EXIT: '0' }), 'early exit off'));
  withBox(dies, (b) => blocked(run(b, { TMPDIR: path.join(b.base, 'missing') }), 'no temp dir'));
});

function chainCut(root) {
  // A read of a FIFO nobody writes to cannot be interrupted by the member's own limit.
  withBox({ 'depth0-delegate-gate': 'fifo' }, (b) => {
    blocked(run(b, {}, { wrapper: shortLimit(b) }), 'a guard that must finish is stuck');
    const row = rows(b).find((x) => x.result === 'chain_abort');
    assert.deepStrictEqual([row.code, row.guard], [124, 'depth0-delegate-gate']);
  }, root);
  withBox({ [GUARD]: 'fifo' }, (b) => {
    passes(run(b, {}, { wrapper: shortLimit(b) }), 'the read guard is stuck: the call passes');
    const row = rows(b).find((x) => x.result === 'chain_abort');
    assert.deepStrictEqual([row.code, row.guard], [124, undefined], 'the row names the member, not a guard');
  }, root);
  withBox({ 'cn-cli-outbound-guard': 'exit2', 'session-poll-warn': 'fifo' }, (b) => blocked(run(b, {}, { wrapper: shortLimit(b) }), 'denied, then a later member is stuck'), root);
}
test('the whole chain is cut: blocked when a guard that must finish is stuck or said no', () => chainCut(ROOT));

test('all guards passed: a later member that is stuck, killed, timed out or crashed blocks nothing', () => {
  for (const mode of ['fifo', 'sigkill']) withBox({ 'session-poll-warn': mode }, (b) => {
    passes(run(b, {}, { wrapper: shortLimit(b) }), mode);
    assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort').guard, undefined);
  });
  for (const chain of ['1', '0']) withBox({ 'session-poll-warn': 'spin' }, (b) => {
    const r = run(b, { ...SHORT, AUTOPILOT_HOOK_CHAIN: chain });
    passes(r, 'timeout');
    assert.match(r.stderr, /session-poll-warn timed out after 500ms/);
    // session-poll-warn is an observer (gates-nongate.txt), so it writes no member row of its own;
    // the timeout is visible in the chain's stderr line above, and the call still passes.
    assert.deepStrictEqual(rows(b).filter((x) => x.gate === 'session-poll-warn'), []);
  });
  withBox({ 'session-poll-warn': 'throw' }, (b) => passes(run(b), 'crash'));
});

test('depth0: once the part that must finish is judged, the rest may time out or crash', () => {
  for (const mode of ['settled+spin', 'settled+throw']) for (const chain of ['1', '0']) withBox({ 'depth0-delegate-gate': mode }, (b) => {
    passes(run(b, { AUTOPILOT_PTC_TIMEOUT_MS: '1500', AUTOPILOT_HOOK_CHAIN: chain }), `${mode} ${chain}`);
  });
});

test('the guards that must finish run first; normal verdicts and texts stay', () => {
  withBox({}, (b) => {
    const r = run(b);
    assert.deepStrictEqual([r.status, r.stdout], [0, '']);
    assert.deepStrictEqual(fs.readFileSync(path.join(b.base, 'order'), 'utf8').trim().split('\n'),
      ['cn-cli-outbound-guard', 'depth0-delegate-gate', 'lease-progress-emit', GUARD, 'session-poll-warn']);
    assert.deepStrictEqual(rows(b).filter((x) => /incomplete|abort/.test(x.result) || x.why), []);
  });
  withBox({ 'claude-home-read-guard': 'deny' }, (b) => assert.strictEqual(decision(run(b)).permissionDecisionReason, 'stub said no'));
  withBox({ 'cn-cli-outbound-guard': 'exit2' }, (b) => { const r = run(b); assert.deepStrictEqual([r.status, r.stderr], [2, 'stub block']); });
});

// A plugin copy: hooks and scripts/lib without tests, with one edit.
function brokenTree(file, from, to, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-incomplete-tree-'));
  try {
    for (const d of ['hooks', 'scripts/lib']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !/\.test\.|\/tests(\/|$)/.test(f) });
    const f = path.join(root, file);
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(text.includes(from), `anchor in ${file}`);
    fs.writeFileSync(f, text.replace(from, () => to));
    fn(root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// A plugin copy that counts every start of the chain entry (HOME/chain-runs), before the require that a missing
// hooks/_shared/guard-progress.js breaks. The copy is a version mid-swap: new and old files mixed for a moment.
function startupTree(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-incomplete-tree-'));
  let r;
  try {
    for (const d of ['hooks', 'scripts/lib']) fs.cpSync(path.join(ROOT, d), path.join(root, d), { recursive: true, filter: (f) => !/\.test\.|\/tests(\/|$)/.test(f) });
    const entry = path.join(root, 'hooks', 'post-tool-chain.js');
    const text = fs.readFileSync(entry, 'utf8');
    const afterShebang = text.indexOf('\n') + 1;
    fs.writeFileSync(entry, text.slice(0, afterShebang) + "require('fs').appendFileSync(process.env.HOME + '/chain-runs', 'x\\n');\n" + text.slice(afterShebang));
    r = fn(root);
  } catch (e) { fs.rmSync(root, { recursive: true, force: true }); throw e; }
  if (r && r.finally) return r.finally(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.rmSync(root, { recursive: true, force: true });
  return r;
}
const chainRuns = (b) => {
  try { return fs.readFileSync(path.join(b.base, 'chain-runs'), 'utf8').split('\n').filter(Boolean).length; } catch { return 0; }
};
const GUARD_PROGRESS = path.join(ROOT, 'hooks', '_shared', 'guard-progress.js');

test('a chain that dies at startup is restarted once: passes when the module is back, with a start row', async () => {
  await startupTree((root) => withBox({}, async (b) => {
    fs.rmSync(path.join(root, 'hooks', '_shared', 'guard-progress.js'));
    const r = await runAsync(b, {}, { restoreAt: () => fs.copyFileSync(GUARD_PROGRESS, path.join(root, 'hooks', '_shared', 'guard-progress.js')) });
    passes(r, 'a harmless command passes after the restart');
    assert.strictEqual(chainRuns(b), 2, 'the whole chain started exactly twice');
    const aborts = rows(b).filter((x) => x.result === 'chain_abort');
    assert.strictEqual(aborts.length, 1, 'one row for the restart');
    assert.deepStrictEqual([aborts[0].stage, aborts[0].code, aborts[0].guard], ['start', 1, undefined], 'the row says start, no guard is blamed');
  }, root));
});

test('a chain that cannot start is retried once and stays blocked', () => {
  startupTree((root) => withBox({}, (b) => {
    fs.rmSync(path.join(root, 'hooks', '_shared', 'guard-progress.js'));
    blocked(run(b), 'still blocked after the retry');
    assert.strictEqual(chainRuns(b), 2, 'the whole chain started exactly twice');
  }, root));
});

test('a restarted chain still blocks with the guard\'s own words', async () => {
  await startupTree((root) => withBox({ 'claude-home-read-guard': 'deny' }, async (b) => {
    fs.rmSync(path.join(root, 'hooks', '_shared', 'guard-progress.js'));
    const r = await runAsync(b, {}, { restoreAt: () => fs.copyFileSync(GUARD_PROGRESS, path.join(root, 'hooks', '_shared', 'guard-progress.js')) });
    assert.deepStrictEqual([decision(r).permissionDecision, decision(r).permissionDecisionReason], ['deny', 'stub said no'], 'the gate\'s own block, not the incomplete one');
    assert.strictEqual(chainRuns(b), 2);
    assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort').stage, 'start');
  }, root));
});

test('a run that wrote progress, or was cut, starts exactly once', () => {
  startupTree((root) => {
    withBox({ 'depth0-delegate-gate': 'sigkill' }, (b) => {
      blocked(run(b), 'killed while a guard that must finish was judging');
      assert.strictEqual(chainRuns(b), 1, 'no restart once progress was written');
    }, root);
    withBox({ [GUARD]: 'sigkill' }, (b) => {
      passes(run(b), 'killed after it began judging: the call passes');
      assert.strictEqual(chainRuns(b), 1, 'no restart once progress was written');
    }, root);
    withBox({ [GUARD]: 'fifo' }, (b) => {
      passes(run(b, {}, { wrapper: shortLimit(b) }), 'cut at the chain limit: the call passes');
      assert.strictEqual(chainRuns(b), 1, 'no restart for a cut chain');
    }, root);
  });
});

test('a healthy chain starts exactly once and leaves no row', () => {
  startupTree((root) => withBox({}, (b) => {
    passes(run(b), 'normal run');
    assert.strictEqual(chainRuns(b), 1);
    assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort'), undefined);
  }, root));
});

test('the chain cannot start: Bash is blocked, a tool only the read guard judges passes with a row, other tools or events are not blocked', () => {
  brokenTree('hooks/post-tool-chain.js', "'use strict';\n", "'use strict';\nthrow new Error('broken');\n", (root) => {
    withBox({}, (b) => blocked(run(b), 'Bash'), root);
    withBox({}, (b) => {
      const r = run(b, {}, { tool: 'Read' });
      passes(r, 'a tool only the read guard judges');
      assert.strictEqual(r.status, 1, 'the chain still did not finish');
      const row = rows(b).find((x) => x.result === 'chain_abort');
      assert.deepStrictEqual([row.stage, row.code, row.guard], ['start', 1, undefined], 'allowed, with the record');
    }, root);
    withBox({}, (b) => passes(run(b, {}, { tool: 'mcp__x__y' }), 'other tool'), root);
    withBox({}, (b) => passes(run(b, {}, { event: 'PostToolUse' }), 'other event'), root);
  });
  // The shell's tool list is the union of the must-finish guards' matchers.
  const { PRE_SPEC } = require(path.join(ROOT, 'hooks', 'post-tool-chain-lib.js'));
  const { INCOMPLETE_DENIES } = require(path.join(ROOT, 'hooks', '_shared', 'guard-progress.js'));
  const want = [...new Set([...INCOMPLETE_DENIES].flatMap((s) => PRE_SPEC[s].matcher.split('|')))].sort();
  assert.deepStrictEqual(want, ['Bash'], 'only Bash is covered by the must-finish guards');
  const shell = fs.readFileSync(path.join(ROOT, 'hooks', 'fleet-hook-run.sh'), 'utf8');
  assert.deepStrictEqual(/case \$\{pttool-\} in ''\|([A-Za-z|]+)\)/.exec(shell)[1].split('|').sort(), want);
  assert.ok(shell.includes(`"permissionDecisionReason":"${REASON}"`));
});

// A broken TMPDIR: the chain gets no progress file, so a start that dies ends 1 without writing anything. In the
// --pre run that 1 is no longer a normal end: chain_blocks judges it — Bash is blocked, a tool only the read guard
// judges passes with a row. A healthy chain that ends 0 or 2 still passes, and the --parallel run keeps the old
// reading (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q gtofix9).
function brokenTmpdirChecks(root) {
  withBox({}, (b) => {
    blocked(run(b, { TMPDIR: path.join(b.base, 'missing') }), 'Bash');
    const row = rows(b).find((x) => x.result === 'chain_abort');
    assert.deepStrictEqual([row.stage, row.code, row.guard], ['unknown', 1, 'chain'], 'blocked, with the record');
  }, root);
  withBox({}, (b) => {
    const r = run(b, { TMPDIR: path.join(b.base, 'missing') }, { tool: 'Read' });
    passes(r, 'a tool only the read guard judges');
    assert.strictEqual(r.status, 1, 'the chain still did not finish');
    const row = rows(b).find((x) => x.result === 'chain_abort');
    assert.deepStrictEqual([row.stage, row.code, row.guard], ['unknown', 1, undefined], 'allowed, with the record');
  }, root);
}
test('the temp dir is broken: a chain that cannot start blocks Bash and passes the read tool with a row, a healthy chain passes', () => {
  brokenTree('hooks/post-tool-chain.js', "'use strict';\n", "'use strict';\nthrow new Error('broken');\n", brokenTmpdirChecks);
  withBox({}, (b) => {
    const r = run(b, { TMPDIR: path.join(b.base, 'missing') });
    passes(r, 'a healthy chain passes without a progress file');
    assert.strictEqual(r.status, 0);
    assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort'), undefined, 'no abort row for a finished chain');
  }, ROOT);
});

// A --pre chain that finished normally with merged code 1 (a member that need not finish threw) is not an unfinished
// chain: without a progress file the entry says so with an agreed code, the wrapper restores 1, and no tool is
// blocked (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). The verdict is the one of node alone, whose code travels.
test('a finished --pre chain with merged code 1 and no progress file is not judged, for Bash, Read, Grep and Glob', () => {
  for (const tool of ['Bash', 'Read', 'Grep', 'Glob']) withBox({ 'lease-progress-emit': 'throw' }, (b) => {
    const r = run(b, { TMPDIR: path.join(b.base, 'missing') }, { tool });
    passes(r, `${tool}: the finished chain is not judged`);
    assert.strictEqual(r.status, 1, `${tool}: the caller still sees 1 (${r.stderr.slice(0, 200)})`);
    assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort'), undefined, `${tool}: no abort row`);
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, session_id: 's', tool_input: { command: 'echo hi' } });
    const n = spawnSync(process.execPath, [path.join(b.root, 'hooks', 'post-tool-chain.js'), ...PRE],
      { input, env: env(b), encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(n.stdout, r.stdout, `${tool}: the output is node's own`);
  }, ROOT);
});

test('the temp dir is broken, the PostToolUse run: a 1 without a progress file is still a normal end (exit 1, no verdict, no row)', () => {
  brokenTree('hooks/post-tool-chain.js', "'use strict';\n", "'use strict';\nthrow new Error('broken');\n", (root) => {
    withBox({}, (b) => {
      const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', session_id: 's', tool_input: { command: 'echo hi' } });
      const r = spawnSync('sh', [path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', '--parallel'],
        { input, env: env(b, { TMPDIR: path.join(b.base, 'missing') }), encoding: 'utf8', timeout: 60000 });
      assert.strictEqual(r.status, 1, `the old end: ${r.stderr.slice(0, 300)}`);
      assert.strictEqual(decision(r).permissionDecision, undefined, 'no verdict');
      assert.strictEqual(rows(b).find((x) => x.result === 'chain_abort'), undefined, 'no abort row for a normal end');
    }, root);
  });
});

// The caller writes the payload and keeps the pipe open: the leftover read after a dead chain is bounded, so the
// shell judges anyway (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). The writer holds the FIFO for 15 s; the judgement may
// not wait for it.
test('the caller keeps the pipe open: the leftover read is bounded and the block judgement still runs', () => {
  brokenTree('hooks/post-tool-chain.js', "'use strict';\n", "'use strict';\nprocess.exit(1);\n", (root) => {
    withBox({}, (b) => {
      const fifo = path.join(b.base, 'open.fifo');
      spawnSync('mkfifo', [fifo]);
      const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's', tool_input: { command: 'echo hi' } });
      // The subshell keeps the write end open while it sleeps: the payload is written, the pipe stays open.
      // Detached, so the whole group goes at once and nothing holds the test's stdio after the run.
      const writer = spawn('sh', ['-c', '( printf \'%s\' "$1"; sleep 15 ) > "$2"', 'sh', input, fifo], { stdio: 'ignore', detached: true });
      const t0 = Date.now();
      let r;
      try {
        // Opened for reading only after the writer, so both ends meet; the writer never closes the pipe.
        const fd = fs.openSync(fifo, fs.constants.O_RDONLY);
        r = spawnSync('sh', [path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'post-tool-chain', ...PRE],
          { stdio: [fd, 'pipe', 'pipe'], env: env(b, { TMPDIR: path.join(b.base, 'missing') }), encoding: 'utf8', timeout: 20000 });
        fs.closeSync(fd);
      } finally { try { process.kill(-writer.pid, 'SIGKILL'); } catch { /* already gone */ } }
      const what = `bounded read ${r.signal} ${r.stderr.slice(0, 200)}`;
      blocked(r, what);
      assert.ok(Date.now() - t0 < 8000, `the read is bounded, took ${Date.now() - t0} ms`);
    }, root);
  });
});

// Without timeout(1) the leftover read after a dead chain is a background cat, and a non-interactive shell gives a
// background job /dev/null as stdin: the wrapper hands the shell's own stdin to that cat on a saved descriptor
// (fd 8; Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). The payload arrives whole, so the tool is judged: Read passes as the
// rules say, Bash is blocked. Negative control: the old body reads the background job's /dev/null and blocks Read too.
function pathWithoutTimeout(b) {
  const dir = path.join(b.base, 'bin');
  fs.mkdirSync(dir);
  for (const name of ['awk', 'cat', 'cut', 'date', 'dirname', 'id', 'mkdir', 'mktemp', 'rm', 'sed', 'sh', 'sleep', 'tail', 'tee']) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    fs.symlinkSync(found, path.join(dir, name));
  }
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  return dir;
}

test('no timeout(1), the chain dead at startup: the payload is still read — Read passes, Bash is blocked', () => {
  brokenTree('hooks/post-tool-chain.js', "'use strict';\n", "'use strict';\nprocess.exit(1);\n", (root) => {
    withBox({}, (b) => {
      const extra = { PATH: pathWithoutTimeout(b), TMPDIR: path.join(b.base, 'missing') };
      // 1 or 127: dash's command -v differs on the not-found status across hosts.
      assert.notStrictEqual(spawnSync('sh', ['-c', 'command -v timeout'], { env: { ...process.env, ...extra } }).status, 0, 'the PATH has no timeout(1)');
      const r = run(b, extra, { tool: 'Read' });
      passes(r, 'Read is recognised from the saved payload');
      assert.strictEqual(r.status, 1, 'the chain still did not finish');
      blocked(run(b, extra, { tool: 'Bash' }), 'Bash is blocked');
      // Negative control: the cat of the old body reads the background job's /dev/null, the payload stays
      // unread, the tool stays unknown — and Read is blocked like Bash.
      const text = fs.readFileSync(path.join(b.root, 'hooks', 'fleet-hook-run.sh'), 'utf8');
      const old = text.replace('cat <&8 2>/dev/null &', 'cat 2>/dev/null &');
      assert.notStrictEqual(old, text, 'the edit must match the script');
      const wrapper = path.join(b.base, 'wrapper-old-cat.sh');
      fs.writeFileSync(wrapper, old);
      blocked(run(b, extra, { tool: 'Read', wrapper }), 'negative control: without the saved descriptor Read is not recognised');
    }, root);
  });
});

test('the guards themselves: an exception while judging blocks', () => {
  const env = { ...process.env, HOME: os.tmpdir(), AUTOPILOT_GATE_EVENTS: 'off', AUTOPILOT_HOOK_LOG: 'off' };
  const guard = (stem, input, pre = []) => spawnSync(process.execPath, [...pre, path.join(ROOT, 'hooks', `${stem}.js`)], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', ...input }), env, encoding: 'utf8' });
  const preload = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-incomplete-pre-')), 'p.js');
  try {
    fs.writeFileSync(preload, `const lib = require(${JSON.stringify(path.join(ROOT, 'scripts/lib/bash-launch-rules.js'))}); lib.detectSecretPrint = () => { throw new RangeError('stack'); };\n`
      + `require(${JSON.stringify(path.join(ROOT, 'scripts/lib/cn-model-dispatch-gate.js'))}).familyOf = () => { throw new RangeError('stack'); };\n`
      + `const real = Map.prototype.clear; Map.prototype.clear = function () { if (/read-guard/.test(process.argv[1])) throw new RangeError('stack'); return real.call(this); };\n`);
    blocked(guard('claude-home-read-guard', { tool_input: { command: 'echo hi' } }, ['--require', preload]), 'read guard');
    blocked(guard('depth0-delegate-gate', { tool_input: { command: 'echo hi' } }, ['--require', preload]), 'depth0');
    const cn = guard('cn-cli-outbound-guard', { tool_input: { command: 'echo hi' } }, ['--require', preload]);
    assert.strictEqual(cn.status, 2);
    assert.ok(cn.stderr.startsWith(REASON), cn.stderr);
  } finally { fs.rmSync(path.dirname(preload), { recursive: true, force: true }); }
  // The rule library lets the exception out only when asked to.
  const { detectSecretPrint } = require(path.join(ROOT, 'scripts/lib/bash-launch-rules.js'));
  const opts = (strict) => ({ strict, get cwd() { throw new Error('unreadable'); } });
  assert.strictEqual(detectSecretPrint('echo hi', opts(false)), null);
  assert.throws(() => detectSecretPrint('echo hi', opts(true)), /unreadable/);
});

// A process that ends while /proc is listed: the listing with types fails on that one entry, not on the directory.
function entryGone(root) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-incomplete-gone-')));
  try {
    const pids = path.join(base, 'pids');
    fs.mkdirSync(path.join(pids, '1'), { recursive: true });
    fs.mkdirSync(path.join(base, '.claude'));
    fs.writeFileSync(path.join(base, '.claude', 'settings.json'), '{"fake":1}');
    fs.symlinkSync(base, path.join(pids, '1', 'cwd'));
    const go = (command, code, list) => {
      fs.writeFileSync(path.join(base, 'p.js'), `const fs = require('fs'); const real = fs.readdirSync; const dir = ${JSON.stringify(pids)};
fs.readdirSync = function (d, o) {
  if (d !== dir) return real.apply(this, arguments);
  const fail = (syscall, p) => { throw Object.assign(new Error('${code}'), { code: '${code}', syscall, path: p }); };
  if (${JSON.stringify(list)} === 'fails') fail('scandir', dir);
  if (o && o.withFileTypes) fail('lstat', dir + '/99');
  return ['99', ...real.apply(this, arguments)];
};\n`);
      const env = { ...process.env, HOME: base, XDG_STATE_HOME: path.join(base, 'state'), AUTOPILOT_CLAUDE_HOME_ROOTS: path.dirname(base), AUTOPILOT_GATE_EVENTS: 'off' };
      const r = spawnSync(process.execPath, ['--require', path.join(base, 'p.js'), path.join(root, 'hooks', 'claude-home-read-guard.js')],
        { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: base, tool_input: { command } }), env, encoding: 'utf8' });
      return decision(r).permissionDecision;
    };
    const hit = `cat ${pids}/[0-9]*/cwd/.claude/settings.json`;
    assert.strictEqual(go(hit, 'ENOENT', 'entry'), 'deny', 'one entry is gone, the others are judged');
    assert.strictEqual(go(hit, 'ESRCH', 'entry'), 'deny', 'the same with ESRCH');
    assert.strictEqual(go(`cat ${pids}/[0-9]*/status`, 'ENOENT', 'entry'), undefined, 'nothing protected among the others');
    assert.strictEqual(go(hit, 'EIO', 'fails'), 'deny', 'the whole listing failed');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
}
test('one entry disappears while a directory is listed: only that entry is skipped', () => entryGone(ROOT));

test('only the shell is killed: the chain ends at its own limit', () => {
  // The shell starts the PreToolUse chain under timeout(1), which outlives it.
  withBox({ 'claude-home-read-guard': 'fifo' }, (b) => {
    const wrapper = shortLimit(b);
    const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's', tool_input: { command: 'echo hi' } });
    fs.writeFileSync(path.join(b.base, 'in.json'), input);
    const env = { PATH: process.env.PATH, HOME: b.base, XDG_STATE_HOME: path.join(b.base, 'state'), TMPDIR: path.join(b.base, 'tmp'), CLAUDE_PLUGIN_ROOT: b.root, AUTOPILOT_PTC_DIR: b.dir, FLEET_HOOK_OFF: '1' };
    const alive = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && (() => {
      try { return fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes(`HOME=${b.base}\0`) && !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${p}/stat`, 'utf8')); } catch { return false; }
    })());
    const shell = spawn('sh', ['-c', 'exec sh "$0" "$@" < "$HOME/in.json"', wrapper, 'post-tool-chain', ...PRE], { env, stdio: 'ignore' });
    const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    // The guard is reached once its stub has written its name.
    const until = Date.now() + 20000;
    const reached = () => { try { return fs.readFileSync(path.join(b.base, 'order'), 'utf8').includes('claude-home-read-guard'); } catch { return false; } };
    while (!reached() && Date.now() < until) nap(20);
    process.kill(shell.pid, 'SIGKILL');
    nap(50);
    assert.ok(alive().length > 0, 'the chain is still there right after the shell died');
    nap(2000);
    assert.deepStrictEqual(alive(), [], 'gone within the limit plus one second');
  });
});

test('negative controls: broken copies are red on the same checks', () => {
  brokenTree('hooks/_shared/guard-progress.js', "new Set(['cn-cli-outbound-guard', 'depth0-delegate-gate'])", 'new Set()', (root) => {
    assert.throws(() => timedOutOrCrashed(root), assert.AssertionError);
  });
  brokenTree('hooks/claude-home-read-guard.js', "if (!scandirFailureOn(dir, e) && gone)", 'if (false)', (root) => {
    assert.throws(() => entryGone(root), assert.AssertionError);
  });
  brokenTree('hooks/fleet-hook-run.sh', 'chain_blocks() {\n', 'chain_blocks() {\n  return 1\n', (root) => {
    assert.throws(() => chainDies(root), assert.AssertionError);
    assert.throws(() => chainCut(root), assert.AssertionError);
  });
  brokenTree('hooks/fleet-hook-run.sh', '    1) [ -z "$chain_log" ] && [ "${chain_mode-}" != --pre ] ;;', '    1) [ -z "$chain_log" ] ;;', (root) => {
    // brokenTree always copies from the original ROOT, so the entry break is applied in this copy by hand.
    const entry = path.join(root, 'hooks', 'post-tool-chain.js');
    const text = fs.readFileSync(entry, 'utf8');
    assert.ok(text.includes("'use strict';\n"), 'anchor in post-tool-chain.js');
    fs.writeFileSync(entry, text.replace("'use strict';\n", () => "'use strict';\nthrow new Error('broken');\n"));
    assert.throws(() => brokenTmpdirChecks(root), assert.AssertionError);
  });
});
