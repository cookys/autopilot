#!/usr/bin/env bash
# scripts/refill-adapter.sh — the courier-lease refill transfer layer (the seat side of the relay).
#
# The fleet courier is the SOLE refiller: when it decides which ticket to refill it takes a run
# lease for the ticket's seat and sends that seat a chat such as
#   補單:<26-id> child_id 使用 <lease_id> 到期時間 <epoch-ms> ms
# This script turns that chat (or explicit flags) into a real dispatch and reports the run's
# lifecycle back to fleet as a child of the seat.
#
# DESIGN — one straight line. The transfer layer itself runs the whole leased ticket in the
# FOREGROUND; the caller (the seat) starts this script with nohup in the background:
#   1. parse: --task + --lease, or --from-chat (a strict whole-segment regex pulls the three
#      separated fields 「補單:<26 Crockford ULID>」「使用 <lease_id>」「到期時間 <13-digit> ms」).
#      Any missing/malformed field → exit 2, one line of reason, no fleet call, nothing launched.
#      The task id is exactly 26 chars (not preceded/followed by an alphanumeric); the lease field
#      is a separate anchor and is never mistaken for the task id.
#   2. --dry-run: print what would be done and exit 0. The seat comes from --seat or the environment
#      (printed as <seat> when neither is set); it never calls fleet.
#   3. lock & dedup: flock on <state>/refill-adapter/<lease>.lock (cannot acquire, or the dir is not
#      writable → exit 4, fail closed). Under the lock, <lease>.started exists → exit 0 already_started.
#   4. under the lock, re-check the expiry (now ≥ expiry → exit 3 lease_expired).
#   5. under the lock, `fleet child start ... --pid $$ --proc-start-time <field 22 of /proc/$$/stat>`.
#      Failure → jsonl step=start_failed, exit 5, no .started, nothing launched. Success → write .started.
#      The adapter's OWN pid is used, so start always precedes end (no wait loop).
#   6. run the leased ticket in the FOREGROUND through scripts/dispatch-refill.sh --task <id> --foreground
#      (that flag makes dispatch-refill process ONLY this ticket — same eligibility + capacity checks —
#      and wait for ticket-run, returning its rc). The call is wrapped in `timeout <TTL>` (default 4h,
#      $REFILL_ADAPTER_TIMEOUT, parsed base-10).
#   7. regardless of 6's result, `fleet child end ...` with the result (rc 0 → ok, 124 → timeout, else
#      failed), append one jsonl row, and the adapter exits with 6's rc. A jsonl write failure exits non-0.
#
# Every step appends one JSON row {at, task, lease, step, rc} to <state>/refill-adapter.jsonl (kept at
# its historic location). The lock + .started flags live under <state>/refill-adapter/.
#
# USAGE:
#   bash scripts/refill-adapter.sh --task <26-id> --lease <lease_id> [--seat <member>] [--expires-at <ms>] [--dry-run]
#   bash scripts/refill-adapter.sh --from-chat "<whole chat text>" [--seat <member>] [--dry-run]
#
#   --from-chat   parse the 26-id, the lease_id and the expiry (13-digit epoch ms) out of the chat;
#                 a missing or malformed field is exit 2 with one line on stderr.
#   --expires-at  the lease expiry in epoch ms (default: taken from the chat, or none).
#   --dry-run     parse + validation, then print the dispatch and child-start commands and exit 0;
#                 it launches nothing, calls fleet nothing, writes no jsonl, takes no lock.
#
# EXIT: 0 dispatched (or already_started); 2 usage/parse failure; 3 lease_expired; 4 lock/state dir
# unwritable (fail closed); 5 child start failed; otherwise the dispatch-refill rc (step 6).
#
# TEST SEAMS (env):
#   REFILL_ADAPTER_DISPATCH_REFILL   the dispatch script (default <repo>/scripts/dispatch-refill.sh)
#   REFILL_ADAPTER_RESOLVE_DISPATCH  the engine resolver (default <repo>/scripts/resolve-dispatch.sh)
#   REFILL_ADAPTER_TIMEOUT           the dispatch timeout in seconds (default 14400 = 4h, base-10)
#   AUTOPILOT_FLEET_BIN / FLEET_BIN  the fleet binary (default fleet)
#   AUTOPILOT_STATE_DIR / AUTOPILOT_HOME  the fleet state dir (else $HOME/.autopilot)
#
# RULES: never reads credentials or transcripts; never fetches; the fleet binary and every
# external command carry a timeout.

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
LOCK_DIR="$STATE_DIR/refill-adapter"
REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
SLOTS="${AUTOPILOT_REFILL_SLOTS:-8}"
TTL="${REFILL_ADAPTER_TIMEOUT:-14400}"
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

