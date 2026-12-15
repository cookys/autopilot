#!/usr/bin/env bash
# fake-wt-finalize.sh — test double for hangar/bin/wt-finalize.sh (H09 contract,
# brief-wt-A.md §7.2). It is NOT the real finalizer: it replies with the contract's result
# JSON and exit codes and records its received argv (one element per line) to $FAKE_WT_LOG
# so later A01/A02 tests can assert exactly which flags the rail would have sent. It does no
# real removal, push, ref change, or owner release.
#
# Contract honored (brief-wt-A.md §7.2):
#   --version --json      -> {"api_major":1,"registry_schema":1,"capabilities":[...]}
#   --mode                -> defaults to dry-run when absent
#   unknown resource-id   -> exit 64
#   --force               -> exit 64 (the CLI refuses caller-specified force)
#
# Exit codes (contract table):
#   0   dry-run success / finalized / already-done
#   10  normal retain (TTL / dirty / not-landed / active / locked)
#   11  needs_owner / insufficient handoff / session unknown
#   20  safety check / git verdict / cleanup failure
#   21  archive push or remote SHA readback failure
#   22  generation/SHA/path identity changed or CAS conflict
#   64  parameter / API / schema / capability incompatibility
#
# Env knobs for tests:
#   FAKE_WT_LOG                  — file to append the argv trace to (required to log)
#   FAKE_WT_KNOWN_IDS            — whitespace-separated resource-ids treated as managed;
#                                  any other --resource-id is "unknown" and yields 64
#   FAKE_WT_FINALIZE_FORCE_RC    — if set to an integer, the finalize (non-version) call
#                                  exits with it (to simulate 10/11/20/21/22)
set -euo pipefail

PROG="fake-wt-finalize"

# Record the full argv (one element per line, bracketed by the program name) before parsing.
if [ -n "${FAKE_WT_LOG:-}" ]; then
  {
    printf '# %s\n' "$PROG"
    for _a in "$@"; do
      printf '%s\n' "$_a"
    done
    printf '# /%s\n' "$PROG"
  } >> "$FAKE_WT_LOG" 2>/dev/null || true
fi

VERSION_JSON='{"api_major":1,"registry_schema":1,"capabilities":["owner-handoff","landed-archive","conditional-ref-delete"]}'

# --version is a standalone probe; short-circuit before the required-arg validation.
for _v in "$@"; do
  if [ "$_v" = "--version" ]; then
    printf '%s\n' "$VERSION_JSON"
    exit 0
  fi
done

API_VERSION=""
RESOURCE_ID=""
OWNER_GENERATION=""
TRIGGER=""
OUTCOME=""
ORIGINAL_EXIT_CODE=""
RETAIN_REASON=""
RETAIN_UNTIL=""
MODE=""
WANT_JSON=0

while [ $# -gt 0 ]; do
  case "$1" in
    --api-version)        API_VERSION="${2:-}"; shift 2 ;;
    --resource-id)        RESOURCE_ID="${2:-}"; shift 2 ;;
    --owner-generation)   OWNER_GENERATION="${2:-}"; shift 2 ;;
    --trigger)            TRIGGER="${2:-}"; shift 2 ;;
    --outcome)            OUTCOME="${2:-}"; shift 2 ;;
    --original-exit-code) ORIGINAL_EXIT_CODE="${2:-}"; shift 2 ;;
    --retain-reason)      RETAIN_REASON="${2:-}"; shift 2 ;;
    --retain-until)       RETAIN_UNTIL="${2:-}"; shift 2 ;;
    --mode)               MODE="${2:-}"; shift 2 ;;
    --json)               WANT_JSON=1; shift ;;
    --force)
      printf 'wt-finalize.sh: --force is not accepted; retention is decided by the registry\n' >&2
      exit 64 ;;
    *)
      printf 'wt-finalize.sh: unknown or missing-value argument: %s\n' "$1" >&2
      exit 64 ;;
  esac
