#!/usr/bin/env bash
# dispatch-ticket.sh — one-line dispatch entry: give it a fleet ticket id and it reads the
# ticket, writes the brief, and starts ticket-run.sh in the background. The main line never
# hand-writes a brief for a ticket that already carries one: `fleet task show` supplies the
# goal, the done_when items and the repo; this script turns them into the brief ticket-run
# consumes and reports the job.
#
# USAGE:
#   bash scripts/dispatch-ticket.sh <26-char ULID> [--goal "<one line>"] [--repo-root DIR]
#       [--dry-run]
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
#
# FIXED RULE (no --rerun): the script NEVER archives or reruns a finished job. When the
# job file for the ticket already exists, a real invocation is REFUSED (exit 1) with two
# lines: the old job's terminal state, and one copy-pasteable `mv` command moving the old
# job file and its dispatch log to <name>.prev.<epoch> — the operator runs it by hand and
# re-invokes. A RUNNING job is the one shape that prints NO mv line: the run is still
# live, so the refusal only says so (RUNNING, nothing launched, defer the replacement
# until it ends) — following an mv line then would remove the live job marker. The ONE
# exception: a dry_run preview artifact WITH NO dispatch log behind it
# (a --dry-run invocation leaves the brief but never starts a run, so such a job file is a
# stale preview, not a finished run) falls through to the normal launch. "merged" is never
# rerun either — its terminal is read from the job file ALONE, so a merged job whose
# dispatch log was removed is still rejected before any log is consulted — and a
# guard-refused run stays exit 5: the guard condition must be cleared first (the hint
# line says so; the refusal ALSO prints the mv line, so the fallback invocation after the
# guard is cleared has the replacement command in front of it).
# A real invocation holds a non-blocking flock on <runs dir>/dispatch-ticket-<id>.lock from
# the existing-job check through publication of the launch marker: two invocations racing
# on the same id cannot both observe an absent job (or a logless preview) and launch
# against the same job and log. A second invocation that finds the lock held by a live
# launch exits 1 (it never launches). The lock file itself is a scratch artifact; a runs
# dir that cannot be created falls back to $TMPDIR, and a host without flock(1) runs
# unlocked with one warning line.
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
#      `foreman/<last 8 of the id>` instead — see step 5); base `origin/develop`, or
#      `--base <ref>` when the operator continues an existing branch (gap 1).
#   4. engine: a complete ticket resolves `scripts/resolve-dispatch.sh --role implementer`
#            (the local model seat); a ticket missing done_when or a goal (needs_spec)
#            resolves `--role foreman` instead — the spec-completion work goes to the
#            foreman seat, never hardcoded here (the table owns it). The resolved runner,
#            model AND endpoint pass through as --impl-runner/--impl-model/--impl-endpoint
#            (a field the resolver leaves empty is simply not passed). A resolution failure
#            falls back to ticket-run's default with one stderr line.
#            --review-runner/--review-model/--review-endpoint are NOT resolved here: when
#            the operator gives them they pass through VERBATIM to ticket-run, which pins
#            the reviewer seat only when --review-runner names the program. A lone
#            --review-model is NOT a pinned seat: the review program still comes from the
#            table and round 2 switches back to the table's seat — give the review program
#            and model together.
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
#            A guard refusal from a LATER invocation's log reading (step 9) stays exit 5
#            and prints the mv line too: clearing the guard condition leaves the historical
#            guard text in place, so the fallback invocation repeats the refusal — the
#            operator needs the replacement command in the same breath (see the fixed rule).
#   9. a gate refusal AFTER the detach (a failure inside the background run) is out of
#            this step's scope; it is read on a LATER invocation of this script for the
#            same id (the run is detached, so this script never waits on it): when the
#            job file already carries a FAILED terminal (a known ticket-run terminal that
#            is not "running"/"merged"/"dry_run") and the dispatch log carries a guard
#            line, the guard text is printed verbatim (exit 5) — the guard condition is
#            cleared first, and the mv line is printed beside it (the fallback invocation
#            after clearing has the replacement command in hand). An existing job is
#            never archived or rerun automatically: the fixed rule refuses (exit 1),
#            printing the old terminal state and one copy-pasteable `mv` command to
#            <name>.prev.<epoch> (merged-without-log included: "merged" is read from the
#            job file alone, before any log). A RUNNING job refuses with the state line
#            alone — no mv line (defer until the live run ends).
#
# TEST SEAMS (env):
#   AUTOPILOT_FLEET_BIN / FLEET_BIN       the fleet binary (default fleet; tests point it at a stub)
#   DISPATCH_TICKET_TICKET_RUN            the ticket-run script (default <repo>/scripts/ticket-run.sh)
#   DISPATCH_TICKET_RESOLVE_DISPATCH      the resolver (default <repo>/scripts/resolve-dispatch.sh)
#   AUTOPILOT_HOME                        state root for the brief (default $HOME/.autopilot)
#   AUTOPILOT_DISPATCH_RUNS_DIR           the runs dir for --out (same knob dispatch-refill.sh uses)
#   AUTOPILOT_DISPATCH_LOG_DIR            the dispatch log's dir (default = the runs dir); a test
#                                         points it at a read-only dir to force a SYNCHRONOUS
#                                         launch failure (the log redirection fails)
#   DISPATCH_TICKET_LOCK_WAIT_FILE        a path the invocation waits for (bounded 10s polling)
#                                         BEFORE it takes the serialization lock; a contention
#                                         test synchronizes the competing invocation on the
#                                         first runner's ready file instead of a fixed sleep.
#                                         Never set in production use.
#
# EXIT: 0 dispatched or dry-run; 1 the background start failed, another invocation holds
#       the per-ticket serialization lock (nothing launched), or the job file for this id
#       already exists and is not a dry_run preview without a dispatch log (the fixed rule:
#       the old job's terminal state plus one copy-pasteable `mv` line to <name>.prev.<epoch>
#       are printed — except a RUNNING job, which prints the state line alone and defers the
#       replacement until the live run ends; nothing is moved and nothing is launched);
#       2 usage; 3 ticket unreadable (fleet error / no JSON); 4 repo root, brief dir or runs dir
#       unusable (incl. the launch wrapper), or the per-ticket serialization lock cannot be
#       initialized (no writable lock location, or the lock file cannot be opened — refused
#       with an explicit diagnostic, never a silent success that bypasses serialization);
#       5 the launch was refused —
#       by the synchronous pre-launch precheck (blocked:/try: printed), or by a gate a
#       LATER invocation reads off a finished run (step 9; the mv line is printed beside
#       the guard text).
#
# RULES: never calls a model itself; never reads credentials; every external command carries
# a timeout. Mirrored to platforms/codex/plugin/scripts/dispatch-ticket.sh.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR/GIT_WORK_TREE/... (git hook,
# `!` alias, `rebase --exec`) would redirect the worktree-list/show-ref calls below to the
# caller's repo. Clear the repo-selecting GIT_* set before any argument or git call.
# Contract and rationale: lib/git-env-sanitize.sh.
. "$SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
source "$SELF_DIR/lib/worktree-reap.sh"
TICKET_RUN_SCRIPT="${DISPATCH_TICKET_TICKET_RUN:-$SELF_DIR/ticket-run.sh}"
RESOLVE_SCRIPT="${DISPATCH_TICKET_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
HOME_DIR="${HOME:-/root}"
STATE_ROOT="${AUTOPILOT_HOME:-$HOME_DIR/.autopilot}"
TASK_ID_RE='^[0-9A-HJKMNP-TV-Z]{26}$'
TIMEOUT_FLEET=20
TIMEOUT_RESOLVE=60
TIMEOUT_PRECHECK=120
TIMEOUT_FALLBACK_CHAIN=20

