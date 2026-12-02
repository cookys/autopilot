'use strict';

// Logic for the implementer default route (applied by hooks/dispatch-model-guard.js).
// Reads only: the session-mode markers and the git toplevel of the dispatch cwd.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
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
const RUNNER_RE = /--runner\b/;
const SETS_MANAGED_MARKER_RE = /session-mode(?:\.js)?\s+set\s+--level\s+l[56]\b/;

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

// Already routed, or the brief names its own runner route.
function alreadyRouted(prompt) {
  if (prompt.indexOf(ROUTE_MARKER) !== -1) return true;
  if (prompt.indexOf('dispatch-hetero.sh') !== -1) return true;
  return prompt.indexOf('dispatch-author.sh') !== -1 && RUNNER_RE.test(prompt);
}

// Same judgement as check_session_mode_gate in scripts/dispatch-author.sh, which refuses the
// non-strict call this route asks for. Never removes a marker.
function managedMarkerActive(cwd, env) {
  const dir = env.AUTOPILOT_SESSION_MODE_DIR || path.join(env.HOME || '', '.autopilot', 'session-mode');
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return false;
  }
  if (names.length === 0) return false;
  const git = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env, timeout: 5000 });
  if (git.status !== 0) return false;
  const root = fs.realpathSync(git.stdout.trim());
  return names.some((name) => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      return Date.parse(data.expires_at) > Date.now()
        && (data.level === 'l5' || data.level === 'l6')
        && path.resolve(String(data.repo_root || '')) === root;
    } catch {
      return false; // malformed marker: ignored, as the rail does
    }
  });
}

// The brief will run on sonnet, so its Engine: header says so.
function withSonnetHeader(prompt) {
  const lines = prompt.split('\n');
  const i = lines.slice(0, 10).findIndex((line) => /^Engine:/.test(line));
  if (i !== -1) lines[i] = lines[i].replace(/^(Engine:[ \t]*)[^\s|]+/, (all, head) => `${head}sonnet`);
  return lines.join('\n');
}

function routeBlock() {
  return [
    ROUTE_MARKER,
    'You are the foreman: grok-4.7 (effort low) writes the code. Do not re-delegate this task through another Agent dispatch.',
    'grok runs read-only in an empty directory and only returns text: it cannot see or edit the repo. Write a separate prompt file, without this routing block, containing the task and the file contents it needs.',
    'Run `scripts/dispatch-author.sh --runner grok --model grok-4.7 --effort low --fleet-task <this brief\'s Fleet-Task id> --prompt-file <that prompt file>` (resolve the script from the autopilot plugin root; see references/hetero-dispatch.md), then apply the returned text, test and review it yourself.',
    'If the rail refuses (e.g. a precondition) twice, write the code yourself and say so in your report.',
    'The final report states whether grok wrote the code.',
    '(To opt out, the dispatcher adds a line starting with "Implementer-exception:" followed by a reason, e.g. 3D/visual work that uses other engines.)',
  ].join('\n');
}

function implementerRoute(toolInput, { cwd = null, env = process.env } = {}) {
  try {
    if (!isPlainObject(toolInput)) return null;
    const prompt = toolInput.prompt;
    if (typeof prompt !== 'string' || prompt.length === 0) return null;
    const role = readRole(prompt);
    if (role !== 'implementer' && role !== 'author') return null;
    if (isReadOnlyType(toolInput.subagent_type)) return null;
    if (EXCEPTION_RE.test(prompt)) return null;
    if (alreadyRouted(prompt)) return null;
    if (SETS_MANAGED_MARKER_RE.test(prompt)) return null;
    if (cwd && managedMarkerActive(cwd, env)) return null;
    return Object.assign({}, toolInput, {
      model: 'sonnet',
      prompt: withSonnetHeader(prompt) + '\n\n' + routeBlock(),
    });
  } catch (err) {
    return null;
  }
}

module.exports = { implementerRoute, ROUTE_MARKER };
