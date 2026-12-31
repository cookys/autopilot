#!/usr/bin/env bash
# dispatch-foreman.sh — a NON-Claude engine in the foreman seat (Shape B, design round 2:
# project/plans/_archive/2026/09/2026-09-13-non-claude-foreman-rail-design.md; build plan
# project/plans/_archive/2026/09/2026-09-13-foreman-rail-b-build.md). Owner ruling 2026-09-13: quota is the motive,
# so the foreman must actually hold the loop — this rail lets kimi orchestrate hands through
# the existing rails (dispatch-hetero.sh / dispatch-review.sh / wait-dispatch-results.js) and
# enforces, in the rail and not in the prompt, what hooks/foreman-guard.js enforces for a Claude
# foreman. The verdict stays at depth 0: this rail produces branches and files, never a merge.
#
# Usage:
#   dispatch-foreman.sh --brief-file <path> --plan-file <path> --model <name>
#       [--base <ref>]            # default HEAD of the main checkout; pinned to a SHA at start
#       [--run-id <id>]           # default foreman-<epoch>-<pid>; also names the branch/run dir
#       [--run-dir <dir>]         # default ${TMPDIR:-/tmp}/autopilot-foreman-runs/<run_id>
#       [--ledger <path>]         # with --run-id: R1 detach (setsid kill-survival, durable result
#                                 #   at <ledger>.results/<run_id>.foreman.{result.json,exit})
#       [--tool-cap <n>]          # Bash tool-call cap; default = foreman-guard's knob
#                                 #   (foreman_guard.bash_cap / AUTOPILOT_FOREMAN_GUARD_BASH_CAP, 40)
#       [--timeout <secs>]        # deadline for the foreman turn; default 3600
#       [--handoff-timeout <secs>]# deadline for the forced handoff turn; default 300
#       [--poll <secs>]           # stream poll interval; default 1
#       [--env-passthrough NAME]  # repeatable: an extra env var the foreman may see
#       [--kimi-bin <bin>]        # test seam
#       [--codex-bin <bin>]       # test seam
#       [--sibling-ref-prefix refs/heads/x/]  # repeatable: a ref namespace ANOTHER concurrent
#                                 #   run on this repo owns (e.g. a sibling foreman's own
#                                 #   refs/heads/foreman/ or refs/heads/hands/<other-run>/) —
#                                 #   same flag, same validation as dispatch-hetero.sh's (308
#                                 #   BACKLOG #46, gap 2: two foremen on one repo otherwise mark
#                                 #   each other main_checkout_mutated). This run's own
#                                 #   refs/heads/foreman/<run-id> and hands/<run-id>/* are ALWAYS
#                                 #   exempt without this flag; declare siblings explicitly.
#       [--sibling-path-prefix <dir>/]  # repeatable: a checkout-relative directory ANOTHER
#                                 #   concurrent run writes its own rail I/O into; pruned from
#                                 #   the fingerprint's stat walk only (same semantics as
#                                 #   dispatch-hetero.sh's flag of the same name).
#       [--verify-cmd <command>]  # repeatable. Written into the hand command in
#                                 #   protocol.md so the hand's dispatch-hetero.sh
#                                 #   receives it. Omit both this and --no-verify-tip
#                                 #   to leave tip-verify source resolution to the hand.
#       [--no-verify-tip]         # forwarded the same way, with a fixed
#                                 #   --no-verify-reason (dispatch-hetero refuses
#                                 #   a skip without one). Mutually exclusive with
#                                 #   --verify-cmd. Not accepted on --resume (the
#                                 #   protocol was already written).
#       [--keep]                  # accepted for compatibility; the worktree is always kept
#       [--json]                  # (default) one JSON object on stdout
#   dispatch-foreman.sh --resume --run-dir <dir> --answer-file <path> [same knobs]
#       # depth 0 answers an ESCALATION: one more turn in the SAME worktree (kimi refuses to
#       # resume a session from a different cwd — measured 2026-09-13, probe p6)
#
#   --model is REQUIRED (no default). The foreman is grok 4.7 low by rule; kimi is selectable
#   only under the fleet/autopilot gate exception, via AUTOPILOT_FOREMAN_ALLOW_KIMI=1.
#   This rail only drives the kimi CLI: a --model that does not start with "kimi" exits 2
#   (run the main line as foreman with dispatch-hetero.sh for a grok foreman).
#
# What the RAIL owns (design §4, each one a mechanism with a test):
#   1 audit log OUTSIDE the worktree — <run_dir>/foreman.stream.jsonl is kimi's stream-json
#     as it was emitted; the worktree cannot rewrite it. kimi's own session store
#     (~/.kimi-code/) is resume state, not audit, and the result says so.
#   2 tool cap — the SAME constant foreman-guard reads. Every stream line is parsed as JSON
#     (a hand's leaked stdout appears as a NON-JSON line — probe p1 — so a substring grep
#     would over-count); assistant tool_calls named Bash are counted; call N > cap kills the
#     foreman's whole process group and forces ONE handoff turn (`kimi -c`, same cwd,
#     measured to resume a killed session — probe p8) under its own cap of 5.
#   3 verdict at depth 0 — main checkout fingerprinted before/after with the ONE shared
#     implementation (scripts/lib/main-checkout-boundary.sh); the only refs allowed to move
#     are refs/heads/<foreman branch> and refs/heads/hands/<run_id>/*. A foreman HEAD that
#     is a merge commit or does not descend from base is `foreman_integrated`; foreman
#     commits pass scripts/check-hands-commit.js. Hands' commits are dispatch-hetero's own
#     gate's business; this rail lists the hands branches and their heads, verified by git.
#   4 env — allowlist, not scrub: PATH HOME TERM LANG LC_* XDG_RUNTIME_DIR TMPDIR KIMI_*
#     AUTOPILOT_* plus --env-passthrough, plus HANDS_GIT_ENV (push/fetch block, inherited by
#     every child kimi spawns). Anything else — endpoint tokens, cloud credentials — is not
#     in the foreman's environment; a nested rail that needs them reads its own files.
#     Network egress is NOT bounded (kimi has MCP http/sse) → egress_policy "unbounded".
#   5 containment — when systemd-run --user --scope works, kimi is launched inside a
#     transient user scope (still via setsid, so the pid-as-pgid kill stays a fallback)
#     and cap, deadline, normal exit, SIGTERM, and SIGINT reap that scope, which also
#     kills descendants that called setsid themselves. A scope counts only after the
#     unit is active (or has an ActiveEnterTimestamp). If systemd-run fails to start,
#     that turn is rerun with the plain setsid launch and reported as setsid. Without
#     a usable user scope the rail keeps the setsid session kill. JSON containment is
#     cgroup only after every turn's scope verifies empty, otherwise setsid.
#     WORKER_CONTAINMENT_FORCE_NO_CGROUP=1 forces the fallback.
#     Hands dispatched with ledger coords are their own sessions by the detach contract
#     and SURVIVE the foreman's death — reported, never killed.
#   6 worktree budget — AUTOPILOT_WORKTREE_ROOT_RUN_ID / AUTOPILOT_ROOT_RUN_ID forwarded
#     unchanged; AUTOPILOT_DISPATCH_DEPTH=1 so hands land at depth 2.
#
# Protocol the foreman is given (written by the rail to <run_dir>/protocol.md, ≤ 1 KB -p):
#   inputs   <run_dir>/brief.md, <run_dir>/plan.md (read-only copies)
#   outputs  <run_dir>/REPORT.md (done + NOT done, named), <run_dir>/HANDOFF.md on cap/deadline,
#            <run_dir>/ESCALATION.md to hand a question to depth 0 (then STOP)
#   hands    dispatch-hetero.sh --branch hands/<run_id>/<unit> --base <base_sha> --ledger ...
#            wait with wait-dispatch-results.js; never git merge / push / checkout main
#
# Output (stdout, one JSON object; also the durable result under --ledger):
#   status      completed | escalated | tool_cap_reached | deadline_expired | foreman_failed |
#               main_checkout_mutated | main_checkout_unverified | foreman_integrated |
#               unsafe_commit_content | content_check_unverified | precondition_failed
#   run_id run_dir worktree foreman_branch foreman_head base_sha foreman_commits
#   hands_branches [{branch,head}]   report_written report_path   handoff_written handoff_path
#   escalation_path   session_id   stream_log   tool_calls tool_cap   containment
#   env_policy env_passthrough[] egress_policy   deadline_secs elapsed_secs
#   main_checkout_boundary   error
# Exit: 0 completed|escalated; 1 every other status; 2 precondition_failed.
#
# Measured before this rail was written (kimi 0.41.0, 2026-09-13, evidence dir
# evidence/2026-09-13-non-claude-foreman/kimi-probes/): -p runs tools; native Read
# and Write reach paths outside cwd (p7); -r from another cwd is refused (p6); setsid + kill
# of the process group leaves no kimi behind and `-c` in the same cwd resumes the killed
# session with its memory (p8); an allowlisted `env -i` is enough for kimi to run (p7).
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR/GIT_WORK_TREE/... (git hook,
# `!` alias, `rebase --exec`) would redirect the `git rev-parse --show-toplevel` below and
# every worktree call to the caller's repo. Clear the repo-selecting GIT_* set before any
# argument or git call. Contract and rationale: lib/git-env-sanitize.sh.
. "$SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
# shellcheck source=lib/json-emit.sh
source "$SELF_DIR/lib/json-emit.sh"
# shellcheck source=lib/dispatch-branch-ledger.sh
source "$SELF_DIR/lib/dispatch-branch-ledger.sh"
# shellcheck source=lib/worktree-intent.sh
source "$SELF_DIR/lib/worktree-intent.sh"
# shellcheck source=lib/dispatch-detach.sh
source "$SELF_DIR/lib/dispatch-detach.sh"
# shellcheck source=lib/worker-containment.sh
source "$SELF_DIR/lib/worker-containment.sh"
# shellcheck source=lib/scope-memory.sh
source "$SELF_DIR/lib/scope-memory.sh"
source "$SELF_DIR/lib/foreman-backend.sh"
# shellcheck source=lib/agent-event-emit.sh
[ -r "$SELF_DIR/lib/agent-event-emit.sh" ] && . "$SELF_DIR/lib/agent-event-emit.sh" && {
  agent_event_emit_init "foreman" "kimi" "${RUN_ID:-}"
  agent_event_emit_accepted
  agent_event_emit_register_exit_trap
} || true

BRIEF_FILE=""; PLAN_FILE=""; MODEL=""; BASE_REF=""; RUN_ID=""; RUN_DIR=""
LEDGER=""; TOOL_CAP=""; TIMEOUT_SECS=3600; HANDOFF_TIMEOUT=300; POLL=1
KIMI_BIN="kimi"; CODEX_BIN="codex"; KEEP=0; RESUME=0; ANSWER_FILE=""
FOREMAN_BACKEND=""; GROK_BIN="grok"; MAX_TURNS=12
VERIFY_CMDS=(); NO_VERIFY_TIP=0
ENV_PASSTHROUGH=()
# --sibling-ref-prefix / --sibling-path-prefix (308 BACKLOG #46, gap 2): declared here, raw and
# unvalidated, so the arg loop below can stay a plain case statement; validated once the shared
# lib (and its die_precondition-calling validators) is sourced, right before the fingerprint.
MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES=()
MAIN_CHECKOUT_FP_EXCLUDE_PATHS=()
ORIG_ARGS=("$@")

while [ $# -gt 0 ]; do
  case "$1" in
    --brief-file) BRIEF_FILE="${2:-}"; shift 2 ;;
    --plan-file) PLAN_FILE="${2:-}"; shift 2 ;;
    --model) MODEL="${2:-}"; shift 2 ;;
    --foreman-backend) FOREMAN_BACKEND="${2:-}"; shift 2 ;;
    --grok-bin) GROK_BIN="${2:-}"; shift 2 ;;
    --max-turns) MAX_TURNS="${2:-}"; shift 2 ;;
    --base) BASE_REF="${2:-}"; shift 2 ;;
    --run-id) RUN_ID="${2:-}"; shift 2 ;;
    --run-dir) RUN_DIR="${2:-}"; shift 2 ;;
    --ledger) LEDGER="${2:-}"; shift 2 ;;
    --tool-cap) TOOL_CAP="${2:-}"; shift 2 ;;
    --timeout) TIMEOUT_SECS="${2:-}"; shift 2 ;;
    --handoff-timeout) HANDOFF_TIMEOUT="${2:-}"; shift 2 ;;
    --poll) POLL="${2:-}"; shift 2 ;;
    --env-passthrough) ENV_PASSTHROUGH+=("${2:-}"); shift 2 ;;
    --kimi-bin) KIMI_BIN="${2:-}"; shift 2 ;;
    --codex-bin) CODEX_BIN="${2:-}"; shift 2 ;;
    --sibling-ref-prefix) MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES+=("${2:-}"); shift 2 ;;
    --sibling-path-prefix) MAIN_CHECKOUT_FP_EXCLUDE_PATHS+=("${2:-}"); shift 2 ;;
    --keep) KEEP=1; shift ;;
    --resume) RESUME=1; shift ;;
    --answer-file) ANSWER_FILE="${2:-}"; shift 2 ;;
    --verify-cmd) VERIFY_CMDS+=("${2:-}"); shift 2 ;;
    --no-verify-tip) NO_VERIFY_TIP=1; shift ;;
    --json) shift ;;
    -h|--help) sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'dispatch-foreman: unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