# Gap 3 (TMPDIR on the fast disk): same resolution as lib/fast-tmp.sh (env, else
# ~/.config/autopilot/fast-root, else /fast/<user>; "off" disables). A TMPDIR under /run/user
# is relocated to the fast-root alternate there (the dispatch sandbox masks /run/user; gap 3,
# amended on the ticket 2026-12-14). Applied before the first mktemp so this script's own
# scratch (brief, precheck captures, launch wrapper) lands on the fast data disk when the host
# has one. Degrade, never block.
[ -r "$SELF_DIR/lib/fast-tmp.sh" ] && . "$SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/dispatch-ticket.sh <26-char ULID> [--goal "<one line>"] [--repo-root DIR]
       [--impl-runner <runner>] [--impl-model <id>] [--impl-endpoint <name>] [--worktree-parent <abs dir>] [--allow-merged] [--base <ref>] [--dry-run]
       [--review-runner <runner>] [--review-model <id>] [--review-endpoint <name>]

  --impl-runner / --impl-model / --impl-endpoint
                   override the resolved implementer seat (gap 2: name the engine this
                   ticket runs on — e.g. codex terra or the local a3b — instead of taking
                   resolve-dispatch's row). Each field you give replaces the resolver's;
                   fields you do not give still come from the table. Never hardcoded here.
  --review-runner / --review-model / --review-endpoint
                   pin the REVIEWER seat: passed through verbatim to ticket-run
                   (--review-endpoint only together with --review-runner). Only a seat
                   named with BOTH the program and the model (--review-runner plus
                   --review-model) survives ticket-run's seat resolutions and the
                   round-2 ladder; a lone --review-model keeps the model but the review
                   program still comes from the table and round 2 switches back to the
                   table's seat. Fields you do not give keep ticket-run's own resolution.
  --worktree-parent
                   absolute directory the implementer worktree is created under (gap 3,
                   e.g. a /run/user per-uid dir); passed through to ticket-run.
  --base <ref>
                   continue an EXISTING branch instead of starting from origin/develop
                   (gap 1: the lane.sh LANE_BASE case). The diff base and the branch
                   collision check both read <ref>; ticket-run receives it as --base.
                   Omitted => origin/develop, unchanged.
EOF
  exit 2
}

