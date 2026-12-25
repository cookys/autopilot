#!/usr/bin/env bash
# knowledge-attach.sh — the shared knowledge-lookup attach mechanics for dispatch briefs.
#
# Sourced (never executed) by the dispatch rails AFTER the scaffold envelope and BEFORE
# the outbound scans: target repos that ship scripts/knowledge-lookup.py get one prior-art
# lookup appended to the brief, so the attached text is scanned with everything else the
# engine reads. Best effort by contract — any non-"attached" result leaves the caller's
# brief untouched and dispatches as before (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ).
#
# Functions:
#   knowledge_attach_brief <repo-root> <brief-file> <lib-dir> <engine-allowed> <prompt-temp>
#       <repo-root>      the target repo root (holds scripts/knowledge-lookup.py)
#       <brief-file>     the brief to attach to (never modified)
#       <lib-dir>        the directory containing knowledge-attach.js
#       <engine-allowed> 0 or 1 — the caller's engine allowlist verdict; the policy
#                         follows the caller's runner state and is never re-derived here
#       <prompt-temp>    the caller-created prompt temp: the attached output lands there,
#                         and the caller registers it for its own cleanup trap BEFORE
#                         calling, so a signal mid-attach cannot leave a temp behind
#       Sets (in the caller's shell; no other global is read or written):
#         KL_ATTACHED         1 only when the lookup IS attached
#         KL_NEW_PROMPT_FILE  the new task-file path when attached (prompt-temp), "" otherwise
#         KL_RESULT_JSON      the one-line result JSON for records, "" when the tool
#                             produced nothing to record
#       Stderr: the "attachment omitted" reasons (engine verdict, secret scan, size cap).
#       On every non-attach the temp is reaped here (a non-attach leaves no temp behind);
#       the attached one IS the prompt and is reaped with the runner prompt temps at the
#       caller's cleanup sites.
set -uo pipefail

knowledge_attach_brief() {
  local _kl_repo="$1" _kl_brief="$2" _kl_libdir="$3" _kl_engine_allowed="$4" _kl_out="$5"
  local _kl_result_json="" _kl_rc
  KL_ATTACHED=0
  KL_NEW_PROMPT_FILE=""
  KL_RESULT_JSON=""
  if [ "$_kl_engine_allowed" -ne 1 ]; then
    _kl_result_json='{"result":"engine_not_allowed","bytes":0,"ms":0}'
    _kl_rc=0
    echo 'knowledge-lookup: attachment omitted: engine not allowed' >&2
  else
    _kl_result_json="$(node "$_kl_libdir/knowledge-attach.js" \
      --repo "$_kl_repo" --brief "$_kl_brief" --out "$_kl_out" --timeout-ms 2000 2>/dev/null)" \
      && _kl_rc=0 || _kl_rc=$?
  fi
  if [ "$_kl_rc" -eq 0 ] && [ -n "$_kl_result_json" ]; then
    KL_RESULT_JSON="$_kl_result_json"
    case "$_kl_result_json" in
      *'"result":"attached"'*) KL_ATTACHED=1 ;;
      *'"result":"scan_hit"'*)
        # Rule names only (knowledge-attach.js restricts them to the scanner's fixed list).
        _kl_rules="$(printf '%s' "$_kl_result_json" | sed -n 's/.*"rules":\["\([a-z0-9_",]*\)"\].*/\1/p' | tr -d '"')"
        echo "knowledge-lookup: attachment omitted: secret scan (rule: ${_kl_rules:-unknown})" >&2
        unset _kl_rules ;;
      *'"result":"too_large"'*) echo 'knowledge-lookup: attachment omitted: output exceeds 16384 bytes' >&2 ;;
    esac
  fi
  if [ "$KL_ATTACHED" -eq 1 ]; then
    KL_NEW_PROMPT_FILE="$_kl_out"
  else
    # Not attached: the temp is an empty mktemp no engine reads — reap it now, so a
    # non-attach leaves no temp behind (fleet 01MAKR8EC7GDBWZSNM3TE6X9GZ). An attached one
    # IS the prompt and is reaped with the runner prompt temps at the caller's cleanup sites.
    [ -n "$_kl_out" ] && rm -f "$_kl_out"
  fi
  unset _kl_out _kl_result_json _kl_rc
}
