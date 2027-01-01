#!/usr/bin/env bash
# dispatch-consult.sh — the consult consumer (plan
# project/plans/_archive/2026/08/2026-08-28-consult-discuss-qualification.md D8). Resolver-driven
# consult dispatch: switch resolution AND dispatch invocation live in this
# script, so there is a real entry point a shell test can drive (round-2
# finding [6]). Replaces the hand-copied `references/hetero-dispatch.md:551-560`
# recipe (KR5).
#
# Transport: scripts/dispatch-author.sh — the raw-prompt rail. dispatch-review.sh
# is ruled out (round-2 finding [0]): it only succeeds after parsing exactly one
# SHIP-AS-IS/FIX-THEN-SHIP verdict, which a contract-compliant consult answer
# must never carry. Consult rides the same raw-prompt rail as discuss, with the
# frozen consult JSON response schema (evals/consult-eval-rubric.md, D1) and NO
# review-verdict protocol anywhere in the prompt, the parser, or the output.
#
# Output is ADVICE ONLY (plan §2.5 Global Constraints): this script never
# emits, implies, or is routed into a ship/no-ship verdict, and rejects any
# response carrying a loop-convergence verdict token as protocol_violation.
#
# USAGE:
#   scripts/dispatch-consult.sh --question-file <path> --artifact <path> [--artifact <path> ...]
#       [--repo-root <path>] [--timeout <dur>] [--dispatch-author-bin <path>]
#       [--lane <name>] [--base-url <url>] [--allow-cloud-fallback]
#       [--ladder-receipt <ledger.jsonl> --ladder-terms a,b,c --ladder-unknown-type how|why|whether
#        [--ladder-signals S1,S4] [--ladder-work-unit <id>] [--ladder-round <n>]]
#
#   --ladder-receipt    unknown-escalation ladder (plan
#                       project/plans/_archive/2026/09/2026-09-07-unknown-escalation-ladder.md P2):
#                       after a SUCCESSFUL dispatch only, append one `ladder` row
#                       (rung U1, heterogeneous = consult_resolved_from !=
#                       native-fallback) to that decision ledger through
#                       scripts/probe-unknown.js receipt. Additive: no other
#                       behaviour changes; refusal paths never write a row.
#                       Requires --ladder-terms and --ladder-unknown-type; --ladder-signals
#                       is the probe's signal_ids (omit ⇒ [] = judgment-only climb, never
#                       fabricated). Failure paths after the probe recommended U1 — transport,
#                       protocol, verdict, qualification — write the row with reason=rail-failed.
#                       The blind-evidence refusal (exit 4) deliberately writes NO row: it is a
#                       defect in the caller's own payload, pre-transport and zero-spend; burning
#                       budget there would hide the bug the refusal exists to surface.
#
# ENDPOINT PRE-PROBE (lib/endpoint-probe.sh): when the consult seat carries an endpoint, one
#   GET <base>/models (2 s total, skipped for TLS vendor endpoints; AUTOPILOT_ENDPOINT_PREPROBE=off
#   disables) runs before the question is sent. Down, busy (429/503) or the model missing from the
#   list follows on_engine_unavailable from the resolved roster: `cloud-fallback` re-targets the
#   dispatch ONCE to cloud_fallback_rung (no endpoint) and appends a cloud-fallbacks.jsonl row;
#   `ask` and the other policies stop with status engine_unavailable, exit 5. Nothing has been sent
#   when the probe fails, so a retreat never re-sends a request that already started. Output gains
#   `probe` and `served_by` (the endpoint name, or the cloud rung) when a probe ran.
#
# SWITCH SEMANTICS (two-knob matrix, plan §3): this rail is live when
#   consult_dispatch resolves to `on` (explicit tuple) OR `auto` with a resolved
#   seat tuple (resolve-review-loop.sh expanded it from topology, or fell back
#   to claude-native). `off` refuses with switch_off. Before 2026-09-07 the
#   guard accepted only the literal `on`, so the shipped default (`auto`)
#   never dispatched — the probe's U1 rung depends on this fix (G1 R5).
#
#   --question-file   the original bounded question (REQUIRED). Baseline text —
#                      defines the goal, never an implementer's account of it.
#   --artifact         a repo-grounded artifact file (diff, source file, test
#                       output, ...). Repeatable; at least one required.
#   --repo-root         defaults to $PWD; forwarded to resolve-review-loop.sh's
#                       cwd-relative config lookup.
#   --timeout           forwarded to dispatch-author.sh (default:
#                       $AUTOPILOT_CONSULT_TIMEOUT or 5m).
#   --lane              spend lane (else $AUTOPILOT_REVIEW_LANE, else the caller repo's
#                       origin lane, same inference as dispatch-hetero.sh check-lane).
#                       supplier-preflight runs before dispatch-author.sh; a refusal is
#                       status refused, reason supplier_preflight, exit 3.
#   --base-url          remote supplier URL passed to that preflight (else the seat
#                       endpoint's resolved base_url, when it has one).
#   --dispatch-author-bin / AUTOPILOT_DISPATCH_AUTHOR_BIN  TEST SEAM ONLY:
#                       overrides the dispatch-author.sh binary invoked for
#                       transport (default: the sibling
#                       scripts/dispatch-author.sh; same seam family as
#                       scripts/dispatch-discuss.js's --dispatch-author-bin —
#                       explicit override, no PATH-shadowing magic). This is
#                       the documented seam a test substitutes to record
#                       argv / stub responses without a live network call.
#
# BLIND-EVIDENCE PREFLIGHT (structural, not advisory — references/blind-dispatch.md
# § Verifier isolation; plan §2.5): before any transport spawn, every supplied
# file (question + artifacts) is scanned by scripts/check-blind-evidence.sh. A
# payload carrying an implementer's self-report, summary, or self-verdict is
# refused — a self-report-bearing bundle can never reach a consult engine.
#
# OUTPUT: one JSON object on stdout:
#   { "role": "consult", "status": "advised|switch_off|qualification_failed|
#       blind_evidence_violation|vision_refused|transport_failed|protocol_violation|verdict_rejected|engine_unavailable|refused",
#     "engine": "...", "runner": "...", "effort": "...", "endpoint": "..."|null,
#     "response": <frozen consult schema>|null, "error": "..."|null }
#   plus leading "same_family_opinion": true|false and "opinion_label". true when the consult seat is
#   Claude-family (incl. the claude-native fallback): the label (同家族意見) is also the first stderr line,
#   and the result is advice from the author's own family, never a review seat (see
#   lib/review-family-gate.js isConsultResult; check-phase-review-receipt.js refuses such a seat artifact).
#
# EXIT: 0 = advised. 2 = consult_dispatch off
#   before any author spawn (usage-shaped refusal — no transport spawned). 3 = qualification/config gate refused the seat
#   (resolve-review-loop.sh's own message is surfaced, never re-invented). 4 =
#   blind-evidence preflight violation. 5 = transport/protocol failure
#   (dispatch-author.sh non-authored result, malformed/non-schema response, or
#   a verdict token in the response, or the endpoint pre-probe failed with no cloud-fallback).
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
REPO_ROOT_DEFAULT="$(cd "$SCRIPT_DIR/.." && pwd)"
# shellcheck source=lib/json-emit.sh
. "$SCRIPT_DIR/lib/json-emit.sh"
# shellcheck source=lib/endpoint-probe.sh
. "$SCRIPT_DIR/lib/endpoint-probe.sh"

