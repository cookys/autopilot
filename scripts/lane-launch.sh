#!/usr/bin/env bash
# lane-launch.sh — the generic single-run implementation lane (plan
# 2026-12-18-lane-launch.md; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB).
#
# USAGE:
#   bash scripts/lane-launch.sh --config <json> --engine <key> --task <id>
#       --short <name> --brief <path> [--base <ref>] [--branch <ref>]
#       [--size <XS|S|M|L|XL>] [--profile <key>]
#
# One admitted run = one run_id (kept for the whole run, including fallbacks),
# one attempt per engine try, each attempt a fresh branch (fallback branches
# carry the attempt id; a collision stops the run), its own dispatcher closeout
# hook (--after-run <cmd> --after-run-timeout --run-id --attempt-id), and its
# own engine capacity lock (paths.state/engines/<key>/slot.N, max_parallel
# slots — never nested two-engine locks: one slot is released before the next
# engine's is taken). Classification comes from the hook receipt:
#   candidate            -> closeout ran (after_run adapter; default
#                           scripts/lane-pipe/after-run.sh -> ticket-run
#                           --from-branch); run ends.
#   retryable_no_commit  -> ordered fallback within THIS run while capacity
#                           allows; bounded wait to the closeout deadline,
#                           then terminal. The old branch and receipt are
#                           kept, never deleted.
#   terminal / unknown   -> run ends; no fallback, no auto re-run (item 6: a
#                           persistent receipt forbids re-running hook or impl).
# lane_busy from the dispatcher is a refusal, never an attempt: one `rejected`
# event, exit 0, no hook call, no closeout, no start event.
#
# Events: one locked JSONL writer, scripts/lib/lane-event.js (start/attempt/
# end/rejected). A crash without an end stays unknown; nothing fabricates one.
#
# Exit: 0 admitted run finished (or refused as lane_busy); 2 config/usage
# refusal; 3 closeout_failed (plan: lane-launch 對 closeout_failed 回非零);
# 4 fallback stopped/terminal; 5 unknown.
set -eu

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
LIB="$SCRIPT_DIR/lib"
die() { printf 'lane-launch: %s\n' "$*" >&2; exit "${2:-2}"; }

CONFIG="" ENGINE="" TASK="" SHORT="" BRIEF="" BASE_CLI="" BRANCH_CLI="" SIZE="" PROFILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --config)  CONFIG="${2:-}"; shift 2 ;;
    --engine)  ENGINE="${2:-}"; shift 2 ;;
    --task)    TASK="${2:-}"; shift 2 ;;
    --short)   SHORT="${2:-}"; shift 2 ;;
    --brief)   BRIEF="${2:-}"; shift 2 ;;
    --base)    BASE_CLI="${2:-}"; shift 2 ;;
    --branch)  BRANCH_CLI="${2:-}"; shift 2 ;;
    --size)    SIZE="${2:-}"; shift 2 ;;
    --profile) PROFILE="${2:-}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -n "$CONFIG" ] && [ -n "$ENGINE" ] && [ -n "$TASK" ] && [ -n "$SHORT" ] && [ -n "$BRIEF" ] \
  || die "required: --config --engine --task --short --brief"

# --- identifiers (the event schema's ID rules) -------------------------------------------------------
ID_RE='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'
[[ "$TASK" =~ $ID_RE ]] || die "task id invalid: $TASK"
[[ "$SHORT" =~ $ID_RE ]] || die "short name invalid: $SHORT"
[[ "$ENGINE" =~ $ID_RE ]] || die "engine key invalid: $ENGINE"

