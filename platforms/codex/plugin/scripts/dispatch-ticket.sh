#!/usr/bin/env bash
# dispatch-ticket.sh — one-line dispatch entry: give it a fleet ticket id and it reads the
# ticket, writes the brief, and starts ticket-run.sh in the background. The main line never
# hand-writes a brief for a ticket that already carries one: `fleet task show` supplies the
# goal, the done_when items and the repo; this script turns them into the brief ticket-run
# consumes and reports the job.
#
# USAGE:
#   bash scripts/dispatch-ticket.sh <26-char ULID> [--goal "<one line>"] [--repo-root DIR]
#       [--dry-run] [--rerun]
#
#   <26-char ULID>  the fleet ticket to dispatch (same grammar ticket-run.sh accepts).
#   --goal          one extra line appended after the ticket's own goal text (the ticket body
#                   stays the source of truth; --goal only adds).
#   --repo-root     the checkout ticket-run merges into. Resolution order: this flag, else the
#                   ticket's project/repo field mapped to $HOME/projects/<name>, else a
#                   `repo：<name>` line in the ticket body mapped the same way, else this
#                   script's own repo. A ticket-derived candidate that is not a directory
#                   falls through to the next; an explicit --repo-root that is not a directory
#                   is refused.
#   --dry-run       write the brief and print its path and the ticket-run command that WOULD run, start
#                   nothing, exit 0.
#   --rerun         rerun a ticket whose previous job ended in a FAILED terminal state (anything
#                   terminal but "merged"): the finished job's files are archived ONLY once a
#                   real launch has passed its precheck (<job file>.<terminal>.<epoch>{,.log},
#                   collision-free; the wrapper is built BEFORE the archival, a failed move
#                   restores the first file, and a failed synchronous launch restores both
#                   archived files) and the launch proceeds. A preview (--dry-run) or a refusal
#                   never archives. Without --rerun a finished job is never rerun: a finished run
#                   is reported (exit 1) and a gate-refused run is printed with its guard text
#                   (exit 5). "merged" is never rerun even with the flag — the terminal state is
#                   read from the job file ALONE, so a merged job whose dispatch log was removed
#                   is still rejected before any log is consulted — and a guard-refused
#                   run stays exit 5 even with the flag: clear the guard condition first.
#                   --rerun is verified BEFORE the precheck and refuses (exit 1) unless the
#                   existing job's terminal is explicitly FAILED (a known ticket-run terminal
#                   that is not "running"/"merged"/"dry_run"): a running job, a job whose
#                   terminal cannot be read or parsed, or a dispatch log that exists but cannot
#                   be checked for guard text are all refused, never launched. Concurrent
#                   invocations for the same ticket are serialized by a per-ticket flock
#                   (<runs dir>/<id>.lock); once the lock is held the original FAILED job is
#                   revalidated (same rule) before anything is archived.
#
# BEHAVIOUR:
#   1. read  `fleet task show <id> --json` (warning lines on stderr tolerated; stdout parsed
#            from the first `{` to the last `}`). Fields used: title + body (the goal),
#            done_when_items (each item's text, verbatim), project/repo (the repo name).
#   2. brief written to ${AUTOPILOT_HOME:-$HOME/.autopilot}/state/dispatch-ticket/<id>.md:
#            line 1 `Fleet-Task: <id>`; the goal; each done_when item verbatim; where to
#            report (a `fleet task comment <id>` line on the ticket); the commit contract
#            (trailer `Fleet-Task: <id>`, last line `SCOPE: <改動檔>`). --goal text is
#            appended after the goal.
#   3. branch `feat/<last 8 of the id, lowercased>` (a needs_spec ticket takes
#      `foreman/<last 8 of the id>` instead — see step 5); base `origin/develop`.
#   4. engine: a complete ticket resolves `scripts/resolve-dispatch.sh --role implementer`
#            (the local model seat); a ticket missing done_when or a goal (needs_spec)
#            resolves `--role foreman` instead — the spec-completion work goes to the
#            foreman seat, never hardcoded here (the table owns it). Only the resolved
#            model id passes through as --impl-model; the runner stays ticket-run's own
#            call. A resolution failure falls back to ticket-run's default with one
#            stderr line.
#   5. a ticket missing done_when or a goal is NOT bounced: the foreman brief's first
#            content header is 「先補齊驗收條件寫回單上，再交本機實作」 (the foreman completes
#            the spec and hands implementation to the local implementer seat — it never
#            implements itself), the output line carries role=foreman and
#            needs_spec=true, and the branch is named
#            `foreman/<last 8 of the id, lowercased>` — a foreman dispatch must not claim
#            the implementer branch, so a later real run keeps it free.
#   6. --dry-run writes the brief and prints its path and the command, starts nothing, exit 0.
#   7. real run: FIRST a synchronous pre-launch precheck — `ticket-run.sh --dry-run` with
#            the SAME argument array the detached launch uses (only --dry-run added; stdout
#            and stderr captured separately). A non-zero precheck does NOT start anything:
#            `blocked: <the guard's first stderr line, verbatim>` and `try: <one command
#            that would pass, from the small table below or 「（無已知可過命令，依上面原文處理）」>`
#            on stderr, exit 5. EVERY nonzero exit code is a refusal — 126/127 from
#            ticket-run itself are never converted to success. When the precheck cannot run
#            at all (no timeout binary on the host, probed before the call) that is one
#            warning line and the launch proceeds. Only then does ticket-run.sh start
#            detached in the background; on success ONE JSON line on stdout
#            {job, ticket, branch, brief, role, needs_spec}; job is the --out state-file
#            path (ticket-run's terminal-state document).
#   8. the guard table (stderr fragment → one passing command) covers the refusals the
#            precheck can hit:
#            - "branch already exists" (ticket-run / dispatch-hetero, 分支已存在): the
#              launch under a branch-free name — `scripts/resolve-dispatch.sh --role
#              <role> --emit-command --prompt-file <brief>` picks a free one (the rail's
#              rule: never pre-create a branch);
#            - a dirty worktree (dispatch-hetero "retained worktree is dirty") or a
#              missing Fleet-Task (the rail's Fleet-Task gate): the full ticket-run
#              command above, rerun once that condition is cleared;
#            - anything else: `try: （無已知可過命令，依上面原文處理）`.
#   9. a gate refusal AFTER the detach (a failure inside the background run) is out of
#            this step's scope; it is read on a LATER invocation of this script for the
#            same id (the run is detached, so this script never waits on it): when the
#            job file already carries a FAILED terminal (a known ticket-run terminal that
#            is not "running"/"merged"/"dry_run") and the dispatch log carries a guard
#            line. `--rerun` overrides the finished-run reading for FAILED terminals
#            ("merged" is never rerun): the finished job's files are archived, not
#            deleted, and the launch proceeds. A guard-refused run stays exit 5 even
#            with --rerun — the guard condition must be cleared first (the hint line
#            says so). An existing job whose state is NOT verifiably FAILED (running,
#            unreadable, unparseable, or a terminal outside the known list) or whose
#            dispatch log exists but cannot be checked for guard text refuses a rerun
#            (exit 1): a rerun is never launched on an unverified state.
#
# TEST SEAMS (env):
#   AUTOPILOT_FLEET_BIN / FLEET_BIN       the fleet binary (default fleet; tests point it at a stub)
#   DISPATCH_TICKET_TICKET_RUN            the ticket-run script (default <repo>/scripts/ticket-run.sh)
#   DISPATCH_TICKET_RESOLVE_DISPATCH      the resolver (default <repo>/scripts/resolve-dispatch.sh)
#   AUTOPILOT_HOME                        state root for the brief (default $HOME/.autopilot)
#   AUTOPILOT_DISPATCH_RUNS_DIR           the runs dir for --out (same knob dispatch-refill.sh uses)
#   AUTOPILOT_DISPATCH_LOG_DIR            the dispatch log's dir (default = the runs dir); a test
#                                         points it at a read-only dir to force a SYNCHRONOUS
#                                         launch failure (the log redirection fails) — the
#                                         rerun-launch-rollback path
#
# EXIT: 0 dispatched or dry-run; 1 the background start failed, a previous run of this id
#       already finished without merging (use --rerun to rerun a verifiably FAILED terminal), or
#       a --rerun whose existing job state could NOT be verified (running, unreadable, unparseable,
#       an unknown terminal, an unreadable dispatch log, or a job replaced under the ticket lock);
#       2 usage; 3 ticket unreadable (fleet error / no JSON); 4 repo root, brief dir or runs dir
#       unusable (incl. the launch wrapper or the ticket lock file); 5 the launch was refused —
#       by the synchronous pre-launch precheck (blocked:/try: printed), or by a gate a
#       LATER invocation reads off a finished run (step 9).
#
# RULES: never calls a model itself; never reads credentials; every external command carries
# a timeout. Mirrored to platforms/codex/plugin/scripts/dispatch-ticket.sh.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
TICKET_RUN_SCRIPT="${DISPATCH_TICKET_TICKET_RUN:-$SELF_DIR/ticket-run.sh}"
RESOLVE_SCRIPT="${DISPATCH_TICKET_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
HOME_DIR="${HOME:-/root}"
STATE_ROOT="${AUTOPILOT_HOME:-$HOME_DIR/.autopilot}"
TASK_ID_RE='^[0-9A-HJKMNP-TV-Z]{26}$'
TIMEOUT_FLEET=20
TIMEOUT_RESOLVE=60
TIMEOUT_PRECHECK=120
TIMEOUT_LOCK=120

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/dispatch-ticket.sh <26-char ULID> [--goal "<one line>"] [--repo-root DIR] [--dry-run] [--rerun]
EOF
  exit 2
}

