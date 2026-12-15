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
const { lex, normalize, stripHeredocs } = require('./bash-lexer.js');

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

// --- decisions.toml: the two PM-seat keys, parsed with TOML semantics ---
//
// A `#` starts a comment OUTSIDE a quoted string (a `#` inside a '…' or "…" string is literal
// text); a `\"` inside "…" does not end the string. After the comments are dropped, exactly the
// two keys are parsed:
//   decision_pm_seat = "addr"                     (a basic or literal string)
//   decision_pm_legacy_seats = [ "a", "b", … ]    (an array of strings, may span lines)
// A value that is not well-formed for those shapes — an unclosed string or array, an invalid
// escape, a non-string element, trailing garbage on the key line, or a duplicate key — makes
// the WHOLE config "not the PM" (fail closed, before any pass is granted).

const TOML_ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

// Drop `#` comments from TOML text: a `#` outside a string comments through the newline (the
// newline itself is kept, so line structure survives); a `#` inside a '…' or "…" string stays.
function stripTomlComments(text) {
  let out = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === '"') {
      out += c;
      if (c === '\\' && i + 1 < text.length) { out += text[i + 1]; i += 1; continue; }
      if (c === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      out += c;
      if (c === "'") quote = null;
      continue;
    }
    if (c === '#') {
      const j = text.indexOf('\n', i);
      if (j < 0) break; // comment to the end of the text
      i = j - 1; // the loop step lands on the newline, which is appended
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    out += c;
  }
  return out;
}

// The TOML basic string starting at s[i] (s[i] === '"'): { value, end } (end past the closing
// quote) or null when it is malformed — unterminated, a newline inside it, or an escape outside
// the TOML set (\" \\ \b \t \n \f \r \uXXXX \UXXXXXXXX).
function parseBasicString(s, i) {
  let out = '';
  let k = i + 1;
  while (k < s.length) {
    const c = s[k];
    if (c === '"') return { value: out, end: k + 1 };
    if (c === '\\') {
      const e = s[k + 1];
      if (e === undefined) return null;
      if (e === 'u' || e === 'U') {
        const len = e === 'u' ? 4 : 8;
        const hex = s.slice(k + 2, k + 2 + len);
        if (hex.length !== len || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
        out += String.fromCodePoint(parseInt(hex, 16));
        k += 2 + len;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(TOML_ESCAPES, e)) return null;
      out += TOML_ESCAPES[e];
      k += 2;
      continue;
    }
    if (c === '\n') return null; // a basic string is one line
    out += c;
    k += 1;
  }
  return null; // unterminated
}

// A string value that occupies the whole rest of the line (already comment-free): a basic "…"
// or a literal '…' string with nothing after it. { ok: true, value } or null.
function tomlString(rest) {
  const t = String(rest).trim();
  if (t === '') return null;
  if (t[0] === '"') {
    const p = parseBasicString(t, 0);
    if (!p || t.slice(p.end).trim() !== '') return null; // trailing garbage
    return { ok: true, value: p.value };
  }
  if (t[0] === "'") {
    const e = t.indexOf("'", 1);
    if (e < 0 || t.slice(e + 1).trim() !== '') return null;
    return { ok: true, value: t.slice(1, e) };
  }
  return null;
}

// A TOML array of strings (already comment-free, possibly spanning the joined lines):
// [ "a", 'b', … ] — a trailing comma is valid, whitespace may separate elements. Malformed
// (an unclosed array, a non-string element, or a missing separator) returns null.
function tomlStringArray(rest) {
  const s = String(rest);
  if (!s.startsWith('[')) return null;
  let i = 1;
  const values = [];
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) return null; // never closed
    if (s[i] === ']') return { ok: true, value: values };
    let value;
    let next;
    if (s[i] === '"') {
      const p = parseBasicString(s, i);
      if (!p) return null;
      value = p.value;
      next = p.end;
    } else if (s[i] === "'") {
      const e = s.indexOf("'", i + 1);
      if (e < 0) return null;
      value = s.slice(i + 1, e);
      next = e + 1;
    } else return null; // a non-string element
    values.push(value);
    i = next;
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (i >= s.length) return null; // an element without a terminator
    if (s[i] === ']') return { ok: true, value: values }; // a trailing comma is valid
    if (s[i] !== ',') return null;
    i += 1;
  }
}

