#!/usr/bin/env bash
# refill-sweep.sh — the refill sweep: walk this courier's seats, report per seat what is running
# (six signals), up to three startable candidates and the rejection reasons, and — on a non-
# dry-run round — START them. The 2026-12-17 handoff-only round (one line, exit 0) left every
# seat's queue untouched: nothing in this repo ever ran scripts/refill-adapter.sh, and the
# courier only sends its 補單: chat when a child ends, so a seat with zero running lanes never
# heard from it (PM finding, Fleet-Task 01MA0FT00ECE8GA9NH296BQEPT). Each startable candidate of
# a real round therefore goes out as one detached run:
#   setsid nohup timeout <TTL> bash scripts/dispatch-refill.sh --task <id> --foreground \
#       --seat <seat> --repo-root <repo>
# at most max_start_per_round per seat per round, one log per task under
# <state>/refill-sweep/ and one JSON row {at,seat,task,log,pid} per start in
# <state>/refill-sweep-starts.jsonl. The sweep's own single-instance lock (fd 9) is closed for
# every spawned child, so a started run never holds the next round out. A real round that
# finds the lock held leaves a request file in <state>/refill-sweep.pending/ (one per
# distinct argument list, named by the first 16 hex of the NUL-joined args' sha256) instead
# of dropping its trigger; the holder replays those files, as fresh children, after its own
# child finishes and while it still holds the lock. A --dry-run round writes and replays
# nothing.
#
# WHY a ticket is never restarted: the candidate list itself excludes everything the six running
# signals and the active digest:<id> locks say is in flight, and each started dispatch holds
# digest:<id> (dispatch-refill's claim, TTL 6000 s) until its run ends — the next round sees the
# held lock in its census and the ticket in its skip list, exactly as the pre-retirement fill
# loop relied on. A capped seat (notes set: no_seat_map, repo_not_git, machine_cap or
# per_seat_cap) starts nothing, the same gate the retired loop's `while [ -z "$notes" ]` had.
#
# WHY the inventory stays: the 續工 rule reads the --dry-run row (running, candidates, reasons)
# to decide whether a seat still has startable work, whatever the lanes' state. A dry run
# starts nothing and writes no start rows.
#
# Seats explicitly set enabled = false in fleet/seat-floor.toml are skipped.
# Each skipped seat gets one census row, or a JSON row for dry-run/--json.
# Usage: bash scripts/refill-sweep.sh [--repo-root DIR] [--seat MEMBER] [--dry-run] [--json] [--max-per-seat N]
#        bash scripts/refill-sweep.sh --intake-snapshot --seat MEMBER [--run-id ID] [--repo-root DIR]
#        bash scripts/refill-sweep.sh --writeback-report --seat MEMBER [--run-id ID] [--repo-root DIR] [--state-dir DIR]
#        bash scripts/refill-sweep.sh --status [--seat MEMBER] [--runs-dir DIR] [--state-dir DIR] [--json]
# --intake-snapshot reads that seat's open tickets (fleet tasks + task show), pins a run id,
# ticket id and version, and prints one JSON snapshot. It does not start the refill round.
# --completion-recovery is the after-death handoff entry (plan 2026-12-19-refill-own-completion.md
# unit 2): scan the claim store's attempt records that ticket-run.sh persisted BEFORE dispatch and
# never closed (state=open — the worker or ticket-run was SIGKILLed), reconcile each one's retained
# branch ref and commit trailers against its repo, and idempotently enqueue one (task, sha) row per
# post-base sha belonging to the attempt. An executor that is alive or whose liveness is unknown is
# NEVER seized (the attempt stays open); ambiguity or a missing ref persists a durable `blocked`
# row — never a silent zero. Rows already present are untouched (one row, one pipeline per sha).
# --writeback-report aggregates this batch's ticket-run result records (the AUTOPILOT_DISPATCH_RUNS_DIR
# state files) into exactly ONE batch summary line plus ONE exception list for the main line;
# per-ticket results stay on the original tickets. Read-only: it never creates a ticket and never
# comments, so the task create/dispatch count stays 0 by construction.
# --status is the READ-ONLY live reading (plan 2026-12-16 deliverable 4): per seat it prints the
# number of tickets running RIGHT NOW and their original ticket ids, cross-checked between the
# claim store (refill-claim.sh active/<ticket>/<version>/claim.json) and actual liveness evidence
# (the executor pid: alive / dead / unknown, plus the dispatch manifests whose pid is alive).
# A stale lease, a claim whose executor liveness is unknown, and a claim with no liveness proof
# at all are LISTED and counted as undecidable — never as finished, never as active.
# --batch-read prints this batch's readings: the main-line token total divided by the number of
# tickets that were really accepted and closed, per seat and summed. A zero denominator or
# missing usage prints 不可計算 with the reason and NEVER 0. "Missing" means the usage row carries
# no numeric field at all, or ANY row in the window lacks usage: one unmeasured run makes the sum
# an under-count, and an under-count divided by tickets reads as a real cost. An explicit numeric
# 0 IS measured usage and still sums. New tickets during the window are counted through the
# ticket-source query (RESIDENT_SOURCE_QUERY overrides; otherwise scripts/lane-pipe/resident-source.json
# source_query, with {fleet} replaced by the fleet stub seam AUTOPILOT_FLEET_BIN/FLEET_BIN — the
# shipped default is `tasks --all --json` because the live fleet CLI has no server-side created-since
# flag, so the reading filters the rows' created_at at or after the window start itself; `tasks --json`
# drops terminal rows, so a ticket that closed before --batch-read would otherwise vanish); a non-zero count is
# an acceptance FAILURE (exit 1), not a note, and a reply holding a row that yields no ticket id
# is unparseable rather than a shorter count. --window from_ms,to_ms pins the window (epoch ms,
# to > from); the data file's window is the default when --window is omitted (null = still unpinned);
# when it is not usable the
# query is NOT run and acceptance fails with that window reason, because a zero measured against
# no window proves nothing. Read-only: it starts, creates and comments on nothing.
# RESIDENT_INTAKE_RESOLVE / RESIDENT_INTAKE_DISPATCH override the a3b resolver and the
# dispatch-ticket entry (tests point both at stubs; nothing here calls a live fleet).
# Count active digest:<task-id> fleet locks by task assignee member. A lock list that cannot be
# read fails closed; ONE ticket whose read fails or names no assignee is named on stderr and
# skipped — it is unattributed for this census, never a reason to abort the sweep (PM 01MAAARC6R:
# a hangar-seat ticket unreadable through `task show` must not leave every seat without a
# dispatchable list). When AUTOPILOT_REFILL_PER_SEAT is unset the per-seat cap is the local
# gateway's free-slot count, read per seat via scripts/lib/local-impl-slot.js (the same reader
# the dispatch-refill --target path uses); gateway unreadable no longer stops the seat (PM
# ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A)): it opens at its cap and the row carries a dedicated
# slots_unreadable_fallback diagnostic (never the notes start gate); the gateway lease at
# dispatch time decides. An explicitly set env still wins.
# AUTOPILOT_REFILL_MACHINE_CAP defaults to 92 and is judged against the
# gateway's ACTUAL in-flight count (board gateway.total_in_use), not the
# digest-lock count: leaked ACTIVE locks must not cap the machine when the
# gateway is idle (01MATKAC9X5G9PBB9PMWDXQ44C). Board unreadable -> the
# digest census total is the fail-closed fallback.
# A dry run prints measured running, up to three candidates and rejection reasons.
# The merged hand-in reminder (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174): a ticket the merged-check
# calls merged while its status has not ended gets ONE `fleet task comment` naming the merge commit
# and the receipt conditions still missing (the [land] registration, the live pin, the Used:
# evidence). Memory is `<state>/refill-sweep-handint-reminders.tsv`, one `<ticket-id><TAB><sha>` line
# per pair ever reminded — a repeat round with the same commit stays quiet, a NEW commit reminds
# again. --dry-run posts nothing and writes no ledger row; it names who would be reminded on stderr
# (`handin reminder listed (dry run, not posted)`) and carries them on the seat row's new
# `handin_reminders` array (`{id, seat, commits}`), additive to the row's existing keys. An
# unreadable ticket is never reminded.
#
# TEST SEAMS (env):
#   REFILL_SWEEP_REFILL_SH   the dispatch script (default <repo>/scripts/dispatch-refill.sh);
#                            tests and scripts/refill-replay.sh point it at a stub
#   AUTOPILOT_FLEET_BIN / FLEET_BIN   the fleet binary (default fleet)
#   REFILL_SWEEP_BOARD_JS / REFILL_SWEEP_CHECK_MERGED_JS   the board and merged-check scripts
#   AUTOPILOT_STATE_DIR / AUTOPILOT_HOME   the state dir (start logs and rows land under it)
#   AUTOPILOT_REFILL_DISPATCH_RUN_DIRS   overrides the manifest scan dirs (isolation for tests)
#   REFILL_CLAIM_STORE / REFILL_CLAIM_PROC_ROOT   the claim store and the liveness probe root
#                            (--status reads both; REFILL_CLAIM_PROC_ROOT/<pid> = alive|dead|unknown)
#   RESIDENT_SOURCE_QUERY    the ticket-source query --batch-read counts new tickets through
#                            (overrides scripts/lane-pipe/resident-source.json source_query;
#                            shipped default: $FLEET tasks --all --json — task rows, including recently
#                            finished ones, that the reading filters by created_at >= window start;
#                            the live CLI has no created-since flag, and `tasks --json` drops terminal rows)

set -uo pipefail

# Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R: a caller's GIT_DIR/GIT_WORK_TREE/... (a git hook,
# `!` alias, `rebase --exec`) would redirect every `git -C "$repo"` below — the worktree
# scan, the ahead counts, the repo validation — to the caller's repo while the sweep judges
# the configured repo roots. Clear the repo-selecting GIT_* set before any argument or git
# call. Contract and rationale: lib/git-env-sanitize.sh.
. "$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/lib/git-env-sanitize.sh"
git_env_sanitize

# Saved before argument parsing shifts $# to zero: the lock wrapper below re-execs this script
# with the same CLI arguments.
ORIGINAL_ARGS=("$@")
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
if [ "$FLEET" = fleet ] && [ -z "${AUTOPILOT_FLEET_BIN:-}${FLEET_BIN:-}" ] && ! command -v fleet >/dev/null 2>&1; then
  for fleet_candidate in "$HOME/.local/bin/fleet" /usr/local/bin/fleet; do
    if [ -x "$fleet_candidate" ]; then FLEET="$fleet_candidate"; break; fi
  done
fi
# ---- crash surfacing (Fleet-Task 01MA8HYZGPG01RVYYJ25502X8A) -------------------------------------------------------
# When an external read command crashes (native abort — e.g. `free(): invalid next size (normal)`
# — or any non-zero exit with stderr), the row carries WHY: `live_error` in the JSON (command +
# rc + the recorded diagnostic — the FIRST stderr line, or the matched crash line when a crash
# signature matches) and one stderr line. Candidates are then judged from the other readable
# sources (task state, digest locks, manifests, …), never zeroed by the crashed read.
# The sweep-global LIVE_ERROR carries the SHARED (pre-seat) board error only. Every seat starts
# its own SEAT_LOCAL_ERROR from that shared value, so a seat whose queue read failed never
# overwrites the sweep-global: the next healthy seat must not inherit this seat's failure, and
# the shared board diagnostic stays the value the sweep prints. Every recorded line is echoed to
# stderr the moment it is recorded — exactly one emission per failure, never replayed. A seat
# row may carry both diagnostics in its JSON, but stderr stays one line per failure: the shared
# board diagnostic already printed once when it was recorded, so record_seat_error prints only
# the queue diagnostic. Every recorded diagnostic is a SINGLE line: embedded CR/LF (a gateway
# reason that wraps a subprocess failure with its stderr on the next line, for example) are
# normalized to spaces, because one failure must never emit several stderr lines.
LIVE_ERROR=""
LIVE_ERROR_FILE=""
# Crash signatures of an external read. A wrapped command can die NATIVELY while the wrapper
# itself exits 0 (the shell's own abort message is swallowed): the captured stderr is then the
# only place the crash shows. Both live read paths check it against these signatures before
# accepting the read, and the FIRST MATCHING line is what live_error records — a warning that
# precedes the crash on stderr must never hide it. The list is the glibc/musl abort family plus
# the shell death reports — deliberately narrow: an ordinary tool message must never masquerade
# as a crash. Bare words are never signatures: "skipping corrupted cache entry" is a warning,
# not a death — only the allocator reports that name an actual abort (`corrupted top/size/...`,
# `corrupted double-linked list`), and only a line-leading `Aborted` is the shell's death report
# (the real abort line is "Aborted (core dumped)"; a mid-line "… Aborted" is prose).
CRASH_SIG_RE='free\(\)|malloc\(\)|double free|munmap_chunk|corrupted (top|size|double-linked|unsorted|fastbin|remainder)|Segmentation fault|^Aborted|core dumped|stack smashing|memory corruption'
crash_line() { # <stderr-file> -> the first line matching a crash signature, or "" (no match)
  local hit=""
  hit="$(grep -m 1 -E "$CRASH_SIG_RE" "$1" 2>/dev/null)" || hit=""
  printf '%s' "$hit"
}
record_live_error() { # <command> <rc> <line> -> sets the SHARED LIVE_ERROR to <command> rc=<rc>: <line>, echoes it to stderr once. The caller passes the diagnostic line directly (first stderr line, or the matched crash line): a warning preceding the crash on stderr must never hide it. Embedded CR/LF are normalized to spaces: one failure is ONE line on stderr and in the recorded value.
  local cmd="$1" rc="$2" line="${3:-}"
  if [ -z "$LIVE_ERROR_FILE" ]; then
    LIVE_ERROR_FILE="$(mktemp -t refill-sweep-live-error-XXXXXX)" || return 1
  fi
  line="${line//$'\r'/ }"
  line="${line//$'\n'/ }"
  LIVE_ERROR="$cmd rc=$rc: ${line:-no stderr}"
  printf '%s\n' "$LIVE_ERROR" >> "$LIVE_ERROR_FILE" 2>/dev/null || true
  printf '%s\n' "$LIVE_ERROR" >&2
}
record_seat_error() { # <command> <rc> <line> -> sets only the SEAT-local error; the shared LIVE_ERROR is never touched. An inherited shared board diagnostic is APPENDED to the JSON value, never replaced: the every-row guarantee keeps the shared failure on this seat's row too. stderr gets ONLY this call's queue diagnostic — the shared board diagnostic already reached stderr once when it was recorded, so printing the combined value again here would replay it. Embedded CR/LF are normalized to spaces: one failure is ONE line on stderr.
  local cmd="$1" rc="$2" line="${3:-}"
  if [ -z "$LIVE_ERROR_FILE" ]; then
    LIVE_ERROR_FILE="$(mktemp -t refill-sweep-live-error-XXXXXX)" || return 1
  fi
  line="${line//$'\r'/ }"
  line="${line//$'\n'/ }"
  local queue_only="$cmd rc=$rc: ${line:-no stderr}"
  SEAT_LOCAL_ERROR="$queue_only"
  if [ -n "$LIVE_ERROR" ]; then
    SEAT_LOCAL_ERROR="$SEAT_LOCAL_ERROR; shared board error: $LIVE_ERROR"
  fi
  printf '%s\n' "$SEAT_LOCAL_ERROR" >> "$LIVE_ERROR_FILE" 2>/dev/null || true
  printf "%s\n" "$queue_only" >&2
}
# Large JSON never rides a stdin pipe into node: a pipe abort (`free(): invalid
# next size`, `double free or corruption`) can kill node and leave the consumer
# with an empty set. Spill to this run's directory and pass the path; node reads
# readFileSync(process.argv[1]). A non-zero node exit (including abort 134) is
# retried once; a second failure is recorded on the live_error / crash_line path.
REFILL_JSON_DIR=""
REFILL_NODE_ERR=""
REFILL_NODE_DO_RETRY=1
refill_json_cleanup() {
  [ -n "${REFILL_NODE_ERR:-}" ] && rm -f "$REFILL_NODE_ERR"
  [ -n "${REFILL_JSON_DIR:-}" ] && rm -rf "$REFILL_JSON_DIR"
  REFILL_JSON_DIR=""
  REFILL_NODE_ERR=""
}
refill_json_ensure() {
  if [ -z "$REFILL_JSON_DIR" ]; then
    REFILL_JSON_DIR="$(mktemp -d -t refill-sweep-json-XXXXXX)" || return 1
  fi
  if [ -z "$REFILL_NODE_ERR" ]; then
    REFILL_NODE_ERR="$REFILL_JSON_DIR/node-stderr"
  fi
  return 0
}
refill_json_spill() { # <slot> <text> -> path of this run's JSON file
  refill_json_ensure || return 1
  local path="$REFILL_JSON_DIR/$1.json"
  printf '%s' "$2" > "$path" || return 1
  printf '%s' "$path"
}
refill_node_fail_line() { # last node stderr -> crash line, else first line
  local crash=""
  crash="$(crash_line "$REFILL_NODE_ERR")"
  if [ -n "$crash" ]; then
    printf '%s' "$crash"
  else
    head -n 1 "$REFILL_NODE_ERR" 2>/dev/null
  fi
}
refill_node_retry() { # [--stderr-file PATH] <cmd...> ; retry once on non-zero
  local err="" rc=0 attempt_out=""
  refill_json_ensure || return 1
  err="$REFILL_NODE_ERR"
  if [ "${1:-}" = "--stderr-file" ]; then
    err="$2"
    shift 2
  fi
  attempt_out="$REFILL_JSON_DIR/node-stdout"
  : > "$attempt_out" || return 1
  : > "$err" || true
  # Group redirect captures Bash's own SIGABRT diagnostic; a command-level
  # 2> leaves "Aborted (core dumped)" on the recovered attempt's stderr.
  { "$@" >"$attempt_out"; } 2>"$err" || rc=$?
  if [ "$rc" -ne 0 ]; then
    : # keep the then-branch valid if the retry arm is stripped
    # REFILL_NODE_RETRY_BEGIN
    if [ "${REFILL_NODE_DO_RETRY:-1}" = "1" ]; then
      rc=0
      : > "$attempt_out" || return 1
      : > "$err" || true
      { "$@" >"$attempt_out"; } 2>"$err" || rc=$?
    fi
    # REFILL_NODE_RETRY_END
  fi
  if [ "$err" != "$REFILL_NODE_ERR" ] && [ -f "$err" ]; then
    cat "$err" > "$REFILL_NODE_ERR" 2>/dev/null || true
  fi
  if [ "$rc" -eq 0 ]; then
    cat "$attempt_out"
  fi
  return "$rc"
}
refill_record_node_fail() { # seat|shared <command> <rc>
  local scope="$1" cmd="$2" rc="$3" line=""
  line="$(refill_node_fail_line)"
  if [ "$scope" = seat ]; then
    record_seat_error "$cmd" "$rc" "$line"
  else
    record_live_error "$cmd" "$rc" "$line"
  fi
}
trap 'refill_json_cleanup' EXIT
# Parent-owned temp dir: spill/retry run in command substitutions, so a lazy
# mktemp inside those subshells would leave REFILL_JSON_DIR empty here, skip
# EXIT cleanup, and drop crash diagnostics written under the lost path.
refill_json_ensure || { echo "refill-sweep: mktemp failed" >&2; exit 1; }
# One `task show` read per ticket per sweep: the raw stdout and rc are cached by
# ticket id here, shared by the digest census, queue eligibility and progress probe
# (and across seats). A failed read is cached too, so `show_unreadable` stays decided
# from the same answer.
REFILL_TASK_SHOW_DIR="$REFILL_JSON_DIR/task-show"
task_show_cached() { # <id> -> raw `task show` stdout; returns the cached fleet rc
  local id="$1" out_file="" rc_file="" rc=0 out=""
  mkdir -p "$REFILL_TASK_SHOW_DIR" 2>/dev/null || return 1
  out_file="$REFILL_TASK_SHOW_DIR/$id.out"
  rc_file="$REFILL_TASK_SHOW_DIR/$id.rc"
  if [ -f "$rc_file" ]; then
    rc="$(cat "$rc_file" 2>/dev/null)"
    case "$rc" in ''|*[!0-9]*) rc=1 ;; esac
    cat "$out_file" 2>/dev/null || true
    return "$rc"
  fi
  out="$(timeout 20 "$FLEET" task show "$id" --json 2>/dev/null)" || rc=$?
  printf '%s' "$out" > "$out_file" 2>/dev/null || true
  printf '%s' "$rc" > "$rc_file" 2>/dev/null || true
  printf '%s' "$out"
  return "$rc"
}
BOARD_JS="${REFILL_SWEEP_BOARD_JS:-$SELF_DIR/local-dispatch-board.js}"
CHECK_MERGED_JS="${REFILL_SWEEP_CHECK_MERGED_JS:-$SELF_DIR/check-fleet-task-merged.js}"
# The script a non-dry-run round starts, one detached process per candidate. Tests and
# scripts/refill-replay.sh point it at a stub (REFILL_SWEEP_REFILL_SH).
REFILL_SH="${REFILL_SWEEP_REFILL_SH:-$SELF_DIR/dispatch-refill.sh}"
# Same (ticket, version) claim every start entry uses. A non-dry-run round reconciles
# it before starting and refuses to spawn when the store is unreadable, the executor
# is still alive (lease expiry does not matter), or liveness cannot be confirmed.
CLAIM_SH="${REFILL_SWEEP_CLAIM_SH:-$SELF_DIR/refill-claim.sh}"
# The eligibility verdict the sweep and both dispatch-refill entries read
# (scripts/lib/dispatch-eligibility.js, Fleet-Task 01MAEPGTMH2X3VW7339X0SN4PX),
# so one snapshot cannot be startable here and skipped there.
REFILL_ELIGIBILITY_JS="${REFILL_SWEEP_ELIGIBILITY_JS:-$SELF_DIR/lib/dispatch-eligibility.js}"
REFILL_OPTIN_JS="${REFILL_SWEEP_OPTIN_JS:-$SELF_DIR/lib/refill-optin.js}"
REFILL_DEFAULTS_JSON="$SELF_DIR/lib/refill-defaults.json"
RESIDENT=0
[ "${REFILL_SWEEP_RESIDENT:-0}" = "1" ] && RESIDENT=1
WAKE_SECS="${REFILL_SWEEP_WAKE_SECS:-0}"
# No hardcoded per-seat default (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C): an unset
# AUTOPILOT_REFILL_PER_SEAT means "start as many as the local gateway has free slots",
# resolved per seat in sweep_seat via scripts/lib/local-impl-slot.js. An explicitly set
# env still wins and keeps the old fixed-cap behaviour for that run.
PER_SEAT="${AUTOPILOT_REFILL_PER_SEAT:-}"
MACHINE_CAP="${AUTOPILOT_REFILL_MACHINE_CAP:-92}"

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/refill-sweep.sh [--repo-root DIR] [--seat MEMBER] [--dry-run] [--json] [--max-per-seat N] [--gate-slots N]
       bash scripts/refill-sweep.sh --intake-snapshot --seat MEMBER [--run-id ID] [--repo-root DIR]
       bash scripts/refill-sweep.sh --writeback-report --seat MEMBER [--run-id ID] [--repo-root DIR] [--state-dir DIR]
       bash scripts/refill-sweep.sh --status [--seat MEMBER] [--runs-dir DIR] [--state-dir DIR] [--json]
       bash scripts/refill-sweep.sh --batch-read [--seat MEMBER] [--state-dir DIR] [--runs-dir DIR] [--window from_ms,to_ms] [--json]
--gate-slots N caps how many starts one non-dry-run round of this sweep may make (the gate the
astra side reads): the cap clamps the per-seat round cap, and a seat already at its water level
(no headroom under the seat's cap — PER_SEAT when set, else the local gateway's free slots) starts nothing. Without the flag the sweep keeps its historic
un-capped-per-seat behaviour; with it, the round's starts obey the gate on top of every other
headroom check.
--writeback-report aggregates this batch's ticket-run result records (the --out state files) into
exactly ONE batch summary line plus ONE exception list for the main line; per-ticket results stay
on the original tickets. It never creates a ticket and never comments (read-only aggregation).
--status is read-only: per seat it prints the tickets running right now (count + original ticket
ids), cross-checked between the claim store and actual liveness (executor pid alive/dead/unknown,
plus live dispatch manifests). A stale lease, an unknown executor and a claim with no liveness
proof are listed and counted as undecidable — never as finished, never as active. It claims,
starts and releases nothing.
--batch-read is read-only: this batch's main-line token total divided by the tickets really
accepted and closed, per seat and summed. A zero denominator or missing usage prints 不可計算
with its reason and never 0; new tickets found by the ticket-source query are an acceptance
FAILURE (exit 1), not a note.
--window from_ms,to_ms pins that batch window for --batch-read (epoch milliseconds, to > from):
it scopes the token ledger and the ticket-source query. Without a usable window the token ratio
is 不可計算 and the ticket-source query is NOT run, so acceptance fails instead of claiming the
zero it never measured.
EOF
  exit 2
}

REPORT_STATE_DIR=""
REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)"
DRY_RUN=0
JSON_OUT=0
INTAKE=0
REPORT=0
STATUS=0
BATCH_READ=0
COMPLETION_RECOVERY=0
RUN_ID=""
MAX_PER_SEAT=2
# --gate-slots N: the gate the sweep side reads (lane-pipe-cutover u1). Empty = the flag absent:
# the sweep keeps its historic un-capped-per-seat start behaviour.
GATE_SLOTS=""
SEAT_FILTER=""
RUNS_DIR_ARG=""
OBS_WINDOW_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --repo-root)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --seat)         [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SEAT_FILTER="$2"; shift 2 ;;
    --dry-run)      DRY_RUN=1; shift ;;
    --json)         JSON_OUT=1; shift ;;
    --intake-snapshot) INTAKE=1; shift ;;
    --writeback-report) REPORT=1; shift ;;
    --status)       STATUS=1; shift ;;
    --batch-read)   BATCH_READ=1; shift ;;
    --completion-recovery) COMPLETION_RECOVERY=1; shift ;;
    --runs-dir)     [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; RUNS_DIR_ARG="$2"; shift 2 ;;
    --window)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; OBS_WINDOW_ARG="$2"; shift 2 ;;
    --run-id)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; RUN_ID="$2"; shift 2 ;;
    --state-dir)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPORT_STATE_DIR="$2"; shift 2 ;;
    --max-per-seat) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; MAX_PER_SEAT="$2"; shift 2 ;;
    --gate-slots)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; GATE_SLOTS="$2"; shift 2 ;;
    -h|--help)      usage ;;
    *) echo "refill-sweep: unknown argument: $1" >&2; usage ;;
  esac
