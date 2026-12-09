#!/usr/bin/env node
'use strict';
// R8 S4: fault-injection harness for the hook layer of ONE turn. No claude -p, no money, no live hub.
//
// Loads <tree>/hooks/hooks.json, filters entries by event + matcher like Claude Code, runs the commands
// of one event in parallel (bash -c, per-entry hooks.json timeout, default 60 s, killed by process group),
// against a fake fleet shim in a sandbox HOME. Modes: healthy | hang (hub stopped: every hub verb sleeps)
// | refuse (hub verbs exit 1 at once). Courier-local verbs (whoami, --help, hook) answer in every mode.
//
// Output JSON: per event p50/p95/max wall ms (event wall = max of its parallel hooks), per hook max,
// and the per-turn SUM (turn = UserPromptSubmit + N x {PreToolUse, PostToolUse} + Stop + SubagentStop).
// Both metrics are reported on purpose: the PM rules which one the p95 bar applies to.
//
// Usage: node scripts/hook-turn-fault-bench.js [--tree DIR] [--mode healthy|slow|hang|refuse] [--runs N]
//   [--tools N] [--tool NAME] [--hub-latency-ms N] [--seed-seat] [--pm-seat] [--inject-slow-ms N]
//   [--gate event|turn --max-p95-ms 300 --max-worst-ms 2000] [--max-fleet-execs N] [--max-hub-execs N] [--max-stop-p50-ms N]
// With --gate, exit 1 when the chosen metric is over the bar (negative control: --inject-slow-ms 500).
//
// Hook-slim measurement (project/plans/2026-12-08-hook-slim.md section 6):
//   --tool Bash --tools 5   every tool call of the turn is that one tool (the "5 Bash" turn); `--tools bash:5` is the same.
//   --mode slow             hub verbs answer after --hub-latency-ms (default 3000); local verbs answer at once.
//   --seed-seat             the fake hub answers `tasks --all`, `pm status`, `task show` and `patrol floor` with 3 tasks
//                           of this seat (one stalled P0, one result_reported, one waiting untyped) and 1 startable row.
//                           It does not seed a lease or a pending refill file (those live in per-session hook state).
//   Output `counts`: hook commands per turn, fake-fleet execs per turn (all / hub-contacting / local verbs) and the hub
//   argv seen. A hub-contacting exec is any fleet call that is not whoami / --help / hook / --version.
//   --max-fleet-execs / --max-hub-execs / --max-stop-p50-ms: exit 1 when the per-turn maximum (or Stop p50) is over N.
//
// Variant B (real fleet binary, blackholed hub; NOT run here because it needs the live courier config):
// ops on the control host runs this with --real-fleet <path to fleet> after pointing the sandbox
// FLEET_COURIER_SOCKET at a unix socket that accepts and never answers (and once at a missing path for
// refuse). The shim is then skipped and PATH/FLEET_BIN/$HOME/.local/bin/fleet resolve to the real binary.
// Never aim it at the live hub.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
const tree = path.resolve(String(arg('tree', path.join(__dirname, '..'))));
const mode = String(arg('mode', 'healthy'));
const runs = Number(arg('runs', 5));
// Every tool name that some hooks.json matcher names, so each hub-calling PreToolUse/PostToolUse path is exercised
// (review 01M951ZKCF: the old 6-tool cycle never hit mcp__fleet__send/reply/task_*, Write, SendMessage, ...).
const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Task', 'Agent', 'SendMessage', 'ScheduleWakeup', 'TaskStop', 'TaskCreate',
  'mcp__fleet__task_progress', 'mcp__fleet__task_result', 'mcp__fleet__task_comment', 'mcp__fleet__task_accept',
  'mcp__fleet__send', 'mcp__fleet__reply', 'mcp__fleet__dispatch'];
