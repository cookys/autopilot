#!/usr/bin/env node
'use strict';
// PostToolUse Agent|Task: append the closing dispatch_usage row for the same run_id.
// Fail-open. No stdout (that text would reach the model). No network and no fleet CLI.

const fs = require('fs');
const os = require('os');
const { memberFor } = require('../scripts/lib/event-attribution.js');
const { normalizeRow, appendRow, seatFromEnv, taskFromText, agentEntry } = require('../scripts/lib/dispatch-usage.js');

// Same read-only fallback as hooks/dispatch-model-guard.js sessionSeat: the identity cache file, never a fleet call.
function sessionSeat(input) {
  const sid = String(input.session_id || '').trim();
  if (!sid) return null;
  try {
    const env = process.env;
    const bin = require('../scripts/lib/fleet-task.js').bin(env);
    return memberFor({ env: {}, sessionId: sid, whoami: (s) => require('../scripts/lib/fleet-identity-cache.js').get(env, s, bin) });
  } catch { return null; }
}

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch (_) {
    try { return fs.readFileSync('/dev/stdin', 'utf8'); } catch (__) { return ''; }
  }
}

function roleFromPrompt(prompt) {
  for (const line of String(prompt || '').split('\n').slice(0, 10)) {
    const m = /(?:^|\|)[ \t]*Role:[ \t]*([A-Za-z-]+)/i.exec(line);
    if (m) return m[1].trim().toLowerCase();
  }
  return null;
}

function failed(input) {
  // Claude Code fires PostToolUseFailure for a failed Agent/Task, with the error on input.error, not tool_response.
  if (input && (input.hook_event_name === 'PostToolUseFailure' || input.error)) return true;
  if (input && input.is_error === true) return true;
  const tr = input && input.tool_response;
  if (tr && typeof tr === 'object') {
    if (tr.is_error === true) return true;
    if (tr.error) return true;
  }
  return false;
}

function main() {
  let input;
  try { input = JSON.parse(readStdin()); } catch (_) { return; }
  if (!input || typeof input !== 'object') return;
  const toolName = String(input.tool_name || '');
  if (toolName !== 'Agent' && toolName !== 'Task') return;
  const toolInput = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  const subagentType = String(toolInput.subagent_type || '').trim() || null;
  const runId = String(input.tool_use_id || '').trim();
  if (!runId) return;
  appendRow(normalizeRow({
    run_id: runId,
    role: roleFromPrompt(prompt),
    subagent_type: subagentType,
    runner: 'claude-native',
    model: String(toolInput.model || '').trim() || null,
    usd: null,
    status: failed(input) ? 'failed' : 'done',
    fallbacks: [],
    started_at: null,
    ended_at: Math.floor(Date.now() / 1000),
    seat: seatFromEnv(process.env) || sessionSeat(input),
    os_user: os.userInfo().username,
    host: os.hostname() || String(process.env.HOSTNAME || '').trim() || null,
    requester_session_id: String(input.session_id || '').trim() || null,
    fleet_task: taskFromText(prompt),
    entry: agentEntry(subagentType),
  }));
}

try { main(); } catch (_) { /* fail-open */ }
process.exit(0);
