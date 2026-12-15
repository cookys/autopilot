'use strict';
/**
 * pm-force.js — shared PM-seat forced bypass for the guard hooks
 * (Fleet-Task 01M9REQBEPA0D22J8S571AVPSF; the autopilot side of the fleet's shipped slice H,
 * `hub/src/pm-force.ts` — the same flag and the same audit fields).
 *
 * A PM seat may force a call through a guard that would otherwise block it, by carrying a valid
 * reason:
 *   - Bash: the command carries `--pm-force "<reason>"` (also `--pm-force '…'`, `--pm-force=<r>`,
 *     `--pm-force <r>`); the value is a quoted string (spaces allowed) or one bare word.
 *     The command is read by a small Bash word tokenizer (bashWords), which walks the command
 *     character by character and follows bash's word rules: a # at the start of a word comments
 *     out the rest of the line (a ' or " inside the comment is inert), an unquoted backslash
 *     folds the next char into the current word (`\ ` does not split a word, \' does not open a
 *     quote; backslash+newline continues the line), '…' is verbatim, and "…" escapes only
 *     \" \\ \$ ` — then yields the words with their command segments (unquoted whitespace,
 *     newline, ;, &, | split words; newline, ;, &, | additionally end the command segment).
 *     The flag counts only when it IS a word: --pm-force (its value is the next word, in the
 *     same command segment) or --pm-force=<r>; a flag suffix inside an ordinary argument
 *     (worker--pm-force) or inside the quoted message body (fix--pm-force) is word material,
 *     never a flag.
 *   - MCP: the tool_input field `pm_force` (a string).
 *
 * The reason is ONE line of at most MAX_REASON (300) characters. An empty, whitespace-only,
 * multi-line or over-long value counts as NO flag at all — the call is judged exactly as if the
 * flag were absent (no bypass, and no `pm_force_not_pm` tag either).
 *
 * The seat role comes from the shared resolver `resolveFleetSeat` (hooks/_shared/fleet-seat.js) —
 * this module keeps no seat logic of its own. Decision for a guard (identical for every caller):
 *   - PM seat + valid reason  -> the guard lets the call through, prints one stderr line and
 *     appends ONE audit line.
 *   - any other seat carrying the flag -> still blocked; the guard appends `pm_force_not_pm` to
 *     its block message.
 *   - no valid flag (any seat) -> the guard blocks as usual.
 *
 * WHO MAY CALL THIS MODULE — exactly these four guard hooks:
 *   - hooks/pm-terminal-call-guard.js
 *   - hooks/foreman-guard.js
 *   - hooks/pm-intake-b.js   (the intake-verdict Stop gate)
 *   - hooks/pm-intake-c.js   (the scope/constraint PreToolUse gate)
 * Nothing else may require it. In particular the red-line guards do NOT call this module, so a
 * PM seat carrying the flag is STILL BLOCKED by:
 *   - tier-2 unrecoverable destructive operations (hooks/exec-boundary.js),
 *   - credentials/keys (hooks/commit-secret-scan.js, hooks/secret-output-redact.js,
 *     hooks/_shared/secret-patterns.js),
 *   - reads of the real ~/.claude (hooks/claude-home-read-guard.js),
 *   - the fleet approve judgement (fleet-side approval of destructive operations).
 * The structural case in hooks/lib/pm-force.test.js pins the four-caller set against the whole
 * hooks/ tree, so a fifth caller fails the test.
 *
 * Audit: one JSON line per bypass at `<live-state base>/pm-force-audit.jsonl`, the base resolved
 * by scripts/lib/live-state-dir.js `resolveLiveDir` (the same live dir the statusline live files
 * live in). The fields are the fleet slice-H set:
 *   { namespace: 'autopilot', atMs: <ms since epoch>, actor: <PM seat address>,
 *     target: <26-char task id or seat address extracted from the call, else null>,
 *     op: <tool name>, skipped: [<guard names this call was forced through>], reason }
 * The write is best-effort: a failed audit (a refused AUTOPILOT_LIVE_DIR override, an
 * unresolvable live dir, EACCES) must never break a guard — audit() returns null and the
 * bypass stands (a guard that cannot write its audit still makes its own decision).
 *
 * No new spawn of its own: the seat lookup goes through resolveFleetSeat, which reads the fleet
 * address env and only falls back to the same whoami every seat-gated hook already performs.
 */