# ---- args -------------------------------------------------------------------------------------------
TICKET="" ; GOAL="" ; REPO_ROOT_FLAG="" ; DRY_RUN=0 ; ALLOW_MERGED=0
IMPL_RUNNER_OVERRIDE="" ; IMPL_MODEL_OVERRIDE="" ; IMPL_ENDPOINT_OVERRIDE="" ; WORKTREE_PARENT=""
REVIEW_RUNNER_OVERRIDE="" ; REVIEW_MODEL_OVERRIDE="" ; REVIEW_ENDPOINT_OVERRIDE=""
BASE_REF=""                 # --base <ref>: continue an existing branch (gap 1); "" => origin/develop
DISPATCH_LOCK_FD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --goal)      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; GOAL="$2"; shift 2 ;;
    --repo-root) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT_FLAG="$2"; shift 2 ;;
    --impl-runner)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_RUNNER_OVERRIDE="$2"; shift 2 ;;
    --impl-model)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_MODEL_OVERRIDE="$2"; shift 2 ;;
    --impl-endpoint) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_ENDPOINT_OVERRIDE="$2"; shift 2 ;;
    --review-runner)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_RUNNER_OVERRIDE="$2"; shift 2 ;;
    --review-model)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_MODEL_OVERRIDE="$2"; shift 2 ;;
    --review-endpoint) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_ENDPOINT_OVERRIDE="$2"; shift 2 ;;
    --worktree-parent) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; WORKTREE_PARENT="$2"; shift 2 ;;
    --base)      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BASE_REF="$2"; shift 2 ;;
    --allow-merged) ALLOW_MERGED=1; shift ;;
    --dry-run)   DRY_RUN=1; shift ;;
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
# Gap 1 (接續既有分支): --base <ref> continues an EXISTING branch — the diff base the
# collision check below reads and the --base ticket-run receives. Omitted => the
# origin/develop default, unchanged.
base="${BASE_REF:-origin/develop}"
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
# fails SYNCHRONOUSLY (the wrapper cannot start) without touching the job file or the
# precheck (both stay in the runs dir).
dispatch_log_dir="${AUTOPILOT_DISPATCH_LOG_DIR:-$out_dir}"
dispatch_log="$dispatch_log_dir/dispatch-ticket-$TICKET.dispatch.log"