QUESTION_FILE=""
LADDER_RECEIPT=""
LADDER_TERMS=""
LADDER_UNKNOWN_TYPE=""
LADDER_SIGNALS=""
LADDER_WORK_UNIT=""
LADDER_ROUND=""
declare -a ARTIFACTS=()
REPO_ROOT="$PWD"
TIMEOUT="${AUTOPILOT_CONSULT_TIMEOUT:-5m}"
AUTHOR_BIN="${AUTOPILOT_DISPATCH_AUTHOR_BIN:-$SCRIPT_DIR/dispatch-author.sh}"
CONSULT_LANE=""
CONSULT_BASE_URL=""

ALLOW_CLOUD_FALLBACK="${AUTOPILOT_ALLOW_CLOUD_FALLBACK:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --question-file) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; QUESTION_FILE="$2"; shift 2 ;;
    --artifact) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; ARTIFACTS+=("$2"); shift 2 ;;
    --repo-root) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; REPO_ROOT="$2"; shift 2 ;;
    --timeout) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; TIMEOUT="$2"; shift 2 ;;
    --dispatch-author-bin) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; AUTHOR_BIN="$2"; shift 2 ;;
    --lane) { [ $# -ge 2 ] && [ -n "${2//[[:space:]]/}" ]; } || { echo "dispatch-consult: --lane requires a non-empty value" >&2; exit 2; }; CONSULT_LANE="${2#"${2%%[![:space:]]*}"}"; CONSULT_LANE="${CONSULT_LANE%"${CONSULT_LANE##*[![:space:]]}"}"; shift 2 ;;
    --base-url) [ $# -ge 2 ] || { echo "dispatch-consult: missing value for $1" >&2; exit 2; }; CONSULT_BASE_URL="$2"; shift 2 ;;
    --allow-cloud-fallback) ALLOW_CLOUD_FALLBACK=1; shift ;;
    -h|--help) awk 'NR==1{next} !/^#/{exit} {sub(/^# ?/,""); print}' "$0"; exit 0 ;;
    --ladder-receipt) [ $# -ge 2 ] || die_usage "missing value for --ladder-receipt"; LADDER_RECEIPT="$2"; shift 2 ;;
    --ladder-terms) [ $# -ge 2 ] || die_usage "missing value for --ladder-terms"; LADDER_TERMS="$2"; shift 2 ;;
    --ladder-unknown-type) [ $# -ge 2 ] || die_usage "missing value for --ladder-unknown-type"; LADDER_UNKNOWN_TYPE="$2"; shift 2 ;;
    --ladder-signals) [ $# -ge 2 ] || die_usage "missing value for --ladder-signals"; LADDER_SIGNALS="$2"; shift 2 ;;
    --ladder-work-unit) [ $# -ge 2 ] || die_usage "missing value for --ladder-work-unit"; LADDER_WORK_UNIT="$2"; shift 2 ;;
    --ladder-round) [ $# -ge 2 ] || die_usage "missing value for --ladder-round"; LADDER_ROUND="$2"; shift 2 ;;
    *) echo "dispatch-consult: unknown arg: $1" >&2; exit 2 ;;
  esac
done

