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
 * is omitted the dispatch is ALLOWED and rewritten via `hookSpecificOutput.updatedInput`
 * to model "sonnet" (every other tool_input field verbatim), with one advisory line
 * 預設 worker 等級 sonnet (stderr + additionalContext) — a subagent that does not name a
 * model runs at worker level; local or non-Claude seats inherit their main model instead. `mode: ask`
 * opts back into the interactive dialog for guarded engines.
 * An opus/fable dispatch (any alias the cost-line normaliser recognises, see
 * isOpusFableModel) is allowed only when the brief's first 8 lines carry a non-empty
 * `Model-Reason: <why>` line; otherwise it is denied naming the line to add, and the
 * Model-Reason line also acknowledges the guarded-engine check (like `(intentional: …)` —
 * which alone no longer suffices for opus/fable). Every opus/fable dispatch that reaches
 * that gate appends one JSONL line {ts, session, lane, model, reason|null, allowed} to
 * ${AUTOPILOT_STATE_DIR:-$HOME/.local/state/autopilot}/brain-tier-dispatch.jsonl
 * (fail-open on write; read by scripts/brain-tier-report.js for the PM's daily report).
 * Implementer/author briefs are also rewritten to the sonnet-foreman + pool-picked engine route
 * (lib/implementer-route.js, lib/implementer-pick.js; opt out per brief with `Implementer-exception: <reason>`).
 * Guards expensive engines during implementation dispatches (default: fable,opus via guarded_models_implementing).
 * Enforces self-declared engine headers on prompt line 1 matching the dispatch model (default: on via require_engine_header).
 * Requires a Cost line in the first 6 lines when the effective model is fable or opus
 * (default: on via require_cost_line). An `(intentional: …)` Engine header does not skip it.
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
  headerDenialSuffix,
  missingCostLine,
  costLineFor,
  isOpusFableModel,
} = require('./lib/brief-header-template.js');