# ---- the fixed rule: an existing job file is refused, never archived or rerun ---------------------------
# This script never moves a finished job's files. When the job file already exists, a real
# invocation is refused (exit 1) and prints TWO lines the operator can act on: the old
# job's terminal state, and one copy-pasteable `mv` command moving the old job file and its
# dispatch log to <name>.prev.<epoch> (collision-free; the epoch suffix gets a .N counter
# when the destination already exists). The operator runs the mv by hand and re-invokes.
# The ONE fall-through: a dry_run preview artifact WITH NO dispatch log behind it — a
# --dry-run invocation writes the brief but never starts a run, so such a job file is a
# stale preview, not a finished run (dry-run-dead-end): the normal launch proceeds.
# "merged" is rejected the same way — its terminal is read from the job file ALONE, so a
# merged job whose dispatch log was removed is still rejected before any log is consulted
# (merged-without-log).
# Serialization (dispatch-serialization): one real invocation per ticket at a time. A
# NON-BLOCKING flock on <runs dir>/dispatch-ticket-<id>.lock is taken BEFORE the
# existing-job check below and covers the whole window through the publication of the
# launch marker (the detached start further down): two invocations racing on the same id
# can no longer both observe an absent job (or a logless dry_run preview) and launch
# against the same job file and dispatch log. The descriptor is closed in the detached
# child (${DISPATCH_LOCK_FD}>&- on both launch branches — WITHOUT the braces bash parses
# `$DISPATCH_LOCK_FD` as an extra word and `>&-` as closing the wrapper's own stdout):
# the lock is released when this
# process exits — right after the launch marker is published — not held open for the
# whole run by an inherited copy in the wrapper. A second invocation that finds the lock
# held exits 1 without launching — the first one is still running. A --dry-run invocation
# never takes the lock (it starts nothing). A runs dir that cannot be created falls back
# to $TMPDIR; a host without flock(1) runs unlocked with one warning line (the absence of
# the binary is probed, never inferred). Lock initialization that fails for ANY other
# reason — the lock-file path is held by something that is not a plain file (a directory
# occupying the path in an otherwise writable runs dir), the descriptor cannot be opened —
# refuses the dispatch with an explicit diagnostic (exit 4): a silent success would let
# concurrent launches bypass serialization.
lock_file=""
dispatch_lock() {
  [ "$DRY_RUN" -eq 1 ] && return 0   # a dry-run invocation starts nothing: never takes the lock
  # Test seam (DISPATCH_TICKET_LOCK_WAIT_FILE): wait for this path to exist BEFORE taking
  # the lock, bounded by 10s of polling. A contention test must not guess when the first
  # invocation reached its hold with a fixed sleep: the first invocation's runner announces
  # its hold by writing the file, and this invocation waits for the OBSERVED announcement.
  # Never set in production use.
  if [ -n "${DISPATCH_TICKET_LOCK_WAIT_FILE:-}" ]; then
    local wait_i=0
    while [ ! -e "${DISPATCH_TICKET_LOCK_WAIT_FILE}" ] && [ "$wait_i" -lt 100 ]; do
      sleep 0.1
      wait_i=$((wait_i + 1))
    done
  fi
  lock_file="$out_dir/dispatch-ticket-$TICKET.lock"
  if ! mkdir -p "$out_dir" 2>/dev/null; then
    lock_file="${TMPDIR:-/tmp}/dispatch-ticket-$TICKET.lock"
    mkdir -p "$(dirname "$lock_file")" 2>/dev/null || lock_file=""
  fi
  if [ -z "$lock_file" ]; then
    echo "dispatch-ticket: cannot initialize the serialization lock (no writable lock location): $lock_file" >&2
    exit 4
  fi
  if ! command -v flock >/dev/null 2>&1; then
    echo "dispatch-ticket: warning: no flock on the host; running without the per-ticket serialization lock" >&2
    return 0
  fi
  # Braces group the redirect: WITHOUT them `exec {FD}>file 2>/dev/null` sends the SHELL's
  # own stderr to /dev/null for the rest of the run (bash applies the trailing redirect to
  # the exec builtin itself), silencing every error line below.
  { exec {DISPATCH_LOCK_FD}>"$lock_file"; } 2>/dev/null || {
    echo "dispatch-ticket: cannot open the serialization lock file for writing: $lock_file" >&2
    exit 4
  }
  if ! flock -n "$DISPATCH_LOCK_FD" 2>/dev/null; then
    echo "dispatch-ticket: another dispatch-ticket invocation for $TICKET holds the serialization lock ($lock_file); nothing launched" >&2
    exit 1
  fi
  return 0
}

# The mv hint, extracted so BOTH refusal shapes print it: the fixed-rule refusal (refuse
# below) and the guard-refusal branch — clearing the guard condition leaves the historical
# guard text in place, so the fallback invocation repeats the refusal; the operator needs
# the replacement command in the same breath, not a pointer at an absent line. Non-exiting
# (callers keep their own exit code: 1 for the fixed rule, 5 for the guard refusal).
print_move_hint() {
  local prev_epoch
  prev_epoch="$(date +%s)"
  echo "dispatch-ticket: the old job is kept as-is; to replace it, run: mv -- '$out_file' '$out_file.prev.$prev_epoch'$( [ -e "$dispatch_log" ] && printf ' && mv -- %s %s' "$(printf '%q' "$dispatch_log")" "$(printf '%q' "$dispatch_log.prev.$prev_epoch")" )" >&2
}

refuse_existing_job() { # <terminal text or ""> — prints the two lines, exits 1
  local terminal="${1:-unreadable}"
  echo "dispatch-ticket: run for $TICKET already finished (terminal=$terminal); job=$out_file" >&2
  # A merged run whose close is still parked in the seat write outbox says so here: the
  # reader of the result sees the queued state, not just the terminal field.
  [ -n "$JOB_NOTE" ] && echo "dispatch-ticket: $JOB_NOTE" >&2
  print_move_hint
  exit 1
}