const toolsArg = String(arg('tools', TOOLS.length));
const toolsShape = /^([A-Za-z_]+):(\d+)$/.exec(toolsArg); // `bash:5` = 5 calls of Bash
const oneTool = (() => {
  const raw = toolsShape ? toolsShape[1] : arg('tool', null);
  if (!raw || raw === true) return null;
  return TOOLS.find((t) => t.toLowerCase() === String(raw).toLowerCase()) || String(raw);
})();
const nTools = Number(toolsShape ? toolsShape[2] : toolsArg);
const hubLatencyMs = Number(arg('hub-latency-ms', 3000));
const seedSeat = !!arg('seed-seat', false);
const limit = (name) => { const v = arg(name, null); return v === null || v === true ? null : Number(v); };
const maxFleetExecs = limit('max-fleet-execs');
const maxHubExecs = limit('max-hub-execs');
const maxStopP50 = limit('max-stop-p50-ms');
const pmSeat = !!arg('pm-seat', false);
const injectSlow = Number(arg('inject-slow-ms', 0));
const gate = arg('gate', null);
const maxP95 = Number(arg('max-p95-ms', 300));
const maxWorst = Number(arg('max-worst-ms', 2000));
const realFleet = arg('real-fleet', null);
if (!['healthy', 'slow', 'hang', 'refuse'].includes(mode)) { console.error('bad --mode'); process.exit(2); }

function percentile(sorted, p) { // nearest rank, same as benchmark-hook-latency.js
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil(p / 100 * sorted.length) - 1)];
}
const round = (x) => Math.round(x * 10) / 10;

const SHIM = `#!/bin/bash
# fake fleet: mode from $FAKE_FLEET_MODE_FILE; local verbs always answer
mode=$(cat "$FAKE_FLEET_MODE_FILE" 2>/dev/null || echo healthy)
echo "$(date +%s%N) $mode $*" >> "$FAKE_FLEET_CALLS" 2>/dev/null
case "$1" in
  whoami) echo "fake/courier/seat--bench"; exit 0;;
  --help|-h|hook|--version) echo "fleet fake: recent hook watch"; exit 0;;
esac
case "$mode" in
  hang) exec sleep 3600;;
  refuse) echo "fleet: connection refused" >&2; exit 1;;
  slow) sleep "\${FAKE_FLEET_LATENCY_S:-3}";;
esac
if [ -n "$FAKE_FLEET_SEED_DIR" ]; then
  case "$*" in
    *"task show"*) cat "$FAKE_FLEET_SEED_DIR/show.json"; exit 0;;
    "pm status"*) cat "$FAKE_FLEET_SEED_DIR/pm-status.json"; exit 0;;
    "tasks --all"*) cat "$FAKE_FLEET_SEED_DIR/tasks.json"; exit 0;;
    "patrol floor"*) cat "$FAKE_FLEET_SEED_DIR/floor.json"; exit 0;;
  esac
fi
case "$*" in
  *"task show"*) printf '{"task_id":"%s","state":"running","title":"bench","assignee":"fake/courier/seat--bench","result":"done. 後續: task: 01M9BENCH0000000000000001X","comments":[],"done_when_items":[]}\\n' "$3";;
  *"tasks --root"*) echo "01M9BENCH0000000000000000T fake/courier/seat--bench running bench";;
  *"tasks"*|*"floor"*|*"console"*) echo '{"ok":true,"tasks":[],"floor":{"children":0}}';;
  *"task show"*|*"task count"*) echo '{"ok":true,"count":0}';;
  *) echo '{"ok":true}';;
esac
exit 0
`;

function sandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r8-bench-'));
  for (const d of ['bin', '.local/bin', 'work', 'state', 'xdg', 'run', 'tmp']) fs.mkdirSync(path.join(tmp, d), { recursive: true });
  const shim = path.join(tmp, 'bin', 'fleet');
  if (realFleet) {
    fs.symlinkSync(path.resolve(String(realFleet)), shim);
  } else {
    fs.writeFileSync(shim, SHIM, { mode: 0o755 });
  }
  fs.copyFileSync(shim, path.join(tmp, '.local/bin/fleet'));
  fs.chmodSync(path.join(tmp, '.local/bin/fleet'), 0o755);
  const modeFile = path.join(tmp, 'mode');
  fs.writeFileSync(modeFile, mode);
  const transcript = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(transcript, '');
  const address = pmSeat ? 'cookys/aimax395/pm--claude' : 'fake/courier/seat--bench';
  let seedDir = null;
  if (seedSeat && !realFleet) {
    seedDir = path.join(tmp, 'seed');
    fs.mkdirSync(seedDir);
    const old = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const row = (n, over) => ({ id: `01M9BENCHSEED0000000000000${n}`, task_id: `01M9BENCHSEED0000000000000${n}`, short_id: `SEED${n}`, title: `bench seed ${n}`,
      state: 'running', owner: address, assignee_addr: address, requester_addr: address, requester: address, priority: 'P1', ended_at_ms: null,
      waiting_on: '', last_progress_at: old, last_progress_at_ms: Date.now() - 30 * 60 * 1000, comments: [], ...over });
    const rows = [row(1, { priority: 'P0' }), row(2, { state: 'result_reported' }), row(3, { state: 'waiting' })];
    fs.writeFileSync(path.join(seedDir, 'tasks.json'), JSON.stringify(rows));
    fs.writeFileSync(path.join(seedDir, 'pm-status.json'), JSON.stringify({ projects: [{ name: 'bench', tasks: rows }] }));
    fs.writeFileSync(path.join(seedDir, 'show.json'), JSON.stringify(rows[1]));
    fs.writeFileSync(path.join(seedDir, 'floor.json'), JSON.stringify({ seats: [{ seat: address, queued: 1, startable: 1,
      startable_tasks: [{ task_id: rows[0].id, title: rows[0].title, budget_capped: false }] }] }));
  }
  const env = {
    ...(seedDir ? { FAKE_FLEET_SEED_DIR: seedDir } : {}),
    FAKE_FLEET_LATENCY_S: String(hubLatencyMs / 1000),
    PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`,
    HOME: tmp, XDG_CONFIG_HOME: path.join(tmp, 'xdg'), XDG_STATE_HOME: path.join(tmp, 'state'),
    XDG_CACHE_HOME: path.join(tmp, 'xdg'), XDG_RUNTIME_DIR: path.join(tmp, 'run'),
    AUTOPILOT_LIVE_DIR: path.join(tmp, 'state'), AUTOPILOT_STATE_DIR: path.join(tmp, 'state'),
    TMPDIR: path.join(tmp, 'tmp'), AUTOPILOT_GUARD_STATS: 'off', FLEET_BIN: shim, FAKE_FLEET_MODE_FILE: modeFile,
    FAKE_FLEET_CALLS: path.join(tmp, 'calls.log'), CLAUDE_PLUGIN_ROOT: tree,
    FLEET_ADDRESS: address,
    // Variant B: the caller's blackhole socket must reach the real fleet binary (review 01M951ZKCF).
    ...(realFleet && process.env.FLEET_COURIER_SOCKET ? { FLEET_COURIER_SOCKET: process.env.FLEET_COURIER_SOCKET } : {}),
  };
  return { tmp, env, transcript, work: path.join(tmp, 'work') };
}

function matches(matcher, name) {
  if (matcher === undefined || matcher === '' || matcher === '*' || matcher === '.*') return true;
  if (name === undefined) return true;
  try { return new RegExp('^(?:' + matcher + ')$').test(name); } catch { return false; }
}

function loadEntries(event, toolName) {
  const cfg = JSON.parse(fs.readFileSync(path.join(tree, 'hooks', 'hooks.json'), 'utf8'));
  const out = [];
  for (const g of (cfg.hooks || {})[event] || []) {
    if (!matches(g.matcher, toolName)) continue;
    for (const h of g.hooks || []) {
      if (h.type !== 'command') continue;
      out.push({ command: h.command.split('${CLAUDE_PLUGIN_ROOT}').join(tree), timeout: (h.timeout || 60) * 1000 });
    }
  }
  if (injectSlow > 0) out.push({ command: `sleep ${injectSlow / 1000}`, timeout: 60000, injected: true });
  return out;
}

function runHook(entry, payload, sb) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const child = spawn('bash', ['-c', entry.command], { env: sb.env, cwd: sb.work, detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
    let killed = false;
    const timer = setTimeout(() => { killed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, entry.timeout);
    const done = () => {
      clearTimeout(timer);
      try { process.kill(-child.pid, 'SIGKILL'); } catch {} // reap stragglers (sleep)
      resolve({ ms: Number(process.hrtime.bigint() - t0) / 1e6, killed });
    };
    child.on('close', done); child.on('error', done);
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

const BENCH_TASK = '01M9BENCH0000000000000000T';
function toolInput(name) {
  if (!name) return {};
  if (name === 'Bash') return { command: 'echo hi' };
  if (/^(Read|Edit|Write|Grep)$/.test(name)) return { file_path: '/dev/null', pattern: 'x', old_string: 'a', new_string: 'b', content: 'x' };
  if (/^(Task|Agent)$/.test(name)) return { description: 'bench', prompt: `Fleet-Task: ${BENCH_TASK}\nbench`, subagent_type: 'general-purpose' };
  if (name === 'mcp__fleet__task_accept') return { task_id: BENCH_TASK, accept: true, note: 'bench' };
  if (name.startsWith('mcp__fleet__')) return { task_id: BENCH_TASK, message_id: BENCH_TASK, to: 'fake/courier/peer--bench', content: 'bench', result: 'in_progress', state: 'running', text: 'bench' };
  return {};
}

async function runEvent(event, toolName, sb, perHook, input) {
  const payload = { hook_event_name: event, session_id: 'r8-bench-session', transcript_path: sb.transcript, cwd: sb.work,
    prompt: 'bench prompt', tool_name: toolName, tool_input: input || toolInput(toolName), tool_response: {} };
  const entries = loadEntries(event, toolName);
  const res = await Promise.all(entries.map((e) => runHook(e, payload, sb)));
  res.forEach((r, i) => {
    const key = `${event}:${entries[i].command.replace(/^node \S*\/hooks\//, '').slice(0, 90)}`;
    const o = perHook.get(key) || { max_ms: 0, killed: 0, injected: !!entries[i].injected };
    o.max_ms = Math.max(o.max_ms, r.ms); if (r.killed) o.killed++;
    perHook.set(key, o);
  });
  runEvent.commands = (runEvent.commands || 0) + entries.filter((e) => !e.injected).length;
  return res.length ? Math.max(...res.map((r) => r.ms)) : 0;
}