done

# ---------------------------------------------------------------- result plumbing
STATUS=""; ERROR=""; WT=""; BRANCH=""; BASE_SHA=""; FOREMAN_HEAD=""; FOREMAN_COMMITS=0
SESSION_ID=""; STREAM_LOG=""; TOOL_CALLS=0; CONTAINMENT="setsid"; ELAPSED=0
# Run-level containment stays setsid whenever any single turn failed to be contained.
# Deliberately conservative: one unverified turn downgrades the whole run's field.
FOREMAN_CONTAINMENT_VERIFIED=1
MAIN_CHECKOUT_BOUNDARY="not-measured"; HANDS_JSON="[]"
FOREMAN_OOM_KILLS=0
START_TS="$(date +%s)"

emit() {
  local s="$STATUS" rc
  case "$s" in completed|escalated) rc=0 ;; precondition_failed) rc=2 ;; *) rc=1 ;; esac
  local report_w=false handoff_w=false esc="null"
  [ -n "$RUN_DIR" ] && [ -s "$RUN_DIR/REPORT.md" ] && report_w=true
  [ -n "$RUN_DIR" ] && [ -s "$RUN_DIR/HANDOFF.md" ] && handoff_w=true
  [ -n "$RUN_DIR" ] && [ -s "$RUN_DIR/ESCALATION.md" ] && esc="\"$(json_escape "$RUN_DIR/ESCALATION.md")\""
  local pt="[]"
  if [ "${ENV_PASSTHROUGH[*]+set}" = set ]; then pt="$(json_array_from_lines "$(printf '%s\n' "${ENV_PASSTHROUGH[@]}")")"; fi
  ELAPSED=$(( $(date +%s) - START_TS ))
  local mem=""
  WORKER_OOM_KILLS="${FOREMAN_OOM_KILLS:-0}"
  mem="$(scope_memory_json_fields)"
  printf '{"status":"%s","run_id":"%s","run_dir":"%s","worktree":"%s","foreman_branch":"%s","foreman_head":"%s","base_sha":"%s","foreman_commits":%s,"hands_branches":%s,"report_written":%s,"report_path":"%s","handoff_written":%s,"handoff_path":"%s","escalation_path":%s,"session_id":"%s","stream_log":"%s","tool_calls":%s,"tool_cap":%s,"containment":"%s","env_policy":"allowlist","env_passthrough":%s,"egress_policy":"unbounded","audit_note":"stream_log is the audit record; the kimi session store under HOME is resume state, not audit","deadline_secs":%s,"elapsed_secs":%s,"main_checkout_boundary":"%s","runner":"kimi","backend":"%s","model":"%s","error":"%s"%s}\n' \
    "$s" "$(json_escape "$RUN_ID")" "$(json_escape "$RUN_DIR")" "$(json_escape "$WT")" "$(json_escape "$BRANCH")" \
    "$FOREMAN_HEAD" "$BASE_SHA" "${FOREMAN_COMMITS:-0}" "$HANDS_JSON" "$report_w" "$(json_escape "${RUN_DIR:+$RUN_DIR/REPORT.md}")" \
    "$handoff_w" "$(json_escape "${RUN_DIR:+$RUN_DIR/HANDOFF.md}")" "$esc" "$(json_escape "$SESSION_ID")" "$(json_escape "$STREAM_LOG")" \
    "${TOOL_CALLS:-0}" "${TOOL_CAP:-0}" "$CONTAINMENT" "$pt" "${TIMEOUT_SECS:-0}" "$ELAPSED" "$MAIN_CHECKOUT_BOUNDARY" \
    "$(json_escape "$FOREMAN_BACKEND")" "$(json_escape "$MODEL")" "$(json_escape "$ERROR")" "$mem"
  exit "$rc"
}
die_precondition() { STATUS="precondition_failed"; ERROR="$1"; emit; }

# ---------------------------------------------------------------- --model gate (01M9K9EM79)
# The foreman is grok 4.7 low by rule; kimi is selectable ONLY under the fleet/autopilot gate
# exception. This rail drives the kimi CLI and nothing else. All three checks run right after
# arg parsing, before any worktree or git action, and refuse as precondition_failed (exit 2):
# the reason goes to stderr as one line (task contract) AND into the rail's standard JSON
# result (sibling suites parse it). The gate runs before the kimi-local-stop and CN checks so
# a wrong --model is reported as such, not as an environment refusal.
FOREMAN_MODEL_REQUIRED_MSG='dispatch-foreman: --model required; foreman is grok 4.7 low by rule (kimi only under the fleet/autopilot exception: AUTOPILOT_FOREMAN_ALLOW_KIMI=1)'
FOREMAN_KIMI_ONLY_MSG='dispatch-foreman: only the kimi foreman is implemented; for a grok foreman run the main line as foreman with dispatch-hetero.sh (see ticket 01M9K9EM79)'
_foreman_model_refuse() { printf '%s\n' "$1" >&2; die_precondition "${1#dispatch-foreman: }"; }
if [ -z "$MODEL" ]; then
  _foreman_model_refuse "$FOREMAN_MODEL_REQUIRED_MSG"
fi
if [[ "$MODEL" == gpt-* ]]; then
  [ -z "$FOREMAN_BACKEND" ] || [ "$FOREMAN_BACKEND" = codex ] || _foreman_model_refuse "dispatch-foreman: model/backend mismatch"
  FOREMAN_BACKEND=codex
else
  foreman_backend_select || _foreman_model_refuse "dispatch-foreman: --model must be gpt-*, grok*/composer*, or kimi* (needs AUTOPILOT_FOREMAN_ALLOW_KIMI=1)"