previous_terminal=""
terminal_class=""   # "" = no job file; running|merged|dry_run|failed|unknown once read
JOB_NOTE=""         # the job's outbox.note (merged-but-close-still-queued), shown with the terminal
TAB="$(printf '\t')"
# The serialization lock is taken BEFORE the existing-job check: check-through-launch is
# one serialized section (a second invocation exits 1 on the held lock, never launches).
dispatch_lock
if [ -e "$out_file" ]; then
  previous_terminal="$(node -e '
    try { const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
          const t = (j && typeof j.terminal === "string") ? j.terminal.trim() : "";
          const n = (j && j.outbox && typeof j.outbox.note === "string") ? j.outbox.note : "";
          process.stdout.write(t + "\t" + n); } catch { process.stdout.write("\t"); }
  ' "$out_file" 2>/dev/null)" || previous_terminal="	"
  JOB_NOTE="${previous_terminal#*$TAB}"
  previous_terminal="${previous_terminal%%$TAB*}"
  if [ -z "$previous_terminal" ]; then
    # The job file exists but its terminal cannot be read or parsed: refuse — an unreadable
    # state is never launched over. The terminal line names the file instead of a state.
    echo "dispatch-ticket: the existing job for $TICKET has no readable terminal state ($out_file)" >&2
    refuse_existing_job ""
  fi
  case "$previous_terminal" in
    running)          terminal_class="running" ;;
    merged)           terminal_class="merged" ;;
    dry_run)          terminal_class="dry_run" ;;
    impl_failed|needs_fix|escalated|red|push_failed|merge_failed|live_not_met|hot_path|hot_judge_failed)
                      terminal_class="failed" ;;
    *)                terminal_class="unknown" ;;
  esac
  if [ "$terminal_class" = "running" ]; then
    # A RUNNING job is a live run (live-job-replacement): the state line alone is the
    # answer — NO mv line, no replacement instruction. The run is still going: printing
    # the mv hint would tell the operator to move a LIVE job marker and invite a second
    # launch over a running job. Replacement is deferred until the run has ended (a later
    # invocation reads the finished terminal and prints the fixed-rule lines then).
    echo "dispatch-ticket: the existing job for $TICKET is RUNNING (terminal=running); nothing launched; defer the replacement until the live run has ended" >&2
    exit 1
  fi
  if [ "$terminal_class" = "dry_run" ] && [ ! -e "$dispatch_log" ]; then
    # dry-run-dead-end: a dry_run preview artifact with NO dispatch log behind it is a
    # stale preview (the --dry-run invocation started nothing), not a finished run — the
    # normal launch proceeds. With a log behind it the preview DID run: refuse like the
    # rest.
    :
  else
    if [ "$terminal_class" = "failed" ] || [ "$terminal_class" = "unknown" ]; then
      # A failed/unknown terminal: the guard reading applies. The CHECK succeeded iff grep
      # ran: no matching line (grep rc 1) is a CLEARED log, not a failed check (rc >= 2 is
      # a real read error — unreadable file, I/O error). A log that exists but cannot be
      # read refuses the launch: an unreadable log is not a cleared log.
      guard_check_ok=1
      guard_text=""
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
      if [ "$guard_check_ok" -eq 0 ]; then
        echo "dispatch-ticket: the dispatch log for $TICKET exists but cannot be checked for guard text ($dispatch_log); nothing launched" >&2
        refuse_existing_job "$previous_terminal"
      elif [ -n "$guard_text" ]; then
        echo "dispatch-ticket: run for $TICKET ended terminal=$previous_terminal; guard text from $dispatch_log:" >&2
        printf '%s\n' "$guard_text" >&2
        pass_cmd="$(printf '%s' "$guard_text" | grep -oE 'bash [^ ]*ticket-run\.sh.*' | head -1)"
        if [ -n "$pass_cmd" ]; then
          echo "dispatch-ticket: a command that would pass: $pass_cmd" >&2
        else
          echo "dispatch-ticket: a command that would pass (once the guard condition is cleared): bash $0 $TICKET" >&2
        fi
        echo "dispatch-ticket: guard-refused run — clear the guard condition above first, then replace the old job by hand" >&2
        # guard-missing-move: the guard text is HISTORICAL — clearing the condition leaves
        # it in place, so the fallback invocation repeats this refusal. Print the mv line
        # HERE (the old text pointed at an absent line): the operator has the replacement
        # command in the same breath. Exit stays 5.
        print_move_hint
        exit 5
      fi
    fi
    # merged / dry_run-with-log / failed-without-guard-text: refuse with the fixed rule.
    # Nothing is moved and nothing is launched; the operator decides.
    refuse_existing_job "$previous_terminal"
  fi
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
    // task.version is the fleet admit dedup key (free text), NOT a revision: only the
    // revision fields are claim keys, so a version with spaces can never reach the
    // version grammar and fail the ticket.
    const revision = [o.task?.revision, o.revision].find(v => typeof v === "string" && v !== "") || "";
    process.stdout.write(JSON.stringify({ title, body: context, done_when: items, repo, revision }));
  });')" || {
  echo "dispatch-ticket: fleet task show $TICKET printed no parseable JSON object" >&2
  exit 3
}

