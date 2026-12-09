'use strict';
/*
 * Synthetic Claude Code JSONL for ar-friction tests. Built in memory only.
 * Never reads a real session, home directory, or credential file.
 */

function line(type, timestamp, content) {
  return { type, timestamp, message: { role: type, content } };
}

function toolUse(id, name, input) {
  return { type: 'tool_use', id, name, input };
}

function toolResult(id, content, isError) {
  const row = { type: 'tool_result', tool_use_id: id, content };
  if (isError) row.is_error = true;
  return row;
}

/** One fake session covering every mechanical category, plus one pre-window failure. */
function frictionSession() {
  const rows = [];
  const push = (type, ts, content) => rows.push(line(type, ts, content));

  push('assistant', '2026-12-09T00:10:00.000Z', [toolUse('old1', 'Bash', { command: 'false' })]);
  push('user', '2026-12-09T00:12:00.000Z', [toolResult('old1', 'exit code 1', true)]);

  push('assistant', '2026-12-09T01:00:00.000Z', [toolUse('r1', 'Bash', { command: 'npm test' })]);
  push('user', '2026-12-09T01:02:00.000Z', [toolResult('r1', 'ok', false)]);
  push('assistant', '2026-12-09T01:10:00.000Z', [toolUse('r2', 'Bash', { command: 'npm   test' })]);
  push('user', '2026-12-09T01:11:00.000Z', [toolResult('r2', 'ok', false)]);

  push('assistant', '2026-12-09T01:20:00.000Z', [toolUse('w1', 'Bash', { command: 'sleep 30' })]);
  push('user', '2026-12-09T01:21:00.000Z', [toolResult('w1', 'ok', false)]);
  push('assistant', '2026-12-09T01:40:00.000Z', [toolUse('w2', 'Bash', { command: 'sleep 30' })]);
  push('user', '2026-12-09T01:41:00.000Z', [toolResult('w2', 'ok', false)]);

  push('assistant', '2026-12-09T01:50:00.000Z', [toolUse('s1', 'Read', { file_path: 'a.txt' })]);
  push('user', '2026-12-09T01:50:10.000Z', [toolResult('s1', 'a', false)]);
  push('assistant', '2026-12-09T01:51:00.000Z', [toolUse('s2', 'Grep', { pattern: 'x' })]);
  push('user', '2026-12-09T01:51:10.000Z', [toolResult('s2', 'x', false)]);
  push('assistant', '2026-12-09T01:52:00.000Z', [toolUse('s3', 'Bash', { command: 'echo seq' })]);
  push('user', '2026-12-09T01:52:10.000Z', [toolResult('s3', 'seq', false)]);
  push('assistant', '2026-12-09T01:53:00.000Z', [toolUse('s4', 'Read', { file_path: 'a.txt' })]);
  push('user', '2026-12-09T01:53:10.000Z', [toolResult('s4', 'a', false)]);
  push('assistant', '2026-12-09T01:54:00.000Z', [toolUse('s5', 'Grep', { pattern: 'x' })]);
  push('user', '2026-12-09T01:54:10.000Z', [toolResult('s5', 'x', false)]);
  push('assistant', '2026-12-09T01:55:00.000Z', [toolUse('s6', 'Bash', { command: 'echo seq' })]);
  push('user', '2026-12-09T01:55:10.000Z', [toolResult('s6', 'seq', false)]);

  push('assistant', '2026-12-09T02:00:00.000Z', [toolUse('t1', 'Bash', { command: 'git worktree add /tmp/wt-demo' })]);
  push('user', '2026-12-09T02:01:00.000Z', [toolResult('t1', 'prepared', false)]);

  push('assistant', '2026-12-09T02:10:00.000Z', [toolUse('f1', 'Bash', { command: 'boom' })]);
  push('user', '2026-12-09T02:13:00.000Z', [toolResult('f1', 'exit code 1', true)]);

  push('assistant', '2026-12-09T02:20:00.000Z', [toolUse('g1', 'Bash', { command: 'cat secret' })]);
  push('user', '2026-12-09T02:24:00.000Z', [toolResult(
    'g1',
    'hook error: PreToolUse BLOCKED by claude-home-read-guard',
    true
  )]);

  push('assistant', '2026-12-09T02:31:00.000Z', [{ type: 'text', text: 'done' }]);
  return rows;
}

function writeJsonl(file, rows) {
  const fs = require('node:fs');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

module.exports = { frictionSession, writeJsonl, line, toolUse, toolResult };
