#!/usr/bin/env node
/**
 * dispatch-model-guard — PreToolUse/Task|Agent [default-on since v2.35.15; opt-in before]
 * Intercepts subagent dispatch. Default mode `remind` (v2.36.9; was `ask`): when the
 * dispatch would land on a guarded expensive engine (default: fable) it returns
 * permissionDecision: "deny" whose reason REMINDS the dispatching agent and hands the
 * decision back to it — re-dispatch with a cheaper model, or keep the engine and mark the
 * Engine header `(intentional: <why>)`, which the guard then allows silently. No human
 * dialog either way (owner ruling 2026-09-06: the ask dialog blocked the session; the
 * agent should judge). Worker-level default (2026-11, was "deny" in v2.36.2): when `model`
 * is omitted the role file for the `subagent_type` is consulted first (project,
 * then user-level `$CLAUDE_CONFIG_DIR/agents` / `$HOME/.claude/agents`, then the
 * plugin `agents/`); a `model:` there is used as-is, and only when no role file
 * declares one is the dispatch ALLOWED and rewritten via
 * `hookSpecificOutput.updatedInput` to model "sonnet" (every other tool_input
 * field verbatim), with one advisory line `沒填 model、角色檔也沒寫 → 換成 sonnet（預設
 * worker 等級）` (stderr + additionalContext + top-level `systemMessage`) — a
 * subagent that does not name a model runs at worker level; local or non-Claude
 * seats inherit their main model instead. `mode: ask`
 * opts back into the interactive dialog for guarded engines.
 * An opus/fable dispatch (any alias the cost-line normaliser recognises, see
 * isOpusFableModel) is allowed on that model only when the brief's first 8 lines carry a
 * non-empty `Model-Reason: <why>` line; when that is the only thing missing the dispatch
 * is allowed with `model` rewritten to "sonnet" via hookSpecificOutput.updatedInput (every
 * other tool_input field verbatim) plus one advisory line in the change-line shape
 * `原本 <原模型> → 換成 sonnet（缺 Model-Reason）；真的需要 <原模型> 就在前 8 行加 Model-Reason: <原因> 重派`
 * (stderr + additionalContext + top-level `systemMessage`). Any
 * other pending deny reason still denies the whole dispatch; non-Claude chairs are never
 * downgraded to sonnet, and mode: ask and mode: warn are unchanged. The Model-Reason line also
 * acknowledges the guarded-engine check (like `(intentional: …)` — which alone no longer
 * suffices for opus/fable). Every opus/fable dispatch that reaches that gate appends one
 * JSONL line {ts, session, lane, model, reason|null, allowed[, downgraded]} to
 * ${AUTOPILOT_STATE_DIR:-$HOME/.local/state/autopilot}/brain-tier-dispatch.jsonl
 * (fail-open on write; read by scripts/brain-tier-report.js for the PM's daily report).
 * 操作員 2026-12-19 PM msg 01MA83P46J：sonnet 實作/工頭放行；fable/opus 照舊
 * Non-sonnet implementer/author briefs are also rewritten to the sonnet-foreman + pool-picked engine route
 * (lib/implementer-route.js, lib/implementer-pick.js; opt out per brief with `Implementer-exception: <reason>`).
 * Guards expensive engines during implementation dispatches (default: fable,opus via guarded_models_implementing).
 *
 * Headless (`claude -p`) behavior — verified 2026-09-04 on CC 2.1.259, both with and
 * without --dangerously-skip-permissions: an "ask" from a PreToolUse hook does NOT wedge
 * the run; CC turns it into an immediate is_error tool_result carrying
 * permissionDecisionReason, so the model sees why and can re-dispatch with `model:`
 * (reviewer repro: the model may retry the same denied call ~4 times first, so an
 * omitted model: still costs a few turns — a refusal, not a wedge).
 * No headless downgrade to "deny" is needed (BACKLOG entry closed on that evidence).
 * Signal, if ever needed: CLAUDE_CODE_ENTRYPOINT is `sdk-cli` under -p vs `cli`
 * interactive (observed, undocumented).
 *
 * Fail-open on unreadable payloads / internal errors (spend control, not a
 * security boundary). Config: DISPATCH_GUARD_CONFIG_OVERRIDE or
 * <cwd>/.claude/dispatch-guard-config.md (see project-config-template/).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  BRIEF_HEADER_TEMPLATE,
  REPORT_CAP_RULE,
  LANE_RE,
  hasBriefLane,
  briefSizeFromHead,
  hasValidUsedBy,
  hasStagesHeader,
  stagesLineForSize,
  costLineFor,
  isOpusFableModel,
} = require('./lib/brief-header-template.js');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('dispatch-model-guard', module);
const { BRIEF_HEAD_WINDOW, headLines } = require('./lib/brief-head.js');
const { gateHint } = require('./lib/gate-hint.js');
const { record: recordHookLog, callFields } = require('./_shared/hook-log');
const { isPmConsole } = require('./_shared/pm-console.js');
const { findTaskId } = require('../scripts/lib/fleet-task-ref.js');
// The parsed payload, kept for the hook-log line (tool name).
let hookLogPayload = null;
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { ensurePrivateDir } = require('../scripts/lib/runtime-paths.js');
const { stateDir } = require('../scripts/lib/state-dir.js');
const { SEEN_AT_FRESH_MS } = require('../scripts/lib/pace-reading.js');
const { normalizeRow: normalizeUsageRow, appendRow: appendUsageRow, seatFromEnv, taskFromText, agentEntry } = require('../scripts/lib/dispatch-usage.js');
const { memberFor } = require('../scripts/lib/event-attribution.js');
const { checkLane, loadPolicy, loadLanes } = require('../scripts/lib/data-class-policy.js');
const { implementerRoute, readLane } = require('./lib/implementer-route.js');
const { advise: adviseRoute } = require('../scripts/lib/route-fallback.js');
const { chairIsClaude, inheritForNonClaudeChair } = require('./lib/chair.js');
const { lookup: routeLookup, describe: routeDescribe, implRole } = require('../scripts/lib/route-table.js');
const { checkLaneStrict } = require('../scripts/lib/data-class-policy.js');
// default-on since v2.35.15 (was opt-in). Opt out: AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=off
// (or `- mode: off` in .claude/dispatch-guard-config.md). Set AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn
// to downgrade overloaded-Claude mechanical blocks to warnings. The 2026-09-04 cuda quota digest:
// subagents inherited the session's [1m] Fable model because nothing asked.
if (process.env.AUTOPILOT_DISPATCH_MODEL_GUARD_MODE === 'off') process.exit(0);

// BL-0017 (c): a brief that sets an l5/l6 marker AND names a non-strict dispatch rail burns foreman
// budget on a refusal. Advisory only (never blocks); the line is the same one session-mode.js prints
// (hooks/tests/blocked-dispatch-guidance.test.sh pins them equal).
const MASK_LINE = 'To run a non-strict dispatch in this session, prefix that one command with: AUTOPILOT_SESSION_MODE_DIR=$(mktemp -d)';
function mainSeatIsNonClaude() {
  // Named keys only. A default of the whole process.env is a counted hand-over of the account token.
  const model = process.env.ANTHROPIC_MODEL;
  const sonnet = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  const sub = process.env.CLAUDE_CODE_SUBAGENT_MODEL;
  if ([model, sonnet, sub].some(v => v && !/claude|sonnet|opus|haiku|fable/i.test(v))) return true;
  // A Claude main model, or AUTOPILOT_CHAIR_FAMILY=claude, is a Claude seat even behind a
  // local proxy. Subagent or default-sonnet model alone is not a declaration.
  if (model) return false;
  if (String(process.env.AUTOPILOT_CHAIR_FAMILY || '').trim().toLowerCase() === 'claude') return false;
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base) return false;
  try {
    const host = new URL(base).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host === '::1') return true;
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts;
    return a === 127 || a === 10 || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
  } catch {
    return false;
  }
}
// Claude-family model names (alias or full id) that a local/non-Claude seat cannot run:
// agents/*.md frontmatter or an explicit model: of one of these must not pin the subagent.
// Aliases match EXACTLY — a local model merely NAMED like one (sonnet-local) is not Claude;
// full Claude ids carry the claude- prefix (same convention as checkOverloadedClaudeMechanical).
function isClaudeFamilyModel(m) {
  const s = String(m || '').trim().toLowerCase();
  return s === 'sonnet' || s === 'opus' || s === 'haiku' || s === 'fable' || s.startsWith('claude-');
}
const SETS_MANAGED_MARKER_RE = /session-mode(?:\.js)?\s+set\s+--level\s+l[56]\b/;
// Rails the l5/l6 marker refuses unless strict: dispatch-author (and dispatch-consult /
// dispatch-plan-review, which ride it). `--strict-contract` on the same line marks a strict call.
const NON_STRICT_RAIL_RE = /^(?!.*--strict-contract).*\bdispatch-(?:author|consult|plan-review)(?:\.sh|\.js)?\b/m;
// BL-0141: warn only when a marker line comes BEFORE a non-strict rail line (the marker refuses the
// rail only once it is set). A brief that dispatches first and sets the marker after is the advised fix.
function markerPrecedesNonStrictRail(prompt) {
  const markerAt = new RegExp(SETS_MANAGED_MARKER_RE.source, 'g');
  const railAt = new RegExp(NON_STRICT_RAIL_RE.source, 'gm');
  const firstMarker = markerAt.exec(prompt);
  if (!firstMarker) return false;
  let rail;
  while ((rail = railAt.exec(prompt)) !== null) {
    // The match starts at the line start (and greedily runs to the last dispatch token on it), so
    // locate the dispatch token itself; a same-line "marker ... dispatch" must still count.
    const tokenAt = rail.index + rail[0].lastIndexOf('dispatch-');
    if (tokenAt > firstMarker.index) return true;
  }
  return false;
}
function briefLintWarning(prompt) {
  if (!markerPrecedesNonStrictRail(prompt)) return '';
  return 'dispatch-model-guard: this brief sets an l5/l6 session-mode marker AND runs a non-strict dispatch '
    + '(dispatch-author/consult/plan-review) - the marker refuses it with precondition_failed and the foreman burns '
    + 'budget on the refusal. Set the marker AFTER those dispatches, or mask it for that command. ' + MASK_LINE;
}

const DEFAULTS = {
  guarded_models: ['fable'],
  guarded_models_implementing: ['fable', 'opus'],
  brief_size_used_by: 'warn', // D8b: warn by default; deny only after the PM flips it
  mode: 'remind', // v2.36.9: was 'ask' — remind the agent, never open a dialog
};

function parseConfigText(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*-\s*([A-Za-z0-9_]+)\s*:\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2];
  }
  return out;
}

function loadConfig(cwd) {
  const candidates = [];
  if (process.env.DISPATCH_GUARD_CONFIG_OVERRIDE) {
    candidates.push(process.env.DISPATCH_GUARD_CONFIG_OVERRIDE);
  }
  if (cwd) {
    candidates.push(path.join(cwd, '.claude', 'dispatch-guard-config.md'));
  }

  let raw = null;
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) {
        raw = fs.readFileSync(p, 'utf8');
        break;
      }
    } catch {
      // try next candidate
    }
  }

  const parsed = raw ? parseConfigText(raw) : {};

  // guarded_models: comma-separated tokens; empty/garbage → default
  let guarded = DEFAULTS.guarded_models;
  if (Object.prototype.hasOwnProperty.call(parsed, 'guarded_models')) {
    const tokens = String(parsed.guarded_models || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    guarded = tokens.length ? tokens : DEFAULTS.guarded_models;
  }

  // guarded_models_implementing: comma-separated tokens; empty/garbage → default
  let guardedImplementing = DEFAULTS.guarded_models_implementing;
  if (Object.prototype.hasOwnProperty.call(parsed, 'guarded_models_implementing')) {
    const tokens = String(parsed.guarded_models_implementing || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    guardedImplementing = tokens.length ? tokens : DEFAULTS.guarded_models_implementing;
  }

  // brief_size_used_by: warn | deny; default warn (deny only after the PM flips it)
  let briefSizeUsedBy = DEFAULTS.brief_size_used_by;
  if (Object.prototype.hasOwnProperty.call(parsed, 'brief_size_used_by')) {
    const v = String(parsed.brief_size_used_by || '').trim().toLowerCase();
    briefSizeUsedBy = (v === 'warn' || v === 'deny') ? v : 'warn';
  }

  // mode: remind | ask | warn | off; garbage → remind (fail-closed, no dialog)
  let mode = DEFAULTS.mode;
  if (Object.prototype.hasOwnProperty.call(parsed, 'mode')) {
    const v = String(parsed.mode || '').trim().toLowerCase();
    mode = (v === 'remind' || v === 'ask' || v === 'warn' || v === 'off') ? v : 'remind';
  }

  return {
    guarded_models: guarded,
    guarded_models_implementing: guardedImplementing,
    brief_size_used_by: briefSizeUsedBy,
    mode,
  };
}

const denials = [];

function flushDenials() {
  if (denials.length === 0) return;
  const reason = denials.length === 1
    ? denials[0]
    : `${denials.length} 個問題一次列齊，全部修好再送：\n${denials.map((r, i) => `${i + 1}. ${r}`).join('\n')}`;
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exit(0);
}

function emitAsk(reason) {
  flushDenials();
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'ask',
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exit(0);
}

function emitDeny(reason) {
  denials.push(reason);
}

// The agent acknowledges an expensive dispatch by marking the Engine header, e.g.
// `Engine: fable (intentional: plan-mode critique needs the strongest reader)`.
const INTENTIONAL_RE = /\(intentional\b[^)]*\)/i;

function handleGuard(reason, mode, { acknowledged = false, onAllow = null } = {}) {
  if (mode === 'warn') {
    flushDenials();
    process.stderr.write(reason + '\n');
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: reason,
      },
    })}\n`);
    process.exit(0);
  }
  if (mode === 'ask') {
    emitAsk(reason);
  }
  // mode === 'remind' (default since v2.36.9): the decision belongs to the dispatching
  // agent, not to a human dialog. An acknowledged dispatch proceeds silently (stderr
  // note only); an unacknowledged one is denied with the reminder and the two legal
  // re-dispatches spelled out.
  if (acknowledged) {
    flushDenials();
    process.stderr.write(reason + ' — acknowledged as intentional, allowing\n');
    if (typeof onAllow === 'function') onAllow();
    process.exit(0);
  }
  emitDeny(
    reason
    + '. Your call: re-dispatch with a cheaper model (scripts/resolve-dispatch.sh --role <role>), '
    + 'or keep this engine and mark line 1 "Engine: <model> (intentional: <why>)" to proceed without a dialog',
  );
}

function parseFrontmatterField(markdown, field) {
  const m = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return '';
  const line = m[1].match(new RegExp(`^\\s*${field}\\s*:\\s*(.+?)\\s*$`, 'm'));
  if (!line) return '';
  let val = line[1].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  } else {
    val = val.replace(/\s+#.*$/, '').trim();
  }
  return val;
}

function parseFrontmatterModel(markdown) {
  return parseFrontmatterField(markdown, 'model');
}

function parseFrontmatterName(markdown) {
  return parseFrontmatterField(markdown, 'name');
}

function readAgentFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null; // fail-open: unreadable file counts as absent
  }
}

// Look in one agents directory: the same-name file first (used as-is when it has no
// `name` field or its name matches), otherwise every *.md (capped at 200) for a
// frontmatter `name` equal to the requested role name.
function findAgentInDir(dir, agentName) {
  const sameNamePath = path.join(dir, `${agentName}.md`);
  const sameName = readAgentFile(sameNamePath);
  if (sameName !== null) {
    const name = parseFrontmatterName(sameName);
    if (!name || name === agentName) {
      return { found: true, model: parseFrontmatterModel(sameName) };
    }
  }
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort().slice(0, 200);
  } catch {
    return { found: false, model: '' };
  }
  for (const entry of entries) {
    if (entry === `${agentName}.md`) continue;
    const content = readAgentFile(path.join(dir, entry));
    if (content !== null && parseFrontmatterName(content) === agentName) {
      return { found: true, model: parseFrontmatterModel(content) };
    }
  }
  return { found: false, model: '' };
}

// Ancestors of cwd up to (and including) the repo root — the first directory
// containing `.git`. Without any `.git`, only cwd itself.
function ancestorDirs(cwd) {
  const start = path.resolve(cwd);
  const dirs = [];
  let cur = start;
  for (;;) {
    dirs.push(cur);
    let isRoot = false;
    try { isRoot = fs.existsSync(path.join(cur, '.git')); } catch { /* fail-open */ }
    if (isRoot) return dirs;
    const parent = path.dirname(cur);
    if (parent === cur) return [start];
    cur = parent;
  }
}