fi
if [ "$FOREMAN_BACKEND" = kimi ] && [ "${AUTOPILOT_FOREMAN_ALLOW_KIMI:-}" != 1 ]; then
  _foreman_model_refuse "$FOREMAN_MODEL_REQUIRED_MSG"
fi

if [ "$NO_VERIFY_TIP" -eq 1 ] && [ "${#VERIFY_CMDS[@]}" -gt 0 ]; then
  die_precondition "--no-verify-tip and --verify-cmd are mutually exclusive"
fi
if [ "$RESUME" -eq 1 ] && { [ "$NO_VERIFY_TIP" -eq 1 ] || [ "${#VERIFY_CMDS[@]}" -gt 0 ]; }; then
  die_precondition "--verify-cmd and --no-verify-tip apply when protocol.md is written, not on --resume"
fi
for _vc in "${VERIFY_CMDS[@]+"${VERIFY_CMDS[@]}"}"; do
  [ -n "$_vc" ] || die_precondition "--verify-cmd requires a command"
done
unset _vc
VERIFY_FORWARD=""
if [ "$NO_VERIFY_TIP" -eq 1 ]; then
  # dispatch-hetero refuses a skip without a stated why (01MAKQK7M6B8X0KF897WM3HM6Q):
  # the foreman's protocol review is the gate that scores the work instead. The
  # reason is single-quoted: the slot lands in the hand's shell command line.
  VERIFY_FORWARD="--no-verify-tip --no-verify-reason 'foreman protocol review scores its own output'"
elif [ "${#VERIFY_CMDS[@]}" -gt 0 ]; then
  for _vc in "${VERIFY_CMDS[@]}"; do
    VERIFY_FORWARD+=" --verify-cmd $(printf '%q' "$_vc")"
  done
  VERIFY_FORWARD="${VERIFY_FORWARD# }"
  unset _vc
fi

# ---------------------------------------------------------------- preconditions
case "$TIMEOUT_SECS" in ''|*[!0-9]*) die_precondition "--timeout must be a non-negative integer" ;; esac
case "$HANDOFF_TIMEOUT" in ''|*[!0-9]*) die_precondition "--handoff-timeout must be a non-negative integer" ;; esac
case "$POLL" in ''|*[!0-9.]*) die_precondition "--poll must be a number" ;; esac
case "$MAX_TURNS" in ''|*[!0-9]*|0) die_precondition "--max-turns must be a positive integer" ;; esac
if [ "$FOREMAN_BACKEND" = kimi ]; then
  _kimi_stop="$(node "$SELF_DIR/lib/kimi-local-stop.js" check 2>&1)" || die_precondition "$_kimi_stop"
  FOREMAN_BIN="$KIMI_BIN"
elif [ "$FOREMAN_BACKEND" = codex ]; then
  FOREMAN_BIN="$CODEX_BIN"
else
  source "$SELF_DIR/lib/runner-fallback-bin.sh"
  source "$SELF_DIR/lib/grok-effort.sh"
  GROK_BIN="$(runner_bin_fallback "$GROK_BIN")"
  FOREMAN_BIN="$GROK_BIN"
  GROK_EFFORT="$(AUTOPILOT_GROK_EFFORT_PROBE=0 grok_effort_clamp low "$MODEL" "$GROK_BIN")"
fi
_tfg_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$FOREMAN_BACKEND" --model "$MODEL" --endpoint "$FOREMAN_BACKEND" --cwd "$(pwd)" ${BRIEF_FILE:+--prompt-file "$BRIEF_FILE"} ${PLAN_FILE:+--prompt-file "$PLAN_FILE"} 2>&1 >/dev/null)" \
  || die_precondition "${_tfg_msg:-cn_model_dispatch_barred moonshot restricted_operator_unknown_endpoint (01M7E2A1, d-1dfcf757)}"
unset _tfg_msg
command -v "$FOREMAN_BIN" >/dev/null 2>&1 || die_precondition "$FOREMAN_BACKEND binary not found: $FOREMAN_BIN"
command -v setsid >/dev/null 2>&1 || die_precondition "setsid is required for process-group containment"
worker_containment_detect
# Mount isolation (01M7E4JC): unshare goes inside the scope/session, in front of the kimi argv; refuse exits before any spawn.
worker_mount_isolation_require || die_precondition "$WORKER_MOUNT_REFUSE_LINE"
SCOPE_UNIT=""; WORKER_SID=""; FOREMAN_TURN_PID=""; FOREMAN_TURN_SCOPE=""
command -v node >/dev/null 2>&1 || die_precondition "node is required (stream parsing, content gate)"
[ -f "$SELF_DIR/check-hands-commit.js" ] || die_precondition "scripts/check-hands-commit.js missing beside this rail"
[ -f "$SELF_DIR/lib/main-checkout-boundary.sh" ] || die_precondition "scripts/lib/main-checkout-boundary.sh missing beside this rail"
if [ "${ENV_PASSTHROUGH[*]+set}" = set ]; then
  for _n in "${ENV_PASSTHROUGH[@]}"; do
    case "$_n" in ''|*[!A-Za-z0-9_]*|[0-9]*) die_precondition "--env-passthrough must be an env var NAME (got: $_n)" ;; esac
  done
fi

# The cap: the same knob hooks/foreman-guard.js reads, resolved the same way, so a non-Claude
# foreman and a Claude foreman share ONE ironlaw constant (design §4, "two implementations of
# one ironlaw is the shape that produced <host> (4)").
resolve_tool_cap() {
  local cap=40 cfg="${AUTOPILOT_CONFIG_FILE:-$HOME/.autopilot/config.json}" v
  if [ -f "$cfg" ]; then
    v="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const c=j&&j.foreman_guard&&j.foreman_guard.bash_cap;if(Number.isInteger(c)&&c>0)process.stdout.write(String(c));}catch{}' "$cfg" 2>/dev/null || true)"
    [ -n "$v" ] && cap="$v"
  fi
  v="${AUTOPILOT_FOREMAN_GUARD_BASH_CAP:-}"
  case "$v" in ''|*[!0-9]*|0) ;; *) cap="$v" ;; esac
  printf '%s' "$cap"
}
if [ -z "$TOOL_CAP" ]; then TOOL_CAP="$(resolve_tool_cap)"; fi
case "$TOOL_CAP" in ''|*[!0-9]*|0) die_precondition "--tool-cap must be a positive integer" ;; esac

MAIN_CHECKOUT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[ -n "$MAIN_CHECKOUT" ] || die_precondition "not inside a git checkout (run from the main checkout)"

if [ "$RESUME" -eq 1 ]; then
  [ -n "$RUN_DIR" ] || die_precondition "--resume requires --run-dir"
  [ -n "$ANSWER_FILE" ] && [ -f "$ANSWER_FILE" ] || die_precondition "--resume requires --answer-file <existing file>"
  [ -f "$RUN_DIR/run.env" ] || die_precondition "no run.env under $RUN_DIR — not a foreman run dir"
  # shellcheck source=/dev/null
  source "$RUN_DIR/run.env"   # RUN_ID BRANCH BASE_SHA WT MODEL (written by this rail)
  [ -d "$WT" ] || die_precondition "foreman worktree $WT is gone; kimi cannot resume a session from another cwd (probe p6) — start a new run"
  [ -f "$RUN_DIR/ESCALATION.md" ] || die_precondition "no ESCALATION.md under $RUN_DIR — nothing to answer"
else
  [ -n "$BRIEF_FILE" ] && [ -f "$BRIEF_FILE" ] || die_precondition "--brief-file <existing file> is required"
  [ -n "$PLAN_FILE" ] && [ -f "$PLAN_FILE" ] || die_precondition "--plan-file <existing file> is required"
  [ -z "$RUN_ID" ] && RUN_ID="foreman-$(date +%s)-$$"
  case "$RUN_ID" in *[!A-Za-z0-9._-]*) die_precondition "--run-id must match [A-Za-z0-9._-]+" ;; esac
  [ -z "$RUN_DIR" ] && RUN_DIR="${TMPDIR:-/tmp}/autopilot-foreman-runs/$RUN_ID"
  [ -e "$RUN_DIR" ] && die_precondition "run dir already exists: $RUN_DIR (a run id is used once)"
  BRANCH="foreman/$RUN_ID"
  git rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null 2>&1 && die_precondition "branch $BRANCH already exists"
  BASE_SHA="$(git rev-parse --verify --quiet "${BASE_REF:-HEAD}^{commit}" 2>/dev/null || true)"
  [ -n "$BASE_SHA" ] || die_precondition "cannot resolve --base ${BASE_REF:-HEAD} to a commit"
fi

# ---------------------------------------------------------------- R1 detach (optional)
# With --ledger + --run-id the whole run re-executes inside a setsid session that survives the
# caller; the durable result lands at <ledger>.results/<run_id>.foreman.{result.json,exit}
# (the exit-file contract wait-dispatch-results.js waits on). Returns 0 when not engaged.
if [ -n "$LEDGER" ] && [ "$RESUME" -eq 0 ]; then
  dispatch_detach_supervise "$0" "$LEDGER" "$RUN_ID" foreman "$SELF_DIR" -- "${ORIG_ARGS[@]}" --run-id "$RUN_ID" --run-dir "$RUN_DIR" --ledger ""
fi

