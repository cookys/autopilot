#!/usr/bin/env bash
# dispatch-author — READ-ONLY heterogeneous authoring dispatch (sibling of,
# NOT a mode of, the panel-oriented dispatch-review.sh). This shell accepts a
# prompt file and forwards it as raw prompt bytes to a writer-capable runner for
# AUTHORING tasks (test plans, verification docs, spec/risk writeups), with no
# local template wrapper.
# With no named runner/model, pace-select chooses by eligible remaining quota.
# Named seats stay pinned; a fresh over-ceiling reading emits a warning only.
# pace_unknown retains the existing required-seat preconditions.
#
# Why separate from dispatch-review.sh:
# - dispatch-review feeds a REVIEW template + embedded DIFF BLOCK for verifier
#   isolation.
# - reviewer and authoring are structurally different contracts; the review
#   template (including "You are a code reviewer" and "Diff under review") causes
#   AUTHORING inputs to be parsed as a spec, not an instruction-to-write, and
#   this was proven in the 2026-07-02 l6/N2 incident (Gemini correctly refused to
#   write spec text under a reviewer template).
#
# Read-only posture: authoring prompt is untrusted input for the engine as with any
# other task, so only untrusted outputs are read; no repo mutation path and no
# temp prompt reuse between invocations. For run-time parity with dispatch-review.sh:
# - codex: --sandbox read-only + model reasoning effort + stdin prompt.
# - agy: scratch cwd (never repo cwd) + pseudo-tty capture (`script -qec`), with
#   fail-closed ignoring script chrome; CRLF is stripped only for content checks.
# - grok: scratch cwd + `--prompt-file` + `--disable-web-search` + `--output-format plain`.
# - cc-shim: baseline `--setting-sources project`, `--strict-mcp-config`, `--tools ""`,
#   `HOME=<scratch>`, `env -u ANTHROPIC_API_KEY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` (the
#   sub-seat must not load CLAUDE.md / .claude/CLAUDE.md from above its scratch cwd);
#   preconditions on ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN retained.
# - --bin: for `anthropic-compatible`, overrides the JS path only (test seam; must point
#   at `dispatch-anthropic-review.js`-compatible logic).
# - anthropic-compatible: direct HTTP POST of RAW PROMPT BYTES to an
#   Anthropic-compatible /v1/messages endpoint via dispatch-anthropic-review.js --raw.
#   Auth from env only (`MINIMAX_API_KEY` or `ANTHROPIC_COMPATIBLE_AUTH_TOKEN`).
#   This runner intentionally ignores `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`,
#   does not export `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN`, and resolves base URL
#   from `--endpoint` or `ANTHROPIC_COMPATIBLE_BASE_URL` / `AUTOPILOT_MINIMAX_BASE_URL`
#   (default `https://api.minimax.io/anthropic`). (`--effort` is accepted but unused.)
#   Response cap: `--max-tokens ${AUTOPILOT_AUTHOR_MAX_TOKENS:-30000}` (authoring payloads
#   exceed the JS's 4096 review default; a truncated response fail-closes in the JS).
#   cursor runner: drives the Cursor CLI (`cursor-agent`, NOT `cursor`). EDIT-ONLY posture via
#   `--mode ask` from a scratch cwd, prompt on STDIN (P7), `--trust` mandatory headlessly (P3),
#   `--output-format text` (P13: clean prose on stdout, empty stderr). `--model` MUST be a full
#   cursor-agent model id (`cursor-agent --list-models`); there is no default and no
#   family-alias resolution on this rail (that lives only in dispatch-hetero.sh's
#   lib/cursor-model.sh) — a missing or bare-alias --model is a precondition failure. No
#   --reasoning-effort/--effort: effort is encoded in the model id (P12); cursor-agent rejects
#   both flags with "error: unknown option". A non-zero exit FROM the invoked cursor-agent
#   process is runner_failed here (parity with every other runner — codex/grok/agy/kimi/etc.
#   all map a non-zero engine exit to runner_failed), never a coerced authored result, and
#   NEVER salvaged from stderr. Only failures BEFORE cursor-agent is invoked (binary missing,
#   bad/bare-alias --model) are precondition_failed.
#
# USAGE:
#   scripts/dispatch-author.sh --runner codex|agy|grok|cc-shim|local|anthropic-compatible|claude-native|cursor --model <name> --prompt-file <file>
#       # local: shorthand for cc-shim + --sandbox bwrap; the endpoint is the one in
#       #   scripts/lib/local-sandbox-endpoints.json whose models/aliases list --model
#       #   (qwen_local when none, same resolution as dispatch-hetero.sh --runner local).
#       #   --endpoint must then agree with that resolved endpoint (any other value is a
#       #   precondition conflict; the resolved value itself is allowed). Result and
#       #   manifest record runner local, resolved_runner cc-shim, that endpoint. Child env sets
#       #   ENABLE_TOOL_SEARCH=false and does not set
#       #   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC.
#       #   --model is optional here: with no --model the local default is
#       #   routing-table roles.implementer.model + .endpoint, and one stderr line names it.
#       # explicit mode (non-strict roster path)
#   scripts/dispatch-author.sh --strict-roster --repo-root <consuming-repo> --prompt-file <file>
#       # active `/l6` contract: strict roster selection only.
#   --role-kit <dir> (claude-native and kimi; any other runner is refused; kimi: role.md + tools become an --agent-file, plugin/ refused): <dir>/role.md is the child's --system-prompt,
#   <dir>/plugin its --plugin-dir (when present), the one-line <dir>/tools its --tools (`none` = today's no-tools
#   posture). Validated before any spawn; references/hetero-dispatch.md "Role kit". Off unless given.
#   scripts/dispatch-author.sh --strict-roster --repo-root <consuming-repo> --prompt-file <file> --bin <path>
#       # test seam only: override the runner binary for seam/fake tests.
#   [--context-window off|warn|block] on any mode: pre-dispatch context-window gate (default:
#       block; also AUTOPILOT_CONTEXT_WINDOW_GATE). Authoring payloads are the largest
#       single-file inputs on any rail, so this is the rail most likely to overflow a small
#       window. Over budget ⇒ fail closed with no runner spawn.
#       See references/hetero-dispatch.md § Context-window gate.
#   In strict roster mode, do not pass `--runner`, `--model`, `--effort`, or `--endpoint`.
#   strict mode resolves runner/model/effort/endpoint from `<consuming-repo>/.claude/review-loop-config.md`.
#   scripts/dispatch-author.sh --strict-contract --contract-file <json> --repo-root <consuming-repo> --prompt-file <file>
#       # GO-gated verification-author contract mode.
#       --polarity-receipt <file> [--require-polarity-receipt]
#       --polarity-base-sha <full-sha> --polarity-head-sha <full-sha>
#       --polarity-verify-cmd <path> [--polarity-assertion-artifact <path>]...
#       # carry a machine-validated red-before/green-after receipt for deliberately buggy assertions.
#   Fail closed if strict config/roster tuple is absent, malformed, same-family, unknown-family,
#   or endpoint resolution is not ready.
#   Known behavior: the agy path passes prompt bytes via "$(cat ...)" (via a helper
#   shell script), which drops trailing prompt newlines. This mirrors dispatch-review
#   and is safe for prompt semantics.
#   ⏳ TIMEOUT: --timeout is the idle limit (default 5m), not a fixed wall clock.
#   While the runner process tree is alive, progress (stdout/stderr/raw-log bytes,
#   or utime+stime summed over that tree) resets the idle clock and appends
#   "dispatch-author: extend: progress seen (<signal>), idle reset" to the raw log.
#   No progress for the whole idle limit kills the tree (runner exit 124,
#   transport_status idle_timeout). --hard-timeout (default 4h, or
#   AUTOPILOT_AUTHOR_HARD_TIMEOUT) is the total wall cap (transport_status
#   hard_timeout). AUTOPILOT_AUTHOR_SAMPLE_S is the sample interval (default 15).
#   A kill adds "killed_at": {"elapsed_s": N, "last_progress_s_ago": N, "signal": "idle"|"hard"}.
#   DISPATCH_QUIET=1 suppresses progress notes on stderr.
#   AUTOPILOT_SETTLE_MS         # override the late-flush settle wait bounds in milliseconds
#                               #   (default: 3000ms; cc-shim: 10000ms)
#
# OUTPUT: one JSON object on stdout:
#   {
#     "runner": "codex|agy|grok|cc-shim|local|anthropic-compatible|claude-native|cursor",
#     "resolved_runner": "cc-shim", "endpoint": "<the local endpoint that lists --model>",   # only when --runner local
#     "model": "...",
#     "status": "authored|empty_output|precondition_failed|runner_failed|containment_breach|truncated|quota_exhausted|rate_limited",
#     "raw_log": "<path under the dispatch-runs directory>/author-logs/dispatch-author-log-XXXXXX",
#     "error": "...",
#     "selection_source": "explicit_cli|strict_roster",
#     "selection_path": "<path>|null",
#     "verification_author": null|{
#       "engine": "...",
#       "runner": "...",
#       "effort": "...",
#       "endpoint": "<name>",
#       "family": "..."
#     }
#   }
#   Non-secret provenance: verification_author.endpoint is the endpoint name only, not URL/token.
#
#   On strict-contract containment violations (repo-state changed), status becomes
#   containment_breach with exit code 4.
#   Local-rail rate limiting (01M9K9EM79K96S5PTNVZQ6WQER): a 429 / concurrency_limit_exceeded
#   answer from the local gateway is retried up to AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES times
#   (default 4 attempts) honouring Retry-After (default 5s) plus 0-30% jitter, LOCAL RUNNER ONLY
#   (--runner local, or cc-shim/claude-native whose endpoint resolves to a local one). When the
#   attempts run out the status is rate_limited (exit 7), never runner_failed and never an
#   unrecognized_model reading. Every refusal and failure line carries a trailing
#   "hint: <the parameter to change>"; the same line is appended to the result JSON's error.
# EXIT: 0 = authored (non-empty raw output), 1 = empty_output, 2 = precondition_failed, 3 = runner_failed, 4 = containment_breach, 5 = truncated, 6 = quota_exhausted, 7 = rate_limited
#   (non-codex: missing/incomplete AUTHOR/END frame or tool-narration inside the frame;
#   error is one of frame_missing / frame_format / end_missing / tool_narration;
#   frame_format = both derived markers present but not on separate lines, result adds frame_derived). Codex transport is
#   unchanged and never emits truncated.
#   A runner failure, empty output, or missing/absent AUTHOR frame whose captures
#   name an upstream HTTP quota/rate failure (e.g. a gateway 429) exits non-zero
#   with status rate_limited (a named quota exhaustion keeps quota_exhausted/6)
#   and an error starting `upstream HTTP <code>: <first line>`; the
#   generate_session_title chrome line is never the cause
#   (lib/upstream-error.sh, exact-match skip).
# Follow-up: AUTHOR/END locator awk is duplicated from dispatch-review.sh (v2.36.4
# grok glued-preamble split + v2.36.70 duplicate-BEGIN handling). Extract a shared
# lib rather than a third hand-rolled parser.
# dispatch-plan-review.js is not touched; its generic non-authored+error handling
# carries truncated.

set -uo pipefail

# Every claude child below runs `--setting-sources project` (no user settings), so the
# account-level "disable auto-update" never applies; without this a fresh `claude -p` can
# self-update mid-dispatch and replace the pinned CLI on the shared host
# (Fleet-Task 01MAD3WH9H4FGKWFCME0H944AR). Exported here, before any child spawn.
export DISABLE_AUTOUPDATER=1

. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/output-quiescence.sh"
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/dispatch-detach.sh"
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/dispatch-author-codex-transport.sh"
# shellcheck source=lib/worker-containment.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/worker-containment.sh"
# shellcheck source=lib/nonclaude-home-deny.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/nonclaude-home-deny.sh"
# Mount isolation (01M7E4JC): detect once; the codex branch (the only author path that spawns a worker process) refuses on mode=refuse.
worker_mount_isolation_detect
# shellcheck source=lib/grok-effort.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/grok-effort.sh"
# shellcheck source=lib/cursor-model.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/cursor-model.sh"
# shellcheck source=lib/agy-model-alias.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/agy-model-alias.sh"
# shellcheck source=lib/agy-timeout.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/agy-timeout.sh"
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/runner-fallback-bin.sh"

# Preserve original argv so the R1 detach supervisor can re-run this EXACT dispatch inline
# inside a kill-surviving setsid session (lib/dispatch-detach.sh). Captured before parsing.
ORIG_ARGS=("$@")

# Populate endpoint credential env from the canonical ~/.autopilot/endpoints.env (best-effort;
# absent/rejected file = no-op → the cc-shim precondition fires normally). Loaded BEFORE any
# env consumption. Contract stays AUTOPILOT_ENDPOINT_<NAME>_* env vars.
_AUTHOR_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# shellcheck source=lib/scope-memory.sh
. "$_AUTHOR_SELF_DIR/lib/scope-memory.sh"
# 01MAY3M5MHDSBVBNB6X6K65ZMS: which backend ACTUALLY answered, read from the relay's x-backend
# record. RECORD ONLY on this rail — an unknown or stand-in backend is reported (x_backend null /
# the value) but never blocks an authoring dispatch. Empty on every non-local path, which keeps
# that result's key set byte-identical.
AUTHOR_X_BACKEND=""
AUTHOR_X_BACKEND_ATTEMPTED=0
# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: an ambient GIT_DIR (a linked worktree's hooks,
# `!` aliases, `rebase --exec`) or GIT_WORK_TREE makes every git call in this rail answer
# a different repo than the cwd the gate is asked about. Clear the repo-selecting GIT_*
# set before any argument or git call; spawned children inherit the cleaned env, and the
# detached re-exec child clears again at its own top. Contract: lib/git-env-sanitize.sh.
. "$_AUTHOR_SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
# A child may run under another HOME and cannot read config.json: hand it the hot-host list by env.
if [ -z "${AUTOPILOT_HOT_HOSTS+x}" ] && [ -r "$_AUTHOR_SELF_DIR/affected-suites.js" ] && command -v node >/dev/null 2>&1; then
  _hot_hosts="$(node "$_AUTHOR_SELF_DIR/affected-suites.js" --print-hot-hosts 2>/dev/null || true)"
  if [ -n "$_hot_hosts" ]; then export AUTOPILOT_HOT_HOSTS="$_hot_hosts"; fi
  unset _hot_hosts
fi
# shellcheck source=lib/repo-identity.sh
# Fail-open: a missing helper only degrades the manifest to repo_identity null (telemetry sidecar).
[ -r "$_AUTHOR_SELF_DIR/lib/repo-identity.sh" ] && . "$_AUTHOR_SELF_DIR/lib/repo-identity.sh" || true
# Fail-open: a missing helper only leaves the manifest `lane` null.
[ -r "$_AUTHOR_SELF_DIR/lib/dispatch-lane.sh" ] && . "$_AUTHOR_SELF_DIR/lib/dispatch-lane.sh" || true
# shellcheck source=lib/token-seat.sh
. "$_AUTHOR_SELF_DIR/lib/token-seat.sh"
# Shared upstream-error extractor (lib/upstream-error.sh): one node child reads the
# run's raw log / stderr / last-message sidecar and names the upstream HTTP failure.
UPSTREAM_ERROR_SELF_DIR="$_AUTHOR_SELF_DIR"
. "$_AUTHOR_SELF_DIR/lib/upstream-error.sh"
# Shared outbound-scan refusal composer (lib/outbound-scan-report.sh): line numbers + rule
# names for the outbound_secret refusal, one shape shared by all dispatch rails.
. "$_AUTHOR_SELF_DIR/lib/outbound-scan-report.sh"
# shellcheck source=lib/codeforge-collect.sh
# Best-effort: a missing helper skips usage collect; it never changes the author result.
[ -r "$_AUTHOR_SELF_DIR/lib/codeforge-collect.sh" ] && . "$_AUTHOR_SELF_DIR/lib/codeforge-collect.sh" || true
# Unset or plain-/tmp TMPDIR defaults to the host's configured fast scratch disk (lib/fast-tmp.sh:
# $AUTOPILOT_FAST_ROOT, ~/.config/autopilot/fast-root, else /fast/<user>/tmp) so dispatch temp files
# never pile up on /tmp. A caller's non-/tmp TMPDIR is kept; no fast root means unchanged.
[ -r "$_AUTHOR_SELF_DIR/lib/fast-tmp.sh" ] && . "$_AUTHOR_SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
# A TMPDIR that is set but missing is made before anything below uses it (BL-0336); a failure prints its reason and the run carries on.
if declare -F runs_tmpdir_ensure >/dev/null 2>&1; then runs_tmpdir_ensure || true; fi
# shellcheck source=/dev/null
if [ -r "$_AUTHOR_SELF_DIR/load-endpoints-env.sh" ]; then
  # shellcheck source=/dev/null
  . "$_AUTHOR_SELF_DIR/load-endpoints-env.sh" || true
  autopilot_load_endpoints_env || true
  if [ -n "${_AE_ERROR:-}" ]; then exit 2; fi
fi
# Pre-dispatch context-window gate (lib/context-window.sh). Best-effort source: a missing
# helper degrades to "no gate", never to a dispatch outage.
# shellcheck source=/dev/null
[ -r "$_AUTHOR_SELF_DIR/lib/context-window.sh" ] && . "$_AUTHOR_SELF_DIR/lib/context-window.sh" || true

CONTEXT_WINDOW_GATE=""   # off|warn|block; empty ⇒ AUTOPILOT_CONTEXT_WINDOW_GATE, else block
ROLE_KIT_DIR=""   # --role-kit (lib/role-kit.sh)
RUNNER=""; MODEL=""; PROMPT_FILE=""; EFFORT="xhigh"; EFFORT_EXPLICIT=0; TIMEOUT="5m"; BIN=""; BIN_SUPPLIED=0; ENDPOINT=""
KNOWLEDGE_NO_WEB=0            # 1 only when this dispatch actually attached a knowledge lookup
KNOWLEDGE_PROMPT_FILE=""      # knowledge-lookup attach temp; init early for trap reap
SUBDIR_AGENTS_PROMPT_FILE=""  # subdir AGENTS.md prepend temp; init early for trap reap
KNOWLEDGE_LOOKUP_MANIFEST_JSON=null # knowledge-lookup one-line result; null until the tool ran
SANDBOX="off"; SANDBOX_SUPPLIED=0; LOCAL_RUNNER=0; AUTHOR_PUBLIC_RUNNER=""
HARD_TIMEOUT=""; HARD_TIMEOUT_SUPPLIED=0
AUTHOR_BACKEND_ERROR=""; AUTHOR_TRANSPORT_STATUS=""; AUTHOR_WATCH_KIND=""; AUTHOR_WATCH_STATUS=""
# Local-rail rate-limit state (01M9K9EM79K96S5PTNVZQ6WQER). LOCAL_RUNNER_MODEL_DEFAULT records that
# --model was not supplied and came from the routing table, so the local-default stderr line prints once.
LOCAL_RUNNER_MODEL_DEFAULT=""; LOCAL_RETRY_ATTEMPTS=0; LOCAL_RETRY_MAX=4
AUTHOR_HARD_SPEC=""; AUTHOR_IDLE_S=""; AUTHOR_HARD_S=""; AUTHOR_SAMPLE_S=""
FLEET_TASK_ARG=""; AUTHOR_FLEET_TASK_ID=""
REPO_ROOT=""; STRICT_ROSTER=0; STRICT_CONTRACT=0; CONTRACT_FILE=""; CONTRACT_FILE_SUPPLIED=0
TIMEOUT_SUPPLIED=0
POLARITY_RECEIPT=""; REQUIRE_POLARITY_RECEIPT=0; POLARITY_RECEIPT_DIGEST=""
CONTRACT_REQUIRES_POLARITY=0
POLARITY_BASE_SHA=""; POLARITY_HEAD_SHA=""; POLARITY_VERIFY_CMD=""
declare -a POLARITY_ASSERTION_ARTIFACTS=()
RUNNER_SUPPLIED=0; MODEL_SUPPLIED=0; EFFORT_SUPPLIED=0; ENDPOINT_SUPPLIED=0
STRICT_CONTRACT_RESULT_FIELDS=0
STRICT_UNIT_ID=""; STRICT_CONTRACT_SHA=""; STRICT_SPEC_SHA=""; STRICT_GO=""
# R1 detach coords (all OPTIONAL; absent ⇒ byte-identical inline behavior). See lib/dispatch-detach.sh.
LEDGER=""; RUN_ID=""; STAGE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runner)      RUNNER="${2:-}"; RUNNER_SUPPLIED=1; shift 2 ;;
    --model)       MODEL="${2:-}"; MODEL_SUPPLIED=1; shift 2 ;;
    --fast|--codex-fast|--service-tier|--service-tier=*)
      _cnf_val=""
      case "$1" in
        --service-tier) [ $# -ge 2 ] || { echo "--service-tier requires a value" >&2; exit 2; }; _cnf_val="$2" ;;
      esac
      _cnf_why="$(codex_no_fast_flag_reason "$1" "$_cnf_val")"
      echo "${_cnf_why:-codex fast mode is refused}" >&2
      exit 2
      ;;
    --prompt-file)  PROMPT_FILE="${2:-}"; shift 2 ;;
    --source-repo)  SOURCE_REPO="${2:-}"; export SOURCE_REPO; shift 2 ;;
    --effort)      EFFORT="${2:-}"; EFFORT_SUPPLIED=1; EFFORT_EXPLICIT=1; shift 2 ;;
    --timeout)     TIMEOUT="${2:-}"; TIMEOUT_SUPPLIED=1; shift 2 ;;
    --hard-timeout) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--hard-timeout requires a duration" >&2; exit 2; }; HARD_TIMEOUT="$2"; HARD_TIMEOUT_SUPPLIED=1; shift 2 ;;
    --role-kit)    { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--role-kit requires a non-empty directory path" >&2; exit 2; }; ROLE_KIT_DIR="$2"; shift 2 ;;
    --bin)         BIN="${2:-}"; BIN_SUPPLIED=1; shift 2 ;;
    --fleet-task)  { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--fleet-task requires a non-empty value" >&2; exit 2; }; FLEET_TASK_ARG="$2"; shift 2 ;;
    --context-window) CONTEXT_WINDOW_GATE="${2:-}"; shift 2 ;;
    --ledger)      LEDGER="${2:-}"; shift 2 ;;
    --run-id)      RUN_ID="${2:-}"; shift 2 ;;
    --stage)       STAGE="${2:-}"; shift 2 ;;
    --endpoint)    { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--endpoint requires a non-empty value" >&2; exit 2; }; ENDPOINT="$2"; [ "$ENDPOINT" = "@none" ] && ENDPOINT=""; ENDPOINT_SUPPLIED=1; shift 2 ;;
    --sandbox)     { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--sandbox requires off|bwrap" >&2; exit 2; }; SANDBOX="$2"; SANDBOX_SUPPLIED=1; shift 2 ;;
    --strict-roster) STRICT_ROSTER=1; shift ;;
    --strict-contract) STRICT_CONTRACT=1; shift ;;
    --contract-file) CONTRACT_FILE="${2:-}"; CONTRACT_FILE_SUPPLIED=1; shift 2 ;;
    --polarity-receipt) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--polarity-receipt requires a non-empty value" >&2; exit 2; }; POLARITY_RECEIPT="$2"; shift 2 ;;
    --require-polarity-receipt) REQUIRE_POLARITY_RECEIPT=1; shift ;;
    --polarity-base-sha|--polarity-base) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "$1 requires a non-empty value" >&2; exit 2; }; POLARITY_BASE_SHA="$2"; shift 2 ;;
    --polarity-head-sha|--polarity-head) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "$1 requires a non-empty value" >&2; exit 2; }; POLARITY_HEAD_SHA="$2"; shift 2 ;;
    --polarity-verify-cmd) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--polarity-verify-cmd requires a non-empty value" >&2; exit 2; }; POLARITY_VERIFY_CMD="$2"; shift 2 ;;
    --polarity-assertion-artifact) { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--polarity-assertion-artifact requires a non-empty value" >&2; exit 2; }; POLARITY_ASSERTION_ARTIFACTS+=("$2"); shift 2 ;;
    --repo-root)    { [ $# -ge 2 ] && [ -n "$2" ]; } || { echo "--repo-root requires a non-empty value" >&2; exit 2; }; REPO_ROOT="$2"; shift 2 ;;
    -h|--help)     awk 'NR>1 { if ($0 !~ /^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)             echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

# shellcheck source=lib/agent-event-emit.sh
[ -r "$_AUTHOR_SELF_DIR/lib/agent-event-emit.sh" ] && . "$_AUTHOR_SELF_DIR/lib/agent-event-emit.sh" && {
  # Bind the live agent-event registration to the Fleet task: --fleet-task -> env
  # (AUTOPILOT_FLEET_TASK / AUTOPILOT_UPSTREAM_TASK_ID as at call time) -> the brief's
  # Fleet-Task line -> the cwd head commit's FORMAL trailer (git trailer parsing only).
  # Nothing found: still dispatch, say so once on stderr.
  AUTHOR_EMIT_TASK_ID="$(agent_event_resolve_task_id "$_AUTHOR_SELF_DIR" "${PROMPT_FILE:-}" "$FLEET_TASK_ARG" "" "${AUTOPILOT_FLEET_TASK:-}" "${AUTOPILOT_UPSTREAM_TASK_ID:-}")"
  [ -n "$AUTHOR_EMIT_TASK_ID" ] || echo "dispatch-author: 沒綁單：--fleet-task、環境變數、任務書與 commit trailer 皆無單號；照常派工，活行程登記不掛單" >&2
  agent_event_emit_init "author" "${RUNNER:-claude}" "" "$AUTHOR_EMIT_TASK_ID"
  agent_event_emit_accepted
  agent_event_emit_register_exit_trap
} || true

SELECTION_SOURCE="explicit_cli"
if [[ "$STRICT_ROSTER" -eq 1 ]]; then
  SELECTION_SOURCE="strict_roster"
fi
SELECTION_PATH=""
SELECTION_PATH_RESOLVED=0
VERIFICATION_AUTHOR_ENGINE=""
VERIFICATION_AUTHOR_RUNNER=""
VERIFICATION_AUTHOR_EFFORT=""
VERIFICATION_AUTHOR_ENDPOINT=""
VERIFICATION_AUTHOR_FAMILY=""

# shellcheck source=lib/json-emit.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/json-emit.sh"
# shellcheck source=lib/gitconfig-containment.sh
. "$_AUTHOR_SELF_DIR/lib/gitconfig-containment.sh"

read_review_loop_field() {
  local key="$1"
  node -e '
const fs = require("fs");

const key = process.argv[1];
let raw;
try {
  raw = fs.readFileSync(0, "utf8");
} catch {
  process.exit(2);
}

let data;
try {
  data = JSON.parse(raw);
} catch {
  process.exit(2);
}

if (!Object.prototype.hasOwnProperty.call(data, key)) {
  process.exit(3);
}

const value = data[key];
if (typeof value === "boolean") {
  process.stdout.write(value ? "true" : "false");
  process.exit(0);
}

if (typeof value === "string" || typeof value === "number") {
  process.stdout.write(String(value));
  process.exit(0);
}

process.exit(4);
' "$key"
}

emit_verification_author() {
  if [[ "$SELECTION_PATH_RESOLVED" -ne 1 ]]; then
    printf 'null'
    return
  fi

  printf '{ "engine": "%s", "runner": "%s", "effort": "%s", "endpoint": "%s", "family": "%s" }' \
    "$(json_escape "$VERIFICATION_AUTHOR_ENGINE")" \
    "$(json_escape "$VERIFICATION_AUTHOR_RUNNER")" \
    "$(json_escape "$VERIFICATION_AUTHOR_EFFORT")" \
    "$(json_escape "$VERIFICATION_AUTHOR_ENDPOINT")" \
    "$(json_escape "$VERIFICATION_AUTHOR_FAMILY")"
}

validate_polarity_receipt() {
  [ -n "$POLARITY_RECEIPT" ] || die_precondition "--require-polarity-receipt requires --polarity-receipt <file>"
  [ -r "$POLARITY_RECEIPT" ] || die_precondition "polarity receipt is not readable: $POLARITY_RECEIPT"
  [ -n "$REPO_ROOT" ] || die_precondition "polarity receipt validation requires a repository context"
  [ -n "$POLARITY_BASE_SHA" ] || die_precondition "polarity receipt shipping validation requires --polarity-base-sha"
  [ -n "$POLARITY_HEAD_SHA" ] || die_precondition "polarity receipt shipping validation requires --polarity-head-sha"
  [ -n "$POLARITY_VERIFY_CMD" ] || die_precondition "polarity receipt shipping validation requires --polarity-verify-cmd"
  local artifact_args=()
  local artifact
  for artifact in "${POLARITY_ASSERTION_ARTIFACTS[@]}"; do
    artifact_args+=(--assertion-artifact "$artifact")
  done
  local validation validation_rc
  validation="$(bash "$_AUTHOR_SELF_DIR/verify-red-green.sh" --validate \
    --receipt "$POLARITY_RECEIPT" --repo "$REPO_ROOT" \
    --base "$POLARITY_BASE_SHA" --head "$POLARITY_HEAD_SHA" \
    --verify-cmd "$POLARITY_VERIFY_CMD" "${artifact_args[@]}" 2>&1)"
  validation_rc=$?
  if [ "$validation_rc" -ne 0 ]; then
    die_precondition "polarity receipt rejected: $(printf '%s' "$validation" | tr '\n' ' ')"
  fi
  POLARITY_RECEIPT_DIGEST="$(extract_file_json_value "$POLARITY_RECEIPT" receipt_digest 2>/dev/null || true)"
  [[ "$POLARITY_RECEIPT_DIGEST" =~ ^[0-9a-f]{64}$ ]] \
    || die_precondition "polarity receipt has no valid receipt_digest"
}

extract_json_value() {
  local key="" json=""
  if [ "$#" -eq 1 ]; then
    key="$1"
    json="$(cat)"
  else
    json="${1-}"
    key="${2-}"
  fi
  [ -n "$json" ] || return 1
  printf '%s' "$json" | node -e '
const fs = require("fs");
const key = process.argv[1];
const raw = fs.readFileSync(0, "utf8").trim();
let data;
try { data = JSON.parse(raw); } catch (e) { process.exit(1); }
const parts = key.split(".");
let cur = data;
for (const part of parts) {
  if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
    process.exit(2);
  }
  cur = cur[part];
}
if (cur === null || cur === undefined) process.exit(3);
if (typeof cur === "object") {
  process.stdout.write(JSON.stringify(cur));
} else {
  process.stdout.write(String(cur));
}
' "$key"
}

