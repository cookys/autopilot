#!/usr/bin/env bash
# dispatch-refill.sh — auto-refill: when one seat's local dispatch lane ends, the machine picks
# the next startable ticket from that seat's own queue and dispatches it through ticket-run.sh,
# inside the window local-dispatch-board.js counts as a refill (a run started within
# --refill-secs, default 180, of the END of that seat's previous local run). Called in the
# background by dispatch-hetero.sh's finished-row hook when AUTOPILOT_AUTO_REFILL=1.
#
# USAGE:
#   bash scripts/dispatch-refill.sh --seat <seat> [--task <26-id>] [--foreground] [--repo-root DIR] [--slots N] [--dry-run]
#   bash scripts/dispatch-refill.sh --seat <seat> --target N [--slots S] [--dry-run]
#
#   --seat       the seat whose queue is refilled. Address-shaped (ns/courier/member) is used
#                directly; a bare member name is resolved through the member form of the list.
#   --target N   the water-level mode (lane-pipe-cutover u1): keep at most N runs active on this
#                seat. STRICTLY single shot — no resident mode, no watch, no sleep loop, and no
#                `--once` flag exists. Inside ONE per-seat flock the round recomputes active
#                (live lease records for this seat — the lease store IS the active count, every
#                entry passes through this script's admission lease) and reserved (records marked
#                reserved: 1 from a previous round that has not started), then starts at most
#                min(max(0, N - active - reserved), S, F) tickets, S = --slots when given, else
#                $REFILL_TARGET_SLOTS (the round's optional default start cap); with neither
#                set S is absent and the round is bounded by the water level and F alone
#                (01MATKAC9X5G9PBB9PMWDXQ44C removed the hardcoded LOCAL_START_CAP). F = the
#                LOCAL GATEWAY's free-slot count (read once through scripts/lib/local-impl-slot.js's
#                acquireLocalSlot, the key-carrying read). An unreadable F no longer refuses the
#                round: the cap stands on the water level / S and the gateway lease at dispatch
#                time decides (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A)); F=0 is slots_full. Each
#                start is one detached single-ticket round (a self
#                re-invocation `--task <id> --foreground`) holding a reservation record until it
#                starts. One census row {at,seat,target,active,reserved,eligible,cap,started,
#                reason} per round
#                lands in <state>/refill-census.jsonl; started=0 is legal when nothing is
#                eligible. The sweep and the finished-row AUTOPILOT_AUTO_REFILL hook enter
#                through this same path; the queue-owner scripts are hard-fail stubs (rc 2)
#                pointing here.
#   --task ID    process ONLY this ticket (the courier-lease transfer layer, scripts/refill-adapter.sh,
#                passes the leased id). The queue is not read and no other ticket is ever selected:
#                the same eligibility (merged-check) and capacity (slot) checks run against the pinned
#                id, and if that one is not startable / has no capacity the call returns non-0 with a
#                reason instead of walking to a different ticket.
#   --foreground do not detach: run ticket-run in-process, wait for it, and return its exit code.
#                Without it the dispatch detaches (setsid+nohup) exactly as before.
#   --repo-root  the checkout whose origin/develop answers "already dispatched" (default: this
#                script's repo). Never fetched.
#   --slots N    the GLOBAL cap, digest-slot:1..N (default: $AUTOPILOT_REFILL_SLOTS, else 8).
#   --dry-run    pick and claim, print the ticket-run command, dispatch nothing, release.
#   --manual     human-only: --task <id> --manual (and no --target) is a hand dispatch, exempt
#                from the automatic-refill opt-in / live-service refusals (a recorded go approval
#                is not a skip — 01MATKAC9X5G9PBB9PMWDXQ44C; the automatic refusals are
#                no_refill_optin and live_service only — approvals are informational).
#                --manual without --task, or with --target, is a usage error. Automatic entries
#                never pass it.
#
# QUEUE READ (the same order and forms the sweep reads — refill-sweep.sh's seat queue read;
# the task contract names `fleet task list --assignee <seat> --json`, which the shipped CLI
# does not have, so both entries fall back to the shipped form on the same snapshot):
#   1. try `fleet task list --assignee <seat> --json` (the contract flag);
#   2. else `fleet tasks --assignee <seat> --json` (the shipped form; `fleet tasks --help`:
#      "--assignee  the tasks whose assignee is this seat ... the CLI follows every page");
#   no JSON array on stdout at all → exit 3, dispatch nothing (never dispatch on a guess).
#
#   PICK: the ONE shared eligibility verdict (scripts/lib/dispatch-eligibility.js, order:
#   state_waiting, state_not_pickable, 不可派 marker, typed wait on non-queued rows only —
#   an emptied wait object is not a wait, queue claim, seat pin, title classes, pick skips),
#   no commit carrying
#   `Fleet-Task: <id>` already on origin/develop (check-fleet-task-merged.js --json, the same
#   checker dispatch-hetero.sh's pre-flight runs; a checker failure skips the candidate —
#   fail closed). Order: priority P0 first (unknown priorities after), then created_at oldest.
#   Nothing startable → exit 0 printing `refill: none`.
#   "Already someone is doing it" (01MAABG6GCXMNHST5SP19J9SYR) is checked BEFORE the
#   merged-check: (1) any local or remote branch (`git for-each-ref refs/heads refs/remotes`)
#   — not the rail's own feat/auto-<id8>[-rN] names, whose rotation logic owns them — whose
#   commits AHEAD of origin/develop carry the ticket's full 26-char `Fleet-Task: <id>`
#   trailer is in flight: the candidate is skipped (pinned: refused non-zero) with the
#   reason `already_in_flight_branch=<ref>` printed. Local heads report as `<branch>`;
#   remotes keep the origin-era `<remote>/<branch>` form.
#   If that check's own git queries fail or time out (undecidable), the candidate is
#   skipped/refused with the reason `in_flight_check_unreadable` — fail closed, the same way
#   a failed merged-check refuses; a "not in flight" answer bought with a dead git could
#   re-dispatch work that is on a foreign branch right now.
#   (2) the ticket's LAST dispatch result, read from the EXISTING per-run record (the run
#   manifests the rails write under the runs dir — no new storage) that is a no_op, holds
#   the re-dispatch: a finished no_op run already spent the rail's one partner-seat
#   re-dispatch (ticket-run's NOOP_RETRIED cap), and the fresh ticket-run a refill would
#   start is a fresh cap — the 4x-in-15-minutes loop the P1 removes. An explicit no_op kind
#   refused/unclassified stays re-dispatchable (the depth0-E engine swap is that path's own);
#   an unresolvable kind fails closed, with the kind named in the printed reason when the
#   records carry it. Pinned: refused with the reason; queue: the candidate is skipped.
#   (2b) auto-refill delivers BRANCHES ONLY (01MATKAC9X5G9PBB9PMWDXQ44C): every automatic
#   ticket-run call carries --branch-only, so the run ends terminal branch_delivered after
#   impl — no review, no tests, no merge, no push, no close. A ticket whose last recorded
#   run (the --out under the runs dir) ended branch_delivered is held from a fresh dispatch
#   (reason `branch_delivered`); its next step is a land-branch continuation, not a re-dispatch.
#   --manual dispatches the full pipeline as before and passes no --branch-only.
#   (3) the same runs-dir records (manifests and dispatch-ticket job files) are scanned for
#   a SAME-ticket run whose status is not terminal and whose pid is still alive (kill -0;
#   EPERM counts alive). A hit skips/refuses with `already_running_run=<run_id>`. A dead
#   pid is not a live run. An unreadable scan fails closed with `in_flight_check_unreadable`,
#   the same way (1) does.
#   (4) a ticket whose `size` is L or XL (case-insensitive) needs a plan first: skip with
#   `reason=size_requires_plan size=<L|XL>`. A row with no size field stays pickable.
#   Pinned (--task, including --target N --task): refused with the same reason= line.
#   (5) a ticket the refill seat opened for itself (`requester` matches the target seat by
#   the same member compare dispatch-skip.js uses) stays with the opener while its
#   `created_at` age is under `self_opened_skip_minutes` in scripts/lib/refill-defaults.json:
#   skip with `reason=self_opened_recent age_min=<n>`. Another seat's ticket is unaffected.
#   Pinned: refused with the same reason= line. Both (4) and (5) live in
#   scripts/lib/refill-pick-skip.js so queue PICK and pinned admission cannot drift.
#   Queue pickability — state, 不可派 marker, typed wait, queue claim, seat pin, title
#   classes, then (4) and (5) — is the ONE shared verdict in
#   scripts/lib/dispatch-eligibility.js, read by the --target round, the classic PICK and
#   refill-sweep.sh's seat_queue_rows, so the order cannot drift between entries.
#
# PINNED ELIGIBILITY (--task, plan v6 機制 5 / v3 修訂 4): the same state rule runs against the
#   pinned ticket's OWN `fleet task show <id> --json` row before any claim. The refillable states
#   are open, queued, task_accepted and running: the hub parks freshly dispatched tickets in
#   `queued`, and task_accepted/running are the seat's OWN ticket — a seat whose courier accepted
#   it must be able to refill it itself (fleet 01MA5AK0K3HWX02JVDS3B8V4NF). A LIVE dispatch on
#   such a ticket is still refused by the existing machinery: the per-ticket digest claim refuses
#   `per-ticket lock held elsewhere` (non-zero) and the admission lease refuses `refill: blocked`
#   (exit 0) — the widened gate never double-dispatches. A pinned ticket in any OTHER state
#   (result_reported, done, failed, cancelled, waiting, …), or carrying a non-empty waiting_on, is
#   refused non-zero with a reason (never dispatched, the relay reports child end error). One
#   waiting ticket never blocks another: the rule is per ticket, and the queue mode filters each
#   row on its own. After the show row is read, the same size_requires_plan and
#   self_opened_recent skips as queue PICK run against that row (refill-pick-skip.js).
#
# CLAIMS (fleet lock; the shipped CLI's lock family — `fleet claim` is NOT a shipped subcommand,
#   `fleet lock acquire <name> [--ttl <secs|30m|2h|1d>] | release <name>` is):
#   - global cap N (N = --slots, else $AUTOPILOT_REFILL_SLOTS, else 8): `fleet lock acquire
#     digest-slot:K --ttl 6000` for K = 1..N in order, else nothing left; all N held →
#     exit 0 printing `refill: slots full`. The cap is configurable because scripts/refill-sweep.sh
#     fills every seat of this courier every 3 min, and a cap of 2 (the pre-sweep value) left
#     the sweep's 3rd refill of any seat saying `slots full` while its own queue still had
#     startable tickets.
#   - per ticket: `fleet lock acquire digest:<id> --ttl 6000`; a failed claim moves to the next
#     candidate ONLY IF that candidate passes the same merged-check the pick passed; all
#     exhausted → exit 0 `refill: none`.
#   - a lock failure that is NOT "already held" (missing lock command, unreadable hub, CLI error)
#     is a non-zero error: exit 1, nothing dispatched — never read a failed acquire as "busy".
#   - the slot TTL and the EXIT trap below bound the leak: one abandoned slot expires on its own
#     instead of permanently cutting the cap of N by one.
#   The parent's EXIT trap releases both holds on every exit path taken after they are acquired
#   (and disarms itself once the detached child is seen ALIVE after a brief post-spawn poll —
#   its later ticket-run status belongs to the child, not the detach, so it is never reaped
#   here; a detach that failed — the child already gone nonzero — still exits 1 with the holds
#   released instead of leaking them until the TTL), so it never releases what the running child
#   holds; the detached child's own trap releases them when the run ends (see DISPATCH).
#
# ADMISSION LEASE (refill-unification step 2 — centralize admission): every refill entry (sweep
#   start, AUTOPILOT_AUTO_REFILL, the courier adapter's pinned dispatch, a manual run) passes
#   through this script, so ONE renewable per-ticket lease store answers "may this ticket start
#   again":
#   - store: <state dir>/refill-leases/<id>.json beside the existing claim data; blocked rows
#     append to <state dir>/refill-admission.jsonl. One record per ticket: task_id, attempt_id,
#     stage (claimed|running|review|recovery|done), lease_until, pid.
#   - a second admission for a ticket whose lease has NOT expired is refused REGARDLESS of the
#     holder pid (the renewal cadence, not the pid, is the liveness contract): one blocked row,
#     exit 0, nothing started. An expired lease whose pid is confirmed gone may be taken over,
#     REUSING the original attempt_id; the record is renewable (a run longer than one lease
#     period renews it) so a long run never loses its admission.
#   - the renewal loop is bound to the worker it renews: the loop exits the moment the parent
#     wrapper is gone, and the wrapper's EXIT trap kills the renewal process GROUP (the loop
#     plus its sleeping child) and the ticket-run child on EVERY exit path (signal included),
#     so a killed run leaves no loop holding lease_until in the future with no worker behind it.
#   - the store is the admission layer only: the fleet digest locks above and dispatch-hetero's
#     per-ticket lock stay exactly as they are — H remains the last lock.
#   - lane_busy is never retried per round: a refused admission ends here (exit 0), and the
#     busy/slot census runs once per round in refill-sweep.sh — rechecked only on lease release
#     or the next reconciliation, not every round. dispatch-hetero now answers lane_busy
#     with rc 75, but refill never sees that rc directly: it runs ticket-run (which waits
#     on lane_busy by JSON status and only ends impl_failed at its own bound). A lane_busy
#     answer that does reach refill — by JSON status/reason/impl_reason, or by rc 75 — is
#     transient: it is NEVER written to refill-sweep-failures.jsonl and never retried.
#   The lease TTL, the renewal cadence and the liveness-probe seam are script-level constants
#   (LEASE_TTL_SECS / LEASE_RENEW_SECS); the probe seam is REFILL_CLAIM_PROC_ROOT (tests only).
#   - No machine-wide LOCAL start cap (01MATKAC9X5G9PBB9PMWDXQ44C removed LOCAL_START_CAP=4 and
#     its section 4b gate): how many local starts may be in flight is bounded by the LOCAL
#     GATEWAY's free slots — the same F the --target round reads through
#     scripts/lib/local-impl-slot.js — not by a hardcoded count. The digest-slot walk below
#     stays 8 wide (SLOTS_DEFAULT / AUTOPILOT_REFILL_SLOTS / --slots): that width is the
#     digest:<task-id> fleet-lock census, a separate bound that stays out of scope.
#
# BRIEF: `fleet task show <id> --json` title + body into a temp file, header line
#   `Fleet-Task: <id>` first. The brief, the detached wrapper and the lock-err capture live in
#   the engine-sandbox-readable scratch root (scratch_root, below): $TMPDIR when it is an
#   ABSOLUTE path the sandbox can read (not /tmp, not under the sandbox-masked /run/user —
#   lib/fast-tmp.sh gap 3), else the repo's own temp-root setting (lib/fast-tmp.sh's
#   autopilot_fast_root: AUTOPILOT_FAST_ROOT, else ~/.config/autopilot/fast-root, else
#   /fast/<user>), else .tmp-refill beside this checkout. A brief in /tmp is a
#   precondition_failed the moment the engine reads it (01MAABG6GCXMNHST5SP19J9SYR).
#
# DISPATCH (detached, setsid+nohup when available):
#   bash scripts/ticket-run.sh --brief <file> --fleet-task <id>
#     --branch feat/auto-<last-8-of-id-lowercased> (a free -rN suffix when that branch
#     already exists, so a re-dispatch never trips the rail's already-exists precondition)
#     --repo-root <repo-root>
#     --out <runs dir>/refill-<id>.json
#   The runs dir is the rail's own (AUTOPILOT_DISPATCH_RUNS_DIR, else runtime-paths.js
#   rail-runs-dir, else TMPDIR). The child env carries AUTOPILOT_REFILL_CHILD=1 so the
#   ticket-run's dispatch-hetero finished-row hook may trigger the NEXT refill: one layer at
#   a time is allowed, the slot cap of N is what bounds the chain.
#   Then one comment on the source ticket (best effort):
#     fleet task comment <id> "[refill] run <run id> 自動補位派出（ticket-run）"
#
# TEST SEAMS (env):
#   DISPATCH_REFILL_TICKET_RUN   the ticket-run script (default <repo>/scripts/ticket-run.sh)
#   AUTOPILOT_FLEET_BIN / FLEET_BIN   the fleet binary (default fleet)
#   AUTOPILOT_DISPATCH_RUNS_DIR  the runs dir for --out (else rail-runs-dir / TMPDIR)
#   AUTOPILOT_REFILL_SLOTS       the global cap N (default 8); --slots N overrides it
#   REFILL_TARGET_SLOTS          the --target round's OPTIONAL default start cap S (only honored
#                                when explicitly set; --slots S overrides it). With neither set,
#                                S is absent and the round is bounded by the water level and the
#                                gateway's free slots alone (LOCAL_START_CAP removed,
#                                01MATKAC9X5G9PBB9PMWDXQ44C). NOT AUTOPILOT_-prefixed on purpose:
#                                check-config-docs.js gates every AUTOPILOT_* token and the
#                                registry (config-keys.json) is outside lane-pipe-cutover u1 scope.
#   REFILL_CLAIM_PROC_ROOT       the liveness probe seam (tests only): a dir whose <pid> file says
#                                alive|dead|unknown; production reads /proc (kill -0).
#
# EXIT: 0 dispatched, or `refill: none` / `refill: slots full`; 1 fleet lock unusable, a temp
# file could not be made, the runs dir could not be made, or the dispatch could not be started
# (every such exit still releases the holds the EXIT trap guards); 2 usage; 3 queue unreadable.
#
# RULES: never reads credentials or transcripts; never fetches; every external command
# carries a timeout. Mirrored to platforms/codex/plugin/scripts/dispatch-refill.sh.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR/GIT_WORK_TREE/... (git hook,
# `!` alias, `rebase --exec`) would redirect every git call below (the merged check's
# for-each-ref, the base resolution) to the caller's repo while the rail judges
# --repo-root. Clear the repo-selecting GIT_* set before any argument or git call.
# Contract and rationale: lib/git-env-sanitize.sh.
. "$SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
TICKET_RUN_SCRIPT="${DISPATCH_REFILL_TICKET_RUN:-$SELF_DIR/ticket-run.sh}"
FLEET="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
if [ "$FLEET" = fleet ] && [ -z "${AUTOPILOT_FLEET_BIN:-}${FLEET_BIN:-}" ] && ! command -v fleet >/dev/null 2>&1; then
  for fleet_candidate in "$HOME/.local/bin/fleet" /usr/local/bin/fleet; do
    if [ -x "$fleet_candidate" ]; then FLEET="$fleet_candidate"; break; fi
  done
fi
CHECK_MERGED_JS="$SELF_DIR/check-fleet-task-merged.js"
RUNTIME_PATHS_JS="$SELF_DIR/lib/runtime-paths.js"
TASK_ID_RE='^[0-9A-HJKMNP-TV-Z]{26}$'
# Both holds carry this TTL: a run is bounded well inside it, and an abandoned one expires on
# its own instead of cutting the slot cap by one forever.
LOCK_TTL_SECS=6000
# The global cap: --slots N wins, else $AUTOPILOT_REFILL_SLOTS, else 8. Validated after argument
# parsing (a bad value must be a usage error, not a cap of 0).
SLOTS_DEFAULT=8
SLOTS="${AUTOPILOT_REFILL_SLOTS:-$SLOTS_DEFAULT}"
# The renewable per-ticket lease (refill-unification step 2, centralize admission). Every refill
# entry (sweep start, AUTOPILOT_AUTO_REFILL, the courier adapter's pinned dispatch, a manual run)
# passes through this script, so ONE lease store answers "may this ticket start again":
#   - the store lives beside the existing claim data (the state dir refill-sweep-failures.jsonl
#     lives in), under refill-leases/;
#   - one record per ticket: task_id, attempt_id, stage (claimed|running|review|recovery|done),
#     lease_until (epoch secs), pid, and — in `--target` mode only — the seat that holds it
#     (seat) plus the reservation mark (reserved: 1 until the ticket starts);
#   - a second admission for a ticket whose lease has NOT expired is refused: one blocked row in
#     <state>/refill-admission.jsonl, exit 0, nothing started;
#   - an expired lease whose pid is gone may be taken over, REUSING the original attempt_id;
#   - the record is renewable (lease_until moves forward) so a run outliving one lease period
#     keeps its hold.
# The store is the admission layer only: the fleet digest locks and dispatch-hetero's per-ticket
# lock stay exactly as they are — H remains the last lock (refill-unification rule 4).
LEASE_DIR="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-leases"
LEASE_ADMISSION_JSONL="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-admission.jsonl"
# One lease period: a healthy run renews before it elapses; an abandoned one expires on its own.
LEASE_TTL_SECS=6000
# Renewal cadence: comfortably inside one period, so a long run never lapses between renewals.
LEASE_RENEW_SECS=2000
# Queue PICK defaults (self-opened skip window). The minute count lives in the data file,
# never as a literal in this script.
REFILL_DEFAULTS_JSON="$SELF_DIR/lib/refill-defaults.json"
REFILL_ELIGIBILITY_JS="${DISPATCH_REFILL_ELIGIBILITY_JS:-$SELF_DIR/lib/dispatch-eligibility.js}"
# ---- target water-level mode (--target N, lane-pipe-cutover u1) ------------------------------------------
# The queue-owner quota state machine is absorbed here: every auto-refill entry (refill-sweep,
# the finished-row AUTOPILOT_AUTO_REFILL hook, a manual run) goes through ONE `--target N` round.
# Strict single shot: no resident mode, no watch, no sleep loop, and no `--once` flag exists.
#   cap        = min(max(0, N - active - reserved), S, F); S is --slots when given, else
#                $REFILL_TARGET_SLOTS (optional); with neither set S is absent and the round is
#                bounded by the water-level headroom and F alone (01MATKAC9X5G9PBB9PMWDXQ44C).
#                REFILL_TARGET_SLOTS is deliberately NOT AUTOPILOT_-prefixed: check-config-docs.js
#                gates every AUTOPILOT_* token against config-keys.json, which is out of u1 scope.
#   active     = live admission-lease records for THIS seat (the lease store IS the active count:
#                every entry passes through this script's admission lease, so a live record is a
#                run in flight). Foreign evidence — another dispatch's locks, manually dispatched
#                runs, tasks whose status is running — never counts into it (01MATKAC9X5G9PBB9PMWDXQ44C).
#   free (F)   = the local gateway's free-slot count, read once per starting round through
#                scripts/lib/local-impl-slot.js (acquireLocalSlot — the key-carrying read).
#                Unreadable no longer refuses the round: the forecast is absent and the gateway
#                lease at dispatch time decides (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A));
#                0 is a full gateway (slots_full).
#   reserved   = UNEXPIRED reservation records written by a previous round that have not started
#                yet (record field "reserved": 1, lease_until > now). The admitting round exits
#                before the spawned child consumes the reservation, so it is held by TTL, not by the
#                round's (dead) pid; only an expired reservation (child never consumed it) is
#                abandoned and never counted.
#   admission  = ONE per-seat flock (<state>/refill-target-<seat>.lock) around the recompute + claim: two
#                entries racing for the seat's last slot serialize, so active + reserved never
#                crosses N.
#   census     = one JSON line {at,seat,target,active,reserved,eligible,cap,started,reason} per
#                round in <state>/refill-census.jsonl; started=0 is legal when nothing is eligible.
#   starts     = up to `cap` detached single-ticket rounds, each a self re-invocation
#                `--task <id> --foreground --seat <seat>` (the pinned lane: the same eligibility,
#                claims and lease machinery), each carrying a fresh reservation record until it
#                starts.
#   pinned admission = `--target N --task <id>` is the SAME path for one chosen ticket: the
#                recompute + cap + reservation + flock run, and the verdict goes to stdout:
#                `TARGET_ADMITTED=1` + `TARGET_RESERVE_TOKEN=<token>` (the reservation record is
#                in the store, the caller spawns the run with the token exported — the child's
#                lease_try consumes the reservation) or `TARGET_NOT_STARTED reason=<…>`.
#                refill-sweep.sh's starts ride this seam, so every entry takes ONE flock, ONE
#                census path and the reservation handoff.
STATE_DIR_T="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
REFILL_OPTIN_JS="${DISPATCH_REFILL_OPTIN_JS:-$SELF_DIR/lib/refill-optin.js}"

# refill_optin_preamble <file> <status> — one line per verdict, printed by the
# node passes below (the list is read ONCE per round, before any per-row work).
refill_optin_status_line() { # <status> <file>
  case "$1" in
    missing) echo "refill: refill-ok list missing (no opt-in evidence); unmarked tickets skipped" >&2 ;;
    unreadable) echo "refill: refill-ok list unreadable; unmarked tickets skipped" >&2 ;;
    bad_format) echo "refill: refill-ok list has malformed lines; unmarked tickets skipped" >&2 ;;
  esac
}

# fleet_show_row <id> — prints the parsed `fleet task show` row (object or
# {task: object}) as one JSON object, or nothing when the read fails.
fleet_show_row() {
  timeout 20 "$FLEET" task show "$1" --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const start = s.indexOf("{"); const end = s.lastIndexOf("}");
      if (start === -1 || end <= start) process.exit(0);
      try { process.stdout.write(JSON.stringify(JSON.parse(s.slice(start, end + 1)))); } catch {}
    });'
}

