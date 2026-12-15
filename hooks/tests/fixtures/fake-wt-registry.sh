#!/usr/bin/env bash
# fake-wt-registry.sh — test double for hangar/bin/wt-registry.sh (H01 contract,
# brief-wt-A.md §7.1). It is NOT the real registry: it replies with the contract's JSON
# shape and exit codes and records its received argv (one element per line) to $FAKE_WT_LOG
# so later A01 tests can assert exactly which subcommand + arguments the rail would have
# sent. It performs no real state change and touches no real registry/store.
#
# Exit codes honored (contract table, brief-wt-A.md §7.2):
#   0   success (create/activate/finish/release/retain/observe/get/list ...)
#   64  usage / parameter / capability error (unknown subcommand, missing value)
#   22  conditional-update refusal (stale revision / old generation / owner mismatch) —
#       forced via FAKE_WT_REGISTRY_FORCE_RC=22 for tests
#
# Env knobs for tests:
#   FAKE_WT_LOG                — file to append the argv trace to (required to log)
#   FAKE_WT_REGISTRY_FORCE_RC  — if set to an integer, every subcommand exits with it
set -euo pipefail

PROG="fake-wt-registry"

# Record the full argv (one element per line, bracketed by the program name) before we
# consume/shift anything, so the trace is faithful to the invocation.
if [ -n "${FAKE_WT_LOG:-}" ]; then
  {
    printf '# %s\n' "$PROG"
    for _a in "$@"; do
      printf '%s\n' "$_a"
    done
    printf '# /%s\n' "$PROG"
  } >> "$FAKE_WT_LOG" 2>/dev/null || true
fi

FORCE_RC="${FAKE_WT_REGISTRY_FORCE_RC:-}"

# Version / schema probe: `version` (also accepts a leading `--json`).
case "${1:-}" in
  version|--version)
    shift
    # tolerate a trailing --json
    [ "${1:-}" = "--json" ] || true
    printf '{"cli":"1.0.0","registry_schema":1}\n'
    if [ -n "$FORCE_RC" ]; then exit "$FORCE_RC"; fi
    exit 0
    ;;
esac

cmd="${1:-}"
if [ -n "$cmd" ]; then
  shift
fi

# Conditional-update refusal / forced codes win before the success path, so a test can
# simulate a CAS conflict or an owner mismatch on a real subcommand.
if [ -n "$FORCE_RC" ]; then
  exit "$FORCE_RC"
fi

case "$cmd" in
  create|activate|transfer|finish|release|retain|observe|protect|claim|archive-record|complete|fail|get|list)
    # A managed finalizer is the only caller of claim/archive-record/complete; a normal
    # source calling those is refused (contract: "普通來源呼叫端不得自行宣告"). Tests
    # do not exercise that refusal here — they check the happy shape and the 64/22 codes.
    printf '{"ok":true,"cmd":"%s","registry_schema":1}\n' "$cmd"
    exit 0
    ;;
  "")
    printf 'usage: wt-registry.sh <version|create|activate|transfer|finish|release|retain|observe|protect|claim|archive-record|complete|fail|get|list> ...\n' >&2
    exit 64
    ;;
  *)
    printf 'wt-registry.sh: unknown subcommand: %s\n' "$cmd" >&2
    exit 64
    ;;
esac
