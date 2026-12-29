#!/usr/bin/env bash
# scripts/cap-output.sh — run a command, keep FULL output in a temp file,
# print only judge fields (exit, counts, first 3 + last 10 lines, optional
# --grep matches). Stdlib only. Idempotent: each run writes a fresh file.
#
# Usage:
#   scripts/cap-output.sh [--grep PATTERN] -- COMMAND [ARGS...]
#   scripts/cap-output.sh [--grep PATTERN] COMMAND [ARGS...]
set -uo pipefail

GREP_PATTERN=""
if [[ "${1:-}" == "--grep" ]]; then
  [[ $# -ge 2 ]] || { echo "cap-output: --grep needs a pattern" >&2; exit 2; }
  GREP_PATTERN="$2"; shift 2
fi
[[ $# -ge 1 ]] || { echo "usage: cap-output.sh [--grep PATTERN] [--] COMMAND [ARGS...]" >&2; exit 2; }
[[ "${1:-}" == "--" ]] && shift
[[ $# -ge 1 ]] || { echo "usage: cap-output.sh [--grep PATTERN] [--] COMMAND [ARGS...]" >&2; exit 2; }

FULL="$(mktemp "${TMPDIR:-/tmp}/cap-output.XXXXXX")" || exit 1
"$@" >"$FULL" 2>&1
rc=$?

LINES="$(wc -l < "$FULL" | tr -d ' ')"
# wc -l misses a final unterminated line; count it via grep -c '' semantics.
if [[ -s "$FULL" ]] && [[ -n "$(tail -c 1 "$FULL")" ]]; then LINES=$((LINES + 1)); fi
BYTES="$(wc -c < "$FULL" | tr -d ' ')"

echo "exit=$rc"
echo "lines=$LINES"
echo "bytes=$BYTES"
echo "full_output=$FULL"

# Print lines from stdin, each bounded to 200 chars plus a truncation marker.
capped_lines() {
  while IFS= read -r line || [[ -n "$line" ]]; do
    if (( ${#line} > 200 )); then
      printf '%.200s...[truncated]\n' "$line"
    else
      printf '%s\n' "$line"
    fi
  done
}

if [[ "$LINES" -le 13 ]]; then
  capped_lines < "$FULL"
else
  head -n 3 "$FULL" | capped_lines
  echo "... ($((LINES - 13)) middle lines omitted; see full_output)"
  tail -n 10 "$FULL" | capped_lines
fi

if [[ -n "$GREP_PATTERN" ]]; then
  echo "--- grep matches (max 10) ---"
  grep -n -m 10 -F -- "$GREP_PATTERN" "$FULL" | capped_lines || true
fi
exit "$rc"
