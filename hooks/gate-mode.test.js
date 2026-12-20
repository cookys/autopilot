'use strict';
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
  assert.equal(gateMode('owner-question-guard'), 'off');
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

test('B: owner-question and commit-needs-object-id log, then block', () => {
  const box = isolated();
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  const tp = path.join(box.home, 't.jsonl');
  fs.writeFileSync(tp, '');
  const { decide } = require('./owner-question-guard.js');
  const input = { session_id: 's', transcript_path: tp, last_assistant_message: 'Shall I deploy this now?', stop_hook_active: false };
  delete process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD;
  assert.equal(decide(input, { guardOn: true }), null);
  assert.equal(fs.existsSync(box.log) && fs.readFileSync(box.log, 'utf8').includes('owner-question-guard'), false);
  process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD = 'block';
  const blockedReply = decide(input, { guardOn: true });
  assert.equal(blockedReply.decision, 'block');
  assert.match(blockedReply.reason, /會過的那一行指令：/);
  delete process.env.AUTOPILOT_GATE_MODE_OWNER_QUESTION_GUARD;

  const { decide: promise } = require('./promise-needs-id-guard.js');
  const hit = { tool_name: 'mcp__fleet__send', tool_input: { content: '已報 PM 開卡，等操作員' } };
  delete process.env.AUTOPILOT_GATE_MODE_COMMIT_NEEDS_OBJECT_ID;
  assert.equal(promise(hit), null);
  assert.equal(fs.existsSync(box.log) && fs.readFileSync(box.log, 'utf8').includes('commit-needs-object-id'), false);
  process.env.AUTOPILOT_GATE_MODE_COMMIT_NEEDS_OBJECT_ID = 'block';
  const blocked = promise(hit);
  assert.equal(blocked.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(blocked.hookSpecificOutput.permissionDecisionReason, /會過的那一行指令：/);
  delete process.env.AUTOPILOT_GATE_MODE_COMMIT_NEEDS_OBJECT_ID;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});

test('B: missing Role stamps class subagent; block mode denies', () => {
  const { decide } = require('./fleet-dispatch-class.js');
  const input = { tool_name: 'mcp__fleet__dispatch', tool_input: { task: 'do the work' } };
  process.env.AUTOPILOT_GATE_MODE_LOG = isolated().log;
  delete process.env.AUTOPILOT_GATE_MODE_FLEET_DISPATCH_ROLE;
  const allowed = decide(input);
  assert.equal(allowed.hookSpecificOutput.updatedInput.class, 'subagent');
  assert.match(allowed.hookSpecificOutput.updatedInput.task, /^Role: subagent\n/);
  assert.equal(allowed.hookSpecificOutput.permissionDecision, undefined);
  process.env.AUTOPILOT_GATE_MODE_FLEET_DISPATCH_ROLE = 'block';
  const denied = decide(input);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /會過的那一行指令：Role: subagent/);
  delete process.env.AUTOPILOT_GATE_MODE_FLEET_DISPATCH_ROLE;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});

test('B: Size M without Plan is logged; block mode denies', () => {
  const { decide } = require('./fleet-send-work-order-guard.js');
  const box = isolated();
  fs.mkdirSync(path.join(box.home, '.git'), { recursive: true });
  fs.writeFileSync(path.join(box.home, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(box.home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(box.home, '.claude', 'console.json'), JSON.stringify({ schema: 'autopilot.console/1', mode: 'program' }));
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD = '1';
  const input = { tool_name: 'mcp__fleet__dispatch', cwd: box.home, tool_input: { task: 'Size: M\n沒有 plan' } };
  delete process.env.AUTOPILOT_GATE_MODE_SIZE_M_PLAN;
  assert.equal(decide(input), null);
  assert.equal(fs.existsSync(box.log) && fs.readFileSync(box.log, 'utf8').includes('size-m-plan'), false);
  process.env.AUTOPILOT_GATE_MODE_SIZE_M_PLAN = 'block';
  const denied = decide(input);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /會過的那一行指令：/);
  delete process.env.AUTOPILOT_GATE_MODE_SIZE_M_PLAN;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
  delete process.env.AUTOPILOT_HOOK_PM_DISPATCH_PLAN_GUARD;
});

test('B: foreground 60s cap logs; block mode denies with a pass line', () => {
  const { longCallDeny } = require('./_shared/long-call.js');
  const box = isolated();
  const payload = { tool_name: 'Bash', tool_input: { command: 'true', timeout: 120000 } };
  const env = { ...box.env, FLEET_ADDRESS: 'ns/host/ops--claude' };
  process.env.AUTOPILOT_GATE_MODE_LOG = box.log;
  delete process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S;
  assert.equal(longCallDeny(payload, env), null);
  assert.equal(fs.existsSync(box.log) && fs.readFileSync(box.log, 'utf8').includes('foreground-wait-60s'), false);
  process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S = 'block';
  const denied = longCallDeny(payload, env);
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /會過的那一行指令：run_in_background:true/);
  delete process.env.AUTOPILOT_GATE_MODE_FOREGROUND_WAIT_60S;
  delete process.env.AUTOPILOT_GATE_MODE_LOG;
});

test('B: foreman sleep and liveness-poll deny (restored to block, PM 01M9G8XFF5)', () => {
  const box = isolated();
  const hook = path.join(__dirname, 'foreman-guard.js');
  function run(command) {
    return spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's', agent_id: 'a', cwd: box.home,
        tool_input: { command },
      }),
      encoding: 'utf8',
      env: {
        ...box.env,
        AUTOPILOT_HOOK_LOG: 'off',
        AUTOPILOT_GUARD_STATS: 'off',
        AUTOPILOT_CONFIG_FILE: path.join(box.home, 'none.json'),
        AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
      },
    });
  }
  for (const cmd of ['sleep 30', 'pgrep -x node']) {
    const r = run(cmd);
    assert.match(r.stdout + r.stderr, /deny|BLOCKED/, cmd);
  }
  const blocked = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's2', agent_id: 'a', cwd: box.home,
      tool_input: { command: 'sleep 5' },
    }),
    encoding: 'utf8',
    env: {
      ...box.env,
      AUTOPILOT_GATE_MODE_FOREMAN_SLEEP: 'block',
      AUTOPILOT_HOOK_LOG: 'off',
      AUTOPILOT_GUARD_STATS: 'off',
      AUTOPILOT_CONFIG_FILE: path.join(box.home, 'none.json'),
      AUTOPILOT_FOREMAN_GUARD_POLL_ENFORCE_FROM: '2000-01-01T00:00:00Z',
    },
  });
  assert.match(blocked.stdout, /permissionDecision":"deny/);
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