# ---- args -------------------------------------------------------------------------------------------
TICKET="" ; GOAL="" ; REPO_ROOT_FLAG="" ; DRY_RUN=0 ; RERUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --goal)      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; GOAL="$2"; shift 2 ;;
    --repo-root) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT_FLAG="$2"; shift 2 ;;
    --dry-run)   DRY_RUN=1; shift ;;
    --rerun)     RERUN=1; shift ;;
    -h|--help)   usage ;;
    --*)         echo "dispatch-ticket: unknown flag: $1" >&2; usage ;;
    *)
      if [ -n "$TICKET" ]; then echo "dispatch-ticket: unexpected argument: $1" >&2; usage; fi
      TICKET="$1"; shift ;;
  esac
done
[ -n "$TICKET" ] || usage
[[ "$TICKET" =~ $TASK_ID_RE ]] || { echo "dispatch-ticket: not a 26-char ULID: $TICKET" >&2; exit 2; }

# ---- derived paths ----------------------------------------------------------------------------------
id8="$(printf '%s' "$TICKET" | tr 'A-Z' 'a-z' | tail -c 9)"; id8="${id8: -8}"
base="origin/develop"
brief_file="$STATE_ROOT/state/dispatch-ticket/$TICKET.md"

runs_dir() {
  if [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ]; then
    printf '%s' "$AUTOPILOT_DISPATCH_RUNS_DIR"
  elif command -v node >/dev/null 2>&1 && [ -r "$SELF_DIR/lib/runtime-paths.js" ]; then
    node "$SELF_DIR/lib/runtime-paths.js" rail-runs-dir 2>/dev/null || printf '%s' "${TMPDIR:-/tmp}"
  else
    printf '%s' "${TMPDIR:-/tmp}"
  fi
}
out_dir="$(runs_dir)"
out_file="$out_dir/dispatch-ticket-$TICKET.json"
# Test seam (AUTOPILOT_DISPATCH_LOG_DIR): the dispatch log's directory, defaulting to the runs
# dir. A test can point it at a read-only directory so the detached launch's log redirection
# fails SYNCHRONOUSLY (the wrapper cannot start) — the rerun-launch-rollback path — without
# touching the job file or the precheck (both stay in the runs dir).
dispatch_log_dir="${AUTOPILOT_DISPATCH_LOG_DIR:-$out_dir}"
dispatch_log="$dispatch_log_dir/dispatch-ticket-$TICKET.dispatch.log"