if (require.main === module) require('./_shared/seat-cap.js').capSelf(__filename);
require('./_shared/hook-log.js').armStats('dispatch-model-guard', module);
const { BRIEF_HEAD_WINDOW, headLines, findHeadMatch } = require('./lib/brief-head.js');
const { gateHint } = require('./lib/gate-hint.js');
const { record: recordHookLog, callFields } = require('./_shared/hook-log');
const { isPmConsole, pmConsoleStatus } = require('./_shared/pm-console.js');
const { resolvePmGate, findTaskId } = require('../scripts/lib/fleet-task-ref.js');
// The parsed payload, kept for the hook-log line (tool name).
let hookLogPayload = null;
const { resolveFleetSeat } = require('./_shared/fleet-seat.js');
const { ensurePrivateDir } = require('../scripts/lib/runtime-paths.js');
const { stateDir } = require('../scripts/lib/state-dir.js');
const { SEEN_AT_FRESH_MS } = require('../scripts/lib/pace-reading.js');
const { normalizeRow: normalizeUsageRow, appendRow: appendUsageRow, seatFromEnv, taskFromText, agentEntry } = require('../scripts/lib/dispatch-usage.js');
const { memberFor } = require('../scripts/lib/event-attribution.js');
const { checkLane, loadPolicy, loadLanes } = require('../scripts/lib/data-class-policy.js');
const { implementerRoute } = require('./lib/implementer-route.js');
const { opusImplBlock } = require('./lib/opus-impl-block.js');
const { advise: adviseRoute, escalationDecision } = require('../scripts/lib/route-fallback.js');
const { chairIsClaude } = require('./agent-dispatch-shed.js');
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
  require_engine_header: 'on',
  require_cost_line: 'on',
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

  // require_engine_header: on | off; garbage → on (fail-closed)
  let requireEngineHeader = DEFAULTS.require_engine_header;
  if (Object.prototype.hasOwnProperty.call(parsed, 'require_engine_header')) {
    const v = String(parsed.require_engine_header || '').trim().toLowerCase();
    requireEngineHeader = (v === 'on' || v === 'off') ? v : 'on';
  }

  // require_cost_line: on | off; garbage → on (fail-closed), same as require_engine_header
  let requireCostLine = DEFAULTS.require_cost_line;
  if (Object.prototype.hasOwnProperty.call(parsed, 'require_cost_line')) {
    const v = String(parsed.require_cost_line || '').trim().toLowerCase();
    requireCostLine = (v === 'on' || v === 'off') ? v : 'on';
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
    require_engine_header: requireEngineHeader,
    require_cost_line: requireCostLine,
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

function parseFrontmatterModel(markdown) {
  const m = String(markdown || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return '';
  const modelLine = m[1].match(/^\s*model\s*:\s*(.+?)\s*$/m);
  if (!modelLine) return '';
  let val = modelLine[1].trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  } else {
    val = val.replace(/\s+#.*$/, '').trim();
  }
  return val;
}

function resolveAgentFrontmatterModel(subagentType, cwd) {
  const rawType = String(subagentType || '').trim();
  if (!rawType) return '';
  const agentName = rawType.includes(':') ? rawType.split(':').pop().trim() : rawType;
  if (!agentName || /[\\/]/.test(agentName) || agentName === '.' || agentName === '..') {
    return '';
  }
  const candidates = [];
  if (cwd) {
    candidates.push(path.join(cwd, 'agents', `${agentName}.md`));
    candidates.push(path.join(cwd, '.claude', 'agents', `${agentName}.md`));
  }
  const pluginRoot = path.resolve(__dirname, '..');
  candidates.push(path.join(pluginRoot, 'agents', `${agentName}.md`));

  for (const filePath of candidates) {
    try {
      if (fs.existsSync(filePath)) {
        const model = parseFrontmatterModel(fs.readFileSync(filePath, 'utf8'));
        if (model) return model;
      }
    } catch {
      // try next candidate
    }
  }
  return '';
}

const CLAUDE_WORKER_AGENT_GATE = 'claude-worker-agent-block';
// Read-only roles remain unchanged; executor has a separate conditional gate. Role-only ar-analyst stays denied
// (claude-worker-agent-block); the only ar-analyst pass is the autopilot:probe subagent_type
// exception below (01M9SR06SA6PV9V5EFM8JR9RHA review fix).
// case-owner (追件監督, 01MA2H9B1SG4K6VAHM81KAK597): file-edit-free but dispatch-authorized —
// may run dispatch-hetero.sh / fleet dispatch|send|watch|task comment to chase a dispatch to
// release; merge and release stay with the main line (agents/case-owner.md). case-owner passes
// ONLY as subagent_type autopilot:case-owner, never role-only: the role alone would clear this
// gate while the spawned subagent never loads agents/case-owner.md frontmatter (no
// Write/Edit/Agent), so the no-file-edit boundary would be unenforced — same bypass class as
// the ar-analyst fix above.
const CLAUDE_WORKER_ALLOW_ROLES = new Set([
  'probe', 'reviewer', 'hands', 'consult', 'transcript-digest', 'planner', 'debugger',
]);
const CLAUDE_WORKER_ALLOW_TYPES = new Set([
  'autopilot:probe', 'autopilot:reviewer', 'autopilot:hands', 'autopilot:planner',
  'autopilot:transcript-digest', 'autopilot:debugger', 'autopilot:case-owner', 'Explore', 'Plan',
]);
const PASS_FOREMAN = 'bash scripts/dispatch-hetero.sh --runner grok --model grok-4.7 --effort low ...';
const PASS_IMPLEMENTER = 'bash scripts/dispatch-hetero.sh --runner cc-shim --model qwen4-a3b --endpoint qwen4_35b_local --sandbox bwrap ...';
// The sonnet-foreman exemption (fleet 01MA7EM0TY094ZEMSZSREM6AR0, operator ruling 2026-12-19):
// when dispatch-hetero claude-native OAuth is down, the sonnet foreman can only be spawned by
// the Claude Agent tool, so Role foreman on a sonnet model (alias or claude-sonnet-* full name)
// passes. The model string is matched WHOLE — a delimited or embedded "sonnet" token inside
// another model name (opus-sonnet, haiku/sonnet, claude-opus-sonnet-4, notsonnet) is not the
// sonnet model and stays denied (grok g1 substring fix). Role foreman with fable, opus, haiku
// or no model stays denied; implementer keeps denying on every model (the standing local-engine
// implementation rule is unchanged).
const SONNET_MODEL_RE = /^(?:sonnet|claude-sonnet(?:-[a-z0-9]+)*)$/;
function isSonnetForemanExempt(model, role) {
  return role === 'foreman' && SONNET_MODEL_RE.test(String(model || '').trim().toLowerCase());
}
// The read-only role the passing Agent example in the deny uses. Must stay a member of
// CLAUDE_WORKER_ALLOW_ROLES — the suggested header is tested against this very gate.
const PASS_AGENT_ROLE = 'probe';

function briefRole(prompt) {
  const lines = String(prompt || '').split('\n').slice(0, 12);
  for (const line of lines) {
    const m = line.match(/(?:^|\|)\s*Role:\s*([A-Za-z][\w-]*)/i);
    if (m) return m[1].toLowerCase();
  }
  return '';
}

// A complete header a re-dispatch can copy and pass on the Claude Agent tool: every line this
// hook and its siblings (subagent-budget Lane rule, fleet-task gate, Size/Used-by/Stages
// advisory) check for, so the printed block is paste-ready rather than a partial template.
// The Role is an ALLOWED read-only role, never the denied worker role: copying the worker role
// through this gate denies again (01M9SR06SA6PV9V5EFM8JR9RHA review fix). Engine/Lane/Size come
// from the denied brief when it carries them; Fleet-Task is copied from the brief when present
// (the PM gate needs an open task id, not a made-up one).
function completeBriefHeaderSuggestion(prompt, model) {
  const raw = String(prompt || '');
  const engine = model || engineTokenFromPrompt(raw) || 'haiku';
  const lane = laneFromBrief(raw) || 'autopilot';
  const size = briefSizeFromHead(raw) || 'S';
  const fleetTask = findTaskId(headLines(raw, BRIEF_HEAD_WINDOW).join('\n')) || '<26 碼單號>';
  const lines = [
    `Engine: ${engine}`,
    `Role: ${PASS_AGENT_ROLE}`,
    `Lane: ${lane}`,
    `Size: ${size}`,
    'Used-by: n/a generated',
  ];
  const cost = costLineFor(engine);
  if (cost) lines.push(cost);
  const stages = stagesLineForSize(size);
  if (stages) lines.push(stages);
  lines.push(`Fleet-Task: ${fleetTask}`);
  return lines.join('\n');
}

// Block-mode gate (hooks/gate-modes.json, incident 01M9G8HYGK5QMZEYGHQC4Q681A):
// Claude Code Agent/Task spawns burn the Claude pool. Worker roles, and a brief
// with no Role, are denied. Read-only roles and read-only subagent types pass.
function applyClaudeWorkerAgentBlock(toolName, toolInput) {
  if (toolName !== 'Agent' && toolName !== 'Task') return;
  const { gateMode, recordGate, withPassLine } = require('./lib/gate-mode.js');
  const mode = gateMode(CLAUDE_WORKER_AGENT_GATE);
  if (mode === 'off') return;
  if (!toolInput || typeof toolInput !== 'object') toolInput = {};
  const subagentType = String(toolInput.subagent_type || '').trim();
  const prompt = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  const role = briefRole(prompt);
  if (role === 'executor') {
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
    return;
  }
  if (CLAUDE_WORKER_ALLOW_TYPES.has(subagentType)) return;
  if (role && CLAUDE_WORKER_ALLOW_ROLES.has(role)) return;
  // Sonnet-foreman exemption (fleet 01MA7EM0TY094ZEMSZSREM6AR0): Role foreman on sonnet passes
  // here only; the Engine-header, Cost-line and other brief checks below still run untouched.
  if (isSonnetForemanExempt(toolInput.model, role)) return;
  const who = role ? `Role ${role}` : 'no Role';
  const detail = `dispatch-model-guard: ${CLAUDE_WORKER_AGENT_GATE} ${toolName} ${who} denied`;
  if (mode === 'log') {
    recordGate(CLAUDE_WORKER_AGENT_GATE, detail);
    process.stderr.write(`${detail}\n`);
    return;
  }
  // After the two pass lines: read-only work has haiku roles; the main line must not absorb it.
  // Then the complete header a re-dispatch can copy (01M9SR06SA6PV9V5EFM8JR9RHA review fix): the
  // deny names what is missing and prints a header whose Role is an ALLOWED read-only role —
  // never the denied worker role, which this gate would deny again. Worker headers are labelled
  // explicitly: a worker Role on the Claude Agent tool is the denial, not a paste-ready route.
  const model = String(toolInput.model || '').trim();
  const header = completeBriefHeaderSuggestion(prompt, model);
  emitDeny(withPassLine(
    `${detail}. Foreman and implementer go through hetero dispatch, not the Claude Agent tool.`
    + `\n會過的完整 brief 標頭（Role 用會過的唯讀角色 ${PASS_AGENT_ROLE}；Worker 角色不能放在 Claude Agent 工具上，缺的補上再派）：\n${header}`,
    `${PASS_FOREMAN}\n${PASS_IMPLEMENTER}\n查資料、製表這類唯讀工作可以用 haiku 的唯讀角色（probe、hands），不要改由主線自己做。`,
  ));
  flushDenials();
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

let pmSeatWarned = false;

function warnIfPmSeatUndetermined(input) {
  if (pmSeatWarned) return;
  if (String((input && input.tool_name) || '') !== 'Agent') return;
  const status = pmConsoleStatus(input);
  if (status.undetermined) {
    pmSeatWarned = true;
    process.stderr.write('pm-console: cannot determine PM seat (no console.json mode, no fleet address)\n');
  }
}

// Read-only agent types that ship in agents/ (tools: no Edit/Write, no fleet). Exempt from the
// Fleet-Task gate below; hooks/subagent-budget.js keeps its own copy for the Lane exemption.
const READONLY_AGENT_TYPES = Object.freeze(['probe', 'hands', 'test-runner', 'transcript-digest']);
const PM_READ_ONLY_SUBAGENT_TYPES = Object.freeze(new Set([
  'Explore', 'Plan', 'web-fetch', 'claude-code-guide',
  ...READONLY_AGENT_TYPES, ...READONLY_AGENT_TYPES.map((t) => `autopilot:${t}`),
]));

function checkPmFleetTask(input, toolInput, prompt) {
  warnIfPmSeatUndetermined(input);
  const subagentType = String(toolInput.subagent_type || '').trim();
  if (PM_READ_ONLY_SUBAGENT_TYPES.has(subagentType)) return;
  const hasEngine = Boolean(engineTokenFromPrompt(prompt))
    || Boolean(findHeadMatch(prompt, /^Engine:\s*\S/));
  if (!hasEngine) return;

  const head = headLines(prompt, BRIEF_HEAD_WINDOW).join('\n');
  const res = resolvePmGate({
    repoRoot: (input && input.cwd) || process.cwd(),
    text: head,
  });
  if (!res.allowed) {
    const { gateMode, withPassLine } = require('./lib/gate-mode.js');
    const reason = res.reason
      + gateHint('先開或挑一個 open 的 fleet 任務，把 Fleet-Task: <id> 放進 brief 前 10 行再派工', 'hooks/README.md');
    if (gateMode('fleet-task-precondition') === 'block') {
      emitDeny(withPassLine(reason, 'Fleet-Task: <26 碼單號>'));
    }
  }
  if (res.note) {
    process.stderr.write(`dispatch-model-guard: ${res.note}\n`);
  }
}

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

// Read-only Role on subagent_type=general-purpose: that type carries write and fleet tools, so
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
  try {
    const subagentType = String(toolInput.subagent_type || '').trim();
    if (subagentType !== 'general-purpose') return;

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
    `dispatch-model-guard: Role: ${matchedRole} is read-only work but subagent_type is general-purpose (write + fleet tools). Re-dispatch with subagent_type: ${useType}.`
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
  const typeMatch = subagentType === '' || subagentType === 'general-purpose' || subagentType === 'Explore';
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
    if (own.length === 1 && own[0].used_pct < 85
      && !(typeof own[0].status === 'string' && /^ALERT_/i.test(own[0].status))) return;
  }
  const claudeOverloaded = claudeRows.length > 0
    && claudeRows.every((r) => r.used_pct >= 85 || (typeof r.status === 'string' && /^ALERT_/i.test(r.status)));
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
        const ceiling = r.pool.toLowerCase() === 'agy' ? agyReserveCeiling : 85;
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

// Fable/opus only. Intentional does not skip this. Exits on deny.
// Model present: after the engine-header check, before the guarded-engine allow.
// Model absent: not called — the effective model is the sonnet worker default, which
// never triggers a fable/opus cost line.
function denyIfMissingCostLine(config, prompt, modelForCost) {
  if (config.require_cost_line !== 'on') return;
  if (!missingCostLine(prompt, modelForCost)) return;
  const line = costLineFor(modelForCost);
  handleDeny(
    'dispatch-model-guard: require_cost_line: add this line within the first 6 lines: ' + line
    + gateHint('在 brief 前 6 行補上這行 Cost line 再派工', 'hooks/README.md'),
    config.mode,
  );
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
  const gate = escalationDecision(prompt, model, result && result.line ? result.engine : null);
  if (gate.needed) {
    handleDeny(
      "dispatch-model-guard: dispatched engine is above the CP default — add a line 'Escalation: <signal>'"
      + gateHint("在 brief 加一行 Escalation: <signal>（訊號見 references/model-routing.md）", 'hooks/README.md'),
      mode,
    );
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
  // denial on fail-closed header check (mode !== 'warn')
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
// a reason (false); ask leaves it pending (false). Spend measurement, not a gate: any write
// error fails open.
function recordBrainTierDispatch(input, prompt, modelRaw, reason, allowed) {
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
function recordAgentDispatchUsage(input, toolInput, prompt, effectiveModel, route = null) {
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
  // Single call site for the opus/fable implement block, all three tools (hooks.json may register a hook once).
  // fleet-dispatch-class.js no longer calls it, so a dispatch never gets two denies.
  const isFleetDispatch = toolName === 'mcp__fleet__dispatch';
  if (toolName === 'Agent' || toolName === 'Task' || isFleetDispatch) {
    let blockInput = input.tool_input || {};
    if (isFleetDispatch) {
      const { extractRoleHeader, resolveClassFromRole } = require('./fleet-dispatch-class.js');
      const briefInput = blockInput;
      const brief = briefInput.task || briefInput.content;
      blockInput = {
        ...briefInput,
        task: brief,
        class: typeof briefInput.class === 'string' ? briefInput.class : resolveClassFromRole(extractRoleHeader(brief)),
      };
    }
    const opusReason = opusImplBlock(toolName, blockInput);
    if (opusReason) {
      process.stdout.write(`${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: opusReason,
        },
      })}\n`);
      process.exit(0);
    }
  }
  if (toolName !== 'Agent' && toolName !== 'Task') { // fleet dispatch: only the block above applies
    process.exit(0);
  }

  applyClaudeWorkerAgentBlock(toolName, input.tool_input || {});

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
  // non-Claude seat/chair, where agent-dispatch-shed owns the model rewrite.
  let routed = mainSeatIsNonClaude() || !chairIsClaude() ? null : implementerRoute(toolInput, { cwd });
  if (routed) {
    const { engine } = routed.route;
    advisories.push(engine
      ? `implementer 預設路線：sonnet 工頭＋${engine.model} 實作（要例外就加 Implementer-exception: <理由>）`
      : 'implementer 預設路線：池內沒有讀得到餘量的引擎，退回 sonnet 實作（fallback）');
  }
  const exitAllow = () => {
    flushDenials();
    recordAgentDispatchUsage(input, toolInput, typeof toolInput.prompt === 'string' ? toolInput.prompt : '', routed ? routed.model : modelRaw, routed && routed.route);
    if (advisories.length > 0) {
      const msg = advisories.join('\n');
      process.stderr.write(msg + '\n');
      process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(routed ? { updatedInput: routed } : {}), additionalContext: msg } })}\n`);
    }
    process.exit(0);
  };
  const explicitModelRaw = String(toolInput.model || '').trim();
  const agentModelRaw = !explicitModelRaw
    ? resolveAgentFrontmatterModel(toolInput.subagent_type, cwd)
    : '';
  const modelRaw = explicitModelRaw || agentModelRaw;
  const model = modelRaw.toLowerCase();

  // model empty: the worker-level default decides outright — allow on sonnet via
  // updatedInput. The header check has nothing to match against and does not run
  // (a header check on an empty model would deny before the default could take
  // effect, making the default dead behaviour).
  if (!model) {
    const promptAbsent = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
    // No model to run: the effective model is the sonnet default, so the fable/opus
    // Cost line does not apply (the sonnet line is advisory only). The brief checks
    // that need no model still run, exactly as on the old allow path.
    checkPmFleetTask(input, toolInput, promptAbsent);
    checkMechanicalReroute(input, toolInput, promptAbsent);
    checkReadonlyRoleShadow(toolInput, promptAbsent);
    checkOverloadedClaudeMechanical(toolInput, promptAbsent, advisories);
    checkBriefSizeUsedByStages(config, promptAbsent, advisories);
    checkReportCapRule(promptAbsent, advisories, input);
    applyCpRoute(promptAbsent, 'sonnet', advisories, config.mode);
    flushDenials();
    // One advisory line for the default; it rides the same stderr + additionalContext
    // channel as every other advisory of this hook.
    if (mainSeatIsNonClaude()) {
      recordAgentDispatchUsage(input, toolInput, promptAbsent, null);
      advisories.push('預設 worker 等級 inherit（主席是本地／非 Claude 模型）');
      exitAllow();
    }
    recordAgentDispatchUsage(input, toolInput, promptAbsent, 'sonnet', routed && routed.route);
    advisories.push('預設 worker 等級 sonnet');
    const msg = advisories.join('\n');
    process.stderr.write(msg + '\n');
    process.stdout.write(`${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: routed || { ...toolInput, model: 'sonnet' },
        additionalContext: msg,
      },
    })}\n`);
    process.exit(0);
  }

  if (mainSeatIsNonClaude() && (/^(sonnet|opus|haiku)$/.test(model) || /^claude-/.test(model))) {
    advisories.push(`本地模型席指定了 Claude 模型 ${modelRaw}，會用 Claude 額度`);
  }

  const promptRaw = typeof toolInput.prompt === 'string' ? toolInput.prompt : '';
  let firstLine = null;
  for (const line of promptRaw.split('\n')) {
    if (line.trim().length > 0) {
      firstLine = line;
      break;
    }
  }

  // require_engine_header check (model present)
  if (config.require_engine_header === 'on') {

    let headerMatch = false;
    if (firstLine !== null) {
      const m = firstLine.match(/^Engine:\s*(\S+)/);
      if (m) {
        const token = m[1].toLowerCase();
        if (token === model || token.startsWith(model + '@')) {
          headerMatch = true;
        }
      }
    }

    if (!headerMatch) {
      const got = firstLine !== null ? firstLine : '(none)';
      handleDeny(
        `dispatch-model-guard: prompt line 1 must be "Engine: <model>…" matching model: ${modelRaw} (got: ${got}). `
        + 'Generate the header with scripts/dispatch-brief-header.js.'
        + headerDenialSuffix(promptRaw, modelRaw, { engineBy: 'self', laneBy: 'other' })
        + gateHint('brief 第 1 行改成與 model: 一致的 "Engine: <model>"', 'hooks/README.md'),
        config.mode
      );
    }
  }

  // Cost line, after the header check and before the guarded-engine allow.
  // `(intentional: …)` does not skip it: handleGuard's allow path is below.
  denyIfMissingCostLine(config, promptRaw, modelRaw);

  // PM Console hard block: Engine dispatches require an open Fleet-Task, except read-only types.
  checkPmFleetTask(input, toolInput, promptRaw);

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
  const brainReason = isOpusFableModel(modelRaw) ? modelReasonFromBrief(promptRaw) : null;

  // guarded models check (decided here so the ledger knows which model will run)
  const isPlan = toolInput.mode === 'plan';
  const effectiveGuarded = isPlan
    ? config.guarded_models
    : Array.from(new Set([...config.guarded_models, ...config.guarded_models_implementing]));
  const hit = effectiveGuarded.some((token) => model.includes(token));
  const acknowledged = firstLine !== null
    && /^Engine:/.test(firstLine)
    && (INTENTIONAL_RE.test(firstLine) || brainReason !== null);

  if (isOpusFableModel(modelRaw)) {
    // The implementer route's rewrite applies only on the allow path (exitAllow); a deny or a
    // guarded warn/ask exit leaves the requested model.
    const runsRouted = routed && brainReason !== null && (!hit || (config.mode === 'remind' && acknowledged));
    const brainDenied = denials.length > 0;
    recordBrainTierDispatch(
      input,
      promptRaw,
      brainDenied ? modelRaw : (runsRouted ? routed.model : modelRaw),
      brainReason,
      brainDenied ? false : (brainReason !== null ? config.mode !== 'ask' : config.mode === 'warn'),
    );
    if (brainReason === null) {
      handleDeny(
        `dispatch-model-guard: model '${modelRaw}' (opus/fable) requires its justification — add a non-empty `
        + '"Model-Reason: <why>" line within the first 8 lines of the brief and re-dispatch'
        + gateHint('在 brief 前 8 行補一行 "Model-Reason: <why>" 再重新派工', 'hooks/README.md'),
        config.mode,
      );
    }
  }

  applyCpRoute(promptRaw, routed ? routed.model : modelRaw, advisories, config.mode);

  if (hit) {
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