const fs = require('fs');
const path = require('path');
const { resolveFleetSeat } = require('../_shared/fleet-seat.js');
const { resolveLiveDir } = require('../../scripts/lib/live-state-dir.js');

const NAMESPACE = 'autopilot';
const NOT_PM_TAG = 'pm_force_not_pm';
const MAX_REASON = 300;
const FLAG = '--pm-force';

// A valid force reason: one line, at most MAX_REASON chars, non-blank. Anything else — empty,
// whitespace-only, a newline (LF or CR) anywhere, or over MAX_REASON — counts as NO flag.
function validReason(raw) {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (t === '' || t.length > MAX_REASON) return '';
  if (raw.includes('\n') || raw.includes('\r')) return '';
  return t;
}

// A small Bash word tokenizer (not a full parser): it walks the command once, character by
// character, and yields — in source order — every word as { text, start, end, seg }:
//   text   — the word with quoting and escaping resolved (what the shell would see);
//   start, end — the word's raw span in the source, quotes included (end exclusive);
//   seg    — the 0-based command segment the word belongs to.
// The word rules it follows (the ones the flag contract needs):
//   1. An unquoted # at the start of a word opens a comment: everything until the newline is
//      ignored, and a ' or " inside the comment never changes the quote state.
//   2. An unquoted backslash consumes the next char as a literal folded into the current word
//      (so `\ ` does not split a word and \' does not open a quote); backslash+newline is line
//      continuation — both chars are dropped and the word continues.
//   3. Inside '…' every char is literal until the closing '; inside "…" only \" \\ \$ \` escape
//      (a backslash+newline still continues the line).
//   4. Unquoted whitespace, newline, ;, &, | split words; newline, ;, &, | additionally end the
//      current command segment, so the following word belongs to the next command.
// Anything else is word material: a word that is not exactly --pm-force (or --pm-force=…) is
// never a flag, no matter how its interior is assembled.
function bashWords(command) {
  const s = String(command || '');
  const n = s.length;
  const words = [];
  let seg = 0;
  let buf = '';
  let rawStart = -1;
  let i = 0;
  const pushWord = () => {
    if (rawStart >= 0) {
      words.push({ text: buf, start: rawStart, end: i, seg });
      buf = '';
      rawStart = -1;
    }
  };
  while (i < n) {
    const c = s[i];
    if (c === '#' && rawStart === -1) {
      // a # at the start of a word: comment through the newline (quotes inside are inert)
      while (i < n && s[i] !== '\n') i += 1;
      continue;
    }
    if (c === '\\') {
      if (i + 1 >= n) { i += 1; continue; } // a lone trailing backslash: dropped
      if (s[i + 1] === '\n') { i += 2; continue; } // line continuation: drop both, no word split
      if (rawStart === -1) rawStart = i;
      buf += s[i + 1]; // escaped char: literal, folded into the current word
      i += 2;
      continue;
    }
    if (c === "'") {
      if (rawStart === -1) rawStart = i;
      i += 1;
      while (i < n && s[i] !== "'") { buf += s[i]; i += 1; } // verbatim until the closing '
      i += 1;
      continue;
    }
    if (c === '"') {
      if (rawStart === -1) rawStart = i;
      i += 1;
      while (i < n && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < n) {
          const e = s[i + 1];
          if (e === '"' || e === '\\' || e === '$' || e === '`') { buf += e; i += 2; continue; }
          if (e === '\n') { i += 2; continue; } // line continuation inside "…"
          buf += '\\'; // a backslash before anything else stays literal
          i += 1;
          continue;
        }
        buf += s[i];
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === ';' || c === '&' || c === '|') {
      pushWord();
      if (c !== ' ' && c !== '\t') seg += 1; // newline, ;, &, | end the command segment
      i += 1;
      continue;
    }
    if (rawStart === -1) rawStart = i;
    buf += c;
    i += 1;
  }
  pushWord();
  return words;
}

