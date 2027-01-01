'use strict';

// Logic for the implementer default route (applied by hooks/dispatch-model-guard.js).
// The engine comes from ./implementer-pick.js (pool readings); this file also reads the
// session-mode markers and the git toplevel of the dispatch cwd.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { headLines } = require('./brief-head.js');
const { pickImplementer } = require('./implementer-pick.js');

const ROUTE_MARKER = 'Implementer-route:';
const ROUTED_RE = /^Implementer-route: /m;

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
  if (ROUTED_RE.test(prompt)) return true;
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

// Lane for the data-class gate: the brief's Lane field, else AUTOPILOT_LANE, else the
// ~/projects/<repo>[-dev] directory of the dispatch cwd. None = unregistered = private.
function readLane(prompt, cwd, env) {
  for (const line of headLines(prompt, 10)) {
    for (const field of String(line).split('|')) {
      const match = field.trim().match(/^Lane:\s*([A-Za-z0-9][\w.-]*)/);
      if (match) return match[1];
    }
  }
  if (env.AUTOPILOT_LANE) return env.AUTOPILOT_LANE.trim();
  const dir = /\/projects\/([a-z0-9][a-z0-9._-]*?)(?:-dev)?(?:\/|$)/.exec(cwd || '');
  return dir ? dir[1] : '';
}

const OPT_OUT = '(To opt out, the dispatcher adds a line starting with "Implementer-exception:" followed by a reason, e.g. 3D/visual work that uses other engines.)';

function routeBlock({ engine, reason }) {
  if (!engine) {
    return [
      `${ROUTE_MARKER} sonnet (FALLBACK: no pool engine has readable headroom)`,
      `Implementer-route-reason: ${reason}`,
      'Write the code yourself. Do not re-delegate this task through another Agent dispatch. Say in your report that this was the sonnet fallback and repeat the reason.',
      OPT_OUT,
    ].join('\n');
  }
  const { runner, model, effort } = engine;
  const effortArg = effort ? ` --effort ${effort}` : '';
  return [
    `${ROUTE_MARKER} ${model}${effort ? ` (effort ${effort})` : ''} via scripts/dispatch-author.sh --runner ${runner}`,
    `Implementer-route-reason: ${reason}`,
    `You are the foreman: ${model} writes the code. Do not re-delegate this task through another Agent dispatch.`,
    `${runner} runs read-only on this rail and only returns text: it cannot edit the repo, so treat it as running in an empty directory that cannot see the repo. Write a separate prompt file, without this routing block, containing the task and the file contents it needs.`,
    `Run \`scripts/dispatch-author.sh --runner ${runner} --model ${model}${effortArg} --fleet-task <this brief's Fleet-Task id> --prompt-file <that prompt file>\` (resolve the script from the autopilot plugin root; see references/hetero-dispatch.md), then apply the returned text, test and review it yourself.`,
    'If the rail refuses (e.g. a precondition) twice, write the code yourself and say so in your report.',
    `The final report states whether ${model} wrote the code.`,
    OPT_OUT,
  ].join('\n');
}

// Returns the rewritten tool_input, or null. The non-enumerable `route` property carries the
// choice for the hook's advisory and ledger row and never reaches updatedInput.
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
    const picked = pickImplementer({ lane: readLane(prompt, cwd, env), env });
    const routed = Object.assign({}, toolInput, {
      model: 'sonnet',
      prompt: withSonnetHeader(prompt) + '\n\n' + routeBlock(picked),
    });
    return Object.defineProperty(routed, 'route', { value: picked });
  } catch (err) {
    return null;
  }
}

module.exports = { implementerRoute, readLane, ROUTE_MARKER };
