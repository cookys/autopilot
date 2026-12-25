'use strict';

// Shed routing for mechanical briefs (Role inventory|summary|chores, Size XS|S).
// Lives in hooks/lib/ with one shared implementation; the fleet-dispatch-class hook that
// used to own this code was deleted (PM ruling 2026-12-19: 純成本規則刪除, Fleet-Task
// 01MA7Q5280E081C83MCY7SBA7E), and its last consumer agent-dispatch-shed.js was dismantled
// with it (batch-C teardown 2026-12-25) — kept for the data-class-gate coverage that still
// exercises applyShedRouting directly.

const { readBurnMoreSignal } = require('../../scripts/lib/shed-route.js');
const { checkLane, loadPolicy, loadLanes } = require('../../scripts/lib/data-class-policy.js');

const HEAD_LINE_LIMIT = 15;
const ROLE_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?role(?:\*\*)?\s*:\s*(.*)$/i;
const SIZE_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?size(?:\*\*)?\s*:\s*(.*)$/i;
const ENGINE_LINE_RE = /^(\s*(?:[-*]\s+)?(?:\*\*)?engine(?:\*\*)?\s*:\s*)(.*)$/i;
const ENGINE_PIN_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?engine-pin(?:\*\*)?\s*:/i;
const HEADER_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?[a-z0-9_-]+(?:\*\*)?\s*:/i;
const SHED_LINE_RE = /^\s*shed\s*:/im;
const SHED_ROLES = new Set(['inventory', 'summary', 'chores']);
const SHED_SIZES = new Set(['XS', 'S']);
// RT: when the pool is tight (AUTOPILOT_POOL_TIGHT=1) the reassignment order is
// agy, codex first and grok is never a target.
const TIGHT_FIRST = ['agy', 'codex'];
const TIGHT_REMOVED = new Set(['grok']);

function orderTargets(targets, env) {
  if (!env || env.AUTOPILOT_POOL_TIGHT !== '1') return targets;
  const kept = targets.filter((t) => !TIGHT_REMOVED.has(t));
  return [
    ...TIGHT_FIRST.filter((t) => kept.includes(t)),
    ...kept.filter((t) => !TIGHT_FIRST.includes(t)),
  ];
}

function extractRoleHeader(task) {
  if (typeof task !== 'string' || !task) return null;
  const lines = task.replace(/\r\n/g, '\n').split('\n').slice(0, HEAD_LINE_LIMIT);
  for (const line of lines) {
    const match = line.match(ROLE_LINE_RE);
    if (match) {
      return match[1].replace(/^[`"'*]+|[`"'*]+$/g, '').trim();
    }
  }
  return null;
}

function insertShedLine(lines, shedLine) {
  let lastHeaderIdx = -1;
  const limit = Math.min(lines.length, HEAD_LINE_LIMIT);
  for (let i = 0; i < limit; i++) {
    if (HEADER_LINE_RE.test(lines[i])) {
      lastHeaderIdx = i;
    } else if (lastHeaderIdx !== -1) {
      break;
    }
  }
  const out = lines.slice();
  if (lastHeaderIdx === -1) {
    out.unshift(shedLine);
  } else {
    out.splice(lastHeaderIdx + 1, 0, shedLine);
  }
  return out.join('\n');
}

const LANE_HEAD_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?lane(?:\*\*)?\s*:\s*(\S+)/i;

// M1 data-class gate: a shed target is an engine switch, so the brief's Lane decides if the
// target family may see the data. Unregistered or unreadable lane = private (fail-closed).
function shedTargetAllowed(headLines, engine) {
  let lane = '';
  for (const line of headLines) {
    const m = line.match(LANE_HEAD_RE);
    if (m) { lane = m[1].replace(/^[`"'*]+|[`"'*]+$/g, ''); break; }
  }
  try {
    return checkLane({ lane, engine }, loadPolicy(), loadLanes()).ok;
  } catch {
    return false;
  }
}

function applyShedRouting(toolInput) {
  const task = toolInput && toolInput.task;
  if (typeof task !== 'string' || !task) return task;
  if (process.env.AUTOPILOT_SHED_ROUTE === '0') return task;
  if (SHED_LINE_RE.test(task)) return task;

  const roleHeader = extractRoleHeader(task);
  if (!roleHeader) return task;
  const roleToken = roleHeader.toLowerCase().match(/^[a-z0-9_-]+/);
  if (!roleToken || !SHED_ROLES.has(roleToken[0])) return task;

  const lines = task.replace(/\r\n/g, '\n').split('\n');
  const headLines = lines.slice(0, HEAD_LINE_LIMIT);
  let sizeVal = '';
  let hasEnginePin = false;
  for (const line of headLines) {
    const sm = line.match(SIZE_LINE_RE);
    if (sm) sizeVal = sm[1].replace(/^[`"'*]+|[`"'*]+$/g, '').trim().toUpperCase();
    if (ENGINE_PIN_LINE_RE.test(line)) hasEnginePin = true;
  }
  if (!sizeVal && typeof toolInput.size === 'string') {
    sizeVal = toolInput.size.trim().toUpperCase();
  }
  if (!SHED_SIZES.has(sizeVal)) return task;

  if (hasEnginePin) {
    return insertShedLine(lines, 'Shed: skipped reason=pinned');
  }

  const sig = readBurnMoreSignal({ env: process.env, now: new Date() });
  if (!sig.ok) {
    if (sig.reason === 'off') return task;
    const reasonMap = { no_file: 'missing', unreadable: 'missing', bad_schema: 'schema', stale: 'stale' };
    return insertShedLine(lines, `Shed: skipped reason=${reasonMap[sig.reason] || 'missing'}`);
  }

  const rules = sig.data.shed.rules;
  const undispatchable = new Set(Array.isArray(rules.undispatchable) ? rules.undispatchable : []);
  const dispatchable = orderTargets(rules.targets_in_order, process.env).filter(
    (t) => typeof t === 'string' && t && !undispatchable.has(t),
  );
  if (!dispatchable.length) {
    return insertShedLine(lines, 'Shed: skipped reason=no_target');
  }
  const chosen = dispatchable.find((t) => shedTargetAllowed(headLines, t));
  if (!chosen) {
    return insertShedLine(lines, 'Shed: skipped reason=data_class');
  }

  const rewritten = lines.slice();
  for (let i = 0; i < Math.min(rewritten.length, HEAD_LINE_LIMIT); i++) {
    if (ENGINE_LINE_RE.test(rewritten[i])) {
      rewritten[i] = rewritten[i].replace(ENGINE_LINE_RE, `$1${chosen}`);
      break;
    }
  }
  return insertShedLine(
    rewritten,
    `Shed: hit engine=${chosen} run_id=${sig.data.run_id} signal_at=${sig.data.generated_at}`,
  );
}

module.exports = { applyShedRouting, extractRoleHeader };