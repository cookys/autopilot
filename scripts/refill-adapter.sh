#!/usr/bin/env bash
# scripts/refill-adapter.sh — the courier-lease refill transfer layer (the seat side of the relay).
#
# The fleet courier is the SOLE refiller: when it decides which ticket to refill it takes a run
# lease for the ticket's seat (fixed 120 s TTL, `fleet run-lease acquire <task> --seat <member>
# --request-id <id> --json`) and then sends that seat a chat such as
#   補單:<26-id>…child_id 使用 <lease_id>，到期時間 <epoch-ms> ms
# This script turns that chat (or explicit flags) into a real dispatch, and reports the run's
# lifecycle back to fleet as a child of the seat:
#   (a) lease already expired  -> exit 3, print `lease_expired`, dispatch nothing;
#   (b) start the ticket through scripts/dispatch-refill.sh — the SAME call refill-sweep.sh makes
#       (`--seat <seat> --repo-root DIR --slots N`), run as a detached background wrapper;
#   (c) immediately (inside the 120 s lease) register the run with
#       `fleet child start --child <lease_id> --source external --engine <e> --task <26-id>
#        --pid <wrapper-pid> --proc-start-time <t>`;
#   (d) when that background dispatch ends, the SAME wrapper sends
#       `fleet child end --child <lease_id> --status ok|error|killed|timeout ...`. It waits for the
#       dispatch by running it in the foreground and reacting on its exit — no sleep polling.
#   (e) every step appends one JSON row {at, task, lease, step, rc} to <state>/refill-adapter.jsonl.
# A re-sent chat for a lease that already started (a row with step=start) prints `already_started`
# and exits 0 without re-dispatching.
#
# USAGE:
#   bash scripts/refill-adapter.sh --task <26-id> --lease <lease_id> [--seat <member>] [--expires-at <ms>] [--dry-run]
#   bash scripts/refill-adapter.sh --from-chat "<whole chat text>" [--seat <member>] [--dry-run]
#
#   --from-chat   parse the 26-id, the lease_id and the expiry (epoch ms) out of the chat; a field
#                 that cannot be parsed is exit 2 with one line on stderr.
#   --expires-at  the lease expiry in epoch ms (default: taken from the chat, or none).
#   --dry-run     parse + expiry + resend checks, then print the dispatch and child-start commands
#                 and exit 0; it launches nothing, calls fleet nothing, writes no jsonl.
#
# EXIT: 0 dispatched (or already_started); 2 usage or parse failure; 3 lease_expired.
#
# TEST SEAMS (env):
#   REFILL_ADAPTER_DISPATCH_REFILL   the dispatch script (default <repo>/scripts/dispatch-refill.sh)
#   REFILL_ADAPTER_RESOLVE_DISPATCH  the engine resolver (default <repo>/scripts/resolve-dispatch.sh)
#   AUTOPILOT_FLEET_BIN / FLEET_BIN  the fleet binary (default fleet)
#   AUTOPILOT_STATE_DIR / AUTOPILOT_HOME  the fleet state dir (else $HOME/.autopilot)
#
# RULES: never reads credentials or transcripts; never fetches; the fleet binary and every
# external command carry a timeout; the child end is reported by a detached wrapper so the caller
# returns immediately and the report still lands when the run ends.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
DISPATCH_REFILL="${REFILL_ADAPTER_DISPATCH_REFILL:-$SELF_DIR/dispatch-refill.sh}"
RESOLVE_DISPATCH="${REFILL_ADAPTER_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
if [ "$FLEET" = fleet ] && [ -z "${AUTOPILOT_FLEET_BIN:-}${FLEET_BIN:-}" ] && ! command -v fleet >/dev/null 2>&1; then
  for _fc in "$HOME/.local/bin/fleet" /usr/local/bin/fleet; do
    [ -x "$_fc" ] && { FLEET="$_fc"; break; }
  done
fi
STATE_DIR="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
JSONL="$STATE_DIR/refill-adapter.jsonl"
REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
SLOTS="${AUTOPILOT_REFILL_SLOTS:-8}"
TASK_RE='^[0-9A-HJKMNP-TV-Z]{26}$'

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/refill-adapter.sh --task <26-id> --lease <lease_id> [--seat <member>] [--expires-at <ms>] [--dry-run]
       bash scripts/refill-adapter.sh --from-chat "<whole chat text>" [--seat <member>] [--dry-run]
