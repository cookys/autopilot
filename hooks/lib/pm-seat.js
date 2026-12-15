'use strict';
/**
 * pm-seat.js — shared PM-seat identification + note-based force-pass for the guard hooks
 * (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF).
 *
 * Aligned with the fleet's shipped approach (courier `decisions.toml`): a seat IS the PM seat
 * when its full fleet address (namespace/courier/member, trailing `@<session>` stripped) equals
 * the courier config's `decision_pm_seat` or one of `decision_pm_legacy_seats`. No env-var PM
 * marker (FLEET_COURIER_PATROL_PM and the like) is consulted; only those two keys are read.
 * Fail closed: config file absent/unreadable, both keys unset, a malformed value, or an
 * unresolvable seat address all mean "not the PM seat".
 *
 * The reason rides the structured `note` field of an MCP tool call only — a Bash command
 * string never supplies one. A blocked call passes only when (a) this seat is the PM seat,
 * (b) the call carries a non-empty `note` (at least four characters after trim), and
 * (c) the skipped rule is not in the never-bypass set (isNeverBypass: tier-2 destructive ops,
 * credentials/keys, ~/.claude read/write, fleet approve). Every pass appends ONE JSON line to
 * `<fleet state dir>/pm-force-pass.jsonl` (state dir from the existing helper
 * hooks/lib/lease-lib.js fleetStateDir):
 *   { at, seat, task_id, hook, rule, reason }
 * Fail closed: if the audit line cannot be written, the call is NOT let through.
 *
 * WHO MAY CALL notePass — the same four guard hooks as lib/pm-force.js:
 *   - hooks/pm-terminal-call-guard.js (rule 'terminal-call')
 *   - hooks/foreman-guard.js          (its own rule id: sleep / while-wait / bash-cap / …)
 *   - hooks/pm-intake-b.js            (rule 'intake-verdict')
 *   - hooks/pm-intake-c.js            (rule 'constraint-forbid' | 'constraint-compliance' | 'ref-unreadable' | 'constraint')
 * The red-line guards (tier-2 destructive ops, credential/key scans, claude-home-read-guard,
 * fleet approve) never call this module, and isNeverBypass() keeps their rule categories out of
 * the pass path even inside the four.
 *
 * This module deliberately does NOT require lib/pm-force.js: pm-force.test.js pins the
 * four-caller set of that module against the whole hooks/ tree.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ownerAddress } = require('../../scripts/lib/fleet-task.js');
const { fleetStateDir } = require('./lease-lib.js');

// Same full-address shape the fleet courier validates (namespace/courier/member), same regex
// scripts/lib/fleet-task.js uses for ownerAddress.
const ADDR_RE = /^[^/\s]+\/[^/\s]+\/[^/\s]+$/;
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// Rule categories a PM seat may NEVER force through, even with a note. The four guard hooks
// name their skipped rule here; these patterns are the shared never-bypass list (tier-2
// destructive ops, credentials/keys, the real ~/.claude, fleet approve judgement).
const NEVER_BYPASS_PATTERNS = [
  /\b(tier2|tier-2|destructive|unrecoverable)\b/i, // tier-2 破壞性操作
  /\b(secret|secrets|credential|credentials|key|keys|pii|redact|leak|token|certificate|password)\b/i, // 憑證或金鑰
  /\bclaude[-_ ]?home\b/i, // 讀寫 ~/.claude
  /\b(approve|approval)\b/i, // fleet approve
];

// The courier decisions file: env override (tests) else the fleet courier's own path
// (<home>/.config/fleet/decisions.toml, beside hub.toml — the same config dir the courier's
// decisions_toml_path() uses).
function configPath(env) {
  const e = env || process.env;
  const over = typeof e.AUTOPILOT_PM_SEAT_CONFIG === 'string' ? e.AUTOPILOT_PM_SEAT_CONFIG.trim() : '';
  if (over) return over;
  const home = typeof e.HOME === 'string' && path.isAbsolute(e.HOME) ? e.HOME : os.homedir();
  return path.join(home, '.config', 'fleet', 'decisions.toml');
}

// --- decisions.toml: a closed strict subset — the two PM-seat keys at root level only ---
//
// Only ROOT-level lines — from the start of the file up to the first [table] header — are read,
// and only two exact whole-line forms are accepted (trailing whitespace or a # comment after
// the value is fine):
//   decision_pm_seat = "addr"
//   decision_pm_legacy_seats = ["addr", "addr"]     (one line, may be empty)
// each `addr` matching the full-address shape below. The address charset admits no backslash
// or quote, so any escape character inside the string fails the match. Any other writing of
// these two keys — a multi-line array, a multi-line string, an escape, a duplicate definition,
// an out-of-set value, or trailing garbage — makes the WHOLE config "not the PM" (fail closed,
// before any pass is granted). Other keys' lines are ignored, except that a `"""` or `'''`
// multi-line string body is skipped to its closing delimiter so string content can never be
// mistaken for a key (no escape handling of any kind — a `\U` or the like is just an
// out-of-charset character that invalidates the config when it sits in a PM key value).
const PM_ADDR = '[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]+){1,2}';
const PM_SEAT_LINE_RE = new RegExp(`^decision_pm_seat\\s*=\\s*"(${PM_ADDR})"\\s*(?:#.*)?$`);
const PM_LEGACY_KEY_RE = /^decision_pm_legacy_seats\b/;
const PM_LEGACY_LINE_RE = /^decision_pm_legacy_seats\s*=\s*(\[[^\[\]\n]*\])\s*(?:#.*)?$/;
const PM_LEGACY_ITEM_RE = new RegExp(`^"(${PM_ADDR})"$`);

// The one-line array body `[ … ]` of a legacy-seats line: `[]` or quoted addresses separated
// by single commas. Any other body (a bare element, a trailing comma, garbage inside) is null.
function pmLegacyArray(body) {
  const inner = body.slice(1, -1);
  if (inner.trim() === '') return [];
  const out = [];
  for (const part of inner.split(',')) {
    const m = PM_LEGACY_ITEM_RE.exec(part.trim());
    if (!m) return null;
    out.push(m[1]);
  }
  return out;
}

// The two PM-seat keys of the text under the closed subset (see above): { primary, legacy } —
// primary a string, legacy an array — each undefined when the key is absent, or null when the
// config is not in the accepted subset (fail closed: nobody is the PM).
function pmSeatKeys(text) {
  let primary;
  let legacy;
  let primarySeen = false;
  let legacySeen = false;
  let multi = null; // a """ or ''' opened by an ignored line, closed on a later one
  let pastRoot = false; // a [table] header was seen: the rest of the file is out of scope
  for (const raw of String(text).split('\n')) {
    if (multi) {
      if (raw.indexOf(multi) < 0) continue;
      multi = null; // closed on this line; its remainder is ignored
      continue;
    }
    if (pastRoot) continue;
    const line = raw.trim();
    if (line === '') continue;
    if (line[0] === '[') { pastRoot = true; continue; } // a [table] / [[array]] header
    if (/^decision_pm_seat\b/.test(line)) {
      if (primarySeen) return null; // a duplicate key is malformed
      const m = PM_SEAT_LINE_RE.exec(line);
      if (!m) return null; // any other writing of the key is malformed
      primary = m[1];
      primarySeen = true;
      continue;
    }
    if (PM_LEGACY_KEY_RE.test(line)) {
      if (legacySeen) return null; // a duplicate key is malformed
      const m = PM_LEGACY_LINE_RE.exec(line);
      const arr = m ? pmLegacyArray(m[1]) : null;
      if (!arr) return null; // any other writing of the key is malformed
      legacy = arr;
      legacySeen = true;
      continue;
    }
    // another key: ignored, but a multi-line string OPENING starts a skip until its close
    const ml = line.match(/("""|''')/);
    if (ml && line.slice(line.indexOf(ml[1]) + ml[1].length).indexOf(ml[1]) < 0) multi = ml[1];
  }
  return { primary, legacy };
}

// The PM seat list from decisions.toml: `decision_pm_seat` (one full address) plus
// `decision_pm_legacy_seats` (one-line array of full addresses), read under the closed strict
// subset above. An unreadable file or a file outside the subset is null (fail closed: no list,
// no PM); an array (possibly empty) otherwise.
function pmSeats(env) {
  let text;
  try {
    text = fs.readFileSync(configPath(env), 'utf8');
  } catch {
    return null;
  }
  const keys = pmSeatKeys(text);
  if (!keys) return null; // malformed config: nobody is the PM
  const seats = [];
  const take = (s) => {
    if (s && !seats.includes(s)) seats.push(s); // the closed subset already guarantees the shape
  };
  if (typeof keys.primary === 'string') take(keys.primary);
  if (Array.isArray(keys.legacy)) for (const s of keys.legacy) take(s);
  return seats;
}

// This session's fleet seat address (ns/courier/member, @session stripped), or null. The seat
// comes from the existing resolver: the FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS env (as
// _shared/fleet-seat.js reads them) else scripts/lib/fleet-task.js ownerAddress() (the
// `fleet whoami --session` fallback every seat-gated hook already performs).
function thisSeat(env) {
  const e = env || process.env;
  const fromEnv = String(e.FLEET_ADDRESS || e.AUTOPILOT_FLEET_ADDRESS || '').trim().replace(/@.*$/, '');
  if (ADDR_RE.test(fromEnv)) return fromEnv;
  try {
    const addr = ownerAddress();
    if (addr && ADDR_RE.test(addr)) return addr;
  } catch { /* unresolvable: fail closed */ }
  return null;
}