done
[ -d "$REPO_ROOT" ] || { echo "refill-sweep: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
# A non-integer target would make every arithmetic comparison below fail open or closed at random.
# Empty PER_SEAT is the gateway-driven default; only an explicitly set non-integer env is a
# usage error.
case "$PER_SEAT" in
  *[!0-9]*) echo "refill-sweep: AUTOPILOT_REFILL_PER_SEAT must be a non-negative integer, got: $PER_SEAT" >&2; exit 2 ;;
esac
case "$MAX_PER_SEAT" in
  ''|*[!0-9]*) echo "refill-sweep: --max-per-seat must be a non-negative integer, got: $MAX_PER_SEAT" >&2; exit 2 ;;
esac
# The gate is the same grammar: a non-integer would make the clamp below fail open or closed.
if [ -n "$GATE_SLOTS" ]; then
  case "$GATE_SLOTS" in
    ''|*[!0-9]*) echo "refill-sweep: --gate-slots must be a non-negative integer, got: $GATE_SLOTS" >&2; exit 2 ;;
  esac
fi
case "$MACHINE_CAP" in
  ''|*[!0-9]*) echo "refill-sweep: AUTOPILOT_REFILL_MACHINE_CAP must be a non-negative integer, got: $MACHINE_CAP" >&2; exit 2 ;;
esac
# The batch run id: --run-id when given, else one stable id per sweep invocation. It rides
# into every started child as REFILL_TICKET_RUN_ID (the writeback key's run part), so a
# batch's records share one run id without the caller having to mint one.
[ -n "$RUN_ID" ] || RUN_ID="sweep-$(date -u +%Y%m%d%H%M%S)-$$"

# Deliverable 3: batch writeback report. Read-only aggregation: collect this batch's ticket-run
# result records (the files ticket-run writes under AUTOPILOT_DISPATCH_RUNS_DIR, named
# ticket-run-<task>-<run-id>.json), emit exactly ONE batch summary line plus ONE exception list
# for the main line. Per-ticket results stay on the original tickets (ticket-run's own verified
# writeback); this mode never comments and never creates a ticket. A missing/unreadable record
# is an exception row, never a silent success; the run id is --run-id or the sweep default.
if [ "$REPORT" -eq 1 ]; then
  [ -n "$SEAT_FILTER" ] || { echo "refill-sweep: --writeback-report requires --seat" >&2; exit 2; }
  member="${SEAT_FILTER##*/}"
  # The batch scope is explicit: --state-dir or AUTOPILOT_DISPATCH_RUNS_DIR. Neither set is a
  # usage error -- falling through to the shared temp root would fold unrelated temp JSON (and
  # dispatch-refill --out files sharing the runs dir) into this batch's one summary.
  report_dir="${REPORT_STATE_DIR:-${AUTOPILOT_DISPATCH_RUNS_DIR:-}}"
  [ -n "$report_dir" ] || { echo "refill-sweep: --writeback-report needs --state-dir or AUTOPILOT_DISPATCH_RUNS_DIR" >&2; exit 2; }
  node -e '
    const fs = require("fs");
    const path = require("path");
    const [dir, runId, seat] = process.argv.slice(1);
    const exceptions = [];
    const summary = { batch: runId, seat, seen: 0, written: 0, not_written: 0, exception: 0 };
    let files = [];
    // Only the records of THIS batch: ticket-run writes ticket-run-<task>-<run-id>.json. Every
    // other *.json in the dir (unrelated temp files, dispatch-refill --out files sharing it) is
    // not a ticket-run result and must never enter the summary - not as a seen record, not as
    // an exception.
    try { files = fs.readdirSync(dir).filter((f) => /^ticket-run-.*\.json$/.test(f)).sort(); } catch { exceptions.push({ record: "-", reason: "results_dir_unreadable" }); }
    for (const f of files) {
      const p = path.join(dir, f);
      summary.seen += 1; // every ticket-run record file in the dir is seen, even when it cannot be read
      let doc;
      try { doc = JSON.parse(fs.readFileSync(p, "utf8")); } catch { exceptions.push({ record: f, reason: "record_unreadable" }); continue; }
      if (!doc || typeof doc !== "object") { exceptions.push({ record: f, reason: "record_unreadable" }); continue; }
      const wb = doc; // the record IS the writeback result (ticket-run persists the node pass output as-is)
      const task = typeof doc.task === "string" ? doc.task : "-";
      if (!wb || typeof wb !== "object") { exceptions.push({ record: f, task, reason: "writeback_missing" }); continue; }
      if (wb.verdict === "success" && wb.writeback === "written") { summary.written += 1; continue; }
      summary.not_written += 1;
      exceptions.push({ record: f, task, reason: wb.reason || (wb.writeback === "written" ? "verdict_" + (wb.verdict || "unknown") : "writeback_not_written") });
    }
    summary.exception = exceptions.length;
    // Exactly one summary line + one exception list; zero new-ticket creations by construction.
    process.stdout.write(`[batch] ${JSON.stringify(summary)}\n`);
    process.stdout.write(`[batch-exceptions] ${JSON.stringify(exceptions)}\n`);
    process.exit(exceptions.length > 0 ? 1 : 0);
  ' "$report_dir" "$RUN_ID" "$member"
  exit $?
fi

# ---- unit 2: after-death completion recovery -----------------------------------------------------------------------
# --completion-recovery reconciles the attempt records ticket-run.sh persisted BEFORE dispatch
# (plan 2026-12-19-refill-own-completion.md unit 2). Scope rule (範圍裁定): only attempts WITH a
# record are reconciled — a branch without one is neither processed nor counted. For each open
# attempt: an executor that is alive or unknown is NEVER seized (the attempt stays open, exit 10/11);
# a confirmed-dead executor's retained branch ref and commit trailers are reconciled against the
# attempt's repo, and every post-base sha belonging to the attempt is idempotently enqueued as one
# (task, sha) row (stage `recovered`, attempt_id kept). Ambiguity (no branch ref, ref unresolvable,
# repo unreadable) persists a durable `blocked` row per attempt — never a silent zero. The queue
# store is read through lib/completion-queue.js verbs only; the fencing token comes from the claim
# store itself (the attempt's token is stale by definition — its executor is dead — so the
# CURRENT claim's token is used, and a missing current claim falls back to the attempt's own
# token with REFILL_COMPLETION_FENCING left at its default: enqueue then refuses if no claim
# matches, which is the fail-closed path).
if [ "$COMPLETION_RECOVERY" -eq 1 ]; then
  CR_STORE="${REFILL_CLAIM_STORE:-${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-claims}"
  CR_CQ_JS="${AUTOPILOT_COMPLETION_QUEUE_JS:-$SELF_DIR/lib/completion-queue.js}"
  [ -r "$CR_CQ_JS" ] || { echo "refill-sweep: completion queue lib missing: $CR_CQ_JS" >&2; exit 4; }
  node -e '
    const fs = require("fs");
    const path = require("path");
    const { spawnSync } = require("child_process");
    const [storeDir, cqJs, procRoot, repoRootArg] = process.argv.slice(1);
    // The store dir is what every queue verb takes as --store; one name for both.
    const store = storeDir;
    const isSha = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

    // The same liveness probe refill-claim.sh uses: the fixture seam answers ONLY the pids it
    // names; otherwise the real probe (kill -0, /proc cross-check). Never seize alive|unknown.
    function pidState(pid) {
      if (procRoot) {
        const pinned = path.join(procRoot, String(pid));
        try {
          const s = fs.readFileSync(pinned, "utf8").split("\n")[0].trim();
          return s === "alive" || s === "dead" || s === "unknown" ? s : "unknown";
        } catch (e) {
          if (e && e.code !== "ENOENT") return "unknown"; // unreadable file: not a confirmed state
        }
      }
      if (!/^[0-9]+$/.test(String(pid ?? ""))) return "unknown";
      try { process.kill(Number(pid), 0); return "alive"; }
      catch (err) {
        if (err && err.code === "EPERM") return "unknown"; // another user pid: no confirmed exit
        try { fs.statSync("/proc/" + pid); return "unknown"; } catch { return "dead"; }
      }
    }

    function cq(verb, args) {
      const r = spawnSync(process.execPath, [cqJs, verb, ...args], { encoding: "utf8", timeout: 60000 });
      let out = null;
      try { out = JSON.parse((r.stdout || "").trim()); } catch {}
      return { status: r.status, out, stderr: r.stderr || "" };
    }
    function git(repo, args) {
      if (!repo || !fs.existsSync(repo)) return null;
      const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: 60000, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
      if (r.status !== 0) return null;
      return (r.stdout || "").trim();
    }

    // ---- scan: every task dir with open attempt records ------------------------------------------------------
    const attRoot = path.join(storeDir, "completion", "attempts");
    let tasks = [];
    try { tasks = fs.readdirSync(attRoot); } catch (e) {
      // A store that does not exist yet has nothing to reconcile: zero attempts, exit 0.
      if (e && e.code === "ENOENT" && !fs.existsSync(attRoot)) { process.stdout.write(JSON.stringify({ attempts: 0, recovered: 0, blocked: 0, kept: 0, skipped: 0 }) + "\n"); process.exit(0); }
      process.stderr.write("refill-sweep: attempts dir unreadable: " + attRoot + "\n"); process.exit(4);
    }
    let attempts = 0, recovered = 0, blocked = 0, kept = 0, skipped = 0;
    const exceptions = [];
    for (const task of tasks) {
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(task) || task === "." || task === "..") continue;
      const r = cq("attempts", ["--store", storeDir, "--task", task, "--state", "open"]);
      if (r.status !== 0 || !r.out) { process.stderr.write("refill-sweep: attempts unreadable task=" + task + "\n"); exceptions.push({ task, why: "attempts_unreadable" }); continue; }
      for (const rec of r.out.attempts || []) {
        attempts += 1;
        const st = pidState(rec.executor);
        if (st === "alive") { kept += 1; exceptions.push({ task, attempt: rec.attempt_id, why: "executor_alive" }); continue; }
        if (st === "unknown") { kept += 1; exceptions.push({ task, attempt: rec.attempt_id, why: "executor_unknown" }); continue; }
        // Confirmed dead: reconcile this attempt and only this attempt.
        const version = typeof rec.ticket_version === "string" ? rec.ticket_version : "";
        const repo = typeof rec.repo === "string" && rec.repo ? rec.repo : repoRootArg;
        // The CURRENT claim token (the attempt token is stale — its executor is dead). When no
        // claim exists any more, the attempt token is passed with fencing at its default: the
        // queue then refuses unless a matching claim exists — fail closed, never open.
        let token = typeof rec.owner_token === "string" ? rec.owner_token : "";
        const claimFile = path.join(storeDir, "active", task, version, "claim.json");
        try {
          const claim = JSON.parse(fs.readFileSync(claimFile, "utf8"));
          if (claim && typeof claim.fencing === "string" && claim.fencing) token = claim.fencing;
        } catch { /* no current claim: keep the attempt token; the queue fails closed */ }
        const branch = typeof rec.branch === "string" ? rec.branch : null;
        const base = isSha(rec.base_sha) ? rec.base_sha : null;
        // TEST-ONLY seam (negative control): REFILL_SWEEP_NO_REF_RECONCILE=1 skips the
        // ref/trailer reconciliation entirely, so an ambiguous attempt silently counts zero
        // instead of persisting blocked. The shipped default never sets it; the control test
        // proves the reconciliation is load-bearing by corrupting the reading with it.
        const noRecon = process.env.REFILL_SWEEP_NO_REF_RECONCILE === "1";
        // 1) Resolve the retained branch ref. Missing ref = ambiguity = durable blocked.
        let tip = null;
        if (noRecon) { continue; } // the corrupted reading: the attempt vanishes, nothing persisted
        if (branch) tip = git(repo, ["rev-parse", "--verify", "refs/heads/" + branch]);
        else {
          // No branch recorded: fall back to the commit-trailer scan below; an attempt
          // without any reconcilable evidence still persists blocked (never silent zero).
          const trailers = collectTrailers(repo, task);
          if (!trailers) { blocked += 1; persistBlocked(store, task, version, token, rec, "repo_unreadable"); continue; }
          if (trailers.length === 0) { blocked += 1; persistBlocked(store, task, version, token, rec, "no_evidence_no_branch"); continue; }
          for (const sha of trailers) enqueueOne(store, task, version, token, rec, sha);
          recovered += 1;
          continue;
        }
        if (!tip || !isSha(tip)) {
          // Ambiguity: branch gone, repo gone, ref unresolvable. Durable blocked — visible.
          blocked += 1;
          persistBlocked(store, task, version, token, rec, branch ? "branch_ref_missing" : "branch_unresolved");
          continue;
        }
        // 2) Every post-base sha on the branch that belongs to this attempt. THREE bases,
        //    never conflated:
        //    a) base known (full sha): rev-list base..tip — ancestry. A FAILED rev-list
        //       (base absent from the repo, ref unresolvable) is NOT an empty range: it
        //       persists blocked, never a silent zero counted recovered.
        //    b) base_sha EMPTY (the writer could not resolve BASE at attempt-open): there
        //       is no ancestry bound, so EVERY task-trailer commit on the branch is
        //       listed and enqueued (the tip alone would lose the earlier post-base shas).
        //    c) a sha whose trailer names another task is NOT this attempt (uncounted,
        //       not blocked — it belongs to whoever wrote it).
        let shas;
        if (base) {
          const rl = git(repo, ["rev-list", base + ".." + tip]);
          if (rl === null) {
            // git rev-list FAILED: the base is not in this repo (or the range is unusable).
            // Durable blocked — never the silent zero the || "" coercion used to produce.
            blocked += 1;
            persistBlocked(store, task, version, token, rec, "rev_list_failed");
            continue;
          }
          shas = rl.split("\n").filter(isSha);
        } else {
          // No usable base: list every task-trailer commit on the branch (the writer
          // could not resolve BASE, so there is no ancestry bound — but the trailer IS
          // the identity of this attempt). Pre-base or foreign commits get no row: an
          // unbound base must not invent rows for shas the attempt never wrote.
          const log = git(repo, ["log", "--format=%H %B", tip]);
          if (log === null) {
            blocked += 1;
            persistBlocked(store, task, version, token, rec, "branch_log_failed");
            continue;
          }
          shas = [];
          let curSha = "";
          let curBody = [];
          const flush = () => {
            if (!isSha(curSha)) return;
            if (curBody.some((l) => l.trim() === "Fleet-Task: " + task)) shas.push(curSha);
          };
          for (const line of log.split("\n")) {
            const m = line.match(/^([0-9a-f]{40}) (.*)$/);
            if (m) { flush(); curSha = m[1]; curBody = [m[2]]; }
            else if (curSha) curBody.push(line);
          }
          flush();
        }
        const own = [];
        for (const sha of shas) {
          const msg = git(repo, ["show", "-s", "--format=%B", sha]) || "";
          if (msg.split("\n").some((l) => l.trim() === "Fleet-Task: " + task)) own.push(sha);
          else if (!/Fleet-Task: /.test(msg)) own.push(sha); // no trailer at all: it is on this attempts branch after the base
          // A sha whose trailer names ANOTHER task is neither this attempt nor blocked: it
          // belongs to whoever wrote it, so it stays uncounted here.
        }
        if (base && shas.length === 0) {
          // A real empty range: branch == base, nothing to backfill. recovered, not blocked.
          recovered += 1;
          continue;
        }
        if (!base && own.length === 0) {
          // No base and the branch carries NO task-trailer commit at all: ambiguity, not zero.
          blocked += 1;
          persistBlocked(store, task, version, token, rec, "no_task_commit_on_branch");
          continue;
        }
        if (base && own.length === 0 && shas.length > 0) {
          blocked += 1;
          persistBlocked(store, task, version, token, rec, "all_shas_foreign");
          continue;
        }
        // 3) Idempotent backfill: one row per post-base sha of this attempt.
        for (const sha of own) enqueueOne(store, task, version, token, rec, sha);
        recovered += 1;
      }
    }

    function collectTrailers(repo, task) {
      // No branch recorded: scan every local branch for the task commit trailer.
      if (!repo || !fs.existsSync(repo)) return null;
      const refs = git(repo, ["for-each-ref", "--format=%(objectname)", "refs/heads"]);
      if (refs === null) return null;
      const seen = new Set();
      const out = [];
      for (const ref of refs.split("\n").filter(isSha)) {
        // %x1e (record separator) splits sha/body; %B may itself contain x00? no — use
        // a two-field format: sha on one line, then the body up to the next sha marker.
        const log = git(repo, ["log", "--format=%H%n%B%n%x1e", "-50", ref]) || "";
        for (const chunk of log.split("\x1e")) {
          const lines = chunk.split("\n").filter((l, i) => !(i === chunk.split("\n").length - 1 && l === ""));
          if (!lines.length) continue;
          const sha = lines[0].trim();
          if (!isSha(sha) || seen.has(sha)) continue;
          const body = lines.slice(1).join("\n");
          if (body.split("\n").some((l) => l.trim() === "Fleet-Task: " + task)) { seen.add(sha); out.push(sha); }
        }
      }
      return out;
    }
    function enqueueOne(store, task, version, token, rec, sha) {
      const r = cq("enqueue", ["--store", store, "--task", task, "--version", version, "--token", token,
        "--sha", sha, ...(rec.attempt_id ? ["--attempt", rec.attempt_id] : []),
        ...(rec.branch ? ["--branch", rec.branch] : []), ...(rec.base_sha ? ["--base", rec.base_sha] : []),
        ...(rec.repo ? ["--repo", rec.repo] : [])]);
      if (r.status !== 0) { exceptions.push({ task, attempt: rec.attempt_id, sha, why: "enqueue_fenced_" + r.status }); return; }
      // A row enqueued by recovery is in stage `recovered` from creation; move it to the
      // unit-2 terminal `committed` only when it is new (an existing row keeps its stage).
      if (r.out && r.out.existing === false) {
        const t = cq("transition", ["--store", store, "--task", task, "--version", version, "--token", token, "--sha", sha, "--to", "committed", "--detail", "recovery-backfill"]);
        if (t.status !== 0) exceptions.push({ task, attempt: rec.attempt_id, sha, why: "recovered_transition_" + t.status });
      }
    }
    function persistBlocked(store, task, version, token, rec, why, shas) {
      // Durable blocked (plan unit 2): one blocked ROW per ambiguous candidate sha when the
      // sha is known; otherwise the attempt record itself carries the state (attempt-close
      // --state failed + detail blocked:<why>) so the ambiguity is never silently zero.
      if (Array.isArray(shas) && shas.length > 0) {
        for (const sha of shas) {
          const e = cq("enqueue", ["--store", store, "--task", task, "--version", version, "--token", token, "--sha", sha,
            ...(rec.attempt_id ? ["--attempt", rec.attempt_id] : []), ...(rec.branch ? ["--branch", rec.branch] : []), ...(rec.repo ? ["--repo", rec.repo] : [])]);
          if (e.status !== 0) { exceptions.push({ task, attempt: rec.attempt_id, sha, why: "blocked_enqueue_" + e.status }); continue; }
          const t = cq("transition", ["--store", store, "--task", task, "--version", version, "--token", token, "--sha", sha, "--to", "blocked", "--detail", why]);
          if (t.status !== 0) exceptions.push({ task, attempt: rec.attempt_id, sha, why: "blocked_transition_" + t.status });
        }
        return;
      }
      // No sha to hang a row on: the attempt record itself carries the durable blocked state.
      exceptions.push({ task, attempt: rec.attempt_id, why: "blocked:" + why });
      const r = cq("attempt-close", ["--store", store, "--task", task, "--attempt", rec.attempt_id, "--state", "failed", "--detail", "blocked:" + why]);
      if (r.status !== 0) exceptions.push({ task, attempt: rec.attempt_id, why: "blocked_record_failed_" + r.status });
    }

    process.stdout.write(JSON.stringify({ attempts, recovered, blocked, kept, skipped }) + "\n");
    if (exceptions.length > 0) {
      for (const e of exceptions) process.stderr.write("refill-sweep-completion-recovery: " + JSON.stringify(e) + "\n");
    }
    // kept (alive/unknown executors) is not a failure — the attempt stays open for a later
    // round. blocked is reported, exit 0: recovery did its job by making the ambiguity durable.
    process.exit(0);
  ' "$CR_STORE" "$CR_CQ_JS" "${REFILL_CLAIM_PROC_ROOT:-}" "$REPO_ROOT"
  exit $?
fi

# ---- resident observability (deliverable 4) ----------------------------------------------------------------------
# The state dir for the read-only readings: --state-dir, else the contract's state/ under
# AUTOPILOT_HOME/HOME, else lib/state-dir.js's own resolution. NEVER a shared temp root: a
# reading taken from the wrong dir would report another batch's numbers.
obs_state_dir="${REPORT_STATE_DIR:-}"
if [ -z "$obs_state_dir" ]; then
  obs_state_dir="$(node -e '
    const { stateDir } = require(process.argv[1]);
    process.stdout.write(stateDir());
  ' "$SELF_DIR/lib/state-dir.js" 2>/dev/null)" || obs_state_dir=""
fi
if [ -z "$obs_state_dir" ]; then
  obs_state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
fi
# The claim store and the liveness probe root refill-claim.sh reads; the same two seams the
# claim script itself uses, so a fixture that fakes liveness moves both sides together.
obs_claim_store="${REFILL_CLAIM_STORE:-$obs_state_dir/refill-claims}"
obs_runs_dir="${RUNS_DIR_ARG:-${AUTOPILOT_REFILL_DISPATCH_RUN_DIRS:-${AUTOPILOT_DISPATCH_RUNS_DIR:-}}}"
# Split a colon-separated seat filter into shell words. Unset/empty means "every seat".
obs_seats=()
if [ -n "$SEAT_FILTER" ]; then
  IFS=':' read -r -a obs_seats <<< "${SEAT_FILTER%%,*}"
fi
OBS_SEAT_ARGS=()
for s in ${obs_seats[@]+"${obs_seats[@]}"}; do OBS_SEAT_ARGS+=(--seat "$s"); done
# Defaults live in the data file (PM: settings in data, not hardcoded). Env still overrides
# the query; --window still overrides the file window. A missing/unreadable file fails closed
# for --batch-read when the env query is unset, rather than inventing a query.
RESIDENT_SOURCE_CFG="$SELF_DIR/lane-pipe/resident-source.json"
if [ "$BATCH_READ" -eq 1 ]; then
  if [ ! -r "$RESIDENT_SOURCE_CFG" ]; then
    echo "refill-sweep: resident source config unreadable: $RESIDENT_SOURCE_CFG" >&2
    exit 2
  fi
  if [ -z "${RESIDENT_SOURCE_QUERY:-}" ]; then
    RESIDENT_SOURCE_QUERY="$(timeout 10 node -e '
      const fs = require("fs");
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const fleet = process.argv[2] || "";
      const q = cfg && typeof cfg.source_query === "string" ? cfg.source_query.trim() : "";
      if (!q) process.exit(2);
      process.stdout.write(q.replace(/\{fleet\}/g, JSON.stringify(fleet)));
    ' "$RESIDENT_SOURCE_CFG" "$FLEET")" || { echo "refill-sweep: resident source_query missing in $RESIDENT_SOURCE_CFG" >&2; exit 2; }
  fi
  if [ -z "${OBS_WINDOW_ARG:-}" ]; then
    OBS_WINDOW_ARG="$(timeout 10 node -e '
      const fs = require("fs");
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const w = cfg ? cfg.window : null;
      if (w === null || w === undefined || w === "") process.exit(0);
      if (typeof w !== "string") process.exit(2);
      process.stdout.write(w);
    ' "$RESIDENT_SOURCE_CFG")" || { echo "refill-sweep: resident window default unreadable in $RESIDENT_SOURCE_CFG" >&2; exit 2; }
  fi
fi

