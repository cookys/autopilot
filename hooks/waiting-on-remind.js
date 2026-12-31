#!/usr/bin/env node
/**
 * waiting-on-remind — PostToolUse mcp__fleet__task_progress / mcp__fleet__task_result (default-on, advisory; exit 0)
 *
 * Land-as-you-go check (context lifecycle slice 3): a fleet task entering a waiting state without a typed waiting_on
 * keeps its wait target only in conversation memory, which a clear loses. Reminds to add it when:
 *   - task_progress with state "waiting" and no waiting_on, or
 *   - task_result "in_progress" whose content says waiting / 等待 but has no `waiting_on:` line (plain in_progress never reminds).
 * `waiting_on: none` counts as stated. Other states never remind. Opt out: AUTOPILOT_WAITING_ON_REMIND=0. Fail-open.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MSG = '任務進入等待狀態但沒帶 waiting_on：等待對象（task:<id>、card:<d-id>、person:<addr> msg:<id> 等）只留在對話記憶體，清除後會遺失。請補上帶型別的 waiting_on（task_progress 的 waiting_on 欄位，或 task_result in_progress 的 content 加一行 `waiting_on: ...`；真的沒在等就寫 `waiting_on: none`）。';

/** Pure: returns the reminder, or null. */
function waitingReminder(toolName, toolInput) {
  const name = String(toolName || '');
  const inp = toolInput || {};
  if (/(^|__)task_progress$/.test(name)) {
    if (inp.state === 'waiting' && !String(inp.waiting_on || '').trim()) return MSG;
    return null;
  }
  if (/(^|__)task_result$/.test(name)) {
    const body = String(inp.content || inp.text || '');
    // Only an in_progress that says it is waiting (waiting / 等待) yet carries no waiting_on line.
    if ((inp.result || inp.status) === 'in_progress' && /waiting|等待/i.test(body)
      && !/^\s*waiting_on\s*:/mi.test(body) && !String(inp.waiting_on || '').trim()) return MSG;
  }
  return null;
}

function isToolError(payload) {
  if (payload.is_error === true) return true;
  const r = payload.tool_response;
  if (r && typeof r === 'object' && (r.is_error === true || r.isError === true || !!r.error)) return true;
  return false;
}

/** Detached: refresh the seat's showcase page from a done hand-in. Never waits, never outputs. */
function maybeSpawnShowcaseHandin(payload) {
  try {
    if (process.env.AUTOPILOT_SHOWCASE_HANDIN === '0') return;
    if (!payload || payload.agent_id) return;
    if (!/(^|__)task_result$/.test(String(payload.tool_name || ''))) return;
    const inp = payload.tool_input || {};
    if ((inp.result || inp.status) !== 'done') return;
    const body = inp.content !== undefined && inp.content !== null ? String(inp.content) : String(inp.text || '');
    if (!/給操作員看[：:]/.test(body)) return;
    if (isToolError(payload)) return;
    const input = { task_id: inp.message_id !== undefined && inp.message_id !== null ? inp.message_id : inp.task_id, text: body, attachments: inp.attachments };
    const override = process.env.AUTOPILOT_SHOWCASE_HANDIN_BIN;
    let child;
    if (override) {
      child = spawn(override, [], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, env: process.env });
    } else {
      child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'showcase-handin.js')], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, env: process.env });
    }
    child.on('error', () => { /* fail-open: ENOENT/EACCES must not crash the hook */ });
    if (child.stdin) {
      child.stdin.on('error', () => { /* fail-open: EPIPE */ });
      try { child.stdin.end(JSON.stringify(input)); } catch { /* fail-open */ }
    }
    child.unref();
  } catch { /* fail-open */ }
}

function main() {
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return; }
  maybeSpawnShowcaseHandin(payload);
  if (process.env.AUTOPILOT_WAITING_ON_REMIND === '0') return;
  if (!payload || payload.agent_id) return;
  const w = waitingReminder(payload.tool_name, payload.tool_input);
  if (!w) return;
  process.stderr.write(`${w}\n`);
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: w } })}\n`);
}

if (require.main === module) { try { main(); } catch { /* fail-open */ } process.exit(0); }
module.exports = { waitingReminder };