// True only when this session's seat is the PM seat per decisions.toml (fail closed).
function isPmSeat(env) {
  const seat = thisSeat(env);
  if (!seat) return false;
  const seats = pmSeats(env);
  return Boolean(seats && seats.includes(seat));
}

// The shared never-bypass list: a rule in these categories is never let through by the
// PM force-pass, whatever the seat and whatever the note.
function isNeverBypass(rule) {
  const r = String(rule || '');
  if (!r) return false;
  return NEVER_BYPASS_PATTERNS.some((re) => re.test(r));
}

// The non-empty reason of a tool call, or '': the structured `note` field of an MCP tool call
// only — a Bash command string never supplies a note (no `--note` parsing, fail closed). A note
// counts when it is non-blank and at least four characters after trim. `toolName` is kept for
// the caller contract; it no longer changes the result.
function noteOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.note === 'string' && ti.note.trim().length >= 4) return ti.note.trim();
  return '';
}

// The audit row's subject: the structured `task_id` field when it is a full 26-char id, else
// the structured `message_id` field the same way, else null. A Bash command string and any
// other field — a note's text, an argument, a prefix — never name the subject. `toolName` is
// kept for the caller contract; it no longer changes the result.
function taskIdOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  for (const k of ['task_id', 'message_id']) {
    const v = ti[k];
    if (typeof v === 'string' && ID26.test(v)) return v;
  }
  return null;
}