# fleet_approvals_row <id> — prints {"status":"ok","approvals":[...]} or
# {"status":"unreadable"}. The read itself is the ONE shared reader in
# lib/dispatch-eligibility.js (readFleetApprovals), so this entry, the --target round
# and the classic PICK cannot drift on the exit-code rule: exit 0 (matched) and exit 3
# (none matched, same JSON shape) are both readable; 4 scope mismatch, 5 hub_too_old,
# a timeout and a signal death stay unreadable. A node or module failure also prints
# unreadable (fail closed) — the row is never silently empty.
fleet_approvals_row() {
  local out rc
  out="$(node -e '
    let read;
    try { read = require(process.argv[1]).readFleetApprovals; } catch {}
    if (typeof read !== "function") { process.stdout.write(JSON.stringify({ status: "unreadable" })); process.exit(0); }
    let res;
    try { res = read(process.argv[2], process.argv[3]); } catch { res = null; }
    if (!res || res.status !== "ok" || !Array.isArray(res.approvals)) process.stdout.write(JSON.stringify({ status: "unreadable" }));
    else process.stdout.write(JSON.stringify({ status: "ok", approvals: res.approvals }));
  ' "$REFILL_ELIGIBILITY_JS" "$FLEET" "$1" 2>/dev/null)"; rc=$?
  if [ "$rc" -ne 0 ] || [ -z "$out" ]; then echo '{"status":"unreadable"}'; return 0; fi
  printf '%s' "$out"
}

# ---- early-exit pre-scan (Fleet-Task 01MAF6JC0RNHA6TMDY6MF16KK9, section 4) ----
# One queue read + one list read, parsed and judged in ONE node child: the
# mark is only the queue row's refill_ok field or the local transitional list;
# a missing/empty field not on the list is unmarked (no per-ticket task show
# to look for a mark). When NO row is opted in (and --task is not pinned, or
# the pin itself is not opted in), the round ends here — no flock work, no
# worktree / git / merged / approvals work, no census beyond the line below.
# A queue read failure is an ERROR (exit 3), never "nothing opted in".
refill_optin_prescan_judge() { # <pinned:0|1> <pinned-id> ; queue/show JSON on stdin
  node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const isPinned = process.argv[2] === "1";
      let rows;
      try {
        const j = JSON.parse(s);
        if (isPinned) {
          const row = j && j.task && typeof j.task === "object" ? j.task : j;
          const r = row && typeof row === "object" ? row : {};
          if (r.task_id === undefined && r.id === undefined && process.argv[3]) r.task_id = process.argv[3];
          rows = [r];
        } else {
          if (!Array.isArray(j)) process.exit(65);
          rows = j;
        }
      } catch { process.exit(isPinned ? 0 : 65); }
      let isRefillOptedIn, readRefillOkList, refillOkFilePath;
      try {
        ({ isRefillOptedIn, readRefillOkList, refillOkFilePath } = require(process.argv[1]));
      } catch { process.exit(isPinned ? 0 : 1); }
      const listRes = readRefillOkList(refillOkFilePath());
      const list = listRes.map;
      let marked = 0, skipped = 0, unmarked = 0;
      for (const r of rows) {
        if (!r || typeof r !== "object") continue;
        const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
        if (!isPinned && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) continue;
        if (isRefillOptedIn(r, list) || require(process.argv[1]).refillMark(r, list) === "unmarked") marked++; else skipped++;
        try { if (require(process.argv[1]).refillMark(r, list) === "unmarked") unmarked++; } catch {}
      }
      // Default-on (01MATKAC9X5G9PBB9PMWDXQ44C): unmarked rows are marked
      // above; reaching here means every row is an explicit out / weird mark.
      if (marked === 0) {
        process.stdout.write(skipped + "\t" + (listRes.status || "ok"));
        process.exit(10);
      }
      process.exit(0);
    });' "$REFILL_OPTIN_JS" "$1" "${2:-}"
}

refill_optin_prescan() {
  local queue_json="" q_rc=0 jrc=0 jout=""
  queue_json="$(timeout 20 "$FLEET" task list --assignee "$SEAT" --json 2>/dev/null)" || q_rc=$?
  if [ "$q_rc" -eq 0 ]; then
    jrc=0; jout=""
    jout="$(printf '%s' "$queue_json" | refill_optin_prescan_judge 0 "")" || jrc=$?
    case "$jrc" in
      0) return 0 ;;
      10) printf '%s' "$jout"; return 10 ;;
    esac
  fi
  queue_json="$(timeout 20 "$FLEET" tasks --assignee "$SEAT" --json 2>/dev/null)" && q_rc=0 || q_rc=$?
  if [ "$q_rc" -ne 0 ]; then
    echo "dispatch-refill: fleet queue unreadable (no JSON array); nothing dispatched" >&2
    return 3
  fi
  jrc=0; jout=""
  jout="$(printf '%s' "$queue_json" | refill_optin_prescan_judge 0 "")" || jrc=$?
  case "$jrc" in
    0) return 0 ;;
    10) printf '%s' "$jout"; return 10 ;;
  esac
  echo "dispatch-refill: fleet queue unreadable (no JSON array); nothing dispatched" >&2
  return 3
}

refill_optin_prescan_exit() { # <skipped-status-tsv> — the early-exit message + clean exit
  local skipped="${1%%$'\t'*}" st="${1#*$'\t'}"
  [ "$st" = "ok" ] || refill_optin_status_line "$st" ""
  echo "refill: no opted-in tickets (no_refill_optin skipped=${skipped:-0}); no scan performed" >&2
  exit 0
}
CENSUS_JSONL="$STATE_DIR_T/refill-census.jsonl"
# The water-level flock is PER-SEAT (<state>/refill-target-<sanitized-seat>.lock): the path is
# derived from the seat key in the target block below (the seat is only known after arg parsing).
# One file per seat so a busy seat's round — which holds the lock across fleet reads and
# per-candidate merged-checks — can never make another seat's hook/sweep wait out the 60s.
TARGET_LOCK=""
# Liveness probe seam (same shape as refill-claim.sh's REFILL_CLAIM_PROC_ROOT): tests point it at
# a dir whose <pid> file says alive|dead|unknown; production reads /proc.
REFILL_LEASE_PROC_ROOT="${REFILL_CLAIM_PROC_ROOT:-}"
# ---- refill-unification step 3: 釘住輸入 (pin the inputs) ------------------------------------------------
# The pre-claim classifier (AUTOPILOT_REFILL_CLASSIFY, e.g. "python3 -B /path/classify.py") answers
# one decision per ticket BEFORE any claim, joined by task id:
#   disabled  FLEET_REFILL_SEAT unset or unequal to the seat → the current path is untouched
#             (no pin, no engine_req, the ticket body's 「引擎需求：…」 line is NOT parsed, the
#             local-only engine resolution below runs unchanged);
#   triage    no classification: hold — neither dispatch nor claim;
#   route     non-implementation class: no dispatch, only the route + spec.consumer_owner are logged;
#   candidate a launch candidate: the spec PINS the inputs the dispatch rides —
#             brief = spec.brief, base = spec.base, approved_sha (when present) is passed on,
#             engine = spec.engine_req when present, else the ticket body's 「引擎需求：…」 line.
#             ONLY a candidate decision unlocks the step-3 engine decision (3c below); every
#             other action (and the unset path) keeps the local-only gate.
#   invalid   non-zero exit, timeout, or invalid JSON: hold and report the error; the ticket text
#             is NEVER substituted for a classification.
# AUTOPILOT_REFILL_CLASSIFY unset → the current path runs exactly as before (no classifier call,
# local-only engine resolution).
# The decision is read AFTER the pick and BEFORE any claim: triage/hold/route/invalid touch nothing
# (no lock, no lease); candidate passes eligibility first, then claims.
CLASSIFY_CMD="${AUTOPILOT_REFILL_CLASSIFY:-}"
# Test seams (production leaves both empty): the classification command, and the runner of it.
# Both default to the env above when empty; tests pin a literal script path so the decision is
# the fixture's, never the environment's.
REFILL_CLASSIFY_CMD_OVERRIDE="${AUTOPILOT_REFILL_CLASSIFY_TEST:-}"
CLASSIFY_TIMEOUT_SECS=10

# ---- the renewable per-ticket lease ---------------------------------------------------------------
# lease_pid_state <pid> — alive | dead | unknown (same rules as refill-claim.sh's executor_state).
lease_pid_state() { # <pid>
  local pid="$1"
  if [ -n "$REFILL_LEASE_PROC_ROOT" ]; then
    local f="$REFILL_LEASE_PROC_ROOT/$pid" s
    [ -f "$f" ] || { printf 'unknown'; return 0; }
    s="$(head -n 1 "$f" 2>/dev/null || true)"
    case "$s" in alive|dead|unknown) printf '%s' "$s" ;; *) printf 'unknown' ;; esac
    return 0
  fi
  case "$pid" in ''|*[!0-9]*) printf 'unknown'; return 0 ;; esac
  if kill -0 "$pid" 2>/dev/null; then printf 'alive'; return 0; fi
  # EPERM and ESRCH both make kill -0 fail; a remaining /proc entry is not a confirmed exit.
  if [ -d "/proc/$pid" ]; then printf 'unknown'; else printf 'dead'; fi
}

# lease_try <ticket> — the admission gate. Prints the attempt_id it admits under on stdout.
#   rc 0  admitted: a fresh record (stage=claimed, NEW attempt_id) or a takeover of an expired
#         record whose pid is gone (the ORIGINAL attempt_id is reused).
#   rc 1  refused: the record's lease has NOT expired (regardless of pid — the renewal cadence,
#         not the pid, is the liveness contract), or it is expired with an alive/unconfirmable
#         holder (fail closed). Either way one blocked row is appended to
#         $LEASE_ADMISSION_JSONL and the caller must exit 0 without starting anything.
#   rc 4  the store is unreadable (fail closed: never start on an unreadable lease store).
lease_try() { # <ticket>
  local ticket="$1" now attempt
  now="$(date +%s)"
  node - "$LEASE_DIR" "$ticket" "$now" "$LEASE_TTL_SECS" "$$" "$REFILL_LEASE_PROC_ROOT" "$LEASE_ADMISSION_JSONL" "${TARGET_SEAT_KEY:-}" "${DISPATCH_REFILL_RESERVE_TOKEN:-}" <<'NODE'
const fs = require("fs");
const path = require("path");
const [dir, ticket, nowStr, ttlStr, pidStr, procRoot, admissionFile, seat, token] = process.argv.slice(2);
const now = Number(nowStr), ttl = Number(ttlStr), pid = Number(pidStr);
const file = path.join(dir, ticket + ".json");
function pidState(p) {
  if (procRoot) {
    const f = path.join(procRoot, String(p));
    try {
      const s = fs.readFileSync(f, "utf8").split("\n")[0].trim();
      if (s === "alive" || s === "dead" || s === "unknown") return s;
    } catch { return "unknown"; }
    return "unknown";
  }
  if (!/^[0-9]+$/.test(String(p || ""))) return "unknown";
  try { process.kill(Number(p), 0); return "alive"; } catch (e) { return e && e.code === "EPERM" ? "unknown" : "dead"; }
}
function block(reason) {
  try {
    fs.mkdirSync(path.dirname(admissionFile), { recursive: true });
    fs.appendFileSync(admissionFile, JSON.stringify({ at: now, event: "blocked", task_id: ticket, reason }) + "\n");
  } catch {}
  process.stdout.write("blocked\n");
  process.exit(1);
}
let rec = null;
try {
  if (fs.existsSync(file)) rec = JSON.parse(fs.readFileSync(file, "utf8"));
} catch { process.exit(4); }
if (rec && rec.stage !== "done") {
  if (rec.reserved === 1) {
    // The water-level round's reservation (lane-pipe-cutover u1): consumed ONLY by the spawned
    // start that carries its token (DISPATCH_REFILL_RESERVE_TOKEN — the round exports it to the
    // detached child, never to anything else), and ONLY while the record is unexpired. The
    // consuming admission rewrites the record as claimed (this function's tail) and renews it;
    // the reservation mark leaves with the rewrite. A foreign or expired reservation blocks like
    // any live lease (fail closed): the token is the proof the start is the round's own.
    if (token && String(rec.reserve_token || "") === token && rec.lease_until > now) {
      delete rec.reserved;
      delete rec.reserve_token;
    } else {
      block(pidState(rec.pid) === "alive" ? "reservation_held" : "reservation_unconfirmed");
    }
  } else {
    const alive = pidState(rec.pid);
    if (rec.lease_until > now) {
      // An UNEXPIRED lease blocks the second admission regardless of pid: the holder is renewing
      // (or died between renewals — the renewal cadence, not the pid, is the liveness contract).
      // Only an EXPIRED lease can be taken over, and only with the holder confirmed gone.
      block(alive === "alive" ? "lease_held" : "lease_unconfirmed");
    }
    if (rec.lease_until <= now && alive === "dead") {
      // Expired and the holder is confirmed gone: take over, REUSING the original attempt_id.
      rec.attempt_id = rec.attempt_id || require("crypto").randomBytes(8).toString("hex");
    }
    // Expired but the holder is alive/unconfirmable: refuse (fail closed) — the renewal loop may
    // still come back, and taking over from a possibly-alive holder is how a ticket double-runs.
    if (rec.lease_until <= now && alive !== "dead") {
      block("lease_unconfirmed");
    }
  }
}
if (!rec) rec = { task_id: ticket, attempt_id: require("crypto").randomBytes(8).toString("hex") };
rec.stage = "claimed";
rec.lease_until = now + ttl;
rec.pid = pid;
// The seat key (target mode): the record names the seat that holds it, so the water-level
// census can count active/reserved per seat. An empty key (the classic paths) leaves the
// field off — a record with no seat is never counted as anyone's active.
if (seat) rec.seat = seat;
try {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(rec) + "\n");
} catch { process.exit(4); }
process.stdout.write(rec.attempt_id + "\n");
NODE
}

# lease_set_stage <ticket> <stage> — move the record forward (best effort: a run must never die
# over its bookkeeping). The lease is renewed on every move, so a stage change is also a renewal.
lease_set_stage() { # <ticket> <stage>
  local ticket="$1" stage="$2" now
  now="$(date +%s)"
  node - "$LEASE_DIR" "$ticket" "$stage" "$now" "$LEASE_TTL_SECS" <<'NODE' 2>/dev/null || true
const fs = require("fs");
const path = require("path");
const [dir, ticket, stage, nowStr, ttlStr] = process.argv.slice(2);
const file = path.join(dir, ticket + ".json");
try {
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  rec.stage = stage;
  rec.lease_until = Number(nowStr) + Number(ttlStr);
  fs.writeFileSync(file, JSON.stringify(rec) + "\n");
} catch {}
NODE
}

# lease_release <ticket> <stage> — end the hold: stage=done releases the record (a later
# admission of the same ticket starts a fresh attempt); any other stage leaves the record in
# place with an EXPIRED lease so the next admission can take it over with the same attempt_id
# (recovery/review handoff), and a dead pid then makes that takeover automatic.
lease_release() { # <ticket> <stage>
  local ticket="$1" stage="${2:-done}" now
  now="$(date +%s)"
  node - "$LEASE_DIR" "$ticket" "$stage" "$now" <<'NODE' 2>/dev/null || true
const fs = require("fs");
const path = require("path");
const [dir, ticket, stage, nowStr] = process.argv.slice(2);
const file = path.join(dir, ticket + ".json");
try {
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  rec.stage = stage;
  if (stage === "done") fs.rmSync(file, { force: true });
  else { rec.lease_until = 0; fs.writeFileSync(file, JSON.stringify(rec) + "\n"); }
} catch {}
NODE
}

# ---- the target round's census / lease-store helpers (lane-pipe-cutover u1) -------------------------------
# The store has one record per ticket and no seat index; the record carries `seat` from the
# admission that took it (every entry stamps it — see TARGET_SEAT_KEY below). Liveness follows
# the store's OWN contract (lease_pid_state): with the REFILL_CLAIM_PROC_ROOT seam set, the
# <pid> file decides (tests); without it, kill -0 / EPERM→unknown / /proc. A PLAIN record counts
# only while its holder is confirmed ALIVE — a dead or unconfirmable holder's record is abandoned
# capacity, never a hold. A RESERVATION (reserved: 1) follows a different contract: the admitting
# --target round exits (its pid dies) BEFORE the spawned child consumes it, so the round's pid is
# not the reservation's liveness — its TTL is. An UNEXPIRED reservation is a hold (a start is in
# the air) even though the round that wrote it is already gone; only an EXPIRED one (the child
# never consumed it) is abandoned capacity the next round may reserve over. Unreadable records are
# skipped here; the per-ticket admission gate (lease_try) is where an unreadable record fails closed.

# target_counts [seat] — "<active>TAB<reserved>TAB<reserved-id,id,...>" for the seat ("" = all).
#   active   = records with stage != done, no reservation mark, holder pid ALIVE.
#   reserved = records with reserved: 1 that are UNEXPIRED (lease_until > now), regardless of the
#              admitting round's (already dead) pid — the round exits before the child consumes it.
target_counts() { # [seat] -> "<active>\t<reserved>\t<ids>"
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, seat, procRoot] = process.argv.slice(1);
    function pidState(p) {
      if (procRoot) {
        try {
          const s = fs.readFileSync(path.join(procRoot, String(p)), "utf8").split("\n")[0].trim();
          if (s === "alive" || s === "dead" || s === "unknown") return s;
        } catch { return "unknown"; }
        return "unknown";
      }
      if (!/^[0-9]+$/.test(String(p || ""))) return "unknown";
      try { process.kill(Number(p), 0); return "alive"; } catch (e) { return e && e.code === "EPERM" ? "unknown" : "dead"; }
    }
    const now = Math.floor(Date.now() / 1000);
    let active = 0; const ids = [];
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".json")) continue;
        let rec;
        try { rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
        if (!rec || rec.stage === "done") continue;
        if (seat && String(rec.seat || "") !== seat) continue;
        if (rec.reserved === 1) {
          // Unexpired reservation: a hold even though the admitting round that wrote it is gone;
          // an expired one (child never consumed it) is abandoned capacity, not counted.
          if (rec.lease_until > now) ids.push(name.slice(0, -5));
          continue;
        }
        if (pidState(rec.pid) !== "alive") continue;
        active += 1;
      }
    } catch {}
    process.stdout.write(active + "\t" + ids.length + "\t" + ids.join(","));
  ' "$LEASE_DIR" "${1:-}" "$REFILL_LEASE_PROC_ROOT" 2>/dev/null || printf '0\t0\t'
}

# target_gateway_free — the LOCAL gateway's free-slot count, read through the ONE slots
# reader (scripts/lib/local-impl-slot.js acquireLocalSlot — the same read the local dispatch
# path owns; no second reader, no second interpretation). The seam is the module's own:
# AUTOPILOT_LOCAL_SLOTS_CMD (env, else config) first, then the slots URL (env, else config,
# else derived from the resolved endpoint) — the HTTP read carries the endpoint's key, so an
# auth-gated gateway answers it. Prints the free count and rc 0 when the gateway answered a
# readable free count; rc 1 (and nothing) otherwise — the caller then proceeds on its other
# cap and lets the gateway lease decide at dispatch time (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF
# (A): an unreadable read no longer blocks the whole round; it is a FORECAST, not the gate).
target_gateway_free() {
  node -e '
    const mod = require(process.argv[1]);
    const env = process.env;
    mod.acquireLocalSlot({ env }).then((slot) => {
      const free = slot && Number.isInteger(slot.free) && slot.free >= 0 ? slot.free : null;
      if (free === null) process.exit(1);
      process.stdout.write(String(free) + "\n");
    }).catch(() => process.exit(1));
  ' "$SELF_DIR/lib/local-impl-slot.js" 2>/dev/null
}

# target_reserve <ticket> <token> — persist the reservation for one start: a record held by THIS
# round's pid, marked reserved: 1, carrying the round's token so the spawned child is the ONLY
# process that can consume it (lease_try's reserved branch). Fail closed BEFORE writing: an
# UNEXPIRED record (an unexpired reservation — its contract is the TTL, not the admitting round's
# dead pid — or a live lease) is never reserved over; only a missing, done, or EXPIRED record can
# be taken (the expired record is the abandoned capacity a dead start leaves behind). rc 0 written,
# 1 not (fail closed: no reservation, no start).
target_reserve() { # <ticket> <token>
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, ticket, seat, pidStr, token, ttlStr] = process.argv.slice(1);
    const now = Math.floor(Date.now() / 1000);
    const file = path.join(dir, ticket + ".json");
    try {
      let rec = null;
      if (fs.existsSync(file)) rec = JSON.parse(fs.readFileSync(file, "utf8"));
      // An unexpired record (reservation or live lease) is a hold: refuse to overwrite it.
      if (rec && rec.stage !== "done" && rec.lease_until > now) process.exit(1);
    } catch { process.exit(1); }  // unreadable/corrupt: never stomp a possibly-held ticket
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file,
        JSON.stringify({ task_id: ticket, attempt_id: require("crypto").randomBytes(8).toString("hex"),
          stage: "reserved", reserved: 1, seat, pid: Number(pidStr), reserve_token: token,
          lease_until: now + Number(ttlStr) }) + "\n");
    } catch { process.exit(1); }
  ' "$LEASE_DIR" "$1" "$TARGET_SEAT_KEY" "$$" "$2" "$LEASE_TTL_SECS" 2>/dev/null
}

# ---- u3 restart reconcile (lane-pipe-cutover §4) -------------------------------------------------------
# After a restart the --target round, still inside the per-seat flock, reconciles committed
# tips, unsettled completion rows and persisted child identity BEFORE any lease is archived
# or re-acquired. TEST-ONLY seam REFILL_ARCHIVE_BEFORE_RECONCILE=1 reverses that order so
# recover-reconcile-before-archive can prove the shipped sequence is load-bearing.
CLAIM_STORE_T="${REFILL_CLAIM_STORE:-$STATE_DIR_T/refill-claims}"
CLAIM_SH_T="${REFILL_CLAIM_SH:-$SELF_DIR/refill-claim.sh}"
SWEEP_SH_T="${REFILL_SWEEP_SH:-$SELF_DIR/refill-sweep.sh}"
SKIP_JS_T="$SELF_DIR/lib/dispatch-skip.js"
RECOVER_ORDER_JSONL="$STATE_DIR_T/refill-recover-order.jsonl"

recover_order_log() { # <step>
  mkdir -p "$STATE_DIR_T" 2>/dev/null || true
  printf '{"at":"%s","step":"%s","seat":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "${SEAT:-}" >> "$RECOVER_ORDER_JSONL" 2>/dev/null || true
}

ticket_evidence_json() { # <ticket> [reconciled=0|1]
  local rec="${2:-1}"
  node -e '
    const skip = require(process.argv[1]);
    const ev = skip.collectTicketEvidence(process.argv[2], {
      stateDir: process.argv[3],
      claimStore: process.argv[4],
      repoRoot: process.argv[5],
      runsDir: process.env.AUTOPILOT_DISPATCH_RUNS_DIR || "",
      procRoot: process.env.REFILL_CLAIM_PROC_ROOT || "",
      reconciled: process.argv[6] === "1",
    });
    process.stdout.write(JSON.stringify({
      ev,
      occupy: skip.occupiesSlot(ev),
      reacquire: skip.mayReacquireImplement(ev),
    }));
  ' "$SKIP_JS_T" "$1" "$STATE_DIR_T" "$CLAIM_STORE_T" "$REPO_ROOT" "$rec" 2>/dev/null || printf '{"occupy":false,"reacquire":false}'
}

ticket_occupies_slot() { # <ticket>
  local js
  js="$(ticket_evidence_json "$1" 1)"
  printf '%s' "$js" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.exit(JSON.parse(s).occupy?0:1)}catch{process.exit(1)}})'
}

target_completion_recovery() {
  recover_order_log "reconcile"
  if [ -x "$SWEEP_SH_T" ] || [ -r "$SWEEP_SH_T" ]; then
    timeout 60 bash "$SWEEP_SH_T" --completion-recovery --repo-root "$REPO_ROOT" >/dev/null 2>&1 || true
  fi
}

target_lease_dispose() {
  recover_order_log "archive"
  if [ -r "$CLAIM_SH_T" ]; then
    REFILL_RECONCILE_REPO="$REPO_ROOT" timeout 30 bash "$CLAIM_SH_T" reconcile >/dev/null 2>&1 || true
  fi
}

target_reattach_completions() {
  # One continuation per unsettled (task, sha): ticket-run --from-branch, never implement.
  local stamp_root="$STATE_DIR_T/refill-reattach"
  mkdir -p "$stamp_root" 2>/dev/null || true
  node -e '
    const fs = require("fs"), path = require("path");
    const { spawnSync } = require("child_process");
    const store = process.argv[1];
    const cq = process.argv[2];
    const root = path.join(store, "completion");
    let tasks = [];
    try { tasks = fs.readdirSync(root); } catch { process.exit(0); }
    for (const task of tasks) {
      if (task === "attempts" || task === "repairs") continue;
      let rows = [];
      if (cq) {
        const listed = spawnSync(process.execPath, [cq, "list", "--store", store, "--task", task], {
          encoding: "utf8", timeout: 20000,
        });
        if (listed.status === 0) {
          try { rows = JSON.parse(listed.stdout || "").rows || []; } catch { rows = []; }
        }
      }
      if (!rows.length) {
        const dir = path.join(root, task);
        let names = [];
        try { names = fs.readdirSync(dir); } catch { continue; }
        for (const name of names) {
          if (!name.endsWith(".json")) continue;
          let row;
          try { row = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); } catch { continue; }
          const jpath = path.join(dir, name.replace(/\.json$/, ".journal.jsonl"));
          try {
            for (const line of fs.readFileSync(jpath, "utf8").split("\n")) {
              if (!line.trim()) continue;
              try {
                const j = JSON.parse(line);
                if (j && j.u === true && j.state && typeof j.state === "object") row = Object.assign({}, row, j.state);
              } catch {}
            }
          } catch {}
          if (row) rows.push(row);
        }
      }
      for (const row of rows) {
        if (!row || row.superseded_by) continue;
        const stage = String(row.stage || "");
        if (stage === "merged" || stage === "handed_in" || stage === "readback") continue;
        const sha = row.commit_sha || "";
        const branch = row.branch || "";
        if (!sha) continue;
        process.stdout.write([task, sha, branch].join("\t") + "\n");
      }
    }
  ' "$CLAIM_STORE_T" "$SELF_DIR/lib/completion-queue.js" 2>/dev/null | while IFS=$'\t' read -r rtask rsha rbranch; do
    [ -n "$rtask" ] && [ -n "$rsha" ] || continue
    local stamp="$stamp_root/$rtask/$rsha"
    [ -f "$stamp" ] && continue
    mkdir -p "$stamp_root/$rtask" 2>/dev/null || true
    local brief out re_mode_dir
    brief="$(mktemp "$STATE_DIR_T/refill-reattach-brief-XXXXXX")" || continue
    printf 'restart reattach %s %s\n' "$rtask" "$rsha" > "$brief"
    out="$STATE_DIR_T/refill-reattach-$rtask-$rsha.json"
    # Same child-scoped empty marker dir as the dispatch paths (see
    # fresh_session_mode_dir); removed right after the run, whatever its rc.
    re_mode_dir="$(fresh_session_mode_dir)" || { rm -f "$brief"; continue; }
    local tr_rc=0
    AUTOPILOT_SESSION_MODE_DIR="$re_mode_dir" timeout 900 bash "$TICKET_RUN_SCRIPT" --brief "$brief" --fleet-task "$rtask" \
      --branch "${rbranch:-feat/auto}" --repo-root "$REPO_ROOT" --from-branch "${rbranch:-feat/auto}" \
      --out "$out" >/dev/null 2>&1 || tr_rc=$?
    rm -rf "$re_mode_dir"
    if [ "$tr_rc" -eq 0 ]; then
      : > "$stamp"
    fi
    rm -f "$brief"
  done
}

