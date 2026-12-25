'use strict';
// hooks/tests/hook-timeout-budget.test.js — wrapper wait budget vs registered hook timeouts
// (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
//
// 1. registered_not_shorter_than_wrapper: every hooks.json registration that goes through
//    hooks/fleet-hook-run.sh or calls fleet-hookq itself must have a timeout at least as long as the longest the whole run can
//    take: what the registration spends first, the native stages, node and the event record. All
//    numbers are read from the script and the command, none is written here. Negative control: a
//    fixed sample registration passes with a long enough timeout and fails with 2 s. hooks.json
//    may hold no wrapped registration with a timeout; any that is added is checked like the rest.
// 2. inner_timeout_recorded: with the native stage AND node hung, the run still ends inside its
//    limit, allows the call and leaves one inner_timeout row per cut stage. With only the
//    native stages hung, the next stage's block comes through. A deny printed before node hangs
//    stays. The environment can shorten the limit, never lengthen or remove it.
// 3. finished_run_recorded: a normal run writes exactly one row and it is not inner_timeout.
//
// All runs use temp HOME / state / TMPDIR; nothing under the real home is read or written.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(ROOT, 'hooks', 'fleet-hook-run.sh');
const HOOKS_JSON = path.join(ROOT, 'hooks', 'hooks.json');
const WRAP_RE = /fleet-hook-run\.sh|fleet-hookq/;

