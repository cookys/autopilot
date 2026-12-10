'use strict';

const { isNeverAskSeat } = require('../lib/ask-guard.js');
const { gateMode, recordGate, withPassLine } = require('../lib/gate-mode.js');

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
      if (toolInput.run_in_background !== true
        && (toolInput.timeout === undefined || toolInput.timeout === null)
        && omittedTestTimeoutTooLong(toolInput.command)) {
        return deny('這次 Bash 在基礎席未帶 timeout，預設為 120000ms。請改以 run_in_background:true 重送，或改用 `fleet watch`，或把 timeout 設成小於或等於 60000。');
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

function omittedTestTimeoutTooLong(command) {
  const { splitShellSegments, isTestOrCheckSegment, timeoutPrefixInfo } = require('../bash-test-timeout-guard.js');
  const total = (cmd) => splitShellSegments(String(cmd ?? '')).reduce((sum, seg) => sum + bound(seg), 0);
  return total(command) > 60;

  // Seconds this segment may hold the foreground: Infinity for an unbounded test, 0 for a non-test.
  // Bounds add up across segments (`timeout 40 a && timeout 40 b` is 80s).
  function bound(seg) {
    const { seconds, tokens } = timeoutPrefixInfo(seg);
    // `xargs ... timeout N` (or gtimeout) bounds each invocation, not the segment.
    const perCall = /(^|[\s/])xargs\s.*timeout\s/.test(seg);
    const inner = dashCInner(tokens);
    if (inner !== null) {
      const innerSum = total(inner);
      if (innerSum === 0) return 0;
      if (perCall) return Infinity;
      return shellTimeoutBounds(seconds) ? seconds : innerSum;
    }
    if (!tokens.length || !isTestOrCheckSegment(joinTokens(tokens))) return 0;
    return shellTimeoutBounds(seconds) && !perCall ? seconds : Infinity;
  }
}

function dashCInner(tokens) {
  if (!tokens || tokens.length < 2) return null;
  const cmd = String(tokens[0]).split('/').pop();
  if (['bash', 'sh', 'zsh'].includes(cmd) && tokens[1] === '-c') return tokens[2] ?? '';
  return null;
}

function shellTimeoutBounds(seconds) {
  return typeof seconds === 'number' && seconds > 0;
}

function joinTokens(tokens) {
  return tokens.map((t) => {
    const s = String(t);
    if (/^[A-Za-z0-9_./:@%+=,~^-]+$/.test(s)) return s;
    return `'${s.replace(/'/g, `'\\''`)}'`;
  }).join(' ');
}

function deny(reason) {
  if (gateMode('foreground-wait-60s') !== 'block') {
    recordGate('foreground-wait-60s', reason);
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: withPassLine(reason, 'run_in_background:true'),
    },
  };
}

module.exports = { longCallDeny };