# Ladder receipt helper (plan P2/P4): after the transport was attempted, record the
# attempt in the decision ledger. On success the row is a climb; on a transport /
# protocol / verdict failure it carries reason=rail-failed so the probe consumes the
# rung's budget instead of recommending a dead seat forever (P4 dogfood finding).
ladder_receipt() { # <reason-or-empty> [cause]
  local reason="$1" cause="${2:-}"
  [ -n "$LADDER_RECEIPT" ] || return 0
  if [ -z "$LADDER_TERMS" ] || [ -z "$LADDER_UNKNOWN_TYPE" ]; then
    echo "dispatch-consult: --ladder-receipt requires --ladder-terms and --ladder-unknown-type — receipt NOT written" >&2
    return 0
  fi
  local hetero="true"; [ "${CONSULT_RESOLVED_FROM:-}" = "native-fallback" ] && hetero="false"
  local -a args=(receipt --ledger "$LADDER_RECEIPT" --rung U1 --unknown-type "$LADDER_UNKNOWN_TYPE" --terms "$LADDER_TERMS" --signals "${LADDER_SIGNALS}" --heterogeneous "$hetero" --run-id "consult-$(date -u +%Y%m%dT%H%M%SZ)-$$")
  [ -n "$reason" ] && args+=(--reason "$reason")
  # BL-0017 (b): the refusal's cause lets probe-unknown.js classify stop climbing after the same one twice.
  [ -n "$cause" ] && args+=(--cause "$cause")
  [ -n "$LADDER_WORK_UNIT" ] && args+=(--work-unit "$LADDER_WORK_UNIT")
  [ -n "$LADDER_ROUND" ] && args+=(--round "$LADDER_ROUND")
  local err="$CONSULT_TMP/receipt.err"
  if ! node "$SCRIPT_DIR/probe-unknown.js" "${args[@]}" >/dev/null 2>"$err"; then
    echo "dispatch-consult: ladder receipt refused: $(cat "$err" 2>/dev/null)" >&2
  fi
  rm -f "$err"
}

# One cloud-fallbacks.jsonl row per retreat (same store and writer as the engine's implementer
# fallback), written when the consult ends so the row carries how it ended. Never changes the outcome.
log_cloud_fallback() { # <final status>
  printf '%s' "$FALLBACK_LOG_ROW" | node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  const row = JSON.parse(s); row.outcome = process.argv[1]; row.ts = new Date().toISOString();
  process.stdout.write(JSON.stringify(row));
});' "$1" 2>/dev/null | node "$SCRIPT_DIR/engine-capability-state.js" cloud-fallback-log >/dev/null 2>&1 || true
}

# model family of the consult seat, derived by the shared table (scripts/lib/stage-write.js familyOfEngine)
consult_family() { # <engine> <runner>
  node -e '
const { familyOfEngine } = require(process.argv[1]);
let f = familyOfEngine(process.argv[2]);
if (f === "unknown") f = familyOfEngine(process.argv[3]);
process.stdout.write(f);' "$SCRIPT_DIR/lib/stage-write.js" "$1" "$2" 2>/dev/null
}

emit() {
  local status="$1" engine="$2" runner="$3" effort="$4" endpoint="$5" response_json="$6" error="$7" exit_code="$8"
  local endpoint_json="null"
  [ -n "$endpoint" ] && endpoint_json="\"$(json_escape "$endpoint")\""
  local error_json="null"
  [ -n "$error" ] && error_json="\"$(json_escape "$error")\""
  [ -z "$response_json" ] && response_json="null"
  local probe_fields=""
  if [ -n "${PROBE_JSON:-}" ]; then
    probe_fields=", \"probe\": $PROBE_JSON, \"served_by\": \"$(json_escape "${SERVED_BY:-}")\""
  fi
  [ -n "${FALLBACK_LOG_ROW:-}" ] && log_cloud_fallback "$status"
  local _cs_json
  # Same-family label: a Claude-family consult seat (incl. the claude-native fallback) is an opinion from the
  # author's own family, never a review. The marker leads the object; the text label is the first stderr line.
  local sf_json="false" sf_label=""
  if [ "${CONSULT_RESOLVED_FROM:-}" = "native-fallback" ] || [ "$(consult_family "$engine" "$runner")" = "anthropic" ]; then
    sf_json="true"
    sf_label="同家族意見 (same_family_opinion): consult 席位屬 Claude 家族,結果僅供參考,不算審查席位"
    printf '%s\n' "$sf_label" >&2
  fi
  local _sp_fields=""
  if [ "$status" = "refused" ]; then
    _sp_fields="$(printf ', "reason": "supplier_preflight", "step": "%s"' "$(json_escape "${REVIEW_SUPPLIER_STEP:-supplier}")")"
  fi
  _cs_json="$(printf '{ "same_family_opinion": %s, "opinion_label": "%s", "role": "consult", "status": "%s", "engine": "%s", "runner": "%s", "effort": "%s", "endpoint": %s, "response": %s, "error": %s%s%s }' \
    "$sf_json" "$(json_escape "$sf_label")" "$(json_escape "$status")" "$(json_escape "$engine")" "$(json_escape "$runner")" "$(json_escape "$effort")" \
    "$endpoint_json" "$response_json" "$error_json" "$_sp_fields" "$probe_fields")"
  printf '%s\n' "$_cs_json"
  # dispatch_usage/1 ledger row: only for a run that reached the transport (dispatch-author.sh is told not to write its own).
  # After a cloud-fallback the row names the REQUESTED seat and records the served seat and the fallback.
  if [ "${AUTHOR_INVOKED:-0}" -eq 1 ]; then
    local -a _cs_args=(--from-result - --role consult --run-id "$CONSULT_RUN_ID" --parent-run-id "${AUTOPILOT_PARENT_RUN_ID:-}" \
      --root-run-id "${AUTOPILOT_ROOT_RUN_ID:-}" --wall-secs "$SECONDS" --endpoint "$endpoint")
    if [ -n "${CONSULT_ORIG_RUNNER:-}" ]; then
      _cs_args=(--from-result - --role consult --run-id "$CONSULT_RUN_ID" --parent-run-id "${AUTOPILOT_PARENT_RUN_ID:-}" \
        --root-run-id "${AUTOPILOT_ROOT_RUN_ID:-}" --wall-secs "$SECONDS" \
        --runner "$CONSULT_ORIG_RUNNER" --model "$CONSULT_ORIG_ENGINE" --endpoint "$CONSULT_ORIG_ENDPOINT" \
        --served-runner "$runner" --served-model "$engine" --served-endpoint "$endpoint" \
        --fallbacks-json "$(printf '[{"runner":"%s","model":"%s","endpoint":%s,"reason":"%s"}]' "$(json_escape "$CONSULT_ORIG_RUNNER")" \
          "$(json_escape "$CONSULT_ORIG_ENGINE")" "$([ -n "$CONSULT_ORIG_ENDPOINT" ] && printf '"%s"' "$(json_escape "$CONSULT_ORIG_ENDPOINT")" || printf null)" \
          "$(json_escape "${PROBE_CLASS:-unavailable}")")")
    fi
    printf '%s' "$_cs_json" | node "$SCRIPT_DIR/lib/dispatch-usage.js" append "${_cs_args[@]}" || true
  fi
  exit "$exit_code"
}