# ---- rerun archival: move a finished job's files to collision-free destinations ------------------------
# Called ONLY on the real-launch path, after the wrapper has been built (wrapper-first: a
# failed mktemp/wrapper write must not leave a finished job already archived — that would let
# the next plain invocation dispatch without --rerun). Every move's rc is checked; a same-second
# collision never overwrites an existing archive (the epoch suffix gets a .N counter); if a move
# fails the earlier move is undone (no partial move, no lost evidence) and 1 is returned so the
# caller refuses the launch BEFORE anything starts.
archive_finished_job() { # <terminal state> — sets ARCHIVED_JOB / ARCHIVED_LOG ("" = not moved)
  local terminal="$1"
  local epoch job_dest log_dest n
  epoch="$(date +%s)"
  job_dest="$out_file.$terminal.$epoch"
  log_dest="$dispatch_log.$terminal.$epoch"
  n=1
  while [ -e "$job_dest" ] || [ -e "$log_dest" ]; do
    job_dest="$out_file.$terminal.$epoch.$n"
    log_dest="$dispatch_log.$terminal.$epoch.$n"
    n=$((n + 1))
  done
  ARCHIVED_JOB=""
  ARCHIVED_LOG=""
  if ! mv "$out_file" "$job_dest"; then
    echo "dispatch-ticket: cannot archive $out_file to $job_dest; aborting before launch" >&2
    return 1
  fi
  ARCHIVED_JOB="$job_dest"
  if [ -e "$dispatch_log" ] && ! mv "$dispatch_log" "$log_dest"; then
    # The log move failed: restore the job move (no partial archival) and refuse before launch.
    if ! mv "$job_dest" "$out_file"; then
      echo "dispatch-ticket: archive rollback FAILED: $out_file is at $job_dest — restore it by hand before rerunning" >&2
    else
      ARCHIVED_JOB=""
    fi
    echo "dispatch-ticket: cannot archive $dispatch_log to $log_dest; aborting before launch" >&2
    return 1
  fi
  ARCHIVED_LOG="$log_dest"
  echo "dispatch-ticket: rerun requested: archived finished terminal=$terminal job ($job_dest)" >&2
  return 0
}

# Undo a completed archival after a synchronous launch failure: put both archived files back
# (job first, then the log when one was archived). A restore that itself fails names the
# archived path so the evidence is never silently lost.
restore_archived_job() { # <archived job> [archived log]
  local restore_job="${1:-}" restore_log="${2:-}"
  [ -n "$restore_job" ] || return 0
  if [ -e "$out_file" ]; then
    echo "dispatch-ticket: restore skipped: $out_file already exists; the archived job stays at $restore_job" >&2
    return 1
  fi
  if ! mv "$restore_job" "$out_file"; then
    echo "dispatch-ticket: restore FAILED: the archived job stays at $restore_job — restore it by hand" >&2
    return 1
  fi
  echo "dispatch-ticket: launch failed; restored the archived job to $out_file" >&2
  if [ -n "$restore_log" ] && [ ! -e "$dispatch_log" ]; then
    if ! mv "$restore_log" "$dispatch_log"; then
      echo "dispatch-ticket: restore FAILED for the archived log: it stays at $restore_log — restore it by hand" >&2
      return 1
    fi
  fi
  return 0
}
# ---- 8 (earlier reading). a previous run of this id already finished: report its terminal state -------
# The job file is ticket-run's --out document. When it exists and carries a terminal state that
# is not "running", the run is over. A terminal that is not "merged" with a guard line on the
# dispatch log is a gate refusal: the guard's own text is printed verbatim (原樣), plus one
# command that would pass — copied from the guard message when it gives one.
# --rerun overrides this reading ONLY for a VERIFIABLY FAILED terminal (rerun-unverified-state):
#   - the job file parses AND carries a terminal; a job file that cannot be read or parsed
#     refuses the rerun (exit 1) — an unverified state is never launched over;
#   - the terminal is a known ticket-run terminal (the OUT JSON vocabulary in ticket-run.sh's
#     header) and is FAILED: anything except "merged", "running" and "dry_run". A terminal
#     outside the vocabulary refuses the rerun (exit 1) — an unrecognised value is unverified;
#   - an existing dispatch log has been successfully checked for guard text: a log that exists
#     but cannot be read refuses the rerun (exit 1) — an unreadable log is not a cleared log.
# "merged" is a done ticket: never rerun, even with the flag (exit 1, merged-without-log).
# "running" is a live run: --rerun refuses (exit 1) — a rerun needs a FAILED terminal, not a
# running job; a plain invocation keeps the old fall-through (it reports/launches per the
# earlier reading, unchanged).
# "dry_run" is a preview artifact, not a finished run: a plain invocation falls through to the
# launch path (the old behavior); --rerun refuses it as not-verified-failed.
# The terminal state is read from the JOB FILE ALONE — a merged job whose dispatch log was
# removed is still rejected before any log is consulted (merged-without-log).
# Archival is DEFERRED to the real-launch path: a preview (--dry-run), a finished-run bounce or
# a guard refusal never move a finished job's files — the rerun archive only happens once a
# real launch has passed its precheck.
# Concurrency (rerun-stale-terminal): two invocations for the same ticket can both observe the
# same failed job and both pass this reading; the second then archives the FIRST launch's
# replacement job (running or merged) and launches again. The lock block before this one holds a
# per-ticket flock (<runs dir>/<id>.lock) across the reading through the archival, and the
# archival revalidates the original failed job under that lock before moving anything.

