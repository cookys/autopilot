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
 * The config is parsed by a REAL TOML parser, never by hand: the two root-level keys are read
 * through Python's standard-library `tomllib` (child_process.execFileSync('python3', ...)).
 * python3 absent, tomllib absent, an unreadable file, a TOML parse error, a wrong-typed value,
 * or the timeout all mean "not the PM" (fail closed). A PM address must be exactly three
 * segments (namespace/courier/member); any other shape fails the config closed. The config is
 * read ONLY when a call carries a qualifying note — an ordinary call never pays the read.
 *
 * The reason rides the structured `note` field of an MCP tool call (toolName `mcp__…`) only —
 * a Bash command string, or any non-MCP tool, never supplies one even when its input carries a
 * `note` field. A blocked call passes only when (a) this seat is the PM seat, (b) the call
 * carries a non-empty `note` (at least four characters after trim), and (c) the skipped rule is
 * not in the never-bypass set (isNeverBypass: tier-2 destructive ops, credentials/keys,
 * ~/.claude read/write). A fleet-approve rule is the sole approval exception: the PM seat
 * may now press the permission confirmation, so a fleet-approve rule force-passes with a note
 * like any other rule (and is audited the same way); other approval rules stay never-bypassed. Every pass appends ONE JSON line to
 * `<fleet state dir>/pm-force-pass.jsonl` (state dir from the existing helper
 * hooks/lib/lease-lib.js fleetStateDir):
 *   { at, seat, task_id, hook, rule, reason }
 * Fail closed: if the audit line cannot be written, the call is NOT let through.
 *
 * WHO MAY CALL notePass — hooks/pm-terminal-call-guard.js (rule 'terminal-call').
 * The red-line guards (tier-2 destructive ops, credential/key scans, claude-home-read-guard)
 * never call this module, and isNeverBypass() keeps their rule categories out of the pass path.
 *
 * This module deliberately does NOT require lib/pm-force.js: pm-force.test.js pins the
 * caller set of that module against the whole hooks/ tree.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { ownerAddress } = require('../../scripts/lib/fleet-task.js');
const { fleetStateDir } = require('./lease-lib.js');

// A PM address is exactly three segments (namespace/courier/member) over this charset. A
// two-segment address (or any other shape) is never a valid PM seat address. The seat resolver
// (thisSeat) and every config value are both held to this exact shape.
const PM_ADDR_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ID26 = /^[0-9A-HJKMNP-TV-Z]{26}$/;

// Rule categories a PM seat may NEVER force through, even with a note. The guard hooks
// name their skipped rule here; these patterns are the shared never-bypass list (tier-2
// destructive ops, credentials/keys, the real ~/.claude, and approval rules). A fleet-approve
// rule is the ONE approval exception (2026-12-28): the PM seat may now press the permission
// confirmation, so a fleet-approve rule is force-passable with a note (audited like any pass),
// while every other approve/approval rule (expense-approval, go-approval, a bare `approval`)
// stays never-bypassed. See isFleetApprove below.
const NEVER_BYPASS_PATTERNS = [
  /\b(tier2|tier-2|destructive|unrecoverable)\b/i, // tier-2 破壞性操作
  /\b(secret|secrets|credential|credentials|key|keys|pii|redact|leak|token|certificate|password)\b/i, // 憑證或金鑰
  /\bclaude[-_ ]?home\b/i, // 讀寫 ~/.claude
];
// Approval rules are never-bypassed EXCEPT a fleet-approve rule. `_` counts as a
// separator, not a word character: an underscore-delimited term (expense_approval,
// approval_gate) is an approval rule. Lookarounds instead of `\b`, which sees no
// boundary across an underscore and would miss exactly those terms.
const APPROVAL_PATTERN = /(?<![A-Za-z0-9])(approve|approves|approval|approvals)(?![A-Za-z0-9])/i;
// A fleet-approve rule: `fleet` immediately qualifying `approve`/`approval` (either order,
// `-`/`_`/` ` separated, e.g. fleet-approve, fleet_approval, fleet approve). Other
// approval-bearing rules are NOT fleet-approve.
const FLEET_APPROVE_RE = /\bfleet[-_ ]?(?:approve|approval)s?\b|\b(?:approve|approval)s?[-_ ]?fleet\b/i;
// Global form for stripping EVERY fleet-approve phrase, so a separate non-fleet
// approval in the same rule is still seen by the approval check below.
const FLEET_APPROVE_GLOBAL_RE = /\bfleet[-_ ]?(?:approve|approval)s?\b|\b(?:approve|approval)s?[-_ ]?fleet\b/gi;
function isFleetApprove(rule) {
  return FLEET_APPROVE_RE.test(String(rule || ''));
}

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

