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
# event, exit 75 (temporarily unavailable, retryable later), no hook call, no closeout, no start event.
# Judged by the result JSON status only — never by the dispatch rc alone.
# dispatch status refused (already_merged and other preflight refusals, no
# worker) is the same rejection shape: the attempt dir is not created before
# dispatch, so the rail does not treat the refuse as an accepted attempt.
#
# kimi engine (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC): the model comes from
# config `model_by_size` (never hardcoded); with no --size and no config size
# the size is read from `fleet task show <id> --json` and defaults to S when
# unreadable. One task holds one lane lock (paths.state/tasks/<task>.lock) for
# the whole admitted run — a second concurrent lane of the SAME task refuses
# with `task_lane_busy` (a busy dispatcher result stays the lane_busy path).
# A runner-kimi engine dispatches the LOCAL kimi CLI when its config entry carries a
# `binary` (string path): the launcher passes `--kimi-bin <binary>`. A host with no kimi
# broker has no socket, so the broker arm can only die_precondition on a missing broker
# path; the binary field is what reaches a kimi CLI that is installed on the host. With
# no `binary` the dispatch stays on the broker (unchanged default).
# End of every run (kimi or not) appends one JSON line to paths.engine_stats
# (engine-stats.jsonl): ts, task, short, engine, model, run_id, status,
# duration_secs, seat. When paths.engine_stats is unset the launcher is silent.
#
# Fail-closed refusals (MUST-FIX, handled as refusals — not feature expansion):
#   - a previous run of the SAME task AND branch ended closeout_failed or unknown
#     (or has a durable impl.json with no after-run.json — the signal window): a
#     NEW lane-launch refuses with exit 2 instead of minting a new run_id and
#     dispatching again; the existing impl.json/receipt is kept untouched. The
#     marker is attributed to a task+branch from the attempt's own result.stdout
#     (branch field) against this run's branch template; another task's or
#     branch's marker never blocks this lane, and an unattributable one fails
#     closed (refuses).
#
# Events: one locked JSONL writer, scripts/lib/lane-event.js (start/attempt/
# end/rejected). A crash without an end stays unknown; nothing fabricates one.
#
# Exit: 0 admitted run finished; 75 refused as lane_busy (nothing dispatched,
# retryable later — judged by the result JSON status, not the dispatch rc);
# 2 config/usage refusal, a manual-handling marker refusal, or a dispatch
# refused (already_merged and kin, nothing dispatched); 3 closeout_failed (plan:
# lane-launch 對 closeout_failed 回非零); 4 fallback stopped/terminal; 5 unknown.
set -eu

# Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR/GIT_WORK_TREE/... (git hook,
# `!` alias, `rebase --exec`) would redirect every `git -C "$CFG_PATHS_HETERO"` below to
# the caller's repo while the launcher judges its configured clone. Clear the
# repo-selecting GIT_* set before any argument or git call. Contract and rationale:
# lib/git-env-sanitize.sh.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
. "$SCRIPT_DIR/lib/git-env-sanitize.sh"
git_env_sanitize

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
# The EXIT trap is installed BEFORE the allocations (guarded ${VAR:-}, so it is
# safe even if mktemp fails and leaves a variable unset under set -u).
trap 'rm -f "${VALIDATE_OUT_FILE:-}" "${CFG_NORM_FILE:-}" "${ENG_JSON_FILE:-}"' EXIT
VALIDATE_OUT_FILE="$(mktemp -t lane-launch.XXXXXX)"
CFG_NORM_FILE="$(mktemp -t lane-launch.XXXXXX)"
ENG_JSON_FILE="$(mktemp -t lane-launch.XXXXXX)"
# Size resolution BEFORE validate: the caller --size wins; otherwise the config `size`;
# otherwise, for a runner-kimi engine, the fleet task's own size (a fleet may print
# warning lines before the JSON: cut from the first `{` to the last `}`), falling back
# to S when unreadable. A model_by_size engine with no resolvable size is a validate
# refusal; a non-kimi engine keeps the old hard refusal (no silent default).
EFF_SIZE="${SIZE:-}"
if [ -z "$EFF_SIZE" ] && [ -n "$CONFIG" ] && [ -f "$CONFIG" ]; then
  _eng_runner="$(node -e 'const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=n.engines[process.argv[2]]||{};process.stdout.write(String(e.runner||""))' "$CONFIG" "$ENGINE" 2>/dev/null || true)"
  # Config top-level size wins over the fleet read (else CFG_SIZE_CFG below never applies).
  if [ "$_eng_runner" = "kimi" ]; then
    EFF_SIZE="$(node -e 'const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(n.size||""))' "$CONFIG" 2>/dev/null || true)"
  fi
  if [ "$_eng_runner" = "kimi" ] && [ -z "$EFF_SIZE" ]; then
    raw="$(command -v fleet >/dev/null 2>&1 && timeout 30 fleet task show "$TASK" --json 2>/dev/null || true)"
    EFF_SIZE="$(printf '%s' "$raw" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{const i=s.indexOf("{"),j=s.lastIndexOf("}");if(i<0||j<=i)return;try{const o=JSON.parse(s.slice(i,j+1));const z=String((o&&o.size)||"").toUpperCase();process.stdout.write(["XS","S","M","L","XL"].includes(z)?z:"")}catch{}})' 2>/dev/null || true)"
    unset raw
    if [ -z "$EFF_SIZE" ]; then
      EFF_SIZE="S"
      printf 'lane-launch: fleet task size unreadable for %s; defaulting to S\n' "$TASK" >&2
    fi
  fi
fi
node "$LIB/lane-config.js" validate --file "$CONFIG" --engine "$ENGINE" \
    ${EFF_SIZE:+--size "$EFF_SIZE"} ${PROFILE:+--profile "$PROFILE"} > "$VALIDATE_OUT_FILE" 2>&1 || {
  cat "$VALIDATE_OUT_FILE" >&2
  die "config validation failed" 2
}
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
# Unified engine-stats file (paths.engine_stats, e.g. paths.state/engine-stats.jsonl):
# one JSON line appended per finished run, EVERY engine. Unset -> the launcher stays silent.
CFG_ENGINE_STATS="$(cfg paths engine_stats)"

# --- durable completion queue (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E; PM 01MA9QNG17 裁 B) --------
# ticket-run.sh owns the completion rows today (COMPLETION_ENABLED needs a claim token + version
# in its env, which the lane launcher never carries), so a lane attempt that ends committed left
# NO (task, sha) row: the refill re-drive / completion-repair reserve path never fired. This is
# the ONE lane-side writer path (the two paths never coexist: the delegated ticket-run closeout
# keeps its own writer for the routes that carry a claim). Identity resolution mirrors
# refill-completion-redrive.js exactly — the task's CURRENT claim under
# active/<task>/*/claim.json gives version + fencing token; the store location is the queue's
# own default resolution (REFILL_CLAIM_STORE env), so every reader finds the same rows. An
# unreadable/absent claim leaves COMPLETION_ROW_ENABLED=0: nothing is written, never fabricated.
COMPLETION_QUEUE_JS="${AUTOPILOT_COMPLETION_QUEUE_JS:-$SCRIPT_DIR/lib/completion-queue.js}"
COMPLETION_ROW_ENABLED=0
COMPLETION_CLAIM_VERSION=""
COMPLETION_CLAIM_TOKEN=""
if [ -r "$COMPLETION_QUEUE_JS" ]; then
  COMPLETION_CLAIM_VERSION="$(node -e '
    const fs = require("fs"), path = require("path");
    const [store, task] = process.argv.slice(1);
    let dir; try { dir = path.join(store, "active", task); } catch { process.exit(0); }
    let names; try { names = fs.readdirSync(dir); } catch { process.exit(0); }
    for (const v of names.sort()) {
      try {
        const c = JSON.parse(fs.readFileSync(path.join(dir, v, "claim.json"), "utf8"));
        if (c && c.fencing) { process.stdout.write(v); break; }
      } catch { /* not a claim dir */ }
    }
  ' "${REFILL_CLAIM_STORE:-${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-claims}" "$TASK" 2>/dev/null || true)"
  if [ -n "$COMPLETION_CLAIM_VERSION" ]; then
    COMPLETION_CLAIM_TOKEN="$(node -e '
      const fs = require("fs"), path = require("path");
      const [store, task, version] = process.argv.slice(1);
      try {
        const c = JSON.parse(fs.readFileSync(path.join(store, "active", task, version, "claim.json"), "utf8"));
        if (c && typeof c.fencing === "string" && c.fencing) process.stdout.write(c.fencing);
      } catch {}
    ' "${REFILL_CLAIM_STORE:-${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-claims}" "$TASK" "$COMPLETION_CLAIM_VERSION" 2>/dev/null || true)"
  fi
  [ -n "$COMPLETION_CLAIM_TOKEN" ] && COMPLETION_ROW_ENABLED=1
