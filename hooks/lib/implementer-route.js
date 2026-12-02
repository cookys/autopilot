'use strict';

// Pure logic for the implementer default route (applied by hooks/dispatch-model-guard.js).
const { headLines } = require('./brief-head.js');

const ROUTE_MARKER = 'Implementer-route: grok-4.7 (effort low) via scripts/dispatch-author.sh --runner grok';

const READ_ONLY_TYPES = new Set([
  'probe',
  'hands',
  'test-runner',
  'transcript-digest',
  'reviewer',
  'planner',
  'debugger',
  'explore',
  'plan',
  'web-fetch',
  'claude-code-guide',
]);

const ROLE_RE = /^Role:\s*([A-Za-z][\w-]*)/i;
const EXCEPTION_RE = /^Implementer-exception:[ \t]*\S/m;
const RUNNER_RE = /--runner[ =]grok\b/;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readRole(prompt) {
  const lines = headLines(prompt, 10);
  if (!Array.isArray(lines)) return null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (typeof line !== 'string') continue;
    const fields = line.split('|');
    for (let j = 0; j < fields.length; j++) {
      const match = fields[j].trim().match(ROLE_RE);
      if (match) return match[1].toLowerCase();
    }
  }
  return null;
}

function isReadOnlyType(subagentType) {
  if (typeof subagentType !== 'string') return false;
  const name = subagentType.trim().replace(/^autopilot:/i, '').toLowerCase();
  return READ_ONLY_TYPES.has(name);
}

function alreadyRouted(prompt) {
  if (prompt.indexOf(ROUTE_MARKER) !== -1) return true;
  return prompt.indexOf('dispatch-author.sh') !== -1
    && RUNNER_RE.test(prompt)
    && prompt.indexOf('grok-4.7') !== -1;
}

function routeBlock() {
  return [
    ROUTE_MARKER,
    'You are the foreman: do not write the code yourself. Have grok-4.7 (effort low) implement it with `scripts/dispatch-author.sh --runner grok --model grok-4.7 --effort low --fleet-task <this brief\'s Fleet-Task id> --prompt-file <brief file>` (resolve the script from the autopilot plugin root; see references/hetero-dispatch.md), then apply, test and review the result.',
    'If the rail refuses (e.g. a precondition) twice, write the code yourself and say so in your report.',
    'The final report states whether grok wrote the code.',
    '(To opt out, the dispatcher adds a line starting with "Implementer-exception:" followed by a reason, e.g. 3D/visual work that uses other engines.)',
  ].join('\n');
}

function implementerRoute(toolInput) {
  try {
    if (!isPlainObject(toolInput)) return null;
    const prompt = toolInput.prompt;
    if (typeof prompt !== 'string' || prompt.length === 0) return null;
    const role = readRole(prompt);
    if (role !== 'implementer' && role !== 'author') return null;
    if (isReadOnlyType(toolInput.subagent_type)) return null;
    if (EXCEPTION_RE.test(prompt)) return null;
    if (alreadyRouted(prompt)) return null;
    return Object.assign({}, toolInput, {
      model: 'sonnet',
      prompt: prompt + '\n\n' + routeBlock(),
    });
  } catch (err) {
    return null;
  }
}

module.exports = { implementerRoute, ROUTE_MARKER };
