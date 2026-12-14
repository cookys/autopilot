'use strict';
/**
 * pm-force.js — shared PM-seat forced bypass for the guard hooks
 * (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF).
 *
 * The PM seat (fleet address member `pm--claude`) may force a call through a guard that would
 * otherwise block it, by carrying a non-empty reason. The four guards that honour this —
 * pm-terminal-call-guard, foreman-guard, pm-intake-b, pm-intake-c — all call into this one module
 * so the seat test, the reason extraction and the audit write can never drift apart.
 *
 * Semantics (identical for every guard):
 *   - PM seat + non-empty reason  -> the guard lets the call through and appends ONE audit line.
 *   - any other seat carrying the flag -> still blocked; the guard appends `pm_force_not_pm` to its
 *     block message.
 *   - an empty reason (any seat) -> never bypasses; the guard blocks as usual.
 *
 * The force reason comes from the tool call:
 *   - Bash: the command carries `--pm-force "<reason>"` (also `--pm-force '…'`, `--pm-force=<r>`,
 *     `--pm-force <r>`). The value is a quoted string (spaces allowed) or a single bare word.
 *   - MCP: the tool_input field `pm_force` (a non-empty string).
 *
 * Audit line: `${AUTOPILOT_HOME:-$HOME/.autopilot}/state/pm-force-audit.jsonl` — one JSON object per
 * bypass `{at, actor, task, op, bypassed, reason}`. The write is best-effort: an audit failure must
 * never break a guard (a guard that cannot write its audit still makes its own decision).
 *
 * This module only reads env and appends a file; it never spawns, so it needs no spawn allow-list.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const PM_MEMBER = 'pm--claude';
const NOT_PM_TAG = 'pm_force_not_pm';

// The session seat member: the last `/` segment of the fleet address (FLEET_ADDRESS, else
// AUTOPILOT_FLEET_ADDRESS — the seat-address source these hooks already use), with any `@<host>`
// suffix stripped. Same parse as _shared/fleet-seat.js and lib/pm-resume.js.
function memberOf(env) {
  const raw = String((env && (env.FLEET_ADDRESS || env.AUTOPILOT_FLEET_ADDRESS)) || '');
  if (!raw.trim()) return '';
  return raw.trim().split('/').pop().replace(/@.*$/, '');
}

// True only for the PM seat (member `pm--claude`).
function isPmSeat(env) {
  return memberOf(env) === PM_MEMBER;
}

// Scan a Bash command for `--pm-force`. Returns { present, reason }: `present` is true when the flag
// token appears; `reason` is the trimmed value of the first occurrence that carries a non-empty value
// (a quoted string, or a single bare word), or '' when none does.
function bashForce(command) {
  const s = String(command || '');
  const flagRe = /--pm-force(?==|[\s]|$)/g;
  let present = false;
  let reason = '';
  let m;
  while ((m = flagRe.exec(s)) !== null) {
    present = true;
    let i = m.index + m[0].length;
    const glued = i < s.length && s[i] === '=';
    if (glued) i += 1; // `--pm-force=value`
    // The whitespace skip belongs to the SPACE-separated form only (`--pm-force value`). After an
    // `=`, a following space or end-of-string is an EMPTY value: skipping it would let
    // `--pm-force= <next-arg>` steal the next CLI token as a non-empty reason and bypass a guard.
    if (!glued) {
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
    }
    if (i >= s.length) continue;
    const c = s[i];
    if (glued && (c === ' ' || c === '\t')) continue; // `--pm-force= ` — empty glued value
    if (c === '"' || c === "'") {
      const q = c;
      let j = i + 1;
      let val = '';
      while (j < s.length) {
        if (q === '"' && s[j] === '\\' && j + 1 < s.length) { val += s[j + 1]; j += 2; continue; }
        if (s[j] === q) break;
        val += s[j];
        j += 1;
      }
      reason = val;
    } else {
      let val = '';
      while (i < s.length && !/[\s;&|`$()<>]/.test(s[i])) { val += s[i]; i += 1; }
      reason = val;
    }
    if (reason.trim() !== '') break; // the first non-empty value wins
  }
  return { present, reason: reason.trim() };
}

// True when the tool call carries the force flag at all — `pm_force` as a tool_input key, or a
// `--pm-force` token in a Bash command — even when the reason is empty. Used to tag a non-PM block.
function forceFlagPresent(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (Object.prototype.hasOwnProperty.call(ti, 'pm_force')) return true;
  if (toolName === 'Bash' && typeof ti.command === 'string' && /--pm-force(?==|[\s]|$)/.test(ti.command)) return true;
  return false;
}

// The force reason of one tool call, or '' when absent or empty. MCP `pm_force` wins; otherwise the
// Bash `--pm-force` value. Both are trimmed; whitespace-only counts as absent.
function forceReason(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const fromParam = ti.pm_force;
  if (typeof fromParam === 'string' && fromParam.trim() !== '') return fromParam.trim();
  if (toolName === 'Bash' && typeof ti.command === 'string') return bashForce(ti.command).reason;
  return '';
}

// One decision for a guard: the caller needs to know whether to bypass (allow + audit) or, for a
// non-PM that carried the flag, to append `pm_force_not_pm` to its block message.
//   bypass : PM seat AND a non-empty reason -> allow.
//   notPm  : the flag is present but the seat is not PM -> keep the block, add the tag.
function decision(toolName, toolInput, env) {
  const isPm = isPmSeat(env);
  return {
    isPm,
    op: typeof toolName === 'string' ? toolName : '',
    reason: forceReason(toolName, toolInput),
    bypass: isPm && forceReason(toolName, toolInput) !== '',
    notPm: !isPm && forceFlagPresent(toolName, toolInput),
    notPmTag: NOT_PM_TAG,
  };
}

// The audit file: ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/pm-force-audit.jsonl.
function auditFile(env) {
  const e = env || process.env;
  const home = (e.AUTOPILOT_HOME && String(e.AUTOPILOT_HOME).trim()) || path.join(e.HOME || os.homedir(), '.autopilot');
  return path.join(home, 'state', 'pm-force-audit.jsonl');
}

// Append one JSON audit line for a bypass and return the file written (null when the write failed).
// record: {at?, actor?, task?, op?, bypassed?, reason?}. `bypassed` is the list of guard names this
// call was forced through; `actor` defaults to the PM seat member. Best-effort: never throws.
function audit(record, env) {
  try {
    const e = env || process.env;
    const r = record && typeof record === 'object' ? record : {};
    const row = {
      at: typeof r.at === 'string' && r.at ? r.at : new Date().toISOString(),
      actor: typeof r.actor === 'string' && r.actor ? r.actor : (memberOf(e) || 'unknown'),
      task: typeof r.task === 'string' ? r.task : '',
      op: typeof r.op === 'string' ? r.op : '',
      bypassed: Array.isArray(r.bypassed) ? r.bypassed : [],
      reason: typeof r.reason === 'string' ? r.reason : '',
    };
    const file = auditFile(e);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

module.exports = { isPmSeat, forceReason, forceFlagPresent, decision, audit, auditFile, memberOf, PM_MEMBER, NOT_PM_TAG };
