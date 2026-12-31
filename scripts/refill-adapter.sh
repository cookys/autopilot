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
#   4. under the lock, re-check the expiry (now ≥ expiry → exit 3 lease_expired), then resolve the
#      claim version from `fleet task show <id> --json` (REFILL_CLAIM_REVISION overrides): a failed
#      show (jsonl step=show_failed) or a malformed JSON show (jsonl step=show_invalid) refuses
#      the lease with exit 4 BEFORE the child is registered and BEFORE .started is written, so a
#      re-send of the same lease retries cleanly instead of reporting already_started. An EMPTY
#      revision is not a refusal: the version falls back to the ticket digest key (refill-claim.sh's
#      --revision "" fallback), so a hub that carries no revision still dispatches. task.version
#      is the fleet admit dedup key (free text), never a claim key.
#   5. under the lock, `fleet child start ... --pid $$ --proc-start-time <field 22 of /proc/$$/stat>`.
#      Failure → jsonl step=start_failed, exit 5, no .started, nothing launched. Success → write .started.
#      The adapter's OWN pid is used, so start always precedes end (no wait loop).
#   6. run the leased ticket in the FOREGROUND through scripts/dispatch-refill.sh --task <id>
#      --foreground --repo-root <resolved> (that flag makes dispatch-refill process ONLY this
#      ticket — same eligibility + capacity checks — and wait for ticket-run, returning its rc).
#      The call is wrapped in `timeout <TTL>` (default 4h, $REFILL_ADAPTER_TIMEOUT, parsed base-10).
#      <resolved> is the TICKET'S repo (plan v6 機制 5 / v3 修訂 5: never the script's own checkout
#      by default), resolved in step 2c BEFORE the lock: `fleet task show <id> --json` repo fields
#      (repo_root / repo / repo_path / cwd, absolute paths only) → else the seat map
#      <state>/refill-sweep-seats.tsv (seat member → repo) → else the seat's own checkout
#      (`fleet peers --json` cwd for the seat member) → else the script's own repo as the last
#      resort. Every candidate must be an absolute path that IS a git checkout; when none verifies
#      the ticket is refused BEFORE any child is registered and BEFORE any marker is written:
#      jsonl step=repo_unresolved rc=6, exit 6 — a re-send of the same lease retries cleanly
#      (補位). --repo-root DIR overrides the whole resolution (explicit wins; tests use it).
#   7. regardless of 6's result, `fleet child end ...` with the result (rc 0 → ok, 124 → timeout,
#      else error — the fleet enum is ok|error|killed|timeout), append one jsonl row, and the
#      adapter exits with 6's rc. A jsonl write failure exits non-0. Every end is a RECEIPT: the
#      child end call is retried (CHILD_END_ATTEMPTS, default 2) and its rc verified — a refused
#      end keeps the lease held on the courier (its own TTL reclaims it; the adapter never
#      fabricates a release) and says so on stderr, so a run is never reported ended when the
#      courier refused. The lock + .started lifecycle: .started is written ONLY after child start
#      and cleared on every path that leaves the lease without a COMPLETED dispatch — the
#      post-start failures (marker write, start row) and a refused claim clear it under the lock
#      (the lease lock is HELD THROUGH the claim acquire, so the refusal cleanup — end the child,
#      remove .started, record claim_refused — all happens before the unlock and a concurrent
#      same-lease re-send can never see .started for a lease that refused), and a dispatch that
#      does not end ok (a slots-full pinned refusal, a failed run) clears it right after the end
#      is reported — so the lease slot is free for the next 補位 and a re-send never reports
#      already_started for a lease that never completed.
#
# Every step appends one JSON row {at, task, lease, step, rc} to <state>/refill-adapter.jsonl (kept at
# its historic location). The lock + .started flags live under <state>/refill-adapter/.
#
# USAGE:
#   bash scripts/refill-adapter.sh --task <26-id> --lease <lease_id> [--seat <member>] [--expires-at <ms>] [--repo-root DIR] [--dry-run]
#   bash scripts/refill-adapter.sh --from-chat "<whole chat text>" [--seat <member>] [--repo-root DIR] [--dry-run]
#
#   --from-chat   parse the 26-id, the lease_id and the expiry (13-digit epoch ms) out of the chat;
#                 a missing or malformed field is exit 2 with one line on stderr.
#   --expires-at  the lease expiry in epoch ms (default: taken from the chat, or none).
#   --repo-root   the ticket's checkout (v3 修訂 5: the ticket's repo, verified per ticket, not
#                 the script's own). Overrides the task-show → seat-map → own-repo resolution.
#   --dry-run     parse + validation, then print the dispatch and child-start commands and exit 0;
#                 it launches nothing, calls fleet nothing, writes no jsonl, takes no lock.
#
# EXIT: 0 dispatched (or already_started); 2 usage/parse failure; 3 lease_expired; 4 lock/state dir
# unwritable (fail closed); 5 child start failed; 6 the ticket's repo could not be resolved/verified;
# otherwise the dispatch-refill rc (step 6).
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
# The script's OWN checkout — the LAST-resort repo only (v3 修訂 5: the ticket's repo is resolved
# per ticket in step 2c, from the ticket's show / the seat map / the seat's peers cwd; the seat
# map file the sweep writes).
OWN_REPO="$(cd "$SELF_DIR/.." && pwd)"
SEATS_MAP="$STATE_DIR/refill-sweep-seats.tsv"
SLOTS="${AUTOPILOT_REFILL_SLOTS:-8}"
TTL="${REFILL_ADAPTER_TIMEOUT:-14400}"
TASK_RE='^[0-9A-HJKMNP-TV-Z]{26}$'

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/refill-adapter.sh --task <26-id> --lease <lease_id> [--seat <member>] [--expires-at <ms>] [--repo-root DIR] [--dry-run]
       bash scripts/refill-adapter.sh --from-chat "<whole chat text>" [--seat <member>] [--repo-root DIR] [--dry-run]