// The audit file: <fleet state dir>/pm-force-pass.jsonl (state dir from hooks/lib/lease-lib.js
// fleetStateDir: AUTOPILOT_FLEET_STATE_DIR override, else <home>/.local/state/fleet).
function passFile(env) {
  return path.join(fleetStateDir(env || process.env), 'pm-force-pass.jsonl');
}

// Append one JSON audit line ({at, seat, task_id, hook, rule, reason}) and return the file,
// or null when the write failed (never throws).
function writePass(record, env) {
  try {
    const e = env || process.env;
    const file = passFile(e);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

// The one decision for a blocked call: { ok: true, record, file } when the PM seat with a
// non-empty note forces the call through (audit line written); { ok: false, why } otherwise
// (why: 'never-bypass' | 'seat-unresolved' | 'not-pm' | 'no-note' | 'audit-failed' | 'error').
// Fail closed everywhere: no PM proof, no note, or an unwritable audit -> no pass.
function notePass({ toolName, toolInput, hook, rule, env } = {}) {
  try {
    const e = env || process.env;
    if (isNeverBypass(rule)) return { ok: false, why: 'never-bypass' };
    const seat = thisSeat(e);
    if (!seat) return { ok: false, why: 'seat-unresolved' };
    const seats = pmSeats(e);
    if (!seats || !seats.includes(seat)) return { ok: false, why: 'not-pm' };
    const reason = noteOf(toolName, toolInput);
    if (!reason) return { ok: false, why: 'no-note' };
    const record = {
      at: new Date().toISOString(),
      seat,
      task_id: taskIdOf(toolName, toolInput),
      hook: String(hook || ''),
      rule: String(rule || ''),
      reason,
    };
    const file = writePass(record, e);
    if (!file) return { ok: false, why: 'audit-failed' };
    return { ok: true, record, file };
  } catch {
    return { ok: false, why: 'error' };
  }
}

module.exports = { notePass, isPmSeat, isNeverBypass, noteOf, taskIdOf, thisSeat, pmSeats, configPath, passFile, writePass };
