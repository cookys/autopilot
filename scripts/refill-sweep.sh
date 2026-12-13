#!/usr/bin/env bash
# refill-sweep.sh — the resident refill: every run, walk this courier's seats and top each one's
# local-engine lanes back up to the cap, so a seat with ZERO running dispatches still gets work.
#
# WHY: dispatch-refill.sh runs only from dispatch-hetero.sh's finished-row hook, i.e. when one of
# that seat's lanes ENDS. A seat that never dispatched has no finished row, so the hook never
# fires and its queue sits untouched until someone notices. This sweep drops the dependency on
# "a lane just ended": a systemd user timer (scripts/systemd/autopilot-refill-sweep.{service,
# timer}, OnUnitActiveSec=3min) calls it every 3 minutes for every seat, whatever their state.
#
# USAGE:
#   bash scripts/refill-sweep.sh [--repo-root DIR] [--dry-run] [--json] [--max-per-seat N]
#
#   --repo-root     each dispatch-refill.sh --repo-root (default: this script's repo, which is
#                   what dispatch-refill.sh answers "already dispatched" from).
#   --dry-run       list what each seat WOULD get; call no dispatch-refill.sh, write no state row.
#   --json          print each seat's row on stdout (a dry run prints whether or not this is set).
#   --max-per-seat  the loop ceiling, a cap on this sweep's own iterations per seat (default:
#                   $AUTOPILOT_REFILL_PER_SEAT, else 8). The FILL TARGET stays
#                   AUTOPILOT_REFILL_PER_SEAT: the loop stops at the target, at the ceiling, or
#                   when dispatch-refill.sh says none / slots full — whichever comes first.
#
# SEATS — `fleet directory --local` (the LOCAL registry; `--json` is refused by that subcommand):
#   one line per seat, `<member> kind=... state=... project=... ...`; only `state=live` rows are
#   filled (an offline seat has nobody to dispatch to), first whitespace token is the member.
#   A trailing line `(--local: this courier's members only; ...)` and the `local members:` block
#   are not seats; both are dropped.
#   The address handed to dispatch-refill.sh is `namespace/courier/member`, from `fleet whoami`.
#   `whoami` prints several member addresses and more than one is live, so the member is matched
#   against those; an address that matches nothing is left bare, which is the form
#   dispatch-refill.sh resolves through the member form of the list, not a guessed address.
#   A directory that cannot be read, or that lists no live seat, is one stderr line and exit 3:
#   never a silently empty sweep, which looks exactly like "nothing to do".
#
# BOARD KEY — `local-dispatch-board.js` takes seats[]'s `seat` from the ledger row, so the same
#   seat can appear under its full address, its bare member, or `host:<host>`. The count for a
#   seat is therefore the SUM of every board row whose seat is this seat's full address or its
#   bare member; a row for some other seat never contributes. Summing, not matching one key, is
#   what keeps a seat at 0 when its ledger rows carry the other form — reading 0 for a seat that
#   is in fact full would over-dispatch, the failure this sweep is most expensive to cause.
#
# PER SEAT:
#   1. running = that seat's local-engine lanes still in flight, from `local-dispatch-board.js
#      --json` (seats[].running_local; the TOTAL row is never read as a seat's own count). A
#      seat absent from the board is 0 — the case this sweep exists for.
#   2. while running < AUTOPILOT_REFILL_PER_SEAT and the ceiling is not reached:
#      `dispatch-refill.sh --seat <address> --repo-root <root>`. Stop when it prints
#      `refill: none` or `refill: slots full`, on any non-zero exit (a hard error there — an
#      unusable fleet lock, a bad cap — retried 8 times is 8 failures, not 8 attempts), or on an
#      answer the contract does not describe.
#   3. after each dispatch `running` is re-read from the board, never only incremented: the
#      dispatch is detached and the ledger lags it, so a re-read alone would loop the full
#      ceiling before the start row lands. The loop therefore stops on the LATER of the two —
#      the board's own count, or the number this sweep already started. A board re-read that
#      fails falls back to the counter, or the loop could not end at all.
#
# STATE ROW — one JSON line per seat appended to ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/
# refill-sweep.jsonl (AUTOPILOT_STATE_DIR overrides the directory wholesale):
#   {at, seat, running, started, startable, reasons}
#   running   in flight when the seat was measured (after the fill, so it reads at the target).
#   started   dispatches THIS sweep started for that seat.
#   startable tickets the seat could still be given: the ones dispatch-refill's own pick would
#             take (open/accepted, waiting_on empty, no `Fleet-Task:` trailer on origin/develop),
#             or 0 when the queue could not be read.
#   reasons   one {id, reason} per ticket the seat holds that is NOT dispatchable, in
#             dispatch-refill's own vocabulary: waiting_on / merged / claim_held / slots_full /
#             queue_unreadable / refill_exit_<n> / none. `none` is the seat-level answer (no
#             startable ticket left) and `refill_exit_<n>` a hard error from one call, so a
#             ticket-level reason never masquerades as a sweep-wide verdict. A queue that could
#             not be read gives {id:"-", reason:"queue_unreadable"} and startable 0 — the reason
#             is the sweep's own, never a guess about a ticket.
#   The reason list re-derives dispatch-refill's filter (same waiting_on test, same merged
#   checker, same target ref) for the REPORT only; nothing here reads it to decide a dispatch.
#
# SINGLE INSTANCE — one `flock -n` on <state dir>/refill-sweep.lock for the whole run. A second
# concurrent sweep exits 0 printing `refill-sweep: already running`: a 3-minute timer whose
# sweep outran its interval is normal, and a non-zero every 3 minutes reads as a broken unit.
#
# TEST SEAMS (env):
#   AUTOPILOT_HOME / AUTOPILOT_STATE_DIR   where the state row and the lock go
#   AUTOPILOT_FLEET_BIN / FLEET_BIN        the fleet binary (default fleet)
#   REFILL_SWEEP_BOARD_JS                  the board script (default <repo>/scripts/local-dispatch-board.js)
#   REFILL_SWEEP_REFILL_SH                 dispatch-refill.sh (default <repo>/scripts/dispatch-refill.sh)
#   REFILL_SWEEP_CHECK_MERGED_JS           the merged checker (default <repo>/scripts/check-fleet-task-merged.js)
#   AUTOPILOT_REFILL_PER_SEAT              the fill target and the loop ceiling (default 8)
#   AUTOPILOT_REFILL_SLOTS                 each dispatch-refill.sh --slots (unset = that script's own default)
#
# EXIT: 0 sweep done (the already-running case included); 2 usage; 3 the fleet directory could not
# be read or lists no live seat. One seat failing never fails the sweep: its row says what
# happened and the walk goes on.
#
# RULES: never reads credentials or transcripts; never fetches; every external command carries
# a timeout.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
BOARD_JS="${REFILL_SWEEP_BOARD_JS:-$SELF_DIR/local-dispatch-board.js}"
REFILL_SH="${REFILL_SWEEP_REFILL_SH:-$SELF_DIR/dispatch-refill.sh}"
CHECK_MERGED_JS="${REFILL_SWEEP_CHECK_MERGED_JS:-$SELF_DIR/check-fleet-task-merged.js}"
PER_SEAT_DEFAULT=8
PER_SEAT="${AUTOPILOT_REFILL_PER_SEAT:-$PER_SEAT_DEFAULT}"

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/refill-sweep.sh [--repo-root DIR] [--dry-run] [--json] [--max-per-seat N]
EOF
  exit 2
}

REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
DRY_RUN=0
JSON_OUT=0
MAX_PER_SEAT="$PER_SEAT"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo-root)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --dry-run)      DRY_RUN=1; shift ;;
    --json)         JSON_OUT=1; shift ;;
    --max-per-seat) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; MAX_PER_SEAT="$2"; shift 2 ;;
    -h|--help)      usage ;;
    *) echo "refill-sweep: unknown argument: $1" >&2; usage ;;
  esac
done
[ -d "$REPO_ROOT" ] || { echo "refill-sweep: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
# A non-integer target would make every arithmetic comparison below fail open or closed at random.
case "$PER_SEAT" in
  ''|*[!0-9]*) echo "refill-sweep: AUTOPILOT_REFILL_PER_SEAT must be a non-negative integer, got: $PER_SEAT" >&2; exit 2 ;;
esac
case "$MAX_PER_SEAT" in
  ''|*[!0-9]*) echo "refill-sweep: --max-per-seat must be a non-negative integer, got: $MAX_PER_SEAT" >&2; exit 2 ;;
esac

# The state directory: AUTOPILOT_HOME's state/ is the contract's path; AUTOPILOT_STATE_DIR (what
# lib/state-dir.js resolves) overrides it wholesale.
state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
state_file="$state_dir/refill-sweep.jsonl"
lock_file="$state_dir/refill-sweep.lock"