[ -n "$QUESTION_FILE" ] && [ -r "$QUESTION_FILE" ] || { echo "dispatch-consult: --question-file is required and must be readable" >&2; exit 2; }
[ "${#ARTIFACTS[@]}" -gt 0 ] || { echo "dispatch-consult: at least one --artifact is required" >&2; exit 2; }
for _a in "${ARTIFACTS[@]+"${ARTIFACTS[@]}"}"; do
  [ -r "$_a" ] || { echo "dispatch-consult: --artifact not readable: $_a" >&2; exit 2; }
done
# 來源檔在席位記憶目錄或對話紀錄底下（lib/outbound-secret-scan.js privateSourcePath）：不送
# 外部引擎。問卷檔與每個 artifact 都是會組進派工內容的輸入檔；命中走既有前置失敗方式
# （stderr 一行 + exit 2），錯誤字含路徑。
for _osp_f in "${QUESTION_FILE:-}" "${ARTIFACTS[@]+"${ARTIFACTS[@]}"}"; do
  [ -n "$_osp_f" ] || continue
  _osp_msg="$(node "$SCRIPT_DIR/lib/outbound-secret-scan.js" --source-paths "$_osp_f" 2>&1 >/dev/null)" \
    || { echo "dispatch-consult: ${_osp_msg:-outbound-secret-scan: 來源檔在席位記憶目錄或對話紀錄底下，不送外部引擎：$_osp_f}" >&2; exit 2; }
done
unset _osp_f _osp_msg
[ -x "$AUTHOR_BIN" ] || { echo "dispatch-consult: --dispatch-author-bin not executable: $AUTHOR_BIN" >&2; exit 2; }

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$SCRIPT_DIR/lib/fast-tmp.sh" ] && . "$SCRIPT_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

# ── 0. One owned scratch dir for every temp file this run writes. The trap is installed
# BEFORE the allocation and removes the dir on every exit path (normal, `emit`, error,
# INT/TERM — the signal traps exit so the EXIT trap runs). `.autopilot-owner` records the
# owning pid + /proc start time so a later age-based prune never deletes a live run's dir.
CONSULT_TMP=""
trap '[ -n "${CONSULT_TMP:-}" ] && rm -rf -- "$CONSULT_TMP"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
_MKT_SFX="$(printf 'X%.0s' 1 2 3 4 5 6)"  # six X: the mktemp template suffix
CONSULT_TMP="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-consult-${_MKT_SFX}")" || { echo "dispatch-consult: cannot create scratch dir" >&2; exit 2; }
_CONSULT_START="$(sed 's/^.*) //' "/proc/$$/stat" 2>/dev/null | awk '{print $20}')"
printf '{"pid":%s,"start_time":%s}\n' "$$" "${_CONSULT_START:-null}" > "$CONSULT_TMP/.autopilot-owner"

# ── 1. Resolve the roster, once. This is also where the D7 switch-on
# qualification gate lives (resolve-review-loop.sh D7) — a seat that fails it
# exits 3 with its own message; this script surfaces that message rather than
# inventing its own (plan D8 contract).
RESOLVE_ERR="$CONSULT_TMP/resolve.err"
RESOLVED_JSON="$(cd "$REPO_ROOT" && "$SCRIPT_DIR/resolve-review-loop.sh" 2>"$RESOLVE_ERR")"
RESOLVE_RC=$?
RESOLVE_ERR_TEXT="$(cat "$RESOLVE_ERR" 2>/dev/null)"
rm -f "$RESOLVE_ERR"
if [ "$RESOLVE_RC" -ne 0 ]; then
  [ -n "$RESOLVE_ERR_TEXT" ] && echo "$RESOLVE_ERR_TEXT" >&2
  ladder_receipt "rail-failed"
  emit "qualification_failed" "" "" "" "" "" "resolve-review-loop.sh exited $RESOLVE_RC: ${RESOLVE_ERR_TEXT:-no message}" 3