fi
# One row per committed attempt: the SAME completion-queue.js enqueue verb and parameter format
# ticket-run.sh's completion_open_row uses (--task --version --token --sha --attempt --branch
# --repo). Enqueue is idempotent on (task, sha) and fenced by the claim's current token; a
# refusal is logged (lane log), never fatal — the run's own verdict stands either way.
completion_write_row() { # $1=sha $2=branch $3=attempt-id
  [ "$COMPLETION_ROW_ENABLED" = 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  node "$COMPLETION_QUEUE_JS" enqueue \
    --task "$TASK" --version "$COMPLETION_CLAIM_VERSION" --token "$COMPLETION_CLAIM_TOKEN" --sha "$1" \
    ${3:+--attempt "$3"} \
    --branch "${2:-}" --repo "$CFG_PATHS_REPO" >/dev/null 2>&1 || \
    lane_log "completion_enqueue_failed $TASK ${1:0:12}"
}

# expand() and CHILD_ID are defined BEFORE the first load_engine_fields call below: the loader
# ends with CHILD_ID="$(expand ...)", and a function definition is not a call-time binding —
# under set -u an unbound variable in a substitution kills the script at startup (bash -n cannot
# see this). {run_id} is empty until the run is admitted (the marker guard runs before RUN_ID is
# minted); the child template never uses {run_id} in practice, and the value is recomputed after
# every load_engine_fields anyway.
expand() { # $1=template -> {short} {task} {run_id} {engine} {prefix} substituted
  local t="$1"
  t="${t//\{short\}/$SHORT}"
  t="${t//\{task\}/$TASK}"
  t="${t//\{run_id\}/${RUN_ID:-}}"
  t="${t//\{engine\}/$ENGINE}"
  t="${t//\{prefix\}/$ENG_PREFIX}"
  printf '%s' "$t"
}

# Effective settings of the requested engine (global+engine resolution). The FIRST engine's
# fields seed the receipt (engine_config) and the model_by_size check below; every attempt (the
# first AND each fallback) re-reads them from engines/$cur right before dispatching — a
# retryable_no_commit fallback must redispatch the CURRENT engine's runner/model/endpoint/
# effort/sandbox/binary/prefix and take engines/$cur's capacity dir, never the first engine's
# stale set (MUST-FIX fallback-engine-stale).
node -e '
  const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  require("fs").writeFileSync(process.argv[2], JSON.stringify(n.engines[process.argv[3]]));
' "$CFG_NORM_FILE" "$ENG_JSON_FILE" "$ENGINE"
eng() { node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));const k=process.argv.slice(1);let v=e;for(const p of k){v=v==null?null:v[p]}process.stdout.write(v==null?"":String(v))' "$@" <"$ENG_JSON_FILE"; }
# load_engine_fields <engine-key>: point ENG_JSON_FILE at engines/<key> and reload every
# per-engine field the dispatch consumes. Called before EACH attempt.
load_engine_fields() { # $1=engine key
  local key="$1"
  node -e '
    const n=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const e=n.engines[process.argv[2]];
    if (!e) { process.stderr.write("lane-launch: engine not in config: "+process.argv[2]+"\n"); process.exit(2); }
    require("fs").writeFileSync(process.argv[3], JSON.stringify(e));
  ' "$CFG_NORM_FILE" "$key" "$ENG_JSON_FILE" || die "engine not in config: $key" 2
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
  if [ "$(eng model_by_size)" != "" ] && [ "$(eng model_by_size)" != "null" ]; then
    ENG_MODEL="$(node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write((e.model_by_size||{})[process.argv[1]]||"")' "$EFF_SIZE" <"$ENG_JSON_FILE")"
    [ -n "$ENG_MODEL" ] || die "size '$EFF_SIZE' has no model for engine $key" 2
  fi
  # Per-engine timeouts (global -> engine override -> profile overlay), resolved for THIS engine.
  RESOLVED_TO="$(node -e '
    const { resolveEngineTimeouts } = require(process.argv[2] + "/lane-config.js");
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(JSON.stringify(resolveEngineTimeouts(r, process.argv[3], process.argv[4])));
  ' "$VALIDATE_OUT_FILE" "$LIB" "$PROFILE" "$key")"
  TO_WALL="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.wall))' "$RESOLVED_TO")"
  TO_IDLE="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.idle))' "$RESOLVED_TO")"
  TO_HARD="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.hard))' "$RESOLVED_TO")"
  TO_CLOSEOUT="$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.closeout))' "$RESOLVED_TO")"
  # The child id follows the CURRENT engine's prefix (expand reads {prefix}).
  CHILD_ID="$(expand "$CFG_CHILD_TPL")"
}
# model_by_size: the caller size picks the model; missing/unknown size refused (validate already checked).
# EFF_SIZE was resolved BEFORE validate (caller --size, config size, or the kimi fleet-task
# read above); the config size is layered in here so the config default also reaches the model pick.
if [ -z "$EFF_SIZE" ]; then EFF_SIZE="$CFG_SIZE_CFG"; fi
# --- kimi repo gate (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC; PM 01MA5Y4RDC) -------------------------
# A runner-kimi engine is a CN cloud: only the allowlisted pure-code repos (the CN gate's
# CN_REPO_ALLOWLIST: fleet and autopilot, judged by the clone's origin slug) may be dispatched.
# Refusal is rc 2 with one reason line, BEFORE any lock, brief copy, event or dispatch (no outbound).
# Fail closed: an unreadable or non-slug origin is refused too.
kimi_repo_gate() { # $1=engine key; uses ENG_RUNNER from load_engine_fields
  [ "$ENG_RUNNER" = "kimi" ] || return 0
  local slug
  slug="$(git -C "$CFG_PATHS_HETERO" config --get remote.origin.url 2>/dev/null | node -e '
    const { CN_REPO_ALLOWLIST, normalizeOriginSlug } = require(process.argv[1] + "/cn-model-dispatch-gate.js");
    let s = ""; process.stdin.on("data", d => { s += d; });
    process.stdin.on("end", () => { const slug = normalizeOriginSlug(s.trim()); process.stdout.write(CN_REPO_ALLOWLIST.includes(slug) ? "OK:" + slug : "NO:" + (slug || "unrecognized-origin")); });
  ' "$LIB" 2>/dev/null || true)"
  case "$slug" in
    OK:*) return 0 ;;
    *) printf 'lane-launch: refusing kimi engine %s: repo %s is not on the CN repo allowlist (fleet/autopilot only); nothing was sent\n' \
         "$1" "${slug#NO:}" >&2
       return 2 ;;
  esac
}
load_engine_fields "$ENGINE"
kimi_repo_gate "$ENGINE" || exit 2

# The child id (child_template expanded) is a property of the REQUESTED engine; load_engine_fields
# recomputes it (above) so the lifecycle adapter always carries the current engine's id.
CHILD_ID="$(expand "$CFG_CHILD_TPL")"

