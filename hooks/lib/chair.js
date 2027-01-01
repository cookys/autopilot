'use strict';
// Chair-source axis helpers shared by the dispatch hooks. Moved here verbatim from
// agent-dispatch-shed.js when that hook was dismantled (batch C, 2026-12-25); the
// non-Claude-chair inherit rewrite now lives in dispatch-model-guard.js.

// RT chair-source axis. AUTOPILOT_CHAIR_FAMILY names the chair's model family;
// unset or `claude` is a Claude chair, anything else (local, a non-Claude model) is not.
function chairIsClaude(env = process.env) {
  const fam = String(env.AUTOPILOT_CHAIR_FAMILY || 'claude').trim().toLowerCase();
  return fam === '' || fam === 'claude';
}

// Model a subagent without an explicit model runs on. The haiku row (mechanical
// XS/S brief) exists only with a Claude chair; any other chair inherits.
function resolveSubagentModel(toolInput, env = process.env) {
  const explicit = toolInput && typeof toolInput.model === 'string' ? toolInput.model.trim() : '';
  if (explicit) return explicit;
  if (!chairIsClaude(env)) return 'inherit';
  const head = String((toolInput && toolInput.prompt) || '').split(/\r?\n/).slice(0, 10).join('\n');
  const role = (head.match(/^Role:\s*([A-Za-z-]+)/m) || [])[1];
  const size = (head.match(/^Size:\s*(\S+)/m) || [])[1];
  if (/^(inventory|summary|chores)$/i.test(role || '') && /^(XS|S)$/i.test(size || '')) return 'haiku';
  return 'inherit';
}

// Non-Claude chair + no explicit model: omit `model` entirely so the subagent
// never lands on a Claude default. The Agent tool only accepts
// sonnet|opus|haiku|fable — `inherit` is not one of them and fails the call.
function inheritForNonClaudeChair(toolInput) {
  if (chairIsClaude()) return null;
  if (resolveSubagentModel(toolInput) !== 'inherit' || (typeof toolInput.model === 'string' && toolInput.model.trim())) return null;
  const updatedInput = { ...toolInput };
  delete updatedInput.model;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput,
    },
  };
}

module.exports = { chairIsClaude, resolveSubagentModel, inheritForNonClaudeChair };