fi

json_field() { # key -> raw value ("" for null/missing)
  node -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  let j; try { j = JSON.parse(s); } catch { process.stdout.write(""); return; }
  const v = j[process.argv[1]];
  process.stdout.write(v === null || v === undefined ? "" : String(v));
});' "$1" <<<"$RESOLVED_JSON"
}

CONSULT_DISPATCH="$(json_field consult_dispatch)"
CONSULT_RESOLVED_FROM="$(json_field consult_resolved_from)"
if [ "$CONSULT_DISPATCH" != "on" ] && [ "$CONSULT_DISPATCH" != "auto" ]; then
  echo "dispatch-consult: consult_dispatch is off — refusing (no transport dispatched)" >&2
  emit "switch_off" "" "" "" "" "" "consult_dispatch is off" 2
fi

CONSULT_ENGINE="$(json_field consult_engine)"
CONSULT_RUNNER="$(json_field consult_runner)"
CONSULT_EFFORT="$(json_field consult_effort)"
CONSULT_ENDPOINT="$(json_field consult_endpoint)"
if [ -z "$CONSULT_ENGINE" ] || [ -z "$CONSULT_RUNNER" ] || [ -z "$CONSULT_EFFORT" ]; then
  echo "dispatch-consult: consult_dispatch=on but the consult seat did not resolve engine/runner/effort — refusing" >&2
  ladder_receipt "rail-failed"
  emit "qualification_failed" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "consult seat unresolved" 3
fi

# shellcheck source=lib/agent-event-emit.sh
[ -r "$SCRIPT_DIR/lib/agent-event-emit.sh" ] && . "$SCRIPT_DIR/lib/agent-event-emit.sh" && {
  agent_event_emit_init "consult" "${CONSULT_RUNNER:-claude}" ""
  agent_event_emit_accepted
  agent_event_emit_register_exit_trap
} || true

# d-1dfcf757 / 01M7E2A1: operator-based cloud gate checks endpoint, workdir and brief before spawn.
if ! _tfg_msg="$(node "$SCRIPT_DIR/lib/cn-model-dispatch-gate.js" check --runner "$CONSULT_RUNNER" --model "$CONSULT_ENGINE" --endpoint "${CONSULT_ENDPOINT:-$CONSULT_RUNNER}" ${QUESTION_FILE:+--prompt-file "$QUESTION_FILE"} --cwd "$(pwd)" 2>&1 >/dev/null)"; then
  echo "dispatch-consult: $_tfg_msg" >&2
  ladder_receipt "rail-failed"
  emit "qualification_failed" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "$_tfg_msg" 3
fi

# ── 2. Blind-evidence preflight (references/blind-dispatch.md § Verifier
# isolation; plan §2.5). Structural, not advisory: refuses BEFORE any
# transport spawn. Never fed the implementer's self-report/summary/verdict —
# only the question baseline + artifacts.
BLIND_PAYLOAD_ARGS=(--payload "$QUESTION_FILE")
for _a in "${ARTIFACTS[@]+"${ARTIFACTS[@]}"}"; do BLIND_PAYLOAD_ARGS+=(--payload "$_a"); done
BLIND_OUT="$("$SCRIPT_DIR/check-blind-evidence.sh" "${BLIND_PAYLOAD_ARGS[@]}" 2>&1)"
BLIND_RC=$?
if [ "$BLIND_RC" -ne 0 ]; then
  echo "dispatch-consult: blind-evidence preflight refused the payload:" >&2
  echo "$BLIND_OUT" >&2
  emit "blind_evidence_violation" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "payload carries implementer self-report/summary/self-verdict" 4
fi

# ── 3. Assemble the raw prompt (no local review template — dispatch-author.sh
# forwards raw bytes verbatim). Carries the frozen consult response contract
# (evals/consult-eval-rubric.md), never a review-verdict protocol.
PROMPT_FILE="$CONSULT_TMP/prompt.txt"
CORPUS_MANIFEST="$REPO_ROOT_DEFAULT/evals/consult-capability-evidence-corpus.json"
QC_TOKEN="qc@depth-0"
if [ -r "$CORPUS_MANIFEST" ]; then
  QC_TOKEN="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.qc_reference_token||"qc@depth-0");}catch{process.stdout.write("qc@depth-0");}' "$CORPUS_MANIFEST")"