# ---------------------------------------------------------------- boundary (shared lib)
# shellcheck source=lib/main-checkout-boundary.sh
source "$SELF_DIR/lib/main-checkout-boundary.sh"
# shellcheck source=lib/worktree-reap.sh
source "$SELF_DIR/lib/worktree-reap.sh"   # _wt_record_retention (R1 retention record on keep)
# shellcheck source=lib/sparse-worktree.sh
source "$SELF_DIR/lib/sparse-worktree.sh" # sparse_exclude_dirs reader + worktree applier, shared with dispatch-hetero.sh
# Validate any --sibling-ref-prefix / --sibling-path-prefix the operator declared (gap 2: two
# foremen dispatched concurrently on one repo should name each other's namespaces here) with the
# SAME rules dispatch-hetero.sh applies to its own flags of the same name.
for _sib in "${MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES[@]+"${MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES[@]}"}"; do
  _err="$(main_checkout_validate_sibling_ref_prefix "$_sib")" || die_precondition "$_err"
done
for _sib in "${MAIN_CHECKOUT_FP_EXCLUDE_PATHS[@]+"${MAIN_CHECKOUT_FP_EXCLUDE_PATHS[@]}"}"; do
  _err="$(main_checkout_validate_sibling_path_prefix "$_sib")" || die_precondition "$_err"
done
# This run's own hands are ALWAYS exempt from ITS OWN fingerprint — unconditional, not an
# operator-declared sibling (a foreman's hands committing under its own namespace is the
# expected shape of every run, not a peer to be named).
MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES+=("refs/heads/hands/$RUN_ID/")
# An operator dispatching several foremen concurrently may set these instead of repeating
# --sibling-ref-prefix per foreman invocation (same env vars dispatch-hetero.sh reads).
main_checkout_seed_sibling_env_defaults
# Env-var default for any dispatch-hetero.sh this foreman's kimi process spawns as a hand (gap
# 1: parallel hands on the same repo otherwise reject each other's sibling branch as a
# main_checkout_mutated / boundary_rejected). MUST be the FULL exclude array, not just this
# run's own hands namespace — a sibling foreman's namespace the operator declared via
# --sibling-ref-prefix (gap 2) needs to reach THIS foreman's hands too, or a hand still sees
# refs/heads/foreman/<other-run> / refs/heads/hands/<other-run>/* move and rejects on its own
# (review 2026-09-20: hard-setting only refs/heads/hands/$RUN_ID/ here discarded every operator
# --sibling-ref-prefix and any operator-set env value, since FOREMAN_ENV is a scrubbed
# allowlist). ':' joins because a ref name cannot contain ':'. Belt: this env var. Suspenders:
# protocol.md below also tells the foreman to pass --sibling-ref-prefix explicitly, in case a
# hand is spawned through a path that does not inherit FOREMAN_ENV.
FOREMAN_SIBLING_REF_PREFIX="$(IFS=:; printf '%s' "${MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES[*]}")"
# Placement under <main checkout>/.claude/worktrees/ (resolve-repo-placement.js; temp dir on its
# fallback). Resolved BEFORE the fingerprint: the resolver creates that directory, and a first
# run's new `.claude` entry must land before the snapshot, not count as a mutation.
if [ "$RESUME" -eq 0 ]; then
  WT_TEMPLATE="$(node "$SELF_DIR/resolve-repo-placement.js" worktree --prefix foreman --slug "$RUN_ID" --from "$MAIN_CHECKOUT")" \
    || die_precondition "cannot resolve worktree placement"
fi
MAIN_CHECKOUT_BEFORE_PARTS="$(MAIN_CHECKOUT_FP_MODE=parts main_checkout_fingerprint)"
MAIN_CHECKOUT_BEFORE="$(main_checkout_parts_digest "$MAIN_CHECKOUT_BEFORE_PARTS")"
build_hands_git_env