EOF
  exit 2
}

TASK="" ; LEASE="" ; SEAT="" ; EXPIRES_AT="" ; FROM_CHAT="" ; DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --task)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; TASK="$2"; shift 2 ;;
    --lease)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; LEASE="$2"; shift 2 ;;
    --seat)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SEAT="$2"; shift 2 ;;
    --expires-at)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; EXPIRES_AT="$2"; shift 2 ;;
    --from-chat)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FROM_CHAT="$2"; shift 2 ;;
    --dry-run)     DRY_RUN=1; shift ;;
    -h|--help)     usage ;;
    *) echo "refill-adapter: unknown argument: $1" >&2; usage ;;
  esac
done

# ---- parse the chat (when given) into task / lease / expiry; explicit flags win ---------------------
if [ -n "$FROM_CHAT" ]; then
  chat_task="$(printf '%s' "$FROM_CHAT" | sed -n 's/.*補單[:：][[:space:]]*\([0-9A-HJKMNP-TV-Z]\{26\}\).*/\1/p' | head -n 1)"
  [ -n "$chat_task" ] || chat_task="$(printf '%s' "$FROM_CHAT" | grep -oE '[0-9A-HJKMNP-TV-Z]{26}' | head -n 1)"
  chat_lease="$(printf '%s' "$FROM_CHAT" | sed -n 's/.*child_id[[:space:]]*使用[[:space:]]\{1,\}\([^[:space:]，,]\{1,\}\).*/\1/p' | head -n 1)"
  chat_expiry="$(printf '%s' "$FROM_CHAT" | sed -n 's/.*到期時間[[:space:]]\{1,\}\([0-9]\{1,\}\).*/\1/p' | head -n 1)"
  [ -n "$chat_task" ]   || { echo "refill-adapter: parse: no 26-char task id in chat" >&2; exit 2; }
  [ -n "$chat_lease" ]  || { echo "refill-adapter: parse: no lease_id in chat" >&2; exit 2; }
  [ -n "$chat_expiry" ] || { echo "refill-adapter: parse: no expiry in chat" >&2; exit 2; }
  TASK="${TASK:-$chat_task}" ; LEASE="${LEASE:-$chat_lease}" ; EXPIRES_AT="${EXPIRES_AT:-$chat_expiry}"
fi

[ -n "$TASK" ] && [ -n "$LEASE" ] || { echo "refill-adapter: parse: need --task and --lease (or --from-chat)" >&2; exit 2; }
printf '%s' "$TASK" | grep -Eq "$TASK_RE" || { echo "refill-adapter: parse: task id is not 26 chars: $TASK" >&2; exit 2; }
case "$EXPIRES_AT" in
  '' ) : ;;
  *[!0-9]*) echo "refill-adapter: parse: expiry is not an epoch-ms number: $EXPIRES_AT" >&2; exit 2 ;;
esac

# ---- helpers ----------------------------------------------------------------------------------------
now_ms() { date +%s%3N; }

# Append one JSON row. A telemetry write must never fail the relay, so failures are swallowed,
# but the row is built with node so an odd lease/token cannot break the JSON.
append_jsonl() { # <step> <rc>
  [ "$DRY_RUN" -eq 1 ] && return 0
  mkdir -p "$STATE_DIR" 2>/dev/null || return 0
  node -e 'const [task,lease,step,rc]=process.argv.slice(1);process.stdout.write(JSON.stringify({at:Date.now(),task,lease,step,rc:Number(rc)})+"\n")' \
    "$TASK" "$LEASE" "$1" "${2:-0}" >> "$JSONL" 2>/dev/null || true
}

already_started() { # true when a start row for this lease is already in the jsonl
  [ -r "$JSONL" ] || return 1
  grep -F "\"lease\":\"$LEASE\"" "$JSONL" 2>/dev/null | grep -Fq '"step":"start"'
}

# The seat the child is reported under: the last segment of the given seat address, else this
# seat's own member (FLEET_ADDRESS / fleet whoami), else `unknown`.
seat_member() {
  local s="${SEAT:-}"
  [ -n "$s" ] && { printf '%s' "${s##*/}"; return 0; }
  local addr="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"
  [ -n "$addr" ] && { printf '%s' "${addr##*/}"; return 0; }
  local w
  w="$(timeout 10 "$FLEET" whoami --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(String((j&&j.address)||"").split("/").pop()||"")}catch{}})' 2>/dev/null)" || w=""
  [ -n "$w" ] && { printf '%s' "$w"; return 0; }
  printf 'unknown'
}