EOF
  exit 2
}

TASK="" ; LEASE="" ; SEAT="" ; EXPIRES_AT="" ; FROM_CHAT="" ; DRY_RUN=0 ; REPO_OVERRIDE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --task)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; TASK="$2"; shift 2 ;;
    --lease)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; LEASE="$2"; shift 2 ;;
    --seat)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SEAT="$2"; shift 2 ;;
    --expires-at)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; EXPIRES_AT="$2"; shift 2 ;;
    --from-chat)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FROM_CHAT="$2"; shift 2 ;;
    --repo-root)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_OVERRIDE="$2"; shift 2 ;;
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

# Report the child's end to the courier — a RECEIPT, not best effort (plan v4/v5: 回報 error、核對回執、
# 確實放掉租約並補位). The fleet enum is ok|error|killed|timeout; every non-clean dispatch reports
# `error`. The call is retried once and its answer VERIFIED: rc 0 counts as acknowledged (the
# shipped CLI prints its verdict on success), anything else is a refused end — the lease stays
# held on the courier (its own reclaim/TTL expires it; the adapter never fabricates a release)
# and one stderr line says the receipt was not verified. The CALLER decides the exit either way:
# a dead courier must not lose the run's rc. Used on the normal end (section 7) and on
# post-registration failures (section 5's marker-write / start-row paths) so a child that has
# started is ALWAYS followed by an
# end: a started child is never left open without one.
CHILD_END_ATTEMPTS=2
child_end() { # <status> <result>
  local attempt=1 out rc
  while [ "$attempt" -le "$CHILD_END_ATTEMPTS" ]; do
    out="$(timeout 10 "$FLEET" child end --seat "$SEAT_RESOLVED" --session "refill-adapter:$LEASE" --child "$LEASE" \
      --source external --status "$1" --engine "$ENGINE" --task "$TASK" --result "$2" 2>&1)" && rc=0 || rc=$?
    [ "$rc" -eq 0 ] && return 0
    attempt=$((attempt + 1))
  done
  echo "refill-adapter: child end receipt not verified (lease $LEASE status $1): the courier kept the lease; its TTL reclaims it" >&2
  return 1
}