// --- decisions.toml: read by a real TOML parser, never by hand ---
//
// The two root-level keys — `decision_pm_seat` (a string) and `decision_pm_legacy_seats`
// (an array of strings) — are extracted by Python's standard-library `tomllib`, run in
// isolation (-I). The program prints ONE JSON object to stdout,
// { seat: <string|null>, legacy: <string[]|null> }. Any failure — python3 absent, tomllib
// absent, an unreadable file, a TOML parse error, or a wrong-typed value — makes python3 exit
// non-zero (or the spawn throw on the timeout), and the caller treats the whole config as
// "not the PM" (fail closed). The address SHAPE (exactly three segments) is enforced on the
// Node side after JSON.parse.
const TOML_PARSE_PY = `
import sys, json
try:
    import tomllib
except Exception:
    sys.exit(3)
try:
    with open(sys.argv[1], "rb") as fh:
        data = tomllib.load(fh)
except Exception:
    sys.exit(4)
if not isinstance(data, dict):
    sys.exit(5)
seat = data.get("decision_pm_seat")
legacy = data.get("decision_pm_legacy_seats")
if seat is not None and not isinstance(seat, str):
    sys.exit(6)
if legacy is not None and (not isinstance(legacy, list) or any(not isinstance(x, str) for x in legacy)):
    sys.exit(7)
sys.stdout.write(json.dumps({"seat": seat, "legacy": legacy}))
`;

// The PM settings from decisions.toml (real-TOML parse, see above): { current, seats } —
// `current` is decision_pm_seat (null when unset), `seats` adds the legacy seats — or null when the config cannot be trusted — absent/unreadable, not
// valid TOML, a wrong-typed or wrong-shaped PM value (fail closed: no list, no PM).
function readPm(env) {
  const e = env || process.env;
  let out;
  try {
    out = execFileSync('python3', ['-I', '-c', TOML_PARSE_PY, configPath(e)], {
      timeout: 2000,
      encoding: 'utf8',
      env: Object.assign({}, process.env, e),
    });
  } catch {
    return null; // python3 / tomllib missing, unreadable, invalid TOML, wrong type, or timeout
  }
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const values = [];
  if (typeof parsed.seat === 'string') values.push(parsed.seat);
  if (Array.isArray(parsed.legacy)) for (const v of parsed.legacy) if (typeof v === 'string') values.push(v);
  // A PM address is exactly three segments; any value that is not a string of that exact shape
  // fails the WHOLE config closed (fail closed: nobody is the PM).
  for (const v of values) if (!PM_ADDR_RE.test(v)) return null;
  const seats = [];
  const take = (s) => {
    if (s && !seats.includes(s)) seats.push(s);
  };
  if (typeof parsed.seat === 'string') take(parsed.seat);
  if (Array.isArray(parsed.legacy)) for (const s of parsed.legacy) take(s);
  return { current: (typeof parsed.seat === 'string' && parsed.seat) || null, seats };
}

// Every seat that counts as PM (current first), or null when the config cannot be trusted.
function pmSeats(env) {
  const pm = readPm(env);
  return pm ? pm.seats : null;
}

// The seat to send to: decision_pm_seat only. A legacy seat is never a send target.
function pmCurrentSeat(env) {
  const pm = readPm(env);
  return pm ? pm.current : null;
}