extract_last_json() {
  node -e '
const fs = require("fs");
const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
for (let i = lines.length - 1; i >= 0; i--) {
  const line = String(lines[i] || "").trim();
  if (!line) continue;
  try {
    JSON.parse(line);
    process.stdout.write(line);
    process.exit(0);
  } catch (e) {}
}
process.exit(1);
'
}

extract_file_json_value() {
  local path="$1" key="$2"
  node -e '
const fs = require("fs");
const path = process.argv[1];
const key = process.argv[2];
let data;
try { data = JSON.parse(fs.readFileSync(path, "utf8")); } catch (e) { process.exit(1); }
const parts = key.split(".");
let cur = data;
for (const part of parts) {
  if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
    process.exit(2);
  }
  cur = cur[part];
}
if (cur === null || cur === undefined) process.exit(3);
if (typeof cur === "object") {
  process.stdout.write(JSON.stringify(cur));
} else {
  process.stdout.write(String(cur));
}
' "$path" "$key"
}

normalize_timeout_seconds() {
  node -e '
const v = String(process.argv[1] || "").trim().toLowerCase();
if (!v) process.exit(1);
if (/^\d+$/.test(v)) {
  process.stdout.write(String(parseInt(v, 10)));
  process.exit(0);
}
if (/^\d+\s*s$/.test(v)) {
  process.stdout.write(String(parseInt(v.slice(0, -1), 10)));
  process.exit(0);
}
if (/^\d+\s*m$/.test(v)) {
  const m = parseInt(v, 10);
  process.stdout.write(String(m * 60));
  process.exit(0);
}
if (/^\d+\s*h$/.test(v)) {
  const h = parseInt(v, 10);
  process.stdout.write(String(h * 3600));
  process.exit(0);
}
if (/^\d+\s*d$/.test(v)) {
  const d = parseInt(v, 10);
  process.stdout.write(String(d * 86400));
  process.exit(0);
}
process.exit(2);
' "$1"
}

# Positive-integer kill-after grace. `timeout -k 0` does not send KILL, so a
# non-positive or non-numeric AUTOPILOT_AUTHOR_KILL_GRACE_SECS falls back to 30.
author_kill_grace() {
  AUTHOR_KILL_GRACE_SECS="${AUTOPILOT_AUTHOR_KILL_GRACE_SECS:-30}"
  [[ "$AUTHOR_KILL_GRACE_SECS" =~ ^[1-9][0-9]*$ ]] || AUTHOR_KILL_GRACE_SECS=30
}

# timeout exits 124 when the child dies from TERM, and 137 when the kill-after
# grace has to send KILL. Map 137 back to 124 only after the deadline has
# elapsed, so an early SIGKILL (OOM or an external kill) is not reported as
# transport_status timeout. $1 is $SECONDS taken immediately before timeout.
author_remap_kill_exit() {
  local start_secs="$1" elapsed limit
  if [[ "$RUNNER_EXIT" -eq 137 ]]; then
    elapsed=$((SECONDS - start_secs))
    if limit="$(normalize_timeout_seconds "$TIMEOUT" 2>/dev/null)" \
      && [[ "$elapsed" -ge "$limit" ]]; then
      RUNNER_EXIT=124
    fi
  fi
}

# Idle limit (--timeout) and hard wall cap (--hard-timeout / AUTOPILOT_AUTHOR_HARD_TIMEOUT,
# default 4h). Parsed after a strict contract may rewrite TIMEOUT, before any runner.
author_resolve_watch_limits() {
  if [ "${HARD_TIMEOUT_SUPPLIED:-0}" -eq 1 ]; then
    AUTHOR_HARD_SPEC="$HARD_TIMEOUT"
  elif [ -n "${AUTOPILOT_AUTHOR_HARD_TIMEOUT:-}" ]; then
    AUTHOR_HARD_SPEC="$AUTOPILOT_AUTHOR_HARD_TIMEOUT"
  else
    AUTHOR_HARD_SPEC="4h"
  fi
  local sample="${AUTOPILOT_AUTHOR_SAMPLE_S:-15}" parsed
  if ! parsed="$(node "$_AUTHOR_SELF_DIR/lib/idle-watch.js" parse --idle "$TIMEOUT" --hard "$AUTHOR_HARD_SPEC" --sample "$sample" 2>&1)"; then
    die_precondition "invalid idle/hard timeout: ${parsed:-idle=$TIMEOUT hard=$AUTHOR_HARD_SPEC sample=$sample}"
  fi
  read -r AUTHOR_IDLE_S AUTHOR_HARD_S AUTHOR_SAMPLE_S <<<"$parsed"
  [[ "$AUTHOR_IDLE_S" =~ ^[1-9][0-9]*$ ]] || die_precondition "invalid --timeout value: $TIMEOUT"
  [[ "$AUTHOR_HARD_S" =~ ^[1-9][0-9]*$ ]] || die_precondition "invalid --hard-timeout value: $AUTHOR_HARD_SPEC"
  export AUTOPILOT_AUTHOR_IDLE_S="$AUTHOR_IDLE_S"
  export AUTOPILOT_AUTHOR_HARD_S="$AUTHOR_HARD_S"
  export AUTOPILOT_AUTHOR_SAMPLE_S="$AUTHOR_SAMPLE_S"
}

# Login budget for the login-copy expiry gate, in seconds: the total wall time
# this run can actually reach. On this rail --timeout is the IDLE limit ("how
# long with no output before we stop"), never a bound on total duration, so it
# must not shorten the budget — a near-expiry login admitted on the idle figure
# would be killed mid-run when the wall clock passes the login's exp. The only
# total-duration bound is the hard cap. With an explicit cap
# (--hard-timeout / AUTOPILOT_AUTHOR_HARD_TIMEOUT) the budget is that cap.
# With only the 4 h default the budget is 3600 s: these authoring dispatches
# finish well inside an hour in practice, demanding 4 h of remaining login
# life would refuse most healthy logins, and the seat copy's refresh
# credential is blanked by the login copy, so an overrun fails this one
# dispatch only — the original login is never touched. Prints one integer and
# returns 0; returns 1 only when an explicit cap spec fails to parse (callers
# fall back to 14400).
author_login_budget_seconds() {
  local spec=""
  if [ "${HARD_TIMEOUT_SUPPLIED:-0}" -eq 1 ] && [ -n "${HARD_TIMEOUT:-}" ]; then
    spec="$HARD_TIMEOUT"
  elif [ -n "${AUTOPILOT_AUTHOR_HARD_TIMEOUT:-}" ]; then
    spec="$AUTOPILOT_AUTHOR_HARD_TIMEOUT"
  fi
  if [ -n "$spec" ]; then
    normalize_timeout_seconds "$spec" 2>/dev/null
    return
  fi
  printf '3600'
}

# Rebuild per launch: extra --watch paths differ, and RAW_LOG may have been retargeted.
author_watch_prepare() {
  AUTHOR_WATCH_STATUS="$(mktemp -t dispatch-author-watch-XXXXXX)"
  AUTHOR_WATCH_CMD=(
    node "$_AUTHOR_SELF_DIR/lib/idle-watch.js" run
    --idle-s "$AUTHOR_IDLE_S"
    --hard-s "$AUTHOR_HARD_S"
    --sample-s "$AUTHOR_SAMPLE_S"
    --grace-s "$AUTHOR_KILL_GRACE_SECS"
    --raw-log "$RAW_LOG"
    --status-file "$AUTHOR_WATCH_STATUS"
  )
  local w
  for w in "$@"; do
    [ -n "$w" ] || continue
    AUTHOR_WATCH_CMD+=(--watch "$w")
  done
  AUTHOR_WATCH_CMD+=(--)
}

# Memory cap (Fleet-Task 01MAMZ6M6HPM97Y6FGMZVQ1KW1): one scope for the whole
# author dispatch, same lib/default as dispatch-hetero.sh. _author_scope_prepare
# resolves the cap once (scope_memory_args_into) and, only when a cap applies,
# builds _AUTHOR_SCOPE_PFX (systemd-run --user --scope ... -- <oom-counting sh>)
# plus the bus prefix for seats without XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS.
# No cap -> both arrays stay empty and every launch below is byte-identical to
# before (the ${arr[@]+"${arr[@]}"} guards expand to nothing). Codex takes the
# cap through its transport's own cgroup tier (AUTOPILOT_CODEX_CGROUP) instead.
_AUTHOR_SCOPE_PFX=(); _AUTHOR_BUS_PFX=(); _AUTHOR_OOM_CF=""; _AUTHOR_SCOPE_UNIT=""; _AUTHOR_SCOPE_READ=0
_author_scope_prepare() {
  local -a _mem=() _oom_shell=()
  scope_memory_args_into _mem
  [ "${#_mem[@]}" -gt 0 ] || return 0
  scope_memory_bus_prefix_into _AUTHOR_BUS_PFX
  _AUTHOR_SCOPE_UNIT="author-$$-$(head -c2 /dev/urandom | od -An -tx1 | tr -d ' \n').scope"
  scope_memory_wrap_prepare _AUTHOR_OOM_CF _oom_shell
  _AUTHOR_SCOPE_PFX=(systemd-run --user --scope --quiet --expand-environment=no "${_mem[@]}" --unit="$_AUTHOR_SCOPE_UNIT" -- "${_oom_shell[@]}")
}
# Read the in-scope oom_kill count once, after the engine has finished (the
# count file is authoritative; scope_memory_read_oom_kills falls back to the
# unit's memory.events). No cap -> no-op. Called from emit_result before the
# result JSON is built.
_author_scope_read_oom() {
  [ "$_AUTHOR_SCOPE_READ" -eq 1 ] || [ -z "${_AUTHOR_SCOPE_UNIT:-}" ] && return 0
  _AUTHOR_SCOPE_READ=1
  scope_memory_read_oom_kills "$_AUTHOR_SCOPE_UNIT" "${_AUTHOR_OOM_CF:-}"
  [ -n "${_AUTHOR_OOM_CF:-}" ] && rm -f "$_AUTHOR_OOM_CF" || true
  _AUTHOR_OOM_CF=""
}

# The watcher's stderr is the runner capture. The user-facing line is printed here,
# outside that redirection. <T> and the hard cap are the configured specs.
author_note_watch() {
  if [ -z "${AUTHOR_WATCH_KIND:-}" ] && [ -n "${AUTHOR_WATCH_STATUS:-}" ] && [ -s "$AUTHOR_WATCH_STATUS" ]; then
    local _aw_kind="" _aw_el="" _aw_ago=""
    read -r _aw_kind _aw_el _aw_ago < "$AUTHOR_WATCH_STATUS" || true
    AUTHOR_WATCH_KIND="$_aw_kind"
    [[ "${_aw_el:-}" =~ ^[0-9]+$ ]] && AUTHOR_KILLED_ELAPSED="$_aw_el"
    [[ "${_aw_ago:-}" =~ ^[0-9]+$ ]] && AUTHOR_KILLED_AGO="$_aw_ago"
  fi
  case "${AUTHOR_WATCH_KIND:-}" in
    idle_timeout)
      AUTHOR_KILLED_SIGNAL="idle"
      printf 'dispatch-author: idle for %s with no output or CPU; killed (raise --timeout to allow longer idle)\n' "$TIMEOUT" >&2
      RUNNER_EXIT=124
      ;;
    hard_timeout)
      AUTHOR_KILLED_SIGNAL="hard"
      printf 'dispatch-author: hard cap %s reached; killed\n' "$AUTHOR_HARD_SPEC" >&2
      RUNNER_EXIT=124
      ;;
  esac
}

strict_result_fields() {
  local containment="$1"
  local fields=""

  [ "${STRICT_CONTRACT_RESULT_FIELDS:-0}" -eq 1 ] || return 0
  [ -n "${STRICT_UNIT_ID:-}" ] || return 0
  [ -n "${STRICT_CONTRACT_SHA:-}" ] || return 0
  [ -n "${STRICT_SPEC_SHA:-}" ] || return 0
  [ -n "${STRICT_GO:-}" ] || return 0

  fields=', "unit_id": "'$(json_escape "$STRICT_UNIT_ID")'", "contract_sha256": "'$(json_escape "$STRICT_CONTRACT_SHA")'", "spec_sha256": "'$(json_escape "$STRICT_SPEC_SHA")'", "go": "'$(json_escape "$STRICT_GO")'"'
  if [ -n "$containment" ]; then
    fields="$fields, \"containment\": \"$containment\""
  fi
  printf '%s' "$fields"
}

emit_result() {
  local status="$1"
  local raw_log="$2"
  local error_message="$3"
  local exit_code="$4"
  local extra_fields="${5-}"
  local category="${6-}"
  if [ "$status" != "authored" ]; then
    if [ -z "$category" ]; then
      case "$status" in
        precondition_failed) category=precondition ;;
        runner_failed)
          category="$(node "$_AUTHOR_SELF_DIR/engine-capability-state.js" classify-error --file "$raw_log" --exit-code "$exit_code" 2>/dev/null || true)"
          [ -n "$category" ] && [ "$category" != unknown ] || category=unclassified ;;
        runner_unsupported) category=unclassified ;;
        *) category="$status" ;;
      esac
    fi
    extra_fields="${extra_fields}, \"error_category\": \"$(json_escape "$category")\""
  fi
  AUTHOR_FINAL_STATUS="$status"

  # One hint line per non-authored outcome, appended BEFORE the JSON is built so the same text
  # reaches both the result's error field and the stderr line below (01M9K9EM79K96S5PTNVZQ6WQER).
  # hint_for_message is idempotent: a message that already carries "hint:" passes through.
  if [ "$status" != "authored" ] && [ "$error_message" != "null" ]; then
    error_message="$(hint_for_message "${error_message//$'\n'/ }")"
  fi

  # Identity containment rail: compare + restore consuming-repo identity when a
  # pre-run snapshot was taken. Drift FLAGS only (additive JSON field + warning);
  # does NOT change the exit code (containment_breach is a separate rail).
  if [ -n "$REPO_ROOT" ] && [ "${IDENTITY_SNAPSHOT_TAKEN:-0}" -eq 1 ]; then
    local post_name post_email
    # --local: shared .git/config is local scope; empty pre restores inheritance via --unset.
    post_name="$(git -C "$REPO_ROOT" config --local user.name 2>/dev/null || true)"
    post_email="$(git -C "$REPO_ROOT" config --local user.email 2>/dev/null || true)"
    if [ "$post_name" != "$IDENTITY_PRE_NAME" ] || [ "$post_email" != "$IDENTITY_PRE_EMAIL" ]; then
      IDENTITY_DRIFT=1
      # A placeholder pre-run email that was corrected while the run was in flight must not be
      # written back over the fix.
      # Sourced here, in the block, because the detached child does not carry helper functions.
      # shellcheck source=lib/test-identity.sh
      [ -r "$_AUTHOR_SELF_DIR/lib/test-identity.sh" ] && . "$_AUTHOR_SELF_DIR/lib/test-identity.sh"
      # Email and name are judged separately. "Effective" email: someone may fix a bogus local
      # value by unsetting it, so the inherited real one counts as the correction.
      local eff_email="$post_email" keep_email=0 keep_name=0
      [ -n "$eff_email" ] || eff_email="$(git -C "$REPO_ROOT" config user.email 2>/dev/null || true)"
      if declare -F is_test_identity_email >/dev/null \
         && [ -n "$IDENTITY_PRE_EMAIL" ] && [ -n "$eff_email" ] \
         && is_test_identity_email "$IDENTITY_PRE_EMAIL" \
         && ! is_test_identity_email "$eff_email"; then
        keep_email=1
        # Names have no placeholder list; only a name that is just the placeholder address's
        # local part (t <t@t>) counts as a placeholder. Any other pre-run name is restored.
        local pre_local="${IDENTITY_PRE_EMAIL%@*}"
        [ "${IDENTITY_PRE_NAME,,}" = "${pre_local,,}" ] && keep_name=1
        echo "WARNING: identity drift detected — the pre-run email was a placeholder; left the current email in place" >&2
      fi
      # Explicit if/else — never fall through to --unset when a non-empty set fails.
      if [ "$keep_name" = 0 ] && [ "$post_name" != "$IDENTITY_PRE_NAME" ]; then
        if [ -n "$IDENTITY_PRE_NAME" ]; then
          git -C "$REPO_ROOT" config --local user.name "$IDENTITY_PRE_NAME" \
            || echo "WARNING: identity restore failed — could not set local user.name" >&2
        else
          git -C "$REPO_ROOT" config --local --unset user.name 2>/dev/null || true
        fi
        echo "WARNING: identity drift detected — worker changed the consuming repo's git identity; restored the original user.name" >&2
      fi
      if [ "$keep_email" = 0 ] && [ "$post_email" != "$IDENTITY_PRE_EMAIL" ]; then
        if [ -n "$IDENTITY_PRE_EMAIL" ]; then
          git -C "$REPO_ROOT" config --local user.email "$IDENTITY_PRE_EMAIL" \
            || echo "WARNING: identity restore failed — could not set local user.email" >&2
        else
          git -C "$REPO_ROOT" config --local --unset user.email 2>/dev/null || true
        fi
        echo "WARNING: identity drift detected — worker changed the consuming repo's git identity; restored the original user.email" >&2
      fi
    fi
    if [ -n "${GITCONFIG_SNAPSHOT_FILE:-}" ] && [ -f "${GITCONFIG_SNAPSHOT_FILE:-}" ]; then
      local gc_keys="" gc_oneline="" gc_rc=0
      gc_keys="$(gitconfig_containment_restore "$REPO_ROOT" "$GITCONFIG_SNAPSHOT_FILE")" || gc_rc=$?
      rm -f -- "$GITCONFIG_SNAPSHOT_FILE"
      GITCONFIG_SNAPSHOT_FILE=""
      if [ "$gc_rc" -ne 0 ]; then
        GITCONFIG_RESTORE_FAILED=1
      fi
      if [ -n "$gc_keys" ]; then
        GITCONFIG_DRIFT_KEYS="$gc_keys"
        if [ "$gc_rc" -eq 0 ]; then
          gc_oneline="${gc_keys//$'\n'/ }"
          echo "WARNING: git config drift detected — worker changed: ${gc_oneline}; restored the original values except keys kept by the allowlist (see AUDIT lines)" >&2
        fi
      fi
    fi
  fi
  if [ "${IDENTITY_DRIFT:-0}" -eq 1 ]; then
    extra_fields="${extra_fields}, \"identity_drift\": true"
  fi
  if [ -n "${GITCONFIG_DRIFT_KEYS:-}" ]; then
    local gc_json="" gc_line="" gc_first=1
    while IFS= read -r gc_line; do
      [ -n "$gc_line" ] || continue
      if [ "$gc_first" -eq 1 ]; then gc_first=0; else gc_json="$gc_json, "; fi
      gc_json="$gc_json\"$(json_escape "$gc_line")\""
    done <<< "${GITCONFIG_DRIFT_KEYS}"
    extra_fields="${extra_fields}, \"gitconfig_drift\": [${gc_json}]"
  fi
  if [ "${GITCONFIG_RESTORE_FAILED:-0}" -eq 1 ]; then
    extra_fields="${extra_fields}, \"gitconfig_restore_failed\": true"
  fi
  if [ -n "${POLARITY_RECEIPT_DIGEST:-}" ]; then
    extra_fields="${extra_fields}, \"polarity_receipt_digest\": \"$(json_escape "$POLARITY_RECEIPT_DIGEST")\""
  fi
  if [ -n "${AUTHOR_KILLED_SIGNAL:-}" ]; then
    local _ak_el="${AUTHOR_KILLED_ELAPSED:-0}" _ak_ago="${AUTHOR_KILLED_AGO:-0}"
    [[ "$_ak_el" =~ ^[0-9]+$ ]] || _ak_el=0
    [[ "$_ak_ago" =~ ^[0-9]+$ ]] || _ak_ago=0
    extra_fields="${extra_fields}, \"killed_at\": {\"elapsed_s\": ${_ak_el}, \"last_progress_s_ago\": ${_ak_ago}, \"signal\": \"${AUTHOR_KILLED_SIGNAL}\"}"
  fi

  local raw_log_json="null"
  if [[ "$raw_log" != "null" ]]; then
    raw_log_json="\"$(json_escape "$raw_log")\""
  fi

  local error_json="null"
  if [[ "$error_message" != "null" ]]; then
    error_json="\"$(json_escape "$error_message")\""
  fi

  local selection_path_json="null"
  if [[ "$SELECTION_PATH_RESOLVED" -eq 1 ]]; then
    selection_path_json="\"$(json_escape "$SELECTION_PATH")\""
  fi

  local verification_author_json
  verification_author_json="$(emit_verification_author)"
  [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ] && extra_fields="${extra_fields:-}, \"role_kit\": $ROLE_KIT_JSON"
  if [ "$status" != "precondition_failed" ] && declare -F nonclaude_home_deny_scan_logs >/dev/null 2>&1; then
    nonclaude_home_deny_scan_logs "$RUNNER" "$MODEL" "${AUTHOR_RUN_ID:-}" \
      "${RAW_LOG:-}" "${CODEX_STDERR:-}" "${RUNNER_ERR_FILE:-}" "${CURSOR_ERR:-}"
    extra_fields="${extra_fields}, \"claude_home_deny_hits\": ${CLAUDE_HOME_DENY_HITS:-0}"
  fi
  local _au_json
  local _pub_runner="${AUTHOR_PUBLIC_RUNNER:-$RUNNER}"
  if [[ "${LOCAL_RUNNER:-0}" -eq 1 ]]; then
    # The endpoint is whatever the routing table's implementer row resolved to, not a literal.
    extra_fields="${extra_fields}, \"resolved_runner\": \"cc-shim\", \"endpoint\": \"$(json_escape "${ENDPOINT:-}")\""
  fi
  # 01MAY3M5MHDSBVBNB6X6K65ZMS: read the answering backend off the relay record, then emit it.
  # Emitted ONLY on a local-gateway path; every other result keeps its exact key set. This rail
  # records and never blocks — the review rail is the one that refuses on an invalid backend.
  if [ "${AUTHOR_X_BACKEND_ATTEMPTED:-0}" = "1" ]; then
    if declare -F local_gateway_backend_verdict >/dev/null 2>&1; then
      local_gateway_relay_stop
      local_gateway_backend_verdict
      AUTHOR_X_BACKEND="$LGW_X_BACKEND"
    else
      AUTHOR_X_BACKEND=""
    fi
    if [ -n "$AUTHOR_X_BACKEND" ]; then
      extra_fields="${extra_fields}, \"x_backend\": \"$(json_escape "$AUTHOR_X_BACKEND")\""
    else
      extra_fields="${extra_fields}, \"x_backend\": null"
    fi
  fi
  # usage: only a runner that measured it sets AUTHOR_USAGE_JSON (the agy rail: the envelope's own
  # usage object, or null when it could not be read); every other runner emits no usage field at all.
  local _au_usage=""
  if [ -n "${AUTHOR_USAGE_JSON:-}" ]; then
    _au_usage=", \"usage\": ${AUTHOR_USAGE_JSON}"
  fi
  if declare -F scope_memory_json_fields >/dev/null 2>&1; then
    declare -F _author_scope_read_oom >/dev/null 2>&1 && _author_scope_read_oom
    [ -n "${CODEX_OOM_KILLS:-}" ] && WORKER_OOM_KILLS="$CODEX_OOM_KILLS"
    extra_fields="${extra_fields-}$(scope_memory_json_fields)"
  fi
  _au_json="$(printf '{ "runner": "%s", "model": "%s", "status": "%s", "raw_log": %s, "error": %s, "selection_source": "%s", "selection_path": %s, "verification_author": %s%s%s }' \
    "$(json_escape "$_pub_runner")" "$(json_escape "$MODEL")" "$(json_escape "$status")" \
    "$raw_log_json" "$error_json" "$(json_escape "$SELECTION_SOURCE")" "$selection_path_json" \
    "$verification_author_json" "$_au_usage" "$extra_fields")"
  printf '%s\n' "$_au_json"
  # dispatch_usage/1 ledger row (never affects the result or the exit code; lib/dispatch-usage.js). A run that was
  # refused before any model call (precondition_failed) has no run and writes no row.
  if [ -n "${AUTHOR_STARTED_EPOCH:-}" ] && { [ "$status" != "precondition_failed" ] || [ -n "${AUTHOR_USAGE_STARTED:-}" ]; }; then
    local _au_role="${AUTOPILOT_DISPATCH_ROLE:-author}"
    printf '%s' "$_au_json" | node "$_AUTHOR_SELF_DIR/lib/dispatch-usage.js" append --from-result - --role "$_au_role" \
      --size "${DISPATCH_SIZE_VALUE:-}" --run-id "${AUTHOR_RUN_ID:-}" --parent-run-id "${LINEAGE_PARENT:-}" --root-run-id "${LINEAGE_ROOT:-}" \
      --started-at "${AUTHOR_STARTED_EPOCH:-}" --endpoint "${ENDPOINT:-}" \
      --provider-session-id "${CHILD_SESSION_ID:-}" || true
    if [ -n "${AUTHOR_FLEET_TASK_ID:-}" ]; then
      local _ft_log="-"
      [ -n "$raw_log" ] && [ "$raw_log" != "null" ] && _ft_log="$raw_log"
      node "$_AUTHOR_SELF_DIR/lib/fleet-task-ref.js" progress "$AUTHOR_FLEET_TASK_ID" \
        "[dispatch:${_au_role}] ${AUTHOR_RUN_ID:-unknown} ${status} sha=- log=${_ft_log}" >/dev/null 2>&1 || true
    fi
  fi
  # BL-0545: any status other than authored exits non-zero and says why on stderr, so a caller that reads only
  # the exit code or stderr never mistakes a refused or failed run for a finished one.
  # DISPATCH_QUIET (callers that parse stdout+stderr together as JSON) mutes the line, never the exit code.
  if [ "$status" != "authored" ]; then
    [ -n "${DISPATCH_QUIET:-}" ] || printf 'dispatch-author: %s: %s\n' "$status" "$error_message" >&2
    [ "$exit_code" -ne 0 ] || exit_code=1
  fi
  exit "$exit_code"
}

die_precondition() {
  local _dp_ft="null"
  if declare -F dispatch_fleet_task_json >/dev/null 2>&1; then
    _dp_ft="$(dispatch_fleet_task_json "${PROMPT_FILE:-}" 2>/dev/null || printf 'null')"
    case "$_dp_ft" in null|\"*\") ;; *) _dp_ft=null ;; esac
  fi
  local _dp_dir="${XDG_RUNTIME_DIR:-/tmp}/autopilot"
  mkdir -p "$_dp_dir" 2>/dev/null && chmod 700 "$_dp_dir" 2>/dev/null || true
  node -e '
const fs = require("fs");
let gateName = () => "other";
try { gateName = require(process.argv[1]).gateName; } catch {}
const msg = process.argv[2] || "";
let fleet = null;
try { const v = JSON.parse(process.argv[3]); if (typeof v === "string" && v) fleet = v; } catch {}
const row = { ts: new Date().toISOString(), script: process.argv[4], reason: msg.slice(0, 200), gate: gateName(msg), fleet_task: fleet, runner: process.argv[5] || null, model: process.argv[6] || null };
try { fs.appendFileSync(process.argv[7], JSON.stringify(row) + "\n"); } catch {}
' "$_AUTHOR_SELF_DIR/lib/dispatch-gate-names.js" "$1" "$_dp_ft" "dispatch-author" "${RUNNER:-}" "${MODEL:-}" "$_dp_dir/dispatch-refusals.jsonl" >/dev/null 2>&1 || true
  emit_result "precondition_failed" "null" "$1" "2"
}

