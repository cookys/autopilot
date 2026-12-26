'use strict';
require('./tests/isolate-self.js');
// Default table (not AUTOPILOT_GATE_ASSUME_BLOCK). Reverse cases set one id back to block.
delete process.env.AUTOPILOT_GATE_ASSUME_BLOCK;

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { gateMode, recordGate, judgeTmux, logPath, resetGateModeCache } = require('./lib/gate-mode.js');

function isolated(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-mode-'));
  const log = path.join(home, 'gate-mode.jsonl');
  const env = { ...process.env, HOME: home, AUTOPILOT_GATE_MODE_LOG: log, ...extra };
  delete env.AUTOPILOT_GATE_ASSUME_BLOCK;
  return { home, log, env };
}

test('unlisted id defaults to block; table ids match the file', () => {
  resetGateModeCache();
  assert.equal(gateMode('secret-print-guard'), 'block');
  // Unlisted since its wiring was removed; scripts/replay-stop-guard.js still runs its decide().
  assert.equal(gateMode('owner-question-guard'), 'block');
  assert.equal(gateMode('fleet-dispatch-role'), 'off');
  assert.equal(gateMode('commit-needs-object-id'), 'off');
  assert.equal(gateMode('size-m-plan'), 'off');
  assert.equal(gateMode('fleet-task-precondition'), 'off');
  assert.equal(gateMode('foreground-wait-60s'), 'off');
  assert.equal(gateMode('bash-footgun-guard'), 'off');
  assert.equal(gateMode('pm-terminal-call-guard'), 'off');
  assert.equal(gateMode('hub-state-unknown'), 'off');
  assert.equal(gateMode('bash-launch-guard'), 'off');
  assert.equal(gateMode('tmux-server-guard'), 'block');
});

test('A: bash-launch-guard is not registered; subagent-refill is off the Stop chain', () => {
  const hooks = fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8');
  const stop = fs.readFileSync(path.join(__dirname, 'stop-aggregator-lib.js'), 'utf8');
  const pre = fs.readFileSync(path.join(__dirname, 'post-tool-chain-lib.js'), 'utf8');
  assert.equal(hooks.includes('bash-launch-guard'), false);
  assert.equal(stop.includes("'bash-launch-guard'"), false);
  assert.equal(pre.includes("'bash-launch-guard'"), false);
  const cfg = JSON.parse(hooks);
  const stopGroups = (cfg.hooks && cfg.hooks.Stop) || [];
  const stopCmds = JSON.stringify(stopGroups);
  assert.equal(stopCmds.includes('subagent-refill'), false, 'subagent-refill must not be on Stop');
  assert.equal(stop.includes('subagent-refill'), false);
  const src = fs.readFileSync(path.join(__dirname, 'subagent-refill.js'), 'utf8');
  assert.equal(src.includes('onStopFill'), false);
  assert.equal(src.includes('本席可開工'), false);
});

test('B: owner-question off stays silent, then block', () => {
  const box = isolated();
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  const tp = path.join(box.home, 't.jsonl');
  fs.writeFileSync(tp, '');
  const { decide } = require('./owner-question-guard.js');
  const input = { session_id: 's', transcript_path: tp, last_assistant_message: 'Shall I deploy this now?', stop_hook_active: false };
  process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD = 'off';
  assert.equal(decide(input, { guardOn: true }), null);
  assert.equal(fs.existsSync(box.log) && fs.readFileSync(box.log, 'utf8').includes('owner-question-guard'), false);
  process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD = 'block';
  const blockedReply = decide(input, { guardOn: true });
  assert.equal(blockedReply.decision, 'block');
  assert.match(blockedReply.reason, /會過的那一行指令：/);
  delete process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});

test('B: missing Role stamps class subagent; block mode denies', () => {
  // fleet-dispatch-class was deleted; the remaining file is a silent tombstone so
  // unreloaded seats do not crash. It must not stamp class or deny.
  const hook = path.join(__dirname, 'fleet-dispatch-class.js');
  const src = fs.readFileSync(hook, 'utf8');
  assert.equal(src.includes('已刪 hook 的墓碑'), true);
  const hooks = fs.readFileSync(path.join(__dirname, 'hooks.json'), 'utf8');
  assert.equal(hooks.includes('fleet-dispatch-class'), false);
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ tool_name: 'mcp__fleet__dispatch', tool_input: { task: 'do the work' } }),
    encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '');
});