# ---- per-ticket lock helpers (defined before the reading; the reading itself runs UNDER the lock) ----
# Every real launch — plain or --rerun — takes an exclusive flock on <runs dir>/$TICKET.lock
# BEFORE the earlier reading and holds it through the archival, then releases it right before
# the detach: the second invocation reads the state the first left behind (running / merged / a
# new failed job) and acts on THAT. A bounded wait (TIMEOUT_LOCK) turns a stuck holder into a
# refusal, never a hang. Without a flock binary on the host the lock is skipped with one
# warning line (never silently) and the verification rules below still apply.
# The fd MUST be closed before the detached launch (release_ticket_lock): the wrapper inherits
# every open fd, and an inherited lock would block the next invocation for the whole run.
ticket_lock_fd=""
acquire_ticket_lock() {
  if ! command -v flock >/dev/null 2>&1; then
    echo "dispatch-ticket: warning: no flock binary on the host; concurrent dispatches for this ticket are NOT serialized" >&2
    return 0
  fi
  mkdir -p "$out_dir" 2>/dev/null || { echo "dispatch-ticket: cannot create runs dir: $out_dir" >&2; exit 4; }
  local lock_file="$out_dir/$TICKET.lock"
  eval "exec {ticket_lock_fd}>\"\$lock_file\"" || {
    echo "dispatch-ticket: cannot open the ticket lock file $lock_file" >&2
    exit 4
  }
  if ! flock -w "$TIMEOUT_LOCK" "$ticket_lock_fd"; then
    echo "dispatch-ticket: another dispatch for $TICKET holds the ticket lock ($lock_file) for over ${TIMEOUT_LOCK}s; nothing done — retry after it finishes" >&2
    exit 1
  fi
}
# Under the lock, the FAILED job that justified the deferred archive must STILL be the one the
# reading saw: another invocation's launch may have replaced it (running, merged, or a different
# failed job) between the reading and the archive. The check runs at the READING point (under
# the lock, before the precheck): the script's own precheck runs ticket-run --dry-run with the
# SAME --out, so by archive time the job file may already carry the precheck's dry_run state —
# a mismatch there would be the script's own doing, not a replaced job. What matters is that
# the state the reading VERIFIED is the state still on disk when the launch decision is made.
# Archive nothing over a state that is no longer the verified FAILED one.
revalidate_failed_job() { # <terminal seen under the lock>
  local expected="$1" now
  if [ ! -e "$out_file" ]; then
    echo "dispatch-ticket: the finished job for $TICKET disappeared before the archive ($out_file); nothing archived, not launching" >&2
    exit 1
  fi
  now="$(node -e '
    try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          const t = (j && typeof j.terminal === "string") ? j.terminal.trim() : "";
          process.stdout.write(t); } catch { process.stdout.write(""); }
  ' "$out_file" 2>/dev/null)" || now=""
  if [ "$now" != "$expected" ]; then
    echo "dispatch-ticket: the job for $TICKET changed before the archive (terminal was $expected, now '$now'); refusing to archive a replaced job" >&2
    exit 1
  fi
}
release_ticket_lock() {
  [ -n "$ticket_lock_fd" ] || return 0
  eval "exec ${ticket_lock_fd}>&-"
  ticket_lock_fd=""
}

# The reading runs UNDER the lock on every path that can reach a launch (a plain real run, a
# --rerun real run, a preview that reads a finished job). The lock is released before the
# detach on every such path — see the release right before the launch below.
if [ "$DRY_RUN" -eq 0 ] || [ "$RERUN" -eq 1 ]; then
  acquire_ticket_lock
fi