# ── hints, local defaults, and local rate-limit retry (01M9K9EM79K96S5PTNVZQ6WQER) ──────────
# Every refusal/failure line carries a trailing "hint: <parameter that would get past it>" so a
# caller reading only stderr knows what to change. die_precondition and emit_result are the two
# exits every failure path funnels through, so both append the hint once (a message that already
# carries one is left alone) and print it on stderr.

hint_for_message() {
  local msg="$1" hint=""
  case "$msg" in *hint:*) printf '%s' "$msg"; return ;; esac
  case "$msg" in
    "--runner local conflicts with --endpoint"*)
      hint="omit --endpoint, or pass the endpoint --runner local defaults to" ;;
    "--runner local conflicts with --sandbox"*)
      hint="omit --sandbox, or pass bwrap" ;;
    "--sandbox applies only to"*)
      hint="drop --sandbox; it belongs to --runner local only" ;;
    "--model is required"*)
      hint="pass --model <qualified model id>, or use --runner local for the routing-table implementer default" ;;
    "--model for --runner cursor must be a full cursor-agent model id"*)
      hint="run cursor-agent --list-models and pass one of those full ids" ;;
    "--prompt-file is required"*)
      hint="pass --prompt-file <readable path>" ;;
    "not a git repository at --repo-root"*)
      hint="pass --repo-root <path to a git checkout>" ;;
    "--endpoint applies only to"*)
      hint="give --endpoint only with --runner cc-shim, --runner anthropic-compatible or --runner local" ;;
    *"base_url ends with /v1"*)
      hint="drop the trailing /v1 from that endpoint URL" ;;
    *"not ready"*|*"[--endpoint"*|*"token_present"*|*"_URL"*)
      hint="export AUTOPILOT_ENDPOINT_<NAME>_URL for that endpoint (and _TOKEN when it needs one)" ;;
    *"bwrap is not on PATH"*)
      hint="install bwrap, or dispatch with --runner cc-shim and no --sandbox" ;;
    *"rate limit"*|*"429"*|*"concurrency"*)
      hint="retry later, or lower the parallel dispatch count against that endpoint" ;;
  esac
  [ -n "$hint" ] || { printf '%s' "$msg"; return; }
  printf '%s hint: %s' "$msg" "$hint"
}

# local_sandbox_endpoint_for_model lives in lib/local-endpoint-for-model.sh — the shared copy
# dispatch-review.sh --runner local sources too (no second copy). The function resolves the
# registry relative to the lib file's own location, so this rail's resolution and the
# routing-table fallback below are unchanged. dispatch-hetero.sh keeps its own copy (it
# consults the published model pool first — 01MAEC9WN3).
# shellcheck source=lib/local-endpoint-for-model.sh
. "$_AUTHOR_SELF_DIR/lib/local-endpoint-for-model.sh"

# endpoint_preprobe (lib/endpoint-probe.sh): one GET <base>/models with a 2 s total
# cap. The keyless listed-endpoint gate below uses it to ask the gateway whether this
# host's x-lane is accepted (hangar ADR 0034).
# shellcheck source=lib/endpoint-probe.sh
. "$_AUTHOR_SELF_DIR/lib/endpoint-probe.sh"

# resolve_local_lane (lib/local-lane.sh): the shared listed-endpoint seat resolution
# dispatch-hetero.sh and dispatch-review.sh source too — one lane identity per local
# rail, never a second copy.
# shellcheck source=lib/local-lane.sh
. "$_AUTHOR_SELF_DIR/lib/local-lane.sh"

# local_default_route — prints "<model> <endpoint>" from the routing table's implementer row.
# Never hardcoded: the qualified local model name and its endpoint both come from
# roles.implementer (lib/routing-table.js). Empty output = the table has no usable local row,
# which the caller reports as a precondition failure rather than guessing a model.
local_default_route() {
  node -e '
const rt = require(process.argv[1]);
const row = rt.role("implementer") || {};
const model = typeof row.model === "string" ? row.model.trim() : "";
const endpoint = typeof row.endpoint === "string" ? row.endpoint.trim() : "";
if (!model || !endpoint) process.exit(1);
process.stdout.write(model + " " + endpoint);
' "$_AUTHOR_SELF_DIR/lib/routing-table.js" 2>/dev/null || true
}

# local_retry_allowed — 0 unless this is the local rail: --runner local, or cc-shim/claude-native
# whose endpoint is a local one (lib/local-sandbox-endpoints.json's local_sandbox_endpoints list,
# the same list dispatch-hetero.sh reads). A cloud gateway 429 is NOT retried here.
local_retry_allowed() {
  [[ "${LOCAL_RUNNER:-0}" -eq 1 ]] && return 0
  case "$RUNNER" in cc-shim|claude-native) ;; *) return 1 ;; esac
  [[ -n "${ENDPOINT:-}" ]] || return 1
  node -e '
const fs = require("fs");
let list = [];
try { list = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).local_sandbox_endpoints || []; } catch (_) {}
const name = String(process.argv[2] || "").toLowerCase();
process.exit(Array.isArray(list) && list.some((x) => String(x).toLowerCase() === name) ? 0 : 1);
' "$_AUTHOR_SELF_DIR/lib/local-sandbox-endpoints.json" "$ENDPOINT"
}

# local_rate_limit_signal — prints "<retry_after_secs> <kind>" when the captured runner output is a
# gateway throttling answer, else nothing. Reads the RAW LOG (the runner's stdout+stderr) and the
# stderr file. Recognition covers the HTTP status and the gateway's error.type, because the gate
# answers `concurrency_limit_exceeded` with a Retry-After and the claude CLI renders that as a
# bare `API Error: 429 ...` line the old `^API Error: [0-9]{3}` probe never classified.
# A usage/quota 429 ("usage limit", "quota") is NOT a throttle: it stays quota_exhausted.
local_rate_limit_signal() {
  local scan
  scan="$(mktemp -t dispatch-author-ratelimit-XXXXXX)"
  { [[ -s "${RUNNER_ERR_FILE:-}" ]] && cat "$RUNNER_ERR_FILE"; cat "$RAW_LOG" 2>/dev/null; } > "$scan" 2>/dev/null || true
  node -e '
const fs = require("fs");
let txt = "";
try { txt = fs.readFileSync(process.argv[1], "utf8"); } catch (_) {}
if (!txt) process.exit(0);
const THROTTLE_TYPE = /concurrency_limit_exceeded|rate_limit(?:_exceeded|_error)?|overloaded_error|too_many_requests/i;
const USAGE = /usage limit|quota|credits|balance|insufficient_quota|weekly limit/i;
let kind = "";
// 1. A structured error.type anywhere in the captured output.
const typeHits = txt.match(/"?error"?[^}\n]{0,120}?"type"\s*:\s*"([^"]+)"/gi) || [];
for (const h of typeHits) { if (THROTTLE_TYPE.test(h)) { kind = "concurrency_limit_exceeded"; break; } }
// 2. An HTTP 429 / "status 429" / "HTTP 429" reading.
if (!kind && /(?:\bHTTP\b|\bstatus(?:_code)?\b|api error|\berror\b)[: =(]{0,4}429\b/i.test(txt)) kind = "rate_limited";
// 3. The gateway prose forms, when no usage word is present.
if (!kind && THROTTLE_TYPE.test(txt) && /too many requests|temporarily limiting|server is overloaded|retry.?after/i.test(txt)) kind = "rate_limited";
// A usage/quota answer is never a throttle.
if (kind && USAGE.test(txt)) process.exit(0);
if (!kind) process.exit(0);
// Retry-After: seconds (Retry-After: 12 / retry_after=12) wins over an HTTP-date we cannot bound,
// so a date form falls back to the default. Bounded to a sane ceiling: a gateway asking for an
// hour is a stall, not a retry.
let secs = 0;
const m = txt.match(/retry[-_ ]after[^0-9]{0,8}([0-9]{1,4})/i);
if (m) secs = Math.min(parseInt(m[1], 10), 300);
process.stdout.write(secs + " " + kind);
' "$scan" 2>/dev/null || true
  rm -f "$scan" 2>/dev/null || true
}

# local_rate_limit_wait <retry_after_secs> — sleep Retry-After plus 0-30% jitter (a thundering herd
# off one shared gateway is the failure mode this retry exists to avoid, so the jitter is the point).
local_rate_limit_wait() {
  local base="${1:-5}" jitter pct sleep_s
  [[ "$base" =~ ^[0-9]+$ ]] || base=5
  (( base > 0 )) || base=5
  pct=$((RANDOM % 31))                                   # 0..30
  jitter=$(( (base * pct + 50) / 100 ))                  # 0..30% of base, rounded
  sleep_s=$(( base + jitter ))
  printf '%s' "$sleep_s"
}

# --runner local maps onto the cc-shim path with bwrap. The endpoint is the one whose
# models/aliases list --model (local_sandbox_endpoint_for_model, same resolution as
# dispatch-hetero.sh --runner local); with no --model the routing table's implementer row
# (roles.implementer, lib/routing-table.js) supplies the default model (never hardcoded
# here): 01M9K9EM79K96S5PTNVZQ6WQER. A supplied endpoint must agree with the resolved one;
# any other value conflicts. A sandbox other than bwrap conflicts.
if [[ "$RUNNER" == "local" ]]; then
  if [[ "$SANDBOX_SUPPLIED" -eq 1 && "$SANDBOX" != "bwrap" ]]; then
    die_precondition "--runner local conflicts with --sandbox ${SANDBOX} (local sets --sandbox bwrap; omit --sandbox or pass bwrap)"
  fi
  if [[ "$MODEL_SUPPLIED" -eq 0 ]]; then
    # No --model on the local rail: the routing table's implementer model IS the default, and one
    # stderr line says so. The caller who pinned --model keeps their pin (MODEL_SUPPLIED gate).
    _local_route="$(local_default_route)"
    _local_def_model="${_local_route%% *}"
    if [[ -z "$_local_def_model" ]]; then
      die_precondition "--runner local has no default route: routing-table roles.implementer is missing model"
    fi
    MODEL="$_local_def_model"
    LOCAL_RUNNER_MODEL_DEFAULT=1
  fi
  _local_def_endpoint="$(local_sandbox_endpoint_for_model "$MODEL")"
  [ -n "$_local_def_endpoint" ] || _local_def_endpoint="qwen_local"
  if [[ "$ENDPOINT_SUPPLIED" -eq 1 && "$ENDPOINT" != "$_local_def_endpoint" ]]; then
    die_precondition "--runner local conflicts with --endpoint ${ENDPOINT} (local sets --endpoint ${_local_def_endpoint}; omit --endpoint or pass ${_local_def_endpoint})"
  fi
  ENDPOINT="$_local_def_endpoint"
  SANDBOX="bwrap"
  LOCAL_RUNNER=1
  RUNNER="cc-shim"
elif [[ "$SANDBOX_SUPPLIED" -eq 1 ]]; then
  die_precondition "--sandbox applies only to --runner local (got runner: ${AUTHOR_PUBLIC_RUNNER:-$RUNNER})"
fi
AUTHOR_PUBLIC_RUNNER="$RUNNER"
[[ "$LOCAL_RUNNER" -eq 1 ]] && AUTHOR_PUBLIC_RUNNER="local"
if [[ "${LOCAL_RUNNER_MODEL_DEFAULT:-}" == "1" ]]; then
  echo "dispatch-author: --runner local with no --model; using routing-table implementer default ${MODEL} @ ${ENDPOINT}" >&2
fi

# Bounded, secret-redacted tail of the runner's captured stderr (BL-0136). Prints
# nothing when there is no stderr file. Redaction reuses hooks/_shared/secret-patterns.
runner_stderr_excerpt() {
  local err_file="${RUNNER_ERR_FILE:-}"
  # The codex transport keeps stderr in its own private artifact, never in RUNNER_ERR_FILE; without
  # this fallback a refused codex model ("... not supported with ChatGPT account") was a bare exit 3.
  # Only this failure path reads it, so the success-path result still never carries a stderr body.
  # That artifact also holds the chrome frame (session id) and the echoed prompt, which the result must
  # not carry, so only the runner's own error lines are quoted from it.
  local only_errors=0
  if [[ "${CODEX_TRANSPORT:-0}" -eq 1 && -n "${CODEX_STDERR:-}" ]]; then err_file="$CODEX_STDERR"; only_errors=1; fi
  [[ -n "$err_file" && -s "$err_file" ]] || return 0
  node -e '
    const fs = require("fs"), path = require("path");
    let redact = (t) => String(t);
    try { redact = require(path.join(process.argv[2], "..", "hooks", "_shared", "secret-patterns")).redact; } catch (_e) {}
    // Redact BEFORE the 2048-byte cut: cutting first can strand a key fragment with no
    // recognisable prefix. Work on an 8000-byte tail window, drop continuation bytes a byte-cut may
    // leave at its start, and strip a leading run of key-like characters the window start may have
    // sliced off a token; then redact, collapse whitespace, and cut to <=2048 bytes on a UTF-8 boundary.
    let b = fs.readFileSync(process.argv[1]);
    if (process.argv[3] === "1") {
      const keep = b.toString("utf8").split(/\r?\n/).filter((l) => /^(\x1b\[[0-9;]*m)*\s*(ERROR|Error|error|fatal|stream error|warning)\b/.test(l));
      b = Buffer.from(keep.slice(-20).join("\n"), "utf8");
    }
    const start = Math.max(0, b.length - 8000);
    let s = 0;
    while (start > 0 && start + s < b.length && (b[start + s] & 0xC0) === 0x80) s++;
    let win = b.subarray(start + s).toString("utf8");
    if (start > 0) win = win.replace(/^[A-Za-z0-9+\/_-]*/, "");
    const red = redact(win).replace(/\s+/g, " ").trim();
    let o = Buffer.from(red, "utf8");
    if (o.length > 2048) {
      o = o.subarray(o.length - 2048);
      let k = 0;
      while (k < o.length && (o[k] & 0xC0) === 0x80) k++;
      o = o.subarray(k);
    }
    process.stdout.write(o.toString("utf8"));
  ' "$err_file" "$_AUTHOR_SELF_DIR" "$only_errors" 2>/dev/null || true
}


# ccshim_scratch_setup — fresh scratch cwd + the local bwrap wrap bound to it, for ONE launch.
# The cc-shim branch calls it before the first launch; the local rate-limit retry calls it before
# every re-launch (01M9K9EM79K96S5PTNVZQ6WQER retry-scratch-stale): the retry used to mktemp a new
# CCSHIM_CWD while _LOCAL_WRAP still bound the first attempt's already-removed directory, so
# --runner local built bwrap around a deleted path. The previous scratch is removed here — the
# caller runs transcript/.claude collection against it before the retry starts.
ccshim_scratch_setup() {
  if [ -n "${CCSHIM_CWD:-}" ] && [ -d "$CCSHIM_CWD" ]; then
    rm -rf "$CCSHIM_CWD"
  fi
  CCSHIM_CWD="$(mktemp -d -t dispatch-author-ccshimcwd-XXXXXX)"
  if [[ "${LOCAL_RUNNER:-0}" -eq 1 ]]; then
    # Mask the account's tmux socket dirs inside the local bwrap, same rule as
    # nonclaude-home-deny.sh's tmux_args: only dirs that exist on the host (bwrap
    # cannot create a missing mount point under a read-only root). --unshare-pid
    # gives the worker its own PID namespace (2026-12-18 orphan incident class).
    local -a _local_tmux_args=()
    local _local_tmux_uid_dir="/tmp/tmux-$(id -u)"
    if [ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" ] && [ -n "${NONCLAUDE_HOME_DENY_TMUX_UID_DIR:-}" ]; then
      _local_tmux_uid_dir="$NONCLAUDE_HOME_DENY_TMUX_UID_DIR"
    fi
    [ -d "$_local_tmux_uid_dir" ] && _local_tmux_args+=(--tmpfs "$_local_tmux_uid_dir")
    if [ -n "${_AP_HOST_TMUX_TMPDIR:-}" ] && [ -d "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)" ]; then
      _local_tmux_args+=(--tmpfs "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)")
    fi
    # Same fleet socket covers as dispatch-hetero. No-op when the three are unset,
    # and a no-op when this function is extracted without the deny lib (declare -F).
    local -a _local_fleet_args=()
    if declare -F ap_fleet_tmux_mask_into >/dev/null 2>&1; then
      ap_fleet_tmux_mask_into _local_fleet_args
    fi
    _LOCAL_WRAP=(bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm --tmpfs /run/user ${_local_tmux_args[@]+"${_local_tmux_args[@]}"} --bind "$CCSHIM_CWD" "$CCSHIM_CWD" ${_local_fleet_args[@]+"${_local_fleet_args[@]}"} --unshare-pid --die-with-parent)
  else
    _LOCAL_WRAP=()
  fi
}

# author_ccshim_launch — one cc-shim child launch, backgrounded. The caller waits on $_ACCT_CHILD.
# Split out of the cc-shim branch so the local rate-limit retry can re-launch the same child with
# the same argv and scratch cwd (01M9K9EM79K96S5PTNVZQ6WQER). Every variable it reads is already
# resolved by the time the branch calls it; nothing here re-resolves an endpoint or a token.
# The bearer is (re-)exported here on EVERY launch and the export attribute is cleared again right
# after the child is forked: the first launch's `export -n` used to leave the token unexported, so
# every retry forked without ANTHROPIC_AUTH_TOKEN and a token-requiring local endpoint could not
# authenticate the 429 recovery (retry-drops-bearer). The bearer still never rides env argv
# (/proc/PID/cmdline is world-readable): it travels in the owner-only process environ.
author_ccshim_launch() {
  [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] && export ANTHROPIC_AUTH_TOKEN
  # env argv order (Fleet 01MAKTWEPZ85GNT0Z1P04M7VP0): every -u precedes the first
  # NAME=VALUE — uutils' env reads arguments after an assignment as the program, so
  # the ANTHROPIC_CUSTOM_HEADERS assignment before the tokenless -u group exited 127.
  # Same order as dispatch-review.sh's cc-shim launch. $8 is the knowledge-attach web
  # deny pair: empty (flag omitted) when nothing was attached, so the no-attach argv
  # stays byte-identical.
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" env ${CHILD_SESSION_UNSET[@]+"${CHILD_SESSION_UNSET[@]}"} -u ANTHROPIC_API_KEY -u CLAUDE_CONFIG_DIR -u ANTHROPIC_CUSTOM_HEADERS ${_CCSHIM_TOKENLESS_ENV[@]+"${_CCSHIM_TOKENLESS_ENV[@]}"} ${_LOCAL_ENV[@]+"${_LOCAL_ENV[@]}"} ${_FT_HEADER:+ANTHROPIC_CUSTOM_HEADERS="$_FT_HEADER"} HOME="$CCSHIM_CWD" CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 ${CHILD_SESSION_PARENT:+"AUTOPILOT_PARENT_SESSION_ID=$CHILD_SESSION_PARENT"} ${CHILD_SESSION_ID:+"AUTOPILOT_CHILD_SESSION_ID=$CHILD_SESSION_ID"} AUTOPILOT_SESSION_MODE_DIR="$CHILD_MARKER_DIR" \
    ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${_LOCAL_WRAP[@]+"${_LOCAL_WRAP[@]}"} bash -c 'cd "$1" && exec "$2" -p ${5:+--session-id "$5"} --model "$3" --setting-sources project --strict-mcp-config --tools "" ${6:+--effort "$6"} ${7:+--settings "$7"} ${8:+--disallowedTools "$8"} < "$4"' \
    _ "$CCSHIM_CWD" "$CC_BIN" "$MODEL" "$PROMPT_FILE" "${CHILD_SESSION_ID:-}" "$CLAUDE_EFFORT_ARG" "${CHILD_MARKER_SETTINGS:-}" "$_KL_DENY_PAIR" > "$RAW_LOG" 2>"$RUNNER_ERR_FILE" &
  export -n ANTHROPIC_AUTH_TOKEN 2>/dev/null || true
}

# transport_status: quota | idle_timeout | hard_timeout | exit_failure.
# A watcher kill names its kind. A bare 124 (no kind) is idle_timeout.
# Quota detection reuses engine-capability-state.js classify-error (402/balance/credits shapes)
# and still wins over a bare 124; it does not override a watcher kind.
runner_transport_status() {
  local exit_code="$1" scan cls
  scan="$(mktemp -t dispatch-author-classify-XXXXXX)"
  { [[ -s "${RUNNER_ERR_FILE:-}" ]] && cat "$RUNNER_ERR_FILE"; tail -c 4096 "$RAW_LOG" 2>/dev/null; } > "$scan" 2>/dev/null || true
  cls="$(node "$_AUTHOR_SELF_DIR/engine-capability-state.js" classify-error --file "$scan" 2>/dev/null || true)"
  rm -f "$scan"
  case "${AUTHOR_WATCH_KIND:-}" in
    idle_timeout|hard_timeout) echo "$AUTHOR_WATCH_KIND"; return ;;
  esac
  if [[ "$cls" = "quota_exhausted" ]]; then echo quota
  elif [[ "$exit_code" = "124" ]]; then echo idle_timeout
  else echo exit_failure; fi
}

# upstream_error_scan — the shared extractor (lib/upstream-error.sh) over this run's
# captures: stdout (RAW_LOG), the runner's stderr (RUNNER_ERR_FILE, or the codex
# transport's private stderr), and the last-message sidecar when one exists.
# Sets UPSTREAM_ERROR_JSON to one line of JSON ({"found":false} when nothing matched).
upstream_error_scan() {
  local -a args=(--raw-log "${RAW_LOG:-}")
  local err_file="${RUNNER_ERR_FILE:-}"
  if [[ "${CODEX_TRANSPORT:-0}" -eq 1 && -n "${CODEX_STDERR:-}" ]]; then err_file="$CODEX_STDERR"; fi
  [[ -n "$err_file" ]] && args+=(--err-file "$err_file")
  [[ -n "${CODEX_SIDECAR:-}" && -f "${CODEX_SIDECAR:-}" ]] && args+=(--last-msg "$CODEX_SIDECAR")
  UPSTREAM_ERROR_JSON="$(upstream_error_json "${args[@]}")" || UPSTREAM_ERROR_JSON='{"found":false}'
  [[ "$UPSTREAM_ERROR_JSON" == \{*} ]] || UPSTREAM_ERROR_JSON='{"found":false}'
}

die_runner_failed() {
  local -r runner_exit_code="$1"
  local excerpt status msg final_status final_exit extra_json cli_last_line_json
  excerpt="$(runner_stderr_excerpt)"
  status="$(runner_transport_status "$runner_exit_code")"
  AUTHOR_TRANSPORT_STATUS="$status"
  msg="runner exited $runner_exit_code"
  # Upstream HTTP cause first (BL: the generate_session_title chrome line used to be
  # mistaken for the cause; lib/upstream-error.sh skips it by exact match and reads
  # the real HTTP error from stdout/stderr/last-message). The override applies ONLY
  # to a named quota/rate condition; every other code (500, 400, ...) keeps the
  # legacy backend: excerpt so its shape and redaction are byte-identical.
  upstream_error_scan
  local upstream_found="false" upstream_status="" upstream_class="other" upstream_line=""
  if [[ "$UPSTREAM_ERROR_JSON" == *'"found":true'* ]]; then
    upstream_found="true"
    upstream_status="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status??""))}catch{}})' 2>/dev/null || true)"
    upstream_class="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).class??"other"))}catch{process.stdout.write("other")}})' 2>/dev/null || true)"
    upstream_line="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).first_line??""))}catch{}})' 2>/dev/null || true)"
  fi
  local upstream_override=0
  if [[ "$upstream_found" = "true" && -n "$upstream_line" ]]; then
    case "$upstream_class" in quota_exhausted|rate_limited) upstream_override=1 ;; esac
  fi
  if [[ "$upstream_override" -eq 1 ]]; then
    # error/stderr line 1: upstream HTTP <code>: <first line of the original, masked>
    msg="upstream HTTP ${upstream_status}: ${upstream_line}"
    AUTHOR_BACKEND_ERROR="upstream HTTP ${upstream_status}: ${upstream_line}"
    printf 'dispatch-author: %s\n' "$msg" >&2
  else
    local backend_error
    backend_error="$(node -e '
      const fs = require("fs");
      try {
        const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/);
        // `API Error: <3 digits>` anywhere in the line (e.g. `Failed to authenticate. API Error: 403 …`),
        // last matching line wins; the same [REDACTED] mask as before applies to what is kept.
        const line = lines.filter(l => /API Error: [0-9]{3}/.test(l)).pop();
        if (line) process.stdout.write(line.replace(/[A-Za-z0-9_+\/=-]{24,}/g, "[REDACTED]").slice(0, 200));
      } catch (_) {}
    ' "$RAW_LOG" 2>/dev/null || true)"
    if [[ -n "$backend_error" ]]; then
      msg="backend: $backend_error; $msg"
      AUTHOR_BACKEND_ERROR="backend: $backend_error"
      printf 'dispatch-author: backend: %s\n' "$backend_error" >&2
    fi
  fi
  if [[ -n "$excerpt" ]]; then
    msg="$msg: $excerpt"
    # Keep the same redacted excerpt in the raw log so the cause survives the JSON.
    printf '\n--- runner stderr (redacted, last 2048 bytes) ---\n%s\n' "$excerpt" >> "$RAW_LOG" 2>/dev/null || true
    # BL-0229: also surface it on the wrapper's own stderr (masked above, re-cut to <=2000 bytes on a
    # UTF-8 boundary), so a caller that reads only stderr sees why the runner failed, not a silent exit 3.
    printf 'dispatch-author: runner stderr (%s/%s, rc=%s): %s\n' "$RUNNER" "$MODEL" "$runner_exit_code" \
      "$(printf '%s' "$excerpt" | LC_ALL=C tail -c 2000 | LC_ALL=C sed -E '1s/^[\x80-\xBF]+//')" >&2 || true
  fi
  local err_file="${RUNNER_ERR_FILE:-}"
  if [[ "${CODEX_TRANSPORT:-0}" -eq 1 && -n "${CODEX_STDERR:-}" ]]; then err_file="$CODEX_STDERR"; fi
  local is_quota=0
  if [[ "$status" = "quota" ]]; then
    is_quota=1
  elif [[ "$upstream_override" -eq 1 && "$upstream_class" = "quota_exhausted" ]]; then
    is_quota=1
  elif node -e '
    const fs = require("fs");
    const re = /weekly limit|out of usage|usage limit|quota exceeded|quota exhausted/i;
    for (const p of process.argv.slice(1)) {
      if (!p) continue;
      try {
        if (fs.existsSync(p) && re.test(fs.readFileSync(p, "utf8"))) process.exit(0);
      } catch (_) {}
    }
    process.exit(1);
  ' "$RAW_LOG" "$err_file" 2>/dev/null; then
    is_quota=1
  fi
  if [[ "$is_quota" -eq 1 ]]; then
    final_status="quota_exhausted"
    final_exit=6
  elif [ -n "${_DA_RATE_LIMITED:-}" ]; then
    # The local gateway throttled us and the retry budget is spent (the retry loop sets
    # _DA_RATE_LIMITED before it calls in). This is a throttle, not a bad model name and not a
    # usage exhaustion, so it reports rate_limited — never unrecognized_model.
    final_status="rate_limited"
    final_exit=7
    msg="local gateway rate limited after ${LOCAL_RETRY_ATTEMPTS} attempt(s): ${_DA_RATE_LIMITED}; $msg"
  elif [[ "$upstream_override" -eq 1 && "$upstream_class" = "rate_limited" ]]; then
    # A named HTTP 429 that is not a quota exhaustion: same non-zero fail-closed exit
    # as runner_failed, status says why (contract header lists both).
    final_status="rate_limited"
    final_exit=3
  else
    final_status="runner_failed"
    final_exit=3
  fi
  cli_last_line_json="$(node -e '
    const fs = require("fs"), path = require("path");
    let redact = (t) => String(t).replace(/\b[a-z]{2}-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]").replace(/\b[A-Za-z0-9+\/_-]{24,}\b/g, "[REDACTED]");
    try { redact = require(path.join(process.argv[1], "..", "hooks", "_shared", "secret-patterns")).redact; } catch (_e) {}
    const chunks = [];
    for (const p of process.argv.slice(2)) {
      if (!p) continue;
      try { if (fs.existsSync(p)) chunks.push(fs.readFileSync(p, "utf8")); } catch (_) {}
    }
    const lines = chunks.join("\n").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines.length ? lines[lines.length - 1] : "";
    const red = redact(last).replace(/[A-Za-z0-9_+\/=-]{24,}/g, "[REDACTED]").slice(0, 200);
    process.stdout.write(JSON.stringify(red));
  ' "$_AUTHOR_SELF_DIR" "$RAW_LOG" "$err_file" 2>/dev/null || echo '""')"
  rm -f "${RUNNER_ERR_FILE:-}" 2>/dev/null || true
  extra_json=", \"transport_status\": \"$status\", \"cli_last_line\": $cli_last_line_json"
  local category=""
  if [ "$final_status" = runner_failed ]; then
    if [ "$runner_exit_code" -eq 124 ]; then category=timeout
    else category=engine_exit; extra_json="$extra_json, \"engine_exit\": $runner_exit_code"; fi
  fi
  emit_result "$final_status" "$RAW_LOG" "$msg" "$final_exit" "$extra_json" "$category"
}

