'use strict';

// Guard execution roles on opus/fable. Pure: no IO.
const DENY = '實作、寫定案文件、修審查意見請改用 astra 或 neon 或本地模型；盤點用 haiku。要越過請加一行 Engine-Exception: <operator card d-xxxxxxxx 或 msg id>。';

const TOOLS = new Set(['Agent', 'Task', 'mcp__fleet__dispatch']);
const GUARD_ROLES = new Set(['hands', 'implementer', 'inventory', 'test-gen', 'decision-writer', 'doc-writer', 'review-fix', 'fixer']);
const GUARD_CLASS = new Set(['implement', 'inventory', 'test-gen']);
// Only the engine named first counts: "Engine: haiku (intentional: cheaper than opus)" is haiku.
const ENGINE_RE = /^(?:claude[-\s]?)?(opus|fable)\b/i;
const MODEL_RE = /opus|fable/i;
const CARD_RE = /\bd-[0-9a-f]{8}\b/;
const CROCKFORD_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;

const HEAD_LINES = 40;

function briefText(toolName, toolInput) {
  if (toolName === 'mcp__fleet__dispatch') {
    const text = toolInput.task || toolInput.content || toolInput.prompt;
    return typeof text === 'string' ? text : '';
  }
  return typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
}

function cleanField(raw) {
  return String(raw).replace(/^\s*(?:-\s*|\*\*\s*|\*\s*)+/, '').trim();
}

function headFields(text) {
  const found = {};
  // 40 lines, not "up to the first blank line": a blank line near the top would hide a later Engine/Role.
  const lines = String(text).replace(/\r\n/g, '\n').split('\n').slice(0, HEAD_LINES);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\*\*|__|`/g, '');
    for (const part of line.split('|')) {
      const field = cleanField(part);
      const m = /^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/.exec(field);
      if (!m) continue;
      const key = m[1].toLowerCase();
      if ((key === 'engine' || key === 'role' || key === 'engine-exception') && !Object.prototype.hasOwnProperty.call(found, key)) {
        found[key] = m[2].trim();
      }
    }
  }
  return found;
}

function opusImplBlock(toolName, toolInput) {
  if (!TOOLS.has(toolName) || !toolInput || typeof toolInput !== 'object') return null;
  const fields = headFields(briefText(toolName, toolInput));
  const engineHit = ENGINE_RE.test(String(fields.engine || '').trim())
    || ((toolName === 'Agent' || toolName === 'Task') && MODEL_RE.test(String(toolInput.model || '')));
  if (!engineHit) return null;
  const roleWord = String(fields.role || '').trim().split(/\s+/)[0].toLowerCase();
  const classHit = toolName === 'mcp__fleet__dispatch' && GUARD_CLASS.has(String(toolInput.class || ''));
  if (!classHit && !GUARD_ROLES.has(roleWord)) return null;
  const exc = fields['engine-exception'] || '';
  if (CARD_RE.test(exc) || CROCKFORD_RE.test(exc)) return null;
  return DENY;
}

module.exports = { opusImplBlock, DENY };