# --- manual restart guard (MUST-FIX manual-restart-open, fail-closed) -----------------------------------------
# A previous run of this task+branch that ended closeout_failed or unknown is a MANUAL-handling
# state: a new lane-launch refuses a new attempt while that marker exists, instead of minting a
# new run_id and dispatching again. The marker scan also covers the signal window: a durable
# impl.json with no after-run.json (an INT/TERM between the two writes) is unknown — the
# EXISTING impl.json/receipt is kept untouched and the new run refuses.
# marker_branch <attempt-dir> -> the branch that attempt ran, or empty. The attempt's own
# result.stdout (the rail's emitted JSON — every result carries "branch") is the ONLY source:
# an UNATTRIBUTABLE marker (no result.stdout, e.g. a pre-result signal death) stays unfiltered
# and refuses fail-closed.
marker_branch() { # $1=attempt-dir
  local res="$1/result.stdout"
  [ -f "$res" ] || return 0
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (!t.startsWith("{")) continue;
      try {
        const o = JSON.parse(t);
        if (typeof o.branch === "string" && o.branch) { process.stdout.write(o.branch); break; }
      } catch {}
    }
  ' "$res" 2>/dev/null || true
}

# match_task_branch <attempt-dir> <task> <branch-template> -> 0 when the attempt's recorded
# branch matches this task+branch (template placeholders substituted with THIS run's values;
# a fallback branch carries a -<attempt> suffix, which the "$tpl"-* arm tolerates), 1 when it
# provably belongs to another task+branch, 2 when unattributable (fail closed: the caller
# treats 2 as a match and refuses).
match_task_branch() { # $1=attempt-dir $2=task $3=branch-template
  local att="$1" task="$2" tpl="$3" btpl rbtpl short rt
  btpl="$(marker_branch "$att")"
  # No result.stdout branch: attribute by the run's recorded task (run.json /
  # events). A marker whose task differs from --task does not block this lane;
  # the same task, or a marker with no readable task, stays fail-closed.
  if [ -z "$btpl" ]; then
    rt="$(marker_task "$(dirname "$att")")"
    [ -n "$rt" ] && [ "$rt" != "$task" ] && return 1
    return 2
  fi
  # MUST-FIX manual-restart-open: BOTH sides expand to a concrete branch name before the
  # comparison. tpl arrives as the raw config template ("lane/{short}-{task}"); comparing the
  # recorded branch against the UNEXPANDED template can never match ("lane/smoke-<task>" !=
  # "lane/{short}-{task}"), so the closeout_failed/unknown marker was always skipped and the
  # next lane-launch minted a new run_id into the manual-handling state. The recorded branch
  # is already concrete; expanding it again is a no-op unless it still carries a placeholder.
  rbtpl="$(expand "$tpl")"
  btpl="${btpl//\{short\}/$SHORT}"; btpl="${btpl//\{task\}/$TASK}"; btpl="${btpl//\{run_id\}/}"
  [ -n "$rbtpl" ] || rbtpl="$tpl"
  short="${rbtpl%%\{*}"          # the EXPANDED branch's literal prefix: "lane/" for lane/{short}-{task}
  case "$btpl" in "$short"*) : ;; *) return 1 ;; esac
  case "$btpl" in
    "$rbtpl"|"$rbtpl"-*) return 0 ;;
  esac
  return 1
}

# marker_task <run-dir> -> the task that run belongs to, or empty when unattributable.
# Source order: the run's run.json `task` field (written by write_run_receipt on every
# terminal path), else the `task` on the run's events.jsonl start/attempt/end lines. A
# run dir with neither is unattributable (empty) — the caller fails closed on it.
#
# BOTH sources must carry a WELL-FORMED ticket id (MUST-FIX invalid-task-attribution):
# the fleet ticket is a 26-char Crockford ULID, and a run.json whose `task` holds
# anything else ("null", a branch name, a truncated id, an empty string that survived
# the typeof check) is not proof of ownership. Accepting any nonempty string let a
# malformed value SHADOW a valid same-task event further down the source order, so a
# real manual-handling marker of this task was read as belonging to no one and its
# refusal was skipped. A malformed value now falls through to the next source, and a
# run where neither source establishes a valid id stays unattributable (the caller
# fails closed on it).
marker_task() { # $1=run-dir
  local rj="$1/run.json" ev="$1/events.jsonl" t=""
  if [ -f "$rj" ]; then
    t="$(node -e '
      try {
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const t = typeof j.task === "string" ? j.task : "";
        if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(t)) process.stdout.write(t);
      } catch {}
    ' "$rj" 2>/dev/null || true)"
    [ -n "$t" ] && { printf '%s' "$t"; return 0; }
  fi
  if [ -f "$ev" ]; then
    t="$(node -e '
      const fs = require("fs");
      for (const l of fs.readFileSync(process.argv[1], "utf8").split("\n")) {
        const t = l.trim();
        if (!t.startsWith("{")) continue;
        try {
          const o = JSON.parse(t);
          const v = typeof o.task === "string" ? o.task : "";
          if (/^[0-9A-HJKMNP-TV-Z]{26}$/.test(v)) { process.stdout.write(v); break; }
        } catch {}
      }
    ' "$ev" 2>/dev/null || true)"
    [ -n "$t" ] && { printf '%s' "$t"; return 0; }
  fi
  return 0
}

# match_task <run-dir> <task> -> 0 when the run provably belongs to THIS task, 1 when it
# provably belongs to ANOTHER task, 2 when unattributable (fail closed: the caller treats 2
# as a match). Branch-template matching alone is NOT task attribution: the lane/{short}
# template of two different tasks collides on a shared short (lane.log 2026-12-20 — a
# closeout_failed run of task A refused a new dispatch of task B and printed B's id as the
# old run's). The run's own recorded task is the attribution source.
match_task() { # $1=run-dir $2=task
  local rt
  rt="$(marker_task "$1")"
  [ -n "$rt" ] || return 2   # unattributable: fail closed
  [ "$rt" = "$2" ] && return 0
  return 1
}

find_closeout_marker() { # <task> <branch-template> -> first runs/<run_id> dir with a manual-handling marker for THIS task+branch, else empty
  local runs="$CFG_PATHS_RUNS" task="$1" tpl="$2" run_dir receipt st mrc btpl
  [ -d "$runs" ] || return 0
  for run_dir in "$runs"/lane-*/; do
    [ -d "$run_dir" ] || continue
    for receipt in "$run_dir"*/after-run.json; do
      [ -f "$receipt" ] || continue
      st="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.status||""))}catch{}' "$receipt" 2>/dev/null || true)"
      if [ "$st" = "closeout_failed" ] || [ "$st" = "unknown" ]; then
        # A dispatcher precondition refusal (no dispatcher call, no model call) left the "unknown"
        # sentinel receipt but changed nothing: it is not a manual-handling marker.
        node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.status==="precondition_failed"&&r.dispatcher_called===false&&!r.model_calls?0:1)}catch{process.exit(1)}' "${receipt%after-run.json}impl.json" 2>/dev/null && continue
        # THIS task first: a run that provably belongs to another task is another lane's
        # business, never this task's refusal source (branch-template matching alone is not
        # task attribution — see match_task). Unattributable (rc 2) fails closed.
        match_task "${run_dir%/}" "$task"; mrc=$?
        [ "$mrc" = 1 ] && continue    # provably another task
        # This task's marker: the branch must also match (a same-task marker of a different
        # branch is a different lane's business).
        match_task_branch "${receipt%/after-run.json}" "$task" "$tpl"; mrc=$?
        [ "$mrc" = 1 ] && continue    # provably another branch
        printf '%s' "${run_dir%/}"
        return 0
      fi
    done
    # Signal window: a durable impl.json with NO after-run.json is an unknown verdict.
    for impl in "$run_dir"*/impl.json; do
      [ -f "$impl" ] || continue
      if [ ! -f "${impl%impl.json}after-run.json" ]; then
        match_task "${run_dir%/}" "$task"; mrc=$?
        [ "$mrc" = 1 ] && continue    # provably another task
        match_task_branch "${impl%impl.json}" "$task" "$tpl"; mrc=$?
        [ "$mrc" = 1 ] && continue    # provably another branch
        printf '%s' "${run_dir%/}"
        return 0
      fi
    done
  done
  return 0
}

