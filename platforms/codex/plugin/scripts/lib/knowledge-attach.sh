#!/usr/bin/env bash
# knowledge-attach.sh — the shared knowledge-lookup attach mechanics for dispatch briefs.
#
# Sourced (never executed) by the dispatch rails AFTER the scaffold envelope and BEFORE
# the outbound scans: target repos that ship scripts/knowledge-lookup.py get one prior-art
# lookup appended to the brief, so the attached text is scanned with everything else the
# engine reads. Best effort by contract — any non-"attached" result leaves the caller's
# brief untouched and dispatches as before (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ).
#
# A sourced file must not touch the caller's shell options: this one sets none (no
# set -e/-u/pipefail) — the rail's flags, whatever they are, stay in force. Sourcing also
# defines _KL_SELF_DIR (below): this lib's own scripts dir, the resolution
# knowledge_engine_allowed uses for local-model-names.js when the caller carries no
# SELF_DIR of its own.
#
# Functions:
#   knowledge_engine_allowed <runner> <local-runner> <cc-shim-local> <endpoint> <model>
#       The engine allowlist shared by the dispatch rails that attach (dispatch-hetero.sh
#       and, in its follow-up ticket, dispatch-author.sh): one rule, one copy. The caller
#       passes its own runner state — the runner name, whether it is a local runner,
#       whether the cc-shim dispatch rides the local lane, its endpoint and model — so
#       this file never depends on the caller's variable names. An absent argument falls
#       back to the caller's own variable of the same name. dispatch-hetero.sh keeps a
#       byte-identical copy of this function: its hook test
#       (hooks/tests/knowledge-attach-dispatch.test.sh) extracts and exercises the rule
#       text from that file directly. local_sandbox_endpoint_listed stays the caller's
#       (scripts/lib/local-sandbox-endpoint.sh, loaded before the call); when the function
#       is absent here the local seat is treated as not listed — the attachment is
#       refused, the dispatch continues.
#   knowledge_attach_brief <repo-root> <brief-file> <lib-dir> <engine-allowed> <prompt-temp> [<task-file>]
#       <task-file>      the task text before any envelope: library terms come from it
#                        (default: <brief-file>). The allowlisted engines are the ones that
#                        may read fleet-only entries, so the audience passed is "fleet".
#       <repo-root>      the target repo root (holds scripts/knowledge-lookup.py)
#       <brief-file>     the brief to attach to (never modified)
#       <lib-dir>        the directory containing knowledge-attach.js
#       <engine-allowed> 0 or 1 — the caller's engine allowlist verdict (the lib's
#                         knowledge_engine_allowed, or the caller's own); the policy
#                         follows the caller's runner state and is never re-derived here
#       <prompt-temp>    the caller-created prompt temp: the attached output lands there,
#                         and the caller registers it for its own cleanup trap BEFORE
#                         calling, so a signal mid-attach cannot leave a temp behind
#       Sets (in the caller's shell; no other global is read or written):
#         KL_ATTACHED         1 only when the lookup IS attached
#         KL_NEW_PROMPT_FILE  the new task-file path when attached (prompt-temp), "" otherwise
#         KL_RESULT_JSON      the one-line result JSON for records — ALWAYS set on return:
#                             the tool's verdict, or the shared skip record
#                             {"result":"skipped","reason":"lookup_failed","bytes":0,"ms":0}
#                             when the tool itself failed (non-zero exit, no output, or an
#                             "error" verdict — the lookup's own non-zero exit or an
#                             unusable brief). Records never show null once the section ran.
#       Stderr: the "attachment omitted" reasons (engine verdict, secret scan, size cap,
#       lookup failed).
#       On every non-attach the temp is reaped here (a non-attach leaves no temp behind);
#       the attached one IS the prompt and is reaped with the runner prompt temps at the
#       caller's cleanup sites.
_KL_SELF_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." >/dev/null 2>&1 && pwd)"

  knowledge_engine_allowed() {
    # <runner> <local-runner> <cc-shim-local> <endpoint> <model>: the caller passes its
    # own runner state (its LOCAL_RUNNER / RUNNER / CCSHIM_LOCAL_LANE / ENDPOINT / MODEL);
    # an absent argument falls back to the caller's own variable of the same name, so a
    # zero-argument call from the caller's shell state judges the same. SELF_DIR resolves
    # to the caller's scripts dir when the caller carries one, else to this rule's own
    # scripts dir (_KL_SELF_DIR in the lib copy).
    local RUNNER="${1:-${RUNNER-}}" LOCAL_RUNNER="${2:-${LOCAL_RUNNER-}}" CCSHIM_LOCAL_LANE="${3:-${CCSHIM_LOCAL_LANE-}}" ENDPOINT="${4:-${ENDPOINT-}}" MODEL="${5:-${MODEL-}}"
    local SELF_DIR="${SELF_DIR:-$_KL_SELF_DIR}"
    # local_sandbox_endpoint_listed is loaded by the caller (scripts/lib/local-sandbox-endpoint.sh);
    # absent here, the local seat cannot be judged listed — refuse the attachment, do not error.
    declare -F local_sandbox_endpoint_listed >/dev/null 2>&1 || return 1
    # Local seats attach only when the endpoint is non-empty and listed.
    # local_sandbox_endpoint_listed: 0 listed, 1 not listed, 2 registry unreadable.
    # Both 1 and 2 refuse the attachment (engine_not_allowed); the dispatch continues.
    if [ "${LOCAL_RUNNER:-0}" = 1 ] || { [ "$RUNNER" = cc-shim ] && [ "${CCSHIM_LOCAL_LANE:-0}" = 1 ]; }; then
      [ -n "${ENDPOINT:-}" ] || return 1
      local _ke_listed=0
      local_sandbox_endpoint_listed "$ENDPOINT" || _ke_listed=$?
      [ "$_ke_listed" -eq 0 ] || return 1
      # Same rule for every listed local endpoint, including llmgw: the model
      # name must be non-empty and belong to this endpoint, with no warning.
      # A mismatch or an unreadable roster skips the attachment only.
      [ -n "${MODEL:-}" ] || return 1
      local _ke_model_rc=0 _ke_model_out=""
      _ke_model_out="$(node "$SELF_DIR/lib/local-model-names.js" check "$ENDPOINT" "$MODEL" 2>&1)" || _ke_model_rc=$?
      [ "$_ke_model_rc" -eq 0 ] || return 1
      case "$_ke_model_out" in *warning*) return 1 ;; esac
      return 0
    fi
    # grok stays off this list: its CLI cannot record the request it actually
    # sends, so an attachment cannot be shown to have web search disabled.
    case "$RUNNER" in codex|claude-native) ;; *) return 1 ;; esac
    case "$(printf '%s' "$MODEL" | tr '[:upper:]' '[:lower:]')" in
      *kimi*|*minimax*|*glm*|*deepseek*|*qwen*) return 1 ;;
    esac
    return 0
  }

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
      --repo "$_kl_repo" --brief "$_kl_brief" --out "$_kl_out" --timeout-ms 2000 \
      --audience fleet --terms-from "${6:-$_kl_brief}" 2>/dev/null)" \
      && _kl_rc=0 || _kl_rc=$?
  fi
  if [ "$_kl_rc" -eq 0 ] && [ -n "$_kl_result_json" ]; then
    case "$_kl_result_json" in
      *'"result":"error"'*)
        # No verdict from the lookup pipeline (its own non-zero exit or an unusable
        # brief): the shared skip record — the dispatch continues and the record names
        # the reason instead of vanishing (fleet 01MAKR8EC7GDBWZSNM3TE6X9GZ).
        _kl_result_json='{"result":"skipped","reason":"lookup_failed","bytes":0,"ms":0}'
        echo 'knowledge-lookup: attachment omitted: lookup failed' >&2
        ;;
    esac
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
  else
    # The tool itself failed (non-zero exit or no output at all): the same skip record,
    # so every path leaves a record.
    KL_RESULT_JSON='{"result":"skipped","reason":"lookup_failed","bytes":0,"ms":0}'
    echo 'knowledge-lookup: attachment omitted: lookup failed' >&2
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