// The two PM-seat keys of the (comment-stripped) text: { primary, legacy }, each undefined when
// the key is absent, or null when the config is malformed (see above). Every other key in the
// file is ignored.
function pmSeatKeys(text) {
  let primary;
  let legacy;
  let primarySeen = false;
  let legacySeen = false;
  const lines = stripTomlComments(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    let m = /^decision_pm_seat\s*=\s*(.*)$/.exec(lines[i].trim());
    if (m) {
      if (primarySeen) return null; // a duplicate key is malformed
      primarySeen = true;
      const v = tomlString(m[1]);
      if (!v) return null;
      primary = v.value;
      continue;
    }
    m = /^decision_pm_legacy_seats\s*=\s*(.*)$/.exec(lines[i].trim());
    if (m) {
      if (legacySeen) return null; // a duplicate key is malformed
      legacySeen = true;
      let rest = m[1];
      let j = i;
      while (rest.indexOf(']') < 0 && j + 1 < lines.length) { j += 1; rest += ' ' + lines[j].trim(); }
      i = j; // a multi-line array consumes its remaining lines
      const a = tomlStringArray(rest);
      if (!a) return null;
      legacy = a.value;
      continue;
    }
  }
  return { primary, legacy };
}

// The PM seat list from decisions.toml: `decision_pm_seat` (one full address) plus
// `decision_pm_legacy_seats` (array of full addresses). Only those two keys are read, with
// TOML semantics (comments stripped outside strings first). A malformed value is NOT dropped
// silently — it fails the whole config closed. Returns null when the file is unreadable or
// malformed (fail closed: no list, no PM), an array (possibly empty) otherwise. An entry that
// parses as a string but is not a full address is dropped (it never matches).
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
    if (s !== '' && ADDR_RE.test(s) && !seats.includes(s)) seats.push(s);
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