// The limit the script gives this hook, from its own table.
function limitMs(script, name) {
  const table = script.match(/# limit-table-begin\n([\s\S]*?)# limit-table-end/)[1];
  const r = spawnSync('sh', ['-c', `name=$1\n${table}\nprintf %s "$limit_ms"`, 'sh', name], { encoding: 'utf8' });
  assert.match(r.stdout, /^[0-9]+$/, `limit for ${name}: ${r.stderr}`);
  return Number(r.stdout);
}

const num = (script, key) => Number(script.match(new RegExp(`^${key}=([0-9]+)`, 'm'))[1]);

// Longest whole run under `limit`: node is cut at limit - node_reserve_ms and may need its kill
// grace; the record after it is cut at limit - exit_reserve_ms.
function wholeRunMs(script, limit) {
  const run = script.slice(script.indexOf('run_node() {'), script.indexOf('was_cut() {'));
  const grace = Number(run.match(/timeout -k ([0-9.]+) "\$left_s" node/)[1]) * 1000;
  assert.match(run, /time_left "\$node_reserve_ms"/);
  assert.match(script, /time_left "\$exit_reserve_ms"\n[^\n]*\n\s*timeout -s KILL "\$left_s" node "\$gate_cli"/);
  return Math.max(limit - num(script, 'node_reserve_ms') + grace, limit - num(script, 'exit_reserve_ms'));
}

// The longest each way through a registered command can take, one entry per fleet-hook-run.sh start
// and per direct fleet-hookq call. `spent` is what the command's own `timeout -k grace cap` calls
// before that point may have used. A call without timeout has no end; limit 0 is a wrapper that
// does not cut node.
function commandPaths(command, script) {
  const spent = (end) => [...command.slice(0, end).matchAll(/timeout -k ([0-9.]+) ([0-9.]+)/g)]
    .reduce((sum, p) => sum + Math.round((Number(p[1]) + Number(p[2])) * 1000), 0);
  const paths = [];
  let prev = 0;
  for (const m of command.matchAll(/fleet-hook-run\.sh\s+([\w-]+)/g)) {
    const own = [...command.slice(prev, m.index).matchAll(/FLEET_HOOK_RUN_BUDGET_MS=([0-9]+)/g)].pop();
    const limits = [limitMs(script, m[1]), own ? Number(own[1]) : 0].filter((ms) => ms > 0);
    const limit = limits.length ? Math.min(...limits) : 0;
    paths.push({ via: 'wrapper', limit, longest: limit ? spent(m.index) + wholeRunMs(script, limit) : Infinity });
    prev = m.index;
  }
  for (const m of command.matchAll(/(timeout -k [0-9.]+ [0-9.]+ )?(?:"\$q"|[^\s"';]*fleet-hookq"?)\s+[\w-]+/g)) {
    paths.push({ via: 'hookq', longest: m[1] ? spent(m.index + m[1].length) : Infinity });
  }
  return paths;
}

const wrappedEntries = (hooksJson) => Object.values(hooksJson.hooks || {}).flat()
  .flatMap((group) => group.hooks || []).filter((entry) => WRAP_RE.test(String(entry.command || '')));

// Why this registration is wrong: it can be outlasted, or it has no timeout and the wrapper would
// cut it anyway.
function budgetViolations(entry, script) {
  const paths = commandPaths(entry.command, script);
  assert.ok(paths.length > 0, `no path recognised in: ${entry.command.slice(0, 120)}`);
  return paths.filter((p) => (typeof entry.timeout === 'number'
    ? entry.timeout * 1000 < p.longest
    : p.via === 'wrapper' && p.limit !== 0));
}

test('registered_not_shorter_than_wrapper', () => {
  const script = fs.readFileSync(WRAPPER, 'utf8');
  const entries = wrappedEntries(JSON.parse(fs.readFileSync(HOOKS_JSON, 'utf8')));
  for (const entry of entries) {
    assert.deepStrictEqual(budgetViolations(entry, script), [], `can outlast its ${entry.timeout}s: ${entry.command.slice(0, 160)}`);
  }

  // A registration that calls fleet-hookq without the wrapper is measured too, kill grace included.
  const direct = 'timeout -k 0.2 2 fleet-hookq some-guard';
  assert.strictEqual(budgetViolations({ command: direct, timeout: 2 }, script).length, 1);
  assert.strictEqual(budgetViolations({ command: direct, timeout: 3 }, script).length, 0);
  assert.strictEqual(budgetViolations({ command: '"$HOME/bin/fleet-hookq" some-guard', timeout: 5 }, script).length, 1, 'no timeout at all');
  // The direct calls inside a registration are seen as well, not only its wrapper starts.
  // Fixed sample in the shape of the retired no-op-rerun-guard registration (the hookq probe,
  // then the hookq call, then the fallback to the outer wrapper) — no live registration calls
  // fleet-hookq any more, so the sample stands in. It also carries the negative control for the
  // registration check.
  const sample = 'q="${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}"; '
    + 'if timeout -k 0.2 1 "$q" no-op-rerun-guard >/dev/null 2>&1; then "$q" no-op-rerun-guard; '
    + 'else sh ${CLAUDE_PLUGIN_ROOT}/hooks/fleet-hook-run.sh no-op-rerun-guard; fi';
  const samplePaths = commandPaths(sample, script);
  assert.strictEqual(samplePaths.filter((p) => p.via === 'hookq').length, 2, 'the probe and the call');
  assert.strictEqual(samplePaths.filter((p) => p.via === 'wrapper').length, 1, 'the outer fallback');
  // As written the sample's hookq call has no timeout, so no registered timeout covers it. With
  // that call bounded, the longest way is the wrapper fallback: 1.2 s probe + 1.2 s call + 4.8 s
  // wrapper run = 7.2 s.
  const bounded = sample.replace('then "$q"', 'then timeout -k 0.2 1 "$q"');
  assert.strictEqual(budgetViolations({ command: bounded, timeout: 8 }, script).length, 0);
  assert.notDeepStrictEqual(budgetViolations({ command: bounded, timeout: 2 }, script), [], '2 s must fail');
});

// ---- runtime tests: temp plugin root, temp home/state/tmp, fake hookq / fleet-hook / guard ----

function makeSandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-timeout-budget-'));
  const pluginRoot = path.join(base, 'plugin');
  const state = path.join(base, 'state');
  const tmp = path.join(base, 'tmp');
  fs.mkdirSync(path.join(pluginRoot, 'hooks', '_shared'), { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  // The real recorder (the wrapper's gate_event path); the stub guard below is the node fallback.
  // gate-registry.js also loads guard-progress.js (its INCOMPLETE_DENIES/INCOMPLETE_COVERS); without
  // it the require throws and no row is ever written (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
  for (const f of ['gate-registry.js', 'guard-progress.js', 'hook-log.js']) {
    fs.copyFileSync(path.join(ROOT, 'hooks', '_shared', f), path.join(pluginRoot, 'hooks', '_shared', f));
  }
  // Fake guard: hangs on HANG (busy, so no timer of its own could end it), after a deny on DENY_THEN_HANG; blocks (exit 2 + deny JSON) when the payload's command holds MUST_BLOCK.
  fs.writeFileSync(path.join(pluginRoot, 'hooks', 'fake-timeout-guard.js'), `
'use strict';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let payload = {};
  try { payload = JSON.parse(raw || '{}'); } catch { /* not JSON */ }
  const command = payload.tool_input && typeof payload.tool_input.command === 'string' ? payload.tool_input.command : '';
  if (command.includes('DENY_THEN_HANG')) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'fake' } }) + '\\n');
  }
  if (command.includes('HANG')) {
    require('fs').writeFileSync(process.env.NODE_PID_FILE, String(process.pid));
    for (;;) { /* busy */ }
  }
  if (command.includes('MUST_BLOCK')) {
    process.stdout.write(JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: 'fake guard: blocked' }) + '\\n');
    process.exit(2);
  }
  process.exit(0);
});
`);
  const hang = path.join(base, 'hookq-hang.sh');
  fs.writeFileSync(hang, '#!/bin/sh\ncat >/dev/null\nsleep 30\n');
  const ok = path.join(base, 'hookq-ok.sh');
  fs.writeFileSync(ok, '#!/bin/sh\ncat >/dev/null\nprintf ok-line\\nprintf \'fleet-hook-ok v1 %s allow\\n\' "$1" >&2\nexit 0\n');
  const binFail = path.join(base, 'fleet-hook-fail.sh');
  fs.writeFileSync(binFail, '#!/bin/sh\ncat >/dev/null\nexit 1\n');
  const binBlock = path.join(base, 'fleet-hook-block.sh');
  fs.writeFileSync(binBlock, '#!/bin/sh\ncat >/dev/null\nprintf bin-out\nprintf \'bin-err\\nfleet-hook-ok v1 %s block\\n\' "$2" >&2\nexit 2\n');
  for (const f of [hang, ok, binFail, binBlock]) fs.chmodSync(f, 0o755);
  return { base, pluginRoot, state, tmp, hang, ok, binFail, binBlock };
}

// `edit` runs a changed copy of the wrapper; `budget` is FLEET_HOOK_RUN_BUDGET_MS.
function runWrapper(s, { hookq = path.join(s.base, 'none'), bin = s.binFail, stdin, budget, edit }) {
  let wrapper = WRAPPER;
  if (edit) {
    const text = fs.readFileSync(WRAPPER, 'utf8');
    const changed = edit(text);
    assert.notStrictEqual(changed, text, 'the edit must match the script');
    wrapper = path.join(s.base, 'wrapper.sh');
    fs.writeFileSync(wrapper, changed);
  }
  const env = {
    ...process.env,
    HOME: s.state,
    XDG_STATE_HOME: s.state, // gate events land here
    TMPDIR: s.tmp,           // the wrapper's own temp dirs
    CLAUDE_PLUGIN_ROOT: s.pluginRoot,
    FLEET_HOOKQ_BIN: hookq,
    FLEET_HOOK_BIN: bin,
    NODE_PID_FILE: path.join(s.base, 'node.pid'),
  };
  for (const k of ['AUTOPILOT_GATE_EVENTS', 'AUTOPILOT_HOOKQ', 'FLEET_HOOK_OFF', 'FLEET_HOOK_NODE', 'AUTOPILOT_NATIVE_ENFORCE', 'FLEET_HOOK_RUN_BUDGET_MS']) delete env[k];
  if (budget !== undefined) env.FLEET_HOOK_RUN_BUDGET_MS = String(budget);
  const t0 = process.hrtime.bigint();
  const r = spawnSync('sh', [wrapper, 'fake-timeout-guard'], { input: stdin, env, encoding: 'utf8', timeout: 30000 });
  return { ...r, ms: Number(process.hrtime.bigint() - t0) / 1e6 };
}

const gateEventsFile = (s) => path.join(s.state, 'autopilot', 'gate-events.jsonl');
const readRows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const bash = (command) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
const cutRows = (s) => readRows(gateEventsFile(s)).filter((row) => row.result === 'inner_timeout');

test('inner_timeout_recorded', () => {
  const limit = limitMs(fs.readFileSync(WRAPPER, 'utf8'), 'fake-timeout-guard');

  // Everything hangs: inside the limit, allowed, every cut stage recorded, no process left.
  let s = makeSandbox();
  try {
    const r = runWrapper(s, { hookq: s.hang, bin: s.hang, stdin: bash('echo MUST_HANG') });
    assert.ok(r.ms < limit, `the whole run took ${Math.round(r.ms)}ms, limit ${limit}ms`);
    assert.strictEqual(r.status, 0, `the call is allowed (got ${r.status}: ${r.stderr})`);
    assert.strictEqual(r.stdout, '');
    const rows = cutRows(s);
    assert.deepStrictEqual(rows.map((row) => row.stage), ['hookq', 'fleet-hook', 'node']);
    for (const row of rows) {
      assert.strictEqual(row.gate, 'fake-timeout-guard');
      assert.strictEqual(row.tool, 'Bash');
      assert.ok(row.ms > 400 && row.ms < limit, `${row.stage} took ${row.ms}ms`);
    }
    const pid = Number(fs.readFileSync(path.join(s.base, 'node.pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the cut node is gone');
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }

  // Only the native stages hang: node still decides.
  s = makeSandbox();
  try {
    const r = runWrapper(s, { hookq: s.hang, bin: s.hang, stdin: bash('echo MUST_BLOCK') });
    assert.ok(r.ms < limit, `the whole run took ${Math.round(r.ms)}ms, limit ${limit}ms`);
    assert.strictEqual(r.status, 2, `node's block comes through (got ${r.status}: ${r.stdout} ${r.stderr})`);
    assert.ok(r.stdout.includes('"permissionDecision":"deny"'), "node's deny JSON reaches stdout");
    assert.deepStrictEqual(cutRows(s).map((row) => row.stage), ['hookq', 'fleet-hook']);
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }

  const inSandbox = (fn) => {
    const box = makeSandbox();
    try { fn(box); } finally { fs.rmSync(box.base, { recursive: true, force: true }); }
  };
  const table = (ms) => (text) => text.replace(/^  \*\) limit_ms=[0-9]+ ;;$/m, `  *) limit_ms=${ms} ;;`);

  // hookq hangs and fleet-hook decides: its verdict is untouched and the cut is still recorded.
  inSandbox((box) => {
    const r = runWrapper(box, { hookq: box.hang, bin: box.binBlock, stdin: bash('true') });
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [2, 'bin-out', 'bin-err\n']);
    const rows = readRows(gateEventsFile(box));
    assert.deepStrictEqual(rows.map((row) => [row.result, row.stage, row.tool]), [['deny', undefined, 'Bash'], ['inner_timeout', 'hookq', 'Bash']]);
  });

  // node printed its deny and then hung: the deny stays, and the cut is recorded.
  inSandbox((box) => {
    const r = runWrapper(box, { budget: 2000, stdin: bash('DENY_THEN_HANG') });
    assert.strictEqual(r.status, 0);
    assert.strictEqual(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepStrictEqual(cutRows(box).map((row) => row.stage), ['node']);
  });

  // The cut follows the table (another registered timeout) and a shorter budget. A longer, zero or
  // malformed budget leaves the table's limit.
  for (const [ms, budget, end] of [[3500, undefined, 3500], [3500, 2000, 2000], [2000, 9000, 2000], [2000, 0, 2000], [2000, '08', 2000], [2000, '99999999999999999999', 2000]]) {
    inSandbox((box) => {
      const r = runWrapper(box, { edit: table(ms), budget, stdin: bash('MUST_HANG') });
      const label = `table ${ms}ms, budget ${budget}: the run took ${Math.round(r.ms)}ms`;
      assert.strictEqual(r.status, 0, label);
      assert.ok(r.ms < end && r.ms > end - 1000, label);
      assert.deepStrictEqual(cutRows(box).map((row) => row.stage), ['node'], label);
    });
  }
});

test('finished_run_recorded', () => {
  const s = makeSandbox();
  try {
    const r = runWrapper(s, { hookq: s.ok, stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'true' } }) });
    assert.strictEqual(r.status, 0, `finished run must exit 0 (got ${r.status}: ${r.stdout} ${r.stderr})`);
    const rows = readRows(gateEventsFile(s));
    assert.strictEqual(rows.length, 1, `finished path writes exactly one row (no extra process/record), got ${JSON.stringify(rows)}`);
    assert.strictEqual(rows[0].gate, 'fake-timeout-guard');
    assert.notStrictEqual(rows[0].result, 'inner_timeout', 'a finished run is not an inner timeout');
    assert.strictEqual(rows[0].result, 'allow');
  } finally {
    fs.rmSync(s.base, { recursive: true, force: true });
  }
});
