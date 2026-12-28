'use strict';
/**
 * class-escalation.js — class-escalation reader and L-path policy (plan 2026-12-07-class-escalation §3,§5,§6,§7).
 *
 * Failure it prevents: a recurring-patch ticket (the same class of fault patched again and again) is sized S/M by a lane
 * and gets patched a third time with no baseline, one seat and no cross-family review.
 *
 * THE INTERFACE TO THE HUB LIVES ONLY IN `INTERFACE` BELOW (agreed with fleet--claude 2026-12-07, not yet final;
 * fleet will notify on final). Change names there, nowhere else.
 *   hub `fleet task show <id> --json`, top level (same level as priority):
 *     class: "<slug>"                                         slug [a-z0-9-]{1,40}
 *     escalation: {level:"class_ticket"|"none", class_task_id:"<26>", reason:"p0"|"repeat_14d"|"reject_2"|"operator_2"}
 *     measured: {metric, before, unit, at_ms}                 baseline, required on the L path
 *   fallback while the hub has no field: a body line `Class: <slug>` (the last such line wins) and `Measured: <text>`.
 * Hub fields win over body lines.
 *
 * Pure functions, no I/O.
 */

const INTERFACE = Object.freeze({
  HUB_CLASS_FIELD: 'class',
  HUB_ESCALATION_FIELD: 'escalation',
  HUB_MEASURED_FIELD: 'measured',
  ESCALATION_LEVEL_ON: 'class_ticket',
  // Task text fields searched for the body-line fallback, in order.
  BODY_TEXT_FIELDS: Object.freeze(['body', 'text', 'description', 'brief', 'title']),
  CLASS_SLUG_RE: /^[a-z0-9-]{1,40}$/,
  CLASS_LINE_RE: /^[ \t]*Class:[ \t]*([a-z0-9-]{1,40})[ \t]*$/,
  CLASS_DECL_RE: /^[ \t]*Class:/,
  MEASURED_DECL_RE: /^[ \t]*Measured:/,
  MEASURED_LINE_RE: /^[ \t]*Measured:[ \t]*(\S.*)$/,
  // A body-line class alone escalates only for these slugs; a hub escalation.level of ESCALATION_LEVEL_ON always does.
  ESCALATING_CLASSES: Object.freeze(['recurring-patch']),
  REASONS: Object.freeze(['p0', 'repeat_14d', 'reject_2', 'operator_2']),
});

const SIZES = ['XS', 'S', 'S_compile', 'M', 'L', 'XL'];
const FLOOR_SIZE = 'L';
const MAX_ROUNDS = 2;
const SMALL_FIX_SIZES = ['XS', 'S', 'S_compile'];

function isObj(x) { return x !== null && typeof x === 'object' && !Array.isArray(x); }

function bodyText(task) {
  const parts = [];
  for (const f of INTERFACE.BODY_TEXT_FIELDS) if (typeof task[f] === 'string') parts.push(task[f]);
  return parts.join('\n');
}

// The FINAL declaration line (decl) decides; its value is validated afterwards (re). An empty/invalid final line = none.
function lastMatch(text, declRe, re) {
  let last = null;
  for (const line of text.split(/\r?\n/)) if (declRe.test(line)) last = line;
  if (last === null) return null;
  const m = re.exec(last);
  return m ? m[1] : null;
}

function measuredOk(m) {
  return isObj(m) && typeof m.metric === 'string' && m.metric.trim() !== ''
    && m.before !== undefined && m.before !== null && String(m.before).trim() !== '';
}

/**
 * Read the escalation facts from a hub task JSON (and its text).
 * -> { class, escalated, level, reason, class_task_id, measured_ok, source: 'hub'|'body'|'none' }
 */
function readEscalation(task) {
  const t = isObj(task) ? task : {};
  const hubClass = typeof t[INTERFACE.HUB_CLASS_FIELD] === 'string' && INTERFACE.CLASS_SLUG_RE.test(t[INTERFACE.HUB_CLASS_FIELD])
    ? t[INTERFACE.HUB_CLASS_FIELD] : null;
  const esc = isObj(t[INTERFACE.HUB_ESCALATION_FIELD]) ? t[INTERFACE.HUB_ESCALATION_FIELD] : null;
  const text = bodyText(t);
  const bodyClass = lastMatch(text, INTERFACE.CLASS_DECL_RE, INTERFACE.CLASS_LINE_RE);
  const cls = hubClass || bodyClass;
  const hubOn = Boolean(esc && esc.level === INTERFACE.ESCALATION_LEVEL_ON);
  // An escalating body `Class:` line is sufficient on its own (spec: hub level OR body line); a hub class alone (level none) never escalates.
  const classOn = Boolean(bodyClass && INTERFACE.ESCALATING_CLASSES.includes(bodyClass));
  const hubMeasured = t[INTERFACE.HUB_MEASURED_FIELD];
  const bodyMeasured = lastMatch(text, INTERFACE.MEASURED_DECL_RE, INTERFACE.MEASURED_LINE_RE);
  const escalated = hubOn || classOn;
  return {
    class: cls,
    escalated,
    level: hubOn ? INTERFACE.ESCALATION_LEVEL_ON : (classOn ? 'class_ticket' : 'none'),
    reason: hubOn && INTERFACE.REASONS.includes(esc.reason) ? esc.reason : null,
    class_task_id: hubOn && typeof esc.class_task_id === 'string' ? esc.class_task_id : null,
    measured_ok: measuredOk(hubMeasured) || Boolean(bodyMeasured),
    source: hubClass || hubOn || measuredOk(hubMeasured) ? 'hub' : (bodyClass || bodyMeasured ? 'body' : 'none'),
  };
}