check_session_mode_gate() {
  local marker_dir="${AUTOPILOT_SESSION_MODE_DIR:-${HOME:-}/.autopilot/session-mode}"
  local marker level consumed_repo normalized_repo
  if [[ -n "$REPO_ROOT" ]]; then
    consumed_repo="$(cd "$REPO_ROOT" 2>/dev/null && pwd -P || true)"
  else
    consumed_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  fi
  [ "$marker_dir" != "/.autopilot/session-mode" ] || return 0
  [ -d "$marker_dir" ] || return 0
  [ -n "$consumed_repo" ] || return 0
  normalized_repo="$(cd "$consumed_repo" && pwd -P 2>/dev/null || echo "$consumed_repo")"
  level="$(node - "$_AUTHOR_SELF_DIR/session-mode.js" "$marker_dir" "$normalized_repo" <<'NODE'
const fs = require('fs');
const path = require('path');
const [modulePath, dir, root] = process.argv.slice(2);
const { unlinkIfStillExpired } = require(modulePath);
let removed = 0, level = '';
try {
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const exp = Date.parse(data.expires_at);
      if (Number.isFinite(exp) && exp <= Date.now()) {
        if (removed < 5000 && unlinkIfStillExpired(file, Date.now(), 0)) removed++;
      } else if (!level && Number.isFinite(exp) && (data.level === 'l5' || data.level === 'l6') && path.resolve(String(data.repo_root || '')) === root) level = data.level;
    } catch (_) { /* malformed marker is ignored by this fail-open gate */ }
  }
} catch (_) { /* unreadable directory is fail-open */ }
process.stdout.write(level);
NODE
)" || level=''
  if [ -n "$level" ]; then
    die_precondition "active session-mode=$level blocks non-strict dispatch (repo=$consumed_repo). To run a non-strict dispatch in this session, prefix that one command with: AUTOPILOT_SESSION_MODE_DIR=\$(mktemp -d)"
  fi
}

# run_review_loop_resolver — sets REVIEW_LOOP_JSON / REVIEW_LOOP_JSON_RC from the resolver.
# The resolver prints one "qc_panel[N] seat ... has no recorded operator admission" stderr note
# per unpinned final-panel seat. Those describe the managed review rail's final panel, which
# the author role never touches (BL-0097), so a SUCCESSFUL resolve drops exactly those lines
# and forwards everything else; a FAILED resolve forwards its whole stderr (the notes can be
# part of the diagnosis). The resolver itself still prints them for its other callers.
run_review_loop_resolver() {
  local _rl_err
  _rl_err="$(mktemp -t dispatch-author-resolver-err-XXXXXX)" || _rl_err=""
  if [[ -z "$_rl_err" ]]; then
    REVIEW_LOOP_JSON="$(
      cd "$REPO_ROOT" && REVIEW_LOOP_CONFIG_OVERRIDE="$REVIEW_LOOP_CONFIG" "$_AUTHOR_SELF_DIR/resolve-review-loop.sh"
    )"
    REVIEW_LOOP_JSON_RC=$?
    return 0
  fi
  REVIEW_LOOP_JSON="$(
    cd "$REPO_ROOT" && REVIEW_LOOP_CONFIG_OVERRIDE="$REVIEW_LOOP_CONFIG" "$_AUTHOR_SELF_DIR/resolve-review-loop.sh" 2>"$_rl_err"
  )"
  REVIEW_LOOP_JSON_RC=$?
  if [[ "$REVIEW_LOOP_JSON_RC" -eq 0 ]]; then
    grep -v -E '^resolve-review-loop: ⚠ qc_panel\[[0-9]+\] seat \(.*\) has no recorded operator admission' "$_rl_err" >&2 || true
  else
    cat "$_rl_err" >&2
  fi
  rm -f "$_rl_err"
}

load_verification_author_from_review_loop() {
  REVIEW_LOOP_CONFIG="$REPO_ROOT/.claude/review-loop-config.md"
  [[ -r "$REVIEW_LOOP_CONFIG" ]] || die_precondition "config missing at --repo-root/.claude/review-loop-config.md"
  run_review_loop_resolver
  if [[ "$REVIEW_LOOP_JSON_RC" -ne 0 ]]; then
    die_precondition "resolve-review-loop failed"
  fi

  verification_author_present="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_present)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_present in review loop config"
  verification_author_engine="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_engine)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_engine in review loop config"
  verification_author_runner="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_runner)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_runner in review loop config"
  verification_author_effort="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_effort)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_effort in review loop config"
  verification_author_endpoint="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_endpoint)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_endpoint in review loop config"
  verification_author_family="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_family)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_family in review loop config"
  implementer_family="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field implementer_family)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid implementer_family in review loop config"
  config_path="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field config_path)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid config_path in review loop config"

  [[ "$verification_author_present" == true ]] || die_precondition "strict roster requires verification_author_present=true"
  [[ -n "$verification_author_engine" ]] || die_precondition "strict roster requires verification_author_engine"
  [[ -n "$verification_author_runner" ]] || die_precondition "strict roster requires verification_author_runner"
  [[ -n "$verification_author_effort" ]] || die_precondition "strict roster requires verification_author_effort"
  [[ -n "$verification_author_family" ]] || die_precondition "strict roster requires verification_author_family"
  [[ -n "$implementer_family" ]] || die_precondition "strict roster requires implementer_family"
  [[ "$verification_author_family" != unknown ]] || die_precondition "verification_author_family must not be unknown"
  [[ "$implementer_family" != unknown ]] || die_precondition "implementer_family must not be unknown"
  [[ "$verification_author_family" != "$implementer_family" ]] || die_precondition "strict roster requires distinct verification_author_family and implementer_family"
  [[ "$config_path" == "$REVIEW_LOOP_CONFIG" ]] || die_precondition "strict roster requires config_path to equal --repo-root/.claude/review-loop-config.md"

  VERIFICATION_AUTHOR_ENGINE="$verification_author_engine"
  VERIFICATION_AUTHOR_RUNNER="$verification_author_runner"
  VERIFICATION_AUTHOR_EFFORT="$verification_author_effort"
  VERIFICATION_AUTHOR_ENDPOINT="$verification_author_endpoint"
  VERIFICATION_AUTHOR_FAMILY="$verification_author_family"
}

run_strict_contract_preflight() {
  local contract_check_out contract_check_json contract_check_rc
  local verdict contract_model contract_runner contract_role checker_reasons
  local contract_wall_seconds normalized_timeout

  [ "$STRICT_CONTRACT" -eq 1 ] || return 0
  [ "$CONTRACT_FILE_SUPPLIED" -eq 1 ] || die_precondition "--strict-contract requires --contract-file"
  [ -r "$CONTRACT_FILE" ] || die_precondition "contract file not readable: $CONTRACT_FILE"
  [ -n "$REPO_ROOT" ] || die_precondition "--repo-root is required with --strict-contract"
  [ -d "$REPO_ROOT" ] || die_precondition "--repo-root must point to an existing directory"
  REPO_ROOT="$(cd "$REPO_ROOT" && pwd -P)"

  local contract_check_args=(check --contract "$CONTRACT_FILE" --repo "$REPO_ROOT" --json)
  # A standing operator pin reaches the checker ONLY through a --resolved-live document
  # (dispatch-contract.js never opens the pin store). Same shape as dispatch-hetero.sh: the
  # document is handed over only when it carries a pin; any resolver failure proceeds
  # without it, byte-identical to the pre-pin behaviour.
  local live_file="" live_note=""
  if [ "${AUTOPILOT_RESOLVED_LIVE:-auto}" != "off" ]; then
    live_file="$(mktemp -t 'dispatch-author-resolved-live-XX''XX''XX')" || live_file=""
    if [ -n "$live_file" ] \
      && node "$_AUTHOR_SELF_DIR/resolve-dispatch-topology.js" --resolve-live --role verification_author >"$live_file" 2>"$live_file.err"; then
      if node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j&&j.operator_pin&&typeof j.operator_pin==="object"?0:1)' "$live_file" 2>/dev/null; then
        contract_check_args+=(--resolved-live "$live_file")
        live_note="resolved-live: verification_author via resolve-dispatch-topology.js (standing pin present)"
      else
        live_note="resolved-live: no standing pin for verification_author; contract checked without the document"
        rm -f "$live_file" "$live_file.err"; live_file=""
      fi
    else
      live_note="resolved-live unavailable ($(tr '\n' ' ' < "${live_file:-/dev/null}.err" 2>/dev/null | cut -c1-200)); contract checked without it"
      rm -f "${live_file:+$live_file}" "${live_file:+$live_file.err}" 2>/dev/null; live_file=""
    fi
  fi
  [ -n "$live_note" ] && printf 'dispatch-author: %s\n' "$live_note" >&2
  contract_check_out="$(node "$_AUTHOR_SELF_DIR/dispatch-contract.js" "${contract_check_args[@]}" 2>&1)"
  contract_check_rc=$?
  rm -f "${live_file:+$live_file}" "${live_file:+$live_file.err}" 2>/dev/null

  contract_check_json="$(printf '%s' "$contract_check_out" | extract_last_json)"
  if [ "$contract_check_rc" -ne 0 ] || [ -z "$contract_check_json" ]; then
    checker_reasons="$(extract_json_value "$contract_check_json" reasons 2>/dev/null || true)"
    [ -n "$checker_reasons" ] || checker_reasons="$(printf '%s' "$contract_check_out" | tr '\n' ' ')"
    [ -n "$checker_reasons" ] || checker_reasons="contract check failed"
    die_precondition "contract checker failed: $checker_reasons"
  fi

  verdict="$(extract_json_value "$contract_check_json" verdict 2>/dev/null || true)"
  [ "$verdict" = "GO" ] || die_precondition "contract checker failed: verdict=$verdict"
  contract_role="$(extract_file_json_value "$CONTRACT_FILE" "go.required_engine_role" 2>/dev/null || true)"
  [[ -n "$contract_role" ]] || die_precondition "contract has empty required_engine_role"
  [[ "$contract_role" == "verification-author" ]] || die_precondition "contract required_engine_role is '$contract_role' (expected verification-author)"
  jq -e '.deliberate_polarity == true' "$CONTRACT_FILE" >/dev/null && CONTRACT_REQUIRES_POLARITY=1

  STRICT_CONTRACT_RESULT_FIELDS=1
  STRICT_UNIT_ID="$(extract_json_value "$contract_check_json" unit_id 2>/dev/null || true)"
  STRICT_CONTRACT_SHA="$(extract_json_value "$contract_check_json" contract_sha256 2>/dev/null || true)"
  STRICT_SPEC_SHA="$(extract_json_value "$contract_check_json" spec_sha256 2>/dev/null || true)"
  contract_model="$(extract_json_value "$contract_check_json" resolved_engine.model 2>/dev/null || true)"
  contract_runner="$(extract_json_value "$contract_check_json" resolved_engine.runner 2>/dev/null || true)"
  STRICT_GO="$verdict"

  [ -n "$STRICT_UNIT_ID" ] || die_precondition "contract checker returned empty unit_id"
  [ -n "$STRICT_CONTRACT_SHA" ] || die_precondition "contract checker returned empty contract_sha256"
  [ -n "$STRICT_SPEC_SHA" ] || die_precondition "contract checker returned empty spec_sha256"
  [ -n "$contract_model" ] || die_precondition "contract checker returned empty resolved_engine.model"
  [ -n "$contract_runner" ] || die_precondition "contract checker returned empty resolved_engine.runner"

  if [ "$RUNNER_SUPPLIED" -eq 1 ]; then
    [[ "$RUNNER" == "$contract_runner" ]] || die_precondition "caller --runner ($RUNNER) disagrees with checker resolved_engine.runner ($contract_runner)"
  else
    RUNNER="$contract_runner"
  fi
  AUTHOR_PUBLIC_RUNNER="$RUNNER"
  if [ "$MODEL_SUPPLIED" -eq 1 ]; then
    [[ "$MODEL" == "$contract_model" ]] || die_precondition "caller --model ($MODEL) disagrees with checker resolved_engine.model ($contract_model)"
  else
    MODEL="$contract_model"
  fi

  contract_wall_seconds="$(extract_file_json_value "$CONTRACT_FILE" "budget.wall_seconds" 2>/dev/null || true)"
  [ -n "$contract_wall_seconds" ] || die_precondition "contract missing budget.wall_seconds"
  if [ "$TIMEOUT_SUPPLIED" -eq 0 ]; then
    TIMEOUT="${contract_wall_seconds}s"
  else
    normalized_timeout="$(normalize_timeout_seconds "$TIMEOUT" 2>/dev/null || true)"
    [ -n "$normalized_timeout" ] || die_precondition "invalid --timeout value: $TIMEOUT"
    [[ "$normalized_timeout" -eq "$contract_wall_seconds" ]] || die_precondition "caller --timeout ($TIMEOUT) disagrees with contract budget.wall_seconds (${contract_wall_seconds}s)"
  fi

  load_verification_author_contract_config
  EFFORT="$VERIFICATION_AUTHOR_EFFORT"; EFFORT_EXPLICIT=1
  if [ "$ENDPOINT_SUPPLIED" -eq 1 ]; then
    [[ "$ENDPOINT" == "$VERIFICATION_AUTHOR_ENDPOINT" ]] || die_precondition "caller --endpoint ($ENDPOINT) disagrees with verification_author_endpoint ($VERIFICATION_AUTHOR_ENDPOINT)"
  fi
  if [ "$ENDPOINT_SUPPLIED" -eq 0 ]; then
    ENDPOINT="$VERIFICATION_AUTHOR_ENDPOINT"
  fi
}

load_verification_author_contract_config() {
  REVIEW_LOOP_CONFIG="$REPO_ROOT/.claude/review-loop-config.md"
  [[ -r "$REVIEW_LOOP_CONFIG" ]] || die_precondition "config missing at --repo-root/.claude/review-loop-config.md"
  run_review_loop_resolver
  if [[ "$REVIEW_LOOP_JSON_RC" -ne 0 ]]; then
    die_precondition "resolve-review-loop failed"
  fi

  verification_author_present="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_present)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_present in review loop config"
  verification_author_engine="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_engine)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_engine in review loop config"
  verification_author_runner="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_runner)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_runner in review loop config"
  verification_author_effort="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_effort)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_effort in review loop config"
  VERIFICATION_AUTHOR_ENGINE="$verification_author_engine"
  VERIFICATION_AUTHOR_RUNNER="$verification_author_runner"
  VERIFICATION_AUTHOR_EFFORT="$verification_author_effort"
  VERIFICATION_AUTHOR_ENDPOINT="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_endpoint || true)"
  VERIFICATION_AUTHOR_FAMILY="$(extract_json_value "$REVIEW_LOOP_JSON" verification_author_family 2>/dev/null || true)"

  [[ "$verification_author_present" == true ]] || die_precondition "strict contract requires verification_author_present=true"
  [[ -n "$verification_author_engine" ]] || die_precondition "strict contract requires verification_author_engine"
  [[ -n "$verification_author_runner" ]] || die_precondition "strict contract requires verification_author_runner"
  [[ -n "$verification_author_effort" ]] || die_precondition "strict contract requires verification_author_effort"
}

[[ "$STRICT_CONTRACT" -eq 1 && "$CONTRACT_FILE_SUPPLIED" -eq 0 ]] && die_precondition "--strict-contract requires --contract-file"
[[ "$CONTRACT_FILE_SUPPLIED" -eq 1 && "$STRICT_CONTRACT" -eq 0 ]] && die_precondition "--contract-file requires --strict-contract"

if [[ "$STRICT_CONTRACT" -eq 1 ]]; then
  run_strict_contract_preflight
  SELECTION_SOURCE="strict_contract"
else
  check_session_mode_gate
fi

if [[ "$STRICT_ROSTER" -eq 1 ]]; then
  [[ "$RUNNER_SUPPLIED" -eq 0 ]] || die_precondition "manual --runner is not allowed with --strict-roster"
  [[ "$MODEL_SUPPLIED" -eq 0 ]] || die_precondition "manual --model is not allowed with --strict-roster"
  [[ "$EFFORT_SUPPLIED" -eq 0 ]] || die_precondition "manual --effort is not allowed with --strict-roster"
  [[ "$ENDPOINT_SUPPLIED" -eq 0 ]] || die_precondition "manual --endpoint is not allowed with --strict-roster"
  [[ -n "$REPO_ROOT" ]] || die_precondition "--repo-root is required with --strict-roster"
  [[ -d "$REPO_ROOT" ]] || die_precondition "--repo-root must point to an existing directory"
  REPO_ROOT="$(cd "$REPO_ROOT" && pwd -P)"
  REVIEW_LOOP_CONFIG="$REPO_ROOT/.claude/review-loop-config.md"
  [[ -r "$REVIEW_LOOP_CONFIG" ]] || die_precondition "config missing at --repo-root/.claude/review-loop-config.md"
  run_review_loop_resolver
  if [[ "$REVIEW_LOOP_JSON_RC" -ne 0 ]]; then
    die_precondition "resolve-review-loop failed"
  fi

  verification_author_present="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_present)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_present in review loop config"
  verification_author_engine="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_engine)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_engine in review loop config"
  verification_author_runner="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_runner)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_runner in review loop config"
  verification_author_effort="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_effort)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_effort in review loop config"
  verification_author_endpoint="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_endpoint)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_endpoint in review loop config"
  verification_author_family="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field verification_author_family)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid verification_author_family in review loop config"
  implementer_family="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field implementer_family)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid implementer_family in review loop config"
  config_path="$(printf '%s' "$REVIEW_LOOP_JSON" | read_review_loop_field config_path)"; status=$?
  [[ "$status" -eq 0 ]] || die_precondition "missing/invalid config_path in review loop config"

  [[ "$verification_author_present" == true ]] || die_precondition "strict roster requires verification_author_present=true"
  [[ -n "$verification_author_engine" ]] || die_precondition "strict roster requires verification_author_engine"
  [[ -n "$verification_author_runner" ]] || die_precondition "strict roster requires verification_author_runner"
  [[ -n "$verification_author_effort" ]] || die_precondition "strict roster requires verification_author_effort"
  [[ -n "$verification_author_family" ]] || die_precondition "strict roster requires verification_author_family"
  [[ -n "$implementer_family" ]] || die_precondition "strict roster requires implementer_family"
  [[ "$verification_author_family" != unknown ]] || die_precondition "verification_author_family must not be unknown"
  [[ "$implementer_family" != unknown ]] || die_precondition "implementer_family must not be unknown"
  [[ "$verification_author_family" != "$implementer_family" ]] || die_precondition "strict roster requires distinct verification_author_family and implementer_family"
  [[ "$config_path" == "$REVIEW_LOOP_CONFIG" ]] || die_precondition "strict roster requires config_path to equal --repo-root/.claude/review-loop-config.md"
  RUNNER="$verification_author_runner"; status=$?; [[ "$status" -eq 0 ]] || die_precondition "internal failure assigning strict roster runner"
  AUTHOR_PUBLIC_RUNNER="$RUNNER"
  MODEL="$verification_author_engine"; status=$?; [[ "$status" -eq 0 ]] || die_precondition "internal failure assigning strict roster model"
  EFFORT_EXPLICIT=1
  EFFORT="$verification_author_effort"; status=$?; [[ "$status" -eq 0 ]] || die_precondition "internal failure assigning strict roster effort"
  ENDPOINT="$verification_author_endpoint"; status=$?; [[ "$status" -eq 0 ]] || die_precondition "internal failure assigning strict roster endpoint"
  SELECTION_PATH="$REVIEW_LOOP_CONFIG"
  SELECTION_PATH_RESOLVED=1
  VERIFICATION_AUTHOR_ENGINE="$verification_author_engine"
  VERIFICATION_AUTHOR_RUNNER="$verification_author_runner"
  VERIFICATION_AUTHOR_EFFORT="$verification_author_effort"
  VERIFICATION_AUTHOR_ENDPOINT="$verification_author_endpoint"
  VERIFICATION_AUTHOR_FAMILY="$verification_author_family"
fi

# Default quota choice; nonempty runner/model/endpoint (including strict roster tuples) are caller pins.
PACE_CHOICE_JSON=""
_ps_args=(--dispatch --role author)
[ -z "${RUNNER:-}" ] || _ps_args+=(--named-runner "$RUNNER")
[ -z "${MODEL:-}" ] || _ps_args+=(--named-model "$MODEL")
[ -z "${ENDPOINT:-}" ] || _ps_args+=(--named-endpoint "$ENDPOINT")
[ -z "${PROMPT_FILE:-}" ] || _ps_args+=(--prompt-file "$PROMPT_FILE")
_ps_parsed="$(node "$_AUTHOR_SELF_DIR/pace-select.js" "${_ps_args[@]}")" || die_precondition "pace selection refused"
if [ -n "$_ps_parsed" ]; then
  _ps_ep=""
  { IFS= read -r RUNNER; IFS= read -r MODEL; IFS= read -r _ps_ep; IFS= read -r _ps_full; IFS= read -r PACE_CHOICE_JSON; } <<< "$_ps_parsed"
  [ -n "${ENDPOINT:-}" ] || ENDPOINT="$_ps_ep"
fi

[[ -n "$RUNNER" ]] || die_precondition "--runner is required (codex|agy|grok|kimi|cc-shim|anthropic-compatible|claude-native|cursor)"
# --role-kit: refused on every runner but claude-native, validated now (before any spawn).
. "$_AUTHOR_SELF_DIR/lib/role-kit.sh"   # defaults only: no kit leaves ROLE_KIT_TOOLS empty and ROLE_KIT_EXTRA unset-equivalent
if [ -n "$ROLE_KIT_DIR" ]; then
  if [ "$RUNNER" != "kimi" ]; then role_kit_refuse_unless_claude_native "$RUNNER"; fi
  role_kit_refuse_unsupported_role "${AUTOPILOT_DISPATCH_ROLE:-author}"
  if [ "$RUNNER" = "kimi" ]; then
    role_kit_load_kimi "$ROLE_KIT_DIR"
  else
    role_kit_load "$ROLE_KIT_DIR"
  fi
fi
case "$RUNNER" in cc-shim|claude-native) declare -F child_session_mint >/dev/null 2>&1 && child_session_mint hand ;; esac
# Runner support is enforced after the manifest exists, so the refusal can record
# final_status runner_unsupported. An early die here would be precondition_failed
# and would leave no manifest.
# No --model: take the roster default for this runner (routing-table pace.role_models.author.<runner>,
# else pace.unpinned_seats.<runner>.model) — the same table pace-select emits for an unpinned dispatch.
# A runner with no roster entry (cursor, cc-shim, ...) still fails closed below.
if [[ -z "$MODEL" && -n "$RUNNER" ]]; then
  if [[ "$RUNNER" = "agy" ]] && [ "${AUTOPILOT_AGY_POOL_RENAME:-}" != "off" ]; then
    # Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: the agy default is the fleet model pool's
    # runnerDefaults.agy.author (builtin gemini-4-neon-high), never the roster row (a stale
    # seat name). Exam/qualification paths keep the roster behavior.
    MODEL="$(agy_default_model author)"
    [[ -n "$MODEL" ]] || echo "dispatch-author: no --model; agy pool default unavailable" >&2
  else
    MODEL="$(node -e 'const p=require(process.argv[1]).pace()||{};const r=process.argv[2];const m=((p.role_models||{}).author||{})[r]||((p.unpinned_seats||{})[r]||{}).model||"";process.stdout.write(m)' "$_AUTHOR_SELF_DIR/lib/routing-table.js" "$RUNNER" 2>/dev/null || true)"
    [[ -z "$MODEL" ]] || echo "dispatch-author: no --model; using roster default ${RUNNER}/${MODEL}" >&2
  fi
fi
[[ -n "$MODEL" ]] || die_precondition "--model is required"
# Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER: a local endpoint's roster rejects an unknown model name
# with [claude-code:unrecognized_model] and no reason. Check before dispatch; the tool lists the
# accepted names and hints at the endpoint the model actually belongs to.
if [[ "${AUTHOR_PUBLIC_RUNNER:-$RUNNER}" = "local" || "$RUNNER" = "cc-shim" ]] && [[ -n "${ENDPOINT:-}" ]]; then
  _lmn_out="$(node "$_AUTHOR_SELF_DIR/lib/local-model-names.js" check "$ENDPOINT" "$MODEL" 2>&1)" && : \
    || die_precondition "model '$MODEL' is not a name of local endpoint '$ENDPOINT':
$_lmn_out"
fi
if [[ "$RUNNER" = "cursor" ]]; then
  # No family-alias resolution on this rail (that lives only in dispatch-hetero.sh's
  # lib/cursor-model.sh) — --model must already be a full cursor-agent model id. The
  # alias set is a single source of truth (lib/cursor-model.sh's _CURSOR_FAMILIES,
  # via cursor_is_family_alias) rather than restated here as a literal case pattern.
  cursor_is_family_alias "$MODEL" && die_precondition "--model for --runner cursor must be a full cursor-agent model id, not a family alias (got: $MODEL); see cursor-agent --list-models"
fi
[[ -n "$PROMPT_FILE" && -r "$PROMPT_FILE" ]] || die_precondition "--prompt-file is required and must be readable"
# 來源檔在席位記憶目錄或對話紀錄底下（lib/outbound-secret-scan.js privateSourcePath）：不送
# 外部引擎。路徑檢查在參數解析後、啟動引擎之前；命中走既有前置失敗（error 含路徑）。
if [ -n "${PROMPT_FILE:-}" ]; then
  _osp_msg="$(node "$_AUTHOR_SELF_DIR/lib/outbound-secret-scan.js" --source-paths "$PROMPT_FILE" 2>&1 >/dev/null)" \
    || die_precondition "${_osp_msg:-outbound-secret-scan: 來源檔在席位記憶目錄或對話紀錄底下，不送外部引擎：$PROMPT_FILE}"
fi
# PM Console Fleet-Task admission gate (pm-check): REMOVED on PM ruling 2026-12-19
# (01MA7Q5280E081C83MCY7SBA7E) — pure cost per block stats. Ticket-id resolution below
# (resolve-parent) is untouched.
# Cloud stop (01MB8TSM4677F8WTG6DE4C4APH): same destination-based judgment as
# dispatch-hetero.sh, on the resolved seat, before the CN gate and any spawn.
_cloud_stop_msg="$(node "$_AUTHOR_SELF_DIR/lib/route-table.js" check-cloud-stop --runner "$RUNNER" --model "$MODEL" --endpoint "${ENDPOINT:-}" 2>&1 >/dev/null)" \
  || die_precondition "${_cloud_stop_msg:-雲端停派：${RUNNER:-}:${MODEL:-}}"
unset _cloud_stop_msg
# d-1dfcf757 / 01M7E2A1: operator-based cloud gate checks endpoint, workdir and brief before spawn.
_tfg_msg="$(node "$_AUTHOR_SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$RUNNER" --model "$MODEL" --endpoint "${ENDPOINT:-$RUNNER}" --cwd "$(pwd)" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "$PROMPT_FILE" 2>&1 >/dev/null)" \
  || die_precondition "${_tfg_msg:-cn_model_dispatch_barred unknown restricted_operator_unknown_endpoint (01M7E2A1, d-1dfcf757)}"
unset _tfg_msg
case "$EFFORT" in default|low|medium|high|xhigh|max) ;; *) die_precondition "--effort must be default|low|medium|high|xhigh|max" ;; esac
# `default` = no effort sent, the endpoint default runs. Only a runner whose effort is optional can honour that;
# a runner that consumes --effort would be handed the literal word "default".
if [ "$EFFORT" = "default" ]; then
  case "$RUNNER" in
    anthropic-compatible|cc-shim|claude-native|kimi|opencode) ;;
    *) die_precondition "--effort default (no effort sent) is only for runners whose effort is optional (anthropic-compatible|cc-shim|claude-native|kimi|opencode); runner '$RUNNER' takes an explicit effort" ;;
  esac
fi
# claude CLI (cc-shim / claude-native) takes --effort low|medium|high|xhigh|max (claude 2.1.299 --help); the enum
# check above already rejects anything else, so no value is ever silently remapped. It is forwarded ONLY when the
# caller (or a strict roster) explicitly set EFFORT, except for the cc-shim model defaults below.
# The script default xhigh is not a seat decision; explicit `default` sends nothing.
CLAUDE_EFFORT_ARG=""
if [ "$EFFORT_EXPLICIT" -eq 1 ] && [ "$EFFORT" != "default" ]; then
  CLAUDE_EFFORT_ARG="$EFFORT"
elif [ "$EFFORT_EXPLICIT" -eq 0 ] && [ "$RUNNER" = "cc-shim" ]; then
  # Model-specific defaults come from the model table (lib/model-params.js);
  # an empty result keeps the CLI default. The CLI prints the builtin effort
  # when the table is unreadable, so qwen-local keeps medium there.
  _ccshim_effort="$(node "$_AUTHOR_SELF_DIR/lib/model-params.js" effort --model "$MODEL" --endpoint "$ENDPOINT" 2>/dev/null || true)"
  [ -n "$_ccshim_effort" ] && CLAUDE_EFFORT_ARG="$_ccshim_effort"
  unset _ccshim_effort