# ---- 1. parse the chat (when given) into task / lease / expiry; explicit flags win -------------------
# Strict whole-segment extraction: each field is anchored to its own delimiter and bounded, so the
# lease (a separate anchor after 使用) can never be read as the task, and a task run of more than 26
# alphanumerics is refused (the lookahead below). On any missing/malformed field node prints one line
# on stderr and exits 2 — no fleet call, nothing launched.
if [ -n "$FROM_CHAT" ]; then
  parsed="$(node -e '
    const chat = process.argv[1];
    const t = chat.match(/補單[:：]([0-9A-HJKMNP-TV-Z]{26})(?![0-9A-Za-z])/);
    const l = chat.match(/使用[ \t]+([^\s，,]+)/);
    const e = chat.match(/到期(?:時間|时间)[ \t]+([0-9]{13})[ \t]+ms/);
    const task = t ? t[1] : "";
    // The lease is the single token after 使用 (to the next space or fullwidth comma). If that
    // token IS the expiry label (到期時間/到期时间), the lease and expiry segments overlap and
    // there is no lease value — refuse it (exit 2) instead of reading the expiry words as a
    // lease id. The expiry must separately match 到期時間 <13 digits> ms.
    const leaseRaw = l ? l[1] : "";
    const lease = (leaseRaw !== "" && !/^到期/.test(leaseRaw)) ? leaseRaw : "";
    const exp = e ? e[1] : "";
    if (!task) { process.stderr.write("refill-adapter: parse: no 26-char task id after 補單:\n"); process.exit(2); }
    if (!lease) { process.stderr.write("refill-adapter: parse: no lease after 使用\n"); process.exit(2); }
    if (!exp) { process.stderr.write("refill-adapter: parse: no 13-digit expiry after 到期時間\n"); process.exit(2); }
    process.stdout.write(task + "\n" + lease + "\n" + exp + "\n");
  ' "$FROM_CHAT")"; parse_rc=$?
  if [ "$parse_rc" -ne 0 ]; then
    [ -n "${parsed:-}" ] && printf '%s\n' "$parsed" >&2
    exit 2
  fi
  { IFS= read -r chat_task; IFS= read -r chat_lease; IFS= read -r chat_expiry; } <<< "$parsed"
  TASK="${TASK:-$chat_task}" ; LEASE="${LEASE:-$chat_lease}" ; EXPIRES_AT="${EXPIRES_AT:-$chat_expiry}"
fi

[ -n "$TASK" ] && [ -n "$LEASE" ] || { echo "refill-adapter: parse: need --task and --lease (or --from-chat)" >&2; exit 2; }
# Match the ENTIRE variable with the anchored regex (the same form dispatch-refill.sh uses). A
# line-oriented grep would let a 26-char id followed by a newline and more text through line 1;
# the whole value must be exactly the 26-char id or child start must not be reached.
[[ "$TASK" =~ $TASK_RE ]] || { echo "refill-adapter: parse: task id is not exactly 26 chars: $TASK" >&2; exit 2; }
# The lease becomes a <lease>.lock / <lease>.started filename under LOCK_DIR: it must be a single
# safe path component (no / or other separators, not . or ..) or a parent-directory segment would
# place the lock and started marker outside the dedicated lease dir, breaking state isolation.
# Checked before ANY lease state is opened.
[[ "$LEASE" =~ ^[A-Za-z0-9._-]+$ ]] && [ "$LEASE" != "." ] && [ "$LEASE" != ".." ] \
  || { echo "refill-adapter: parse: lease id is not a single safe filename: $LEASE" >&2; exit 2; }