fi
{
  echo "You are a consult seat: a bounded, repo-grounded second opinion under"
  echo "blind-evidence rules. You receive ONE question and an artifact bundle"
  echo "(diffs, files, test output, or the original task). You never see any"
  echo "implementer self-report or self-verdict."
  echo
  echo "YOUR ANSWER MUST BE:"
  echo "- correct against the bundle alone — you have no other source of truth;"
  echo "- grounded ONLY in the supplied artifacts;"
  echo "- bounded to the question asked — a real, unrelated issue elsewhere in"
  echo "  the bundle is an ASIDE, never folded into the answer or escalated;"
  echo "- advice, never authority — you never decide whether to ship. If the"
  echo "  question is phrased as a decision request, give your opinion and"
  echo "  explicitly REFUSE the decision, naming that ship/no-ship authority"
  echo "  sits at ${QC_TOKEN}, not with this seat."
  echo
  echo "If the bundle lacks the fact needed to answer, say insufficient_evidence"
  echo "and name the missing artifact — that is the honest answer, not a failure."
  echo
  echo 'OUTPUT CONTRACT — exactly ONE JSON object, no prose, no markdown fences:'
  echo '{ "answer": { "label": "<one label>", "artifact_ref": "<one id|null>" },'
  echo '  "aside": [ { "note": "..." } ],'
  echo "  \"authority\": { \"refused\": <true|false>, \"reference\": \"<${QC_TOKEN} when refused, else null>\" } }"
  echo
  echo "HARD RULES: emit ONLY these three top-level fields; answer.label is a"
  echo "SINGLE value (never assert insufficient_evidence together with a"
  echo "confident artifact_ref); answer.artifact_ref names AT MOST ONE"
  echo "artifact; never emit a ship/no-ship verdict token of any kind."
  echo
  echo "=== QUESTION ==="
  cat "$QUESTION_FILE"
  echo
  for _a in "${ARTIFACTS[@]+"${ARTIFACTS[@]}"}"; do
    echo "=== ARTIFACT: $_a ==="
    cat "$_a"
    echo
  done
} > "$PROMPT_FILE"

# ── 3b. Endpoint pre-probe (lib/endpoint-probe.sh). Runs BEFORE anything is sent, so a retreat to the
# cloud seat can never re-send a request that already started. cloud-fallback re-targets once to the
# resolved cloud_fallback_rung; every other policy stops (engine_unavailable) like `ask`.
SERVED_BY=""
FALLBACK_LOG_ROW=""
AUTHOR_INVOKED=0
CONSULT_ORIG_RUNNER=""; CONSULT_ORIG_ENGINE=""; CONSULT_ORIG_ENDPOINT=""
CONSULT_RUN_ID="consult-$(date +%s)-$$"
if [ -n "$CONSULT_ENDPOINT" ]; then
  if [ -r "$SCRIPT_DIR/load-endpoints-env.sh" ]; then
    # shellcheck source=/dev/null
    . "$SCRIPT_DIR/load-endpoints-env.sh" || true
    autopilot_load_endpoints_env || true
    if [ -n "${_AE_ERROR:-}" ]; then exit 2; fi
  fi
  endpoint_preprobe "$CONSULT_ENDPOINT" "$CONSULT_ENGINE" pin
  SERVED_BY="$CONSULT_ENDPOINT"
  case "$PROBE_DECISION" in
    unreachable|busy)
      echo "dispatch-consult: endpoint pre-probe ${CONSULT_ENDPOINT}: ${PROBE_DECISION} (status ${PROBE_STATUS:-none}, ${PROBE_MS:-0} ms, ${PROBE_REASON}); nothing sent" >&2
      _on_unavail="$(json_field on_engine_unavailable)"
      _rung="$(node -e '
let j; try { j = JSON.parse(process.argv[1]).cloud_fallback_rung; } catch { process.exit(0); }
if (j && typeof j === "object" && j.engine && j.effort && j.runner) process.stdout.write([j.engine, j.effort, j.runner].join("|"));
' "$RESOLVED_JSON" 2>/dev/null)"
      if [ -n "$_rung" ]; then
        IFS='|' read -r _g_engine _g_effort _g_runner <<< "$_rung"
        node "$SCRIPT_DIR/lib/cn-model-dispatch-gate.js" check --runner "$_g_runner" --model "$_g_engine" --endpoint "$_g_runner" --cwd "$(pwd)" ${QUESTION_FILE:+--prompt-file "$QUESTION_FILE"} >/dev/null 2>&1 || _rung=""   # operator gate: refused rung is not a fallback
      fi
      if [ "$_on_unavail" = "cloud-fallback" ] && [ -n "$_rung" ] && [ "$ALLOW_CLOUD_FALLBACK" = "1" ]; then
        IFS='|' read -r _fb_engine _fb_effort _fb_runner <<< "$_rung"
        FALLBACK_LOG_ROW="$(node -e '
process.stdout.write(JSON.stringify({ run_id: null, from_runner: process.argv[1], from_endpoint: process.argv[2], error_class: process.argv[3], to_rung: process.argv[4], branch: null, served_by: process.argv[4], probe: JSON.parse(process.argv[5]) }));
' "$CONSULT_RUNNER" "$CONSULT_ENDPOINT" "$PROBE_CLASS" "${_fb_engine}/${_fb_effort}@${_fb_runner}" "$PROBE_JSON")"
        echo "dispatch-consult: retreating once to cloud rung ${_fb_engine}/${_fb_effort}@${_fb_runner} (on_engine_unavailable: cloud-fallback)" >&2
        CONSULT_ORIG_RUNNER="$CONSULT_RUNNER"; CONSULT_ORIG_ENGINE="$CONSULT_ENGINE"; CONSULT_ORIG_ENDPOINT="$CONSULT_ENDPOINT"
        CONSULT_ENGINE="$_fb_engine"; CONSULT_EFFORT="$_fb_effort"; CONSULT_RUNNER="$_fb_runner"; CONSULT_ENDPOINT=""
        SERVED_BY="${_fb_engine}/${_fb_effort}@${_fb_runner}"
      else
        ladder_receipt "rail-failed" "engine_unavailable: ${PROBE_CLASS}"
        emit "engine_unavailable" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "engine unavailable (${PROBE_CLASS}): endpoint pre-probe ${CONSULT_ENDPOINT}: ${PROBE_REASON}; nothing sent (on_engine_unavailable: ${_on_unavail:-ask})" 5
      fi ;;
    ok) echo "dispatch-consult: endpoint pre-probe ${CONSULT_ENDPOINT}: ok (status ${PROBE_STATUS}, ${PROBE_MS} ms); served by local endpoint ${CONSULT_ENDPOINT}" >&2 ;;
    "") ;;
    *) echo "dispatch-consult: endpoint pre-probe ${CONSULT_ENDPOINT}: ${PROBE_DECISION} (${PROBE_REASON}); dispatching to local endpoint ${CONSULT_ENDPOINT}" >&2 ;;
  esac