fi
# kimi has no effort flag: kimi-code reads KIMI_MODEL_THINKING_EFFORT (low|high|max), and without it runs
# config.toml's default_effort (max) whatever tier the seat declares (peer report 2026-10-24: 21 exam requests
# for a `high` seat all went out as max). Sent only for an EXPLICIT --effort (the xhigh script default is not a
# seat decision); `default` sends nothing; a value kimi does not offer fails closed rather than being remapped.
# The variable is unset first so an ambient value can never stand in for the seat's tier.
if [ "$RUNNER" = "kimi" ]; then
  unset KIMI_MODEL_THINKING_EFFORT
  KIMI_EFFORT_SEND=""
  if [ "$EFFORT_EXPLICIT" -eq 1 ] && [ "$EFFORT" != "default" ]; then
    case "$EFFORT" in
      low|high|max) KIMI_EFFORT_SEND="$EFFORT"; export KIMI_MODEL_THINKING_EFFORT="$EFFORT" ;;
      *) die_precondition "--effort $EFFORT is not offered by kimi (low|high|max only); use one of those or --effort default" ;;
    esac
  fi
fi


# Brief text is not scanned for mount/unshare words (PM 01M9FVAH9G): only the actual mount containment mode
# (WORKER_MOUNT_MODE=refuse, checked below and at spawn) refuses.
# Mount isolation (01M7E4JC): refuse BEFORE any runner process spawns. anthropic-compatible is exempt: it is an in-process
# HTTPS client (scripts/dispatch-anthropic-review.js has no child_process), so no model-driven process exists to wrap.
if [[ "$RUNNER" = "agy" && "$WORKER_MOUNT_MODE" = "refuse" ]]; then
  worker_mount_isolation_require || true   # prints the stderr line
  die_precondition "$WORKER_MOUNT_REFUSE_LINE"
fi

if [ "$RUNNER" = "agy" ]; then
  AGY_BIN="$(runner_bin_fallback "${BIN:-agy}")"
  command -v "$AGY_BIN" >/dev/null 2>&1 || die_precondition "agy binary not found: $AGY_BIN"
  # Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: the fleet model pool renames a configured agy
  # seat (carbon/argon/hydrogen/flash -> live id) before it is used — before the alias
  # resolution below and before the first usage record (the ledger row carries the renamed
  # name). Effort is recomputed from the renamed id unless the caller pinned --effort.
  # Exam/qualification paths (AUTOPILOT_AGY_POOL_RENAME=off) may name old models: never rename.
  if [ "${AUTOPILOT_AGY_POOL_RENAME:-}" != "off" ] && [ -n "$MODEL" ]; then
    MODEL="$(agy_rename_model "$MODEL")"
    [ "$EFFORT_EXPLICIT" -eq 1 ] || EFFORT="$(agy_effort_for_model "$MODEL" "$EFFORT")"
  fi
  # `|| die` in the PARENT — the resolver never dies inside `$( )` (a die there would be
  # captured into MODEL instead of exiting).
  MODEL="$(agy_resolve_model_alias "$MODEL" "$AGY_BIN" "$EFFORT")" \
    || die_precondition "$MODEL"
  command -v bwrap >/dev/null 2>&1 \
    || die_precondition "agy verification-author requires bwrap filesystem/process isolation"
fi

KIMI_VIA_BROKER=0
if [ "$RUNNER" = "kimi" ] && [ "${AUTOPILOT_KIMI_LOCAL_ALLOW:-}" != "1" ]; then
  # Default kimi seat is the shared broker (the local CLI is stopped, see kimi-local-stop.js,
  # which stays untouched). AUTOPILOT_KIMI_LOCAL_ALLOW=1 is the fixture seam for the local CLI.
  KIMI_VIA_BROKER=1
  command -v node >/dev/null 2>&1 || die_precondition "node binary not found (required for kimi broker)"
  command -v git >/dev/null 2>&1 || die_precondition "git binary not found (required for kimi broker)"
  # Refuse before cursor-broker-run.js mkdir's the shared work root. A missing socket must
  # not touch /srv/kimi-work and must not fall through to the local CLI.
  _kimi_avail_rc=0
  node "$_AUTHOR_SELF_DIR/lib/cursor-broker-client.js" available kimi >/dev/null 2>&1 || _kimi_avail_rc=$?
  if [ "$_kimi_avail_rc" -ne 0 ]; then
    die_precondition "kimi broker unavailable (local kimi CLI remains stopped)"
  fi
  KIMI_BROKER_JS="$_AUTHOR_SELF_DIR/lib/cursor-broker-run.js"
  [[ -r "$KIMI_BROKER_JS" ]] || die_precondition "cursor-broker-run.js not found beside dispatch-author.sh"
elif [ "$RUNNER" = "kimi" ]; then
  _kimi_stop="$(node "$_AUTHOR_SELF_DIR/lib/kimi-local-stop.js" check 2>&1)" || die_precondition "$_kimi_stop"
  KIMI_BIN="$(runner_bin_fallback "${BIN:-kimi}")"
  command -v "$KIMI_BIN" >/dev/null 2>&1 || die_precondition "kimi binary not found: $KIMI_BIN"
  # The adapter (src/runners/kimi.js) spawns `kimi` by name. When the fallback found it off PATH
  # (~/.kimi-code/bin), append that one directory so the adapter finds the same binary this check did.
  case "$KIMI_BIN" in /*) PATH="$PATH:$(dirname "$KIMI_BIN")" ;; esac
  KIMI_JS="$(cd "$(dirname "$0")" && pwd)/dispatch-author-kimi.js"
  [[ -r "$KIMI_JS" ]] || die_precondition "dispatch-author-kimi.js not found beside dispatch-author.sh"
fi

if [[ -n "${AUTOPILOT_SETTLE_MS:-}" && ! "$AUTOPILOT_SETTLE_MS" =~ ^[0-9]+$ ]]; then
  die_precondition "AUTOPILOT_SETTLE_MS must be an integer millisecond value (got: $AUTOPILOT_SETTLE_MS)"
fi

# R1 detach: when ledger coords are supplied and detach is on (default), re-run this dispatch
# INLINE inside a kill-surviving setsid session and relay its durable result. Byte-identical
# inline behavior when no coords / DISPATCH_DETACH=0. NEVER returns when it engages.
dispatch_detach_supervise "$0" "$LEDGER" "$RUN_ID" "$STAGE" "$_AUTHOR_SELF_DIR" -- "${ORIG_ARGS[@]}"

# The explicit non-strict path historically left REPO_ROOT empty and therefore
# skipped identity containment. Resolve it mechanically from the caller's Git
# context; scratch/non-repository callers remain read-only and uncontained.
AUTHOR_REPO_ROOT_EXPLICIT="$REPO_ROOT" # the operator's --repo-root (before the cwd fallback below); manifest repo_identity_source
if [ -z "$REPO_ROOT" ]; then
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$REPO_ROOT" ]; then
    REPO_ROOT="$(cd "$REPO_ROOT" && pwd -P)"
  fi
fi

if [ "$CONTRACT_REQUIRES_POLARITY" -eq 1 ]; then REQUIRE_POLARITY_RECEIPT=1; fi
if [ "$REQUIRE_POLARITY_RECEIPT" -eq 1 ] || [ -n "$POLARITY_RECEIPT" ]; then
  validate_polarity_receipt
fi

EP_URL=""; EP_TOKEN_ENV=""; EP_TRANSPORT=""; CCSHIM_TOKENLESS=0; ANTHROPIC_TOKEN_ENV=""
if [[ -n "$ENDPOINT" ]]; then
  case "$RUNNER" in
    cc-shim|anthropic-compatible) ;;
    *) die_precondition "--endpoint applies only to --runner anthropic-compatible or cc-shim (got: $RUNNER)" ;;
  esac
  # One shared resolution path (lib/endpoint-resolve.sh): endpoints-env load + token-file read +
  # resolve-endpoint.sh, stderr-discarded, as this rail always did. The file-token VALUE stays in
  # $_cc_file_token (a shell variable, never exported); the resolver only ever sees the literal
  # placeholder under AUTOPILOT_ENDPOINT_<NAME>_TOKEN, exactly as before. The lib returns 0 for a
  # completed call (ready OR not-ready); only a file-credential / lib failure returns non-zero.
  # shellcheck source=/dev/null
  . "$_AUTHOR_SELF_DIR/lib/endpoint-resolve.sh" || true
  _ep_json=""; _ep_rc=1
  # Only the cc-shim child is handed the file token; anthropic-compatible resolves on the
  # endpoint's own _TOKEN alone (a _TOKEN_FILE must not mark that runner ready).
  _ep_args=("$ENDPOINT"); [[ "$RUNNER" = cc-shim ]] && _ep_args+=(--with-file-token)
  if endpoint_resolve_named "${_ep_args[@]}"; then
    _ep_json="$endpoint_resolve_json"; _ep_rc="$endpoint_resolve_rc"
    _cc_file_token="$endpoint_resolve_file_token"
  else
    # Failures of the endpoint's own file-credential step keep their historical messages (with the
    # hint appended, 01M9K9EM79K96S5PTNVZQ6WQER); anything else keeps the lib's message, which
    # already ends with a "hint: ..." line (var NAMES only, never values).
    if [[ "$RUNNER" = cc-shim ]]; then
      case "$endpoint_resolve_error_kind" in
        token_missing)  die_precondition "缺權杖 $(printf '%s' "$endpoint_resolve_error" | sed -n 's/.*\(hint: .*\)/\1/p')" ;;
        token_file_perm) die_precondition "權杖檔權限過寬／讀不到 $(printf '%s' "$endpoint_resolve_error" | sed -n 's/.*\(hint: .*\)/\1/p')" ;;
      esac
    fi
    [ -n "$endpoint_resolve_error" ] || endpoint_resolve_error="endpoint '$ENDPOINT' did not resolve"
    die_precondition "$endpoint_resolve_error"
  fi
  # lib/local-sandbox-endpoint.sh loads whenever an endpoint resolved, not only for the
  # tokenless branch: the listed-endpoint x-lane resolution below consults
  # local_sandbox_endpoint_listed on every cc-shim dispatch (Fleet 01MAKTWEPZ85GNT0Z1P04M7VP0).
  . "$_AUTHOR_SELF_DIR/lib/local-sandbox-endpoint.sh"
  if [[ "$RUNNER" = "cc-shim" && "$_ep_json" == *'"token_present":false,'* ]]; then
    local_sandbox_endpoint_no_token "$ENDPOINT" || die_precondition "endpoint $ENDPOINT 在這個帳號沒有權杖（token_present=false），不是模型名問題；請向 hangar 申請該端點權杖"
  fi
  [ "$_ep_rc" -eq 0 ] || die_precondition "--endpoint '$ENDPOINT' not ready: $(printf '%s' "$_ep_json" | sed -n 's/.*\("missing":\[[^]]*\]\).*/\1/p')"
  EP_URL="$(printf '%s' "$_ep_json" | sed -n 's/.*"base_url":"\([^"]*\)".*/\1/p')"
  EP_TOKEN_ENV="$(printf '%s' "$_ep_json" | sed -n 's/.*"token_env":"\([^"]*\)".*/\1/p')"
  EP_TRANSPORT="$(printf '%s' "$_ep_json" | sed -n 's/.*"transport_security":"\([^"]*\)".*/\1/p')"
  # fail closed if extraction yielded nothing — a ready endpoint with an unparseable base_url
  # must NOT silently fall through to the raw-env base-url/token path below (R6).
  { [[ -n "$EP_URL" ]] && [[ -n "$EP_TOKEN_ENV" ]]; } || die_precondition "--endpoint '$ENDPOINT' resolved an empty base_url/token_env"
  if [[ "$RUNNER" = "cc-shim" ]]; then
    case "$EP_URL" in
      */v1|*/v1/)
        _ep_error="--endpoint '$ENDPOINT' base_url ends with /v1 ($EP_URL); the claude CLI appends /v1/messages itself, so this would call /v1/v1/messages and fail as unrecognized_model. Set AUTOPILOT_ENDPOINT_${ENDPOINT^^}_URL without the trailing /v1."
        printf '%s\n' "$_ep_error" >&2
        die_precondition "$_ep_error" ;;
    esac
    set +x
    export ANTHROPIC_BASE_URL="$EP_URL"
    ANTHROPIC_AUTH_TOKEN="${!EP_TOKEN_ENV:-$_cc_file_token}"
    if [ "$RUNNER" = cc-shim ]; then export -n ANTHROPIC_AUTH_TOKEN; else export ANTHROPIC_AUTH_TOKEN; fi
    # Tokenless local endpoint (same condition as dispatch-hetero CCSHIM_TOKENLESS): the endpoint
    # resolved to a loopback/plaintext-private base_url and carries no bearer. The child is launched
    # with that ANTHROPIC_BASE_URL and a placeholder bearer, and CLAUDE_CODE_OAUTH_TOKEN is unset, so
    # the token-seat guard is skipped ONLY when CCSHIM_TOKENLESS=1 AND an endpoint resolved.
    if [[ -z "$ANTHROPIC_AUTH_TOKEN" && "$_ep_json" == *'"token_present":false,'* \
          && ( "$EP_TRANSPORT" = "plaintext_private" || "$EP_TRANSPORT" = "loopback" ) ]]; then
      CCSHIM_TOKENLESS=1
    fi
  elif [[ "$RUNNER" = "anthropic-compatible" ]]; then
    ANTHROPIC_BASE_URL="$EP_URL"
    ANTHROPIC_TOKEN_ENV="$EP_TOKEN_ENV"
  fi
  # 01MAY3M5MHDSBVBNB6X6K65ZMS — RECORD ONLY, never blocks. A local gateway can name a stand-in
  # behind the requested model, and the gateway response header x-backend is the only trustworthy
  # signal of which backend answered (served_model comes from the executor's own transcript).
  # cc-shim makes the HTTP call inside a subprocess, so the header is unreachable from here: route
  # the child through the per-dispatch loopback relay, which records it. The endpoint URL stays the
  # recorded one; only the child env sees the relay. A failed start leaves the header unobtainable
  # and the result records x_backend null — the implementer rail records that, it does not refuse.
  _AUTHOR_RELAY_BASE_URL=""
  _AUTHOR_ORIG_BASE_URL="${ANTHROPIC_BASE_URL:-}"
  if [[ "$RUNNER" = "cc-shim" && -n "$ENDPOINT" ]] && local_sandbox_endpoint_listed "$ENDPOINT" 2>/dev/null; then
    AUTHOR_X_BACKEND_ATTEMPTED=1
    # shellcheck source=lib/local-gateway-relay.sh
    . "$_AUTHOR_SELF_DIR/lib/local-gateway-relay.sh"
    if local_gateway_relay_start "${ANTHROPIC_BASE_URL:-}"; then
      _AUTHOR_RELAY_BASE_URL="$LGW_RELAY_URL"
      export ANTHROPIC_BASE_URL="$_AUTHOR_RELAY_BASE_URL"
    fi
  fi
  unset _ep_json
fi

# ── listed-endpoint lane identity (Fleet 01MAKTWEPZ85GNT0Z1P04M7VP0) ─────────
# A cc-shim dispatch to a listed local endpoint authenticates by x-lane, the same
# construction as dispatch-hetero.sh and dispatch-review.sh. resolve_local_lane runs
# HERE, while PROMPT_FILE is still the caller's brief, so a `Lane:` header line is
# read from the same bytes hetero reads — the prompt wrapper below replaces the file
# later. Cloud (unlisted) endpoints resolve no lane and send no x-lane.
# local_lane_refusal_name <endpoint> — the model-family name the keyless refusal
# shows (qwen4_35b_local ships as "Qwen4"): the endpoint's first registered model up
# to its first separator, first letter upper-cased; the endpoint name when the
# registry is silent. Field names only — a refusal never quotes a token value.
local_lane_refusal_name() {
  node -e '
const fs = require("fs");
let name = "";
try {
  const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const key = Object.keys(doc.endpoints || {}).find((k) => String(k).toLowerCase() === String(process.argv[2]).toLowerCase());
  const m = key && (doc.endpoints[key].models || [])[0];
  if (typeof m === "string" && m.length) {
    const seg = String(m).split(/[-. _]/)[0] || "";
    if (seg) name = seg.charAt(0).toUpperCase() + seg.slice(1);
  }
} catch (_) {}
if (!name) name = String(process.argv[2] || "");
process.stdout.write(name);
' "$_AUTHOR_SELF_DIR/lib/local-sandbox-endpoints.json" "$1"
}
LOCAL_LANE=""
if [[ "$RUNNER" = "cc-shim" && -n "$ENDPOINT" ]] && local_sandbox_endpoint_listed "$ENDPOINT"; then
  resolve_local_lane
fi
# Keyless dispatch to a listed local endpoint: the gateway accepts x-lane only from
# hosts on its allowlist (hangar ADR 0034), which this host cannot see locally — ask
# the gateway itself with one endpoint_preprobe (GET <base>/models, 2 s cap) carrying
# the resolved lane. Stop ONLY on a 401/403 answer: a key, the probe off
# (AUTOPILOT_ENDPOINT_PREPROBE=off), a probe timeout, an unreachable endpoint, a 5xx,
# a 429 and an unlisted model all dispatch exactly as before, so an account that
# works today is never blocked by this check.
if [[ "$RUNNER" = "cc-shim" && -n "$ENDPOINT" && "${CCSHIM_TOKENLESS:-0}" -eq 1 ]] \
  && local_sandbox_endpoint_listed "$ENDPOINT"; then
  endpoint_preprobe "$ENDPOINT" "$MODEL"
  case "${PROBE_STATUS:-}" in
    401|403)
      die_precondition "這個帳號沒有 $(local_lane_refusal_name "$ENDPOINT") 金鑰，閘道也不接受這台主機的席名（x-lane）；請找 hangar 處理"
      ;;
  esac
fi

timeout_to_ms() {
  local t="$1"
  if [[ "$t" =~ ^([0-9]+)m$ ]]; then printf '%s' "$(( ${BASH_REMATCH[1]} * 60000 ))"; return; fi
  if [[ "$t" =~ ^([0-9]+)s$ ]]; then printf '%s' "$(( ${BASH_REMATCH[1]} * 1000 ))"; return; fi
  if [[ "$t" =~ ^[0-9]+$ ]]; then printf '%s' "$t"; return; fi
  return 1
}

# Author logs live under the existing dispatch-runs directory in author-logs/ and are capped to
# the newest 200 named files when residue.tmp_prune is on;
# only this rail's own dispatch-author-log-XXXXXX format is ever pruned, and default off.
# The sweep itself is the shared rail sweeper (lib/repo-identity.sh, Fleet-Task
# 01MAEJYRZ78J2R6PKNBTW3730B): same newest-200 cap, same config gate — this wrapper only
# pins the author-log name so the call site below is unchanged.
AUTHOR_LOG_DIR=""
prune_author_logs() {
  declare -F prune_dispatch_run_logs >/dev/null 2>&1 || return 0
  prune_dispatch_run_logs "$1" 'dispatch-author-log-??????' '^dispatch-author-log-[A-Za-z0-9]{6}$' 0 200 tmp_prune
}
RAW_LOG=""
_author_runs_dir=""
if declare -F runs_dir_ensure >/dev/null 2>&1 && runs_dir_ensure; then
  _author_runs_dir="${RUNS_DIR_ENSURED%/}"
elif [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ] && [ ! -L "$AUTOPILOT_DISPATCH_RUNS_DIR" ] \
     && { [ -d "$AUTOPILOT_DISPATCH_RUNS_DIR" ] || [ ! -e "$AUTOPILOT_DISPATCH_RUNS_DIR" ]; } \
     && mkdir -p -- "$AUTOPILOT_DISPATCH_RUNS_DIR" 2>/dev/null; then
  # Explicit caller-selected runs dir (the resolver path itself): usable as the log location even
  # when the strict manifest-directory check refuses an ancestor it did not create (e.g. sandbox).
  _author_runs_dir="${AUTOPILOT_DISPATCH_RUNS_DIR%/}"
fi
if [ -n "$_author_runs_dir" ]; then
  _author_log_dir="${_author_runs_dir}/author-logs"
  if mkdir -p -- "$_author_log_dir" 2>/dev/null && [ -d "$_author_log_dir" ] && [ ! -L "$_author_log_dir" ] && [ -w "$_author_log_dir" ]; then
    AUTHOR_LOG_DIR="$_author_log_dir"
    RAW_LOG="$(mktemp "$AUTHOR_LOG_DIR/dispatch-author-log-XXXXXX" 2>/dev/null || true)"
    [ -n "$RAW_LOG" ] && prune_author_logs "$AUTHOR_LOG_DIR"
  fi
  unset _author_log_dir
fi
unset _author_runs_dir
if [ -z "${RAW_LOG:-}" ]; then
  RAW_LOG="$(mktemp -t dispatch-author-log-XXXXXX)" || { echo "dispatch-author: could not create the raw log" >&2; exit 2; }
fi

# ── mid-run observability ────────────────────────────────────────────────────
# Until v2.34.21 this rail was fire-and-forget: the run's identity surfaced only in
# the FINAL JSON, so nothing could locate, watch or liveness-probe an author run
# in flight. dispatch-hetero.sh and dispatch-review.sh already emit a START-time
# manifest that scripts/dispatch-status.js consumes (--run / --list / --stall-secs);
# this mirrors it. It matters twice over, because dispatch-plan-review.js spawns THIS
# script once per seat — so plan review was unobservable for the same reason.
# Trust boundary is unchanged: scheduling telemetry only, never a verdict input,
# never worker self-report.
AUTHOR_RUN_ID="${RUN_ID:-}"
[ -n "$AUTHOR_RUN_ID" ] || AUTHOR_RUN_ID="author-$(date +%s)-$$"
PROMPT_FILE_ORIG="${PROMPT_FILE_ORIG:-$PROMPT_FILE}"
AUTHOR_FLEET_TASK_ID="$(node "$_AUTHOR_SELF_DIR/lib/fleet-task-ref.js" resolve-parent ${FLEET_TASK_ARG:+--fleet-task "$FLEET_TASK_ARG"} --prompt-file "${PROMPT_FILE_ORIG:-$PROMPT_FILE}" 2>/dev/null || true)"
declare -F dispatch_export_attribution >/dev/null 2>&1 && dispatch_export_attribution "${PROMPT_FILE_ORIG:-$PROMPT_FILE}" # child cost rows inherit lane + fleet task
[ -z "${AUTHOR_FLEET_TASK_ID:-}" ] || export AUTOPILOT_FLEET_TASK="$AUTHOR_FLEET_TASK_ID"
# Every dispatch records a size (task 01MASSMV6GZ231ZP3GB69SF3RZ): the task book first
# (the brief header the resolver reads), then the task ticket; when neither names one the
# record says "unknown" with one stderr line. The dispatch is never blocked by it.
DISPATCH_SIZE_VALUE=""
if declare -F dispatch_size_value >/dev/null 2>&1; then
  DISPATCH_SIZE_VALUE="$(dispatch_size_value "${PROMPT_FILE_ORIG:-$PROMPT_FILE}")"
fi
if [ -z "${DISPATCH_SIZE_VALUE:-}" ] && declare -F dispatch_task_size >/dev/null 2>&1; then
  DISPATCH_SIZE_VALUE="$(dispatch_task_size "${AUTHOR_FLEET_TASK_ID:-}")"
fi
if [ -z "${DISPATCH_SIZE_VALUE:-}" ]; then
  DISPATCH_SIZE_VALUE="unknown"
  printf '%s\n' "dispatch-author: no size from the task book or the task ticket; recording size=unknown" >&2
fi
# Lineage — same env names as dispatch-hetero.sh. parent/root JSON null and depth 0
# when the corresponding env is unexported; with a parent, root falls back to parent.
LINEAGE_PARENT="${AUTOPILOT_PARENT_RUN_ID:-}"
LINEAGE_ROOT=""
LINEAGE_DEPTH=0
if [ -n "${AUTOPILOT_PARENT_RUN_ID:-}" ]; then
  LINEAGE_PARENT="${AUTOPILOT_PARENT_RUN_ID}"
  LINEAGE_ROOT="${AUTOPILOT_ROOT_RUN_ID:-$LINEAGE_PARENT}"
  LINEAGE_DEPTH="${AUTOPILOT_DISPATCH_DEPTH:-1}"
  case "$LINEAGE_DEPTH" in *[!0-9]*|"") LINEAGE_DEPTH=1 ;; esac
  if [ "${#LINEAGE_DEPTH}" -gt 7 ]; then
    LINEAGE_DEPTH=1
  elif [ "$((10#$LINEAGE_DEPTH))" -eq 0 ] \
      || [ "$((10#$LINEAGE_DEPTH))" -gt 1000000 ]; then
    LINEAGE_DEPTH=1
  fi
else
  LINEAGE_ROOT="$AUTHOR_RUN_ID"
  # Job root (mods P1W W1f): no parent and no explicit ROOT env => adopt the session marker's job
  # root so ad-hoc dispatches from one session share one root. ROOT-without-parent
  # (campaign / rehydration re-attach) is deliberately left on the old behaviour.
  if [ -z "${AUTOPILOT_ROOT_RUN_ID:-}" ]; then
    _job_root="$(node "$_AUTHOR_SELF_DIR/session-mode.js" root 2>/dev/null | head -n1 || true)"
    case "$_job_root" in ""|*[!A-Za-z0-9._-]*) ;; *) LINEAGE_ROOT="$_job_root" ;; esac
    unset _job_root
  fi
  LINEAGE_DEPTH=0
fi
# The job-root lookup above was this rail's only legitimate read of the caller's explicit session
# binding. Every runner launched below is a CHILD session: scrub the variable so it cannot make
# session-mode.js getSessionId() resolve to the parent's id and overwrite the parent's marker.
# 3b: resolve the parent id handed to every child BEFORE the scrub below.
declare -F child_session_pin >/dev/null 2>&1 && child_session_pin "$_AUTHOR_SELF_DIR" 2>/dev/null || true
unset AUTOPILOT_SESSION_ID
[ -n "$LINEAGE_PARENT" ] && LINEAGE_PARENT="$(printf '%s' "$LINEAGE_PARENT" | tr -c 'A-Za-z0-9._-' '-')"
[ -n "$LINEAGE_ROOT" ] && LINEAGE_ROOT="$(printf '%s' "$LINEAGE_ROOT" | tr -c 'A-Za-z0-9._-' '-')"
LINEAGE_DEPTH=$((10#$LINEAGE_DEPTH))
AUTHOR_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
AUTHOR_STARTED_EPOCH="$(date +%s)"
AUTHOR_MANIFEST_FILE=""
AUTHOR_MANIFEST_ENDED=""
AUTHOR_MANIFEST_ENDED_EPOCH=""
AUTHOR_FINAL_STATUS=""
write_author_manifest() {
  [ "${AUTOPILOT_DISPATCH_MANIFEST:-1}" = "0" ] && return 0
  # BL-0336: the runs directory comes from scripts/lib/runtime-paths.js; unusable => no manifest, one stderr line, the run is unaffected
  declare -F runs_dir_ensure >/dev/null 2>&1 || return 0
  runs_dir_ensure || return 0
  local dir="$RUNS_DIR_ENSURED"
  local safe_id; safe_id="$(printf '%s' "$AUTHOR_RUN_ID" | tr -c 'A-Za-z0-9._-' '-')"
  AUTHOR_MANIFEST_FILE="$dir/${safe_id}.manifest.json"
  local tmp="$AUTHOR_MANIFEST_FILE.tmp.$$"
  # log_format is dispatcher-DECLARED, never content-sniffed, so an authored payload
  # containing JSON lines can never self-report telemetry (same rule as dispatch-review).
  local log_format="plain" aux_json="null"
  if [ "${CODEX_TRANSPORT:-0}" = "1" ]; then
    log_format="codex-chrome"
    [ -n "${CODEX_STDERR:-}" ] && aux_json="\"$(json_escape "$CODEX_STDERR")\""
  fi
  local ledger_json="null"; [ -n "${LEDGER:-}" ] && ledger_json="\"$(json_escape "$LEDGER")\""
  local stage_json="null"; [ -n "${STAGE:-}" ] && stage_json="\"$(json_escape "$STAGE")\""
  local ended_json="null" endep_json="null"
  if [ -n "$AUTHOR_MANIFEST_ENDED" ]; then
    ended_json="\"$AUTHOR_MANIFEST_ENDED\""
    endep_json="${AUTHOR_MANIFEST_ENDED_EPOCH:-null}"
  fi
  local final_json="null"
  [ -n "$AUTHOR_FINAL_STATUS" ] && final_json="\"$(json_escape "$AUTHOR_FINAL_STATUS")\""
  local parent_json="null"; [ -n "${LINEAGE_PARENT:-}" ] && parent_json="\"$(json_escape "$LINEAGE_PARENT")\""
  local root_json="null"; [ -n "${LINEAGE_ROOT:-}" ] && root_json="\"$(json_escape "$LINEAGE_ROOT")\""
  # Caller-stamped role (BL-0149): plan review drives this script for its reviewer seats, which are not authors. Token-only, else "author".
  local role_tok="author"
  case "${AUTOPILOT_DISPATCH_ROLE:-}" in ""|[!a-z]*|*[!a-z0-9-]*) ;; *) role_tok="$AUTOPILOT_DISPATCH_ROLE" ;; esac
  local depth_json="${LINEAGE_DEPTH:-0}"; case "$depth_json" in *[!0-9]*|"") depth_json=0 ;; esac; depth_json=$((10#$depth_json))
  # repo_identity (mods P1a R1): explicit --repo-root wins, else the cwd's toplevel.
  if declare -F repo_identity_resolve_fields >/dev/null 2>&1; then repo_identity_resolve_fields "${AUTHOR_REPO_ROOT_EXPLICIT:-}" "" || true; fi
  [ -n "${REPO_IDENTITY_FIELDS:-}" ] || REPO_IDENTITY_FIELDS='"repo_identity": null, "repo_identity_source": null'
  local _rk_ident="$REPO_IDENTITY_FIELDS, \"mount_containment\": \"$(worker_mount_manifest_value)\""
  [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ] && _rk_ident="$_rk_ident, \"role_kit\": $ROLE_KIT_JSON"
  [ -n "${PACE_CHOICE_JSON:-}" ] && _rk_ident="$_rk_ident, \"pace_choice\": $PACE_CHOICE_JSON"
  declare -F dispatch_attr_fields >/dev/null 2>&1 && _rk_ident="$_rk_ident$(dispatch_attr_fields "${PROMPT_FILE_ORIG:-$PROMPT_FILE}" "${AUTHOR_PUBLIC_RUNNER:-$RUNNER}" "${ENDPOINT:-}" "" "" "${DISPATCH_SIZE_VALUE:-}")"
  [[ "${LOCAL_RUNNER:-0}" -eq 1 ]] && _rk_ident="$_rk_ident, \"resolved_runner\": \"cc-shim\""
  # knowledge_lookup (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ): the one-line verdict the
  # attach tool printed (attached / engine_not_allowed / scan_hit / timeout / too_large /
  # error / absent / content_fixed), null when the tool never ran. Same field, same shape
  # as dispatch-hetero.sh's manifest.
  _rk_ident="$_rk_ident, \"knowledge_lookup\": ${KNOWLEDGE_LOOKUP_MANIFEST_JSON:-null}"
  local transport_json="null" backend_json=""
  [ -n "${AUTHOR_BACKEND_ERROR:-}" ] && backend_json=", \"backend_error\": \"$(json_escape "$AUTHOR_BACKEND_ERROR")\""
  case "${AUTHOR_TRANSPORT_STATUS:-}" in
    quota|idle_timeout|hard_timeout|exit_failure|timeout|outbound_secret)
      transport_json="\"$(json_escape "$AUTHOR_TRANSPORT_STATUS")\"" ;;
  esac
  {
    printf '{ "schema": 1, "run_id": "%s", "role": "%s", "allow_narrative": null, "runner": "%s", "model": "%s", "branch": null, "base": null, "base_sha": null, "worktree": null, "lock_path": null, "log_path": "%s", "log_format": "%s", "aux_log": %s, "pid": %s, "scope_unit": null, "containment_planned": "scratch", "started_at": "%s", "started_epoch": %s, "prompt_file": "%s", "lane": %s, "diff_file": null, "ledger": %s, "stage": %s, "ended_at": %s, "ended_epoch": %s, "final_status": %s, "parent_run_id": %s, "root_run_id": %s, "depth": %s, %s, "session_id": %s, "child_session_id": %s, "child_transcript": %s, "transport_status": %s%s }\n' \
      "$(json_escape "$AUTHOR_RUN_ID")" "$role_tok" "$(json_escape "${AUTHOR_PUBLIC_RUNNER:-$RUNNER}")" "$(json_escape "$MODEL")" \
      "$(json_escape "$RAW_LOG")" "$log_format" "$aux_json" "$$" \
      "$AUTHOR_STARTED_AT" "$AUTHOR_STARTED_EPOCH" \
      "$(json_escape "${PROMPT_FILE_ORIG:-$PROMPT_FILE}")" \
      "$(declare -F dispatch_lane_json >/dev/null 2>&1 && dispatch_lane_json "${PROMPT_FILE_ORIG:-$PROMPT_FILE}" || printf null)" \
      "$ledger_json" "$stage_json" "$ended_json" "$endep_json" "$final_json" \
      "$parent_json" "$root_json" "$depth_json" "$_rk_ident" \
      "$(declare -F manifest_session_id_json >/dev/null 2>&1 && manifest_session_id_json || printf null)" \
      "$(declare -F manifest_child_session_json >/dev/null 2>&1 && manifest_child_session_json || printf null)" \
      "$(declare -F manifest_child_transcript_json >/dev/null 2>&1 && manifest_child_transcript_json || printf null)" \
      "$transport_json" "$backend_json" > "$tmp"
  } 2>/dev/null && mv -f "$tmp" "$AUTHOR_MANIFEST_FILE" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  return 0
}
author_manifest_finalize() {
  [ -n "$AUTHOR_MANIFEST_FILE" ] || return 0
  AUTHOR_MANIFEST_ENDED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  AUTHOR_MANIFEST_ENDED_EPOCH="$(date +%s)"
  if [ -n "${AUTHOR_STARTED_EPOCH:-}" ] && [ "$AUTHOR_MANIFEST_ENDED_EPOCH" -le "$AUTHOR_STARTED_EPOCH" ]; then
    AUTHOR_MANIFEST_ENDED_EPOCH="$((AUTHOR_STARTED_EPOCH + 1))"
    # BL-0486: derive UTC from the clamped epoch via the node runtime this script
    # already requires — `date -d` is GNU-only, node's toISOString is UTC and
    # always renders the fixed YYYY-MM-DDTHH:mm:ssZ form.
    AUTHOR_MANIFEST_ENDED="$(node -e 'console.log(new Date(Number(process.argv[1]) * 1000).toISOString().replace(/\.000Z$/, "Z"))' "$AUTHOR_MANIFEST_ENDED_EPOCH")"
  fi
  write_author_manifest
}
write_author_manifest
[ -n "${DISPATCH_QUIET:-}" ] || echo "dispatch-author: run_id=${AUTHOR_RUN_ID} manifest=${AUTHOR_MANIFEST_FILE:-none} (watch: scripts/dispatch-status.js --run ${AUTHOR_RUN_ID})" >&2

# Context-window gate — runs BEFORE any runner spawns, so an over-budget authoring
# payload costs nothing. Authoring prompts are the largest single-file payloads on
# any rail (see the header note about the 4096 review default truncating them), which
# makes this the rail most likely to overflow a small window.
if declare -F context_window_gate > /dev/null 2>&1; then
  _CB_MODE="$(context_window_mode "${CONTEXT_WINDOW_GATE:-}")"
  if ! context_window_gate "$_CB_MODE" "$_AUTHOR_SELF_DIR" "$MODEL" "${PROMPT_FILE:-}"; then
    printf '[dispatch-author: context-window blocked] %s\n' "${CONTEXT_WINDOW_JSON:-}" >> "$RAW_LOG"
  fi
  [ -n "${CONTEXT_WINDOW_JSON:-}" ] \
    && printf '[dispatch-author: context-window %s] %s\n' \
      "${CONTEXT_WINDOW_VERDICT:-}" "${CONTEXT_WINDOW_JSON:-}" >> "$RAW_LOG"
fi

# Forward a TERM/INT/HUP aimed at this script to the runner child ($_ACCT_CHILD), then end 143.
_acct_forward() { kill -TERM "$_ACCT_CHILD" 2>/dev/null; wait "$_ACCT_CHILD" 2>/dev/null; exit 143; }
RUNNER_EXIT=0
CODEX_TRANSPORT=0
CODEX_DEADLINE_HIT=0
CODEX_OOM_KILLS=""
CODEX_INCOMPLETE_TREE=0
CODEX_SESSION_ID=""
CODEX_RUN_DIR=""
CODEX_STDOUT=""
CODEX_STDERR=""
CODEX_SIDECAR=""
CONTAINMENT_PRE_STATUS=""
CONTAINMENT_PRE_HEAD=""
CONTAINMENT_POST_STATUS=""
CONTAINMENT_POST_HEAD=""
IDENTITY_DRIFT=0
IDENTITY_PRE_NAME=""
IDENTITY_PRE_EMAIL=""
IDENTITY_SNAPSHOT_TAKEN=0
GITCONFIG_SNAPSHOT_FILE=""
GITCONFIG_DRIFT_KEYS=""
GROK_CWD=""
CCSHIM_CWD=""
AGY_CWD=""
AGY_ENVELOPE=""
AGY_USAGE_FILE=""
CNATIVE_CWD=""
CNATIVE_ACCOUNT=0
CNATIVE_CFG=""   # seeded credentials-only CLAUDE_CONFIG_DIR for claude-native (BL-0290)
CURSOR_CWD=""
CURSOR_ERR=""
KIMI_KIT_DIR=""   # --role-kit on kimi: rail-owned dir holding the generated agent file
KIMI_TMP_REPO=""
KIMI_BROKER_OUT=""
RUNNER_ERR_FILE=""
AUTHOR_WRAP_FILE=""
AUTHOR_PARSE_FILE=""
AUTHOR_BLOCK_FILE=""
BEGIN=""
END=""
DERIVED=""
cleanup() {
  [ -n "$GROK_CWD" ] && rm -rf "$GROK_CWD" || true
  declare -F codeforge_collect_claude_dir >/dev/null 2>&1 && [ -n "$CCSHIM_CWD" ] && codeforge_collect_claude_dir "$CCSHIM_CWD/.claude" || true
  [ -n "$CCSHIM_CWD" ] && rm -rf "$CCSHIM_CWD" || true
  [ -n "$AGY_CWD" ] && rm -rf "$AGY_CWD" || true
  [ -n "$AGY_ENVELOPE" ] && rm -f "$AGY_ENVELOPE" || true
  [ -n "$AGY_USAGE_FILE" ] && rm -f "$AGY_USAGE_FILE" || true
  [ -n "$CNATIVE_CWD" ] && rm -rf "$CNATIVE_CWD" || true
  [ -n "$CNATIVE_CFG" ] && rm -rf "$CNATIVE_CFG" || true
  [ -n "$CURSOR_CWD" ] && rm -rf "$CURSOR_CWD" || true
  [ -n "$CURSOR_ERR" ] && rm -f "$CURSOR_ERR" || true
  [ -n "$KIMI_KIT_DIR" ] && rm -rf "$KIMI_KIT_DIR" || true
  [ -n "$KIMI_TMP_REPO" ] && rm -rf "$KIMI_TMP_REPO" || true
  [ -n "$KIMI_BROKER_OUT" ] && rm -f "$KIMI_BROKER_OUT" || true
  [ -n "$RUNNER_ERR_FILE" ] && rm -f "$RUNNER_ERR_FILE" || true
  [ -n "$AUTHOR_WRAP_FILE" ] && rm -f "$AUTHOR_WRAP_FILE" || true
  [ -n "$AUTHOR_PARSE_FILE" ] && rm -f "$AUTHOR_PARSE_FILE" || true
  [ -n "$AUTHOR_BLOCK_FILE" ] && rm -f "$AUTHOR_BLOCK_FILE" || true
  # The attached knowledge temp (if any) IS the prompt while attached: reaped here at the
  # same closeout, so a signal or an exit mid-run never leaves a prompt temp behind.
  [ -n "$KNOWLEDGE_PROMPT_FILE" ] && rm -f "$KNOWLEDGE_PROMPT_FILE" || true
  [ -n "$SUBDIR_AGENTS_PROMPT_FILE" ] && rm -f "$SUBDIR_AGENTS_PROMPT_FILE" || true
  [ -n "$AUTHOR_WATCH_STATUS" ] && rm -f "$AUTHOR_WATCH_STATUS" || true
  declare -F nonclaude_home_deny_cleanup >/dev/null 2>&1 && nonclaude_home_deny_cleanup
  # Codex private run artifacts are retained for raw_log consumers (not deleted).
  # Stamp the manifest terminal so a watcher can tell "finished" from "hung" — the
  # whole point of emitting it. Runs last so it records the real end of the process.
  author_manifest_finalize
}
trap cleanup EXIT

# No spawn branch for this runner. Refuse before the child, with one stderr line, and let the
# EXIT trap stamp the manifest. anthropic-compatible stays in the list: it is the in-process
# verification-author transport (no worker process), not an unsupported name.
case "$RUNNER" in
  codex|agy|grok|kimi|cc-shim|anthropic-compatible|claude-native|cursor) ;;
  *)
    echo "dispatch-author: runner '$RUNNER' is not supported for authoring (supported: codex, agy, grok, kimi, cc-shim, anthropic-compatible, claude-native, cursor)" >&2
    emit_result "runner_unsupported" "null" "runner '$RUNNER' is not supported for authoring" 2
    ;;