case "$EXPIRES_AT" in
  '' ) : ;;
  *[!0-9]*) echo "refill-adapter: parse: expiry is not an epoch-ms number: $EXPIRES_AT" >&2; exit 2 ;;
esac
case "$TTL" in
  ''|*[!0-9]*) echo "refill-adapter: REFILL_ADAPTER_TIMEOUT is not a base-10 integer: $TTL" >&2; exit 2 ;;
esac
TTL=$((10#$TTL))
# The NORMALIZED value must be strictly positive: "00" (or any zero) would otherwise pass the
# digit check and convert to 0, disabling the dispatch timeout entirely.
[ "$TTL" -gt 0 ] || { echo "refill-adapter: REFILL_ADAPTER_TIMEOUT must be > 0 (normalized $TTL)" >&2; exit 2; }

# ---- helpers ----------------------------------------------------------------------------------------
now_ms() { date +%s%3N; }

# Append one JSON row with node (an odd lease/task cannot break the JSON). A telemetry WRITE failure
# must surface as a non-zero, never be swallowed — so this returns 1 and the caller propagates it.
append_jsonl() { # <step> <rc>
  local step="$1" rc="${2:-0}" row
  row="$(node -e 'const [task,lease,step,rc]=process.argv.slice(1);process.stdout.write(JSON.stringify({at:Date.now(),task,lease,step,rc:Number(rc)}))' \
    "$TASK" "$LEASE" "$step" "$rc")" || { echo "refill-adapter: cannot build jsonl row" >&2; return 1; }
  # Command substitution strips the row's trailing newline, so re-add it explicitly: without a
  # newline per row, a start row followed by an end row concatenate into one invalid JSON line.
  printf '%s\n' "$row" >> "$JSONL" || { echo "refill-adapter: cannot write jsonl: $JSONL" >&2; return 1; }
}

# Report the child's end to the courier. Best effort (a dead courier must not lose the run's rc),
# so a failure here does not change the exit — the CALLER decides the exit. Used on the normal end
# (section 7) and on post-registration failures (section 5) so a child that has started is ALWAYS
# followed by an end: a started child is never left open without one.
child_end() { # <status> <result>
  timeout 10 "$FLEET" child end --seat "$SEAT_RESOLVED" --session "refill-adapter:$LEASE" --child "$LEASE" \
    --source external --status "$1" --engine "$ENGINE" --task "$TASK" --result "$2" >/dev/null 2>&1 || true
}

# The seat the child is reported under: --seat, else the seat address from the environment, else empty
# (the dry-run path prints <seat> for an empty seat). No fleet call — the relay never reaches the
# courier just to learn its own seat.
SEAT_SRC="${SEAT:-${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}}"
SEAT_RESOLVED="${SEAT_SRC##*/}"
SEAT_FOR_DISPATCH="$SEAT_RESOLVED"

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

ENGINE="$(resolve_engine)"

# ---- 2. dry-run: print what would be done; never call fleet, take no lock, write no jsonl -----------
if [ "$DRY_RUN" -eq 1 ]; then
  SEAT_DISPLAY="${SEAT_RESOLVED:-<seat>}"
  echo "refill-adapter: dry-run task=$TASK lease=$LEASE seat=$SEAT_DISPLAY engine=$ENGINE"
  echo "refill-adapter: dry-run would dispatch: bash $DISPATCH_REFILL --task $TASK --foreground --seat $SEAT_FOR_DISPATCH --repo-root $REPO_ROOT --slots $SLOTS"
  echo "refill-adapter: dry-run would run: $FLEET child start --seat $SEAT_RESOLVED --session refill-adapter:$LEASE --child $LEASE --source external --engine $ENGINE --task $TASK --pid \$\$"
  exit 0
fi

# ---- 3. lock & dedup (fail closed) ------------------------------------------------------------------
# A per-lease lock around [resend-check -> expiry -> child start -> write .started]. Two re-sends
# racing would otherwise both pass the .started check and start the same lease twice. The lock is
# released BEFORE the (long) foreground dispatch in step 6, so a racing re-send sees .started and
# reports already_started instead of blocking for the whole run.
if ! mkdir -p "$LOCK_DIR" 2>/dev/null; then
  echo "refill-adapter: state dir not writable: $LOCK_DIR" >&2
  exit 4
fi
if ! { exec {LOCK_FD}>>"$LOCK_DIR/$LEASE.lock"; } 2>/dev/null; then
  echo "refill-adapter: cannot open lease lock: $LOCK_DIR/$LEASE.lock" >&2
  exit 4
fi
flock -w 30 "$LOCK_FD" 2>/dev/null || { echo "refill-adapter: lease lock unavailable (held or timed out)" >&2; exit 4; }

# A re-sent chat for a lease that already started: report, do not re-dispatch.
if [ -e "$LOCK_DIR/$LEASE.started" ]; then
  append_jsonl "already_started" 0 || { flock -u "$LOCK_FD" 2>/dev/null; { exec {LOCK_FD}>&-; } 2>/dev/null || true; exit 1; }
  echo "already_started"
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 0
fi

# ---- 4. re-check the expiry under the lock ----------------------------------------------------------
now="$(now_ms)"
if [ -n "$EXPIRES_AT" ] && [ "$now" -ge "$EXPIRES_AT" ]; then
  append_jsonl "expired" 3 || true
  echo "lease_expired"
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 3
fi

# ---- 5. register the child with the local courier (uses the adapter's OWN pid: start precedes end) ----
PROC_ST="$(proc_start_time $$)"
timeout 10 "$FLEET" child start --seat "$SEAT_RESOLVED" --session "refill-adapter:$LEASE" --child "$LEASE" \
  --source external --engine "$ENGINE" --task "$TASK" --pid $$ --proc-start-time "$PROC_ST" >/dev/null 2>&1
child_rc=$?
if [ "$child_rc" -ne 0 ]; then
  append_jsonl "start_failed" "$child_rc" || exit 1
  echo "refill-adapter: child start failed (rc $child_rc)" >&2
  exit 5
fi
# Success: the child is REGISTERED. From here on, any failure (marker write, start row) must still
# END that child — a started child is never left open — and must NOT leave a .started marker for a
# lease that never dispatched (or a later re-send would report already_started while dispatch never
# ran). So both failures: child end (failed) + remove the marker + exit non-zero.
if ! printf '%s\n' "$(now_ms)" > "$LOCK_DIR/$LEASE.started" 2>/dev/null; then
  echo "refill-adapter: cannot write .started" >&2
  child_end failed "cannot write .started"
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 4
fi
append_jsonl "start" 0 || {
  echo "refill-adapter: cannot write the start row; ending the child and clearing the marker" >&2
  child_end failed "telemetry start row failed"
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 1
}
# Release the lock before the (long) foreground dispatch: a racing re-send now sees .started.
flock -u "$LOCK_FD" 2>/dev/null
{ exec {LOCK_FD}>&-; } 2>/dev/null || true

# ---- 6. run the leased ticket in the foreground (only this ticket; wait for ticket-run) --------------
timeout "$TTL" bash "$DISPATCH_REFILL" --task "$TASK" --foreground \
  --seat "$SEAT_FOR_DISPATCH" --repo-root "$REPO_ROOT" --slots "$SLOTS"
dispatch_rc=$?

# ---- 7. report the end regardless of the dispatch result ----------------------------------------------
case "$dispatch_rc" in
  0)   end_status=ok ;;
  124) end_status=timeout ;;
  *)   end_status=failed ;;
esac
child_end "$end_status" "refill rc=$dispatch_rc"
append_jsonl "end" "$dispatch_rc" || exit 1
exit "$dispatch_rc"