# Deliverable 4a: --status. Read-only live reading — per seat, how many tickets are running
# RIGHT NOW and which ones. Two independent sources are cross-checked and neither is trusted
# alone: the claim store (what this rail believes it dispatched) and actual liveness evidence
# (is the executor pid alive, is a dispatch manifest still open with a live pid).
# A ticket is active only when a source positively proves liveness. Everything else — a lease
# past lease_until, an executor whose state is unknown, a claim that carries no pid at all, a
# claim the store cannot be read into — is LISTED as undecidable and counted in its own bucket.
# Undecidable is never "finished" and never "active": the header and the row both say so.
# It claims nothing, starts nothing, releases nothing, and takes the sweep's single-instance
# lock neither (a reading must never be blocked by, nor block, a sweep round).
if [ "$STATUS" -eq 1 ] || [ "$BATCH_READ" -eq 1 ]; then
  obs_mode="--status"
  [ "$BATCH_READ" -eq 1 ] && obs_mode="--batch-read"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const { execFileSync } = require("child_process");
    const [mode, stateDir, storeDir, runsDirsArg, procRoot, sourceQuery, fleetBin, jsonOut, windowArg, ...seatArgs] = process.argv.slice(1);
    const wantSeats = new Set();
    for (let i = 0; i < seatArgs.length; i += 2) if (seatArgs[i] === "--seat") wantSeats.add(seatArgs[i + 1]);
    const isJson = jsonOut === "1";
    const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
    const member = (a) => { const s = String(a ?? ""); return s.includes("/") ? s.split("/").pop() : s; };

    // ---- liveness: the same probe refill-claim.sh uses, so both sides agree ----------------------------
    // REFILL_CLAIM_PROC_ROOT/<pid> = alive|dead|unknown when the fixture pins liveness; otherwise
    // the real pid probe. A remaining /proc entry is NOT a confirmed exit (refill-claim.sh).
    // The seam answers ONLY the pids it names. A pid it has no file for falls through to the real
    // probe rather than reading "unknown": the fixture pins the executor of the CLAIM, and the
    // second liveness source (the pid inside a dispatch manifest) is a different pid the fixture
    // never wrote. Answering "unknown" there would leave the manifest unable to prove anything,
    // which is the one thing this cross-check exists to test.
    function pidState(pid) {
      if (procRoot) {
        const pinned = path.join(procRoot, String(pid));
        try {
          const s = fs.readFileSync(pinned, "utf8").split("\n")[0].trim();
          return s === "alive" || s === "dead" || s === "unknown" ? s : "unknown";
        } catch (e) {
          if (e && e.code !== "ENOENT") return "unknown"; // unreadable file: not a confirmed state
          // No file for this pid: the fixture did not pin it, so probe for real.
        }
      }
      if (!/^[0-9]+$/.test(String(pid ?? ""))) return "unknown";
      try { process.kill(Number(pid), 0); return "alive"; }
      catch (err) {
        if (err && err.code === "EPERM") return "unknown"; // another user pid: no confirmed exit
        try { fs.statSync("/proc/" + pid); return "unknown"; } catch { return "dead"; }
      }
    }

    // ---- the claim store: every active claim, grouped by seat ------------------------------------------
    function readClaims() {
      const rows = [];
      const problems = [];
      let active;
      try { active = fs.readdirSync(path.join(storeDir, "active")); }
      catch (e) { return { rows, problems: [{ seat: "-", ticket: "-", why: "claim_store_unreadable" }] }; }
      const walk = (dir) => {
        let names = [];
        try { names = fs.readdirSync(dir); } catch { return; }
        for (const name of names) {
          const p = path.join(dir, name);
          let st; try { st = fs.statSync(p); } catch { continue; }
          if (!st.isDirectory()) continue;
          const claim = path.join(p, "claim.json");
          if (!fs.existsSync(claim)) { walk(p); continue; }
          let j;
          try { j = JSON.parse(fs.readFileSync(claim, "utf8")); }
          catch { rows.push({ seat: "-", ticket: name, version: "-", why: "claim_unreadable", active: false, undecidable: true }); continue; }
          rows.push({
            seat: member(j && j.seat), ticket: (j && j.ticket) || name, version: (j && j.version) || "-",
            run: (j && j.run) || null,
            // The executor as it was written: a pid is a NUMBER in the store, and the reading must
            // not silently retype it. A caller comparing this row to the store needs the same
            // shape back. (No apostrophe in this comment: the program is single-quoted.)
            executor: j && j.executor === undefined ? null : j.executor,
            lease_until: j && j.lease_until,
            acquired_at: j && j.acquired_at, active: true, undecidable: false,
          });
        }
      };
      walk(path.join(storeDir, "active"));
      return { rows, problems };
    }

    // ---- live dispatch manifests: an open manifest with a live pid is liveness evidence ---------------
    function liveManifests() {
      const out = new Map();
      const dirs = String(runsDirsArg || "").split(":").map((d) => d.trim()).filter(Boolean);
      for (const dir of dirs) {
        let names; try { names = fs.readdirSync(dir); } catch { continue; }
        for (const name of names) {
          if (!name.endsWith(".manifest.json")) continue;
          let j; try { j = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
          if (!j || typeof j !== "object" || Array.isArray(j)) continue;
          if (j.ended_at !== null && j.ended_at !== undefined && String(j.ended_at) !== "") continue;
          const id = typeof j.fleet_task === "string" && ULID.test(j.fleet_task) ? j.fleet_task : null;
          if (!id) continue;
          if (typeof j.pid === "number" && j.pid > 0 && pidState(j.pid) === "alive") out.set(id, { pid: j.pid });
        }
      }
      return out;
    }

    // ---- classify one claim against the liveness evidence ----------------------------------------------
    function classifyClaim(c, manifests, nowMs) {
      const manifestAlive = manifests.has(c.ticket);
      if (c.executor === null || c.executor === undefined || c.executor === "") {
        return { ...c, active: false, undecidable: true, why: "executor_missing" };
      }
      const st = pidState(c.executor);
      const leaseStale = typeof c.lease_until === "number" && c.lease_until < nowMs;
      // A stale lease never frees the slot (refill-claim.sh contract), but it IS listed: an
      // expired lease whose executor is still alive is exactly the state the header calls out.
      if (st === "alive" || manifestAlive) return { ...c, active: true, undecidable: false, why: null, executor_state: st, lease_stale: leaseStale };
      if (st === "unknown") return { ...c, active: false, undecidable: true, why: "executor_unknown", executor_state: st, lease_stale: leaseStale };
      // Confirmed dead with no open manifest: the claim is stale, not active — and never
      // "finished" either, because nothing here verified an outcome. Listed as stale.
      return { ...c, active: false, undecidable: true, why: leaseStale ? "lease_expired_executor_dead" : "executor_dead", executor_state: st, lease_stale: leaseStale };
    }

    // ---- the ticket-source query: new tickets during the window, counted, never assumed zero ----------
    // The window is the scope of the query, so a window that is not pinned, or is malformed, means
    // the query would run against literal null bounds and answer a question nobody asked. That is
    // not zero, so the query does not run at all and the window reason is reported instead.
    // A row that carries no Crockford ULID is not "zero tickets": dropping it would silently
    // shorten the count, so the whole answer is unparseable.
    // The shipped default query is `fleet tasks --all --json` (resident-source.json): the live
    // fleet CLI has NO server-side created-since flag (`fleet tasks --created-since` dies on
    // "unknown flag", rc 1 — the source_query_failed the 2026-12-20 pilot live run hit), and
    // `tasks --json` drops terminal rows, so a ticket created in the window that already closed
    // would never appear. `--all` still returns recently finished rows. The window scope is
    // applied HERE: a row counts as new when its created_at is at or after the window start. A
    // row whose created_at is absent or unparseable is NOT "before the window" — an unknown is
    // never zero, so it counts (the count can only stay at-or-above truth, failing acceptance
    // when it cannot prove zero, which is the direction that never invents a zero).
    function newTicketQuery(window) {
      const q = sourceQuery;
      if (!q) return { ok: false, reason: "source_query_not_configured", count: null, rows: [] };
      if (!window || window.ok !== true) {
        return { ok: false, reason: (window && window.reason) || "batch_window_not_pinned", count: null, rows: [] };
      }
      try {
        const cmd = q.replace(/\{from_ms\}/g, String(window.from)).replace(/\{to_ms\}/g, String(window.to));
        const text = execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8", timeout: 20000, maxBuffer: 256 * 1024 * 1024 });
        let rows; try { rows = JSON.parse(text); } catch { return { ok: false, reason: "source_query_unparseable", count: null, rows: [] }; }
        if (!Array.isArray(rows)) return { ok: false, reason: "source_query_not_a_list", count: null, rows: [] };
        const ids = [];
        for (const r of rows) {
          const v = r && typeof r === "object" ? (r.task_id || r.id) : r;
          if (!(typeof v === "string" && ULID.test(v))) return { ok: false, reason: "source_query_unparseable", count: null, rows: [] };
          const at = r && typeof r === "object" && r.created_at != null ? Date.parse(String(r.created_at)) : NaN;
          if (Number.isFinite(at) && at < window.from) continue; // provably created before the window: not new
          ids.push(v);
        }
        return { ok: true, reason: null, count: ids.length, rows: ids };
      } catch (e) {
        return { ok: false, reason: "source_query_failed", count: null, rows: [] };
      }
    }

    const { rows: claims, problems } = readClaims();
    const manifests = liveManifests();
    const nowMs = Date.now();
    const bySeat = new Map();
    const addSeat = (s) => { if (!bySeat.has(s)) bySeat.set(s, { seat: s, running: 0, tickets: [], undecidable: [], stale: [] }); return bySeat.get(s); };
    const inScope = (s) => wantSeats.size === 0 || wantSeats.has(s) || wantSeats.has(member(s));

    if (mode === "--status") {
      // Every seat named by a claim, plus every seat the filter asked for (an empty seat still
      // prints a row with 0 rather than silently disappearing from the reading).
      for (const c of claims) {
        const seat = c.seat || "-";
        if (!inScope(seat)) continue;
        const row = addSeat(seat);
        const cls = classifyClaim(c, manifests, nowMs);
        if (cls.active) { row.running += 1; row.tickets.push({ ticket: cls.ticket, version: cls.version, run: cls.run, executor: cls.executor, lease_stale: cls.lease_stale === true }); }
        else if (cls.why === "executor_dead" || cls.why === "lease_expired_executor_dead") row.stale.push({ ticket: cls.ticket, version: cls.version, why: cls.why });
        else row.undecidable.push({ ticket: cls.ticket, version: cls.version, why: cls.why });
      }
      for (const s of wantSeats) addSeat(s);
      const seats = [...bySeat.values()].sort((a, b) => (a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0));
      if (isJson) {
        process.stdout.write(JSON.stringify({ mode: "status", at: new Date(nowMs).toISOString(), store: storeDir, seats, exceptions: problems }) + "\n");
      } else {
        for (const s of seats) {
          process.stdout.write(`[status] seat=${s.seat} running=${s.running} tickets=${s.tickets.map((t) => t.ticket).join(",") || "-"} stale=${s.stale.length} undecidable=${s.undecidable.length}\n`);
          for (const t of s.tickets) process.stdout.write(`  active   ${t.ticket} version=${t.version} run=${t.run || "-"} executor=${t.executor}${t.lease_stale ? " lease_stale" : ""}\n`);
          for (const u of s.undecidable) process.stdout.write(`  undecidable ${u.ticket} version=${u.version} why=${u.why}\n`);
          for (const u of s.stale) process.stdout.write(`  stale    ${u.ticket} version=${u.version} why=${u.why}\n`);
        }
        for (const p of problems) process.stdout.write(`[status-exception] seat=${p.seat} ticket=${p.ticket} why=${p.why}\n`);
        process.stdout.write(`[status-note] undecidable and stale rows are NOT completed and NOT active; they are listed for a human.\n`);
      }
      // The reading itself succeeded; an undecidable row is a listed state, not a failure.
      process.exit(0);
    }

    // ---- --batch-read ----------------------------------------------------------------------------------
    // Three readings: seat A, seat B, and the sum. Each is (main-line tokens) / (tickets really
    // accepted and closed), with the raw measurement and the query scope attached.
    // Denominator: the DISTINCT original tickets that were verified item-by-item AND really
    // accepted and closed — a result record with verdict=success, writeback=written,
    // terminal=merged, and every done_when item carrying its own evidence ref. Anything else
    // (an exception record, a missing evidence ref, an unconfirmed writeback) never enters it,
    // so "zero closures" stays zero and never turns into a free success.
    // Numerator: the main-line tokens attributable to this batch window. Missing usage is
    // missing: the ratio prints 不可計算 with its reason, never 0.
    // Window: --window <from_ms>,<to_ms> when given (the caller pins batch start and report end).
    // Absent or unreadable, usage is unattributable and every ratio says so.
    const window = readBatchWindow(windowArg);
    function readBatchWindow(arg) {
      if (typeof arg === "string" && /^\d+,\d+$/.test(arg.trim())) {
        const [from, to] = arg.trim().split(",").map(Number);
        if (from >= 0 && to > from) return { from, to, source: "--window", ok: true, reason: null };
        return { from: null, to: null, source: "--window", ok: false, reason: "window_malformed" };
      }
      return { from: null, to: null, source: "none", ok: false, reason: "batch_window_not_pinned" };
    }

    const runsDirs = String(runsDirsArg || "").split(":").map((d) => d.trim()).filter(Boolean);
    const records = [];
    const recordProblems = [];
    for (const dir of runsDirs) {
      let names;
      try { names = fs.readdirSync(dir).filter((f) => /^ticket-run-.*\.json$/.test(f)); }
      catch { recordProblems.push({ dir, why: "records_dir_unreadable" }); continue; }
      for (const f of names.sort()) {
        let j;
        try { j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); }
        catch { recordProblems.push({ file: f, why: "record_unreadable" }); continue; }
        if (j && typeof j !== "object") { recordProblems.push({ file: f, why: "record_unreadable" }); continue; }
        records.push({ file: f, ...(j || {}) });
      }
    }
    // One seat per accepted ticket. A ticket accepted twice (a retry under a second run id)
    // counts once: the denominator is distinct tickets, not records.
    const acceptedBySeat = new Map(); // seat -> Set<ticket>
    for (const r of records) {
      const seat = member(r.owner) || "-";
      if (!inScope(seat)) continue;
      if (r.verdict !== "success" || r.writeback !== "written" || r.terminal !== "merged") continue;
      if (typeof r.task !== "string" || !ULID.test(r.task)) continue;
      const dw = Array.isArray(r.done_when) ? r.done_when : [];
      const evidenced = dw.length > 0 && dw.every((d) => d && typeof d.ref === "string" && d.ref.trim() !== "");
      if (!evidenced) continue; // an item without its own evidence ref is not "verified item by item"
      if (!acceptedBySeat.has(seat)) acceptedBySeat.set(seat, new Set());
      acceptedBySeat.get(seat).add(r.task);
    }
    const seatsInBatch = new Set(acceptedBySeat.keys());
    for (const s of wantSeats) seatsInBatch.add(s);

    // The token side: the dispatch usage ledger (dispatch-usage.js rows) filtered to the window.
    // Rows of one run_id are read last-row-wins, then summed across every distinct run in the
    // window. A ledger that cannot be read, or a window that is not pinned, leaves tokens null.
    const tokenSource = { ledger: stateDir, window: window.source, from: window.from, to: window.to };
    let ledgerNames = [];
    try { ledgerNames = fs.readdirSync(stateDir).filter((f) => /^dispatch-usage-\d{6}\.jsonl$/.test(f)); }
    catch { ledgerNames = []; }
    const usageRows = [];
    const usageProblems = [];
    const lastByRun = new Map();
    for (const f of ledgerNames.sort()) {
      let text;
      try { text = fs.readFileSync(path.join(stateDir, f), "utf8"); }
      catch { usageProblems.push({ file: f, why: "ledger_unreadable" }); continue; }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { usageProblems.push({ file: f, why: "ledger_row_unparseable" }); continue; }
        if (!j || typeof j !== "object") continue;
        lastByRun.set(String(j.run_id || "-"), j);
      }
    }
    const usageKeys = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "reasoning_tokens"];
    // The total sums every column but reasoning_tokens: that one is a share of output_tokens
    // (the agy thinking_tokens field, measured), so adding it again would count the thinking twice.
    const sumKeys = usageKeys.filter((k) => k !== "reasoning_tokens");
    // Every run inside the window; `usage_missing` counts the ones that carry no usage at all.
    const inWindow = (row) => {
      const at = typeof row.ended_at === "number" ? row.ended_at * 1000
        : typeof row.started_at === "number" ? row.started_at * 1000 : null;
      if (at === null) return false;
      return at >= window.from && at <= window.to;
    };
    const rowsFor = (seat) => [...lastByRun.values()].filter((row) => !seat || member(row.seat) === seat || row.seat === seat);
    // Usage counts as PRESENT only when the row carries at least one numeric field. An object
    // with no numbers in it (a stub, a truncated write, a differently-named field) is a missing
    // numerator, not a free 0; an explicit numeric 0 is real usage and does sum.
    const hasNumericUsage = (u) => !!u && usageKeys.some((k) => typeof u[k] === "number" && u[k] >= 0);
    const tokensFor = (seat) => {
      const rows = rowsFor(seat);
      const scoped = window.ok ? rows.filter(inWindow) : rows;
      if (!window.ok || scoped.length === 0) return { tokens: null, reason: window.ok ? "token_usage_missing" : (window.reason || "batch_window_not_pinned"), runs: scoped.length };
      let total = 0;
      let missing = 0;
      for (const row of scoped) {
        const u = row.usage && typeof row.usage === "object" ? row.usage : null;
        if (!hasNumericUsage(u)) { missing += 1; continue; }
        for (const k of sumKeys) if (typeof u[k] === "number" && u[k] >= 0) total += u[k];
      }
      // Any missing numerator makes the sum an under-count, and an under-count divided by tickets
      // reads as a real cost. Only a complete set of rows yields a number.
      if (missing > 0) return { tokens: null, reason: "token_usage_missing", runs: scoped.length };
      return { tokens: total, reason: null, runs: scoped.length };
    };

    const ratioRow = (label, seat) => {
      const closed = acceptedBySeat.has(seat) ? acceptedBySeat.get(seat).size : 0;
      const t = tokensFor(seat === null ? null : seat);
      const base = { label, seat: seat || "-", closed, tokens: t.tokens, token_runs: t.runs, reason: t.reason };
      if (closed <= 0) return { ...base, per_ticket: "不可計算", value_reason: "zero_accepted_tickets" };
      if (t.tokens === null) return { ...base, per_ticket: "不可計算", value_reason: t.reason || "token_usage_missing" };
      return { ...base, per_ticket: Math.round((t.tokens / closed) * 100) / 100, value_reason: null };
    };
    // The sum: every seat in the batch (or every seat the filter named), tokens summed the same way.
    const sumClosed = [...acceptedBySeat.values()].reduce((n, s) => n + s.size, 0);
    const sumTokens = tokensFor(null);
    const sumRow = (() => {
      const base = { label: "total", seat: "-", closed: sumClosed, tokens: sumTokens.tokens, token_runs: sumTokens.runs, reason: sumTokens.reason };
      if (sumClosed <= 0) return { ...base, per_ticket: "不可計算", value_reason: "zero_accepted_tickets" };
      if (sumTokens.tokens === null) return { ...base, per_ticket: "不可計算", value_reason: sumTokens.reason || "token_usage_missing" };
      return { ...base, per_ticket: Math.round((sumTokens.tokens / sumClosed) * 100) / 100, value_reason: null };
    })();
    const readings = [];
    for (const seat of [...seatsInBatch].sort()) readings.push(ratioRow(seat, seat));
    readings.push(sumRow);

    // New tickets during the window, through the ticket-source query. An unconfigured or failing
    // query is NOT zero: it is an unknown, and an unknown fails acceptance the same way a
    // non-zero count does — a reading that cannot prove zero may not claim zero.
    const srcQuery = newTicketQuery(window);
    const acceptanceOk = srcQuery.ok && srcQuery.count === 0;
    if (isJson) {
      process.stdout.write(JSON.stringify({
        mode: "batch-read", at: new Date(nowMs).toISOString(),
        window: { source: window.source, from: window.from, to: window.to, ok: window.ok, reason: window.reason },
        token_source: tokenSource, readings, new_tickets: srcQuery,
        raw: { records: records.length, records_dir: runsDirs, record_problems: recordProblems, usage_problems: usageProblems, ledger: stateDir },
      }) + "\n");
    } else {
      process.stdout.write(`[batch-read-window] source=${window.source} from=${window.from === null ? "-" : window.from} to=${window.to === null ? "-" : window.to} ok=${window.ok ? "yes" : "no"} reason=${window.reason || "-"}\n`);
      for (const r of readings) {
        process.stdout.write(`[batch-read] ${r.label} seat=${r.seat} closed=${r.closed} tokens=${r.tokens === null ? "missing" : r.tokens} token_runs=${r.token_runs} per_ticket=${r.per_ticket} reason=${r.value_reason || "-"}\n`);
      }
      process.stdout.write(`[batch-read-new-tickets] count=${srcQuery.count === null ? "unknown" : srcQuery.count} query=${srcQuery.reason || "ok"} scope=${window.ok ? `${window.from}..${window.to}` : "unpinned"}\n`);
      process.stdout.write(`[batch-read-scope] records_dir=${runsDirs.join(",") || "-"} records=${records.length} ledger=${stateDir}\n`);
      for (const p of recordProblems) process.stdout.write(`[batch-read-exception] ${JSON.stringify(p)}\n`);
      for (const p of usageProblems) process.stdout.write(`[batch-read-exception] ${JSON.stringify(p)}\n`);
    }
    if (!acceptanceOk) {
      const why = !srcQuery.ok && !window.ok ? `batch window not usable (${window.reason}): the ticket-source query was not run, so zero new tickets is unproven`
        : srcQuery.ok ? `new tickets during the window: ${srcQuery.count} (${srcQuery.rows.join(",")})` : `ticket-source query did not prove zero (${srcQuery.reason})`;
      process.stdout.write(`[batch-read-failure] acceptance FAILS: ${why}\n`);
      process.exit(1);
    }
    process.exit(0);
  ' -- "$obs_mode" "$obs_state_dir" "$obs_claim_store" "$obs_runs_dir" "${REFILL_CLAIM_PROC_ROOT:-}" \
    "${RESIDENT_SOURCE_QUERY:-}" "$FLEET" "$JSON_OUT" "$OBS_WINDOW_ARG" ${OBS_SEAT_ARGS[@]+"${OBS_SEAT_ARGS[@]}"}
  exit $?
fi

# Deliverable 1: replayable pick + evidence. Leaves before the single-instance lock and
# before any refill start. Fleet I/O stays on $FLEET (tests stub it); the classifier does
# not guess a bucket and does not dispatch unless the resolver confirms a3b.
if [ "$INTAKE" -eq 1 ]; then
  [ -n "$SEAT_FILTER" ] || { echo "refill-sweep: --intake-snapshot requires --seat" >&2; exit 2; }
  member="${SEAT_FILTER##*/}"
  queue_json="$(timeout 20 "$FLEET" tasks --assignee "$member" --json 2>/dev/null)" || queue_json=""
  intake_file="$(mktemp -t refill-intake-XXXXXX.json)" || { echo "refill-sweep: mktemp failed" >&2; exit 1; }
  intake_queue_file="$(refill_json_spill intake-queue "$queue_json")" || { rm -f "$intake_file"; echo "refill-sweep: mktemp failed" >&2; exit 1; }
  intake_rc=0
  refill_node_retry node -e '
    const fs = require("fs");
    const { spawnSync } = require("child_process");
    let rows;
    try { rows = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { fs.writeFileSync(process.argv[2], ""); process.exit(1); }
    if (!Array.isArray(rows)) { fs.writeFileSync(process.argv[2], ""); process.exit(1); }
    const fleet = process.argv[3];
    const out = [];
    for (const row of rows) {
      if (row && typeof row === "object" && (row.task_id || row.id) && (row.work || row.awaiting_receipt === true || row.startable === true || row.merged === true || row.dispatched === true || row.unreadable === true)) {
        out.push(row);
        continue;
      }
      const id = typeof row === "string" ? row : (row && (row.task_id || row.id));
      if (typeof id !== "string") { out.push({ unreadable: true }); continue; }
      const shown = spawnSync(fleet, ["task", "show", id, "--json"], { encoding: "utf8", timeout: 20000 });
      if (shown.status !== 0 || !shown.stdout) { out.push({ task_id: id, unreadable: true }); continue; }
      try { out.push(JSON.parse(shown.stdout)); }
      catch { out.push({ task_id: id, unreadable: true }); }
    }
    fs.writeFileSync(process.argv[2], JSON.stringify(out));
  ' "$intake_queue_file" "$intake_file" "$FLEET" || intake_rc=$?
  if [ "$intake_rc" -ne 0 ]; then
    refill_record_node_fail shared "node intake queue" "$intake_rc"
    rm -f "$intake_file"
    echo "refill-sweep: intake queue unreadable" >&2
    exit 1
  fi
  resolve_cmd="${RESIDENT_INTAKE_RESOLVE:-$SELF_DIR/resolve-dispatch.sh}"
  dispatch_cmd="${RESIDENT_INTAKE_DISPATCH:-$SELF_DIR/dispatch-ticket.sh}"
  calls_file="${RESIDENT_INTAKE_CALLS:-}"
  intake_args=(--seat "$member" --tickets "$intake_file" --resolve "$resolve_cmd" --dispatch "$dispatch_cmd" --repo-root "$REPO_ROOT")
  [ -n "$RUN_ID" ] && intake_args+=(--run-id "$RUN_ID")
  [ -n "$calls_file" ] && intake_args+=(--calls "$calls_file")
  node "$SELF_DIR/lib/resident-intake.js" "${intake_args[@]}"
  intake_rc=$?
  rm -f "$intake_file"
  exit "$intake_rc"
fi

# The state directory: AUTOPILOT_HOME's state/ is the contract's path; AUTOPILOT_STATE_DIR (what
# lib/state-dir.js resolves) overrides it wholesale.
state_dir="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
lock_file="$state_dir/refill-sweep.lock"
# Start bookkeeping for non-dry-run rounds: one log per started task, one jsonl row per start.
# START_TIMEOUT_SECS is hardcoded (not a new AUTOPILOT_* knob: check-config-docs.js gates
# unregistered env vars) and matches the default a 補單 handoff would have used.
START_TIMEOUT_SECS=14400
starts_log_dir="$state_dir/refill-sweep"
starts_jsonl="$state_dir/refill-sweep-starts.jsonl"
# Sweep-global census state, filled lazily by sweep_global_prepare() only after a
# seat's prescan finds a marked ticket (no-marked rounds never scan locks/board).
lock_ids=""
# lock_count_ids: the subset of lock_ids that is COUNTED in the census (live, indeterminate,
# and stale-own locks retained by a still-live signal). The seat walk dedupes against THIS
# list; lock_ids additionally holds refused releases, which are off the startable list but
# still judged for liveness (point 4 of the 在跑 review: "excluded from the count" and "no
# longer checked for liveness" are separate).
lock_count_ids=""
digest_total=0
# Sweep-wide start counter for the gateway headroom (GATEWAY_IN_FLIGHT +
# SWEEP_STARTED): per-seat `started` resets each sweep_seat, so without this
# every seat could budget against the same in-flight count and overshoot.
SWEEP_STARTED=0
digest_unreadable=0
running_counts=""
board_json=""
GATEWAY_IN_FLIGHT=""
sweep_global_prepared=0

# ---- running detection beyond the digest locks ----------------------------------------------------------------------
# "In flight" (the 在跑 count) has ONE definition, three signals (the old blanket counts —
# every state=running label and every ACTIVE digest lock — wedged a seat at per_seat_cap while
# nothing actually ran):
#   live_child   — an unfinished fleet child record whose task equals the id (one `fleet child
#                  live --json` read per sweep); a lane registered by lane.sh with
#                  `fleet child start --seat <seat> --task <id>` shows up here even when its
#                  dispatch runs from another clone, outside this repo's manifests and worktrees.
#                  The gateway in-flight count (board_live) is the per-seat form of this signal.
#   progress     — a queue row's last_progress_at inside REFILL_SWEEP_LIVE_MINUTES (default
#                  30 minutes) — EVERY row that carries a value, in any state, deduped by
#                  ticket id against the other signals. A present value that cannot be parsed
#                  is IN FLIGHT, never stale (an unparseable progress must not free a seat).
#                  A just-started dispatch has no progress yet, so the fresh-lock signal
#                  below covers it.
#   fresh lock   — its digest:<id> fleet lock was taken inside that same window. A lock row
#                  without an acquire time is dated from expires_at minus the dispatch-refill
#                  LOCK_TTL_SECS; neither usable = the age is undecidable and the lock is
#                  COUNTED (fail closed: an unreadable age must never free a held slot).
# A state=running queue row is judged by the same rule (a stuck label is not a live run). A
# SELF-HELD digest lock that ages out of the window is released only when no other in-flight
# signal still holds the ticket and every liveness read succeeded: a live child, a task or
# queue-row last_progress_at inside the window, or a liveness read that cannot be made keeps
# the lock
# HELD and counted like a live one (fail closed, one stderr line naming the ticket and the
# reason — the lock's own age is the third signal, and a stale lock is by definition outside
# the window, so only the other two plus the reads' readability are checked). With none of
# those the sweep releases it through the existing lock release. A refused release leaves the
# ticket off the startable list (lock_ids) but NOT off the liveness checks (lock_count_ids);
# a not_holder lock is only logged — no retry, no impersonation of another identity; a dry
# run disposes nothing. The pre-candidate signals keep their own windows and still count:
#   manifest     — a dispatch-hetero run manifest whose fleet_task is the id, ended_at is absent
#                  and its pid is still alive (kill -0; EPERM counts alive, the pid belongs to
#                  another user, same rule as dispatch-status.js probePid);
#   worktree     — a git worktree whose HEAD carries a `Fleet-Task: <id>` trailer among its
#                  commits ahead of origin/develop (at most 20) and whose activity is within
#                  AUTOPILOT_REFILL_RUNNING_WINDOW_SECS (default 1800 = 30 minutes);
#   progress comment — a recent progress comment on the ticket (tag progress, or text
#                  mentioning auto commit / lane / dispatch), within the same window. Only the
#                  first 16 candidates are probed per seat, so the fleet call volume stays
#                  bounded.
#   auto_branch  — this repo already carries a local branch feat/auto-<last 8 of the id,
#                  lowercased> with commits beyond origin/develop: the refill's re-dispatch would
#                  die on the branch precondition, so the ticket is running, not startable.
# AUTOPILOT_REFILL_DISPATCH_RUN_DIRS overrides the manifest scan (colon-separated directories;
# tests use it). The defaults are the three places the rails write manifests (dispatch-hetero.sh
# write_manifest via lib/runtime-paths.js rail-runs-dir):
DEFAULT_RUN_DIRS="${TMPDIR:-/tmp}/autopilot-dispatch-runs:/run/user/$(id -u)/autopilot/autopilot-dispatch-runs:/fast/seats-twgame/tmp/autopilot-dispatch-runs"
RUN_SCAN_DIRS="${AUTOPILOT_REFILL_DISPATCH_RUN_DIRS:-${REFILL_DISPATCH_RUN_DIRS:-$DEFAULT_RUN_DIRS}}"
RUNNING_WINDOW_SECS="${AUTOPILOT_REFILL_RUNNING_WINDOW_SECS:-1800}"
case "$RUNNING_WINDOW_SECS" in
  ''|*[!0-9]*) echo "refill-sweep: AUTOPILOT_REFILL_RUNNING_WINDOW_SECS must be a non-negative integer, got: $RUNNING_WINDOW_SECS" >&2; exit 2 ;;