esac

if [[ "$STRICT_CONTRACT" -eq 1 ]]; then
  CONTAINMENT_PRE_STATUS="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || true)"
  CONTAINMENT_PRE_HEAD="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  [ -n "$CONTAINMENT_PRE_HEAD" ] || die_precondition "not a git repository at --repo-root"
fi

# Snapshot consuming-repo git identity BEFORE the runner (alongside CONTAINMENT_PRE_*).
# A worker that reaches the shared .git/config can rewrite user.name/email; we restore
# on emit. Only when --repo-root is known (strict-roster / strict-contract paths).
if [ -n "$REPO_ROOT" ]; then
  # --local only: effective-scope reads would materialize a global identity as local on restore.
  IDENTITY_PRE_NAME="$(git -C "$REPO_ROOT" config --local user.name 2>/dev/null || true)"
  IDENTITY_PRE_EMAIL="$(git -C "$REPO_ROOT" config --local user.email 2>/dev/null || true)"
  IDENTITY_SNAPSHOT_TAKEN=1
  gitconfig_containment_snapshot "$REPO_ROOT" || true
fi

# Subdir AGENTS.md prepend (BL-0387): codex/agy do not descend into
# subdirectories, so a brief whose scope mentions a directory that ships an
# AGENTS.md gets "Read <dir>/AGENTS.md first" prepended here, before the
# author wrap. Best effort: any failure leaves PROMPT_FILE untouched.
# Skipped for strict-contract / polarity briefs, whose bytes stay fixed.
if [[ "$RUNNER" = "codex" || "$RUNNER" = "agy" ]] && [ "${STRICT_CONTRACT:-0}" -ne 1 ] && [ -z "${POLARITY_RECEIPT:-}" ]; then
  _sa_repo="$REPO_ROOT"
  [ -z "$_sa_repo" ] && _sa_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$_sa_repo" ] && [ -d "$_sa_repo" ]; then
    SUBDIR_AGENTS_PROMPT_FILE="$(mktemp -t dispatch-author-subdir-agents-XXXXXX)"
    if _sa_out="$(node "$_AUTHOR_SELF_DIR/lib/subdir-agents-md.js" --repo-root "$_sa_repo" --prompt-file "$PROMPT_FILE" --out "$SUBDIR_AGENTS_PROMPT_FILE" 2>/dev/null)" \
       && printf '%s' "$_sa_out" | grep -qF '"changed":true'; then
      PROMPT_FILE="$SUBDIR_AGENTS_PROMPT_FILE"
    else
      rm -f "$SUBDIR_AGENTS_PROMPT_FILE"; SUBDIR_AGENTS_PROMPT_FILE=""
    fi
  fi
  unset _sa_repo _sa_out
fi

# Non-codex: wrap the prompt with a derived nonce-keyed AUTHOR/END frame (same
# family as dispatch-review). Codex keeps exact prompt bytes.
PROMPT_FILE_ORIG="$PROMPT_FILE"
if [[ "$RUNNER" != "codex" ]]; then
  NONCE=""
  NONCE_TRIES=0
  while :; do
    NONCE="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    if ! grep -qF "$NONCE" "$PROMPT_FILE_ORIG"; then
      break
    fi
    NONCE_TRIES=$((NONCE_TRIES + 1))
    if [ "$NONCE_TRIES" -ge 4 ]; then
      die_precondition "failed to generate a non-colliding author nonce (4 attempts)"
    fi
  done
  DERIVED="$(printf 'autopilot-author-v1:%s' "$NONCE" | sha256sum | awk '{print substr($1,1,32)}')"
  BEGIN="<<<AUTOPILOT-AUTHOR-${DERIVED}>>>"
  END="<<<AUTOPILOT-END-${DERIVED}>>>"
  AUTHOR_WRAP_FILE="$(mktemp -t dispatch-author-wrap-XXXXXX)"
  {
    cat <<EOF
Output format contract set by the autopilot dispatcher that is calling you: write your whole answer as ONE wrapped block (no other text, no code fences), beginning with the line:
${BEGIN}

and ending with:
${END}

Framing nonce (do NOT use this raw value as a marker; markers above are derived):
NONCE=${NONCE}

Your VERY FIRST output character MUST be the start of the opening marker line above. Output ONLY the wrapped block. Do not emit a Markdown fence whose info string is tool, tool_call, or function_call, and do not emit a <tool_call> tag.

AUTHORING TASK:
EOF
    cat "$PROMPT_FILE_ORIG"
  } > "$AUTHOR_WRAP_FILE"
  PROMPT_FILE="$AUTHOR_WRAP_FILE"
fi

[ -n "${DISPATCH_QUIET:-}" ] || echo "dispatch-author: ${RUNNER}/${MODEL} (effort=${EFFORT}, timeout=${TIMEOUT})" >&2

# Runner stderr capture (BL-0136): grok / cc-shim / claude-native write here
# instead of /dev/null; read only on failure, bounded + redacted, never salvaged as output.
RUNNER_ERR_FILE="$(mktemp -t dispatch-author-runner-err-XXXXXX)"
# --- knowledge-lookup attach (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ) ---
# Same rule as dispatch-hetero.sh: a target repo that ships scripts/knowledge-lookup.py gets
# one prior-art lookup appended to the brief here — AFTER the author wrap and BEFORE the
# outbound scan below, so the attached text is scanned with everything else the engine reads.
# Best effort by contract: any non-"attached" result leaves PROMPT_FILE untouched and
# dispatches as before. Content that must stay byte-fixed (--strict-contract, the
# verification-question author's polarity receipt; dispatch-author.sh has no exam mode —
# hetero's --exam rail never routes here) attaches nothing and the manifest records why.
if [ "${STRICT_CONTRACT:-0}" -ne 1 ] && [ -z "${POLARITY_RECEIPT:-}" ]; then
  # Every skip path leaves a record — {"result":"skipped","reason":"<code>","bytes":0,"ms":0},
  # code no_brief|no_repo here (the lib adds lookup_failed; content_fixed below) — so the
  # manifest's knowledge_lookup is never null once this section has run.
  _kl_reason=""
  [ -n "${PROMPT_FILE:-}" ] || _kl_reason="no_brief"
  # Same repo resolution as dispatch-hetero.sh: --repo-root when given; without it the
  # rail never moved, so cwd is the caller's working directory and its checkout is the
  # repo. The resolution lives only in this local: REPO_ROOT itself stays empty — other
  # gates key on that emptiness.
  _kl_repo="$REPO_ROOT"
  if [ -z "$_kl_repo" ]; then
    _kl_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  fi
  [ -n "$_kl_repo" ] || _kl_reason="no_repo"
  if [ -n "$_kl_reason" ]; then
    KNOWLEDGE_LOOKUP_MANIFEST_JSON="{\"result\":\"skipped\",\"reason\":\"$_kl_reason\",\"bytes\":0,\"ms\":0}"
    unset _kl_reason _kl_repo
  else
    # shellcheck source=/dev/null
    . "$_AUTHOR_SELF_DIR/lib/knowledge-attach.sh"
    _kl_engine_allowed=0
    # if-form, never `fn && x=1`: the sourced lib must not inherit a set-e trap from a caller.
    if knowledge_engine_allowed "$RUNNER" "${LOCAL_RUNNER:-0}" "${CCSHIM_LOCAL_LANE:-0}" "${ENDPOINT:-}" "${MODEL:-}"; then
      _kl_engine_allowed=1
    fi
    if [ "$_kl_engine_allowed" -eq 1 ]; then
      # Scan the bare brief BEFORE any lookup query: a key in the brief blocks the whole
      # dispatch exactly as before — same file, same refusal line numbers, the attachment
      # never ran — and no query is sent to the lookup on a brief that will be refused.
      outbound_scan_report "$_AUTHOR_SELF_DIR/lib/outbound-secret-scan.js" "$PROMPT_FILE" "任務書"; _os_rc=$?
      if [ "$_os_rc" -ne 0 ]; then
        emit_result "runner_failed" "$RAW_LOG" "$OUTBOUND_SCAN_REPORT" 3 ", \"transport_status\": \"outbound_secret\"" outbound_secret
      fi
      unset _os_rc OUTBOUND_SCAN_REPORT
    fi
    # The temp is registered for the trap reap before the attach window: a signal mid-attach
    # must not leave a prompt temp behind. The local rate-limit retry relaunches the same
    # engine, so its attachment stays valid; every NEW invocation re-judges the allowlist
    # from its own runner state — a fallback engine never inherits an attachment it is not
    # allowed to carry.
    KNOWLEDGE_PROMPT_FILE="$(mktemp -t 'dispatch-author-knowledge-prompt-XX''XX''XX')"
    knowledge_attach_brief "$_kl_repo" "$PROMPT_FILE" "$_AUTHOR_SELF_DIR/lib" "$_kl_engine_allowed" "$KNOWLEDGE_PROMPT_FILE" "${PROMPT_FILE_ORIG:-}"
    if [ -n "$KL_RESULT_JSON" ]; then KNOWLEDGE_LOOKUP_MANIFEST_JSON="$KL_RESULT_JSON"; fi
    # Attached text must not leave via the engine's web search or web fetch. 0 on every
    # other path, including a re-dispatch that judges again.
    KNOWLEDGE_NO_WEB=0
    if [ "$KL_ATTACHED" -eq 1 ]; then
      KNOWLEDGE_NO_WEB=1
      KNOWLEDGE_PROMPT_FILE="$KL_NEW_PROMPT_FILE"
      PROMPT_FILE="$KL_NEW_PROMPT_FILE"
    else
      # Not attached: knowledge_attach_brief already reaped the temp (a non-attach leaves
      # no temp behind); an attached one IS the prompt and is reaped with the runner
      # prompt temps at the caller's cleanup sites.
      KNOWLEDGE_PROMPT_FILE=""
    fi
    unset KL_ATTACHED KL_NEW_PROMPT_FILE KL_RESULT_JSON _kl_engine_allowed
    unset _kl_reason _kl_repo
  fi
else
  KNOWLEDGE_LOOKUP_MANIFEST_JSON='{"result":"content_fixed","bytes":0,"ms":0}'
fi
# The deny pair rides every claude CLI argv below (cc-shim launch, both claude-native
# spawns); codex reads KNOWLEDGE_NO_WEB in its transport. Engines whose argv cannot record
# the disable are not on the allowlist, so an attachment implies the pair is honored.
_KL_DENY_PAIR=""
_KL_DENY_ARGS=()
if [ "${KNOWLEDGE_NO_WEB:-0}" = 1 ]; then
  _KL_DENY_PAIR="WebSearch,WebFetch"
  _KL_DENY_ARGS=(--disallowedTools WebSearch,WebFetch)
fi
# Outbound scan (alfred audit 01M7QZ9T): the final prompt file is scanned right before any runner spawns.
# A hit is runner_failed and nothing is sent; the refusal carries the hit lines in the file about to be
# sent (任務書), never the matched text.
# --host-facts for external targets only: a local endpoint (--runner local / LOCAL_RUNNER, or an endpoint
# resolved to a loopback / plaintext-private address) is sent unscanned; an unjudged target stays external.
_hf_local=0
[ "${LOCAL_RUNNER:-0}" -eq 1 ] && _hf_local=1
case "${RUNNER:-}" in local) _hf_local=1 ;; esac
case "${EP_TRANSPORT:-}" in loopback|plaintext_private) _hf_local=1 ;; esac

# host_fact (主機事實) blocks only China models (PM boundary 01MB00808BXXEPXXXA2M7PFBYX):
# kimi/minimax/glm/deepseek/qwen by endpoint or model name. codex/agy are not China
# models: pass, one log line. Key/secret categories are untouched either way.
_hf_cn=0
case "$(printf '%s %s' "${ENDPOINT:-}" "${MODEL:-}" | tr '[:upper:]' '[:lower:]')" in
  *kimi*|*minimax*|*glm*|*deepseek*|*qwen*) _hf_cn=1 ;;
esac
if [ "$_hf_cn" -eq 0 ] && [ "$_hf_local" -eq 0 ]; then
  printf 'outbound-scan: host_fact skipped for %s/%s (non-China model; key checks unchanged)\n' "${RUNNER:-}" "${MODEL:-}" >&2
  _hf_local=1
fi
unset _hf_cn
_hf_flags=""; [ "$_hf_local" -eq 0 ] && _hf_flags="--host-facts"
outbound_scan_report "$_AUTHOR_SELF_DIR/lib/outbound-secret-scan.js" "$PROMPT_FILE" "任務書" "$_hf_flags"; _os_rc=$?
if [ "$_os_rc" -ne 0 ]; then
  emit_result "runner_failed" "$RAW_LOG" "$OUTBOUND_SCAN_REPORT" 3 ", \"transport_status\": \"outbound_secret\"" outbound_secret
fi
unset _os_rc _hf_local _hf_flags OUTBOUND_SCAN_REPORT
declare -F child_session_apply_env >/dev/null 2>&1 && child_session_apply_env "$_AUTHOR_SELF_DIR" 2>/dev/null || true   # 3b rule 3 for the in-process runner branches

# dispatch_usage/1 start row (status running; the finished row from emit_result replaces it for the reader). A
# precondition_failed after this point still writes its finished row (emit_result checks AUTHOR_USAGE_STARTED).
if [ "${AUTOPILOT_DISPATCH_USAGE:-}" != "off" ]; then
  AUTHOR_USAGE_STARTED=1
  node "$_AUTHOR_SELF_DIR/lib/dispatch-usage.js" start --role "${AUTOPILOT_DISPATCH_ROLE:-author}" \
    --run-id "${AUTHOR_RUN_ID:-}" --parent-run-id "${LINEAGE_PARENT:-}" --root-run-id "${LINEAGE_ROOT:-}" \
    --started-at "${AUTHOR_STARTED_EPOCH:-}" --runner "$RUNNER" --model "$MODEL" --endpoint "${ENDPOINT:-}" \
    --provider-session-id "${CHILD_SESSION_ID:-}" || true
fi
if [ -n "${AUTHOR_FLEET_TASK_ID:-}" ]; then
  node "$_AUTHOR_SELF_DIR/lib/fleet-task-ref.js" progress "$AUTHOR_FLEET_TASK_ID" \
    "[dispatch:${AUTOPILOT_DISPATCH_ROLE:-author}] ${AUTHOR_RUN_ID:-unknown} start" >/dev/null 2>&1 || true
fi

# Mount isolation (01M7E4JC): refuse before any other runner process spawns (after the manifest exists, so it records
# refused). anthropic-compatible is exempt: in-process HTTPS client (scripts/dispatch-anthropic-review.js has no
# child_process), so no model-driven process exists to wrap. agy was refused earlier, before its alias probe.
if [[ "$RUNNER" != "anthropic-compatible" && "$RUNNER" != "agy" && "$WORKER_MOUNT_MODE" = "refuse" ]]; then
  worker_mount_isolation_require || true   # prints the stderr line
  die_precondition "$WORKER_MOUNT_REFUSE_LINE"
fi

if ! nonclaude_home_deny_prepare "$RUNNER" "$MODEL" "${AUTHOR_RUN_ID:-}" \
    ${REPO_ROOT:+--protect "$REPO_ROOT"}; then
  die_precondition "$NONCLAUDE_HOME_DENY_ERR"
fi

author_resolve_watch_limits
_author_scope_prepare

