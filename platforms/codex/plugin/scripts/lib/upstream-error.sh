# scripts/lib/upstream-error.sh — one upstream-error extractor for the dispatch rails.
#
# Source from a dispatch rail; call `upstream_error_json` when a runner failed or
# produced nothing. It answers ONE question — what did the upstream (model gateway)
# actually say — and prints a single line of JSON:
#
#   {"found":false}
#   {"found":true,"status":429,"first_line":"API Error: 429 {…}","class":"quota_exhausted","message":"***"}
#
#   class   quota_exhausted | rate_limited | other
#   message the first line with credential-looking strings replaced by ***
#
# The caller sets UPSTREAM_ERROR_SELF_DIR to the rail's own scripts/ directory
# (the directory holding this file's siblings) before sourcing or calling; the
# shared secret-patterns module is resolved from there.
#
# Source of the text, in the order the rails hand it over (argv after the flags):
#   --raw-log F     the run's captured stdout (RAW_LOG / LOG)
#   --err-file F    the run's captured stderr (RUNNER_ERR_FILE / CODEX_STDERR)
#   --last-msg F    the runner's last-message sidecar, when the rail has one
#
# Rules this file owns, and why:
#   - The claude CLI's generate_session_title sub-call prepends one byte-exact chrome
#     line, `[claude-code:unrecognized_model] {"query_source":"generate_session_title"}`,
#     to the streams. It is NOT an upstream error: matching on its tag alone is what
#     printed `[claude-code:unrecognized_model]` as the whole cause while the real
#     HTTP error sat in the last-message file (Fleet-Task 01M9QWHG73DD1H2GZ3TJCX2PV9).
#     The line is skipped by EXACT string comparison only — the same method
#     dispatch-review.sh's locator uses (see its chrome-budget comment) — never by a
#     substring or a relaxed leading-line rule, so no other judgement widens.
#   - A status code is read from a line only when the line names an upstream HTTP
#     failure (an `API Error` / HTTP / status context), so a bare `429` inside prose
#     or a diff never becomes a cause.
#   - The LAST matching line wins: the claude CLI prints one `API Error` per attempt,
#     and the final one is the reason the run ended (same rule as the backend-error
#     excerpt in dispatch-author.sh).
#   - Credential-looking strings are replaced BEFORE anything is printed or stored:
#     hooks/_shared/secret-patterns' redact (vendor-prefixed keys, Bearer tokens),
#     then key-like strings starting with s, k or - , then any run of >= 20 hex or
#     base64 characters. The masked text is what leaves the rail; the raw bytes stay
#     only in the run's own log file. The >= 20-char run rule must NOT touch a
#     hyphenated word: masking `query_source` would corrupt the very chrome line the
#     exact-match skip above is supposed to recognise, so a run containing `-` needs
#     at least one digit (a key/token shape; words carry letters only).
#
# The extraction itself is one node child (no jq/python3 assumption — the dispatch
# rails run in dep-minimal sandboxes); a missing/unreadable file contributes nothing.

# upstream_error_json [--raw-log F] [--err-file F] [--last-msg F]
# Prints one JSON line, always exit 0. An empty argument list is {"found":false}.
upstream_error_json() {
  node - "${UPSTREAM_ERROR_SELF_DIR:-}" "$@" <<'NODE' 2>/dev/null || printf '{"found":false}\n'
'use strict';
const fs = require('fs');
const path = require('path');

const selfDir = process.argv[2];
const sources = [];
for (let i = 3; i < process.argv.length; i += 2) {
  const flag = process.argv[i];
  const file = process.argv[i + 1];
  if (!file) continue;
  if (flag === '--raw-log' || flag === '--err-file' || flag === '--last-msg') sources.push(file);
}

// generate_session_title chrome: byte-exact skip only (dispatch-review.sh does the same).
const TITLE_CHROME = '[claude-code:unrecognized_model] {"query_source":"generate_session_title"}';

// The chrome skip compares byte-exact lines, so masking must never corrupt one:
// a >= 20-char run containing a hyphen needs a digit (key/token shape) to be
// masked — a letter-hyphen-letter word like `query_source` stays readable.
function redactRun(run) {
  return run.includes('-') && !/[0-9]/.test(run) ? false : true;
}
function redact(text) {
  let out = String(text);
  // hooks/_shared/secret-patterns is the repo's single source for credential shapes
  // (vendor-prefixed keys, Authorization: Bearer …). Fail open to the local rules
  // below when it cannot be loaded — masking must still happen.
  try {
    const shared = require(path.join(selfDir, '..', 'hooks', '_shared', 'secret-patterns'));
    if (shared && typeof shared.redact === 'function') out = shared.redact(out);
  } catch (_e) { /* local rules only */ }
  // Key-like strings that start with s, k or - (sk-…, k…, -…) and long opaque runs
  // (hex or base64 fragments of >= 20 characters).
  out = out.replace(/(?<![A-Za-z0-9])[sk-][A-Za-z0-9+\/_=-]{19,}/g, (m) => (redactRun(m) ? '***' : m));
  out = out.replace(/(?<![A-Za-z0-9])[A-Za-z0-9+\/_-]{20,}={0,2}(?![A-Za-z0-9])/g, (m) => (redactRun(m) ? '***' : m));
  return out;
}

// Does this line name an upstream HTTP failure? A bare number is never enough.
function httpContext(line) {
  return /api\s*error|\bhttp\b|\bstatus\b|rate.?limit|too many requests|quota|overloaded|unauthorized|forbidden|service unavailable|gateway/i.test(line);
}

// The status code a line carries, or ''. Prefer the shapes that name a code directly.
function statusCode(line) {
  const shaped = line.match(/\bAPI Error:?\s*([45][0-9]{2})\b/i)
    || line.match(/\b(?:http|status(?:_?code)?|statuscode)\D{0,4}([45][0-9]{2})\b/i)
    || line.match(/"status(?:_?code)?"\s*:\s*"?([45][0-9]{2})"?/i)
    || line.match(/\berror\b\D{0,4}([45][0-9]{2})\b/i);
  if (shaped) return shaped[1];
  // A bare 3-digit code counts only when the line names an HTTP failure and the code
  // is not part of a longer number (ids, timestamps, token counts).
  const bare = line.match(/(?<![A-Za-z0-9])([45][0-9]{2})(?![A-Za-z0-9])/);
  if (bare && httpContext(line)) return bare[1];
  return '';
}

function classify(code, line) {
  if (/quota|daily\s+(?:limit|quota)|weekly\s+limit|usage\s+limit|out\s+of\s+(?:usage|credits)|insufficient[_\s]+(?:quota|credits|balance|funds)|billing|额度|額度/i.test(line)) return 'quota_exhausted';
  if (code === '429' || /rate.?limit|too many requests|throttl/i.test(line)) return 'rate_limited';
  return 'other';
}

let pick = null;
for (const file of sources) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (_e) { continue; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line === TITLE_CHROME) continue;          // chrome, not a cause
    if (!httpContext(line)) continue;
    const code = statusCode(line);
    if (!code) continue;
    // Last match wins across every source: the run's final attempt is its cause.
    pick = { code, line };
  }
}

if (!pick) { process.stdout.write('{"found":false}\n'); process.exit(0); }
const masked = redact(pick.line).replace(/\s+/g, ' ').trim().slice(0, 300);
process.stdout.write(JSON.stringify({
  found: true,
  status: Number(pick.code),
  first_line: masked,
  class: classify(pick.code, pick.line),
  message: masked,
}) + '\n');
NODE
}