esac
# REFILL_SWEEP_LIVE_MINUTES (default 30): the "still in flight" window. A ticket counts as
# running only while a live child, a queue last_progress_at inside the window, or a digest
# lock taken inside it says so; an older lock is disposed, not counted. A non-integer would
# make the window comparisons fail open or closed at random.
LIVE_MINUTES="${REFILL_SWEEP_LIVE_MINUTES:-30}"
case "$LIVE_MINUTES" in
  ''|*[!0-9]*) echo "refill-sweep: REFILL_SWEEP_LIVE_MINUTES must be a non-negative integer, got: $LIVE_MINUTES" >&2; exit 2 ;;
esac
LIVE_WINDOW_SECS=$((LIVE_MINUTES * 60))
# The digest-lock TTLs used to date a lock row without an acquire time from
# its expires_at. The live dispatch path (dispatch-hetero.sh) takes digest
# locks with --ttl 86400; dispatch-refill.sh uses a shorter 6000. Dating
# every row from the SHORT TTL put the derived acquire time in the future
# for every hetero lock (all rows live forever, stale-own never fired, dead
# locks never released — 01MATKAC9X5G9PBB9PMWDXQ44C). Dating every row from
# the LONG TTL instead would age a fresh short-TTL lock ~22 h into the past
# and let a still-live dispatch-refill lock reach the stale-own release path
# on unreadable liveness. So the classifier picks by REMAINING lifetime:
# expires within the short TTL => short-TTL lock, else hetero lock. A hetero
# lock in its last short-TTL seconds dates as fresh (fail-closed: kept and
# counted) and expires out of the list on its own. Both TTLs are read from
# their dispatch scripts so the two cannot drift.
REFILL_LOCK_TTL_SECS="$(grep -m1 -E 'lock acquire "digest:.*--ttl [0-9]+' "$SELF_DIR/dispatch-hetero.sh" 2>/dev/null | grep -oE -- '--ttl [0-9]+' | head -1 | cut -d' ' -f2 | tr -cd '0-9')"
case "$REFILL_LOCK_TTL_SECS" in
  ''|*[!0-9]*) REFILL_LOCK_TTL_SECS=86400 ;;
esac
REFILL_LOCK_TTL_SHORT_SECS="$(grep -m1 -E '^LOCK_TTL_SECS=' "$REFILL_SH" 2>/dev/null | cut -d= -f2 | tr -cd '0-9')"
case "$REFILL_LOCK_TTL_SHORT_SECS" in
  ''|*[!0-9]*) REFILL_LOCK_TTL_SHORT_SECS=6000 ;;
esac
case "$WAKE_SECS" in
  ''|*[!0-9]*) echo "refill-sweep: REFILL_SWEEP_WAKE_SECS must be a non-negative integer, got: $WAKE_SECS" >&2; exit 2 ;;
esac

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
# The lock is held ONLY by the top-level process: the work runs in a child with fd 9 closed,
# so none of its children (claim/store probes, fleet/board/node reads, detached starts, or a
# stray background child) can inherit the lock. A killed round therefore releases the lock
# the instant the main process dies, while a live round still holds it against the next run.
# A real (non-dry-run) round that finds the lock held does not lose its trigger: it leaves a
# request file under $state_dir/refill-sweep.pending/ (one per distinct argument list) and
# retries the lock once; the holder replays each pending file, as a fresh child, after its
# own child finishes and while it still holds fd 9. A --dry-run round that finds the lock
# held writes nothing and replays nothing.
if [ "${REFILL_SWEEP_LOCK_CHILD:-0}" != "1" ]; then
  refill_sweep_pending_dir="$state_dir/refill-sweep.pending"
  refill_sweep_write_pending() {
    mkdir -p "$refill_sweep_pending_dir" 2>/dev/null || return 1
    if [ "${#ORIGINAL_ARGS[@]}" -gt 0 ]; then
      refill_sweep_pending_hash="$(printf '%s\0' "${ORIGINAL_ARGS[@]}" | sha256sum | cut -c1-16)"
    else
      refill_sweep_pending_hash="$(printf '' | sha256sum | cut -c1-16)"
    fi
    [ -n "$refill_sweep_pending_hash" ] || return 1
    refill_sweep_pending_tmp="$(mktemp "$refill_sweep_pending_dir/.refill-sweep-pending.XXXXXX" 2>/dev/null)" || return 1
    if [ "${#ORIGINAL_ARGS[@]}" -gt 0 ]; then
      printf '%s\0' "${ORIGINAL_ARGS[@]}" > "$refill_sweep_pending_tmp" || { rm -f "$refill_sweep_pending_tmp"; return 1; }
    else
      : > "$refill_sweep_pending_tmp" || { rm -f "$refill_sweep_pending_tmp"; return 1; }
    fi
    mv -f "$refill_sweep_pending_tmp" "$refill_sweep_pending_dir/$refill_sweep_pending_hash" 2>/dev/null || return 1
  }
  refill_sweep_replay_pending() {
    [ -d "$refill_sweep_pending_dir" ] || return 0
    local _pass _file _back _rc _args=()
    for _pass in 1 2 3 4 5; do
      shopt -s nullglob
      local _pending_files=( "$refill_sweep_pending_dir"/* )
      shopt -u nullglob
      [ "${#_pending_files[@]}" -gt 0 ] || break
      for _file in "${_pending_files[@]}"; do
        [ "${sweep_lock_stop:-0}" -eq 0 ] || return 0
        [ -f "$_file" ] || continue
        # Dot files are another round's half-written request, even when `dotglob` is inherited.
        case "${_file##*/}" in .*) continue ;; esac
        mapfile -d '' _args < "$_file"
        # Deleted first: a holder killed outright must not leave a request its child may still be serving.
        rm -f "$_file" || continue
        _rc=1
        # A stop that arrived since the check above starts nothing; the request is put back below.
        if [ "${sweep_lock_stop:-0}" -eq 0 ]; then
          echo "refill-sweep: replaying pending request ${_file##*/}" >&2
          REFILL_SWEEP_LOCK_CHILD=1 bash "${BASH_SOURCE[0]:-$0}" ${_args[@]+"${_args[@]}"} 9>&- &
          sweep_lock_child=$!
          # A stop that arrived while this child was being started found only the finished one to signal.
          [ "${sweep_lock_stop:-0}" -eq 0 ] || kill "$sweep_lock_child" 2>/dev/null || true
          _rc=0; wait "$sweep_lock_child" || _rc=$?
        fi
        # Stopped before or mid-replay: once the child is gone, a request it did not serve is put back.
        if [ "${sweep_lock_stop:-0}" -ne 0 ]; then
          # The signal ends `wait` early: the child must really be gone before a new holder may serve this.
          while kill -0 "$sweep_lock_child" 2>/dev/null; do _rc=0; wait "$sweep_lock_child" 2>/dev/null || _rc=$?; done
          [ "$_rc" -ne 0 ] || return 0
          _back="$(mktemp "$refill_sweep_pending_dir/.refill-sweep-pending.XXXXXX")" || return 0
          { [ "${#_args[@]}" -eq 0 ] || printf '%s\0' "${_args[@]}"; } > "$_back" && mv -f "$_back" "$_file"
          return 0
        fi
      done
    done
  }
  exec 9>"$lock_file" || { echo "refill-sweep: cannot open lock file: $lock_file" >&2; exit 1; }
  if ! flock -n 9; then
    if [ "$DRY_RUN" -eq 1 ]; then
      echo "refill-sweep: already running"
      exit 0
    fi
    refill_sweep_pending_ok=1
    refill_sweep_write_pending || refill_sweep_pending_ok=0
    if ! flock -n 9; then
      if [ "$refill_sweep_pending_ok" -ne 1 ]; then
        echo "refill-sweep: this request could not be saved under $refill_sweep_pending_dir; it is lost" >&2
      fi
      echo "refill-sweep: already running"
      exit 0
    fi
  fi
  REFILL_SWEEP_LOCK_CHILD=1 bash "${BASH_SOURCE[0]:-$0}" ${ORIGINAL_ARGS[@]+"${ORIGINAL_ARGS[@]}"} 9>&- &
  sweep_lock_child=$!
  # A stopped round must not go on to replay: the request files stay for the next round.
  sweep_lock_stop=0
  trap 'sweep_lock_stop=1; kill "$sweep_lock_child" 2>/dev/null || true' TERM INT HUP
  wait "$sweep_lock_child"
  sweep_lock_rc=$?
  if [ "$DRY_RUN" -ne 1 ]; then
    refill_sweep_replay_pending || true
  fi
  exit "$sweep_lock_rc"
fi
unset REFILL_SWEEP_LOCK_CHILD
# ---- round timing ---------------------------------------------------------------------------------------------
# A round of this sweep runs ~3 minutes and the record said neither when it ended nor which part
# ate the time, so this block prints that itself: exactly one stderr line per round, from the
# process that ran the scan. Time comes from EPOCHREALTIME, a bash BUILTIN ("<epoch>.<micro-
# seconds>") — stripping the dot yields integer microseconds and every reading is one subtraction,
# so no `date` child process is spawned to measure anything.
# The segments are cut along the blocks the round already runs; nothing is moved and no judgment
# is rewritten:
#   lists        讀單與鎖清單 — this courier's seat list (section 1), then the digest lock list and
#                its classify pass inside sweep_digest_census
#   stale_locks  清舊鎖 — the census loop that logs stale-foreign and releases stale-own locks
#   recovery     補救未完成的完成事件 — sweep_recovery_prepare (reconcile + lease dispose)
#   seats        逐席判斷與開工 — the per-seat walk (the nested global scans above are excluded)
#   other        其他 — the remainder: config reads, board read, resident wait, cleanup
# Only one segment is open at a time, so the named ones are disjoint intervals of the round and
# `other` is what is left: the five always add up to total. A segment the round never reached
# stays 0.0. The line is printed by whichever process armed the clock — the top-level process
# that only found the lock held exits back in the parent branch and prints nothing.
SWEEP_T_ARMED=0
SWEEP_T_REPORTED=0
SWEEP_T_START=0
SWEEP_T_MARK=0
SWEEP_T_SEG=""
SWEEP_T_LISTS=0
SWEEP_T_STALE=0
SWEEP_T_RECOVERY=0
SWEEP_T_SEATS=0
SWEEP_T_STARTED0=0
sweep_t_close() { # fold the open segment into its accumulator
  local _now="${EPOCHREALTIME:-0.000000}"
  _now="${_now/./}"
  local _d=0
  if [ -n "$SWEEP_T_SEG" ]; then
    _d=$(( _now - SWEEP_T_MARK ))
    [ "$_d" -ge 0 ] || _d=0
    case "$SWEEP_T_SEG" in
      lists) SWEEP_T_LISTS=$((SWEEP_T_LISTS + _d)) ;;
      stale_locks) SWEEP_T_STALE=$((SWEEP_T_STALE + _d)) ;;
      recovery) SWEEP_T_RECOVERY=$((SWEEP_T_RECOVERY + _d)) ;;
      seats) SWEEP_T_SEATS=$((SWEEP_T_SEATS + _d)) ;;
    esac
  fi
  SWEEP_T_SEG=""
  SWEEP_T_MARK="$_now"
}
sweep_t_open() { # <segment|""> — close the open segment, then open <segment>
  sweep_t_close
  SWEEP_T_SEG="${1:-}"
  SWEEP_T_MARK="${EPOCHREALTIME:-0.000000}"
  SWEEP_T_MARK="${SWEEP_T_MARK/./}"
}
sweep_round_reset() { # start another round in this process (the resident loop refills again)
  sweep_t_close
  SWEEP_T_START="${EPOCHREALTIME:-0.000000}"
  SWEEP_T_START="${SWEEP_T_START/./}"
  SWEEP_T_LISTS=0; SWEEP_T_STALE=0; SWEEP_T_RECOVERY=0; SWEEP_T_SEATS=0
  SWEEP_T_STARTED0="${SWEEP_STARTED:-0}"
  SWEEP_T_REPORTED=0
}
sweep_round_report() { # the round's one line; a no-op until the scan child has armed the clock
  [ "${SWEEP_T_ARMED:-0}" -eq 1 ] || return 0
  [ "${SWEEP_T_REPORTED:-0}" -eq 1 ] && return 0
  SWEEP_T_REPORTED=1
  sweep_t_close
  local _now="${EPOCHREALTIME:-0.000000}"
  _now="${_now/./}"
  local _total=$(( _now - SWEEP_T_START ))
  [ "$_total" -ge 0 ] || _total=0
  # Tenths, rounded: `other` is the remainder in tenths, so the five printed segments add up to
  # the printed total exactly instead of drifting by each segment's own rounding.
  local _t=$(( (_total + 50000) / 100000 ))
  local _l=$(( (SWEEP_T_LISTS + 50000) / 100000 ))
  local _s=$(( (SWEEP_T_STALE + 50000) / 100000 ))
  local _r=$(( (SWEEP_T_RECOVERY + 50000) / 100000 ))
  local _e=$(( (SWEEP_T_SEATS + 50000) / 100000 ))
  local _o=$(( _t - _l - _s - _r - _e ))
  [ "$_o" -ge 0 ] || _o=0
  printf 'refill-sweep: round done total=%d.%d lists=%d.%d stale_locks=%d.%d recovery=%d.%d seats=%d.%d other=%d.%d started=%s\n' \
    "$((_t / 10))" "$((_t % 10))" "$((_l / 10))" "$((_l % 10))" "$((_s / 10))" "$((_s % 10))" \
    "$((_r / 10))" "$((_r % 10))" "$((_e / 10))" "$((_e % 10))" "$((_o / 10))" "$((_o % 10))" \
    "$(( ${SWEEP_STARTED:-0} - SWEEP_T_STARTED0 ))" >&2
}
SWEEP_T_ARMED=1
sweep_round_reset
sweep_t_open lists
# Chained, not replaced: the parent's temp-dir cleanup at the top of this file still runs.
trap 'sweep_round_report; refill_json_cleanup' EXIT
# Fail closed before any start: an unreadable claim store must not look like an empty one.
# u3: every round reconciles committed tips / completion rows FIRST, then disposes leases,
# then the walk below refills. TEST-ONLY REFILL_ARCHIVE_BEFORE_RECONCILE=1 reverses that.
# Deferred: a round whose prescan finds no marked ticket never needs recovery/claim work.
sweep_recovery_prepare() {
  [ "$DRY_RUN" -eq 1 ] && return 0
  sweep_recover_order() { # <step>
    mkdir -p "$state_dir" 2>/dev/null || true
    printf '{"at":"%s","step":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$state_dir/refill-recover-order.jsonl" 2>/dev/null || true
  }
  sweep_completion_recovery() {
    sweep_recover_order "reconcile"
    timeout 60 bash "$SELF_DIR/refill-sweep.sh" --completion-recovery --repo-root "$REPO_ROOT" >/dev/null 2>&1 || true
  }
  sweep_lease_dispose() {
    sweep_recover_order "archive"
    if ! REFILL_RECONCILE_REPO="$REPO_ROOT" bash "$CLAIM_SH" reconcile >/dev/null; then
      echo "refill-sweep: claim store unreadable; nothing started" >&2
      exit 4
    fi
  }
  if [ "${REFILL_ARCHIVE_BEFORE_RECONCILE:-}" = "1" ]; then
    sweep_lease_dispose
    sweep_completion_recovery
  else
    sweep_completion_recovery
    sweep_lease_dispose
  fi
}

# ---- 1. the seats of this courier ----------------------------------------------------------------------------------
# `fleet directory --local` reads the LOCAL registry, so a courier outage does not empty the sweep.
dir_rc=0
dir_err="$(mktemp -t refill-directory-XXXXXX)" || exit 3
dir_text="$(timeout 20 "$FLEET" directory --local 2>"$dir_err")" || dir_rc=$?
dir_error="$(head -n 1 "$dir_err")"
rm -f "$dir_err"
if [ "$dir_rc" -ne 0 ]; then
  echo "refill-sweep: fleet directory --local unreadable rc=$dir_rc stderr=$dir_error; nothing swept" >&2
  exit 3
fi

# Each seat's address, from `fleet whoami`. A whoami that does not answer leaves every seat at its
# bare member form rather than inventing a namespace.
whoami_rc=0
whoami_text="$(timeout 20 "$FLEET" whoami 2>/dev/null)" || whoami_rc=$?
if [ "$whoami_rc" -ne 0 ]; then whoami_text=""; fi

# This courier's own identity tokens (the whoami addresses plus their bare members): a stale
# digest lock may be released only when it is provably THIS courier's — the hub's own mine flag,
# or the holder among these tokens with a member that is ours or unnamed (the same judgment
# dispatch-hetero's dead-lock takeover makes). An unreadable whoami leaves the set empty: then
# only a row the hub itself marks mine:true is releasable. Never another seat's lock, never an
# impersonated identity.
SWEEP_ID_TOKENS="$(printf '%s\n' "$whoami_text" | awk '
  { t = ($1 == "address:") ? $2 : $1; if (t == "") next;
    n = split(t, p, "/");
    if (n >= 2) { print t; print p[n] }
    else if (t ~ /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/) print t }' | sort -u | tr '\n' ' ')"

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
# Section 1 (the seat list read) is the round's first list read; the lock-list read inside
# sweep_digest_census reopens this segment later, and both land in `lists`.
sweep_t_open ""