if [[ "$RUNNER" = "codex" ]]; then
  _cnf_why="$(codex_no_fast_reason "$MODEL")"
  [ -z "$_cnf_why" ] || die_precondition "codex fast mode is refused: $_cnf_why. Autopilot dispatches Codex without a service_tier override (default tier) and with --disable fast_mode --disable ultrafast_mode."
  CODEX_BIN="$(runner_bin_fallback "${BIN:-codex}")"
  command -v "$CODEX_BIN" >/dev/null 2>&1 || die_precondition "codex binary not found: $CODEX_BIN"
  # Honest timeout parse BEFORE any runner start: unparseable → precondition,
  # never a silent 300s default inside the transport.
  if ! codex_transport_timeout_seconds "$TIMEOUT" >/dev/null; then
    die_precondition "invalid --timeout value: $TIMEOUT"
  fi
  # READ-ONLY by posture only; codex is the same sandboxed runner used for
  # review in dispatch-review.sh and is the strongest default isolation option
  # available here.
  #
  # D0-T transport: private 0700/0600 artifacts, exit-first process-tree
  # classification, stdout authority + last-message witness, chrome-frame
  # session-id anchoring. Caller-supplied --output-last-message is already a
  # usage error (unknown arg → exit 2) before we reach here.
  if ! codex_transport_create_artifacts; then
    die_precondition "failed to create private codex transport artifacts"
  fi
  # Drop the generic pre-allocated capture; stdout in the private run dir is
  # the sole content authority and the raw_log path consumers receive.
  rm -f "$RAW_LOG" 2>/dev/null || true
  RAW_LOG="$CODEX_STDOUT"
  CODEX_TRANSPORT=1
  # The codex branch retargets the live log after the manifest was first written;
  # re-emit so a watcher follows the file that is actually being appended to.
  write_author_manifest
  # Memory cap active: run the transport's own cgroup tier (it reuses the
  # cached scope_memory resolution and reads the oom count into CODEX_OOM_KILLS).
  [ "${#_AUTHOR_SCOPE_PFX[@]}" -gt 0 ] && export AUTOPILOT_CODEX_CGROUP=1
  set +e
  # 9th arg: trusted cwd for repository-trust preflight (D3). Prefer explicit
  # --repo-root; empty keeps ambient cwd (legacy callers / non-repo authoring).
  codex_transport_run \
    "$CODEX_BIN" "$MODEL" "$EFFORT" "$PROMPT_FILE" \
    "$CODEX_STDOUT" "$CODEX_STDERR" "$CODEX_SIDECAR" "$TIMEOUT" \
    "${REPO_ROOT:-}"
  set -e
elif [[ "$RUNNER" = "grok" ]]; then
  GROK_BIN="$(runner_bin_fallback "${BIN:-grok}")"
  command -v "$GROK_BIN" >/dev/null 2>&1 || die_precondition "grok binary not found: $GROK_BIN"
  # Read-only by construction: scratch cwd, no --always-approve, no web, no editor.
  GROK_CWD="$(mktemp -d -t dispatch-author-grokcwd-XXXXXX)"
  author_kill_grace
  set +e
  # effort enum is per-MODEL (grok-4.5 rejects xhigh; 4.6+ accept) ⇒ clamp against THIS model's live enum.
  GROK_EFFORT="$(grok_effort_clamp "$EFFORT" "$MODEL" "$GROK_BIN")"
  grok_effort_note "$EFFORT" "dispatch-author" "$MODEL" "$GROK_BIN" "$GROK_EFFORT"
  AUTHOR_TIMEOUT_START=$SECONDS
  # grok reads --prompt-file, so stdin is /dev/null (avoids SIGTTOU on a tty).
  # `--tools read_file,list_dir,grep`: headless grok cannot ask for approval, so the first shell/edit
  # tool call is cancelled and the run ends right after the opening narration (status=truncated,
  # frame_missing). Restricting to the read-only built-ins that need no approval keeps the run
  # read-only by construction AND lets the model read the repo over many turns.
  author_watch_prepare "$RUNNER_ERR_FILE"
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} "$GROK_BIN" --prompt-file "$PROMPT_FILE" --cwd "$GROK_CWD" --model "$MODEL" \
    --reasoning-effort "$GROK_EFFORT" \
    --tools read_file,list_dir,grep \
    --no-alt-screen --output-format plain --disable-web-search </dev/null > "$RAW_LOG" 2>"$RUNNER_ERR_FILE"
  RUNNER_EXIT=$?
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
  rm -rf "$GROK_CWD"; GROK_CWD=""
elif [[ "$RUNNER" = "cursor" ]]; then
  BIN="${BIN:-cursor-agent}"
  command -v "$BIN" >/dev/null 2>&1 || die_precondition "cursor binary not found: $BIN (Cursor CLI — cursor-agent, not cursor)"
  # EDIT-ONLY authoring, grok-shaped: scratch cwd, `--mode ask` (P9), prompt via STDIN
  # (P7); `--trust` is MANDATORY headlessly (P3) or the run aborts on workspace trust; the
  # agent never commits/pushes/opens a PR here — the wrapper commits and a separate review
  # verifies (same contract as grok). Enforced `timeout` is the hang backstop
  # (cursor has no print-timeout flag). `--output-format text` (P13) is bound so the authored
  # text lands as clean prose on stdout with empty stderr. STDOUT and STDERR are captured to
  # SEPARATE temp files — STDOUT is the sole authored-text source ($RAW_LOG); STDERR is chrome
  # only, never salvaged into an authored result. No --reasoning-effort/--effort: effort is
  # encoded in the model id (P12) — cursor-agent rejects both with "error: unknown option".
  # A non-zero exit FROM THE INVOKED cursor-agent process is runner_failed (parity with every
  # other runner: codex/grok/agy/kimi/etc. all map a non-zero engine exit to runner_failed via
  # the shared RUNNER_EXIT check below) — the engine ran and failed, which is a different fact
  # from "we never dispatched". Preconditions (binary missing, bad --model) are checked BEFORE
  # this point and still die_precondition. RUNNER_EXIT is left to the shared classification
  # below (including the timeout case, rc=124, which the codex/grok branches also leave to the
  # generic RUNNER_EXIT != 0 check rather than special-casing) — CURSOR_ERR is never read into
  # the result either way, preserving "fail-closed, no salvage from stderr".
  CURSOR_CWD="$(mktemp -d -t dispatch-author-cursorcwd-XXXXXX)"
  CURSOR_ERR="$(mktemp -t dispatch-author-cursor-err-XXXXXX)"
  author_kill_grace
  set +e
  AUTHOR_TIMEOUT_START=$SECONDS
  # Prompt is fed with < "$4" inside the exec'd child. Do not redirect this timeout's stdin.
  author_watch_prepare "$CURSOR_ERR"
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} bash -c 'cd "$1" && exec "$2" -p --trust --mode ask --model "$3" \
    --output-format text < "$4"' \
    _ "$CURSOR_CWD" "$BIN" "$MODEL" "$PROMPT_FILE" > "$RAW_LOG" 2> "$CURSOR_ERR"
  RUNNER_EXIT=$?
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
  rm -rf "$CURSOR_CWD"; CURSOR_CWD=""
elif [[ "$RUNNER" = "kimi" && "$KIMI_VIA_BROKER" -eq 1 ]]; then
  # The CN gate requires a non-git sandbox cwd, while cursor-broker-run.js clones a git
  # worktree: seed a disposable git repo (group-shared, 2770) from the sandbox, run the
  # broker there, then copy added/modified files back. Effort is not carried by the broker.
  KIMI_TMP_REPO="$(mktemp -d -t dispatch-author-kimirepo-XXXXXX)"
  KIMI_BROKER_OUT="$(mktemp -t dispatch-author-kimiout-XXXXXX)"
  cp -a "$PWD/." "$KIMI_TMP_REPO/" 2>/dev/null || true
  # A linked worktree stores a gitdir pointer in .git. Leaving that copy makes
  # init/add/commit write the caller's repository (an empty "sandbox snapshot").
  rm -rf "$KIMI_TMP_REPO/.git"
  # GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_COMMON_DIR override -C.
  kimi_broker_git() {
    env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
      git -C "$KIMI_TMP_REPO" "$@"
  }
  kimi_broker_git init -q --shared=group
  chmod -R g+rwX "$KIMI_TMP_REPO"
  chmod 2770 "$KIMI_TMP_REPO" "$KIMI_TMP_REPO/.git"
  kimi_broker_git add -A
  kimi_broker_git -c user.name=autopilot-dispatch -c user.email=autopilot@localhost commit -q --allow-empty -m "sandbox snapshot"
  # The broker accepts timeout_s only in 60..3600; clamp the hard cap into that window.
  KIMI_BROKER_TIMEOUT_S="$AUTHOR_HARD_S"
  [ "$KIMI_BROKER_TIMEOUT_S" -gt 3600 ] && KIMI_BROKER_TIMEOUT_S=3600
  [ "$KIMI_BROKER_TIMEOUT_S" -lt 60 ] && KIMI_BROKER_TIMEOUT_S=60
  author_kill_grace
  set +e
  AUTHOR_TIMEOUT_START=$SECONDS
  author_watch_prepare "$RUNNER_ERR_FILE"
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
    "${AUTHOR_WATCH_CMD[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} node "$KIMI_BROKER_JS" \
    "$KIMI_TMP_REPO" "$PROMPT_FILE" "$MODEL" "$KIMI_BROKER_TIMEOUT_S" "${AUTHOR_RUN_ID:-author-$$-$RANDOM}" "$KIMI_BROKER_OUT" kimi \
    </dev/null > "$RAW_LOG" 2>"$RUNNER_ERR_FILE"
  RUNNER_EXIT=$?
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
  # The kimi CLI log prefixes the first line with a bullet and indents body lines by two spaces; the frame markers must start a line.
  [ "$RUNNER_EXIT" -eq 0 ] && sed -i -e 's/^  //' -e 's/^• //' "$RAW_LOG"
  if [ "$RUNNER_EXIT" -eq 0 ]; then
    while IFS= read -r -d '' _kimi_rel; do
      [ -n "$_kimi_rel" ] || continue
      case "$_kimi_rel" in
        .git|.git/*) continue ;;
      esac
      [ -e "$KIMI_TMP_REPO/$_kimi_rel" ] || continue
      mkdir -p "$(dirname "$PWD/$_kimi_rel")"
      cp -a "$KIMI_TMP_REPO/$_kimi_rel" "$PWD/$_kimi_rel"
    done < <(kimi_broker_git status --porcelain -z | node -e '
      const e = require("fs").readFileSync(0).toString("utf8").split("\0").filter(Boolean);
      for (const x of e) { if (!x.slice(0, 2).includes("D")) process.stdout.write(x.slice(3) + "\0"); }')
  fi
elif [[ "$RUNNER" = "kimi" ]]; then
  # The transport lives in `src/runners/kimi.js` (contract-pinned by
  # hooks/tests/dispatch-author-kimi.test.sh); this branch only supplies the
  # shell-side contract — authored text on stdout into $RAW_LOG, non-zero exit
  # otherwise — via scripts/dispatch-author-kimi.js. The adapter owns the
  # scratch cwd, the required-CLI-surface probe, argv shape, and the UTF-8 /
  # empty-output rejections, so none of that is duplicated here.
  #
  # `timeout` wraps it the same way the grok branch wraps its own:
  # the enforced deadline is the hang backstop and stays a shell concern.
  # STDERR is appended to $RAW_LOG rather than discarded — there is
  # no known benign chatter to filter, and a swallowed adapter error would
  # surface downstream as the unfalsifiable `empty_output`.
  #
  # Forward the hard cap, not the idle limit. The shim dies 5 s before
  # --timeout-seconds; an idle-sized value would kill a working kimi before the
  # outer watcher can extend. The shim still reports kimi_timeout 5 s early.
  KIMI_TIMEOUT_ARGS=(--timeout-seconds "$AUTHOR_HARD_S")
  KIMI_AGENT_ARGS=()
  if [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ]; then
    KIMI_KIT_DIR="$(mktemp -d -t dispatch-author-kimikit-XXXXXX)" || die_precondition "could not create the kimi role-kit dir"
    role_kit_write_kimi_agent "$ROLE_KIT_DIR" "$KIMI_KIT_DIR/agent.md"
    KIMI_AGENT_ARGS=(--agent-file "$KIMI_KIT_DIR/agent.md")
  fi
  author_kill_grace
  set +e
  AUTHOR_TIMEOUT_START=$SECONDS
  # kimi.js reads --prompt-file, so stdin is /dev/null (avoids SIGTTOU on a tty).
  author_watch_prepare
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} ${NONCLAUDE_HOME_DENY_PREFIX[@]+"${NONCLAUDE_HOME_DENY_PREFIX[@]}"} node "$KIMI_JS" --model "$MODEL" --prompt-file "$PROMPT_FILE" \
    ${KIMI_TIMEOUT_ARGS[@]+"${KIMI_TIMEOUT_ARGS[@]}"} ${KIMI_AGENT_ARGS[@]+"${KIMI_AGENT_ARGS[@]}"} </dev/null > "$RAW_LOG" 2>>"$RAW_LOG"
  RUNNER_EXIT=$?
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
elif [[ "$RUNNER" = "cc-shim" ]]; then
  # Tokenless local endpoint (CCSHIM_TOKENLESS=1 is set only for an --endpoint that resolved to a
  # loopback/plaintext-private base_url with no bearer): the child is launched with that
  # ANTHROPIC_BASE_URL and a placeholder bearer, and CLAUDE_CODE_OAUTH_TOKEN is unset, so it can
  # never fall back to the host login. Skip the guard only then (same exemption as dispatch-hetero).
  if ! { [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ] && [ -n "${ENDPOINT:-}" ] && [ -n "${ANTHROPIC_BASE_URL:-}" ]; }; then _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"; fi
  CC_BIN="$(command -v "${BIN:-claude}" 2>/dev/null || true)"
  if [ -z "$CC_BIN" ] && [ -x "${HOME:-}/.local/bin/${BIN:-claude}" ]; then
    CC_BIN="$HOME/.local/bin/${BIN:-claude}"
  fi
  [ -n "$CC_BIN" ] || die_precondition "claude binary not found: ${BIN:-claude} (cc-shim drives the Claude Code CLI)"
  # Make CC_BIN absolute before running from a scratch cwd (`cd` changes CWD).
  case "$CC_BIN" in
    /*) ;;
    *)  CC_BIN="$(cd "$(dirname "$CC_BIN")" 2>/dev/null && pwd)/$(basename "$CC_BIN")" || true
        case "$CC_BIN" in /*) ;; *) die_precondition "could not resolve --bin to an absolute path: ${BIN}" ;; esac ;;
  esac
  [ -n "${ANTHROPIC_BASE_URL:-}" ] || die_precondition "cc-shim requires ANTHROPIC_BASE_URL in env (an Anthropic-compatible endpoint URL)"
  [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] || [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ] || die_precondition "cc-shim requires ANTHROPIC_AUTH_TOKEN in env (base64-like token required)"
  # BEST-EFFORT surface reduction; no local file edits. This mirrors dispatch-review.sh's
  # blast-radius controls and keeps request context constrained to prompt + auth + model.
  set +e
  child_marker_hook_setup || { CHILD_MARKER_SETTINGS=""; CHILD_MARKER_DIR="${AUTOPILOT_SESSION_MODE_DIR:-}"; }
  author_kill_grace
  AUTHOR_TIMEOUT_START=$SECONDS
  # S2 gateway join (2026-11-14): cc-shim carries X-Fleet-Task only when --endpoint is in the
  # fleet-gateway allowlist and AUTOPILOT_UPSTREAM_TASK_ID is a ULID (lib/fleet-task-header.js owns
  # both checks; never inline them). An inherited ANTHROPIC_CUSTOM_HEADERS never reaches the child:
  # env -u drops it first and the validated line is the only value set back. claude-native keeps no such header.
  _FT_HEADER="$(node "$_AUTHOR_SELF_DIR/lib/fleet-task-header.js" --rail dispatch-author --endpoint "${ENDPOINT:-$RUNNER}")"
  # Fleet 01MAKTWEPZ85GNT0Z1P04M7VP0: a listed local endpoint carries the resolved
  # seat name as x-lane on the line after the fleet one (same shape as
  # dispatch-review.sh). LOCAL_LANE is only set for listed endpoints, so a cloud
  # endpoint keeps the header scrub with no x-lane.
  [ -z "${LOCAL_LANE:-}" ] || _FT_HEADER="${_FT_HEADER:+${_FT_HEADER}$'\n'}x-lane: ${LOCAL_LANE}"
  # x-fleet-seat: the gateway also records which seat is in use. One shared lib
  # call, listed endpoints only (LOCAL_LANE is set exactly when x-lane above was
  # sent); the lib prints the line or nothing (unknown seat: one stderr warning line
  # naming this entry point plus one record line in the state dir), and always exits
  # 0. '' (unknown seat) -> the header stays byte-identical to the x-lane-only form.
  # The seat name is not printed, like the lane.
  if [ -n "${LOCAL_LANE:-}" ]; then
    _author_lane_seat="$(node "$_AUTHOR_SELF_DIR/lib/fleet-task-header.js" --rail dispatch-author --seat)"
    if [ -n "$_author_lane_seat" ]; then
      _FT_HEADER="${_FT_HEADER}"$'\n'"$_author_lane_seat"
    fi
    unset _author_lane_seat
  fi
  # Prompt is fed with < "$4" inside the exec'd child. Do not redirect this timeout's stdin.
  _LOCAL_ENV=()
  if [[ "${LOCAL_RUNNER:-0}" -eq 1 ]]; then
    command -v bwrap >/dev/null 2>&1 || die_precondition "--runner local sets --sandbox bwrap but bwrap is not on PATH; refusing to run without the sandbox"
    _LOCAL_ENV=(ENABLE_TOOL_SEARCH=false)
  fi
  # Scratch cwd + the bwrap wrap that binds it are rebuilt BEFORE EVERY launch (first attempt and
  # every local rate-limit retry alike; 01M9K9EM79K96S5PTNVZQ6WQER retry-scratch-stale): the retry
  # used to mktemp a fresh CCSHIM_CWD while _LOCAL_WRAP still bound the first attempt's already
  # removed directory, so --runner local built its sandbox around a deleted path. The previous
  # scratch is rm -rf'd here, after the caller's transcript/.claude collection has run.
  ccshim_scratch_setup
  author_watch_prepare "$RUNNER_ERR_FILE"
  # Tokenless local endpoint (CCSHIM_TOKENLESS=1): the child gets the resolved loopback/private
  # ANTHROPIC_BASE_URL with a placeholder bearer (local-no-auth) and every host-login fallback
  # dropped — CLAUDE_CODE_OAUTH_TOKEN, its refresh token and its fd descriptor — so it can never
  # fall back to the operator's login (same construction as dispatch-hetero's worker env file).
  _CCSHIM_TOKENLESS_ENV=()
  if [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ]; then
    _CCSHIM_TOKENLESS_ENV=(-u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_REFRESH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ANTHROPIC_AUTH_TOKEN=local-no-auth)
  fi
  # Bearer export/restore lives inside author_ccshim_launch (every launch re-exports it and clears
  # the attribute after the fork; 01M9K9EM79K96S5PTNVZQ6WQER retry-drops-bearer).
  author_ccshim_launch
  # Backgrounded + forwarded so a TERM/INT/HUP aimed at this script reaches timeout and the claude child (BL-0420); see _acct_forward.
  _ACCT_CHILD=$!
  trap _acct_forward TERM INT HUP
  wait "$_ACCT_CHILD"; RUNNER_EXIT=$?
  trap - TERM INT HUP
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
  declare -F ccshim_keep_transcript >/dev/null 2>&1 && { ccshim_keep_transcript "$CCSHIM_CWD" "$AUTHOR_RUN_ID" || true; }
  declare -F codeforge_collect_claude_dir >/dev/null 2>&1 && codeforge_collect_claude_dir "$CCSHIM_CWD/.claude" || true
  # Remove the scratch after collection (01M9K9EM79K96S5PTNVZQ6WQER retry-scratch-stale). CCSHIM_CWD
  # keeps pointing at the removed dir: cleanup() only removes what the variable still names, and the
  # local rate-limit retry rebuilds the scratch + _LOCAL_WRAP through ccshim_scratch_setup.
  rm -rf "$CCSHIM_CWD"
elif [[ "$RUNNER" = "claude-native" ]]; then
  _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"
  CC_BIN="$(command -v "${BIN:-claude}" 2>/dev/null || true)"
  [ -n "$CC_BIN" ] || die_precondition "claude binary not found: ${BIN:-claude} (claude-native drives the local Claude Code CLI with ambient/native auth)"
  case "$CC_BIN" in
    /*) ;;
    *)  CC_BIN="$(cd "$(dirname "$CC_BIN")" 2>/dev/null && pwd)/$(basename "$CC_BIN")" || true
        case "$CC_BIN" in /*) ;; *) die_precondition "could not resolve --bin to an absolute path: ${BIN}" ;; esac ;;
  esac
  # First-party Claude authoring transport. It keeps ambient native auth but
  # otherwise uses the same scratch-cwd/no-tools posture as the reviewer rail.
  # BL-0290: seeded 0700 dir holding ONLY a copy of .credentials.json; never the real config dir.
  # BL-0364: `claude --model` rejects a bare family name (claude-opus -> unrecognized_model); refuse it
  # here, before the credentials seed and before claude is ever started.
  _CNATIVE_MODEL_ERR="$(node "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/seat-model-id.js" check "$MODEL" 2>&1)" \
    || echo "dispatch-author: NOTE — claude-native model check: ${_CNATIVE_MODEL_ERR}" >&2
  # G37 W2 (plan 2.6, 5.5 item 6): once an account registry exists the rail goes through
  # claude-account.js run; the seeded credentials path below is then never touched. Only the
  # words "unconfigured" / "mode_off" select the legacy path; any env-check failure is fatal.
  _CNATIVE_ACCT_JS="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/claude-account.js"
  . "$_AUTHOR_SELF_DIR/lib/account-state.sh"
  CNATIVE_ACCOUNT=0
  case "$(account_layer_state "$_CNATIVE_ACCT_JS" author)" in
    legacy) ;;
    active) CNATIVE_ACCOUNT=1 ;;
    *) die_precondition "claude-native refused: account registry check failed or its env-check output is unrecognised (claude-account.js env-check --any); no spawn, no fallback to the seeded credentials path" ;;
  esac
  if [ "$CNATIVE_ACCOUNT" = "0" ]; then
  # One line of the seed's own stderr. Never a token: the seeder does not print credential bytes.
  _SEED_ERR="$(node "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/seed-claude-config.js" --check --hard-seconds "$(author_login_budget_seconds 2>/dev/null || echo 14400)" 2>&1)" \
    || die_precondition "claude-native refused: could not seed a credentials-only config dir (${_SEED_ERR//$'\n'/ }); the child is never given the real claude config dir"
  fi
  CNATIVE_CWD="$(mktemp -d -t dispatch-author.XXXXXX)"
  set +e
  child_marker_hook_setup || { CHILD_MARKER_SETTINGS=""; CHILD_MARKER_DIR="${AUTOPILOT_SESSION_MODE_DIR:-}"; }
  author_kill_grace
  AUTHOR_TIMEOUT_START=$SECONDS
  # Prompt is fed with < "$4" inside the exec'd child. Do not redirect this watcher's stdin.
  author_watch_prepare "$RUNNER_ERR_FILE"
  if [ "$CNATIVE_ACCOUNT" = "1" ]; then
    # Token never appears in bash or argv: claude-account.js reads it and sets it in the child env only.
    CNATIVE_WRAP_ERR="${RUNNER_ERR_FILE}.wrap"
    ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" env ${CHILD_SESSION_UNSET[@]+"${CHILD_SESSION_UNSET[@]}"} CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 ${CHILD_SESSION_PARENT:+"AUTOPILOT_PARENT_SESSION_ID=$CHILD_SESSION_PARENT"} ${CHILD_SESSION_ID:+"AUTOPILOT_CHILD_SESSION_ID=$CHILD_SESSION_ID"} AUTOPILOT_SESSION_MODE_DIR="$CHILD_MARKER_DIR" \
      ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} node "$_CNATIVE_ACCT_JS" run --pin-default --purpose author --stdin "$PROMPT_FILE" --stdout "$RAW_LOG" --stderr "$RUNNER_ERR_FILE" --cwd "$CNATIVE_CWD" -- \
      "$CC_BIN" -p ${CHILD_SESSION_ID:+--session-id "$CHILD_SESSION_ID"} --model "$MODEL" --setting-sources project --strict-mcp-config --tools "$ROLE_KIT_TOOLS" ${CLAUDE_EFFORT_ARG:+--effort "$CLAUDE_EFFORT_ARG"} ${CHILD_MARKER_SETTINGS:+--settings "$CHILD_MARKER_SETTINGS"} ${ROLE_KIT_EXTRA[@]+"${ROLE_KIT_EXTRA[@]}"} ${_KL_DENY_ARGS[@]+"${_KL_DENY_ARGS[@]}"} \
      2>"$CNATIVE_WRAP_ERR" &
    # Backgrounded so a TERM/INT/HUP aimed at this script reaches the claude child: bash defers a trap until a foreground
    # child ends, but `wait` returns at once on a trapped signal. Same forwarding as dispatch-review.sh's account path; the
    # legacy path gets it from seed-claude-config.js --exec.
    _ACCT_CHILD=$!
    trap _acct_forward TERM INT HUP
    wait "$_ACCT_CHILD"; RUNNER_EXIT=$?
    trap - TERM INT HUP
    cat "$CNATIVE_WRAP_ERR" >> "$RUNNER_ERR_FILE" 2>/dev/null || true
    rm -f "$CNATIVE_WRAP_ERR"
  else
  # --collect-err-fd 3 and the 3>&2 below stay together: fd 3 is this script's stderr,
  # saved before stdout/stderr go to the verdict capture. The child must not inherit it.
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} node "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/seed-claude-config.js" --parent "${TMPDIR:-/tmp}" --hard-seconds "$(author_login_budget_seconds 2>/dev/null || echo 14400)" --exec --collect-err-fd 3 -- \
  "${AUTHOR_WATCH_CMD[@]}" env ${CHILD_SESSION_UNSET[@]+"${CHILD_SESSION_UNSET[@]}"} CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 ${CHILD_SESSION_PARENT:+"AUTOPILOT_PARENT_SESSION_ID=$CHILD_SESSION_PARENT"} ${CHILD_SESSION_ID:+"AUTOPILOT_CHILD_SESSION_ID=$CHILD_SESSION_ID"} AUTOPILOT_SESSION_MODE_DIR="$CHILD_MARKER_DIR" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} bash -c 'cd "$1" && exec "$2" -p ${5:+--session-id "$5"} --model "$3" --setting-sources project --strict-mcp-config --tools "$8" ${6:+--effort "$6"} ${7:+--settings "$7"} "${@:9}" < "$4"' \
    _ "$CNATIVE_CWD" "$CC_BIN" "$MODEL" "$PROMPT_FILE" "${CHILD_SESSION_ID:-}" "$CLAUDE_EFFORT_ARG" "${CHILD_MARKER_SETTINGS:-}" "$ROLE_KIT_TOOLS" ${ROLE_KIT_EXTRA[@]+"${ROLE_KIT_EXTRA[@]}"} ${_KL_DENY_ARGS[@]+"${_KL_DENY_ARGS[@]}"} 3>&2 > "$RAW_LOG" 2>"$RUNNER_ERR_FILE"
    RUNNER_EXIT=$?
  fi
  author_remap_kill_exit "$AUTHOR_TIMEOUT_START"
  set -e
  rm -rf "$CNATIVE_CWD"; CNATIVE_CWD=""; CNATIVE_CFG=""
elif [[ "$RUNNER" = "anthropic-compatible" ]]; then
  ANTHROPIC_JS="${BIN:-$(cd "$(dirname "$0")" && pwd)/dispatch-anthropic-review.js}"
  [[ -r "$ANTHROPIC_JS" ]] || die_precondition "dispatch-anthropic-review.js not found beside dispatch-author.sh"
  command -v node >/dev/null 2>&1 || die_precondition "node binary not found: node (required for anthropic-compatible author)"
  # Inner HTTP deadline is the hard cap. The outer watcher still kills a silent wait at the idle limit.
  TIMEOUT_MS="$((AUTHOR_HARD_S * 1000))"
  if [[ -n "$EP_URL" ]]; then
    ANTHROPIC_BASE_URL="$EP_URL"
    ANTHROPIC_TOKEN_ENV="$EP_TOKEN_ENV"
  elif [[ -n "${ANTHROPIC_COMPATIBLE_BASE_URL:-}" ]]; then
    ANTHROPIC_BASE_URL="$ANTHROPIC_COMPATIBLE_BASE_URL"
  elif [[ -n "${AUTOPILOT_MINIMAX_BASE_URL:-}" ]]; then
    ANTHROPIC_BASE_URL="$AUTOPILOT_MINIMAX_BASE_URL"
  else
    ANTHROPIC_BASE_URL="https://api.minimax.io/anthropic"
  fi
  # Preflight the resolved base URL before spawning the runner so a non-loopback http://
  # endpoint fails fast with precondition_failed (exit 2) and prints the reason to stderr
  # instead of spawning the transport and failing exit 3 runner_failed in the raw log.
  _anthropic_url_err="$(node -e '
const baseUrl = String(process.argv[1] || "").replace(/\/+$/, "");
let parsed;
try { parsed = new URL(baseUrl); } catch (err) {
  process.stdout.write("invalid base URL: " + err.message);
  process.exit(0);
}
const h = parsed.hostname;
const loopback = h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
if (parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback)) process.exit(0);
process.stdout.write("base URL must use https:// unless it is an http:// loopback test endpoint; a non-loopback http:// endpoint is the cc-shim rail (--runner cc-shim), not this anthropic-compatible transport");
' "$ANTHROPIC_BASE_URL")"
  if [[ -n "$_anthropic_url_err" ]]; then
    printf '%s\n' "$_anthropic_url_err" >&2
    die_precondition "$_anthropic_url_err"
  fi
  # Authoring payloads are large single files; the JS's 4096 review default truncates them
  # and the truncated response fail-closes (verified live: GLM r6 oracle stopped at
  # max_tokens). Env override for calibration; validated as a positive integer.
  AUTHOR_MAX_TOKENS="${AUTOPILOT_AUTHOR_MAX_TOKENS:-30000}"
  [[ "$AUTHOR_MAX_TOKENS" =~ ^[1-9][0-9]*$ ]] || die_precondition "AUTOPILOT_AUTHOR_MAX_TOKENS must be a positive integer (got: $AUTHOR_MAX_TOKENS)"
  ANTHROPIC_ARGS=(
    --raw
    --prompt-file "$PROMPT_FILE"
    --model "$MODEL"
    --timeout-ms "$TIMEOUT_MS"
    --max-tokens "$AUTHOR_MAX_TOKENS"
    --base-url "$ANTHROPIC_BASE_URL"
  )
  if [[ -n "$ANTHROPIC_TOKEN_ENV" ]]; then
    ANTHROPIC_ARGS+=(--token-env "$ANTHROPIC_TOKEN_ENV")
  fi
  author_kill_grace
  author_watch_prepare
  set +e
  AUTOPILOT_FLEET_TASK_ENDPOINT="${ENDPOINT:-}" "${AUTHOR_WATCH_CMD[@]}" node "$ANTHROPIC_JS" "${ANTHROPIC_ARGS[@]}" > "$RAW_LOG" 2>>"$RAW_LOG"
  RUNNER_EXIT=$?
  set -e
else
  AGY_BIN="${AGY_BIN:-${BIN:-agy}}"
  # agy -p ignores cwd and drops raw stdout under a non-TTY pipe (#76/#408),
  # so capture through pseudo-TTY and strip CR to preserve exactness.
  RUN_SH="$(mktemp -t dispatch-author-agy-XXXXXX)"
  AGY_CWD="$(mktemp -d -t dispatch-author-agycwd-XXXXXX)"
  # bwrap cannot create a bind destination that traverses a symlink ("Can't mkdir ...: No such file
  # or directory"), so a symlinked TMPDIR made every agy dispatch runner_failed. Bind the real path.
  AGY_CWD="$(cd "$AGY_CWD" && pwd -P)"
  # agy opens its own log + crash files under ~/.gemini/antigravity-cli. Under
  # `--ro-bind / /` those opens fail, and agy does NOT degrade quietly: it
  # redirects the whole language-server diagnostic stream to stdout instead
  # ("ERROR: logging before google.Init: ... read-only file system"). Measured
  # 2026-08-14: a 2-token probe came back as a 30,413-byte raw log, which the
  # provider-readiness live probe classifies as `malformed_response`
  # (`src/readiness/probe.js` LIVE_PROBE_MAX_RESPONSE_BYTES) — so the agy seat
  # could never reach `ready` no matter which model was configured.
  #
  # tmpfs rather than a host bind: the writes are pure diagnostics, must not
  # reach the host, and must not survive the run. `--ro-bind / /` containment is
  # unchanged; only these three leaf paths (log, crashes, bin) become writable, and the credential
  # material one level up at ~/.gemini stays read-only and readable.
  AGY_STATE_DIR="${HOME:-/root}/.gemini/antigravity-cli"
  _AGY_HOME_CHECK="$(agy_assert_disposable_home)" || die_precondition "$_AGY_HOME_CHECK"
  # Mount points must exist before the read-only root bind. These are empty
  # directories agy itself also creates; credential material in the parent
  # .gemini directory stays read-only. Fail open: a mkdir error is bwrap's to report.
  # bwrap cannot --tmpfs onto a symlink (agy 1.5.2 symlinks parts of this dir): resolve, fail closed outside ~/.gemini.
  AGY_STATE_LOG="$(agy_bind_target "$AGY_STATE_DIR/log")" || die_precondition "$AGY_STATE_LOG"
  AGY_STATE_CRASHES="$(agy_bind_target "$AGY_STATE_DIR/crashes")" || die_precondition "$AGY_STATE_CRASHES"
  # bin/ too: agy rewrites bin/agentapi on every run, so a read-only bin/ makes any run_command fail with EROFS.
  AGY_STATE_BIN="$(agy_bind_target "$AGY_STATE_DIR/bin")" || die_precondition "$AGY_STATE_BIN"
  mkdir -p "$AGY_STATE_LOG" "$AGY_STATE_CRASHES" "$AGY_STATE_BIN" || true
  # live agy (probed 2026-12-02): an id that ends in -low|-medium|-high|-xhigh takes its tier from the id and
  # accepts only the SAME --effort (or none); any other id (gemini-pro-orchestrator, an unknown short name) is
  # `--effort is not supported for model`. So effort is sent only for a tier-suffixed id, and then it is the suffix.
  case "$MODEL" in
    *-low|*-medium|*-high|*-xhigh)
      AGY_EFFORT="${MODEL##*-}"
      AGY_CLAMPED="$(agy_effort_clamp "$EFFORT")"
      if [ "$AGY_EFFORT" != "$AGY_CLAMPED" ] && [ "$AGY_EFFORT" != "$EFFORT" ]; then
        printf 'agy effort %s (clamped %s) folded to %s: model id encodes the tier\n' \
          "$EFFORT" "$AGY_CLAMPED" "$AGY_EFFORT" >&2
      fi ;;
    *)
      # No tier suffix: effort is sent only when the caller or the strict roster asked for one (their pin wins);
      # the script's own xhigh default is never forced onto an id that may reject it.
      if [ "$EFFORT_EXPLICIT" -eq 1 ] || [ "$STRICT_ROSTER" -eq 1 ] || [ "$STRICT_CONTRACT" -eq 1 ]; then
        AGY_EFFORT="$(agy_effort_clamp "$EFFORT")"
      else
        AGY_EFFORT=""
      fi ;;
  esac
  AGY_PRINT_TIMEOUT="$(agy_print_timeout "$AUTHOR_HARD_SPEC")" || die_precondition "$AGY_PRINT_TIMEOUT"
  _agy_deny_args=""
  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -eq 1 ] && [ "${#NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}" -gt 0 ]; then
    printf -v _agy_deny_args ' %q' "${NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}"
  fi
  # The agy result's usage (input / output / thinking) reaches the result JSON's `usage` field, so
  # the dispatch_usage/1 ledger row carries it. `null` until the envelope has been read; an agy run
  # whose usage cannot be read still authors exactly as before.
  AUTHOR_USAGE_JSON="null"
  AGY_ENVELOPE="$(mktemp -t dispatch-author-agy-envelope-XXXXXX)" || die_precondition "cannot create the agy envelope temp file"
  AGY_USAGE_FILE="$(mktemp -t dispatch-author-agy-usage-XXXXXX)" || die_precondition "cannot create the agy usage temp file"
  _AGY_ENVELOPE_JS='
const fs = require("fs");
let env = null;
try {
  const line = fs.readFileSync(process.argv[1], "utf8").split("\n").filter((l) => l.trim()).pop();
  if (line) env = JSON.parse(line);
} catch (e) { env = null; }
if (env && typeof env === "object" && typeof env.response === "string") {
  const buf = Buffer.from(env.response, "utf8");
  let off = 0;
  while (off < buf.length) off += fs.writeSync(1, buf, off, buf.length - off);
}
let usage = null;
if (env && env.usage && typeof env.usage === "object" && !Array.isArray(env.usage)) usage = env.usage;
try { fs.writeFileSync(process.argv[2], JSON.stringify(usage)); } catch (e) { /* usage is optional */ }
'
  {
    printf '#!/usr/bin/env bash\n'
    printf 'cd %q || exit 9\n' "$AGY_CWD"
    # The prompt travels on STDIN as stream-json (lib/agy-stream-json.js appends the stream flags and
    # re-emits the `result` event as the legacy json envelope, like dispatch-review.sh), so there is
    # no argv-size ceiling. The envelope goes to a side file and the wrapper then prints
    # result.response on stdout byte for byte, exactly as the response emit did, so the captured
    # draft is unchanged; the envelope's usage lands next to it for the result JSON. The helper's
    # exit status stays the wrapper's.
    printf 'node %q run --prompt-file %q --emit envelope -- bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm --tmpfs /run/user --bind %q %q --tmpfs %q --tmpfs %q --tmpfs %q%s --unshare-pid --die-with-parent --chdir %q %q --model %q %s --dangerously-skip-permissions --print-timeout %q > %q\n' \
      "$_AUTHOR_SELF_DIR/lib/agy-stream-json.js" "$PROMPT_FILE" \
      "$AGY_CWD" "$AGY_CWD" "$AGY_STATE_LOG" "$AGY_STATE_CRASHES" "$AGY_STATE_BIN" \
      "$_agy_deny_args" \
      "$AGY_CWD" "$AGY_BIN" "$MODEL" "${AGY_EFFORT:+--effort $AGY_EFFORT}" "$AGY_PRINT_TIMEOUT" \
      "$AGY_ENVELOPE"
    printf '_agy_rc=$?\n'
    printf 'node -e %q %q %q\n' "$_AGY_ENVELOPE_JS" "$AGY_ENVELOPE" "$AGY_USAGE_FILE"
    printf 'exit "$_agy_rc"\n'
  } > "$RUN_SH"
  chmod +x "$RUN_SH"
  # agy ignores SIGTERM. The shared kill-after (author_kill_grace /
  # author_remap_kill_exit) escalates to KILL and maps 137 back to 124 only
  # after the deadline has elapsed, so an early SIGKILL is not a timeout.
  author_kill_grace
  set +e
  AGY_TIMEOUT_START=$SECONDS
  author_watch_prepare
  ${_AUTHOR_BUS_PFX[@]+"${_AUTHOR_BUS_PFX[@]}"} ${_AUTHOR_SCOPE_PFX[@]+"${_AUTHOR_SCOPE_PFX[@]}"} "${AUTHOR_WATCH_CMD[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} script -qec "$RUN_SH" "$RAW_LOG" >/dev/null 2>&1
  RUNNER_EXIT=$?
  author_remap_kill_exit "$AGY_TIMEOUT_START"
  set -e
  rm -rf "$RUN_SH"
  # Usage from the envelope (never a guess): an object or null, nothing else reaches the result JSON.
  if [ -s "$AGY_USAGE_FILE" ]; then
    _agy_usage="$(node -e '
      const fs = require("fs");
      let u = null;
      try {
        const v = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (v && typeof v === "object" && !Array.isArray(v)) u = v;
      } catch (e) { u = null; }
      process.stdout.write(JSON.stringify(u));
    ' "$AGY_USAGE_FILE" 2>/dev/null || true)"
    if [ -n "$_agy_usage" ]; then
      AUTHOR_USAGE_JSON="$_agy_usage"
    fi
  fi