# --- task lane lock: one task holds ONE live lane (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC) -----
# paths.state/tasks/<task>.lock held for the WHOLE admitted run (taken before the run_id is
# minted, released at exit): a second concurrent lane of the SAME task refuses with
# task_lane_busy instead of dispatching. This is the launcher-side guard; the dispatcher's
# own lane_busy result stays the per-branch refusal path (a different task's lane never
# blocks this one — the lock key IS the task id).
TASK_LOCK_DIR="$CFG_PATHS_STATE/tasks"
mkdir -p "$TASK_LOCK_DIR" 2>/dev/null || die "cannot create $TASK_LOCK_DIR" 2
TASK_LOCK_FILE="$TASK_LOCK_DIR/$TASK.lock"
exec {TASK_LOCK_FD}>"$TASK_LOCK_FILE" || die "cannot open task lock $TASK_LOCK_FILE" 2
if ! flock -n "$TASK_LOCK_FD"; then
  printf 'lane-launch: refusing: task %s already has a live lane (lock %s held)\n' "$TASK" "$TASK_LOCK_FILE" >&2
  exit 2
fi
printf '%s %s\n' "$$" "$SHORT" >&"$TASK_LOCK_FD" 2>/dev/null || true

# --- run identity ------------------------------------------------------------------------------------
RUN_STARTED_EPOCH="$(date +%s)"
# run_id: ONE for the whole admitted run; every attempt uses its own attempt_id.
# MUST-FIX manual-restart-open (fail-closed): refuse BEFORE minting a new run_id while a previous
# run of THIS task+branch ended closeout_failed or unknown — a new lane-launch must not dispatch
# again into a manual-handling state. The existing impl.json/receipt of that run is kept untouched.
MARKER_RUN="$(find_closeout_marker "$TASK" "$CFG_BRANCH_TPL")"
if [ -n "$MARKER_RUN" ]; then
  # The refused run's REAL task, not this invocation's: a marker run belongs to the task
  # that recorded it (lane.log 2026-12-20 printed the NEW task's id for an OLD run of a
  # different task). Unattributable -> the run id is the only honest handle.
  MARKER_TASK="$(marker_task "$MARKER_RUN")"
  printf 'lane-launch: refusing a new attempt: run %s of task %s ended closeout_failed/unknown (manual handling required; MUST-FIX manual-restart-open)\n' \
    "${MARKER_RUN##*/}" "${MARKER_TASK:-<unattributable>}" >&2
  exit 2