// Fake-fleet call log -> per-turn counts. A hub-contacting call is every verb the shim does not answer locally.
const LOCAL_VERB = /^(whoami|--help|-h|hook|--version)$/;
function readCalls(sb) {
  let raw = '';
  try { raw = fs.readFileSync(sb.env.FAKE_FLEET_CALLS, 'utf8'); } catch { return []; }
  return raw.split('\n').filter(Boolean).map((l) => l.replace(/^\d+ \S+ ?/, ''));
}
function countCalls(lines) {
  const hub = lines.filter((l) => !LOCAL_VERB.test(l.split(' ')[0] || ''));
  const argv = {};
  for (const l of hub) { const k = l.split(' ').filter((w) => !/^[0-9A-Z]{20,}$/.test(w)).slice(0, 3).join(' '); argv[k] = (argv[k] || 0) + 1; }
  return { fleet: lines.length, hub: hub.length, local: lines.length - hub.length, argv };
}

// --count-spawns: one PreToolUse + PostToolUse pair per tool name, counting the fake fleet's FAKE_FLEET_CALLS lines.
// Prints {tool: {pre, post, pair, pair_excl_whoami}}; with --max-spawns N exits 1 when any pair is over N.
async function countSpawns() {
  const sb = sandbox();
  const calls = sb.env.FAKE_FLEET_CALLS;
  const lines = () => { try { return fs.readFileSync(calls, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  const out = {}; const max = Number(arg('max-spawns', 0));
  const cases = [...TOOLS.map((t) => [t, t, null]),
    ['Bash:fleet-accept', 'Bash', { command: `fleet task accept ${BENCH_TASK}`, accept: true }],
    ['Bash:fleet-cancel', 'Bash', { command: `fleet task cancel ${BENCH_TASK}` }]];
  for (const [label, tool, input] of cases) {
    fs.writeFileSync(calls, '');
    fs.rmSync(path.join(sb.tmp, 'state', 'fleet-read-cache'), { recursive: true, force: true }); // each tool measured cold
    const perHook = new Map();
    await runEvent('PreToolUse', tool, sb, perHook, input);
    const pre = lines().length;
    await runEvent('PostToolUse', tool, sb, perHook, input);
    const all = lines();
    if (process.env.BENCH_DEBUG) console.error(label, all.map((l) => l.replace(/^\d+ /, '')).join(' | '));
    out[label] = { pre, post: all.length - pre, pair: all.length, pair_excl_whoami: all.filter((l) => !/^\d+ \S+ whoami\b/.test(l)).length };
  }
  try { fs.rmSync(sb.tmp, { recursive: true, force: true }); } catch {}
  console.log(JSON.stringify(out, null, 2));
  process.exit(max && Object.values(out).some((v) => v.pair > max) ? 1 : 0);
}

async function main() {
  if (arg('count-spawns', false)) return countSpawns();
  const sb = sandbox();
  const tools = oneTool ? [oneTool] : TOOLS;
  const evWalls = {}; const turnTotals = []; const perHook = new Map();
  const turnCounts = [];
  const add = (ev, ms) => { (evWalls[ev] = evWalls[ev] || []).push(ms); };
  for (let r = 0; r < runs; r++) {
    let turn = 0;
    runEvent.commands = 0;
    const callsBefore = readCalls(sb).length;
    const step = async (ev, tool) => { const ms = await runEvent(ev, tool, sb, perHook); add(ev, ms); turn += ms; };
    await step('UserPromptSubmit');
    for (let i = 0; i < nTools; i++) { await step('PreToolUse', tools[i % tools.length]); await step('PostToolUse', tools[i % tools.length]); }
    await step('Stop');
    const stopCommands = runEvent.commands; const stopCalls = readCalls(sb).slice(callsBefore);
    await step('SubagentStop');
    turnTotals.push(turn);
    // `turn` = UserPromptSubmit + N tool calls + Stop (the plan's "5 Bash turn"); `with_subagent_stop` adds that event.
    turnCounts.push({ hook_commands: stopCommands, ...countCalls(stopCalls),
      with_subagent_stop: { hook_commands: runEvent.commands, ...countCalls(readCalls(sb).slice(callsBefore)) } });
  }
  const stat = (arr) => { const s = [...arr].sort((a, b) => a - b); return { n: s.length, p50_ms: round(percentile(s, 50)), p95_ms: round(percentile(s, 95)), max_ms: round(s[s.length - 1]) }; };
  const perEvent = {}; let allEv = [];
  for (const [ev, a] of Object.entries(evWalls)) { perEvent[ev] = stat(a); allEv = allEv.concat(a); }
  const worstHooks = [...perHook.entries()].sort((a, b) => b[1].max_ms - a[1].max_ms).slice(0, 10)
    .map(([k, v]) => ({ hook: k, max_ms: round(v.max_ms), killed: v.killed }));
  const maxOf = (k) => Math.max(0, ...turnCounts.map((c) => c[k]));
  const counts = {
    hook_commands_per_turn: maxOf('hook_commands'), fleet_execs_per_turn_max: maxOf('fleet'), hub_execs_per_turn_max: maxOf('hub'),
    local_execs_per_turn_max: maxOf('local'), hub_execs_by_turn: turnCounts.map((c) => c.hub), first_turn: turnCounts[0] || null, last_turn: turnCounts[turnCounts.length - 1] || null,
  };
  const out = {
    tree, mode, runs, tools_per_turn: nTools, tool: oneTool || 'cycle', seed_seat: seedSeat, hub_latency_ms: mode === 'slow' ? hubLatencyMs : 0,
    pm_seat: pmSeat, inject_slow_ms: injectSlow, counts,
    per_event: perEvent, all_events: stat(allEv), per_turn_sum: stat(turnTotals), worst_hooks: worstHooks,
  };
  let fail = null;
  if (gate) {
    // event: the bar applies to EVERY event (review 01M951ZKCF: a pooled p95 let a 747 ms UserPromptSubmit pass).
    const worstEvent = () => {
      const ev = Object.values(perEvent);
      return { p95_ms: Math.max(...ev.map((e) => e.p95_ms)), max_ms: Math.max(...ev.map((e) => e.max_ms)) };
    };
    const m = gate === 'turn' ? out.per_turn_sum : worstEvent();
    fail = m.p95_ms >= maxP95 || m.max_ms >= maxWorst;
    out.gate = { metric: gate === 'turn' ? 'per_turn_sum' : 'per_event', max_p95_ms: maxP95, max_worst_ms: maxWorst, p95_ms: m.p95_ms, max_ms: m.max_ms, result: fail ? 'FAIL' : 'PASS' };
  }
  const limits = [];
  if (maxFleetExecs !== null) limits.push({ metric: 'fleet_execs_per_turn_max', max: maxFleetExecs, value: counts.fleet_execs_per_turn_max });
  if (maxHubExecs !== null) limits.push({ metric: 'hub_execs_per_turn_max', max: maxHubExecs, value: counts.hub_execs_per_turn_max });
  if (maxStopP50 !== null) limits.push({ metric: 'stop_p50_ms', max: maxStopP50, value: perEvent.Stop ? perEvent.Stop.p50_ms : 0 });
  if (limits.length) {
    for (const l of limits) l.result = l.value > l.max ? 'FAIL' : 'PASS';
    out.limits = limits;
    if (limits.some((l) => l.result === 'FAIL')) fail = true;
  }
  try { fs.rmSync(sb.tmp, { recursive: true, force: true }); } catch {}
  console.log(JSON.stringify(out, null, 2));
  process.exit(fail ? 1 : 0);
}
main();