# ---- 2. digest locks: count only the in-flight ones, by their assignee, never by lock holder ----
# Deferred until a seat's prescan finds a marked ticket. Each ACTIVE digest:<id> lock is
# classified against the in-flight window: live (taken inside it) or indeterminate (no usable
# time: counted, never disposed) count in lock_ids + lock_count_ids and the census. Stale-own
# is released only when digest_hold_reason finds no other in-flight signal (a live child, a
# task progress inside the window) and the liveness reads succeeded — a retained lock counts
# like a live one; a refused release stays in lock_ids (off the startable list) but never in
# lock_count_ids (the ticket's liveness is still checked in the seat walk); stale-foreign is
# logged, kept off the startable list the same way, and counts nowhere (not_holder: no retry,
# no impersonation).
# The three in-flight signals are judged TOGETHER when a self-held lock ages out (live child,
# progress inside the window, lock taken inside the window): the lock's own freshness is the
# classification itself (stale = outside the window), so a release needs the other two
# negative AND both liveness reads readable; any positive signal or unreadable read retains
# the lock and keeps it counted. Progress is judged across BOTH sources that carry it — the
# ticket's queue row (`tasks --json`) and `task show` — and either being inside the window
# holds the lock.
# The queue rows for that hold probe, read once per sweep (`tasks --json`: every non-terminal
# row fleet-wide, the same rows the seat walk judges; a digest-locked ticket is never
# terminal, so its row is here whenever the hub has one). An unreadable read is remembered,
# never retried: the hold decision treats it like every other liveness read it cannot make.
hold_queue_file=""
hold_queue_read=0
hold_queue_unreadable=0
read_hold_queue() {
  [ "$hold_queue_read" -eq 1 ] && return 0
  hold_queue_read=1
  local raw="" q_rc=0
  raw="$(timeout 20 "$FLEET" tasks --json 2>/dev/null)" || q_rc=$?
  if [ "$q_rc" -ne 0 ] || [ -z "$raw" ]; then
    hold_queue_unreadable=1
    return 0
  fi
  hold_queue_file="$(refill_json_spill hold-queue "$raw")" || hold_queue_unreadable=1
}
digest_hold_reason() { # <id> -> sets $hold_reason: the in-flight signal keeping a stale self-held lock held, or ""
  # Runs in the CURRENT shell on purpose: read_live_children / read_hold_queue cache their
  # once-per-sweep fleet reads in shell flags, which a $( ) call would discard with the
  # subshell and re-pay (up to a 20 s timeout) on every stale-own lock. The reason is
  # returned through $hold_reason, not stdout.
  local id="$1" raw="" raw_rc=0 file="" flag=""
  hold_reason=""
  # Force the once-per-sweep read FIRST: the unreadable flag is only valid after it ran, and
  # trusting a stale 0 here would release on an liveness that has not even been read yet.
  read_live_children
  if [ "$live_child_unreadable" -eq 1 ]; then
    hold_reason='liveness unreadable (child live)'
    return 0
  fi
  if live_child_hit "$id"; then
    hold_reason='live child'
    return 0
  fi
  raw_rc=0
  raw="$(task_show_cached "$id")" || raw_rc=$?
  if [ "$raw_rc" -ne 0 ]; then
    hold_reason='liveness unreadable (task show)'
    return 0
  fi
  file="$(refill_json_spill "hold-$id" "$raw")" || { hold_reason='liveness unreadable (progress spill)'; return 0; }
  local parse_rc=0
  flag="$(refill_node_retry node -e 'const fs=require("fs");
    const s = fs.readFileSync(process.argv[1], "utf8");
    const windowSecs = Number(process.argv[2]) || 0;
    const now = Date.now() / 1000;
    const atEpoch = (v) => {
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return v < 1e11 ? v : v / 1000;
      if (typeof v === "string") {
        if (/^[0-9]+$/.test(v)) { const n = Number(v); return n < 1e11 ? n : n / 1000; }
        if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/.test(v)) {
          const t = Date.parse(v);
          if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)) return NaN;
          return t / 1000;
        }
      }
      return NaN;
    };
    let j; try { j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); } catch { process.exit(1); }
    const v = j ? (j.last_progress_at !== undefined ? j.last_progress_at : (j.task && j.task.last_progress_at)) : undefined;
    if (v === undefined || v === null || v === "") process.exit(0); // no progress value: nothing holds
    const at = atEpoch(v);
    // A present-but-unparseable value is IN FLIGHT (never stale), same rule as the queue rows.
    if (!Number.isFinite(at) || (now - at) <= windowSecs) console.log("1");
  ' "$file" "$LIVE_WINDOW_SECS")" || parse_rc=$?
  if [ "$parse_rc" -ne 0 ]; then
    refill_record_node_fail shared "node digest hold $id" "$parse_rc"
    hold_reason='liveness unreadable (progress parse)'
    return 0
  fi
  [ "$flag" = "1" ] && { hold_reason='progress inside the in-flight window'; return 0; }
  # The queue row is the second progress source, independent of `task show`: a
  # last_progress_at on the ticket's queue row inside the window holds the lock exactly like
  # the task-show field does — either source being fresh means the ticket is still being
  # worked on. A present-but-unparseable value is IN FLIGHT (the same rule as the seat walk's
  # queue rows), and an unreadable queue read proves nothing and retains the lock, like every
  # other liveness read here.
  read_hold_queue
  if [ "$hold_queue_unreadable" -eq 1 ]; then
    hold_reason='liveness unreadable (queue rows)'
    return 0
  fi
  local qflag_rc=0 qflag=""
  qflag="$(refill_node_retry node -e 'const fs=require("fs");
    const windowSecs = Number(process.argv[2]) || 0;
    const want = process.argv[3];
    const now = Date.now() / 1000;
    const atEpoch = (v) => {
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return v < 1e11 ? v : v / 1000;
      if (typeof v === "string") {
        if (/^[0-9]+$/.test(v)) { const n = Number(v); return n < 1e11 ? n : n / 1000; }
        if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/.test(v)) {
          const t = Date.parse(v);
          if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)) return NaN;
          return t / 1000;
        }
      }
      return NaN;
    };
    let rows; try { rows = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
    if (!Array.isArray(rows)) process.exit(1);
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const rid = r.task_id || r.id;
      if (rid !== want) continue;
      const v = r.last_progress_at;
      if (v === undefined || v === null || v === "") process.exit(0); // row without progress: no hold from the queue
      const at = atEpoch(v);
      if (!Number.isFinite(at) || (now - at) <= windowSecs) console.log("1"); // unparseable = in flight
      process.exit(0);
    }
    process.exit(0); // no row for this ticket: no hold from the queue
  ' "$hold_queue_file" "$LIVE_WINDOW_SECS" "$id")" || qflag_rc=$?
  if [ "$qflag_rc" -ne 0 ]; then
    refill_record_node_fail shared "node queue hold $id" "$qflag_rc"
    hold_reason='liveness unreadable (queue rows)'
    return 0
  fi
  [ "$qflag" = "1" ] && hold_reason='queue progress inside the in-flight window'
}
sweep_digest_census() {
lock_output="$(timeout 30 "$FLEET" lock list --json 2>/dev/null)" || { echo "refill-sweep: lock list unreadable" >&2; exit 3; }
lock_file="$(refill_json_spill lock "$(printf '%s\n' "$lock_output")")" || { echo "refill-sweep: mktemp failed" >&2; exit 1; }
lock_rc=0
lock_rows="$(refill_node_retry node -e '
  const s = require("fs").readFileSync(process.argv[1], "utf8"); let rows;
  try { const v = JSON.parse(s); rows = Array.isArray(v) ? v : [v]; }
  catch { rows = []; for (const line of s.split(/\n/)) { if (!line.trim()) continue; try { rows.push(JSON.parse(line)); } catch { process.exit(1); } } }
  const windowSecs = Number(process.argv[2]) || 0;
  const lockTtl = Number(process.argv[3]) || 86400;
  const shortTtl = Number(process.argv[4]) || 6000;
  const ids = new Set(String(process.argv[5] || "").split(/\s+/).filter(Boolean));
  const now = Date.now() / 1000;
  // The same row-time parser dispatch-hetero uses for digest locks: a positive integer epoch
  // or a UTC Z string that survives the round-trip; anything else is no time at all.
  const timeEpoch = (v) => {
    if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
    if (typeof v === "string" && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/.test(v)) {
      const t = Date.parse(v);
      if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)) return NaN;
      return t / 1000;
    }
    return NaN;
  };
  // The dispatch-hetero takeover member rule: unset, empty, or one of OUR tokens is ours;
  // any other type or value is not (a recheck must never release a foreign lock).
  const memberIsSelf = (m) => m == null || m === "" || (typeof m === "string" && ids.has(m));
  for (const row of rows) {
    if (!row || !/^digest:[0-9A-HJKMNP-TV-Z]{26}$/.test(row.name || "") || (row.state && row.state !== "ACTIVE")) continue;
    const id = row.name.slice(7);
    // Acquire time: an explicit acquire field when the row carries one, else the expiry minus
    // the dispatch-refill TTL. Neither usable = undecidable.
    let acq = timeEpoch(row.acquired_at);
    if (Number.isNaN(acq)) acq = timeEpoch(row.created_at);
    let status;
    if (!Number.isNaN(acq)) {
      status = (now - acq <= windowSecs) ? "live" : "stale";
    } else {
      const exp = timeEpoch(row.expires_at);
      if (Number.isNaN(exp)) status = "indeterminate";
      // Remaining lifetime picks the TTL (see the REFILL_LOCK_TTL_SECS
      // comment): a lock expiring within the short TTL is a dispatch-refill
      // lock; anything longer-lived is a dispatch-hetero lock. The live
      // window is clock-skew tolerance: a fresh short-TTL lock whose
      // remaining lifetime is shortTtl plus at most a window (a 1 s skew
      // pushes it just past shortTtl) still dates as short, never as a
      // 22 h-old long-TTL lock — fail-closed, kept and counted.
      else { const ttl = (exp - now <= shortTtl + windowSecs) ? shortTtl : lockTtl; status = (now - (exp - ttl) <= windowSecs) ? "live" : "stale"; }
    }
    if (status !== "stale") { console.log(id + "\t" + status); continue; }
    // Stale: releasable only when provably held by this courier — the hub mine flag, or the
    // holder among our identity tokens with a member that is ours or unnamed.
    const ours = row.mine === true || (typeof row.holder === "string" && ids.has(row.holder));
    console.log(id + "\tstale-" + (ours && memberIsSelf(row.member) ? "own" : "foreign"));
  }
' "$lock_file" "$LIVE_WINDOW_SECS" "$REFILL_LOCK_TTL_SECS" "$REFILL_LOCK_TTL_SHORT_SECS" "$SWEEP_ID_TOKENS")" || lock_rc=$?
if [ "$lock_rc" -ne 0 ]; then
  refill_record_node_fail shared "node lock list" "$lock_rc"
  echo "refill-sweep: invalid lock list: ${lock_output:0:200}" >&2
  exit 3
fi
digest_total=0
digest_unreadable=0
running_counts=""
lock_ids=""
lock_count_ids=""
# 清舊鎖: this loop is the stale-lock pass — stale-foreign is logged and left, stale-own is
# released only when no other in-flight signal holds the ticket.
sweep_t_open stale_locks
while IFS=$'\t' read -r id status; do
  [ -n "$id" ] || continue
  case "$status" in
    stale-foreign)
      echo "refill-sweep: stale digest lock task=$id lock=digest:$id not held by this courier (not_holder); left in place" >&2
      # Off the startable list, but never counted and never released: the hub still holds the
      # lock, so a dispatch would collide with it, while the seat walk still judges the
      # ticket's liveness (the id is not in lock_count_ids — the same split as a refused
      # release; no retry, no impersonation).
      lock_ids="${lock_ids}${id}"$'\n'
      continue ;;
    stale-own)
      # The lock aged out of the window, but age is only ONE of the three in-flight signals:
      # a live child or a task progress inside the window still holds the ticket, and a
      # liveness read that cannot be made proves nothing. Any of those retains the lock —
      # and counts it — instead of releasing it.
      # Direct call, not $( ): the once-per-sweep liveness reads (child live, queue rows)
      # cache in shell flags the subshell would discard, re-paying a fleet read — up to a
      # 20 s timeout each — on every stale-own lock. The reason comes back in $hold_reason.
      digest_hold_reason "$id"
      if [ -n "$hold_reason" ]; then
        echo "refill-sweep: stale digest lock task=$id lock=digest:$id retained ($hold_reason); left held" >&2
        # fall through to the counted block: a retained lock counts like a live one
      else
        if [ "$DRY_RUN" -eq 1 ]; then
          echo "refill-sweep: stale digest lock task=$id lock=digest:$id releasable (dry-run: left held)" >&2
          continue
        fi
        # The existing release path (the same fleet lock release the dispatch entry runs): the
        # answered released: line is the verdict. One attempt, one line: no retry, and a
        # refused answer never impersonates the holder.
        rel_out="$(timeout 10 "$FLEET" lock release "digest:$id" 2>/dev/null)" || rel_out=""
        case "$rel_out" in
          "released:"*) echo "refill-sweep: stale digest lock task=$id lock=digest:$id released" >&2 ;;
          *)
            echo "refill-sweep: stale digest lock task=$id lock=digest:$id release refused (answered: ${rel_out:-no answer})" >&2
            # A refused release leaves the lock held on the hub: the ticket stays off the
            # startable list (a dispatch would collide with the ACTIVE lock) but the
            # sweep-side count is freed — it is NOT counted, not retried, and the hub keeps
            # the lock. It is deliberately kept out of lock_count_ids: "excluded from the
            # lock count" and "no longer checked for liveness" are separate, so this ticket
            # is still judged for in-flight evidence in the seat walk.
            lock_ids="${lock_ids}${id}"$'\n'
            continue ;;
        esac
        continue
      fi
      ;;
  esac
  lock_ids="${lock_ids}${id}"$'\n'
  lock_count_ids="${lock_count_ids}${id}"$'\n'
  digest_total=$((digest_total + 1))
  task_rc=0
  task_json="$(task_show_cached "$id")" || task_rc=$?
  # PM 01MAAARC6R: one unreadable ticket is named and SKIPPED, never the sweep — the abort left
  # every seat without a dispatchable list (hangar seat 01MA9YAXT5). The lock still counts in
  # digest_total: the ticket IS held, only its assignee is unknown, and the machine census must
  # not free a slot a held lock occupies.
  if [ "$task_rc" -ne 0 ]; then
    digest_unreadable=$((digest_unreadable + 1))
    echo "refill-sweep: task $id unreadable; skipped in the digest census" >&2
    continue
  fi
  task_file="$(refill_json_spill "task-$id" "$task_json")" || { echo "refill-sweep: mktemp failed" >&2; exit 1; }
  assignee_rc=0
  assignee="$(refill_node_retry node -e '
    const s = require("fs").readFileSync(process.argv[1], "utf8");
    try { const j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); const a = j.assignee || j.assignee_addr; const member = typeof a === "string" ? a.split("/").pop() : a && a.member; if (!member) process.exit(1); process.stdout.write(member); } catch { process.exit(1); }
  ' "$task_file")" || assignee_rc=$?
  if [ "$assignee_rc" -ne 0 ]; then
    digest_unreadable=$((digest_unreadable + 1))
    refill_record_node_fail shared "node task assignee $id" "$assignee_rc"
    echo "refill-sweep: task $id has no assignee member; skipped in the digest census" >&2
    continue
  fi
  running_counts="${running_counts}${assignee}"$'\n'
done <<< "$lock_rows"
sweep_t_open ""
[ "$digest_unreadable" -eq 0 ] || echo "refill-sweep: digest census skipped $digest_unreadable unreadable ticket(s); counts below are a lower bound" >&2
}
running_of() { printf '%s' "$running_counts" | awk -v member="${1##*/}" '$0 == member {n++} END {print n+0}'; }

# ---- 2b. running beyond the digest locks: manifest / worktree ------------------------------------------------------
# One node pass per repo (and once per sweep for the manifests): the manifest directories
# (fields per dispatch-hetero.sh write_manifest and lib/dispatch-lane.sh dispatch_attr_fields:
# fleet_task, pid, ended_at) plus that repo's `git worktree list --porcelain` on stdin; prints
# "id<TAB>source" per hit into $REFILL_SWEEP_LIVE_FILE. A missing directory or an unreadable file
# is skipped, never fatal: a scan failure may cost one duplicate dispatch, it must never stall the
# sweep. The worktree list is re-read per repo because sweep_seat may switch REPO_ROOT to the
# seat's mapped repo. (RUNNING_SCAN_WORKTREE_REPO is initialized next to the temp files above.)
RUNNING_SCAN_NODE='
let text = ""; process.stdin.on("data", (d) => { text += d; });
process.stdin.on("end", () => {
  const fs = require("fs");
  const path = require("path");
  const { spawnSync } = require("child_process");
  const [dirsArg, windowArg] = process.argv.slice(1);
  const windowSecs = Math.max(0, Number(windowArg) || 0);
  const nowMs = Date.now();
  const hits = new Set();
  const add = (id, source) => { if (id) hits.add(id + "\t" + source); };

  // 1. live dispatch manifests: fleet_task matches, ended_at absent/null, pid alive (kill -0).
  for (const dir of String(dirsArg || "").split(":").map((d) => d.trim()).filter(Boolean)) {
    let names; try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".manifest.json")) continue;
      let obj;
      try { obj = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      if (obj.ended_at !== null && obj.ended_at !== undefined && String(obj.ended_at) !== "") continue;
      const pid = obj.pid;
      if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) continue;
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (err) { alive = !!(err && err.code === "EPERM"); }
      if (!alive) continue;
      if (typeof obj.fleet_task === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(obj.fleet_task)) add(obj.fleet_task, "manifest");
    }
  }

  // 2. live worktrees: a Fleet-Task trailer among up to 20 commits ahead of origin/develop, plus
  //    activity within the window (HEAD commit time or worktree dir mtime). A missing
  //    origin/develop makes the ahead-set undecidable: no hit, never a guess.
  const wtRe = /^worktree (.+)$/gm;
  let wm;
  while ((wm = wtRe.exec(text)) !== null) {
    const wt = wm[1].trim();
    if (!fs.existsSync(wt)) continue;
    const ids = new Set();
    const scan = (args) => {
      const r = spawnSync("git", ["-C", wt, ...args], { encoding: "utf8", timeout: 20000 });
      return r && !r.error && r.status === 0 ? String(r.stdout || "") : "";
    };
    if (scan(["rev-parse", "--verify", "--quiet", "origin/develop"]).trim()) {
      for (const line of scan(["log", "origin/develop..HEAD", "--max-count=20", "--format=%B%x01"]).split("\n")) {
        const m = line.match(/^\s*Fleet-Task:\s*([0-9A-HJKMNP-TV-Z]{26})\s*$/);
        if (m) ids.add(m[1]);
      }
    }
    if (ids.size === 0) continue;
    let recent = false;
    const headMs = Date.parse(scan(["log", "-1", "--format=%cI", "HEAD"]).trim());
    if (Number.isFinite(headMs) && nowMs - headMs <= windowSecs * 1000) recent = true;
    try {
      const st = fs.statSync(wt);
      if (Number.isFinite(st.mtimeMs) && nowMs - st.mtimeMs <= windowSecs * 1000) recent = true;
    } catch { /* stat failure: HEAD time alone decides */ }
    if (recent) for (const id of ids) add(id, "worktree");
  }
  process.stdout.write([...hits].join("\n") + (hits.size ? "\n" : ""));
});'

running_scan_worktrees() { # <repo-root> — manifest hits + this repo's worktree hits, cached per repo
  local repo="$1" text=""
  if [ "$RUNNING_SCAN_WORKTREE_REPO" = "$repo" ]; then return 0; fi
  text="$(timeout 20 git -C "$repo" worktree list --porcelain 2>/dev/null)" || text=""
  printf '%s\n' "$text" | node -e "$RUNNING_SCAN_NODE" "$RUN_SCAN_DIRS" "$RUNNING_WINDOW_SECS" > "$REFILL_SWEEP_LIVE_FILE" 2>/dev/null || : > "$REFILL_SWEEP_LIVE_FILE"
  RUNNING_SCAN_WORKTREE_REPO="$repo"
}

running_hit_source() { # <id> -> manifest | worktree | "" (first hit wins; manifest before worktree)
  local id="$1" line
  line="$(awk -F '\t' -v want="$id" '$1 == want {print $2; exit}' "$REFILL_SWEEP_LIVE_FILE" 2>/dev/null)"
  printf '%s' "$line"
}

# ---- 2c. recent progress comments -----------------------------------------------------------------------------------
# `fleet task show <id> --json` comments (or progress text) with a tag progress, or text mentioning
# auto commit / lane / dispatch, inside the running window. One call per ticket, so the caller
# probes at most the first PROGRESS_PROBE_LIMIT candidates. A failed or unreadable read is NOT a
# hit (fail open toward dispatching: the other three signals still guard).
PROGRESS_PROBE_LIMIT=16
RUNNING_PROGRESS_NODE='
const s = require("fs").readFileSync(process.argv[1], "utf8");
(() => {
  const windowSecs = Math.max(0, Number(process.argv[2]) || 0);
  const nowMs = Date.now();
  const start = s.indexOf("{"); const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) process.exit(0);
  let j; try { j = JSON.parse(s.slice(start, end + 1)); } catch { process.exit(0); }
  const task = j && j.task && typeof j.task === "object" ? j.task : j;
  if (!task || typeof task !== "object") process.exit(0);
  const records = [];
  if (Array.isArray(task.comments)) for (const c of task.comments) if (c && typeof c === "object") records.push(c);
  if (typeof task.progress === "string" && task.progress.trim()) records.push({ text: task.progress, at: task.first_progress_at || task.updated_at || task.created_at });
  const HIT = /\[tag:progress\b|"progress"|auto commit|\blane\b|dispatch/i;
  for (const r of records) {
    const text = String(r.text ?? r.content ?? r.message ?? "");
    // Documented OR rule: a structured progress tag, OR keyword-mentioning text. A tag alone is
    // enough even when the text carries no keyword, and text alone is enough even when tags is
    // empty; a record is rejected only when it has neither.
    const tag = r.tag ?? r.tags;
    const hasProgressTag = tag !== undefined && tag !== null && /progress/i.test(String(Array.isArray(tag) ? tag.join(",") : tag));
    if (!hasProgressTag && !HIT.test(text)) continue;
    const at = Date.parse(String(r.at ?? r.created_at ?? r.ts ?? ""));
    if (!Number.isFinite(at)) continue; // no timestamp: too old to prove, not recent
    if (nowMs - at <= windowSecs * 1000) { process.stdout.write("progress\n"); process.exit(0); }
  }
  process.exit(0);
})();'
progress_running() { # <id> -> progress | "" (one fleet read per ticket per sweep; the verdict is
                       # cached as "<id>\t<verdict>" so a repeat lookup returns the cached verdict,
                       # including a cached miss)
  local verdict="" out="" progress_file="" progress_rc=0
  while IFS=$'\t' read -r seen_id seen_verdict; do
    if [ "$seen_id" = "$1" ]; then
      printf '%s' "$seen_verdict"
      return 0
    fi
  done < "$REFILL_SWEEP_PROGRESS_SEEN_FILE" 2>/dev/null
  out="$(task_show_cached "$1")" || out=""
  progress_file="$(refill_json_spill "progress-$1" "$out")" || progress_file=""
  if [ -n "$progress_file" ]; then
    verdict="$(refill_node_retry node -e "$RUNNING_PROGRESS_NODE" "$progress_file" "$RUNNING_WINDOW_SECS")" || progress_rc=$?
    if [ "$progress_rc" -ne 0 ]; then
      refill_record_node_fail seat "node progress $1" "$progress_rc"
      verdict=""
    fi
  fi
  printf '%s\t%s\n' "$1" "$verdict" >> "$REFILL_SWEEP_PROGRESS_SEEN_FILE" 2>/dev/null || true
  printf '%s' "$verdict"
}

# ---- 2d. live fleet children ------------------------------------------------------------------------------------
# `fleet child live --json` lists per seat the children of agent-events.jsonl that are not ended
# yet, with each one's task_id: a lane.sh lane registered as `fleet child start --seat <seat>
# --task <id>` lands here even when its dispatch runs from another clone and its worktree sits
# outside this repo, so neither the manifest scan nor the worktree list can see it. One read per
# sweep; unreadable output is no hit in the seat walk (fail open toward dispatching, the other
# signals still guard) — but the digest census reads live_child_unreadable and RETAINS a stale
# self-held lock instead of releasing it (an unreadable liveness must never free a held seat).
RUNNING_CHILD_NODE='
let s = ""; process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let j; try { j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1)); } catch { process.exit(0); }
  const seats = j && Array.isArray(j.seats) ? j.seats : [];
  // A record carrying one of these states is finished and never a running signal.
  const FINISHED = ["done", "failed", "cancelled", "result_reported"];
  for (const seat of seats) {
    for (const c of (seat && Array.isArray(seat.children)) ? seat.children : []) {
      if (!c || typeof c !== "object") continue;
      if (c.state !== undefined && c.state !== null && FINISHED.includes(String(c.state))) continue;
      if (typeof c.task_id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(c.task_id)) process.stdout.write(c.task_id + "\n");
    }
  }
});'
live_child_ids=""
# Read once, and remember that it happened: an empty result is a real read with no hits, not an
# unread one. Without this flag an empty child list looks like "not read yet", so every ticket
# re-issued the fleet request (and every 20s timeout) instead of the documented one read per sweep.
live_child_read=0
# 1 when the read or its parse failed. The seat walk stays fail open (no hit); the digest
# census uses the flag to RETAIN a stale self-held lock — a liveness that cannot be read
# proves nothing, and a stale lock must not free a held seat.
live_child_unreadable=0
read_live_children() { # once per sweep: every task id with an unfinished child record
  [ "$live_child_read" -eq 1 ] && return 0
  live_child_read=1
  local raw="" raw_rc=0 parse_rc=0
  raw="$(timeout 20 "$FLEET" child live --json 2>/dev/null)" || raw_rc=$?
  if [ "$raw_rc" -ne 0 ]; then
    live_child_unreadable=1
    live_child_ids=""
    echo "refill-sweep: child live unreadable (rc=$raw_rc); live_child reported as null, not 0" >&2
    return 0
  fi
  parse_rc=0
  live_child_ids="$(printf '%s\n' "$raw" | node -e "$RUNNING_CHILD_NODE" 2>/dev/null)" || parse_rc=$?
  if [ "$parse_rc" -ne 0 ]; then
    refill_record_node_fail shared "node child live" "$parse_rc"
    live_child_unreadable=1
    live_child_ids=""
    echo "refill-sweep: child live unreadable (rc=$parse_rc); live_child reported as null, not 0" >&2
  fi
}
live_child_hit() { # <id> -> 0 when a live child record carries this task id
  read_live_children
  printf '%s\n' "$live_child_ids" | grep -Fxq -- "$1"
}

# ---- 2e. unmerged auto branch ------------------------------------------------------------------------------------
# The auto-dispatch branch this repo already carries for the ticket (dispatch-refill.sh derives
# feat/auto-<last 8 of the id, lowercased> before it dispatches): a branch with commits beyond
# origin/develop means a dispatch lane exists somewhere, so re-dispatching would only collide with
# the branch precondition. No window, no pid: the branch is the claim.
auto_branch_running() { # <id> -> 0 when feat/auto-<id8> exists here with commits past origin/develop
  local repo="$1" id8 branch="" ahead=""
  id8="$(printf '%s' "$2" | tr 'A-Z' 'a-z' | tail -c 9)"; id8="${id8: -8}"
  branch="feat/auto-${id8}"
  # Both sides spelled as full refs: a bare `<branch>` also resolves to a tag of the same name, and a
  # tag sitting at origin/develop would then read as zero commits ahead and free up a ticket that a
  # live dispatch lane is still holding.
  ahead="$(timeout 20 git -C "$repo" rev-list --count "refs/remotes/origin/develop..refs/heads/$branch" 2>/dev/null)" || ahead=""
  case "$ahead" in ''|*[!0-9]*) return 1 ;; esac
  [ "$ahead" -gt 0 ]
}

