#!/usr/bin/env bash
# host_fact (主機事實) outbound gate: blocks only China models (PM boundary
# 01MB00808BXXEPXXXA2M7PFBYX). codex/agy pass (one log line); key/secret
# categories block for everyone. The decision block is extracted verbatim from
# each dispatch entry so the test exercises the shipped snippet, not a copy.
#
# Run: TMPDIR=/tmp bash scripts/tests/host-fact-cn-only.test.sh
# Red control: point the test at a pre-fix copy and the codex/agy cases go red:
#   git show HEAD~1:scripts/dispatch-review.sh > /tmp/base-review.sh
#   AUTOPILOT_HOSTFACT_REVIEW=/tmp/base-review.sh bash scripts/tests/host-fact-cn-only.test.sh
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL+1)); printf 'not ok %s\n' "$1"; }
assert_eq() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected [$1] got [$2])"; fi; }
# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$ROOT/scripts/lib/fast-tmp.sh" ] && . "$ROOT/scripts/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
T="$(mktemp -d "${TMPDIR:-/tmp}/hostfact-XXXXXX")"; trap 'rm -rf "$T"' EXIT
T_FLAGS="$T/flags"; T_LOG="$T/log"

# Extract: decision comment block .. `unset _hf_cn` .. following flag assignment.
extract() { # $1=file -> prints snippet on stdout, 1 if marker absent
  awk '/^# host_fact \(主機事實\) blocks only China models/{inb=1} inb{print} /^unset _hf_cn$/{inb=2; next} inb==2 && NF{print; exit}' "$1"
}

decide() { # $1=script $2=RUNNER $3=MODEL $4=ENDPOINT -> "flags|logline"
  local snip; snip="$(extract "$1")" || return 2
  [ -n "$snip" ] || return 2
  ( _hf_local=0; RUNNER="$2"; MODEL="$3"; ENDPOINT="$4"
    eval "$snip"
    printf '%s' "${_HF_FLAGS:-${_hf_flags:-}}" ) >"$T_FLAGS" 2>"$T_LOG"
  printf '%s|%s' "$(cat "$T_FLAGS")" "$(cat "$T_LOG")"
}

check() { # $1=script $2=runner $3=model $4=endpoint $5=want_flags $6=want_log $7=name
  local got; if ! got="$(decide "$1" "$2" "$3" "$4")"; then fail "$7 decide/extract failed"; return; fi
  local flags="${got%%|*}"
  assert_eq "$5" "$flags" "$7 flags"
  case "$got" in *"$6"*) pass "$7 log" ;; *) fail "$7 log (no [$6] in: $got)" ;; esac
}

for pair in \
  "dispatch-hetero.sh:scripts/dispatch-hetero.sh" \
  "dispatch-review.sh:${AUTOPILOT_HOSTFACT_REVIEW:-scripts/dispatch-review.sh}" \
  "dispatch-author.sh:scripts/dispatch-author.sh"; do
  name="${pair%%:*}"; f="${pair#*:}"; case "$f" in /*) ;; *) f="$ROOT/$f" ;; esac
  check "$f" codex gpt-6.1-terra codex "" "host_fact skipped for codex" "$name codex passes"
  check "$f" agy "Gemini 3.5 Flash" agy "" "host_fact skipped for agy" "$name agy passes"
  check "$f" cc-shim MiniMax-M4 minimax "--host-facts" "" "$name minimax blocked"
  check "$f" kimi kimi-k2 kimi "--host-facts" "" "$name kimi blocked"
  check "$f" cc-shim GLM-5 glm "--host-facts" "" "$name glm blocked"
  check "$f" cc-shim claude-opus-5-5 anthropic "" "host_fact skipped for cc-shim" "$name non-china cc-shim passes"
  check "$f" codex glm-5 codex "--host-facts" "" "$name china-model-name blocked even on codex runner"
done

# Scanner level: key categories block without --host-facts (unchanged); host
# facts pass without the flag (the flag is what the dispatch decision gates).
SCAN="$ROOT/scripts/lib/outbound-secret-scan.js"
# Build the sample payloads at runtime so the source carries no literal
# private IP / fake-key value (leak-guard); the scanner sees real values.
printf 'host: %s%s / srv-01.lan\n' '192.168.101.' '5' > "$T/host.txt"
printf '%s%s\n' 'AKI' 'AIOSFODNN7EXAMPLE' > "$T/key.txt"
AUTOPILOT_OUTBOUND_HOST_NAMES="" node "$SCAN" "$T/host.txt" >/dev/null 2>&1
assert_eq "0" "$?" "scanner: host facts pass without --host-facts"
AUTOPILOT_OUTBOUND_HOST_NAMES="" node "$SCAN" "$T/key.txt" >/dev/null 2>&1
assert_eq "1" "$?" "scanner: fake key blocks without --host-facts (key checks unchanged)"

printf '# pass=%s fail=%s\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