# ---- the single-instance lock -------------------------------------------------------------------------------------
# Non-blocking, and a held lock is NOT a failure (see header). A directory that cannot be made,
# or no `flock` at all, IS: two sweeps without the lock dispatch the same queue at once.
if ! mkdir -p "$state_dir" 2>/dev/null; then
  echo "refill-sweep: cannot create state dir: $state_dir" >&2
  exit 1
fi
if ! command -v flock >/dev/null 2>&1; then
  echo "refill-sweep: flock not on PATH; refusing to run without the single-instance lock" >&2
  exit 1
fi
exec 9>"$lock_file" || { echo "refill-sweep: cannot open lock file: $lock_file" >&2; exit 1; }
if ! flock -n 9; then
  echo "refill-sweep: already running"
  exit 0
fi

# ---- 1. the seats of this courier ----------------------------------------------------------------------------------
# `fleet directory --local` reads the LOCAL registry, so a courier outage does not empty the sweep.
dir_rc=0
dir_text="$(timeout 20 "$FLEET" directory --local 2>/dev/null)" || dir_rc=$?
if [ "$dir_rc" -ne 0 ]; then
  echo "refill-sweep: fleet directory --local unreadable; nothing swept" >&2
  exit 3
fi

# Each seat's address, from `fleet whoami`. A whoami that does not answer leaves every seat at its
# bare member form rather than inventing a namespace.
whoami_rc=0
whoami_text="$(timeout 20 "$FLEET" whoami 2>/dev/null)" || whoami_rc=$?
if [ "$whoami_rc" -ne 0 ]; then whoami_text=""; fi