# --- config validation (lane-config.js, schema v1) -----------------------------------------------------
[[ "$CONFIG" = /* ]] || die "--config must be absolute: $CONFIG"
# The validator's stdout JSON goes through a file, not a pipe: a pipe's stdin
# is consumed by the writer and the reader would see an empty document.
VALIDATE_OUT_FILE="$(mktemp)"
CFG_NORM_FILE="$(mktemp)"
ENG_JSON_FILE="$(mktemp)"
trap 'rm -f "$VALIDATE_OUT_FILE" "$CFG_NORM_FILE" "$ENG_JSON_FILE"' EXIT
if ! node "$LIB/lane-config.js" validate --file "$CONFIG" --engine "$ENGINE" \
    ${SIZE:+--size "$SIZE"} ${PROFILE:+--profile "$PROFILE"} > "$VALIDATE_OUT_FILE" 2>&1; then
  cat "$VALIDATE_OUT_FILE" >&2
  die "config validation failed" 2
fi
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!r.ok) { process.stderr.write(r.errors.join("; ") + "\n"); process.exit(2); }
  require("fs").writeFileSync(process.argv[2], JSON.stringify(r.normalized));
' "$VALIDATE_OUT_FILE" "$CFG_NORM_FILE" || die "config validation failed" 2

# JSON documents reach the snippets by redirect (fd 0) or argv PATH; a document
# passed as an argv VALUE would be read as a filename and ENOENT.
cfg() { node -e 'const n=JSON.parse(require("fs").readFileSync(0,"utf8"));const k=process.argv.slice(1);let v=n;for(const p of k){v=v==null?null:v[p]}process.stdout.write(v==null?"":String(v))' "$@" <"$CFG_NORM_FILE"; }
CFG_PATHS_STATE="$(cfg paths state)"
CFG_PATHS_RUNS="$(cfg paths runs)"
CFG_PATHS_BRIEFS="$(cfg paths briefs)"
CFG_PATHS_REPO="$(cfg paths repo)"
CFG_PATHS_HETERO="$(cfg paths hetero_clone)"
CFG_PATHS_WT="$(cfg paths worktree_parent)"
CFG_PATHS_DISPATCH="$(cfg paths dispatch)"
CFG_PATHS_TICKET_RUN="$(cfg paths ticket_run)"
CFG_PATHS_LANE_LOG="$(cfg paths lane_log)"
CFG_BASE="$(cfg base)"
CFG_BRANCH_TPL="$(cfg branch_template)"
CFG_CHILD_TPL="$(cfg child_template)"
CFG_AFTER_RUN="$(cfg after_run)"
CFG_LIFECYCLE="$(cfg lifecycle_adapter)"
CFG_SEAT="$(cfg seat)"
CFG_SESSION="$(cfg session)"
CFG_SIZE_CFG="$(cfg size)"

# Effective settings of the requested engine (global+engine resolution).
node -e '
  const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  require("fs").writeFileSync(process.argv[2], JSON.stringify(n.engines[process.argv[3]]));
' "$CFG_NORM_FILE" "$ENG_JSON_FILE" "$ENGINE"
eng() { node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));const k=process.argv.slice(1);let v=e;for(const p of k){v=v==null?null:v[p]}process.stdout.write(v==null?"":String(v))' "$@" <"$ENG_JSON_FILE"; }
ENG_RUNNER="$(eng runner)"
ENG_MODEL="$(eng model)"
ENG_ENDPOINT="$(eng endpoint)"
ENG_EFFORT="$(eng effort)"
ENG_SANDBOX="$(eng sandbox)"
ENG_BINARY="$(eng binary)"
ENG_PIN="$(eng pin_reason)"
ENG_PREFIX="$(eng prefix)"
ENG_MAX_PAR="$(eng max_parallel)"
# model_by_size: the caller size picks the model; missing/unknown size refused (validate already checked).
EFF_SIZE="${SIZE:-$CFG_SIZE_CFG}"
if [ "$(eng model_by_size)" != "" ] && [ "$(eng model_by_size)" != "null" ]; then
  ENG_MODEL="$(node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write((e.model_by_size||{})[process.argv[1]]||"")' "$EFF_SIZE" <"$ENG_JSON_FILE")"
  [ -n "$ENG_MODEL" ] || die "size '$EFF_SIZE' has no model for engine $ENGINE" 2
fi

# Timeout resolution: global → engine → profile (seconds). Written to the run receipt.
RESOLVED_TO="$(node -e '
  const { resolveEngineTimeouts } = require(process.argv[2] + "/lane-config.js");
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  process.stdout.write(JSON.stringify(resolveEngineTimeouts(r, process.argv[3], process.argv[4])));
' "$VALIDATE_OUT_FILE" "$LIB" "$PROFILE" "$ENGINE")"
RESOLVED_TO_FILE="$(mktemp)"
printf '%s' "$RESOLVED_TO" > "$RESOLVED_TO_FILE"
TO_WALL="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).wall))' <"$RESOLVED_TO_FILE")"
TO_IDLE="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).idle))' <"$RESOLVED_TO_FILE")"
TO_HARD="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).hard))' <"$RESOLVED_TO_FILE")"
TO_CLOSEOUT="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).closeout))' <"$RESOLVED_TO_FILE")"

# --- run identity ------------------------------------------------------------------------------------
# run_id: ONE for the whole admitted run; every attempt uses its own attempt_id.
RUN_ID="lane-$(date -u +%Y%m%dT%H%M%SZ)-$$"
[[ "$RUN_ID" =~ $ID_RE ]] || die "run id invalid"
ATTEMPT_IDS=()
BRANCHES=()

# --- events ------------------------------------------------------------------------------------------
mkdir -p "$CFG_PATHS_RUNS" "$CFG_PATHS_BRIEFS" "$CFG_PATHS_STATE" 2>/dev/null \
  || die "paths.runs/briefs/state are not creatable" 2
EV_FILE="$CFG_PATHS_RUNS/$RUN_ID/events.jsonl"
ev() { node "$LIB/lane-event.js" append --file "$EV_FILE" "$@" >/dev/null || die "event append failed" 5; }
lane_log() { printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$1" "$TASK" >> "$CFG_PATHS_LANE_LOG" 2>/dev/null || true; }

write_rejection() { # $1=reason $2=dispatch_rc
  ev --event rejected run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$ENGINE" reason="$1" dispatch_rc="$2"
  lane_log "rejected $SHORT reason=$1"
}

# --- engine capacity lock (per engine, cross-process; never nested two-engine) --------------------------
# max_parallel slots as N per-slot flock files under paths.state/engines/<key>/.
# One slot is held for ONE attempt and released before the next engine's lock is taken.
CAP_DIR="$CFG_PATHS_STATE/engines/$ENGINE"
mkdir -p "$CAP_DIR" 2>/dev/null || die "cannot create capacity dir $CAP_DIR" 2
CAP_FD=""
cap_acquire() { # $1=wait_deadline_epoch; 0 acquired (CAP_FD set), 1 deadline reached
  local deadline="$1" slot
  while :; do
    for slot in $(seq 1 "$ENG_MAX_PAR"); do
      if exec {CAP_FD}>"$CAP_DIR/slot.$slot" && flock -n "$CAP_FD"; then
        printf '%s\n' "$CAP_FD" > "$CAP_DIR/slot.$slot.holder" 2>/dev/null || true
        return 0
      fi
      [ -n "$CAP_FD" ] && eval "exec ${CAP_FD}>&-" 2>/dev/null || true
      CAP_FD=""
    done
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 2
  done
}
cap_release() {
  [ -n "$CAP_FD" ] || return 0
  eval "exec ${CAP_FD}>&-" 2>/dev/null || true
  CAP_FD=""
}

# --- template expansion -----------------------------------------------------------------------------------
expand() { # $1=template -> {short} {task} {run_id} {engine} {prefix} substituted
  local t="$1"
  t="${t//\{short\}/$SHORT}"
  t="${t//\{task\}/$TASK}"
  t="${t//\{run_id\}/$RUN_ID}"
  t="${t//\{engine\}/$ENGINE}"
  t="${t//\{prefix\}/$ENG_PREFIX}"
  printf '%s' "$t"
}
BRANCH_REF_RE='^[A-Za-z0-9][A-Za-z0-9._/-]*$'
BRANCH_REF="${BRANCH_CLI:-}"
if [ -n "$BRANCH_REF" ]; then
  [[ "$BRANCH_REF" =~ $BRANCH_REF_RE ]] || die "branch ref invalid: $BRANCH_REF"
fi
BASE_REF="${BASE_CLI:-$CFG_BASE}"
[[ "$BASE_REF" =~ $BRANCH_REF_RE ]] || die "base ref invalid: $BASE_REF"
[ -d "$CFG_PATHS_HETERO" ] || die "paths.hetero_clone is not a directory: $CFG_PATHS_HETERO" 2

# --- brief: sandbox note appended verbatim; the original is never overwritten -----------------------------
SANDBOX_NOTE="$(cfg paths sandbox_note)"
PREPARED_BRIEF="$CFG_PATHS_BRIEFS/$TASK.$SHORT.$RUN_ID.brief.md"
if [ -n "$SANDBOX_NOTE" ] && [ "$SANDBOX_NOTE" != "null" ]; then
  cat "$BRIEF" "$SANDBOX_NOTE" > "$PREPARED_BRIEF" || die "cannot assemble brief" 2
else
  cp "$BRIEF" "$PREPARED_BRIEF" || die "cannot copy brief" 2
fi

# --- base SHA pinning: resolve in the clone, pin the SHA; never write the clone -----------------------------
BASE_SHA="$(git -C "$CFG_PATHS_HETERO" rev-parse --verify "${BASE_REF}^{commit}" 2>/dev/null || true)"
[ -n "$BASE_SHA" ] || { write_rejection "base_unresolvable" 2; printf 'lane-launch: base %s does not resolve in the hetero clone\n' "$BASE_REF" >&2; exit 2; }

# --- after_run adapter ---------------------------------------------------------------------------------------
# Default: the fleet thin adapter (scripts/lane-pipe/after-run.sh), which
# delegates candidates to ticket-run --from-branch. Config `after_run` replaces it.
# Empty ticket -> the adapter must record terminal no_ticket, never call ticket-run.
AFTER_RUN_CMD="${CFG_AFTER_RUN:-$SCRIPT_DIR/lane-pipe/after-run.sh}"
[ -x "$AFTER_RUN_CMD" ] || die "after_run adapter is not executable: $AFTER_RUN_CMD" 2

# --- lifecycle adapter (structured start/end notification; the fleet runs its child command) -------------------
lifecycle() { # $1=event
  [ -n "$CFG_LIFECYCLE" ] && [ "$CFG_LIFECYCLE" != "null" ] || return 0
  "$CFG_LIFECYCLE" "$@" >/dev/null 2>&1 || lane_log "lifecycle_failed $1 $TASK"
  return 0
}

# --- run state for the final receipt -------------------------------------------------------------------------
IMPL_STATUS="none" FINAL_STATUS="unknown" DISPATCH_RC="0" CLOSEOUT_RC="0"

write_run_receipt() {
  local run_receipt="$CFG_PATHS_RUNS/$RUN_ID/run.json"
  node -e '
    const fs = require("fs");
    const rec = {
      run_id: process.argv[1], task: process.argv[2], short: process.argv[3],
      engine: process.argv[4], engine_config: JSON.parse(process.argv[5]),
      base: process.argv[6], base_sha: process.argv[7], branches: JSON.parse(process.argv[8]),
      attempt_ids: JSON.parse(process.argv[9]), brief: process.argv[10],
      timeouts: JSON.parse(process.argv[11]), profile: process.argv[12] || null,
      impl_status: process.argv[13], terminal: process.argv[14],
      dispatch_rc: Number(process.argv[15]), closeout_rc: Number(process.argv[16]),
      at: new Date().toISOString(),
    };
    fs.mkdirSync(require("path").dirname(process.argv[17]), { recursive: true });
    fs.writeFileSync(process.argv[17], JSON.stringify(rec, null, 2) + "\n");
  ' "$RUN_ID" "$TASK" "$SHORT" "$ENGINE" "$(cat "$ENG_JSON_FILE")" "$BASE_REF" "$BASE_SHA" \
    "$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "${BRANCHES[@]:-}")" \
    "$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "${ATTEMPT_IDS[@]:-}")" \
    "$PREPARED_BRIEF" "$RESOLVED_TO" "$PROFILE" \
    "$IMPL_STATUS" "$FINAL_STATUS" "$DISPATCH_RC" "$CLOSEOUT_RC" "$run_receipt" \
    2>/dev/null || lane_log "receipt_write_failed $TASK"
}

# --- the attempt loop ------------------------------------------------------------------------------------------
attempt_loop() {
  # The caller disables errexit around this call and captures the return below. The loop
  # body must NOT re-enable it: set -e/+e are shell-global, not function-local, so a
  # `set -e` inside here would make the function's own `return N` kill the shell before
  # the caller captures it (bash 5.3 reproduces this). rc is captured per attempt with
  # the `|| rc=$?` form, which errexit never fires on.
  local queue=("$ENGINE") fb="" cur="" branch="" attempt="" receipt="" out="" rc=0 st st_commit st_errcat
  # Ordered fallback list of the REQUESTED engine (validated by lane-config).
  while IFS= read -r f; do [ -n "$f" ] && fb+="$f"$'\n'; done \
    < <(node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));(e.fallback||[]).forEach(x=>process.stdout.write(x+"\n"))' <"$ENG_JSON_FILE" 2>/dev/null || true)

  while [ ${#queue[@]} -gt 0 ]; do
    cur="${queue[0]}"; queue=("${queue[@]:1}")
    # Capacity lock BEFORE the attempt; released before the next engine's lock.
    # Bounded wait to the closeout deadline; over it the run is terminal.
    if ! cap_acquire "$(( $(date +%s) + TO_CLOSEOUT ))"; then
      FINAL_STATUS="fallback_capacity_timeout"
      return 4
    fi
    attempt="a$(date -u +%s)$$${#ATTEMPT_IDS[@]}"
    ATTEMPT_IDS+=("$attempt")
    # Branch: the first attempt uses --branch or the plain template; fallback
    # attempts carry the attempt id so they never collide (plan §資料檔).
    if [ ${#ATTEMPT_IDS[@]} -eq 1 ]; then
      branch="${BRANCH_REF:-$(expand "$CFG_BRANCH_TPL")}"
    else
      branch="$(expand "$CFG_BRANCH_TPL")-$attempt"
    fi
    BRANCHES+=("$branch")
    if ! [[ "$branch" =~ $BRANCH_REF_RE ]]; then
      FINAL_STATUS="branch_invalid"; cap_release; return 4
    fi
    # Collision stop: an existing branch ref refuses the attempt (never reuses it).
    if git -C "$CFG_PATHS_HETERO" show-ref --verify --quiet "refs/heads/$branch" 2>/dev/null; then
      FINAL_STATUS="branch_collision"; cap_release; return 4
    fi

    # The start event belongs to the attempt sequence of ONE admitted run; the
    # first attempt writes it once the dispatch turns out to be an ACCEPTED
    # attempt (a lane_busy refusal returns before any event is written).

    # Engine env + config env: string→string only; the launcher never logs values.
    local envargs=()
    while IFS= read -r kv; do
      [ -n "$kv" ] && envargs+=("$kv")
    done < <(node -e '
      const n=JSON.parse(require("fs").readFileSync(0,"utf8"));
      const e=n.engines[process.argv[1]]||{};
      for (const [k,v] of Object.entries(n.env||{})) process.stdout.write(k+"="+String(v)+"\n");
      for (const [k,v] of Object.entries(e.env||{})) process.stdout.write(k+"="+String(v)+"\n");
    ' "$cur" <"$CFG_NORM_FILE" 2>/dev/null || true)

    local runner_args=(--runner "$ENG_RUNNER")
    [ -n "$ENG_MODEL" ] && runner_args+=(--model "$ENG_MODEL")
    [ -n "$ENG_ENDPOINT" ] && runner_args+=(--endpoint "$ENG_ENDPOINT")
    [ -n "$ENG_EFFORT" ] && runner_args+=(--effort "$ENG_EFFORT")
    [ -n "$ENG_SANDBOX" ] && runner_args+=(--sandbox "$ENG_SANDBOX")
    [ -n "$ENG_BINARY" ] && runner_args+=("--$cur-bin" "$ENG_BINARY")
    [ -n "$ENG_PIN" ] && runner_args+=(--pin-reason "$ENG_PIN")

    local flags=()
    while IFS= read -r f; do
      [ -n "$f" ] && flags+=("--$f")
    done < <(node -e 'const n=JSON.parse(require("fs").readFileSync(0,"utf8"));(n.dispatch_flags||[]).forEach(x=>process.stdout.write(x+"\n"))' <"$CFG_NORM_FILE" 2>/dev/null || true)

    receipt="$CFG_PATHS_RUNS/$RUN_ID/$attempt/after-run.json"
    mkdir -p "$CFG_PATHS_RUNS/$RUN_ID/$attempt"
    RESULT_JSON_FILE="$CFG_PATHS_RUNS/$RUN_ID/$attempt/result.stdout"

    # Dispatch. The hook flags bind this attempt; the rail calls the hook once
    # per accepted attempt (early refusals never call it). The `|| rc=$?` form keeps
    # errexit from ever firing here (see the attempt_loop header note).
    rc=0
    env ${envargs[@]+"${envargs[@]}"} \
      bash "$CFG_PATHS_DISPATCH" \
        --fleet-task "$TASK" \
        --prompt-file "$PREPARED_BRIEF" \
        --branch "$branch" \
        --base "$BASE_SHA" \
        --worktree-parent "$CFG_PATHS_WT" \
        --repo-root "$CFG_PATHS_REPO" \
        --timeout "${TO_WALL}s" --idle-timeout "${TO_IDLE}s" --hard-timeout "${TO_HARD}s" \
        --run-id "$RUN_ID" \
        --after-run "$AFTER_RUN_CMD" \
        --after-run-timeout "${TO_CLOSEOUT}s" \
        --attempt-id "$attempt" \
        --lane-runs "$CFG_PATHS_RUNS" \
        --after-run-ticket-run "$CFG_PATHS_TICKET_RUN" \
        "${runner_args[@]}" ${flags[@]+"${flags[@]}"} >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" || rc=$?
    out="$(cat "$RESULT_JSON_FILE" 2>/dev/null || true)"

    # Classification source: the stdout result JSON, cross-checked with the receipt.
    # lane_busy is a REFUSAL, never an attempt: it is checked before any event
    # is written (a fabricated attempt event would violate the no-start rule).
    if [ "$(node -e '
      try {
        const lines = require("fs").readFileSync(0, "utf8").split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const t = lines[i].trim();
          if (!t.startsWith("{")) continue;
          try { const o = JSON.parse(t); if (typeof o.status === "string") { process.stdout.write(o.status); break; } } catch {}
        }
      } catch {}
    ' <"$RESULT_JSON_FILE" 2>/dev/null || true)" = "lane_busy" ]; then
      cap_release
      write_rejection "lane_busy" "$rc"
      printf '%s\n' "$(cat "$RESULT_JSON_FILE" 2>/dev/null || true)" >&2
      return 10
    fi
    st="$(node -e '
      try {
        const lines = require("fs").readFileSync(0, "utf8").split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const t = lines[i].trim();
          if (!t.startsWith("{")) continue;
          try { const o = JSON.parse(t); if (typeof o.status === "string") { process.stdout.write(o.status + "\t" + (o.commit ? String(o.commit) : "") + "\t" + (o.error_category ? String(o.error_category) : "")); break; } } catch {}
        }
      } catch {}
    ' <"$RESULT_JSON_FILE" 2>/dev/null || true)"
    IMPL_STATUS="${st%%$'\t'*}"
    st_commit="$(printf '%s' "$st" | cut -f2)"
    st_errcat="$(printf '%s' "$st" | cut -f3)"

    if [ -z "$IMPL_STATUS" ]; then
      cap_release
      # Early refusal or crash with no result: unknown, no hook was called.
      # (lane_busy was already handled above as a rejection, before events.)
      FINAL_STATUS="unknown_no_result"
      return 5
    fi

    # The start event belongs to the attempt sequence of ONE admitted run; the
    # first attempt writes it, later attempts only `attempt` records. A
    # lane_busy refusal returned above, so nothing is fabricated for it.
    if [ ${#ATTEMPT_IDS[@]} -eq 1 ]; then
      ev --event start run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$cur"
      lane_log "start $SHORT engine=$cur"
      lifecycle start --task "$TASK" --short "$SHORT" --engine "$cur" --run-id "$RUN_ID"
    fi

    # The hook receipt classifies the attempt. A crash without receipt is
    # unknown: resources kept, NO automatic re-run of hook or implementation.
    local class="" close_rc=""
    if [ -f "$receipt" ]; then
      class="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.attempt_class||""))}catch{}' "$receipt" 2>/dev/null || true)"
      close_rc="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.closeout_rc??""))}catch{}' "$receipt" 2>/dev/null || true)"
    fi
    ATTEMPT_CLASS="${class:-unknown}"
    CLOSEOUT_RC="${close_rc:-0}"
    DISPATCH_RC="$rc"
    cp -f "$RESULT_JSON_FILE" "$CFG_PATHS_RUNS/$RUN_ID/$attempt/impl.json" 2>/dev/null || true
    ev --event attempt run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$cur" impl_status="$IMPL_STATUS" dispatch_rc="$rc"
    lane_log "attempt $SHORT engine=$cur class=$ATTEMPT_CLASS status=$IMPL_STATUS rc=$rc"

    case "$ATTEMPT_CLASS" in
      candidate)
        FINAL_STATUS="$IMPL_STATUS"
        cap_release
        [ "$CLOSEOUT_RC" = 0 ] || return 3
        return 0
        ;;
      retryable_no_commit)
        # Item 1: no candidate commit -> ordered redispatch. The old branch and
        # receipt are kept; the fallback queue is the config's ordered list.
        if [ -z "$fb" ]; then
          FINAL_STATUS="fallback_exhausted"
          cap_release
          return 4
        fi
        # Seed the fallback queue once (ordered engine keys; never self, never duplicate).
        if [ ${#queue[@]} -eq 0 ] && [ -z "${FB_SEED:-}" ]; then
          FB_SEED=1
          while IFS= read -r f; do
            [ -n "$f" ] && [ "$f" != "$ENGINE" ] && queue+=("$f")
          done <<<"$fb"
        fi
        cap_release
        continue
        ;;
      *)
        FINAL_STATUS="terminal:$ATTEMPT_CLASS"
        cap_release
        return 4
        ;;
    esac
  done
  # Queue drained without a terminal verdict: unknown (fail closed).
  FINAL_STATUS="unknown_queue_drained"
  cap_release
  return 5
}

set +e
attempt_loop
LOOP_RC=$?
set -e

# Per-attempt `attempt` events were written inside the loop; the single run
# `end` is written here, once, after every fallback finished or stopped.
case "$LOOP_RC" in
  10) exit 0 ;; # lane_busy refusal already recorded as `rejected`
esac
ev --event end run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$ENGINE" \
  impl_status="$IMPL_STATUS" dispatch_rc="$DISPATCH_RC" terminal="$FINAL_STATUS" closeout_rc="$CLOSEOUT_RC" \
  || lane_log "event_end_failed $TASK"
lane_log "end $SHORT terminal=$FINAL_STATUS rc=$DISPATCH_RC"
write_run_receipt
lifecycle end --task "$TASK" --short "$SHORT" --engine "$ENGINE" --run-id "$RUN_ID" \
  --impl-status "$IMPL_STATUS" --terminal "$FINAL_STATUS" --closeout-rc "$CLOSEOUT_RC"

case "$LOOP_RC" in
  0) exit 0 ;;
  10) exit 0 ;; # lane_busy refusal: already recorded as `rejected`, exit 0 per plan
  3) printf 'lane-launch: closeout_failed (closeout_rc=%s)\n' "$CLOSEOUT_RC" >&2; exit 3 ;;
  4) printf 'lane-launch: %s\n' "$FINAL_STATUS" >&2; exit 4 ;;
  *) printf 'lane-launch: %s (unknown; the monitor must not assume completion)\n' "$FINAL_STATUS" >&2; exit 5 ;;
esac