previous_terminal=""
terminal_class=""   # "" = no job file; running|merged|dry_run|failed|unknown once read
archive_deferred=0
if [ -e "$out_file" ]; then
  previous_terminal="$(node -e '
    try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          const t = (j && typeof j.terminal === "string") ? j.terminal.trim() : "";
          process.stdout.write(t); } catch { process.stdout.write(""); }
  ' "$out_file" 2>/dev/null)" || previous_terminal=""
  if [ -z "$previous_terminal" ]; then
    # The job file exists but its terminal cannot be read or parsed: unverified state.
    # --rerun refuses; a plain invocation reports the finished-run shape (old behavior).
    if [ "$RERUN" -eq 1 ]; then
      echo "dispatch-ticket: the existing job for $TICKET has no readable terminal state ($out_file); --rerun refused — only a verifiably FAILED job is rerunnable" >&2
      exit 1
    fi
    echo "dispatch-ticket: run for $TICKET already finished (terminal unreadable); job=$out_file" >&2
    echo "dispatch-ticket: rerun a failed terminal with --rerun (only a verifiably FAILED job is rerunnable)" >&2
    exit 1
  fi
  case "$previous_terminal" in
    running)          terminal_class="running" ;;
    merged)           terminal_class="merged" ;;
    dry_run)          terminal_class="dry_run" ;;
    impl_failed|needs_fix|escalated|red|push_failed|merge_failed|live_not_met|hot_path|hot_judge_failed)
                      terminal_class="failed" ;;
    *)                terminal_class="unknown" ;;
  esac
  if [ "$terminal_class" = "running" ] && [ "$RERUN" -eq 1 ]; then
    # A rerun over a RUNNING job is unverified: the run may still finish, merge, or be
    # replaced. Refuse (exit 1, reason) — only a verifiably FAILED job is rerunnable.
    echo "dispatch-ticket: the existing job for $TICKET is RUNNING (terminal=running); --rerun refused — a rerun needs a verifiably FAILED terminal" >&2
    exit 1
  fi
  if [ "$terminal_class" != "running" ]; then
    if [ "$terminal_class" = "merged" ]; then
      echo "dispatch-ticket: run for $TICKET already finished (terminal=merged); job=$out_file" >&2
      echo "dispatch-ticket: terminal=merged is a done ticket; --rerun never reruns it" >&2
      exit 1
    fi
    # A failed/unknown/dry_run terminal: the guard reading applies to failed and unknown
    # (dry_run is a preview artifact — its log is the preview's own, never a guard reading).
    # The CHECK succeeded iff grep ran: no matching line (grep rc 1) is a CLEARED log, not a
    # failed check (rc >= 2 is a real read error — unreadable file, I/O error).
    guard_check_ok=1
    guard_text=""
    if [ "$terminal_class" = "failed" ] || [ "$terminal_class" = "unknown" ]; then
      if [ -e "$dispatch_log" ]; then
        if [ -r "$dispatch_log" ]; then
          guard_text="$(grep -iE 'refus|guard|boundary|precondition|denied|violat|挡|擋|守門' "$dispatch_log" 2>/dev/null | head -5)"
          grep_rc=$?
          [ "$grep_rc" -lt 2 ] || guard_check_ok=0
        else
          # The log exists but cannot be read: an unreadable log is NOT a cleared log.
          guard_check_ok=0
        fi
      fi
    fi
    if [ "$guard_check_ok" -eq 0 ]; then
      if [ "$RERUN" -eq 1 ]; then
        echo "dispatch-ticket: the dispatch log for $TICKET exists but cannot be checked for guard text ($dispatch_log); --rerun refused" >&2
        exit 1
      fi
    elif [ -n "$guard_text" ]; then
      echo "dispatch-ticket: run for $TICKET ended terminal=$previous_terminal; guard text from $dispatch_log:" >&2
      printf '%s\n' "$guard_text" >&2
      pass_cmd="$(printf '%s' "$guard_text" | grep -oE 'bash [^ ]*ticket-run\.sh.*' | head -1)"
      if [ -n "$pass_cmd" ]; then
        echo "dispatch-ticket: a command that would pass: $pass_cmd" >&2
      else
        echo "dispatch-ticket: a command that would pass (once the guard condition is cleared): bash $0 $TICKET" >&2
      fi
      if [ "$RERUN" -eq 1 ]; then
        echo "dispatch-ticket: guard-refused run — rerun with --rerun only after clearing the guard condition above" >&2
      fi
      exit 5
    fi
    if [ "$RERUN" -eq 1 ]; then
      if [ "$terminal_class" != "failed" ]; then
        echo "dispatch-ticket: terminal=$previous_terminal on the existing job for $TICKET is not a verifiably FAILED terminal; --rerun refused (rerunnable terminals: impl_failed, needs_fix, escalated, red, push_failed, merge_failed, live_not_met, hot_path, hot_judge_failed)" >&2
        exit 1
      fi
      # A preview (--dry-run) archives nothing: the finished run stays on disk for the next
      # real invocation to read. The real launch archives only AFTER its precheck has passed
      # (the call sits in step 6b) — a refused launch must not lose the finished-run marker.
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "dispatch-ticket: rerun requested but this is a preview (--dry-run); nothing archived, nothing launched" >&2
      else
        archive_deferred=1
      fi
    else
      echo "dispatch-ticket: run for $TICKET already finished (terminal=$previous_terminal); job=$out_file" >&2
      echo "dispatch-ticket: rerun a failed terminal with --rerun" >&2
      exit 1
    fi
  fi
fi

# The reading is done: for a deferred rerun archive, revalidate under the lock that the job
# file STILL carries the verified FAILED terminal — the reading and the launch decision see
# ONE state. This runs BEFORE the precheck (which runs ticket-run --dry-run with the same
# --out and would otherwise overwrite the job file), still under the lock.
if [ "$archive_deferred" -eq 1 ]; then
  revalidate_failed_job "$previous_terminal"
fi

# ---- 1. read the ticket ------------------------------------------------------------------------------
show_json="$(timeout "$TIMEOUT_FLEET" "$FLEET" task show "$TICKET" --json 2>/dev/null)" || {
  echo "dispatch-ticket: fleet task show $TICKET failed; is the ticket open and the courier reachable?" >&2
  exit 3
}
# fleet may print warning lines before the JSON: cut from the first `{` to the last `}`.
ticket_fields="$(printf '%s' "$show_json" | node -e '
  let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
    const i = s.indexOf("{"); const j = s.lastIndexOf("}");
    if (i < 0 || j <= i) process.exit(1);
    let o; try { o = JSON.parse(s.slice(i, j + 1)); } catch { process.exit(1); }
    if (!o || typeof o !== "object") process.exit(1);
    const title = String(o.title || "").trim();
    const body = String(o.body || "").trim();
    const ticketGoal = String(o.goal || "").trim();
    const context = [...new Set([ticketGoal, body].filter(Boolean))].join("\n\n");
    // done_when item texts. A real fleet task show carries BOTH fields: done_when is the
    // COUNTS object {total, checked} — never item text — and the texts live in the
    // done_when_items array (each item .text; seeded-default items count too). Older shapes:
    // done_when as a plain text array, or as an object with an .items array. The count object
    // alone yields nothing: a ticket with done_when {total:2} but no item texts still needs the
    // spec completed (needs_spec), so the foreman path stays the safe default.
    const itemText = (it) => (it && typeof it === "object" ? String(it.text || "").trim() : String(it || "").trim());
    const fromItems = (arr) => (Array.isArray(arr) ? arr.map(itemText).filter(Boolean) : []);
    // Both candidate fields go through the SAME array-or-{items} extraction: done_when as a
    // plain text array OR as an object with an .items array, done_when_items likewise.
    // The previous fallback read done_when_items as a direct array ONLY: a ticket whose texts
    // lived in done_when_items.items was silently routed to the foreman. The done_when object
    // keeps its old precedence — .items wins over the counts {total,checked} reading, which
    // yields no text (so the foreman path stays the safe default for a counts-only ticket).
    const extractItems = (v) => {
      if (Array.isArray(v)) return fromItems(v);
      if (v && typeof v === "object") {
        if (Array.isArray(v.items)) return fromItems(v.items);
        if (Array.isArray(v.done_when_items)) return fromItems(v.done_when_items);
      }
      return [];
    };
    let items = extractItems(o.done_when);
    if (!items.length) items = extractItems(o.done_when_items);
    // repo: the project/repo field of the ticket when present; else a "repo: <name>" line in the body.
    let repo = String(o.project || o.repo || "").trim();
    if (!repo && body) {
      const m = body.match(/^[ \t]*repo[ \t]*[：:][ \t]*([A-Za-z0-9._-]+)[ \t]*$/m);
      if (m) repo = m[1];
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo)) repo = "";
    process.stdout.write(JSON.stringify({ title, body: context, done_when: items, repo }));
  });')" || {
  echo "dispatch-ticket: fleet task show $TICKET printed no parseable JSON object" >&2
  exit 3
}

