#!/usr/bin/env bash
# dispatch-readback.sh — READ-ONLY readback rail (sibling of, NOT a mode of, dispatch-hetero.sh).
# Runs one fleet task's completion criteria back through a LOCAL checker engine so the main line
# collects a single conclusion instead of reading every card itself. Every decision lives in
# scripts/lib/readback-gate.js (checkArgv / checkFamily / FLEET_READ_SHAPES / validateVerdict);
# this script only drives the loop, runs what checkArgv approves, and emits the result JSON.
# It never writes a task state, never sends a message, never performs a terminal action (no
# `fleet task result/progress/close`): closing or re-dispatching stays with the main line, which
# reads this JSON.
#
# PROTOCOL (plan project/plans/2026-12-13-readonly-readback-rail.md §3, model has zero tools):
#   1. The rail runs the two fixed fleet reads itself (`fleet task show <id> --json`,
#      `fleet task done-when <id> show`) and embeds their verbatim text in the first prompt.
#   2. Each turn the model replies with ONE JSON object: either readback-decision/1
#      ({"schema":"readback-decision/1","requests":[{"argv":[…]}]}) asking for more read-only
#      commands, or readback-verdict/1 (§4 schema).
#   3. Every requested argv is judged by checkArgv. An approved argv runs as
#      `timeout 30 -- <argv...>` with NO shell, and its stdout/stderr/rc are fed back next turn.
#      An unapproved argv is NOT run: the refusal reason is fed back instead and that turn is not
#      a failure (rejected_requests[]).
#   4. --max-turns N counts the convergence turn. On the last turn requests are NOT executed (the
#      prompt says so); no usable verdict by then yields status:no_verdict.
#   5. The final verdict goes through validateVerdict. Empty, unparseable or invalid output is
#      status:no_verdict — fail-closed, never read as "criteria met" (dispatch-review.sh posture).
#
# SCOPE OF THIS CUT: LOCAL checkers only (the seats in scripts/lib/local-sandbox-endpoints.json,
# e.g. qwen4-a3b). The cloud checker and its field projection (projectTask) are a later cut: a
# cloud-family engine is refused with rc 2 and "cloud checker not enabled yet". checkFamily still
# runs on every path, so a checker from the implementer's own family is precondition_failed.
#
# READ-ONLY POSTURE: the model has no tools — the rail is its only hands, and it runs model-supplied
# argv OUTSIDE any sandbox, so the per-slot allowlist is the only defence, never "the model has no
# tools". Git argvs are rewritten to `git -C <repo-root>`; the <ref>/<path> rules are the library's.
#
# USAGE:
#   scripts/dispatch-readback.sh --task <26-code ULID> --repo-root <dir>
#       [--engine <local model>]        # default: the model pool's default local seat (qwen4-a3b
#                                       #   only when the pool is unreadable); must be listed in the local registry
#       [--implementer-family <family>] # family of the engine that wrote the work; a same-family
#                                       #   or unknown-family checker is refused. Omit to skip.
#       [--max-turns N]                 # 1..12, default 6; the last turn is the convergence turn
#       [--timeout <dur>]               # wall cap for the whole run (N|Ns|Nm|Nms), default 5m
#       [--json-out <path>]             # also write the result JSON here (the only file written)
#       [--cloud-checker]               # test seam: declare the seat cloud-backed (refused, rc 2)
#
# OUTPUT: one JSON object on stdout:
#   {"schema":"readback-verdict/1","task":"01M9…","status":"verdict|no_verdict|precondition_failed",
#    "engine":"…","turns":N,"criteria":[{"n":1,"text":"…","reading":"…","matches":true,
#    "missing_step":null,"recommend":{"action":"deliverable|send_back|keep_waiting","waiting_on":null}}],
#    "commands_run":[{"argv":["…"],"rc":0,"tail":"…"}],
#    "rejected_requests":[{"argv":["…"],"why":"not_in_allowlist"}],"error":null}
#   criteria[] stays empty unless a VALID verdict was parsed: no_verdict never fabricates criteria.
#
# EXIT: 0 = verdict ; 1 = no_verdict (fail-closed; the caller must NOT treat it as a pass) ;
#       2 = precondition_failed (bad arguments, unreadable repo, cloud checker, same family).

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: an ambient GIT_DIR (a linked worktree's hooks,
# `!` aliases, `rebase --exec`) survives into the model-requested reads — `git -C <repo-root>`
# still honours a leaked GIT_DIR — so the output fed back to the model would come from another
# repo. Clear the repo-selecting GIT_* set before any argument or git call. Contract:
# lib/git-env-sanitize.sh.
. "$SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
GATE_JS="$SELF_DIR/lib/readback-gate.js"
LOOP_JS="$SELF_DIR/lib/readback-loop.js"
[ -r "$GATE_JS" ] || { echo "dispatch-readback.sh: required lib unreadable: $GATE_JS" >&2; exit 2; }
[ -r "$LOOP_JS" ] || { echo "dispatch-readback.sh: required lib unreadable: $LOOP_JS" >&2; exit 2; }

# shellcheck source=/dev/null
[ -r "$SELF_DIR/lib/json-emit.sh" ] && . "$SELF_DIR/lib/json-emit.sh" || true
# shellcheck source=/dev/null
[ -r "$SELF_DIR/lib/local-sandbox-endpoint.sh" ] && . "$SELF_DIR/lib/local-sandbox-endpoint.sh" || true

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$SELF_DIR/lib/fast-tmp.sh" ] && . "$SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

TASK_ID=""; REPO_ROOT=""; ENGINE=""; IMPLEMENTER_FAMILY=""; MAX_TURNS=6; TIMEOUT="5m"; JSON_OUT=""
CLOUD_CHECKER=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --task)               { [ $# -ge 2 ] && [[ "${2:-}" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]]; } || { echo "--task requires a 26-char Crockford base32 task id" >&2; exit 2; }; TASK_ID="$2"; shift 2 ;;
    --repo-root)          { [ $# -ge 2 ] && [ -d "${2:-}" ]; } || { echo "--repo-root requires an existing directory" >&2; exit 2; }; REPO_ROOT="$2"; shift 2 ;;
    --engine)             { [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != --* ]]; } || { echo "--engine requires a non-empty model name" >&2; exit 2; }; ENGINE="$2"; shift 2 ;;
    --implementer-family) { [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != --* ]]; } || { echo "--implementer-family requires a non-empty family" >&2; exit 2; }; IMPLEMENTER_FAMILY="$2"; shift 2 ;;
    --max-turns)          { [ $# -ge 2 ] && [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] && [ "${2:-}" -le 12 ]; } || { echo "--max-turns must be an integer in 1..12" >&2; exit 2; }; MAX_TURNS="$2"; shift 2 ;;
    --timeout)            { [ $# -ge 2 ] && [[ "${2:-}" =~ ^[0-9]+(ms|s|m)?$ ]] && [ -n "${2:-}" ]; } || { echo "--timeout must be N, Ns, Nm or Nms" >&2; exit 2; }; TIMEOUT="$2"; shift 2 ;;
    --json-out)           { [ $# -ge 2 ] && [ -n "${2:-}" ]; } || { echo "--json-out requires a non-empty path" >&2; exit 2; }; JSON_OUT="$2"; shift 2 ;;
    --cloud-checker)      CLOUD_CHECKER=1; shift ;;
    -h|--help)            awk 'NR>1 { if ($0 !~ /^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)                    echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$TASK_ID" ] || { echo "dispatch-readback: --task is required" >&2; exit 2; }
[ -n "$REPO_ROOT" ] || { echo "dispatch-readback: --repo-root is required" >&2; exit 2; }
command -v node >/dev/null 2>&1 || { echo "dispatch-readback: node is required" >&2; exit 2; }

# Every terminal path goes through emit_result <status> <exit-code> [error], so the stdout JSON and
# the exit code can never disagree and --json-out is written on exactly one path. The state file is
# OPTIONAL here: a refusal that happens before the scratch exists (bad arguments, a cloud seat, an
# unlisted engine) still has to emit a real document, so the loop lib treats a missing state file as
# an empty run rather than failing.
STATE_FILE=""; TURN_COUNT=0
emit_result() {
  local status="$1" rc="$2" error="${3:-}"
  local json=""
  json="$(node "$LOOP_JS" result --state-file "${STATE_FILE:-/dev/null}" --task "$TASK_ID" \
    --engine "${ENGINE:-}" --status "$status" --turns "$TURN_COUNT" --error "$error" 2>/dev/null)" || json=""
  if [ -z "$json" ]; then
    # Never emit an empty or malformed document: a caller that cannot parse it must read a failure.
    json="{\"schema\":\"readback-verdict/1\",\"task\":\"${TASK_ID}\",\"status\":\"${status}\",\"engine\":null,\"turns\":0,\"criteria\":[],\"summary\":{\"deliverable\":0,\"send_back\":0,\"keep_waiting\":0,\"named_waits\":[]},\"commands_run\":[],\"rejected_requests\":[],\"error\":\"result_emit_failed\"}"
  fi
  printf '%s\n' "$json"
  if [ -n "$JSON_OUT" ]; then
    printf '%s\n' "$json" > "$JSON_OUT" 2>/dev/null \
      || echo "dispatch-readback: could not write --json-out ${JSON_OUT}" >&2
  fi
  exit "$rc"
}

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-readback-XXXXXX")" \
  || { echo "dispatch-readback: could not create a scratch dir" >&2; exit 2; }
chmod 700 "$SCRATCH"
STATE_FILE="$SCRATCH/state.json"
cleanup() { [ -n "${SCRATCH:-}" ] && [ -d "$SCRATCH" ] && rm -rf "$SCRATCH"; }
trap cleanup EXIT

# ---- seat gate: local only, then family, then (never) cloud ---------------------------------------
# "Local" is a provenance claim, so it is checked against the one registry
# (scripts/lib/local-sandbox-endpoints.json): a name that registry does not list is refused rather
# than guessed at. --cloud-checker is the test seam for the cloud refusal (a cloud seat needs no
# registry entry to be refused).
local_endpoint_for_model() {
  if declare -F local_sandbox_endpoint_for_model >/dev/null 2>&1; then
    local_sandbox_endpoint_for_model "$1"; return 0
  fi
  node -e '
    const fs = require("fs");
    let doc; try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(0); }
    const want = String(process.argv[2] || "").toLowerCase();
    if (!want) process.exit(0);
    const eps = doc && doc.endpoints; if (!eps || typeof eps !== "object") process.exit(0);
    for (const [name, rec] of Object.entries(eps)) {
      if (!rec || typeof rec !== "object") continue;
      for (const key of ["models", "aliases"]) {
        const list = rec[key];
        if (Array.isArray(list) && list.some((x) => typeof x === "string" && x.toLowerCase() === want)) {
          process.stdout.write(name); process.exit(0);
        }
      }
    }
  ' "$SELF_DIR/lib/local-sandbox-endpoints.json" "$1" 2>/dev/null || true
}

# Default checker engine: the model pool's default local seat when the table is readable;
# the literal below ONLY when the table is unreadable (builtin). `none` (readable, no local
# row) is a precondition failure — this rail runs local checkers only.
if [ -z "$ENGINE" ]; then
  seat_out="$(node "$SELF_DIR/lib/model-pool.js" local-seat 2>/dev/null)" || seat_out="builtin"
  case "$seat_out" in
    none)
      emit_result precondition_failed 2 \
        "no_local_engine: the model pool table lists no local engine; pass --engine <model> explicitly"
      ;;
    table*)
      ENGINE="$(printf '%s' "$seat_out" | awk -F'\t' '{print $2}')"
      ;;
    *)
      ENGINE="qwen4-a3b" # 只在模型表讀不到時用
      ;;
  esac
