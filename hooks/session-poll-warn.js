#!/usr/bin/env node
/**
 * session-poll-warn — PreToolUse (default-on, advisory; exit 0 always)
 *
 * Context lifecycle slice 3: a seat must not keep a long-lived poll or schedule in its own session memory
 * (a /clear loses it). Warns, with a pointer to `fleet watch` and the task `waiting_on` field, when the model is about to create:
 *   - a session cron / wakeup:  CronCreate, ScheduleWakeup
 *   - a foreground polling loop: a Bash command with `while`/`until` and `sleep`
 * `fleet watch` / `mcp__fleet__watch` is the sanctioned route and never warns. A bounded `for` loop never warns.
 * Warning = hookSpecificOutput.additionalContext (PreToolUse), the call itself is not blocked.
 * Opt out: AUTOPILOT_SESSION_POLL_WARN=0. Fail-open.
 */
'use strict';

const fs = require('fs');

const HINT = '長期輪詢／定時排程不要養在席位 session 記憶體（/clear 會遺失）：改用 `fleet watch`（pid / until_file / until）或把等待對象寫進任務的 waiting_on 欄位，由 courier 承接。';

/** Pure: returns a warning string, or null. */
function pollWarning(toolName, toolInput) {
  const name = String(toolName || '');
  if (/(^|__)(CronCreate|ScheduleWakeup)$/.test(name)) return `偵測到 ${name}：${HINT}`;
  if (name === 'Bash') {
    const cmd = String((toolInput && toolInput.command) || '');
    // Only a sleep inside a while/until loop body (do ... done) counts; a one-off sleep outside the loop does not.
    const re = /\b(?:while|until)\b[^\n]*?(?:;|\n)\s*do\b([\s\S]*?)\bdone\b/g;
    for (const m of cmd.matchAll(re)) {
      if (/\bsleep\b/.test(m[1])) return `偵測到前景 while/until + sleep 輪詢迴圈：${HINT}`;
    }
  }
  return null;
}

function main() {
  if (process.env.AUTOPILOT_SESSION_POLL_WARN === '0') return;
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  if (!payload || payload.agent_id) return;
  const w = pollWarning(payload.tool_name, payload.tool_input);
  if (!w) return;
  process.stderr.write(`${w}\n`);
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: w } })}\n`);
}

if (require.main === module) { try { main(); } catch { /* fail-open */ } process.exit(0); }
module.exports = { pollWarning };
