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
 * The reason rides the EXISTING note field (CLI `--note`, MCP `note`) — no new flag. A blocked
 * call passes only when (a) this seat is the PM seat, (b) the call carries a non-empty note, and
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
const TASK_ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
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

// The PM seat list from decisions.toml: `decision_pm_seat` (one full address) plus
// `decision_pm_legacy_seats` (array of full addresses). Only those two keys are read. A
// malformed or empty entry is dropped (it never matches). Returns null when the file is
// unreadable (fail closed: no list, no PM), an array (possibly empty) otherwise.
function pmSeats(env) {
  let text;
  try {
    text = fs.readFileSync(configPath(env), 'utf8');
  } catch {
    return null;
  }
  const lines = text.split('\n');
  let primary = '';
  let legacy = [];
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    let m = /^decision_pm_seat\s*=\s*"([^"\\]*)"\s*(?:#.*)?$/.exec(t);
    if (m) {
      primary = m[1];
      continue;
    }
    m = /^decision_pm_legacy_seats\s*=\s*\[(.*)$/.exec(t);
    if (m) {
      let rest = m[1];
      let j = i;
      while (rest.indexOf(']') < 0 && j + 1 < lines.length) { j += 1; rest += ' ' + lines[j].trim(); }
      i = j; // a multi-line array consumes its remaining lines
      legacy = [...rest.slice(0, rest.indexOf(']')).matchAll(/"([^"\\]*)"/g)].map((x) => x[1]);
      continue;
    }
  }
  const seats = [];
  const take = (s) => {
    if (s !== '' && ADDR_RE.test(s) && !seats.includes(s)) seats.push(s);
  };
  take(primary);
  for (const s of legacy) take(s);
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

// The note value of a Bash command: `--note <value>` or `--note=<value>`, read statically
// (never executed). Only a RAW head counts — outside quotes and not backslash-escaped — so a
// quoted flag-looking word (e.g. the message argument "--note=x") is word material, never a
// note (the same raw-head discipline lib/pm-force.js applies to its flag). A value that
// expands before the fleet CLI can parse it — a $ or backtick raw or inside "…" (a $ inside
// '…' is a literal) — is unreadable and counts as NO note (fail closed). Returns '' when no
// raw --note carries a readable, non-blank value.
function bashNote(command) {
  const s = String(command || '');
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < n && s[i] !== '"') { i += s[i] === '\\' && i + 1 < n ? 2 : 1; }
      i += 1;
      continue;
    }
    if (c === '\\') { i += 2; continue; }
    if (c === '#') {
      // a # at the start of a word comments out the rest of the line (a --note in it is inert)
      if (i === 0 || /[\s;|&>(\n]/.test(s[i - 1])) {
        const j = s.indexOf('\n', i);
        i = j < 0 ? n : j + 1;
        continue;
      }
      i += 1;
      continue;
    }
    const rawHead = (i === 0 || /[\s;|&>(\n]/.test(s[i - 1]));
    if (!rawHead) { i += 1; continue; }
    if (s.startsWith('--note=', i)) {
      const read = readNoteValue(s, i + 7);
      if (read) return read;
      i += 7;
      continue;
    }
    if (s.startsWith('--note', i) && (i + 6 >= n || /[\s]/.test(s[i + 6]))) {
      // skip the flag word, then any raw spaces, then the value word in the same command
      let j = i + 6;
      while (j < n && s[j] === ' ') j += 1;
      if (j < n && !/[\s;|&<>()\n]/.test(s[j])) {
        const read = readNoteValue(s, j);
        if (read) return read;
      }
      i += 6;
      continue;
    }
    i += 1;
  }
  return '';
}

// Read the value at s[j] (a bare word, or a '…' / "…" quoted string; a raw operator, a $ or a
// backtick — anywhere a shell would expand — makes the value unreadable: null). Returns the
// trimmed value, '' when blank, null when unreadable.
function readNoteValue(s, j) {
  const n = s.length;
  if (j >= n) return null;
  const c = s[j];
  if (c === "'") {
    const e = s.indexOf("'", j + 1);
    const raw = e < 0 ? s.slice(j + 1) : s.slice(j + 1, e);
    return raw.trim(); // a '…' value is verbatim: $ in it is a literal
  }
  if (c === '"') {
    let out = '';
    let k = j + 1;
    while (k < n && s[k] !== '"') {
      if (s[k] === '$' || s[k] === '`') return null; // it expands before the CLI parses it
      if (s[k] === '\\' && k + 1 < n) { out += s[k + 1]; k += 2; continue; }
      out += s[k];
      k += 1;
    }
    return out.trim();
  }
  let out = '';
  let k = j;
  while (k < n && !/[\s;|&<>()\n]/.test(s[k])) {
    if (s[k] === '$' || s[k] === '`') return null; // a bare expansion is unreadable
    out += s[k];
    k += 1;
  }
  return out.trim();
}

// The non-empty reason of one tool call, or '': the MCP `note` field, else the Bash `--note`.
function noteOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.note === 'string' && ti.note.trim() !== '') return ti.note.trim();
  if (toolName === 'Bash' && typeof ti.command === 'string') return bashNote(ti.command);
  return '';
}

// The 26-char Crockford task id of the call (the structured task_id field first, then any
// string field / the Bash command); null when none — the audit row carries null then.
function taskIdOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.task_id === 'string' && ID26.test(ti.task_id.trim())) return ti.task_id.trim();
  const texts = [];
  if (toolName === 'Bash' && typeof ti.command === 'string') texts.push(ti.command);
  else for (const v of Object.values(ti)) if (typeof v === 'string') texts.push(v);
  for (const t of texts) {
    const m = TASK_ID_RE.exec(t);
    if (m) return m[0];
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

module.exports = { notePass, isPmSeat, isNeverBypass, noteOf, taskIdOf, thisSeat, pmSeats, configPath, passFile, writePass, TASK_ID_RE };
