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

function onlyToolResult(content) {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((part) => part && part.type === 'tool_result');
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
}

function readTranscript(input) {
  const tp = input.transcript_path;
  if (typeof tp !== 'string' || tp === '') return '';
  try {
    const st = fs.lstatSync(tp);
    if (!st.isFile() || st.isSymbolicLink()) return '';
    return fs.readFileSync(tp, 'utf8');
  } catch {
    return '';
  }
}

function transcriptEntries(raw) {
  const out = [];
  for (const line of String(raw || '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip torn lines */ }
  }
  return out;
}

function entryRole(entry) {
  return entry && (entry.type || (entry.message && entry.message.role));
}

function lastAssistantText(raw) {
  const entries = transcriptEntries(raw);
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const role = entryRole(entry);
    const content = entry && entry.message && entry.message.content;
    if (role === 'user') {
      if (!onlyToolResult(content)) return '';
      continue;
    }
    if (role !== 'assistant') continue;
    const text = textOf(content);
    if (text.trim()) return text;
  }
  return '';
}

function userTurnCount(raw) {
  let n = 0;
  for (const entry of transcriptEntries(raw)) {
    if (entryRole(entry) !== 'user') continue;
    const content = entry && entry.message && entry.message.content;
    if (onlyToolResult(content)) continue;
    n += 1;
  }
  return n;
}

function stopBody(input) {
  if (typeof input.last_assistant_message === 'string' && input.last_assistant_message.trim()) {
    return input.last_assistant_message;
  }
  const fromTranscript = lastAssistantText(readTranscript(input));
  if (fromTranscript) return fromTranscript;
  return messageBody(input);
}

function taskIdOf(input, body) {
  if (input.task_id) return String(input.task_id);
  const ti = input.tool_input || {};
  if (ti.task_id || ti.task) return String(ti.task_id || ti.task);
  const m = String(body || '').match(/\b(01[0-9A-Z]{24})\b/);
  if (m) return m[1];
  const fromTranscript = readTranscript(input).match(/\b(01[0-9A-Z]{24})\b/);
  return fromTranscript ? fromTranscript[1] : '';
}

function turnOf(input) {
  const sid = String(input.session_id || '');
  if (input.turn_id) return `${sid}#${input.turn_id}`;
  const turns = userTurnCount(readTranscript(input));
  if (turns > 0) return `${sid}#${turns}`;
  return '';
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
  try {
    const st = fs.lstatSync(cwd);
    if (!st.isSymbolicLink()) worktree = fs.realpathSync(cwd);
  } catch { /* keep cwd */ }
  const head = gitHead(worktree);
  const dir = stateDir(process.env);
  const command = String((input.tool_input && input.tool_input.command) || '');
  const toolUseId = String(input.tool_use_id || input.toolUseId || `cwd:${worktree}\0${command}`);

  if (event === 'PostToolUse' && tool === 'Bash') {
    const code = exitCodeOf(input);
    if (code === null) process.exit(0);
    decideNoOpRerun({
      phase: 'record', worktreeReal: worktree, head, command, exitCode: code, stateDir: dir, mode, toolUseId,
    });
    process.exit(0);
  }

  let decided = null;
  if (event === 'PreToolUse' && tool === 'Bash') {
    decided = decideNoOpRerun({
      phase: 'check', worktreeReal: worktree, head, command, stateDir: dir, mode, toolUseId,
    });
  } else if (event === 'Stop' || tool === 'mcp__fleet__send' || tool === 'mcp__fleet__reply') {
    const body = event === 'Stop' ? stopBody(input) : messageBody(input);
    const taskId = taskIdOf(input, body);
    const turnId = turnOf(input);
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