title="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).title||""))})')"
body="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).body||""))})')"
ticket_repo="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).repo||""))})')"
ticket_rev="$(printf '%s' "$ticket_fields" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(String(JSON.parse(s).revision||""))})')"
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
# _dt_branch_worktree <branch> — path of the worktree that has <branch> checked out (empty if none)
_dt_branch_worktree() {
  local want="$1" line wt=""
  while IFS= read -r line; do
    case "$line" in
      'worktree '*) wt="${line#worktree }" ;;
      "branch refs/heads/$want") printf '%s' "$wt"; return 0 ;;
    esac
  done < <(git -C "$repo_root" worktree list --porcelain)
  return 0
}

# _dt_suffixed_branch <original> — next free <original>-<n> (n >= 2)
_dt_suffixed_branch() {
  local original="$1" suffix=2
  while git -C "$repo_root" show-ref --verify --quiet "refs/heads/$original-$suffix"; do
    suffix=$((suffix + 1))
  done
  printf '%s-%s' "$original" "$suffix"
}

branch="${branch_prefix}/${id8}"
if git -C "$repo_root" show-ref --verify --quiet "refs/heads/$branch"; then
  ahead="$(git -C "$repo_root" rev-list --count "$base..$branch")" || exit 4
  if [ "$ahead" -eq 0 ]; then
    wt_path="$(_dt_branch_worktree "$branch")"
    if [ -z "$wt_path" ]; then
      # Review 01M9Z3G8XSX0VV6T8GFPF8JA4X: stdout carries only the machine-readable payload —
      # the dry-run preview (step 5) or, in a live run, the one JSON line (step 7). The
      # removal notice therefore goes to stderr in BOTH modes, and `git branch -D` runs with
      # -q so git's own "Deleted branch" line cannot pollute stdout either.
      printf 'dispatch-ticket: empty branch %s will be removed and reused\n' "$branch" >&2
      if [ "$DRY_RUN" -eq 0 ]; then
        git -C "$repo_root" branch -D -q "$branch" || exit 4
      fi
    else
      wt_real="$(realpath -m -- "$wt_path")" || exit 4
      leftover_reason=""
      if leftover_reason="$(_wt_has_leftovers "$wt_path")"; then
        original_branch="$branch"
        branch="$(_dt_suffixed_branch "$original_branch")"
        printf 'dispatch-ticket: keeping worktree %s (ticket %s, reason %s); using %s\n' \
          "$wt_path" "$TICKET" "$leftover_reason" "$branch" >&2
        if [ "$DRY_RUN" -eq 0 ]; then
          _wt_log_removal "dispatch-ticket.sh" "$wt_path" "$original_branch" \
            "leftover_kept:$TICKET:$leftover_reason" "" "skipped" || true
        fi
      elif [ "$DRY_RUN" -eq 1 ]; then
        printf 'dispatch-ticket: empty branch %s will be removed and reused\n' "$branch" >&2
      else
        case "$wt_real" in
          */hetero-wt/*)
            dt_head=""
            if dt_head="$(_wt_head40 "$wt_path")" \
               && _wt_log_intent "dispatch-ticket.sh" "$wt_path" "$branch" \
                 "empty_branch_removed:$TICKET" "" "$dt_head" \
               && git -C "$repo_root" worktree remove "$wt_path"; then
              printf 'dispatch-ticket: empty branch %s will be removed and reused\n' "$branch" >&2
              _wt_log_removal "dispatch-ticket.sh" "$wt_path" "$branch" \
                "empty_branch_removed:$TICKET" "" "removed" "" "$dt_head" || true
              git -C "$repo_root" branch -D -q "$branch" || exit 4
            else
              original_branch="$branch"
              branch="$(_dt_suffixed_branch "$original_branch")"
              printf 'dispatch-ticket: could not remove worktree %s (ticket %s, reason remove_failed); using %s\n' \
                "$wt_path" "$TICKET" "$branch" >&2
              _wt_log_removal "dispatch-ticket.sh" "$wt_path" "$original_branch" \
                "leftover_kept:$TICKET:remove_failed" "" "failed" || true
            fi ;;
          *)
            echo "dispatch-ticket: refusing to remove worktree outside hetero-wt: $wt_path" >&2
            exit 4 ;;
        esac
      fi
    fi
  else
    original_branch="$branch"
    branch="$(_dt_suffixed_branch "$original_branch")"
    # Review 01M9Z3G8XSX0VV6T8GFPF8JA4X: the notice goes to stderr in both modes — stdout
    # stays the machine-readable payload (dry-run preview / live JSON line) only.
    echo "dispatch-ticket: branch $original_branch has commits; using $branch" >&2
  fi
fi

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
# resolve-dispatch's call). The resolved runner, model AND endpoint pass through as
# --impl-runner/--impl-model/--impl-endpoint (ticket-run accepts all three); a field the
# resolver leaves empty is simply not passed.
# The seat fields are NUL-delimited records read straight into an array — never through a
# command substitution, which strips NUL bytes. A newline-delimited serialization cannot hold
# a model that carries an embedded newline: sed -n 2p would cut the model at the newline and
# shift the endpoint into its place (the launch then carried --impl-endpoint even though the
# resolver left it empty). NUL records preserve the field boundaries verbatim; the catch-all
# still emits exactly three empty records so the fields stay empty on an unparseable row.
# A decoded NUL inside ANY field is invalid output: it collides with the record separator,
# so mapfile -d '' would split there (a model "m\u0000ep" arrives as "m" plus a spurious
# endpoint "ep"). Any field containing a NUL therefore takes the same empty-record fallback.
impl_runner=""
impl_model=""
impl_endpoint=""
resolved="$(timeout "$TIMEOUT_RESOLVE" bash "$RESOLVE_SCRIPT" --role "$role" 2>/dev/null)" || resolved=""
if [ -n "$resolved" ]; then
  seat_fields=()
  mapfile -d '' -t seat_fields < <(printf '%s' "$resolved" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      try{const j=JSON.parse(s);const f=[j.runner||"",j.model||"",j.endpoint||""].map(String);process.stdout.write(f.some((v)=>v.includes("\0"))?"\0\0\0":f.join("\0"))}catch{process.stdout.write("\0\0\0")}
    });' 2>/dev/null)
  impl_runner="${seat_fields[0]:-}"
  impl_model="${seat_fields[1]:-}"
  impl_endpoint="${seat_fields[2]:-}"
fi
# Gap 2 (指定引擎): an explicit --impl-* on THIS invocation replaces the resolved field, one
# field at a time — a field you do not override still comes from the table. The override is
# never a hardcoded default (the table still owns every field you leave alone); it only
# overrides when the operator names it on the command line.
[ -n "$IMPL_RUNNER_OVERRIDE" ] && impl_runner="$IMPL_RUNNER_OVERRIDE"
[ -n "$IMPL_MODEL_OVERRIDE" ] && impl_model="$IMPL_MODEL_OVERRIDE"
[ -n "$IMPL_ENDPOINT_OVERRIDE" ] && impl_endpoint="$IMPL_ENDPOINT_OVERRIDE"

# Resident intake (deliverable 1): the existing entry confirms a3b before any launch.
# Unset, this script's public behavior is unchanged. Set, a route that is not a3b
# exits 3 and does not start ticket-run (dry-run included).
if [ "${DISPATCH_TICKET_REQUIRE_A3B:-}" = "1" ]; then
  # Newline-join, same as isA3b(): a pasted runner+model ("codex-a"+"3b") is not a3b.
  case "${impl_runner}"$'\n'"${impl_model}"$'\n'"${impl_endpoint}" in
    *[Aa]3[Bb]*) ;;
    *)
      echo "dispatch-ticket: resolved seat is not a3b (runner=${impl_runner:-} model=${impl_model:-}); nothing started" >&2
      exit 3
      ;;
  esac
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
  [ -n "$impl_runner" ] && LAUNCH_ARGS+=(--impl-runner "$impl_runner")
  [ -n "$impl_model" ] && LAUNCH_ARGS+=(--impl-model "$impl_model")
  [ -n "$impl_endpoint" ] && LAUNCH_ARGS+=(--impl-endpoint "$impl_endpoint")
  # The reviewer seat is never resolved here: an operator-given --review-* rides the launch
  # array VERBATIM (the precheck dry-run and the launch share this one array, so the
  # approved arguments and the dispatched arguments carry the same seat), and a field left
  # out keeps ticket-run's own reviewer resolution.
  [ -n "$REVIEW_RUNNER_OVERRIDE" ] && LAUNCH_ARGS+=(--review-runner "$REVIEW_RUNNER_OVERRIDE")
  [ -n "$REVIEW_MODEL_OVERRIDE" ] && LAUNCH_ARGS+=(--review-model "$REVIEW_MODEL_OVERRIDE")
  [ -n "$REVIEW_ENDPOINT_OVERRIDE" ] && LAUNCH_ARGS+=(--review-endpoint "$REVIEW_ENDPOINT_OVERRIDE")
  # Gap 3 (worktree placement): passed through only when the operator names it, so the
  # default (omit) keeps ticket-run's/rail's own placement and the launch array stays the
  # same length for a plain ticket (the 18-NUL-record parity in the test is unaffected).
  [ -n "$WORKTREE_PARENT" ] && LAUNCH_ARGS+=(--worktree-parent "$WORKTREE_PARENT")
  [ "$ALLOW_MERGED" -eq 1 ] && LAUNCH_ARGS+=(--allow-merged)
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
  # The chains this dispatch would actually use, and where they came from (file:<path> or
  # builtin): one line, the single read point scripts/lib/fallback-chain.js. Never blocks:
  # an unreadable chain file prints the builtin source with a warn, it does not fail the run.
  chain_line="$(timeout "$TIMEOUT_FALLBACK_CHAIN" node "$SELF_DIR/lib/fallback-chain.js")" || chain_line=""
  if [ -n "$chain_line" ]; then
    printf 'fallback-chain: %s\n' "$(printf '%s' "$chain_line" | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        let doc; try { doc = JSON.parse(s); } catch { console.log(s.trim()); return; }
        const c = doc.chains || {};
        const keys = Object.keys(c);
        const parts = keys.map((k) => `${k}=[${(c[k] || []).map((r) => (r && typeof r === "object" ? (r.key || r.model || "?") : r)).join(", ")}]`);
        console.log(`source=${doc.source || "?"} chains: ${parts.join(" ")}`);
      });')"
  fi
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

# One claim gate with sweep and the courier adapter. A refused claim does not launch.
CLAIM_SH="${DISPATCH_TICKET_CLAIM_SH:-$SELF_DIR/refill-claim.sh}"
claim_ver="$(bash "$CLAIM_SH" version --ticket "$TICKET" --revision "${ticket_rev:-}")" || {
  echo "dispatch-ticket: claim version failed; nothing started" >&2
  exit 4
}
claim_rc=0
claim_token="$(bash "$CLAIM_SH" acquire --ticket "$TICKET" --version "$claim_ver" --seat "dispatch" --run "dispatch:${TICKET}" --executor "$$")" || claim_rc=$?
if [ "$claim_rc" -ne 0 ]; then
  echo "dispatch-ticket: claim refused rc=$claim_rc; nothing started" >&2
  exit "$claim_rc"
fi

# The wrapper is built BEFORE anything else on the launch path: a failed mktemp/write exits 4
# leaving nothing behind but the wrapper file (which is removed) — no job file is ever touched.
wrapper_file="$(mktemp -t dispatch-ticket-wrap-XXXXXX.sh)" || { echo "dispatch-ticket: mktemp failed" >&2; exit 4; }
# Serialize the runner and arguments directly with Bash printf '%q' — the lossless form for
# paths and ids. The old hand-rolled sq() went through command substitution, which strips
# trailing newlines: a value ending in `\n` could resolve to a DIFFERENT file or directory
# after the precheck approved it. (%q escapes `/` as `\/`, harmless inside the wrapper's own
# quoting: the runner path round-trips as one word.)
wrapper_rc=0
{
  printf '#!/usr/bin/env bash\nset -u\nunset CLAUDE_PID CLAUDECODE CLAUDE_CODE_SESSION_ID\n'
  printf 'export REFILL_CLAIM_TOKEN=%q\n' "$claim_token"
  printf 'export AUTOPILOT_TICKET_VERSION=%q\n' "$claim_ver"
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

# The lock fd is closed in the detached child (${DISPATCH_LOCK_FD}>&- on both branches —
# WITHOUT the braces bash parses `$DISPATCH_LOCK_FD` as an extra argument and `>&-` as
# closing stdout, so the wrapper inherits the lock descriptor and loses its log):
# the serialization lock is released when this process exits — right after the launch
# marker (the dispatch log redirection above) is published — not held open for the whole
# run by an inherited copy in the wrapper.
if [ -n "$DISPATCH_LOCK_FD" ]; then
  if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then
    setsid nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 {DISPATCH_LOCK_FD}>&- &
  else
    nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 {DISPATCH_LOCK_FD}>&- &
  fi
else
  if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then
    setsid nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
  else
    nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
  fi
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
    rm -f "$wrapper_file"
    exit 1
  fi
fi
if ! bash "$CLAIM_SH" bind --ticket "$TICKET" --version "$claim_ver" --token "$claim_token" --executor "$dispatch_pid" >/dev/null; then
  echo "dispatch-ticket: claim bind failed; stopping the child" >&2
  kill "$dispatch_pid" 2>/dev/null || true
  kill -- -"$dispatch_pid" 2>/dev/null || true
  bash "$CLAIM_SH" release --ticket "$TICKET" --version "$claim_ver" --token "$claim_token" --outcome failed >/dev/null || true
  rm -f "$wrapper_file"
  exit 4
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