fi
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
# max_parallel slots as N per-slot flock files under paths.state/engines/<key>/, where <key> is
# the engine of the CURRENT attempt (MUST-FIX fallback-engine-stale: a fallback engine takes
# ITS OWN engines/$cur dir, never the first engine's). One slot is held for ONE attempt and
# released before the next engine's lock is taken.
CAP_DIR=""
cap_dir_for() { # $1=engine key -> CAP_DIR
  CAP_DIR="$CFG_PATHS_STATE/engines/$1"
  mkdir -p "$CAP_DIR" 2>/dev/null || die "cannot create capacity dir $CAP_DIR" 2
}
cap_dir_for "$ENGINE"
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
# A base that is not an existing ref is fetched from origin first: the clone only carries
# what it fetched, so a base like `lane/feat-x` or a fresh `origin/<branch>` fails with
# "base ref not found" without the fetch (mirrors lane-pipe/launch.sh). The fetch writes
# to THIS lane's OWN remote-tracking ref (refs/remotes/origin/<ref>) and the pin is taken
# from THAT ref — never from FETCH_HEAD: FETCH_HEAD is shared by every fetch into the
# clone, so a second lane's fetch replaces it before this lane's rev-parse and the wrong
# commit gets pinned (MUST-FIX fetch-head-race). The pin comes ONLY when the fetch itself
# succeeded (a failed fetch leaves the ref stale and the refusal stands).
BASE_SHA="$(git -C "$CFG_PATHS_HETERO" rev-parse --verify "${BASE_REF}^{commit}" 2>/dev/null || true)"
if [ -z "$BASE_SHA" ]; then
  _fetch_src="$BASE_REF"
  case "$_fetch_src" in origin/*) _fetch_src="${_fetch_src#origin/}" ;; esac
  _fetch_dst="refs/remotes/origin/$_fetch_src"
  if git -C "$CFG_PATHS_HETERO" fetch -q origin "+refs/heads/${_fetch_src}:${_fetch_dst}" 2>/dev/null; then
    BASE_SHA="$(git -C "$CFG_PATHS_HETERO" rev-parse --verify "${_fetch_dst}^{commit}" 2>/dev/null || true)"
  fi
fi
[ -n "$BASE_SHA" ] || { write_rejection "base_unresolvable" 2; printf 'lane-launch: base %s does not resolve in the hetero clone\n' "$BASE_REF" >&2; exit 2; }

# --- after_run adapter ---------------------------------------------------------------------------------------
# Default: the fleet thin adapter (scripts/lane-pipe/after-run.sh), which
# delegates candidates to ticket-run --from-branch. Config `after_run` replaces it.
# Empty ticket -> the adapter must record terminal no_ticket, never call ticket-run.
AFTER_RUN_CMD="${CFG_AFTER_RUN:-$SCRIPT_DIR/lane-pipe/after-run.sh}"
[ -x "$AFTER_RUN_CMD" ] || die "after_run adapter is not executable: $AFTER_RUN_CMD" 2

# --- lifecycle adapter (structured start/end notification; the fleet runs its child command) -------------------
# MUST-FIX lifecycle-handoff: the adapter is handed the identity fields the fleet child lifecycle
# needs (seat, session, child id from child_template) — without them the required seat never
# reaches the fleet adapter. A non-zero exit records a lifecycle RECEIPT under runs/<run_id>/
# (durable, one line per failure) in addition to the lane log; the adapter's exit never changes
# the run's own exit code.
# The child id and engine are persisted when the lease is OPENED (runs/<run_id>/child.json, first
# writer wins) and every later lifecycle call — the run end, a rerun, a fallback attempt — reads them
# back instead of re-deriving from the current engine (fleet 01MA5P31X7ZBGZS5WVABSE8FGR: a kimi gk-*
# lease used to be closed as the qwen a3b-* id and never closed).
child_file() { printf '%s/%s/child.json' "$CFG_PATHS_RUNS" "$RUN_ID"; }
child_persist() { # $1=engine — write once, atomically
  local f; f="$(child_file)"
  [ -f "$f" ] && return 0
  mkdir -p "$(dirname "$f")" 2>/dev/null || return 0
  node -e 'const fs=require("fs");const t=process.argv[1]+".tmp."+process.pid;fs.writeFileSync(t,JSON.stringify({child:process.argv[2],engine:process.argv[3],run_id:process.argv[4],at:new Date().toISOString()})+"\n");fs.renameSync(t,process.argv[1])' \
    "$f" "$CHILD_ID" "$1" "$RUN_ID" 2>/dev/null || true
}
child_read() { # $1=child|engine -> persisted value or empty
  node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=j[process.argv[2]];if(typeof v==="string")process.stdout.write(v)}catch{}' "$(child_file)" "$1" 2>/dev/null || true
}
lifecycle() { # $1=event
  [ -n "$CFG_LIFECYCLE" ] && [ "$CFG_LIFECYCLE" != "null" ] || return 0
  local rc=0 child engine_arg=() a prev=""
  child="$(child_read child)"; [ -n "$child" ] || child="$CHILD_ID"
  # Rewrite --engine to the persisted engine of the lease being closed.
  local pe; pe="$(child_read engine)"
  if [ -n "$pe" ]; then
    for a in "$@"; do
      if [ "$prev" = "--engine" ]; then engine_arg+=("$pe"); else engine_arg+=("$a"); fi
      prev="$a"
    done
  else
    engine_arg=("$@")
  fi
  "$CFG_LIFECYCLE" "${engine_arg[@]}" \
    --seat "$CFG_SEAT" \
    --session "$CFG_SESSION" \
    --child "$child" >/dev/null 2>&1 || rc=$?
  if [ "$rc" != 0 ]; then
    lane_log "lifecycle_failed $1 $TASK rc=$rc"
    lifecycle_receipt "$1" "$rc"
  fi
  return 0
}
lifecycle_receipt() { # $1=event $2=rc — one JSON line per failed lifecycle call, append-only.
  local dir="$CFG_PATHS_RUNS/$RUN_ID" tmp
  mkdir -p "$dir" 2>/dev/null || return 0
  tmp="$dir/.lifecycle-receipt.jsonl.tmp.$$"
  printf '{"event":"%s","task":"%s","short":"%s","engine":"%s","run_id":"%s","adapter_rc":%s,"at":"%s"}\n' \
    "$1" "$TASK" "$SHORT" "${ENGINE}" "$RUN_ID" "$2" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" 2>/dev/null || return 0
  cat "$tmp" >> "$dir/lifecycle-receipt.jsonl" 2>/dev/null || true
  rm -f "$tmp" 2>/dev/null || true
}

# --- fleet child start/end (Fleet-Task 01MA5N8HHNY3RAA59AJC8Q92BC) -------------------------------------
# One `fleet child start` at admission and one `fleet child end` at run end — the
# dispatch seat's OWN identity, never a hardcoded seat or session: seat from
# FLEET_SEAT (else the config seat), session from FLEET_SESSION/AUTOPILOT_SESSION
# (else the config session), child id from the expanded child_template. Without a
# resolvable identity OR the fleet CLI, the child events are SKIPPED with one
# warning line and the dispatch proceeds unchanged (they never fail a run).
# MUST-FIX child-start-after-dispatch: the `start` event fires BEFORE the
# synchronous dispatch call (inside attempt_loop, right before
# `bash "$CFG_PATHS_DISPATCH"`), so the fleet sees the seat as in-progress while
# the run is actually running; the post-dispatch `lifecycle start` block keeps
# the structured lifecycle notification. CHILD_START_FIRED keeps the pair
# one-to-one: a lane_busy early exit calls fleet_child_event end as well, and
# the run-end block only ends when start fired.
# MUST-FIX child-end-status / child-start-engine-enum (lane.log 2026-12-20
# child_event_failed rc=64/rc=2): the fleet child contract is
#   start --engine <claude|codex|grok|glm|kimi|agy|opencode|qwen|fleet> (required, enum-checked, rc 2 outside it)
#   end   --status ok|error|killed|timeout (required; rc 64 without it)
# The config ENGINE is the lane config key ("glm"/"q27"/...), NOT that enum: the
# fleet --engine value is the ENGINE config KEY when the key itself is in the fleet
# enum (production "glm" passes), else the engine's RUNNER when the runner is in the
# enum, else the child event is SKIPPED with one warning — a doomed fleet call (start
# without --engine is usage rc=64; an out-of-enum value is rc=2) never fires. The end
# STATUS is derived from the terminal class at every call site: committed -> ok,
# timeout family -> timeout, everything else -> error.
CHILD_START_FIRED=0
CHILD_START_CID=""
# The last start attempt SKIPPED its fleet call (missing identity / no fleet CLI /
# engine unresolvable)? fleet_child_end stays silent then: the pair is one-to-one
# only when start actually fired — an orphan end would report a child the fleet
# never saw as in-progress (MUST-FIX child-end-orphan).
CHILD_START_SKIPPED=0
# The fleet child --engine enum (courier child_event.rs RUNNERS). Mirrored here so the
# launcher never needs the fleet CLI to decide whether an event can carry --engine.
FLEET_CHILD_ENGINES='claude codex grok glm kimi agy opencode qwen fleet'
# Explicit local-alias map: a local engine key that is NOT in the fleet enum resolves
# through here to its Fleet engine BEFORE the runner fallback. "local" as a runner
# carries no enum value (q27/runner local used to skip the whole pair), but the local
# route IS a Fleet engine: lane-pipe/common.sh LOCAL_FAMILY defaults to qwen. The map
# is explicit (never a pattern guess) so an unknown local key still skips with the
# engine_not_in_fleet_enum warning instead of inventing an identity.
fleet_child_engine_alias() { # $1=config engine key -> the mapped fleet engine, or empty
  case "${1:-}" in
    q27) printf 'qwen' ;;
    *)   printf '' ;;
  esac
}
fleet_child_engine_ok() { # $1=candidate engine value -> rc 0 when it is in the fleet enum
  case " $FLEET_CHILD_ENGINES " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}
fleet_child_event() { # $1=start|end [extra fleet args...]
  local ev="$1"; shift
  local seat session cid engine_arg=() eng_candidate=""
  # The pair is one-to-one only when start actually FIRED a fleet call: every
  # skip path here records the reason so fleet_child_start can keep the pair
  # closed (MUST-FIX child-end-orphan).
  CHILD_START_SKIPPED=0
  seat="${FLEET_SEAT:-${CFG_SEAT:-}}"
  session="${FLEET_SESSION:-${AUTOPILOT_SESSION:-${CFG_SESSION:-}}}"
  # end reuses the id start registered: a fallback engine with another prefix must not
  # change the child id mid-pair.
  if [ "$ev" = end ] && [ -n "$CHILD_START_CID" ]; then cid="$CHILD_START_CID"; else cid="$(expand "$CFG_CHILD_TPL")"; fi
  [ "$ev" = start ] && CHILD_START_CID="$cid"
  [ -n "$seat" ] && [ -n "$session" ] && [ -n "$cid" ] || {
    CHILD_START_SKIPPED=1
    lane_log "child_event_skipped $ev $TASK missing_identity"
    return 0
  }
  command -v fleet >/dev/null 2>&1 || {
    CHILD_START_SKIPPED=1
    lane_log "child_event_skipped $ev $TASK no_fleet_cli"
    return 0
  }
  # --engine carries a fleet-enum value, never an arbitrary config string: the ENGINE
  # config KEY first (production "glm" is in the enum; "q27" is not), else the explicit
  # local-alias map (fleet_child_engine_alias: the local qwen route resolves to qwen —
  # lane-pipe/common.sh LOCAL_FAMILY), else the engine's RUNNER. start REQUIRES
  # --engine (usage rc=64 without it; rc=2 outside the enum), so when NOTHING resolves
  # the whole pair is SKIPPED with one warning — a doomed call never fires. end may omit
  # --engine (the receiver keeps the start's), so an end whose engine does not resolve
  # still runs without the flag.
  eng_candidate="$ENGINE"
  if ! fleet_child_engine_ok "$eng_candidate"; then
    eng_candidate="$(fleet_child_engine_alias "$ENGINE")"
  fi
  if ! fleet_child_engine_ok "$eng_candidate"; then
    eng_candidate="${ENG_RUNNER:-}"
  fi
  if fleet_child_engine_ok "$eng_candidate"; then
    [ "$ev" = start ] && engine_arg=(--engine "$eng_candidate")
  elif [ "$ev" = start ]; then
    CHILD_START_SKIPPED=1
    lane_log "child_event_skipped $ev $TASK engine_not_in_fleet_enum ${ENGINE:-?}"
    return 0
  fi
  local rc=0
  fleet child "$ev" --seat "${seat##*/}" --session "$session" --child "$cid" \
    --source external --task "$TASK" "${engine_arg[@]}" "$@" >/dev/null 2>&1 || rc=$?
  [ "$rc" = 0 ] || lane_log "child_event_failed $ev $TASK rc=$rc"
  return 0
}
# The start/end pair, one-to-one: start marks the pair as fired ONLY when the
# fleet call actually went out (a skipped start — missing identity, no fleet CLI,
# engine outside the enum — fires no fleet call, so end must stay silent too);
# end is emitted only for a run that started (a refusal before dispatch never
# ends a child the fleet never saw as in-progress).
fleet_child_start() {
  # MUST-FIX child-start-repeats: a retryable fallback re-enters the attempt
  # body; the pair stays one start / one end, so a second start is a no-op.
  [ "$CHILD_START_FIRED" = 1 ] && return 0
  CHILD_START_SKIPPED=0
  fleet_child_event start || true
  if [ "$CHILD_START_SKIPPED" = 1 ]; then
    # The start never reached the fleet: do NOT mark the pair as fired, or the
    # terminal path would emit an orphan end for a child the fleet never saw.
    CHILD_START_FIRED=0
  else
    CHILD_START_FIRED=1
  fi
}
# The fleet child contract REQUIRES --status on end (rc=64 without it — the
# 2026-12-20 lane.log child_event_failed rc=64). The wrapper derives it from the
# run's current IMPL_STATUS/FINAL_STATUS via fleet_child_status, so EVERY end
# call carries a valid status and no call site can forget it. Call sites pass
# only extra END_FLAGS (none of the lane's sites need any).
fleet_child_end() {
  [ "$CHILD_START_FIRED" = 1 ] || return 0
  fleet_child_event end --status "$(fleet_child_status "$IMPL_STATUS" "$FINAL_STATUS")" "$@" || true
  CHILD_START_FIRED=0
  CHILD_START_CID=""
}
# The end --status of the fleet child contract (ok|error|killed|timeout) from the
# run's terminal class. The FINAL terminal outcome decides FIRST (MUST-FIX
# premature-child-success: IMPL_STATUS=committed with a failed or timed-out
# closeout is NOT ok — the old committed|verify_timeout arm fired before the
# final status was read and reported ok over a closeout_failed run): the
# timeout family -> timeout; a closeout that did not land (closeout_failed) or
# any other non-ok terminal -> error; only a completed closeout on a committed/
# verify_timeout candidate -> ok; everything else -> error.
fleet_child_status() { # $1=impl_status $2=terminal_status -> echoes ok|error|timeout
  # MUST-FIX verified-candidate-timeout: match the SUCCESSFUL verify_timeout candidate
  # (the candidate landed AND the terminal is the matching one) BEFORE the broad
  # *timeout* family arm — FINAL_STATUS=verify_timeout would otherwise be shadowed by
  # the generic timeout pattern and a cleanly closed run would report timeout.
  case "${1:-}" in
    committed|verify_timeout)
      case "${2:-}" in
        "") echo ok; return 0 ;;                      # lane_busy exit: no terminal yet
        committed|verify_timeout) echo ok; return 0 ;;  # the candidate landed AND the run is ok
      esac
      ;;
  esac
  case "${2:-}" in
    *timeout*|fallback_capacity_timeout) echo timeout; return 0 ;;
    closeout_failed) echo error; return 0 ;;
  esac
  case "${1:-}" in
    committed|verify_timeout) echo error; return 0 ;;
  esac
  echo error
}