# The bare member is the safe fallback, and whoami alone cannot say which address a directory
# member has: it prints one `address:` line for this CLI's own identity plus a `local members:`
# list of the courier's members, several of which are the live seats here. The address is taken
# from whoami only when whoami names this member; qualifying a member it never named would
# dispatch to a seat that was never measured.
# The list is indented in whoami's output and each line carries the full address as its FIRST
# token, so the match is on that token's last segment: a whole-line compare would depend on the
# indentation, a first-token equality would compare an address to a member, and a last-field
# compare would match the field after the address. A member whoami does not list keeps its bare
# form — dispatch-refill.sh resolves that through the member form of the list, and qualifying it
# here would dispatch to a seat that was never measured.
member_address() { # <member> -> that member's address from whoami, or the bare member
  local addr=""
  if [ -n "$whoami_text" ]; then
    addr="$(printf '%s\n' "$whoami_text" \
      | awk -v want="$1" '{ n = split($1, p, "/"); if (n == 3 && p[3] == want) { print $1; exit } }')"
  fi
  # Only an ns/courier/member token is an address. Anything else (an empty match, a bare token,
  # a two-part string) is not one, and the member's own form is what dispatch-refill.sh resolves.
  case "$addr" in
    */*/*) printf '%s' "$addr" ;;
    *)     printf '%s' "$1" ;;
  esac
}

# Live seats only, de-duplicated, sorted. The member must be a usable address component: a
# token that is not one is skipped rather than turned into a malformed fleet address. The
# directory's own trailing `(--local: ...)` note opens with `(`, which that check rejects.
seats="$(printf '%s\n' "$dir_text" | awk '
  {
    member = $1
    if (member == "") next
    live = 0
    for (i = 2; i <= NF; i++) if ($i == "state=live") live = 1
    if (!live) next
    if (member !~ /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/) next
    if (seen[member]++) next
    print member
  }' | sort)"

if [ -z "$seats" ]; then
  echo "refill-sweep: fleet directory lists no live seat; nothing swept" >&2
  exit 3
fi

# ---- 2. the board: local lanes in flight per seat --------------------------------------------------------------------
# ONE read for the whole sweep, so the sweep and an operator looking at the board cannot disagree
# about what "running" means. A failed read makes every seat 0, which would over-fill: one stderr
# line, never silence.
board_rc=0
board_json="$(timeout 30 node "$BOARD_JS" --json 2>/dev/null)" || board_rc=$?
if [ "$board_rc" -ne 0 ] || [ -z "$board_json" ]; then
  echo "refill-sweep: warn: the board read failed; every seat counts 0 running" >&2
  board_json=""
fi

# <full address or member> -> that seat's running_local, summed over every board row that names it
# by either form (see BOARD KEY above), or 0 when no row matches, the board is unreadable, or the
# row is malformed. The TOTAL row is a seat name of its own in seats[] and is never matched.
running_of() {
  [ -n "$board_json" ] || { printf '0'; return 0; }
  printf '%s' "$board_json" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let doc; try { doc = JSON.parse(s); } catch { process.stdout.write("0"); return; }
      if (!doc || !Array.isArray(doc.seats)) { process.stdout.write("0"); return; }
      const full = process.argv[1];
      const bare = full.slice(full.lastIndexOf("/") + 1);
      let sum = 0;
      for (const row of doc.seats) {
        if (!row || typeof row.seat !== "string") continue;
        if (row.seat !== full && row.seat !== bare) continue;
        const n = Number(row.running_local);
        if (Number.isFinite(n) && n >= 0) sum += Math.floor(n);
      }
      process.stdout.write(String(sum));
    });' "$1" 2>/dev/null || printf '0'
}

# ---- 3. the seat's tickets -------------------------------------------------------------------------------------------
# One node pass: every open/accepted ticket split into what dispatch-refill's pick would take and
# what it would not. <id>\t<title>\n per line on stream 1, a JSON array of {id, reason} on stream 2.
# Stream 2 is empty only for a queue this could not read; the caller turns that into the
# queue_unreadable reason rather than reporting a seat with no tickets.
seat_queue_rows() {
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let rows; try { rows = JSON.parse(s); } catch { process.exit(1); }
      if (!Array.isArray(rows)) process.exit(1);
      const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
      const cands = [], reasons = [];
      for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
        if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
        const state = String(r.state || "");
        if (state !== "open" && state !== "task_accepted" && state !== "accepted") continue;
        const waiting = r.waiting_on;
        if (waiting !== null && waiting !== undefined && String(waiting).trim() !== "") {
          reasons.push({ id, reason: "waiting_on" });
          continue;
        }
        const prio = PRIO[String(r.priority)] !== undefined ? PRIO[String(r.priority)] : 99;
        const created = Date.parse(String(r.created_at || ""));
        cands.push({ id, prio, created: Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER, title: String(r.title || "").split("\n")[0].slice(0, 120) });
      }
      cands.sort((a, b) => (a.prio - b.prio) || (a.created - b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const c of cands) process.stdout.write(c.id + "\t" + c.title + "\n");
      process.stderr.write(JSON.stringify(reasons));
    });' 2>"$REFILL_SWEEP_REASONS_FILE"
}

# One merged-check for one ticket, the same call dispatch-refill's pick makes: rc 3 merged,
# rc 0 clear, anything else (git failed, wedged index, the timeout's 124) is undecidable. The
# timeout is load-bearing for the same reason it is there: a wedged git would otherwise hang the
# sweep holding the single-instance lock until the timer's next run also loses.
merged_verdict() { # <id> -> merged | undecidable | clear
  local rc=0
  timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --json >/dev/null 2>&1 || rc=$?
  case "$rc" in
    3) printf 'merged' ;;
    0) printf 'clear' ;;
    *) printf 'undecidable' ;;
  esac
}

# ---- 4. one seat ---------------------------------------------------------------------------------------------
# Prints that seat's row as one JSON line on stdout. Fills the seat, then reports it.
sweep_seat() { # <member>
  local member="$1"
  local seat="$member"
  local running=0 started=0 startable=0 reason="" notes="" reason_json="" queue_json="" queue_ok=0
  local fresh="" m="" cid="" out="" rc=0 refill_args=()

  # whoami names this member's own address, so use it; otherwise the bare member, which
  # dispatch-refill.sh resolves through the member form of the list.
  seat="$(member_address "$member")"

  # The queue is read once and used for both the reasons list and the startable count, so the
  # row never reports a count from a different read than the reasons beside it.
  if queue_json="$(timeout 20 "$FLEET" tasks --assignee "$seat" --json 2>/dev/null)" && queue_ok=1; then
    :
  fi

  if [ "$queue_ok" -eq 1 ]; then
    printf '%s' "$queue_json" | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        try { const j = JSON.parse(s); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
      });' 2>/dev/null || queue_ok=0
  fi

  running="$(running_of "$seat")"
  case "$running" in ''|*[!0-9]*) running=0 ;; esac

  # ---- the fill ------------------------------------------------------------------------------------------
  while :; do
    [ "$running" -lt "$PER_SEAT" ] || break
    [ "$started" -lt "$MAX_PER_SEAT" ] || break

    if [ "$DRY_RUN" -eq 1 ]; then
      # Nothing is dispatched and no state row is written, so the local counter is the only
      # evidence there is: the dry run reports how many the seat would have been given.
      started=$((started + 1))
      running=$((running + 1))
      continue
    fi

    refill_args=(--seat "$seat" --repo-root "$REPO_ROOT")
    # Passed through only when set: an unset AUTOPILOT_REFILL_SLOTS must leave dispatch-refill.sh
    # on its own default rather than pin it to a number this sweep invented.
    [ -n "${AUTOPILOT_REFILL_SLOTS:-}" ] && refill_args+=(--slots "$AUTOPILOT_REFILL_SLOTS")

    out="$(timeout 300 bash "$REFILL_SH" "${refill_args[@]}" 2>&1)"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      # A hard error: one line and stop this seat. Retrying the same broken lock 8 times is
      # 8 failures, not 8 attempts.
      notes="${notes:+$notes,}\"refill_exit_$rc\""
      started=$((started + 1))
      break
    fi
    case "$out" in
      *"refill: slots full"*) notes="${notes:+$notes,}\"slots_full\""; break ;;
      *"refill: none"*)       notes="${notes:+$notes,}\"none\"";        break ;;
      *"refill: dispatched"*) started=$((started + 1)) ;;
      # An answer the contract does not describe is not a success: record it and stop, so a
      # dispatch-refill.sh that starts printing something else cannot be looped 8 times.
      *) notes="${notes:+$notes,}\"unexpected_answer\""; break ;;
    esac

    # The ledger lags the detached child's start row, so a board re-read alone can report the
    # pre-dispatch count and the loop would run to the ceiling. Stop on the LATER of the two.
    fresh="$(running_of "$seat")"
    case "$fresh" in ''|*[!0-9]*) fresh="" ;; esac
    if [ -n "$fresh" ]; then
      running="$fresh"
      [ "$running" -ge "$started" ] || running="$started"
    else
      running=$((running + 1))
    fi
  done

  # ---- the report ------------------------------------------------------------------------------------------
  if [ "$queue_ok" -eq 0 ]; then
    reason_json='[{"id":"-","reason":"queue_unreadable"}]'
    startable=0
  else
    : > "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null || true
    seat_queue_rows "$queue_json" >/dev/null
    reason_json="$(cat "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null)"
    [ -n "$reason_json" ] || reason_json="[]"
    # Candidates are narrowed by the same merged check dispatch-refill's pick runs, so a ticket
    # whose trailer already landed on origin/develop is reported merged and not counted.
    startable=0
    while IFS=$'\t' read -r cid _ctitle; do
      [ -n "$cid" ] || continue
      m="$(merged_verdict "$cid")"
      if [ "$m" = "clear" ]; then
        startable=$((startable + 1))
        continue
      fi
      [ "$m" = "merged" ] && reason="merged" || reason="claim_held"
      reason_json="$(printf '%s' "$reason_json" | node -e '
        let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
          let arr; try { arr = JSON.parse(s); } catch { arr = []; }
          if (!Array.isArray(arr)) arr = [];
          arr.push({ id: process.argv[1], reason: process.argv[2] });
          process.stdout.write(JSON.stringify(arr));
        });' "$cid" "$reason")"
      [ -n "$reason_json" ] || reason_json="[]"
    done < <(seat_queue_rows "$queue_json" 2>/dev/null)
  fi

  node -e '
    const [at, seat, running, started, startable, reasons] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      at, seat, running: Number(running), started: Number(started),
      startable: Number(startable), reasons: JSON.parse(reasons),
    }) + "\n");' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$seat" "$running" "$started" "$startable" "$reason_json" \
    2>/dev/null || printf '{"at":"%s","seat":"%s","running":%s,"started":%s,"startable":%s,"reasons":[%s]}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$seat" "$running" "$started" "$startable" "$notes"
}

# ---- 5. the walk -----------------------------------------------------------------------------------------------
# Every seat, one at a time: one seat's failure is that seat's row, never the sweep's exit. The
# row is written on every real run; a dry run prints it and writes nothing.
REFILL_SWEEP_REASONS_FILE="$(mktemp -t refill-sweep-reasons-XXXXXX)" || {
  echo "refill-sweep: mktemp failed" >&2; exit 1; }
trap 'rm -f "$REFILL_SWEEP_REASONS_FILE"' EXIT

while IFS= read -r member; do
  [ -n "$member" ] || continue
  row="$(sweep_seat "$member")"
  [ -n "$row" ] || continue
  if [ "$DRY_RUN" -eq 1 ] || [ "$JSON_OUT" -eq 1 ]; then
    printf '%s\n' "$row"
  fi
  if [ "$DRY_RUN" -eq 0 ]; then
    printf '%s\n' "$row" >> "$state_file" 2>/dev/null \
      || echo "refill-sweep: warn: could not append the state row for $member" >&2
  fi
done <<< "$seats"

exit 0