title="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).title||""))})')"
body="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).body||""))})')"
ticket_repo="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).repo||""))})')"
done_when_json="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.stringify(JSON.parse(s).done_when||[]))})')"


# The goal: the ticket's own text (title, then the body when it adds something).
if [ -n "$title" ] && [ -n "$body" ] && [ "$body" != "$title" ]; then
  goal="$title

$body"
else
  goal="${title:-$body}"
fi

# ---- 2. repo root ------------------------------------------------------------------------------------
self_repo="$(cd "$SELF_DIR/.." && pwd)"
repo_root=""
if [ -n "$REPO_ROOT_FLAG" ]; then
  [ -d "$REPO_ROOT_FLAG" ] || { echo "dispatch-ticket: --repo-root is not a directory: $REPO_ROOT_FLAG" >&2; exit 4; }
  repo_root="$REPO_ROOT_FLAG"
elif [ -n "$ticket_repo" ] && [ -d "$HOME_DIR/projects/$ticket_repo" ]; then
  repo_root="$HOME_DIR/projects/$ticket_repo"
else
  repo_root="$self_repo"
fi

# ---- 3. brief ----------------------------------------------------------------------------------------
n_done="$(printf '%s' "$done_when_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String((JSON.parse(s)||[]).length))})')"
needs_spec=0
{ [ -n "$goal" ] || [ -n "$GOAL" ]; } || needs_spec=1
[ "$n_done" -gt 0 ] || needs_spec=1

# A ticket missing goal or done_when goes to the FOREMAN seat (role=foreman): the foreman
# completes the acceptance criteria on the ticket first, then hands to implementation. Its
# branch is `foreman/<id8>` so the spec work never claims the implementer branch; a
# complete ticket keeps the `feat/<id8>` branch.
role="implementer"
branch_prefix="feat"
if [ "$needs_spec" -eq 1 ]; then
  role="foreman"
  branch_prefix="foreman"
fi
branch="${branch_prefix}/${id8}"

write_brief() { # <file>
  local f="$1"
  {
    printf 'Fleet-Task: %s\nEngine: %s\nRole: %s\nLane: autopilot\n\n' "$TICKET" "$impl_model" "$role"
    if [ "$needs_spec" -eq 1 ]; then
      printf '## 先補齊驗收條件寫回單上，再交本機實作\n\n'
      printf '這張單缺少可驗收的條件（目標或 done_when 未齊）。你是工頭：先把下面缺的補齊、\n'
      printf '寫回單上（`fleet task comment %s` 或 `fleet task extend %s scope-add`），然後交本機實作者繼續；\n' \
        "$TICKET" "$TICKET"
      printf '不要自己動手實作。\n\n'
      [ -n "$goal" ] || printf -- '- 目標：單上沒有 title/body，需要一句可執行、可驗收目標。\n'
      if [ "$n_done" -eq 0 ]; then
        printf -- '- 驗收條件：單上沒有 done_when 項目，需要補上至少一條「怎麼算完成」。\n'
      fi
      printf '\n'
    fi
    printf '## 目標\n\n'
    if [ -n "$goal" ]; then
      printf '%s\n' "$goal"
    else
      printf '(單上無目標文字；見上文補齊段落。)\n'
    fi
    if [ -n "$GOAL" ]; then
      printf '\n補充目標（派出時給定）：%s\n' "$GOAL"
    fi
    printf '\n## 驗收條件（done_when，原文逐條）\n\n'
    if [ "$n_done" -gt 0 ]; then
      printf '%s' "$done_when_json" | node -e '
        let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
          for (const it of JSON.parse(s)) process.stdout.write("- "+it+"\n");
        });'
    else
      printf '(單上無 done_when；見上文補齊段落。)\n'
    fi
    printf '\n## 回報位置\n\n'
    printf '進度與交件回報寫回原單：`fleet task comment %s "<一行進度>"`。\n' "$TICKET"
    printf '\n## 交付 contract\n\n'
    printf -- '- 改完 git commit，commit message 帶 trailer `Fleet-Task: %s`。\n' "$TICKET"
    printf -- '- commit message 最後一行：`SCOPE: <改動檔>`。\n'
    printf -- '- 分支 `%s`，base `%s`；測試不碰正式環境。\n' "$branch" "$base"
  } > "$f"
}