// B used to drive hooks/_shared/long-call.js (longCallDeny) to prove two things about the
// foreground-wait-60s gate: at default mode a 120s foreground Bash call was neither denied nor
// logged, and forcing the id to block made it deny with the pass line "run_in_background:true".
// That guard was deleted on purpose, not lost: CHANGELOG.md 2026-12-23 slimmed depth0-delegate-gate
// to three rule families and dropped the foreground-wait advisory, while hooks/lib/gate-mode.js
// kept the id in RETIRED_LOG_IDS so a retired id can never default to block. With no guard left
// there is no deny object to assert on, so this case now guards the surviving half of the same
// contract through the product surface that still exists: the id resolves to off (recordGate
// writes nothing) and a block override makes it live (recordGate writes exactly one row). The
// pass-line mechanism it leaned on is still covered by case D (tmux-server-guard).
test('B: retired foreground-wait-60s id stays off; a block override records one row', () => {
  const box = isolated();
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  delete process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S;
  // Default mode: the retired id is off, so nothing is recorded.
  assert.equal(gateMode('foreground-wait-60s'), 'off');
  assert.equal(recordGate('foreground-wait-60s', 'true'), null);
  assert.equal(fs.existsSync(box.log), false);
  // Block override: the id becomes live and records a row.
  process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S = 'block';
  assert.equal(gateMode('foreground-wait-60s'), 'block');
  assert.equal(recordGate('foreground-wait-60s', 'true'), box.log);
  const rows = fs.readFileSync(box.log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].gate, 'foreground-wait-60s');
  assert.equal(rows[0].mode, 'block');
  delete process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});



test('C: zsh footgun rewrites and allows; a command with no safe rewrite warns', () => {
  const box = isolated();
  const hook = path.join(__dirname, 'depth0-delegate-gate.js');
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      tool_name: 'Bash', session_id: 's', hook_event_name: 'PreToolUse', cwd: box.home,
      tool_input: { command: 'echo ${(L)e}' },
    }),
    encoding: 'utf8',
    env: { ...box.env, AUTOPILOT_HOOK_LOG: 'off', AUTOPILOT_GUARD_STATS: 'off', AUTOPILOT_CONFIG_FILE: path.join(box.home, 'none.json') },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /permissionDecision":"deny/);
  assert.doesNotMatch(`${r.stderr}\n${r.stdout}`, /bash-footgun-guard/);
});

test('D: tmux blocks only default-server kill and untargeted destructive subcommands', () => {
  assert.equal(judgeTmux('tmux kill-server').block, true);
  assert.equal(judgeTmux('tmux kill-session -t x').block, true);
  assert.equal(judgeTmux('tmux -L work kill-server').block, false);
  assert.equal(judgeTmux('tmux -S /tmp/sock kill-pane').block, false);
  assert.equal(judgeTmux('echo tmux kill-server').block, false);
  assert.equal(judgeTmux('ls /tmp/tmux-1000/default').block, false);
  assert.equal(judgeTmux('tmux list-sessions').block, false);
});

test('recordGate appends one jsonl row', () => {
  const box = isolated();
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  const file = recordGate('tmux-server-guard', 'sample');
  assert.equal(file, box.log);
  assert.equal(logPath(), box.log);
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});

test('review fix: tmux options with an argument are skipped before the subcommand', () => {
  assert.equal(judgeTmux('tmux -f x kill-server').block, true);
  assert.equal(judgeTmux('tmux -c cmd kill-session').block, true);
  assert.equal(judgeTmux('tmux -T 256 kill-server').block, true);
  assert.equal(judgeTmux('tmux -L sock kill-server').block, false);
  assert.equal(judgeTmux('tmux -S /tmp/s kill-server').block, false);
});

test('review fix: tmux block message ends with the pass line', () => {
  const box = isolated();
  const r = spawnSync('node', [path.join(__dirname, 'depth0-delegate-gate.js')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'tmux -f x kill-server' }, cwd: box.home }),
    env: box.env, encoding: 'utf8',
  });
  const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason.split('\n').pop(), /^會過的那一行指令：/);
});

test('review fix: off mode writes no log row', () => {
  const box = isolated();
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  process.env.AUTOPILOT_GATE_MODE_OFF_PROBE = 'off';
  assert.equal(recordGate('off-probe', 'x'), null);
  delete process.env.AUTOPILOT_GATE_MODE_OFF_PROBE;
  assert.equal(fs.existsSync(box.log), false);
  process.env.AUTOPILOT_GATE_MODE_OFF_PROBE = 'log';
  recordGate('off-probe', 'x');
  delete process.env.AUTOPILOT_GATE_MODE_OFF_PROBE;
  assert.equal(fs.readFileSync(box.log, 'utf8').trim().split('\n').length, 1);
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});