// The [value, start, end] of the FIRST valid --pm-force among a word list (as produced by
// bashWords): a word that is exactly --pm-force — its value is the NEXT word, which must be in
// the SAME command segment (a flag at the end of a command never steals a word from the next
// command) — or a word of the form --pm-force=<r>, where <r> (the part after the =) is the
// value and is invalid when empty. A REJECTED value (empty / multi-line / over MAX_REASON) is
// just skipped: the flag-looking text inside it is part of that word, not a word of its own, so
// it can never be re-read as a new flag. Returns null when no occurrence carries a valid value.
function forceInWords(words) {
  for (let k = 0; k < words.length; k += 1) {
    const w = words[k];
    if (w.text === FLAG) {
      const next = k + 1 < words.length ? words[k + 1] : null;
      if (!next || next.seg !== w.seg) continue; // no value in the same command segment
      const val = validReason(next.text);
      if (val !== '') return { value: val, start: w.start, end: next.end };
      continue;
    }
    if (w.text.startsWith(FLAG + '=')) {
      const val = validReason(w.text.slice(FLAG.length + 1));
      if (val !== '') return { value: val, start: w.start, end: w.end };
    }
  }
  return null;
}

// Scan a Bash command for `--pm-force`. Returns {value, start, end} of the FIRST VALID value
// (a quoted string, or a single bare word) — start/end delimit the raw source span of the flag
// word and the value word it consumes — or null when no occurrence carries one (see
// forceInWords).
function bashForceInfo(command) {
  return forceInWords(bashWords(command));
}

// Scan a Bash command for `--pm-force`. Returns the first VALID value (a quoted string, or a
// single bare word), or '' when no occurrence carries one.
function bashForce(command) {
  const info = bashForceInfo(command);
  return info ? info.value : '';
}

// Blank out every `--pm-force` flag together with the value word it consumes, by raw span (the
// same flag/value notion as bashForceInfo). A force reason is audit text (the row's `reason`
// field), never a destination: a task id or seat address mentioned only inside a reason must
// not replace the real call destination in the audit `target`. Flag-looking text that is not a
// standalone flag word — inside an argument or inside the quoted message body of the call —
// stays put, so an id in the message is still findable.
function bashCommandWithoutForces(command) {
  const s = String(command || '');
  const words = bashWords(command);
  let out = '';
  let last = 0;
  for (let k = 0; k < words.length; k += 1) {
    const w = words[k];
    if (w.text !== FLAG && !w.text.startsWith(FLAG + '=')) continue;
    let end = w.end;
    if (w.text === FLAG) {
      const next = k + 1 < words.length ? words[k + 1] : null;
      if (next && next.seg === w.seg) end = next.end; // blank the value word too: it is flag text
    }
    out += s.slice(last, w.start);
    last = end;
  }
  return out + s.slice(last);
}

// The force reason of one tool call, or '' when absent or invalid (empty / multi-line / > 300).
// MCP `pm_force` wins; otherwise the Bash `--pm-force` value.
function forceReason(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  const fromParam = ti.pm_force;
  if (typeof fromParam === 'string' && fromParam.trim() !== '') return validReason(fromParam);
  if (toolName === 'Bash' && typeof ti.command === 'string') return bashForce(ti.command);
  return '';
}

// True only for the PM seat, via the shared seat resolver (hooks/_shared/fleet-seat.js).
function isPmSeat() {
  return resolveFleetSeat({}) === 'pm';
}