# ---- 4. the engine seat (never hardcoded: resolve-dispatch's row for $role) --------------------------
# A complete ticket resolves the implementer seat; a needs_spec ticket resolves the foreman
# seat (the table owns the model — nothing is hardcoded here, and the grok boundary stays
# resolve-dispatch's call). Only the model id is passed through (--impl-model); the runner
# stays ticket-run's own call.
impl_model=""
if resolved="$(timeout "$TIMEOUT_RESOLVE" bash "$RESOLVE_SCRIPT" --role "$role" 2>/dev/null)" && [ -n "$resolved" ]; then
  impl_model="$(printf '%s' "$resolved" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const j=JSON.parse(s);process.stdout.write(String(j.model||""))}catch{process.stdout.write("")}
    });' 2>/dev/null)" || impl_model=""
fi

# The launch arguments as ONE array: the pre-launch precheck, the detached wrapper and the
# printed command all derive from it, so the arguments the precheck approves are exactly the
# arguments dispatched (no drift between precheck and launch). Built FRESH at every call —
# brief_file carries the `.dry` suffix inside the --dry-run block, and each consumer must
# see the brief path that is current at its own call (dry print: the dry brief; precheck
# and wrapper: the real one).
build_launch_args() {
  LAUNCH_ARGS=(
    --brief "$brief_file"
    --fleet-task "$TICKET"
    --branch "$branch"
    --base "$base"
    --repo-root "$repo_root"
    --out "$out_file"
  )
  [ -n "$impl_model" ] && LAUNCH_ARGS+=(--impl-model "$impl_model")
}

ticket_run_cmd() { # prints the ticket-run command this script starts (engine args included)
  build_launch_args
  printf 'bash %q' "$TICKET_RUN_SCRIPT"
  local a
  for a in "${LAUNCH_ARGS[@]}"; do printf ' %q' "$a"; done
}

# ---- 4b. the guard table: stderr fragment → one command that would pass ------------------------------
# Covers the refusals the synchronous precheck (step 7) can hit:
#   - branch already exists (ticket-run / dispatch-hetero): the same launch under the
#     branch-free name resolve-dispatch --emit-command picks (never pre-create a branch);
#   - retained worktree is dirty / the Fleet-Task gate: the full ticket-run command once
#     that condition is cleared.
# Anything else gets the no-known-command line.
guard_try_cmd() { # <guard text> — prints one line (the `try:` payload, without the prefix)
  local text="$1"
  # Dynamic paths are rendered with printf %q: an installation or state path carrying spaces
  # stays one word, and shell metacharacters in a pasted command stay inert.
  if printf '%s' "$text" | grep -qiE 'branch already exists|分支已存在|already-exists'; then
    printf 'bash %q --role %q --emit-command --prompt-file %q\n' \
      "$RESOLVE_SCRIPT" "$role" "$brief_file"
  elif printf '%s' "$text" | grep -qiE 'worktree is dirty|dirty|髒|Fleet-Task precondition|fleet-task.*missing|缺.*fleet-task'; then
    ticket_run_cmd
    printf '\n'
  else
    printf '（無已知可過命令，依上面原文處理）\n'
  fi
}

# ---- 5. --dry-run -------------------------------------------------------------------------------------
if [ "$DRY_RUN" -eq 1 ]; then
  brief_file="${brief_file}.dry"
  mkdir -p "$(dirname "$brief_file")" || exit 4
  write_brief "$brief_file" || exit 4
  cat "$brief_file"
  printf 'brief: %s\n\nwould run:\n  ' "$brief_file"
  ticket_run_cmd
  printf '\nrole=%s needs_spec=%s\n' "$role" "$([ "$needs_spec" -eq 1 ] && echo true || echo false)"
  exit 0
fi

# ---- 6. real run: write the brief, precheck synchronously, then start ticket-run detached ------------
if [ -z "$impl_model" ]; then
  echo "dispatch-ticket: warning: resolve-dispatch could not resolve the $role seat; using ticket-run's default" >&2
fi
mkdir -p "$(dirname "$brief_file")" 2>/dev/null || { echo "dispatch-ticket: cannot create brief dir: $(dirname "$brief_file")" >&2; exit 4; }
write_brief "$brief_file" || { echo "dispatch-ticket: cannot write brief: $brief_file" >&2; exit 4; }
mkdir -p "$out_dir" 2>/dev/null || { echo "dispatch-ticket: cannot create runs dir: $out_dir" >&2; exit 4; }

# 6b. synchronous pre-launch precheck: run ticket-run's own --dry-run mode with the exact
# launch arguments BEFORE any detach. ticket-run's dry mode executes nothing; it validates
# the arguments (brief readable, repo-root a directory, ULID grammar) and prints the step
# commands. The precheck runs the SAME argument array the detached launch uses, with only
# --dry-run added — the arguments it approves are the arguments dispatched. Stdout and stderr
# are captured separately: a refusal's blocked text is the guard's FIRST STDERR line (stdout
# may carry progress lines before the refusal). A non-zero exit is a guard refusal at the
# launch boundary: print `blocked:` (the guard's first stderr line, verbatim) plus one
# command that would pass (`try:`), start nothing, exit 5. EVERY nonzero result is a refusal
# — exit codes 126/127 from ticket-run itself are never converted to success. Failures
# INSIDE the background run are a later invocation's reading (step 9) and stay out of this
# precheck. When the precheck cannot run (no timeout binary on the host — probed before the
# call, never inferred from its exit code) it fails open with one warning line.
precheck_out="$(mktemp -t dispatch-ticket-precheck-XXXXXX.out)" || { echo "dispatch-ticket: mktemp failed" >&2; exit 4; }
precheck_err="$(mktemp -t dispatch-ticket-precheck-XXXXXX.err)" || { echo "dispatch-ticket: mktemp failed" >&2; exit 4; }
precheck_rc=0
build_launch_args
if command -v timeout >/dev/null 2>&1; then
  timeout "$TIMEOUT_PRECHECK" bash "$TICKET_RUN_SCRIPT" "${LAUNCH_ARGS[@]}" --dry-run \
    >"$precheck_out" 2>"$precheck_err" || precheck_rc=$?