# ---- 3. the seat's tickets -------------------------------------------------------------------------------------------
# One node pass: every open/accepted ticket split into what dispatch-refill's pick would take and
# what it would not. <id>\t<revision>\t<title> per line on stream 1 (tabs in the title stay in the
# title), a JSON array of {id, reason} on stream 2.
# Stream 2 is empty only for a queue this could not read; the caller turns that into the
# queue_unreadable reason rather than reporting a seat with no tickets.
seat_queue_rows() {
  local queue_file="" reasons_err="" rows_rc=0 seat_repo="${3:-}"
  queue_file="$(refill_json_spill seat-queue "$1")" || return 1
  refill_json_ensure || return 1
  reasons_err="$REFILL_JSON_DIR/seat-queue-reasons"
  refill_node_retry --stderr-file "$reasons_err" node -e '
    let rows; try { rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
      if (!Array.isArray(rows)) process.exit(1);
      // The pickability verdict is the ONE shared one (scripts/lib/dispatch-eligibility.js,
      // Fleet-Task 01MAEPGTMH2X3VW7339X0SN4PX): state, 不可派 marker, typed wait (queued
      // rows exempt), queue claim, seat pin, title classes, then the refill pick skips.
      // Both dispatch-refill.sh entries read the same module, so one snapshot cannot be
      // startable here and skipped there. node -e argv: [node, ...args], so argv[1] is the
      // queue JSON file, argv[2] the failures ledger, argv[3] the eligibility module,
      // argv[4] the refill seat, argv[5] the refill defaults JSON. argv[10] is the seat repo
      // root ("" when the seat has no usable repo — the unmarked scope then refuses; it
      // never falls back to the sweep checkout).
      const { eligibilityVerdict } = require(process.argv[3]);
      // Opt-in gate (01MAF6JC0RNHA6TMDY6MF16KK9): node reads the list file
      // through refill-optin.js (argv[6]); `fleet task show` / `fleet task
      // approvals` are fetched here, only for rows passing every other judgment.
      const { spawnSync } = require("child_process");
      const { isAutoOpenDenied, shownRefillOkDenied } = require(process.argv[6]);
      const fs = require("fs");
      const path = require("path");
      const showCacheDir = process.argv[8] || "";
      const knownRunning = new Set();
      try {
        for (const line of fs.readFileSync(process.argv[9] || "", "utf8").split("\n")) {
          const id = line.split("\t")[0];
          if (id) knownRunning.add(id);
        }
      } catch {}
      let optinList = new Map();
      let optinListStatus = "ok";
      try {
        const optinMod = require(process.argv[6]);
        const _lr = optinMod.readRefillOkList(optinMod.refillOkFilePath()); optinList = _lr.map; optinListStatus = _lr.status || "ok";
      } catch {}
      // One cached `task show` read per ticket per sweep: the cache files are
      // shared with the shell task_show_cached (digest census / progress probe).
      // A cached non-zero rc is kept too, so a failed read stays show_unreadable.
      const showFor = (id) => {
        const outPath = path.join(showCacheDir, id + ".out");
        const rcPath = path.join(showCacheDir, id + ".rc");
        let status, stdout = "";
        if (showCacheDir && fs.existsSync(rcPath)) {
          try { status = Number(fs.readFileSync(rcPath, "utf8").trim()); } catch { status = 1; }
          if (!Number.isInteger(status)) status = 1;
          try { stdout = fs.readFileSync(outPath, "utf8"); } catch { stdout = ""; }
        } else {
          const r = spawnSync(process.argv[7], ["task", "show", id, "--json"], { encoding: "utf8", timeout: 20000 });
          status = typeof r.status === "number" ? r.status : 1;
          stdout = r.stdout || "";
          if (showCacheDir) {
            try {
              fs.mkdirSync(showCacheDir, { recursive: true });
              fs.writeFileSync(outPath, stdout);
              fs.writeFileSync(rcPath, String(status));
            } catch {}
          }
        }
        if (status !== 0 || !stdout) return null;
        const start = stdout.indexOf("{"); const end = stdout.lastIndexOf("}");
        if (start === -1 || end <= start) return null;
        try { const mod = require(process.argv[6]); return typeof mod.normalizeShowRow === "function" ? mod.normalizeShowRow(JSON.parse(stdout.slice(start, end + 1))) : null; } catch { return null; }
      };
      const approvalsFor = (id) => {
        const r = spawnSync(process.argv[7], ["task", "approvals", id, "--json"], { encoding: "utf8", timeout: 20000 });
        // exit 0 = matched approvals, exit 3 = none matched (still a readable empty read);
        // anything else (4 scope, 5 hub_too_old, timeout/signal) stays unreadable.
        if ((r.status !== 0 && r.status !== 3) || !r.stdout) return { status: "unreadable" };
        const start = r.stdout.indexOf("{"); const end = r.stdout.lastIndexOf("}");
        if (start === -1 || end <= start) return { status: "unreadable" };
        try { const j = JSON.parse(r.stdout.slice(start, end + 1)); return j && Array.isArray(j.approvals) ? { status: "ok", approvals: j.approvals } : { status: "unreadable" }; }
        catch { return { status: "unreadable" }; }
      };
      const optinCtx = { optin: { list: optinList, listStatus: optinListStatus, show: (row) => showFor(row.task_id || row.id) }, approvals: (row) => approvalsFor(row.task_id || row.id), repoRoot: process.argv[10] || "" };
      const refillSeat = process.argv[4] || "";
      let selfOpenedSkipMinutes = NaN;
      try {
        const defs = JSON.parse(require("fs").readFileSync(process.argv[5], "utf8"));
        selfOpenedSkipMinutes = Number(defs.self_opened_skip_minutes);
      } catch {}
      if (!Number.isFinite(selfOpenedSkipMinutes) || selfOpenedSkipMinutes < 0) {
        process.stderr.write("refill-sweep: refill defaults unreadable; seat queue not dispatched\n");
        process.exit(2);
      }
      const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
      const cands = [], reasons = [], failures = new Map();
      try {
        for (const line of require("fs").readFileSync(process.argv[2], "utf8").split("\n")) {
          try { const r = JSON.parse(line); if (r.task && r.reason) { const a = failures.get(r.task) || []; a.push(r.reason); failures.set(r.task, a.slice(-2)); } } catch {}
        }
      } catch {}
      for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
        if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
        const history = failures.get(id) || [];
        if (history.length === 2 && history[0] === history[1]) { reasons.push({id, reason: "stuck_repeat_failure"}); continue; }
        // The ONE eligibility verdict, shared with both dispatch-refill.sh entries
        // (scripts/lib/dispatch-eligibility.js): state_waiting first, then the pickable
        // states, the 不可派 marker, the typed wait (non-queued rows only — task_requeue
        // already cleared a requeued ticket wait), the queue claim, the seat pin, the
        // title/history classes, then the pick skips. The sweep records only true
        // exclusions: a row in a state that is neither waiting nor open/queued is
        // silently dropped (state_not_pickable is a round-side name, not a reasons
        // entry), and a row that is not an object is not a row.
        // A ticket already known running (manifest/worktree) is skipped as running
        // later; it needs no task show body/live_service read here.
        const verdict = eligibilityVerdict(r, knownRunning.has(id)
          ? { optin: { list: optinList, listStatus: optinListStatus }, refillSeat, selfOpenedSkipMinutes }
          : { ...optinCtx, refillSeat, selfOpenedSkipMinutes });
        if (!verdict.ok) {
          if (verdict.reason !== "state_not_pickable") reasons.push({ id, reason: verdict.reason, ...(verdict.detail ? { detail: verdict.detail } : {}) });
          continue;
        }
        // Explicit opt-in is not a bypass: a marked (in) ticket whose body
        // says 不要自動開, or whose show row carries refill_ok:false, is
        // refused too (01MATKAC9X5G9PBB9PMWDXQ44C). showFor is cached, so
        // this re-read costs no extra fleet call.
        if (!knownRunning.has(id)) {
          const shownAgain = showFor(id);
          // The unmarked deny is already judged by eligibility; this second
          // check covers only what eligibility does not: an explicit
          // opt-in deny text and a content-layer refill_ok:false.
          if (shownAgain && verdict.mark === "in" && isAutoOpenDenied(r, shownAgain)) { reasons.push({ id, reason: "no_refill_optin", detail: "auto_open_denied" }); continue; }
          if (shownAgain && shownRefillOkDenied(shownAgain)) { reasons.push({ id, reason: "no_refill_optin", detail: "refill_ok_false" }); continue; }
        }
        const prio = PRIO[String(r.priority)] !== undefined ? PRIO[String(r.priority)] : 99;
        const created = Date.parse(String(r.created_at || ""));
        // task.version is the fleet admit dedup key (free text), NOT a revision: only the
        // revision fields are claim keys, so a version with spaces can never reach the
        // version grammar and fail the ticket.
        const revision = [r.task?.revision, r.revision].find(v => typeof v === "string" && v !== "") || "";
        cands.push({ id, prio, created: Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER, title: String(r.title || "").split("\n")[0].replace(/[\t\n]/g, " ").slice(0, 120), revision, mark: verdict.mark || "" });
      }
      cands.sort((a, b) => (a.prio - b.prio) || (a.created - b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      for (const c of cands) {
        const rev = typeof c.revision === "string" ? c.revision : "";
        process.stdout.write(c.id + "\t" + rev + "\t" + (typeof c.mark === "string" ? c.mark : "") + "\t" + c.title + "\n");
      }
      process.stderr.write(JSON.stringify(reasons));
  ' "$queue_file" "$state_dir/refill-sweep-failures.jsonl" "$REFILL_ELIGIBILITY_JS" "${2:-}" "$REFILL_DEFAULTS_JSON" "$REFILL_OPTIN_JS" "$FLEET" "$REFILL_TASK_SHOW_DIR" "$REFILL_SWEEP_LIVE_FILE" "$seat_repo" || rows_rc=$?
  if [ "$rows_rc" -ne 0 ]; then
    : > "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null || true
    return "$rows_rc"
  fi
  cat "$reasons_err" > "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null || true
}

# One merged-check for one ticket, the same call dispatch-refill's pick makes: rc 3 merged,
# rc 0 clear, anything else (git failed, wedged index, the timeout's 124) is undecidable. The
# timeout is load-bearing for the same reason it is there: a wedged git would otherwise hang the
# sweep holding the single-instance lock until the timer's next run also loses.
# The ticket's OWN record rides along (`--task-show -`, Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174): a
# merge whose commit was registered only in the progress text reads as merged here too, instead of
# staying "not done" and getting dispatched again. The read is task_show_cached's — one per ticket
# per sweep, already warm from the queue eligibility pass — and an unreadable show supplies no
# evidence, so the answer degrades to the trailer grep alone.
# Sets nothing global: the caller runs this in a command substitution, so a variable set in here
# would die with the subshell. stdout is `<verdict><TAB><commits-csv>` (commits empty unless the
# verdict is merged) and the caller splits it.
merged_verdict() { # <id> -> merged<TAB>commits | clear<TAB> | undecidable<TAB>
  local rc=0 out="" show="" show_rc=0 commits=""
  show="$(task_show_cached "$1")" || show_rc=$?
  if [ "$show_rc" -eq 0 ] && [ -n "$show" ]; then
    out="$(printf '%s' "$show" | timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --task-show - --json 2>/dev/null)" || rc=$?
  else
    out="$(timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --json 2>/dev/null)" || rc=$?
  fi
  if [ "$rc" -eq 3 ]; then
    commits="$(printf '%s' "$out" | node -e '
      let s = ""; process.stdin.on("data", (d) => s += d); process.stdin.on("end", () => {
        try { const j = JSON.parse(s.slice(s.indexOf("{"), s.lastIndexOf("}") + 1));
          if (j && Array.isArray(j.commits)) process.stdout.write(j.commits.join(",")); } catch {}
      });' 2>/dev/null)" || commits=""
  fi
  case "$rc" in
    3) printf 'merged\t%s' "$commits" ;;
    0) printf 'clear\t' ;;
    *) printf 'undecidable\t' ;;
  esac
}

# ---- the hand-in reminder (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174) ------------------------------------------
# A ticket the merged-check calls merged while its status has NOT ended is work the responsible
# seat still owes: the merge landed, but nothing ever told anyone to hand it in. 2026-12-31: six
# seats swept 33 such tickets and this sweep only recorded one `merged` reason each, so no seat
# heard. One comment on the ticket now names the merge commit and the receipt conditions still
# missing (the three cells finish-triage.js verifies: the [land] merge registration, the live pin,
# the Used: evidence).
#   · one comment per (ticket, merge commit) EVER: the ledger below is the memory, so a repeat
#     round sees the pair and stays quiet. A NEW merge commit is new work and reminds again.
#   · --dry-run posts NOTHING and writes no ledger row: it only lists who would be reminded.
#   · an unreadable ticket is never reminded (no state, no text, no claim) — silence, not a guess.
HANDIN_LEDGER="$state_dir/refill-sweep-handint-reminders.tsv"
HANDIN_REMINDERS="[]"
HANDIN_REMIND_NODE='
const fs = require("fs");
const raw = fs.readFileSync(process.argv[1], "utf8");
const seat = process.argv[3], commits = process.argv[4];
const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
if (a === -1 || b <= a) process.exit(0);
let j; try { j = JSON.parse(raw.slice(a, b + 1)); } catch { process.exit(0); }
const task = j && j.task && typeof j.task === "object" ? j.task : j;
if (!task || typeof task !== "object") process.exit(0);
// A ticket whose status already ended is not owed a hand-in. The show spells the state `state`
// on a flat row and `status` on a nested one; either ending here silences the reminder.
const ended = ["done", "cancelled", "canceled", "failed", "result_reported"];
if (ended.includes(String(task.state || "")) || ended.includes(String(task.status || ""))) process.exit(0);
const parts = [];
if (Array.isArray(task.comments)) {
  for (const c of task.comments) {
    if (!c || typeof c !== "object") continue;
    const t = c.text ?? c.content ?? c.message;
    if (typeof t === "string") parts.push(t);
  }
}
if (typeof task.progress === "string") parts.push(task.progress);
// An earlier reminder names the missing conditions; it is not evidence for them.
const text = parts.join("\n").split("\n").filter((l) => !l.includes("[refill] 已合併待交件")).join("\n");
const missing = [];
const registered = /^\s*\[land\] merge=[0-9a-f]{7,40}\b/m.test(text) || (typeof task.merge_sha === "string" && task.merge_sha.trim());
if (!registered) missing.push("[land] 合併提交登記");
if (!/Pinned:[ \t]*\S|Pin: not-needed/.test(text)) missing.push("Pinned:/Pin: not-needed 上線讀回");
if (!/^\s*Used:[ \t]*\S/m.test(text)) missing.push("Used: 使用證據");
const who = seat ? `請負責席 ${seat} 交件` : "請負責席交件";
process.stdout.write(`[refill] 已合併待交件：合併提交 ${commits}；還缺收件條件：${missing.length ? missing.join("、") : "無"}。${who}。`);'
handin_ledger_has() { # <id> <sha> -> 0 when this pair was already reminded
  [ -n "$HANDIN_LEDGER" ] && [ -f "$HANDIN_LEDGER" ] || return 1
  grep -Fqx -- "$(printf '%s\t%s' "$1" "$2")" "$HANDIN_LEDGER" 2>/dev/null
}
handin_ledger_add() { # <id> <sha>
  [ -n "$HANDIN_LEDGER" ] || return 0
  mkdir -p "$(dirname "$HANDIN_LEDGER")" 2>/dev/null || return 0
  printf '%s\t%s\n' "$1" "$2" >> "$HANDIN_LEDGER" 2>/dev/null || true
}
# One row per reminder this round gave (posted or only listed), carried on the seat's row.
handin_note() { # <id> <seat> <commits-csv>
  local file="" rc=0 next=""
  file="$(refill_json_spill "handin-note-$1" "$HANDIN_REMINDERS")" || return 0
  next="$(refill_node_retry node -e '
    let arr; try { arr = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    arr.push({ id: process.argv[2], seat: process.argv[3], commits: process.argv[4] });
    process.stdout.write(JSON.stringify(arr));' "$file" "$1" "$2" "$3")" || rc=$?
  if [ "$rc" -ne 0 ]; then
    refill_record_node_fail seat "node handin note $1" "$rc"
  else
    HANDIN_REMINDERS="$next"
  fi
  return 0
}
# One reminder for one merged ticket: builds the comment text, posts it through `fleet task
# comment`, and records every commit it named. A dry run builds and lists it but posts nothing.
handin_remind() { # <id> <seat> <commits-csv>
  local id="$1" seat="$2" commits="$3" sha="" text="" show="" show_rc=0 show_file="" node_rc=0 fresh=""
  [ -n "$commits" ] || return 0
  # Every commit of this ticket that was never reminded before; an empty set is a repeat round.
  local oldifs="$IFS"
  IFS=','
  for sha in $commits; do
    [ -n "$sha" ] || continue
    handin_ledger_has "$id" "$sha" || fresh="${fresh:+$fresh,}$sha"
  done
  IFS="$oldifs"
  [ -n "$fresh" ] || return 0
  commits="$fresh"
  show="$(task_show_cached "$id")" || show_rc=$?
  if [ "$show_rc" -ne 0 ] || [ -z "$show" ]; then return 0; fi
  # The ticket itself is the durable record: a reminder already on it counts even when the ledger was lost.
  local told="" left=""
  told="$(printf '%s' "$show" | grep -oE '已合併待交件：合併提交 [^；]*' || true)"
  IFS=','
  for sha in $commits; do case "$told" in *"$sha"*) ;; *) left="${left:+$left,}$sha" ;; esac; done
  IFS="$oldifs"
  [ -n "$left" ] || return 0
  commits="$left"
  show_file="$(refill_json_spill "handin-$id" "$show")" || show_file=""
  [ -n "$show_file" ] || return 0
  text="$(refill_node_retry node -e "$HANDIN_REMIND_NODE" "$show_file" "$id" "$seat" "$commits")" || node_rc=$?
  if [ "$node_rc" -ne 0 ]; then
    refill_record_node_fail seat "node handin $id" "$node_rc"
    return 0
  fi
  [ -n "$text" ] || return 0
  handin_note "$id" "$seat" "$commits"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "refill-sweep: handin reminder listed (dry run, not posted) task=$id seat=$seat commits=$commits" >&2
    return 0
  fi
  if ! timeout 20 "$FLEET" task comment "$id" "$text" >/dev/null 2>&1; then
    echo "refill-sweep: handin reminder failed to post task=$id seat=$seat" >&2
    return 0
  fi
  IFS=','
  for sha in $commits; do [ -n "$sha" ] && handin_ledger_add "$id" "$sha"; done
  IFS="$oldifs"
  return 0
}

# Read once per sweep; missing gateway data remains distinguishable from zero. A crashing or
# failing board read (node crash, gateway fetch failure, a native abort inside the board) is
# recorded as live_error — never silently swallowed into live_source "unreadable". Its stdout is
# DISCARDED on a failed read: a crashed or failing board can leave partial or misleading output
# on stdout, and that must never supply this round's live count. When the live data is
# unreadable, eligibility falls back to the other readable sources — the seat queue (task
# states), the digest-lock census and the running signals — so the crash never zeroes the
# candidates. Deferred until a seat's prescan finds a marked ticket.
sweep_board_read() {
local board_rc=0 board_err board_crash board_line board_file board_gw_rc board_gw_error
board_err="$(mktemp -t refill-board-stderr-XXXXXX)" || exit 1
board_json="$(timeout 20 node "$BOARD_JS" --json 2>"$board_err")" || board_rc=$?
board_crash="$(crash_line "$board_err")"
board_line=""
if [ -n "$board_crash" ]; then
  # A crash signature matched — on either exit path. The matched line is the diagnostic: it is
  # what live_error records, even when a warning precedes it on stderr (the recorders take the
  # line directly, never a re-read of the file's first line).
  board_line="$board_crash"
elif [ "$board_rc" -ne 0 ]; then
  # A failed read with no crash signature: the first stderr line carries the reason.
  board_line="$(head -n 1 "$board_err" 2>/dev/null)"
fi
if [ "$board_rc" -ne 0 ] || [ -n "$board_crash" ]; then
  record_live_error "node $BOARD_JS --json" "$board_rc" "$board_line"
  # The read is not trusted: discard the stdout, exactly as on a failed read — a crashed or
  # failing board can leave partial or misleading output on stdout.
  board_json=""
else
  # The board answers fine and no crash signature matched: gateway.ok=false carries the reason.
  # The extracted reason IS the recorded line — a gateway failure never reports an empty
  # "no stderr" — while a wrapped native abort that exited 0 is already owned by the crash
  # branch above and the gateway reason is not recorded over it.
  board_file="$(refill_json_spill board "$board_json")" || board_file=""
  board_gw_rc=0
  if [ -n "$board_file" ]; then
    board_gw_error="$(refill_node_retry node -e '
      try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (j && j.gateway && j.gateway.ok === false) process.stdout.write(String(j.gateway.error || "gateway read failed").replace(/[\r\n]+/g, " ")); } catch {}
    ' "$board_file")" || board_gw_rc=$?
    if [ "$board_gw_rc" -ne 0 ]; then
      refill_record_node_fail shared "node board gateway" "$board_gw_rc"
      board_gw_error=""
    fi
  fi
  if [ -n "$board_gw_error" ]; then
    record_live_error "node $BOARD_JS --json gateway" 0 "$board_gw_error"
  fi
fi
rm -f "$board_err"
  # Machine-cap basis: the gateway's actual in-flight count, read once per
  # sweep from the board just read. Cleared before the read so a stale
  # value from an earlier read can never survive; only a successful,
  # numeric read sets it — an unreadable read stays empty and the starts
  # block fails closed instead of falling back to the smaller digest count.
  GATEWAY_IN_FLIGHT=""
  if [ -n "$board_json" ]; then
    local _gw_file _gw_rc=0 _gw_out=""
    _gw_file="$(refill_json_spill board-gw "$board_json")" || _gw_file=""
    if [ -n "$_gw_file" ]; then
      _gw_out="$(refill_node_retry node -e '
        try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          if (j && j.gateway && j.gateway.ok === true && Number.isSafeInteger(j.gateway.total_in_use) && j.gateway.total_in_use >= 0) process.stdout.write(String(j.gateway.total_in_use));
        } catch {}' "$_gw_file")" || _gw_rc=$?
      case "$_gw_out" in ''|*[!0-9]*) _gw_out="" ;; esac
      if [ "$_gw_rc" -eq 0 ] && [ -n "$_gw_out" ]; then GATEWAY_IN_FLIGHT="$_gw_out"; fi
    fi
  fi
}

sweep_global_prepare() {
  [ "${sweep_global_prepared:-0}" -eq 1 ] && return 0
  sweep_global_prepared=1
  # Three blocks, three segments. sweep_digest_census splits its own time between `lists` (the
  # lock-list read and its classify pass) and `stale_locks` (the release loop); the board read
  # stays open-ended and lands in `other`.
  sweep_t_open recovery
  sweep_recovery_prepare
  sweep_t_open lists
  sweep_digest_census
  sweep_t_open ""
  sweep_board_read
}

# ---- 4. one seat ---------------------------------------------------------------------------------------------
# Prints that seat's row as one JSON line on stdout. Inventories the seat, then reports it.
# ---- segment (4) prescan: is there any marked ticket? ------------------------------------------------
# One queue read + one list read, parsed and judged in ONE node child. The mark
# is only the queue row's refill_ok field or the local transitional list; a
# missing/empty field not on the list is unmarked (no per-ticket task show to
# look for a mark). When no row is marked, the seat is done before any board,
# worktree, lock, or progress scan: the node itself prints the row with the
# skip count and exits 10. Queue unreadable -> return 1 (the caller records the
# seat error instead of reading it as "no marked tickets").
prescan_judge() { # <queue-text> <seat> -> node rc: 0 marked, 10 no-marked row on stdout, 1 invalid
  local queue_text="$1" seat="$2" queue_file
  queue_file="$(refill_json_spill seat-prescan "$queue_text")" || return 1
  timeout 20 node -e '
    const fs = require("fs");
    const [optinMod, queueFile, seat] = process.argv.slice(1);
    let rows;
    try { rows = JSON.parse(fs.readFileSync(queueFile, "utf8")); } catch { process.exit(1); }
    if (!Array.isArray(rows)) process.exit(1);
    const { isRefillOptedIn, readRefillOkList, refillOkFilePath, refillMark } = require(optinMod);
    const listRes = readRefillOkList(refillOkFilePath());
    const list = listRes.map;
    let marked = 0, skipped = 0, unmarked = 0;
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
      if (isRefillOptedIn(r, list) || refillMark(r, list) === "unmarked") marked++; else skipped++;
      try {
        if (refillMark(r, list) === "unmarked") unmarked++;
      } catch {}
    }
    if (marked > 0) process.exit(0);
    // Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): an unmarked row is eligible
    // unless its body says 不要自動開, which only `task show` can see — the
    // branch above already counts unmarked rows as marked, so reaching here
    // means every row is an explicit out / weird mark and no scan is needed.
    const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    process.stdout.write(JSON.stringify({ at, seat, running: 0, started: 0, startable: 0, candidates: [], reasons: [{ id: "-", reason: "no_refill_optin" }], no_scan: true, no_refill_optin_skipped: Number(skipped) || 0, no_refill_optin_unmarked: Number(unmarked) || 0, list_status: listRes.status || "ok" }) + "\n");
    process.exit(10);
  ' "$REFILL_OPTIN_JS" "$queue_file" "$seat"
}

prescan_no_optin() { # <seat> -> prints no-marked row, rc 0 proceed / 10 early / other unreadable
  local seat="$1" out="" q_rc=0 jrc=0
  out="$(timeout 20 "$FLEET" task list --assignee "$seat" --json 2>/dev/null)" || q_rc=$?
  if [ "$q_rc" -eq 0 ]; then
    jrc=0
    prescan_judge "$out" "$seat" || jrc=$?
    case "$jrc" in
      0|10) return "$jrc" ;;
    esac
  fi
  out="$(timeout 20 "$FLEET" tasks --assignee "$seat" --json 2>/dev/null)" && q_rc=0 || q_rc=$?
  [ "$q_rc" -eq 0 ] || return 1
  jrc=0
  prescan_judge "$out" "$seat" || jrc=$?
  case "$jrc" in
    0|10) return "$jrc" ;;
  esac
  return 1
}

# The local gateway's FREE slot count for the sweep's unset-AUTOPILOT_REFILL_PER_SEAT default
# (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C, config fallback Fleet-Task 01MB2J12PGNQP54WCWZ2KVM6CS).
# The ONE slots reader — the module's acquireLocalSlot (the same read the local dispatch path
# owns, readConfig for the config fallback): AUTOPILOT_LOCAL_SLOTS_CMD (env, else config
# local_slots_cmd) first, then the slots URL (env, else config local_slots_url, else the
# resolved endpoint origin + /v1/local/slots) — the HTTP read carries the endpoint's key, so
# an auth-gated gateway answers it. Prints the free count and exits 0; unreadable (no read
# source, command/http failure, non-numeric) exits 1 — the caller then opens the seat at its
# cap and lets the gateway lease decide at dispatch time (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF
# (A): an unreadable read no longer starts nothing for the seat; it is a FORECAST, not the gate).
sweep_gateway_free() {
  node -e '
    const mod = require(process.argv[1]);
    const env = process.env;
    // The config file this fallback exists for (local_slots_cmd / local_slots_url):
    // read through the module so the seam and the read share one config read.
    const cfg = mod.readConfig(env);
    mod.acquireLocalSlot({ env, cfg }).then((slot) => {
      const free = slot && Number.isInteger(slot.free) && slot.free >= 0 ? slot.free : null;
      if (free === null) process.exit(1);
      process.stdout.write(String(free) + "\n");
    }).catch(() => process.exit(1));
  ' "$SELF_DIR/lib/local-impl-slot.js" 2>/dev/null
}

# slots_unreadable must not pass silently: one fleet send to :pm naming the seat and the
# verbatim slots_unreadable text (Fleet-Task 01MB2J12PGNQP54WCWZ2KVM6CS). Best effort —
# a failed notify never changes the sweep's outcome. Since the PM ruling
# 01MB32HSAFDVT5KP5W6M9Y79KF (A) the seat no longer stops: the line reports the unreadable
# read and that the seat opened at its cap with the gateway lease deciding. One send per
# reason (rc) per hour for the whole state dir, whatever the seat (PM ruling
# 01MB55DCZVG53JCGE91HD7SNYR, Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C); stderr still names every
# seat. --dry-run never sends. The stamp is reserved BEFORE the send (no stamp, no send: an
# unwritable state dir must not turn into one message per seat) and dropped when the send
# fails, so the next sweep retries; real sweeps hold the single-instance lock, so no race.
sweep_notify_pm_slots_unreadable() { # <seat> <rc>
  local seat="$1" rc="$2" stamp
  [ "$DRY_RUN" -ne 1 ] || return 0
  stamp="$state_dir/refill-slots-unreadable-rc$rc.notified"
  [ -z "$(find "$stamp" -mmin -60 2>/dev/null)" ] || return 0
  { mkdir -p "$state_dir" && rm -f "$stamp" && : > "$stamp"; } 2>/dev/null || return 0
  "$FLEET" send :pm "refill-sweep: slots_unreadable seat=$seat: local gateway free-slot count unreadable (rc=$rc); seat opens at its cap, the lease decides (sent at most once an hour per reason)" >/dev/null 2>&1 || rm -f "$stamp" 2>/dev/null
  return 0
}