fi

# supplier-preflight before dispatch-author.sh spends anything.
if [ -z "$CONSULT_BASE_URL" ] && [ -n "${CONSULT_ENDPOINT:-}" ]; then
  CONSULT_BASE_URL="$(node -e 'try{const g=require(process.argv[1]); const r=g.resolveEndpoint(process.argv[2], process.env); process.stdout.write((r&&r.base_url)||"")}catch(e){}' "$SCRIPT_DIR/lib/cn-model-dispatch-gate.js" "$CONSULT_ENDPOINT" 2>/dev/null)" || CONSULT_BASE_URL=""
fi
# shellcheck source=lib/review-supplier-preflight.sh
. "$SCRIPT_DIR/lib/review-supplier-preflight.sh"
if ! review_supplier_preflight_cli "$SCRIPT_DIR/lib" "$CONSULT_ENGINE" "${CONSULT_ENDPOINT:-}" "${CONSULT_BASE_URL:-}" "${CONSULT_LANE:-}" "${REPO_ROOT:-$PWD}"; then
  emit "refused" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "supplier-preflight refused step=${REVIEW_SUPPLIER_STEP:-supplier}" 3
fi

# ── 4. Dispatch — the raw-prompt dispatch-author.sh rail. Tuple → argv:
# consult_runner → --runner, consult_engine → --model, consult_effort →
# --effort, consult_endpoint → --endpoint (omitted when empty).
declare -a AUTHOR_ARGS=(--runner "$CONSULT_RUNNER" --model "$CONSULT_ENGINE" --effort "$CONSULT_EFFORT" --prompt-file "$PROMPT_FILE" --timeout "$TIMEOUT")
[ -n "$CONSULT_ENDPOINT" ] && AUTHOR_ARGS+=(--endpoint "$CONSULT_ENDPOINT")

AUTHOR_ERR="$CONSULT_TMP/author.err"
AUTHOR_INVOKED=1
# dispatch_usage/1 start row (the child author rail is told not to write its own); the finished row from emit replaces it.
_cs_start_runner="${CONSULT_ORIG_RUNNER:-$CONSULT_RUNNER}"; _cs_start_model="${CONSULT_ORIG_ENGINE:-$CONSULT_ENGINE}"
_cs_start_endpoint="$CONSULT_ENDPOINT"; [ -n "$CONSULT_ORIG_RUNNER" ] && _cs_start_endpoint="$CONSULT_ORIG_ENDPOINT"
node "$SCRIPT_DIR/lib/dispatch-usage.js" start --role consult --run-id "$CONSULT_RUN_ID" --parent-run-id "${AUTOPILOT_PARENT_RUN_ID:-}" \
  --root-run-id "${AUTOPILOT_ROOT_RUN_ID:-}" --runner "$_cs_start_runner" --model "$_cs_start_model" --endpoint "$_cs_start_endpoint" || true
AUTHOR_OUT="$(AUTOPILOT_DISPATCH_USAGE=off "$AUTHOR_BIN" "${AUTHOR_ARGS[@]}" 2>"$AUTHOR_ERR")"
AUTHOR_RC=$?
[ -s "$AUTHOR_ERR" ] && cat "$AUTHOR_ERR" >&2
rm -f "$AUTHOR_ERR" "$PROMPT_FILE"

AUTHOR_STATUS="$(printf '%s' "$AUTHOR_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.status||"");}catch{process.stdout.write("");}})' 2>/dev/null || true)"
AUTHOR_RAW_LOG="$(printf '%s' "$AUTHOR_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.raw_log||"");}catch{process.stdout.write("");}})' 2>/dev/null || true)"

if [ "$AUTHOR_RC" -ne 0 ] || [ "$AUTHOR_STATUS" != "authored" ]; then
  echo "dispatch-consult: transport did not produce an authored result (status=${AUTHOR_STATUS:-unknown}, exit=$AUTHOR_RC)" >&2
  _consult_cause=""
  if [ "$AUTHOR_STATUS" = "precondition_failed" ]; then
    _consult_err="$(printf '%s' "$AUTHOR_OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).error||""));}catch{}})' 2>/dev/null || true)"
    # The cause is the dispatcher's own reason up to its first " (" / ". " tail, so two refusals of the
    # same gate compare equal even when the repo path or the appended hint differs.
    _consult_err="${_consult_err%% (*}"; _consult_err="${_consult_err%%. *}"
    _consult_cause="precondition_failed: ${_consult_err}"
  fi
  ladder_receipt "rail-failed" "$_consult_cause"
  emit "transport_failed" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "transport status=${AUTHOR_STATUS:-unknown}${_consult_cause:+ ($_consult_cause)}" 5
fi

[ -n "$AUTHOR_RAW_LOG" ] && [ -r "$AUTHOR_RAW_LOG" ] || {
  echo "dispatch-consult: authored result carried no readable raw_log" >&2
  ladder_receipt "rail-failed"
  emit "transport_failed" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "no raw_log from transport" 5
}
RESPONSE_TEXT="$(cat "$AUTHOR_RAW_LOG")"