// This session's fleet seat address (ns/courier/member, @session stripped), or null. A DEFINED
// env seat (the FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS env, as _shared/fleet-seat.js reads
// them) is AUTHORITATIVE — a definition counts even for the empty string: it is used as the
// seat source, and an empty or malformed value is unresolvable (fail closed). It is never
// "repaired" by the whoami fallback, so a worker that declared an empty or malformed seat can
// never be resolved into the PM seat through ownerAddress(). Only when NEITHER env var is
// defined at all does the resolver fall back to scripts/lib/fleet-task.js
// ownerAddress() (the `fleet whoami --session` fallback every seat-gated hook already
// performs). When both vars are defined, FLEET_ADDRESS wins.
// A seat that is not exactly three segments is unresolvable (fail closed).
function thisSeat(env) {
  const e = env || process.env;
  let declared;
  let defined = false;
  if (e.FLEET_ADDRESS !== undefined) {
    declared = e.FLEET_ADDRESS;
    defined = true;
  } else if (e.AUTOPILOT_FLEET_ADDRESS !== undefined) {
    declared = e.AUTOPILOT_FLEET_ADDRESS;
    defined = true;
  }
  if (defined) {
    // Defined is the seat: empty or malformed is unresolvable — null, never the
    // ownerAddress() result.
    const addr = String(declared == null ? '' : declared).trim().replace(/@.*$/, '');
    return PM_ADDR_RE.test(addr) ? addr : null;
  }
  try {
    const addr = ownerAddress();
    if (addr && PM_ADDR_RE.test(addr)) return addr;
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
  if (NEVER_BYPASS_PATTERNS.some((re) => re.test(r))) return true;
  // Approval rules stay never-bypassed, except a fleet-approve phrase: exempt only
  // that phrase, then re-check the remainder — a separate non-fleet approval in
  // the same rule (e.g. `fleet-approve expense-approval`) stays never-bypassed.
  if (APPROVAL_PATTERN.test(r.replace(FLEET_APPROVE_GLOBAL_RE, ' '))) return true;
  return false;
}

// The non-empty reason of a tool call, or '': ONLY a structured `note` field of an MCP tool call
// (toolName starting with `mcp__`) — a Bash command string, or any non-MCP tool, never supplies
// a note, even when its input carries a `note` field (fail closed). A note counts when it is
// non-blank and at least four characters after trim.
function noteOf(toolName, toolInput) {
  if (String(toolName || '').indexOf('mcp__') !== 0) return '';
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.note === 'string' && ti.note.trim().length >= 4) return ti.note.trim();
  return '';
}

// The audit row's subject: the structured `task_id` field when it is a full 26-char id, else
// the structured `message_id` field the same way, else null — for an MCP tool call only
// (toolName starting with `mcp__`); a Bash command string and any other field never name the
// subject.
function taskIdOf(toolName, toolInput) {
  if (String(toolName || '').indexOf('mcp__') !== 0) return null;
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
// (why: 'never-bypass' | 'no-note' | 'seat-unresolved' | 'not-pm' | 'audit-failed' | 'error').
// Fail closed everywhere: no PM proof, no note, or an unwritable audit -> no pass. The config
// is read (pmSeats) ONLY after the note is confirmed non-empty — an ordinary call returns
// 'no-note' without paying the config read.
function notePass({ toolName, toolInput, hook, rule, env } = {}) {
  try {
    const e = env || process.env;
    if (isNeverBypass(rule)) return { ok: false, why: 'never-bypass' };
    const reason = noteOf(toolName, toolInput);
    if (!reason) return { ok: false, why: 'no-note' }; // a qualifying note gates the config read
    const seat = thisSeat(e);
    if (!seat) return { ok: false, why: 'seat-unresolved' };
    const seats = pmSeats(e);
    if (!seats || !seats.includes(seat)) return { ok: false, why: 'not-pm' };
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

module.exports = { notePass, isPmSeat, isNeverBypass, isFleetApprove, noteOf, taskIdOf, thisSeat, pmSeats, pmCurrentSeat, configPath, passFile, writePass };