sweep_seat() { # <member>
  local member="$1"
  # Per-seat copy: the walk runs this function in the sweep's OWN shell (so the digest_total it
  # moves on starts persists to the next seat), and REPO_ROOT must not leak a resolved mapping
  # into a later seat whose own repo did not resolve (notes set) — every seat starts from the
  # sweep's base repo root, exactly as the command-substitution capture used to guarantee.
  local REPO_ROOT="$REPO_ROOT"
  local seat="$member"
  local running=0 started=0 startable=0 reason="" notes="" slots_fallback_diag="" reason_json="" queue_json="" queue_ok=0
  local m="" cid="" candidates="[]" start_ids=""
  # Seat-local error: every seat starts from the SHARED board error (the sweep-global LIVE_ERROR
  # stays read-only in here), so this seat's own failure never overwrites the shared value: a
  # failed seat-queue read must not make a later healthy seat inherit it, and the shared board
  # diagnostic must survive into every row.
  local SEAT_LOCAL_ERROR=""

  # whoami names this member's own address, so use it; otherwise the bare member, which
  # dispatch-refill.sh resolves through the member form of the list.
  seat="$(member_address "$member")"

  # Segment (4): one queue read + one list read, one node pass. No marked
  # ticket -> the node printed the row and exits 10; the seat returns before
  # any board, worktree, lock, or progress scan, and the sweep-global scans
  # below are never triggered. A queue read failure falls through to the full
  # seat walk, which records the seat error instead of reading the failure as
  # "no marked tickets".
  local _prescan_out="" _prescan_rc=0
  _prescan_out="$(prescan_no_optin "$seat")" || _prescan_rc=$?
  if [ "$_prescan_rc" -eq 10 ]; then
    local _prescan_skipped="${_prescan_out#*\"no_refill_optin_skipped\":}"
    _prescan_skipped="${_prescan_skipped%%[!0-9]*}"
    # The no-marked row names how many of the skipped rows are UNMARKED (the rest are
    # refill_ok:false / non-boolean): the diagnosis the reasons list gives per row,
    # collapsed to the seat (01MATKAC9X5G9PBB9PMWDXQ44C).
    local _prescan_unmarked=""
    case "$_prescan_out" in
      *'"no_refill_optin_unmarked":'*)
        _prescan_unmarked="${_prescan_out#*\"no_refill_optin_unmarked\":}"
        _prescan_unmarked="${_prescan_unmarked%%[!0-9]*}"
        ;;
    esac
    # Unmarked tickets are scanned, so this line means only: no ticket, or every ticket says no. Say which one,
    # so an idle seat does not read as a broken sweep (PM 01MB3ZZ6KYZXDWJXF2A23BGGGK).
    local _prescan_why="這一席名下沒有單"
    [ "${_prescan_skipped:-0}" -gt 0 ] && _prescan_why="名下 ${_prescan_skipped} 張都標了不要自動開"
    echo "refill-sweep: seat=$seat no opted-in tickets (no_refill_optin skipped=${_prescan_skipped:-0}); no scan performed：正常，${_prescan_why}" >&2
    [ -n "$_prescan_out" ] && printf '%s\n' "$_prescan_out"
    return 0
  fi

  # A marked ticket exists (or the prescan was unreadable): run the shared
  # sweep-global scans now, once per sweep, and inherit their shared error.
  # Timing: those scans are nested INSIDE the seat walk, so the walk's segment is closed before
  # and reopened after — otherwise their time would be counted twice (once as `seats`, once as
  # whichever segment they ran in) and `other` could go negative.
  local _t_seg="${SWEEP_T_SEG:-}"
  sweep_t_close
  sweep_global_prepare
  sweep_t_open "$_t_seg"
  SEAT_LOCAL_ERROR="$LIVE_ERROR"

  local live=0 live_source=unreadable board_live="" board_live_rc=0 board_live_file=""
  board_live_file="$(refill_json_spill board "$board_json")" || board_live_file=""
  if [ -n "$board_live_file" ]; then
    board_live="$(refill_node_retry node -e '
      const fs=require("fs"); try {
        const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
        const row=Array.isArray(j.seats) && j.seats.find(r => r && (r.seat === process.argv[2] || r.seat === process.argv[3]));
        if (j.gateway?.ok === true && row && Number.isSafeInteger(row.gw_in_flight) && row.gw_in_flight >= 0) process.stdout.write(String(row.gw_in_flight));
      } catch {}' "$board_live_file" "$seat" "$member")" || board_live_rc=$?
    if [ "$board_live_rc" -ne 0 ]; then
      refill_record_node_fail seat "node board live" "$board_live_rc"
      board_live=""
    fi
  fi
  if [ -n "$board_live" ]; then live="$board_live"; live_source=gateway; fi

  # The queue is read once and used for both the reasons list and the startable count, so the
  # row never reports a count from a different read than the reasons beside it. The assignee
  # read returns every state (open, queued, running, …) for the seat — not just open — so a
  # ticket returned to `queued` by task_requeue is already in queue_json and needs no separate
  # queued-by-state query; only the candidate filter decides which states are startable.
  # A crashed or failing queue read (rc != 0 — e.g. the fleet binary aborting with
  # `free(): invalid next size (normal)`) is recorded as a SEAT-local live_error, never silently
  # read as an empty queue and never written into the sweep-global: the row still reports
  # queue_unreadable, the digest-lock census and the other running signals keep working, and the
  # next healthy seat does not inherit this seat's failure. The captured stderr is checked
  # against the crash signatures even when the wrapper exits 0 — a wrapped native abort can
  # leave its diagnostic there — and its stdout is discarded when the read is not accepted.
  local queue_rc=0
  local queue_err queue_crash="" queue_line=""
  queue_err="$(mktemp -t refill-queue-stderr-XXXXXX)" || return 0
  # The water-level source (lane-pipe-cutover u1): the CONTRACT flag `fleet task list --assignee
  # <seat>` first; the shipped form `fleet tasks --assignee` when the contract form does not answer
  # — either a non-zero exit or a non-array payload (the shipped CLI does not know the contract
  # flag). The seat error names the command that actually failed, so a diagnostic never points at
  # a form the CLI never answered.
  local queue_cmd="fleet task list --assignee $seat --json"
  local queue_shape_rc=0 queue_shape_file=""
  queue_json="$(timeout 20 "$FLEET" task list --assignee "$seat" --json 2>"$queue_err")" || queue_rc=$?
  if [ "$queue_rc" -eq 0 ]; then
    queue_shape_file="$(refill_json_spill queue-shape "$queue_json")" || queue_shape_file=""
    if [ -n "$queue_shape_file" ]; then
      refill_node_retry node -e '
        try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
      ' "$queue_shape_file" || queue_shape_rc=$?
    else
      queue_shape_rc=1
    fi
    if [ "$queue_shape_rc" -ne 0 ]; then
      queue_rc=1
    fi
  else
    # The contract form failed outright (rc != 0): fall back the same way, and treat the
    # attempt as unanswered rather than as this seat's failure.
    queue_rc=1
  fi
  if [ "$queue_rc" -ne 0 ]; then
    # Not the contract's answer: fall back to the shipped form. The contract attempt's
    # stderr is discarded — its non-answer is the fallback's signal, not a seat failure.
    # queue_rc RESETS to 0 before the fallback: a successful fallback read is this seat's
    # answer, and the contract attempt's rc must not survive into the seat error below.
    : > "$queue_err"
    queue_rc=0
    queue_cmd="fleet tasks --assignee $seat --json"
    queue_json="$(timeout 20 "$FLEET" tasks --assignee "$seat" --json 2>"$queue_err")" || queue_rc=$?
  fi
  queue_crash="$(crash_line "$queue_err")"
  if [ -n "$queue_crash" ]; then
    # A crash signature matched (even at rc 0 — a wrapped native abort can exit 0 with its
    # diagnostic on stderr). The MATCHED line is what the seat error records, directly: a
    # warning preceding the crash on stderr must never hide it.
    queue_line="$queue_crash"
  elif [ "$queue_rc" -ne 0 ]; then
    # A failed read with no crash signature: the first stderr line carries the reason.
    queue_line="$(head -n 1 "$queue_err" 2>/dev/null)"
  fi
  if [ "$queue_rc" -ne 0 ] || [ -n "$queue_crash" ]; then
    record_seat_error "$queue_cmd" "$queue_rc" "$queue_line"
    queue_json=""
  else
    queue_ok=1
  fi
  rm -f "$queue_err"

  if [ "$queue_ok" -eq 1 ]; then
    queue_file="$(refill_json_spill queue "$queue_json")" || queue_file=""
    queue_parse_rc=0
    if [ -z "$queue_file" ]; then
      queue_ok=0
    else
      refill_node_retry node -e '
        try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
      ' "$queue_file" || queue_parse_rc=$?
      if [ "$queue_parse_rc" -ne 0 ]; then
        refill_record_node_fail seat "node queue parse" "$queue_parse_rc"
        queue_ok=0
      fi
    fi
  fi

  running="$(running_of "$seat")"
  case "$running" in ''|*[!0-9]*) running=0 ;; esac
  local digest_seat_running="$running"
  local run_manifest=0 run_worktree=0 run_progress=0 run_child=0 run_auto_branch=0 run_state=0 skipped_json="[]"

  # ---- the fill ------------------------------------------------------------------------------------------
  local mapped_repo=""
  if [ -f "$state_dir/refill-sweep-seats.tsv" ]; then
    mapped_repo="$(awk -F '\t' -v member="$member" '$1 == member {print $2; exit}' "$state_dir/refill-sweep-seats.tsv")"
  fi
  if [ -z "$mapped_repo" ]; then
    local raw=""
    raw="$(timeout 20 "$FLEET" peers --json 2>/dev/null)"
    mapped_repo="$(printf '%s' "$raw" | node -e '
      let s = ""; process.stdin.on("data", d => s += d); process.stdin.on("end", () => {
        try { const parsed = JSON.parse(s); const rows = Array.isArray(parsed) ? parsed : parsed.members; if (Array.isArray(rows)) { const row = rows.find(r => r && r.member === process.argv[1]); if (row && typeof row.cwd === "string") process.stdout.write(row.cwd); } } catch {}
      });' "$member" 2>/dev/null)"
    if [ -z "$mapped_repo" ] || [[ "$mapped_repo" != /* ]] || ! git -C "$mapped_repo" rev-parse --git-dir >/dev/null 2>&1; then
      mapped_repo=""
      notes="no_seat_map"
    fi
  elif [[ "$mapped_repo" != /* ]] || ! git -C "$mapped_repo" rev-parse --git-dir >/dev/null 2>&1; then
    notes="repo_not_git"
  fi
  [ -z "$notes" ] && REPO_ROOT="$mapped_repo"
  # Count each queued running ticket before checking seat headroom.
  local queue_rows="" pre_sources="" fill_exclude="" rid="" src="" probe_n=0 live_ids=""
  running_scan_worktrees "$REPO_ROOT"
  if [ "$queue_ok" -eq 1 ]; then
    local rows_rc=0 state_rc=0
    # The seat's OWN repo root for the unmarked scope — an empty seat (notes set)
    # never borrows this sweep's own checkout: its unmarked tickets refuse.
    local seat_repo=""
    [ -z "$notes" ] && seat_repo="$REPO_ROOT"
    queue_rows="$(seat_queue_rows "$queue_json" "$member" "$seat_repo")" || rows_rc=$?
    if [ "$rows_rc" -ne 0 ]; then
      refill_record_node_fail seat "node seat_queue_rows" "$rows_rc"
      queue_ok=0
      queue_rows=""
    fi
    local state_ids=""
    if [ -z "${queue_file:-}" ]; then
      queue_file="$(refill_json_spill queue "$queue_json")" || queue_file=""
    fi
    if [ -n "$queue_file" ]; then
      # One line per row that can carry the progress signal: a state=running row (a stuck
      # label alone is not a live run — the shell still checks its live child) or ANY row, in
      # any state, that carries a last_progress_at value; <id><TAB>1 when that value is inside
      # the in-flight window (epoch seconds, epoch milliseconds, or a UTC Z string) — and ALSO
      # when the value is present but unparseable (in flight, never stale), else empty. Rows
      # are deduped by ticket id in the shell against the other signals.
      state_ids="$(refill_node_retry node -e 'const fs=require("fs");
        const windowSecs = Number(process.argv[2]) || 0;
        const now = Date.now() / 1000;
        const atEpoch = (v) => {
          if (typeof v === "number" && Number.isInteger(v) && v > 0) return v < 1e11 ? v : v / 1000;
          if (typeof v === "string") {
            if (/^[0-9]+$/.test(v)) { const n = Number(v); return n < 1e11 ? n : n / 1000; }
            if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?Z$/.test(v)) {
              const t = Date.parse(v);
              if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 19) !== v.slice(0, 19)) return NaN;
              return t / 1000;
            }
          }
          return NaN;
        };
        for (const r of JSON.parse(fs.readFileSync(process.argv[1], "utf8"))) {
          const id = r && (r.task_id || r.id);
          if (!(r && typeof id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) continue;
          const running = r.state === "running";
          const v = r.last_progress_at;
          const has = v !== undefined && v !== null && v !== "";
          if (!running && !has) continue;
          const at = has ? atEpoch(v) : NaN;
          const live = has && !Number.isFinite(at) ? true : (Number.isFinite(at) && (now - at) <= windowSecs);
          console.log(id + "\t" + (live ? "1" : ""));
        }' "$queue_file" "$LIVE_WINDOW_SECS")" || state_rc=$?
    else
      state_rc=1
    fi
    if [ "$state_rc" -ne 0 ]; then
      refill_record_node_fail seat "node state_ids" "$state_rc"
      queue_ok=0
      state_ids=""
    fi
    while IFS=$'\t' read -r rid progress_fresh; do
      [ -n "$rid" ] || continue
      # lock_count_ids, not lock_ids: a refused release excluded its ticket from the lock
      # count but NOT from the liveness checks — this row is still judged below.
      if printf '%s\n' "$lock_count_ids" | grep -Fxq -- "$rid"; then continue; fi
      if printf '%s\n' "$pre_sources" | cut -f1 | grep -Fxq -- "$rid"; then continue; fi
      # A stuck running label is not by itself a live run: the row counts only with live
      # evidence — progress inside the in-flight window (an unparseable value counts), or a
      # live child record (a just-started dispatch has neither yet, but its fresh digest lock
      # keeps it counted via the census).
      if [ "$progress_fresh" = "1" ] || live_child_hit "$rid"; then
        pre_sources="${pre_sources}${rid}"$'\t'"state_running"$'\n'
        run_state=$((run_state + 1))
        running=$((running + 1))
      fi
    done <<< "$state_ids"
    while IFS=$'\t' read -r rid _pre_title; do
      [ -n "$rid" ] || continue
      # lock_count_ids, not lock_ids: a refused release keeps its ticket's liveness checkable.
      if printf '%s\n' "$lock_count_ids" | grep -Fxq -- "$rid"; then continue; fi
      if printf '%s\n' "$pre_sources" | cut -f1 | grep -Fxq -- "$rid"; then continue; fi
      src="$(running_hit_source "$rid")"
      if [ -z "$src" ]; then
        # A lane registered with `fleet child start --task <id>` is running even when this repo's
        # manifests and worktrees cannot see it (dispatch from another clone, worktree outside).
        if live_child_hit "$rid"; then src="live_child"; fi
      fi
      if [ -z "$src" ] && auto_branch_running "$REPO_ROOT" "$rid"; then src="auto_branch_unmerged"; fi
      if [ -z "$src" ] && [ "$probe_n" -lt "$PROGRESS_PROBE_LIMIT" ]; then
        probe_n=$((probe_n + 1))
        [ -n "$(progress_running "$rid")" ] && src="progress"
      fi
      [ -n "$src" ] || continue
      pre_sources="${pre_sources}${rid}"$'\t'"${src}"$'\n'
      case "$src" in
        manifest) run_manifest=$((run_manifest + 1)) ;;
        worktree) run_worktree=$((run_worktree + 1)) ;;
        progress) run_progress=$((run_progress + 1)); fill_exclude="${fill_exclude:+$fill_exclude,}$rid" ;;
        live_child) run_child=$((run_child + 1)); fill_exclude="${fill_exclude:+$fill_exclude,}$rid" ;;
        auto_branch_unmerged) run_auto_branch=$((run_auto_branch + 1)); fill_exclude="${fill_exclude:+$fill_exclude,}$rid" ;;
      esac
      running=$((running + 1))
    done <<< "$queue_rows"
  fi
  # Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C: an unset AUTOPILOT_REFILL_PER_SEAT resolves this
  # seat's cap to capacity_live + the local gateway's FREE slots (same reader as the --target
  # path) — the free count is headroom ON TOP of what is already running, so the in-flight
  # runs are not deducted twice. Unreadable no longer starts nothing (PM ruling
  # 01MB32HSAFDVT5KP5W6M9Y79KF (A)): the seat opens at its cap — capacity_live + MAX_PER_SEAT,
  # the seat's own headroom bound — and whether it is really full is decided by the gateway
  # lease at dispatch time; the unreadable read is a dedicated row diagnostic
  # (slots_fallback_diag -> slots_unreadable_fallback:true), NEVER a note: a non-empty notes
  # is the start gate, so naming the fallback there would leave the seat holding a cap that
  # never starts. A seat with an explicitly set cap never pays for the read. The free count
  # is read here but only folded into cap once capacity_live is known, below.
  local cap="$PER_SEAT" gateway_free="" gateway_rc=0
  if [ -z "$cap" ]; then
    gateway_free="$(sweep_gateway_free)" || gateway_rc=$?
    case "$gateway_free" in ''|*[!0-9]*) gateway_free="" ;; esac
  fi
  local claim_seat=0 claim_rc=0
  claim_seat="$(bash "$CLAIM_SH" count --seat "$member" 2>/dev/null)" || claim_rc=$?
  case "$claim_seat" in ''|*[!0-9]*) claim_seat=0 ;; esac
  if [ "$DRY_RUN" -ne 1 ] && [ "$claim_rc" -ne 0 ]; then
    notes="claim_unreadable"
  fi
  local capacity_live=$((digest_seat_running + run_manifest + run_worktree + run_progress + run_child + run_auto_branch + claim_seat))
  [ "$capacity_live" -ge "$live" ] || capacity_live="$live"
  if [ -z "$PER_SEAT" ]; then
    if [ -n "$gateway_free" ]; then
      cap=$((capacity_live + gateway_free))
    else
      # Gateway unreadable: open at the seat cap. cap is NEVER left empty — the lease at
      # dispatch time is the gate, the forecast is only a forecast. The diagnostic goes to
      # slots_fallback_diag (the row's dedicated slots_unreadable_fallback field), NOT to
      # notes: notes non-empty is the start gate, and writing it here would hand the seat a
      # cap that never starts (review 01MATKAC9X5G9PBB9PMWDXQ44C).
      cap=$((capacity_live + MAX_PER_SEAT))
      slots_fallback_diag=1
      echo "refill-sweep: slots_unreadable seat=$seat: local gateway free-slot count unreadable (rc=$gateway_rc); seat opens at its cap, the lease decides" >&2
      sweep_notify_pm_slots_unreadable "$seat" "$gateway_rc"
    fi
  fi
  local max_start_per_round=$((cap - capacity_live))
  [ "$max_start_per_round" -ge 0 ] || max_start_per_round=0
  [ "$max_start_per_round" -le "$MAX_PER_SEAT" ] || max_start_per_round="$MAX_PER_SEAT"
  # --gate-slots (lane-pipe-cutover u1): the gate this sweep side reads caps the round's starts
  # on top of every other headroom check. Absent flag = the historic behaviour, untouched.
  if [ -n "$GATE_SLOTS" ] && [ "$max_start_per_round" -gt "$GATE_SLOTS" ]; then
    max_start_per_round="$GATE_SLOTS"
  fi
  # The start budget for this seat's collection (review round 1: the round cap alone is not
  # headroom — a seat with 1 slot left must not start max_start_per_round tickets). Clamp to
  # the per-seat headroom left (cap - capacity_live) AND the machine headroom left
  # (MACHINE_CAP - digest_total): digest_total is the fleet-wide census the starts block moves
  # with every start, and the walk runs sweep_seat in the sweep's own shell, so the next seat
  # budgets against the updated total and cannot overshoot MACHINE_CAP across seats.
  local start_budget="$max_start_per_round"
  local seat_headroom=$((cap - capacity_live))
  [ "$seat_headroom" -ge 0 ] || seat_headroom=0
  if [ "$start_budget" -gt "$seat_headroom" ]; then start_budget="$seat_headroom"; fi
  # The gate clamps the collection budget too, not only the reported round cap: the starts the
  # collection lists are what the starts block spawns.
  if [ -n "$GATE_SLOTS" ] && [ "$start_budget" -gt "$GATE_SLOTS" ]; then start_budget="$GATE_SLOTS"; fi
  # Machine headroom is judged against the gateway's ACTUAL in-flight count
  # (GATEWAY_IN_FLIGHT, read once per sweep from the board), moved by every
  # start this sweep makes. An unreadable gateway count is NOT replaced by
  # the digest-lock census (a smaller count that could exceed MACHINE_CAP):
  # the round stops instead (fail-closed).
  local machine_used
  if [ -n "$GATEWAY_IN_FLIGHT" ]; then machine_used=$((GATEWAY_IN_FLIGHT + SWEEP_STARTED)); else machine_used=$((MACHINE_CAP + 1)); notes="gateway_unreadable"; fi
  local machine_headroom=$((MACHINE_CAP - machine_used))
  [ "$machine_headroom" -ge 0 ] || machine_headroom=0
  if [ "$start_budget" -gt "$machine_headroom" ]; then start_budget="$machine_headroom"; fi
  # The machine cap is fleet-wide (gateway in-flight across all seats), so a
  # dry run at machine cap reports machine_cap even on an empty seat; started
  # stays 0 here.
  [ -n "$notes" ] || [ "$machine_used" -lt "$MACHINE_CAP" ] || notes="machine_cap"
  # A capped seat starts nothing this round — the same gate the retired fill loop's
  # `while [ -z "$notes" ]` had; a full seat still reports its cap reason so the row tells
  # "no headroom" apart from "no startable ticket". A gateway-unreadable seat names no note
  # (slots_fallback_diag is the row's diagnostic field, never the start gate) and carries a
  # concrete cap, so both cap checks run for it like for any other seat.
  if [ -z "$notes" ] && { [ -z "$cap" ] || [ "$capacity_live" -ge "$cap" ]; }; then
    notes="per_seat_cap"
  fi

  # ---- the report ------------------------------------------------------------------------------------------
  if [ "$queue_ok" -eq 0 ]; then
    reason_json='[{"id":"-","reason":"queue_unreadable"}]'
    startable=0
  else
    : > "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null || true
    local report_rows_rc=0 reason_file="" pin_rc=0
    # Same seat-repo rule as the fill pass above: a noted seat (a cap, an
    # unreadable gateway) never borrows this sweep's checkout for its scope.
    local report_seat_repo=""
    [ -z "$notes" ] && report_seat_repo="$REPO_ROOT"
    seat_queue_rows "$queue_json" "$member" "$report_seat_repo" >/dev/null || report_rows_rc=$?
    if [ "$report_rows_rc" -ne 0 ]; then
      refill_record_node_fail seat "node seat_queue_rows" "$report_rows_rc"
      queue_ok=0
      queue_rows=""
      reason_json='[{"id":"-","reason":"queue_unreadable"}]'
      startable=0
    else
    reason_json="$(cat "$REFILL_SWEEP_REASONS_FILE" 2>/dev/null)"
    [ -n "$reason_json" ] || reason_json="[]"
    reason_file="$(refill_json_spill reasons "$reason_json")" || reason_file=""
    if [ -n "$reason_file" ]; then
      refill_node_retry node -e '
        let arr; try { arr = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { arr = []; }
        if (Array.isArray(arr)) {
          for (const r of arr) {
            if (r && r.reason === "pinned_to_other_seat" && r.id) {
              process.stderr.write("refill-sweep: skip task=" + r.id + " reason=pinned_to_other_seat\n");
            }
          }
        }
      ' "$reason_file" || pin_rc=$?
      if [ "$pin_rc" -ne 0 ]; then
        refill_record_node_fail seat "node pinned skip" "$pin_rc"
      else
        # Skip lines are the node's stderr contract; replay only after a successful attempt.
        cat "$REFILL_NODE_ERR" >&2 2>/dev/null || true
      fi
    fi
    fi
    # Candidates are narrowed by the same merged check dispatch-refill's pick runs, so a ticket
    # whose trailer already landed on origin/develop is reported merged and not counted.
    # A candidate that any running signal says is being worked (live manifest, live worktree with
    # a recent Fleet-Task commit, recent progress comment, a live fleet child record for the task,
    # or an unmerged local feat/auto branch) leaves the candidates and counts into
    # running instead (PM 01M9RVQEFX ruling 1).
    # The progress probe reads at most the first PROGRESS_PROBE_LIMIT candidates so the fleet call
    # volume stays bounded.
    # One reasons-append, shared by every skip below (locked, settled, merged,
    # undecidable): the spill/retry plumbing lives here once so a skip can never
    # be silently dropped on a node retry miss. The startable count is untouched.
    record_reason() { # <id> <reason> — append one {id, reason} to reason_json
      local _rf="" _rc=0 _next=""
      _rf="$(refill_json_spill reasons "$reason_json")" || _rf=""
      if [ -n "$_rf" ]; then
        _next="$(refill_node_retry node -e '
          let arr; try { arr = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { arr = []; }
          if (!Array.isArray(arr)) arr = [];
          arr.push({ id: process.argv[2], reason: process.argv[3] });
          process.stdout.write(JSON.stringify(arr));
        ' "$_rf" "$1" "$2")" || _rc=$?
      else
        _rc=1
      fi
      if [ "$_rc" -ne 0 ]; then
        refill_record_node_fail seat "node reason_json" "$_rc"
      else
        reason_json="$_next"
      fi
    }
    startable=0
    while IFS= read -r row; do
      [ -n "$row" ] || continue
      # The stream line is id<TAB>revision<TAB>mark<TAB>title: split on the tabs explicitly so an EMPTY
      # revision stays empty (bash `read -r cid _crev _ctitle` with IFS=tab collapses the empty
      # middle field and lets the TITLE land in _crev, which then reaches refill-claim as a
      # --revision and is refused by its charset). cid/rev/mark/title below keep that contract.
      cid="${row%%$'\t'*}"
      row="${row#*$'\t'}"
      _crev="${row%%$'\t'*}"
      row="${row#*$'\t'}"
      _cmark="${row%%$'\t'*}"
      _ctitle="${row#*$'\t'}"
      [ "$row" = "$_ctitle" ] && _ctitle=""
      [ -n "$cid" ] || continue
      # A digest lock held on this ticket keeps it off the startable list — including a
      # stale-own lock whose release was refused (it is in lock_ids but not lock_count_ids):
      # the skip is recorded: `locked` names the holder instead of dropping it.
      if printf '%s\n' "$lock_ids" | grep -Fxq -- "$cid"; then
        record_reason "$cid" "locked"
        continue
      fi
      # A version that already completed or failed confirmed stays settled.
      # The open slot is filled by the next unsettled candidate.
      local settled_ver="" settled_rc=0
      settled_ver="$(bash "$CLAIM_SH" version --ticket "$cid" --revision "$_crev" 2>/dev/null)" || settled_rc=$?
      if [ "$settled_rc" -eq 0 ] && bash "$CLAIM_SH" settled --ticket "$cid" --version "$settled_ver" >/dev/null 2>&1; then
        record_reason "$cid" "settled"
        continue
      fi
      src="$(printf '%s' "$pre_sources" | awk -F '\t' -v id="$cid" '$1 == id {print $2; exit}')"
      if [ -n "$src" ]; then
        skipped_file="$(refill_json_spill skipped "$skipped_json")" || skipped_file=""
        skipped_rc=0
        skipped_next=""
        if [ -n "$skipped_file" ]; then
          skipped_next="$(refill_node_retry node -e '
            let arr; try { arr = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch { arr = []; }
            if (!Array.isArray(arr)) arr = [];
            arr.push({ id: process.argv[2], why: process.argv[3] });
            process.stdout.write(JSON.stringify(arr));
          ' "$skipped_file" "$cid" "$src")" || skipped_rc=$?
        else
          skipped_rc=1
        fi
        if [ "$skipped_rc" -ne 0 ]; then
          refill_record_node_fail seat "node skipped_json" "$skipped_rc"
        else
          skipped_json="$skipped_next"
        fi
        continue
      fi
      # The verdict and the merge commits travel on ONE line: this runs in a command
      # substitution, so a global set inside merged_verdict would die with the subshell.
      local mv="" mcommits=""
      if [ "$notes" = "no_seat_map" ]; then m="clear"; mcommits=""; else
        mv="$(merged_verdict "$cid")"; m="${mv%%$'\t'*}"; mcommits="${mv#*$'\t'}"
        # No TAB travelled at all: the tail is the whole string, so drop it.
        if [ "$mv" = "$m" ]; then mcommits=""; fi
      fi
      if [ "$m" = "clear" ]; then
        startable=$((startable + 1))
        if [ "$startable" -le 3 ]; then
          cand_file="$(refill_json_spill candidates "$candidates")" || cand_file=""
          cand_rc=0
          cand_next=""
          if [ -n "$cand_file" ]; then
            cand_next="$(refill_node_retry node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); a.push({id:process.argv[2],title:process.argv[3]}); process.stdout.write(JSON.stringify(a));' "$cand_file" "$cid" "$_ctitle")" || cand_rc=$?
          else
            cand_rc=1
          fi
          if [ "$cand_rc" -ne 0 ]; then
            refill_record_node_fail seat "node candidates" "$cand_rc"
          else
            candidates="$cand_next"
          fi
        fi
        # A non-dry-run round starts what its start budget allows; the dry run only inventories.
        # The budget (round cap clamped to the per-seat and machine headroom left) and the notes
        # gate are applied here, once, so the start block below never re-derives them.
        if [ "$DRY_RUN" -ne 1 ] && [ -z "$notes" ] && [ "$startable" -le "$start_budget" ]; then
          # id<TAB>mark<TAB>revision: mark first (never empty) so an empty
          # revision cannot collapse into it under IFS=tab read.
          start_ids="${start_ids:+$start_ids$'\n'}${cid}"$'\t'"${_cmark:-}"$'\t'"${_crev}"
        fi
        continue
      fi
      if [ "$m" = "merged" ]; then
        record_reason "$cid" "merged"
        # Merged and still open is owed a hand-in: name the merge commit and the receipt
        # conditions still missing on the ticket itself (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174).
        handin_remind "$cid" "$seat" "$mcommits"
        continue
      fi
      record_reason "$cid" "undecidable"
    done <<< "$queue_rows"
  fi

  # ---- the starts (non-dry-run only) -------------------------------------------------------------------------------
  # One admission round per collected candidate (the cap and notes gates were applied during
  # collection, so this list is already bounded), and EVERY start goes through the shared
  # water-level path (lane-pipe-cutover u1): each candidate is one
  # `dispatch-refill.sh --target <water-level> --task <id>` PINNED-ADMISSION round, which takes
  # the per-seat flock, recomputes active/reserved for the seat and reserves the ticket.
  # The sweep keeps what only it knows:
  #   closes fd 9 (`9>&-`) so a started run never holds the sweep's single-instance lock
  #     against the next round (the retired pre-rfa2 fill loop closed it the same way);
  #   the (ticket, version) claim: acquired here so a second starter cannot pass the gate, and
  #     the claim token rides into the spawned run (ticket-run binds it);
  #   logs under <state>/refill-sweep/refill-<id>.log and appends one jsonl row to <state>/
  #     refill-sweep-starts.jsonl — the row is written from the --target round's verdict, so the
  #     ledger and the census can never disagree about a start.
  # Start lines go to stderr: stdout carries the --json rows only.
  if [ "$DRY_RUN" -ne 1 ] && [ -n "$start_ids" ]; then
    local sid="" spawn_pid="" start_log="" target_out="" target_rc=0 target_admitted="" target_token="" target_started=0
    if mkdir -p "$starts_log_dir" 2>/dev/null; then
      while IFS=$'\t' read -r sid smark srev; do
        [ -n "$sid" ] || continue
        # The round cap is the sweep's own bound; the water-level path re-checks it per ticket.
        [ "$target_started" -lt "$max_start_per_round" ] || break
        local claim_ver="" claim_token="" claim_rc=0
        claim_ver="$(bash "$CLAIM_SH" version --ticket "$sid" --revision "$srev")" || claim_rc=$?
        if [ "$claim_rc" -eq 0 ]; then
          # Claim as this sweep first so a second starter cannot pass the gate,
          # then bind the detached child. No spawn happens when the claim is refused.
          claim_token="$(bash "$CLAIM_SH" acquire --ticket "$sid" --version "$claim_ver" --seat "$member" --run "sweep:${sid}" --executor "$$" --ttl 600)" || claim_rc=$?
        fi
        if [ "$claim_rc" -ne 0 ]; then
          echo "refill-sweep: claim refused task=$sid version=${claim_ver:-} rc=$claim_rc" >&2
          continue
        fi
        start_log="$starts_log_dir/refill-$sid.log"
        # The shared admission round: --target is the seat's WATER LEVEL (cap — the round's
        # own bound: it admits while active + reserved < target and its census row records that
        # target, which the Go/No-Go excess check compares against active+reserved). Passing a
        # pre-computed headroom instead would make the round subtract the seat's live runs a
        # SECOND time (once in the headroom, once in its own recompute) and the seat would
        # converge at half its water level. The round's verdict on stdout is the authority:
        # TARGET_ADMITTED=1 means the reservation is in the store and the sweep spawns the run
        # with the reservation token; anything else means no start happened (the census row
        # names why) and the sweep's claim is released, never left dangling.
        target_out="$(AUTOPILOT_REFILL_MARK="${sid:+$sid:}${smark:-}" REFILL_CLAIM_TOKEN="$claim_token" AUTOPILOT_TICKET_VERSION="$claim_ver" REFILL_TICKET_RUN_ID="$RUN_ID" \
          timeout "$START_TIMEOUT_SECS" bash "$REFILL_SH" --seat "$seat" --repo-root "$REPO_ROOT" \
          --target "$cap" --task "$sid" 2>&1 9>&-)"
        target_rc=$?
        target_admitted="$(printf '%s\n' "$target_out" | grep -m1 '^TARGET_ADMITTED=' | cut -d= -f2)"
        target_token="$(printf '%s\n' "$target_out" | grep -m1 '^TARGET_RESERVE_TOKEN=' | cut -d= -f2)"
        if [ "$target_rc" -ne 0 ] || [ "$target_admitted" != "1" ] || [ -z "$target_token" ]; then
          echo "refill-sweep: no start task=$sid (target round rc=$target_rc): $(printf "%s\n" "$target_out" | grep -oE "reason=[^ ]+.*" | tail -2 | tr "\n" " " | cut -c1-200)" >&2
          bash "$CLAIM_SH" release --ticket "$sid" --version "$claim_ver" --token "$claim_token" --outcome not_started >/dev/null || true
          continue
        fi
        # The admitted start: the detached run carries the reservation token, so its lease_try
        # consumes the reservation the round wrote and rewrites the record as claimed (same
        # token handoff the water-level round's own spawn uses). The sweep's claim token,
        # version and run id ride along so ticket-run binds them.
        if command -v setsid >/dev/null 2>&1; then
          AUTOPILOT_REFILL_MARK="${sid:+$sid:}${smark:-}" DISPATCH_REFILL_RESERVE_TOKEN="$target_token" REFILL_CLAIM_TOKEN="$claim_token" AUTOPILOT_TICKET_VERSION="$claim_ver" REFILL_TICKET_RUN_ID="$RUN_ID" \
            setsid nohup timeout "$START_TIMEOUT_SECS" bash "$REFILL_SH" --task "$sid" --foreground --seat "$seat" --repo-root "$REPO_ROOT" >"$start_log" 2>&1 </dev/null 9>&- &
        else
          AUTOPILOT_REFILL_MARK="${sid:+$sid:}${smark:-}" DISPATCH_REFILL_RESERVE_TOKEN="$target_token" REFILL_CLAIM_TOKEN="$claim_token" AUTOPILOT_TICKET_VERSION="$claim_ver" REFILL_TICKET_RUN_ID="$RUN_ID" \
            nohup timeout "$START_TIMEOUT_SECS" bash "$REFILL_SH" --task "$sid" --foreground --seat "$seat" --repo-root "$REPO_ROOT" >"$start_log" 2>&1 </dev/null 9>&- &
        fi
        spawn_pid=$!
        disown 2>/dev/null || true
        target_started=$((target_started + 1))
        # Bind the sweep's claim to the spawned run: the second-starter gate and the completion
        # writeback ride it; a bind failure stops the child and releases the claim.
        if ! bash "$CLAIM_SH" bind --ticket "$sid" --version "$claim_ver" --token "$claim_token" --executor "$spawn_pid" >/dev/null; then
          echo "refill-sweep: claim bind failed task=$sid; stopping the child" >&2
          kill "$spawn_pid" 2>/dev/null || true
          kill -- -"$spawn_pid" 2>/dev/null || true
          bash "$CLAIM_SH" release --ticket "$sid" --version "$claim_ver" --token "$claim_token" --outcome failed >/dev/null || true
          target_started=$((target_started - 1))
          continue
        fi
        started=$((started + 1))
        # Each start holds a fresh digest:<id> claim until its run ends: move the fleet-wide
        # machine census with it, so the next seat in this walk budgets against the updated
        # total (the walk runs sweep_seat in the sweep's own shell — see the row-file capture).
        digest_total=$((digest_total + 1))
        SWEEP_STARTED=$((SWEEP_STARTED + 1))
        printf '{"at":%d,"seat":"%s","task":"%s","log":"%s","pid":%d}\n' "$(date +%s%3N)" "$seat" "$sid" "$start_log" "$spawn_pid" >> "$starts_jsonl" 2>/dev/null || echo "refill-sweep: warn: cannot append $starts_jsonl" >&2
        echo "refill-sweep: started task=$sid seat=$seat log=$start_log" >&2
        if [ "$RESIDENT" -eq 1 ]; then
          echo "refill-sweep: resident refill" >&2
        fi
      done <<< "$start_ids"
    else
      echo "refill-sweep: cannot create $starts_log_dir; no starts this round" >&2
    fi
  fi

  if [ -n "$notes" ]; then
    notes_file="$(refill_json_spill reasons "$reason_json")" || notes_file=""
    notes_rc=0
    notes_next=""
    if [ -n "$notes_file" ]; then
      notes_next="$(refill_node_retry node -e 'const fs=require("fs"); const a=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); a.push({id:"-",reason:process.argv[2]}); process.stdout.write(JSON.stringify(a));' "$notes_file" "$notes")" || notes_rc=$?
    else
      notes_rc=1
    fi
    if [ "$notes_rc" -ne 0 ]; then
      refill_record_node_fail seat "node notes" "$notes_rc"
    else
      reason_json="$notes_next"
    fi
  fi
  # The row's live_child is the READ value, not a floor: when the child live read is
  # unreadable the row reports null with live_child_unreadable (never 0 — a 0 would claim
  # "no children" on evidence that could not be read). read_live_children is once per sweep,
  # so calling it here costs nothing when the queue walk already triggered it, and makes the
  # flag valid even when that walk never did (empty queue).
  read_live_children
  node -e '
    const [at, seat, running, started, startable, reasons, candidates, srcDigest, srcManifest, srcWorktree, srcProgress, skipped, srcState, perSeat, maxStart, live, liveSource, srcChild, srcAutoBranch, liveError, childUnreadable, slotsFallback, handin] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      at, seat,
      running_source: { digest_locks: Number(srcDigest), manifest: Number(srcManifest), worktree: Number(srcWorktree), progress: Number(srcProgress), live_child: childUnreadable === "1" ? null : Number(srcChild), auto_branch_unmerged: Number(srcAutoBranch), state_running: Number(srcState) },
      running: Number(running), live: Number(live), live_source: liveSource, started: Number(started), per_seat_cap: perSeat === "" ? null : Number(perSeat), max_start_per_round: Number(maxStart),
      startable: Number(startable), candidates: JSON.parse(candidates), reasons: JSON.parse(reasons),
      // The merged-and-still-open tickets this round reminded (posted, or only listed on a dry
      // run): the row is the only place a dry run can say WHO would be reminded.
      handin_reminders: JSON.parse(handin),
      skipped_running: JSON.parse(skipped),
      ...(liveError ? { live_error: liveError } : {}),
      ...(childUnreadable === "1" ? { live_child_unreadable: true } : {}),
      // The gateway-unreadable diagnostic is a dedicated field, never a notes/reasons
      // entry: notes non-empty is the start gate (review 01MATKAC9X5G9PBB9PMWDXQ44C).
      ...(slotsFallback === "1" ? { slots_unreadable_fallback: true } : {}),
    }) + "\n");' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$seat" "$running" "$started" "$startable" "$reason_json" "$candidates" "$digest_seat_running" "$run_manifest" "$run_worktree" "$run_progress" "$skipped_json" "$run_state" "$cap" "$max_start_per_round" "$live" "$live_source" "$run_child" "$run_auto_branch" "$SEAT_LOCAL_ERROR" "$live_child_unreadable" "$slots_fallback_diag" "$HANDIN_REMINDERS" \
    2>/dev/null
}

# ---- 5. the walk -----------------------------------------------------------------------------------------------
# Every seat, one at a time: one seat's failure is that seat's row, never the sweep's exit. The
# row is printed for a dry run and a --json run alike; a non-dry-run round starts its seat's
# candidates inside sweep_seat before its row is printed.
# All four temp files are created here, AFTER the single-instance flock was taken and immediately
# before the EXIT trap: every earlier exit (including the expected non-failure lock-contention
# exit) must leave no temp files behind.
REFILL_SWEEP_LIVE_FILE="$(mktemp -t refill-sweep-live-XXXXXX)" || {
  echo "refill-sweep: mktemp failed" >&2; exit 1; }
# The scan cache starts "not this repo" so the first seat always scans: a stale empty value would
# silently reuse another seat's (or a failed) scan.
RUNNING_SCAN_WORKTREE_REPO="__unset__"
# One progress probe per ticket per sweep: a ticket already probed is never re-read (the seat map
# can move REPO_ROOT between seats, but the probe cost is per ticket, not per repo). The cached
# row is "<id>\t<verdict>" so a repeat lookup returns the cached verdict, including "no hit".
REFILL_SWEEP_PROGRESS_SEEN_FILE="$(mktemp -t refill-sweep-progress-seen-XXXXXX)" || exit 1
REFILL_SWEEP_REASONS_FILE="$(mktemp -t refill-sweep-reasons-XXXXXX)" || {
  echo "refill-sweep: mktemp failed" >&2; exit 1; }
# One row file for the walk: sweep_seat's row is captured through it instead of a command
# substitution so the function runs in the sweep's OWN shell — the digest_total it moves on
# every start is then the updated fleet-wide census the next seat's budget reads.
REFILL_SWEEP_ROW_FILE="$(mktemp -t refill-sweep-row-XXXXXX)" || {
  echo "refill-sweep: mktemp failed" >&2; exit 1; }
trap 'rm -f "$REFILL_SWEEP_REASONS_FILE" "$REFILL_SWEEP_LIVE_FILE" "$REFILL_SWEEP_PROGRESS_SEEN_FILE" "$REFILL_SWEEP_ROW_FILE" ${LIVE_ERROR_FILE:+"$LIVE_ERROR_FILE"}; refill_json_cleanup; sweep_round_report' EXIT

# Single-line reporting contract: every recorded diagnostic reaches stderr exactly once, the
# moment it is recorded (record_live_error / record_seat_error). There is no pre-walk replay of
# the collected file — a replay would print the board diagnostic a second time. Each seat's line
# stays seat-local: the shared board diagnostic is never overwritten by one seat's failure.

# Read the configuration once; only exact seat sections and boolean false apply.
excluded_seats="$(node -e '
  const fs = require("fs");
  let text;
  try { text = fs.readFileSync(process.argv[1], "utf8"); }
  catch (e) { if (e.code !== "ENOENT") console.error("refill-sweep: warning: cannot read seat-floor.toml"); process.exit(0); }
  let seat = "";
  const excluded = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const section = line.match(/^\s*\[seats\.(?:"([A-Za-z0-9][A-Za-z0-9._@+\-]*)"|([A-Za-z0-9][A-Za-z0-9._@+\-]*))\]\s*(?:#.*)?$/);
      seat = section ? (section[1] || section[2]) : "";
    } else if (seat && /^\s*enabled\s*=\s*false\s*(?:#.*)?$/.test(line)) excluded.add(seat);
  }
  console.log([...excluded].join("\n"));
' "${XDG_CONFIG_HOME:-$HOME/.config}/fleet/seat-floor.toml")"
remaining_seats=""
while IFS= read -r member; do
  [ -n "$member" ] || continue
  [ -z "$SEAT_FILTER" ] || [ "$member" = "${SEAT_FILTER##*/}" ] || continue
  if printf '%s\n' "$excluded_seats" | grep -Fqx -- "$member"; then
    seat="$(member_address "$member")"
    at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    if [ "$DRY_RUN" -ne 1 ]; then
      node -e 'const fs=require("fs"); const [file,at,seat]=process.argv.slice(1); try { fs.appendFileSync(file, JSON.stringify({at,seat,target:0,active:0,reserved:0,eligible:0,cap:0,started:0,reason:"seat_excluded"})+"\n"); } catch {}' "$state_dir/refill-census.jsonl" "$at" "$seat"
    fi
    if [ "$DRY_RUN" -eq 1 ] || [ "$JSON_OUT" -eq 1 ]; then
      node -e 'const [at,seat]=process.argv.slice(1); console.log(JSON.stringify({at,seat,started:0,startable:0,candidates:[],reasons:[{id:"-",reason:"seat_excluded"}]}));' "$at" "$seat"
    fi
  else
    remaining_seats="${remaining_seats}${remaining_seats:+$'\n'}$member"
  fi
done <<< "$seats"
seats="$remaining_seats"

# 逐席判斷與開工: the walk is the round's seats segment.
sweep_t_open seats
idle_rows=""
idle_seat_args=()
while IFS= read -r member; do
  [ -n "$member" ] || continue
  [ -z "$SEAT_FILTER" ] || [ "$member" = "${SEAT_FILTER##*/}" ] || continue
  idle_seat_args+=(--seat "$(member_address "$member")")
  sweep_seat "$member" >"$REFILL_SWEEP_ROW_FILE"
  row="$(cat "$REFILL_SWEEP_ROW_FILE")"
  [ -n "$row" ] || continue
  idle_rows="${idle_rows}${row}"$'\n'
  if [ "$DRY_RUN" -eq 1 ] || [ "$JSON_OUT" -eq 1 ]; then
    printf '%s\n' "$row"
  fi
done <<< "$seats"
sweep_t_close

# ---- idle push (Fleet-Task 01MB4S1SCQBH3ESQ6JVSNDS98N F) ----------------------------------------------------
# Tickets nobody started and nothing moved for 2 h go to their seat (scripts/idle-push.js: switch,
# seat gates, caps and ledger live there). Tickets this round saw running are excluded. Never changes
# the sweep's stdout or exit code; --dry-run lists only.
# The non-dry round does not wait for the push: idle-push runs detached (setsid -f, nohup when
# setsid is missing) in a new session with fd 9 — this sweep's single-instance lock — closed. Its
# one JSON line goes to <state>/idle-push.log only when something was really pushed/escalated,
# sent>0, or there is an error. Running ids travel as repeated --exclude flags (no spill file), so
# a round with nothing to push writes no file at all (idle-push's own probe path writes nothing too).
if [ "${AUTOPILOT_IDLE_PUSH:-}" != "0" ] && [ "${#idle_seat_args[@]}" -gt 0 ]; then
  idle_excludes=()
  while IFS= read -r idle_id; do
    [ -n "$idle_id" ] || continue
    idle_excludes+=(--exclude "$idle_id")
  done < <(printf '%s' "$idle_rows" | grep -oE '"skipped_running":\[[^]]*\]' | grep -oE '[0-9A-HJKMNP-TV-Z]{26}' || true)
  if [ "$DRY_RUN" -eq 1 ]; then
    idle_out="$(timeout 120 node "$SELF_DIR/idle-push.js" --state-dir "$state_dir" \
      ${idle_excludes[@]+"${idle_excludes[@]}"} --dry-run "${idle_seat_args[@]}")" || echo "refill-sweep: idle-push failed rc=$?" >&2
    case "$idle_out" in
      *'"push":[{'*|*'"escalate":[{'*|*'"error"'*) echo "refill-sweep: idle-push $idle_out" >&2 ;;
    esac
  elif command -v setsid >/dev/null 2>&1; then
    # Detached: the sweep returns at once; timeout -k 10 120 bounds the detached round.
    setsid -f timeout -k 10 120 node "$SELF_DIR/idle-push.js" --state-dir "$state_dir" \
      --log "$state_dir/idle-push.log" ${idle_excludes[@]+"${idle_excludes[@]}"} "${idle_seat_args[@]}" \
      </dev/null >/dev/null 2>&1 9>&-
  else
    nohup timeout -k 10 120 node "$SELF_DIR/idle-push.js" --state-dir "$state_dir" \
      --log "$state_dir/idle-push.log" ${idle_excludes[@]+"${idle_excludes[@]}"} "${idle_seat_args[@]}" \
      </dev/null >/dev/null 2>&1 9>&- &
  fi