// The actor of an audit row: this seat's fleet address (host suffix stripped), or 'unknown'.
function actorAddress(env) {
  const e = env || process.env;
  const raw = String((e && (e.FLEET_ADDRESS || e.AUTOPILOT_FLEET_ADDRESS)) || '').trim();
  return raw.replace(/@.*$/, '') || 'unknown';
}

// The audit target: the 26-char Crockford task id, else a fleet seat address, extracted from the
// call's text (the Bash command, or any string field of the tool input); null when neither is
// present. Best-effort audit hint — a wrong guess is cheaper than a missing one, and null is the
// honest answer when there is nothing to name. A Bash `--pm-force` value is audit text (the row's
// `reason`), so it is blanked before the scan: a task id or seat mentioned only in the reason can
// never replace the real destination of the call.
const TASK_ID_RE = /\b[0-9A-HJKMNP-TV-Z]{26}\b/;
const SEAT_ADDR_RE = /\b[\w.-]+\/[\w.-]+\/[\w.-]+--[\w.-]+(?:@[\w.-]+)?\b/;

function collectTexts(value, out) {
  if (typeof value === 'string') { out.push(value); return; }
  if (Array.isArray(value)) { for (const v of value) collectTexts(v, out); return; }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'pm_force') continue; // the reason is the `reason` field, never a target
      collectTexts(v, out);
    }
  }
}

function targetOf(toolName, toolInput) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  let probe = ti;
  if (toolName === 'Bash' && typeof ti.command === 'string') {
    // A force reason is audit text, not a destination: blank the --pm-force value(s) before the
    // scan so an unrelated task id or seat mentioned in the reason cannot win the target.
    const scrubbed = bashCommandWithoutForces(ti.command);
    if (scrubbed !== ti.command) probe = { ...ti, command: scrubbed };
  }
  const texts = [];
  collectTexts(probe, texts);
  for (const t of texts) {
    const m = TASK_ID_RE.exec(t);
    if (m) return m[0];
  }
  for (const t of texts) {
    const m = SEAT_ADDR_RE.exec(t);
    if (m) return m[0];
  }
  return null;
}

// One decision for a guard: bypass (PM + valid reason), or notPm (a non-PM that carried a valid
// flag — keep the block, append `pm_force_not_pm`). `env` is kept for the audit call sites; the
// seat itself is resolved from the process env by the shared resolver.
function decision(toolName, toolInput, env) {
  const isPm = isPmSeat();
  const reason = forceReason(toolName, toolInput);
  return {
    isPm,
    op: typeof toolName === 'string' ? toolName : '',
    reason,
    target: reason !== '' ? targetOf(toolName, toolInput) : null,
    bypass: isPm && reason !== '',
    notPm: !isPm && reason !== '',
    notPmTag: NOT_PM_TAG,
  };
}

// The audit file: <live-state base>/pm-force-audit.jsonl, base from scripts/lib/live-state-dir.js.
// Throws LiveDirRefusedError when an explicit AUTOPILOT_LIVE_DIR override fails its safety checks.
function auditFile(env) {
  const e = env || process.env;
  return path.join(resolveLiveDir({ env: e }).base, 'pm-force-audit.jsonl');
}

// Append one JSON audit line for a bypass and return the file written (null when the write
// failed). record: {op, target, skipped, reason}. Best-effort: never throws — a failed audit
// must never break a guard.
function audit(record, env) {
  try {
    const e = env || process.env;
    const r = record && typeof record === 'object' ? record : {};
    const row = {
      namespace: NAMESPACE,
      atMs: Date.now(),
      actor: actorAddress(e),
      target: typeof r.target === 'string' && r.target ? r.target : null,
      op: typeof r.op === 'string' ? r.op : '',
      skipped: Array.isArray(r.skipped) ? r.skipped.map((s) => String(s)) : [],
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

module.exports = { decision, forceReason, targetOf, isPmSeat, audit, auditFile, NOT_PM_TAG, NAMESPACE, MAX_REASON };