# The seat the child is reported under: --seat, else the seat address from the environment, else empty
# (the dry-run path prints <seat> for an empty seat). No fleet call — the relay never reaches the
# courier just to learn its own seat.
SEAT_SRC="${SEAT:-${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}}"
SEAT_RESOLVED="${SEAT_SRC##*/}"
SEAT_FOR_DISPATCH="$SEAT_SRC"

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

# ---- 1b. the TICKET's repo (v3 修訂 5 / 機制 5): resolved per ticket, never assumed to be this script's
# own checkout (the helpers are defined here; the CALL is step 2c, before the lock and before any
# child is registered). Order: --repo-root (explicit override, verified) → `fleet task show <id> --json`
# repo fields → the sweep's seat map (<state>/refill-sweep-seats.tsv, seat member → repo) → the
# script's own repo as the last resort. Every candidate must be an absolute path that IS a git
# checkout (`git -C <dir> rev-parse --git-dir`); a wrong-repo dispatch would run the ticket against
# the wrong origin/develop, so an unresolved/invalid repo is a refusal (exit 6), never a guess.
repo_is_git() { [ -n "$1" ] && [ -d "$1" ] && git -C "$1" rev-parse --git-dir >/dev/null 2>&1; }

resolve_ticket_repo() { # -> echoes the repo on success, nothing on failure
  # Both fallback maps key on the BARE member: the seat map's first column and peers[].member.
  # Take the last address segment here so a full seat address (ns/box/member) can never miss
  # both lookups and fall through to the script's own checkout (review round 1).
  local candidate="" seat_member="${SEAT_RESOLVED##*/}"
  if [ -n "$REPO_OVERRIDE" ]; then
    repo_is_git "$REPO_OVERRIDE" || return 1
    printf '%s' "$REPO_OVERRIDE"; return 0
  fi
  # 1. the ticket's own show: the repo fields the fleet carries, first absolute path wins.
  local raw=""
  raw="$(timeout 20 "$FLEET" task show "$TASK" --json 2>/dev/null)" || raw=""
  candidate="$(printf '%s' "$raw" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const start = s.indexOf("{"); const end = s.lastIndexOf("}");
      if (start === -1 || end <= start) process.exit(0);
      let j; try { j = JSON.parse(s.slice(start, end + 1)); } catch { process.exit(0); }
      const task = j && j.task && typeof j.task === "object" ? j.task : j;
      if (!task || typeof task !== "object") process.exit(0);
      for (const key of ["repo_root", "repo", "repo_path", "cwd"]) {
        const v = task[key];
        if (typeof v === "string" && v.startsWith("/")) { process.stdout.write(v); process.exit(0); }
      }
      process.exit(0);
    });' 2>/dev/null)" || candidate=""
  if repo_is_git "$candidate"; then printf '%s' "$candidate"; return 0; fi
  # 2. the sweep's seat map: this seat's member (last segment of the address) → its mapped repo.
  if [ -n "$SEAT_RESOLVED" ] && [ -f "$SEATS_MAP" ]; then
    candidate="$(awk -F '\t' -v member="$seat_member" '$1 == member {print $2; exit}' "$SEATS_MAP" 2>/dev/null)" || candidate=""
    if repo_is_git "$candidate"; then printf '%s' "$candidate"; return 0; fi
  fi
  # 3. the seat's OWN checkout (v3 修訂 5, the 靜止的席 clause): `fleet peers --json` cwd for this
  #    seat's member — the machine the seat runs on is this machine, and its working copy is the
  #    seat's repo even when the adapter script lives in another checkout. Verified like every
  #    other candidate.
  if [ -n "$SEAT_RESOLVED" ]; then
    raw="$(timeout 20 "$FLEET" peers --json 2>/dev/null)" || raw=""
    candidate="$(printf '%s' "$raw" | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        try {
          const parsed = JSON.parse(s); const rows = Array.isArray(parsed) ? parsed : parsed.members;
          if (Array.isArray(rows)) {
            const row = rows.find(r => r && r.member === process.argv[1]);
            if (row && typeof row.cwd === "string" && row.cwd.startsWith("/")) process.stdout.write(row.cwd);
          }
        } catch {}
      });' "$seat_member" 2>/dev/null)" || candidate=""
    if repo_is_git "$candidate"; then printf '%s' "$candidate"; return 0; fi
  fi
  # 4. last resort: the script's own checkout. Verified like every other candidate.
  repo_is_git "$OWN_REPO" && { printf '%s' "$OWN_REPO"; return 0; }
  return 1
}