/** Escalated work is never below L. A larger size stays. */
function effectiveSize(size, esc) {
  if (!esc || !esc.escalated) return size || null;
  const cur = SIZES.indexOf(size);
  return cur > SIZES.indexOf(FLOOR_SIZE) ? size : FLOOR_SIZE;
}

/** Small class: one lane, no architecture change, fix within S. */
function isSmallClass({ lanes, architectureChange, fixSize }) {
  return Number(lanes) === 1 && architectureChange === false && SMALL_FIX_SIZES.includes(fixSize);
}

function isGoogle(engineOrFamily) {
  const { normalizeFamily } = require('./seat-fallback');
  const e = String(engineOrFamily || '').trim();
  const [head, ...rest] = e.split('/');
  // `agy/<model>` is the Antigravity harness; its non-Claude models are Google's.
  if (rest.length && head.toLowerCase() === 'agy' && !/claude|opus|sonnet|haiku/i.test(rest.join('/'))) return true;
  return [e, ...rest].some((x) => normalizeFamily(x) === 'google');
}

/** Trio code loop: at least one reviewed seat must be non-Google (and the loop must have seats). */
function codeLoopFamiliesOk(engines) {
  const list = (engines || []).filter(Boolean);
  return list.length > 0 && list.some((e) => !isGoogle(e));
}

/**
 * The route one ticket takes.
 * small class (single lane, no arch change, fix <= S): one hetero seat writes the root cause, lead signs off; no L floor.
 * otherwise escalated: size >= L, trio plan, frozen plan loop, trio code loop with a non-Google seat, <= 2 rounds per stage,
 * Measured baseline required before implement.
 */
function policyFor(esc, { size, small } = {}) {
  if (!esc || !esc.escalated) return { escalated: false, size: size || null, route: 'normal' };
  if (small) {
    return {
      escalated: true, size: size || null, route: 'small-class',
      root_cause: { seats: 1, engine: 'hetero' }, signoff: 'lead',
      baseline_required: true, max_rounds: MAX_ROUNDS,
    };
  }
  return {
    escalated: true, size: effectiveSize(size, esc), route: 'L',
    plan: 'trio', plan_loop: 'frozen',
    code_loop: { seats: 3, min_non_google: 1 },
    max_rounds: MAX_ROUNDS, baseline_required: true,
  };
}

/** Baseline gate before implement: escalated and no Measured baseline = block. */
function baselineGate(esc) {
  if (!esc || !esc.escalated) return { ok: true };
  if (esc.measured_ok) return { ok: true };
  return { ok: false, code: 'BASELINE_REQUIRED', reason: 'escalated ticket has no Measured baseline (hub `measured` {metric,before,unit,at_ms} or a `Measured:` line)' };
}

/** Round cap per trio stage. */
function roundGate(round) {
  const n = Number(round);
  return Number.isInteger(n) && n >= 1 && n <= MAX_ROUNDS
    ? { ok: true } : { ok: false, code: 'ROUND_CAP', reason: `trio stage round ${round} is over the cap of ${MAX_ROUNDS}; adjudicate by the lead/PM` };
}

/** Non-code lane close check: a done close needs a class field on the ticket. */
function closeClassGate(task) {
  const e = readEscalation(task);
  if (e.class) return { ok: true, class: e.class };
  return { ok: false, code: 'CLASS_REQUIRED', reason: 'ticket has no class (hub `class` field or a `Class: <slug>` line); name the fault class before closing' };
}

module.exports = {
  INTERFACE, SIZES, FLOOR_SIZE, MAX_ROUNDS,
  readEscalation, effectiveSize, isSmallClass, policyFor, baselineGate, roundGate, closeClassGate,
  codeLoopFamiliesOk, isGoogle,
};