# --- engine-stats append (paths.engine_stats): one JSON line per finished run, EVERY engine. ----
# Fields: ts, task, short, engine, model, run_id, status (the run's terminal token),
# duration_secs (wall from admission), seat (dispatch seat's own identity: config seat,
# else FLEET_SEAT). The model is the CURRENT attempt's resolved model (a fallback records
# the model it actually ran). Unset path -> silent no-op; an append failure is logged, never fatal.
ENGINE_STATS_MODEL="$ENG_MODEL"
write_engine_stats() {
  [ -n "$CFG_ENGINE_STATS" ] && [ "$CFG_ENGINE_STATS" != "null" ] || return 0
  local seat="${CFG_SEAT:-${FLEET_SEAT:-}}"
  local now rc=0
  now="$(date +%s)"
  node -e '
    const fs = require("fs");
    const [file, ts, task, short, engine, model, runId, status, dur, seat] = process.argv.slice(1);
    const rec = { ts, task, short, engine, model: model || null, run_id: runId, status,
                  duration_secs: Number(dur), seat: seat || null };
    fs.mkdirSync(require("path").dirname(file), { recursive: true });
    const line = JSON.stringify(rec) + "\n";
    const fd = fs.openSync(file, "a");
    try { fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
  ' "$CFG_ENGINE_STATS" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$TASK" "$SHORT" "$ENGINE" \
    "$ENGINE_STATS_MODEL" "$RUN_ID" "${FINAL_STATUS:-unknown}" "$(( now - RUN_STARTED_EPOCH ))" "$seat" \
    || { rc=$?; lane_log "engine_stats_append_failed $TASK rc=$rc"; }
  return 0
}

# --- run state for the final receipt -------------------------------------------------------------------------
IMPL_STATUS="none" FINAL_STATUS="unknown" DISPATCH_RC="0" CLOSEOUT_RC="0" CLOSEOUT_STATUS=""
# fleet child end --status: the fleet contract REQUIRES --status on end
# (rc=64 without it — 2026-12-20 lane.log child_event_failed rc=64). It is
# derived at the end call from IMPL_STATUS/FINAL_STATUS by fleet_child_status.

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

# default_fallback_key <cur> — the next engine for a dead one when the seat configured no
# `fallback`: its own codex engine if it has one, else a codex engine built from <cur>.
default_fallback_key() {
  node -e '
    const fs = require("fs");
    const [normFile, validateFile, cur, model] = process.argv.slice(1);
    const n = JSON.parse(fs.readFileSync(normFile, "utf8"));
    let key = Object.keys(n.engines).find((k) => k !== cur && n.engines[k].runner === "codex");
    if (!key) {
      key = "codex-default";
      const entry = { ...n.engines[cur], runner: "codex", model, effort: "low", endpoint: null, sandbox: null,
        binary: null, pin_reason: null, env: {}, fallback: [], fallback_set: true, model_by_size: null };
      n.engines[key] = entry;
      fs.writeFileSync(normFile, JSON.stringify(n));
      const v = JSON.parse(fs.readFileSync(validateFile, "utf8"));
      v.normalized.engines[key] = entry;
      for (const p of Object.values(v.profiles || {})) if (p[cur]) p[key] = p[cur];
      fs.writeFileSync(validateFile, JSON.stringify(v));
    }
    process.stdout.write(key);
  ' "$CFG_NORM_FILE" "$VALIDATE_OUT_FILE" "$1" "${TERRA_MODEL:-gpt-6.1-terra}"
}

# --- the attempt loop ------------------------------------------------------------------------------------------
attempt_loop() {
  # The caller disables errexit around this call and captures the return below. The loop
  # body must NOT re-enable it: set -e/+e are shell-global, not function-local, so a
  # `set -e` inside here would make the function's own `return N` kill the shell before
  # the caller captures it (bash 5.3 reproduces this). rc is captured per attempt with
  # the `|| rc=$?` form, which errexit never fires on.
  local queue=("$ENGINE") fb="" cur="" branch="" attempt="" receipt="" out="" rc=0 st st_commit st_errcat refused_reason=""
  # Ordered fallback list of the REQUESTED engine (validated by lane-config).
  while IFS= read -r f; do [ -n "$f" ] && fb+="$f"$'\n'; done \
    < <(node -e 'const e=JSON.parse(require("fs").readFileSync(0,"utf8"));(e.fallback||[]).forEach(x=>process.stdout.write(x+"\n"))' <"$ENG_JSON_FILE" 2>/dev/null || true)

  while [ ${#queue[@]} -gt 0 ]; do
    cur="${queue[0]}"; queue=("${queue[@]:1}")
    # MUST-FIX fallback-engine-stale: BEFORE the attempt, reload every per-engine field
    # (runner/model/endpoint/effort/sandbox/binary/prefix/prefix/timeouts) from engines/$cur —
    # a fallback attempt dispatches the CURRENT engine, never the first engine's stale set.
    load_engine_fields "$cur"
    # A refused fallback engine stops the chain cleanly (no hard exit): post-loop closeout
    # (end event, receipt, stats, fleet child end, lifecycle end) still runs.
    if ! kimi_repo_gate "$cur"; then
      FINAL_STATUS="fallback_stopped"
      return 4
    fi
    # Capacity lock BEFORE the attempt, under the CURRENT engine's dir (engines/$cur); released
    # before the next engine's lock. Bounded wait to the closeout deadline; over it terminal.
    cap_dir_for "$cur"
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
    # A runner-kimi engine with a config `binary` dispatches the LOCAL kimi CLI via
    # --kimi-bin (a broker-less host would otherwise die_precondition on the missing
    # broker path). No `binary` keeps the broker arm — the unchanged default.
    # Other runners keep their existing `--<key>-bin` spelling (lane-config validates
    # the field as a string; the dispatcher decides whether a runner honors it).
    if [ -n "$ENG_BINARY" ] && [ "$ENG_RUNNER" = "kimi" ]; then
      runner_args+=(--kimi-bin "$ENG_BINARY")
    elif [ -n "$ENG_BINARY" ]; then
      runner_args+=("--$cur-bin" "$ENG_BINARY")
    fi
    [ -n "$ENG_PIN" ] && runner_args+=(--pin-reason "$ENG_PIN")

    local flags=()
    while IFS= read -r f; do
      [ -n "$f" ] && flags+=("--$f")
    done < <(node -e 'const n=JSON.parse(require("fs").readFileSync(0,"utf8"));(n.dispatch_flags||[]).forEach(x=>process.stdout.write(x+"\n"))' <"$CFG_NORM_FILE" 2>/dev/null || true)

    receipt="$CFG_PATHS_RUNS/$RUN_ID/$attempt/after-run.json"
    # Do NOT mkdir the attempt dir before dispatch: the rail's after-run hook
    # treats an existing attempt dir as an accepted attempt. A preflight refuse
    # (already_merged, rc 3, no worker) would then write an unknown receipt and
    # the launcher would record closeout_failed. Capture stdout on the run dir.
    mkdir -p "$CFG_PATHS_RUNS/$RUN_ID"
    RESULT_JSON_FILE="$CFG_PATHS_RUNS/$RUN_ID/dispatch-${attempt}.result.stdout"

    # Dispatch. The hook flags bind this attempt; the rail calls the hook once
    # per accepted attempt (early refusals never call it). The `|| rc=$?` form keeps
    # errexit from ever firing here (see the attempt_loop header note).
    rc=0
    # The engine-stats model tracks the CURRENT attempt (a fallback records the
    # model it actually ran, not the first engine's).
    ENGINE_STATS_MODEL="$ENG_MODEL"
    # MUST-FIX child-start-after-dispatch: the fleet child `start` event fires
    # BEFORE the synchronous dispatch call, so the seat reads in-progress while
    # the run is running. The lane-event `start` and the lifecycle `start` stay
    # post-dispatch (they describe the ACCEPTED attempt; a lane_busy refusal
    # never fabricates them). The pair stays one-to-one: the lane_busy exit
    # below calls fleet_child_end too.
    fleet_child_start
    # The dispatcher derives LANE_HETERO_CLONE from the CALLER's cwd toplevel (dispatch-hetero.sh
    # LANE_CALLER_CHECKOUT), so run it from paths.hetero_clone: launched from the intake repo
    # (== --repo-root) it refuses the --after-run contract as "repo == clone" (flarb root cause 1).
    # --repo-root is NOT passed (lane-pipe/launch.sh does the same): the rail then runs ENTIRELY in
    # paths.hetero_clone — the candidate branch and worktree are created in the clone, never in
    # paths.repo (lane.log 2026-12-20: lane/ctloff-p1d landed under paths.repo). The configured
    # intake repo (paths.repo) rides separately as --intake-repo-root: the rail's admission
    # snapshot names it for the hook's LANE_REPO_ROOT (ticket-run's review/merge close the
    # candidate in the intake repo) while execution stays in the clone — the two roots stay
    # distinct and validated, and the hook is never directed at the clone by mistake
    # (repository-root-conflation). after-run.sh fetches the branch from the clone when it is
    # missing in the closing repo, so the closeout still verifies the candidate commit.
    ( cd "$CFG_PATHS_HETERO" && exec env ${envargs[@]+"${envargs[@]}"} LANE_FALLBACK_OWNER=lane-launch \
      bash "$CFG_PATHS_DISPATCH" \
        --fleet-task "$TASK" \
        --prompt-file "$PREPARED_BRIEF" \
        --branch "$branch" \
        --base "$BASE_SHA" \
        --worktree-parent "$CFG_PATHS_WT" \
        --timeout "${TO_WALL}s" --idle-timeout "${TO_IDLE}s" --hard-timeout "${TO_HARD}s" \
        --run-id "$RUN_ID" \
        --after-run "$AFTER_RUN_CMD" \
        --after-run-timeout "${TO_CLOSEOUT}s" \
        --attempt-id "$attempt" \
        --lane-runs "$CFG_PATHS_RUNS" \
        --intake-repo-root "$CFG_PATHS_REPO" \
        --after-run-ticket-run "$CFG_PATHS_TICKET_RUN" \
        "${runner_args[@]}" ${flags[@]+"${flags[@]}"} ) >"$RESULT_JSON_FILE" 2>>"$CFG_PATHS_LANE_LOG" {TASK_LOCK_FD}>&- || rc=$?
    out="$(cat "$RESULT_JSON_FILE" 2>/dev/null || true)"

    # Classification source: the stdout result JSON, cross-checked with the receipt.
    # lane_busy is a REFUSAL, never an attempt: it is checked before any event
    # is written (a fabricated attempt event would violate the no-start rule).
    # Judged by JSON status only: dispatch rc 75 alone is not lane_busy (other
    # 75 producers exist upstream), and a lane_busy answer must stay a refusal
    # even if a future rc convention changes.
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
      # MUST-FIX child-start-after-dispatch: the pre-dispatch start fired, so
      # close the pair here — start/end stay one-to-one on the lane_busy exit.
      # (fleet_child_end derives the required --status from the current state;
      # IMPL_STATUS is still "none" on this path.)
      fleet_child_end
      write_rejection "lane_busy" "$rc"
      printf '%s\n' "$(cat "$RESULT_JSON_FILE" 2>/dev/null || true)" >&2
      return 11 # lane_busy refusal (exit 75 at the top level, status-judged)
    fi
    # Dispatch refused (already_merged and kin): no worker started. Same shape
    # as lane_busy — rejected event, no hook, no closeout_failed marker — but a
    # distinct internal return (10), so its top-level exit is 2 (a refusal,
    # nothing dispatched): only lane_busy is 75 (the rail answers it as a
    # temporary, retryable hold).
    refused_reason="$(node -e '
      try {
        const lines = require("fs").readFileSync(0, "utf8").split("\n");
        for (let i = lines.length - 1; i >= 0; i--) {
          const t = lines[i].trim();
          if (!t.startsWith("{")) continue;
          try {
            const o = JSON.parse(t);
            if (o.status === "refused") {
              const r = typeof o.reason === "string" && /^[a-z_]+$/.test(o.reason) ? o.reason : "refused";
              process.stdout.write(r);
              break;
            }
          } catch {}
        }
      } catch {}
    ' <"$RESULT_JSON_FILE" 2>/dev/null || true)"
    if [ -n "$refused_reason" ]; then
      cap_release
      fleet_child_end
      write_rejection "$refused_reason" "$rc"
      printf '%s\n' "$(cat "$RESULT_JSON_FILE" 2>/dev/null || true)" >&2
      return 10
    fi
    mkdir -p "$CFG_PATHS_RUNS/$RUN_ID/$attempt"
    cp -f "$RESULT_JSON_FILE" "$CFG_PATHS_RUNS/$RUN_ID/$attempt/result.stdout" 2>/dev/null || true
    RESULT_JSON_FILE="$CFG_PATHS_RUNS/$RUN_ID/$attempt/result.stdout"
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
      child_persist "$cur"
      lifecycle start --task "$TASK" --short "$SHORT" --engine "$cur" --run-id "$RUN_ID"
    fi

    # The hook receipt classifies the attempt. A crash without receipt is
    # unknown: resources kept, NO automatic re-run of hook or implementation.
    local class="" close_rc="" close_status=""
    if [ -f "$receipt" ]; then
      class="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.attempt_class||""))}catch{}' "$receipt" 2>/dev/null || true)"
      close_rc="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.closeout_rc??""))}catch{}' "$receipt" 2>/dev/null || true)"
      # The receipt's OWN status (closeout_ok|closeout_failed|closeout_timeout|unknown):
      # the candidate arm needs it to tell a FAILED closeout from a TIMED-OUT one, so
      # fleet_child_status can report error vs timeout instead of a blanket ok (MUST-FIX
      # premature-child-success).
      close_status="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(r.status||""))}catch{}' "$receipt" 2>/dev/null || true)"
      CLOSEOUT_STATUS="$close_status"
    fi
    ATTEMPT_CLASS="${class:-unknown}"
    CLOSEOUT_RC="${close_rc:-0}"
    # A dispatcher precondition refusal (dispatcher_called false, no model call) writes the "unknown"
    # receipt with the sentinel closeout_rc 124 — NOT a closeout timeout (flarb root cause 2). Report
    # it as precondition_failed with its own error, never closeout_failed/unknown.
    if [ "$IMPL_STATUS" = "precondition_failed" ] && [ "$ATTEMPT_CLASS" = "unknown" ]; then
      PRE_ERR="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8").trim().split("\n").filter(l=>l.startsWith("{")).pop()).error||""))}catch{}' <"$RESULT_JSON_FILE" 2>/dev/null || true)"
      DISPATCH_RC="$rc"; CLOSEOUT_RC=0; FINAL_STATUS="precondition_failed"
      cp -f "$RESULT_JSON_FILE" "$CFG_PATHS_RUNS/$RUN_ID/$attempt/impl.json" 2>/dev/null || true
      ev --event attempt run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$cur" impl_status="$IMPL_STATUS" dispatch_rc="$rc"
      lane_log "attempt $SHORT engine=$cur class=precondition_failed rc=$rc"
      printf 'lane-launch: dispatch precondition_failed: %s\n' "${PRE_ERR:-<no error in result JSON>}" >&2
      cap_release
      # close the child pair opened at fleet_child_start (one-to-one, as on the lane_busy exit).
      fleet_child_end
      return 6
    fi
    DISPATCH_RC="$rc"
    # A durable result is recorded BEFORE the classification branch; the existing impl.json and
    # receipt are never overwritten (MUST-FIX manual-restart-open: a signal arriving after the
    # impl.json is durable and before after-run.json must keep both, and the marker scan above
    # dedups a restart on them instead of dispatching a second implementation).
    cp -f "$RESULT_JSON_FILE" "$CFG_PATHS_RUNS/$RUN_ID/$attempt/impl.json" 2>/dev/null || true
    ev --event attempt run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$cur" impl_status="$IMPL_STATUS" dispatch_rc="$rc"
    lane_log "attempt $SHORT engine=$cur class=$ATTEMPT_CLASS status=$IMPL_STATUS rc=$rc"
    # The durable completion row of THIS attempt (Fleet-Task 01MA5W02MYSEETXQCZ0JQA920E):
    # written when the attempt's implementation result is committed (a commit exists on the
    # branch, not yet merged) — the same completion-queue.js enqueue format ticket-run uses.
    # A non-committed result writes nothing (the negative control N10 proves it); enqueue is
    # idempotent on (task, sha), so a later round of the same sha never duplicates a row.
    if [ "$IMPL_STATUS" = "committed" ] && [[ "$st_commit" =~ ^[0-9a-f]{40}$ ]]; then
      completion_write_row "$st_commit" "$branch" "$attempt"
    fi
    # A dispatch that printed NO parseable result JSON is an unknown verdict whatever
    # the receipt says: a fallback attempt must NEVER fire on it (the receipt then
    # classifies `unknown` from a hook that never ran — dispatching again on top of
    # an unjudged attempt would double-dispatch; manual restart owns that shape).
    [ -z "$IMPL_STATUS" ] && ATTEMPT_CLASS="unknown"

    case "$ATTEMPT_CLASS" in
      candidate)
        # Derive the child status from the FINAL terminal outcome FIRST (MUST-FIX
        # premature-child-success): a committed candidate whose closeout then FAILED or
        # TIMED OUT must never report ok. The receipt's own status names which; the old
        # shape kept FINAL_STATUS="$IMPL_STATUS" over a non-zero closeout_rc, so
        # fleet_child_status read committed+committed and answered ok.
        if [ "$CLOSEOUT_RC" != 0 ]; then
          case "$CLOSEOUT_STATUS" in
            closeout_timeout) FINAL_STATUS="closeout_timeout" ;;
            *)                FINAL_STATUS="closeout_failed" ;;
          esac
        else
          FINAL_STATUS="$IMPL_STATUS"
        fi
        cap_release
        [ "$CLOSEOUT_RC" = 0 ] || return 3
        return 0
        ;;
      retryable_no_commit)
        # Item 1: no candidate commit -> ordered redispatch. The old branch and
        # receipt are kept; the fallback queue is the config's ordered list. A DEAD engine
        # (result JSON engine_signal) on a seat with no `fallback` key gets one default
        # swap to codex; a written list, [] included, is followed as written.
        if [ -z "$fb" ] && [ -z "${DEFAULT_SWAPPED:-}" ] && [ "$ENG_RUNNER" != codex ] \
           && [ "$(cfg engines "$ENGINE" fallback_set)" != true ] \
           && grep -q '"engine_signal": *[0-9]' "$RESULT_JSON_FILE"; then
          DEFAULT_SWAPPED=1
          local next=""
          next="$(default_fallback_key "$cur")" || next=""
          if [ -n "$next" ]; then
            queue+=("$next")
            lane_log "engine-swap $SHORT $cur -> $next attempt=1"
            cap_release
            continue
          fi
        fi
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
        # MUST-FIX manual-restart-open (second half): closeout_failed is recorded on the marker
        # (the receipt's status) and the closeout_timeout/unknown family stops the run — no
        # fallback, no auto re-run; a restart refuses on the marker above.
        if [ "$CLOSEOUT_RC" != 0 ]; then
          FINAL_STATUS="closeout_failed"
          cap_release
          return 3
        fi
        # MUST-FIX terminal-event-schema: lane-event.js validates `terminal` against
        # ^[a-z_]+$ — "terminal:$ATTEMPT_CLASS" (colon) was rejected and the end line
        # dropped, leaving the watcher unknown forever. Schema-safe token instead.
        FINAL_STATUS="terminal_unknown"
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
  10) exit 2 ;; # dispatch refused already recorded as `rejected`; no end event
  11) exit 75 ;; # lane_busy refusal already recorded as `rejected` (status-judged)