function resolveAgentFrontmatterModel(subagentType, cwd, env = process.env) {
  const rawType = String(subagentType || '').trim();
  if (!rawType) return { model: '', found: false, searchable: false };
  const agentName = rawType.includes(':') ? rawType.split(':').pop().trim() : rawType;
  if (!agentName || /[\\/]/.test(agentName) || agentName === '.' || agentName === '..') {
    return { model: '', found: false, searchable: false, unsafe: true };
  }
  const dirs = [];
  if (cwd) {
    for (const ancestor of ancestorDirs(cwd)) {
      dirs.push(path.join(ancestor, '.claude', 'agents'));
      dirs.push(path.join(ancestor, 'agents'));
    }
  }
  // User-level agents ($CLAUDE_CONFIG_DIR/agents, else $HOME/.claude/agents) sit
  // above the plugin's own agents/ but below project-level ones, matching
  // Claude Code's agent precedence: a user role file wins over a plugin one.
  const configDir = String(env.CLAUDE_CONFIG_DIR || '').trim() || path.join(String(env.HOME || os.homedir()), '.claude');
  dirs.push(path.join(configDir, 'agents'));
  const pluginRoot = path.resolve(__dirname, '..');
  dirs.push(path.join(pluginRoot, 'agents'));

  let found = false;
  for (const dir of dirs) {
    const hit = findAgentInDir(dir, agentName);
    if (hit.found) {
      // First matching file wins, even without a model: do not keep searching up.
      return { model: hit.model, found: true, searchable: true };
    }
  }
  return { model: '', found, searchable: true };
}