// The note value of a Bash command: `--note <value>` or `--note=<value>`, read statically
// (never executed). Only a RAW head counts — outside quotes and not backslash-escaped — so a
// quoted flag-looking word (e.g. the message argument "--note=x") is word material, never a
// note (the same raw-head discipline lib/pm-force.js applies to its flag). The value must be
// ONE COMPLETE, fully static shell word: heredoc bodies are excluded (the existing lexer's
// stripHeredocs), and any part of the word that would expand before the fleet CLI can parse it
// — a $ or backtick raw, or a $ or backtick inside "…" (a $ inside '…' is a literal) — makes
// the note unreadable and counts as NO note (fail closed). A value word is CONSUMED once:
// accepted or rejected, it is never re-scanned as a --note of its own. Returns '' when no raw
// --note carries a readable, non-blank value.
function bashNote(command) {
  const s = stripHeredocs(String(command || ''));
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
      const w = readShellWord(s, i + 7);
      if (!w.dyn && w.text !== '') return w.text;
      i = w.end; // the word is consumed (valid or not): never re-scanned as a flag
      continue;
    }
    if (s.startsWith('--note', i) && (i + 6 >= n || /[\s]/.test(s[i + 6]))) {
      // skip the flag word, then any raw spaces, then the value word in the same command
      let j = i + 6;
      while (j < n && (s[j] === ' ' || s[j] === '\t')) j += 1;
      if (j < n && !/[\s;|&<>()\n]/.test(s[j])) {
        const w = readShellWord(s, j);
        if (!w.dyn && w.text !== '') return w.text;
        j = w.end; // the value word is consumed (valid or not): never re-scanned as a flag
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return '';
}

// Read the ONE complete shell word starting at s[j] (a raw position, outside quotes). Returns
// { text, dyn, end }: text is what the shell resolves the word to (quoted segments folded in,
// escapes resolved), dyn is true when ANY part of the word would expand before the CLI sees it
// (a raw $ or backtick, or a $ or backtick inside "…"; a $ inside '…' is literal), and end is
// the position past the word. Unquoted whitespace and the shell operators ; | & < > ( ) (and a
// newline) end the word; a backslash folds the next char in (backslash + newline is a line
// continuation and does not end the word).
function readShellWord(s, j) {
  const n = s.length;
  let text = '';
  let dyn = false;
  let k = j;
  while (k < n) {
    const c = s[k];
    if (c === "'") {
      const e = s.indexOf("'", k + 1);
      const end = e < 0 ? n : e;
      text += s.slice(k + 1, end); // a '…' segment is verbatim: a $ in it never expands
      k = e < 0 ? n : e + 1;
      continue;
    }
    if (c === '"') {
      k += 1;
      while (k < n && s[k] !== '"') {
        if (s[k] === '\\' && k + 1 < n) {
          const e = s[k + 1];
          if (e === '"' || e === '\\' || e === '$' || e === '`') { text += e; k += 2; continue; }
          if (e === '\n') { k += 2; continue; } // line continuation inside "…"
          text += '\\' + e; k += 2; continue;
        }
        if (s[k] === '$' || s[k] === '`') dyn = true; // a "…" char still expands $ and `
        text += s[k];
        k += 1;
      }
      k += 1;
      continue;
    }
    if (c === '\\') {
      if (k + 1 >= n) { k += 1; break; } // a lone trailing backslash: dropped
      if (s[k + 1] === '\n') { k += 2; continue; } // line continuation: the word goes on
      text += s[k + 1]; // an escaped char is literal, folded into the word
      k += 2;
      continue;
    }
    if (/[\s;|&<>()\n]/.test(c)) break; // an unquoted operator or whitespace ends the word
    if (c === '$' || c === '`') dyn = true; // a bare expansion
    text += c;
    k += 1;
  }
  return { text: text.trim(), dyn, end: k };
}

// The non-empty reason of one tool call, or '': the MCP `note` field, else the Bash `--note`.
function noteOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.note === 'string' && ti.note.trim() !== '') return ti.note.trim();
  if (toolName === 'Bash' && typeof ti.command === 'string') return bashNote(ti.command);
  return '';
}

// The task id of the call itself — the audit row's subject: the structured `task_id` field
// when it is a full 26-char id, or (for Bash) the positional id of the call's own
// `fleet task <subcommand> <id>` argument. A short prefix is unresolved and yields null, and
// ids that appear only in other argument text — a --note or --successor value, any other
// field — are never the subject. A command whose calls do not agree on exactly one resolvable
// id (several distinct ids, or an unresolved one among them) yields null.
function taskIdOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof ti.task_id === 'string' && ID26.test(ti.task_id.trim())) return ti.task_id.trim();
  if (toolName === 'Bash' && typeof ti.command === 'string') return bashTaskId(ti.command);
  return null;
}

// The positional task id of a `fleet task <subcommand> <id>` call in a Bash command (heredoc
// bodies excluded, via the existing lexer's stripHeredocs): the first non-flag word after the
// subcommand. Null when there is no resolvable subject: no such call at all, an id that is not
// a full 26-char id (a short prefix, a variable — unresolved), or calls that name more than
// one distinct id.
function bashTaskId(command) {
  const { segs } = lex(stripHeredocs(String(command || '')));
  const ids = new Set();
  let seen = false;
  let unresolved = false;
  for (const seg of segs) {
    const w = normalize(seg.words);
    if (!w.length) continue;
    if (w[0].text.split('/').pop() !== 'fleet') continue;
    let k = 1;
    while (k < w.length && w[k].text.startsWith('-')) k += 1;
    if (!(k < w.length && w[k].text === 'task')) continue;
    k += 1;
    while (k < w.length && w[k].text.startsWith('-')) k += 1; // past the subcommand
    if (k >= w.length) continue;
    k += 1;
    while (k < w.length && w[k].text.startsWith('-')) k += 1;
    if (k >= w.length) continue;
    seen = true;
    if (ID26.test(w[k].text)) ids.add(w[k].text);
    else unresolved = true;
  }
  if (!seen || unresolved || ids.size !== 1) return null;
  return [...ids][0];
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