# ---- 2. dry-run: print what would be done; never call fleet, take no lock, write no jsonl -----------
if [ "$DRY_RUN" -eq 1 ]; then
  SEAT_DISPLAY="${SEAT_RESOLVED:-<seat>}"
  REPO_DISPLAY="$REPO_OVERRIDE"
  if [ -z "$REPO_DISPLAY" ]; then REPO_DISPLAY="$OWN_REPO (fallback: the ticket's repo is resolved per ticket at run time)"; fi
  echo "refill-adapter: dry-run task=$TASK lease=$LEASE seat=$SEAT_DISPLAY engine=$ENGINE"
  echo "refill-adapter: dry-run would dispatch: bash $DISPATCH_REFILL --task $TASK --foreground --seat $SEAT_FOR_DISPATCH --repo-root <ticket repo: ${REPO_DISPLAY}> --slots $SLOTS"
  echo "refill-adapter: dry-run would run: $FLEET child start --seat $SEAT_RESOLVED --session refill-adapter:$LEASE --child $LEASE --source external --engine $ENGINE --task $TASK --pid \$\$"
  exit 0
fi

# ---- 2b. the state dir must be writable BEFORE any fleet traffic (fail closed, exit 4) ----------------
# Section 3 re-checks this; the probe here is for ORDER: an unwritable state dir must fail closed
# before the resolver talks to fleet at all (a run that cannot be recorded must not act), and the
# repo-unresolved refusal below must be able to record its jsonl row.
if ! mkdir -p "$LOCK_DIR" 2>/dev/null; then
  echo "refill-adapter: state dir not writable: $LOCK_DIR" >&2
  exit 4
fi

# ---- 2c. the ticket's repo, verified per ticket (v3 修訂 5 / 機制 5) ----------------------------------
# Resolution is read-only fleet traffic and runs BEFORE the lock and the child start (helpers: 1b):
# an unresolved repo refuses the lease with jsonl step=repo_unresolved rc=6 and exit 6 — no child
# is ever registered and no .started marker exists, so a re-send of the same lease retries cleanly
# (補位) and nothing is left open on the courier. A wrong-repo dispatch would run the ticket against
# the wrong origin/develop, so this is a refusal, never a guess.
TICKET_REPO="$(resolve_ticket_repo)"
if [ -z "$TICKET_REPO" ]; then
  echo "refill-adapter: the ticket's repo could not be resolved or verified (task $TASK): nothing dispatched" >&2
  append_jsonl "repo_unresolved" 6 || true
  exit 6
fi

# ---- 3. lock & dedup (fail closed) ------------------------------------------------------------------
# A per-lease lock around [resend-check -> expiry -> child start -> write .started -> claim acquire].
# Two re-sends racing would otherwise both pass the .started check and start the same lease twice.
# The lock is HELD THROUGH the claim acquire in step 6 so a refused claim's cleanup (end the child,
# remove .started, record claim_refused) happens under the lock; it is released once the claim is
# held, BEFORE the (long) foreground dispatch, so a racing re-send sees .started and reports
# already_started instead of blocking for the whole run.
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

# ---- 4. re-check the expiry, then the ticket revision under the lock -----------------------------------
# The task-show lookup runs BEFORE child start and BEFORE .started is written: a failed or
# malformed show refuses the lease (exit 4) with nothing registered and no marker left, so the
# courier's re-send retries cleanly instead of a later re-send hitting already_started and
# reporting a dispatch that never validated. ticket-run.sh reads the same field from the same
# show (one version key for sweep, dispatch, adapter, and ticket-run).
now="$(now_ms)"
if [ -n "$EXPIRES_AT" ] && [ "$now" -ge "$EXPIRES_AT" ]; then
  append_jsonl "expired" 3 || true
  echo "lease_expired"
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 3
fi