const CLAUDE_WORKER_AGENT_GATE = 'claude-worker-agent-block';
// The worker-role deny (claude-worker-agent-block) is gone (operator ruling 2026-12-19, fleet
// 01MA7R9VKDB3BBTVEJJW4R13CZ): worker Roles on the Claude Agent tool pass this hook; the other
// checks (engine header, cost line, Fleet-Task, mechanical reroute, overloaded Claude pool)
// still run untouched. What remains here: the executor conditional gate — Role executor is
// allowed only with a valid brief (one Fleet-Task, one host Lane, the no-repo-edit line, a
// registered go approval). The gate id stays in gate-modes.json because the executor deny
// below still names it.

function briefRole(prompt) {
  const lines = String(prompt || '').split('\n').slice(0, 12);
  for (const line of lines) {
    const m = line.match(/(?:^|\|)\s*Role:\s*([A-Za-z][\w-]*)/i);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

// Executor conditional gate (hooks/gate-modes.json, incident 01M9G8HYGK5QMZEYGHQC4Q681A family):
// Role executor is allowed only with a valid brief — one Fleet-Task, one host Lane, the
// no-repo-edit line, and a registered go approval. The worker-role deny that used to live here
// (claude-worker-agent-block) is gone; every other Role passes this gate.
function applyExecutorGate(toolName, toolInput) {
  if (toolName !== 'Agent' && toolName !== 'Task') return;
  const { gateMode } = require('./lib/gate-mode.js');
  if (gateMode(CLAUDE_WORKER_AGENT_GATE) === 'off') return;
  if (!toolInput || typeof toolInput !== 'object') toolInput = {};
  const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  const role = briefRole(prompt);
  if (role !== 'executor') return;
  const missing = [];
  const tasks = [...prompt.matchAll(/^Fleet-Task:[ \t]*(.*)$/gim)];
  const taskId = tasks.length === 1 ? tasks[0][1].trim() : '';
  const validTask = tasks.length === 1 && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(taskId);
  if (!validTask) missing.push('exactly one valid Fleet-Task');
  const lanes = [...prompt.matchAll(/^Lane:[ \t]*(.*)$/gim)];
  if (lanes.length !== 1 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(lanes[0][1].trim())) missing.push('Lane must name exactly one host');
  if (!/^Do not modify repository files\.$/im.test(prompt)) missing.push('brief must include: Do not modify repository files.');
  if (validTask) {
    try {
      const result = spawnSync('fleet', ['task', 'approvals', taskId, '--json'], { encoding: 'utf8', timeout: 10000 });
      const approvals = result.status === 0 && !result.error ? JSON.parse(result.stdout).approvals : null;
      if (!Array.isArray(approvals) || !approvals.length) missing.push('registered go approval');
      else {
        let seat = String(process.env.AUTOPILOT_SEAT || '').trim();
        if (!seat && process.env.FLEET_SEAT && approvals.some(a => a && Array.isArray(a.executors) && a.executors.length)) {
          try {
            const identity = spawnSync('fleet', ['whoami', '--json'], { encoding: 'utf8', timeout: 10000 });
            if (identity.status === 0 && !identity.error) {
              const { namespace, courier } = JSON.parse(identity.stdout);
              if (typeof namespace === 'string' && namespace && typeof courier === 'string' && courier) {
                seat = `${namespace}/${courier}/${process.env.FLEET_SEAT}`;
              }
            }
          } catch { /* An unresolved seat must not grant executor approval. */ }
        }
        if (!approvals.some(a => a && (a.executors === undefined || (Array.isArray(a.executors) && (a.executors.length === 0 || (seat && a.executors.includes(seat))))))) missing.push('go approval for dispatching seat');
      }
    } catch { missing.push('registered go approval (lookup failed)'); }
  }
  if (missing.length) {
    emitDeny(`dispatch-model-guard: ${CLAUDE_WORKER_AGENT_GATE} executor denied: missing or invalid ${missing.join('; ')}`);
    flushDenials();
    return; // fail closed even if flushDenials() ever stops exiting in non-blocking modes
  }
  process.stderr.write('dispatch-model-guard: executor allowed; orchestrator-edit-gate intercepts its repo Edit/Write/NotebookEdit while active (l4–l6 marker + gate enabled); the brief restriction always applies.\n');
}

function engineTokenFromPrompt(prompt) {
  let firstLine = null;
  for (const line of String(prompt || '').split('\n')) {
    if (line.trim().length > 0) {
      firstLine = line;
      break;
    }
  }
  if (firstLine === null) return '';
  const m = firstLine.match(/^Engine:\s*(\S+)/);
  return m ? m[1] : '';
}

// The PM Console Fleet-Task admission gate (checkPmFleetTask / resolvePmGate) was removed on PM
// ruling 2026-12-19 (01MA7Q5280E081C83MCY7SBA7E): the block stats showed it pure cost. The
// seat/readonly rules below are untouched.

const MECHANICAL_ROLES = new Set([
  'mechanical', 'inventory', 'format', 'formatting',
  'log', 'logs', 'log-reading', 'stats', 'statistics',
  'docs', 'doc', 'test-run', 'lint',
]);
const MECHANICAL_READONLY_ROLES = new Set([
  'log', 'logs', 'log-reading', 'stats', 'statistics', 'inventory',
]);
const READONLY_ROLES = new Set([
  'reviewer', 'researcher', 'auditor', 'explorer', 'reader', 'analyst', 'inspector', 'scout',
  ...MECHANICAL_READONLY_ROLES,
]);

// autopilot:implementer is general-purpose without Skill/Agent: the same two checks apply to it.
const WRITE_CAPABLE_TYPES = new Set(['general-purpose', 'autopilot:implementer', 'implementer']);

// Read-only Role on a write-capable subagent_type: it can change files, so
// read-only work should use a read-only type instead. AUTOPILOT_READONLY_ROLE_GUARD=shadow
// (default; logs only) | enforce (deny, reason names the type to use) | off.
// Precedence: mechanicalReroute runs first and, when it matches (Role: stats|logs|inventory on a
// PM/lead seat), governs the decision. Roles that mechanicalReroute owns (MECHANICAL_ROLES) are
// therefore never denied here, only logged with precedence=mechanical_reroute.
const READONLY_ROLE_TYPE = Object.freeze({
  reviewer: 'autopilot:reviewer', auditor: 'autopilot:reviewer',
  researcher: 'Explore', explorer: 'Explore', reader: 'Explore', scout: 'Explore',
  analyst: 'autopilot:probe', inspector: 'autopilot:probe',
  log: 'autopilot:hands', logs: 'autopilot:hands', 'log-reading': 'autopilot:hands',
  stats: 'autopilot:hands', statistics: 'autopilot:hands', inventory: 'autopilot:hands',
});

function checkReadonlyRoleShadow(toolInput, prompt) {
  const modeRaw = String(process.env.AUTOPILOT_READONLY_ROLE_GUARD || 'shadow').trim().toLowerCase();
  const mode = (modeRaw === 'off' || modeRaw === 'shadow' || modeRaw === 'enforce') ? modeRaw : 'shadow';
  if (mode === 'off') return;
  let matchedRole = '';
  let fields = [];
  let head = [];
  const subagentType = String(toolInput.subagent_type || '').trim();
  try {
    if (!WRITE_CAPABLE_TYPES.has(subagentType)) return;

    head = headLines(prompt, 6);
    fields = head.flatMap((line) => line.split('|').map((f) => f.trim()));
    for (const field of fields) {
      const m = field.match(/^Role:\s*([A-Za-z][\w-]*)/i);
      if (m) {
        const candidate = m[1].toLowerCase();
        if (READONLY_ROLES.has(candidate)) matchedRole = candidate;
        break;
      }
    }
    if (!matchedRole) return;

    const mechanicalConflict = MECHANICAL_ROLES.has(matchedRole);
    const entry = {
      ts: new Date().toISOString(),
      hook: 'dispatch-model-guard',
      subagent_type: subagentType,
      model: String(toolInput.model || '').trim().toLowerCase(),
      role: matchedRole,
      would_action: 'exempt_readonly_role',
      ...(mechanicalConflict ? { precedence: 'mechanical_reroute' } : {}),
    };
    const laneField = fields.find((f) => /^Lane:\s*\S/i.test(f));
    if (laneField) entry.Lane = laneField.replace(/^Lane:\s*/i, '').trim().slice(0, 120);
    const taskId = findTaskId(head.join('\n'));
    if (taskId) entry['Fleet-Task'] = taskId;

    const ensured = ensurePrivateDir(stateDir(process.env));
    if (ensured.ok) {
      fs.appendFileSync(path.join(ensured.path, 'readonly-role-shadow.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
    }
  } catch {
    // fail-open on shadow log write errors
  }
  if (!matchedRole) return;
  const enforcing = mode === 'enforce' && !MECHANICAL_ROLES.has(matchedRole);
  // Skipped once a denial is pending: record() exits 1 on an unwritable log, which would drop that denial.
  if (denials.length === 0) {
    recordHookLog({
      hook: 'dispatch-model-guard', rule: 'readonly-role-general-purpose',
      decision: enforcing ? 'block' : 'warn', intercepted: enforcing,
      ...callFields(hookLogPayload),
    });
  }
  if (!enforcing) return;
  const useType = READONLY_ROLE_TYPE[matchedRole] || 'autopilot:probe';
  emitDeny(
    `dispatch-model-guard: Role: ${matchedRole} is read-only work but subagent_type is ${subagentType} (write tools). Re-dispatch with subagent_type: ${useType}.`
    + gateHint(`subagent_type 改成 ${useType}（唯讀型別）；確需寫檔才把 Role 改成 implementer 等寫入角色；暫時關閉設 AUTOPILOT_READONLY_ROLE_GUARD=shadow`, 'hooks/README.md')
  );
}

// Never break a normal Agent call: any throw inside the reroute check allows.
function checkMechanicalReroute(input, toolInput, prompt) {
  try { mechanicalReroute(input, toolInput, prompt); } catch { /* fail-open */ }
}


function mechanicalReroute(input, toolInput, prompt) {
  const modeRaw = String(process.env.AUTOPILOT_MECHANICAL_REROUTE || 'enforce').trim().toLowerCase();
  const mode = (modeRaw === 'off' || modeRaw === 'shadow' || modeRaw === 'enforce') ? modeRaw : 'enforce';
  if (mode === 'off') return;

  const envSeat = String(process.env.AUTOPILOT_SEAT_ROLE || '').trim().toLowerCase();
  let seat = '';
  let seatSource = '';
  if (envSeat === 'pm' || envSeat === 'lead') {
    seat = envSeat;
    seatSource = 'env';
  } else if (isPmConsole(input)) {
    seat = 'pm';
    seatSource = 'console';
  } else {
    const fleetSeat = resolveFleetSeat(input);
    if (fleetSeat && fleetSeat !== 'other') {
      seat = fleetSeat;
      seatSource = 'fleet';
    }
  }
  if (!seat) return;

  const subagentType = String(toolInput.subagent_type || '').trim();
  const model = String(toolInput.model || '').trim().toLowerCase();
  const typeMatch = subagentType === '' || WRITE_CAPABLE_TYPES.has(subagentType) || subagentType === 'Explore';
  const modelMatch = model === 'haiku' || model === 'sonnet';
  if (!typeMatch && !modelMatch) return;

  const head = headLines(prompt, 6);
  const fields = head.flatMap((line) => line.split('|').map((f) => f.trim()));
  let matchedRole = '';
  for (const field of fields) {
    const m = field.match(/^Role:\s*([A-Za-z][\w-]*)/i);
    if (m) {
      const candidate = m[1].toLowerCase();
      if (MECHANICAL_ROLES.has(candidate)) {
        matchedRole = candidate;
      }
      break;
    }
  }
  if (!matchedRole) return;

  const engineField = fields.find((f) => /^Engine:/i.test(f)) || '';
  const intentional = /\(intentional:\s*[^)]+\)/i.test(engineField);
  // Overrides: keep the mechanical Role line and add `Role: implementer`, or mark the Engine line intentional.
  const override = fields.some((f) => /^Role:\s*implementer(?![\w-])/i.test(f))
    ? 'role-implementer'
    : (intentional ? 'intentional' : '');

  // Shadow logs every match; enforce logs only the overrides (one row each).
  if (mode === 'shadow' || override) {
    const entry = {
      ts: new Date().toISOString(),
      seat,
      seat_source: seatSource,
      subagent_type: subagentType,
      model,
      role: matchedRole,
    };
    const laneField = fields.find((f) => /^Lane:\s*\S/i.test(f));
    if (laneField) entry.Lane = laneField.replace(/^Lane:\s*/i, '').trim().slice(0, 120);
    const taskId = findTaskId(head.join('\n'));
    if (taskId) entry['Fleet-Task'] = taskId;
    if (intentional) entry.intentional = true;
    if (mode === 'enforce') entry.override = override;

    try {
      const ensured = ensurePrivateDir(stateDir(process.env));
      if (ensured.ok) {
        fs.appendFileSync(path.join(ensured.path, 'mechanical-reroute-shadow.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
      }
    } catch {
      // fail-open on shadow log write errors
    }
    return;
  }

  const isReadOnly = MECHANICAL_READONLY_ROLES.has(matchedRole);
  const cmd = 'scripts/dispatch-hetero.sh --runner local --branch <branch> --prompt-file <file>（備援：--runner grok）'
    + (isReadOnly ? '；此為唯讀類工作，brief 內寫明「不得修改檔案，結果寫在回覆」，並用拋棄式分支' : '');
  emitDeny(
    `PM / Lead 席位機械性工作轉派阻擋：偵測到 ${seat} 席位以 Claude subagent 執行機械性任務（Role: ${matchedRole}）。請改用低成本引擎派工：${cmd}；若確有必要使用 Claude subagent，保留原 Role 行，在 brief 前 6 行內加一行「Role: implementer」即可越過（Engine: 行加 (intentional: <原因>) 亦可；每次越過都記一筆，筆數用 scripts/mechanical-reroute-report.js --since 7d 查）。`
    + gateHint('用 scripts/dispatch-hetero.sh 改派低成本引擎；非用 Claude 不可時加一行 Role: implementer（保留原 Role 行）', 'hooks/README.md')
  );
}

const OVERLOADED_MECHANICAL_ROLES = new Set([...MECHANICAL_ROLES, 'implementer']);

function checkOverloadedClaudeMechanical(toolInput, prompt, advisories) {
  const model = String(toolInput.model || '').trim().toLowerCase();
  const isClaudeModel = model === '' || model === 'haiku' || model === 'sonnet' || model === 'opus' || model === 'fable' || model.startsWith('claude-');
  if (!isClaudeModel) return;

  const head = headLines(prompt, 6);
  const fields = head.flatMap((line) => line.split('|').map((f) => f.trim()));
  let matchedRole = '';
  for (const field of fields) {
    const m = field.match(/^Role:\s*([A-Za-z][\w-]*)/i);
    if (m) {
      const candidate = m[1].toLowerCase();
      if (OVERLOADED_MECHANICAL_ROLES.has(candidate)) {
        matchedRole = candidate;
      }
      break;
    }
  }
  if (!matchedRole) return;

  const pacePath = process.env.AUTOPILOT_PACE_FILE || require('../scripts/lib/capacity-out.js').capacityOutFile('pace.v1.json');
  let pace;
  try {
    pace = JSON.parse(fs.readFileSync(pacePath, 'utf8'));
  } catch {
    return;
  }
  if (!pace || typeof pace !== 'object' || !Array.isArray(pace.rows) || pace.stale === true) return;
  if (typeof pace.generated_at === 'string' && pace.generated_at.trim() !== '') {
    const genMs = Date.parse(pace.generated_at.trim());
    if (!Number.isFinite(genMs) || (Date.now() - genMs) > SEEN_AT_FRESH_MS) return;
  }

  // pace.v1 digest rows keep source even with a null reading. Derived rows use
  // reserved pool labels (including pre-ceiling, which can carry a percentage).
  // Keep unrecognized Claude rows: an unknown reading must fail open.
  const claudeRows = pace.rows.filter(r => r && r.class === 'claude' &&
    (r.source === 'digest.seven_day' || !/^(?:capacity headroom$|rebalance\s)| (?:burn|pre-ceiling)$/i.test(r.pool)));
  const readings = claudeRows.map(r => ({
    pool: r.pool, used_pct: r.used_pct ?? null, status: r.status ?? null, seen_at: r.seen_at ?? null,
  }));
  function logDecision(action, reason) {
    try {
      const dir = ensurePrivateDir(stateDir(process.env));
      if (dir.ok) {
        const entry = { at: new Date().toISOString(), rule: 'claude_pool_overload', action, reason, rows: readings };
        fs.appendFileSync(path.join(dir.path, 'mechanical-reroute-shadow.jsonl'), JSON.stringify(entry) + '\n', { mode: 0o600 });
      }
    } catch {
      // Logging is best effort and must not change the dispatch decision.
    }
  }
  if (claudeRows.some(r => !Number.isFinite(r.used_pct) || r.stale === true || /^stale$/i.test(r.status))) {
    logDecision('allow', 'uncertain_pool_reading');
    return;
  }
  // Only an explicit, unique seat match may grant the own-pool exception.
  const seat = process.env.FLEET_SEAT;
  if (seat) {
    const own = claudeRows.filter(r => r.seat === seat);
    if (own.length === 1 && own[0].used_pct < 100) return;
  }
  const claudeOverloaded = claudeRows.length > 0
    && claudeRows.every((r) => r.used_pct >= 100);
  if (!claudeOverloaded) return;

  const lane = laneFromBrief(prompt) || ambientLane();

  const heteroReservePct = (typeof pace.hetero_reserve_pct === 'number' && Number.isFinite(pace.hetero_reserve_pct))
    ? pace.hetero_reserve_pct
    : 50;
  const agyReserveCeiling = 100 - heteroReservePct;

  const overCeilingPools = new Set(
    pace.rows
      .filter((r) => {
        if (!r || typeof r.used_pct !== 'number' || !Number.isFinite(r.used_pct) || typeof r.pool !== 'string') return false;
        const ceiling = r.pool.toLowerCase() === 'agy' ? agyReserveCeiling : 100;
        return r.used_pct >= ceiling;
      })
      .map((r) => r.pool.toLowerCase())
  );
  const targets = Array.isArray(pace.burn_more?.targets_in_order)
    ? pace.burn_more.targets_in_order.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim())
    : [];
  let suggested = targets.find((t) => !overCeilingPools.has(t.toLowerCase())) || targets[0] || 'agy';

  let isPrivateLane = false;
  if (process.env.AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES !== undefined) {
    const envSet = new Set(
      String(process.env.AUTOPILOT_DISPATCH_MODEL_GUARD_PRIVATE_LANES)
        .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
    );
    isPrivateLane = lane !== null && envSet.has(lane.toLowerCase());
  } else {
    try {
      const policy = loadPolicy();
      const lanes = loadLanes();
      // Private (or unregistered) lane: Claude-only. Internal lane: it is Claude-only only when no
      // listed target passes the lane check; the first target that passes is the one to suggest.
      const lanePrivate = checkLane({ lane: lane || '', engine: 'codex' }, policy, lanes).data_class === 'private';
      const okTarget = targets.find((t) => !overCeilingPools.has(t.toLowerCase())
        && checkLane({ lane: lane || '', engine: t }, policy, lanes).ok);
      isPrivateLane = lanePrivate || !okTarget;
      if (okTarget) suggested = okTarget;
    } catch {
      isPrivateLane = true;
    }
  }

  let msg;
  if (isPrivateLane) {
    msg = `dispatch-model-guard: Claude pool is overloaded; mechanical subagent (Role: ${matchedRole}) on private lane (${lane || 'unregistered'}) is Claude-only. Wait for Claude pool capacity to recover or switch to another Claude model/pool (set AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn to warn only).`
      + gateHint(`等待 Claude 池容量回來，或改用另一個 Claude 模型/池；此 lane（${lane || 'unregistered'}）僅限 Claude。要降級為警示才設 AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn`, 'hooks/README.md');
  } else {
    msg = `dispatch-model-guard: Claude pool is overloaded; mechanical subagent (Role: ${matchedRole}) must not land on Claude. Use ${suggested} instead (set AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn to warn only).`
      + gateHint(`改派 ${suggested} 引擎；要降級為警示才設 AUTOPILOT_DISPATCH_MODEL_GUARD_MODE=warn`, 'hooks/README.md');
  }
  msg += '\n' + readings.map(r =>
    `${r.pool} used_pct=${r.used_pct} status=${r.status ?? 'unknown'} seen_at=${r.seen_at ?? 'unknown'}`
  ).join('\n');
  if (process.env.AUTOPILOT_DISPATCH_MODEL_GUARD_MODE === 'warn') {
    advisories.push(msg);
    return;
  }
  logDecision('deny', 'all_pools_overloaded');
  emitDeny(msg);
}

function applyCpRoute(prompt, model, advisories, mode) {
  let result;
  try {
    result = adviseRoute(prompt, process.env);
  } catch (error) {
    process.stderr.write(`dispatch-model-guard: route probe failed — allowing (fail-open): ${error.message}\n`);
    result = null;
  }
  if (result && result.error) {
    const message = result.error.message || String(result.error);
    process.stderr.write(`dispatch-model-guard: route probe failed — allowing (fail-open): ${message}\n`);
  } else if (result && result.line) {
    advisories.push(result.line);
  }
}

function handleDeny(reason, mode) {
  if (mode === 'warn') {
    flushDenials();
    process.stderr.write(reason + '\n');
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: reason,
      },
    })}\n`);
    process.exit(0);
  }
  // denial on fail-closed paths (mode !== 'warn')
  emitDeny(reason);
}

// ── opus/fable justification + brain-tier dispatch ledger (2026-11 worker-level default) ──

// The Model-Reason line: "Model-Reason:" + at least one non-whitespace character, within the
// brief's first 8 lines (headLines normalises CRLF like every other head read).
function modelReasonFromBrief(prompt) {
  for (const line of headLines(prompt, 8)) {
    const m = /^Model-Reason:[ \t]*(\S.*)$/.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

function briefEngineHeaderModel(prompt) {
  for (const line of headLines(prompt, 8)) {
    const m = /^Engine:[ \t]*(\S+)/.exec(line);
    if (m) return m[1];
  }
  return '';
}

function missingReasonDowngradeLine(modelRaw, prompt, invalidReason = false) {
  const engine = briefEngineHeaderModel(prompt);
  const note = engine && isOpusFableModel(engine)
    ? `（brief 內文 Engine: 標頭仍寫 ${engine}，內文不改）`
    : '';
  if (invalidReason) return `Model-Reason 類別不符，已改用 sonnet；可用：設計、取捨、根因（同一問題兩次沒修好）、操作員指定${note}`;
  return `原本 ${modelRaw} → 換成 sonnet（缺 Model-Reason）；真的需要 ${modelRaw} 就在前 8 行加 Model-Reason: <原因> 重派${note}`;
}

// Every real model change (missing-Model-Reason downgrade, worker default, role
// file present but no model) prints one line in this shape — what it was, what
// it became, why — on stderr and in additionalContext, and also as the top-level
// stdout `systemMessage`. No change => no line, output unchanged.
const WORKER_DEFAULT_CHANGE_LINE = '沒填 model、角色檔也沒寫 → 換成 sonnet（預設 worker 等級）';

// Trio Claude-family seats are dispatched by the chair Agent tool. The `trio-seat:`
// marker is caller-controlled, so it never substitutes for Model-Reason.
function trioSeatFromBrief(prompt) {
  for (const line of headLines(prompt, 8)) {
    if (/^trio-seat:/.test(line)) return true;
  }
  return false;
}

// The Lane: slug the same way subagent-budget reads it: first matching line in the first 5.
function laneFromBrief(prompt) {
  for (const line of headLines(prompt, 5)) {
    const m = LANE_RE.exec(line);
    if (m) return m[1];
  }
  return null;
}

// A brief with no Lane: header is not an unregistered (hence private) lane: fall back to the seat's own lane,
// AUTOPILOT_LANE or the ~/projects/<repo>[-dev] directory the session runs in. The registry still decides its class,
// so a repo that is not registered stays Claude-only (BL-0534).
function ambientLane() {
  const env = String(process.env.AUTOPILOT_LANE || '').trim();
  if (/^[a-z0-9][a-z0-9._-]{0,63}$/.test(env)) return env;
  const m = /\/projects\/([a-z0-9][a-z0-9._-]*?)(?:-dev)?(?:\/|$)/.exec(process.cwd());
  return m ? m[1] : null;
}

// One JSONL line per opus/fable dispatch that reaches the Model-Reason gate. `allowed` is the
// gate's decision: a warn-mode dispatch proceeds (true) in both outcomes; remind denies without
// a reason (false); ask leaves it pending (false); a sonnet downgrade records false plus
// `downgraded: "sonnet"`. Spend measurement, not a gate: any write error fails open.
function recordBrainTierDispatch(input, prompt, modelRaw, reason, allowed, downgraded = null, modelSource = null) {
  try {
    const dir = process.env.AUTOPILOT_STATE_DIR
      || path.join(os.homedir(), '.local', 'state', 'autopilot');
    fs.mkdirSync(dir, { recursive: true });
    const session = String(input.session_id || process.env.CLAUDE_CODE_SESSION_ID || '').trim() || null;
    const entry = {
      ts: new Date().toISOString(),
      session,
      lane: laneFromBrief(prompt),
      model: modelRaw,
      reason,
      allowed: !!allowed,
      ...(downgraded ? { downgraded } : {}),
      ...(modelSource ? { model_source: modelSource } : {}),
    };
    fs.appendFileSync(path.join(dir, 'brain-tier-dispatch.jsonl'), JSON.stringify(entry) + '\n');
  } catch {
    // fail-open on ledger write errors
  }
}

// The dispatching session's seat via the identity cache, read only (never a fleet CLI call, never written here):
// same approach as seatOf(env, sessionId) in scripts/lib/skill-usage.js. null when unknown.
function sessionSeat(input) {
  const sid = String(input.session_id || '').trim();
  if (!sid) return null;
  try {
    const env = process.env;
    const fleetTaskLib = require('../scripts/lib/fleet-task.js');
    return memberFor({ env: {}, sessionId: sid, whoami: (s) => require('../scripts/lib/fleet-identity-cache.js').get(env, s, fleetTaskLib.bin(env)) });
  } catch { return null; }
}

// Fail-open: record allowed Agent/Task dispatches into the dispatch_usage/1 ledger.
function recordAgentDispatchUsage(input, toolInput, prompt, effectiveModel, route = null, modelSource = null) {
  try {
    let role = null;
    for (const line of headLines(prompt || '', 10)) {
      const m = /(?:^|\|)[ \t]*Role:[ \t]*([A-Za-z-]+)/i.exec(line);
      if (m) { role = m[1].trim().toLowerCase(); break; }
    }
    const subagentType = String(toolInput.subagent_type || '').trim() || null;
    const model = String(effectiveModel || '').trim() || null;
    const runId = String(input.tool_use_id || '').trim() || `agent-${Date.now()}-${process.pid}`;
    const nowSecs = Math.floor(Date.now() / 1000);
    appendUsageRow(normalizeUsageRow({
      run_id: runId,
      role,
      subagent_type: subagentType,
      runner: 'claude-native',
      model,
      usd: null,
      status: 'running',
      // Implementer route: the engine picked for the code (sonnet = fallback) and the pool readings behind it.
      fallbacks: route ? [{
        runner: route.engine ? route.engine.runner : 'claude-native',
        model: route.engine ? route.engine.model : 'sonnet',
        reason: `implementer-route: ${route.reason}`,
      }] : [],
      started_at: nowSecs,
      ended_at: null,
      // Env first; when it carries no fleet address, the per-session identity cache (read only, never a fleet CLI
      // call — same fallback as seatOf(env, sessionId) in scripts/lib/skill-usage.js, sessionSeat below). host and
      // os_user keep usage-count seatOf from collapsing to (unknown): it falls back to host:<名> before (unknown).
      seat: seatFromEnv(process.env) || sessionSeat(input),
      os_user: os.userInfo().username,
      host: os.hostname() || String(process.env.HOSTNAME || '').trim() || null,
      requester_session_id: String(input.session_id || '').trim() || null,
      // The lane of the brief (same slug rule subagent-budget reads) so the dispatch-usage ledger can calibrate a
      // lane's ceiling on day one: a row without the lane is invisible to that calibration. null when the brief
      // carries no Lane: line.
      lane: (function () {
        for (const line of headLines(prompt || '', 5)) {
          const m = LANE_RE.exec(line);
          if (m) return m[1];
        }
        return null;
      })(),
      fleet_task: taskFromText(prompt),
      model_source: modelSource || null,
      entry: agentEntry(subagentType),
    }));
  } catch {
    // fail-open: never block dispatch on usage ledger write failure
  }
}

// Autopilot dispatch briefs (Lane: present in the first 5 lines) must carry
// `Size: XS|S|M|L|XL` and `Used-by: user|e2e|n/a <reason>` in the head lines,
// gated behind `brief_size_used_by: warn|deny` (default `warn`).
// This check does not rewrite the prompt; when `Stages:` is absent
// and `Size:` is present, do not deny — emit the computed `Stages: <list>` line
// in the allow-path additionalContext so the dispatcher can paste it.
// Autopilot briefs (Lane: in the first 5 lines) should tell the subagent to cap
// its final report. Advisory only: never denies, never rewrites the prompt.
const REPORT_CAP_PRESENT_RE = /(final report|最終回報|最後回報)[^\n]{0,60}1200\s*(chars?|characters|字元|字)/i;

// PM seat: the same Report-cap line is said once per session (hooks/_shared/hook-output.js dedupe); other seats unchanged.
function checkReportCapRule(prompt, advisories, payload) {
  if (!hasBriefLane(prompt)) return;
  if (REPORT_CAP_PRESENT_RE.test(prompt)) return;
  const line = `dispatch-model-guard: ADVISORY: ${REPORT_CAP_RULE}`;
  let shown = line;
  try { shown = require('./_shared/hook-output.js').dedupe(payload, 'dispatch-model-guard:report-cap', line); } catch { /* fail-open */ }
  if (shown) advisories.push(shown);
}

function checkBriefSizeUsedByStages(config, prompt, advisories) {
  if (!hasBriefLane(prompt)) return;
  const size = briefSizeFromHead(prompt);
  const usedByOk = hasValidUsedBy(prompt);
  const missing = [];
  if (!size) missing.push('Size: XS|S|M|L|XL');
  if (!usedByOk) missing.push('Used-by: user|e2e|n/a <reason>');
  if (missing.length > 0) {
    const reason = 'dispatch-model-guard: brief_size_used_by: autopilot brief (Lane: present) is missing '
      + missing.join(' and ') + '.\n' + BRIEF_HEADER_TEMPLATE
      + gateHint('照模板在 brief 頭部補上缺的 Size / Used-by 行再派工', 'hooks/README.md');
    if (config.brief_size_used_by === 'deny') {
      handleDeny(reason, config.mode);
    } else {
      advisories.push(reason);
    }
  }
  if (size && !hasStagesHeader(prompt)) {
    const stagesLine = stagesLineForSize(size);
    if (stagesLine) {
      advisories.push(
        `dispatch-model-guard: Stages: absent for Size: ${size} — paste into brief header:\n${stagesLine}`,
      );
    }
  }
}

function withoutModel(toolInput) {
  const out = { ...toolInput };
  delete out.model;
  return out;
}
const CLAUDE_FAMILIES = new Set(['sonnet', 'opus', 'haiku', 'fable']);
const DISPATCH_AUTHOR_RUNNERS = new Set(['codex', 'agy', 'grok', 'kimi', 'cc-shim', 'anthropic-compatible', 'claude-native', 'cursor']);
function claudeFamilyOf(model) {
  const s = String(model || '').trim().toLowerCase();
  if (CLAUDE_FAMILIES.has(s)) return s;
  const m = /^claude-(sonnet|opus|haiku|fable)(?:[-@]|$)/.exec(s);
  return m ? m[1] : '';
}
function alreadyRoutedPrompt(prompt) {
  if (/^Implementer-route: /m.test(prompt)) return true;
  if (/^Route-table reroute:/m.test(prompt)) return true;
  if (prompt.indexOf('dispatch-hetero.sh') !== -1) return true;
  if (prompt.indexOf('scripts/dispatch.js') !== -1 && /--engine\b/.test(prompt)) return true;
  return prompt.indexOf('dispatch-author.sh') !== -1 && /--runner\b/.test(prompt);
}
function headField(prompt, name, lines = 8) {
  for (const line of headLines(prompt, lines)) {
    const m = new RegExp(`(?:^|\\|)\\s*${name}:\\s*(\\S+)`, 'i').exec(line);
    if (m) return m[1].trim();
  }
  return '';
}
function routeRoleFor(toolInput, prompt) {
  let role = '';
  for (const line of headLines(prompt, 8)) {
    const m = /(?:^|\|)\s*Role:\s*([A-Za-z][\w-]*)/i.exec(line);
    if (m) { role = m[1].toLowerCase(); break; }
  }
  if (!role) role = String(toolInput.subagent_type || '').trim().replace(/^autopilot:/i, '').toLowerCase();
  if (!role) return '';
  if (role === 'implementer' || role === 'author') return implRole(headField(prompt, 'Size', 8) || undefined);
  if (role === 'reviewer' || role === 'review') return 'review';
  if (role === 'foreman') return 'foreman';
  if (role === 'planner' || role === 'design') return 'design';
  if (role === 'debugger' || role === 'rootcause') return 'rootcause';
  if (role === 'hands' || role === 'inventory' || role === 'tabulate') return 'tabulate';
  return '';
}
// Same call shape as the other dispatch entries: the model is the engine name; a local engine carries its roster
// endpoint so the own-gateway rule can see it.
function enginePassesDataClass(engine, prompt, cwd) {
  try {
    let endpoint;
    if (engine.runner === 'local' || engine.runner === 'cc-shim') {
      // Cache only: the pool loader may spawn the fleet CLI, which this hook must not do.
      const cache = require('../scripts/lib/model-pool.js').loadCache(process.env);
      const row = ((cache.ok && cache.doc.local_engines) || []).find((r) => r.model === engine.model
        || r.id === engine.model || (r.dispatch?.aliases || []).includes(engine.model));
      endpoint = row?.dispatch?.endpoint;
    }
    const v = checkLaneStrict({ lane: readLane(prompt, cwd, process.env), engine: engine.model, model: engine.model, runner: engine.runner, endpoint }, loadPolicy(), loadLanes());
    return !!v.ok;
  } catch { return false; }
}
function rerouteBlock(engine, role, prompt) {
  const task = headField(prompt, 'Fleet-Task', 10) || '<Fleet-Task>';
  const size = headField(prompt, 'Size', 8) || '<Size>';
  if (/^impl-/.test(role)) {
    return `Route-table reroute: use the non-Claude engine ${engine.runner}:${engine.model}. First write the original prompt below to a brief file (<brief 檔>), then run: node scripts/dispatch.js ${task} <brief 檔> ${size} --engine ${engine.runner}:${engine.model}\n`;
  }
  return `Route-table reroute: use the non-Claude engine ${engine.runner}:${engine.model}. First write the original prompt below to a prompt file (<檔>), then run: scripts/dispatch-author.sh --runner ${engine.runner} --model ${engine.model} --prompt-file <檔>\n`;
}
function resolveRouteTable(input, toolInput, prompt, cwd, explicitModelRaw, agentModelRaw) {
  const out = { line: '', updatedInput: null, effectiveModel: null, skipBrain: false };
  // A local-model seat keeps its own model; a trio seat is a fixed list the table does not move.
  if (mainSeatIsNonClaude()) { out.line = '模型來源=備援（本地模型席）'; return out; }
  if (trioSeatFromBrief(prompt)) { out.line = '模型來源=備援（trio 席位不改派）'; return out; }
  const role = routeRoleFor(toolInput, prompt);
  if (!role) { out.line = '模型來源=備援（角色無對應）'; return out; }
  let result;
  try { result = routeLookup(role, { env: process.env, seat: sessionSeat(input), whoami: () => '' }); }
  catch { out.line = '模型來源=備援（讀不到）'; return out; }
  if (!result || result.source === 'fallback' || !Array.isArray(result.engines) || !result.engines.length) {
    out.line = routeDescribe(result || {});
    return out;
  }
  const blocked = [];
  for (const engine of result.engines) {
    if (engine.runner === 'claude-native') {
      const family = claudeFamilyOf(engine.model);
      if (!family) { blocked.push(`${engine.runner}:${engine.model} 模型不是 Claude 家族`); continue; }
      const kept = explicitModelRaw && (result.source === 'default'
        || headLines(prompt, 8).some((l) => /^Model-Reason:[ \t]*\S/.test(l))
        || /Engine:\s*\S+[^\n]*\(intentional:/i.test(headLines(prompt, 8).join('\n')));
      if (kept) { out.line = `模型來源=備援（保留呼叫端指定的 ${explicitModelRaw}；${routeDescribe(result)}）`; return out; }
      if (!enginePassesDataClass(engine, prompt, cwd)) { blocked.push(`${engine.runner}:${engine.model} 資料類別擋下`); continue; }
      out.line = routeDescribe(result);
      out.updatedInput = { ...toolInput, model: family };
      out.effectiveModel = family;
      out.skipBrain = true;
      return out;
    }
    if (alreadyRoutedPrompt(prompt)) { out.line = `模型來源=備援（任務書已含轉派，不重包；${routeDescribe(result)}）`; return out; }
    if (result.source === 'default' && explicitModelRaw) { out.line = `模型來源=備援（保留呼叫端指定的 ${explicitModelRaw}；${routeDescribe(result)}）`; return out; }
    // Implementer work goes through dispatch.js, which takes any runner; other roles through dispatch-author.sh.
    if (!/^impl-/.test(role) && !DISPATCH_AUTHOR_RUNNERS.has(engine.runner)) { blocked.push(`${engine.runner}:${engine.model} dispatch-author.sh 不收的 runner`); continue; }
    if (!enginePassesDataClass(engine, prompt, cwd)) { blocked.push(`${engine.runner}:${engine.model} 資料類別擋下`); continue; }
    out.line = routeDescribe(result);
    out.updatedInput = { ...toolInput, model: 'haiku', prompt: rerouteBlock(engine, role, prompt) + prompt };
    out.effectiveModel = 'haiku';
    out.skipBrain = true;
    return out;
  }
  out.line = `模型來源=備援（改派全被擋：${blocked.join('；') || '無可用引擎'}）`;
  return out;
}

try {
  let input;
  try {
    // Read fd 0 directly — opening the '/dev/stdin' PATH throws ENXIO in the
    // Bun-spawned hook environment (verified 2.1.186), but fd 0 carries the payload.
    // Same fallback chain as branch-protection.js. #6305.
    let raw;
    try {
      raw = fs.readFileSync(0, 'utf8');
    } catch {
      raw = fs.readFileSync('/dev/stdin', 'utf8');
    }
    input = JSON.parse(raw);
    hookLogPayload = input;
    if (!input || typeof input !== 'object') {
      throw new Error('payload is not an object');
    }
  } catch {
    process.stderr.write(
      'dispatch-model-guard: unreadable payload — allowing (fail-open)\n'
    );
    process.exit(0);
  }

  const toolName = String(input.tool_name || '');
  if (toolName !== 'Agent' && toolName !== 'Task') { // mcp__fleet__dispatch: nothing on this hook applies (the opus/fable implement block was deleted, PM ruling 2026-12-19)
    process.exit(0);
  }

  applyExecutorGate(toolName, input.tool_input || {});

  const cwd = input.cwd || process.cwd();
  const config = loadConfig(cwd);

  if (config.mode === 'off') {
    process.exit(0);
  }

  const toolInput = input.tool_input || {};
  const advisories = [];
  const briefWarning = briefLintWarning(typeof toolInput.prompt === 'string' ? toolInput.prompt : '');
  if (briefWarning) advisories.push(briefWarning);
  // Advisory exit: the dispatch proceeds; warnings/hints ride additionalContext (and stderr).
  // Implementer default route (hooks/lib/implementer-route.js). It lives in THIS hook because
  // parallel PreToolUse updatedInput rewrites on one matcher do not merge. Skipped on a
  // non-Claude seat/chair: the non-Claude-chair inherit pin below owns the model rewrite.
  const explicitSonnet = toolName === 'Agent' && costLineFor(toolInput.model) === costLineFor('sonnet');
  let routed = explicitSonnet || mainSeatIsNonClaude() || !chairIsClaude() ? null : implementerRoute(toolInput, { cwd });
  if (routed) {
    const { engine } = routed.route;
    advisories.push(engine
      ? `implementer 預設路線：sonnet 工頭＋${engine.model} 實作（要例外就加 Implementer-exception: <理由>）`
      : 'implementer 預設路線：池內沒有讀得到餘量的引擎，退回 sonnet 實作（fallback）');
  }
  let downgradedInput = null;
  const exitAllow = () => {
    flushDenials();
    const updatedInput = (typeof routeUpdatedInput !== 'undefined' && routeUpdatedInput)
      ? routeUpdatedInput
      : (routed ? (downgradedInput ? { ...routed, model: 'sonnet' } : routed) : downgradedInput);
    const effectiveModel = (typeof routeUpdatedInput !== 'undefined' && routeUpdatedInput)
      ? (routeDecision.effectiveModel || modelRaw)
      : (downgradedInput ? 'sonnet' : (routed ? routed.model : modelRaw));
    recordAgentDispatchUsage(input, toolInput, typeof toolInput.prompt === 'string' ? toolInput.prompt : '', effectiveModel, routed && routed.route, typeof routeDecision !== 'undefined' ? routeDecision.line : null);
    if (advisories.length > 0) {
      const msg = advisories.join('\n');
      process.stderr.write(msg + '\n');
      // A missing-Model-Reason downgrade is a real model change: surface its
      // line as the top-level systemMessage too (stderr/additionalContext
      // already carry it). No downgrade => no systemMessage, output unchanged.
      const changeLine = downgradedInput ? advisories.find((line) => line.startsWith('原本 ')) : undefined;
      process.stdout.write(`${JSON.stringify({
        ...(changeLine ? { systemMessage: changeLine } : {}),
        hookSpecificOutput: { hookEventName: 'PreToolUse', ...(updatedInput ? { updatedInput } : {}), additionalContext: msg },
      })}\n`);
    } else if (updatedInput) {
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } })}\n`);
    }
    process.exit(0);
  };
  const explicitModelRaw = String(toolInput.model || '').trim();
  const agentLookup = !explicitModelRaw
    ? resolveAgentFrontmatterModel(toolInput.subagent_type, cwd)
    : { model: '', found: false, searchable: false };
  const agentModelRaw = agentLookup.model;
  let modelRaw = explicitModelRaw || agentModelRaw;
  let model = modelRaw.toLowerCase();

  const routeDecision = resolveRouteTable(input, toolInput, typeof toolInput.prompt === 'string' ? toolInput.prompt : '', cwd, explicitModelRaw, agentModelRaw);
  let routeUpdatedInput = routeDecision.updatedInput;
  let routeSkipBrain = routeDecision.skipBrain;
  if (routeUpdatedInput) {
    routed = null;
    if (routeDecision.effectiveModel) {
      modelRaw = routeDecision.effectiveModel;
      model = routeDecision.effectiveModel.toLowerCase();
    }
  }
  if (routeDecision.line) process.stderr.write(routeDecision.line + '\n');

  // model empty: the worker-level default decides outright — allow on sonnet via
  // updatedInput.
  if (!model) {
    const promptAbsent = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
    // No model to run: the effective model is the sonnet default, so the fable/opus
    // Cost line does not apply (the sonnet line is advisory only). The brief checks
    // that need no model still run, exactly as on the old allow path.
    checkMechanicalReroute(input, toolInput, promptAbsent);
    checkReadonlyRoleShadow(toolInput, promptAbsent);
    checkOverloadedClaudeMechanical(toolInput, promptAbsent, advisories);
    checkBriefSizeUsedByStages(config, promptAbsent, advisories);
    checkReportCapRule(promptAbsent, advisories, input);
    applyCpRoute(promptAbsent, 'sonnet', advisories, config.mode);
    flushDenials();
    if (routeUpdatedInput) {
      recordAgentDispatchUsage(input, toolInput, promptAbsent, routeDecision.effectiveModel || null, routed && routed.route, routeDecision.line);
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: routeUpdatedInput } })}\n`);
      process.exit(0);
    }
    // Non-Claude chair with no explicit model: pin `inherit` instead of the Claude
    // worker-level sonnet default — the rewrite agent-dispatch-shed used to own
    // (batch-C teardown 2026-12-25): allow + updatedInput, the shed's output shape,
    // with any accumulated advisories on the usual stderr/additionalContext channel.
    // Runs BEFORE the non-Claude-seat allow below (rmgateD2, 2026-12-25): that allow
    // exits, so on a non-Claude seat AND a non-Claude chair the pin must come first
    // or the model rewrite never happens. The worker-level inherit hint is kept.
    if (!chairIsClaude()) {
      const pin = inheritForNonClaudeChair(toolInput);
      if (pin) {
        recordAgentDispatchUsage(input, toolInput, promptAbsent, null, null, routeDecision.line);
        if (mainSeatIsNonClaude()) advisories.push('預設 worker 等級 inherit（主席是本地／非 Claude 模型）');
        const pinMsg = advisories.join('\n');
        if (pinMsg) process.stderr.write(pinMsg + '\n');
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: {
            ...pin.hookSpecificOutput,
            ...(pinMsg ? { additionalContext: pinMsg } : {}),
          },
        })}\n`);
        process.exit(0);
      }
    }
    // One advisory line for the default; it rides the same stderr + additionalContext
    // channel as every other advisory of this hook.
    if (mainSeatIsNonClaude()) {
      recordAgentDispatchUsage(input, toolInput, promptAbsent, null, null, routeDecision.line);
      advisories.push('預設 worker 等級 inherit（主席是本地／非 Claude 模型）');
      const pinMsg = advisories.join('\n');
      process.stderr.write(pinMsg + '\n');
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: withoutModel(toolInput), additionalContext: pinMsg } })}\n`);
      process.exit(0);
    }
    recordAgentDispatchUsage(input, toolInput, promptAbsent, 'sonnet', routed && routed.route, routeDecision.line);
    // Any model-less dispatch that lands on the sonnet default (role file found
    // without a model, role file missing, built-in type, unsafe name) is a real
    // change from "no model": one unified line, whichever case it was.
    advisories.push(WORKER_DEFAULT_CHANGE_LINE);
    const msg = advisories.join('\n');
    process.stderr.write(msg + '\n');
    process.stdout.write(`${JSON.stringify({
      systemMessage: WORKER_DEFAULT_CHANGE_LINE,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: routed || { ...toolInput, model: 'sonnet' },
        additionalContext: msg,
      },
    })}\n`);
    process.exit(0);
  }

  // Local/non-Claude seat (mainSeatIsNonClaude): a Claude-family model — explicit or
  // from agents/*.md frontmatter — cannot run there. Rewrite it to `inherit` (the seat's
  // own main model) instead of only warning, and skip the Claude-only opus/fable and
  // guarded-engine gates. Claude seats never reach this block.
  if (mainSeatIsNonClaude() && isClaudeFamilyModel(modelRaw)) {
    const promptLocal = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
    checkMechanicalReroute(input, toolInput, promptLocal);
    checkReadonlyRoleShadow(toolInput, promptLocal);
    checkBriefSizeUsedByStages(config, promptLocal, advisories);
    checkReportCapRule(promptLocal, advisories, input);
    applyCpRoute(promptLocal, 'inherit', advisories, config.mode);
    flushDenials();
    recordAgentDispatchUsage(input, toolInput, promptLocal, null, null, routeDecision.line);
    advisories.push(`本地模型席：子代理模型 ${modelRaw} 改用 inherit（主模型）`);
    const localMsg = advisories.join('\n');
    process.stderr.write(localMsg + '\n');
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: withoutModel(toolInput), additionalContext: localMsg } })}\n`);
    process.exit(0);
  }

  const promptRaw = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  if (trioSeatFromBrief(promptRaw)) routed = null;
  let firstLine = null;
  for (const line of promptRaw.split('\n')) {
    if (line.trim().length > 0) {
      firstLine = line;
      break;
    }
  }


  // Mechanical subagent reroute on PM / lead seats.
  checkMechanicalReroute(input, toolInput, promptRaw);
  checkReadonlyRoleShadow(toolInput, promptRaw);
  checkOverloadedClaudeMechanical(toolInput, promptRaw, advisories);

  // Size / Used-by / Stages check for autopilot briefs (Lane: present).
  checkBriefSizeUsedByStages(config, promptRaw, advisories);
  checkReportCapRule(promptRaw, advisories, input);

  // Model-Reason gate (2026-11): opus/fable must be justified per dispatch and are
  // counted. The non-empty "Model-Reason: <why>" line within the brief's first 8 lines
  // is the justification; it also acknowledges the guarded-engine check below (the
  // (intentional: …) Engine header alone no longer suffices for opus/fable). Every
  // opus/fable dispatch reaching this gate appends one JSONL ledger line first, so the
  // report counts denied attempts (reason null) as well as allowed ones.
  const brainReason = isOpusFableModel(modelRaw)
    ? modelReasonFromBrief(promptRaw)
    : null;

  const brainReasonValid = brainReason !== null && (!/(?:^|-)opus(?:-|@|$)/i.test(modelRaw)
    || /^(?:設計|design|取捨|tradeoff|根因|root-cause|操作員指定|operator)/i.test(brainReason));

  // guarded models check (decided here so the ledger knows which model will run)
  const isPlan = toolInput.mode === 'plan';
  const effectiveGuarded = isPlan
    ? config.guarded_models
    : Array.from(new Set([...config.guarded_models, ...config.guarded_models_implementing]));
  const hit = effectiveGuarded.some((token) => model.includes(token));
  const acknowledged = firstLine !== null
    && /^Engine:/.test(firstLine)
    && (INTENTIONAL_RE.test(firstLine) || brainReasonValid);

  // Missing Model-Reason only: downgrade to sonnet via updatedInput on the allow path — and
  // only in a mode that blocks (remind, the default). Any other pending denial keeps the whole
  // dispatch denied; mode: ask, mode: warn (remind-only: the original model proceeds) and
  // non-Claude chairs keep their existing rule and are never rewritten to sonnet.
  const downgraded = !routeSkipBrain && !brainReasonValid
    && isOpusFableModel(modelRaw)
    && config.mode !== 'ask'
    && config.mode !== 'warn'
    && chairIsClaude()
    && denials.length === 0;

  if (isOpusFableModel(modelRaw) && !routeSkipBrain) {
    // guarded warn/ask exit leaves the requested model.
    const runsRouted = routed && brainReasonValid && (!hit || (config.mode === 'remind' && acknowledged));
    const brainDenied = denials.length > 0;
    recordBrainTierDispatch(
      input,
      promptRaw,
      brainDenied ? modelRaw : (runsRouted ? routed.model : modelRaw),
      brainReason,
      downgraded ? false : (brainDenied ? false : (brainReasonValid ? config.mode !== 'ask' : config.mode === 'warn')),
      downgraded ? 'sonnet' : null,
      routeDecision.line || null,
    );
    if (!brainReasonValid) {
      if (downgraded) {
        downgradedInput = routed ? { ...routed, model: 'sonnet' } : { ...toolInput, model: 'sonnet' };
        advisories.push(missingReasonDowngradeLine(modelRaw, promptRaw, brainReason !== null));
      } else {
        handleDeny(
          `dispatch-model-guard: model '${modelRaw}' (opus/fable) requires its justification — add a non-empty `
          + '"Model-Reason: <why>" line within the first 8 lines of the brief and re-dispatch'
          + gateHint('在 brief 前 8 行補一行 "Model-Reason: <why>" 再重新派工', 'hooks/README.md'),
          config.mode,
        );
      }
    }
  } else if (routeSkipBrain && isOpusFableModel(modelRaw)) {
    recordBrainTierDispatch(input, promptRaw, modelRaw, brainReason, true, null, routeDecision.line || null);
  }

  applyCpRoute(promptRaw, downgraded ? 'sonnet' : (routed ? routed.model : modelRaw), advisories, config.mode);

  if (hit && !downgraded && !routeSkipBrain) {
    handleGuard(
      `dispatch-model-guard: model '${modelRaw}' is a guarded expensive engine`
      + gateHint('改派便宜引擎（scripts/resolve-dispatch.sh --role <role>），或保留此引擎並在 Engine: 行加 (intentional: <why>)', 'hooks/README.md'),
      config.mode,
      { acknowledged, onAllow: exitAllow },
    );
  }
  exitAllow();
} catch (e) {
  flushDenials();
  process.stderr.write(
    `dispatch-model-guard: unexpected error — allowing (fail-open): ${e.message}\n`
  );
  process.exit(0);
}