else
  echo "dispatch-ticket: warning: no timeout binary on the host; pre-launch precheck skipped, launching anyway" >&2
fi
if [ "$precheck_rc" -ne 0 ]; then
  guard_first="$(head -n 1 "$precheck_err")"
  [ -n "$guard_first" ] || guard_first="(預檢無 stderr 輸出，rc=$precheck_rc)"
  echo "dispatch-ticket: pre-launch precheck refused (rc=$precheck_rc); nothing started" >&2
  echo "blocked: $guard_first" >&2
  echo "try: $(guard_try_cmd "$guard_first")" >&2
  rm -f "$precheck_out" "$precheck_err"
  exit 5
fi
rm -f "$precheck_out" "$precheck_err"

# Wrapper FIRST, archival second (rerun-launch-rollback): the old order archived the finished
# job and THEN built the wrapper, so a failed mktemp/wrapper write exited 4 with the finished
# marker already moved — the next plain invocation would dispatch without --rerun. The wrapper is
# now complete before anything is archived; a failed wrapper write leaves the finished job alone.
wrapper_file="$(mktemp -t dispatch-ticket-wrap-XXXXXX.sh)" || { echo "dispatch-ticket: mktemp failed" >&2; exit 4; }
# Serialize the runner and arguments directly with Bash printf '%q' — the lossless form for
# paths and ids. The old hand-rolled sq() went through command substitution, which strips
# trailing newlines: a value ending in `\n` could resolve to a DIFFERENT file or directory
# after the precheck approved it. (%q escapes `/` as `\/`, harmless inside the wrapper's own
# quoting: the runner path round-trips as one word.)
wrapper_rc=0
{
  printf '#!/usr/bin/env bash\nset -u\n'
  # NOT exec: the wrapper must outlive ticket-run so the dispatch log stays complete for the
  # gate reading above. Same argument array as the precheck: bash <runner> <args...>.
  printf 'bash '
  printf '%q' "$TICKET_RUN_SCRIPT"
  # NOT named local_*: inside this function `local foo=""` DECLARES foo, shadowing the
  # assignment, and the loop below would iterate zero times.
  build_launch_args
  wrap_a=""
  for wrap_a in "${LAUNCH_ARGS[@]}"; do printf ' %q' "$wrap_a"; done
  printf '\n'
} > "$wrapper_file" || wrapper_rc=$?
if [ "$wrapper_rc" -ne 0 ]; then
  echo "dispatch-ticket: cannot write the launch wrapper: $wrapper_file" >&2
  rm -f "$wrapper_file"
  exit 4
fi
chmod +x "$wrapper_file" || { echo "dispatch-ticket: cannot chmod +x $wrapper_file" >&2; rm -f "$wrapper_file"; exit 4; }

# The --rerun archive of a finished job: deferred until here — after the precheck passed AND the
# wrapper exists, so nothing can fail between the archival and the launch that would leave the
# finished marker moved (a failed wrapper write above exits BEFORE this block). A refused launch
# (exit 5 above) never reaches this line, so the finished-run marker survives a refusal.
archived_job=""
archived_log=""
if [ "$archive_deferred" -eq 1 ]; then
  if ! archive_finished_job "$previous_terminal"; then
    rm -f "$wrapper_file"
    exit 4
  fi
  archived_job="$ARCHIVED_JOB"
  archived_log="$ARCHIVED_LOG"
fi
# The lock has done its job (the reading and the archive both happened under it): release it
# BEFORE the detach so the detached wrapper never inherits the fd — an inherited lock would
# block the next invocation for the whole run.
release_ticket_lock

if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then
  setsid nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
else
  nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
fi
dispatch_pid=$!
# Same settle-poll as dispatch-refill.sh: a failed detach (the log could not be opened) lands
# within milliseconds; a healthy wrapper is still running ticket-run seconds later. A zombie or
# a gone pid inside the window is the early verdict: reap it and report the failure.
detach_exited=0
detach_poll=0
while [ "$detach_poll" -lt 5 ] && [ "$detach_exited" -eq 0 ]; do
  if ! kill -0 "$dispatch_pid" 2>/dev/null; then
    detach_exited=1
    break
  fi
  proc_state="$(awk '$1 == "State:" { print $2 }' "/proc/$dispatch_pid/status" 2>/dev/null)"
  if [ "$proc_state" = "Z" ]; then
    detach_exited=1
    break
  fi
  detach_poll=$((detach_poll + 1))
  sleep 0.1
done
if [ "$detach_exited" -eq 1 ]; then
  if ! wait "$dispatch_pid"; then
    echo "dispatch-ticket: detach failed (dispatch log not started: $dispatch_log)" >&2
    # Synchronous launch failure after a rerun archival: put BOTH archived files back so the
    # finished-run marker is not lost (rerun-launch-rollback). The failed log is a leftover of
    # the launch that just failed — remove it so the restored log is not clobbered.
    if [ -n "$archived_job" ]; then
      [ -e "$dispatch_log" ] && rm -f "$dispatch_log"
      restore_archived_job "$archived_job" "$archived_log" || true
    fi
    rm -f "$wrapper_file"
    exit 1
  fi
fi
disown 2>/dev/null || true

# ---- 7. report ----------------------------------------------------------------------------------------
# One JSON line on stdout. job = the --out state file (ticket-run's terminal-state document);
# the dispatch log carries ticket-run's stderr for the gate-refusal reading (step 9).
node -e '
  const [job, ticket, branch, brief, role, needsSpec] = process.argv.slice(1);
  process.stdout.write(JSON.stringify({ job, ticket, branch, brief, role, needs_spec: needsSpec === "1" }) + "\n");
' "$out_file" "$TICKET" "$branch" "$brief_file" "$role" "$needs_spec"
exit 0