fi

author_note_watch

# ── local rate-limit retry (01M9K9EM79K96S5PTNVZQ6WQER) ──────────────────────────────────────
# A local gateway that answers 429 / concurrency_limit_exceeded is telling us to come back, not
# that the model name is wrong. Before classifying a nonzero exit, give the local rail its retry
# budget: honour Retry-After (default 5s) plus 0-30% jitter, up to LOCAL_RETRY_MAX attempts. The
# retry re-launches the same cc-shim child (the local rail's transport) and nothing else — a cloud
# runner, an agy/grok/codex run, a watcher kill and a timeout are all left exactly as they were.
if [[ "${RUNNER_EXIT:-0}" -ne 0 ]] && [[ -z "${AUTHOR_WATCH_KIND:-}" ]] \
   && [[ "$CODEX_TRANSPORT" -eq 0 ]] && [[ "$RUNNER" = "cc-shim" ]] && local_retry_allowed; then
  LOCAL_RETRY_MAX="${AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES:-4}"
  [[ "$LOCAL_RETRY_MAX" =~ ^[1-9][0-9]*$ ]] || LOCAL_RETRY_MAX=4
  _DA_RATE_LIMITED=""
  while [[ "${RUNNER_EXIT:-0}" -ne 0 ]] && [[ "$LOCAL_RETRY_ATTEMPTS" -lt "$LOCAL_RETRY_MAX" ]]; do
    _rl_sig="$(local_rate_limit_signal)"
    [[ -n "$_rl_sig" ]] || break
    read -r _rl_secs _rl_kind <<<"$_rl_sig"
    LOCAL_RETRY_ATTEMPTS=$((LOCAL_RETRY_ATTEMPTS + 1))
    _DA_RATE_LIMITED="$_rl_kind"
    _rl_wait=5
    [[ "$_rl_secs" =~ ^[0-9]+$ ]] && (( _rl_secs > 0 )) && _rl_wait="$_rl_secs"
    _rl_sleep="$(local_rate_limit_wait "$_rl_wait")"
    printf 'dispatch-author: local gateway %s (attempt %d/%s); retrying in %ss\n' \
      "$_rl_kind" "$LOCAL_RETRY_ATTEMPTS" "$LOCAL_RETRY_MAX" "$_rl_sleep" >&2
    # Unconditional: DISPATCH_QUIET mutes progress notes, never the throttle backoff (01M9K9EM79K96S5PTNVZQ6WQER).
    sleep "$_rl_sleep"
    # Fresh scratch cwd AND the local bwrap wrap per attempt (retry-scratch-stale): the cc-shim
    # branch already collected against and removed the first scratch, so the retry rebuilds both
    # through the same helper the first launch used — a retry that only mktemp'd CCSHIM_CWD left
    # _LOCAL_WRAP binding the deleted directory. cleanup() removes whatever CCSHIM_CWD points at
    # when the run ends.
    ccshim_scratch_setup
    # Fresh capture files per attempt: a stale 429 in the previous attempt's log would otherwise
    # re-trigger the classifier on an attempt that never ran.
    : > "$RAW_LOG" 2>/dev/null || true
    [[ -n "${RUNNER_ERR_FILE:-}" ]] && : > "$RUNNER_ERR_FILE" 2>/dev/null || true
    author_watch_prepare "$RUNNER_ERR_FILE"
    set +e
    author_ccshim_launch
    _ACCT_CHILD=$!
    trap _acct_forward TERM INT HUP
    wait "$_ACCT_CHILD"; RUNNER_EXIT=$?
    trap - TERM INT HUP
    set -e
    # The watcher's verdict belongs to the attempt that just ran: read it BEFORE the loop
    # re-arms it. A watcher kill (idle/hard timeout) names its own kind and is never a
    # throttle, so stop retrying and leave classification to the watcher path below.
    author_note_watch
    [[ -z "${AUTHOR_WATCH_KIND:-}" ]] || break
  done
  # Classify from the FINAL captured output only: the last attempt's failure decides the kind.
  # A stale kind from an earlier attempt must never label a non-throttle failure (a final
  # attempt that dies of, say, a missing binary is runner_failed, not rate_limited), and an
  # attempt that ended in a watcher kill keeps the watcher's own classification.
  _rl_final=""
  if [[ "${RUNNER_EXIT:-0}" -ne 0 ]] && [[ -z "${AUTHOR_WATCH_KIND:-}" ]]; then
    _rl_final="$(local_rate_limit_signal)"
  fi
  if [[ -n "$_rl_final" ]] && [[ "$LOCAL_RETRY_ATTEMPTS" -ge "$LOCAL_RETRY_MAX" ]]; then
    _DA_RATE_LIMITED="${_rl_final#* }"
  else
    _DA_RATE_LIMITED=""
  fi
fi

# Exit-first classification: deadline / incomplete tree / any nonzero precede
# ALL content reads (witness, session, empty check). Bytes written during
# cleanup cannot recover an authored result.
if [[ "$CODEX_TRANSPORT" -eq 1 ]]; then
  if [[ "$CODEX_DEADLINE_HIT" -eq 1 ]]; then
    die_runner_failed "${RUNNER_EXIT:-124}"
  fi
  if [[ "$CODEX_INCOMPLETE_TREE" -eq 1 ]]; then
    die_runner_failed "${RUNNER_EXIT:-1}"
  fi
fi

if [[ "$RUNNER_EXIT" -ne 0 ]]; then
  die_runner_failed "$RUNNER_EXIT"
fi
rm -f "$RUNNER_ERR_FILE" 2>/dev/null || true

# Codex transport gates (only after exit 0 + fully reaped tree).
# Artifact integrity precedes settle; hardened content checks run after settle on
# the final bytes so empty_output stays the post-settle classification for blank
# stdout, while any non-empty result must still clear chrome+witness+session.
if [[ "$CODEX_TRANSPORT" -eq 1 ]]; then
  if ! codex_transport_check_all_artifacts "$CODEX_RUN_DIR"; then
    emit_result "runner_failed" "$RAW_LOG" "codex transport artifact integrity failed" 3 ", \"transport_status\": \"exit_failure\"" transport_integrity
  fi
fi

# Fail-closed checks model content, not pseudo-TTY chrome.
# `script -qec` always emits chrome lines; strip CR and those lines before
# checking for non-whitespace output.
# Bounded settle-wait for late-flush
# (Codex: settle never converts a prior exit-first/incomplete-tree rejection
# into authored — those paths already exited above. Post-settle content still
# faces unconditional chrome/witness/session gates below.)
if [[ "$RUNNER" = "cc-shim" || "$RUNNER" = "claude-native" ]]; then
  wait_output_quiescent "$RAW_LOG" "${AUTOPILOT_SETTLE_MS:-60000}" 30000 || true
else
  wait_output_quiescent "$RAW_LOG" "${AUTOPILOT_SETTLE_MS:-60000}" || true
fi

if [[ "$STRICT_CONTRACT" -eq 1 ]]; then
  CONTAINMENT_POST_STATUS="$(git -C "$REPO_ROOT" status --porcelain 2>/dev/null || true)"
  CONTAINMENT_POST_HEAD="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || true)"
  if [[ "$CONTAINMENT_PRE_STATUS" != "$CONTAINMENT_POST_STATUS" || "$CONTAINMENT_PRE_HEAD" != "$CONTAINMENT_POST_HEAD" ]]; then
    emit_result "containment_breach" "$RAW_LOG" "containment_breach: repo state changed during dispatch; output is quarantined for manual recovery" 4 "$(strict_result_fields "breach")"
  fi
fi

# grep -c (not -q): -q exits at first match and SIGPIPEs tr/sed under pipefail — a
# multi-KB capture then misclassifies as empty ~97% of the time (measured 2026-07-05).
if ! tr -d '\r' < "$RAW_LOG" \
  | sed '/^Script started on /d; /^Script done on /d' \
  | grep -c '[^[:space:]]' > /dev/null; then
  # No output at all: a named upstream HTTP quota/rate failure in the captures (stdout/
  # stderr/last-message) is the real cause — fail closed with that, never as a bare
  # empty_output. Other codes (5xx, 4xx) keep the legacy empty_output classification.
  upstream_error_scan
  if [[ "$UPSTREAM_ERROR_JSON" == *'"found":true'* ]]; then
    _ue_class="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).class??"other"))}catch{process.stdout.write("other")}})' 2>/dev/null || true)"
    case "$_ue_class" in
      quota_exhausted|rate_limited)
        _ue_status="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status??""))}catch{}})' 2>/dev/null || true)"
        _ue_line="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).first_line??""))}catch{}})' 2>/dev/null || true)"
        if [[ "$_ue_class" = "quota_exhausted" ]]; then
          emit_result "quota_exhausted" "$RAW_LOG" "upstream HTTP ${_ue_status}: ${_ue_line}" 6
        else
          emit_result "rate_limited" "$RAW_LOG" "upstream HTTP ${_ue_status}: ${_ue_line}" 3
        fi
        ;;
    esac
  fi
  emit_result "empty_output" "$RAW_LOG" "no non-whitespace output from runner — fail-closed" 1
fi

# Positive completion predicate for non-codex runners: exactly one derived BEGIN
# and one END (dispatch-review locator family, including grok glued-preamble split
# and duplicate-BEGIN handling). Missing/incomplete frame or tool-narration inside
# the frame ⇒ truncated/5. Gated on the same RUNNER != codex condition as wrap
# so --runner codex without CODEX_TRANSPORT is not classified truncated, and a
# non-codex runner with CODEX_TRANSPORT=1 still strips the frame.
if [[ "$RUNNER" != "codex" ]]; then
  PARSE_INPUT="$RAW_LOG"
  AUTHOR_PARSE_FILE="$(mktemp -t dispatch-author-parse-XXXXXX)"
  tr -d '\r' < "$RAW_LOG" | sed '/^Script started on /d; /^Script done on /d' > "$AUTHOR_PARSE_FILE"
  PARSE_INPUT="$AUTHOR_PARSE_FILE"
  if [[ "$RUNNER" = "grok" ]]; then
    GROK_SPLIT="$(mktemp -t dispatch-author-grok-parse-XXXXXX)"
    awk -v begin="$BEGIN" '
      { line = $0; sub(/\r$/, "", line) }
      !done && line == begin { done = 1 }
      !done {
        i = index($0, "<<<AUTOPILOT-AUTHOR-")
        if (i > 1) { print substr($0, 1, i - 1); print substr($0, i); done = 1; next }
      }
      { print }
    ' "$PARSE_INPUT" > "$GROK_SPLIT"
    rm -f "$AUTHOR_PARSE_FILE"
    AUTHOR_PARSE_FILE="$GROK_SPLIT"
    PARSE_INPUT="$AUTHOR_PARSE_FILE"
  fi
  AUTHOR_BLOCK_FILE="$(mktemp -t dispatch-author-block-XXXXXX)"
  FRAME_CLOSE_FILE="$(mktemp -t dispatch-author-frame-close-XXXXXX)"
  CHROME_MAX_LINES="${AUTOPILOT_AUTHOR_CHROME_MAX_LINES:-200}"
  CHROME_MAX_BYTES="${AUTOPILOT_AUTHOR_CHROME_MAX_BYTES:-65536}"
  PARSE_RC=0
  awk -v begin="$BEGIN" -v end="$END" -v derived="$DERIVED" \
      -v chrome_max_lines="$CHROME_MAX_LINES" -v chrome_max_bytes="$CHROME_MAX_BYTES" \
      -v close_file="$FRAME_CLOSE_FILE" '
    BEGIN { started=0; ended=0; leading=1; chrome_lines=0; chrome_bytes=0; bail=0; pending_close=0 }
    {
      sub(/\r$/, "", $0)
      if (leading) {
        if ($0 ~ /^[[:space:]]*$/) { next }
        if ($0 == begin) { leading=0; started=1; next }
        if (index($0, "AUTOPILOT-AUTHOR") || index($0, "AUTOPILOT-END") || index($0, derived)) {
          bail=7; exit 7
        }
        echo_line = $0
        sub(/^[[:space:]]*>[[:space:]]?/, "", echo_line)
        sub(/^[[:space:]]+/, "", echo_line)
        if (echo_line ~ /^diff --git [^[:space:]]+ [^[:space:]]+$/ \
            || echo_line ~ /^@@ -[0-9]+(,[0-9]+)? \+[0-9]+(,[0-9]+)? @@/ \
            || echo_line ~ /^Diff under review:[[:space:]]*$/ \
            || echo_line ~ /^FINDINGS:[[:space:]]*one finding per line, or the single word none[[:space:]]*$/ \
            || echo_line ~ /^<one finding per line>[[:space:]]*$/) {
          bail=9; exit 9
        }
        chrome_lines += 1
        chrome_bytes += length($0) + 1
        if (chrome_lines > chrome_max_lines || chrome_bytes > chrome_max_bytes) { bail=8; exit 8 }
        next
      }
      if (!started) { next }
      if ($0 == begin) {
        if (ended || pending_close) { bail=3; exit 3 }
        pending_close=1
        next
      }
      if (pending_close) {
        if ($0 !~ /^[[:space:]]*$/) { bail=3; exit 3 }
        next
      }
      if (ended) {
        if ($0 !~ /^[[:space:]]*$/) {
          bail=6; exit 6
        }
        next
      }
      if ($0 == end) {
        ended=1
        next
      }
      print $0
    }
    END {
      if (bail) { exit bail }
      if (!started) { exit 2 }
      if (pending_close) { ended=1 }
      if (!ended) { exit 5 }
      if (close_file != "") {
        print (pending_close ? "begin-marker" : "end-marker") > close_file
      }
    }
  ' "$PARSE_INPUT" > "$AUTHOR_BLOCK_FILE" || PARSE_RC=$?
  rm -f "$FRAME_CLOSE_FILE"
  if [ "$PARSE_RC" -ne 0 ]; then
    # No AUTHOR/END frame and the captures name an upstream HTTP quota/rate failure
    # (e.g. a gateway 429 printed instead of the frame): that is the real cause —
    # fail closed with it, never as a bare frame_missing. Other parse failures
    # keep their truncated classification unchanged.
    if [ "$PARSE_RC" = 2 ] || [ "$PARSE_RC" = 5 ]; then
      upstream_error_scan
      if [[ "$UPSTREAM_ERROR_JSON" == *'"found":true'* ]]; then
        _pf_class="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).class??"other"))}catch{process.stdout.write("other")}})' 2>/dev/null || true)"
        case "$_pf_class" in
          quota_exhausted|rate_limited)
            _pf_status="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).status??""))}catch{}})' 2>/dev/null || true)"
            _pf_line="$(printf '%s' "$UPSTREAM_ERROR_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).first_line??""))}catch{}})' 2>/dev/null || true)"
            if [ "$_pf_class" = "quota_exhausted" ]; then
              emit_result "quota_exhausted" "$RAW_LOG" "upstream HTTP ${_pf_status}: ${_pf_line}" 6
            else
              emit_result "rate_limited" "$RAW_LOG" "upstream HTTP ${_pf_status}: ${_pf_line}" 3
            fi
            ;;
        esac
      fi
    fi
    case "$PARSE_RC" in
      5) emit_result "truncated" "$RAW_LOG" "end_missing" 5 ;;
      2|7)
        # Both derived markers are present in the model output but no line IS the opening
        # marker: the model emitted the frame, just not on separate lines (e.g. the whole
        # `BEGIN<payload>END` on one line). Name it instead of folding it into frame_missing.
        # Still truncated/5 — the author path never accepts it. frame_derived is the run's
        # marker id (visible in the model's own output; not a secret) so a caller with a
        # stricter, caller-specific contract (the readiness probe) can verify the nonce.
        if grep -qF -- "$BEGIN" "$AUTHOR_PARSE_FILE" && grep -qF -- "$END" "$AUTHOR_PARSE_FILE"; then
          emit_result "truncated" "$RAW_LOG" "frame_format" 5 ", \"frame_derived\": \"${DERIVED}\""
        fi
        emit_result "truncated" "$RAW_LOG" "frame_missing" 5 ;;
      *) emit_result "truncated" "$RAW_LOG" "frame_missing" 5 ;;
    esac
  fi
  if awk '
    BEGIN { found = 0 }
    {
      line = $0
      sub(/\r$/, "", line)
      if (line ~ /^```[[:space:]]*(tool|tool_call|function_call)([[:space:]]|$)/) found = 1
      if (index(line, "<tool_call>")) found = 1
    }
    END { exit(found ? 0 : 1) }
  ' "$AUTHOR_BLOCK_FILE"; then
    emit_result "truncated" "$RAW_LOG" "tool_narration" 5
  fi
  cat "$AUTHOR_BLOCK_FILE" > "$RAW_LOG"
fi

# Codex hardened content checks — unconditional once stdout is non-empty.
# Remove the has-chrome-frame bypass: missing chrome is runner_failed, same as
# witness or session-id failure. No normalization / fallback / recovery path.
if [[ "$CODEX_TRANSPORT" -eq 1 ]]; then
  if ! codex_transport_has_chrome_frame "$CODEX_STDERR"; then
    emit_result "runner_failed" "$RAW_LOG" "codex transport chrome frame missing" 3 ", \"transport_status\": \"exit_failure\"" transport_chrome
  fi
  if ! codex_transport_verify_witness "$CODEX_STDOUT" "$CODEX_SIDECAR"; then
    emit_result "runner_failed" "$RAW_LOG" "codex transport witness verification failed" 3 ", \"transport_status\": \"exit_failure\"" transport_witness
  fi
  if ! CODEX_SESSION_ID="$(codex_transport_extract_session_id "$CODEX_STDERR")"; then
    CODEX_SESSION_ID=""
    emit_result "runner_failed" "$RAW_LOG" "codex transport session id extraction failed" 3 ", \"transport_status\": \"exit_failure\""
  fi
fi

AUTHOR_EXTRA="$(strict_result_fields "clean")"
if [[ "$CODEX_TRANSPORT" -eq 1 && -n "$CODEX_SESSION_ID" ]]; then
  AUTHOR_EXTRA="${AUTHOR_EXTRA}, \"session_id\": \"$(json_escape "$CODEX_SESSION_ID")\""
fi
if [[ "$RUNNER" = "kimi" && -n "${KIMI_BROKER_OUT:-}" && -s "${KIMI_BROKER_OUT:-}" ]]; then
  _kimi_usage_json="$(node -e '
    try {
      const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (d && d.usage && typeof d.usage === "object") process.stdout.write(JSON.stringify(d.usage));
    } catch (_) {}
  ' "$KIMI_BROKER_OUT" 2>/dev/null || true)"
  [ -n "$_kimi_usage_json" ] && AUTHOR_EXTRA="${AUTHOR_EXTRA}, \"usage\": ${_kimi_usage_json}"
fi
emit_result "authored" "$RAW_LOG" "null" 0 "$AUTHOR_EXTRA"
