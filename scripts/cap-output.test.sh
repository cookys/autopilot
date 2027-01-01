#!/usr/bin/env bash
# scripts/cap-output.test.sh — cap-output.sh: truncation, full file, grep, exit.
set -uo pipefail

# Everything this file allocates goes under one scratch root that is removed on exit.
SCRATCH_ROOT="$(mktemp -d)" || exit 1
RM_BIN="$(command -v rm)"  # resolved now: a case below may narrow PATH
trap '"$RM_BIN" -rf "$SCRATCH_ROOT"' EXIT
export TMPDIR="$SCRATCH_ROOT"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CAP="$REPO_ROOT/scripts/cap-output.sh"
export TMPDIR="${TMPDIR:-/tmp}"
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok - $1"; else echo "FAIL - $1 (want [$3] got [$2])"; fail=1; fi; }

# Long output truncated, full file complete.
out="$("$CAP" -- bash -c 'seq 1 100' 2>&1)"; rc=$?
check "nonzero? long exit 0" "$rc" "0"
lines="$(printf '%s\n' "$out" | wc -l | tr -d ' ')"; check "long output <=20 lines" "$([[ $lines -le 20 ]] && echo yes || echo no)" "yes"
full="$(printf '%s\n' "$out" | sed -n 's/^full_output=//p')"
check "full file exists" "$([[ -f "$full" ]] && echo yes || echo no)" "yes"
check "full file complete (100 lines)" "$(wc -l < "$full" | tr -d ' ')" "100"
check "shows first line" "$(printf '%s\n' "$out" | grep -cx '1')" "1"
check "shows last line" "$(printf '%s\n' "$out" | grep -cx '100')" "1"

# Grep mode: only matching lines (capped).
out="$("$CAP" --grep needle -- bash -c 'echo a; echo needle-1; echo b; echo needle-2; echo c' 2>&1)"; rc=$?
check "grep exit 0" "$rc" "0"
# Short output is also printed once in the body, so each needle appears twice.
check "grep finds needle-1" "$(printf '%s\n' "$out" | grep -c 'needle-1')" "2"
check "grep finds needle-2" "$(printf '%s\n' "$out" | grep -c 'needle-2')" "2"

# Non-zero exit preserved.
"$CAP" -- bash -c 'echo boom; exit 7' >/dev/null 2>&1; check "nonzero exit preserved" "$?" "7"

# Short output shown fully.
out="$("$CAP" -- bash -c 'printf "x\ny\n"' 2>&1)"
check "short output full" "$(printf '%s\n' "$out" | grep -cx 'x')" "1"

# Single 5000-char line: printed line bounded, temp file holds full line.
out="$("$CAP" -- bash -c 'printf "%s\n" "$(printf "a%.0s" $(seq 1 5000))"' 2>&1)"
check "long line truncated marker" "$([[ $(printf '%s\n' "$out" | grep -c 'truncated') -ge 1 ]] && echo yes || echo no)" "yes"
long_printed_len="$(printf '%s\n' "$out" | awk 'length($0) > 4 {print length($0)}' | sort -nr | head -1)"
check "long printed line <=220" "$([[ ${long_printed_len:-0} -le 220 ]] && echo yes || echo no)" "yes"
full="$(printf '%s\n' "$out" | sed -n 's/^full_output=//p')"
check "long full file holds 5000 chars" "$(awk '{print length($0)}' "$full" | head -1)" "5000"
# Grep matches are also bounded.
out="$("$CAP" --grep needle -- bash -c 'printf "needle%s\n" "$(printf "b%.0s" $(seq 1 5000))"' 2>&1)"
grep_line_len="$(printf '%s\n' "$out" | sed -n 's/^1://p' | head -1 | wc -c | tr -d ' ')"
check "grep match bounded <=230" "$([[ ${grep_line_len:-0} -le 230 ]] && echo yes || echo no)" "yes"
exit "$fail"