done

# --- parameter / capability validation (all failures are 64) -----------------------------
[ "$API_VERSION" = "1" ] || { printf 'wt-finalize.sh: unsupported --api-version: %s\n' "$API_VERSION" >&2; exit 64; }
[ -n "$RESOURCE_ID" ] || { printf 'wt-finalize.sh: --resource-id is required\n' >&2; exit 64; }
[ -n "$OWNER_GENERATION" ] || { printf 'wt-finalize.sh: --owner-generation is required\n' >&2; exit 64; }

# Unknown / unmanaged resource-id is a parameter error, not an outcome.
case " ${FAKE_WT_KNOWN_IDS:-} " in
  *" $RESOURCE_ID "*) : ;;
  *)
    printf 'wt-finalize.sh: unknown or unmanaged resource-id: %s\n' "$RESOURCE_ID" >&2
    exit 64 ;;
esac

[ -z "$MODE" ] && MODE="dry-run"
case "$MODE" in dry-run|apply) ;; *)
  printf 'wt-finalize.sh: --mode must be dry-run or apply (got: %s)\n' "$MODE" >&2; exit 64 ;;
esac
if [ -n "$TRIGGER" ]; then
  case "$TRIGGER" in owner-exit|timer|manual) ;; *)
    printf 'wt-finalize.sh: bad --trigger: %s\n' "$TRIGGER" >&2; exit 64 ;;
  esac
fi
if [ -n "$OUTCOME" ]; then
  case "$OUTCOME" in success|failure|signal|retained) ;; *)
    printf 'wt-finalize.sh: bad --outcome: %s\n' "$OUTCOME" >&2; exit 64 ;;
  esac
fi
# A retained outcome requires retain metadata (contract: --retain-reason mandatory on that path).
if [ "$OUTCOME" = "retained" ] && [ -z "$RETAIN_REASON" ]; then
  printf 'wt-finalize.sh: --outcome retained requires --retain-reason\n' >&2
  exit 64
fi

# --- forced outcome codes (test simulation) ---------------------------------------------
RC=0
ACTION="planned"
REASON="ok"
if [ -n "${FAKE_WT_FINALIZE_FORCE_RC:-}" ]; then
  RC="${FAKE_WT_FINALIZE_FORCE_RC}"
fi
case "$MODE" in
  dry-run)
    ACTION="planned"; REASON="dry_run" ;;
  apply)
    case "$OUTCOME" in
      retained) ACTION="retained"; REASON="${RETAIN_REASON:-retained}" ;;
      success)  ACTION="finalized"; REASON="finalized" ;;
      failure)  ACTION="retained"; REASON="failure_retained" ;;
      signal)   ACTION="retained"; REASON="signal_retained" ;;
      *)        ACTION="finalized"; REASON="ok" ;;
    esac ;;
esac

# In dry-run nothing is removed; in apply a retained outcome also removes nothing.
if [ "$MODE" = "dry-run" ] || [ "$ACTION" = "retained" ]; then
  REMOVED="false"; DELETED="false"; ARCHIVED="false"
else
  REMOVED="true"; DELETED="true"; ARCHIVED="true"
fi

if [ "$WANT_JSON" -eq 1 ]; then
  printf '{"api_major":1,"resource_id":"%s","owner_generation":%s,"mode":"%s","action":"%s","reason":"%s","worktree_removed":%s,"branch_deleted":%s,"archive_verified":%s,"rc":%s}\n' \
    "$RESOURCE_ID" "$OWNER_GENERATION" "$MODE" "$ACTION" "$REASON" "$REMOVED" "$DELETED" "$ARCHIVED" "$RC"
else
  printf 'finalizer resource=%s mode=%s action=%s rc=%s\n' "$RESOURCE_ID" "$MODE" "$ACTION" "$RC"
fi
exit "$RC"
