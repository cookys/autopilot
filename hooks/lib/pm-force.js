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
 *     The flag itself must be a standalone option token — at the start of the command or after
 *     whitespace, and not inside a quoted string — so a flag suffix inside an ordinary argument
 *     (worker--pm-force) or inside the quoted message body (fix--pm-force) never counts.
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

// Consume the value following a `--pm-force` flag whose value starts at index i. Returns
// [rawValue, end] with end one past the last consumed char (a closed quote, the end of a bare
// word, or end-of-string). The escape handling and the bare-word stop set are the same contract
// the scanner below uses, so target scrubbing and value acceptance never disagree.
function consumeValue(s, i) {
  if (i >= s.length) return ['', i];
  const c = s[i];
  if (c === '"' || c === "'") {
    const q = c;
    let val = '';
    let j = i + 1;
    while (j < s.length) {
      if (q === '"' && s[j] === '\\' && j + 1 < s.length) { val += s[j + 1]; j += 2; continue; }
      if (s[j] === q) { j += 1; break; }
      val += s[j];
      j += 1;
    }
    return [val, j];
  }
  let val = '';
  let end = i;
  while (end < s.length && !/[\s;&|`$()<>]/.test(s[end])) { val += s[end]; end += 1; }
  return [val, end];
}

// Advance i past the `--pm-force` flag token itself (an optional `=` and, for the space-separated
// form only, the separating whitespace). Returns [valueStartIndex, glued].
function flagValueStart(s, i) {
  const glued = i < s.length && s[i] === '=';
  if (glued) i += 1; // `--pm-force=value`
  // The whitespace skip belongs to the SPACE-separated form only (`--pm-force value`). After an
  // `=`, a following space or end-of-string is an EMPTY value: skipping it would let
  // `--pm-force= <next-arg>` steal the next CLI token as a non-empty reason and bypass a guard.
  if (!glued) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1;
  }
  return [i, glued];
}

// Every start index of a genuine `--pm-force` option token in the command: at the start of the
// command or immediately after whitespace, NOT inside any quoted string, and still followed by
// `=`, whitespace, or end-of-string (the same right-side contract the old global regex carried).
// A flag suffix inside an ordinary argument (`worker--pm-force`, `fix--pm-force`) is not a flag —
// its preceding char is not whitespace — and `--pm-force` inside the quoted message body of
// `fleet send … "review fix--pm-force …"` is message text, not a force. The quote handling
// mirrors consumeValue: "…" with backslash escapes, '…' verbatim.
function flagTokenStarts(s) {
  const starts = [];
  let inS = false;
  let inD = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inD) {
      if (c === '\\' && i + 1 < s.length) i++; // escaped char inside "…", same as consumeValue
      else if (c === '"') inD = false;
      continue;
    }
    if (inS) {
      if (c === "'") inS = false;
      continue;
    }
    if (c === '"') { inD = true; continue; }
    if (c === "'") { inS = true; continue; }
    if (s.startsWith(FLAG, i) && (i === 0 || /\s/.test(s[i - 1]))) {
      const nx = s[i + FLAG.length];
      if (nx === undefined || nx === '=' || /\s/.test(nx)) starts.push(i);
    }
  }
  return starts;
}

// Scan a Bash command for `--pm-force`. Returns {value, start, end} of the FIRST VALID value
// (a quoted string, or a single bare word) — start/end delimit the whole `--pm-force[=]` flag
// and its consumed value — or null when no occurrence carries one. A REJECTED value (empty,
// multi-line, over-long) is consumed: the cursor advances past the whole value, so flag-looking
// text inside a rejected reason is never re-read as another --pm-force. Only genuine option
// tokens count (see flagTokenStarts) — never flag text inside an argument or a quoted string.
function bashForceInfo(command) {
  const s = String(command || '');
  let skipUntil = 0;
  for (const start of flagTokenStarts(s)) {
    if (start < skipUntil) continue; // inside a value already consumed by a rejected occurrence
    const [i, glued] = flagValueStart(s, start + FLAG.length);
    if (i >= s.length) continue;
    if (glued && (s[i] === ' ' || s[i] === '\t')) continue; // `--pm-force= ` — empty glued value
    const [raw, end] = consumeValue(s, i);
    const val = validReason(raw);
    if (val !== '') return { value: val, start, end }; // the first valid value wins
    skipUntil = end; // rejected: continue AFTER the value, not after the flag
  }
  return null;
}

// Scan a Bash command for `--pm-force`. Returns the first VALID value (a quoted string, or a
// single bare word), or '' when no occurrence carries one.
function bashForce(command) {
  const info = bashForceInfo(command);
  return info ? info.value : '';
}

// Blank out every `--pm-force` flag together with the value it consumes. A force reason is audit
// text (the row's `reason` field), never a destination: a task id or seat address mentioned only
// inside a reason must not replace the real call destination in the audit `target`. Rejected
// values are blanked too — they are still flag text, not call arguments. Only genuine option
// tokens are blanked (see flagTokenStarts): `--pm-force` inside an ordinary argument or inside
// the quoted message body of the call stays put, so an id in the message is still findable.
function bashCommandWithoutForces(command) {
  const s = String(command || '');
  let out = '';
  let last = 0;
  let skipUntil = 0;
  for (const start of flagTokenStarts(s)) {
    if (start < skipUntil) continue; // inside a value already blanked
    const [i, glued] = flagValueStart(s, start + FLAG.length);
    let end = i;
    if (i < s.length && !(glued && (s[i] === ' ' || s[i] === '\t'))) {
      end = consumeValue(s, i)[1];
    }
    out += s.slice(last, start);
    last = end;
    skipUntil = end; // never rescan inside a consumed value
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