target_restart_reconcile() {
  if [ "${REFILL_ARCHIVE_BEFORE_RECONCILE:-}" = "1" ]; then
    target_lease_dispose
    target_completion_recovery
  else
    target_completion_recovery
    target_lease_dispose
  fi
  target_reattach_completions
}

# target_record_held <ticket> — rc 0 when a live lease or reservation record holds this ticket
# (any seat: a run in flight elsewhere is never re-picked), rc 1 when the store has no record
# that blocks. A plain record → held while the lease is unexpired, or the holder is not confirmed
# dead (lease_try's fail-closed vocabulary). A RESERVATION → held while UNEXPIRED, regardless of
# the admitting round's dead pid (the round exits before the child consumes it); only an expired
# reservation is abandoned and re-pickable.
target_record_held() { # <ticket>
  node -e '
    const fs = require("fs"), path = require("path");
    const [dir, ticket, procRoot] = process.argv.slice(1);
    function pidState(p) {
      if (procRoot) {
        try {
          const s = fs.readFileSync(path.join(procRoot, String(p)), "utf8").split("\n")[0].trim();
          if (s === "alive" || s === "dead" || s === "unknown") return s;
        } catch { return "unknown"; }
        return "unknown";
      }
      if (!/^[0-9]+$/.test(String(p || ""))) return "unknown";
      try { process.kill(Number(p), 0); return "alive"; } catch (e) { return e && e.code === "EPERM" ? "unknown" : "dead"; }
    }
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, ticket + ".json"), "utf8")); } catch { process.exit(1); }
    if (!rec || rec.stage === "done") process.exit(1);
    const now = Math.floor(Date.now() / 1000);
    if (rec.reserved === 1) { process.exit(rec.lease_until > now ? 0 : 1); }
    if (rec.lease_until > now) process.exit(0);
    process.exit(pidState(rec.pid) === "dead" ? 1 : 0);
  ' "$LEASE_DIR" "$1" "$REFILL_LEASE_PROC_ROOT" 2>/dev/null
}

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/dispatch-refill.sh --seat <ns/courier/member> [--task <26-id>] [--foreground] [--repo-root DIR] [--slots N] [--dry-run] [--manual]
       bash scripts/dispatch-refill.sh --seat <ns/courier/member> --target N [--slots S] [--dry-run]
EOF
  exit 2
}

EXCLUDE="" ; TASK_PIN="" ; FOREGROUND=0 ; MANUAL=0
SEAT="" ; REPO_ROOT="$(cd "$SELF_DIR/.." && pwd)" ; DRY_RUN=0
# --target N: the water-level round (lane-pipe-cutover u1). Empty = the classic queue/pin path.
TARGET=""
# Pinned admission (--target N --task <id>): one chosen ticket through the same flock/cap/
# reservation path. Set by the argument validation below, never passed in.
TARGET_PINNED=0
SLOTS_EXPLICIT=0
# The seat key stamped onto every admission record (lease_try). Set ONLY in the target round and
# in a spawned start (DISPATCH_REFILL_CHILD=1 with --task): the classic queue walk and the
# courier-lease pin leave it empty, so their records never count toward anyone's water level.
TARGET_SEAT_KEY=""
# The classifier's pins (step 3, 釘住輸入): empty unless a `candidate` decision set them. The
# dispatch below rides these ONLY when set — the current path (no classifier / disabled) keeps
# the ticket body, the rail's default base and the default engine.
REFILL_PIN_BRIEF="" ; REFILL_PIN_BASE="" ; REFILL_PIN_SHA="" ; REFILL_ENGINE_REQ=""
while [ $# -gt 0 ]; do
  case "$1" in
    --exclude)    [ $# -ge 2 ] || usage; EXCLUDE="$2"; shift 2 ;;
    --seat)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SEAT="$2"; shift 2 ;;
    --task)       [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; TASK_PIN="$2"; shift 2 ;;
    --foreground) FOREGROUND=1; shift ;;
    --repo-root)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --slots)      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; SLOTS="$2"; SLOTS_EXPLICIT=1; shift 2 ;;
    --target)     [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; TARGET="$2"; shift 2 ;;
    --dry-run)    DRY_RUN=1; shift ;;
    --manual)     MANUAL=1; shift ;;
    -h|--help)    usage ;;
    *) echo "dispatch-refill: unknown argument: $1" >&2; usage ;;
  esac
done
[ -n "$SEAT" ] || usage
# --manual is a human dispatch only: --task <id> --manual and NOT --target.
if [ "$MANUAL" -eq 1 ]; then
  if [ -z "$TASK_PIN" ]; then echo "dispatch-refill: --manual requires --task <id>" >&2; exit 2; fi
  if [ -n "$TARGET" ]; then echo "dispatch-refill: --manual cannot be combined with --target" >&2; exit 2; fi
fi
# 自動補位只交分支（01MATKAC9X5G9PBB9PMWDXQ44C）：自動入口（沒帶 --manual）呼叫 ticket-run
# 的每一處都帶 --branch-only — impl 成功即交分支，不審、不併、不推。--manual 是人手派單，
# 照舊走完整管線（審查→測試→合併→推送），不帶。
BRANCH_ONLY_FLAG=""
if [ "$MANUAL" -eq 0 ]; then
  BRANCH_ONLY_FLAG="--branch-only"
fi
# A target-routed start stamps its seat onto the admission record so the water-level census counts
# the run in flight: the round's detached spawn (AUTOPILOT_REFILL_CHILD=1) and a pinned admission
# (`--target N --task <id>`, refill-sweep's per-ticket rounds). A manual --task pin (the courier
# adapter) leaves the key empty and is never counted.
if [ -n "${AUTOPILOT_REFILL_CHILD:-}" ] && [ -n "$TASK_PIN" ]; then
  TARGET_SEAT_KEY="$SEAT"
fi
# --target: a non-negative integer (0 is legal: the round then starts nothing and its census row
# records target 0). There is deliberately NO --once: the mode is strictly single shot.
if [ -n "$TARGET" ]; then
  case "$TARGET" in
    ''|*[!0-9]*) echo "dispatch-refill: --target must be a non-negative integer, got: $TARGET" >&2; exit 2 ;;
  esac
  if [ -n "$TASK_PIN" ]; then
    # The pinned admission: ONE chosen ticket through the SAME flock, cap and reservation path
    # (refill-sweep's starts). The round admits or refuses this ticket only — no queue read, no
    # spawn; on admission the process stays in the foreground and runs the ticket itself.
    TARGET_PINNED=1
    TARGET_SEAT_KEY="$SEAT"
  fi
  [ "$FOREGROUND" -eq 0 ] || { echo "dispatch-refill: --target cannot be combined with --foreground (the round detaches its starts)" >&2; exit 2; }
fi
[ -d "$REPO_ROOT" ] || { echo "dispatch-refill: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
# --task pins ONE ticket (the courier-lease transfer layer, scripts/refill-adapter.sh, passes it). It
# must be a valid 26-char id; a bad id is a usage error, never a quiet skip.
if [ -n "$TASK_PIN" ]; then
  [[ "$TASK_PIN" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || { echo "dispatch-refill: --task must be a 26-char id, got: $TASK_PIN" >&2; exit 2; }
fi
# A cap of 0 or a non-integer would print `refill: slots full` on every call and silently stop
# auto-refill — the same silent no-op the lock section below exists to remove. In target mode an
# UNSET --slots is not an error: S falls back to $REFILL_TARGET_SLOTS (the round's optional
# default start cap), else it is ABSENT (01MATKAC9X5G9PBB9PMWDXQ44C removed the LOCAL_START_CAP
# fallback) and the round is bounded by the water level and the gateway's free slots; an
# explicitly bad --slots or REFILL_TARGET_SLOTS still fails here. REFILL_TARGET_SLOTS is
# deliberately not AUTOPILOT_-prefixed: check-config-docs.js gates every AUTOPILOT_* token
# against config-keys.json, which is outside u1 scope.
if [ -n "$TARGET" ] && [ "$SLOTS_EXPLICIT" -eq 0 ]; then
  # An UNSET REFILL_TARGET_SLOTS leaves S empty (01MATKAC9X5G9PBB9PMWDXQ44C: no hardcoded
  # LOCAL_START_CAP fallback) — the round is bounded by the water-level headroom and the
  # gateway's free slots alone. An explicitly set value must still be a positive integer.
  case "${REFILL_TARGET_SLOTS:-}" in
    '') SLOTS="" ;;
    *[!0-9]*|0*) echo "dispatch-refill: REFILL_TARGET_SLOTS must be a positive integer, got: $REFILL_TARGET_SLOTS" >&2; exit 2 ;;
    *) SLOTS="$REFILL_TARGET_SLOTS" ;;
  esac
fi
# In target mode S may legitimately be absent (no --slots, unset REFILL_TARGET_SLOTS);
# everywhere else --slots / AUTOPILOT_REFILL_SLOTS must be a positive integer.
if [ "$SLOTS_EXPLICIT" -eq 1 ] || [ -z "$TARGET" ]; then
  case "$SLOTS" in
    ''|*[!0-9]*|0*) echo "dispatch-refill: --slots must be a positive integer, got: $SLOTS" >&2; exit 2 ;;
  esac
fi

# The runs dir the dispatch rail writes to: env override, else the rail's own resolver, else TMPDIR.
runs_dir() {
  if [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ]; then
    printf '%s' "$AUTOPILOT_DISPATCH_RUNS_DIR"
  elif command -v node >/dev/null 2>&1 && [ -r "$RUNTIME_PATHS_JS" ]; then
    node "$RUNTIME_PATHS_JS" rail-runs-dir 2>/dev/null || printf '%s' "${TMPDIR:-/tmp}"
  else
    printf '%s' "${TMPDIR:-/tmp}"
  fi
}

