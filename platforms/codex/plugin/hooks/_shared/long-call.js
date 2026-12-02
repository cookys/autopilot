'use strict';

const { isNeverAskSeat } = require('../lib/ask-guard.js');

// Foundation seats must not block the turn on a long foreground tool call.
// Returns a PreToolUse deny, or null. Never returns allow or updatedInput.
function longCallDeny(payload, env) {
  try {
    const e = env || process.env;
    if (!isNeverAskSeat(e)) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (Object.prototype.hasOwnProperty.call(payload, 'agent_id')) return null;
    const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
    if (payload.tool_name === 'Bash') {
      if (toolInput.run_in_background !== true && Number(toolInput.timeout) > 60000) {
        return deny('這次 Bash 在基礎席會前景等待超過 60000ms。請改以 run_in_background:true 重送，或改用 `fleet watch`，或把 timeout 降到小於或等於 60000。');
      }
      return null;
    }
    if (payload.tool_name === 'Agent' || payload.tool_name === 'Task') {
      if (toolInput.run_in_background === false) {
        return deny('這次 Agent/Task 在基礎席設成前景執行。請改以 run_in_background:true 重送，或改用 `fleet watch`。');
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

function deny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

module.exports = { longCallDeny };