fi

family_of="$(node -e '
  const g = require(process.argv[1]);
  process.stdout.write(g.familyOfModel(process.argv[2]));
' "$GATE_JS" "$ENGINE" 2>/dev/null)" || family_of=""
if [ "$CLOUD_CHECKER" -eq 1 ] || [ "$family_of" = "openai" ] || [ "$family_of" = "xai" ] || [ "$family_of" = "anthropic" ]; then
  # Refused BEFORE any credential resolution and before any model call: no prompt and no token ever
  # leaves for a cloud seat on this cut.
  echo "cloud checker not enabled yet" >&2
  emit_result precondition_failed 2 \
    "cloud_checker_not_enabled: ${ENGINE} (family ${family_of:-unknown}${CLOUD_CHECKER:+, declared --cloud-checker}) is a cloud seat; this cut runs local checkers only"
fi

ENDPOINT="$(local_endpoint_for_model "$ENGINE")"
if [ -z "$ENDPOINT" ]; then
  emit_result precondition_failed 2 \
    "engine_not_local: ${ENGINE} is not listed in scripts/lib/local-sandbox-endpoints.json; this rail runs local checkers only"
fi

# Family guard (checkFamily): a checker from the implementer's own family cannot corroborate that
# family's work, and an undeducible family can never be proven different. Runs before any
# credential resolution, so a refused checker costs no request.
if [ -n "$IMPLEMENTER_FAMILY" ]; then
  fam_json="$(node -e '
    const g = require(process.argv[1]);
    process.stdout.write(JSON.stringify(g.checkFamily({ checker: process.argv[2], implementerFamily: process.argv[3] })));
  ' "$GATE_JS" "$ENGINE" "$IMPLEMENTER_FAMILY" 2>/dev/null)" || fam_json=""
  if [ "$(printf '%s' "$fam_json" | sed -n 's/.*"ok":\(true\|false\).*/\1/p')" != "true" ]; then
    # Why is captured BEFORE the message is built. Nesting a quoted command substitution inside an
    # already-quoted string is what produced "bad substitution" here, and under `set -u` bash then
    # KEEPS GOING: the refusal silently became a run. Never assemble this message that way.
    fam_why="$(printf '%s' "$fam_json" | sed -n 's/.*"why":"\([^"]*\)".*/\1/p')"
    emit_result precondition_failed 2 \
      "checker_family_refused: ${ENGINE} (${fam_why:-refused} vs implementer ${IMPLEMENTER_FAMILY})"
  fi
fi

# ---- endpoint resolution: the same path as dispatch-author, never a hand-built URL ------------------
# Through the fleet gateway only the local path carries x-lane (and, after it, x-fleet-seat when
# the shared seat lib resolves one — see the LANE block below); a hand-written call gets 401
# (references/hetero-dispatch.md). The shared lib (lib/endpoint-resolve.sh, 01M9K9EM79K96S5PTNVZQ6WQER)
# loads the endpoints env, reads a _TOKEN_FILE credential the way dispatch-author does, and calls
# resolve-endpoint.sh; it emits metadata only, never a token value.
set +x
# shellcheck source=/dev/null
. "$SELF_DIR/lib/endpoint-resolve.sh" || true
if ! declare -F endpoint_resolve_named >/dev/null 2>&1; then
  emit_result precondition_failed 2 \
    "endpoint_not_ready: lib/endpoint-resolve.sh unreadable beside dispatch-readback.sh; refusing to guess a resolver path"
fi
if ! endpoint_resolve_named "$ENDPOINT" --with-file-token; then
  # The lib failed a step (file-credential read, resolver unreadable): never guess, never reach the
  # model. The lib message already ends with a "hint: ..." line (var NAMES only).
  emit_result precondition_failed 2 "${endpoint_resolve_error:-endpoint_not_ready: ${ENDPOINT} did not resolve}"
fi
ep_json="$endpoint_resolve_json"; ep_rc="$endpoint_resolve_rc"
# A not-ready resolution (rc != 0) is the caller's decision, same as the inline resolver call this
# lib replaced: fail closed before any prompt or token leaves.
if [ "$ep_rc" -ne 0 ]; then
  emit_result precondition_failed 2 \
    "${endpoint_resolve_error:-endpoint_not_ready: ${ENDPOINT} did not resolve (rc ${ep_rc})}"
fi
BASE_URL="$(printf '%s' "$ep_json" | sed -n 's/.*"base_url":"\([^"]*\)".*/\1/p')"
TOKEN_ENV="$(printf '%s' "$ep_json" | sed -n 's/.*"token_env":"\([^"]*\)".*/\1/p')"
[ -n "$BASE_URL" ] || emit_result precondition_failed 2 "endpoint_not_ready: ${ENDPOINT} resolved an empty base_url"
# The bearer the rail sends. A file token never rides in the environment (the loop JS reads the env
# var NAME, so exporting it would leak it to every child): when the token came from _TOKEN_FILE it
# is staged in a mode-600 file the loop JS reads by path (--token-file, below), removed with the
# scratch dir.
MODEL_TOKEN_FILE=""
AUTH_TOKEN="${TOKEN_ENV:+${!TOKEN_ENV:-}}"
if [ -z "$AUTH_TOKEN" ] && [ -n "${endpoint_resolve_file_token:-}" ]; then
  MODEL_TOKEN_FILE="$SCRATCH/model-token"
  ( umask 077; printf '%s' "$endpoint_resolve_file_token" > "$MODEL_TOKEN_FILE" ) \
    || emit_result precondition_failed 2 "endpoint_not_ready: could not stage the ${ENDPOINT} file token for the model call"
  AUTH_TOKEN="(file)"
fi
if [ -z "$AUTH_TOKEN" ] && ! { declare -F local_sandbox_endpoint_no_token >/dev/null 2>&1 && local_sandbox_endpoint_no_token "$ENDPOINT"; }; then
  emit_result precondition_failed 2 \
    "endpoint_not_ready: ${ENDPOINT} carries no bearer (${TOKEN_ENV:-none} unset) and the registry does not mark it no_token; hint: set ${TOKEN_ENV:-AUTOPILOT_ENDPOINT_${ENDPOINT^^}_TOKEN} or AUTOPILOT_ENDPOINT_${ENDPOINT^^}_TOKEN_FILE pointing at a mode-0600 file (never print the value)"
fi

# x-lane: AUTOPILOT_LANE wins, else the seat name from fleet whoami, else "autopilot". Never printed.
LANE="${AUTOPILOT_LANE:-}"
if [ -z "$LANE" ]; then
  _who="$(timeout 3 fleet whoami --json 2>/dev/null || true)"
  LANE="$(printf '%s' "$_who" | sed -n 's/.*"member"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  LANE="$(printf '%s' "$LANE" | tr -cd 'A-Za-z0-9._-')"
  { [ -z "$LANE" ] || [ "$LANE" = "fleet-cli" ]; } && LANE="autopilot"
fi
# The gateway 401s an uppercase x-lane; send the resolved lane lowercased.
LANE="$(printf '%s' "$LANE" | tr 'A-Z' 'a-z')"

# x-fleet-seat: the gateway also records which seat is in use. The shared lib
# (lib/fleet-task-header.js --seat, the dispatch-board-publish.js ownSeatNames order)
# resolves the seat and prints the header line or nothing, always exit 0. ''
# (unknown seat) -> no line: the model request is byte-identical to before, and the
# lib reports the miss with one stderr warning line naming this entry point plus
# one record line in the state dir. Only the local path carries x-lane (cloud
# checkers are refused above), so only it carries the seat line. The seat name is
# never printed, like the lane.
SEAT_HEADER="$(node "$SELF_DIR/lib/fleet-task-header.js" --rail dispatch-readback --seat)"

# ---- turn budget ----------------------------------------------------------------------------------
now="$(date +%s)"
case "$TIMEOUT" in
  *ms) span=$(( (${TIMEOUT%ms} + 999) / 1000 )) ;;
  *s)  span=${TIMEOUT%s} ;;
  *m)  span=$(( ${TIMEOUT%m} * 60 )) ;;
  *)   span=$TIMEOUT ;;
esac
deadline_epoch=$(( now + span ))

node "$LOOP_JS" init --state-file "$STATE_FILE" >/dev/null 2>&1 \
  || emit_result precondition_failed 2 "state_init_failed: could not initialise the run state"

# ---- the two fixed reads (§3.2), run by the rail before the model is called ------------------------
# The argv literals come from FLEET_READ_SHAPES (the library, pinned to --task), never restated here.
fixed_reads_file="$SCRATCH/fixed-reads.txt"
: > "$fixed_reads_file"
shapes_json="$(node -e '
  const g = require(process.argv[1]);
  const id = process.argv[2];
  for (const s of g.FLEET_READ_SHAPES) {
    process.stdout.write(JSON.stringify(s.argv.map((x) => (x === "<id>" ? id : x))) + "\n");
  }
' "$GATE_JS" "$TASK_ID" 2>/dev/null)" || shapes_json=""
while IFS= read -r argv_json; do
  [ -n "$argv_json" ] || continue
  argv=(); mapfile -t argv < <(node -e '
    const a = JSON.parse(process.argv[1]);
    if (!a.length || a.some((x) => typeof x !== "string" || /[\n\r]/.test(x))) process.exit(1);
    process.stdout.write(a.join("\n"));
  ' "$argv_json" 2>/dev/null) || continue
  # Exec form, no shell: the argv array is the command, never a command string.
  out="$(timeout 30 -- "${argv[@]}" 2>&1)"; rc=$?
  node "$LOOP_JS" record-run --state-file "$STATE_FILE" --argv-json "$argv_json" --rc "$rc" \
    --tail-file <(printf '%s\n' "$out") >/dev/null 2>&1 || true
  printf '%s\n' "$out" >> "$fixed_reads_file"
  if [ "${argv[2]}" = show ]; then printf '%s\n' "$out" > "$SCRATCH/task-reading"; else printf '%s\n' "$out" > "$SCRATCH/done-reading"; fi
done <<< "$shapes_json"

live_facts_file="$SCRATCH/live-facts.json"
node -e '
  const fs = require("fs"), cp = require("child_process"), gate = require(process.argv[1]);
  const read = p => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
  const git = args => { const r = cp.spawnSync("git", ["-C", process.argv[2], ...args], { encoding: "utf8", timeout: 30000 }); return { rc: r.status, stdout: r.stdout || "" }; };
  fs.writeFileSync(process.argv[5], JSON.stringify(gate.liveFacts(read(process.argv[3]), read(process.argv[4]), git)));
' "$GATE_JS" "$REPO_ROOT" "$SCRATCH/task-reading" "$SCRATCH/done-reading" "$live_facts_file" \
  || emit_result no_verdict 1 "live_facts_failed"

# ---- the turn loop --------------------------------------------------------------------------------
TURN=0
while :; do
  TURN=$((TURN + 1)); TURN_COUNT="$TURN"
  converge=0
  [ "$TURN" -ge "$MAX_TURNS" ] && converge=1
  if [ "$(date +%s)" -ge "$deadline_epoch" ]; then
    emit_result no_verdict 1 "turn_budget_exhausted: the deadline arrived before a valid verdict (turn ${TURN} of ${MAX_TURNS})"
  fi

  prompt_file="$SCRATCH/prompt-$TURN.txt"
  node "$LOOP_JS" prompt --state-file "$STATE_FILE" --task "$TASK_ID" --turn "$TURN" \
    --max-turns "$MAX_TURNS" --converge "$converge" --fixed-reads-file "$fixed_reads_file" \
    --live-facts-file "$live_facts_file" --out "$prompt_file" >/dev/null 2>&1 \
    || emit_result no_verdict 1 "prompt_build_failed: turn ${TURN}"

  reply_file="$SCRATCH/reply-$TURN.txt"
  # --token-file carries the staged _TOKEN_FILE bearer (empty when the token came from the env var
  # named by token_env); the loop JS never prints it and the file dies with the scratch dir.
  if ! node "$LOOP_JS" call-model --state-file "$STATE_FILE" --base-url "$BASE_URL" \
      --model "$ENGINE" --lane "$LANE" --seat-line "$SEAT_HEADER" --task "$TASK_ID" --turn "$TURN" \
      --token-env "${TOKEN_ENV:-}" --token-file "${MODEL_TOKEN_FILE:-}" \
      --prompt-file "$prompt_file" --out "$reply_file" 2>>"$SCRATCH/model.err"; then
    # A thinking model that truncated inside its thinking blocks fails the call with the named
    # reason on stderr; that reason is the terminal error, never unparseable_reply
    # (01M9QYW4XSG9YYVZ8RDM9Q79Y0). The loop JS prefixes its stderr with "readback-loop: ".
    trunc="$(grep 'reply_truncated_in_thinking' "$SCRATCH/model.err" 2>/dev/null | tail -n 1 | sed 's/^readback-loop: //')" || trunc=""
    if [ -n "$trunc" ]; then
      emit_result no_verdict 1 "${trunc} (turn ${TURN} of ${MAX_TURNS})"
    fi
    model_error="$(tail -n 1 "$SCRATCH/model.err" | sed 's/^readback-loop: //')"
    emit_result no_verdict 1 "model_call_failed: local checker ${ENGINE} did not answer on turn ${TURN}${model_error:+: $model_error}"
  fi

  # One judge for every reply: request / rejected / verdict, decided against the library.
  argv_file="$SCRATCH/argv-$TURN.json"
  : > "$argv_file"
  verdict_file="$SCRATCH/verdict-$TURN.json"
  : > "$verdict_file"
  decided="$(node "$LOOP_JS" decide --state-file "$STATE_FILE" --task "$TASK_ID" --repo-root "$REPO_ROOT" \
    --reply-file "$reply_file" --argv-file "$argv_file" --verdict-file "$verdict_file" 2>/dev/null)" || decided=""
  # The judge prints one line: "<kind>\t<why>". kind is request|rejected|verdict|unparseable.
  IFS=$'\t' read -r kind why <<< "$decided"

  case "$kind" in
    request)
      if [ "$converge" -eq 1 ]; then
        # Convergence turn: the request is recorded but NOT executed (§3.3).
        node "$LOOP_JS" record-reject --state-file "$STATE_FILE" --argv-file "$argv_file" \
          --why "convergence_turn_no_execution" >/dev/null 2>&1 || true
        emit_result no_verdict 1 \
          "convergence_turn_request_not_executed: turn ${TURN} of ${MAX_TURNS} asked for commands and the convergence turn executes none"
      fi
      argv=(); mapfile -t argv < <(node -e '
        const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        if (!Array.isArray(a) || !a.length || a.some((x) => typeof x !== "string" || /[\n\r]/.test(x))) process.exit(1);
        process.stdout.write(a.join("\n"));
      ' "$argv_file" 2>/dev/null) || argv=()
      if [ "${#argv[@]}" -eq 0 ]; then
        emit_result no_verdict 1 "argv_unreadable: turn ${TURN} decision carried no executable argv"
      fi
      # Exec form, no shell (plan §3.3): `timeout 30 -- <argv...>`.
      # D16: a read the run already holds is served from the record — but identical argv and rc do
      # NOT establish revision identity (a task can change revision between turns under a fixed
      # argv). The reuse key is argv slots + rc + VERIFIED REVISION IDENTITY. The revision check is
      # DISTINCT from the full read (d16-duplicate-spawn): the lookup happens BEFORE any spawn, so
      # an unchanged repeat spawns nothing at all and every miss executes exactly once.
      #   1. record-only lookup (no spawn): does the run already hold an rc-0 execution of this argv?
      #   2. held → one side-effect-free revision probe (d16-probe-status: its rc is KEPT — a
      #      failed or timed-out probe is never a successful empty reading, so a failed probe
      #      prohibits reuse and falls through to the real exec, which runs once with its own rc).
      #      Probe verifies the revision → the stored record is served, the probe is never recorded
      #      and never fed to the model, and the spawn count stays at the original gates. Probe sees
      #      a different revision (or an unreadable live reading) → the probe's own reading is
      #      recorded as the fresh execution, so the miss still executes exactly once and the
      #      current reading becomes the latest execution (d16-revision-reversion: a reversion
      #      A→B→A is caught because the probe sees the reversion and the record's latest row is
      #      the reversion's row, never the historical one).
      #   3. not held → the real exec runs once, its rc captured, no probe.
      # An empty successful reading is still a hit ({"found":true,"tail":""}): cache presence is
      # signalled independently of the payload, so a successful empty read is never re-spawned as
      # an ambiguous miss.
      is_fixed_read=0
      if [ "${#argv[@]}" -eq 5 ] && [ "${argv[0]}" = fleet ] && [ "${argv[1]}" = task ]; then
        case "${argv[2]}" in
          show)       [ "${argv[3]}" = "$TASK_ID" ] && [ "${argv[4]}" = "--json" ] && is_fixed_read=1 ;;
          done-when)  [ "${argv[3]}" = "$TASK_ID" ] && [ "${argv[4]}" = "show" ] && is_fixed_read=1 ;;
        esac
      fi
      if [ "$is_fixed_read" -eq 0 ]; then
        dup_found=""
      else
        dup="$(node "$LOOP_JS" find-run --state-file "$STATE_FILE" --argv-file "$argv_file" --rc 0 \
          2>/dev/null)" || dup=""
        dup_found="$(printf '%s' "$dup" | sed -n 's/.*"found":\(true\|false\).*/\1/p')" || dup_found=""
      fi
      if [ "$dup_found" = "true" ]; then
        live_file="$SCRATCH/live-probe.txt"
        : > "$live_file"
        probe_rc=0
        timeout 30 -- "${argv[@]}" > "$live_file" 2>/dev/null || probe_rc=$?
        if [ "$probe_rc" -eq 0 ]; then
          dup="$(node "$LOOP_JS" find-run --state-file "$STATE_FILE" --argv-file "$argv_file" --rc 0 \
            --live-reading-file "$live_file" 2>/dev/null)" || dup=""
          dup_found="$(printf '%s' "$dup" | sed -n 's/.*"found":\(true\|false\).*/\1/p')" || dup_found=""
        else
          # d16-probe-status: the probe failed — its empty output is NEVER a successful empty
          # reading. Reuse is prohibited; the real exec below runs once with its own rc.
          dup_found=""
        fi
        if [ "$dup_found" = "true" ]; then
          continue
        fi
        # The probe ran and saw a changed revision (or an unreadable live reading): the probe's
        # reading IS the fresh execution — record it once, so the miss never double-spawns and the
        # record's latest row is this reading.
        if [ "$probe_rc" -eq 0 ]; then
          out="$(cat "$live_file")"
          node "$LOOP_JS" record-run --state-file "$STATE_FILE" --argv-file "$argv_file" --rc 0 \
            --tail-file <(printf '%s\n' "$out") >/dev/null 2>&1 || true
          continue
        fi
      fi
      # Not held (or a failed probe): the real exec runs ONCE, its rc captured.
      out="$(timeout 30 -- "${argv[@]}" 2>&1)"; rc=$?
      node "$LOOP_JS" record-run --state-file "$STATE_FILE" --argv-file "$argv_file" --rc "$rc" \
        --tail-file <(printf '%s\n' "$out") >/dev/null 2>&1 || true
      continue
      ;;
    rejected)
      # Out of allowlist: NOT executed. The reason is fed back next turn; this turn is not a failure.
      node "$LOOP_JS" record-reject --state-file "$STATE_FILE" --argv-file "$argv_file" \
        --why "${why:-not_in_allowlist}" >/dev/null 2>&1 || true
      # The convergence turn ends the run: a refused request there must not buy another model call
      # (grok RRAIL g1).
      if [ "$converge" -eq 1 ]; then
        emit_result no_verdict 1 "convergence_turn_request_refused: turn ${TURN} of ${MAX_TURNS} asked for a command outside the allowlist"
      fi
      continue
      ;;
    verdict)
      break
      ;;
    *)
      emit_result no_verdict 1 "unparseable_reply: turn ${TURN} was neither readback-decision/1 nor readback-verdict/1"
      ;;
  esac
done

# ---- final verdict (§3.5): validateVerdict decides; the rail never assumes "matches" ---------------
verdict_file="$SCRATCH/verdict-final.json"
node "$LOOP_JS" take-verdict --state-file "$STATE_FILE" --out "$verdict_file" >/dev/null 2>&1 || true
checked="$(node -e '
  const g = require(process.argv[1]);
  let obj = null;
  try { obj = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")); } catch {}
  process.stdout.write(JSON.stringify(obj ? g.validateVerdict(obj, JSON.parse(require("fs").readFileSync(process.argv[3], "utf8"))) : { ok: false, why: "not_an_object" }));
' "$GATE_JS" "$verdict_file" "$live_facts_file" 2>/dev/null)" || checked=""
if [ "$(printf '%s' "$checked" | sed -n 's/.*"ok":\(true\|false\).*/\1/p')" != "true" ]; then
  emit_result no_verdict 1 \
    "invalid_verdict: $(printf '%s' "$checked" | sed -n 's/.*"why":"\([^"]*\)".*/\1/p'); the readings gathered so far are kept"
fi

emit_result verdict 0 ""