fi
# The idle push is the last work of a non-resident round, so the line goes out here (its time
# falls in "other"); the resident loop below resets and prints one per pass, and the EXIT trap
# stays silent for an already reported round.
sweep_round_report

# Resident follow-through stays inside the sweep. An empty slot waits on
# refill-wake or until REFILL_SWEEP_WAKE_SECS, then this process refills.
# The main line does not wait and does not start the next ticket.
if [ -n "$seats" ] && [ "$DRY_RUN" -ne 1 ] && [ "$RESIDENT" -eq 1 ] && [ "$WAKE_SECS" -gt 0 ]; then
  resident_deadline=$((SECONDS + WAKE_SECS))
  while [ "$SECONDS" -lt "$resident_deadline" ]; do
    if ! bash "$CLAIM_SH" reconcile >/dev/null; then
      echo "refill-sweep: claim store unreadable; nothing started" >&2
      exit 4
    fi
    # The wait is the sweep's, including the pass that then refills.
    echo "refill-sweep: resident wait" >&2
    if [ -f "$state_dir/refill-wake" ]; then
      rm -f "$state_dir/refill-wake"
      echo "refill-sweep: resident refill" >&2
    else
      sleep 0.2
    fi
    [ "$SECONDS" -lt "$resident_deadline" ] || break
    # One line per resident pass: this pass's walk is its own round. The reset brackets the walk
    # only — the wait above is idle time belonging to no round, and counting it would put every
    # resident line's `total` at the wake interval instead of at the work.
    sweep_round_reset
    sweep_t_open seats
    while IFS= read -r member; do
      [ -n "$member" ] || continue
      [ -z "$SEAT_FILTER" ] || [ "$member" = "${SEAT_FILTER##*/}" ] || continue
      sweep_seat "$member" >"$REFILL_SWEEP_ROW_FILE"
      row="$(cat "$REFILL_SWEEP_ROW_FILE")"
      if [ "$JSON_OUT" -eq 1 ] && [ -n "$row" ]; then
        printf '%s\n' "$row"
      fi
    done <<< "$seats"
    sweep_t_close
    sweep_round_report
  done
fi

exit 0