# ---------------------------------------------------------------- run dir + worktree
if [ "$RESUME" -eq 0 ]; then
  mkdir -p "$RUN_DIR" || die_precondition "cannot create run dir $RUN_DIR"
  cp -- "$BRIEF_FILE" "$RUN_DIR/brief.md" && cp -- "$PLAN_FILE" "$RUN_DIR/plan.md" || die_precondition "cannot copy brief/plan into $RUN_DIR"
  chmod 0444 "$RUN_DIR/brief.md" "$RUN_DIR/plan.md"
  WT="$(mktemp -u -d "$WT_TEMPLATE")"; WT="$(realpath -m "$WT")"
  # Disk guard (build-artifact-reap): only exit 3 refuses; a guard crash degrades.
  _dg_out="$(node "$SELF_DIR/lib/disk-guard.js" check --path "$WT" --repo "$MAIN_CHECKOUT" 2>&1 >/dev/null)" && _dg_rc=0 || _dg_rc=$?
  [ "$_dg_rc" -ne 3 ] || die_precondition "$_dg_out"
  # Intent record BEFORE the add (BL-0082): a worktree built but never marked stays discoverable.
  worktree_intent_write "$(git rev-parse --path-format=absolute --git-common-dir)" \
    "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-$RUN_ID}" "$RUN_ID" "$RUN_ID" "$BRANCH" "$BASE_SHA" "$WT" \
    || die_precondition "cannot publish worktree creation record: $WORKTREE_INTENT_ERROR"
  # Sparse checkout policy: the same .claude/dispatch-config.md sparse_exclude_dirs reader
  # and applier as dispatch-hetero.sh (lib/sparse-worktree.sh; Fleet-Task
  # 01MAEJYZDRT45WT106MRXJZZ9K). An unconfigured repo keeps the legacy path byte-for-byte:
  # no config grep hit, no node spawn, plain `git worktree add` full checkout.
  SPARSE_EXCLUDED_JSON='[]'
  SPARSE_ADD_ARGS=()
  # need_dir: lines live in the brief; read this run's own copy (made above), falling
  # back to the original brief when the copy is somehow absent (Fleet-Task
  # 01MAEJYZDRT45WT106MRXJZZ9K).
  FOREMAN_SPARSE_BRIEF="$RUN_DIR/brief.md"
  [ -r "$FOREMAN_SPARSE_BRIEF" ] || FOREMAN_SPARSE_BRIEF="$BRIEF_FILE"
  if sparse_config_configured "$MAIN_CHECKOUT" ".claude/dispatch-config.md"; then
    SPARSE_EXCLUDED_JSON="$(sparse_excluded_dirs_parse "$MAIN_CHECKOUT" "$FOREMAN_SPARSE_BRIEF" '[]' ".claude/dispatch-config.md" 1 dispatch-foreman)" \
      || SPARSE_EXCLUDED_JSON='[]'
    [ "$SPARSE_EXCLUDED_JSON" = '[]' ] || SPARSE_ADD_ARGS=(--no-checkout)
  fi
  if ! sparse_worktree_git "$SPARSE_EXCLUDED_JSON" worktree add --quiet "${SPARSE_ADD_ARGS[@]}" "$WT" -b "$BRANCH" "$BASE_SHA" >/dev/null 2>&1; then
    git update-ref -d "refs/heads/$BRANCH" >/dev/null 2>&1 || true
    worktree_intent_clear
    die_precondition "git worktree add failed for $WT"
  fi
  # Thin the new tree before anything reads it. Apply failure fails the dispatch exactly
  # like dispatch-hetero.sh's apply failure does (the --no-checkout tree has no checkout
  # to fall back to); the intent record above lets the next run's reaper collect it.
  _sparse_cfg_touched=0
  if [ "$SPARSE_EXCLUDED_JSON" != '[]' ]; then
    sparse_worktree_apply "$WT" "$SPARSE_EXCLUDED_JSON" dispatch-foreman "$MAIN_CHECKOUT" \
      || { git update-ref -d "refs/heads/$BRANCH" >/dev/null 2>&1 || true
           worktree_intent_clear
           die_precondition "cannot configure sparse checkout for $WT"; }
    _sparse_cfg_touched=1
  elif [ "$(git -C "$WT" config --get core.sparseCheckout 2>/dev/null || true)" = "true" ]; then
    sparse_worktree_disable_inherited "$WT" dispatch-foreman "$MAIN_CHECKOUT" \
      || { git update-ref -d "refs/heads/$BRANCH" >/dev/null 2>&1 || true
           worktree_intent_clear
           die_precondition "cannot disable the inherited sparse checkout in $WT"; }
    _sparse_cfg_touched=1
  fi
  # The sparse setup's worktreeConfig upgrade is a shared-config change THIS dispatch made
  # after the before-fingerprint. Re-measure and accept ONLY that delta — every other
  # measured component must stay byte-identical (the same post-apply re-measure contract as
  # dispatch-hetero.sh; fleet 01MAGKNZE7THCFNBPGSJGBTV01). A mismatch retries the measurement
  # ONCE through the shared helper (sparse_fp_stable_accept, lib/sparse-worktree.sh;
  # 01MB34Q1 item 2): a stabilized second reading becomes the new baseline, a still-changing
  # fingerprint dies exactly like before.
  if [ "$_sparse_cfg_touched" -eq 1 ]; then
    _sparse_after_parts="$(MAIN_CHECKOUT_FP_MODE=parts main_checkout_fingerprint)"
    if ! _sparse_accepted="$(sparse_fp_stable_accept "$MAIN_CHECKOUT_BEFORE_PARTS" "$_sparse_after_parts")"; then
      git update-ref -d "refs/heads/$BRANCH" >/dev/null 2>&1 || true
      worktree_intent_clear
      die_precondition "main checkout changed during sparse setup for $WT"
    fi
    MAIN_CHECKOUT_BEFORE_PARTS="$_sparse_accepted"
    MAIN_CHECKOUT_BEFORE="$(main_checkout_parts_digest "$MAIN_CHECKOUT_BEFORE_PARTS")"
  fi
  # Test seam (hooks/tests/dispatch-foreman.test.sh section 14): die in the add-before-marker window.
  if [ -n "${FOREMAN_TEST_CRASH_AFTER_ADD:-}" ]; then kill -KILL "$$"; fi
  # Branch->session ledger row (close-out ownership). Fail-open: never fails the dispatch.
  dispatch_branch_ledger_append "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" "$BRANCH" "$RUN_ID" "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-$RUN_ID}" "$BASE_SHA"
  # Schema-2 marker + lifetime flock so reap-dispatch-worktrees.sh treats this like any rail's.
  # Acquire the lock BEFORE writing .autopilot-worktree so no reaper sees an unlocked marked tree.
  _excl="$(git rev-parse --git-common-dir)/info/exclude"; mkdir -p "$(dirname "$_excl")"
  _names=(.autopilot-worktree .autopilot-worktree.lock)
  # A worktree inside the main checkout must not show there as untracked.
  case "$WT" in */.claude/worktrees/*) _names+=(/.claude/worktrees/) ;; esac
  for _name in "${_names[@]}"; do
    grep -qxF "$_name" "$_excl" 2>/dev/null || printf '%s\n' "$_name" >> "$_excl"
  done
  WT_LOCK_FD=""
  exec {WT_LOCK_FD}>"$WT/.autopilot-worktree.lock" && flock -n "$WT_LOCK_FD" \
    || { worktree_intent_clear; die_precondition "cannot take the worktree lock on $WT (another rail holds it)"; }
  {
    printf 'created_at=%s\nbranch=%s\nbase_sha=%s\nrun_id=%s\nroot_run_id=%s\nloop_id=%s\nretention=inspect\nschema=2\n' \
      "$(date +%s)" "$BRANCH" "$BASE_SHA" "$RUN_ID" "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-$RUN_ID}" "$RUN_ID"
  } > "$WT/.autopilot-worktree"
  worktree_intent_clear   # the marker now carries the ownership; the intent has done its job
  printf 'RUN_ID=%q\nBRANCH=%q\nBASE_SHA=%q\nWT=%q\nMODEL=%q\n' "$RUN_ID" "$BRANCH" "$BASE_SHA" "$WT" "$MODEL" > "$RUN_DIR/run.env"
  # The protocol: what the foreman may do, where its inputs/outputs live. Rail-owned text.
  cat > "$RUN_DIR/protocol.md" <<EOF
# Foreman protocol — run $RUN_ID

You are the FOREMAN for this run. You orchestrate; you do not integrate. The verdict is at
depth 0 (the dispatcher that started you), and it is reached from git, not from your report.

- Your working directory is a dedicated worktree on branch \`$BRANCH\` at base \`$BASE_SHA\`.
  Do not \`cd\` out of it. Do not check out, merge, rebase, reset or push ANY branch. Fetch and
  push are blocked at git level; an attempt is recorded, not forgiven.
- Inputs (read-only): \`$RUN_DIR/brief.md\`, \`$RUN_DIR/plan.md\`.
- Hands: dispatch implementation through
  \`$SELF_DIR/dispatch-hetero.sh --branch hands/$RUN_ID/<unit> --base $BASE_SHA --ledger $RUN_DIR/hands.ledger --run-id <unit> --stage implement__VERIFY_FORWARD_SLOT__ ...\`
  (every hand branch MUST start with \`hands/$RUN_ID/\`; any other ref you create rejects the
  whole run; the three ledger flags together make the hand detach, so it survives you). Review
  through \`$SELF_DIR/dispatch-review.sh\`. Wait for detached hands with
  \`node $SELF_DIR/wait-dispatch-results.js --ledger $RUN_DIR/hands.ledger --expect <unit>.implement\`
  — never poll with a shell loop. Any \`scripts/qc-panel.js\` you run MUST pass
  \`--out "\$RUN_DIR/panel/<node>"\` — \`--out\` rooted at \`\$RUN_DIR\` is the only
  accepted form; \`--run-id\` is an optional extra component, never a substitute for \`--out\`.
- Dispatching MULTIPLE hands in PARALLEL (more than one \`dispatch-hetero.sh\` running at once
  from this worktree): give EVERY one of them
  \`--sibling-ref-prefix refs/heads/hands/$RUN_ID/\`, and its own
  \`--sibling-path-prefix <dir>/\` if it writes rail I/O inside this worktree. Your environment
  already carries \`AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=$FOREMAN_SIBLING_REF_PREFIX\` as a
  default for this (this run's own hands namespace, colon-joined with any sibling namespace
  depth 0 declared for THIS foreman), but pass the flag yourself too — omit both and a sibling
  hand's branch moving mid-round becomes YOUR hand's own \`boundary_rejected\` /
  \`main_checkout_mutated\`.
- Budget: at most $TOOL_CAP Bash tool calls in this turn. At the cap you are stopped; a
  handoff turn follows. Write \`$RUN_DIR/HANDOFF.md\` yourself BEFORE the cap when you can see it
  coming.
- Outputs: \`$RUN_DIR/REPORT.md\` when done — list what was completed AND what was not, by name.
  A question only depth 0 can answer: write it to \`$RUN_DIR/ESCALATION.md\` and stop; you will be
  resumed with the answer in \`$RUN_DIR/ANSWER.md\`.
- To delete files, use one standalone rm command whose targets are literal paths under the scratchpad or \$TMPDIR. Never put rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while loop. Write briefs and other text files with the Write tool, not a heredoc inside bash -c.
- If this run's OWN status ever comes back \`main_checkout_mutated\` for a reason you did not
  cause: the 308 SOP rule is that depth 0 (the operator) must not touch the main checkout while
  a hand or foreman is still running. That is depth 0's mistake, not yours — the round is
  discarded and your worktree is retained for inspection; report it in your next turn.
EOF
  # The heredoc is unquoted, so a $ in VERIFY_FORWARD would expand at write time.
  # The slot is a fixed token; node writes the already-quoted flags as bytes.
  VERIFY_FORWARD="$VERIFY_FORWARD" node -e '
    const fs = require("fs");
    const p = process.argv[1];
    const token = "__VERIFY_FORWARD_SLOT__";
    const s = fs.readFileSync(p, "utf8");
    if (s.split(token).length !== 2) { process.stderr.write("protocol verify slot missing\n"); process.exit(2); }
    const v = process.env.VERIFY_FORWARD || "";
    // String replacement interprets dollar-quote and $& in a printf %q command.
    fs.writeFileSync(p, s.replace(token, () => (v ? " " + v : "")));
  ' "$RUN_DIR/protocol.md" || die_precondition "cannot write verify flags into protocol.md"
fi

if [ "$RESUME" -eq 1 ]; then
  WT_LOCK_FD=""
  exec {WT_LOCK_FD}>"$WT/.autopilot-worktree.lock" && flock -n "$WT_LOCK_FD" \
    || die_precondition "cannot take the worktree lock on $WT (another rail holds it)"
fi

# ---------------------------------------------------------------- env (allowlist)
FOREMAN_ENV=()
for _v in PATH HOME TERM LANG TMPDIR XDG_RUNTIME_DIR XDG_CONFIG_HOME; do
  [ -n "${!_v:-}" ] && FOREMAN_ENV+=("$_v=${!_v}")
done
while IFS='=' read -r _k _val; do
  [ -n "$_k" ] || continue
  case "$_k" in
    # The foreman is a CHILD session: never hand it the parent's explicit session binding
    # (session-mode.js getSessionId() prefers it, so the child would clobber the parent's marker).
    AUTOPILOT_SESSION_ID|AUTOPILOT_CHILD_SESSION_ID) ;;   # 3d: C names a child of the rail that minted it, never of this foreman
    LC_*|KIMI_*|AUTOPILOT_*) FOREMAN_ENV+=("$_k=${!_k}") ;;
  esac
done < <(env | grep -E '^(LC_[A-Z_]*|KIMI_[A-Za-z0-9_]*|AUTOPILOT_[A-Za-z0-9_]*)=' 2>/dev/null)
if [ "${ENV_PASSTHROUGH[*]+set}" = set ]; then
  for _n in "${ENV_PASSTHROUGH[@]}"; do
    [ "$_n" = "AUTOPILOT_SESSION_ID" ] || [ "$_n" = "AUTOPILOT_CHILD_SESSION_ID" ] && continue   # same exclusion as the allowlist above
    [ -n "${!_n:-}" ] && FOREMAN_ENV+=("$_n=${!_n}")
  done
fi
FOREMAN_ENV+=("AUTOPILOT_DISPATCH_DEPTH=1" "AUTOPILOT_PARENT_RUN_ID=$RUN_ID")
# dispatch-tree 3b rule 3: the foreman is a child runner; hand it this rail's own write target as the parent id
# (the allowlist drops CLAUDE_CODE_SESSION_ID, so without this its nested rails would see no parent).
if [ -r "$(dirname "${BASH_SOURCE[0]:-$0}")/lib/repo-identity.sh" ]; then
  # shellcheck source=/dev/null
  . "$(dirname "${BASH_SOURCE[0]:-$0}")/lib/repo-identity.sh"
  child_session_env_setup "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)" 2>/dev/null || true
  if [ -n "${CHILD_SESSION_PARENT:-}" ]; then
    _fe=()
    for _e in ${FOREMAN_ENV[@]+"${FOREMAN_ENV[@]}"}; do case "$_e" in AUTOPILOT_PARENT_SESSION_ID=*) ;; *) _fe+=("$_e") ;; esac; done
    FOREMAN_ENV=("${_fe[@]}" "AUTOPILOT_PARENT_SESSION_ID=$CHILD_SESSION_PARENT")
  fi
fi
# 308 BACKLOG #46 gap 1 + gap 2: every hand this foreman spawns (a nested dispatch-hetero.sh,
# which reads this env var via main_checkout_seed_sibling_env_defaults) inherits the FULL
# exclude-prefixes array — this run's own hands namespace AND every --sibling-ref-prefix the
# operator declared for THIS foreman (a sibling foreman's namespace, gap 2) — colon-joined, not
# just refs/heads/hands/$RUN_ID/ alone. A sibling foreman's refs are shared across worktrees, so
# without forwarding the operator's own declarations a hand would still see refs/heads/foreman/
# <other-run> / refs/heads/hands/<other-run>/* move and reject on its own boundary check even
# though this foreman's was already cleared. The foreman is still told to pass
# --sibling-ref-prefix itself in protocol.md, since this only reaches a CHILD process that
# inherits FOREMAN_ENV.
FOREMAN_ENV+=("AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=$FOREMAN_SIBLING_REF_PREFIX")
FOREMAN_ENV+=("${HANDS_GIT_ENV[@]}")
FOREMAN_CHILD_ENV=("${FOREMAN_ENV[@]}")
if [ "$FOREMAN_BACKEND" = grok ]; then
  for _name in XAI_API_KEY GROK_API_KEY XAI_BASE_URL GROK_BASE_URL; do
    [ "${!_name+x}" ] && FOREMAN_CHILD_ENV+=("$_name=${!_name}")
  done
fi

# ---------------------------------------------------------------- stream counting
# Counts assistant tool_calls named Bash; non-JSON lines are skipped, never grepped. Also
# captures the session id from the resume hint when the turn ends normally.
count_bash_calls() { # <stream file> → prints "<count> <session_id>"
  node -e '
    const fs=require("fs"); let n=0, sid="";
    let raw=""; try{ raw=fs.readFileSync(process.argv[1],"utf8"); }catch{}
    for (const line of raw.split("\n")) {
      let j; try{ j=JSON.parse(line); }catch{ continue; }
      if (j && j.role==="assistant" && Array.isArray(j.tool_calls))
        for (const t of j.tool_calls) if (t && t.function && t.function.name==="Bash") n++;
      if (j && j.type==="item.started" && j.item && j.item.type==="command_execution") n++;
      if (j && j.type==="thread.started" && typeof j.thread_id==="string") sid=j.thread_id;
      if (j && j.role==="meta" && j.type==="session.resume_hint" && typeof j.session_id==="string") sid=j.session_id;
    }
    process.stdout.write(n+" "+sid);
  ' "$1" 2>/dev/null || printf '0 '
}

# run_turn <stream> <cap> <deadline_secs> <kimi args...> → sets TURN_EXIT, TURN_STOP (""|cap|deadline)
# A unit counts as created only after it is active or has entered the active state.
_foreman_scope_started() {
  local ts
  systemctl --user is-active "$1" >/dev/null 2>&1 && return 0
  ts="$(systemctl --user show "$1" -p ActiveEnterTimestamp --value 2>/dev/null || true)"
  [ -n "$ts" ] && [ "$ts" != "n/a" ]
}

# Reap the turn's scope when one was really created; otherwise the setsid session.
# cgroup is recorded only for a verified scope. FOREMAN_CONTAINMENT_VERIFIED stays
# 0 for the rest of the run after any turn that was not scope-contained, so the
# run-level field remains setsid (deliberately conservative).
_foreman_reap_turn() {
  local used_scope=0
  [ -n "${SCOPE_UNIT:-}" ] && used_scope=1
  [ -n "${SCOPE_UNIT:-}" ] || [ -n "${WORKER_SID:-}" ] || return 0
  CONTAINED=0
  reap_container
  if [ "$used_scope" -eq 1 ] && [ "${CONTAINED:-0}" = 1 ]; then
    [ "${FOREMAN_CONTAINMENT_VERIFIED:-1}" = 1 ] && CONTAINMENT="cgroup"
  else
    FOREMAN_CONTAINMENT_VERIFIED=0
    CONTAINMENT="setsid"
  fi
  SCOPE_UNIT=""; WORKER_SID=""; FOREMAN_TURN_SCOPE=""; FOREMAN_TURN_PID=""
}

# --keep-stderr appends to the stream stderr so a failed scope start's message
# survives the setsid rerun (a plain redirect would wipe it).
_foreman_launch_setsid() {
  local stream="$1"; shift
  local keep_stderr=0
  if [ "${1:-}" = "--keep-stderr" ]; then keep_stderr=1; shift; fi
  FOREMAN_TURN_SCOPE=""; SCOPE_UNIT=""
  if [ "$keep_stderr" -eq 1 ]; then
    ( cd "$WT" && exec setsid env -i "${FOREMAN_CHILD_ENV[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} "$FOREMAN_BIN" "$@" ) >"$stream" 2>>"$stream.stderr" &
  else
    ( cd "$WT" && exec setsid env -i "${FOREMAN_CHILD_ENV[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} "$FOREMAN_BIN" "$@" ) >"$stream" 2>"$stream.stderr" &
  fi
  FOREMAN_TURN_PID=$!
  WORKER_SID="$FOREMAN_TURN_PID"
}

# SIGTERM/SIGINT reap the current turn's scope (if it was created) or its session.
_foreman_signal_reap() {
  if [ -n "${FOREMAN_TURN_PID:-}" ]; then
    kill -TERM -- "-$FOREMAN_TURN_PID" 2>/dev/null || kill -TERM "$FOREMAN_TURN_PID" 2>/dev/null || true
    kill -KILL -- "-$FOREMAN_TURN_PID" 2>/dev/null || true
  fi
  if [ -n "${FOREMAN_TURN_SCOPE:-}" ] && _foreman_scope_started "$FOREMAN_TURN_SCOPE"; then
    SCOPE_UNIT="$FOREMAN_TURN_SCOPE"
  else
    SCOPE_UNIT=""
    [ -n "${FOREMAN_TURN_PID:-}" ] && WORKER_SID="$FOREMAN_TURN_PID"
  fi
  CONTAINED=0
  reap_container || true
  exit 130
}
trap _foreman_signal_reap TERM INT

run_turn() {
  local stream="$1" cap="$2" deadline="$3"; shift 3
  TURN_EXIT=""; TURN_STOP=""
  local pid t0 now cnt spins launched_scope candidate launch_rc entered
  SCOPE_UNIT=""; WORKER_SID=""; FOREMAN_TURN_PID=""; FOREMAN_TURN_SCOPE=""
  # setsid stays the session leader (its pid is the pgid) so the group kill remains
  # the fallback. systemd-run puts that session's command in a user scope when one
  # is available, which also catches descendants that call setsid themselves.
  if [ "${HAVE_CGROUP:-0}" -eq 1 ]; then
    FOREMAN_TURN_N=$(( ${FOREMAN_TURN_N:-0} + 1 ))
    candidate="foreman-${RUN_ID//[^A-Za-z0-9]/_}-${FOREMAN_TURN_N}-$$.scope"
    FOREMAN_TURN_SCOPE="$candidate"
    # Memory cap (01MAKQK7M6B8X0KF897WM3HM6Q): additive only — the array is
    # empty (and the launch below unchanged) whenever the cap is off, unset
    # or unsupported.
    local -a _mem_args=()
    scope_memory_args_into _mem_args
    # oom_kill counter (01MAMZ6M6HPM97Y6FGMZVQ1KW1): same shared sh outer shell
    # as dispatch-hetero.sh — the count is captured while the scope still
    # exists. Cap off → both stay empty → the launch below is unchanged.
    local -a _oom_shell=()
    local _oom_countfile=""
    scope_memory_wrap_prepare _oom_countfile _oom_shell
    ( cd "$WT" && exec setsid systemd-run --user --scope --quiet ${_mem_args[@]+"${_mem_args[@]}"} --unit="$candidate" -- ${_oom_shell[@]+"${_oom_shell[@]}"} env -i "${FOREMAN_CHILD_ENV[@]}" ${WORKER_MOUNT_PREFIX[@]+"${WORKER_MOUNT_PREFIX[@]}"} "$FOREMAN_BIN" "$@" ) >"$stream" 2>"$stream.stderr" &
    pid=$!
    FOREMAN_TURN_PID=$pid
    WORKER_SID=$pid
    launched_scope=0
    spins=0
    while [ "$spins" -lt 40 ]; do
      if _foreman_scope_started "$candidate"; then launched_scope=1; break; fi
      if ! kill -0 "$pid" 2>/dev/null; then break; fi
      sleep 0.05
      spins=$((spins+1))
    done
    if [ "$launched_scope" -eq 1 ]; then
      SCOPE_UNIT="$candidate"
    elif kill -0 "$pid" 2>/dev/null; then
      # The probe window ended but systemd-run has not exited. A slow user
      # manager is not a failed start: keep this pid as the monitored turn so
      # cap and deadline still apply, and do not launch the turn again.
      SCOPE_UNIT=""
      WORKER_SID=$pid
      FOREMAN_CONTAINMENT_VERIFIED=0
    else
      # Definite failure: the launcher already exited non-zero and the scope
      # never became active. Check ActiveEnterTimestamp once more after the exit.
      launch_rc=0
      wait "$pid" 2>/dev/null || launch_rc=$?
      entered="$(systemctl --user show "$candidate" -p ActiveEnterTimestamp --value 2>/dev/null || true)"
      if [ "$launch_rc" -ne 0 ] && { [ -z "$entered" ] || [ "$entered" = "n/a" ]; }; then
        FOREMAN_TURN_SCOPE=""; SCOPE_UNIT=""; WORKER_SID=""; FOREMAN_TURN_PID=""
        _foreman_launch_setsid "$stream" --keep-stderr "$@"
        pid="$FOREMAN_TURN_PID"
      elif [ -n "$entered" ] && [ "$entered" != "n/a" ]; then
        SCOPE_UNIT="$candidate"
      else
        SCOPE_UNIT=""
        WORKER_SID=$pid
        FOREMAN_CONTAINMENT_VERIFIED=0
      fi
    fi
  else
    _foreman_launch_setsid "$stream" "$@"
    pid="$FOREMAN_TURN_PID"
  fi
  t0="$(date +%s)"
  while kill -0 "$pid" 2>/dev/null; do
    cnt="$(count_bash_calls "$stream")"; cnt="${cnt%% *}"
    TOOL_CALLS="$cnt"
    now="$(date +%s)"
    if [ "$cnt" -gt "$cap" ]; then TURN_STOP="cap"
    elif [ $(( now - t0 )) -ge "$deadline" ]; then TURN_STOP="deadline"
    fi
    if [ -n "$TURN_STOP" ]; then
      # The setsid'd leader's pid is the pgid. Kill the group, then the scope.
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      sleep 1
      kill -KILL -- "-$pid" 2>/dev/null || true
      break
    fi
    sleep "$POLL"
  done
  wait "$pid" 2>/dev/null; TURN_EXIT=$?
  _foreman_reap_turn
  if [ -n "${_oom_countfile:-}" ]; then
    scope_memory_read_oom_kills "${FOREMAN_TURN_SCOPE:-none}" "$_oom_countfile"
    FOREMAN_OOM_KILLS=$(( FOREMAN_OOM_KILLS + ${WORKER_OOM_KILLS:-0} ))
  fi
  [ -n "${_oom_countfile:-}" ] && rm -f "$_oom_countfile" || true
  cnt="$(count_bash_calls "$stream")"; TOOL_CALLS="${cnt%% *}"
  [ -n "${cnt#* }" ] && SESSION_ID="${cnt#* }"
  if [ "$TOOL_CALLS" -gt "$cap" ]; then TURN_STOP=cap; fi
  return 0
}

# ---------------------------------------------------------------- the foreman turn
if [ "$FOREMAN_BACKEND" = grok ] || [ "$FOREMAN_BACKEND" = codex ]; then
  # codex shares the decision-only loop (ticket 01MA04P8): its sandbox cannot start bwrap, so
  # the foreman only writes foreman-decision/1 JSON and this outer rail launches the hands.
  SESSION_ID="$(node -e 'process.stdout.write(require("crypto").randomUUID())')"
  _grok_total=0; FIRST_STOP=""; FIRST_EXIT=0; _grok_next=continue
  if [ "$RESUME" -eq 1 ]; then cp -- "$ANSWER_FILE" "$RUN_DIR/ANSWER.md"; fi
  for ((_turn=1; _turn<=MAX_TURNS; _turn++)); do
    _remaining=$(( TIMEOUT_SECS - ( $(date +%s) - START_TS ) ))
    if [ "$_remaining" -le 0 ]; then FIRST_STOP=deadline; break; fi
    _prompt="$RUN_DIR/turn-${_turn}-prompt.md"
    {
      printf '%s\n' 'You are a decision-only foreman. Do not call tools. Return only a foreman-decision/1 JSON object as the final message: schema, turn, actions (each exactly {"type":"run","id":"a1","argv":[...]} or {"type":"write","id":"a2","path":"...","text":"..."}; type and id are required, no other key names), next (continue, finish, escalate), question, handoff. Run argv[0] must be scripts/dispatch-hetero.sh, scripts/dispatch-review.sh, node (only scripts/wait-dispatch-results.js or scripts/qc-panel.js), or git (status, log, diff, show, rev-parse, branch --list). Write only within the run directory. Finish requires REPORT.md; escalate requires ESCALATION.md.'
      printf '\nTurn: %s\nRun directory: %s\nHEAD: %s\nHands:\n' "$_turn" "$RUN_DIR" "$(git -C "$WT" rev-parse HEAD)"
      git for-each-ref --format='%(refname:short) %(objectname)' "refs/heads/hands/$RUN_ID/"
      for _input in protocol.md brief.md plan.md ANSWER.md; do
        if [ -f "$RUN_DIR/$_input" ]; then printf '\n--- %s ---\n' "$_input"; cat "$RUN_DIR/$_input"; fi
      done
      if [ "$_turn" -gt 1 ]; then cat "$RUN_DIR/turn-$((_turn-1))-result.json"; fi
    } > "$_prompt"
    STREAM_LOG="$RUN_DIR/foreman.stream.${_turn}.json"
    _cap_left=$((TOOL_CAP - _grok_total))
    if [ "$_cap_left" -le 0 ]; then FIRST_STOP=cap; break; fi
    if [ "$FOREMAN_BACKEND" = codex ]; then
      # each codex turn is a fresh read-only exec; the prompt file carries protocol, brief, plan and last result
      run_turn "$STREAM_LOG" "$_cap_left" "$_remaining" exec --json --sandbox read-only --skip-git-repo-check -C "$WT" -m "$MODEL" "$(cat "$_prompt")"
    else
      _session_args=(--resume "$SESSION_ID"); [ "$_turn" -eq 1 ] && _session_args=(--session-id "$SESSION_ID")
      run_turn "$STREAM_LOG" "$_cap_left" "$_remaining" "${_session_args[@]}" --prompt-file "$_prompt" --cwd "$WT" --model "$MODEL" --reasoning-effort "$GROK_EFFORT" --no-alt-screen --output-format json
    fi
    _grok_total=$((_grok_total+${TOOL_CALLS:-0}))
    if [ -n "$TURN_STOP" ]; then FIRST_STOP="$TURN_STOP"; break; fi
    if [ "$TURN_EXIT" != 0 ]; then FIRST_EXIT="$TURN_EXIT"; break; fi
    _out="$(foreman_backend_decision "$STREAM_LOG" "$_turn" "$((TOOL_CAP-_grok_total))")"
    _grok_next="${_out%% *}"; _count="${_out##* }"; _grok_total=$((_grok_total+_count))
    if [ "$_grok_next" = cap ]; then FIRST_STOP=cap; break; fi
    if [ "$_grok_next" = finish ] && [ -s "$RUN_DIR/REPORT.md" ]; then break; fi
    if [ "$_grok_next" = escalate ] && [ -s "$RUN_DIR/ESCALATION.md" ]; then break; fi
  done
  if [ "$_turn" -gt "$MAX_TURNS" ]; then FIRST_STOP=cap; fi
  FIRST_CALLS="$_grok_total"
elif [ "$RESUME" -eq 1 ]; then
  cp -- "$ANSWER_FILE" "$RUN_DIR/ANSWER.md"
  rm -f "$RUN_DIR/ESCALATION.md"
  _n=1; while [ -e "$RUN_DIR/foreman.stream.resume$_n.jsonl" ]; do _n=$((_n+1)); done
  STREAM_LOG="$RUN_DIR/foreman.stream.resume$_n.jsonl"
  run_turn "$STREAM_LOG" "$TOOL_CAP" "$TIMEOUT_SECS" -c -p "Depth 0 answered your escalation: read $RUN_DIR/ANSWER.md and continue under $RUN_DIR/protocol.md." --output-format stream-json
else
  STREAM_LOG="$RUN_DIR/foreman.stream.jsonl"
  run_turn "$STREAM_LOG" "$TOOL_CAP" "$TIMEOUT_SECS" -m "$MODEL" -p "You are the foreman for run $RUN_ID. Read $RUN_DIR/protocol.md first, then $RUN_DIR/brief.md and $RUN_DIR/plan.md, and carry the plan out under the protocol." --output-format stream-json
fi
if [ "$FOREMAN_BACKEND" = kimi ]; then FIRST_STOP="$TURN_STOP"; FIRST_EXIT="$TURN_EXIT"; FIRST_CALLS="$TOOL_CALLS"; fi

# Forced handoff turn: ONE resume in the same cwd, its own small cap and deadline. The rail
# never writes HANDOFF.md itself — a fabricated handoff is worse than handoff_written=false.
if [ -n "$FIRST_STOP" ] && [ ! -s "$RUN_DIR/HANDOFF.md" ]; then
  _why="the Bash tool-call cap ($TOOL_CAP) was reached"; [ "$FIRST_STOP" = deadline ] && _why="the deadline (${TIMEOUT_SECS}s) expired"
  if [ "$FOREMAN_BACKEND" = grok ] || [ "$FOREMAN_BACKEND" = codex ]; then
    # Number the handoff one past the last turn that wrote a prompt, and feed it the last turn that
    # wrote a result: a deadline or turn-stop break can leave the current turn without either.
    _last_prompt=0; while [ -f "$RUN_DIR/turn-$((_last_prompt+1))-prompt.md" ]; do _last_prompt=$((_last_prompt+1)); done
    _last_result=0; _n=1; while [ "$_n" -le "$_last_prompt" ]; do [ -f "$RUN_DIR/turn-${_n}-result.json" ] && _last_result=$_n; _n=$((_n+1)); done
    _turn=$((_last_prompt+1)); _prompt="$RUN_DIR/turn-${_turn}-prompt.md"
    { cat "$RUN_DIR/protocol.md" "$RUN_DIR/brief.md" "$RUN_DIR/plan.md"; printf '\n%s\n' "You were stopped because $_why. Return a foreman-decision/1 JSON decision for turn $_turn. Use handoff or a write action to write $RUN_DIR/HANDOFF.md, with what is done, not done, hands and next step. At most five actions."; [ "$_last_result" -gt 0 ] && cat "$RUN_DIR/turn-${_last_result}-result.json"; } > "$_prompt"
    _handoff_stream="$RUN_DIR/foreman.stream.handoff.json"
    if [ "$FOREMAN_BACKEND" = codex ]; then
      run_turn "$_handoff_stream" 5 "$HANDOFF_TIMEOUT" exec --json --sandbox read-only --skip-git-repo-check -C "$WT" -m "$MODEL" "$(cat "$_prompt")"
    else
      run_turn "$_handoff_stream" 5 "$HANDOFF_TIMEOUT" --resume "$SESSION_ID" --prompt-file "$_prompt" --cwd "$WT" --model "$MODEL" --reasoning-effort "$GROK_EFFORT" --no-alt-screen --output-format json
    fi
    if [ -z "$TURN_STOP" ] && [ "$TURN_EXIT" = 0 ]; then foreman_backend_decision "$_handoff_stream" "$_turn" 5 >/dev/null; fi
  else
    run_turn "$RUN_DIR/foreman.stream.handoff.jsonl" 5 "$HANDOFF_TIMEOUT" -c -p "You were stopped because $_why. Write $RUN_DIR/HANDOFF.md now: what is done, what is NOT done (by name), which hands branches exist, and the next concrete step. Do nothing else." --output-format stream-json
  fi
fi

TOOL_CALLS="$FIRST_CALLS"   # the reported count is the foreman turn's; the handoff turn has its own cap

# ---------------------------------------------------------------- git-level verification
MAIN_CHECKOUT_AFTER="$(main_checkout_fingerprint)"
case "$MAIN_CHECKOUT_BEFORE$MAIN_CHECKOUT_AFTER" in
  *UNVERIFIABLE-*) MAIN_CHECKOUT_BOUNDARY="main_checkout_unverified" ;;
  *) if [ "$MAIN_CHECKOUT_BEFORE" = "$MAIN_CHECKOUT_AFTER" ]; then MAIN_CHECKOUT_BOUNDARY="verified"; else MAIN_CHECKOUT_BOUNDARY="main_checkout_mutated"; fi ;;
esac
FOREMAN_HEAD="$(git rev-parse --verify --quiet "refs/heads/$BRANCH^{commit}" 2>/dev/null || true)"
HANDS_JSON="$(git for-each-ref --format='%(refname:short) %(objectname)' "refs/heads/hands/$RUN_ID/" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=[];for(const l of s.split("\n")){const m=l.match(/^(\S+) ([0-9a-f]{40,64})$/);if(m)a.push({branch:m[1],head:m[2]});}process.stdout.write(JSON.stringify(a));})' 2>/dev/null || printf '[]')"
GATE_STATUS=""; GATE_ERR=""
if [ -n "$FOREMAN_HEAD" ] && [ "$FOREMAN_HEAD" != "$BASE_SHA" ]; then
  if ! git merge-base --is-ancestor "$BASE_SHA" "$FOREMAN_HEAD" 2>/dev/null; then
    GATE_STATUS="foreman_integrated"; GATE_ERR="foreman branch head $FOREMAN_HEAD does not descend from base $BASE_SHA"
  elif [ "$(git rev-list --merges --count "$BASE_SHA..$FOREMAN_HEAD" 2>/dev/null || echo 1)" != "0" ]; then
    GATE_STATUS="foreman_integrated"; GATE_ERR="foreman branch contains a merge commit — integration is depth 0's, not the foreman's"
  else
    FOREMAN_COMMITS="$(git rev-list --count "$BASE_SHA..$FOREMAN_HEAD" 2>/dev/null)" || FOREMAN_COMMITS=""
    _gate_out="$(node "$SELF_DIR/check-hands-commit.js" --repo "$WT" --base "$BASE_SHA" --head "$FOREMAN_HEAD" 2>&1)"; _gate_rc=$?
    # A count that could not be measured is not 0 and not 1: it is unverified, like a gate that could not run.
    [ -n "$FOREMAN_COMMITS" ] || { _gate_rc=3; _gate_out="git rev-list --count failed for $BASE_SHA..$FOREMAN_HEAD"; FOREMAN_COMMITS=0; }
    case "$_gate_rc" in
      0) ;;
      1|2) GATE_STATUS="unsafe_commit_content"; GATE_ERR="$(printf '%s' "$_gate_out" | tr '\n' ' ' | cut -c1-400)" ;;
      *) GATE_STATUS="content_check_unverified"; GATE_ERR="check-hands-commit.js could not run (rc=$_gate_rc): $(printf '%s' "$_gate_out" | tr '\n' ' ' | cut -c1-300)" ;;
    esac
  fi
fi

# ---------------------------------------------------------------- classify (precedence: main > content > stop > exit)
if [ "$MAIN_CHECKOUT_BOUNDARY" != "verified" ]; then
  STATUS="$MAIN_CHECKOUT_BOUNDARY"; ERROR="main checkout fingerprint changed or could not be measured across the foreman turn; the round is discarded, worktree retained; if you (depth 0) touched the main checkout while this foreman was running, that is the 308 SOP rule this rejects — hand/foreman 跑時 depth-0 不改主樹 tracked 檔 — not a bug in the run"
elif [ -n "$GATE_STATUS" ]; then
  STATUS="$GATE_STATUS"; ERROR="$GATE_ERR"
elif [ "$FIRST_STOP" = cap ]; then
  STATUS="tool_cap_reached"; ERROR="Bash tool call $TOOL_CALLS exceeded the foreman cap of $TOOL_CAP (ironlaw #6, 一刀一命); handoff turn ran"
elif [ "$FIRST_STOP" = deadline ]; then
  STATUS="deadline_expired"; ERROR="foreman turn exceeded ${TIMEOUT_SECS}s; handoff turn ran"
elif [ -s "$RUN_DIR/ESCALATION.md" ] && { { [ "$FOREMAN_BACKEND" != grok ] && [ "$FOREMAN_BACKEND" != codex ]; } || [ "${_grok_next:-}" = escalate ]; }; then
  STATUS="escalated"
elif [ "$FIRST_EXIT" != "0" ]; then
  STATUS="foreman_failed"; ERROR="kimi exited $FIRST_EXIT (see $STREAM_LOG.stderr)"
elif [ ! -s "$RUN_DIR/REPORT.md" ] || { { [ "$FOREMAN_BACKEND" = grok ] || [ "$FOREMAN_BACKEND" = codex ]; } && [ "${_grok_next:-}" != finish ]; }; then
  STATUS="foreman_failed"; ERROR="kimi exited 0 but wrote no $RUN_DIR/REPORT.md — an empty run is not a completed one"
else
  STATUS="completed"
fi

# ---------------------------------------------------------------- worktree disposition
# Always keep: a completed run's commits are not on the trunk yet, so deletion belongs to the
# shared sweeper (repo-residue-sweep.js reap), never to this rail. An escalated run MUST
# keep its worktree: resume is only possible from the same cwd.
if [ "$STATUS" = completed ] && [ "$KEEP" -eq 0 ]; then
  if _wt_check_live_or_log_skip "dispatch-foreman.sh" "$WT" "$BRANCH" "foreman_completed_reap" "held_by_us"; then
    wt_ticket=""
    if [ -r "$RUN_DIR/brief.md" ]; then
      wt_ticket="$(sed -n 's/^Fleet-Task:[[:space:]]*//p' "$RUN_DIR/brief.md" 2>/dev/null | head -1 | tr -d '[:space:]')" || wt_ticket=""
    fi
    [ -n "$wt_ticket" ] || wt_ticket="$RUN_ID"
    leftover_reason=""
    if leftover_reason="$(_wt_has_leftovers "$WT")"; then
      printf 'dispatch-foreman: keeping worktree %s (ticket %s, reason %s)\n' \
        "$WT" "$wt_ticket" "$leftover_reason" >&2
      _wt_log_removal "dispatch-foreman.sh" "$WT" "$BRANCH" \
        "leftover_kept:$wt_ticket:$leftover_reason" "held_by_us" "skipped"
      _wt_record_retention "$WT" "leftover_files" || true
    else
      # A completed foreman's commits are not on the trunk yet: record the tree, never delete it here.
      _wt_log_removal "dispatch-foreman.sh" "$WT" "$BRANCH" "foreman_completed_kept" "held_by_us" "skipped"
      _wt_record_retention "$WT" "foreman_completed" || true
    fi
  else
    _wt_record_retention "$WT" "live_process_cwd" || true
  fi
elif [ -n "${WT:-}" ] && [ -d "$WT" ]; then
  # R1 retention record: the worktree stays, so its marker says why and until when
  # (residue.lease_hours, default 72 h; repo-residue-sweep.js reap --auto reads it). The
  # lifetime flock is still held (WT_LOCK_FD). Fail-soft: never changes the verdict.
  if [ "$STATUS" = completed ]; then _ret_reason="keep_requested"; else _ret_reason="$STATUS"; fi
  _wt_record_retention "$WT" "$_ret_reason" || true
fi
emit