# The fleet --engine enum value for the resolved implementer runner. The resolver may answer with a
# runner the enum does not name (`local`, `qwen4`); map it to a legal value, never to an empty one.
resolve_engine() {
  local route runner
  route="$(timeout 20 bash "$RESOLVE_DISPATCH" --role implementer 2>/dev/null)" || route=""
  runner="$(printf '%s' "$route" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).runner||""))}catch{}})' 2>/dev/null)" || runner=""
  case "$runner" in
    claude|codex|grok|glm|kimi|agy|opencode|qwen) printf '%s' "$runner" ;;
    *qwen*|local) printf 'qwen' ;;
    *) printf 'fleet' ;;
  esac
}

# /proc/<pid>/stat field 22 (starttime), parsed past the parenthesised comm which may hold spaces.
proc_start_time() { # <pid> -> field 22 or 0
  local pid="$1"
  [ -r "/proc/$pid/stat" ] || { printf '0'; return 0; }
  awk '{ s=$0; sub(/^.*\) /,"",s); n=split(s,a," "); print (n>=20 ? a[20] : 0) }' "/proc/$pid/stat" 2>/dev/null || printf '0'
}

# ---- (a) the lease must still be valid ----------------------------------------------------------------
now="$(now_ms)"
if [ -n "$EXPIRES_AT" ] && [ "$now" -ge "$EXPIRES_AT" ]; then
  append_jsonl "expired" 3
  echo "lease_expired"
  exit 3
fi

# ---- a re-sent chat for a lease that already started: report, do not re-dispatch ----------------------
if already_started; then
  append_jsonl "resend" 0
  echo "already_started"
  exit 0
fi

SEAT_MEMBER="$(seat_member)"
SEAT_FOR_DISPATCH="${SEAT:-$SEAT_MEMBER}"
SESSION="refill-adapter:$LEASE"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "refill-adapter: dry-run task=$TASK lease=$LEASE seat=$SEAT_MEMBER"
  echo "refill-adapter: dry-run would dispatch: bash $DISPATCH_REFILL --seat $SEAT_FOR_DISPATCH --repo-root $REPO_ROOT --slots $SLOTS"
  echo "refill-adapter: dry-run would run: $FLEET child start --seat $SEAT_MEMBER --session $SESSION --child $LEASE --source external --task $TASK"
  exit 0
fi

ENGINE="$(resolve_engine)"

# ---- a per-lease lock around [resend-check -> launch -> child start -> log start] --------------------
# Two re-sends racing would otherwise both pass the resend check and start the same lease twice.
LEASE_LOCK_FD=""
mkdir -p "$STATE_DIR" 2>/dev/null || true
exec {LEASE_LOCK_FD}>>"$STATE_DIR/refill-adapter-${LEASE}.lock" 2>/dev/null || LEASE_LOCK_FD=""
[ -n "$LEASE_LOCK_FD" ] && flock -w 30 "$LEASE_LOCK_FD" 2>/dev/null || true

# Re-check under the lock: a concurrent call may have started it while we waited.
if already_started; then
  [ -n "$LEASE_LOCK_FD" ] && flock -u "$LEASE_LOCK_FD" 2>/dev/null || true
  append_jsonl "resend" 0
  echo "already_started"
  exit 0
fi