CLAIM_SH="${REFILL_ADAPTER_CLAIM_SH:-$SELF_DIR/refill-claim.sh}"
claim_rev="${REFILL_CLAIM_REVISION:-}"
if [ -z "$claim_rev" ]; then
  claim_json="$(timeout 20 "$FLEET" task show "$TASK" --json 2>/dev/null)" || {
    echo "refill-adapter: task show failed" >&2
    append_jsonl "show_failed" 4 || true
    flock -u "$LOCK_FD" 2>/dev/null
    { exec {LOCK_FD}>&-; } 2>/dev/null || true
    exit 4
  }
  claim_rev="$(printf '%s' "$claim_json" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let o; try { o = JSON.parse(s); } catch { process.exit(1); }
      if (!o || typeof o !== "object" || Array.isArray(o)) process.exit(1);
      // task.version is the fleet admit dedup key (free text), NOT a revision: only the
      // revision fields are claim keys, so a version with spaces can never reach the
      // version grammar and fail the ticket.
      const rev = [o.task?.revision, o.revision].find(v => typeof v === "string" && v !== "") || "";
      process.stdout.write(rev);
    });')" || {
    echo "refill-adapter: invalid task JSON" >&2
    append_jsonl "show_invalid" 4 || true
    flock -u "$LOCK_FD" 2>/dev/null
    { exec {LOCK_FD}>&-; } 2>/dev/null || true
    exit 4
  }
  # An EMPTY parsed revision (the hub's show row carries no revision field — task.version is
  # the admit dedup key and is never a claim key) is NOT a refusal: claim_rev stays empty and
  # the version call below falls back to the digest key —
  # refill-claim.sh derives a stable version from the ticket id alone (first 32 hex of sha256)
  # when --revision is empty, so the hub-less fleet dispatches as usual. A failed show and
  # malformed JSON above still exit 4 before any child start.
fi
claim_ver="$(bash "$CLAIM_SH" version --ticket "$TASK" --revision "$claim_rev")" || {
  echo "refill-adapter: claim version failed; not dispatching" >&2
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 4
}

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
# END that child with --status error and a VERIFIED receipt (plan v4/v5: 回報 error、核對回執), and
# must NOT leave a .started marker for a lease that never dispatched (or a later re-send would
# report already_started while dispatch never ran — 補位 would be blocked). So every path below:
# child end error + remove the marker + exit non-zero. The marker is removed under the lock the
# caller still holds; the lock is released on every exit. (The repo refusal is step 2c — BEFORE
# the child is registered: it ends nothing because it started nothing.)
if ! printf '%s\n' "$(now_ms)" > "$LOCK_DIR/$LEASE.started" 2>/dev/null; then
  echo "refill-adapter: cannot write .started" >&2
  child_end error "cannot write .started" || true
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 4
fi
append_jsonl "start" 0 || {
  echo "refill-adapter: cannot write the start row; ending the child and clearing the marker" >&2
  child_end error "telemetry start row failed" || true
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit 1
}
# The ticket's repo was already resolved and verified in step 2c, and the claim version was
# resolved under the lock in step 4. The lease lock is HELD THROUGH the claim acquire below: a
# refused claim must end the child, clear .started and record claim_refused under the SAME lock,
# or a concurrent same-lease re-send would see .started and exit 0 already_started while this
# attempt refused and never dispatched (the courier's 補位 would be blocked). Once the claim is
# held, the lock is RELEASED before the (long) foreground dispatch — a racing re-send then sees
# .started and reports already_started instead of blocking for the whole run.
claim_rc=0
claim_token="$(bash "$CLAIM_SH" acquire --ticket "$TASK" --version "$claim_ver" --seat "${SEAT_RESOLVED:-courier}" --run "courier:${LEASE}" --executor "$$" --ttl 600)" || claim_rc=$?
if [ "$claim_rc" -ne 0 ]; then
  echo "refill-adapter: claim refused rc=$claim_rc; not dispatching" >&2
  child_end error "claim refused rc=$claim_rc" || true
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
  append_jsonl "claim_refused" "$claim_rc" || exit 1
  flock -u "$LOCK_FD" 2>/dev/null
  { exec {LOCK_FD}>&-; } 2>/dev/null || true
  exit "$claim_rc"
