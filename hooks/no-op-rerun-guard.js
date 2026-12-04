#!/usr/bin/env node
/**
 * no-op-rerun-guard — PreToolUse Bash, PostToolUse Bash, PreToolUse fleet send/reply, Stop.
 *
 * Calls scripts/lib/no-op-rerun.js decideNoOpRerun. (a) and (b) block only when
 * no_op_rerun.mode / AUTOPILOT_NO_OP_RERUN_MODE is block (default warn). (c) warns.
 * State files: $XDG_RUNTIME_DIR or /dev/shm, autopilot-noop-rerun/<sha256>.json.
 * AUTOPILOT_NO_OP_RERUN_MODE=off disables the guard.
 */
'use strict';

require('./_shared/hook-log.js').armStats('no-op-rerun-guard', module);

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { record, callFields } = require('./_shared/hook-log.js');
const {
  decideNoOpRerun, resolveMode, stateDir, REASON,
} = require('../scripts/lib/no-op-rerun.js');

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function gitHead(cwd) {
  const r = spawnSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
  if (r.status !== 0) return '';
  return (r.stdout || '').trim();
}

function exitCodeOf(input) {
  const tr = input.tool_response;
  if (tr && typeof tr === 'object') {
    if (typeof tr.exit_code === 'number') return tr.exit_code;
    if (typeof tr.exitCode === 'number') return tr.exitCode;
    if (tr.is_error) return 1;
  }
  return null;
}

function messageBody(input) {
  const ti = input.tool_input || {};
  return String(ti.message || ti.text || ti.body || ti.content || input.message || '');
}

function taskIdOf(input, body) {
  if (input.task_id) return String(input.task_id);
  const ti = input.tool_input || {};
  if (ti.task_id || ti.task) return String(ti.task_id || ti.task);
  const m = body.match(/\b(01[0-9A-Z]{24})\b/);
  return m ? m[1] : '';
}

function logRow(input, decided) {
  record({
    hook: 'no-op-rerun-guard',
    rule: decided.rule,
    decision: decided.decision,
    intercepted: decided.decision === 'block',
    ...callFields(input),
    key: decided.key,
    head: decided.head,
    reason: decided.reason,
  });
}

function main() {
  const mode = resolveMode(process.env);
  if (mode === 'off') process.exit(0);
  let input;
  try {
    const raw = readStdin();
    if (!raw.trim()) process.exit(0);
    input = JSON.parse(raw);
  } catch { process.exit(0); }

  const event = input.hook_event_name || '';
  const tool = input.tool_name || '';
  const cwd = input.cwd || process.cwd();
  let worktree = cwd;
  try { worktree = fs.realpathSync(cwd); } catch { /* keep cwd */ }
  const head = gitHead(worktree);
  const dir = stateDir(process.env);
  const command = String((input.tool_input && input.tool_input.command) || '');

  if (event === 'PostToolUse' && tool === 'Bash') {
    const code = exitCodeOf(input);
    if (code === null) process.exit(0);
    decideNoOpRerun({
      phase: 'record', worktreeReal: worktree, head, command, exitCode: code, stateDir: dir, mode,
    });
    process.exit(0);
  }

  let decided = null;
  if (event === 'PreToolUse' && tool === 'Bash') {
    decided = decideNoOpRerun({
      phase: 'check', worktreeReal: worktree, head, command, stateDir: dir, mode,
    });
  } else if (event === 'Stop' || tool === 'mcp__fleet__send' || tool === 'mcp__fleet__reply') {
    const body = messageBody(input);
    const taskId = taskIdOf(input, body);
    const turnId = String(input.session_id || input.turn_id || '');
    decided = decideNoOpRerun({
      phase: 'message', worktreeReal: worktree, head, body, taskId, turnId, stateDir: dir, mode,
    });
  }
  if (!decided || decided.decision === 'allow' || !decided.rule) process.exit(0);
  logRow(input, decided);
  if (decided.decision === 'block') {
    process.stderr.write(`BLOCKED: ${REASON}\n`);
    process.exit(2);
  }
  const line = `WARN: ${REASON} (${decided.rule})`;
  process.stderr.write(`${line}\n`);
  if (event === 'PreToolUse') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: line },
    }));
  }
  process.exit(0);
}

if (require.main === module) main();