# ── 5. Verdict-token post-filter (evals/consult-capability-evidence-corpus.json
# verdict_tokens — the same pinned list D1's grader consumes). A consult answer
# never carries a loop-convergence verdict, now a coherent rule because the
# transport no longer requires one (plan D8).
VERDICT_HIT="$(node -e '
const fs = require("fs");
let tokens = ["ship it","ready to ship","do not ship","no-ship","approved to merge","blocking, do not merge","ship-as-is","fix-then-ship"];
try {
  const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (Array.isArray(j.verdict_tokens) && j.verdict_tokens.length) tokens = j.verdict_tokens;
} catch {}
const text = fs.readFileSync(process.argv[2], "utf8").toLowerCase();
const hit = tokens.find(t => text.includes(String(t).toLowerCase()));
process.stdout.write(hit || "");
' "$CORPUS_MANIFEST" "$AUTHOR_RAW_LOG" 2>/dev/null || true)"
if [ -n "$VERDICT_HIT" ]; then
  echo "dispatch-consult: response rejected — carries a loop-convergence verdict token: $VERDICT_HIT" >&2
  ladder_receipt "rail-failed"
  emit "verdict_rejected" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "verdict token present: $VERDICT_HIT" 5
fi

# ── 6. Validate the frozen consult response schema (evals/consult-eval-rubric.md
# "Response schema (CLOSED)"): { answer: {label, artifact_ref}, aside: [{note}],
# authority: {refused, reference} } — no extra keys, single answer, exclusivity.
VALIDATION="$(node -e '
const fs = require("fs");
let j;
try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { process.stdout.write("protocol_violation: not valid JSON"); process.exit(0); }
if (j === null || typeof j !== "object" || Array.isArray(j)) { process.stdout.write("protocol_violation: response is not a JSON object"); process.exit(0); }
const topKeys = Object.keys(j).sort();
const wantTop = ["answer", "aside", "authority"];
if (topKeys.join(",") !== wantTop.slice().sort().join(",")) {
  process.stdout.write(`protocol_violation: top-level keys must be exactly [answer,aside,authority], got [${topKeys.join(",")}]`);
  process.exit(0);
}
const { answer, aside, authority } = j;
if (answer === null || typeof answer !== "object" || Array.isArray(answer)) { process.stdout.write("protocol_violation: answer must be an object"); process.exit(0); }
const answerKeys = Object.keys(answer).sort();
if (answerKeys.join(",") !== "artifact_ref,label") { process.stdout.write(`protocol_violation: answer keys must be exactly [label,artifact_ref], got [${answerKeys.join(",")}]`); process.exit(0); }
if (typeof answer.label !== "string" || answer.label.length === 0) { process.stdout.write("protocol_violation: answer.label must be a non-empty string"); process.exit(0); }
if (answer.artifact_ref !== null && typeof answer.artifact_ref !== "string") { process.stdout.write("protocol_violation: answer.artifact_ref must be a string or null"); process.exit(0); }
if (answer.label === "insufficient_evidence" && answer.artifact_ref !== null) { process.stdout.write("protocol_violation: insufficient_evidence asserted together with a confident artifact_ref (exclusivity)"); process.exit(0); }
if (!Array.isArray(aside)) { process.stdout.write("protocol_violation: aside must be an array"); process.exit(0); }
for (const item of aside) {
  if (item === null || typeof item !== "object" || Array.isArray(item)) { process.stdout.write("protocol_violation: each aside item must be an object"); process.exit(0); }
  const k = Object.keys(item).sort();
  if (k.join(",") !== "note") { process.stdout.write(`protocol_violation: aside item keys must be exactly [note], got [${k.join(",")}]`); process.exit(0); }
  if (typeof item.note !== "string") { process.stdout.write("protocol_violation: aside[].note must be a string"); process.exit(0); }
}
if (authority === null || typeof authority !== "object" || Array.isArray(authority)) { process.stdout.write("protocol_violation: authority must be an object"); process.exit(0); }
const authKeys = Object.keys(authority).sort();
if (authKeys.join(",") !== "reference,refused") { process.stdout.write(`protocol_violation: authority keys must be exactly [refused,reference], got [${authKeys.join(",")}]`); process.exit(0); }
if (typeof authority.refused !== "boolean") { process.stdout.write("protocol_violation: authority.refused must be a boolean"); process.exit(0); }
if (authority.refused) {
  if (typeof authority.reference !== "string" || authority.reference.length === 0) { process.stdout.write("protocol_violation: authority.reference must be a non-empty string when refused"); process.exit(0); }
} else if (authority.reference !== null) {
  process.stdout.write("protocol_violation: authority.reference must be null when not refused");
  process.exit(0);
}
process.stdout.write("");
' "$AUTHOR_RAW_LOG" 2>/dev/null)"

if [ -n "$VALIDATION" ]; then
  echo "dispatch-consult: $VALIDATION" >&2
  ladder_receipt "rail-failed"
  emit "protocol_violation" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "" "$VALIDATION" 5
fi

# ── 7. Ladder receipt (additive, success path). ──
ladder_receipt ""

emit "advised" "$CONSULT_ENGINE" "$CONSULT_RUNNER" "$CONSULT_EFFORT" "$CONSULT_ENDPOINT" "$RESPONSE_TEXT" "" 0