esac
ev --event end run_id="$RUN_ID" task="$TASK" short="$SHORT" engine="$ENGINE" \
  impl_status="$IMPL_STATUS" dispatch_rc="$DISPATCH_RC" terminal="$FINAL_STATUS" closeout_rc="$CLOSEOUT_RC" \
  || lane_log "event_end_failed $TASK"
lane_log "end $SHORT terminal=$FINAL_STATUS rc=$DISPATCH_RC"
write_run_receipt
write_engine_stats
# MUST-FIX child-start-after-dispatch: the pair is closed here for every
# terminal path; the lane_busy exit closes it inside attempt_loop instead.
# MUST-FIX child-end-flags: the fleet child contract (courier child_event.rs) accepts only
# seat/session/child/source/engine/task/parent/status/ended-at/duration/tokens/cost/result/sha on
# end — anything else (the old --impl-status/--terminal) is "unknown flag" rc=64, the SAME
# rc=64 as the missing --status. The impl/terminal detail already lives in the run receipt
# (write_run_receipt) and the lane event log; fleet gets the contract shape only, with the
# required --status derived by fleet_child_end itself.
fleet_child_end
lifecycle end --task "$TASK" --short "$SHORT" --engine "$ENGINE" --run-id "$RUN_ID" \
  --impl-status "$IMPL_STATUS" --terminal "$FINAL_STATUS" --closeout-rc "$CLOSEOUT_RC"

case "$LOOP_RC" in
  0) exit 0 ;;
  10) exit 2 ;; # dispatch refused (already_merged and kin): already recorded as `rejected`
  11) exit 75 ;; # lane_busy refusal: already recorded as `rejected`, nothing dispatched
  3) printf 'lane-launch: closeout_failed (closeout_rc=%s)\n' "$CLOSEOUT_RC" >&2; exit 3 ;;
  4) printf 'lane-launch: %s\n' "$FINAL_STATUS" >&2; exit 4 ;;
  6) exit 2 ;; # dispatcher precondition refusal (message printed at the attempt)
  *) printf 'lane-launch: %s (unknown; the monitor must not assume completion)\n' "$FINAL_STATUS" >&2; exit 5 ;;
esac