# scratch_root() — the engine-sandbox-readable root for this call's scratch files (the brief,
# the detached wrapper, the lock-err capture). The engine sandbox (dispatch-hetero's bwrap)
# never sees the shared /tmp, and it MASKS a TMPDIR under /run/user (lib/fast-tmp.sh gap 3) —
# a brief that lands in either is a precondition_failed for the engine the moment it reads it,
# and the next refill re-dispatches the whole run on top of it (the 4x-in-15-minutes loop,
# 01MAABG6GCXMNHST5SP19J9SYR). Ladder, first writable wins:
#   1. $TMPDIR when it is an ABSOLUTE path the sandbox can read: not /tmp, not under /run/user;
#   2. the repo's existing temp-root setting (lib/fast-tmp.sh's autopilot_fast_root):
#      AUTOPILOT_FAST_ROOT (env; "off" disables), else the first line of
#      ~/.config/autopilot/fast-root (host config), else /fast/<user> — used as <root>/tmp;
#   3. .tmp-refill beside this checkout (the worktree's parent dir). No hardcoded host path
#      anywhere in the ladder.
# Every rung that cannot be made writable degrades to the next; the absolute last rung keeps
# the system default (the pre-fix behavior) so a broken temp layout never blocks a dispatch.
scratch_root() {
  local t="${TMPDIR:-}"
  if [ -n "$t" ] && [ "${t#/}" != "$t" ]; then
    case "${t%/}" in
      /tmp|/run/user|/run/user/*) : ;;   # not readable inside the engine sandbox
      *) if mkdir -p -- "$t" 2>/dev/null && [ -w "$t" ]; then printf '%s' "$t"; return 0; fi ;;
    esac
  fi
  local r="${AUTOPILOT_FAST_ROOT:-}" cfg="${HOME:-}/.config/autopilot/fast-root"
  if [ -z "$r" ] && [ -r "$cfg" ]; then IFS= read -r r <"$cfg" || true; fi
  if [ "$r" != off ]; then
    [ -n "$r" ] || r="/fast/$(id -un 2>/dev/null || printf '%s' "$(id -u)")"
    if [ -n "$r" ] && [ -d "$r" ] && [ -w "$r" ]; then
      mkdir -p -- "$r/tmp" 2>/dev/null && [ -w "$r/tmp" ] && { printf '%s' "$r/tmp"; return 0; }
    fi
  fi
  local beside
  beside="$(dirname -- "$REPO_ROOT")"
  if [ -n "$beside" ] && [ "$beside" != "/" ] \
     && mkdir -p -- "$beside/.tmp-refill" 2>/dev/null && [ -w "$beside/.tmp-refill" ]; then
    printf '%s' "$beside/.tmp-refill"
    return 0
  fi
  printf '%s' "${TMPDIR:-/tmp}"
}
SCRATCH_ROOT="$(scratch_root)"
[ -n "$SCRATCH_ROOT" ] || SCRATCH_ROOT="${TMPDIR:-/tmp}"

# fresh_session_mode_dir — a NEW empty marker dir for ONE ticket-run child only.
# Allocated with `-p` (never -t: GNU mktemp ignores -p when -t is given and
# uses TMPDIR, which the sandbox makes read-only). The residue checker
# accepts it through the registry entry (dispatch-refill-mode-*): the fg
# EXIT trap guards ${fg_mode_dir:-}, the bg wrapper cleanup removes
# bg_mode_dir, and release_all_claims covers a parent exit pre-detach.
fresh_session_mode_dir() {
  local d
  d="$(mktemp -d -p "$SCRATCH_ROOT" dispatch-refill-mode-XXXXXX)" || return 1
  printf '%s' "$d"
}

# ---- the implementation engine: resolve, then pin -----------------------------------------------------
# The "only a LOCAL engine" restriction is REMOVED (refill-unification step 3) ONLY on the
# candidate path: an implementer dispatch that rode a `candidate` classification may ride ANY
# engine resolve-dispatch resolves — the local qwen seat, grok, cursor, … The order of decision:
#   1. spec.engine_req (the candidate spec's engine requirement) wins;
#   2. with no engine_req, the ticket body's 「引擎需求：…」 line is parsed;
#   3. with neither, the default path resolves the implementer role through resolve-dispatch.
# A NAMED engine that resolve-dispatch cannot resolve (non-zero exit, no model) is
# engine_unavailable: the dispatch is blocked with model_calls=0 — it is NEVER substituted with
# the local engine (the ticket asked for a named engine; riding a different one would be a
# silent substitution the spec forbids).
# EVERY other path (classifier unset, or action=disabled) keeps the pre-step-3 local-only gate:
# the resolve in 3c's else branch (the cn-model-dispatch-gate local check), no body parse, and
# `reason=no_local_engine` when no local engine answers.
# resolve_engine <engine-name> — one resolve-dispatch call; sets impl_runner/impl_model/impl_endpoint
# (empty on failure), impl_local (the resolver's own `local` flag, "" when absent) and returns 0
# when the seat resolved. A resolve failure is the caller's engine_unavailable (or, on the default
# path, the pre-existing no-engine handling).
resolve_engine() { # <engine-name>
  local eng="$1" rj
  rj="$(timeout 60 bash "${DISPATCH_REFILL_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}" --role implementer --engine "$eng" 2>/dev/null)" || rj=""
  impl_runner="" impl_model="" impl_endpoint="" impl_local=""
  [ -n "$rj" ] || return 1
  local fields
  # Fields are joined with US (0x1f), never tab: `read` collapses consecutive whitespace IFS
  # separators, so a TAB join with an empty endpoint would shift the `local` flag into
  # impl_endpoint and leave impl_local empty — losing the explicit locality restriction.
  # US is non-whitespace, so empty fields survive; every value is rejected if it carries US.
  fields="$(node -e '
    const SEP = String.fromCharCode(31);
    try {
      const r=JSON.parse(process.argv[1]), runner=String(r.runner||""), model=String(r.model||""), endpoint=String(r.endpoint||"");
      if (!runner || !model) process.exit(1);
      if ([runner,model,endpoint].some(s=>/[\x1f\t\r\n]/.test(s))) process.exit(1);
      const local=r.local===true?"true":(r.local===false?"false":"");
      console.log([runner,model,endpoint,local].join(SEP));
    } catch { process.exit(1); }
  ' "$rj" 2>/dev/null)" || return 1
  IFS=$'\x1f' read -r impl_runner impl_model impl_endpoint impl_local <<< "$fields"
  [ -n "$impl_runner" ] && [ -n "$impl_model" ]
}

# The local a3b engine identity refill's default path rides (scripts/lib/routing-table.json
# implementer_engines qwen4-35b-a3b: model qwen4-a3b, runner cc-shim, endpoint qwen4_35b_local,
# resolver `local: true`). The engine_unavailable retreat (below) fires ONLY when BOTH hold:
#   - local execution: the resolver's own `local` flag is not false, and the runner is a local
#     seat (cc-shim is the fleet's local shim runner; `local`/qwen are the resolver's local
#     names). A remote runner is never this seat, whatever its model says.
#   - the resolved A3B identity: the model is EXACTLY one of the engine's served identities.
#     A substring match (*a3b*) is too broad — an unrelated engine whose model name happens
#     to carry a3b must never trigger a remote dispatch — and a bare local-runner match is too
#     broad too — any cc-shim/local failure (qwen-local, glm) would retreat to the fallback chain.
impl_is_local_a3b() {
  [ "${impl_local:-}" != "false" ] || return 1
  case "${impl_model:-}" in
    qwen4-a3b|Qwen4-35B-A3B|qwen4-35b) : ;;
    *) return 1 ;;
  esac
  case "${impl_runner:-}" in
    cc-shim|local|qwen|qwen4) : ;;
    *) return 1 ;;
  esac
  return 0
}

# ticket-run --out (or its stderr log) named engine_unavailable. The match is on the STRUCTURED
# terminal fields of the --out state JSON — a top-level `terminal`, a top-level `reason`, or a
# `detail.impl_status` / `detail.impl_reason` — never on the whole file: diagnostic text (an error
# string, a log line) that merely CONTAINS the substring must not trigger a retreat, and only an
# exact engine_unavailable value does. The file must parse as JSON with at least one of those
# fields; an unparseable --out is not an engine_unavailable (fail closed: no retreat).
out_engine_unavailable() { # <out-file>
  local f="${1:-}"
  [ -n "$f" ] && [ -r "$f" ] || return 1
  node -e '
    let s=""; process.stdin.on("data",(d)=>{s+=d}); process.stdin.on("end",()=>{
      let j; try { j = JSON.parse(s); } catch { process.exit(1); }
      if (!j || typeof j !== "object") process.exit(1);
      const d = j.detail && typeof j.detail === "object" ? j.detail : {};
      const hit = (v) => v === "engine_unavailable"; // exact value, no trim: a whitespace-padded code must not trigger the remote retry
      process.exit(hit(j.terminal) || hit(j.reason) || hit(d.impl_status) || hit(d.impl_reason) ? 0 : 1);
    });' < "$f" 2>/dev/null
}

# After the local a3b identity above answers engine_unavailable, walk the CONFIGURED fallback
# chain (scripts/lib/fallback-chain.js, chains.implementer) through resolve-dispatch --engine and
# take the first non-local seat. A chain that does not name a usable seat retires with ONE loud
# stderr line, never a silent no-op (the live defect below, fleet 01MA8AQTAHF2576FVR06953AYX). A
# chain read that fails outright (module missing/unreadable) is likewise a loud stderr line, not
# a silent hardcoded retreat. A ticket that named an engine (engine_req / body) is never
# retreated: that named engine stays unavailable. The local a3b seat is never a retreat: every
# resolve here must clear impl_is_local_a3b.
# The chain keys are engine FAMILIES, and the resolver only knows the routing-table implementer
# engines (scripts/lib/routing-table.json implementer_engines: qwen4-35b-a3b and
# cursor-grok-4.7-low). A family the table does not serve as-is (grok — served as
# cursor-grok-4.7-low) is retried through its routing-table alias before retiring; if the whole
# chain fails to resolve, the last seat is that same table seat, --engine cursor. The alias and
# the last resort name the TABLE's own engine keys (whatever runner/model the resolver returns
# rides) — no engine identity is ever injected here.
# a3b_chain_key_alias <chain-key> — the routing-table engine key that serves a fallback-chain
# family the resolver does not know as-is. Prints the key and returns 0, or returns 1 when the
# key has no alias (it is tried as-is and retired on failure). When the table grows a direct row
# for the family, --engine <key> resolves and this never fires.
a3b_chain_key_alias() {
  case "${1:-}" in
    grok) printf 'cursor\n' ;;
    *) return 1 ;;
  esac
}

resolve_a3b_fallback() {
  local keys="" key="" chain_json="" alias_key="" tried=""
  chain_json="$(timeout 20 node "$SELF_DIR/lib/fallback-chain.js" 2>/dev/null)" || chain_json=""
  if [ -z "$chain_json" ]; then
    echo "dispatch-refill: fallback chain unavailable; no retreat dispatched" >&2
    return 1
  fi
  keys="$(printf '%s' "$chain_json" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let j; try { j = JSON.parse(s); } catch { process.exit(1); }
      const keys = Array.isArray(j.chains && j.chains.implementer) ? j.chains.implementer.slice() : [];
      process.stdout.write(keys.join("\n"));
    });' 2>/dev/null)" || keys=""
  if [ -z "$keys" ]; then
    echo "dispatch-refill: fallback chain unreadable or empty; no retreat dispatched" >&2
    return 1
  fi
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    # Skip the local keys the chain may legitimately carry (a retreat onto a local seat is not a
    # retreat at all). The skip list is the local identities, never an engine injection.
    case "$key" in
      local|qwen|qwen4|qwen4-a3b|a3b) continue ;;
    esac
    # Repo-allowlist families (deepseek via opencode, and any later peer) are skipped
    # off cookys/autopilot and cookys/fleet so the rest of the chain still runs.
    if ! timeout 10 node -e '
      const gate = require(process.argv[1]);
      const table = require(process.argv[2]);
      const chain = require(process.argv[5]);
      const key = process.argv[3];
      const cwd = process.argv[4];
      let family = "";
      try {
        const row = table.implementerEngine(key, { role: "implementer" });
        family = (row && row.family) || "";
      } catch (_) { family = ""; }
      if (!family) {
        try { family = gate.familyOf("", key, ""); } catch (_) { family = ""; }
      }
      if (!gate.chainSeatSelectable(family, cwd)) process.exit(1);
      process.exit(chain.chainKeyZdrExpired(key) || chain.chainKeyNotReady(key) ? 1 : 0);
    ' "$SELF_DIR/lib/cn-model-dispatch-gate.js" "$SELF_DIR/lib/routing-table.js" "$key" "$REPO_ROOT" "$SELF_DIR/lib/fallback-chain.js" >/dev/null 2>&1; then
      continue
    fi
    case " $tried " in *" $key "*) ;; *) tried="${tried:+$tried }$key";; esac
    if resolve_engine "$key" && ! impl_is_local_a3b; then
      return 0
    fi
    # The key is a family the resolver does not serve as-is: retry it through the routing-table
    # engine key that actually exists (grok -> cursor, the grok-4.7-low seat). An unmapped key
    # (agy, glm) is retired as-is — no other alias is ever injected.
    if alias_key="$(a3b_chain_key_alias "$key")" && [ -n "$alias_key" ] \
       && resolve_engine "$alias_key" && ! impl_is_local_a3b; then
      return 0
    fi
  done <<< "$keys"
  # Every chain key failed to resolve (or resolved onto the local a3b seat): the last seat is the
  # routing table's remote implementer engine, --engine cursor. The local a3b identity still
  # never rides a retreat (the impl_is_local_a3b guard in every branch above).
  case " $tried " in
    *" cursor "*) : ;; # already refused through the chain itself; no duplicate resolve
    *) tried="${tried:+$tried }cursor"
       if resolve_engine cursor && ! impl_is_local_a3b; then
         return 0
       fi ;;
  esac
  echo "dispatch-refill: a3b fallback: no resolvable engine (tried $tried)" >&2
  return 1
}

# resolve_default_engine — the CANDIDATE path's no-engine_req resolution: the implementer role's
# default seat through resolve-dispatch, local-first as the resolver decides. The LOCAL-ONLY
# filter that used to sit here is REMOVED on this path only: any runner the resolver names
# (local, grok, cursor, …) rides. A resolver failure keeps the pre-existing handling (pinned:
# exit 1; queue: `refill: none`). The unset/disabled path does NOT call this — 3c's else branch
# runs the pre-step-3 local-only resolve instead.
resolve_default_engine() {
  local route
  route="$(timeout 60 bash "${DISPATCH_REFILL_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}" --role implementer 2>/dev/null)" || route=""
  impl_runner="" impl_model="" impl_endpoint="" impl_local=""
  [ -n "$route" ] || return 1
  local fields
  fields="$(node -e '
    try {
      const r=JSON.parse(process.argv[1]), runner=String(r.runner||""), model=String(r.model||""), endpoint=String(r.endpoint||"");
      if (!runner || !model) process.exit(1);
      if ([runner,model,endpoint].some(s=>/[\t\r\n]/.test(s))) process.exit(1);
      console.log([runner,model,endpoint].join("\t"));
    } catch { process.exit(1); }
  ' "$route" 2>/dev/null)" || return 1
  IFS=$'\t' read -r impl_runner impl_model impl_endpoint <<< "$fields"
  [ -n "$impl_runner" ] && [ -n "$impl_model" ]
}

# in_flight_branch <id> — "already someone is doing it", part 1 (01MAABG6GCXMNHST5SP19J9SYR)
# and part 4 (01MAB4TSQE24N4SFS0WMAHDZZD): any local or remote branch — NOT the rail's own
# feat/auto-<id8>[-rN] names, whose rotation logic owns them — whose commits AHEAD of
# origin/develop carry the ticket's full 26-char `Fleet-Task: <id>` trailer. Prints the
# refname on stdout (local heads as `<branch>`, remotes as `<remote>/<branch>`).
#   rc 0 — such a branch exists; the caller skips (queue) or refuses (pinned) the dispatch.
#   rc 1 — no such branch: the refs were read and the ahead-walk found no trailer commit.
#   rc 2 — UNDECIDABLE: a git query (for-each-ref, rev-parse, log, contains) failed or
#          timed out. The caller must skip/refuse the candidate — fail closed, the same way the
#          merged-check refuses on its own git failure — a "not in flight" answer bought with a
#          dead git could re-dispatch work that is on a foreign branch right now.
# The ticket's OWN auto refs are dropped from the walk BEFORE a SHA is taken: git log is
# newest-first, so a newer own-auto trailer commit would otherwise shadow an older foreign
# one — the contains-walk would then see only the auto ref, the name filter would skip it,
# and the foreign branch would go unseen. (The filter in the contains-loop stays: the found
# sha may sit on an auto ref AND a foreign ref at once.) One pass over the union of every
# remaining local/remote branch's ahead commits filtered on the ticket's OWN trailer (the
# full id — a shorter or foreign id never matches); a merged (behind develop) trailer is not
# in flight — that is the merged-check's own job. Remotes are preferred when naming a hit so
# an already-pushed origin branch keeps the historical `origin/<branch>` report.
# `git log -n 1`, never `| head -n 1`: under set -o pipefail a second ahead trailer commit
# (enough output that git log flushes more than once) makes git log die of SIGPIPE once head
# exits, the pipeline goes non-zero, and a `|| sha=""` fallback would clear a real match —
# re-dispatching live in-flight work.
in_flight_branch() { # <id>
  local id="$1" refs sha ref id8 contains report
  refs="$(timeout 15 git -C "$REPO_ROOT" for-each-ref --format='%(refname)' refs/heads refs/remotes 2>/dev/null)" || return 2
  [ -n "$refs" ] || return 1
  timeout 15 git -C "$REPO_ROOT" rev-parse --verify -q origin/develop >/dev/null 2>&1 || return 2
  id8="$(printf '%s' "$id" | tr 'A-Z' 'a-z' | tail -c 9)"; id8="${id8: -8}"
  # the rail's own auto refs do not witness "someone else is doing it": excluded before the
  # walk (newest-first shadowing), and only a definitive empty set means "no foreign branch"
  refs="$(printf '%s\n' "$refs" | grep -Ev "^refs/heads/feat/auto-${id8}(-r.*)?$|^refs/remotes/[^/]+/feat/auto-${id8}(-r.*)?$|^refs/remotes/[^/]+/HEAD$" || true)"
  [ -n "$refs" ] || return 1
  sha="$(timeout 60 git -C "$REPO_ROOT" log -n 1 --format='%H' --fixed-strings --grep="Fleet-Task: $id" $refs ^origin/develop 2>/dev/null)" || return 2
  [ -n "$sha" ] || return 1
  contains="$(timeout 20 git -C "$REPO_ROOT" for-each-ref --contains "$sha" --format='%(refname)' refs/remotes refs/heads 2>/dev/null)" || return 2
  report=""
  for ref in $contains; do
    case "$ref" in
      refs/remotes/*/HEAD|refs/heads/feat/auto-"$id8"|refs/heads/feat/auto-"$id8"-r*|refs/remotes/*/feat/auto-"$id8"|refs/remotes/*/feat/auto-"$id8"-r*) continue ;;
    esac
    case "$ref" in
      refs/remotes/*) report="${ref#refs/remotes/}" ;;
      refs/heads/*)   [ -n "$report" ] || report="${ref#refs/heads/}" ;;
      *) continue ;;
    esac
    # Prefer a remote name when the same SHA sits on both a remote and a local head.
    case "$ref" in
      refs/remotes/*) printf '%s' "$report"; return 0 ;;
    esac
  done
  if [ -n "$report" ]; then
    printf '%s' "$report"
    return 0
  fi
  return 1
}

# noop_equivalent_holds <id> — "already someone is doing it", part 2 (01MAABG6GCXMNHST5SP19J9SYR):
# the ticket's LAST dispatch result is a no_op. The result is read from the EXISTING per-run
# record — the run manifests the rails write under the runs dir (AUTOPILOT_REFILL_DISPATCH_RUN_DIRS
# overrides the scan for test isolation, the same seam refill-sweep.sh uses); no new storage is
# created. Prints the one-line reason on stdout, rc 0 when the re-dispatch is held:
#   - final_status=no_op, kind already_equivalent: the base carries the work — a fresh dispatch
#     re-spends the verdict (the 4x re-dispatch loop the P1 removes).
#   - final_status=no_op whose kind the existing records cannot resolve: FAIL CLOSED. The
#     finished run already spent the rail's one partner-seat re-dispatch (ticket-run's
#     NOOP_RETRIED cap); a fresh ticket-run is a fresh cap, and looping on it is the defect.
#     The printed reason names the kind when the records carry it, "unresolved" otherwise.
#   - final_status=no_op with an explicit kind refused/unclassified: rc 1 — the engine's
#     refusal stays re-dispatchable (the depth0-E engine swap is that path's own).
#   - no manifest for the ticket, or a latest result that is not a no_op: rc 1 (nothing to hold).
noop_equivalent_holds() { # <id>
  node -e '
    const fs = require("fs"), path = require("path");
    const [id, repoRoot, dirList] = process.argv.slice(1);
    let best = null;
    for (const dir of dirList.split(":")) {
      if (!dir) continue;
      let names; try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (!n.endsWith(".manifest.json")) continue;
        const p = path.join(dir, n);
        let m; try { m = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
        if (!m || String(m.fleet_task || "") !== id) continue;
        let ts = Number(m.ended_epoch) || 0;
        if (!ts) ts = Number(m.started_epoch) || 0;
        if (!ts) { try { ts = Math.floor(fs.statSync(p).mtimeMs / 1000); } catch { ts = 0; } }
        if (!best || ts > best.ts) best = { ts, m };
      }
    }
    if (!best) process.exit(1);
    const m = best.m;
    if (String(m.final_status || "") !== "no_op") process.exit(1);
    let kind = typeof m.no_op_kind === "string" && m.no_op_kind ? m.no_op_kind : "";
    if (!kind) {
      // The result document of the SAME run (status + no_op_kind), linked through the manifest:
      // the run ledger when the rail carried one, else the repo-root .results the rail runs from.
      const rid = typeof m.run_id === "string" ? m.run_id : "";
      const st = typeof m.stage === "string" ? m.stage : "";
      if (rid) {
        const name = rid + (st ? "." + st : "") + ".result.json";
        const cands = [];
        const led = typeof m.ledger === "string" ? m.ledger : "";
        if (led) cands.push(path.join(led.endsWith(".results") ? led : led + ".results", name));
        cands.push(path.join(repoRoot, ".results", name));
        for (const c of cands) {
          let r; try { r = JSON.parse(fs.readFileSync(c, "utf8")); } catch { continue; }
          if (r && String(r.status || "") === "no_op" && typeof r.no_op_kind === "string" && r.no_op_kind) { kind = r.no_op_kind; break; }
        }
      }
    }
    process.stdout.write("kind=" + (kind || "unresolved") + " run=" + (typeof m.run_id === "string" ? m.run_id : "?") + "\n");
    process.exit(kind === "refused" || kind === "unclassified" ? 1 : 0);
  ' "$1" "$REPO_ROOT" "${AUTOPILOT_REFILL_DISPATCH_RUN_DIRS:-$(runs_dir)}" 2>/dev/null
}

# branch_delivered_holds <id> — "already someone is doing it", part 2b (01MATKAC9X5G9PBB9PMWDXQ44C):
# the ticket's LATEST auto-refill run ended terminal branch_delivered (ticket-run --branch-only):
# the branch is delivered, unreviewed and unmerged. A fresh dispatch would re-implement from
# scratch on a rotated branch while the delivered work sits unlanded — hold instead; the next
# step for a delivered branch is a land-branch continuation (ticket-run --from-branch), never a
# fresh impl dispatch. Records are gathered from EVERY runs dir (refill-<id>.json under each,
# the same source part 2/3 read); only the NEWEST record decides — by the record's own time
# field (the newest ISO instant among its steps' started_at/ended_at), the file mtime only when
# a record carries no time field — so a stale branch_delivered left in an old dir cannot hold a
# ticket whose newest record is merged, and a fresh branch_delivered holds even over an older
# merged record. The in-flight branch check cannot witness this branch: it deliberately drops
# the rail's own feat/auto-<id8>[-rN] refs, which is the name the delivery rode.
# Prints one "terminal=branch_delivered ..." line on stdout.
#   rc 0 — the newest recorded terminal for the ticket is branch_delivered: hold.
#   rc 1 — no record, or the newest recorded terminal is not branch_delivered: nothing to hold.
branch_delivered_holds() { # <id>
  node -e '
    const fs = require("fs"), path = require("path");
    const [id, dirList] = process.argv.slice(1);
    // Time field of the record: the newest ISO instant among its steps started_at/ended_at
    // (ticket-run writes UTC ISO-8601 seconds per step). A record with no parseable time field
    // falls back to the file mtime. Both paths yield epoch milliseconds, so one ordering.
    const recordTs = (j, p) => {
      let ts = 0;
      if (j && Array.isArray(j.steps)) {
        for (const s of j.steps) {
          if (!s) continue;
          for (const k of ["ended_at", "started_at"]) {
            const v = typeof s[k] === "string" ? s[k] : "";
            if (!v) continue;
            const t = Date.parse(v);
            if (!Number.isNaN(t) && t > ts) ts = t;
          }
        }
      }
      if (ts > 0) return ts;
      try { return fs.statSync(p).mtimeMs; } catch { return 0; }
    };
    let best = null;
    for (const dir of dirList.split(":")) {
      if (!dir) continue;
      const p = path.join(dir, "refill-" + id + ".json");
      let j; try { j = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
      if (!j || typeof j !== "object") continue;
      const ts = recordTs(j, p);
      let mt = 0; try { mt = fs.statSync(p).mtimeMs; } catch {}
      if (!best || ts > best.ts || (ts === best.ts && mt > best.mt)) best = { ts, mt, j };
    }
    if (!best || String(best.j.terminal || "") !== "branch_delivered") process.exit(1);
    process.stdout.write("terminal=branch_delivered branch=" + String(best.j.branch || "?") + " commit=" + String(best.j.commit || "?"));
    process.exit(0);
  ' "$1" "${AUTOPILOT_REFILL_DISPATCH_RUN_DIRS:-$(runs_dir)}" 2>/dev/null
}

# live_running_run <id> — "already someone is doing it", part 3 (01MAB4TSQE24N4SFS0WMAHDZZD):
# a same-ticket run whose EXISTING per-run record (the manifests and dispatch-ticket job
# files under the runs dir — the same source part 2 reads) is not terminal AND whose pid
# still answers kill -0. Prints the run_id on stdout.
#   rc 0 — such a live run exists; the caller skips (queue) or refuses (pinned).
#   rc 1 — no live run: records were read, none matched ticket+unterminated+live pid.
#   rc 2 — UNDECIDABLE: a runs dir or record could not be read. Fail closed, same as
#          in_flight_branch rc 2 (`in_flight_check_unreadable`).
# A missing runs dir is "no records", not unreadable. A dead pid is not a live run.
live_running_run() { # <id>
  node -e '
    const fs = require("fs"), path = require("path");
    const [id, dirList] = process.argv.slice(1);
    const alive = (pid) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return true; }
      catch (err) { return !!(err && err.code === "EPERM"); }
    };
    const pidOf = (v) => {
      if (typeof v === "number" && Number.isInteger(v) && v > 0) return v;
      if (typeof v === "string" && /^[0-9]+$/.test(v) && Number(v) > 0) return Number(v);
      return 0;
    };
    const terminalManifest = (m) => {
      if (m.ended_at !== null && m.ended_at !== undefined && String(m.ended_at) !== "") return true;
      if (m.final_status !== null && m.final_status !== undefined && String(m.final_status) !== "") return true;
      return false;
    };
    let hit = "";
    for (const dir of dirList.split(":")) {
      if (!dir) continue;
      let names;
      try { names = fs.readdirSync(dir); }
      catch (err) {
        if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) continue;
        process.exit(2);
      }
      for (const n of names) {
        const isManifest = n.endsWith(".manifest.json");
        const isJob = /^dispatch-ticket-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(n);
        if (!isManifest && !isJob) continue;
        const p = path.join(dir, n);
        let raw, m;
        try { raw = fs.readFileSync(p, "utf8"); } catch { process.exit(2); }
        // One old broken record of another ticket must not refuse every start (2026-12-31).
        // A recent one may still be being written, so it refuses as before.
        try { m = JSON.parse(raw); } catch { m = null; }
        if (!m || typeof m !== "object" || Array.isArray(m)) { let old = false; try { old = Date.now() - fs.statSync(p).mtimeMs > 600000; } catch {}
          if (old && raw && !raw.includes(id) && !n.includes(id)) continue; process.exit(2); }
        if (isManifest) {
          if (String(m.fleet_task || "") !== id) continue;
          if (terminalManifest(m)) continue;
          if (!alive(pidOf(m.pid))) continue;
          hit = typeof m.run_id === "string" && m.run_id ? m.run_id : n.replace(/\.manifest\.json$/, "");
          break;
        }
        const jobId = typeof m.ticket === "string" ? m.ticket : (typeof m.fleet_task === "string" ? m.fleet_task : n.slice("dispatch-ticket-".length, -".json".length));
        if (jobId !== id) continue;
        const term = typeof m.terminal === "string" ? m.terminal.trim() : "";
        if (term && term !== "running") continue;
        if (!alive(pidOf(m.pid))) continue;
        hit = typeof m.run_id === "string" && m.run_id ? m.run_id : ("dispatch-ticket-" + id);
        break;
      }
      if (hit) break;
    }
    if (!hit) process.exit(1);
    process.stdout.write(hit);
    process.exit(0);
  ' "$1" "${AUTOPILOT_REFILL_DISPATCH_RUN_DIRS:-$(runs_dir)}" 2>/dev/null
}

# One merged-check for one candidate: rc 0 = clear (startable), anything else = skip. A checker
# failure (rc 1: git failed / target ref missing) skips the candidate — fail closed, never
# re-dispatch work that may already be merged. rc 3 = merged. The pick, the claim walk and the
# --task eligibility check all go through this, so the three agree on what "startable" means.
# The timeout is load-bearing: the checker runs git against a possibly wedged index (or
# filesystem), and a stuck git would otherwise hang refill forever — with a slot already held on
# the claim walk, cutting the global cap of N until the process dies. Any non-zero (124 too) skips.
# The "already in flight" gates above run FIRST: an in-flight branch, a live same-ticket
# run, and a finished no_op result refuse the dispatch before the merged-check is even
# asked. An in-flight check that is itself UNDECIDABLE (git failed/timed out —
# in_flight_branch rc 2 — or the live-run scan unreadable) skips the candidate too:
# fail closed, the same way a failed merged-check does.
candidate_is_startable() { # <id> [task-show json]
  local ib ibrc lr lrrc np show="${2:-}"
  ib="$(in_flight_branch "$1")"; ibrc=$?
  if [ "$ibrc" -eq 0 ]; then
    echo "refill: skip task=$1 reason=already_in_flight_branch=$ib" >&2
    return 1
  fi
  if [ "$ibrc" -ge 2 ]; then
    echo "refill: skip task=$1 reason=in_flight_check_unreadable" >&2
    return 1
  fi
  lr="$(live_running_run "$1")"; lrrc=$?
  if [ "$lrrc" -eq 0 ]; then
    echo "refill: skip task=$1 reason=already_running_run=$lr" >&2
    return 1
  fi
  if [ "$lrrc" -ne 1 ]; then
    echo "refill: skip task=$1 reason=in_flight_check_unreadable" >&2
    return 1
  fi
  if np="$(noop_equivalent_holds "$1")"; then
    echo "refill: skip task=$1 reason=no_op_already_equivalent $np" >&2
    return 1
  fi
  if bd="$(branch_delivered_holds "$1")"; then
    echo "refill: skip task=$1 reason=branch_delivered $bd" >&2
    return 1
  fi
  # The merged-check tail names its verdict too (01MATKAC9X5G9PBB9PMWDXQ44C): a merged
  # candidate (rc 3) is skipped as already_merged, any other non-clear rc (git failure,
  # usage, timeout) as merged_check_unreadable — the same fail-closed skip, now visible.
  # A caller that already holds the ticket's `task show` passes it as $2 (the pinned path
  # does): the merged-check then also reads the ticket's OWN record, so a merge whose commit
  # was registered only in the progress text is not re-dispatched as "not done"
  # (Fleet-Task 01MB427QRVKEHJ0GDN8M23Z174). No extra fleet call: the show is the caller's.
  local mc_rc=0
  if [ -n "$show" ]; then
    printf '%s' "$show" | timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --task-show - --json >/dev/null 2>&1 || mc_rc=$?
  else
    timeout 20 node "$CHECK_MERGED_JS" "$1" --repo-root "$REPO_ROOT" --target origin/develop --json >/dev/null 2>&1 || mc_rc=$?
  fi
  [ "$mc_rc" -eq 0 ] && return 0
  if [ "$mc_rc" -eq 3 ]; then
    echo "refill: skip task=$1 reason=already_merged" >&2
  else
    echo "refill: skip task=$1 reason=merged_check_unreadable" >&2
  fi
  return 1
}

# Both queue-read forms must print one JSON array on stdout; anything else is NOT a queue.
json_is_array() {
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try { const j = JSON.parse(s); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
    });'
}

# Shared size_requires_plan / self_opened_recent verdict on a fleet task show JSON.
# stdout: ok | size_requires_plan:<L|XL> | self_opened_recent:<n> | unreadable |
#         defaults_unreadable | pick_skip_unreadable
# PINNED_PICK_SKIP: queue PICK and pinned admission both call refill-pick-skip.js.
refill_pick_skip_from_show() { # <show-json>
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const start = s.indexOf("{"); const end = s.lastIndexOf("}");
      if (start === -1 || end <= start) { process.stdout.write("unreadable"); process.exit(0); }
      let j; try { j = JSON.parse(s.slice(start, end + 1)); } catch { process.stdout.write("unreadable"); process.exit(0); }
      const task = j && j.task && typeof j.task === "object" ? j.task : j;
      if (!task || typeof task !== "object") { process.stdout.write("unreadable"); process.exit(0); }
      let pick;
      try {
        pick = require(process.argv[1]);
        if (typeof pick.refillPickSkip !== "function" || typeof pick.encodeSkip !== "function") throw new Error("missing");
      } catch {
        process.stdout.write("pick_skip_unreadable"); process.exit(0);
      }
      let mins = NaN;
      try {
        const defs = JSON.parse(require("fs").readFileSync(process.argv[3], "utf8"));
        mins = Number(defs.self_opened_skip_minutes);
      } catch {}
      if (!Number.isFinite(mins) || mins < 0) { process.stdout.write("defaults_unreadable"); process.exit(0); }
      const skip = pick.refillPickSkip(task, process.argv[2], mins);
      process.stdout.write(skip ? pick.encodeSkip(skip) : "ok");
    });' "$SELF_DIR/lib/refill-pick-skip.js" "$SEAT" "$REFILL_DEFAULTS_JSON" 2>/dev/null
}

# ---- the water-level round (--target N, lane-pipe-cutover u1) ------------------------------------------
# The queue-owner quota state machine's replacement, and the ONE admission path every auto-refill
# entry takes: strict single shot (no resident mode, no watch, no sleep loop, no `--once`), one
# per-seat flock around the recompute + claim, one census row per round. Inserted before the
# queue/pick section so the round NEVER touches the claims (section 4), the lease (4b), the
# rotation lock or the dispatch path: it reserves, spawns and reports. Each start is one detached
# single-ticket round (a self re-invocation `--task <id> --foreground`), which rides the FULL
# eligibility and admission machinery of the classic path — that is what makes the lease store
# the seat's active count (every entry passes through 4b's admission lease) and what keeps the
# last-slot race honest: two entries racing for the seat's last slot serialize here, and the
# spawned child re-checks its own ticket before it starts anything.
# ---- early-exit pre-scan: no opted-in ticket anywhere → end before any scan ----
# A pinned --task never prescans: it runs its own task show + refill_optin_gate
# (which refuses an unmarked pin non-zero). Manual (--task + --manual) never
# prescans either. A prescan refusal (10) prints the no_refill_optin skip count
# and does no census, worktree or git work; a queue read failure (3) is an
# error on the classic path, but the --target round reports it as
# queue_unreadable (exit 0, census row) — the prescan must not pre-empt that
# contract.
if [ "$MANUAL" -eq 0 ] && [ -z "$TARGET" ] && [ -z "$TASK_PIN" ]; then
  _prescan_rc=0; _prescan_out=""
  _prescan_out="$(refill_optin_prescan)" || _prescan_rc=$?
  if [ "$_prescan_rc" -eq 10 ]; then refill_optin_prescan_exit "$_prescan_out"; fi
  if [ "$_prescan_rc" -ne 0 ]; then exit 3; fi
fi
if [ "$MANUAL" -eq 0 ] && [ -n "$TARGET" ] && [ -z "$TASK_PIN" ]; then
  _prescan_rc=0; _prescan_out=""
  _prescan_out="$(refill_optin_prescan)" || _prescan_rc=$?
  if [ "$_prescan_rc" -eq 10 ]; then refill_optin_prescan_exit "$_prescan_out"; fi
  # rc 3 (queue unreadable) falls through to the --target round's own
  # queue_unreadable handling.
fi

# queue_row_for_id <id> — the seat's queue row for one id as JSON, or empty
# when the queue cannot be read or carries no such row. The queue row is the
# marker source (refill-optin.js); `fleet task show` is not.
queue_row_for_id() {
  local id="$1" q="" searched=0
  q="$(timeout 20 "$FLEET" task list --assignee "$SEAT" --json 2>/dev/null)" || q=""
  if printf '%s' "$q" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.exit(Array.isArray(JSON.parse(s))?0:1))' 2>/dev/null; then searched=1; fi
  if [ "$searched" -eq 0 ]; then
    q="$(timeout 20 "$FLEET" tasks --assignee "$SEAT" --json 2>/dev/null)" || q=""
    if printf '%s' "$q" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.exit(Array.isArray(JSON.parse(s))?0:1))' 2>/dev/null; then searched=1; fi
  fi
  [ "$searched" -eq 1 ] || { printf '__QUEUE_UNREADABLE__'; return 0; }
  printf '%s' "$q" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try {
        const rows = JSON.parse(s);
        if (!Array.isArray(rows)) return;
        const hit = rows.find((r) => r && typeof r === "object" && (r.task_id === process.argv[1] || r.id === process.argv[1]));
        if (hit) process.stdout.write(JSON.stringify(hit));
      } catch {}
    });' "$id" 2>/dev/null || true
}

# refill_optin_gate <id> <show-json-or-empty> — the opt-in /
# approvals / live_service gate for ONE candidate that already passed the shared
# verdict. Prints "ok" or the refusal reason; prints the stderr line itself.
# Manual (--task + --manual) callers never reach here. The gate NEVER trusts
# AUTOPILOT_REFILL_MARK: a parent's propagated decision is stale by the time a
# spawned child runs, so the gate re-fetches the queue row itself
# (queue_row_for_id) and re-reads the list, then decides from those current
# reads alone. When the queue carries no row for the task, the show row is
# judged instead (its refill_ok / list entry / live_service / default still
# apply): a queue absence alone never refuses a pinned ticket. An unreadable
# queue still fails closed. Never an env mark overriding a current
# refill_ok:false or a current list `no`. The live_service refusal scans BOTH
# rows (queue row and task show) for marked and unmarked tickets alike.
# The opt-in list is read in node through refill-optin.js. An unreadable or
# unparseable show row is refused as show_unreadable.
refill_optin_gate() {
  local id="$1" show_json="${2:-}"
  local result status verdict
  local gate_queue_row
  gate_queue_row="$(queue_row_for_id "$id")"
  result="$(printf '%s' "$show_json" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      let status = "ok", list = new Map(), mod;
      try {
        mod = require(process.argv[1]);
        const lr = mod.readRefillOkList(mod.refillOkFilePath());
        status = lr.status || "ok";
        list = lr.map;
      } catch { process.stdout.write("unreadable\tshow_unreadable"); return; }
      let row = null;
      try { if (typeof mod.normalizeShowRow === "function") row = mod.normalizeShowRow(JSON.parse(s)); } catch {}
      if (!row || typeof row !== "object" || Array.isArray(row)) { process.stdout.write(status + "\tshow_unreadable"); return; }
      let markRow = null;
      if (process.argv[2] !== "__QUEUE_UNREADABLE__") {
        try {
          const qr = JSON.parse(process.argv[2] || "");
          if (qr && typeof qr === "object" && !Array.isArray(qr)) {
            markRow = { ...qr, task_id: qr.task_id || qr.id || process.argv[3] };
          }
        } catch {}
      }
      if (!markRow) {
        if (process.argv[2] === "__QUEUE_UNREADABLE__") {
          // The queue could not be read at all: the marker cannot be
          // established, so fail closed even when show says true.
          process.stdout.write(status + "\tno_refill_optin"); return;
        }
        // A readable queue carries no row for this task: fall back to the
        // show row as the mark source instead of failing closed. The gate
        // is a BLOCKING re-check only: a pinned ticket that was
        // dispatchable before (queue absent) must not become a refusal.
        // The show row is still judged in full below — its own
        // refill_ok:false, a current list `no`, live_service and the
        // unmarked default all apply; only a propagated
        // AUTOPILOT_REFILL_MARK is never consulted.
        markRow = { ...row, task_id: row.task_id || row.id || process.argv[3] };
      }
      let mark = "out";
      try { mark = mod.refillMark(markRow, list); } catch {}
      if (mod.shownRefillOkDenied(row) || mod.isAutoOpenDenied(markRow, row)) { process.stdout.write(status + "\tno_refill_optin"); return; }
      const liveBoth = () => { try { return mod.isLiveService(row) || mod.isLiveService(markRow); } catch { return false; } };
      if (mark === "unmarked") {
        // Default: cmd done_when + no wait + not live; a broken list
        // suppresses the default. Live refusal keeps its own reason.
        // Judged on queue row AND show row so a `cmd` condition carried only
        // by either row still qualifies.
        if (liveBoth()) { process.stdout.write(status + "\tlive_service"); return; }
        let def = false;
        try { def = mod.defaultRefillEligible(markRow, row, status); } catch {}
        if (!def) { process.stdout.write(status + "\tno_refill_optin"); return; }
      } else if (mark !== "in") { process.stdout.write(status + "\tno_refill_optin"); return; }
      // Marked (in): live_service on EITHER row refuses, marked or not.
      process.stdout.write(status + "\t" + (liveBoth() ? "live_service" : "opted_in"));
    });' "$REFILL_OPTIN_JS" "$gate_queue_row" "$id" 2>/dev/null)" || result="unreadable"$'\t'"show_unreadable"
  status="${result%%$'\t'*}"
  verdict="${result#*$'\t'}"
  case "$status" in
    missing) echo "refill: refill-ok list missing (no opt-in evidence); unmarked tickets skipped" >&2 ;;
    unreadable) echo "refill: refill-ok list unreadable; unmarked tickets skipped" >&2 ;;
    bad_format) echo "refill: refill-ok list has malformed lines; unmarked tickets skipped" >&2 ;;
  esac
  case "$verdict" in
    show_unreadable|no_refill_optin|live_service)
      echo "refill: skip task=$id reason=$verdict" >&2; printf '%s' "$verdict"; return 0 ;;
    opted_in) : ;;
    *) echo "refill: skip task=$id reason=show_unreadable" >&2; printf 'show_unreadable'; return 0 ;;
  esac
  # Approvals are informational only (01MATKAC9X5G9PBB9PMWDXQ44C): a recorded
  # approval is NOT a skip and an unreadable read is NOT a refusal — the gate
  # is gone. The read is still taken (callers may record it) but its verdict
  # never gates the ticket; the automatic refusals left are the ones above
  # (no_refill_optin / live_service) and the show read.
  fleet_approvals_row "$id" >/dev/null 2>&1 || true
  printf 'ok'
}

# A version that already completed or failed confirmed stays settled — the same
# check refill-sweep.sh runs (CLAIM_SH_T version + settled). rc 0 = settled (skip);
# any other rc (version failed, settled failed) means "no settled evidence" and
# the candidate stays eligible, exactly as the sweep keeps it.
ticket_is_settled() { # <id> <revision>
  local settled_ver="" settled_rc=0
  settled_ver="$(bash "$CLAIM_SH_T" version --ticket "$1" --revision "$2" 2>/dev/null)" || settled_rc=$?
  [ "$settled_rc" -eq 0 ] || return 1
  bash "$CLAIM_SH_T" settled --ticket "$1" --version "$settled_ver" >/dev/null 2>&1
}

if [ -n "$TARGET" ]; then
  TARGET_SEAT_KEY="$SEAT"
  target_reason=""
  target_cap=0
  target_started=0
  target_active=0
  target_reserved=0
  # The census row: {at,seat,target,active,reserved,eligible,cap,started,reason} — one line per
  # round, appended under the per-seat flock so two rounds never interleave a partial row.
  # The queue round writes it in the census + report section below; the pinned admission writes
  # its row right before the handoff (there is no detached spawn to report from).
  # The one flock that makes the recompute atomic against the other entries (timer sweep, hook,
  # manual): bounded, never silent — a lock the seat cannot take in 60s fails the round loudly
  # (a quiet exit here is how a water level silently stops refilling). It is PER-SEAT (the
  # sanitized seat key in the filename): a busy seat blocks only its own entries, never another
  # seat's hook/sweep.
  TARGET_LOCK="$STATE_DIR_T/refill-target-${SEAT//[^A-Za-z0-9-]/_}.lock"
  mkdir -p "$(dirname "$TARGET_LOCK")" 2>/dev/null || true
  exec {target_fd}>"$TARGET_LOCK" || { echo "dispatch-refill: target lock unavailable: $TARGET_LOCK" >&2; exit 1; }
  flock -w 60 "$target_fd" || { echo "dispatch-refill: target lock busy past 60s (seat=$SEAT)" >&2; exit 1; }

  # u3: reconcile committed tips, completion rows and child identity BEFORE lease disposition.
  if [ "$DRY_RUN" -ne 1 ]; then
    target_restart_reconcile
  fi

  # ---- recompute: active and reserved for THIS seat ---------------------------------------------------
  target_counts_out="$(target_counts "$TARGET_SEAT_KEY")"
  target_active="${target_counts_out%%$'\t'*}"
  target_rest="${target_counts_out#*$'\t'}"
  target_reserved="${target_rest%%$'\t'*}"
  case "$target_active" in ''|*[!0-9]*) target_active=0 ;; esac
  case "$target_reserved" in ''|*[!0-9]*) target_reserved=0 ;; esac
  # ---- the eligible queue ----------------------------------------------------------------------------
  # The same queue read and the same candidate filter as the classic path (open state, empty
  # waiting_on, dispatch-skip seat guard, stuck-repeat-failure history, P0-first/created-oldest).
  # An unreadable queue is a census reason, never a start. The PINNED admission
  # (--target N --task <id>, refill-sweep's per-ticket rounds) skips the queue entirely: its
  # candidate IS the pin, and the cap reservation below applies the same water-level rule.
  target_queue=""
  target_candidates=""
  if [ "$TARGET_PINNED" -eq 1 ]; then
    # The pin IS the candidate: no queue read, no candidate filter (the queue filter's job —
    # state/waiting/seat-guard/merged-check — is the classic pinned path's own eligibility, which
    # the round's spawned child runs). The water-level rule (cap, reservation) is what this
    # round applies to the pin. size_requires_plan and self_opened_recent still run here: the
    # sweep admits on this round, so an L/XL or recent self-opened pin must not be reserved.
    target_show="$(timeout 20 "$FLEET" task show "$TASK_PIN" --json 2>/dev/null)" || target_show=""
    target_skip="$(refill_pick_skip_from_show "$target_show")" || target_skip="unreadable"
    case "$target_skip" in
      ok)
        # Opt-in / go-approval / live-service gate (automatic only — --target
        # rounds are never --manual): an explicit mark propagated from
        # eligibility wins (no queue re-fetch); otherwise the pin's show row
        # decides opt-in via the queue row, the list is the fallback.
        case "${AUTOPILOT_REFILL_MARK:-}" in "$TASK_PIN":*) _qr="" ;; *) _qr="$(queue_row_for_id "$TASK_PIN")" ;; esac
        _optin_gate="$(refill_optin_gate "$TASK_PIN" "$target_show" "$_qr" "${AUTOPILOT_REFILL_MARK:-}")"
        if [ "$_optin_gate" = "ok" ]; then
          target_candidates="$TASK_PIN"
        else
          target_reason="$_optin_gate"
        fi
        ;;
      size_requires_plan:*)
        echo "refill: skip task=$TASK_PIN reason=size_requires_plan size=${target_skip#size_requires_plan:}" >&2
        target_reason="size_requires_plan"
        ;;
      self_opened_recent:*)
        echo "refill: skip task=$TASK_PIN reason=self_opened_recent age_min=${target_skip#self_opened_recent:}" >&2
        target_reason="self_opened_recent"
        ;;
      *)
        echo "refill: skip task=$TASK_PIN reason=pick_skip_unreadable" >&2
        target_reason="pick_skip_unreadable"
        ;;
    esac
  elif list_out="$(timeout 20 "$FLEET" task list --assignee "$SEAT" --json 2>/dev/null)" && json_is_array "$list_out"; then
    target_queue="$list_out"
  elif list_out="$(timeout 20 "$FLEET" tasks --assignee "$SEAT" --json 2>/dev/null)" && json_is_array "$list_out"; then
    target_queue="$list_out"
  fi
  if [ -z "$target_queue" ] && [ "$TARGET_PINNED" -eq 0 ]; then
    target_reason="queue_unreadable"
  elif [ "$TARGET_PINNED" -eq 0 ]; then
    target_candidates="$(printf '%s' "$target_queue" | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        let rows;
        try { rows = JSON.parse(s); } catch { process.exit(1); }
        if (!Array.isArray(rows)) process.exit(1);
        const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
        const excluded = new Set(process.argv[1].split(","));
        const failures = new Map();
        try {
          for (const line of require("fs").readFileSync(process.argv[2], "utf8").split("\n")) {
            try { const r = JSON.parse(line); if (r.task && r.reason) { const a = failures.get(r.task) || []; a.push(r.reason); failures.set(r.task, a.slice(-2)); } } catch {}
          }
        } catch {}
        let eligibilityVerdict = null;
        let formatSkipLine = null;
        let readFleetApprovals = null;
        try {
          const eligMod = require(process.argv[3]);
          eligibilityVerdict = eligMod.eligibilityVerdict;
          formatSkipLine = eligMod.formatSkipLine;
          readFleetApprovals = eligMod.readFleetApprovals;
          if (typeof eligibilityVerdict !== "function") eligibilityVerdict = null;
          if (typeof formatSkipLine !== "function") formatSkipLine = null;
          if (typeof readFleetApprovals !== "function") readFleetApprovals = null;
        } catch { eligibilityVerdict = null; formatSkipLine = null; readFleetApprovals = null; }
        if (!eligibilityVerdict || !formatSkipLine) {
          process.stderr.write("dispatch-refill: eligibility verdict (dispatch-eligibility.js) unavailable; queue not dispatched\n");
          process.exit(2);
        }
        // No shared reader (an older module copy): unreadable, never a local re-implementation.
        if (!readFleetApprovals) readFleetApprovals = () => ({ status: "unreadable" });
        const refillSeat = process.argv[4] || "";
        let selfOpenedSkipMinutes = NaN;
        try {
          const defs = JSON.parse(require("fs").readFileSync(process.argv[5], "utf8"));
          selfOpenedSkipMinutes = Number(defs.self_opened_skip_minutes);
        } catch {}
        if (!Number.isFinite(selfOpenedSkipMinutes) || selfOpenedSkipMinutes < 0) {
          process.stderr.write("dispatch-refill: refill defaults unreadable; queue not dispatched\n");
          process.exit(2);
        }
        // Opt-in gate (01MAF6JC0RNHA6TMDY6MF16KK9): node reads the list file
        // through refill-optin.js (argv[6]); `fleet task show` / `fleet task
        // approvals` are fetched here, only for rows passing every other judgment.
        const { spawnSync } = require("child_process");
        let optinList = new Map();
      let optinListStatus = "ok";
        try {
          const optinMod = require(process.argv[6]);
          const _lr = optinMod.readRefillOkList(optinMod.refillOkFilePath()); optinList = _lr.map; optinListStatus = _lr.status || "ok";
        } catch {}
        const showFor = (id) => {
          const r = spawnSync(process.argv[7], ["task", "show", id, "--json"], { encoding: "utf8", timeout: 20000 });
          if (r.status !== 0 || !r.stdout) return null;
          const start = r.stdout.indexOf("{"); const end = r.stdout.lastIndexOf("}");
          if (start === -1 || end <= start) return null;
          try { const mod = require(process.argv[6]); return typeof mod.normalizeShowRow === "function" ? mod.normalizeShowRow(JSON.parse(r.stdout.slice(start, end + 1))) : null; } catch { return null; }
        };
        // The ONE approvals reader, shared with the classic PICK below and the bash
        // fleet_approvals_row (scripts/lib/dispatch-eligibility.js): exit 0 and 3 are both
        // readable, everything else is unreadable.
        const approvalsFor = (id) => readFleetApprovals(process.argv[7], id);
        const optinCtx = { refillSeat, selfOpenedSkipMinutes, optin: { list: optinList, listStatus: optinListStatus, show: (row) => showFor(row.task_id || row.id) }, approvals: (row) => approvalsFor(row.task_id || row.id) };
        const out = [];
        for (const r of rows) {
          if (!r || typeof r !== "object") continue;
          const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
          if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) || excluded.has(id)) continue;
          const history = failures.get(id) || [];
          if (history.length === 2 && history[0] === history[1]) {
            process.stderr.write(`refill: skip task=${id} reason=stuck_repeat_failure:${history[1]}\n`);
            continue;
          }
          // The ONE eligibility verdict, shared with refill-sweep.sh and the classic
          // PICK below (scripts/lib/dispatch-eligibility.js): state_waiting, then
          // state_not_pickable, the 不可派 marker, the typed wait (non-queued rows
          // only — hasWait reads an EMPTIED wait object as no wait), the queue claim,
          // the seat pin, the title classes, then the pick skips. Every exclusion
          // names its condition on stderr — no silent skips.
          const verdict = eligibilityVerdict(r, optinCtx);
          if (!verdict.ok) {
            process.stderr.write(formatSkipLine(id, verdict) + "\n");
            continue;
          }
          const prio = PRIO[String(r.priority)] !== undefined ? PRIO[String(r.priority)] : 99;
          const created = Date.parse(String(r.created_at || ""));
          // task.version is the fleet admit dedup key (free text), NOT a revision:
          // only the revision fields are claim keys — the same derivation
          // seat_queue_rows in refill-sweep.sh uses, so the settled check below
          // reads the same version the sweep reads for this queue row.
          const revision = [r.task?.revision, r.revision].find(v => typeof v === "string" && v !== "") || "";
          out.push({ id, prio, created: Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER, revision, mark: verdict.mark || "" });
        }
        out.sort((a, b) => (a.prio - b.prio) || (a.created - b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        // id<TAB>mark<TAB>revision: mark first (never empty on an ok verdict)
        // so an EMPTY revision cannot collapse into it under IFS=tab read.
        for (const c of out) process.stdout.write(c.id + "\t" + (typeof c.mark === "string" ? c.mark : "") + "\t" + (typeof c.revision === "string" ? c.revision : "") + "\n");
      });' "$EXCLUDE" "${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-sweep-failures.jsonl" "$REFILL_ELIGIBILITY_JS" "$SEAT" "$REFILL_DEFAULTS_JSON" "$REFILL_OPTIN_JS" "$FLEET")"
    if [ $? -ne 0 ]; then
      target_reason="queue_unparseable"
    fi
  fi
  # eligible = candidates that pass the merged-check AND are not already held by any live lease
  # or reservation record (a run in flight — this seat's or another's — is never re-picked; an
  # unconfirmed record blocks too, mirroring lease_try's fail-closed vocabulary) AND whose
  # (ticket, revision) version has not already settled — the same check refill-sweep runs, so a
  # completed/failed version is never re-picked here either. The node pass above prints
  # id<TAB>revision (empty when the row carries no revision; a blank line must stay empty, not
  # shift into the id field — read -r splits on tabs explicitly for that).
  target_eligible_ids=""
  target_marks=""
  if [ -z "$target_reason" ]; then
    while IFS=$'\t' read -r cid _cmark _crev; do
      [ -n "$cid" ] || continue
      target_marks="${target_marks:+$target_marks$'\n'}${cid}"$'\t'"${_cmark:-}"
      if ticket_is_settled "$cid" "$_crev"; then
        echo "refill: skip task=$cid reason=settled" >&2
        continue
      fi
      # Every filter below names its hit on stderr (01MATKAC9X5G9PBB9PMWDXQ44C): a list-marked
      # ticket that is not dispatched is visible with its reason, never silent.
      if target_record_held "$cid"; then
        echo "refill: skip task=$cid reason=record_held" >&2
        continue
      fi
      if ticket_occupies_slot "$cid"; then
        echo "refill: skip task=$cid reason=slot_occupied" >&2
        continue
      fi
      candidate_is_startable "$cid" || continue
      target_eligible_ids="${target_eligible_ids:+$target_eligible_ids }$cid"
    done <<< "$target_candidates"
  fi
  target_eligible=0
  [ -n "$target_eligible_ids" ] && target_eligible="$(printf '%s\n' $target_eligible_ids | grep -c .)"
  # ---- cap -----------------------------------------------------------------------------------------
  target_headroom=$((TARGET - target_active - target_reserved))
  [ "$target_headroom" -lt 0 ] && target_headroom=0
  target_cap=$target_headroom
  [ -n "$SLOTS" ] && [ "$target_cap" -gt "$SLOTS" ] && target_cap="$SLOTS"
  # The local gateway's free slots bound the round too (01MATKAC9X5G9PBB9PMWDXQ44C): a round
  # that would otherwise start something reads the slots ONCE through the ONE slots
  # reader and clamps the cap to the answer. An unreadable read no longer refuses the whole
  # round (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A)): the cap stands on headroom / SLOTS and
  # whether it is really full is decided by the gateway lease at dispatch time — a start made
  # without a forecast is not a start made on a wrong cap. A round already blocked (queue
  # failure, or headroom 0 = at_target) never consults the gateway: nothing would start
  # anyway. An unpinned round with no eligible tickets is the same — no candidate could
  # start, so a failed read must not mask no_eligible as a slot verdict.
  # A PINNED admission still reads: its candidate is the pin, and the queue
  # eligible count never describes it.
  target_free=""
  if [ -z "$target_reason" ] && [ "$target_cap" -gt 0 ] && { [ "$TARGET_PINNED" -eq 1 ] || [ "$target_eligible" -gt 0 ]; }; then
    if ! target_free="$(target_gateway_free)"; then
      echo "refill: gateway free unreadable; proceeding on target cap (lease decides)" >&2
    fi
    case "$target_free" in
      ''|*[!0-9]*) ;; # unreadable: the cap stands as computed; target_free stays ""
      *)
        [ "$target_cap" -gt "$target_free" ] && target_cap="$target_free"
        ;;
    esac
  fi
  if [ -n "$target_reason" ]; then
    : # the reason stands (queue unreadable/unparseable): cap stays 0, started stays 0
  elif [ "$target_cap" -eq 0 ] && [ "$target_headroom" -eq 0 ]; then
    target_reason="at_target"
  elif [ "$target_cap" -eq 0 ] && [ "$target_free" = "0" ]; then
    target_reason="slots_full"
  elif [ "$target_eligible" -eq 0 ]; then
    target_reason="no_eligible"
  else
    target_reason="ok"
  fi
  # Every eligible ticket the round does NOT start names its cause (01MATKAC9X5G9PBB9PMWDXQ44C):
  # a water-level / slot cap that stops short of the eligible list, or a gateway
  # with no free slot. The start loop below
  # prints the over-cap tail (slots_full / cap_exceeded);
  # here the cases that never reach the loop print for EVERY eligible ticket.
  if [ -n "$target_eligible_ids" ] && { [ -n "$target_reason" ] || [ "$target_cap" -lt "$target_eligible" ]; }; then
    case "$target_reason" in
      at_target) for cid in $target_eligible_ids; do echo "refill: skip task=$cid reason=at_target" >&2; done ;;
      slots_full) for cid in $target_eligible_ids; do echo "refill: skip task=$cid reason=slots_full" >&2; done ;;
    esac
  fi
  started_ids=""
  target_census() { # <eligible> <started> <reason>
    local at
    at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    mkdir -p "$(dirname "$CENSUS_JSONL")" 2>/dev/null || true
    node -e '
      const fs = require("fs");
      const [file, at, seat, target, active, reserved, eligible, cap, started, reason] = process.argv.slice(1);
      try { fs.appendFileSync(file, JSON.stringify({ at, seat, target: Number(target), active: Number(active), reserved: Number(reserved), eligible: Number(eligible), cap: Number(cap), started: Number(started), reason }) + "\n"); } catch {}
    ' "$CENSUS_JSONL" "$at" "$SEAT" "$TARGET" "$target_active" "$target_reserved" "$1" "$target_cap" "$2" "$3" 2>/dev/null || true
  }
  # ---- reserve + start -------------------------------------------------------------------------------
  # A start is a detached single-ticket round: the self re-invocation carries --seat (so its
  # admission stamps the seat) and --foreground (in-process ticket-run + the renewal loop). The
  # round reserves each ticket first (a record held by the ROUND's pid, marked reserved: 1,
  # carrying a per-start token), then spawns the start with the token exported. The spawned
  # child is the only process that can consume the reservation (lease_try's reserved branch):
  # it rewrites the record as claimed at 4b and that consuming rewrite is what clears the mark.
  # Until the TTL lapses the unexpired mark is a HOLD (counted as reserved regardless of the
  # rounds dead pid); only once it expires without a consuming start does it become abandoned
  # capacity the next round may reserve over. The census row of THIS round already carried the
  # reservation counts.
  #
  # The PINNED admission (--target N --task <id>, refill-sweep's per-ticket rounds) differs in
  # two ways: the census row is written here (the verdict is known after the loop, and the
  # classic path below must never reach the generic census/report tail), and NOTHING is spawned
  # by the round — it writes the reservation under the same flock, prints the verdict
  # (TARGET_ADMITTED=1 + TARGET_RESERVE_TOKEN=<token>, or TARGET_NOT_STARTED) and exits 0. The
  # CALLER (refill-sweep's starts) spawns the run with the token exported; that spawn's lease_try
  # consumes the reservation (token handoff, same record) and its ticket-run holds the record as
  # the seat's active run.
  if [ "$TARGET_PINNED" -eq 1 ]; then
    pinned_reserve_ok=0
    cid="$TASK_PIN"
    # "ok" is the reason ladder's PASS value (set by the queue round above), never a refusal:
    # the pinned branch admits when the reason is empty OR "ok" and the cap leaves room.
    # An existing live record for the pin (a reservation or lease this round did NOT write)
    # refuses too — the round's own 4b-equivalent gate: never reserve over a held ticket.
    # The same holds/occupancy judgment as the queue filter, named on stderr too: a pinned
    # ticket the list marked yes is never refused silently (01MATKAC9X5G9PBB9PMWDXQ44C).
    pin_refused=0
    if target_record_held "$cid"; then
      echo "refill: skip task=$cid reason=record_held" >&2
      pin_refused=1
    fi
    if [ "$pin_refused" -eq 0 ] && ticket_occupies_slot "$cid"; then
      echo "refill: skip task=$cid reason=slot_occupied" >&2
      pin_refused=1
    fi
    if { [ -n "$target_reason" ] && [ "$target_reason" != "ok" ]; } || [ "$target_cap" -lt 1 ] || [ "$pin_refused" -eq 1 ]; then
      # Refused (at_target / no_eligible / queue failure): the census row below names why and
      # the verdict line is the caller's contract (refill-sweep's starts) — a refusal must be
      # visible on stdout, not only in the census. The round exits 0 right after: the classic
      # path must NOT run behind a refused admission (the census is already written; letting
      # 4b re-admit would double-write the record the round declined to reserve).
      # The refused pin itself names its cause on stderr too (01MATKAC9X5G9PBB9PMWDXQ44C):
      # cap-bound refusals (target_reason ok but cap 0, or a capacity reason) are
      # slots_full / at_target; other refusals keep target_reason.
      if [ "$pin_refused" -eq 0 ]; then
        if [ -n "$target_reason" ] && [ "$target_reason" != "ok" ]; then
          echo "refill: skip task=$cid reason=$target_reason" >&2
        elif [ "$target_headroom" -eq 0 ]; then
          echo "refill: skip task=$cid reason=at_target" >&2
        elif [ "$target_free" = "0" ]; then
          echo "refill: skip task=$cid reason=slots_full" >&2
        else
          echo "refill: skip task=$cid reason=cap_exceeded" >&2
        fi
      fi
      echo "TARGET_NOT_STARTED reason=${target_reason:-cap_zero}"
    else
      token="$(node -e 'process.stdout.write(require("crypto").randomBytes(12).toString("hex"))')"
      if target_reserve "$cid" "$token"; then
        pinned_reserve_ok=1
        # The verdict contract (refill-sweep's starts): ADMITTED means the reservation record
        # is in the store under THIS round's token; the CALLER spawns the run with the token
        # exported (the child's lease_try consumes the reservation), or runs the ticket itself.
        echo "TARGET_ADMITTED=1"
        echo "TARGET_RESERVE_TOKEN=$token"
      else
        echo "dispatch-refill: target reservation failed for task=$cid; not started" >&2
      fi
    fi
    if [ "$pinned_reserve_ok" -eq 1 ]; then
      target_census "$target_eligible" 1 "ok"
    else
      target_census "$target_eligible" 0 "${target_reason:-reservation_failed}"
    fi
    flock -u "$target_fd" 2>/dev/null || true
    exec {target_fd}>&- 2>/dev/null || true
    # The pinned admission NEVER falls through to the classic path: the round already decided
    # (cap, water level, eligibility) and wrote the census row. Both verdicts exit 0 — the
    # caller reads the TARGET_ADMITTED / TARGET_NOT_STARTED line on stdout.
    exit 0
  else
  if [ -z "$target_reason" ] || [ "$target_reason" = "ok" ]; then
    n=0
    for cid in $target_eligible_ids; do
      if [ "$n" -ge "$target_cap" ]; then
        # Over the cap: the ticket is eligible but not started. Name why — the gateway
        # with a smaller free count than the cap, a slot cap, or the water level. (The
        # cap-0 cases print above and never reach here.)
        if [ -n "$SLOTS" ]; then
          if [ "$target_free" != "" ] && [ "$target_cap" -eq "$target_free" ] && [ "$target_cap" -lt "$SLOTS" ] && [ "$target_cap" -lt "$target_headroom" ]; then
            echo "refill: skip task=$cid reason=slots_full" >&2
          elif [ "$target_cap" -lt "$SLOTS" ]; then
            echo "refill: skip task=$cid reason=at_target" >&2
          else
            echo "refill: skip task=$cid reason=cap_exceeded" >&2
          fi
        else
          # No S: cap = min(headroom, F); the binding bound is the gateway (slots_full) or
          # the water level (at_target; a tie between the two reports at_target).
          if [ "$target_free" != "" ] && [ "$target_cap" -eq "$target_free" ] && [ "$target_cap" -lt "$target_headroom" ]; then
            echo "refill: skip task=$cid reason=slots_full" >&2
          else
            echo "refill: skip task=$cid reason=at_target" >&2
          fi
        fi
        continue
      fi
      n=$((n + 1))
      if [ "$DRY_RUN" -eq 1 ]; then
        echo "refill: target dry-run seat=$SEAT task=$cid target=$TARGET active=$target_active reserved=$target_reserved cap=$target_cap"
        started_ids="${started_ids:+$started_ids }$cid"
        target_started=$((target_started + 1))
        continue
      fi
      # The reservation: one node pass writes the record (held by THIS round's pid, reserved: 1,
      # token-bound to the start below). Fail closed: no record, no start, the ticket stays
      # eligible for the next round.
      token="$(node -e 'process.stdout.write(require("crypto").randomBytes(12).toString("hex"))')"
      if ! target_reserve "$cid" "$token"; then
        echo "dispatch-refill: target reservation failed for task=$cid; not started" >&2
        continue
      fi
      target_log="$STATE_DIR_T/refill-sweep/refill-target-$SEAT-$cid.log"
      mkdir -p "$(dirname "$target_log")" 2>/dev/null || true
      # Pass the marker decision eligibility made from the queue row, so the
      # spawned child's final gate does not re-fetch the queue (and fall back
      # to the show row) when that fetch fails or omits the task.
      _cid_mark="$(printf '%s\n' "$target_marks" | awk -F '\t' -v id="$cid" '$1 == id {print $2; exit}')"
      AUTOPILOT_REFILL_MARK="${cid:+$cid:}$_cid_mark" AUTOPILOT_REFILL_CHILD=1 DISPATCH_REFILL_RESERVE_TOKEN="$token" \
        setsid nohup bash "$0" --seat "$SEAT" --task "$cid" --foreground \
        --repo-root "$REPO_ROOT" >"$target_log" 2>&1 </dev/null &
      target_started_pid=$!
      disown 2>/dev/null || true
      started_ids="${started_ids:+$started_ids }$cid"
      target_started=$((target_started + 1))
      # The reservation mark (reserved: 1, the token) STAYS on the record until the spawned
      # start consumes it: lease_try's reserved branch is the ONLY path that admits a token
      # holder, and it is the consuming rewrite (this function's tail) that clears the mark and
      # re-stamps the holder pid — the same handoff the pinned admission's caller (refill-
      # sweep's starts) relies on. Clearing the mark here, before the child's admission, would
      # turn the record into a plain lease held by this round's dead pid: the child would hit
      # the plain branch, see the unexpired lease, and refuse (refill: blocked) — the start
      # would never run. The census honesty the plan wants (a live non-reserved record IS the
      # seat's active count) holds once the child consumes: its record is non-reserved and
      # live under its own pid. A start that dies before consuming leaves an UNEXPIRED reserved
      # record (a HOLD: counted as reserved regardless of the rounds dead pid) until its TTL
      # lapses; only the expired remainder is abandoned capacity the next round may reserve over.
      # The sweep's starts ledger keeps its shape: one row per start, same keys.
      node -e '
        const fs = require("fs");
        const [file, at, seat, task, log, pid] = process.argv.slice(1);
        try { fs.appendFileSync(file, JSON.stringify({ at, seat, task, log, pid: Number(pid) }) + "\n"); } catch {}
      ' "$STATE_DIR_T/refill-sweep-starts.jsonl" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SEAT" "$cid" "$target_log" "$target_started_pid" 2>/dev/null || true
    done
    [ "$target_started" -eq 0 ] && target_reason="start_failed"
  fi
  # ---- census + report ------------------------------------------------------------------------------
  if [ -z "$target_reason" ]; then target_reason="ok"; fi
  target_census "$target_eligible" "$target_started" "$target_reason"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "refill: target dry-run seat=$SEAT target=$TARGET active=$target_active reserved=$target_reserved eligible=$target_eligible cap=$target_cap started=$target_started reason=$target_reason"
  else
    echo "refill: target seat=$SEAT target=$TARGET active=$target_active reserved=$target_reserved eligible=$target_eligible cap=$target_cap started=$target_started reason=$target_reason${started_ids:+ ids=$started_ids}"
  fi
  flock -u "$target_fd" 2>/dev/null || true
  exec {target_fd}>&- 2>/dev/null || true
  exit 0
fi
fi

# ---- pick: --task pins the courier's ticket; otherwise read the seat's queue ---------------------
# --task mode: the courier already chose the ticket. Skip the queue read, the candidate build and
# the walk, and pin pick_id to that id. The eligibility (state open/queued + no typed wait on the
# pinned ticket's OWN show row, then the merged-check) and the claims below still run, so a ticket
# that is in a state other than open/queued, waits, is merged or undecidable is refused (non-0)
# rather than re-dispatched, and no other ticket is ever selected. The per-ticket rule is 機制 5's:
# one waiting ticket is refused on its own row and never suppresses the seat's other tickets.
pinned_refusal() { # <reason> — the pinned-ticket refusal every eligibility failure below shares
  echo "dispatch-refill: pinned task $pick_id: $1; nothing dispatched" >&2
  exit 1
}

if [ -n "$TASK_PIN" ]; then
  pick_id="$TASK_PIN"
  pick_title=""
  # The pinned ticket's OWN state/waiting row (the same eligibility the queue mode's filter applies
  # per row): state must be one of `open`, `queued`, `task_accepted` or `running` and waiting_on
  # must be empty. The two held states are the seat's OWN ticket: a seat that accepted it (or has
  # it running) must be able to refill it itself (fleet 01MA5AK0K3HWX02JVDS3B8V4NF — the pre-fix
  # gate refused every pinned fleet seat the moment its courier accepted the ticket). "No LIVE
  # dispatch holds the ticket" is NOT decided here: it is the existing machinery's job — the
  # per-ticket digest claim below refuses `per-ticket lock held elsewhere` (non-zero, reason), and
  # the admission lease (4b) refuses a live lease (`refill: blocked`) — so a held state with a
  # live dispatch still never double-dispatches. An unreadable show is undecidable and refuses
  # (fail closed, like a failed merged-check): dispatching a lease whose state cannot be read could
  # double-dispatch or ignore a typed wait the courier registered.
  pinned_json="$(timeout 20 "$FLEET" task show "$pick_id" --json 2>/dev/null)" || pinned_json=""
  # Automatic --task pins (adapter, spawned starts) pass the opt-in / go-approval /
  # live-service gate; only --task + --manual skips it. The gate runs before the
  # state verdict so an unmarked pin is refused with its own reason.
  if [ "$MANUAL" -eq 0 ]; then
    case "${AUTOPILOT_REFILL_MARK:-}" in "$pick_id":*) _pin_qr="" ;; *) _pin_qr="$(queue_row_for_id "$pick_id")" ;; esac
    _pin_gate="$(refill_optin_gate "$pick_id" "$pinned_json" "$_pin_qr" "${AUTOPILOT_REFILL_MARK:-}")"
    if [ "$_pin_gate" != "ok" ]; then
      pinned_refusal "auto-refill refusal: reason=$_pin_gate"
    fi
  fi
  pinned_verdict="$(printf '%s' "$pinned_json" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const start = s.indexOf("{"); const end = s.lastIndexOf("}");
      if (start === -1 || end <= start) { process.stdout.write("unreadable"); process.exit(0); }
      let j; try { j = JSON.parse(s.slice(start, end + 1)); } catch { process.stdout.write("unreadable"); process.exit(0); }
      const task = j && j.task && typeof j.task === "object" ? j.task : j;
      if (!task || typeof task !== "object") { process.stdout.write("unreadable"); process.exit(0); }
      const state = String(task.state || "");
      // open, queued, task_accepted and running are refillable in pinned mode: the hub parks
      // freshly dispatched tickets in `queued`, and task_accepted/running are the seats OWN
      // ticket — a seat whose courier accepted the ticket must be able to refill it itself
      // (fleet 01MA5AK0K3HWX02JVDS3B8V4NF). A LIVE dispatch on a held-state ticket is still
      // refused by the existing machinery downstream: the per-ticket digest claim refuses
      // "per-ticket lock held elsewhere" (non-zero), the admission lease refuses "refill:
      // blocked". The typed-wait check below is unchanged.
      if (state !== "open" && state !== "queued" && state !== "task_accepted" && state !== "running") { process.stdout.write("state=" + (state || "unknown")); process.exit(0); }
      try {
        const { pinnedToOtherSeat } = require(process.argv[1]);
        if (typeof pinnedToOtherSeat !== "function") throw new Error("dispatch-skip: pinnedToOtherSeat missing");
        if (pinnedToOtherSeat(task, process.argv[2])) { process.stdout.write("pinned_to_other_seat"); process.exit(0); }
      } catch {
        // The seat guard must EVALUATE: a missing/unloadable module (or a broken one) is not an
        // empty guard — an unavailable guard makes this pin undecidable, and the pin refuses
        // (fail closed: never dispatch a ticket whose seat pinning cannot be read).
        process.stdout.write("guard_unreadable"); process.exit(0);
      }
      const waiting = task.waiting_on;
      const raw = waiting && typeof waiting === "object" ? waiting.raw : waiting;
      if (raw !== null && raw !== undefined && String(raw).trim() !== "") { process.stdout.write("typed_wait"); process.exit(0); }
      process.stdout.write("ok");
    });' "$SELF_DIR/lib/dispatch-skip.js" "$SEAT" 2>/dev/null)" || pinned_verdict="unreadable"
  case "$pinned_verdict" in
    ok) : ;;
    unreadable) pinned_refusal "state unreadable (fail closed)" ;;
    guard_unreadable) pinned_refusal "seat guard (dispatch-skip.js) unavailable; pin eligibility undecidable (fail closed)" ;;
    typed_wait) pinned_refusal "carries a typed wait (waiting_on non-empty); only open tickets without a wait are refillable" ;;
    pinned_to_other_seat) echo "refill: skip task=$pick_id reason=pinned_to_other_seat" >&2; pinned_refusal "pinned_to_other_seat" ;;
    *) pinned_refusal "state not dispatchable ($pinned_verdict)" ;;
  esac
  # PINNED_PICK_SKIP: same size_requires_plan / self_opened_recent rules as queue PICK,
  # read from the show row already fetched above. Refuse with the same reason= line.
  pinned_skip="$(refill_pick_skip_from_show "$pinned_json")" || pinned_skip="unreadable"
  case "$pinned_skip" in
    ok) : ;;
    size_requires_plan:*)
      echo "refill: skip task=$pick_id reason=size_requires_plan size=${pinned_skip#size_requires_plan:}" >&2
      pinned_refusal "size_requires_plan size=${pinned_skip#size_requires_plan:}"
      ;;
    self_opened_recent:*)
      echo "refill: skip task=$pick_id reason=self_opened_recent age_min=${pinned_skip#self_opened_recent:}" >&2
      pinned_refusal "self_opened_recent age_min=${pinned_skip#self_opened_recent:}"
      ;;
    defaults_unreadable) pinned_refusal "refill defaults unreadable; pin eligibility undecidable (fail closed)" ;;
    pick_skip_unreadable) pinned_refusal "pick skip (refill-pick-skip.js) unavailable; pin eligibility undecidable (fail closed)" ;;
    *) pinned_refusal "pick skip unreadable (fail closed)" ;;
  esac
  # The "already in flight" gates get their OWN refusal reason on the pinned path (the relay
  # must see WHY the leased ticket was not dispatched — a generic merged-check refusal would
  # name the wrong cause). The same gates re-run inside candidate_is_startable below; on a hit
  # the explicit refusal above has already exited, so the re-run only pays for the clean case.
  # An UNDECIDABLE in-flight check (git failed/timed out, or the live-run scan unreadable)
  # refuses too — fail closed, the same way the merged-check refusal below treats its own
  # undecidability.
  ib="$(in_flight_branch "$pick_id")"; ibrc=$?
  if [ "$ibrc" -eq 0 ]; then
    pinned_refusal "already_in_flight_branch=$ib (a branch ahead of origin/develop carries the Fleet-Task trailer; not re-dispatched)"
  elif [ "$ibrc" -ge 2 ]; then
    pinned_refusal "in_flight_check_unreadable (the in-flight git check failed or timed out; fail closed, not re-dispatched)"
  fi
  lr="$(live_running_run "$pick_id")"; lrrc=$?
  if [ "$lrrc" -eq 0 ]; then
    pinned_refusal "already_running_run=$lr (a same-ticket run is still alive; not re-dispatched)"
  elif [ "$lrrc" -ne 1 ]; then
    pinned_refusal "in_flight_check_unreadable (the live-run scan failed; fail closed, not re-dispatched)"
  fi
  if np="$(noop_equivalent_holds "$pick_id")"; then
    pinned_refusal "last dispatch result was no_op ($np); re-dispatch stopped"
  fi
  if bd="$(branch_delivered_holds "$pick_id")"; then
    pinned_refusal "last auto-refill run ended branch_delivered ($bd); the branch is unreviewed and unmerged — land it via ticket-run --from-branch, not a fresh impl dispatch"
  fi
  # The pinned path already read this ticket's show above, so the merged-check sees the
  # ticket's own record too (01MB427QRVKEHJ0GDN8M23Z174) at no extra fleet cost.
  if ! candidate_is_startable "$pick_id" "$pinned_json"; then
    pinned_refusal "is not startable (merged or undecidable)"
  fi
else

# ---- 1. the seat's queue -------------------------------------------------------------------------
# The contract flag first; the shipped form when the CLI does not know it. Both must print one
# JSON array on stdout; anything else is NOT a queue: exit 3.
json_is_array() {
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try { const j = JSON.parse(s); process.exit(Array.isArray(j) ? 0 : 1); } catch { process.exit(1); }
    });'
}

queue_json=""
if list_out="$(timeout 20 "$FLEET" task list --assignee "$SEAT" --json 2>/dev/null)" && json_is_array "$list_out"; then
  queue_json="$list_out"
elif list_out="$(timeout 20 "$FLEET" tasks --assignee "$SEAT" --json 2>/dev/null)" && json_is_array "$list_out"; then
  queue_json="$list_out"
else
  echo "dispatch-refill: fleet queue unreadable (no JSON array); nothing dispatched" >&2
  exit 3
fi

# ---- 2. candidates -----------------------------------------------------------------------------------
# One node pass: filter, sort, print "<id>\t<title>" per line. The merged-check runs per
# candidate in bash (check-fleet-task-merged.js has its own exit vocabulary), so node stays
# out of that loop.
candidates="$(printf '%s' "$queue_json" | node -e '
  let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
    let rows;
    try { rows = JSON.parse(s); } catch { process.exit(1); }
    if (!Array.isArray(rows)) process.exit(1);
    const PRIO = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };
    const excluded = new Set(process.argv[1].split(","));
    const failures = new Map();
    try {
      for (const line of require("fs").readFileSync(process.argv[2], "utf8").split("\n")) {
        try { const r = JSON.parse(line); if (r.task && r.reason) { const a = failures.get(r.task) || []; a.push(r.reason); failures.set(r.task, a.slice(-2)); } } catch {}
      }
    } catch {}
    let eligibilityVerdict = null;
    let formatSkipLine = null;
    let readFleetApprovals = null;
    try {
      const eligMod = require(process.argv[3]);
      eligibilityVerdict = eligMod.eligibilityVerdict;
      formatSkipLine = eligMod.formatSkipLine;
      readFleetApprovals = eligMod.readFleetApprovals;
      if (typeof eligibilityVerdict !== "function") eligibilityVerdict = null;
      if (typeof formatSkipLine !== "function") formatSkipLine = null;
      if (typeof readFleetApprovals !== "function") readFleetApprovals = null;
    } catch { eligibilityVerdict = null; formatSkipLine = null; readFleetApprovals = null; }
    if (!eligibilityVerdict || !formatSkipLine) {
      // The eligibility verdict could not be loaded: pickability is undecidable,
      // and an undecidable verdict must not make ANY ticket eligible (fail closed).
      process.stderr.write("dispatch-refill: eligibility verdict (dispatch-eligibility.js) unavailable; queue not dispatched\n");
      process.exit(2);
    }
    // No shared reader (an older module copy): unreadable, never a local re-implementation.
    if (!readFleetApprovals) readFleetApprovals = () => ({ status: "unreadable" });
    const refillSeat = process.argv[4] || "";
    let selfOpenedSkipMinutes = NaN;
    try {
      const defs = JSON.parse(require("fs").readFileSync(process.argv[5], "utf8"));
      selfOpenedSkipMinutes = Number(defs.self_opened_skip_minutes);
    } catch {}
    if (!Number.isFinite(selfOpenedSkipMinutes) || selfOpenedSkipMinutes < 0) {
      process.stderr.write("dispatch-refill: refill defaults unreadable; queue not dispatched\n");
      process.exit(2);
    }

    const { spawnSync } = require("child_process");
    let optinList = new Map();
      let optinListStatus = "ok";
    try {
      const optinMod = require(process.argv[6]);
      const _lr = optinMod.readRefillOkList(optinMod.refillOkFilePath()); optinList = _lr.map; optinListStatus = _lr.status || "ok";
    } catch {}
    const showFor = (id) => {
      const r = spawnSync(process.argv[7], ["task", "show", id, "--json"], { encoding: "utf8", timeout: 20000 });
      if (r.status !== 0 || !r.stdout) return null;
      const start = r.stdout.indexOf("{"); const end = r.stdout.lastIndexOf("}");
      if (start === -1 || end <= start) return null;
      try { const mod = require(process.argv[6]); return typeof mod.normalizeShowRow === "function" ? mod.normalizeShowRow(JSON.parse(r.stdout.slice(start, end + 1))) : null; } catch { return null; }
    };
    // The ONE approvals reader, shared with the --target round above and the bash
    // fleet_approvals_row (scripts/lib/dispatch-eligibility.js): exit 0 and 3 are both
    // readable, everything else is unreadable.
    const approvalsFor = (id) => readFleetApprovals(process.argv[7], id);
    const optinCtx = { refillSeat, selfOpenedSkipMinutes, optin: { list: optinList, listStatus: optinListStatus, show: (row) => showFor(row.task_id || row.id) }, approvals: (row) => approvalsFor(row.task_id || row.id) };
    const out = [];
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const id = typeof r.task_id === "string" ? r.task_id : (typeof r.id === "string" ? r.id : "");
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) || excluded.has(id)) continue;
      const history = failures.get(id) || [];
      if (history.length === 2 && history[0] === history[1]) {
        process.stderr.write(`refill: skip task=${id} reason=stuck_repeat_failure:${history[1]}\n`);
        continue;
      }
      // The ONE eligibility verdict, shared with the --target round and
      // refill-sweep.sh (scripts/lib/dispatch-eligibility.js): state_waiting, then
      // state_not_pickable, the 不可派 marker, the typed wait (non-queued rows only),
      // the queue claim, the seat pin, the title classes, then the pick skips.
      const verdict = eligibilityVerdict(r, optinCtx);
      if (!verdict.ok) {
        if (verdict.reason !== "state_not_pickable") process.stderr.write(formatSkipLine(id, verdict) + "\n");
        continue;
      }
      const prio = PRIO[String(r.priority)] !== undefined ? PRIO[String(r.priority)] : 99;
      const created = Date.parse(String(r.created_at || ""));
      out.push({ id, prio, created: Number.isFinite(created) ? created : Number.MAX_SAFE_INTEGER, title: String(r.title || "").split("\n")[0].slice(0, 120) });
    }
    out.sort((a, b) => (a.prio - b.prio) || (a.created - b.created) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const c of out) process.stdout.write(c.id + "\t" + c.title + "\n");
  });' "$EXCLUDE" "${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-sweep-failures.jsonl" "$REFILL_ELIGIBILITY_JS" "$SEAT" "$REFILL_DEFAULTS_JSON" "$REFILL_OPTIN_JS" "$FLEET")" || { echo "dispatch-refill: queue rows unparseable; nothing dispatched" >&2; exit 3; }

# ---- 3. pick ----------------------------------------------------------------------------------------
# First candidate whose Fleet-Task trailer is NOT yet on origin/develop. A checker failure
# (rc 1: git failed / ref missing) skips the candidate — fail closed, never re-dispatch work
# that may already be merged. rc 3 = merged, rc 0 = clear. The claim walk below reuses this
# same helper, so both halves of the script agree on what "startable" means.
pick_id="" ; pick_title=""
while IFS=$'\t' read -r cid ctitle; do
  [ -n "$cid" ] || continue
  candidate_is_startable "$cid" && { pick_id="$cid"; pick_title="$ctitle"; break; }
done <<< "$candidates"

  if [ -z "$pick_id" ]; then
    echo "refill: none"
    exit 0
  fi
fi

# ---- 3b. the pre-claim classification (refill-unification step 3, 釘住輸入) -------------------------------
# ONE classifier call per refill, joined by task id, AFTER the pick and BEFORE any claim. The
# decision decides what this refill does with the picked ticket:
#   disabled  the current path is untouched (no pin, no engine_req, the default seat);
#   candidate the spec PINS the inputs: brief = spec.brief, base = spec.base, approved_sha on,
#             engine = spec.engine_req (else the ticket body's 「引擎需求：…」 line);
#   triage    hold: no dispatch, no claim — the ticket is not classified yet;
#   route     no dispatch: only the route + spec.consumer_owner are logged (non-implementation);
#   invalid   hold and report the error (non-zero exit, timeout, invalid JSON); the ticket text
#             is NEVER substituted for a classification.
# AUTOPILOT_REFILL_CLASSIFY unset → this whole block is skipped: the current path runs exactly
# as before. The decision is read before the claims, so triage/hold/route/invalid touch nothing
# (no lock taken, no lease written) — a hold must never consume the slot cap.
# classify_decision <ticket> — prints the one JSON line on stdout; rc 0 = the classifier answered
# (any action), rc 1 = the classifier could not be run or answered invalidly (hold + report).
classify_decision() { # <ticket>
  local cmd="$1" ticket="$2" out rc
  out="$(timeout "$CLASSIFY_TIMEOUT_SECS" bash -c "$cmd --seat \"\$1\" --task \"\$2\"" bash "$SEAT" "$ticket" 2>/dev/null)"
  rc=$?
  [ "$rc" -eq 0 ] || return 1
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try { const j = JSON.parse(s); if (j && typeof j === "object" && typeof j.action === "string") process.stdout.write(JSON.stringify(j)); else process.exit(1); }
      catch { process.exit(1); }
    });' || return 1
  return 0
}

if [ -n "$CLASSIFY_CMD" ]; then
  classify_cmd="$CLASSIFY_CMD"
  [ -n "$REFILL_CLASSIFY_CMD_OVERRIDE" ] && classify_cmd="$REFILL_CLASSIFY_CMD_OVERRIDE"
  classify_json="$(classify_decision "$classify_cmd" "$pick_id")"; classify_rc=$?
  if [ "$classify_rc" -ne 0 ]; then
    # Invalid: hold and report. Nothing is dispatched, claimed or leased; the ticket stays open
    # for the next round (a hold is not a failure of the ticket — the classifier is unavailable).
    echo "dispatch-refill: classifier unavailable for task=$pick_id; hold, nothing dispatched" >&2
    exit 1
  fi
  classify_action="$(printf '%s' "$classify_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).action||""))}catch{process.stdout.write("")}});')"
  case "$classify_action" in
    disabled)
      # FLEET_REFILL_SEAT unset or unequal to this seat: the current path, untouched.
      : ;;
    triage)
      # No classification: hold — neither dispatch nor claim. The ticket stays open.
      echo "refill: hold task=$pick_id (triage: no classification; nothing dispatched, nothing claimed)"
      exit 0 ;;
    route)
      # Non-implementation class: no dispatch. Record the route + consumer owner, then end.
      route_info="$(printf '%s' "$classify_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{const sp=JSON.parse(s).spec||{};process.stdout.write(String(sp.route||"")+"\t"+String(sp.consumer_owner||""))}catch{process.stdout.write("\t")}});')"
      IFS=$'\t' read -r route_name route_owner <<< "$route_info"
      echo "refill: route task=$pick_id route=${route_name:-<none>} consumer_owner=${route_owner:-<none>} (not dispatched)"
      exit 0 ;;
    candidate)
      # A launch candidate: the spec pins the inputs this dispatch rides.
      spec_json="$(printf '%s' "$classify_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{process.stdout.write(JSON.stringify(JSON.parse(s).spec||{}))}catch{process.stdout.write("{}")}});')"
      spec_brief="$(printf '%s' "$spec_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).brief||""))}catch{process.stdout.write("")}});')"
      spec_base="$(printf '%s' "$spec_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).base||""))}catch{process.stdout.write("")}});')"
      spec_sha="$(printf '%s' "$spec_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{const v=JSON.parse(s).approved_sha;process.stdout.write(v==null?"":String(v))}catch{process.stdout.write("")}});')"
      spec_engine_req="$(printf '%s' "$spec_json" | node -e 'let s="";process.stdin.on("data",d=>{s+=d});process.stdin.on("end",()=>{try{const v=JSON.parse(s).engine_req;process.stdout.write(v==null?"":String(v))}catch{process.stdout.write("")}});')"
      REFILL_PIN_BRIEF="$spec_brief"
      REFILL_PIN_BASE="$spec_base"
      REFILL_PIN_SHA="$spec_sha"
      REFILL_ENGINE_REQ="$spec_engine_req"
      ;;
    *)
      # An unknown action is invalid: hold and report (never guess an action).
      echo "dispatch-refill: classifier returned unknown action '$classify_action' for task=$pick_id; hold, nothing dispatched" >&2
      exit 1 ;;
  esac
fi

# ---- 3c. the engine decision --------------------------------------------------------------------------
# The step-3 engine decision (spec.engine_req 優先，內文「引擎需求：…」次之) runs ONLY when the
# classifier said `candidate`. Every other path — AUTOPILOT_REFILL_CLASSIFY unset, or the
# classifier's action `disabled` — keeps the pre-step-3 gate: the local-only resolve below, no
# parse of the ticket body's 「引擎需求：…」 line, and `reason=no_local_engine` when no local
# engine answers. A seat that has not opted into the classifier must never have a remote engine
# dispatched on its path, and must never be blocked engine_unavailable by a body parse it never
# opted into.
engine_blocked() { # <reason> — the engine_unavailable block every named-engine failure shares
  echo "dispatch-refill: task=$pick_id blocked reason=$1 model_calls=0; nothing dispatched" >&2
  exit 1
}
# engine_req_of <text> — the first 「引擎需求：…」 line's value (the rest of that line, trimmed).
engine_req_of() {
  printf '%s' "$1" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      const m = s.match(/引擎需求[：:][ \t]*(\S+)/);
      process.stdout.write(m ? m[1] : "");
    });'
}
if [ "${classify_action:-}" = "candidate" ]; then
  # The order of decision is fixed: spec.engine_req first; with no engine_req, the ticket body's
  # 「引擎需求：…」 line; with neither, the default seat (resolve-dispatch, local-first as the
  # resolver decides). A NAMED engine that resolve-dispatch cannot resolve is engine_unavailable:
  # blocked with model_calls=0, exit 1 — NEVER substituted with the local engine.
  # The body's engine line is read from the ticket's OWN show row (the same row the brief reads);
  # an unreadable body simply has no engine line and falls to the default.
  if [ -n "$REFILL_ENGINE_REQ" ]; then
    # spec.engine_req wins.
    engine_name="$REFILL_ENGINE_REQ"
  else
    # No engine_req: the ticket body's 「引擎需求：…」 line, read from the ticket's OWN show row.
    # An unreadable body simply has no engine line and falls to the default seat.
    engine_body="$(timeout 20 "$FLEET" task show "$pick_id" --json 2>/dev/null | node -e '
      let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
        let j; try { j = JSON.parse(s); } catch { process.exit(0); }
        if (!j || typeof j !== "object") process.exit(0);
        process.stdout.write(String(j.body || ""));
      });' 2>/dev/null)" || engine_body=""
    engine_name="$(engine_req_of "$engine_body")"
  fi
  if [ -n "$engine_name" ]; then
    if resolve_engine "$engine_name"; then
      : # the named seat resolved; impl_* now name it
    else
      engine_blocked "engine_unavailable"
    fi
  else
    # No engine_req: the default seat. The local-only filter is gone; any runner the resolver
    # names rides. A resolver failure keeps the pre-existing handling.
    if ! resolve_default_engine; then
      if [ -n "$TASK_PIN" ]; then
        echo "dispatch-refill: pinned task $TASK_PIN: no engine available; nothing dispatched" >&2
        exit 1
      fi
      echo 'refill: none reason=no_engine'
      exit 0
    fi
  fi
else
  # The unset/disabled path: the pre-step-3 local-only gate, verbatim. No body parse, no named
  # engine — a resolver answer that is not a local engine is refused exactly as before, and the
  # refusal keeps the pre-existing reason vocabulary (pinned: exit 1; queue: no_local_engine).
  route="$(timeout 60 bash "${DISPATCH_REFILL_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}" --role implementer 2>/dev/null)" || route=""
  route_fields="$(node -e '
    try {
      const r=JSON.parse(process.argv[1]), runner=String(r.runner||""), model=String(r.model||""), endpoint=String(r.endpoint||"");
      const gate=require(process.argv[2]);
      let localEndpoint=false;
      if (endpoint) {
        const resolved=gate.resolveEndpoint(endpoint, process.env);
        const host=gate.hostOf((resolved && resolved.base_url) || endpoint);
        localEndpoint=!!host && (gate.isLocalHost(host, process.env) || gate.isRosterLanHost(host));
      }
      const isLocal = endpoint ? localEndpoint : /^(local|qwen|qwen4)$/i.test(runner);
      if (!runner || !model || !isLocal) process.exit(1);
      if ([runner,model,endpoint].some(s=>/[\t\r\n]/.test(s))) process.exit(1);
      console.log([runner,model,endpoint].join("\t"));
    } catch { process.exit(1); }
  ' "$route" "$SELF_DIR/lib/cn-model-dispatch-gate.js")" || {
    if [ -n "$TASK_PIN" ]; then
      # Pinned (courier-lease) mode: the leased ticket was NOT dispatched. Return non-zero with a
      # reason so the relay reports child end error — a zero here would make the relay report ok
      # for an undispatched lease. Ordinary queue mode keeps its `refill: none` behavior.
      echo "dispatch-refill: pinned task $TASK_PIN: no local engine available; nothing dispatched" >&2
      exit 1
    fi
    echo 'refill: none reason=no_local_engine'
    exit 0
  }
  IFS=$'\t' read -r impl_runner impl_model impl_endpoint <<< "$route_fields"
fi

# ---- 4. claims --------------------------------------------------------------------------------------
# The shipped lock family: `fleet lock acquire <name> [--ttl ...]` / `fleet lock release <name>`.
# `fleet claim` is not a shipped subcommand; calling it would fail every acquire.
#
# A failed acquire has two very different meanings and they must not be conflated:
#   - the name is already held (the CLI answered and refused) → busy, move on;
#   - the CLI could not answer at all (no `lock` subcommand, unreadable hub, crash) → a real
#     error, exit non-zero. Reading that as "busy" would print `refill: slots full` on every
#     later refill and silently stop auto-refill, which is exactly what the old `fleet claim`
#     calls did.
#
# Held vs. broken is decided on the CLI's OWN answer, never on its exit code: the shipped CLI
# exits 1 for a busy name, for a bad --ttl AND for an unknown subcommand alike, so rc alone would
# read a missing `lock` family as "both slots full" — the silent no-op this whole section removes.
# The lock family's own verdict is a line on stdout (`acquired: <name> ...`); a usage dump is on
# stderr and carries no `acquired:`. So: acquired → 0; a refusal that names the lock family → 1
# (busy); anything else (no `lock` subcommand, unusable answer) → 2, a hard error.
#
# The stderr capture file is made ONCE, before any hold is taken: a helper that called mktemp per
# acquire would itself fail on the mktemp-exhausted path this section must survive, and would
# leave a file behind on every exit.
LOCK_ERR_FILE="$(mktemp "$SCRATCH_ROOT/dispatch-refill-lockerr-XXXXXX")" 2>/dev/null || LOCK_ERR_FILE=""
# Cover every exit from here, including slots-full and lock-unusable before any hold is taken.
# Replaced by release_all_claims once a slot is claimed; that function still rms this file.
cleanup_lockerr_scratch() {
  [ -n "${LOCK_ERR_FILE:-}" ] && rm -f -- "$LOCK_ERR_FILE"
  return 0
}
trap cleanup_lockerr_scratch EXIT

lock_acquire() { # <name> <ttl> — rc 0 acquired, 1 already held, 2 CLI unusable
  local out rc
  if [ -n "$LOCK_ERR_FILE" ]; then
    out="$(timeout 10 "$FLEET" lock acquire "$1" --ttl "$2" 2>"$LOCK_ERR_FILE")"; rc=$?
  else
    # No scratch file: fall back to merging stderr into what we read. A usage dump still carries
    # no `acquired:`, so the acquired case is unaffected; the busy/unknown split degrades to
    # "not acquired", which the caller already treats as a hard error.
    out="$(timeout 10 "$FLEET" lock acquire "$1" --ttl "$2" 2>&1)"; rc=$?
  fi
  # The CLI prints its `fleet lock: ...` banner BEFORE the hub call, so a banner on stderr does
  # not prove the answer is complete: a hung acquire killed by the timeout (rc 124) carries the
  # banner AND timed out. Reading that as busy would exit 0 with `refill: slots full` and
  # silently stop auto-refill. rc 124 is an unusable answer: decide on the rc first.
  if [ "$rc" -eq 124 ]; then return 2; fi
  case "$out" in
    "acquired:"*) return 0 ;;
  esac
  # Busy only on a held refusal: any other lock-family error (usage, auth, unreachable hub)
  # is a hard error, or the refill would print `slots full` and stop silently.
  if [ -n "$LOCK_ERR_FILE" ] && grep -q 'held' "$LOCK_ERR_FILE" 2>/dev/null; then
    return 1                                      # the lock family refused: already held (busy)
  fi
  return 2                                        # unknown subcommand / unusable answer: hard error
}

lock_release() { # <name> — best effort; a failure here is reported, never fatal
  local out
  # Read stdout only: the real CLI puts `released: <name>` there and its courier/hub notes on
  # stderr, so merging the two would make a successful release look like a failure.
  out="$(timeout 10 "$FLEET" lock release "$1" 2>/dev/null)"
  case "$out" in
    "released:"*) return 0 ;;
  esac
  echo "dispatch-refill: warning: could not release lock $1; the --ttl expires it" >&2
  return 1
}

# Global cap N first: digest-slot:1, else digest-slot:2, ... digest-slot:N; all held → slots full.
# The cap counts EXTERNAL workers too: a seat whose refill dispatches were started elsewhere
# (another session, a courier handoff) still holds digest-slot:K locks through the same fleet
# hub, so this walk sees them as held and this call starts nothing while the cap is full. The
# walk deliberately stays 8 wide — the digest-slot fleet-lock bound (SLOTS /
# AUTOPILOT_REFILL_SLOTS / --slots), a separate bound from the local start bound: how many
# local starts may be in flight is bounded by the LOCAL GATEWAY's free slots (the --target
# round reads them through scripts/lib/local-impl-slot.js), not by a hardcoded local count
# (01MATKAC9X5G9PBB9PMWDXQ44C removed the former LOCAL_START_CAP lease-census gate).
claim_slot=""
slot_k=0
while [ "$slot_k" -lt "$SLOTS" ]; do
  slot_k=$((slot_k + 1))
  slot_name="digest-slot:$slot_k"
  lock_acquire "$slot_name" "$LOCK_TTL_SECS"; slot_rc=$?
  case "$slot_rc" in
    0) claim_slot="$slot_name"; break ;;
    1) continue ;;                              # already held: try the next slot
    *) echo "dispatch-refill: fleet lock unusable (\`lock acquire $slot_name\` rc $slot_rc); nothing dispatched" >&2; exit 1 ;;
  esac
done
if [ -z "$claim_slot" ]; then
  if [ -n "$TASK_PIN" ]; then
    echo "dispatch-refill: slots full; cannot dispatch pinned task $pick_id" >&2
    exit 1
  fi
  echo "refill: slots full"
  exit 0
fi

# Every hold this process takes is released on every exit path from here on. Without the trap
# the mktemp failures below would exit 1 while the slot and the ticket are still held, and one
# leaked slot permanently cuts the cap of N. The child's own trap takes over after dispatch.
release_all_claims() {
  [ -n "${claim_slot:-}" ] && lock_release "$claim_slot"
  [ -n "${claim_ticket:-}" ] && lock_release "digest:$claim_ticket"
  [ -n "${lease_owned:-}" ] && lease_release "$lease_owned" recovery
  [ -n "${LOCK_ERR_FILE:-}" ] && rm -f "$LOCK_ERR_FILE"
  # Brief is allocated after this trap is armed and before fg_cleanup / the wrapper trap.
  # Parent exits in that window (runs-dir mkdir, old-output rm, failed detach) must not leak it.
  # After a verified detach the parent disarms this trap so the wrapper still owns the brief.
  [ -n "${brief_file:-}" ] && rm -f -- "$brief_file"
  # The bg marker dir (fresh_session_mode_dir) is removed by the generated wrapper's cleanup
  # after detach; a parent exit before the detach must not leak it.
  [ -n "${bg_mode_dir:-}" ] && [ -d "$bg_mode_dir" ] && rm -rf "$bg_mode_dir"
  return 0
}
claim_ticket=""
trap release_all_claims EXIT

# Per-ticket hold: the pick first; a failed claim walks the remaining candidates.
# The walk re-runs the merged-check on every candidate it considers: the pick was already
# verified, but the OTHER candidates were not, so claiming the first one that happens to be
# free would re-dispatch merged work and drop the fail-closed rule.
# A CLI that cannot answer (rc 2) is a hard error here too: walking on would end in a quiet
# `refill: none`, the same silent no-op the slot path rejects.
ticket_rc=0
lock_acquire "digest:$pick_id" "$LOCK_TTL_SECS"; ticket_rc=$?
case "$ticket_rc" in
  0) claim_ticket="$pick_id" ;;
  2) echo "dispatch-refill: fleet lock unusable (\`lock acquire digest:$pick_id\`); nothing dispatched" >&2; exit 1 ;;
esac
if [ -z "$claim_ticket" ]; then
  if [ -n "$TASK_PIN" ]; then
    # The pinned ticket's per-ticket lock is held elsewhere: it is already being dispatched. In
    # pinned mode this call must REFUSE the leased ticket (non-zero, with a reason) so the relay
    # reports child end error — never ok for an undispatched lease (never re-selects a
    # different ticket, never walks a candidate list). The reason names the ticket's state too:
    # for a held-state pin (task_accepted/running) it is the live dispatch that holds the ticket
    # lock, which is exactly why the widened pinned gate may admit those states at all.
    echo "dispatch-refill: pinned task $pick_id: per-ticket lock held elsewhere; nothing dispatched" >&2
    exit 1                                                # the EXIT trap releases the slot
  fi
  while IFS=$'\t' read -r cid _ctitle; do
    [ -n "$cid" ] || continue
    [ "$cid" = "$pick_id" ] && continue
    candidate_is_startable "$cid" || continue          # merged (3) or undecidable (1): skip
    lock_acquire "digest:$cid" "$LOCK_TTL_SECS"; ticket_rc=$?
    case "$ticket_rc" in
      0) claim_ticket="$cid"; break ;;
      2) echo "dispatch-refill: fleet lock unusable (\`lock acquire digest:$cid\`); nothing dispatched" >&2; exit 1 ;;
    esac
  done <<< "$candidates"
fi

if [ -z "$claim_ticket" ]; then
  echo "refill: none"
  exit 0                                                # the EXIT trap releases the slot
fi

# The claim walked past the merged-check pick: recompute the derived fields for the new id.
if [ "$claim_ticket" != "$pick_id" ]; then
  pick_id="$claim_ticket"
  pick_title=""
fi

# ---- 4a. single-shot gateway admission: a classic --task / queue-pick start reads the local
# gateway's free slots once, before the lease. The --target round already clamps to them, and a
# child carrying DISPATCH_REFILL_RESERVE_TOKEN is already inside that round's admission, so
# neither re-reads. --manual is a human dispatch and --dry-run starts nothing: both skip.
# 0 free = slots_full: exit 0, nothing started. Unreadable no longer blocks the start
# (PM ruling 01MB32HSAFDVT5KP5W6M9Y79KF (A)): it proceeds to the admission lease, where the
# gateway lease is the real gate.
if [ -z "$TARGET" ] && [ -z "${DISPATCH_REFILL_RESERVE_TOKEN:-}" ] && [ "$MANUAL" -ne 1 ] && [ "$DRY_RUN" -ne 1 ]; then
  _single_free="$(target_gateway_free)" || _single_free=""
  case "$_single_free" in
    ''|*[!0-9]*) echo "refill: gateway free unreadable; proceeding to lease admission" >&2 ;;
    0) echo "refill: slots_full"; exit 0 ;;
  esac
  unset _single_free
fi

# ---- 4b. the admission lease: the ONE gate every refill entry passes through ----------------------
# Runs on the FINAL ticket (pick or walked claim), before anything is started. A ticket whose
# lease has not expired is refused REGARDLESS of the holder pid: one blocked row, exit 0, nothing
# started (refill-unification step 2 — the second concurrent admission of the same ticket never
# reaches ticket-run). An expired lease whose pid is confirmed gone is taken over with the
# ORIGINAL attempt_id. The gate sits AFTER the fleet locks so a refused admission releases them
# through the same EXIT trap as every other early exit.
mkdir -p "$LEASE_DIR" || { echo "dispatch-refill: lease store unavailable" >&2; exit 1; }
exec {admission_fd}>"$LEASE_DIR/.admission.lock" || exit 1
flock -w 60 "$admission_fd" || { echo "dispatch-refill: admission lock unavailable" >&2; exit 1; }
lease_attempt="$(lease_try "$pick_id")"; lease_rc=$?
case "$lease_rc" in
  0) lease_owned="$pick_id" ;;
  1) echo "refill: blocked task=$pick_id (lease held; admission refused, nothing started)"
     exit 0 ;;
  *) echo "dispatch-refill: lease store unreadable ($LEASE_DIR); nothing dispatched" >&2
     exit 1 ;;
esac

# (01MATKAC9X5G9PBB9PMWDXQ44C removed the LOCAL_START_CAP lease-census gate here: the number
# of in-flight local starts is bounded by the local gateway's free slots, which the --target
# round reads and the classic single-shot path reads at 4a above, before this lease.)
flock -u "$admission_fd"
exec {admission_fd}>&-

id8="$(printf '%s' "$pick_id" | tr 'A-Z' 'a-z' | tail -c 9)"; id8="${id8: -8}"
base_branch="feat/auto-${id8}"
# The detached rail inherits this open file description and unlocks it
# after worktree add. Early exits release it when the last copy closes.
common_dir="$(timeout 10 git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir)" || exit 1
exec {rotation_fd}>>"$common_dir/refill-rotation.lock" || exit 1
flock -w 60 "$rotation_fd" || { echo "dispatch-refill: rotation lock unavailable" >&2; exit 1; }
branch="$base_branch"
# Only a missing local ref is free. Skip uncertain names, but bound repeated
# errors while holding both locks. The EXIT trap releases them on failure.
n=0
probe_errors=0
while true; do
  # A literal for-each-ref pattern matches the exact ref and slash descendants.
  if match="$(timeout 10 git -C "$REPO_ROOT" for-each-ref --count=1 --format='%(refname)' "refs/heads/$branch" 2>/dev/null)"; then
    [ -z "$match" ] && break
  else
    probe_errors=$((probe_errors + 1))
    if [ "$probe_errors" -ge 3 ]; then
      echo "dispatch-refill: repeated branch probe errors for $base_branch" >&2
      exit 1
    fi
  fi
  n=$((n + 1))
  branch="${base_branch}-r$n"
done
run_id="refill-$id8-$$"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "refill: dry-run seat=$SEAT task=$pick_id branch=$branch slot=$claim_slot attempt=$lease_attempt"
  _br_note=""
  [ -n "$BRANCH_ONLY_FLAG" ] && _br_note="  # --branch-only：不審、不併、不推"
  echo "refill: dry-run would dispatch: bash $TICKET_RUN_SCRIPT --brief <brief-file> --fleet-task $pick_id --branch $branch --repo-root $REPO_ROOT --out $(runs_dir)/refill-$pick_id.json${BRANCH_ONLY_FLAG:+ $BRANCH_ONLY_FLAG}$_br_note"
  # Nothing is dispatched: the EXIT trap releases both claims this dry run took and the lease
  # record this dry run took is ended (stage=done — a dry run must never hold a ticket's lease).
  lease_release "$pick_id" done
  lease_owned=""
  exit 0
fi

# ---- 4c. completion re-drive: repair stuck completion rows before the re-dispatch -----------------------
# A re-dispatched ticket whose completion row is committed with no merge receipt, or was rejected,
# gets completion-repair.js (reserve + repair, one per (task, rejected sha, class)) before the run
# starts (plan project/plans/2026-12-19-u3-repair-wiring.md). Never fatal: a failed repair is
# reported on stderr and ticket-run's check-merge precheck still gates every merge.
if [ -r "$SELF_DIR/refill-completion-redrive.js" ]; then
  node "$SELF_DIR/refill-completion-redrive.js" --task "$pick_id" --repo "$REPO_ROOT" >&2 || true
fi

# ---- 5. brief -----------------------------------------------------------------------------------------
brief_file="$(mktemp "$SCRATCH_ROOT/dispatch-refill-brief-XXXXXX")" || { echo "dispatch-refill: mktemp failed" >&2; exit 1; }
# The lease moves to `running` the moment the run starts, and the ticket-run child renews it
# every LEASE_RENEW_SECS (a renewable lease: the hold outlives one lease period of a long run).
lease_set_stage "$pick_id" running
# A candidate spec's brief IS the brief (step 3): the classifier's spec.brief replaces the
# ticket body — the ticket text is never substituted for a classification. The header line stays
# first so the Fleet-Task trailer remains traceable.
if [ -n "$REFILL_PIN_BRIEF" ]; then
  {
    printf 'Fleet-Task: %s\n\n' "$pick_id"
    printf '%s\n' "$REFILL_PIN_BRIEF"
  } > "$brief_file"
else
  show_json="$(timeout 20 "$FLEET" task show "$pick_id" --json 2>/dev/null || true)"
  {
    printf 'Fleet-Task: %s\n\n' "$pick_id"
    if [ -n "$show_json" ]; then
      printf '%s' "$show_json" | node -e '
        let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
          let j; try { j = JSON.parse(s); } catch { process.exit(0); }
          if (!j || typeof j !== "object") process.exit(0);
          const title = String(j.title || "").trim();
          const body = String(j.body || "").trim();
          if (title) process.stdout.write(title + "\n\n");
          if (body) process.stdout.write(body + "\n");
        });'
    fi
    # A ticket whose body could not be read still gets its header line: the trailer stays
    # traceable and ticket-run gets a non-empty brief.
  } > "$brief_file"
fi

# ---- 6. dispatch (detached; the child releases both claims on exit) ------------------------------------
# Every failure below exits 1 WHILE the EXIT trap is still armed, so the slot and ticket holds are
# released. The trap is disarmed only after the child is VERIFIED detached: a failed detach would
# otherwise leak both holds until the 6000s TTL.
out_dir="$(runs_dir)"
mkdir -p "$out_dir" 2>/dev/null || { echo "dispatch-refill: cannot create runs dir: $out_dir" >&2; exit 1; }
out_file="$out_dir/refill-$pick_id.json"
rm -f "$out_file" || { echo "dispatch-refill: cannot clear old output: $out_file" >&2; exit 1; }

if [ "$FOREGROUND" -eq 1 ]; then
  # ---- 6a. foreground dispatch: run ticket-run in-process, wait for it, return its rc --------------
  # The courier-lease transfer layer (scripts/refill-adapter.sh) runs the whole leased ticket in the
  # foreground and must observe ticket-run's exit code. Unlike the detached path, the two holds are
  # released by THIS process's EXIT trap on every exit below (the trap stays armed, so a non-zero run
  # still releases the slot and ticket holds instead of leaking them until the TTL).
  # The lease is RENEWED while the run is in flight (a background renewal loop, killed when the run
  # ends): a run outliving LEASE_TTL_SECS never loses its admission to a second one. Two fd traps
  # the loop must not spring, both from ONE orphaned `sleep`:
  #   - the rotation fd ($rotation_fd): `{rotation_fd}>&-` at the background START, so neither the
  #     loop's `sleep` nor the `node` renewals hold a copy of the flock's open file description —
  #     an orphan would keep the flock alive and the NEXT dispatch would block on `flock -w 60`
  #     for the orphan's lifetime;
  #   - the caller's stdout/stderr: `>/dev/null 2>&1` at the same START. A `$(dispatch-refill ...)`
  #     command substitution reads the script's output through a pipe; an orphaned sleep holding
  #     the write end keeps that pipe open forever and the substitution never sees EOF.
  # The loop's TERM trap takes its sleeping child with it, so the kill at the end of the run
  # leaves NO orphan at all (the redirections above are the belt-and-braces for the gap).
  # The loop ALSO exits by itself when this wrapper (its parent) is gone: a SIGTERM to D during
  # the run otherwise leaves the renewal loop alive past ticket-run's death, and its
  # lease_set_stage keeps lease_until in the future with no worker behind it — every later
  # admission of the ticket stays blocked. $PPID is re-read each tick: on a pid-reuse or an
  # adoption race the loop must not kill a stranger, so the loop only ever EXITS itself.
  # (The wrapper path does the same with a generated `exec <fd>&-` first statement — the wrapper
  # shell itself must KEEP the fd for ticket-run's AUTOPILOT_REFILL_ROTATION_FD.)
  #
  # The renewal loop AND the ticket-run child are killed from the EXIT trap on EVERY exit path,
  # signals included: a TERM to D must not leave the loop renewing a dead run's lease (the
  # trap's `exit 0` on the default rc is what makes that safe — the trap fires on the signal
  # exit too, and rc defaults to failure BEFORE the trap so an interrupted run is never
  # recorded as a success). The trap releases the two holds first, then kills the loop's
  # process GROUP (the loop plus its sleeping child) and the worker.
  fg_rc=1
  lease_renew_pid=""
  fg_worker_pid=""
  fg_mode_dir=""
  fg_cleanup() {
    local rc="${fg_rc:-1}"
    [ -n "$lease_renew_pid" ] && { kill "$lease_renew_pid" 2>/dev/null || true; wait "$lease_renew_pid" 2>/dev/null || true; }
    if [ -n "$fg_worker_pid" ]; then
      kill -- "-$fg_worker_pid" 2>/dev/null || kill "$fg_worker_pid" 2>/dev/null || true
      wait "$fg_worker_pid" 2>/dev/null || true
    fi
    # Remove only the marker dir THIS run created (see fresh_session_mode_dir);
    # the EXIT trap fires on success, failure and TERM/INT alike.
    if [ -n "${fg_mode_dir:-}" ] && [ -d "$fg_mode_dir" ]; then rm -rf "$fg_mode_dir"; fi
    fg_mode_dir=""
    lease_owned=""
    release_all_claims
    if [ "$rc" -eq 0 ]; then lease_release "$pick_id" done; else lease_release "$pick_id" recovery; fi
    rm -f "$brief_file"
    return 0
  }
  trap fg_cleanup EXIT
  trap 'exit 143' TERM
  trap 'exit 130' INT
  fg_mode_dir="$(fresh_session_mode_dir)" || { echo "dispatch-refill: mktemp failed" >&2; exit 1; }
  lease_renew_loop() { # $1 = lease dir, $2 = ticket, $3 = wrapper pid to outlive
    local renew_sleep="" parent="$3"
    # TERM interrupts `wait` and the handler runs: kill the sleeping child, then exit.
    trap '[ -n "$renew_sleep" ] && kill "$renew_sleep" 2>/dev/null; exit 0' TERM INT
    while :; do
      sleep "$LEASE_RENEW_SECS" &
      renew_sleep=$!
      wait "$renew_sleep"
      # The parent wrapper is gone (killed, or its run ended): stop renewing — a loop that
      # outlives the worker keeps lease_until in the future with nobody behind it.
      kill -0 "$parent" 2>/dev/null || exit 0
      lease_set_stage "$2" running >/dev/null 2>&1 || true
    done
  }
  lease_renew_loop "$LEASE_DIR" "$pick_id" "$$" {rotation_fd}>&- </dev/null >/dev/null 2>&1 &
  lease_renew_pid=$!
  AUTOPILOT_REFILL_CHILD=1 AUTOPILOT_REFILL_ROTATION_FD="$rotation_fd" \
    AUTOPILOT_SESSION_MODE_DIR="$fg_mode_dir" \
    setsid bash "$TICKET_RUN_SCRIPT" --brief "$brief_file" --fleet-task "$pick_id" \
    --branch "$branch" --repo-root "$REPO_ROOT" --out "$out_file" \
    ${REFILL_PIN_BASE:+--base "$REFILL_PIN_BASE"} ${REFILL_PIN_SHA:+--approved-sha "$REFILL_PIN_SHA"} \
    ${BRANCH_ONLY_FLAG:+"$BRANCH_ONLY_FLAG"} \
    --impl-runner "$impl_runner" --impl-model "$impl_model" \
    ${impl_endpoint:+--impl-endpoint "$impl_endpoint"} &
  fg_worker_pid=$!
  wait "$fg_worker_pid"
  fg_rc=$?
  fg_worker_pid=""
  # Local a3b engine_unavailable: retry once along the CONFIGURED fallback chain (the chain is
  # data, read from scripts/lib/fallback-chain.js — no engine key is injected here). The retry
  # fires ONLY on the exact local a3b identity AND a structured engine_unavailable terminal field
  # of the run's --out. A named engine_req stays blocked; do not substitute.
  if [ "$fg_rc" -ne 0 ] && impl_is_local_a3b && [ -z "${REFILL_ENGINE_REQ:-}" ] && [ -z "${engine_name:-}" ] \
     && out_engine_unavailable "$out_file"; then
    if resolve_a3b_fallback; then
      rm -f "$out_file"
      AUTOPILOT_REFILL_CHILD=1 AUTOPILOT_REFILL_ROTATION_FD="$rotation_fd" \
        AUTOPILOT_SESSION_MODE_DIR="$fg_mode_dir" \
        setsid bash "$TICKET_RUN_SCRIPT" --brief "$brief_file" --fleet-task "$pick_id" \
        --branch "$branch" --repo-root "$REPO_ROOT" --out "$out_file" \
        ${REFILL_PIN_BASE:+--base "$REFILL_PIN_BASE"} ${REFILL_PIN_SHA:+--approved-sha "$REFILL_PIN_SHA"} \
        ${BRANCH_ONLY_FLAG:+"$BRANCH_ONLY_FLAG"} \
        --impl-runner "$impl_runner" --impl-model "$impl_model" \
        ${impl_endpoint:+--impl-endpoint "$impl_endpoint"} &
      fg_worker_pid=$!
      wait "$fg_worker_pid"
      fg_rc=$?
      fg_worker_pid=""
    fi
  fi
  kill -- "-$lease_renew_pid" 2>/dev/null
  kill "$lease_renew_pid" 2>/dev/null
  wait "$lease_renew_pid" 2>/dev/null || true
  lease_renew_pid=""
  if [ "$fg_rc" -ne 0 ]; then
    FG_STATE_DIR="${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}"
    mkdir -p "$FG_STATE_DIR" && node -e '
      const fs=require("fs"); const [out,task,seat,rc,file]=process.argv.slice(1); let reason=""; try { const j=JSON.parse(fs.readFileSync(out,"utf8")); const find=x=>{if(!x||typeof x!=="object")return ""; if(Array.isArray(x)){for(const v of [...x].reverse()){const found=find(v);if(found)return found;}return ""} if(typeof x.impl_reason==="string"&&x.impl_reason.trim())return x.impl_reason; if(x.detail&&typeof x.detail==="object"){const found=find(x.detail);if(found)return found;} if(typeof x.reason==="string"&&x.reason.trim())return x.reason; for(const [k,v] of Object.entries(x)){if(k==="status"||k==="reason"||k==="impl_reason")continue; const found=find(v);if(found)return found;} return typeof x.status==="string"&&x.status.trim()&&!/^(ok|passed|done|clean|success|skipped)$/i.test(x.status.trim())?x.status:""};reason=find(j)}catch{} const BUSY=new Set(["endpoint_busy","overloaded","endpoint_unreachable"]);const busyVal=v=>typeof v==="string"&&(v.trim()==="lane_busy"||v.trim().startsWith("lane_busy:")||BUSY.has(v.trim()));const isBusy=x=>{if(!x||typeof x!=="object")return false;if(Array.isArray(x))return x.some(isBusy);return Object.entries(x).some(([k,v])=>["status","reason","impl_reason","impl_status","terminal","error_category"].includes(k)?busyVal(v):isBusy(v))};if(Number(rc)===75)process.exit(0);try{if(isBusy(JSON.parse(fs.readFileSync(out,"utf8"))))process.exit(0)}catch{} fs.appendFileSync(file,JSON.stringify({at:Math.floor(Date.now()/1000),task,seat,rc:Number(rc),reason:reason||"rc_"+rc})+"\n");' \
      "$out_file" "$pick_id" "$SEAT" "$fg_rc" "$FG_STATE_DIR/refill-sweep-failures.jsonl" || echo "refill: cannot record failure" >&2
  fi
  # Best effort; never changes the exit.
  timeout 10 "$FLEET" task comment "$pick_id" "[refill] run $run_id 自動補位派出（ticket-run）" >/dev/null 2>&1 || true
  # The EXIT trap (fg_cleanup) ends the lease record with the run's outcome — done on rc 0,
  # expired at stage=recovery otherwise — releases the holds and removes the brief.
  echo "refill: foreground task=$pick_id branch=$branch slot=$claim_slot rc=$fg_rc out=$out_file"
  exit "$fg_rc"
fi

wrapper_file="$(mktemp "$SCRATCH_ROOT/dispatch-refill-wrap-XXXXXX.sh")" || { rm -f "$brief_file"; echo "dispatch-refill: mktemp failed" >&2; exit 1; }
# One empty marker dir for the detached ticket-run only (see fresh_session_mode_dir):
# baked as a literal into the generated wrapper, child-scoped — never exported here.
bg_mode_dir="$(fresh_session_mode_dir)" || { rm -f "$wrapper_file" "$brief_file"; echo "dispatch-refill: mktemp failed" >&2; exit 1; }
{
  printf '#!/usr/bin/env bash\nset -u\n'
  # rc defaults to FAILURE before the trap is armed: the EXIT trap reads rc on every exit path,
  # including a signal that kills the wrapper mid-run (rc would be unset under set -u, and an
  # interrupted run must never be recorded as a success). The worker and renewal-loop pids are
  # empty until they start; cleanup may run before that (a failed redirection kills the wrapper
  # first), hence the :- guards.
  printf 'rc=1\n'
  printf 'lease_renew_pid=""\nworker_pid=""\n'
  # The lease renewal loop: the detached run renews its lease every LEASE_RENEW_SECS so a long
  # run never loses its admission to a second one. Two details:
  #   - the loop's FIRST statement closes the rotation fd it inherited (`exec <fd>&-`, literal
  #     number): neither the loop's `sleep` nor its `node` renewals hold a copy of the flock's
  #     open file description — an orphan would keep the flock alive and the NEXT dispatch would
  #     block on `flock -w 60` past the orphan's lifetime. The wrapper shell itself KEEPS the fd
  #     (ticket-run unlocks it through AUTOPILOT_REFILL_ROTATION_FD); the loop runs as a
  #     background child, so the close lands in the child only;
  #   - the TERM trap takes the loop's sleeping child with it, so cleanup's kill leaves no
  #     orphaned `sleep` behind (same shape as the foreground loop).
  # The loop exits ITSELF each tick once the wrapper pid it captured at start is gone: a renewal
  # loop that outlives the wrapper keeps lease_until in the future with no worker behind it, and
  # every later admission stays blocked. The pid is read ONCE, as a literal `$$` emitted into
  # the generated file — it expands in the WRAPPER's own shell when the wrapper runs, so it is
  # the wrapper's pid. It is NOT baked by the generator (the generator exits right after the
  # healthy-detach verdict — a baked pid would be dead before the first tick, and the loop would
  # exit unrenewed), and NOT read as `$$` inside the loop body (the loop runs as a background
  # CHILD, where bash would expand $$ to the wrapper's pid only by luck of context — the
  # captured variable is the one pid that is the loop's real parent for its whole life).
  printf 'lease_renew() {\n'
  printf '  exec %d>&-\n' "$rotation_fd"
  printf '  _lr_parent=$$\n'
  printf '  _lr_sleep=""\n'
  printf '  trap %q TERM INT\n' '[ -n "$_lr_sleep" ] && kill "$_lr_sleep" 2>/dev/null; exit 0'
  # Each tick renews the lease AND refreshes the record's pid to the LIVE wrapper pid (the first
  # record write carries the parent shell's pid, which is already gone on the detached path):
  # an expired record whose pid is confirmed dead is exactly the shape a second admission takes
  # over, so the record must always name a process that is really in flight. The loop exits
  # itself when the wrapper is gone — after its sleep, before renewing: a loop that outlives the
  # wrapper keeps lease_until in the future with no worker behind it.
  printf '  while :; do sleep %q & _lr_sleep=$!; wait "$_lr_sleep"; kill -0 "$_lr_parent" 2>/dev/null || exit 0; node -e %q %q %q %q running "$_lr_parent" >/dev/null 2>&1 || true; done\n' \
    "$LEASE_RENEW_SECS" \
    'const fs=require("fs"),path=require("path");const [dir,ticket,ttl,stage,pidStr]=process.argv.slice(1);const pid=Number(pidStr);try{const rec=JSON.parse(fs.readFileSync(path.join(dir,ticket+".json"),"utf8"));rec.lease_until=Math.floor(Date.now()/1000)+Number(ttl||0);if(Number.isFinite(pid)&&pid>0)rec.pid=pid;fs.writeFileSync(path.join(dir,ticket+".json"),JSON.stringify(rec)+"\n");}catch{}' \
    "$LEASE_DIR" "$pick_id" "$LEASE_TTL_SECS"
  printf '}\n'
  # cleanup runs on EVERY exit path, signals included: the generated wrapper traps TERM/INT to
  # `exit` (a default-disposition signal kills bash WITHOUT running the EXIT trap), so the EXIT
  # trap fires after the signal's `exit`, and rc defaulted to 1 above — a killed wrapper is never
  # recorded as a success.
  # It kills the renewal loop's process GROUP (the loop plus its sleeping child) and the
  # ticket-run worker — the worker runs as a CHILD of this shell, so a TERM to D during the run
  # would otherwise leave both alive: the loop keeps renewing a dead run's lease and the worker
  # keeps running past its wrapper. The record then follows the outcome: rc 0 ends it
  # (stage=done, the record is removed so a later admission of the same ticket starts a FRESH
  # attempt); a non-zero rc leaves it EXPIRED at stage=recovery so the next admission takes it
  # over with the SAME attempt_id.
  printf 'cleanup() {\n'
  # The group kill and the per-pid kill are BOTH needed: the group kill takes the loop's
  # sleeping child with it; the per-pid kill reaches the loop when it is not a group leader
  # (a wrapper that never went through setsid). The loop's own TERM trap then takes its
  # sleeper down and it exits — neither survives the trap.
  printf '  [ -n "${lease_renew_pid:-}" ] && { kill -- "-$lease_renew_pid" 2>/dev/null || true; kill "$lease_renew_pid" 2>/dev/null || true; wait "$lease_renew_pid" 2>/dev/null || true; }\n'
  printf '  [ -n "${worker_pid:-}" ] && { kill -- "-$worker_pid" 2>/dev/null || kill "$worker_pid" 2>/dev/null || true; wait "$worker_pid" 2>/dev/null || true; }\n'
  # Remove only the marker dir this wrapper was handed (created above, baked in
  # as a literal); the EXIT trap fires on success, failure and TERM/INT alike.
  printf '  [ -d %q ] && rm -rf %q\n' "$bg_mode_dir" "$bg_mode_dir"
  printf '  fleet_bin=%q\n' "$FLEET"
  printf '  timeout 10 "$fleet_bin" lock release %q >/dev/null 2>&1 || true\n' "$claim_slot"
  printf '  timeout 10 "$fleet_bin" lock release %q >/dev/null 2>&1 || true\n' "digest:$pick_id"
  printf '  if [ "$rc" -eq 0 ]; then\n'
  printf '    node -e %q %q %q >/dev/null 2>&1 || true\n' \
    'const fs=require("fs"),path=require("path");const [dir,ticket]=process.argv.slice(1);try{const rec=JSON.parse(fs.readFileSync(path.join(dir,ticket+".json"),"utf8"));rec.stage="done";fs.rmSync(path.join(dir,ticket+".json"),{force:true});}catch{}' \
    "$LEASE_DIR" "$pick_id"
  printf '  else\n'
  printf '    node -e %q %q %q >/dev/null 2>&1 || true\n' \
    'const fs=require("fs"),path=require("path");const [dir,ticket]=process.argv.slice(1);try{const rec=JSON.parse(fs.readFileSync(path.join(dir,ticket+".json"),"utf8"));rec.stage="recovery";rec.lease_until=0;fs.writeFileSync(path.join(dir,ticket+".json"),JSON.stringify(rec)+"\n");}catch{}' \
    "$LEASE_DIR" "$pick_id"
  printf '  fi\n'
  printf '  rm -f %q %q\n' "$brief_file" "$wrapper_file"
  printf '  return 0\n'
  printf '}\n'
  # cleanup runs on signals too: a default-disposition TERM/INT kills bash WITHOUT running the
  # EXIT trap, so both signals are trapped to `exit` — that exit fires the EXIT trap above, rc
  # already defaulted to 1, and the interrupted run is recorded as a failure (recovery), never
  # as a success, with the loop and worker taken down by the same cleanup.
  printf 'trap %q TERM INT\n' 'exit 143'
  printf 'trap cleanup EXIT\n'
  # The loop is disowned the moment it starts: it must survive the wrapper's exit even if the
  # wrapper died BEFORE assigning lease_renew_pid (the cleanup's group kill then has no pid to
  # aim at, but the loop's own self-exit check — the wrapper pid captured at loop start — takes
  # it down at its next tick).
  printf 'node -e %q %q %q "$$" >/dev/null 2>&1 || true\n' \
    'const fs=require("fs"),path=require("path");const [dir,ticket,pid]=process.argv.slice(1);try{const f=path.join(dir,ticket+".json"),rec=JSON.parse(fs.readFileSync(f,"utf8"));rec.pid=Number(pid);fs.writeFileSync(f,JSON.stringify(rec)+"\n");}catch{}' \
    "$LEASE_DIR" "$pick_id"
  printf 'lease_renew & lease_renew_pid=$!\n'
  # NOT exec: exec replaces this shell and drops the EXIT trap, so the claim release, the renewal
  # kill and the lease outcome would never fire. Run ticket-run as a CHILD, record its pid, wait
  # for it; cleanup runs when the wrapper exits after it.
  printf 'AUTOPILOT_REFILL_CHILD=1 AUTOPILOT_REFILL_ROTATION_FD=%q AUTOPILOT_SESSION_MODE_DIR=%q' "$rotation_fd" "$bg_mode_dir"
  printf ' %q' setsid bash "$TICKET_RUN_SCRIPT" --brief "$brief_file" --fleet-task "$pick_id" \
    --branch "$branch" --repo-root "$REPO_ROOT" --out "$out_file" --impl-runner "$impl_runner" --impl-model "$impl_model" \
    ${BRANCH_ONLY_FLAG:+"$BRANCH_ONLY_FLAG"}
  [ -n "$impl_endpoint" ] && printf ' %q' --impl-endpoint "$impl_endpoint"
  [ -n "$REFILL_PIN_BASE" ] && printf ' %q' --base "$REFILL_PIN_BASE"
  [ -n "$REFILL_PIN_SHA" ] && printf ' %q' --approved-sha "$REFILL_PIN_SHA"
  printf ' &\nworker_pid=$!\nwait "$worker_pid"\nrc=$?\nworker_pid=""\n'
  printf 'if [ "$rc" -ne 0 ]; then\n'
  printf '  mkdir -p %q && node -e %q %q %q %q "$rc" %q || echo "refill: cannot record failure" >&2\n' \
    "${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}" \
    'const fs=require("fs"); const [out,task,seat,rc,file]=process.argv.slice(1); let reason=""; try { const j=JSON.parse(fs.readFileSync(out,"utf8")); const find=x=>{if(!x||typeof x!=="object")return ""; if(Array.isArray(x)){for(const v of [...x].reverse()){const found=find(v);if(found)return found;}return ""} if(typeof x.impl_reason==="string"&&x.impl_reason.trim())return x.impl_reason; if(x.detail&&typeof x.detail==="object"){const found=find(x.detail);if(found)return found;} if(typeof x.reason==="string"&&x.reason.trim())return x.reason; for(const [k,v] of Object.entries(x)){if(k==="status"||k==="reason"||k==="impl_reason")continue; const found=find(v);if(found)return found;} return typeof x.status==="string"&&x.status.trim()&&!/^(ok|passed|done|clean|success|skipped)$/i.test(x.status.trim())?x.status:""};reason=find(j)}catch{} const BUSY=new Set(["endpoint_busy","overloaded","endpoint_unreachable"]);const busyVal=v=>typeof v==="string"&&(v.trim()==="lane_busy"||v.trim().startsWith("lane_busy:")||BUSY.has(v.trim()));const isBusy=x=>{if(!x||typeof x!=="object")return false;if(Array.isArray(x))return x.some(isBusy);return Object.entries(x).some(([k,v])=>["status","reason","impl_reason","impl_status","terminal","error_category"].includes(k)?busyVal(v):isBusy(v))};if(Number(rc)===75)process.exit(0);try{if(isBusy(JSON.parse(fs.readFileSync(out,"utf8"))))process.exit(0)}catch{} fs.appendFileSync(file,JSON.stringify({at:Math.floor(Date.now()/1000),task,seat,rc:Number(rc),reason:reason||"rc_"+rc})+"\n");' \
    "$out_file" "$pick_id" "$SEAT" "${AUTOPILOT_STATE_DIR:-${AUTOPILOT_HOME:-$HOME/.autopilot}/state}/refill-sweep-failures.jsonl"
  printf 'fi\nexit "$rc"\n'
} > "$wrapper_file"
chmod +x "$wrapper_file"

dispatch_log="$out_dir/refill-$pick_id.dispatch.log"
if command -v setsid >/dev/null 2>&1 && command -v nohup >/dev/null 2>&1; then
  setsid nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
else
  nohup bash "$wrapper_file" >"$dispatch_log" 2>&1 &
fi
dispatch_pid=$!
# The detach FAILED only if bash could not open the log: the failed redirection kills the
# background job before setsid/nohup runs, so the wrapper releaser never starts. The verdict is
# a brief poll, NOT a `wait` held across the job: non-interactive bash is not a
# process-group leader, so util-linux setsid execs in the SAME pid and `wait "$dispatch_pid"`
# reaps the wrapper for its WHOLE lifetime — ticket-run's status then arrives as the detach's
# verdict, a non-zero run (gate failure, push_failed, step timeout) is misreported as "detach
# failed" (exit 1, the fleet comment skipped), and the releasing EXIT trap stays armed for the
# whole run, so a parent signal drops both locks while the setsid child keeps going and a
# second refill can dispatch the same ticket. So: poll briefly for the child to SETTLE — the
# failed redirection lands within milliseconds, and a healthy wrapper is still running
# ticket-run (seconds at least) after the window. Settled EXited (a zombie, state Z, or gone:
# bash already reaped it) within the window → the early verdict: `wait` (which returns the
# recorded status immediately, never blocking a live run) and fail on THAT non-zero only. Still
# running when the window elapses → detached and healthy: disown, disarm the trap below,
# comment, exit 0 — the run's own status is never reaped here. With the EXIT trap still armed
# on a failed detach, both holds are released instead of leaking until the TTL.
detach_exited=0
detach_poll=0
while [ "$detach_poll" -lt 5 ] && [ "$detach_exited" -eq 0 ]; do
  if ! kill -0 "$dispatch_pid" 2>/dev/null; then
    # The pid is invisible: the child exited and bash already reaped it (the early
    # failed-detach shape; the failed redirection can land after the fork).
    detach_exited=1
    break
  fi
  state="$(awk '$1 == "State:" { print $2 }' "/proc/$dispatch_pid/status" 2>/dev/null)"
  if [ "$state" = "Z" ]; then
    # A zombie: exited within the window, not yet reaped.
    detach_exited=1
    break
  fi
  detach_poll=$((detach_poll + 1))
  sleep 0.1
done
if [ "$detach_exited" -eq 1 ]; then
  # The child already exited within the window: THIS early non-zero is the failed detach. The
  # child's own output is in $dispatch_log (the wrapper's stdout+stderr): report its exit code
  # and the tail of that log verbatim, so the real reason (e.g. a claim-gate refusal from
  # ticket-run) is never masked by a generic "log not started" line. wait runs un-negated: under
  # `if ! wait`, $? would carry the negated verdict (0/1), never the child's exit code.
  wait "$dispatch_pid"
  detach_child_rc=$?
  if [ "$detach_child_rc" -ne 0 ]; then
    echo "dispatch-refill: child exited rc=$detach_child_rc before detach" >&2
    if [ -f "$dispatch_log" ]; then
      echo "dispatch-refill: last 20 lines of $dispatch_log:" >&2
      tail -n 20 "$dispatch_log" >&2
    else
      echo "dispatch-refill: dispatch log does not exist: $dispatch_log" >&2
    fi
    exit 1
  fi
  # An early zero: the wrapper ran to completion (nothing left detached). Success either way.
fi
disown 2>/dev/null || true
# The child is detached and owns the two holds now: its own cleanup trap releases them when the
# run ends. Disarm the parent trap here — if it fired after this point it would release the
# claims out from under the running child. The lock-err scratch file goes only after the child
# is alive: the wrapper releases the holds, and the EXIT trap owns the rm until then.
trap - EXIT
rm -f "$LOCK_ERR_FILE" 2>/dev/null || true
# The wrapper is NOT removed here: the detached child runs it, and a parent-side rm races the
# setsid/nohup fork (the child can try to read a file the parent already unlinked). The child's
# cleanup trap removes the wrapper together with the brief when the run ends.

# ---- 7. comment back on the source ticket (best effort; never changes the exit) -------------------------
timeout 10 "$FLEET" task comment "$pick_id" "[refill] run $run_id 自動補位派出（ticket-run）" >/dev/null 2>&1 || true

echo "refill: dispatched task=$pick_id branch=$branch slot=$claim_slot out=$out_file"
exit 0