fi
flock -u "$LOCK_FD" 2>/dev/null
{ exec {LOCK_FD}>&-; } 2>/dev/null || true

# ---- 6. run the leased ticket -------------------------------------------------------------
# The courier entry no longer starts a ticket that the sweep's claim would refuse.
# Same helper as refill-sweep / dispatch-ticket / ticket-run: one executor per
# (ticket, version). Unreadable store, a live executor, or unknown liveness
# skips dispatch-refill entirely. The claim version was resolved in step 4, BEFORE
# the child was registered, and the acquire ran above UNDER THE LEASE LOCK: a
# refused claim ends the child (error) and removes the .started marker before the
# unlock, so the lease slot stays free for the next 補位 instead of every re-send
# reporting already_started for a dispatch that never started.
# dispatch-refill reads the seat's queue with `fleet tasks --assignee`, which refuses a bare member
# name; the marked ticket then looked unmarked (no_refill_optin). Hand it the full address.
seat_env="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"
if [ -n "$SEAT_SRC" ] && [ "$SEAT_SRC" = "$SEAT_RESOLVED" ]; then
  if [[ "$seat_env" =~ ^[^/]+/[^/]+/([^/]+)$ ]] && [ "${BASH_REMATCH[1]}" = "$SEAT_SRC" ]; then
    SEAT_FOR_DISPATCH="$seat_env"
  else
    whoami_json="$(timeout 10 "$FLEET" whoami --json 2>/dev/null)" || whoami_json=""
    seat_host="$(printf '%s' "$whoami_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(j.namespace&&j.courier)process.stdout.write(j.namespace+"/"+j.courier)}catch{}})' 2>/dev/null)" || seat_host=""
    [ -z "$seat_host" ] || SEAT_FOR_DISPATCH="$seat_host/$SEAT_SRC"
  fi
fi
export REFILL_CLAIM_TOKEN="$claim_token" AUTOPILOT_TICKET_VERSION="$claim_ver"
timeout "$TTL" bash "$DISPATCH_REFILL" --task "$TASK" --foreground \
  --seat "$SEAT_FOR_DISPATCH" --repo-root "$TICKET_REPO" --slots "$SLOTS"
dispatch_rc=$?
rel_outcome=failed
[ "$dispatch_rc" -eq 0 ] && rel_outcome=complete
bash "$CLAIM_SH" release --ticket "$TASK" --version "$claim_ver" --token "$claim_token" --outcome "$rel_outcome" >/dev/null || \
  echo "refill-adapter: warn: claim release failed task=$TASK" >&2

# ---- 7. report the end regardless of the dispatch result ----------------------------------------------
# The fleet child-end enum is ok|error|killed|timeout: every non-clean result is `error` (a
# slots-full pinned refusal, a failed run, an undecidable eligibility — all land here). The end is
# a receipt (child_end verifies it and reports an unverified one on stderr); the run's own rc is
# the adapter's exit either way.
case "$dispatch_rc" in
  0)   end_status=ok ;;
  124) end_status=timeout ;;
  *)   end_status=error ;;
esac
child_end "$end_status" "refill rc=$dispatch_rc" || true
if [ "$dispatch_rc" -ne 0 ]; then
  # 租約釋放 + 補位 (plan v4/v5): the dispatch did not end ok — a slots-full pinned refusal, a
  # failed run, an undecidable eligibility — so the ticket was NOT consumed by this lease. Free
  # the lease slot: a re-send of the same lease retries instead of reporting already_started for
  # a run that never completed (a NEW lease would dispatch regardless; the per-ticket digest
  # lock, if a dying run still holds it, refuses the retry — the ticket is never double-run).
  # Best effort: the lease lock is already released and the courier re-decides the ticket either way.
  rm -f "$LOCK_DIR/$LEASE.started" 2>/dev/null || true
fi
append_jsonl "end" "$dispatch_rc" || exit 1
exit "$dispatch_rc"