# ---- (b) launch the dispatch as a detached wrapper; the wrapper reports the child end ---------------
wrapper_file="$(mktemp -t refill-adapter-wrap-XXXXXX.sh)" || { echo "refill-adapter: mktemp failed" >&2; exit 1; }
dispatch_log="$(mktemp -t refill-adapter-dispatch-XXXXXX.log)" || { rm -f "$wrapper_file"; echo "refill-adapter: mktemp failed" >&2; exit 1; }
{
  printf '#!/usr/bin/env bash\nset -u\n'
  printf 'fleet_bin=%q\n' "$FLEET"
  printf 'seat=%q\n' "$SEAT_MEMBER"
  printf 'session=%q\n' "$SESSION"
  printf 'child=%q\n' "$LEASE"
  printf 'engine=%q\n' "$ENGINE"
  printf 'task=%q\n' "$TASK"
  printf 'repo_root=%q\n' "$REPO_ROOT"
  printf 'slots=%q\n' "$SLOTS"
  printf 'state_dir=%q\n' "$STATE_DIR"
  printf 'jsonl=%q\n' "$JSONL"
  printf 'dispatch_refill=%q\n' "$DISPATCH_REFILL"
  printf 'dispatch_log=%q\n' "$dispatch_log"
  printf 'seat_for_dispatch=%q\n' "$SEAT_FOR_DISPATCH"
  # Self-cleanup on exit (after the body runs): the wrapper removes its own file and dispatch log.
  printf 'trap %q EXIT\n' "rm -f $wrapper_file $dispatch_log"
  # Run the dispatch in the foreground (blocking). NOT exec: we must observe its exit to report.
  printf 'bash "$dispatch_refill" --seat "$seat_for_dispatch" --repo-root "$repo_root" --slots "$slots" >"$dispatch_log" 2>&1\n'
  printf 'rc=$?\n'
  printf 'case "$rc" in 0) status=ok ;; 124) status=timeout ;; *) if [ "$rc" -ge 129 ] 2>/dev/null && [ "$rc" -le 192 ] 2>/dev/null; then status=killed; else status=error; fi ;; esac\n'
  # (d) report the end to the local courier; never blocks or fails the relay.
  printf 'timeout 10 "$fleet_bin" child end --seat "$seat" --session "$session" --child "$child" --source external --engine "$engine" --status "$status" --task "$task" --result "refill rc=$rc" >/dev/null 2>&1 || true\n'
  printf 'node -e %q "$task" "$child" "$rc" >> "$jsonl" 2>/dev/null || true\n' 'const [task,lease,rc]=process.argv.slice(1);process.stdout.write(JSON.stringify({at:Date.now(),task,lease,step:"end",rc:Number(rc)})+"\n")'
  printf 'exit "$rc"\n'
} > "$wrapper_file"
chmod +x "$wrapper_file" || { rm -f "$wrapper_file" "$dispatch_log"; echo "refill-adapter: chmod failed" >&2; exit 1; }

# Launch detached: setsid+nohup so the wrapper outlives the relay and is not reaped by the caller.
# The dispatch-log redirection failing would kill the wrapper before it starts; a brief settle poll
# (not a wait) distinguishes that early failure from a healthy detached run.
if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then
  setsid nohup bash "$wrapper_file" </dev/null >>"$dispatch_log" 2>&1 &
else
  nohup bash "$wrapper_file" </dev/null >>"$dispatch_log" 2>&1 &
fi
bg_pid=$!
detach_exited=0
for _i in 1 2 3 4 5; do
  kill -0 "$bg_pid" 2>/dev/null || { detach_exited=1; break; }
  st="$(awk '$1=="State:"{print $2}' "/proc/$bg_pid/status" 2>/dev/null)"
  [ "$st" = "Z" ] && { detach_exited=1; break; }
  sleep 0.1
done
if [ "$detach_exited" -eq 1 ] && ! wait "$bg_pid" 2>/dev/null; then
  # The wrapper died before it could run the dispatch (a failed redirection): report nothing.
  [ -n "$LEASE_LOCK_FD" ] && flock -u "$LEASE_LOCK_FD" 2>/dev/null || true
  rm -f "$wrapper_file" "$dispatch_log"
  echo "refill-adapter: dispatch could not be started" >&2
  exit 1
fi
disown 2>/dev/null || true

# ---- (c) register the child with the local courier, inside the 120 s lease --------------------------
PROC_ST="$(proc_start_time "$bg_pid")"
child_args=(child start --seat "$SEAT_MEMBER" --session "$SESSION" --child "$LEASE" --source external
  --engine "$ENGINE" --task "$TASK" --pid "$bg_pid" --proc-start-time "$PROC_ST")
timeout 10 "$FLEET" "${child_args[@]}" >/dev/null 2>&1
child_rc=$?

append_jsonl "start" "$child_rc"
[ -n "$LEASE_LOCK_FD" ] && flock -u "$LEASE_LOCK_FD" 2>/dev/null || true
exec {LEASE_LOCK_FD}>&- 2>/dev/null || true

echo "refill: dispatched task=$TASK lease=$LEASE pid=$bg_pid engine=$ENGINE child_rc=$child_rc"
exit 0
