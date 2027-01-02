#!/usr/bin/env bash
# ticket-run.sh — one fleet ticket from dispatch to merge, with NO main-line (Claude)
# model call anywhere in between: implement via dispatch-hetero.sh, review via
# dispatch-review.sh, test via affected-suites.js, then merge into develop. The main
# line only writes the brief and reads the terminal-state JSON (--out).
#
# USAGE:
#   bash scripts/ticket-run.sh --brief <file> --fleet-task <26-char ULID> --branch <feat/x>
#       --repo-root <clone> [--impl-runner local|grok|...] [--impl-model <id>]
#       [--review-runner agy] [--review-model gemini-4-neon-high] [--review-endpoint <name>]
#       [--base origin/develop]
#       [--out <state.json>] [--no-push] [--allow-merged] [--dry-run]
#       [--from-branch <br>]   (intake entry: skip impl, start at review)
#       [--branch-only]        (auto-refill entry: stop after impl, terminal branch_delivered)
#       [--live <name>=<sha>]   (repeatable; readback after merge via pins-json)
#       [--known-red <file>]    (baseline-red suite paths, one per line; the tests
#                                step deducts them, only non-listed reds are terminal)
#
# STEPS (each writes one entry into the --out JSON array):
#   1. impl    dispatch-hetero.sh (--runner/--model per flags, --fleet-task, --branch,
#              --base, --prompt-file, --repo-root, --no-campaign). stdout JSON: status
#              must be "committed" AND tip_verify.status "pass", else terminal impl_failed.
#              When the stdout parse finds no result object, the merged log (rail stderr
#              plus the captured stdout under its "--- stdout ---" marker) is re-parsed
#              for the LAST status-bearing JSON object before the verdict is judged
#              (lev-trgap2 gap 1: an empty stdout capture must not bury a committed
#              dispatch as impl_failed).
#              The one exception is status "verify_timeout" with a commit: the rail
#              delivered a clean commit and only the tip verification ran out of time,
#              so the impl step is recorded "verify_timeout" (not ok, not impl_failed)
#              and the run continues to review.
#              The commit sha is taken from the JSON; a "usage" object on it is copied
#              verbatim into tokens.local.
#              A first-round needs_fix is NOT terminal: the findings are appended to the
#              brief and the implementer runs ONE more time on the next engine (the
#              resolve-dispatch table minus the first round's runner/endpoint, capped
#              below TIMEOUT_IMPL). Second-round failure is terminal escalated: a
#              [intake] step=handin line on the task ("退回重寫 brief 或換引擎") and
#              no further automatic dispatch. The re-dispatch goes to the SAME branch:
#              the rail's already-exists precondition is lifted for it via
#              AUTOPILOT_HETERO_REUSE_BRANCH=1 (the rail refuses a pre-created branch
#              otherwise; ticket-run created it in round 1).
#              --from-branch <br> SKIPS this step entirely: the branch was already
#              delivered by a local implementer (dispatch-hetero status committed);
#              the run starts at review. --brief is still required (the brief names
#              the ticket's work); --impl-runner/--impl-model are refused with it.
#              --branch-only (auto-refill entry, 01MATKAC9X5G9PBB9PMWDXQ44C): after an
#              impl step that succeeded WITH a commit on the branch, the run ends there —
#              the affected tests run for the report only (the comment says how many ran and
#              were red, or 沒驗到); no review, no merge, no push, no receipt, no close.
#              The terminal state is "branch_delivered" carrying the branch and the
#              commit sha, exit 0, and one [auto-refill] comment names the delivered
#              branch on the task. An impl step that did not succeed behaves exactly
#              as without the flag (terminal impl_failed). Refused with --from-branch.
#              depth0-E (1): status=no_op is NOT a failure — the implementer judged the
#              work already done or refused it. The rail's own no_op_kind (already_
#              equivalent | refused | unclassified) goes on the task as one line, then the
#              implementer is re-dispatched ONCE on the partner seat of the literal
#              local<->terra pair (local qwen4-a3b/cc-shim/qwen4_35b_local <-> terra
#              codex/gpt-6.1-terra; resolve-dispatch is NOT consulted here — its
#              implementer row IS the seat being replaced). A second no_op stays terminal
#              impl_failed: the cap is one. EXCEPT when the PARTNER seat ALSO answers
#              already_equivalent (the live readback gap, 01M9YNFBPRSPXK223V0R138HF2):
#              the cap is spent but the run does NOT end impl_failed — IMPL_NOOP_EQUIVALENT=1
#              and the ladder falls through to review -> tests -> merge. The flag is set
#              ONLY after the partner attempt's timeout retry and ONLY while the attempt
#              that finally stands is STILL no_op kind=already_equivalent, and it is reset
#              at the top of every round's impl/retry: never sticky, so a later round
#              whose impl is refused/unclassified/otherwise not proceeding stays terminal
#              impl_failed (grok g1 FIX-THEN-SHIP). The merge rides
#              the branch tip as-is: an already-landed sha closes merged with no second
#              merge (the ancestry precheck), and a red OUTSIDE the --known-red list is
#              still the only terminal red. A first-call already_equivalent still takes
#              the one partner re-dispatch. refused/unclassified keep the cap unchanged.
#              逾時續派 (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR): the rail preserves the
#              candidate commit when the watchdog kills the worker (timed_out:true,
#              candidate_ref = the worktree HEAD). A timeout-killed attempt (or the outer
#              TIMEOUT_IMPL kill, rc=124) is re-dispatched ONCE per eligible dispatch —
#              round 1, the no_op partner round, and round 2 — on the SAME seat and SAME
#              brief onto the SAME branch via AUTOPILOT_HETERO_REUSE_BRANCH=1: the killed
#              attempt's commits are already on the branch, and the rail judges only the
#              re-dispatch's own delta. TIMEOUT_RETRIED is armed before the re-dispatch and
#              never re-armed: the cap bounds CONSECUTIVE timeouts from ONE attempt, so a
#              timed-out re-dispatch is terminal (TIMEOUT_IMPL is the outer cut).
#   2. review  dispatch-review.sh on the branch tip (--head-sha = git rev-parse of the
#              branch at repo-root, 40 hex). Diff file = base...tip (three-dot). Verdict must be
#              SHIP-AS-IS; a non-ship verdict starts the second-round ladder above (round 2
#              of this step, then terminal escalated). A "usage" object on the verdict JSON is
#              copied verbatim into tokens.review (the latest round wins).
#              The reviewer seat: --review-runner/--review-model when given, else the
#              resolve-dispatch table's reviewer row (--role reviewer); when the table gives
#              no seat the run stops BEFORE the review, terminal needs_fix with reason
#              "review seat unresolved" — never an empty --runner (b1319149b6).
#              --review-endpoint (with --review-runner only) pins the seat's endpoint: it
#              rides every review call — round 1, every re-send and every round — and the
#              table neither overrides it nor is consulted for a pinned seat; a pinned seat
#              also rides round 2 unchanged (the family ladder only switches table seats).
#              depth0-E (2): status=no_verdict is NOT a judgement — no verdict was produced
#              at all — so the SAME review (same seat, diff, tip) is re-sent ONCE before the
#              ladder reads the result. A second no_verdict stays fail-closed (needs_fix).
#              depth0-E (3): codex refuses a workspace it does not trust and /run/user is
#              judged untrusted, so when the process cwd is not under /fast the review runs
#              from a detached worktree added under $TMPDIR/lanewt (removed on
#              exit; a failure degrades to the current cwd and never blocks the review).
#   3. tests   in a detached worktree added at the branch tip (never at repo-root:
#              untracked repo-root files that the branch also carries make a checkout
#              fail — lev-trgap2 gap 3, 01M9YRR4CV), then node
#              scripts/affected-suites.js --root <worktree> --base <base> --fast --run
#              (run worktree creation failure → terminal RED with the reason "run
#              worktree unavailable" — never a fallback onto the repo-root checkout);
#              non-zero exit → terminal red, UNLESS
#              --known-red <file> (one suite path per line, blank/# lines ignored):
#              the rc!=0 paths named by the log and listed there are deducted — the
#              run continues and the absorbed paths ride the --out JSON as the
#              "known_red" array — and only a red OUTSIDE the list stays terminal red.
#              A listed path is absorbed only when the BASE branch's run of the SAME
#              test emits every FAIL line (line numbers, timings and other volatile
#              parts normalised away) that this run's log shows for it: a test that
#              gains a FAIL line the baseline does not have is new_red, never absorbed.
#              The deduction fails closed on incomplete evidence: a timeout/signal kill
#              (rc 124/128+n) or a log whose summary does not account for every named
#              red stays red whatever the list says, on the suites' own rc.
#   4. merge   BEFORE merging, the hot-path judgement runs: node scripts/lib/hot-path.js
#              --repo-root <clone> --base <base> --head <tip> reads .autopilot/hot-paths.json
#              from the BASE ref (git show <base>:...), never the checked-out working tree —
#              the branch cannot edit or delete its own policy (glob list; file absent on base
#              = every path non-hot). A judge failure (rc != 0) is
#              terminal hot_judge_failed — fail closed, never merge on an unreadable judgement.
#              hot=true: review and gates already ran and passed, but the merge path is
#              refused — exit 5, terminal hot_path, nothing merged, no push; the ticket is
#              left for the train batch (typed wait train:<repo>, written by the lane, not
#              here). hot=false: the run worktree fetches the remote develop and detaches
#              onto its explicit sha (never on the bare name develop: a repo without a local
#              develop branch would let git dwim it into -b, which refuses --detach), syncing
#              ONLY by ancestry (develop an ancestor of the
#              fetch → onto the fetch; the fetch an ancestor of develop → stay; diverged →
#              merge_ok=0, never an update-ref overwrite); then git merge --no-ff
#              <review receipt head_sha> (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: the
#              reviewed SHA itself, never the mutable branch name; a tip that moved past
#              the receipt sha refuses the merge — terminal review_head_moved; round 2:
#              a receipt with NO usable head_sha (40/64 lowercase hex) refuses too —
#              there is no branch-name fallback),
#              a worktree-list detection (a failed listing aborts with merge_ok=0 BEFORE
#              the push, so origin/develop is never moved while the reported state says
#              merge_failed), then push origin HEAD:develop, and repo-root's develop
#              moves ONLY through an
#              index-safe merge: `git -C <repo-root> merge --ff-only <merge>` when the
#              branch is checked out there (untracked collisions at repo-root are moved
#              aside for the merge and restored after, never deleted), and update-ref
#              ONLY when no worktree has the branch checked out — an update-ref on a
#              checked-out branch would leave every merged file staged as a deletion in
#              repo-root's index;
#              the message goes to a temp file exported as AUTOPILOT_MERGE_MESSAGE_FILE
#              (title line, QC-Verdict: PASS (reviewer <runner> <model>, <YYYY-MM-DD>),
#              Fleet-Task: <id>).
#              --no-push skips the push; otherwise git push origin develop, failure →
#              terminal push_failed. --allow-merged is passed through to
#              dispatch-hetero so a ticket that already has a merge commit can still be
#              dispatched for follow-up fixes (the rail otherwise refuses with
#              already_merged). When --known-red was given the merge instead rides
#              land-branch.js (TICKET_RUN_LAND seam): it re-checks the red set from THIS
#              run's tests log (--suites-result — no suites re-run), applies the same
#              --known-red list, merges --no-ff and pushes develop unless --no-push.
#              The handoff carries the receipt head_sha and refuses (terminal
#              review_head_moved) when the receipt has none usable — before land-branch
#              is called. Its refusal is classified by land-branch's own status, never a
#              blanket red: new_red → red, push_failed → push_failed,
#              conflict/merge_failed → merge_failed, an unparseable status → red (fail
#              closed).
#   5. live    (only when --live <name>=<sha> was given) readback, run after
#              the merge step — including when the merge failed or was skipped, so the
#              readback always reflects what is actually live. A readable
#              $TICKET_RUN_PINS_SNAPSHOT JSON file supplies rows instead of pins-json;
#              null live_sha is not_applicable (snapshot_null), and git ancestry is checked.
#              Otherwise the executable is
#              $TICKET_RUN_PINS_JSON_BIN, else $HOME/projects/hangar/bin/pins-json;
#              called as `timeout 300 <bin> --check`, stdout only (stderr goes to the
#              step log). stdout is TSV with header host subject live_sha upstream
#              behind reason; a row matches <name> when its subject contains the literal
#              "<name> live". Rows whose reason contains not_own_account, or whose
#              live_sha is neither a 7–40 hex git sha nor "-" nor empty (e.g. an npm
#              version like 2.1.325), are not readable here — this seat cannot judge
#              them — and are set aside as not applicable. Per name: no matching row
#              → not_met (no_rows); no applicable rows but some not-applicable →
#              not_applicable, never live_not_met; any applicable row with live_sha
#              "-" or empty → not_met (unreadable host=<host>); else the
#              name is verified when EVERY applicable row's live_sha is a prefix of <sha> or vice
#              versa, not_met (mismatch host=<host> live=<live_sha>) otherwise. Records a
#              step="live" entry and a top-level "live": [{name,sha,status,reason}] in the
#              --out JSON. Any not_met after a merge → exit 4 with terminal live_not_met;
#              an earlier failure keeps its own terminal and exit code.
#   6. merged  terminal state with the merge sha.
#
# TASK COMMENTS ([intake] ladder, Q2b): every step writes one line back to the original
#   task via `fleet task comment` (scripts/lib/fleet-task.js comment(), binary from
#   fleet-task bin(): $FLEET_BIN, else ~/.local/bin/fleet, else `fleet` on PATH; test seam
#   FLEET_BIN):
#   [intake] step=<review|gate|merge|live|readback|handin> task=<id> branch=<b> head=<sha12>
#            hot=<0|1> review=<receipt 路徑>:<verdict> gate_run=<id> load=<affected 套件數/秒>
#            train=<名|-> readback=<rc> next=<責任人>
#   Fields the step does not know are "-"; hot reflects the current judgement and train
#   defaults to "-". head is the 12-char tip the step acted
#   on. A failed comment never fails the run: one stderr line, run continues.
#
# SECOND-ROUND LADDER (Q2b, two rounds max): round 1 needs_fix -> the review findings are
#   appended to a copy of the brief ("## findings (round 1) — fix these"), the implementer
#   runs ONE more time on the NEXT engine (resolve-dispatch table for the implementer role,
#   minus the round-1 runner/endpoint; TIMEOUT_IMPL cap kept), then review runs again on
#   the new tip. Round 2 still short of SHIP-AS-IS (or the next-engine resolution fails,
#   or round 2's impl fails) -> terminal "escalated": one [intake] step=handin line on the
#   task reading 退回重寫 brief 或換引擎, and no further automatic dispatch. Round-1
#   failures stay terminal as before (impl_failed / needs_fix).
#
# --dry-run prints each step's command and executes nothing; terminal dry_run.
#
# AUTO-REFILL (S1, Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV): after finish() writes the
# terminal --out, AUTOPILOT_AUTO_REFILL=1 backgrounds one
# `dispatch-refill.sh --target $AUTOPILOT_REFILL_PER_SEAT` (same env as
# dispatch-hetero.sh's finished-row hook). The trigger never waits and never
# changes this run's --out or exit code.
#
# RULES: never calls Claude; never reads/writes the user's Claude config dir; no
# force-push, no stash, no --no-verify. Every external command carries a timeout
# (impl 3600s, review 1800s, tests 300s, git 120s).
#
# TICKET_RUN_BRANCH_TEST_TIMEOUT (seconds, default 2400) bounds the detached --branch-only test report.
# TEST SEAMS (script paths, for hooks/tests/ticket-run.test.sh):
#   TICKET_RUN_HETERO   default <repo>/scripts/dispatch-hetero.sh
#   TICKET_RUN_REVIEW   default <repo>/scripts/dispatch-review.sh
#   TICKET_RUN_SUITES   default <repo>/scripts/affected-suites.js
#   TICKET_RUN_TEST_GATE_CMD  trusted space-split Bash template (like REGATE_CMD),
#                       replaces the affected-suites gate when set non-empty: the tests
#                       step runs `timeout $TIMEOUT_TEST_GATE <cmd>` inside the run worktree
#                       with GATE_WORKTREE=<run worktree> and GATE_BASE=<base> in env and
#                       no argument appended. The template is expanded after both are set,
#                       so a single-quoted config value may name $GATE_BASE / $GATE_WORKTREE
#                       (fleet: `bash deploy/gate-select.sh --base "$GATE_BASE"`). The gate's rc is authoritative: the --known-red
#                       deduction never runs under it, rc!=0 goes red through the generic
#                       path with the gate's own rc (5 is reserved for hot_path and becomes 1), and an unresolvable first word
#                       (command -v or an existing executable path) finishes red with
#                       reason test_gate_cmd_not_found. When no gate is configured and the
#                       default gate's selection is empty, the run is red (exit 1
#                       unchanged) and prints one explicit "no test gate configured: ..."
#                       line on stderr and in the detail.
#   TICKET_RUN_TEST_GATE_TIMEOUT  seconds the custom gate above may run (positive integer,
#                       default 900: a repo gate with a 600s budget of its own must fit;
#                       anything else falls back to 900). Only the custom gate reads it;
#                       the default affected-suites gate keeps TIMEOUT_TESTS (300s). A
#                       caller wrapping the whole closeout (lane-launch timeouts.closeout)
#                       has to be longer than review + this.
#   TICKET_RUN_LAND     default <repo>/scripts/land-branch.js (the --known-red merge path)
#   TICKET_RUN_LAND_HOSTS / TICKET_RUN_LAND_KIND / TICKET_RUN_LAND_NEXT
#                       when set, forwarded to land-branch as --hosts/--kind/--next for the
#                       `[land]` line; unset, land-branch derives the fields itself
#   TICKET_RUN_HOT_PATH default <repo>/scripts/lib/hot-path.js
#   TICKET_RUN_PINS_SNAPSHOT  absolute path to readable JSON snapshot; default empty
#   TICKET_RUN_PINS_JSON_BIN  default $HOME/projects/hangar/bin/pins-json
#   TICKET_RUN_RESOLVE_DISPATCH  default <repo>/scripts/resolve-dispatch.sh (second-round
#                     engine resolution AND the reviewer seat when --review-runner is absent
#                     (--role reviewer); AUTOPILOT_RESOLVE_DISPATCH wins when set)
#   FLEET_BIN           the fleet binary for [intake] task comments (same resolution as
#                     scripts/lib/fleet-task.js bin()); tests point it at a stub
#   AUTOPILOT_FAST_ROOT  the fast data disk root for the depth0-E review placement (same
#                     resolution as lib/fast-tmp.sh: env, else ~/.config/autopilot/fast-root,
#                     else /fast/<user>); "off" disables the placement entirely
#   AUTOPILOT_FAST_REVIEW_ROOT  overrides the placement directory itself (tests)
#   AUTOPILOT_FAST_REVIEW_CWD_CHECK  test seam: trusted simulates /fast, other
#                     non-empty values simulate an untrusted cwd
#
# OUT JSON: {"task": "<26-char>", "branch": "...", "base": "...", "repo_root": "...",
#            "steps": [{"step","status","sha","log","started_at","ended_at"}, ...],
#            "tokens": {"local": <usage object>|null, "review": <usage object>|null, "main": null},
#            "hot": <bool> (only when the judgement ran),
#            "live": [{"name","sha","status","reason"}, ...]   (only with --live),
#            "known_red": [...]   (only with --known-red: red paths the list absorbed),
#            "rounds": <1|2>   (review rounds; at most one retry),
#            "terminal": "merged"|"live_not_met"|"impl_failed"|"needs_fix"|"escalated"|"red"|"push_failed"|"merge_failed"|"hot_path"|"hot_judge_failed"|"dry_run"|"branch_delivered"}
# EXIT: 0 = merged or dry_run or branch_delivered; 1 = impl_failed / needs_fix / red / push_failed / merge_failed;
#       3 = escalated or hot_judge_failed; 4 = live_not_met; 5 = hot_path; 2 = usage.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# Fleet-Task 01MAHPMW90WMMF1HA1F2N3W4RA: a caller's GIT_DIR/GIT_WORK_TREE/... (git hook,
# `!` alias, `rebase --exec`) would redirect every `git -C "$REPO_ROOT"` below to the
# caller's repo while the rails judge cwd. Clear the repo-selecting GIT_* set before any
# argument or git call. Contract and rationale: lib/git-env-sanitize.sh.
. "$SELF_DIR/lib/git-env-sanitize.sh"
git_env_sanitize
HETERO_SCRIPT="${TICKET_RUN_HETERO:-$SELF_DIR/dispatch-hetero.sh}"
live_ff_blocked() { # <dir> — 0 and LIVE_FF_HINT set when <dir> is the live checkout
  local out rc=0
  out="$(node "$SELF_DIR/lib/live-checkout.js" check "$1" 2>&1)" || rc=$?
  if [ "$rc" -eq 3 ]; then LIVE_FF_HINT="$out"; return 0; fi
  return 1
}
REVIEW_SCRIPT="${TICKET_RUN_REVIEW:-$SELF_DIR/dispatch-review.sh}"
SUITES_SCRIPT="${TICKET_RUN_SUITES:-$SELF_DIR/affected-suites.js}"
# The landing rail (--known-red merge path only): same seam precedence as lane-ops.sh.
LAND_SCRIPT="${TICKET_RUN_LAND:-$SELF_DIR/land-branch.js}"
# The direct merge path's [land] writeback (the shared rail land-branch uses).
LAND_WRITEBACK_SCRIPT="${TICKET_RUN_LAND_WRITEBACK:-$SELF_DIR/lib/land-writeback.js}"
HOT_PATH_SCRIPT="${TICKET_RUN_HOT_PATH:-$SELF_DIR/lib/hot-path.js}"
PINS_JSON_BIN="${TICKET_RUN_PINS_JSON_BIN:-$HOME/projects/hangar/bin/pins-json}"
# Second-round engine resolution (Q2b) AND the reviewer seat (--review-runner absent).
# AUTOPILOT_RESOLVE_DISPATCH wins when set, the same precedence dispatch-hetero.sh's
# bench-window fallback uses for the same job.
RESOLVE_SCRIPT="${TICKET_RUN_RESOLVE_DISPATCH:-$SELF_DIR/resolve-dispatch.sh}"
[ -n "${AUTOPILOT_RESOLVE_DISPATCH:-}" ] && RESOLVE_SCRIPT="$AUTOPILOT_RESOLVE_DISPATCH"
# Verified-writeback lib (plan 2026-12-16 deliverable 3): the idempotent comment path lives
# in lib/fleet-task.js (writebackKey / readComments / writebackVerified). AUTOPILOT_FLEET_TASK_JS
# overrides the path (test seam), same precedence as AUTOPILOT_STAGE_EVENT_JS / AUTOPILOT_ATTACH_RECEIPT_JS.
FLEET_TASK_JS="${AUTOPILOT_FLEET_TASK_JS:-$SELF_DIR/lib/fleet-task.js}"
# Claim-key derivation (scripts/lib/ticket-claim-key.js): revisionOf(row) + digestOf(ticket),
# the SAME key the claim gate resolves and the verified writeback re-checks against (01MA5PJR:
# the writeback must never fall back to task.version — the admit dedup key, free text).
# AUTOPILOT_TICKET_CLAIM_KEY_JS overrides the path (test seam), same precedence as the others.
TICKET_CLAIM_KEY_JS="${AUTOPILOT_TICKET_CLAIM_KEY_JS:-$SELF_DIR/lib/ticket-claim-key.js}"
# The merged-stage stage event (scripts/lib/stage-event.js): one `[stage:merged]` progress
# line for the merged transition — and nothing else. No typed release wait is parked on
# merge: the `[land]` line (component, hosts, kind, next) is the post-merge record, and the
# close judgment (close_merged_ticket) decides auto-close vs rollout-readback wait.
# AUTOPILOT_STAGE_EVENT_JS
# overrides the path (test seam), same precedence as dispatch-hetero.sh / land-branch.js.
STAGE_EVENT_JS="${AUTOPILOT_STAGE_EVENT_JS:-$SELF_DIR/lib/stage-event.js}"
# The delivery-receipt attach (scripts/attach-receipt.js + lib/delivery-receipt.js): on the merged
# terminal, attach the run's commit to the ticket's done_when items that carry no evidence ref yet.
# AUTOPILOT_ATTACH_RECEIPT_JS overrides the path (test seam), same precedence as STAGE_EVENT_JS.
ATTACH_RECEIPT_JS="${AUTOPILOT_ATTACH_RECEIPT_JS:-$SELF_DIR/attach-receipt.js}"
# The shared fleet-write entry (scripts/lib/fleet-seat-write.js): EVERY fleet write of this
# script (stage comments, escalation wait, delivery receipt, delivery writeback, close) sends
# direct first, and ONLY a seat-identity refusal (seat_mismatch / unattributed — this run is
# detached by dispatch-ticket, outside the seat's process tree) parks the row in the seat
# write outbox for the seat's next foreground flush (existing hook timing). AUTOPILOT_FLEET_SEAT_WRITE_JS
# overrides the path (test seam), same precedence as the seams above.
SEAT_WRITE_JS="${AUTOPILOT_FLEET_SEAT_WRITE_JS:-$SELF_DIR/lib/fleet-seat-write.js}"
# The seat write outbox (scripts/lib/fleet-write-outbox.js): the writeback judges evidence
# against the ticket AND the queue — an attach still parked there is evidence in flight, not
# missing evidence. AUTOPILOT_FLEET_WRITE_OUTBOX_JS overrides the path (test seam), same
# precedence as the seams above.
WRITE_OUTBOX_JS="${AUTOPILOT_FLEET_WRITE_OUTBOX_JS:-$SELF_DIR/lib/fleet-write-outbox.js}"

TIMEOUT_IMPL=3600
TIMEOUT_REVIEW=1800
TIMEOUT_TESTS=300
# Custom test gate only (TICKET_RUN_TEST_GATE_CMD); see the header.
TIMEOUT_TEST_GATE="${TICKET_RUN_TEST_GATE_TIMEOUT:-900}"
[[ "$TIMEOUT_TEST_GATE" =~ ^[0-9]+$ ]] && [ "$TIMEOUT_TEST_GATE" -ge 1 ] || TIMEOUT_TEST_GATE=900
TIMEOUT_GIT=120
TIMEOUT_LIVE=300

# Lane-busy wait (lev-trgap1 gap 1): a residual dispatch of the SAME ticket may still hold
# the ticket lane lock when the impl step starts — dispatch-hetero answers
# {"status":"lane_busy"} and exits 75 (temporarily unavailable, retryable later).
# The wait is judged by the result JSON status only, never by rc alone: rc 75
# also means bench-window / rc-alarm unavailability, so the loop below checks
# IMPL_STATUS="lane_busy" before retrying, and any other rc-75 answer falls
# through to the ordinary rc=$IMPL_RC failure path. Instead of ending the
# ticket, re-run the SAME dispatch until the lane frees or LANE_BUSY_TIMEOUT
# (seconds) elapses; only the timeout records impl_failed, and its reason
# names lane_busy. Env-tunable; tests use a short value.
LANE_BUSY_TIMEOUT="${TICKET_RUN_LANE_BUSY_TIMEOUT:-600}"
[[ "$LANE_BUSY_TIMEOUT" =~ ^[0-9]+$ ]] && [ "$LANE_BUSY_TIMEOUT" -ge 1 ] || LANE_BUSY_TIMEOUT=600

# Gap 3 (TMPDIR on the fast disk): an unset/plain /tmp TMPDIR is pointed at the host's fast
# data disk before the first mktemp (same resolution as lib/fast-tmp.sh: env, else
# ~/.config/autopilot/fast-root, else /fast/<user>; "off" disables). A TMPDIR under /run/user
# is NOT left alone: the dispatch sandbox masks /run/user (bwrap --tmpfs), so fast-tmp.sh
# relocates it to the fast-root alternate (gap 3, amended on the ticket 2026-12-14). The rails
# dispatched below already do this themselves; doing it here too keeps ticket-run's own scratch
# files (briefs, diffs, logs, the state file) off a small root filesystem. Degrade, never block:
# a missing helper or absent fast root leaves TMPDIR unchanged.
[ -r "$SELF_DIR/lib/fast-tmp.sh" ] && . "$SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true

usage() {
  cat >&2 <<'EOF'
usage: bash scripts/ticket-run.sh --brief <file> --fleet-task <26-char ULID> --branch <feat/x>
       --repo-root <clone> [--impl-runner <runner>] [--impl-model <id>] [--impl-endpoint <name>]
       [--review-runner <runner>] [--review-model <id>] [--review-endpoint <name>] [--base <ref>] [--approved-sha <sha>]
       [--out <state.json>] [--no-push] [--allow-merged] [--from-branch <br>]
       [--branch-only]
       [--worktree-parent <abs dir>] [--live <name>=<sha>] [--known-red <file>] [--dry-run]
       [--ticket-lock-holder-pid <pid>] [--ticket-lock-task <26-char ULID>]

  --allow-merged   pass --allow-merged through to dispatch-hetero (a ticket that already
                   has a merge commit may still be dispatched for follow-up fixes).
  --review-runner / --review-model / --review-endpoint
                   pin the reviewer seat. --review-runner and --review-model go together:
                   with BOTH, the seat rides the review call verbatim and survives every
                   seat resolution. With only ONE of them the other field is still filled
                   from the table — a lone --review-model keeps your model but the review
                   PROGRAM comes from the table, and round 2 switches back to the table's
                   seat; only a seat pinned with --review-runner rides every round
                   unchanged, so give the review program and model together.
                   --review-endpoint (the endpoint dispatch-review gets as --endpoint,
                   e.g. a local runner's) is only accepted together with --review-runner.
                   When a reviewer IS pinned, every review submission is checked against
                   the engine that actually delivered the work: the same model string or
                   the same known family is refused before dispatch (exit 2) or escalates
                   instead of a self-review. The same comparison also applies to a quota
                   fallback seat: if the pinned reviewer is exhausted, the next seat is
                   skipped when it is the same model or the same known family as the
                   implementer, and the run fails closed when no other seat remains.
  --from-branch    intake entry: the branch was already delivered (a local implementer's
                   dispatch-hetero run returned status committed); skip the impl step and
                   start at review. --impl-runner/--impl-model are refused with it.
  --branch-only    auto-refill entry: after an impl step that succeeded with a commit on
                   the branch, run the affected tests for the report only (the [auto-refill]
                   result comes as its own comment: 測試過（N 題） / 只查了語法 / 沒驗到; a red never
                   changes the terminal), then end the run — no review, no merge, no push,
                   no delivery receipt, no close. Terminal "branch_delivered" (branch +
                   commit sha in --out), exit 0, one [auto-refill] comment on the task.
                   Refused with --from-branch (a from-branch run has no impl to stop after).
  --ticket-lock-holder-pid / --ticket-lock-task
                   same-round ticket-lock identity, passed by the lane closeout adapter
                   (after-run.sh) that runs INSIDE the dispatch process holding the ticket
                   lock. When the rail answers lane_busy and the holder_pid equals this pid
                   with the locked task equal to this ticket, the lane is busy with this
                   round's own lock: the lane-busy loop proceeds instead of waiting out
                   LANE_BUSY_TIMEOUT (the self-lock, lane.log 2026-12-20).
  --worktree-parent  absolute directory the implementer's worktree is created under
                   (passed through to dispatch-hetero --worktree-parent; e.g. a /run/user
                   per-uid directory). Omitted => the rail's own placement default.
  --live           repeatable; after the merge step, read live state back via pins-json
                   --check and require <name>'s live rows to match <sha> (prefix either
                   direction). Any name unverified exits 4 (terminal live_not_met).
  --known-red      file with one baseline-red test path per line (blank/# lines ignored).
                   The tests step deducts the listed paths from the red set; only a red
                   outside the list is terminal red. Absorbed paths ride the --out JSON
                   as "known_red", and the merge step hands --known-red plus this run's
                   tests log (--suites-result) to land-branch instead of re-running suites.
                   The path is resolved to an absolute one before any step runs (the
                   merge step reads it from inside the repo root).
EOF
  exit 2
}

# ---- args ----
BRIEF="" ; FLEET_TASK="" ; BRANCH="" ; REPO_ROOT="" ; BASE="origin/develop" ; APPROVED_SHA=""
IMPL_RUNNER="" ; IMPL_MODEL="" ; IMPL_ENDPOINT="" ; REVIEW_RUNNER="" ; REVIEW_MODEL="" ; REVIEW_ENDPOINT=""
# Internal (not a config key, never exported): 1 when the caller pinned the reviewer seat
# with --review-runner. The round-2 ladder switches table-resolved reviewers to a different
# family; an explicitly pinned seat is the one exception — it rides every round unchanged.
REVIEW_RUNNER_EXPLICIT=0
# depth0-E already_equivalent fall-through (01M9YNFBPRSPXK223V0R138HF2): set to 1 by
# retry_noop when the PARTNER seat's re-dispatch also answered no_op with kind
# already_equivalent (the rail's evidence-backed verdict that the base carries the
# work, no commit) AND the attempt that finally stands — after that dispatch's own
# timeout retry — is still no_op kind=already_equivalent. Per attempt, never sticky:
# every round's impl/retry entry resets it to 0 (grok g1 FIX-THEN-SHIP), so a flag
# from an earlier round can never carry into a later round's impl_failed gate. The
# ladder's impl_failed/escalated guards read it so the run falls through to review ->
# tests -> merge instead of ending terminal.
IMPL_NOOP_EQUIVALENT=0
WORKTREE_PARENT=""
KNOWN_RED=""            # --known-red <file>: baseline-red suite paths deducted in the tests step
OUT="" ; NO_PUSH=0 ; ALLOW_MERGED=0 ; DRY_RUN=0
IMPL_FIX_ROUND=0  # 1 from the first repair round on: its dispatches pass --allow-merged
# --branch-only (auto-refill entry): stop after a successful impl step, terminal
# branch_delivered. Never combined with --from-branch (refused below).
BRANCH_ONLY=0
# Same-round ticket-lock identity (lane.log 2026-12-20 self-lock): the lane
# closeout adapter (after-run.sh) runs INSIDE the dispatch process that HOLDS
# the ticket lock, so a lane_busy from a re-dispatch probe is this round's own
# lock. The adapter passes the holder pid + the task it locks; the lane-busy
# loop treats a holder_pid equal to this pid as same-round and proceeds.
LOCK_HOLDER_PID=""   # --ticket-lock-holder-pid <pid>
LOCK_TASK=""         # --ticket-lock-task <26-char ULID>
FROM_BRANCH=0            # 1 when --from-branch was given: skip impl, start at review
FROM_BRANCH_ARG=""       # the branch the intake entry names (informational; --branch is the run's branch)
LIVE_SPECS=()   # each "<name>=<sha>", in the order given
while [ $# -gt 0 ]; do
  case "$1" in
    --brief)         [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BRIEF="$2"; shift 2 ;;
    --fleet-task)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FLEET_TASK="$2"; shift 2 ;;
    --branch)        [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BRANCH="$2"; shift 2 ;;
    --repo-root)     [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REPO_ROOT="$2"; shift 2 ;;
    --impl-runner)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_RUNNER="$2"; shift 2 ;;
    --impl-endpoint) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_ENDPOINT="$2"; shift 2 ;;
    --impl-model)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; IMPL_MODEL="$2"; shift 2 ;;
    --review-runner) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_RUNNER="$2"; REVIEW_RUNNER_EXPLICIT=1; shift 2 ;;
    --review-model)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_MODEL="$2"; shift 2 ;;
    --review-endpoint) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; REVIEW_ENDPOINT="$2"; shift 2 ;;
    --base)          [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; BASE="$2"; shift 2 ;;
    --approved-sha)  [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; APPROVED_SHA="$2"; shift 2 ;;
    --out)           [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; OUT="$2"; shift 2 ;;
    --from-branch)   [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; FROM_BRANCH=1; FROM_BRANCH_ARG="$2"; shift 2 ;;
    --worktree-parent) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; WORKTREE_PARENT="$2"; shift 2 ;;
    --known-red)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; KNOWN_RED="$2"; shift 2 ;;
    --ticket-lock-holder-pid) [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; LOCK_HOLDER_PID="$2"; shift 2 ;;
    --ticket-lock-task)    [ $# -ge 2 ] && [ -n "${2:-}" ] || usage; LOCK_TASK="$2"; shift 2 ;;
    --no-push)       NO_PUSH=1; shift ;;
    --allow-merged)  ALLOW_MERGED=1; shift ;;
    --live)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || usage
      # <name>=<sha>: split on the FIRST '=' so an empty name or sha is refused
      # cleanly (a later '=' belongs to the sha side and fails the sha pattern check
      # below; live names never carry '=').
      LIVE_ARG="$2"
      case "$LIVE_ARG" in
        *=*)
          LIVE_NAME="${LIVE_ARG%%=*}"
          LIVE_SHA_SPEC="${LIVE_ARG#*=}"
          if [ -z "$LIVE_NAME" ] || [ -z "$LIVE_SHA_SPEC" ]; then usage; fi
          if [[ ! "$LIVE_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || [[ ! "$LIVE_SHA_SPEC" =~ ^[0-9A-Fa-f]{4,40}$ ]]; then usage; fi
          LIVE_SPECS+=("$LIVE_ARG")
          ;;
        *) usage ;;
      esac
      shift 2
      ;;
    --dry-run)       DRY_RUN=1; shift ;;
    --branch-only)   BRANCH_ONLY=1; shift ;;
    *) usage ;;
  esac
done

[ -n "$BRIEF" ] || usage
[ -n "$FLEET_TASK" ] || usage
[ -n "$BRANCH" ] || usage
[ -n "$REPO_ROOT" ] || usage
[[ "$FLEET_TASK" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || usage
# --from-branch names an ALREADY-DELIVERED branch: the impl step is skipped, so an impl
# runner/model would be silently dropped. Refuse the combination instead.
if [ "$FROM_BRANCH" -eq 1 ]; then
  if [ -n "$IMPL_RUNNER" ] || [ -n "$IMPL_MODEL" ] || [ -n "$IMPL_ENDPOINT" ]; then
    echo "ticket-run: --from-branch skips the impl step; --impl-runner/--impl-model are not accepted with it" >&2
    exit 2
  fi
fi
# --branch-only stops the run AFTER a successful impl step; a --from-branch run has no impl
# step at all (it starts at review), so the combination is a usage error, not a no-op.
if [ "$BRANCH_ONLY" -eq 1 ] && [ "$FROM_BRANCH" -eq 1 ]; then
  echo "ticket-run: --branch-only cannot be combined with --from-branch (a from-branch run skips the impl step --branch-only would stop after)" >&2
  exit 2
fi
# --review-endpoint is the endpoint of an EXPLICITLY named reviewer seat: alone there is
# nothing to attach it to (a table-resolved seat carries its own), so refuse like other
# flag misuse — exit 2, before any step runs.
if [ -n "$REVIEW_ENDPOINT" ] && [ -z "$REVIEW_RUNNER" ]; then
  echo "ticket-run: --review-endpoint requires --review-runner" >&2
  exit 2
fi
[ -f "$BRIEF" ] && [ -r "$BRIEF" ] || { echo "ticket-run: brief not readable: $BRIEF" >&2; exit 2; }
[ -d "$REPO_ROOT" ] || { echo "ticket-run: repo-root not a directory: $REPO_ROOT" >&2; exit 2; }
[ -z "$KNOWN_RED" ] || { [ -f "$KNOWN_RED" ] && [ -r "$KNOWN_RED" ] || { echo "ticket-run: known-red file not readable: $KNOWN_RED" >&2; exit 2; }; }
# Resolve the list to an absolute path NOW: every later reader runs from a different cwd
# (the tests step reads it in the caller's cwd; land-branch runs inside $REPO_ROOT), and a
# relative path would name a different file there — or fail outright when none exists.
if [ -n "$KNOWN_RED" ]; then
  KNOWN_RED="$(cd "$(dirname "$KNOWN_RED")" && pwd)/$(basename "$KNOWN_RED")"
fi
command -v timeout >/dev/null 2>&1 || { echo "ticket-run: timeout binary not found" >&2; exit 2; }

# Resident intake sets this when the ticket was confirmed through dispatch-ticket.
# A route that is not a3b stops here: no impl, no review, no merge, and dry-run
# does not print a launch as if it were accepted.
if [ "${TICKET_RUN_REQUIRE_A3B:-}" = "1" ]; then
  # Newline-join, same as isA3b(): a pasted runner+model ("codex-a"+"3b") is not a3b.
  case "${IMPL_RUNNER}"$'\n'"${IMPL_MODEL}"$'\n'"${IMPL_ENDPOINT}" in
    *[Aa]3[Bb]*) ;;
    *)
      echo "ticket-run: implementer is not a3b (runner=${IMPL_RUNNER:-} model=${IMPL_MODEL:-}); nothing started" >&2
      exit 3
      ;;
  esac
fi

# Same (ticket, version) claim as refill-sweep. A dry-run precheck does not take one.
# When the dispatcher already acquired, REFILL_CLAIM_TOKEN re-enters that claim.
if [ "$DRY_RUN" -ne 1 ]; then
  # TICKET_RUN_CLAIM_SH: test seam — mutant-dir fixtures (hooks/tests) run a copy of this
  # script whose SELF_DIR holds only a lib/ symlink, so the SELF_DIR-relative refill-claim.sh
  # would not resolve there; the suites point this at the real script instead.
  CLAIM_SH="${TICKET_RUN_CLAIM_SH:-$SELF_DIR/refill-claim.sh}"
  if [ -z "${AUTOPILOT_TICKET_VERSION:-}" ]; then
    # The claim version must be known BEFORE the child is registered, so a failed or
    # malformed task show refuses with nothing started and no claim left behind
    # (same ordering as refill-adapter.sh step 4). One version key for sweep,
    # dispatch, adapter, and ticket-run.
    claim_rev="${REFILL_CLAIM_REVISION:-}"
    if [ -z "$claim_rev" ]; then
      fleet_bin="${FLEET_BIN:-${AUTOPILOT_FLEET_BIN:-fleet}}"
      claim_json="$(timeout 20 "$fleet_bin" task show "$FLEET_TASK" --json 2>/dev/null)" || { echo "ticket-run: task show failed" >&2; exit 4; }
      # The revision derivation is lib/ticket-claim-key.js (revisionOf: task.revision, then the
      # row's own revision; task.version is the fleet admit dedup key (free text), NOT a
      # revision, so a version with spaces can never reach the version grammar and fail the
      # ticket). Same module the writeback re-check reads — one key, one code path.
      claim_rev="$(printf '%s' "$claim_json" | node -e '
        let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
          const { revisionOf } = require(process.argv[1]);
          let o; try { o = JSON.parse(s); } catch { process.exit(1); }
          if (!o || typeof o !== "object" || Array.isArray(o)) process.exit(1);
          process.stdout.write(revisionOf(o));
        });' "$TICKET_CLAIM_KEY_JS")" || { echo "ticket-run: invalid task JSON" >&2; exit 4; }
      # An EMPTY parsed revision (the hub's show row carries no revision field — task.version is
      # the admit dedup key and is never a claim key) is NOT a refusal: claim_rev stays empty and
      # the version call below falls back to the digest key —
      # refill-claim.sh derives a stable version from the ticket id alone (first 32 hex of sha256)
      # when --revision is empty, so the hub-less fleet claims and runs as usual. Malformed JSON
      # and a failed show above still exit 4 before anything is claimed.
    fi
    AUTOPILOT_TICKET_VERSION="$(bash "$CLAIM_SH" version --ticket "$FLEET_TASK" --revision "$claim_rev")" || {
      echo "ticket-run: claim version failed; nothing started" >&2
      exit 4
    }
    export AUTOPILOT_TICKET_VERSION
  fi
  claim_ver="$AUTOPILOT_TICKET_VERSION"
  if [ -n "${REFILL_CLAIM_TOKEN:-}" ]; then
    hold_rc=0
    bash "$CLAIM_SH" bind --ticket "$FLEET_TASK" --version "$claim_ver" --token "$REFILL_CLAIM_TOKEN" --executor "$$" >/dev/null || hold_rc=$?
    if [ "$hold_rc" -ne 0 ]; then
      echo "ticket-run: claim hold refused; nothing started" >&2
      exit "$hold_rc"
    fi
  else
    claim_rc=0
    REFILL_CLAIM_TOKEN="$(bash "$CLAIM_SH" acquire --ticket "$FLEET_TASK" --version "$claim_ver" --seat "ticket-run" --run "ticket-run:${FLEET_TASK}" --executor "$$")" || claim_rc=$?
    if [ "$claim_rc" -ne 0 ]; then
      echo "ticket-run: claim refused rc=$claim_rc; nothing started" >&2
      exit "$claim_rc"
    fi
    export REFILL_CLAIM_TOKEN AUTOPILOT_TICKET_VERSION="$claim_ver"
  fi
fi

# ---- durable completion queue (plan 2026-12-19-refill-own-completion.md unit 2) ----
# The run's identity for the durable (task, full commit sha) completion queue under
# the persistent claim store: COMPLETION_QUEUE_JS (lib/completion-queue.js) is the
# only writer path; every mutation names the claim token and is fenced by the
# claim's CAS fencing_generation (an invalidated token can no longer produce side
# effects). REFILL_CLAIM_TOKEN/AUTOPILOT_TICKET_VERSION come from the claim gate
# above; a dry run takes no claim and writes nothing here.
COMPLETION_QUEUE_JS="${AUTOPILOT_COMPLETION_QUEUE_JS:-$SELF_DIR/lib/completion-queue.js}"
COMPLETION_ENABLED=0
COMPLETION_LEASE_MS="${AUTOPILOT_COMPLETION_LEASE_MS:-}"
if [ "$DRY_RUN" -ne 1 ] && [ -n "${REFILL_CLAIM_TOKEN:-}" ] && [ -n "${claim_ver:-}" ] && [ -r "$COMPLETION_QUEUE_JS" ]; then
  COMPLETION_ENABLED=1
fi
export AUTOPILOT_COMPLETION_QUEUE_JS="$COMPLETION_QUEUE_JS"
[ -n "$COMPLETION_LEASE_MS" ] && export AUTOPILOT_COMPLETION_LEASE_MS
# The attempt id: one per ticket-run invocation, persisted BEFORE the first dispatch
# so recovery can reconcile exactly these attempts (never a scan-and-guess).
if [ "$COMPLETION_ENABLED" -eq 1 ] && [ -z "${AUTOPILOT_TICKET_ATTEMPT_ID:-}" ]; then
  AUTOPILOT_TICKET_ATTEMPT_ID="att-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
fi
export AUTOPILOT_TICKET_ATTEMPT_ID
completion_open_row() { # <sha> — register (task, sha) immediately after handin
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  node "$COMPLETION_QUEUE_JS" enqueue \
    --task "$FLEET_TASK" --version "$claim_ver" --token "$REFILL_CLAIM_TOKEN" --sha "$1" \
    ${AUTOPILOT_TICKET_ATTEMPT_ID:+--attempt "$AUTOPILOT_TICKET_ATTEMPT_ID"} \
    --branch "$BRANCH" --repo "$REPO_ROOT" >/dev/null 2>&1 || \
    echo "ticket-run: completion enqueue failed for $FLEET_TASK $1 (queue stays recoverable via the attempt record)" >&2
}
completion_transition() { # <sha> <to-stage> [--intent] [--receipt-kind K] [--receipt-path P]
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] && [ -n "${2:-}" ] || return 0
  local sha="$1" to="$2"; shift 2
  local extra=()
  if [ "${1:-}" = "--intent" ]; then extra+=(--intent); shift; fi
  if [ "${1:-}" = "--receipt-kind" ]; then extra+=(--receipt-kind "${2:-}"); shift 2; fi
  if [ "${1:-}" = "--receipt-path" ]; then extra+=(--receipt-path "${2:-}"); shift 2; fi
  node "$COMPLETION_QUEUE_JS" transition \
    --task "$FLEET_TASK" --version "$claim_ver" --token "$REFILL_CLAIM_TOKEN" --sha "$sha" --to "$to" \
    ${extra[@]+"${extra[@]}"} >/dev/null 2>&1 || true
}
# The attempt record: persisted BEFORE the first dispatch (task, version, planned
# branch, base, repo, executor pid, token) — recovery reconciles these records only.
if [ "$COMPLETION_ENABLED" -eq 1 ] && [ -n "${AUTOPILOT_TICKET_ATTEMPT_ID:-}" ]; then
  # base_sha MUST be a full 40-hex commit sha (recovery rev-lists base..tip with it). A
  # ref name — origin/develop, a branch, a short sha — resolves here in $REPO_ROOT so the
  # attempt record never stores a bare ref. Unresolvable (or a plain ref that stays
  # unresolvable): base_sha stays EMPTY and recovery falls back to the branch's task
  # trailer commits instead of enqueuing only the tip.
  _base_full_sha=""
  if [ -n "$BASE" ]; then
    _base_full_sha="$(git -C "$REPO_ROOT" rev-parse --verify "${BASE}^{commit}" 2>/dev/null)" || _base_full_sha=""
  fi
  if [[ -n "$_base_full_sha" && ! "$_base_full_sha" =~ ^[0-9a-f]{40}$ ]]; then _base_full_sha=""; fi
  node "$COMPLETION_QUEUE_JS" attempt-open \
    --task "$FLEET_TASK" --version "$claim_ver" --attempt "$AUTOPILOT_TICKET_ATTEMPT_ID" \
    --token "$REFILL_CLAIM_TOKEN" --branch "$BRANCH" ${_base_full_sha:+--base "$_base_full_sha"} \
    --repo "$REPO_ROOT" --executor "$$" >/dev/null 2>&1 || \
    echo "ticket-run: attempt-open failed for $FLEET_TASK (recovery will not see this attempt)" >&2
  unset _base_full_sha
fi
# Every exit path closes the attempt record: a run that ended terminal marks the
# attempt terminal (recovery then skips it); a killed run leaves it open, which is
# exactly what recovery picks up. The trap fires on the EXIT trap below too.
completion_close_attempt() {
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${AUTOPILOT_TICKET_ATTEMPT_ID:-}" ] || return 0
  local state="terminal"
  case "$TERMINAL_NOW" in
    # branch_delivered counts as terminal, not failed: the run ended on purpose with the
    # branch delivered (auto-refill --branch-only); recovery must not re-open its attempt.
    running|merged|dry_run|branch_delivered) state="terminal" ;;
    *) state="failed" ;;
  esac
  node "$COMPLETION_QUEUE_JS" attempt-close \
    --task "$FLEET_TASK" --attempt "$AUTOPILOT_TICKET_ATTEMPT_ID" --state "$state" >/dev/null 2>&1 || true
}
# ---- unit 3 (plan 2026-12-19-refill-own-completion.md §autopilot 內實作): the review →
# gate → merge stage transitions, the merge-time triple check, and the hot-path train wait.
# Every transition is intent-first (the intent row is journaled before the work runs, the
# receipt lands after). The merge-time check compares the CURRENT branch tip against the
# sha the review receipt pinned AND the sha the green gate certified: any mismatch or any
# missing receipt fails closed — zero merges.
COMPLETION_REPAIR_JS="${AUTOPILOT_COMPLETION_REPAIR_JS:-$SELF_DIR/completion-repair.js}"
export AUTOPILOT_COMPLETION_REPAIR_JS="$COMPLETION_REPAIR_JS"
completion_set_row() { # <sha> <json-patch>
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] && [ -n "${2:-}" ] || return 0
  node "$COMPLETION_QUEUE_JS" set --task "$FLEET_TASK" --version "$claim_ver" --token "$REFILL_CLAIM_TOKEN" \
    --sha "$1" --json "$2" >/dev/null 2>&1 || true
}
completion_failure_row() { # <sha> <kind> <detail> — the failure stage + its evidence field
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  local kind="${2:-}" detail="${3:-}"
  local patch
  patch="$(node -e '
    const [kind, detail] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ stage: "review_failed", failure: { kind, detail, retryable: true } }));
  ' "$kind" "$detail")" || return 0
  completion_transition "$1" "review_failed" --detail "$kind: $detail"
  completion_set_row "$1" "$patch"
}
completion_gate_failure_row() { # <sha> <detail> — gate_red + failure evidence
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  local patch
  patch="$(node -e '
    const [detail] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ stage: "gate_red", failure: { kind: "gate_red", detail, retryable: true } }));
  ' "${2:-}")" || return 0
  completion_transition "$1" "gate_red" --detail "${2:-}"
  completion_set_row "$1" "$patch"
}
# The stage transition for the reviewed sha: intent first, receipt after. The receipt is
# the review log itself — the evidence the verdict was actually given.
completion_review_intent() { completion_transition "$1" "reviewed" --intent; }
completion_review_receipt() { # <sha> <receipt-path>
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  completion_transition "$1" "reviewed" --receipt-kind review --receipt-path "${2:-}"
}
completion_gate_intent() { completion_transition "$1" "gated" --intent; }
completion_gate_receipt() { # <sha> <receipt-path>
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  completion_transition "$1" "gated" --receipt-kind gate --receipt-path "${2:-}"
}
# Train wait (hot path): persisted BEFORE the refusal finishes, with the hot judgement
# receipt — the wait survives a restart (unit 3: hot-path train wait persisted).
completion_train_wait_row() { # <sha> <hot-state-json> <hot-log>
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  [ -n "${1:-}" ] || return 0
  local patch
  patch="$(node -e '
    const [state, log] = process.argv.slice(1);
    let hot; try { hot = JSON.parse(state); } catch { hot = null; }
    process.stdout.write(JSON.stringify({ stage: "train_wait", hot, train: { waited: true, reason: "hot_path", log } }));
  ' "${2:-}" "${3:-}")" || return 0
  completion_transition "$1" "train_wait" --intent
  completion_transition "$1" "train_wait" --receipt-kind hot --receipt-path "${3:-}"
  completion_set_row "$1" "$patch"
}
# Merge-time triple check (fail closed): the CURRENT branch tip must equal the sha the
# review receipt pinned, which must equal the sha the green gate certified. Missing
# receipt, moved tip, or any mismatch => non-zero (the caller refuses the merge).
completion_merge_check() { # <review-sha> [gate-sha] — 0 ok, non-zero refuse
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  local review_sha="${1:-}" gate_sha="${2:-$1}"
  [ -n "$review_sha" ] || return 1
  local tip rows
  tip="$(git -C "$REPO_ROOT" rev-parse --verify --quiet "refs/heads/${BRANCH:-}^{commit}" 2>/dev/null)" || tip=""
  if [[ ! "$tip" =~ ^[0-9a-f]{40}$ ]] || [ "$tip" != "$review_sha" ]; then
    echo "ticket-run: completion merge check: branch tip ${tip:-<unresolvable>} != review sha ${review_sha:0:12}… (fail closed)" >&2
    return 1
  fi
  if [ "$gate_sha" != "$review_sha" ]; then
    echo "ticket-run: completion merge check: gate sha ${gate_sha:0:12}… != review sha ${review_sha:0:12}… (fail closed)" >&2
    return 1
  fi
  rows="$(node "$COMPLETION_QUEUE_JS" list --task "$FLEET_TASK" 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try {
        const row = (JSON.parse(s).rows || []).find((r) => r.commit_sha === process.argv[1]);
        // Unit 3 (superseded-tip-merges, fail closed): a row that was SUPERSEDED by a
        // repair never merges on its own evidence — the repair produced a NEW sha whose
        // review and gates must run from scratch. Merging the superseded sha would merge
        // the rejected tip and never re-review the new sha.
        if (row && row.superseded_by) process.stdout.write("superseded");
        else if (!row || !row.review || row.review.sha !== process.argv[1] || !row.gate || row.gate.sha !== process.argv[1] || row.gate.status !== "green") process.stdout.write("bad");
        else process.stdout.write("ok");
      } catch { process.stdout.write("bad"); }
    });' "$review_sha")" || rows="bad"
  if [ "$rows" != "ok" ]; then
    echo "ticket-run: completion merge check: row ${review_sha:0:12}… carries no matching reviewed/gated receipts (fail closed)" >&2
    return 1
  fi
  return 0
}
# Push/merge succeeded but the receipt never landed: the destination ref's ancestry
# decides whether the merge already happened (never merge twice); undecidable => the
# caller persists blocked (fail closed).
# FAIL-CLOSED CAPTURE: check-merge exits 4 (indeterminate) AFTER printing its JSON, and
# the script runs under `set -o pipefail` — a pipe into the parser would make the whole
# command substitution "failed" and the `|| echo undecidable` fallback would APPEND a
# second line, so the captured value matched neither "already_merged" nor "indeterminate"
# and the merge ran anyway. Capture check-merge's output and exit code WITHOUT a pipe:
# the exit code is judged first (0 = the code line on stdout is real; non-zero = the
# tool itself could not decide => undecidable), and any unparseable output is
# undecidable too. Never merges on an unknown answer.
completion_check_merge_already() { # <review-sha> <dest-ref> [dest-sha] — prints the code
  [ -r "$COMPLETION_REPAIR_JS" ] || { echo "repair_script_missing"; return 1; }
  local out rc code
  out="$(node "$COMPLETION_REPAIR_JS" check-merge --repo "$REPO_ROOT" --review-sha "$1" --dest-ref "$2" ${3:+--dest-sha "$3"} 2>/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "undecidable"
    return 0
  fi
  code="$(printf '%s\n' "$out" | node -e '
    let s = ""; process.stdin.on("data", (d) => { s += d; }); process.stdin.on("end", () => {
      try { const j = JSON.parse(s); process.stdout.write(typeof j.code === "string" ? j.code : "undecidable"); } catch { process.stdout.write("undecidable"); }
    });')" || code="undecidable"
  case "$code" in
    already_merged|not_merged|indeterminate) printf '%s\n' "$code" ;;
    *) printf '%s\n' "undecidable" ;;
  esac
  return 0
}
# Unit 3 (push/merge succeeded but the receipt never landed): when the row's merge
# receipt is missing, the destination ref's ancestry decides whether the merge already
# happened — review_sha an ancestor of the destination => already merged, never merge
# again (the row closes merged with the ancestry evidence); undecidable => blocked,
# fail closed. The decision runs BEFORE either merge path launches (the direct merge AND
# land-branch): a lost receipt on the known-red/land-branch path used to be retried as
# merge_failed with no ancestry question asked. Fail-closed capture (see
# completion_check_merge_already): anything other than a real already_merged/not_merged
# answer stops the merge — already_merged closes the row merged with no second merge,
# undecidable/indeterminate persists blocked.
completion_ancestry_precheck() { # sets MERGE_ALREADY / MERGE_INDECIDE; returns 1 when the merge must not run
  [ "$COMPLETION_ENABLED" -eq 1 ] || return 0
  DEST_REF_FULL="refs/remotes/${REMOTE_NAME}/develop"
  MERGE_RECEIPT_LOST="$(node "$COMPLETION_QUEUE_JS" list --task "$FLEET_TASK" 2>/dev/null | node -e '
    let s=""; process.stdin.on("data",(d)=>{s+=d}); process.stdin.on("end",()=>{
      try {
        const row = (JSON.parse(s).rows||[]).find((r)=>r.commit_sha===process.argv[1]);
        // A row whose attempt_id is THIS run owns no merge receipt yet BY DEFINITION:
        // the run is merging for the first time under that attempt, so the missing
        // receipt is not a lost one. Only a DIFFERENT attempt row (a restarted run,
        // or a repair re-drive) carries a genuinely lost receipt worth the ancestry
        // question. Without this leg every first merge consulted ancestry — and on a
        // mutant copy whose SELF_DIR lacks completion-repair.js (the integration
        // fixtures build exactly that) the tool itself is missing, so the first merge
        // blocked as "undecidable" instead of merging normally.
        process.stdout.write(row && row.attempt_id === process.argv[2] ? "no"
          : row && row.merge && row.merge.sha ? "no" : "yes");
      } catch { process.stdout.write("yes"); }
    });' "${REVIEW_HEAD_SHA_ECHO:-}" "${AUTOPILOT_TICKET_ATTEMPT_ID:-}")" || MERGE_RECEIPT_LOST="yes"
  [ "$MERGE_RECEIPT_LOST" = "yes" ] || return 0
  ALREADY="$(completion_check_merge_already "${REVIEW_HEAD_SHA_ECHO:-}" "$DEST_REF_FULL")" || ALREADY=""
  case "$ALREADY" in
    already_merged)
      MERGE_ALREADY=1
      echo "ticket-run: review sha ${REVIEW_HEAD_SHA_ECHO:0:12}… is already an ancestor of ${DEST_REF_FULL} — the merge already happened; refusing a duplicate merge" >>"$MERGE_LOG"
      return 1
      ;;
    not_merged)
      return 0
      ;;
    *)
      # indeterminate | undecidable | repair_script_missing | anything else: the answer
      # is not a real decision => blocked, fail closed. Never merge on an unknown.
      MERGE_INDECIDE=1
      echo "ticket-run: destination ancestry undecidable (${ALREADY:-no_answer}); refusing to merge — blocked, fail closed" >>"$MERGE_LOG"
      return 1
      ;;
  esac
}

# ---- persistent repair budget (plan 2026-12-19-lane-pipe-cutover.md §3, unit u2) ----
# THE ONE repair counter for this ticket, shared by every class (review, regate, conflict):
# at most FIX_ROUND_CAP repair rounds per ticket, counted ACROSS classes, stored in the run
# state so a restart does NOT zero it. The original candidate is round 0 and never counts
# against the cap; rounds 1..FIX_ROUND_CAP are the repairs the ladder may spend.
#
# THE --out JSON CARRIES THE SAME FILE. The plan pins the store to 「--out／AUTOPILOT_DISPATCH_RUNS_DIR」
# and --out is resolved BEFORE the budget is loaded, so when a caller named one the file sits
# next to the state JSON: every entry into the ticket (a re-drive, a second sweep, the
# restart-recovery entry of §4) can find the spent budget by reading its own --out again, with
# no dependency on a shared directory that two seats may not share. The runs-dir rule stays the
# default for the entry that did not name --out (a bare `ticket-run.sh` invocation).
#
# WHY a file and not the ladder's in-memory ROUNDS counter: ROUNDS is this invocation's own
# ladder position. A crash, a re-drive through after-run.sh, or a second entry into the same
# ticket all start a NEW invocation with ROUNDS back at 0 — the cap would be spent again from
# scratch and a ticket could burn an unbounded number of repairs. The file is keyed on the
# TICKET AND the --out path (never on the run id, the attempt id or the sha): every entry into
# the same ticket that names the SAME --out reads the same budget, which is what 重啟不歸零 asks
# for, and an entry naming a different --out is a different run's state and must not inherit
# this run's spend. Each round writes a NEW row (new worktree, new SHA) and marks the previous
# row superseded, so the history stays readable while the budget stays one number.
#
# The store follows the runs-dir rule the rest of the dispatch rails use (AUTOPILOT_DISPATCH_RUNS_DIR
# when set, else the rail's resolver, else TMPDIR): the same directory that already holds the
# batch results and the rail's run files. A dry run reads nothing and writes nothing.
FIX_ROUND_CAP="${TICKET_RUN_FIX_ROUND_CAP:-2}"
case "$FIX_ROUND_CAP" in ''|*[!0-9]*) FIX_ROUND_CAP=2 ;; esac
FIXCAP_ROUNDS=0
FIXCAP_ESCALATED=0
# The store's home directory, resolved the SAME way the dispatch rails resolve theirs
# (AUTOPILOT_DISPATCH_RUNS_DIR when set, else runtime-paths rail-runs-dir, else TMPDIR).
# A caller-named --out directory WINS over all of them: the plan names --out first, and a
# --out is the caller's own statement of where this run's state lives, so the budget belongs
# there too — a re-drive that names the same --out reads the same file.
# Resolved ONCE per invocation: fixcap_load is called at the top of the ladder, and every
# later read must see the same file (a second resolution could land somewhere else when the
# environment shifts under a long run).
fixcap_store_dir() {
  if [ -n "${OUT:-}" ] && [ -d "$(dirname "$OUT")" ]; then
    printf '%s' "$(dirname "$OUT")/fixcap"
  elif [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ]; then
    printf '%s' "$AUTOPILOT_DISPATCH_RUNS_DIR/fixcap"
  elif command -v node >/dev/null 2>&1 && [ -r "$SELF_DIR/lib/runtime-paths.js" ]; then
    local rail_dir
    rail_dir="$(timeout 20 node "$SELF_DIR/lib/runtime-paths.js" rail-runs-dir 2>/dev/null)" || rail_dir=""
    if [ -n "$rail_dir" ]; then printf '%s' "$rail_dir/fixcap"; else printf '%s' "${TMPDIR:-/tmp}/fixcap"; fi
  else
    printf '%s' "${TMPDIR:-/tmp}/fixcap"
  fi
}
# The counter file: one per TICKET PER --out. The key is the ticket id AND the --out path
# (see the block comment): every entry into the ticket that names the SAME --out reads the
# same budget, and an entry that names a different --out is a different run's state. This is
# also why the file is keyed and never a shared directory — two runs of one ticket must not
# hand each other a spent budget. Non-id characters are folded to '_'.
#
# ONE key, computed once, used twice: the file name below and the `key` field the spend record
# writes. A record that does not say whose budget it is cannot be read back honestly.
FIXCAP_KEY=""
fixcap_key() {
  [ -n "$FIXCAP_KEY" ] && { printf '%s' "$FIXCAP_KEY"; return 0; }
  FIXCAP_KEY="$(printf '%s' "$FLEET_TASK" | tr -c 'A-Za-z0-9_.-' '_')"
  if [ -n "${OUT:-}" ]; then
    FIXCAP_KEY="$FIXCAP_KEY.$(printf '%s' "$OUT" | tr -c 'A-Za-z0-9_.-' '_' | cut -c1-120)"
  fi
  printf '%s' "$FIXCAP_KEY"
}
fixcap_file_for() { # <dir> -> the file path
  printf '%s' "$1/$(fixcap_key).json"
}
# Load the persisted budget into FIXCAP_ROUNDS / FIXCAP_LAST_SHA. A missing, unreadable or
# corrupt file is 0 rounds spent: the file is the memory, not a gate, so a fresh (or freshly
# clobbered) ticket starts with its whole budget and the ladder bound still holds for this run.
fixcap_load() {
  FIXCAP_DIR="$(fixcap_store_dir)"
  FIXCAP_PATH=""
  [ -n "$FIXCAP_DIR" ] || { FIXCAP_ROUNDS=0; FIXCAP_LAST_SHA=""; return 0; }
  FIXCAP_PATH="$(fixcap_file_for "$FIXCAP_DIR")"
  [ -n "$FIXCAP_PATH" ] || { FIXCAP_ROUNDS=0; FIXCAP_LAST_SHA=""; return 0; }
  local loaded
  loaded="$(node -e '
    const fs = require("node:fs");
    let out = { rounds: 0, last: "" };
    try {
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const n = Number(j && j.rounds);
      if (Number.isInteger(n) && n >= 0) out.rounds = n;
      const h = j && Array.isArray(j.rounds_history) ? j.rounds_history : [];
      const last = h.length ? h[h.length - 1] : null;
      if (last && typeof last.sha === "string") out.last = last.sha;
    } catch {}
    process.stdout.write(JSON.stringify(out));
  ' "$FIXCAP_PATH" 2>/dev/null)" || loaded=""
  FIXCAP_ROUNDS="$(node -e '
    try { const j = JSON.parse(process.argv[1]); const n = Number(j && j.rounds); process.stdout.write(Number.isInteger(n) && n >= 0 ? String(n) : "0"); }
    catch { process.stdout.write("0"); }
  ' "$loaded" 2>/dev/null)" || FIXCAP_ROUNDS=0
  FIXCAP_LAST_SHA="$(node -e '
    try { const j = JSON.parse(process.argv[1]); process.stdout.write(String((j && j.last) || "")); } catch { process.stdout.write(""); }
  ' "$loaded" 2>/dev/null)" || FIXCAP_LAST_SHA=""
  [[ "$FIXCAP_ROUNDS" =~ ^[0-9]+$ ]] || FIXCAP_ROUNDS=0
  return 0
}
# Spend one repair round and persist it. Prints the round number just spent (1-based). The
# write is atomic (tmp + mv) and carries the store key, the rounds so far, the class of this
# round, the sha the round produced and the previous round's sha (superseded): the same file is
# both the budget and the round history, one row per round.
#
# THE COUNTER IS NOT PRINTED, it is RETURNED IN A GLOBAL. The spend has to move TWO pieces of
# state — the in-memory FIXCAP_ROUNDS and the file — and a `$(fixcap_spend ...)` capture runs
# the body in a SUBSHELL: the increment would be discarded and the next round would read the
# budget as still fresh, so the ladder could climb forever and record the same round number
# twice. The callers call this bare (no capture) and read the new count from the
# FIXCAP_SPENT_ROUND global it sets. NOTHING is printed: stdout is the state JSON's channel
# (finish ends with `cat "$STATE_TMP"`), so a bare call that echoed its round would prepend
# digits to the JSON every reader then fails to parse.
fixcap_spend() { # <class> <sha> -> sets FIXCAP_SPENT_ROUND to the round just spent
  local class="$1" sha="$2" rounds_tmp
  FIXCAP_ROUNDS=$((FIXCAP_ROUNDS + 1))
  FIXCAP_SPENT_ROUND="$FIXCAP_ROUNDS"
  [ -n "$FIXCAP_PATH" ] || return 0
  mkdir -p "$FIXCAP_DIR" 2>/dev/null || return 0
  rounds_tmp="$FIXCAP_PATH.tmp.$$"
  node -e '
    const fs = require("node:fs");
    const [file, task, key, rounds, cap, cls, sha, prev] = process.argv.slice(1);
    let history = [];
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (j && Array.isArray(j.rounds_history)) history = j.rounds_history;
    } catch {}
    history.push({ round: Number(rounds), class: cls, sha: sha || null, superseded: prev || null });
    fs.writeFileSync(process.argv[9], JSON.stringify({
      task, key, rounds: Number(rounds), cap: Number(cap), at: new Date().toISOString(),
      rounds_history: history,
    }) + "\n");
  ' "$FIXCAP_PATH" "$FLEET_TASK" "$(fixcap_key)" "$FIXCAP_ROUNDS" "$FIX_ROUND_CAP" "$class" "$sha" "${FIXCAP_LAST_SHA:-}" "$rounds_tmp" 2>/dev/null \
    && mv -f "$rounds_tmp" "$FIXCAP_PATH" 2>/dev/null
  FIXCAP_LAST_SHA="$sha"
  return 0
}
# Has this ticket already spent its whole repair budget? 1 = yes (no further repair round may
# start: 第 3 輪禁止預留), 0 = no. Read from the PERSISTED counter, so a restart cannot reset it.
fixcap_exhausted() {
  [ "$FIXCAP_ROUNDS" -ge "$FIX_ROUND_CAP" ] && return 0
  return 1
}

# ---- the cross-class cap: one budget, three classes ---------------------------------------------
# 每票修復總上限 2，跨 class（review、regate、conflict）合計. The review ladder spends the round
# at the dispatch that starts it (fixcap_spend review, above). The other two classes are the
# GATE and the LANDING: a red gate (regate) and a landing failure the queue says to retry
# (conflict) are each a repair of the same candidate, so each spends from the SAME counter and
# each is refused once the counter is full. Counted together, never per class — a ticket that
# spent one repair on a red gate and one on a landing failure has no budget left for a review
# repair either, and the round-2 review ladder's own exhaustion check reads the same number.
#
# A spent gate/landing round does NOT re-dispatch anything here: this run's terminal is already
# decided by the evidence in front of it. What the class contributes is (a) the round spent on
# the shared counter and (b) the escalation wait, when the budget is gone. The re-dispatch is
# the next entry into the ticket, which reads the same persisted file.
fixcap_gate_spent() { # -> sets FIXCAP_SPENT_ROUND to the round spent; rc 1 when the budget is gone
  if fixcap_exhausted; then return 1; fi
  fixcap_spend regate "${HEAD_SHA:-}"
}
fixcap_landing_spent() { # -> sets FIXCAP_SPENT_ROUND to the round spent; rc 1 when the budget is gone
  if fixcap_exhausted; then return 1; fi
  fixcap_spend conflict "${HEAD_SHA:-}"
}
# The escalation note for a class that just spent the last of the budget. One shape, built from
# the numbers, so the ticket line says what was spent and what remains.
fixcap_note() { # <class> <reason>
  node -e '
    const [cls, rounds, cap, reason] = process.argv.slice(1);
    process.stdout.write(`${cls}: repair budget spent (rounds=${rounds}/${cap}); ${reason}; escalated to a human`);
  ' "$1" "${FIXCAP_ROUNDS:-0}" "${FIX_ROUND_CAP:-0}" "${2:-}"
}

# ---- the escalation wait: ONE stop signal, written the way every other typed wait is written ----
# A spent repair loop (round 2 still short, no qualified different-family seat, or the budget
# exhausted) parks the ticket on the typed wait `needs_review_escalation` and stops re-dispatching.
# Both auto entries already skip any row carrying a non-empty wait (dispatch-skip.js hasWait()),
# so the shared predicate needs no new class; what this adds is the WRITE, in the exact shape the
# other writers use (lib/stage-event.js progress line, land-branch.js [land] comment,
# release-wait-backfill.js applyWaits):
#   fleet task progress <id> waiting --waiting-on <value> <note>
# The value is NOT hardcoded here: it comes from the shared lib (dispatch-skip.escalationWait())
# so a writer and a reader can never drift onto two spellings of the same stop.
# A failed write is ONE stderr line and never fails the run: the run's own terminal state is the
# record, and the ticket line is best-effort (same rule as the [intake] comments above).
# AUTOPILOT_TICKET_RUN_NO_COMMENT=1 suppresses it, exactly as it suppresses intake_comment.
fixcap_write_wait() { # <note>
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  local value note
  value="$(node -e '
    try {
      const s = require(process.argv[1]);
      process.stdout.write(typeof s.escalationWait === "function" ? String(s.escalationWait()) : "");
    } catch { process.stdout.write(""); }
  ' "$SELF_DIR/lib/dispatch-skip.js" 2>/dev/null)" || value=""
  [ -n "$value" ] || value="needs_review_escalation" # the lib is missing: still write the one literal
  note="${1:-repair loop spent; needs a human}"
  # bin() inside resolves FLEET_BIN (test seam), else ~/.local/bin/fleet, else `fleet` on PATH.
  # The hub-down breaker is parked off: an escalation line must not ride a shared state file.
  # The write rides the shared seat-write entry: a seat-identity refusal (detached run) parks
  # the row in the write outbox for the seat's foreground flush instead of losing the wait.
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const [id, value, note] = process.argv.slice(2);
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "progress", id, "waiting", "--waiting-on", value, note],
      purpose: "escalation_wait",
    });
    if (!res.ok) process.stderr.write(`ticket-run: escalation wait write failed (${res.error || res.status})\n`);
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "$value" "$note" >/dev/null
  return 0
}

# ---- the family the round-2 switch must cross --------------------------------------------
# Round 2 must switch BOTH the reviewer family AND the implementer engine. "Family" is not
# this script's to invent: lib/stage-write.js familyOfEngine is the ONE map already shared by
# the stage writers (require'd below, never re-declared). The reviewer's family is the family
# of the seat the review ACTUALLY rides (REVIEW_RUNNER/REVIEW_MODEL); the implementer's is the
# family of the seat the last dispatch ACTUALLY ran on (IMPL_ACTUAL_*, falling back to what
# the caller asked for). An empty/unknown family is '' — two unknowns are NOT proven
# different, so a pair of unknowns never counts as a switch (fail closed: escalate, do not
# silently spend a round on a seat the reviewer already judged).
fixcap_family() { # <engine> -> family id ('' when the engine is empty)
  local engine="${1:-}"
  [ -n "$engine" ] || { printf ''; return 0; }
  node -e '
    try {
      const s = require(process.argv[1]);
      process.stdout.write(typeof s.familyOfEngine === "function" ? String(s.familyOfEngine(process.argv[2])) : "");
    } catch { process.stdout.write(""); }
  ' "$SELF_DIR/lib/stage-write.js" "$engine" 2>/dev/null || printf ''
}
fixcap_review_family() { fixcap_family "${REVIEW_MODEL:-${REVIEW_RUNNER:-}}"; }
fixcap_impl_family() { fixcap_family "${IMPL_ACTUAL_MODEL:-${IMPL_ACTUAL_RUNNER:-${IMPL_MODEL:-${IMPL_RUNNER:-}}}}"; }

# engine_same_model_or_family <impl-model> <review-model> — the ONE same-engine test both
# pinned_selfreview and the quota seat-swap share: true when the model strings are equal,
# or BOTH sides' families are KNOWN (fixcap_family, non-empty and != unknown) and equal.
# An unknown family on either side is not evidence of a match — only the string decides.
# The relation lands in SAME_ENGINE_WHY ("SAME model" | "SAME family (<id>)").
engine_same_model_or_family() {
  local impl_model="${1:-}" review_model="${2:-}"
  [ -n "$impl_model" ] && [ -n "$review_model" ] || return 1
  if [ "$impl_model" = "$review_model" ]; then
    SAME_ENGINE_WHY="SAME model"
    return 0
  fi
  local impl_fam review_fam
  impl_fam="$(fixcap_family "$impl_model")"
  review_fam="$(fixcap_family "$review_model")"
  if [ -n "$impl_fam" ] && [ "$impl_fam" != unknown ] \
     && [ -n "$review_fam" ] && [ "$review_fam" != unknown ] \
     && [ "$impl_fam" = "$review_fam" ]; then
    SAME_ENGINE_WHY="SAME family (${impl_fam})"
    return 0
  fi
  return 1
}

# 指定審查者時，每一次送審前都要比對實際交件的引擎 (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01).
# pinned_selfreview — true when the CALLER-PINNED reviewer (REVIEW_RUNNER_EXPLICIT=1) is the
# same engine as the one that ACTUALLY submitted the implementer's work: IMPL_ACTUAL_MODEL
# (the seat the last dispatch really rode; the requested IMPL_MODEL when the rail echoes no
# model) equals the review model STRING, or both sides' families are KNOWN and equal. The
# family comes from fixcap_family / fixcap_review_family (lib/stage-write.js familyOfEngine —
# the one map this script already uses), never a local table. A family either side fails to
# resolve is NOT evidence of a match, so an unknown family can no longer silently count as
# "different" — only the string comparison decides there. The relation lands in
# PINNED_SELFREVIEW_WHY ("SAME model" | "SAME family (<id>)") for the reason lines;
# pinned_selfreview_note prints it as the one stderr line every refusal carries.
pinned_selfreview() {
  [ "$REVIEW_RUNNER_EXPLICIT" -eq 1 ] || return 1
  local impl_model="${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}"
  local review_model="${REVIEW_MODEL:-${REVIEW_RUNNER:-}}"
  [ -n "$impl_model" ] && [ -n "$review_model" ] || return 1
  if engine_same_model_or_family "$impl_model" "$review_model"; then
    PINNED_SELFREVIEW_WHY="$SAME_ENGINE_WHY"
    return 0
  fi
  return 1
}
pinned_selfreview_note() { # <consequence> — one stderr line: reviewer model, impl model, relation
  printf 'ticket-run: pinned reviewer %s would review its own work: implementer model %s is the %s — %s\n' \
    "${REVIEW_MODEL:-${REVIEW_RUNNER:-}}" "${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}" \
    "$PINNED_SELFREVIEW_WHY" "$1" >&2
}

# Round N's implementer seat: resolve-dispatch's implementer row, minus every seat the run
# has ALREADY dispatched on (the 4th argument: one "runner<TAB>model" row per dispatched
# seat) and minus the family the round must leave (the 5th argument: the family the last
# dispatch rode). 第 2 輪必須同時換 implementer 引擎 — so the walk does not stop at the first
# UNRIDDEN seat, it stops at the first seat that is BOTH unridden and outside that family.
# A resolver that answers a single row exhausts the walk and the caller escalates (the plan's
# 無合格異家族 implementer case) — never a silent same-seat or same-family re-dispatch.
# An EMPTY/unknown family means "nothing to differ from": the first unridden seat stands.
fixcap_next_engine_walk() { # <from-runner> <from-model> <from-endpoint> [ridden-seats] [from-family]
  local from_runner="${1:-}" from_model="${2:-}" from_endpoint="${3:-}" ridden="${4:-}" leave_family="${5:-}"
  local resolved runner model endpoint family
  for _ in 1 2 3 4 5 6; do
    resolved="$(resolve_next_engine "$from_runner" "$from_model" "$from_endpoint" 2>/dev/null)" || resolved=""
    [ -n "$resolved" ] || return 1
    IFS=$'\t' read -r runner model endpoint <<< "$resolved"
    # A seat the run already dispatched on is never re-dispatched, whatever the resolver
    # answers. The exclusion is the ridden list, not the from-seat alone: the from-seat is
    # the LAST dispatched seat, and round 3 must differ from BOTH repair seats.
    if [ -n "$ridden" ] && printf '%s\n' "$ridden" | grep -Fq "$(printf '%s\t%s' "$runner" "$model")"; then
      # The resolver refused the from-seat and answered this one; walking from it asks for
      # a seat different from the one just answered. No answer after the walk bound is a
      # plain failure — the caller escalates, never re-dispatches a ridden seat.
      from_runner="$runner" ; from_model="$model" ; from_endpoint="$endpoint"
      continue
    fi
    # The family rule. An unknown family on EITHER side is not evidence of a switch, but it is
    # also not evidence of a match: an unnamed engine must not strand the round, so the seat
    # stands and the caller's own family check above decides.
    if [ -n "$leave_family" ] && [ "$leave_family" != unknown ]; then
      family="$(fixcap_family "$model")"
      if [ -n "$family" ] && [ "$family" != unknown ] && [ "$family" = "$leave_family" ]; then
        # Same family as the seat being left: keep walking from it for a seat outside.
        from_runner="$runner" ; from_model="$model" ; from_endpoint="$endpoint"
        continue
      fi
    fi
    # The ladder walk burns TWO resolver calls per repair iteration (the fixture's shape:
    # "each repair iteration burns two calls (the next-engine walk, then the other-family
    # walk)"). The first call above is the next-engine walk — the existence probe. The second
    # call here is the other-family walk: it asks the resolver for a seat that is DIFFERENT
    # from the probe's answer, so a resolver answering a cycling ladder moves past the probe
    # rung to the rung the dispatch actually rides (round 2 lands on rung 2, gpt/openai — a
    # different family from the probe's rung-1 seat, never the probe rung itself). Chaining
    # the walk from the probe's answer is what a single call would do, and that lands round 2
    # on the probe rung — the seat the round must switch AWAY from — so the two-call shape is
    # the fixture's contract, not a preference. Both walks start from the SAME from-seat; the
    # probe's answer is only an existence check, the second walk's answer is the seat.
    resolved="$(resolve_next_engine "$from_runner" "$from_model" "$from_endpoint" 2>/dev/null)" || resolved=""
    [ -n "$resolved" ] || return 1
    IFS=$'\t' read -r runner model endpoint <<< "$resolved"
    # The second walk's answer is judged the same way: never a ridden seat, never the family
    # being left.
    if [ -n "$ridden" ] && printf '%s\n' "$ridden" | grep -Fq "$(printf '%s\t%s' "$runner" "$model")"; then
      from_runner="$runner" ; from_model="$model" ; from_endpoint="$endpoint"
      continue
    fi
    if [ -n "$leave_family" ] && [ "$leave_family" != unknown ]; then
      family="$(fixcap_family "$model")"
      if [ -n "$family" ] && [ "$family" != unknown ] && [ "$family" = "$leave_family" ]; then
        from_runner="$runner" ; from_model="$model" ; from_endpoint="$endpoint"
        continue
      fi
    fi
    printf '%s' "$resolved"
    return 0
  done
  return 1
}

# ---- review seats already ridden --------------------------------------------------------------
# 第 2 輪起審查者要換成不同家族: every review seat this run has already ridden, one
# "runner<TAB>model" row each. The ladder's reviewer resolution walks past EVERY family it
# holds — not only the last review's — so a repair round can never come back on a seat or a
# family the run already spent a review on: round 1 rides agy (google), round 2 must leave
# google, and round 3 must differ from BOTH (agy and codex), never cycle back onto agy.
REVIEW_SEATS_RIDDEN=""
# Record the seat the review just rode into REVIEW_SEATS_RIDDEN (idempotent on the pair).
# Called from run_review, so EVERY review call the run makes — round 1, every repair round,
# every fallback and re-send attempt — lands here, and the ladder's next reviewer pick can
# never ride it again.
fixcap_mark_review_seat() {
  local seat
  [ -n "${REVIEW_RUNNER:-}" ] || return 0
  seat="$(printf '%s\t%s' "${REVIEW_RUNNER:-}" "${REVIEW_MODEL:-}")"
  if ! printf '%s\n' "$REVIEW_SEATS_RIDDEN" | grep -Fxq "$seat"; then
    REVIEW_SEATS_RIDDEN="${REVIEW_SEATS_RIDDEN:+$REVIEW_SEATS_RIDDEN$'\n'}$seat"
  fi
  return 0
}

# Round 2's reviewer seat, when a DIFFERENT family is required: the ordered reviewer pool
# (resolve-dispatch --role trio, the same resolver the run's own reviewer seat comes from)
# walked to the first seat whose family is not the family round 1 rode. Prints nothing when no
# such seat exists — that is the 「無合格異家族 reviewer」case the plan escalates on, never a
# silent same-family re-review. The pool is already ordered; this only filters and keeps the order.
#
# THE RIDDEN LIST (第 2 輪起審查者要換成不同家族): seats="$1" is the ordered reviewer pool;
# "$2" is the family this round must leave. REVIEW_SEATS_RIDDEN (read inside, never as an
# argument) holds the "runner<TAB>model" rows every review call this run already made: a
# pool seat whose family is in that list — or that IS one of those seats — is skipped. The
# first seat that is BOTH unridden and outside every ridden family wins. That is 第 2 輪起
# 審查者要換成不同家族: round 1 rides agy (google), round 2 leaves google, round 3 differs
# from BOTH agy and codex, never cycles back onto agy.
# One line at a time, so the loop stops as soon as it has answered: readline buffers ahead, and
# closing it mid-stream would leave a pending line behind for a later read.
fixcap_next_reviewer() { # <pool> -> "runner<TAB>model<TAB>endpoint" or ''
  local seats="$1"
  printf '%s\n' "$seats" | node -e '
    const [stageWriteJs, riddenRaw, leaveFamily] = process.argv.slice(1);
    let fam = () => "";
    try { fam = (e) => String(require(stageWriteJs).familyOfEngine(e || "")); } catch {}
    // Every family the run has already reviewed on (from the ridden seat rows), plus the
    // family this round must leave. A pool seat in ANY of those families is refused; the
    // literal "unknown" is in the set too, so an unnamed family is never silently
    // accepted as a switch.
    const riddenFams = new Set(["unknown"]);
    const leave = String(leaveFamily || "").toLowerCase();
    if (leave) riddenFams.add(leave);
    const riddenSeats = new Set();
    for (const l of String(riddenRaw).split("\n")) {
      if (!l) continue;
      const m = /^([^\t]+)\t([^\t]+)(?:\t([^\t]*))?$/.exec(l);
      if (!m) continue;
      riddenSeats.add((m[1] + "\t" + m[2]).toLowerCase());
      const f = fam(m[2]).toLowerCase();
      if (f) riddenFams.add(f);
    }
    let buf = "";
    process.stdin.on("data", (d) => { buf += d; });
    process.stdin.on("end", () => {
      for (const l of buf.split("\n")) {
        if (!l) continue;
        const m = /^([^\t]+)\t([^\t]+)(?:\t([^\t]*))?$/.exec(l);
        if (!m) continue;
        // A seat the run already reviewed on is never re-reviewed, whatever its family.
        if (riddenSeats.has((m[1] + "\t" + m[2]).toLowerCase())) continue;
        // The model is the family input: familyOfEngine keys on the model string.
        if (riddenFams.has(fam(m[2]).toLowerCase())) continue;
        // Newline-terminated: the caller reads this back with `IFS=$'\t' read ... <<< "$seat"`,
        // and an unterminated line makes read see the NEXT pool row concatenated onto the
        // matched one (a mangled --model like `gpt-6.3-astraclaude-native`).
        process.stdout.write(l + "\n");
        break;
      }
    });
  ' "$SELF_DIR/lib/stage-write.js" "$REVIEW_SEATS_RIDDEN" "${2:-}" 2>/dev/null || true
}

# ---- verified writeback (plan 2026-12-16 deliverable 3) ----
# The run's identity for the (run ID, ticket, version) writeback key: REFILL_TICKET_RUN_ID
# re-enters an existing run (the resident batch report passes the batch run id); otherwise one
# run id per invocation. The version is the SAME claim key the gate above resolved.
if [ -z "${REFILL_TICKET_RUN_ID:-}" ]; then
  REFILL_TICKET_RUN_ID="ticket-run-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
fi
export REFILL_TICKET_RUN_ID
# The writeback re-checks against the SAME key the claim gate resolved (AUTOPILOT_TICKET_VERSION,
# exported there; empty only on a dry run or a foreign claim entry, both of which never reach
# writeback_result — see the comment above writeback_result).
WRITEBACK_VER="${AUTOPILOT_TICKET_VERSION:-}"

if [ -z "$OUT" ]; then
  OUT="$(mktemp -t ticket-run-state-XXXXXX.json)"
fi

# ---- state JSON ----
STATE_TMP="$(mktemp -t ticket-run-state-XXXXXX)"
# One new snapshot per run. The file is created by the first trio resolve and then
# reused, so a feed edit mid-run cannot change the review seats. A parent-run
# snapshot path is never inherited.
AUTOPILOT_TRIO_SNAPSHOT="${STATE_TMP}.trio.json"
export AUTOPILOT_TRIO_SNAPSHOT
DIFF_FILE=""
MSG_FILE=""
REVIEW_CWD=""
# The review worktree added under /fast for an untrusted cwd (depth0-E 3) is removed on
# every exit: it is a detached placement, never a branch the ladder still needs.
cleanup_review_cwd() {
  [ -n "${REVIEW_CWD:-}" ] || return 0
  git -C "$REPO_ROOT" worktree remove --force "$REVIEW_CWD" >/dev/null 2>&1 || rm -rf -- "$REVIEW_CWD"
  REVIEW_CWD=""
}
# The run worktree (lev-trgap2 gap 3: suites and the merge run detached, never at
# repo-root) is removed the same way on every exit.
RUN_WT=""
cleanup_run_wt() {
  [ -n "${RUN_WT:-}" ] || return 0
  git -C "$REPO_ROOT" worktree remove --force "$RUN_WT" >/dev/null 2>&1 || rm -rf -- "$RUN_WT"
  RUN_WT=""
}
trap 'rm -f "$STATE_TMP" ${DIFF_FILE:+"$DIFF_FILE"} ${MSG_FILE:+"$MSG_FILE"} ${IMPL_STDOUT:+"$IMPL_STDOUT"} ${REVIEW_STDOUT:+"$REVIEW_STDOUT"} ${REVIEW_STDOUT_NV:+"$REVIEW_STDOUT_NV"} ${HOT_JSON:+"$HOT_JSON"} ${HOT_JUDGE_COPY:+"$HOT_JUDGE_COPY"}; cleanup_review_cwd; cleanup_run_wt; completion_close_attempt' EXIT
# The judge runs after the branch is checked out in repo-root; when this script lives
# inside that checkout, the branch's own hot-path.js would judge itself. Snapshot it now
# (after the EXIT trap: an early exit must not leave the copy behind).
HOT_JUDGE_COPY="$(mktemp -t ticket-run-hot-judge-XXXXXX.js)"
cp "$HOT_PATH_SCRIPT" "$HOT_JUDGE_COPY"

json_escape() {
  node -e 'const s=process.argv[1]||"";process.stdout.write(JSON.stringify(s))' "$1"
}
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

STEPS_JSON="[]"
# rounds: implementer dispatches of this run (1 = first round; 2 = the second-round ladder
# re-dispatch). Written on every state flush so a reader can see the ladder position.
ROUNDS=0
# Token usage snapshot, always carried in --out as the top-level "tokens" object:
# {"local": <usage object>|null, "review": <usage object>|null, "main": null}.
# local/review are copied verbatim from each rail's result-JSON "usage" field when
# that field is an object; a missing or non-object "usage" stays null (never 0).
# main is null here — the main line makes no model call in this run; a later batch
# summary backfills it. Each parsed rail result updates this via set_tokens_field.
TOKENS_JSON='{"main":null,"review":null,"local":null}'

set_tokens_field() { # <field: local|review> <json-object|null>
  TOKENS_JSON="$(node -e '
    const [field, raw] = process.argv.slice(1);
    let usage = null;
    try { usage = JSON.parse(raw); } catch {}
    if (usage === null || typeof usage !== "object" || Array.isArray(usage)) usage = null;
    const doc = JSON.parse(process.argv[3]);
    doc[field] = usage;
    process.stdout.write(JSON.stringify(doc));
  ' "$1" "${2:-null}" "$TOKENS_JSON")" || exit 1
}
# --live readback: LIVE_SPECS holds the "<name>=<sha>" args in order (set at parse
# time). LIVE_ENABLED (1 when any --live was given) decides whether the top-level "live"
# key appears at all; LIVE_JSON carries the computed [{name,sha,status,reason}] rows.
# HAS_LIVE_FLAG is the argv form of LIVE_ENABLED: "${arr[@]+x}" always expands to exactly
# one word (empty array included), so it cannot double as a boolean.
LIVE_ENABLED=0
HAS_LIVE_FLAG=""
if [ "${#LIVE_SPECS[@]}" -gt 0 ]; then
  LIVE_ENABLED=1
  HAS_LIVE_FLAG="1"
fi
LIVE_JSON=""
LIVE_CHECKED=0
# Hot-path judgement (step 4): HAS_HOT_FLAG is "1" once the judgement has run, so the
# top-level "hot" key appears on every write from that point on (including the terminal
# writes of the hot_path / hot_judge_failed / merged paths). HOT_STATE carries the
# {hot,matched,config} object; it stays empty (key absent) before the judgement runs.
HAS_HOT_FLAG=""
HOT_STATE=""
# --known-red (step 3): HAS_KNOWN_RED_FLAG is "1" once the list file was accepted, so the
# top-level "known_red" key appears on every write from then on. KNOWN_RED_JSON carries
# the absorbed red paths (red paths the list deducted), filled by the tests step.
HAS_KNOWN_RED_FLAG=""
KNOWN_RED_JSON="[]"
# Overwritten by finish(); intermediate snapshots say the run is still in progress.
TERMINAL_NOW="running"
# ---- round tracking + [intake] task comments (Q2b) ----
# IMPL_ROUNDS counts the implementer dispatches of THIS run (1 = first round; 2 = the
# second-round ladder re-dispatch). HEAD_SHA12 is the 12-char tip the last step acted on;
# LAST_* carry the per-step values the [intake] line reads. A comment failure never fails
# the run (one stderr line); the ticket is the record, not the gate.
IMPL_ROUNDS=0
HEAD_SHA12="-"
LAST_REVIEW="-:-"
LAST_GATE_RUN="-"
LAST_LOAD="-/-"
LAST_READBACK="-"
LAST_NEXT="-"
# Verified writeback (plan 2026-12-16 deliverable 3): the terminal result is commented on the
# ORIGINAL ticket only, under the (run ID, ticket, version) idempotency key, AFTER the ticket
# was re-read and every done_when evidence item checked. WRITEBACK_JSON carries the record;
# a refused writeback never claims success and never posts a second comment for the same key.
# WRITEBACK_VER is set by the claim gate above (the resolved claim version); the empty default
# only guards a dry-run, which never reaches writeback_result.
WRITEBACK_JSON=""
# The first MUST-FIX summary from the review findings (set when a review verdict demands
# repairs): the writeback comment's reason= names it for a review-driven stop only
# (needs_fix, or the escalated that marks its detail review_exhausted). One line, read by
# writeback_result; every other terminal falls through to its own detail cause.
FIRST_FINDING=""
WRITEBACK_VERDICT=""
# AUTOPILOT_TICKET_RUN_NO_COMMENT=1 suppresses the fleet call entirely (a caller that keeps
# the run off the hub; tests default to their own stub via FLEET_BIN instead).
intake_comment() { # step head_sha review gate_run load readback next [--detail <text>]
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  local detail=""
  if [ "${8:-}" = "--detail" ]; then detail="${9:-}"; fi
  local line
  line="$(node -e '
    const [step, task, branch, head, review, gateRun, load, readback, next, detail, hotJson] = process.argv.slice(1);
    let hot = 0;
    try { if (JSON.parse(hotJson).hot === true) hot = 1; } catch {}
    let line = `[intake] step=${step} task=${task} branch=${branch} head=${head} hot=${hot} review=${review} gate_run=${gateRun} load=${load} train=- readback=${readback} next=${next}`;
    if (detail) line += ` ${detail}`;
    process.stdout.write(line);
  ' "$1" "$FLEET_TASK" "$BRANCH" "${2:--}" "${3:--:-}" "${4:--}" "${5:--/-}" "${6:--}" "${7:--}" "$detail" "${HOT_STATE:-}" 2>/dev/null)" || return 0
  [ -n "$line" ] || return 0
  # node -e cannot require by relative path; hand the lib an absolute one. The shared
  # seat-write entry (bin() inside resolves FLEET_BIN (test seam), else ~/.local/bin/fleet,
  # else `fleet` on PATH) sends direct first; a seat-identity refusal queues the row for the
  # seat's foreground flush instead of losing it. The hub-down breaker is parked off: a
  # ticket line must not open or ride a shared state file, and a refused write is reported,
  # never retried.
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "comment", process.argv[3], process.argv[4]],
      purpose: "intake:" + process.argv[2],
    });
    if (!res.ok) process.stderr.write(`ticket-run: [intake] comment failed (${res.error || res.status})\n`);
  ' "$SEAT_WRITE_JS" "$1" "$FLEET_TASK" "$line" >/dev/null || \
    echo "ticket-run: [intake] comment call failed for step=$1" >&2
  return 0
}

# The --branch-only terminal's ONE task comment: the branch is delivered, unreviewed and
# unmerged — the record a human (or the land-branch continuation) reads to know the run
# stopped after impl on purpose. Same best-effort rule as the [intake] comments: a failed
# write is one stderr line and never changes the terminal. AUTOPILOT_TICKET_RUN_NO_COMMENT=1
# suppresses it, exactly as it suppresses intake_comment.
branch_delivered_comment() { # <branch> <sha7> <what the affected tests did>
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "comment", process.argv[2], process.argv[3]],
      purpose: "branch_delivered",
    });
    if (!res.ok) process.stderr.write(`ticket-run: branch_delivered comment failed (${res.error || res.status})\n`);
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "[auto-refill] 分支已交：${1:-?} ${2:-?}，未審未併；${3:-沒驗到：回報工具沒有回應}" >/dev/null || \
    echo "ticket-run: branch_delivered comment call failed" >&2
  return 0
}

write_state() { # terminal [extra_json_object]
  local terminal="$1" extra="${2:-}"
  local out_dir out_tmp cp_rc mv_rc
  node -e '
    const [task,branch,base,repoRoot,stepsJson,terminal,extraJson,hasLive,liveJson,tokensJson,rounds,hasHot,hotJson,hasKnownRed,knownRedJson,writebackJson,trioSnap,modelPoolJs,closeState,seatWriteJs,closeGapJson,runReportJs] = process.argv.slice(1);
    const doc = {
      task, branch, base, repo_root: repoRoot,
      steps: JSON.parse(stepsJson),
      tokens: JSON.parse(tokensJson),
      rounds: Number(rounds) || 0,
      terminal,
    };
    if (hasLive) doc.live = JSON.parse(liveJson || "[]");
    if (hasHot) doc.hot = JSON.parse(hotJson || "{}");
    if (hasKnownRed) doc.known_red = JSON.parse(knownRedJson || "[]");
    if (extraJson) Object.assign(doc, JSON.parse(extraJson));
    // Verified writeback (deliverable 3): the terminal result record rides the state JSON.
    // An absent or unparseable value stays absent — the state never invents a writeback.
    if (writebackJson) { try { doc.writeback = JSON.parse(writebackJson); } catch {} }
    // The report (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E): review conclusion and gate result
    // said APART, so a wake-up never reads a red GATE as a failed review. It is a reading of
    // this same record — terminal, the exit code, review_passed and the gate rules are all
    // untouched by it. A run still going has no conclusion yet, so it carries no report; the
    // lib is optional (a checkout without it keeps every field it had), hence the try/catch.
    if (terminal !== "running") {
      try { doc.report = require(runReportJs).report(doc); } catch { /* no lib: no report field */ }
    }
    // Queued writes (ticket 01M9TH43500T3NVNW7517GKB3V): rows this run parked in the seat
    // write outbox because fleet refused them seat_mismatch/unattributed. The list is read
    // from the outbox itself (id + purpose + after), so it is the truth at --out write time.
    // A merged run whose close is still parked says so in words: neither a success claim
    // nor a failure — the foreground flush of the seat delivers the rows.
    doc.outbox = { queued: [], close: closeState || "none" };
    if (closeState === "queued") doc.outbox.note = "合併了，但單還沒結，排在佇列裡";
    if (closeState === "release_wait") doc.outbox.note = "合併了，但單要等上線讀回，留給 release-handin 讀回後交件";
    // obsfin3-1224: a withheld close lists WHAT the ticket is still missing — the same items
    // the stderr line and the close_note comment carry, on the record too.
    if (closeState === "withheld" && closeGapJson) {
      try {
        const g = JSON.parse(closeGapJson);
        if (Array.isArray(g.close_gap) && g.close_gap.length) doc.close_gap = g.close_gap;
      } catch {}
    }
    try {
      const w = require(seatWriteJs);
      doc.outbox.queued = w.queuedRows(process.env, task).map((r) => ({ id: r.id, purpose: r.purpose, after: r.after }));
    } catch { /* the outbox dir is optional: an empty list is the record */ }
    if (trioSnap) {
      try {
        const t = require(modelPoolJs).readTrioSnapshot(trioSnap);
        if (t) {
          doc.trio = { source: t.source, version: t.version, type: t.type, seats: t.seats };
        }
      } catch {}
    }
    process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  ' "$FLEET_TASK" "$BRANCH" "$BASE" "$REPO_ROOT" "$STEPS_JSON" "$terminal" "$extra" "$HAS_LIVE_FLAG" "$LIVE_JSON" "$TOKENS_JSON" "$ROUNDS" "${HAS_HOT_FLAG:-}" "${HOT_STATE:-}" "${HAS_KNOWN_RED_FLAG:-}" "${KNOWN_RED_JSON:-}" "${WRITEBACK_JSON:-}" "${AUTOPILOT_TRIO_SNAPSHOT:-}" "$SELF_DIR/lib/model-pool.js" "${CLOSE_STATE:-none}" "$SEAT_WRITE_JS" "${CLOSE_GAP_JSON:-}" "$SELF_DIR/lib/run-report.js" > "$STATE_TMP" \
    || { echo "ticket-run: cannot write state" >&2; exit 1; }
  # Write a sibling temp, then mv onto --out so readers never see a partial file.
  out_dir="$(dirname "$OUT")"
  out_tmp="$(mktemp "$out_dir/ticket-run-out-XXXXXX")" || { echo "ticket-run: mktemp for state failed" >&2; exit 1; }
  cp "$STATE_TMP" "$out_tmp"
  cp_rc=$?
  if [ "$cp_rc" -ne 0 ]; then
    echo "ticket-run: cp state failed rc=$cp_rc" >&2
    rm -f "$out_tmp"
    exit 1
  fi
  mv "$out_tmp" "$OUT"
  mv_rc=$?
  if [ "$mv_rc" -ne 0 ]; then
    echo "ticket-run: mv state failed rc=$mv_rc" >&2
    rm -f "$out_tmp"
    exit 1
  fi
}

record_step() { # step status sha log started ended
  local entry
  entry="$(node -e '
    const [step,status,sha,log,started,ended] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({
      step, status,
      sha: sha || null, log: log || null,
      started_at: started || null, ended_at: ended || null,
    }));
  ' "$1" "$2" "${3:-}" "${4:-}" "${5:-}" "${6:-}")" || exit 1
  STEPS_JSON="$(node -e '
    const steps = JSON.parse(process.argv[1]);
    steps.push(JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify(steps));
  ' "$STEPS_JSON" "$entry")" || exit 1
  # Flush after every step so a later step can observe earlier records in --out.
  write_state "$TERMINAL_NOW"
}

# ---- live readback (--live <name>=<sha>, repeatable) ----
# Runs inside finish() on EVERY terminal path, after the merge step (or after the skip
# that prevented it). Calls pins-json --check, reads its stdout TSV
# (header: host	subject	live_sha	upstream	behind	reason), and judges each
# <name>=<sha>: rows whose subject contains the literal "<name> live" (case-sensitive)
# are that name's rows. Rows whose reason contains not_own_account (another account's
# version, unreadable from this seat), or whose live_sha is not "-" / empty / a 7-40 hex
# git sha (e.g. an npm version like 2.1.325), are not applicable. No rows -> not_met
# (no_rows); no applicable rows but some not applicable -> not_applicable, which never
# turns the terminal live_not_met; any applicable row live_sha "-" or empty ->
# not_met (unreadable host=<host>); otherwise verified only when EVERY applicable row's live_sha
# is a prefix of <sha> or vice versa. Sets LIVE_JSON, LIVE_ALL_VERIFIED, records one
# step="live" entry. The pins-json binary: $TICKET_RUN_PINS_JSON_BIN, else
# $HOME/projects/hangar/bin/pins-json. Never the real binary in tests.
LIVE_ALL_VERIFIED=1

run_live_check() {
  local live_log live_started live_ended live_tsv pins_rc live_source="pins-json"
  local live_rows_json=""
  live_log="$(mktemp -t ticket-run-live-XXXXXX.log)"
  live_started="$(now_iso)"
  live_tsv="$(mktemp -t ticket-run-live-XXXXXX.tsv)"
  echo "ticket-run: live readback" >"$live_log"
  pins_rc=0
  if [ -n "${TICKET_RUN_PINS_SNAPSHOT:-}" ] && [ -r "$TICKET_RUN_PINS_SNAPSHOT" ]; then
    live_source="snapshot"
    cp -- "$TICKET_RUN_PINS_SNAPSHOT" "$live_tsv" || pins_rc=$?
  else
    timeout "$TIMEOUT_LIVE" "$PINS_JSON_BIN" --check >"$live_tsv" 2>>"$live_log" || pins_rc=$?
  fi
  if [ "$pins_rc" -ne 0 ]; then
    echo "ticket-run: pins-json --check failed rc=$pins_rc" >>"$live_log"
    # Fail closed: no usable TSV means nothing can be verified.
    live_rows_json="$(node -e '
      const pinsRc = process.argv[1];
      const specs = process.argv.slice(2);
      process.stdout.write(JSON.stringify(specs.map((s) => {
        const i = s.indexOf("=");
        return { name: s.slice(0, i), sha: s.slice(i + 1), status: "not_met", reason: "pins_json_failed rc=" + pinsRc };
      })));
    ' "$pins_rc" "${LIVE_SPECS[@]}" 2>/dev/null)" || live_rows_json="[]"
    LIVE_JSON="$live_rows_json"
    LIVE_ALL_VERIFIED=0
    live_ended="$(now_iso)"
    record_step "live" "not_met" "" "$live_log" "$live_started" "$live_ended"
    LAST_READBACK="$pins_rc"
    intake_comment "readback" "${HEAD_SHA12:--}" "$LAST_REVIEW" "-" "-" "$LAST_READBACK" "ticket"
    return 0
  fi
  # Judge each spec against the TSV in one node pass (TSV parsing, substring match,
  # prefix check): the verdict JSON is {"rows":[{name,sha,status,reason},...],"all":bool}.
  live_rows_json="$(node -e '
    const fs = require("fs");
    const { spawnSync } = require("child_process");
    const [tsvPath, source, repo] = process.argv.slice(1);
    const specs = process.argv.slice(4);
    const rows = [];
    if (source === "snapshot") {
      const snapshot = JSON.parse(fs.readFileSync(tsvPath, "utf8"));
      if (!Array.isArray(snapshot.rows)) throw new Error("invalid snapshot rows");
      for (const row of snapshot.rows) rows.push({ ...row, reason: "" });
    } else for (const line of fs.readFileSync(tsvPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const cols = line.split("\t");
      if (cols[0] === "host" && cols[1] === "subject") continue; // header
      rows.push({ host: cols[0] || "", subject: cols[1] || "", live_sha: cols[2] || "", reason: cols[5] || "" });
    }
    const out = [];
    let allVerified = true;
    for (const spec of specs) {
      const eq = spec.indexOf("=");
      const name = spec.slice(0, eq);
      const sha = spec.slice(eq + 1);
      const matching = rows.filter((r) => r.subject.includes(name + " live"));
      // A row is not applicable when this seat cannot judge it: another account
      // version (reason carries not_own_account) or a non-git live_sha (present but
      // not a 7-40 hex git sha, e.g. an npm version like 2.1.325). "-" and empty
      // stay applicable so the existing unreadable verdict still fires.
      const isApplicable = (r) =>
        !r.reason.includes("not_own_account") &&
        (r.live_sha === "-" || r.live_sha === "" || /^[0-9a-fA-F]{7,40}$/.test(r.live_sha));
      const nullRows = source === "snapshot" ? matching.filter((r) => r.live_sha === null) : [];
      const applicable = matching.filter((r) => r.live_sha !== null && isApplicable(r));
      const inapplicable = matching.filter((r) => r.live_sha === null || !isApplicable(r));
      let status = "verified";
      let reason = "";
      if (matching.length === 0) {
        status = "not_met"; reason = "no_rows";
      } else if (applicable.length === 0) {
        // Nothing judgeable: not a failure, and allVerified stays untouched.
        status = "not_applicable"; reason = nullRows.length ? "snapshot_null" : "not_applicable rows=" + inapplicable.length;
      } else {
        const unreadable = applicable.find((r) => r.live_sha === "-" || r.live_sha === "");
        if (unreadable) {
          status = "not_met"; reason = "unreadable host=" + unreadable.host;
        } else {
          for (const r of applicable) {
            const a = r.live_sha.toLowerCase(), b = sha.toLowerCase();
            const matches = source === "snapshot"
              ? a === b || spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", b, a]).status === 0
              : a.startsWith(b) || b.startsWith(a);
            if (!matches) {
              status = "not_met"; reason = "mismatch host=" + r.host + " live=" + r.live_sha;
              break;
            }
          }
        }
      }
      if (status !== "verified" && status !== "not_applicable") allVerified = false;
      out.push({ name, sha, status, reason, ...(source === "snapshot" ? { source } : {}) });
    }
    process.stdout.write(JSON.stringify({ rows: out, all: allVerified }));
  ' "$live_tsv" "$live_source" "$REPO_ROOT" "${LIVE_SPECS[@]}" 2>>"$live_log")" || live_rows_json=""
  rm -f "$live_tsv"
  if [ -z "$live_rows_json" ]; then
    echo "ticket-run: live TSV judging failed; failing closed" >>"$live_log"
    live_rows_json="$(node -e '
      const source = process.argv[1];
      const specs = process.argv.slice(2);
      process.stdout.write(JSON.stringify(specs.map((s) => {
        const i = s.indexOf("=");
        return { name: s.slice(0, i), sha: s.slice(i + 1), status: "not_met", reason: "judge_failed", ...(source === "snapshot" ? { source } : {}) };
      })));
    ' "$live_source" "${LIVE_SPECS[@]}" 2>/dev/null)" || live_rows_json="[]"
    LIVE_JSON="$live_rows_json"
    LIVE_ALL_VERIFIED=0
  else
    LIVE_JSON="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(j.rows))' "$live_rows_json")"
    if [ "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.all?"1":"0")' "$live_rows_json")" != "1" ]; then
      LIVE_ALL_VERIFIED=0
    fi
  fi
  live_ended="$(now_iso)"
  record_step "live" "$([ "$LIVE_ALL_VERIFIED" -eq 1 ] && echo verified || echo not_met)" "" "$live_log" "$live_started" "$live_ended"
  LAST_READBACK="$([ "$LIVE_ALL_VERIFIED" -eq 1 ] && echo 0 || echo 4)"
  intake_comment "readback" "${HEAD_SHA12:--}" "$LAST_REVIEW" "-" "-" "$LAST_READBACK" "ticket"
}

# Write the merged stage event; a failure does not change the merge result.
emit_merged_stage_event() {
  local sha="${1:-}"
  if ! AUTOPILOT_HUB_BREAKER=0 timeout 15 node -e '
    const [js, task, sha, repoRoot] = process.argv.slice(1);
    const res = require(js).emitStage({ taskId: task, stage: "merged", sha, detail: sha, repoRoot });
    if (!res.ok) process.exitCode = 1;
  ' "$STAGE_EVENT_JS" "$FLEET_TASK" "$sha" "$REPO_ROOT"; then
    echo "ticket-run: stage event not written" >&2
  fi
}

# ---- delivery receipt (attach-receipt) ----
# The merged terminal hands the run's delivery record to the ticket: attach-receipt.js reads the
# run state this script just wrote (write_state --out: task, merge_sha/tip commit, steps) and
# attaches the commit to every done_when item that carries no evidence ref yet, so acceptance and
# the merge read the same record. Best-effort by construction: a missing file, an unreadable task
# or a failed attach NEVER changes the terminal or the exit code — the state file stays the
# record, the attach is the readback convenience. Exactly ONE failure line is printed and this
# wrapper owns it: the CLI stays silent on stderr for a failed attach (its JSON line carries the
# reason), so a failure is never reported twice.
attach_delivery_receipt() { # $1 state file, $2 commit, $3 terminal
  local state="$1" commit="${2:-}" terminal="${3:-}"
  [ -n "$FLEET_TASK" ] || return 0
  [ -f "$ATTACH_RECEIPT_JS" ] || { echo "ticket-run: delivery receipt not attached (attach-receipt missing)" >&2; return 0; }
  local out rc=0
  out="$(AUTOPILOT_HUB_BREAKER=0 timeout 30 node "$ATTACH_RECEIPT_JS" "$state" \
    --task "$FLEET_TASK" --commit "$commit" 2>&1)" || rc=$?
  # rc 3 = a done-when attach failed (the CLI's JSON line is the detail); any other non-zero
  # (2 = usage/invalid override, 124 = timeout, ...) also gets this one line. Nothing is
  # printed when the CLI succeeded — a silent success is the contract.
  if [ "$rc" -ne 0 ]; then
    echo "ticket-run: delivery receipt attach failed for $FLEET_TASK (terminal ${terminal:--}, rc $rc)" >&2
  fi
  return 0
}

# ---- verified writeback (plan 2026-12-16 deliverable 3) ----
# The terminal result record: run ID, original ticket + version, per-done_when evidence refs,
# verdict, gap, next step, owner. Before the write, the ORIGINAL ticket is re-read and its
# version re-checked against the claim key; every done_when item must carry an evidence ref
# (source correspondence). A mismatch, an unreadable ticket or a missing item is an EXCEPTION:
# never a success verdict, no comment. The comment itself is idempotent under
# (run ID, ticket, version) — lib/fleet-task.js writebackVerified reads the ticket back before
# ANY retry, so a timeout never produces a duplicate comment nor loses the result. A result is
# not complete until the writeback succeeds (the state's writeback field says which).
# Owner: the task's assignee when readable, else the run's claim seat — never guessed.
writeback_result() { # terminal rc extra_json
  local terminal="$1" rc="$2" extra="${3:-}"
  [ -n "$FLEET_TASK" ] || return 0
  # A dry-run precheck takes no claim and leaves no result on the ticket.
  [ "${DRY_RUN:-0}" -eq 1 ] && return 0
  local fleet_bin res_json
  fleet_bin="${FLEET_BIN:-${AUTOPILOT_FLEET_BIN:-fleet}}"
  # One node pass: re-read the original ticket (task show), verify version + per-item evidence
  # correspondence, and ONLY on a verified success post the single idempotent comment through
  # lib/fleet-task.js writebackVerified (which reads the ticket back before any retry). An
  # unreadable ticket, a changed version or a missing evidence ref is an exception: the pass
  # returns verdict=exception and NEVER comments.
  # The fleet binary is passed as argv AND exported as FLEET_BIN: fleet-task.js bin() reads
  # FLEET_BIN from process.env, so the lib's comment()/readComments() hit the SAME binary the
  # re-read above used (a test stub), never a stale default.
  res_json="$(AUTOPILOT_HUB_BREAKER=0 FLEET_BIN="$fleet_bin" node -e '
    const ft = require(process.argv[1]);
    // The masking pass for a recorded fleet refusal lives next to fleet-task.js in lib/.
    const { maskSecrets } = require(require("path").join(require("path").dirname(process.argv[1]), "mask-secrets.js"));
    const claimKeyJs = process.argv[2];
    const [fleetBin, task, runId, version, terminal, rc, stepsJson, commit, mergeSha, review, extraJson, firstFinding, outboxJs, headSha] = process.argv.slice(3);
    const { spawnSync } = require("child_process");
    const out = {
      run_id: runId, task, version: version || null, terminal,
      verdict: "exception", reason: null, done_when: [], gap: null, next: "ticket",
      owner: null, commit: commit || null, merge_sha: mergeSha || null, review: review || null,
      comments: 0, writeback: "not_written",
    };
    let steps = [];
    try { steps = JSON.parse(stepsJson); if (!Array.isArray(steps)) steps = []; } catch { steps = []; }
    out.steps = steps.map((s) => ({ step: s && s.step, status: s && s.status }));
    const r = spawnSync(fleetBin, ["task", "show", task, "--json"], { encoding: "utf8", timeout: 20000 });
    const bad = (reason, extra) => {
      out.reason = reason;
      if (extra) Object.assign(out, extra);
      process.stdout.write(JSON.stringify(out));
      process.exit(0);
    };
    if (!r || r.error || r.status !== 0 || !r.stdout) bad("ticket_unreadable");
    let doc;
    try { doc = JSON.parse(r.stdout); } catch { bad("ticket_unreadable"); }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) bad("ticket_unreadable");
    const flat = doc.task && typeof doc.task === "object" && doc.task !== null ? doc.task : doc;
    // Version check against the claim key: the re-read ticket must still carry the version
    // this run claimed, derived the SAME way the claim gate derived it (lib/ticket-claim-key.js).
    // A ticket WITH a revision: revNow must equal it. A ticket WITHOUT one: the claim key was
    // the digest of the ticket id (refill-claim.sh sha256 prefix), so a revision appearing now
    // is the real change it must catch — and task.version is NEVER a candidate (01MA5PJR: the
    // admit dedup key is free text; compared against the digest it could never equal, every
    // round was reported version_changed).
    let revNow = "";
    try { revNow = require(claimKeyJs).revisionOf(doc); } catch { revNow = ""; }
    if (version) {
      const claimKey = revNow || require(claimKeyJs).digestOf(task);
      if (claimKey !== version) bad("version_changed", { version_now: revNow || null });
    } else if (revNow) {
      out.version = revNow;
    }
    out.owner = typeof flat.assignee === "string" && flat.assignee !== "" ? flat.assignee : null;
    // Does the re-read ticket park on a release? SAME criterion release-handin.js uses for
    // "this ticket waits for a rollout": a release:<component>@<sha> ref in the declared wait
    // fields (waiting_on.raw, evidence_extension_reason, next_step, state_note, title), or a
    // wait the courier already cleared onto the train (ball_reason keeps only the component).
    const waitRaw = flat.waiting_on && typeof flat.waiting_on === "object"
      ? String(flat.waiting_on.raw == null ? "" : flat.waiting_on.raw)
      : (typeof flat.waiting_on === "string" ? flat.waiting_on : "");
    const waitText = [waitRaw, flat.evidence_extension_reason, flat.next_step, flat.state_note, flat.title]
      .map((v) => (typeof v === "string" ? v : "")).join("\n");
    const releaseRefs = waitText.match(/release:[a-z][a-z0-9_-]*@[0-9a-f]{7,40}/g) || [];
    const waitCleared = /^release:[a-z][a-z0-9_-]*$/i.test(String(flat.ball_reason || "").trim());
    out.release_wait = releaseRefs.length > 0 || waitCleared;
    // Per-done_when evidence correspondence: every item must carry its own evidence ref — on
    // the ticket OR in the seat write outbox as an attach still queued (a detached run parks
    // `task done-when <id> attach <n> <sha>` there; the foreground flush of the seat delivers
    // it before every row chained behind it). An item with a queued attach is evidence IN
    // FLIGHT: the record marks it queued, and only items with neither a ref nor a queued
    // attach are missing.
    const items = Array.isArray(flat.done_when_items) ? flat.done_when_items : [];
    const queuedAttach = new Set();
    try {
      // outboxJs rides the same positional string as extraJson/firstFinding above (review,
      // extraJson, firstFinding, outboxJs, headSha): the merged order, caller and destructure
      // agree, so the binding here — not a hand-counted argv index — is the read.
      for (const r of require(outboxJs).pendingIfPresent(process.env)) {
        const a = r && Array.isArray(r.argv) ? r.argv : null;
        if (!a || a[0] !== "task" || a[1] !== "done-when" || a[2] !== task || a[3] !== "attach") continue;
        const n = Number.parseInt(a[4], 10);
        if (n > 0) queuedAttach.add(n);
      }
    } catch { /* no outbox dir: nothing is in flight */ }
    out.done_when = items.map((it, i) => {
      const ref = it && typeof it.evidence === "string" && it.evidence.trim() !== "" ? it.evidence.trim() : null;
      const row = { n: i + 1, text: it && typeof it.text === "string" ? it.text : "", ref };
      if (!ref && queuedAttach.has(row.n)) row.queued = true;
      // obsfin3-1224: attach_delivery_receipt ran BEFORE this re-read, so an item this run
      // left bare always reads as evidenced here — the ref is the commit THIS run attached.
      // A ref that only carries this run merge/commit/head sha (case-insensitive 12-hex
      // prefix; absent values are skipped, never compared as the empty string) is marked
      // by_run: not independent acceptance, and the close must withhold on it
      // (close_merged_ticket).
      if (ref) {
        const hay = ref.toLowerCase();
        const runSha = [mergeSha, commit, headSha]
          .filter((v) => typeof v === "string" && v.trim() !== "")
          .some((v) => hay.includes(v.trim().slice(0, 12).toLowerCase()));
        if (runSha) row.by_run = true;
      }
      return row;
    });
    const missing = out.done_when.filter((e) => !e.ref && !e.queued).map((e) => e.n);
    if (missing.length) bad("evidence_missing", { gap: `done_when items without an evidence ref: ${missing.join(",")}` });
    // Verified: compose the result record and post it once under the idempotency key.
    out.verdict = "success";
    out.reason = null;
    out.next = terminal === "merged" ? "finish-triage" : "ticket";
    // Every value is fleet text: shortHex everywhere (the 32-hex claim digest and the
    // 40-hex shas would each be refused as secret_detected / long_hex_run). The merge sha
    // and the tests/review words come from the run record itself (MERGE_SHA, the steps
    // log, LAST_REVIEW) — never recomputed; review carries ONLY the verdict word, never
    // the local receipt path.
    // ---- the human-readable body ----
    // The second line is the RUN outcome (result=merged | result=stopped), never the
    // writeback success — a `verdict=` word there read like the ticket result.
    // Programmatic readers keep the JSON fields (out.verdict / WRITEBACK_JSON / the
    // refill-sweep --writeback-report record), all unchanged.
    const resultWord = terminal === "merged" ? "merged" : "stopped";
    // reason= (stopped runs only): the terminal detail cause for a human. Every text is
    // masked (maskSecrets), hex-shortened (shortHex — fleet refuses long hex runs as
    // secrets), collapsed to one line and capped at 160; the sources (terminal detail,
    // the tests step first red path, conflict lines) never carry a credential, a
    // hostname or the log paths themselves, only names and one-line summaries.
    const extraObj = (() => { try { const e = JSON.parse(extraJson); return e && typeof e === "object" ? e : {}; } catch { return {}; } })();
    const detail = extraObj.detail && typeof extraObj.detail === "object" ? extraObj.detail
      : (typeof extraObj.detail === "string" ? { reason: extraObj.detail } : {});
    const cleanReason = (s) => ft.shortHex(maskSecrets(s == null ? "" : String(s))).replace(/\s+/g, " ").trim().slice(0, 160);
    const conflictFiles = (Array.isArray(detail.conflict) ? detail.conflict : [])
      .filter((c) => typeof c === "string" && c.trim()).map(cleanReason).filter(Boolean);
    // Tests red: the first red path from the tests step record log (the
    // affected-suites contract line `rc=<n> <path>`), else the detail new_red list.
    let testsRed = "";
    if (Array.isArray(detail.new_red) && detail.new_red.length && typeof detail.new_red[0] === "string") testsRed = detail.new_red[0].trim();
    if (!testsRed) {
      for (const s of steps) {
        if (!s || !String(s.step || "").startsWith("tests") || !s.log) continue;
        if (s.status === "ok" || s.status === "skipped") continue;
        try {
          const line = require("fs").readFileSync(s.log, "utf8").split("\n").find((l) => /^rc=[1-9][0-9]*\s+\S/.test(l));
          if (line) { testsRed = line.replace(/^rc=[1-9][0-9]*\s+/, "").trim(); break; }
        } catch {}
      }
    }
    // firstFinding is the first MUST-FIX line of the review and ONLY the review step
    // updates it: it is the honest cause only when the run stopped ON the review
    // (needs_fix, or an escalated whose detail carries review_exhausted — the
    // rounds-spent stop of the ladder AND the repair-budget-exhausted stops, which
    // extract the findings before the cap check so the ticket keeps the first finding).
    // Every other stop (an engine refusal, a merge conflict, a gate or landing budget
    // stop) must name its OWN cause below, never a review finding.
    const reviewStopped = terminal === "needs_fix" || detail.review_exhausted === true;
    let reason = "-";
    if (resultWord === "merged") reason = "";
    else if (conflictFiles.length) reason = conflictFiles.join(", ");
    else if (terminal === "red" && testsRed) reason = testsRed;
    else if (reviewStopped && typeof firstFinding === "string" && firstFinding.trim()) reason = firstFinding;
    // impl_reason outranks the umbrella detail.reason: a round-2 impl failure carries both,
    // and the impl_reason word IS the engine cause — the label ("round-2 implementer
    // failed") must not bury it.
    else if (typeof detail.impl_reason === "string" && detail.impl_reason.trim()) reason = detail.impl_reason;
    else if (typeof detail.reason === "string" && detail.reason.trim()) reason = detail.reason;
    else if (typeof detail.land_status === "string" && detail.land_status) reason = `land_status=${detail.land_status}`;
    reason = cleanReason(reason) || "-";
    const testsStep = steps.find((s) => s && s.step === "tests");
    const body = [
      `run=${out.run_id} ticket=${task} version=${ft.shortHex(out.version || "-")}`,
      `result=${resultWord} terminal=${terminal} rc=${rc}`,
      resultWord === "stopped" ? `reason=${reason}` : null,
      `done_when=${out.done_when.length} gap=-`,
      `next=${out.next} owner=${out.owner || "-"}`,
      commit ? `commit=${ft.shortHex(commit)}` : null,
      mergeSha ? `merge=${ft.shortHex(mergeSha)}` : null,
      `tests=${testsStep && testsStep.status ? testsStep.status : "-"}`,
      `review=${review ? String(review).split(":").pop() : "-"}`,
    ].filter(Boolean).join("\n");
    const res = ft.writebackVerified(task, runId, version, body, () => ({ ok: true, verdict: out.verdict }), { seatQueue: true, purpose: "writeback" });
    if (!res.ok) {
      out.reason = res.reason || "comment_failed";
      out.writeback = "not_written";
      // The refusal reason from fleet survives: first line of its stderr (run() already
      // reduces it to that), masked, capped at 200 chars. An absent error field means the
      // writeback was refused without a fleet reason (unreadable ticket, version change).
      if (res.error) out.error = maskSecrets(String(res.error)).slice(0, 200);
      process.stdout.write(JSON.stringify(out));
      process.exit(0);
    }
    out.comments = res.comments || 0;
    if (res.already_present) out.idempotent_hit = true;
    // A queued write (seat-identity refusal above) is a delivery in flight, not a landed
    // one: the record says queued so no reader mistakes it for a posted comment.
    out.writeback = res.write_mode === "queued" ? "queued" : "written";
    // obsfin-1224: when the writeback is parked in the seat outbox, the row id rides the
    // record — close_merged_ticket binds the close to THIS row (row.after), so a close that
    // fires after the row was rejected by the foreground flush is refused instead of going
    // out as an unconditional independent row.
    if (res.write_mode === "queued" && res.write_id) out.write_id = res.write_id;
    process.stdout.write(JSON.stringify(out));
  ' "$FLEET_TASK_JS" "$TICKET_CLAIM_KEY_JS" "$fleet_bin" "$FLEET_TASK" "$REFILL_TICKET_RUN_ID" "$WRITEBACK_VER" \
    "$terminal" "$rc" "$STEPS_JSON" "${COMMIT:-}" "${MERGE_SHA:-}" "${LAST_REVIEW:--:-}" \
    "${extra:-}" "${FIRST_FINDING:-}" "$WRITE_OUTBOX_JS" "${HEAD_SHA:-}" 2>/dev/null)" || res_json=""
  if [ -z "$res_json" ]; then
    echo "ticket-run: writeback failed for $FLEET_TASK (judgement pass crashed); result stays on the state record" >&2
    # A crashed node pass is an EXCEPTION like any refusal: persist the synthetic record into
    # the batch results dir too, so the sweep's --writeback-report lists this run instead of
    # reporting an empty exception list while the refusal lives only on the per-run --out file.
    # verdict=exception / reason=writeback_crashed / writeback=not_written is the record shape
    # the report's exception classifier reads.
    WRITEBACK_JSON="$(node -e '
      const [task, runId, version, terminal, rc] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({
        run_id: runId, task, version: version || null, terminal,
        verdict: "exception", reason: "writeback_crashed", done_when: [], gap: null,
        next: "ticket", owner: null, commit: null, merge_sha: null, review: null,
        comments: 0, writeback: "not_written",
      }));
    ' "$FLEET_TASK" "$REFILL_TICKET_RUN_ID" "$WRITEBACK_VER" "$terminal" "$rc" 2>/dev/null)" || WRITEBACK_JSON=""
    WRITEBACK_VERDICT="exception"
    persist_writeback_record
    return 0
  fi
  WRITEBACK_JSON="$res_json"
  local verdict
  verdict="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).verdict||""))}catch{process.stdout.write("")}' "$WRITEBACK_JSON" 2>/dev/null)" || verdict=""
  local wb_error
  wb_error="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String((j&&j.error)||""))}catch{process.stdout.write("")}' "$WRITEBACK_JSON" 2>/dev/null)" || wb_error=""
  # obsfold-1224 (M2): the close fires ONLY when the writeback landed (written) or is parked
  # in the seat outbox (queued). The verdict alone can read "success" while the comment never
  # reached the ticket (a refused comment keeps verdict=success but writeback=not_written) —
  # closing on it would end a ticket whose result never landed. A refused writeback makes
  # WRITEBACK_VERDICT non-success, so close_merged_ticket withholds the close.
  local wb_state
  wb_state="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String((j&&j.writeback)||""))}catch{process.stdout.write("")}' "$WRITEBACK_JSON" 2>/dev/null)" || wb_state=""
  case "$wb_state" in
    written|queued) WRITEBACK_VERDICT="$verdict" ;;
    *) WRITEBACK_VERDICT="not_written" ;;
  esac
  if [ "$verdict" != "success" ]; then
    # Exception (unreadable / version changed / evidence missing): one line, no comment, and
    # the state carries the exception — a refused writeback is never a success claim. The
    # exception record also lands in the batch results dir: a refusal that exists only on the
    # per-run --out file would let --writeback-report emit an empty exception list and exit 0.
    echo "ticket-run: writeback refused for $FLEET_TASK ($(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).reason||""))}catch{}' "$WRITEBACK_JSON" 2>/dev/null))" >&2
    [ -n "$wb_error" ] && echo "ticket-run: fleet refusal: $wb_error" >&2
    persist_writeback_record
    return 0
  fi
  if [ "$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).writeback||""))}catch{}' "$WRITEBACK_JSON" 2>/dev/null)" != "written" ] \
    && [ "$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).writeback||""))}catch{}' "$WRITEBACK_JSON" 2>/dev/null)" != "queued" ]; then
    echo "ticket-run: writeback not confirmed for $FLEET_TASK; result stays on the state record" >&2
    [ -n "$wb_error" ] && echo "ticket-run: fleet refusal: $wb_error" >&2
  fi
  persist_writeback_record
}

# The result record (WRITEBACK_JSON) lands in the batch results dir (AUTOPILOT_DISPATCH_RUNS_DIR,
# the same runs-dir rule dispatch-refill uses for its --out files) so the sweep's
# --writeback-report can aggregate it: per-ticket detail stays here and on the original ticket,
# the batch gets one summary + one exception list. EVERY terminal path persists the record —
# success, exception (version_changed / evidence_missing / ticket_unreadable) and a crashed
# judgement pass alike — so the report's exception list is never empty while a refusal exists.
# Best effort: no runs dir means no batch aggregation this round, and a dir that cannot be
# written never fails the run.
persist_writeback_record() {
  [ -n "$WRITEBACK_JSON" ] || return 0
  local results_dir results_tmp
  results_dir="${AUTOPILOT_DISPATCH_RUNS_DIR:-}"
  if [ -n "$results_dir" ]; then
    mkdir -p "$results_dir" 2>/dev/null || true
    if [ -d "$results_dir" ]; then
      # The mv below consumes the temp name onto the record file (rm -f on the failure path); a
      # kill between mktemp and the mv leaves a dot file for the registry's age sweep. The
      # .ticket-run-result-* template is registered in scripts/lib/tmp-residue-registry.json —
      # the gate cannot extract the prefix because the parent is a shell variable.
      results_tmp="$(mktemp "$results_dir/.ticket-run-result-XXXXXX.json" 2>/dev/null)" || results_tmp=""
      if [ -n "$results_tmp" ]; then
        printf '%s\n' "$WRITEBACK_JSON" >"$results_tmp" 2>/dev/null && \
          mv "$results_tmp" "$results_dir/ticket-run-$FLEET_TASK-$REFILL_TICKET_RUN_ID.json" 2>/dev/null || rm -f "$results_tmp"
      fi
    fi
  fi
}

# ---- the merged run's close (結單) ----
# A merged run whose verified writeback succeeded closes the ticket in the same breath
# (`fleet task result <id> done`): the run IS the acceptance record. The close rides the
# SAME shared seat-write entry as every other write, so a detached run whose close is
# refused for lack of seat identity parks it in the write outbox (ordered after the
# writeback row) instead of losing it. While the close is queued the state is NEITHER a
# success claim nor a failure: the result file and stderr say the ticket is merged but not
# closed yet (write_state embeds outbox.note; the row list carries id and purpose).
CLOSE_STATE="none"
# obsfin3-1224: the close-gap items (close_merged_ticket's withheld judgment) ride the result
# file as close_gap — empty until a withheld close fills it.
CLOSE_GAP_JSON=""
# obsfin4-1224: the ONE close_note a withheld close leaves. The dedup record lives in THIS
# run's state directory — the directory holding this run's --out state JSON, next to every
# other run's record, keyed on the run id (no new env var, no config key): the same run_id
# never leaves a second close_note, even when the gap text changed between reruns. The
# same-text comparison reads the ticket back and compares against the SHORTENED text
# seatWrite actually delivers (shortenArgvText runs fleet-task.js shortHex over the comment
# body before the send). When the ticket read fails, the record decides: already sent or
# queued for THIS run_id -> nothing again; never recorded -> send. A comment seatWrite
# delivered direct or parked in the outbox writes the record — best effort, a state dir
# that cannot be written only means the next run may repeat the comment.
leave_close_note() { # <comment> <after>
  local comment="$1" after="$2" marker
  marker="$(dirname "$OUT")/close-note-${FLEET_TASK}-${REFILL_TICKET_RUN_ID}"
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const fs = require("fs");
    const { spawnSync } = require("child_process");
    const seatWriteJs = process.argv[1], task = process.argv[2], comment = process.argv[3];
    const after = process.argv[4], marker = process.argv[5], fleetTaskJs = process.argv[6], fleetBin = process.argv[7];
    const { shortHex } = require(fleetTaskJs);
    const sent = shortHex(comment);
    try {
      if (fs.existsSync(marker)) process.exit(0); // this run_id already left its one close_note
      const r = spawnSync(fleetBin, ["task", "show", task, "--json"], { encoding: "utf8", timeout: 20000, maxBuffer: 256 * 1024 * 1024 });
      let doc = null;
      if (!r.error && r.status === 0 && r.stdout) { try { doc = JSON.parse(r.stdout); } catch { doc = null; } }
      const flat = doc && doc.task && typeof doc.task === "object" ? doc.task : doc;
      if (flat && Array.isArray(flat.comments) && flat.comments.some((c) => String((c && c.text) || "").trim() === sent)) process.exit(0);
    } catch { /* a failed readback falls through: the record above already had its say */ }
    const res = require(seatWriteJs).seatWrite({
      argv: ["task", "comment", task, comment],
      purpose: "close_note",
      after: after || undefined,
    });
    if (!res.ok) process.stderr.write(`ticket-run: close_note comment failed for ${task} (${res.error || res.status})\n`);
    else { try { fs.writeFileSync(marker, `${sent}\n`); } catch { /* best effort */ } }
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "$comment" "$after" "$marker" "$SELF_DIR/lib/fleet-task.js" \
    "${FLEET_BIN:-${AUTOPILOT_FLEET_BIN:-fleet}}" >/dev/null || \
    echo "ticket-run: close_note comment call failed for $FLEET_TASK" >&2
}
close_merged_ticket() { # — called with the terminal; fires only on a merged, successfully written-back run
  [ "$1" = "merged" ] || return 0
  [ "${WRITEBACK_VERDICT:-}" = "success" ] || return 0
  [ -n "$FLEET_TASK" ] || return 0
  if [ "$(node -e 'try{process.stdout.write(JSON.parse(process.argv[1]).release_wait?"1":"0")}catch{process.stdout.write("0")}' "${WRITEBACK_JSON:-}" 2>/dev/null)" = "1" ]; then
    CLOSE_STATE="release_wait"
    echo "ticket-run: 合併了，但單要等上線讀回，不結單，留給 release-handin 讀回後交件（task $FLEET_TASK）" >&2
    return 0
  fi
  # Classify only this run's merge, using the same gate as land writeback.
  if ! node -e '
    const { spawnSync } = require("child_process");
    const [lib, repo, merge, head, task] = process.argv.slice(1);
    if (!merge || !head || !task) process.exit(1);
    const env = { ...process.env };
    delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE;
    const result = spawnSync(process.execPath, ["-e", `
      const [lib, repo, merge, head, task] = process.argv.slice(1);
      process.stdout.write(require(lib).mergedWaitSkipReason(repo, merge, head, task));
    `, lib, repo, merge, head, task], { encoding: "utf8", timeout: 60000, env });
    process.exit(result.status === 0 && result.stdout === "no_product_files" ? 0 : 1);
  ' "$SELF_DIR/lib/stage-event.js" "$REPO_ROOT" "${MERGE_SHA:-}" "${HEAD_SHA:-}" "$FLEET_TASK"; then
    CLOSE_STATE="withheld"
    echo "ticket-run: 合併包含產品碼或無法判定變更，單未結（task $FLEET_TASK）" >&2
    return 0
  fi
  local res_json state
  # obsfin3-1224: the close-gap judgment, run ONLY on the path that would otherwise close
  # (every wait path and a refused writeback returned above — they neither call fleet tasks
  # nor leave a close_note). What the ticket is STILL missing:
  #   a done_when item whose evidence is absent, still queued in the seat outbox, or only
  #   this run's own attach (by_run — the writeback re-read it AFTER attach_delivery_receipt,
  #   so a bare item always reads as evidenced; only an independent ref closes a ticket), and
  #   a sub-task whose state is not terminal (TERMINAL_STATES from lib/g6-fleet-fields.js —
  #   the confirmed field list, never a second copy). `fleet tasks --all --json` is ~18 MB
  #   live: maxBuffer 256 MB (the 1 MB spawnSync default would truncate), timeout 20 s, and
  #   ONLY stdout parses — the CLI's warnings ride stderr. A failed, timed-out, unparseable
  #   or self-less answer reads as 子單清單讀不到 and withholds the close.
  # Any gap: the close is withheld (state withheld), the record carries close_gap, one
  # stderr line names the items, and ONE close_note comment goes to the ticket through the
  # same shared seat-write entry (after = the writeback row when this run queued one; a
  # failure is one stderr line, never an exit code). The comment carries no full commit sha
  # (item text and 10-char sub-task ids only) and is left once per run: the ticket already
  # carrying the exact line means it is posted — never a second copy.
  local close_after
  close_after="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).write_id||""))}catch{process.stdout.write("")}' "${WRITEBACK_JSON:-}" 2>/dev/null)" || close_after=""
  local gap_json
  gap_json="$(AUTOPILOT_HUB_BREAKER=0 node -e '
    const g6 = require(process.argv[1]);
    const fleetBin = process.argv[2], task = process.argv[3], wbJson = process.argv[4];
    const { spawnSync } = require("child_process");
    const out = { close_gap: [], comment: "", joined: "" };
    // obsfin4-1224: a writeback record that did not parse, carries no done_when field, or
    // carries a non-array is 驗收條件讀不到 — only an EXPLICIT empty array means the ticket
    // has no acceptance criteria.
    const wb = (() => { try { const j = JSON.parse(wbJson); return j && typeof j === "object" && !Array.isArray(j) ? j : null; } catch { return null; } })();
    const items = wb && "done_when" in wb && Array.isArray(wb.done_when) ? wb.done_when : null;
    // obsfin4-1224: every item text is ONE line — newlines and whitespace runs collapse to
    // a single space before the 40-char cut — and 驗收條件 prefixes only the FIRST item;
    // the rest ride as number + text.
    const dwParts = items === null ? [] : items
      .filter((e) => e && (!e.ref || e.queued || e.by_run))
      .map((e) => `${e.n}「${String(e.text || "").replace(/\s+/g, " ").slice(0, 40)}」`);
    const dw = items === null ? ["驗收條件讀不到"] : dwParts.length ? [`驗收條件 ${dwParts.join("、")}`] : [];
    const TERMINAL = g6.TERMINAL_STATES;
    const notTerminal = (x) => !TERMINAL.has(String(x.state || ""));
    let sub = [];
    let unreadable = false;
    const r = spawnSync(fleetBin, ["tasks", "--all", "--json"], { encoding: "utf8", timeout: 20000, maxBuffer: 256 * 1024 * 1024 });
    let rows = null;
    if (!r.error && r.status === 0 && r.stdout) { try { rows = JSON.parse(r.stdout); } catch { rows = null; } }
    if (!Array.isArray(rows)) unreadable = true;
    else {
      const self = rows.find((x) => x && x.task_id === task);
      if (!self) unreadable = true;
      else {
        // obsfin4-1224: only parent_task_id names a sub-task — parent_id is never consulted.
        const kids = rows.filter((x) => x && x.task_id !== task && String(x.parent_task_id || "") === task);
        sub = kids.filter(notTerminal).map((x) => `子單 ${String(x.task_id).slice(0, 10)}（${String(x.state || "")}）`);
      }
    }
    const subPart = unreadable ? ["子單清單讀不到"] : sub;
    out.close_gap = [...dw, ...subPart];
    const parts = [];
    if (dw.length) parts.push(dw.join("、"));
    if (unreadable) parts.push("子單清單讀不到");
    else if (sub.length) parts.push(sub.join("、"));
    out.comment = `已合併，還差：${parts.join("；")}`;
    out.joined = out.close_gap.join("、");
    process.stdout.write(JSON.stringify(out));
  ' "$SELF_DIR/lib/g6-fleet-fields.js" "${FLEET_BIN:-${AUTOPILOT_FLEET_BIN:-fleet}}" "$FLEET_TASK" "${WRITEBACK_JSON:-}" 2>/dev/null)" || gap_json=""
  local gap_count
  # obsfin4-1224: the count is trusted only when the check RAN. A crashed check, empty
  # output, unparseable JSON, a non-array close_gap or a failed counter maps to "" — the
  # check did not run — never to 0, which would close. Only a valid EMPTY array closes.
  # obsfix5-1224: "" alone is not enough — the counter's whole answer must be a PURE NUMBER
  # before it is read as a count at all. Empty output, output with a newline, or output
  # carrying any other text is "the check did not run"; no subprocess is spawned for the
  # judgment, a case glob decides. Only an exact digit count proceeds, and only 0 closes.
  gap_count="$(node -e 'const j=JSON.parse(process.argv[1]);if(!j||!Array.isArray(j.close_gap))process.exit(1);process.stdout.write(String(j.close_gap.length))' "${gap_json:-}" 2>/dev/null)" || gap_count=""
  case "$gap_count" in
    ''|*[!0-9]*)
      # obsfin4-1224: the close-gap check itself failed (a crash, no output, bad JSON, a
      # non-array close_gap, a failed counter — obsfix5-1224: or a count that is not a
      # pure number): the ticket is treated as MISSING items —
      # 缺項檢查沒跑成 — and the close is withheld through the same one-comment path, never
      # read as "no gap".
      CLOSE_STATE="withheld"
      CLOSE_GAP_JSON='{"close_gap":["缺項檢查沒跑成"]}'
      echo "ticket-run: 已合併，但單還沒結，還差：缺項檢查沒跑成（task $FLEET_TASK）" >&2
      leave_close_note "已合併，還差：缺項檢查沒跑成" "$close_after"
      return 0
      ;;
  esac
  if [ "$gap_count" -gt 0 ]; then
    CLOSE_STATE="withheld"
    CLOSE_GAP_JSON="$gap_json"
    local gap_items
    gap_items="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).joined||""))}catch{}' "$gap_json" 2>/dev/null)" || gap_items=""
    echo "ticket-run: 已合併，但單還沒結，還差：${gap_items}（task $FLEET_TASK）" >&2
    local gap_comment
    gap_comment="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).comment||""))}catch{}' "$gap_json" 2>/dev/null)" || gap_comment=""
    leave_close_note "$gap_comment" "$close_after"
    return 0
  fi
  # obsfin-1224: the close binds to the writeback row THIS run queued (write_id in the
  # result record). seatWrite refuses the close when that row is gone (dead-lettered or
  # blocked by a foreground flush between the writeback and here) — the ticket of a run
  # whose result never landed stays open.
  res_json="$(AUTOPILOT_HUB_BREAKER=0 node -e '
    const [task, runId, sha, after] = process.argv.slice(2);
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "result", task, "done", `terminal=merged run=${runId}${sha ? ` sha=${sha}` : ""}`],
      purpose: "close",
      after: after || undefined,
    });
    process.stdout.write(JSON.stringify(res));
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "$REFILL_TICKET_RUN_ID" "${MERGE_SHA:-}" "$close_after" 2>/dev/null)" || res_json=""
  state="$(node -e '
    try {
      const j = JSON.parse(process.argv[1]);
      process.stdout.write(j && j.ok ? (j.mode || "direct") : "refused");
    } catch { process.stdout.write("refused"); }
  ' "${res_json:-null}" 2>/dev/null)" || state="refused"
  CLOSE_STATE="$state"
  if [ "$state" = "queued" ]; then
    echo "ticket-run: 合併了，但單還沒結，排在佇列裡（task $FLEET_TASK：close 列由席位前景 flush 送出）" >&2
  elif [ "$state" = "refused" ]; then
    # obsfin-1224: say WHY — a close blocked behind a rejected writeback must be readable as
    # exactly that (blocked_after:<row id>), not a generic close refusal.
    # obsfin2-1224: only blocked_after: IS that sentence — every other refusal prints its own
    # reason verbatim instead of being misreported as a blocked-after close.
    local close_err
    close_err="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String((j&&j.error)||""))}catch{process.stdout.write("")}' "${res_json:-null}" 2>/dev/null)" || close_err=""
    case "$close_err" in
      blocked_after:*)
        echo "ticket-run: close refused for $FLEET_TASK: 前一則寫回被拒，不結單（$close_err）" >&2
        ;;
      "")
        echo "ticket-run: close refused for $FLEET_TASK; the state record stays the result" >&2
        ;;
      *)
        echo "ticket-run: close refused for $FLEET_TASK: $close_err" >&2
        ;;
    esac
  fi
  return 0
}

finish() { # terminal exit_code [extra_json_object]
  local terminal="$1" rc="$2" extra="${3:-}"
  TERMINAL_NOW="$terminal"
  # Exit 5 means hot_path and nothing else (callers defer on it). A red test gate hands
  # its own rc through, so a gate that exits 5 is reported as 1; detail keeps tests_rc.
  if [ "$rc" = 5 ] && [ "$terminal" != "hot_path" ]; then rc=1; fi
  # A --live readback runs on EVERY terminal path (merged, failed, skipped): it reads
  # what is actually live, independent of whether this run's merge succeeded.
  if [ "$LIVE_ENABLED" -eq 1 ] && [ "$LIVE_CHECKED" -eq 0 ]; then
    LIVE_CHECKED=1
    run_live_check
    # run_live_check set LIVE_JSON and recorded the "live" step.
    # Only a merged run turns into live_not_met: a run that already failed keeps its own
    # terminal (needs_fix, red, ...) so the cause is not hidden behind the live readback.
    if [ "$LIVE_ALL_VERIFIED" -ne 1 ] && [ "$terminal" = "merged" ]; then
      terminal="live_not_met"
      rc=4
    fi
  fi
  if [ "$1" = "merged" ]; then
    local handin_next="ticket"
    [ "$terminal" = "merged" ] && handin_next="finish-triage"
    intake_comment "handin" "${MERGE_SHA:0:12}" "$LAST_REVIEW" "-" "-" "$LAST_READBACK" "$handin_next"
    # S8: the merged terminal writes the [stage:merged] progress event via the stage event —
    # no typed release wait is parked here: the [land] comment is the post-merge record, and
    # close_merged_ticket decides auto-close vs rollout-readback wait (release-handin.js).
    # obsocl-1224: on the already-merged rerun path MERGE_SHA is empty — fall back to this
    # run's HEAD_SHA so the event key is THIS run's own merge (second parent == HEAD_SHA),
    # never someone else's merge and never a silently skipped event.
    [ "$terminal" = "merged" ] && emit_merged_stage_event "${MERGE_SHA:-$HEAD_SHA}" "$HEAD_SHA"
    # The merged terminal attaches the delivery receipt to the ticket's done_when items
    # (attach-receipt.js reads this run's state: task, commit, tip_verify, evidence).
    [ "$terminal" = "merged" ] && attach_delivery_receipt "$STATE_TMP" "${MERGE_SHA:-$HEAD_SHA}" "$terminal"
  elif [ "$1" = "escalated" ] || [ "${HANDIN_REWRITE:-0}" = "1" ]; then
    intake_comment "handin" "${HEAD_SHA12:--}" "${LAST_REVIEW:--:-}" "-" "-" "$LAST_READBACK" "ticket" \
      --detail "退回重寫 brief 或換引擎"
  fi
  # Verified writeback (deliverable 3): judge the terminal result against the re-read ticket,
  # comment once on the ORIGINAL ticket under the (run ID, ticket, version) key. Runs before
  # write_state so the record rides the state JSON; a dry-run never gets here (dry_finish).
  writeback_result "$terminal" "$rc" "$extra"
  # The close (結單): a merged run with a successful writeback closes the ticket through the
  # same shared seat-write entry — queued, never lost, when the run has no seat identity.
  close_merged_ticket "$terminal"
  write_state "$terminal" "$extra"
  cat "$STATE_TMP"
  # The chair wake-up (Fleet-Task 01MB4VD4YYQT2SYS22A3ZNQSYR): the ticket comment above is a
  # record nobody is paged for, so a FINAL conclusion also sends the chair ONE fleet message.
  # stdout is already spent (the state JSON went out above) and this must never move rc.
  wake_chair_after_review "$terminal" || true
  # Slot release is visible only after the terminal --out is on disk. Fire-and-forget:
  # a refill failure must not rewrite rc or the state file.
  trigger_refill_after_terminal || true
  exit "$rc"
}

# wake_chair_after_review <terminal> — one fleet MESSAGE to the project chair through
# lib/review-wake.js when this run reached a FINAL review conclusion. The comment is the
# record; the message is the wake-up. Nothing here merges, pushes or closes.
#
# Skipped when: no ticket (FLEET_TASK empty), the run never reviewed anything (LAST_REVIEW is
# still the "-:-" default and this is not a --from-branch run, which starts AT review), the
# head is not a 40-hex sha, or AUTOPILOT_TICKET_RUN_NO_COMMENT=1 (the caller already asked
# for a quiet run — the same switch that suppresses every other comment here).
#
# 可收 (accept) only for merged and hot_path; every other terminal is 要人處理 (human). The
# review receipt path rides as the review file, and the CLI's own JSON goes to /dev/null:
# finish()'s stdout is exactly the state record and stays that way.
wake_chair_after_review() { # <terminal>
  local terminal="$1"
  [ -n "${FLEET_TASK:-}" ] || return 0
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  # "-:-" is the "nothing was reviewed" default; --from-branch starts at review, so it counts
  # even before a receipt exists.
  if [ "${FROM_BRANCH:-0}" -ne 1 ] && [ "${LAST_REVIEW:--:-}" = "-:-" ]; then return 0; fi
  # resolve_tip sets HEAD_SHA before any review, so it names the reviewed commit; a branch tip
  # read now could already have moved past it.
  local head="${HEAD_SHA:-${COMMIT:-}}"
  if [ "${#head}" -ne 40 ]; then echo "ticket-run: 主席沒叫：查不到提交（task $FLEET_TASK）" >&2; return 0; fi
  case "$head" in *[!0-9a-fA-F]*) return 0 ;; esac
  local script="$SELF_DIR/lib/review-wake.js"
  [ -r "$script" ] || return 0
  # LAST_REVIEW is "<receipt 路徑>:<verdict>"; the message carries the path, not the verdict.
  local review="${LAST_REVIEW:--:-}"
  review="${review%:*}"
  [ "$review" = "-" ] && review=""
  local conclusion next
  case "$terminal" in
    merged)   conclusion=accept; next="已併入，做讀回驗收" ;;
    hot_path) conclusion=accept; next="已審過，排班車併" ;;
    *)        conclusion=human;  next="看審查檔，決定重派或改任務書" ;;
  esac
  # The report (Fleet-Task 01MAZ2KH0M8PA7RWEECFH80R8E): the state record written just above
  # carries review and gate APART, so the message can name the half that actually failed. A red
  # GATE on a SHIPped review used to read as 「決定重派或改任務書」 and cost a re-dispatch of
  # work that had already shipped. The conclusion is untouched, and a record without the report
  # (or an unreadable one) keeps the words above — the wake-up never depends on the report.
  local verdict="$terminal" summary="" report_next="" report_gate="" report_file=""
  if [ -n "${STATE_TMP:-}" ] && [ -r "${STATE_TMP:-}" ]; then
    local report_line=""
    report_line="$(node -e '
      try {
        const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).report;
        if (!r || typeof r !== "object") process.exit(0);
        const one = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();
        process.stdout.write([one(r.summary), one(r.next), one(r.gate && r.gate.status), one(r.review && r.review.file)].join("\t"));
      } catch {}
    ' "$STATE_TMP" 2>/dev/null)" || report_line=""
    if [ -n "$report_line" ]; then
      IFS=$'\t' read -r summary report_next report_gate report_file <<<"$report_line"
      # Unrun tests must not read as red: that `red` terminal is not prefixed.
      if [ -n "$summary" ]; then
        verdict="${terminal}；${summary}"
        [ "$terminal" = "red" ] && [ "$report_gate" = "not_run" ] && verdict="$summary"
      fi
      [ -n "$report_next" ] && next="$report_next"
      [ -n "$report_file" ] && review="$report_file"
    fi
  fi
  node "$script" \
    --repo-root "${REPO_ROOT:-$SELF_DIR/..}" \
    --task "$FLEET_TASK" \
    --branch "${BRANCH:-}" \
    --head "$head" \
    --conclusion "$conclusion" \
    --verdict "$verdict" \
    --review-file "$review" \
    --next "$next" >/dev/null || true
  return 0
}

# After a terminal --out write: one setsid background `--target` round when
# AUTOPILOT_AUTO_REFILL=1. Same switch and water-level env as
# dispatch-hetero.sh's finished-row hook (no new knobs). Missing seat or a
# non-integer water level skips the call. Never waits, never changes rc.
trigger_refill_after_terminal() {
  [ "${AUTOPILOT_AUTO_REFILL:-0}" = "1" ] || return 0
  [ -r "$SELF_DIR/dispatch-refill.sh" ] || return 0
  local _rf_seat _rf_repo _rf_target
  _rf_seat="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-${FLEET_MEMBER:-${FLEET_SEAT:-}}}}"
  [ -n "$_rf_seat" ] || return 0
  _rf_repo="${REPO_ROOT:-}"
  [ -n "$_rf_repo" ] || _rf_repo="$SELF_DIR/.."
  # Unset env: a non-binding 100000 (the --target round clamps to the gateway's
  # free slots), matching dispatch-hetero.sh's finished-row hook.
  _rf_target="${AUTOPILOT_REFILL_PER_SEAT:-100000}"
  case "$_rf_target" in ''|*[!0-9]*) return 0 ;; esac
  setsid bash "$SELF_DIR/dispatch-refill.sh" --seat "$_rf_seat" --repo-root "$_rf_repo" --target "$_rf_target" >/dev/null 2>&1 < /dev/null &
  disown 2>/dev/null || true
  return 0
}

# Auto-review on branch delivery (Fleet-Task 01MB4VD4YYQT2SYS22A3ZNQSYR): the --branch-only
# terminal delivers the branch with NO review — hand it to auto-review.js detached, where an
# engine from a DIFFERENT family than the implementer reviews it and comments on the ticket
# (SHIP names the chair to merge; nothing here merges, pushes or closes). Fire-and-forget:
# never waits, never changes the terminal or stdout — all output rides the run log next to
# the marker files. AUTOPILOT_AUTO_REVIEW=0 never starts the process (the script itself
# re-checks the switch and the fleet-repo default, idempotency and every failure mode).
trigger_auto_review_after_terminal() {
  [ "${AUTOPILOT_AUTO_REVIEW:-}" != "0" ] || return 0
  [ -n "${FLEET_TASK:-}" ] || return 0
  [ -n "${COMMIT:-}" ] || return 0
  local _ar_script _ar_state
  _ar_script="${TICKET_RUN_AUTO_REVIEW:-$SELF_DIR/auto-review.js}"
  [ -r "$_ar_script" ] || return 0
  _ar_state="${AUTOPILOT_AUTO_REVIEW_STATE_DIR:-$HOME/.local/state/autopilot/auto-review}"
  mkdir -p "$_ar_state" 2>/dev/null || return 0
  setsid nohup node "$_ar_script" \
    --task "$FLEET_TASK" \
    --repo-root "${REPO_ROOT:-$SELF_DIR/..}" \
    --branch "${BRANCH:-}" \
    --head "$COMMIT" \
    --base "${BASE:-origin/develop}" \
    --impl-model "${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}" \
    --impl-runner "${IMPL_ACTUAL_RUNNER:-${IMPL_RUNNER:-}}" \
    >>"$_ar_state/run.log" 2>&1 </dev/null &
  disown 2>/dev/null || true
  return 0
}

# Affected tests of a --branch-only delivery (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C): report
# only, detached like auto-review, so the slot is free at once. The code under test is
# unreviewed: lib/branch-test-report.js runs it inside isolated-run.sh and posts one comment.
# A TICKET_RUN_SUITES override (tests) runs that selector as given.
# TICKET_RUN_BRANCH_TEST_WAIT=1 (tests) waits for it.
#
# The ticket must not promise a result comment it cannot deliver: before launch the state dir
# and the result file's directory must be writable (the caller pre-checks); after the report
# process exits, a missing or empty result (crash before the first line) is patched with one
# 沒驗到 comment in the same shape. Best effort: the wrapper never changes the terminal.
_bt_fallback_comment() { # <branch> <sha7> <why>
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "comment", process.argv[2], process.argv[3]],
      purpose: "branch_tests_fallback",
    });
    if (!res.ok) process.stderr.write(`ticket-run: branch_tests fallback comment failed (${res.error || res.status})\n`);
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "[auto-refill] 分支 ${1:-?} ${2:-?} 測試：沒驗到：${3:-測試回報沒有留下結果}" >/dev/null || \
    echo "ticket-run: branch_tests fallback comment call failed" >&2
  return 0
}
_bt_ensure_result() {
  [ -s "${TESTS_LOG}.result" ] || _bt_fallback_comment "${BRANCH:-?}" "${COMMIT:0:7}" "測試回報沒有留下結果"
}
trigger_branch_tests() {
  local _bt_args=(
    "$SELF_DIR/lib/branch-test-report.js" --repo "$REPO_ROOT" --sha "$COMMIT" --base "$BASE"
    --log "$TESTS_LOG" --suites "$SUITES_SCRIPT" --isolate "$SELF_DIR/isolated-run.sh"
    --timeout "${TICKET_RUN_BRANCH_TEST_TIMEOUT:-2400}" --branch "${BRANCH:-}"
  )
  [ -z "${TICKET_RUN_SUITES:-}" ] || _bt_args+=(--bare-suites)
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] || _bt_args+=(--post "$FLEET_TASK")
  if [ "${TICKET_RUN_BRANCH_TEST_WAIT:-0}" = "1" ]; then
    AUTOPILOT_HUB_BREAKER=0 node "${_bt_args[@]}" >"$TESTS_LOG.result" 2>>"$TESTS_LOG.err" </dev/null
    _bt_ensure_result
    return 0
  fi
  # The WHOLE wrapper — the node run and the post-exit result check — runs in its own
  # session under nohup, not just node: a wrapper subshell here would die with this run's
  # process group before _bt_ensure_result could patch a missing result. The child shell has
  # none of this run's functions or variables, so the wrapper is a one-shot script next to
  # the log (state dir, pre-checked writable) carrying both helpers, and every value it uses
  # crosses the launch as an env word — nohup/setsid are external and would treat a bare
  # VAR=word as the command name — carrying AUTOPILOT_HUB_BREAKER=0 like the WAIT=1 leg. The
  # wrapper's own stdin/stdout/stderr are redirected at the launch, so the detached tree
  # holds none of this run's pipes open after it exits.
  local _bt_wrapper="${TESTS_LOG}.wrapper.sh"
  if ! cat > "$_bt_wrapper" <<'BT_WRAPPER'
#!/usr/bin/env bash
_bt_fallback_comment() { # <branch> <sha7> <why>
  [ "${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" = "1" ] && return 0
  AUTOPILOT_HUB_BREAKER=0 node -e '
    const res = require(process.argv[1]).seatWrite({
      argv: ["task", "comment", process.argv[2], process.argv[3]],
      purpose: "branch_tests_fallback",
    });
    if (!res.ok) process.stderr.write(`ticket-run: branch_tests fallback comment failed (${res.error || res.status})\n`);
  ' "$SEAT_WRITE_JS" "$FLEET_TASK" "[auto-refill] 分支 ${1:-?} ${2:-?} 測試：沒驗到：${3:-測試回報沒有留下結果}" >/dev/null || \
    echo "ticket-run: branch_tests fallback comment call failed" >&2
  return 0
}
_bt_ensure_result() {
  [ -s "${TESTS_LOG}.result" ] || _bt_fallback_comment "${BRANCH:-?}" "${COMMIT:0:7}" "測試回報沒有留下結果"
}
AUTOPILOT_HUB_BREAKER=0 node "$@" >"$TESTS_LOG.result" 2>>"$TESTS_LOG.err" </dev/null
_bt_ensure_result
BT_WRAPPER
  then
    _bt_fallback_comment "${BRANCH:-?}" "${COMMIT:0:7}" "無法寫入測試包裝腳本"
    return 0
  fi
  TESTS_LOG="$TESTS_LOG" BRANCH="${BRANCH:-}" COMMIT="${COMMIT:-}" FLEET_TASK="${FLEET_TASK:-}" \
    SEAT_WRITE_JS="${SEAT_WRITE_JS:-}" AUTOPILOT_TICKET_RUN_NO_COMMENT="${AUTOPILOT_TICKET_RUN_NO_COMMENT:-0}" \
    setsid nohup bash "$_bt_wrapper" "${_bt_args[@]}" </dev/null >/dev/null 2>>"$TESTS_LOG.err" &
  disown 2>/dev/null || true
  return 0
}

dry_finish() {
  write_state "dry_run"
  cat "$STATE_TMP"
  exit 0
}

# resolve_review_seat <role> — print "<runner>\t<model>[\t<endpoint>]" resolved from the
# resolve-dispatch table for <role>, or nothing when the table gives no seat. Used when a
# run reaches review with no --review-runner/--review-model of its own: dispatch-review
# requires --runner, so an empty seat must never reach the rail (it answers
# precondition_failed). The posture matches resolve_next_engine below: the local-first probe
# is off (a local seat is the implementer lane's), and pool/load routing is off so the
# TABLE's seat answers, not a re-roll of this host's conditions.
resolve_review_seat() {
  local role="$1" resolved parsed
  resolved="$(AUTOPILOT_LOCAL_FIRST=0 AUTOPILOT_POOL_MECH_ROUTE=0 \
    timeout 60 bash "$RESOLVE_SCRIPT" --role "$role" 2>/dev/null)" || resolved=""
  [ -n "$resolved" ] || return 1
  parsed="$(printf '%s' "$resolved" | node -e '
    let raw = "";
    process.stdin.on("data", (d) => { raw += d; });
    process.stdin.on("end", () => {
      let j;
      try { j = JSON.parse(raw); } catch { process.exit(1); }
      const model = String(j.model || "");
      let runner = String(j.runner || "");
      if (!runner) {
        if (/^grok/i.test(model)) runner = "grok";
        else if (/^gemini/i.test(model)) runner = "agy";
        else if (/^gpt/i.test(model)) runner = "codex";
        else if (/^claude/i.test(model)) runner = "claude-native";
      }
      if (!model || !runner) process.exit(1);
      // The endpoint rides only the two runners dispatch-review accepts it on (any other
      // runner would answer precondition_failed on --endpoint).
      const endpoint = /^anthropic-compatible$|^cc-shim$/.test(runner) ? String(j.endpoint || "") : "";
      const clean = (v) => String(v).replace(/[\t\n\r]/g, " ");
      process.stdout.write([clean(runner), clean(model), clean(endpoint)].join("\t"));
    });
  ' 2>/dev/null)" || parsed=""
  [ -n "$parsed" ] || return 1
  printf '%s' "$parsed"
}

# The resolver's trio is the bounded review pool. Neon starts; Astra follows, then
# the remaining seats. Explicit caller seats are honored and skipped if encountered.
review_pool() {
  timeout 60 bash "$RESOLVE_SCRIPT" --role trio 2>/dev/null | node -e '
    let s=""; process.stdin.on("data", d => s += d); process.stdin.on("end", () => {
      const seats = s.split("\n").map(x => /^(\S+):(\S+) available:(true|false)(?: effort:\S+)?$/.exec(x)).filter(Boolean);
      seats.sort((a,b) => (a[1] === "agy" ? 0 : a[1] === "codex" ? 1 : 2) - (b[1] === "agy" ? 0 : b[1] === "codex" ? 1 : 2));
      for (const x of seats) if (x[3] === "true" && x[1] !== "grok") console.log(x[1] + "\t" + x[2]);
    });'
}

# 指定審查者時，派出之前先擋掉會自審的組合 (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01): a
# caller-pinned reviewer on the SAME family (or the SAME model string) as the seat about to
# implement is a self-review before anything starts — refuse with exit 2 and nothing
# dispatched, dry-run included (the block below never prints a launch for a refused run).
# --from-branch skips the impl dispatch, so the pre-dispatch refusal does not apply to it;
# the review-time guards below still check what actually gets submitted there.
# pinned-selfreview-a-begin (the routing test's negative control deletes this block)
if [ "$FROM_BRANCH" -ne 1 ] && pinned_selfreview; then
  pinned_selfreview_note "nothing dispatched"
  exit 2
fi
# pinned-selfreview-a-end

# ---- dry-run: print the commands to stderr, execute nothing ----
# (stdout stays reserved for the terminal-state JSON, so the caller can pipe it.)
if [ "$DRY_RUN" -eq 1 ]; then
  # --branch-only dry-run: the run would stop after impl — say so instead of printing the
  # review/tests/merge/push command lines that would never run (不審、不併、不推).
  if [ "$BRANCH_ONLY" -eq 1 ]; then
    {
      echo "[dry-run] impl:    timeout $TIMEOUT_IMPL bash $HETERO_SCRIPT ${IMPL_RUNNER:+--runner $IMPL_RUNNER} ${IMPL_MODEL:+--model $IMPL_MODEL} --fleet-task $FLEET_TASK --branch $BRANCH --base $BASE --prompt-file $BRIEF --repo-root $REPO_ROOT --no-campaign${ALLOW_MERGED:+ --allow-merged}"
      echo "[dry-run] branch-only: impl 成功即終結 — 跑受影響測試只回報；不審、不併、不推（terminal branch_delivered，exit 0）"
    } >&2
    dry_finish
  fi
  # The seat the review would ride: the flag when given, else the resolve-dispatch table's
  # reviewer seat (the real run resolves it the same way — the dry-run line must show what
  # the launch would actually carry, not an empty --runner). An explicit --review-endpoint
  # shows too: with an explicit --review-runner the real run carries it verbatim.
  DRY_REVIEW_RUNNER="$REVIEW_RUNNER" ; DRY_REVIEW_MODEL="$REVIEW_MODEL" ; DRY_REVIEW_ENDPOINT="${REVIEW_ENDPOINT:-}"
  if [ -z "$DRY_REVIEW_RUNNER" ]; then
    DRY_REVIEW_SEAT="$(review_pool | sed -n '1p')" || DRY_REVIEW_SEAT=""
    if [ -n "$DRY_REVIEW_SEAT" ]; then
      IFS=$'\t' read -r DRY_REVIEW_SEAT_RUNNER DRY_REVIEW_SEAT_MODEL DRY_REVIEW_SEAT_ENDPOINT <<< "$DRY_REVIEW_SEAT"
      # An explicit --review-model survives the seat resolution: the table's model is only
      # the fallback, never an overwrite of what the caller asked for.
      [ -n "$DRY_REVIEW_MODEL" ] || DRY_REVIEW_MODEL="$DRY_REVIEW_SEAT_MODEL"
      DRY_REVIEW_RUNNER="$DRY_REVIEW_SEAT_RUNNER"
      DRY_REVIEW_ENDPOINT="$DRY_REVIEW_SEAT_ENDPOINT"
    fi
  fi
  {
    if [ "$FROM_BRANCH" -eq 1 ]; then
      echo "[dry-run] impl:    skipped (--from-branch: branch already delivered)"
    else
      echo "[dry-run] impl:    timeout $TIMEOUT_IMPL bash $HETERO_SCRIPT ${IMPL_RUNNER:+--runner $IMPL_RUNNER} ${IMPL_MODEL:+--model $IMPL_MODEL} --fleet-task $FLEET_TASK --branch $BRANCH --base $BASE --prompt-file $BRIEF --repo-root $REPO_ROOT --no-campaign${ALLOW_MERGED:+ --allow-merged}"
    fi
    echo "[dry-run] review:  timeout $TIMEOUT_REVIEW bash $REVIEW_SCRIPT ${DRY_REVIEW_RUNNER:+--runner $DRY_REVIEW_RUNNER} ${DRY_REVIEW_MODEL:+--model $DRY_REVIEW_MODEL} ${DRY_REVIEW_ENDPOINT:+--endpoint $DRY_REVIEW_ENDPOINT} --diff-file <base...tip diff> --head-sha <40-hex tip sha>"
    echo "[dry-run] tests:   timeout $TIMEOUT_TESTS node $SUITES_SCRIPT --root <run worktree at $BRANCH tip> --base $BASE --fast --run   (cwd: detached worktree, repo-root never checked out)"
    echo "[dry-run] hot:     node $HOT_PATH_SCRIPT --repo-root $REPO_ROOT --base $BASE --head <tip>   (config read from the $BASE ref via git show: .autopilot/hot-paths.json; hot=true refuses the merge, exit 5)"
    echo "[dry-run] merge:   in the run worktree: git fetch <remote> develop && git checkout --detach <explicit develop sha — refs/remotes/<remote>/develop or refs/heads/develop, never the bare name: a repo without a local develop branch would dwim it into -b, which refuses --detach> (ancestry-only sync) && git merge --no-ff $BRANCH && git push origin HEAD:develop   (repo-root's develop moves only via merge --ff-only / update-ref when not checked out; message via AUTOPILOT_MERGE_MESSAGE_FILE; hot=false only)"
    if [ "$NO_PUSH" -eq 0 ]; then
      echo "[dry-run] push:    git -C <run worktree> push origin HEAD:develop"
    else
      echo "[dry-run] push:    skipped (--no-push)"
    fi
    if [ "$LIVE_ENABLED" -eq 1 ]; then
      echo "[dry-run] live:    timeout $TIMEOUT_LIVE $PINS_JSON_BIN --check   (readback: ${LIVE_SPECS[*]})"
    fi
  } >&2
  dry_finish
fi

# ---- repo sanity (git reads only; every git command carries a timeout) ----
git_t() { timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" "$@"; }

if ! git_t rev-parse --git-dir >/dev/null 2>&1; then
  echo "ticket-run: repo-root is not a git repository: $REPO_ROOT" >&2
  exit 2
fi

# lev-trgap1 gap 2: --base may name the commit by a SHORT sha. The impl rail resolves
# --base in --repo-root, and a bare abbreviation is not a ref name — an unresolvable
# base dies precondition_failed "base ref not found". Normalize a sha-like --base to
# the FULL commit sha in $REPO_ROOT before any dispatch: the impl rail, the review
# diff and the suites all resolve $BASE the same way, and the full sha is a usable
# ref everywhere. Branch names and refs pass through untouched; a sha-like string
# that does not resolve stays as-is (the downstream git error still names it, and the
# dry-run above shows the caller's literal value).
if [[ "$BASE" =~ ^[0-9a-fA-F]{4,40}$ ]]; then
  _base_full="$(git_t rev-parse --verify "${BASE}^{commit}" 2>/dev/null)" || _base_full=""
  if [ -n "$_base_full" ]; then
    BASE="$_base_full"
  fi
  unset _base_full
fi

# ---- step 1/2 ladder: implement -> review, two rounds max (Q2b) ----
# Round 1: implement on $BRIEF, review the tip. A first-round needs_fix is NOT terminal:
# the review findings are appended to a copy of the brief and the implementer runs ONE more
# time on the next engine (resolve-dispatch for the implementer role, minus round 1's
# runner/endpoint). Round 2 still short of SHIP-AS-IS (or either side fails) is terminal
# escalated: one [intake] step=handin line on the task and no further automatic dispatch.
run_impl() { # <prompt-file> [extra impl args...] — sets IMPL_* from one dispatch
  local prompt_file="$1"; shift
  IMPL_REDISPATCH=0
  [ "${AUTOPILOT_HETERO_REUSE_BRANCH:-}" = "1" ] && IMPL_REDISPATCH=1
  IMPL_LOG="$(mktemp -t ticket-run-impl-XXXXXX.log)"
  IMPL_STARTED="$(now_iso)"
  local impl_args=(--fleet-task "$FLEET_TASK" --branch "$BRANCH" --base "$BASE"
                   --prompt-file "$prompt_file" --repo-root "$REPO_ROOT" --no-campaign "$@")
  # Gap 3 (worktree placement): the operator can ask for the implementer worktree to live
  # under a per-uid directory (e.g. /run/user/<uid>); passed through only when given, so
  # the rail's own placement default is untouched otherwise.
  [ -n "$APPROVED_SHA" ] && impl_args+=(--approved-sha "$APPROVED_SHA")
  [ -n "$WORKTREE_PARENT" ] && impl_args+=(--worktree-parent "$WORKTREE_PARENT")
  [ -n "$IMPL_RUNNER" ] && impl_args+=(--runner "$IMPL_RUNNER")
  [ -n "$IMPL_MODEL" ] && impl_args+=(--model "$IMPL_MODEL")
  [ -n "$IMPL_ENDPOINT" ] && impl_args+=(--endpoint "$IMPL_ENDPOINT")
  # A ticket that already has a merge commit must still be dispatchable for follow-up
  # fixes; without this the rail refuses with already_merged. A repair round (and its
  # no_op / timeout re-dispatches) is such a follow-up; round 1 keeps the refusal.
  { [ "$ALLOW_MERGED" -eq 1 ] || [ "${IMPL_FIX_ROUND:-0}" -eq 1 ]; } && impl_args+=(--allow-merged)
  IMPL_STDOUT="$(mktemp -t ticket-run-impl-XXXXXX.out)"
  # Lane-busy retry (lev-trgap1 gap 1): a residual dispatch of the SAME ticket may still
  # hold the ticket lane lock — the rail answers {"status":"lane_busy"} and exits 75.
  # Re-run the SAME dispatch until the lane frees or LANE_BUSY_TIMEOUT elapses; the
  # re-dispatch is the lock probe (flock -n inside the rail), never a lock-file poll.
  # Only a timeout exits the loop still lane_busy and records impl_failed with the
  # reason naming lane_busy. Judged by IMPL_STATUS only (rc 75 is shared with
  # bench-window / rc-alarm unavailability, which must NOT be waited on).
  local lane_deadline lane_now lane_wait lane_retried=0
  # 10# forces decimal: a value like TICKET_RUN_LANE_BUSY_TIMEOUT=08 passes the ^[0-9]+$
  # validation (the test builtin parses it as decimal 8) but a bare `$(( ... + 08 ))` is
  # octal and aborts the whole run ("value too great for base"). 10#08 -> 8.
  lane_deadline=$(( $(date +%s) + 10#$LANE_BUSY_TIMEOUT ))
  while :; do
    # lev-trgap2: a retry re-checks the deadline BEFORE launching another dispatch. The
    # bounded sleep below ends AT the deadline, so waking past it means the lane never freed
    # in time — and a re-dispatch onto a just-freed lane would be a full implementation. Past
    # the deadline we must fail lane_busy (the post-loop handler preserves the reason), not
    # launch. lev-trgap3: that re-check guards the RETRIES only — the FIRST launch is
    # unconditional (lane_retried=0 until the first retry is armed). An unconditional
    # pre-dispatch check on the very first attempt could skip the only guaranteed probe when
    # the clock moves a second between the deadline computation and the check; a run that
    # never launched its probe is a run that never tried.
    if [ "$lane_retried" -eq 1 ]; then
      lane_now="$(date +%s)"
      [ "$lane_now" -lt "$lane_deadline" ] || break
    fi
    # stdout is the result document; stderr is the log. Never parse stderr.
    AUTOPILOT_REVIEW_BY_CALLER=1 timeout "$TIMEOUT_IMPL" bash "$HETERO_SCRIPT" "${impl_args[@]}" >"$IMPL_STDOUT" 2>"$IMPL_LOG"
    IMPL_RC=$?
    IMPL_ENDED="$(now_iso)"
    # The rail prints one result JSON object on stdout (possibly multi-line); take the LAST that parses.
    IMPL_JSON="$(node -e '
      const fs = require("fs");
      const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
      // The object may be pretty-printed over several lines: grow each "{" line until it parses.
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim().startsWith("{")) continue;
        for (let k = i; k < lines.length; k++) {
          try { const j = JSON.parse(lines.slice(i, k + 1).join("\n")); if (j && typeof j === "object" && "status" in j) { process.stdout.write(JSON.stringify(j)); process.exit(0); } break; } catch {}
        }
      }
      process.exit(1);
    ' "$IMPL_STDOUT" 2>/dev/null)" || IMPL_JSON=""
    { printf '\n--- stdout ---\n'; cat "$IMPL_STDOUT"; } >>"$IMPL_LOG" 2>/dev/null || true
    # lev-trgap2 gap 1 (01M9YRR4CV): when the stdout parse found nothing, the merged log
    # still holds the truth — rail stderr lines plus the captured stdout under the
    # "--- stdout ---" marker. Re-parse the LAST status-bearing JSON object from the log
    # before judging impl_failed (an empty stdout capture must not bury a committed
    # dispatch). This is log recovery, not "parse stderr": the verdict fields come from
    # the rail's own result document wherever it landed in this run's log.
    if [ -z "$IMPL_JSON" ]; then
      IMPL_JSON="$(node -e '
        const fs = require("fs");
        let lines;
        try { lines = fs.readFileSync(process.argv[1], "utf8").split("\n"); } catch { process.exit(1); }
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].trim().startsWith("{")) continue;
          for (let k = i; k < lines.length; k++) {
            try { const j = JSON.parse(lines.slice(i, k + 1).join("\n")); if (j && typeof j === "object" && "status" in j) { process.stdout.write(JSON.stringify(j)); process.exit(0); } break; } catch {}
          }
        }
        process.exit(1);
      ' "$IMPL_LOG" 2>/dev/null)" || IMPL_JSON=""
    fi

    IMPL_STATUS="" ; TIP_VERIFY="" ; COMMIT="" ; WORKTREE="" ; IMPL_REASON="" ; IMPL_ERROR_CATEGORY="" ; NOOP_KIND="" ; CAND_REF="" ; TIMED_OUT=""
    if [ -n "$IMPL_JSON" ]; then
      IMPL_STATUS="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.status??""))}catch{process.stdout.write("")}' "$IMPL_JSON")"
      TIP_VERIFY="$(node -e 'try{const j=JSON.parse(process.argv[1]);const t=j.tip_verify;process.stdout.write(typeof t==="object"&&t?String(t.status??""):"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      COMMIT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.commit==="string"?j.commit:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      WORKTREE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.worktree==="string"?j.worktree:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # The rail's own refusal reason (e.g. already_merged from the pre-flight
      # refusal JSON, status "refused"): carried into the terminal detail as impl_reason so the
      # refill failure record names the real cause instead of the "skipped" step statuses.
      IMPL_REASON="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.reason==="string"&&j.reason.trim()?j.reason.trim():"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # The rail's busy classification (endpoint_busy / overloaded / endpoint_unreachable) for
      # remote endpoints: reason is empty there, so error_category is the only field that marks a
      # TRANSIENT engine answer. Carried into the terminal detail so auto-refill's write site can
      # drop it (no failure row) exactly like lane_busy, instead of parking the ticket.
      IMPL_ERROR_CATEGORY="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.error_category==="string"&&j.error_category.trim()?j.error_category.trim():"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # The seat this dispatch actually ran on (the rail may re-exec onto another rung): the
      # second-round resolver excludes it so round 2 never re-picks round 1's engine.
      IMPL_ACTUAL_RUNNER="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.runner==="string"?j.runner:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      IMPL_ACTUAL_MODEL="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.model==="string"?j.model:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      IMPL_ACTUAL_ENDPOINT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.endpoint==="string"?j.endpoint:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # no_op_kind rides only on status=no_op (the rail classifies the worker's own markers);
      # the no_op re-dispatch line on the task quotes it, so it is read here like the rest.
      NOOP_KIND="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.no_op_kind==="string"?j.no_op_kind:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # candidate_ref rides only on a watchdog kill (timed_out:true): the worktree HEAD the
      # rail preserved when it killed the worker. The timeout re-dispatch below reuses the
      # branch to pick that candidate back up, so it is read here like the rest.
      CAND_REF="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.candidate_ref==="string"?j.candidate_ref:"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      TIMED_OUT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.timed_out===true?"true":"")}catch{process.stdout.write("")}' "$IMPL_JSON")"
      # Copy the rail's usage object verbatim into tokens.local: set_tokens_field maps a
      # missing or non-object "usage" to null (never 0), so "usage":null on the rail side
      # and an absent field both land as null here.
      IMPL_USAGE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.usage===undefined?"null":JSON.stringify(j.usage))}catch{process.stdout.write("null")}' "$IMPL_JSON")" || IMPL_USAGE="null"
      set_tokens_field local "$IMPL_USAGE"
    fi

    # Same-round ticket-lock identity (lane.log 2026-12-20 self-lock): the rail's
    # lane_busy JSON names the lock holder pid AND the task it locks. When the
    # adapter passed BOTH the pid of the process holding THIS round's ticket lock
    # (--ticket-lock-holder-pid) AND the task it locks (--ticket-lock-task), and
    # the rail's holder_pid equals it AND the locked task equals THIS round's
    # ticket, the lane is busy with our OWN closeout — the lock is held by the very
    # dispatch whose hook is running ticket-run. Waiting would wait for ourselves
    # until the bound elapses. BOTH identities are
    # required (MUST-FIX busy-task-identity: an omitted --ticket-lock-task or a pid
    # alone can exempt a foreign holder — a stale lock file from a recycled pid or a
    # different ticket's lock must never break the wait).
    #
    # Breaking the wait is NOT the round's outcome (MUST-FIX self-lock-no-readmission):
    # the old `break` left the loop still lane_busy, the semantic gate below then set
    # IMPL_PROCEEDS=0 and the round ended impl_failed with the lane_busy reason — the
    # exemption saved the clock and delivered nothing. The branch now performs a
    # BOUNDED REAL REDISPATCH: the owning closeout released this attempt's lock before
    # calling the hook, so the next probe of the same ticket admits, and only THAT
    # dispatch's delivered result may carry the round (the refusal is never adopted).
    # The bound is the same LANE_BUSY_TIMEOUT: a redispatch that still answers
    # lane_busy after it falls through to the ordinary foreign-holder path below.
    IMPL_HOLDER_PID="" ; IMPL_LOCK_TASK=""
    if [ -n "$IMPL_JSON" ]; then
      IMPL_HOLDER_PID="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.holder_pid===undefined||j.holder_pid===null?"":String(j.holder_pid))}catch{process.stdout.write("")}' "$IMPL_JSON" 2>/dev/null || true)"
      IMPL_LOCK_TASK="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.task==="string"?j.task:"")}catch{process.stdout.write("")}' "$IMPL_JSON" 2>/dev/null || true)"
    fi
    if [ "$IMPL_STATUS" = "lane_busy" ] \
        && [ -n "$LOCK_HOLDER_PID" ] && [ -n "$LOCK_TASK" ] \
        && [ "$IMPL_HOLDER_PID" = "$LOCK_HOLDER_PID" ] \
        && [ "$IMPL_LOCK_TASK" = "$LOCK_TASK" ] && [ "$LOCK_TASK" = "$FLEET_TASK" ]; then
      printf 'ticket-run: lane busy with this round own ticket lock (holder_pid=%s task=%s) — the owning closeout released it; re-dispatching for a real admission\n' "$LOCK_HOLDER_PID" "$IMPL_LOCK_TASK" >&2
      # Continue the loop (NOT break): the next iteration probes the same ticket again
      # through the same rail. The retry counter arms the deadline re-check so the
      # redispatch stays bounded by LANE_BUSY_TIMEOUT like every other wait, and the
      # refusal is re-judged by the semantic gate if the lane never frees.
      #
      # The bound is checked HERE, not only on the next iteration's entry (MUST-FIX
      # self-lock-redispatch-unbounded): the pre-dispatch re-check at the top of the
      # loop guards the RETRIES, but this branch re-enters the loop with the SAME
      # lane_busy result still in IMPL_STATUS — if the lane never frees, every further
      # iteration takes this same branch and the deadline check above never runs
      # again, so the round redispatches forever instead of ending impl_failed at the
      # bound. Checking before the re-dispatch makes the redispatch itself bounded.
      lane_retried=1
      lane_now="$(date +%s)"
      [ "$lane_now" -lt "$lane_deadline" ] || break
      continue
    fi

    [ "$IMPL_STATUS" = "lane_busy" ] || break
    # From here the loop is about to retry: arm the guard so the next pre-dispatch
    # deadline re-check runs (lev-trgap3). The first launch above never did.
    lane_retried=1
    lane_now="$(date +%s)"
    [ "$lane_now" -lt "$lane_deadline" ] || break
    lane_wait=$(( lane_deadline - lane_now ))
    [ "$lane_wait" -gt 5 ] && lane_wait=5
    [ "$lane_wait" -ge 1 ] || lane_wait=1
    printf 'ticket-run: lane busy (the ticket lane lock is held by a residual dispatch) — waiting for it to release, retrying in %ss (bound %ss)\n' "$lane_wait" "$LANE_BUSY_TIMEOUT" >&2
    sleep "$lane_wait"
  done

  # The loop exited still lane_busy (the wait bound elapsed, not the lane freeing):
  # terminal impl_failed, and the reason names lane_busy (the rail's JSON carries no
  # reason field of its own).
  if [ "$IMPL_STATUS" = "lane_busy" ]; then
    IMPL_REASON="lane_busy: the ticket lane lock was still held after ${LANE_BUSY_TIMEOUT}s of waiting"
  fi

  # ok only when the semantic gate passes. rc=0 with a failed gate is impl_failed, never ok.
  # verify_timeout is the one non-"committed" status that still moves to review: the
  # rail already delivered a clean commit and only the verification ran out of time,
  # so the record says "verify_timeout" (neither ok nor impl_failed) and review reads
  # the tip itself. A real verify failure stays terminal.
  IMPL_PROCEEDS=0
  if [ "$IMPL_RC" -eq 0 ] && [ "$IMPL_STATUS" = "committed" ] && [ "$TIP_VERIFY" = "pass" ] && [ -n "$COMMIT" ]; then
    IMPL_STEP_STATUS="ok"
    IMPL_PROCEEDS=1
  elif [ "$IMPL_RC" -eq 0 ] && [ "$IMPL_STATUS" = "verify_timeout" ] && [ -n "$COMMIT" ]; then
    IMPL_STEP_STATUS="verify_timeout"
    IMPL_PROCEEDS=1
  elif [ "$IMPL_STATUS" = "no_matching_test" ] || [ "$IMPL_STATUS" = "verify_env_error" ] || [ "$IMPL_STATUS" = "verify_inconclusive" ]; then
    # The three "not verified" verdicts: the commit landed but tip verify could not judge
    # it. Record the status as-is; no review this round and no impl_failed on the record.
    IMPL_STEP_STATUS="$IMPL_STATUS"
    IMPL_PROCEEDS=0
  elif [ "$IMPL_STATUS" = "lane_busy" ]; then
    IMPL_STEP_STATUS="impl_failed"
  elif [ "$IMPL_RC" -ne 0 ]; then
    IMPL_STEP_STATUS="rc=$IMPL_RC"
  else
    IMPL_STEP_STATUS="impl_failed"
  fi
  return 0
}

# resolve_next_engine <from-runner> <from-model> <from-endpoint> — print "<runner>\t<model>[\t<endpoint>]"
# for the next implementer seat from the resolve-dispatch table, or nothing when the table
# gives no different seat (then the ladder stops: escalated, no third dispatch). The local-first
# probe and pool/load routing are off (AUTOPILOT_LOCAL_FIRST=0 AUTOPILOT_POOL_MECH_ROUTE=0),
# the same posture dispatch-hetero.sh's bench-window fallback resolves with: the second round
# wants the TABLE's next seat, not a re-roll of round 1's conditions.
resolve_next_engine() { # <from-runner> <from-model> <from-endpoint>
  local resolved parsed
  resolved="$(AUTOPILOT_LOCAL_FIRST=0 AUTOPILOT_POOL_MECH_ROUTE=0 \
    timeout 60 bash "$RESOLVE_SCRIPT" --role implementer 2>/dev/null)" || resolved=""
  [ -n "$resolved" ] || return 1
  parsed="$(printf '%s' "$resolved" | node -e '
    let raw = "";
    process.stdin.on("data", (d) => { raw += d; });
    process.stdin.on("end", () => {
      let j;
      try { j = JSON.parse(raw); } catch { process.exit(1); }
      const model = String(j.model || "");
      const endpoint = String(j.endpoint || "");
      let runner = String(j.runner || "");
      if (!runner) {
        if (/^grok/i.test(model)) runner = "grok";
        else if (/^gemini/i.test(model)) runner = "agy";
        else if (/^gpt/i.test(model)) runner = "codex";
        else if (/^claude/i.test(model)) runner = "claude-native";
      }
      const fromRunner = String(process.argv[1] || "").toLowerCase();
      const fromModel = String(process.argv[2] || "").toLowerCase();
      const fromEndpoint = String(process.argv[3] || "").toLowerCase();
      if (!model || !runner) process.exit(1);
      // "Next" = a seat that is not round-1: different model, or same model on a different
      // runner/endpoint. The round-1 seat must never be re-dispatched.
      if (model.toLowerCase() === fromModel &&
          (runner.toLowerCase() === fromRunner ||
           (endpoint && endpoint.toLowerCase() === fromEndpoint))) process.exit(1);
      if (endpoint && endpoint.toLowerCase() === fromEndpoint && runner.toLowerCase() === fromRunner) process.exit(1);
      const clean = (v) => String(v).replace(/[\t\n\r]/g, " ");
      process.stdout.write([clean(runner), clean(model), clean(endpoint)].join("\t"));
    });
  ' "${1:-}" "${2:-}" "${3:-}" 2>/dev/null)" || parsed=""
  [ -n "$parsed" ] || return 1
  printf '%s' "$parsed"
}

# The no_op re-dispatch pair (depth0-E, the operator's wording: 本機換 terra，terra 換本機).
# A local implementer that answers status=no_op has not failed — it judged the work already
# done or refused it — and the rail already classified why (no_op_kind, dispatch-hetero.sh:2190).
# Re-dispatching the SAME engine would just ask the same question again, so the seat moves
# across the family boundary instead: local -> terra (codex gpt-6.1-terra), terra -> the local
# seat. The LOCAL side is read from the model table (model-pool.js local-seat, empty name =
# the table's default seat); the literals below stand in ONLY when the table is unreadable
# (builtin). The terra side stays literal: resolve-dispatch's implementer row IS the local
# seat, so consulting the table for the terra side would hand back the seat being replaced.
# The table stays the second-round ladder's business (resolve_next_engine above); this pair
# is the no_op lane's own.
# Read only when the local side is asked for: a model-table read asks fleet, and a run that
# never takes the terra -> local retry has no reason to.
noop_pair_read_local_seat() {
  local NOOP_PAIR_LOCAL_LOOKUP _noop_seat_tag
  NOOP_PAIR_LOCAL_LOOKUP="$(node "$SELF_DIR/lib/model-pool.js" local-seat 2>/dev/null)" || NOOP_PAIR_LOCAL_LOOKUP="builtin"
  case "$NOOP_PAIR_LOCAL_LOOKUP" in
    none)
      # Table readable but no local seat: the local side of the pair does not exist, and
      # impl_noop_retry refuses a terra -> local retry (rc 1) instead of printing an empty seat.
      NOOP_PAIR_LOCAL_MODEL=""
      NOOP_PAIR_LOCAL_RUNNER="cc-shim"
      NOOP_PAIR_LOCAL_ENDPOINT=""
      ;;
    table*)
      NOOP_PAIR_LOCAL_RUNNER="cc-shim"
      NOOP_PAIR_LOCAL_MODEL=""
      NOOP_PAIR_LOCAL_ENDPOINT=""
      IFS=$'\t' read -r _noop_seat_tag NOOP_PAIR_LOCAL_MODEL NOOP_PAIR_LOCAL_ENDPOINT <<< "$NOOP_PAIR_LOCAL_LOOKUP"
      ;;
    *)
      # 只在模型表讀不到時用
      NOOP_PAIR_LOCAL_MODEL="qwen4-a3b"
      NOOP_PAIR_LOCAL_RUNNER="cc-shim"
      NOOP_PAIR_LOCAL_ENDPOINT="qwen4_35b_local"
      ;;
  esac
}
NOOP_PAIR_TERRA_RUNNER="codex"
NOOP_PAIR_TERRA_MODEL="gpt-6.1-terra"

# impl_noop_retry <rail-runner> <rail-model> — print "<runner>\t<model>[\t<endpoint>]" for
# the no_op re-dispatch seat. Prints a seat whenever the pair has one: the local -> terra
# side always exists, and the terra -> local side prints ONLY when a local seat exists
# (NOOP_PAIR_LOCAL_MODEL non-empty) — with no local seat at all it returns rc 1, and the
# caller's `|| NOOP_NEXT=""` turns that into "no partner", not a bad seat. The one-retry
# cap is enforced by the CALLER (NOOP_RETRIED), not here: a second no_op on the partner
# seat must stay terminal impl_failed, and this function must not be the thing that
# decides — the decision belongs to the dispatch loop that saw both no_ops.
impl_noop_retry() { # <from-runner> <from-model>
  local from_runner="${1:-}" from_model="${2:-}"
  from_runner="$(printf '%s' "$from_runner" | tr '[:upper:]' '[:lower:]')"
  from_model="$(printf '%s' "$from_model" | tr '[:upper:]' '[:lower:]')"
  if [[ "${from_runner}:${from_model}" == "${NOOP_PAIR_TERRA_RUNNER}:${NOOP_PAIR_TERRA_MODEL}" ]]; then
    # terra -> the local seat. No local side (table reads no local seat): rc 1, never a
    # seat with an empty model.
    noop_pair_read_local_seat
    [ -n "$NOOP_PAIR_LOCAL_MODEL" ] || return 1
    printf '%s\t%s\t%s' "$NOOP_PAIR_LOCAL_RUNNER" "$NOOP_PAIR_LOCAL_MODEL" "$NOOP_PAIR_LOCAL_ENDPOINT"
    return 0
  fi
  # local -> terra. An unrecognised seat also lands here rather than being re-asked.
  printf '%s\t%s\t%s' "$NOOP_PAIR_TERRA_RUNNER" "$NOOP_PAIR_TERRA_MODEL" ""
}

# escalate_finish <detail-json> — terminal escalated: record the handin line on the task
# (退回重寫 brief 或換引擎), skipped steps, then finish. No further automatic dispatch.
#
# THE ESCALATION WAIT (plan 2026-12-19-lane-pipe-cutover.md §3, unit u2): every escalation is
# also a stop signal. The repair loop that runs out of budget does not merely end — it parks the
# ticket on the typed wait `needs_review_escalation` (the one literal lives in
# lib/dispatch-skip.js, shared with both auto entries), so refill-sweep and dispatch-refill
# --target both refuse it afterwards. Without that wait, an escalated ticket stays `open` and
# the next sweep re-dispatches exactly the work the ladder just gave up on. The wait is written
# BEFORE the steps are recorded: a crash between the two still leaves the stop in place, and
# the run's own terminal state is never the only record of it.
escalate_finish() { # detail-json
  FIXCAP_ESCALATED=1
  fixcap_write_wait "escalated: repair loop spent (rounds=${FIXCAP_ROUNDS}/${FIX_ROUND_CAP}); needs a human"
  record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "escalated" 3 "$1"
}

# clean_tip_ahead_of_base — print $BRANCH's tip when it holds commits $BASE lacks (the base may
# have advanced since the branch was cut) and neither the attempt's worktree nor any holding
# the branch has uncommitted work; rc 1 otherwise, including when git cannot say.
clean_tip_ahead_of_base() {
  local tip ahead held wt dirty
  tip="$(git_t rev-parse --verify --quiet "refs/heads/${BRANCH}^{commit}" 2>/dev/null)" || return 1
  git_t merge-base "$BASE" "$tip" >/dev/null 2>&1 || return 1
  ahead="$(git_t rev-list --count "$BASE..$tip" 2>/dev/null)" || return 1
  [ "$ahead" -gt 0 ] || return 1
  held="$(git_t worktree list --porcelain 2>/dev/null \
    | awk -v b="branch refs/heads/$BRANCH" '/^worktree /{w=substr($0,10)} $0==b{print w}')" || return 1
  while IFS= read -r wt; do
    [ -n "$wt" ] && [ -d "$wt" ] || continue
    dirty="$(timeout "$TIMEOUT_GIT" git -C "$wt" status --porcelain --untracked-files=all -- . \
      ':(exclude).autopilot-worktree' ':(exclude).autopilot-worktree.lock' 2>/dev/null)" || return 1
    [ -z "$dirty" ] || return 1
  done <<<"$WORKTREE"$'\n'"$held"
  printf '%s' "$tip"
}

retry_noop() { # active brief
  # depth0-E: status=no_op is NOT a failure — the implementer judged the work already done
  # or refused it. One re-dispatch on the partner seat of the local<->terra pair, after one
  # line on the task naming the rail's own no_op_kind. The main line never interprets the
  # no_op: the kind goes on the ticket verbatim and the dispatch decision is this branch.
  # A second no_op (on the partner seat) stays terminal impl_failed — the re-dispatch cap.
  # The partner attempt is an eligible dispatch of its own: if IT timed out, the timeout
  # retry fires HERE, while the partner's seat bindings below are still in scope — after
  # this function returns the locals are gone and a retry would land on the original seat
  # (timeout-partner-seat). TIMEOUT_RETRIED is re-armed so the partner gets its own one-shot.
  #
  # EXCEPT already_equivalent on the PARTNER seat (the live readback gap,
  # 01M9YNFBPRSPXK223V0R138HF2): the old shape ended terminal impl_failed when the
  # partner ALSO answered no_op — review/tests/merge all skipped, the run never reached
  # the merge step even though only a red OUTSIDE the --known-red list may be terminal
  # red. When the partner's own answer is already_equivalent (the rail's evidence-backed
  # verdict that the BASE already carries the work, no commit), the cap is spent but the
  # run does NOT fail: IMPL_NOOP_EQUIVALENT=1 and the ladder falls THROUGH to review ->
  # tests -> merge, the tip gated and landed as-is (an already-landed sha closes merged
  # with no second merge via the ancestry precheck; a red outside the list still ends red
  # in the tests step). A first-call already_equivalent still takes the one partner
  # re-dispatch (4e): the partner seat gets its own independent answer before the cap.
  # refused/unclassified keep the one-retry cap exactly as before.
  #
  # The fall-through flag is NOT sticky (grok g1 FIX-THEN-SHIP, 01M9YNFBPRSPXK223V0R138HF2):
  # IMPL_NOOP_EQUIVALENT=1 is set ONLY after retry_timeout_once and ONLY when the attempt
  # that finally stands is STILL no_op kind=already_equivalent. The pre-fix shape set the
  # flag right after the partner dispatch and never cleared it, so a timeout re-dispatch
  # that ended failed, or a LATER round whose impl was refused/unclassified/otherwise not
  # proceeding, still skipped the impl_failed gate on the stale flag — a round the one-
  # retry cap requires to stay terminal impl_failed sailed on toward review/tests/merge.
  # Every round-1/round-2 ladder entry clears it before impl/retry (see the reset lines);
  # a flag that survives into the next round is the stale case this guards.
  # A round-1 re-dispatch on a reused branch that answers already_equivalent while the branch
  # already holds commits (an earlier attempt died after committing) has that tip as its
  # delivery: review it now; asking the partner seat could only lose the commit.
  local tip
  if [ "$ROUNDS" -eq 1 ] && [ "$IMPL_REDISPATCH" -eq 1 ] && [ "$IMPL_STATUS" = "no_op" ] \
      && [ "$NOOP_KIND" = "already_equivalent" ] && tip="$(clean_tip_ahead_of_base)"; then
    IMPL_NOOP_EQUIVALENT=1
    COMMIT="$tip"
    completion_open_row "$COMMIT"
    intake_comment "handin" "${tip:0:12}" "-" "-" "-" "-" "ticket" \
      --detail "no_op kind=already_equivalent 分支已有提交，拿尖端進審查與合併"
    return 0
  fi
  if [ "$IMPL_PROCEEDS" -ne 1 ] && [ "$IMPL_STATUS" = "no_op" ] && [ "$NOOP_RETRIED" -eq 0 ]; then
    NOOP_KIND="${NOOP_KIND:-unclassified}"
    intake_comment "handin" "${HEAD_SHA12:--}" "-" "-" "-" "-" "ticket" \
      --detail "no_op kind=$NOOP_KIND 換引擎重派一次"
    NOOP_NEXT="$(impl_noop_retry "${IMPL_ACTUAL_RUNNER:-${IMPL_RUNNER:-}}" "${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}")" || NOOP_NEXT=""
    if [ -n "$NOOP_NEXT" ]; then
      IFS=$'\t' read -r NOOP_RUNNER NOOP_MODEL NOOP_ENDPOINT <<< "$NOOP_NEXT"
      NOOP_RETRIED=1
      TIMEOUT_RETRIED=0
      local IMPL_RUNNER="$NOOP_RUNNER" IMPL_MODEL="$NOOP_MODEL" IMPL_ENDPOINT="$NOOP_ENDPOINT"
      IMPL_NOOP_EQUIVALENT=0
      AUTOPILOT_HETERO_REUSE_BRANCH=1 run_impl "$1"
      record_step "impl_noop_retry" "$IMPL_STEP_STATUS" "$COMMIT" "$IMPL_LOG" "$IMPL_STARTED" "$IMPL_ENDED"
      if [ -n "$COMMIT" ]; then completion_open_row "$COMMIT"; fi
      # The partner's own answer already_equivalent is a CANDIDATE fall-through only.
      # run_impl re-parses NOOP_KIND from the partner's result JSON, so it holds the
      # partner's kind — but the verdict must be read AFTER the timeout retry below: a
      # partner dispatch that answered already_equivalent and was then killed by the
      # watchdog gets its timeout re-dispatch here, and only the attempt that finally
      # stands decides (01M9YNFBPRSPXK223V0R138HF2).
      retry_timeout_once "$1"
      # The attempt that finally stands is still no_op kind=already_equivalent: the cap is
      # spent, but the rail's own verdict says the base carries the work — fall through to
      # review/tests/merge instead of ending terminal impl_failed. Anything else (a commit,
      # a failure, a refused/unclassified no_op) leaves the flag 0 and the impl_failed gate
      # reads it.
      if [ "$IMPL_PROCEEDS" -ne 1 ] && [ "$IMPL_STATUS" = "no_op" ] && [ "$NOOP_KIND" = "already_equivalent" ]; then
        IMPL_NOOP_EQUIVALENT=1
        intake_comment "handin" "${HEAD_SHA12:--}" "-" "-" "-" "-" "ticket" \
          --detail "no_op kind=already_equivalent 伙伴席同判基准已含此工作，不判失败，直接进审查/合并"
      fi
    fi
  fi
}

retry_timeout_once() { # active brief — ONE same-branch re-dispatch after a timeout-killed attempt
  # 逾時前保留候選提交並自動續派同分支 (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR). The rail
  # preserves the candidate when the watchdog kills the worker (timed_out:true, candidate_ref
  # = the worktree HEAD it moved past the round's base). The killed attempt's commits are
  # already ON the branch, so the re-dispatch goes to the SAME branch with
  # AUTOPILOT_HETERO_REUSE_BRANCH=1: the rail attaches without re-creating the branch and
  # judges only this attempt's delta. Same seat, same brief, no engine swap — the seat did
  # not fail, it ran out of time. The cap (TIMEOUT_RETRIED) is the CALLER's: retry_noop
  # re-arms it and calls this core for the partner attempt while the partner's seat bindings
  # are still in scope, so a timed-out partner dispatch retries on the PARTNER seat, never
  # on the original seat after the local bindings expire (timeout-partner-seat). rc=124 (the
  # OUTER timeout "$TIMEOUT_IMPL" killed the rail itself) has no result JSON, but the branch
  # is the branch: a killed attempt may still have committed onto it, so the re-dispatch
  # reuses it there too.
  if [ "$IMPL_PROCEEDS" -ne 1 ] && [ "$TIMEOUT_RETRIED" -eq 0 ]; then
    if [ "$IMPL_RC" -eq 124 ] || { [ "$IMPL_RC" -ne 0 ] && [ "${TIMED_OUT:-0}" = "true" ]; }; then
      TIMEOUT_RETRIED=1
      intake_comment "handin" "${HEAD_SHA12:--}" "-" "-" "-" "-" "ticket" \
        --detail "timeout rc=$IMPL_RC candidate=${CAND_REF:--} 同分支續派一次"
      AUTOPILOT_HETERO_REUSE_BRANCH=1 run_impl "$1"
      record_step "impl_timeout_retry" "$IMPL_STEP_STATUS" "$COMMIT" "$IMPL_LOG" "$IMPL_STARTED" "$IMPL_ENDED"
      if [ -n "$COMMIT" ]; then completion_open_row "$COMMIT"; fi
    fi
  fi
}

retry_timeout() { # active brief — ONE timeout retry for the just-finished dispatch
  retry_timeout_once "$1"
}

# One unpredictable identity ties retained worktrees to this ticket-run invocation.
AUTOPILOT_LOOP_ID="ticket-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
export AUTOPILOT_LOOP_ID

# ---- the persistent repair budget is loaded BEFORE round 1 (plan §3, unit u2) ----
# Round 0 is the original candidate and is never counted against the cap; the budget is read
# here, once per invocation, from the persisted store (fixcap_load above). A dry run reads and
# writes nothing (DRY_RUN exits before the ladder); every real entry into the ticket — the
# --from-branch closeout path, a re-drive after a crash, a second sweep — reads the SAME file,
# so a ticket that already spent its repairs cannot spend them again (重啟不歸零).
fixcap_load
FIXCAP_ESCALATED=0
FIXCAP_LAST_SHA="${FIXCAP_LAST_SHA:-}"

# round 1: implement on the original brief
ROUNDS=1
NOOP_RETRIED=0
TIMEOUT_RETRIED=0
# The seats this run has dispatched an implementer on, one "runner<TAB>model" row each.
# The ladder's round-3 seat resolution walks past every row here (a repair round may never
# re-ride a seat the run already spent a round on). Filled from the seat the dispatch
# actually ran on (IMPL_ACTUAL_*, falling back to the CLI seat) after every run_impl.
IMPL_SEATS_RIDDEN=""
if [ "$FROM_BRANCH" -eq 1 ]; then
  IMPL_STDOUT=""
  # SEED THE DELIVERED SEAT (from-branch-impl-family): --from-branch skips the impl
  # dispatch, so nothing in this process names the engine that delivered the candidate
  # (IMPL_RUNNER/IMPL_MODEL are refused with the flag, the rail echo never runs). With
  # both the ridden list and the impl family empty, the walk read "nothing to differ
  # from" and a repair round could re-dispatch the SAME implementer family as the
  # original candidate. The lane receipt (impl.json — the dispatcher's result document,
  # on the official after-run entry's LANE_IMPL_JSON hook env; the
  # TICKET_RUN_IMPL_RECEIPT seam points a fixture at it) already carries the seat, so
  # read it ONCE here, before the ladder walks: the delivered seat joins
  # IMPL_SEATS_RIDDEN (never re-dispatched) and rides IMPL_ACTUAL_* (the walk's
  # from-seat and leave-family — a repair seat must cross it). resolved_runner is the
  # local dispatch's real engine (its runner is the generic "local" name) and leads.
  # A missing, unreadable or seat-less receipt seeds nothing: an entry that carries no
  # receipt at all keeps the walk's current behaviour.
  IMPL_RECEIPT="${TICKET_RUN_IMPL_RECEIPT:-${LANE_IMPL_JSON:-}}"
  if [ -n "$IMPL_RECEIPT" ] && [ -f "$IMPL_RECEIPT" ] && [ -r "$IMPL_RECEIPT" ]; then
    DELIVERED_SEAT="$(node -e '
      try {
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
        process.stdout.write([str(j.resolved_runner) || str(j.runner), str(j.model), str(j.endpoint)].join("\t"));
      } catch { process.stdout.write(""); }
    ' "$IMPL_RECEIPT" 2>/dev/null)" || DELIVERED_SEAT=""
    IFS=$'\t' read -r IMPL_ACTUAL_RUNNER IMPL_ACTUAL_MODEL IMPL_ACTUAL_ENDPOINT <<< "${DELIVERED_SEAT:-}"
    if [ -n "$IMPL_ACTUAL_RUNNER" ] || [ -n "$IMPL_ACTUAL_MODEL" ]; then
      IMPL_SEATS_RIDDEN="$(printf '%s\t%s' "$IMPL_ACTUAL_RUNNER" "$IMPL_ACTUAL_MODEL")"
      echo "ticket-run: --from-branch seeded the delivered seat from the lane receipt (runner=${IMPL_ACTUAL_RUNNER:-?} model=${IMPL_ACTUAL_MODEL:-?})" >&2
    fi
  fi
else
  # The fall-through flag is per attempt, never sticky (grok g1 FIX-THEN-SHIP,
  # 01M9YNFBPRSPXK223V0R138HF2): cleared at the top of every round's impl/retry so a
  # flag set by an earlier round can never carry into this round's impl_failed gate.
  IMPL_NOOP_EQUIVALENT=0
  run_impl "$BRIEF"
  record_step "impl" "$IMPL_STEP_STATUS" "$COMMIT" "$IMPL_LOG" "$IMPL_STARTED" "$IMPL_ENDED"
  # The seat round 1 rode is now ridden: the ladder's repair-round seat resolution walks
  # past every row of IMPL_SEATS_RIDDEN. Read the seat the dispatch ACTUALLY ran on
  # (IMPL_ACTUAL_*, when the rail reports it), falling back to the CLI seat.
  IMPL_SEATS_RIDDEN="$(printf '%s\t%s' "${IMPL_ACTUAL_RUNNER:-$IMPL_RUNNER}" "${IMPL_ACTUAL_MODEL:-$IMPL_MODEL}")"
  # Unit 2 (durable completion): the implementer's commit is registered the moment
  # the rail hands it back — BEFORE review, gates or any later step — so a kill
  # anywhere downstream still leaves one durable (task, sha) row to recover from.
  if [ -n "$COMMIT" ]; then completion_open_row "$COMMIT"; fi

  retry_timeout "$BRIEF"
  retry_noop "$BRIEF"
  # A timed-out no_op partner dispatch is retried INSIDE retry_noop, while the partner's
  # seat bindings are still in scope; an outer retry here would run after those locals
  # expire and re-dispatch the ORIGINAL seat (timeout-partner-seat).

  if [ "$IMPL_PROCEEDS" -ne 1 ] && [ "${IMPL_NOOP_EQUIVALENT:-0}" -ne 1 ]; then
    record_step "review" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    finish "impl_failed" 1 "$(node -e '
      const [rc,status,tipVerify,commit,worktree,reason,ec] = process.argv.slice(1);
      const d={impl_rc:Number(rc),impl_status:status||null,tip_verify:tipVerify||null,commit:commit||null,worktree:worktree||null,impl_reason:reason||null};
      if(ec)d.error_category=ec;
      process.stdout.write(JSON.stringify({detail:d}));
    ' "$IMPL_RC" "$IMPL_STATUS" "$TIP_VERIFY" "$COMMIT" "$WORKTREE" "$IMPL_REASON" "$IMPL_ERROR_CATEGORY")"
  fi
fi

# ---- --branch-only terminal: impl 成功（分支上有提交）即交分支結束 ----
# 自動補位的約定（01MATKAC9X5G9PBB9PMWDXQ44C）：refill 自動入口只交分支 — 不審、不併、
# 不推（受影響測試在背景跑，結果另貼一則，見 lib/branch-test-report.js），不附交付收據、不寫「已合併」、不結單。終態 branch_delivered 帶分支名與提交 sha，
# exit 0；單上留一則 [auto-refill] 註記。impl 沒成功（或成功但分支上沒有提交——no_op
# already_equivalent 沒有新 commit）時不走這裡：終結與不加旗標時完全相同。
if [ "$BRANCH_ONLY" -eq 1 ] && [ -n "${COMMIT:-}" ]; then
  TERMINAL_NOW="branch_delivered"
  record_step "review" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  # 只交分支也要跑受影響的測試並回報（report only：紅或沒驗到都照樣交分支、exit 0、不併）。
  # The tests run DETACHED (trigger_branch_tests): this run holds the dispatch slot, a cold build
  # does not belong inside it. So the step is "skipped" here and the result is its own comment.
  # Pre-check the state dir and a write in it first: if the report cannot even start, the ticket
  # would wait forever for a result comment — say 啟動不了 now, synchronously, instead of
  # promising 結果下一則 that never arrives.
  _bt_dir="${AUTOPILOT_BRANCH_TEST_STATE_DIR:-$HOME/.local/state/autopilot/branch-tests}"
  if mkdir -p "$_bt_dir" 2>/dev/null && : >"$_bt_dir/.write-check" 2>/dev/null; then
    rm -f "$_bt_dir/.write-check" 2>/dev/null
    TESTS_LOG="$_bt_dir/${FLEET_TASK:-run}-${COMMIT:0:12}.log"
    record_step "tests" "skipped" "$COMMIT" "$TESTS_LOG" "$(now_iso)" "$(now_iso)"
    branch_delivered_comment "$BRANCH" "${COMMIT:0:7}" "沒驗到：測試另行在跑，結果下一則"
  else
    TESTS_LOG=""
    record_step "tests" "skipped" "$COMMIT" "" "$(now_iso)" "$(now_iso)"
    branch_delivered_comment "$BRANCH" "${COMMIT:0:7}" "沒驗到：測試回報啟動不了（狀態目錄不可寫）"
  fi
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  write_state "branch_delivered" "$(node -e '
    const [b, s, log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ branch: b, commit: s, detail: { branch: b, commit: s }, branch_tests: { log, result: `${log}.result` } }));
  ' "$BRANCH" "$COMMIT" "$TESTS_LOG")"
  cat "$STATE_TMP"
  if [ -n "$TESTS_LOG" ]; then
    trigger_branch_tests || true
  fi
  # Auto-review the delivered branch detached (01MB4VD4YYQT2SYS22A3ZNQSYR): after the
  # terminal JSON is out, before the refill trigger; never changes this run's terminal.
  trigger_auto_review_after_terminal || true
  trigger_refill_after_terminal || true
  exit 0
fi

# ---- step 2: review the branch tip ----
# Unit 3 (intent-first): the review intent is journaled before each review round runs
# (see the round-2 intent below), so a crash between intent and receipt leaves the row
# carrying an intent with no receipt — visible, never a silent skip.
fail_review_git() { # detail-json
  record_step "review" "failed" "" "${REVIEW_LOG:-}" "${REVIEW_STARTED:-$(now_iso)}" "$(now_iso)"
  record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "needs_fix" 1 "$1"
}
resolve_tip() {
  HEAD_SHA="$(git_t rev-parse "${BRANCH:-}" 2>/dev/null)" || return 1
  if [[ ! "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
    HEAD_SHA="$(git_t rev-parse "${HEAD_SHA:-}" 2>/dev/null)" || return 1
  fi
  [[ "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || return 1
  return 0
}
# Round 2+: the rail may commit on a suffixed candidate ref (lane/x-AbC) and leave
# $BRANCH at the previously reviewed head. When the implementer JSON names COMMIT,
# resolve it in repo-root, require it to descend from that head, and fast-forward
# $BRANCH onto it. Later review, tests and merge then read this sha. A commit that
# does not resolve, is not a descendant, or cannot fast-forward ends the run.
adopt_round_commit() {
  [ "${ROUNDS:-0}" -ge 2 ] || [ "${IMPL_REDISPATCH:-0}" -eq 1 ] || return 0
  [ -n "${COMMIT:-}" ] || return 0
  local prev resolved tip wt_list line cur checked_out ff_out
  if [ "${ROUNDS:-0}" -lt 2 ]; then
    prev="$(git_t rev-parse --verify --quiet "refs/heads/${BRANCH}^{commit}" 2>/dev/null)" || prev=""
  else
    prev="${HEAD_SHA:-}"
  fi
  resolved="$(git_t rev-parse --verify --quiet "${COMMIT}^{commit}" 2>/dev/null)" || resolved=""
  if [[ ! "$resolved" =~ ^[0-9a-f]{40}$ ]]; then
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"implementer commit does not resolve at repo-root",commit:process.argv[1]||null}}))' "$COMMIT")"
  fi
  if [[ ! "$prev" =~ ^[0-9a-f]{40}$ ]] || ! git_t merge-base --is-ancestor "$prev" "$resolved" >/dev/null 2>&1; then
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"implementer commit is not a descendant of the reviewed head",commit:process.argv[1]||null,reviewed_head:process.argv[2]||null}}))' "$resolved" "$prev")"
  fi
  tip="$(git_t rev-parse --verify --quiet "refs/heads/${BRANCH}^{commit}" 2>/dev/null)" || tip=""
  [ "$tip" = "$resolved" ] && return 0
  wt_list="$(git_t worktree list --porcelain 2>/dev/null)" || wt_list=""
  cur="" ; checked_out=""
  while IFS= read -r line; do
    case "$line" in
      worktree\ *) cur="${line#worktree }" ;;
      "branch refs/heads/${BRANCH}") checked_out="$cur" ;;
    esac
  done <<< "$wt_list"
  if [ -n "$checked_out" ]; then
    # The branch is checked out: merge --ff-only moves ref, index and work tree together
    # (same rule as the develop fast-forward below). update-ref would move the ref only.
    if live_ff_blocked "$checked_out"; then
      ff_out="$LIVE_FF_HINT"
      printf '%s\n' "$ff_out" >&2
      LAST_REVIEW="$(review_receipt_path "$VERDICT")"
      escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"fast-forward of the branch onto the implementer commit failed",commit:process.argv[1]||null}}))' "$resolved")"
    elif ! ff_out="$(timeout "$TIMEOUT_GIT" git -C "$checked_out" merge --ff-only "$resolved" 2>&1)"; then
      printf '%s\n' "$ff_out" >&2
      LAST_REVIEW="$(review_receipt_path "$VERDICT")"
      escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"fast-forward of the branch onto the implementer commit failed",commit:process.argv[1]||null}}))' "$resolved")"
    fi
  else
    # Not checked out anywhere: move the ref only when the current tip is a
    # fast-forward ancestor of the implementer commit. update-ref's oldvalue
    # alone does not refuse a sibling (or an empty tip) and would drop it.
    if ! { [ -n "$tip" ] && git_t merge-base --is-ancestor "$tip" "$resolved" >/dev/null 2>&1; }; then
      LAST_REVIEW="$(review_receipt_path "$VERDICT")"
      escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"fast-forward of the branch onto the implementer commit failed",commit:process.argv[1]||null}}))' "$resolved")"
    fi
    if ! git_t update-ref "refs/heads/${BRANCH}" "$resolved" "$tip" >/dev/null 2>&1; then
      LAST_REVIEW="$(review_receipt_path "$VERDICT")"
      escalate_finish "$(node -e 'process.stdout.write(JSON.stringify({detail:{reason:"fast-forward of the branch onto the implementer commit failed",commit:process.argv[1]||null}}))' "$resolved")"
    fi
  fi
  return 0
}
make_diff_file() { # <log> — sets DIFF_FILE from base...tip; returns 1 on git failure
  BASE_SHA="$(git_t rev-parse "${BASE:-}" 2>/dev/null)" || return 1
  DIFF_FILE="$(mktemp -t ticket-run-diff-XXXXXX.diff)"
  git_t diff "${BASE_SHA}...${HEAD_SHA:-}" >"$DIFF_FILE" 2>>"$1" || return 1
  return 0
}
# Gap 4 (round-2 delta review): a repair round reviews ONLY what that round changed — the
# tip moved since the PREVIOUS round's reviewed head — instead of the whole base...tip and
# instead of always diffing against round 1. The findings handed back name fixes;
# re-judging already-reviewed code spends the reviewer on code it already saw. The call
# site passes the previous reviewed head. An EMPTY delta is not a review input: the caller
# escalates (the previous verdict was FIX-THEN-SHIP, or this round is IMPL_NOOP_EQUIVALENT,
# and nothing changed). A real git failure returns 1.
make_diff_file_delta() { # <diff-base-ref> <log> — sets DIFF_FILE from <diff-base>...tip
  local diff_base="$1"
  DIFF_BASE_SHA="$(git_t rev-parse "${diff_base:-}" 2>/dev/null)" || return 1
  DIFF_FILE="$(mktemp -t ticket-run-diff-XXXXXX.diff)"
  git_t diff "${DIFF_BASE_SHA}...${HEAD_SHA:-}" >"$DIFF_FILE" 2>>"$2" || return 1
  return 0
}
# Gap 4, half two (the convention): the round-2 review prompt carries the ladder's own
# bound — at most MAX_ROUNDS implementer rounds, and this round judges only the delta since
# the previous reviewed head. Rides the existing --pack-file channel (dispatch-review
# wraps it as DISPATCHER-AUTHORED trusted methodology); no new flag on dispatch-review.
# Empty REVIEW_PACK_FILE = off (round 1, or a --from-branch run with no round-1 head).
REVIEW_PACK_FILE=""
# Gap 4 (CAP 常規, PM 12-14 08:57Z 常規 A): at the review-generation cap — the ladder's last
# round — the reviewer grades ONLY product defects with a nameable reachable failure scenario
# (a concrete input/timing that produces wrong output) as MUST-FIX. Test coverage, negative-
# control strength, test-tool timing and unreachable items are FOLLOW-UP notes, never MUST-FIX;
# a round whose findings are notes-only ships (SHIP-AS-IS) instead of burning the last round.
review_pack_cap_rules() {
  printf -- '- At this generation cap, a finding is MUST-FIX only when it is a product defect with a nameable reachable failure scenario (a concrete input or timing that produces wrong output). Test coverage, negative-control strength, test-tool timing and items with no reachable failure are FOLLOW-UP notes, never MUST-FIX.\n'
  printf -- '- If every finding is a FOLLOW-UP note (nothing reachable is broken), judge SHIP-AS-IS and record the notes — do not spend the last automatic round on them.\n'
}
review_pack_write() { # <cap> <round> — writes the convention pack to $REVIEW_PACK_FILE
  REVIEW_PACK_FILE="$(mktemp -t ticket-run-review-pack-XXXXXX.txt)"
  {
    printf 'Review convention (this run is bounded):\n'
    printf -- '- Review-generation cap: at most %s implementer round(s) for this ticket; this is round %s. After the cap the ticket goes back to a human (brief rewrite or engine change) — no further automatic dispatch.\n' "$1" "$2"
    printf -- '- Diff scope: this round reviews ONLY the delta since the previously reviewed head, not the whole branch. Do not re-grade code an earlier round already reviewed.\n'
    review_pack_cap_rules
  } > "$REVIEW_PACK_FILE"
}
# dispatch-review caps each runner at 5m by default; grok-4.7 at xhigh routinely needs longer and came back
# rc=124 with no verdict (01M9KHSTJX, 2026-12-12). Stay under the outer TIMEOUT_REVIEW so the verdict is parsed.
# The per-round --diff-file/--head-sha are appended inside run_review, once the tip is known.
# No --review-runner of its own (the one-line `dispatch-ticket.sh <id>` path, b1319149b6): the
# reviewer seat comes from the resolve-dispatch table (--role reviewer), the same way the
# second-round ladder takes the implementer's next seat. An unresolvable seat leaves
# REVIEW_RUNNER empty; the review entry below stops the run there with an explicit terminal
# reason — never an empty --runner, which dispatch-review answers precondition_failed
# ("--runner is required") and the run dies needs_fix "no findings to hand back" after the
# implementer already delivered.
if [ -z "$REVIEW_RUNNER" ]; then
  REVIEW_SEAT="$(review_pool | sed -n '1p')" || REVIEW_SEAT=""
  if [ -n "$REVIEW_SEAT" ]; then
    IFS=$'\t' read -r REVIEW_SEAT_RUNNER REVIEW_SEAT_MODEL REVIEW_SEAT_ENDPOINT <<< "$REVIEW_SEAT"
    # An explicit --review-model survives the seat resolution: the table's model is only
    # the fallback, never an overwrite of what the caller asked for.
    [ -n "$REVIEW_MODEL" ] || REVIEW_MODEL="$REVIEW_SEAT_MODEL"
    REVIEW_RUNNER="$REVIEW_SEAT_RUNNER"
    REVIEW_ENDPOINT="$REVIEW_SEAT_ENDPOINT"
  fi
fi
# The seat the review calls ride. Built from REVIEW_RUNNER/REVIEW_MODEL/REVIEW_ENDPOINT at
# call time by review_seat_args, NOT frozen here: the quota seat-swap (Fleet-Task
# 01M9ZKE4F65CJRJ83ABDV3AXX4) replaces the seat for one call and must not touch the run's
# seat bindings (the first attempt's record and the merge-message echo read them).
TIMEOUT_REVIEW_MIN="$(( TIMEOUT_REVIEW / 60 - 5 ))m"
review_effort_for() { # runner model — effort lives on the snapshot, not in the pool columns
  [ -n "${AUTOPILOT_TRIO_SNAPSHOT:-}" ] && [ -f "$AUTOPILOT_TRIO_SNAPSHOT" ] || return 0
  node -e '
    const doc = require(process.argv[2]).readTrioSnapshot(process.argv[1]);
    if (!doc) process.exit(0);
    const row = (doc.seats || []).find((s) => s && s.runner === process.argv[3] && s.model === process.argv[4] && s.effort);
    if (row) process.stdout.write(String(row.effort));
  ' "$AUTOPILOT_TRIO_SNAPSHOT" "$SELF_DIR/lib/model-pool.js" "$1" "$2" 2>/dev/null || true
}
review_seat_args() { # prints --runner/--model/--endpoint/--effort/--timeout for the CURRENT seat
  local args=() effort=""
  [ -n "$REVIEW_RUNNER" ] && args+=(--runner "$REVIEW_RUNNER")
  [ -n "$REVIEW_MODEL" ] && args+=(--model "$REVIEW_MODEL")
  [ -n "${REVIEW_ENDPOINT:-}" ] && args+=(--endpoint "$REVIEW_ENDPOINT")
  effort="$(review_effort_for "$REVIEW_RUNNER" "$REVIEW_MODEL" || true)"
  [ -n "$effort" ] && args+=(--effort "$effort")
  args+=(--timeout "$TIMEOUT_REVIEW_MIN")
  printf '%s\n' "${args[@]}"
}

# review_cwd_is_fast — is the process cwd under /fast? codex refuses a workspace it does
# not trust, and /run/user (where XDG_RUNTIME_DIR usually points, and where dispatch-hetero
# places local worktrees) is judged untrusted, so a review dispatched from there comes back
# status=no_verdict with no verdict text at all. depth0-E: when the cwd is not under /fast,
# the review runs from a worktree added under $TMPDIR/lanewt instead.
# Sets REVIEW_CWD to the directory to run from and returns 0; returns 1 when the cwd
# already is under /fast (run as-is) or when no fast root / worktree can be made (degrade:
# review from here, never block the review on a placement nicety).
review_cwd_is_fast() {
  local cwd
  cwd="$(pwd -P 2>/dev/null)" || return 1
  case "${AUTOPILOT_FAST_REVIEW_CWD_CHECK:-}" in
    "") ;;
    trusted) cwd=/fast/fixture ;;
    *) cwd=/untrusted ;;
  esac
  case "$cwd" in /fast/*) return 1 ;; esac
  local root=""
  if [ -n "${AUTOPILOT_FAST_REVIEW_ROOT:-}" ]; then
    root="$AUTOPILOT_FAST_REVIEW_ROOT"
  else
    local r cfg
    r="${AUTOPILOT_FAST_ROOT:-}"
    cfg="${HOME:-}/.config/autopilot/fast-root"
    if [ -z "$r" ] && [ -r "$cfg" ]; then IFS= read -r r <"$cfg" || true; fi
    [ "$r" != off ] || return 1
    [ -n "$r" ] || r="/fast/$(id -un 2>/dev/null)"
    [ -d "$r" ] && [ -w "$r" ] && root="$r/tmp/lanewt"
  fi
  [ -n "$root" ] || return 1
  mkdir -p -- "$root" 2>/dev/null || return 1
  [ -w "$root" ] || return 1
  local dir
  dir="$(mktemp -u -d "$root/ticket-run-review-wt-XXXXXX")" || return 1
  # The branch's tip, detached: the review reads the checkout only for the head sha and the
  # Fleet-Task trailer (dispatch-review.sh:376-396 walks up from --diff-file to find a repo
  # that can resolve --head-sha), so a detached worktree at the reviewed tip is enough and
  # never contends with the branch ref the ladder is still working on.
  if ! git_t worktree add --quiet --detach "$dir" "${HEAD_SHA:-HEAD}" >>"${REVIEW_LOG:-/dev/null}" 2>&1; then
    return 1
  fi
  REVIEW_CWD="$dir"
  REVIEW_CWD_SHA="$HEAD_SHA"
  printf '%s' "$dir"
}

run_review() { # <log> <stdout-file> — sets REVIEW_RC/REVIEW_JSON/VERDICT/REVIEW_MODEL_ECHO/REVIEW_STATUS
  REVIEW_LOG="$1"
  REVIEW_STARTED="$(now_iso)"
  # 第 2 輪起審查者要換成不同家族: the seat this call is about to ride goes on the ridden
  # list BEFORE the call, so EVERY review the run makes (round 1, repair rounds, fallbacks,
  # re-sends) is recorded and the ladder's next reviewer pick can never ride it again.
  fixcap_mark_review_seat
  # Keep the checkout for a resend, replace it after a repair changes the tip.
  if [ -n "$REVIEW_CWD" ] && [ "$REVIEW_CWD_SHA" != "$HEAD_SHA" ]; then
    cleanup_review_cwd
  fi
  if [ -z "$REVIEW_CWD" ]; then
    review_cwd_is_fast >/dev/null 2>&1 || true
  fi
  local review_stdout="$2"
  local -a full_args=()
  mapfile -t full_args < <(review_seat_args)
  full_args+=(--diff-file "$DIFF_FILE" --head-sha "$HEAD_SHA")
  # Gap 4 (the convention): when a pack file is set (round 2), it rides the existing
  # --pack-file channel so the reviewer sees the ladder bound and the delta-only scope.
  [ -n "$REVIEW_PACK_FILE" ] && full_args+=(--pack-file "$REVIEW_PACK_FILE")
  # stdout is the result document; stderr is the log. A stderr line with no newline
  # must not be concatenated onto the verdict JSON. From REVIEW_CWD when the placement
  # helper put one there (an untrusted /run/user cwd would make codex answer no_verdict).
  if [ -n "$REVIEW_CWD" ]; then
    ( cd "$REVIEW_CWD" && timeout "$TIMEOUT_REVIEW" bash "$REVIEW_SCRIPT" "${full_args[@]}" ) >"$review_stdout" 2>>"$REVIEW_LOG"
  else
    timeout "$TIMEOUT_REVIEW" bash "$REVIEW_SCRIPT" "${full_args[@]}" >"$review_stdout" 2>>"$REVIEW_LOG"
  fi
  REVIEW_RC=$?
  REVIEW_ENDED="$(now_iso)"
  REVIEW_JSON="$(node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
    // The object may be pretty-printed over several lines: grow each "{" line until it parses.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim().startsWith("{")) continue;
      for (let k = i; k < lines.length; k++) {
        try { const j = JSON.parse(lines.slice(i, k + 1).join("\n")); if (j && typeof j === "object" && "verdict" in j) { process.stdout.write(JSON.stringify(j)); process.exit(0); } break; } catch {}
      }
    }
    process.exit(1);
  ' "$review_stdout" 2>/dev/null)" || REVIEW_JSON=""
  { printf '\n--- stdout ---\n'; cat "$review_stdout"; } >>"$REVIEW_LOG" 2>/dev/null || true
  VERDICT="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.verdict??""))}catch{process.stdout.write("")}' "$REVIEW_JSON")"
  # status is the rail's own classification (reviewed | no_verdict | precondition_failed);
  # the no_verdict re-send below reads it, never the verdict text.
  REVIEW_STATUS="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.status==="string"?j.status:"")}catch{process.stdout.write("")}' "$REVIEW_JSON")"
  REVIEW_MODEL_ECHO="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.model==="string"?j.model:"")}catch{process.stdout.write("")}' "$REVIEW_JSON")"
  REVIEW_RUNNER_ECHO="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(typeof j.runner==="string"?j.runner:"")}catch{process.stdout.write("")}' "$REVIEW_JSON")"
  # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: the review receipt's head_sha — the tip the
  # SHIP-AS-IS verdict was actually given. The merge block below merges THIS sha (never
  # the mutable branch name) and refuses when the branch tip has moved past it. The echo
  # is case-folded and kept only when it is 40/64 lowercase hex; anything else (absent,
  # blank, uppercase, short) leaves it empty and BOTH merge blocks refuse (fail closed —
  # they never fall back to the branch-name merge).
  REVIEW_HEAD_SHA_ECHO="$(node -e 'try{const j=JSON.parse(process.argv[1]);const s=typeof j.head_sha==="string"?j.head_sha.trim().toLowerCase():"";process.stdout.write(/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s)?s:"")}catch{process.stdout.write("")}' "$REVIEW_JSON")"
  # Copy the review's usage object verbatim into tokens.review (same rule as local:
  # missing or non-object → null).
  if [ -n "$REVIEW_JSON" ]; then
    REVIEW_USAGE="$(node -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.usage===undefined?"null":JSON.stringify(j.usage))}catch{process.stdout.write("null")}' "$REVIEW_JSON")" || REVIEW_USAGE="null"
    set_tokens_field review "$REVIEW_USAGE"
  fi
  return 0
}

review_receipt_path() { # <verdict> — "<receipt 路徑>:<verdict>" for the [intake] line
  printf '%s:%s' "${REVIEW_LOG:--}" "${1:--}"
}

review_passed() {
  [ "$REVIEW_RC" -eq 0 ] && [ "$REVIEW_STATUS" != no_verdict ] && [ "$VERDICT" = SHIP-AS-IS ]
}

# review_step_status — classify the CURRENT attempt's review result. ok only for SHIP-AS-IS;
# rc=0 with any other verdict is needs_fix, never ok.
review_step_status() {
  if review_passed; then
    printf 'ok'
  elif [ "$REVIEW_RC" -ne 0 ]; then
    printf 'rc=%s' "$REVIEW_RC"
  else
    printf 'needs_fix'
  fi
}

REVIEW_RESENT=0
# astra review-resend-history: the re-send overwrites REVIEW_LOG/REVIEW_STARTED/REVIEW_ENDED
# (run_review reassigns them), so the first attempt's record is captured here BEFORE the
# re-send runs, and the re-send's own record separately. Each call site then records the
# first attempt and the re-send as two steps in chronological order, each with its own
# log path and timestamps — never one attempt's numbers copied onto the other, and never
# the re-send recorded before the attempt it re-sends. astra review-first-status: the
# first attempt's STEP STATUS is captured before the re-send too — the re-send's
# REVIEW_STEP_STATUS must never be recorded onto the first attempt's step.
REVIEW_FIRST_LOG=""
REVIEW_FIRST_STARTED=""
REVIEW_FIRST_ENDED=""
REVIEW_FIRST_STATUS=""
REVIEW_RESEND_LOG=""
REVIEW_RESEND_STARTED=""
REVIEW_RESEND_ENDED=""
# Fleet-Task 01M9ZKE4F65CJRJ83ABDV3AXX4: the quota seat-swap records EACH fallback attempt
# the same way — its own log, timestamps and status, in the REVIEW_FALLBACK_* arrays below.
# A failed swap (no next seat, or the table repeats the exhausted seat) leaves the arrays
# empty and the general no_verdict re-send below decides, unchanged.
# review_no_verdict_is_quota — classify a no_verdict failure as a quota/billing error
# (HTTP 402, usage balance exhausted, quota, billing), or not. The evidence is the rail's
# own result JSON: the error string, and the raw_log file it names when present. The
# classification is engine-capability-state.js classify-error's (quota_exhausted or
# rate_limited), the SAME classifier dispatch-review's passive capture and agy retreat
# already use — one source of truth, never a re-listed pattern set here (a bare regex
# on the whole log would misread an ordinary "@@ -402,6" diff header or a stray "quota"
# word as exhaustion; classify-error's own 402 match requires quota/balance context).
# The evidence reaches classify-error via --file, never --string argv: a reviewer raw_log
# can exceed Linux MAX_ARG_STRLEN (128 KiB), and an oversized --string argv fails the
# spawn with E2BIG, silently classifying a real quota failure as "not quota". A rail
# that carries no evidence (no error, no raw_log) is NOT quota: it stays on the general
# same-seat re-send. Prints "1" (quota) or "0" (not); never fails the run.
review_no_verdict_is_quota() {
  # The evidence goes in via env, never argv: REVIEW_JSON can carry quotes/backslashes,
  # and an argv hand-off through the shell mangles them (the parse then fails closed to
  # "not quota" — the silent wrong answer this function must never give).
  REVIEW_NV_JSON="${REVIEW_JSON:-}" REVIEW_NV_CLASSIFIER="$SELF_DIR/engine-capability-state.js" \
  REVIEW_NV_TMPDIR="${TMPDIR:-/tmp}" \
  node -e '
    const fs = require("fs");
    const path = require("path");
    const os = require("os");
    const { spawnSync } = require("child_process");
    let j;
    try { j = JSON.parse(process.env.REVIEW_NV_JSON); } catch { process.stdout.write("0"); process.exit(0); }
    if (!j || typeof j !== "object" || j.status !== "no_verdict") { process.stdout.write("0"); process.exit(0); }
    const parts = [];
    if (typeof j.error === "string" && j.error.trim()) parts.push(j.error);
    const raw = typeof j.raw_log === "string" ? j.raw_log : "";
    if (raw) { try { parts.push(fs.readFileSync(raw).subarray(-65536).toString("utf8")); } catch {} }
    if (!parts.length) { process.stdout.write("0"); process.exit(0); }
    // The evidence goes to the classifier via a temp FILE: an argv hand-off is bounded by
    // MAX_ARG_STRLEN (128 KiB on Linux) and an oversized one fails the spawn with E2BIG —
    // the silent "not quota" answer this function must never give on a large raw_log.
    let evidenceFile = null;
    try {
      // The literal prefix sits next to os.tmpdir() so the tmp-residue gate can see it
      // (the registered ticket-run-nv-quota-* entry); the file is unlinked on every path below.
      evidenceFile = path.join(process.env.REVIEW_NV_TMPDIR || os.tmpdir(), "ticket-run-nv-quota-" + process.pid + "-" + Date.now() + ".log");
      fs.writeFileSync(evidenceFile, parts.join("\n"), "utf8");
    } catch { evidenceFile = null; }
    let args, verdict;
    if (evidenceFile) {
      args = [process.env.REVIEW_NV_CLASSIFIER, "classify-error", "--file", evidenceFile];
      const classify = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
      verdict = classify.status === 0 && /^(quota_exhausted|rate_limited)\s*$/.test(String(classify.stdout)) ? "1" : "0";
    } else {
      // Degraded: the temp file could not be written. Fall back to argv with the tail
      // only (the quota phrases sit at the end of the failure), bounded under MAX_ARG_STRLEN.
      args = [process.env.REVIEW_NV_CLASSIFIER, "classify-error", "--string", parts.join("\n").slice(-65536)];
      const classify = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30000 });
      verdict = classify.status === 0 && /^(quota_exhausted|rate_limited)\s*$/.test(String(classify.stdout)) ? "1" : "0";
    }
    if (evidenceFile) { try { fs.unlinkSync(evidenceFile); } catch {} }
    process.stdout.write(verdict);
  ' 2>/dev/null
}

review_with_retry() {
  REVIEW_FIRST_LOG="$1"
  REVIEW_RESEND_LOG=""
  REVIEW_FIRST_STATUS=""
  # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: the head-sha echo belongs to the attempt that
  # produced the verdict, so clear it before every run_review call inside this function —
  # a no_verdict or fallback attempt with no echo must never inherit the previous
  # attempt's sha.
  REVIEW_HEAD_SHA_ECHO=""
  run_review "$@"
  REVIEW_FIRST_STARTED="$REVIEW_STARTED"
  REVIEW_FIRST_ENDED="$REVIEW_ENDED"
  # astra review-first-status: the FIRST attempt's own classification is captured now, before
  # any re-send. The re-send overwrites REVIEW_RC/REVIEW_STATUS (and the verdict) with the
  # second attempt's, so both rounds must record the first attempt with ITS status — a
  # no_verdict followed by a SHIP-AS-IS re-send records the attempt as rc=1, never as ok.
  # (The no_verdict attempt's own review_passed is false on both legs, so "ok" here can
  # only be a genuine SHIP-AS-IS first attempt.)
  REVIEW_FIRST_STATUS="$(review_step_status)"
  REVIEW_FALLBACK_LOGS=() REVIEW_FALLBACK_STATUSES=() REVIEW_FALLBACK_STARTS=() REVIEW_FALLBACK_ENDS=()
  REVIEW_FALLBACK_COUNT=0
  local quota_seen=0 fb_runner fb_model saved_runner="$REVIEW_RUNNER" saved_model="$REVIEW_MODEL" saved_endpoint="${REVIEW_ENDPOINT:-}"
  if [ "$REVIEW_STATUS" = "no_verdict" ] && [ "$(review_no_verdict_is_quota)" = "1" ]; then
    quota_seen=1
    # The pool is read into an array FIRST: a `while read ... done < <(review_pool)` loop
    # binds fd 0 of run_review and every child reviewer CLI to the pool pipe, so any CLI
    # that reads non-TTY stdin would drain the remaining pool entries and silently skip
    # later fallback seats.
    local -a fb_pool=()
    mapfile -t fb_pool < <(review_pool)
    # Fleet-Task 01MAHNGVRSETV2T6XFKPZ81DCN: a fallback seat must never be the same
    # model or the same KNOWN family as the seat that ACTUALLY delivered the work.
    # IMPL_ACTUAL_MODEL (the rail echo) falls back to the requested IMPL_MODEL; a
    # --from-branch run with no seeded receipt names neither, so there is nothing to
    # compare against — the loop keeps its old behaviour and says so once.
    local fb_impl_model="${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}"
    if [ -z "$fb_impl_model" ]; then
      echo "ticket-run: quota fallback — implementer model unknown (no receipt), not comparing families" >&2
    fi
    for fb_entry in "${fb_pool[@]}"; do
      IFS=$'\t' read -r fb_runner fb_model <<< "$fb_entry"
      [ -n "$fb_runner" ] || continue
      # Skip the exhausted seat by RUNNER identity, not runner/model pair: --review-runner
      # agy (empty REVIEW_MODEL) or --review-model <custom> on the resolved agy runner would
      # otherwise compare unequal to the pool's agy/gemini-4-neon-high and the loop would
      # immediately re-dispatch the seat that just answered 402.
      [ "$fb_runner" != "$saved_runner" ] || continue
      # fb-family-skip-begin (the routing test's negative control deletes this block)
      # Same-model / same-known-family as the actual implementer: skip, never let a
      # quota swap re-introduce the self-review the pinned checks block. An empty
      # fb_model compares by runner name, mirroring pinned_selfreview.
      if [ -n "$fb_impl_model" ] && engine_same_model_or_family "$fb_impl_model" "${fb_model:-$fb_runner}"; then
        echo "ticket-run: quota fallback skipping ${fb_runner}${fb_model:+/${fb_model}} — implementer model $fb_impl_model is $SAME_ENGINE_WHY" >&2
        continue
      fi
      # fb-family-skip-end
      REVIEW_RUNNER="$fb_runner" REVIEW_MODEL="$fb_model" REVIEW_ENDPOINT=""
      REVIEW_STDOUT_NV="$(mktemp -t ticket-run-review-nv-XXXXXX.out)"
      REVIEW_FALLBACK_LOG="$(mktemp -t ticket-run-review-fallback-XXXXXX.log)"
      run_review "$REVIEW_FALLBACK_LOG" "$REVIEW_STDOUT_NV"
      REVIEW_FALLBACK_LOGS+=("$REVIEW_FALLBACK_LOG")
      REVIEW_FALLBACK_COUNT=$((REVIEW_FALLBACK_COUNT + 1))
      REVIEW_FALLBACK_STATUSES+=("$(review_step_status)")
      REVIEW_FALLBACK_STARTS+=("$REVIEW_STARTED")
      REVIEW_FALLBACK_ENDS+=("$REVIEW_ENDED")
      if [ "$REVIEW_STATUS" != "no_verdict" ] || [ "$(review_no_verdict_is_quota)" != "1" ]; then break; fi
    done
    REVIEW_RUNNER="$saved_runner" REVIEW_MODEL="$saved_model" REVIEW_ENDPOINT="$saved_endpoint"
  fi
  # depth0-E (2): status=no_verdict means the review produced NO verdict at all (transport,
  # timeout, unparseable, untrusted workspace) — it is not a judgement about the branch, so
  # the ladder must not read it as findings. Re-send the SAME review once, same seat, same
  # diff, same tip. A second no_verdict stays fail-closed: the run continues down the normal
  # path and ends needs_fix, never SHIP-AS-IS. The main line never interprets the retry.
  # Fleet-Task 01M9ZKE4F65CJRJ83ABDV3AXX4: this branch is for GENERAL no_verdict only. A
  # quota-classified failure that already took the seat swap above never re-sends its
  # exhausted seat (the swap's own failure is recorded as review_fallback and stays
  # fail-closed through this same condition).
  if [ "$REVIEW_STATUS" = "no_verdict" ] && [ "$REVIEW_RESENT" = 0 ]; then
    if [ "$quota_seen" = 1 ]; then
      # The quota swap already ran on this round: its outcome stands as the second attempt.
      # Re-sending the exhausted seat is exactly what the ticket forbids.
      REVIEW_RESENT=1
    else
      REVIEW_RESENT=1
      { printf '\n--- no_verdict: re-sending the same review once ---\n'; } >>"$REVIEW_LOG" 2>/dev/null || true
      REVIEW_STDOUT_NV="$(mktemp -t ticket-run-review-nv-XXXXXX.out)"
      # astra review-resend-log: the re-send gets its OWN log file. run_review reassigns
      # REVIEW_LOG, so passing the original log in would point the re-send record at the same
      # file as the first attempt (both entries referencing one log) and interleave the two
      # attempts' stderr into a single file. A fresh mktemp keeps each attempt's evidence whole.
      REVIEW_RESEND_LOG="$(mktemp -t ticket-run-review-resend-XXXXXX.log)"
      run_review "$REVIEW_RESEND_LOG" "$REVIEW_STDOUT_NV"
      # astra review-resend-history: keep the re-send's own log/timestamps so the resend step
      # records the second attempt, not a copy of the first.
      REVIEW_RESEND_STARTED="$REVIEW_STARTED"
      REVIEW_RESEND_ENDED="$REVIEW_ENDED"
    fi
  fi
  REVIEW_STEP_STATUS="$(review_step_status)"
}

# round-1 review
# The seat must resolve before any review step runs (dispatch-ticket's one-line path carries
# no --review-runner): an empty REVIEW_RUNNER here means the table gave no reviewer seat.
# Stop with an explicit terminal reason — never dispatch review with an empty --runner.
# Same shape as the git failures: review step failed, tests/merge skipped, needs_fix.
if [ -z "$REVIEW_RUNNER" ]; then
  record_step "review" "failed" "" "" "$(now_iso)" "$(now_iso)"
  record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "needs_fix" 1 "$(node -e '
    process.stdout.write(JSON.stringify({detail:{reason:"review seat unresolved: resolve-dispatch gave no reviewer runner/model"}}));
  ')"
fi
# A round-1 timeout/no_op re-dispatch may commit on a suffixed candidate ref while
# $BRANCH still names the attempt's old tip; adopt the re-dispatched commit before
# review/tests/merge read the branch tip.
if [ "$FROM_BRANCH" -ne 1 ] && [ "${IMPL_PROCEEDS:-0}" -eq 1 ]; then
  adopt_round_commit
fi
if ! resolve_tip; then
  REVIEW_LOG="$(mktemp -t ticket-run-review-XXXXXX.log)"
  fail_review_git '{"detail":"branch tip not resolvable at repo-root"}'
fi
HEAD_SHA12="${HEAD_SHA:0:12}"
# The reviewed tip gets its (task, sha) row HERE — before the review intent — not only at
# the impl COMMIT sites: a --from-branch run skips impl entirely, so nothing else ever
# opened a row for the tip it reviews, and every later receipt write died silently on a
# missing row. Enqueue is idempotent on (task, sha), so impl paths (which already opened
# the row at COMMIT, where COMMIT == HEAD_SHA) are a no-op here.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_open_row "$HEAD_SHA"; fi
# Unit 3 (intent-first): the round-1 review intent is journaled BEFORE the review runs —
# a crash between here and the receipt leaves the row carrying an intent with no receipt.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_review_intent "$HEAD_SHA"; fi
REVIEW_LOG="$(mktemp -t ticket-run-review-XXXXXX.log)"
if ! make_diff_file "$REVIEW_LOG"; then
  fail_review_git "$(node -e '
    process.stdout.write(JSON.stringify({detail:{reason:"git diff failed"}}));
  ')"
fi
# An empty diff (0 files) is never sent for review: stop as an escalation before the
# reviewer, tests or merge run.
if [ ! -s "${DIFF_FILE:-}" ]; then
  record_step "review" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  escalate_finish '{"detail":{"reason":"review diff is empty (0 files)"}}'
fi
# 指定審查者時，送審前比對實際交件的引擎 (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01): the seat
# that actually submitted round 1 — a no_op partner handoff included, IMPL_ACTUAL_MODEL —
# must not be the pinned reviewer's own family or model. Escalate instead of spending the
# round on a self-review.
# pinned-selfreview-b-begin (the routing test's negative control deletes this block)
if pinned_selfreview; then
  pinned_selfreview_note "escalating instead of a self-review"
  escalate_finish "$(node -e '
    const [im, rm, why] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{reason:"pinned reviewer " + rm + " would review its own work: implementer model " + im + " is the " + why,implementer_model:im||null,reviewer_model:rm||null}}));
  ' "${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}" "${REVIEW_MODEL:-${REVIEW_RUNNER:-}}" "$PINNED_SELFREVIEW_WHY")"
fi
# pinned-selfreview-b-end
REVIEW_STDOUT="$(mktemp -t ticket-run-review-XXXXXX.out)"
review_with_retry "$REVIEW_LOG" "$REVIEW_STDOUT"
LAST_REVIEW="$(review_receipt_path "$VERDICT")"
# astra review-resend-history: record the FIRST attempt, then the re-send (if any), each
# with its own log path, timestamps AND status — the first attempt carries its OWN
# classification (REVIEW_FIRST_STATUS), never the re-send's.
record_step "review" "$REVIEW_FIRST_STATUS" "$HEAD_SHA" "$REVIEW_FIRST_LOG" "$REVIEW_FIRST_STARTED" "$REVIEW_FIRST_ENDED"
if [ "$REVIEW_FALLBACK_COUNT" -gt 0 ]; then
  for ((i=0; i<$REVIEW_FALLBACK_COUNT; i++)); do
    fallback_step=review_fallback
    [ "$i" -eq 0 ] || fallback_step="review_fallback_$((i + 1))"
    record_step "$fallback_step" "${REVIEW_FALLBACK_STATUSES[$i]}" "$HEAD_SHA" "${REVIEW_FALLBACK_LOGS[$i]}" "${REVIEW_FALLBACK_STARTS[$i]}" "${REVIEW_FALLBACK_ENDS[$i]}"
  done
elif [ -n "$REVIEW_RESEND_LOG" ]; then
  record_step "review_resend" "$REVIEW_STEP_STATUS" "$HEAD_SHA" "$REVIEW_RESEND_LOG" "$REVIEW_RESEND_STARTED" "$REVIEW_RESEND_ENDED"
fi
# Unit 3: the review outcome lands on the durable row — intent first (journaled before the
# review ran, right after resolve_tip), receipt now on pass, the review failure stage +
# evidence on any non-pass.
if review_passed; then
  completion_review_receipt "$HEAD_SHA" "$REVIEW_LOG"
  completion_set_row "$HEAD_SHA" "$(node -e '
    const [sha, verdict, log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ review: { sha, verdict, receipt: log } }));
  ' "$HEAD_SHA" "$VERDICT" "$REVIEW_LOG")"
else
  completion_failure_row "$HEAD_SHA" review "$VERDICT"
fi
# The review comment rides BOTH outcomes: the pass path keeps its bare line, the failure
# path (any rc, e.g. 2 precondition_failed) carries review_rc=<n> — a review that ends
# needs_fix must still leave one line on the ticket, never a silent terminal.
if review_passed; then
  intake_comment "review" "$HEAD_SHA12" "$LAST_REVIEW" "-" "-" "-" "ticket"
else
  intake_comment "review" "$HEAD_SHA12" "$LAST_REVIEW" "-" "-" "-" "ticket" --detail "review_rc=$REVIEW_RC"
fi

if review_passed; then
  : # proceed to the suites gate
else
# ---- second-round ladder (Q2b): findings into the brief, re-dispatch on the next engine ----
# Three-round ladder: round 1 (above) plus AT MOST TWO repair dispatches (rounds 2 and 3).
# MAX_ROUNDS is the only in-invocation bound; the PERSISTENT cap (fixcap) bounds the ticket
# across invocations at FIX_ROUND_CAP=2 repairs. A fresh invocation with an empty budget
# spends its own round 2 (one repair); a restart with a spent budget escalates before
# dispatching. MAX_ROUNDS=3 keeps the ladder open for two repairs in one invocation; the
# fixcap's cap=2 stops the second repair from being re-spent across invocations.
MAX_ROUNDS=3
findings_round=0
# Extract the findings to hand back from the CURRENT REVIEW_JSON: the verdict's findings
# string plus any findings_list, deduplicated, trimmed. Sets FINDINGS_TEXT and FIRST_FINDING.
# Called at the top of every round BEFORE the budget check, and once more at the
# rounds-exhausted stop (there the loop-top extraction holds the PREVIOUS round's review).
extract_review_findings() {
  FINDINGS_TEXT="$(node -e '
    try {
      const j = JSON.parse(process.argv[1]);
      const f = typeof j.findings === "string" ? j.findings.trim() : "";
      const list = Array.isArray(j.findings_list) ? j.findings_list.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [];
      const parts = [];
      if (f) parts.push(f);
      for (const x of list) if (!parts.includes(x)) parts.push(x);
      process.stdout.write(parts.join("\n"));
    } catch { process.stdout.write(""); }
  ' "${REVIEW_JSON:-\{\}}" 2>/dev/null)" || FINDINGS_TEXT=""
  # The first MUST-FIX summary, one line: the writeback comment's reason= names it for a
  # review-driven stop (needs_fix / an escalated whose detail carries review_exhausted —
  # the rounds-spent stop and BOTH budget-exhausted stops); every other terminal names its
  # own detail cause instead (01MAGKNZE7THCFNBPGSJGBTV01).
  FIRST_FINDING="$(printf '%s\n' "$FINDINGS_TEXT" | head -n 1)"
}
while [ "$ROUNDS" -lt "$MAX_ROUNDS" ]; do
  # The findings are extracted BEFORE the budget check: a repair-budget stop IS review-driven
  # (the review just demanded repairs and the budget is what answers there is none left), so
  # its escalation carries review_exhausted and the ticket keeps the review's first finding
  # instead of a bare "repair budget exhausted" (01MAGKNZE7THCFNBPGSJGBTV01).
  extract_review_findings
  # The persistent budget decides whether this repair round may start AT ALL. Checked here,
  # once per round, BEFORE any dispatch: a ticket whose repairs are already spent (by an
  # earlier invocation of the same ticket) escalates instead of spending a third round.
  if fixcap_exhausted; then
    escalate_finish "$(node -e '
      const [cap, rounds, verdict] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{fix_round_cap:Number(cap),fix_rounds_spent:Number(rounds),verdict:verdict||null,review_exhausted:true,reason:"repair budget exhausted across classes (round 3 is never reserved)"}}));
    ' "$FIX_ROUND_CAP" "$FIXCAP_ROUNDS" "$VERDICT")"
  fi
  # Round N's implementer seat: resolve-dispatch's next row, minus every seat this run has
  # ALREADY dispatched on (IMPL_SEATS_RIDDEN accumulates one "runner<TAB>model" row per
  # dispatch) and minus the family of the LAST dispatch. The walk does both jobs in one
  # resolver-answer chain (unridden AND outside the family): a second walk here — what
  # fixcap_next_engine_other_family used to do — would burn a SECOND implementer row per
  # round. With the resolver answering a ladder, round 2's climb consumed rungs 3 and 4 and
  # escalated on the walk bound, so the ticket stopped at ONE repair however much budget it
  # still held.
  #
  # THE FROM-SEAT IS THE LAST RIDDEN ROW, never the rail echo: the fake (and any rail that
  # does not echo its seat) leaves IMPL_ACTUAL_* EMPTY, and the empty values made
  # resolve_next_engine's "not round-1" check vacuous — it answered the resolver's FIRST
  # rung again, the walk refused it as ridden, and round 2 landed on whatever rung came
  # next instead of the first qualified seat. IMPL_SEATS_RIDDEN holds exactly what was
  # dispatched (rail echo when present, CLI seat otherwise — the same rule every row here
  # follows), so its LAST row is the authoritative from-seat.
  FIXCAP_FROM_IMPL_FAMILY="$(fixcap_impl_family)"
  FIXCAP_FROM_REVIEW_FAMILY="$(fixcap_review_family)"
  # 第 2 輪起審查者要換成不同家族: the reviewer walk skips EVERY family the run has already
  # reviewed on (REVIEW_SEATS_RIDDEN, recorded by fixcap_mark_review_seat at every review
  # call) AND the family the current review rides (the walk's "$2" leave-family). Round 2
  # leaves agy (google) for codex; round 3 differs from BOTH agy and codex — it can never
  # cycle back onto agy, the seat round 1 rode, because agy's family is in the ridden list.
  FIXCAP_REVIEWER_SEAT="$(fixcap_next_reviewer "$(review_pool 2>/dev/null)" "$FIXCAP_FROM_REVIEW_FAMILY")"
  FIXCAP_WALK_FROM_RUNNER="${IMPL_ACTUAL_RUNNER:-${IMPL_RUNNER:-}}"
  FIXCAP_WALK_FROM_MODEL="${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}"
  FIXCAP_WALK_FROM_ENDPOINT="${IMPL_ACTUAL_ENDPOINT:-}"
  if [ -n "$IMPL_SEATS_RIDDEN" ]; then
    FIXCAP_LAST_RIDDEN="$(printf '%s\n' "$IMPL_SEATS_RIDDEN" | tail -n 1)"
    if [ -n "$FIXCAP_LAST_RIDDEN" ]; then
      FIXCAP_WALK_FROM_RUNNER="$(printf '%s' "$FIXCAP_LAST_RIDDEN" | cut -f1)"
      FIXCAP_WALK_FROM_MODEL="$(printf '%s' "$FIXCAP_LAST_RIDDEN" | cut -f2)"
    fi
  fi
  NEXT_ENGINE="$(fixcap_next_engine_walk \
    "$FIXCAP_WALK_FROM_RUNNER" "$FIXCAP_WALK_FROM_MODEL" \
    "$FIXCAP_WALK_FROM_ENDPOINT" "$IMPL_SEATS_RIDDEN" "$FIXCAP_FROM_IMPL_FAMILY")" || NEXT_ENGINE=""
  # The walk already refused every same-family seat; this is the fail-closed backstop for the
  # case where the resolver had nothing to offer (empty answer above escalates below).
  FIXCAP_ENGINE_SEAT="$NEXT_ENGINE"
  if [ "$REVIEW_STATUS" = no_verdict ] || [ -z "$FINDINGS_TEXT" ]; then
    # Without findings there is nothing to hand back to an implementer.
    record_step "tests" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    HANDIN_REWRITE=1
    finish "needs_fix" 1 "$(node -e '
      const [rc,verdict,log,reason] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{review_rc:Number(rc),verdict:verdict||null,review_log:log,reason}}));
    ' "$REVIEW_RC" "$VERDICT" "$REVIEW_LOG" 'no findings to hand back')"
  fi
  if [ -z "$NEXT_ENGINE" ]; then
    escalate_finish "$(node -e '
      const [rc,verdict,log] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{review_rc:Number(rc),verdict:verdict||null,review_log:log,reason:"no next implementer engine from resolve-dispatch"}}));
    ' "$REVIEW_RC" "$VERDICT" "$REVIEW_LOG")"
  fi
  # 指定審查者時，第 2 輪的實作者不得與審查者同家族 (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01).
  # A caller-pinned reviewer seat (--review-runner) rides EVERY round by design, so the only
  # thing standing between the ticket and "the implementer reviews its own work" is the
  # implementer half: when the walk's answer is a KNOWN family equal to the PINNED reviewer's
  # family, that seat would self-review and merge — discard it here (FIXCAP_ENGINE_SEAT="")
  # and let the existing escalation below fire. The walk's own leave-family filter cannot do
  # this job: it leaves the IMPLEMENTER's family, never the reviewer's. Family comes from
  # fixcap_family (lib/stage-write.js familyOfEngine — the one map this script already uses),
  # never a local table. Without a pinned reviewer the ladder switches the reviewer itself,
  # so REVIEW_RUNNER_EXPLICIT=0 skips the guard and nothing changes.
  # selfreview-guard-begin (the routing test's negative control deletes this block)
  if [ "$REVIEW_RUNNER_EXPLICIT" -eq 1 ] && [ -n "$FIXCAP_ENGINE_SEAT" ]; then
    FIXCAP_SELFREVIEW_IMPL_FAMILY="$(fixcap_family "$(printf '%s' "$FIXCAP_ENGINE_SEAT" | cut -f2)")"
    FIXCAP_SELFREVIEW_REVIEW_FAMILY="$(fixcap_review_family)"
    if [ -n "$FIXCAP_SELFREVIEW_IMPL_FAMILY" ] && [ "$FIXCAP_SELFREVIEW_IMPL_FAMILY" != unknown ] \
       && [ "$FIXCAP_SELFREVIEW_IMPL_FAMILY" = "$FIXCAP_SELFREVIEW_REVIEW_FAMILY" ]; then
      IFS=$'\t' read -r FIXCAP_SELFREVIEW_R FIXCAP_SELFREVIEW_M _ <<< "$FIXCAP_ENGINE_SEAT"
      printf '%s\n' "ticket-run: round-2 implementer ${FIXCAP_SELFREVIEW_R}/${FIXCAP_SELFREVIEW_M} is the SAME family (${FIXCAP_SELFREVIEW_IMPL_FAMILY}) as the pinned reviewer ${REVIEW_RUNNER:-}/${REVIEW_MODEL:-} — escalating instead of a self-review" >&2
      FIXCAP_ENGINE_SEAT=""
    fi
  fi
  # selfreview-guard-end
  # 第 2 輪必須同時換審查者家族與 implementer 引擎. Either side unresolved is the escalation
  # case the plan names (無合格異家族 reviewer／implementer): write the typed wait and stop,
  # never spend a round re-judging the same family. An EXPLICITLY pinned reviewer seat
  # (--review-runner) is the one exception to the reviewer half: the caller named the
  # reviewer, so no different-family seat needs to resolve and the seat check is void.
  if { [ -z "$FIXCAP_REVIEWER_SEAT" ] && [ "$REVIEW_RUNNER_EXPLICIT" -eq 0 ]; } || [ -z "$FIXCAP_ENGINE_SEAT" ]; then
    escalate_finish "$(node -e '
      const [rv, en, rf, ef] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{
        reason:"round 2 must switch BOTH families; no qualified different-family seat",
        reviewer_family:rf||null, implementer_family:ef||null,
        reviewer_seat_resolved:rv!=="" , implementer_seat_resolved:en!=="" }}));
    ' "$FIXCAP_REVIEWER_SEAT" "$FIXCAP_ENGINE_SEAT" "$FIXCAP_FROM_REVIEW_FAMILY" "$FIXCAP_FROM_IMPL_FAMILY")"
  fi
  # The reviewer seat rides the round-2 review; the implementer engine rides the dispatch.
  # An explicitly pinned seat (--review-runner) is the one exception to the switch: the
  # same seat — runner, model AND endpoint — rides every round, so the ladder's resolved
  # seat is only applied when the caller did not name one.
  if [ "$REVIEW_RUNNER_EXPLICIT" -eq 0 ]; then
    IFS=$'\t' read -r FIXCAP_R2_RUNNER FIXCAP_R2_MODEL FIXCAP_R2_ENDPOINT <<< "$FIXCAP_REVIEWER_SEAT"
    REVIEW_RUNNER="$FIXCAP_R2_RUNNER" ; REVIEW_MODEL="$FIXCAP_R2_MODEL" ; REVIEW_ENDPOINT="$FIXCAP_R2_ENDPOINT"
  fi
  IFS=$'\t' read -r NEXT_RUNNER NEXT_MODEL NEXT_ENDPOINT <<< "$FIXCAP_ENGINE_SEAT"
  BRIEF2="$(mktemp -t ticket-run-brief-r2-XXXXXX.txt)"
  {
    cat "$BRIEF"
    # The findings being handed back are the ones review just produced (round $ROUNDS).
    printf '\n\n## findings (round %d) — fix these\n\n' "$ROUNDS"
    printf '%s\n' "$FINDINGS_TEXT"
  } > "$BRIEF2"
  # Round 2 goes to the SAME branch, which round 1 already created: the rail's
  # already-exists precondition is lifted via AUTOPILOT_HETERO_REUSE_BRANCH=1.
  IMPL_RUNNER_KEEP="$IMPL_RUNNER" ; IMPL_MODEL_KEEP="$IMPL_MODEL" ; IMPL_ENDPOINT_KEEP="$IMPL_ENDPOINT"
  IMPL_RUNNER="$NEXT_RUNNER" ; IMPL_MODEL="$NEXT_MODEL" ; IMPL_ENDPOINT="$NEXT_ENDPOINT"
  # The rail's own pre-probe/retreat machinery may re-exec onto another rung; carry the
  # round-1 seat so the record says where the second round actually started from.
  ROUNDS="$((ROUNDS + 1))"
  findings_round="$ROUNDS"
  TIMEOUT_RETRIED=0
  # Per-attempt, never sticky (grok g1 FIX-THEN-SHIP, 01M9YNFBPRSPXK223V0R138HF2): this
  # round's impl_failed/escalated guard reads the flag below, and a round-1 fall-through
  # flag must not carry into it — only THIS round's own final attempt decides.
  IMPL_NOOP_EQUIVALENT=0
  # THE CAP CHECK runs BEFORE the spend and the dispatch: a spent budget must stop the climb
  # at the round that WOULD spend it, never one round later (with MAX_ROUNDS=3 this
  # invocation may climb to round 3). The loop top guards the first climb of each invocation;
  # this guards every climb after it (round 2's climb here, round 3's on the next pass).
  # The spend happens HERE — at the dispatch that starts the round — not at its end: a crash
  # between the check and the dispatch must not hand the ticket its budget back.
  # review_exhausted rides the detail too: the extraction at the loop top already holds the
  # latest review's findings, so the writeback's reason= keeps the review's first finding.
  if fixcap_exhausted; then
    escalate_finish "$(node -e '
      const [cap, rounds, verdict] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{fix_round_cap:Number(cap),fix_rounds_spent:Number(rounds),verdict:verdict||null,review_exhausted:true,reason:"repair budget exhausted across classes (round 3 is never reserved)"}}));
    ' "$FIX_ROUND_CAP" "$FIXCAP_ROUNDS" "$VERDICT")"
  fi
  # SPEND THE ROUND from the persistent budget (persisted, cross-class, restart-proof). The
  # sha the round works on rides the record so the row history stays readable; the supersede
  # chain is the previous round's sha (fixcap_spend reads FIXCAP_LAST_SHA back from the store
  # on load).
  FIXCAP_SPENT_ROUND=""
  fixcap_spend review "${HEAD_SHA:-}"
  IMPL_FIX_ROUND=1
  AUTOPILOT_HETERO_REUSE_BRANCH=1 run_impl "$BRIEF2"
  record_step "impl_r$ROUNDS" "$IMPL_STEP_STATUS" "$COMMIT" "$IMPL_LOG" "$IMPL_STARTED" "$IMPL_ENDED"
  # This repair round's seat is now ridden too (same reasoning as the round-1 row above).
  # Captured BEFORE the seat bindings are restored to round 1's below, so the row names the
  # seat THIS round actually dispatched on.
  IMPL_SEATS_RIDDEN="${IMPL_SEATS_RIDDEN:+$IMPL_SEATS_RIDDEN$'\n'}$(printf '%s\t%s' "${IMPL_ACTUAL_RUNNER:-$IMPL_RUNNER}" "${IMPL_ACTUAL_MODEL:-$IMPL_MODEL}")"
  if [ -n "$COMMIT" ]; then completion_open_row "$COMMIT"; fi
  # Unit 3: the round-2 review intent is journaled once the new tip resolves, BEFORE
  # the review runs; the receipt/failure lands after it (below, next to round 1's).
  ROUND2_INTENT_SHA=""
  # Round 2 is an eligible dispatch of its own: a timeout-killed round 2 gets its timeout
  # retry here, before the run reads the failure (timeout-retry-coverage). A timed-out no_op
  # partner dispatch is retried INSIDE retry_noop while the partner seat bindings are in
  # scope — an outer retry would land on the wrong seat (timeout-partner-seat).
  retry_timeout "$BRIEF2"
  retry_noop "$BRIEF2"
  IMPL_RUNNER="$IMPL_RUNNER_KEEP" ; IMPL_MODEL="$IMPL_MODEL_KEEP" ; IMPL_ENDPOINT="$IMPL_ENDPOINT_KEEP"
  if [ "$IMPL_PROCEEDS" -ne 1 ] && [ "${IMPL_NOOP_EQUIVALENT:-0}" -ne 1 ]; then
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    escalate_finish "$(node -e '
      const [rc,status,tipVerify,commit,log,reason,ec] = process.argv.slice(1);
      const d={impl_rc:Number(rc),impl_status:status||null,tip_verify:tipVerify||null,commit:commit||null,impl_log:log,impl_reason:reason||null,reason:"round-2 implementer failed"};
      if(ec)d.error_category=ec;
      process.stdout.write(JSON.stringify({detail:d}));
    ' "$IMPL_RC" "$IMPL_STATUS" "$TIP_VERIFY" "$COMMIT" "$IMPL_LOG" "$IMPL_REASON" "$IMPL_ERROR_CATEGORY")"
  fi
  # HEAD_SHA is still the previous round's reviewed head (resolve_tip has not run).
  # A successful implementer commit may sit on a suffixed candidate ref; adopt it onto
  # $BRANCH before review, tests and merge read the tip. Includes the commit a
  # retry_timeout / retry_noop dispatch just reported.
  if [ "$IMPL_PROCEEDS" -eq 1 ]; then
    adopt_round_commit
  fi
  # Review the new tip.
  if ! resolve_tip; then
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    escalate_finish '{"detail":{"reason":"round-2 branch tip not resolvable at repo-root"}}'
  fi
  HEAD_SHA12="${HEAD_SHA:0:12}"
  ROUND2_INTENT_SHA="$HEAD_SHA"
  # Round-2 tip gets its row the same way round 1 does: a --from-branch round-2 review
  # re-resolves a tip impl never committed, so no row exists for it until now (idempotent
  # on (task, sha) — an impl-produced tip already carries one).
  if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_open_row "$HEAD_SHA"; fi
  if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_review_intent "$HEAD_SHA"; fi
  REVIEW_LOG_R2="$(mktemp -t ticket-run-review-r2-XXXXXX.log)"
  # Gap 4: this round reviews only the delta since the PREVIOUS round's reviewed head,
  # not base...tip and not always round 1. That head is the sha on the latest review
  # step (step "review", or "review_rN" for a later repair — read from the in-memory
  # step log, the same records record_step flushes into --out); resolve it back to a
  # commit so the diff is a real object range. No previous head (a --from-branch run
  # with no recorded review) => fall back to base...tip, the pre-Gap-4 behaviour,
  # honest but broader. An empty delta is NOT sent for review (see below).
  ROUND1_HEAD=""
  ROUND1_HEAD_SHA=""
  if [ "$ROUNDS" -gt 1 ]; then
    ROUND1_HEAD="$(node -e '
      try {
        const steps = JSON.parse(process.argv[1]);
        let sha = "";
        for (const s of steps) {
          if (!s || typeof s.step !== "string" || typeof s.sha !== "string" || !s.sha) continue;
          if (s.step === "review" || /^review_r\d+$/.test(s.step)) sha = s.sha;
        }
        process.stdout.write(sha);
      } catch { process.stdout.write(""); }
    ' "$STEPS_JSON" 2>/dev/null)" || ROUND1_HEAD=""
    if [ -n "$ROUND1_HEAD" ]; then
      ROUND1_HEAD_SHA="$(git_t rev-parse --verify --quiet "${ROUND1_HEAD}^{commit}" 2>/dev/null)" || ROUND1_HEAD_SHA=""
    fi
  fi
  # Gap 4 (the convention): the round-2 review carries the ladder bound and the delta-only
  # scope via --pack-file. Written once per round-2 review, so a no_verdict re-send reuses
  # the same pack (the re-send is the SAME round, same scope).
  review_pack_write "$MAX_ROUNDS" "$ROUNDS"
  if [ -n "$ROUND1_HEAD_SHA" ]; then
    # Delta since the previous round's reviewed head. A REAL git failure (unresolvable
    # sha, broken range) escalates — never a silent full re-review.
    if ! make_diff_file_delta "$ROUND1_HEAD_SHA" "$REVIEW_LOG_R2"; then
      LAST_REVIEW="$(review_receipt_path "$VERDICT")"
      escalate_finish '{"detail":{"reason":"round-2 git diff failed"}}'
    fi
  elif ! make_diff_file "$REVIEW_LOG_R2"; then
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    escalate_finish '{"detail":{"reason":"round-2 git diff failed"}}'
  fi
  # Empty delta after FIX-THEN-SHIP (or a round that stood as IMPL_NOOP_EQUIVALENT):
  # nothing changed over the reviewed head, so do not send it for review and do not merge.
  # Any other empty diff stops the same way before review.
  if [ ! -s "${DIFF_FILE:-}" ]; then
    record_step "review_r$ROUNDS" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    LAST_REVIEW="$(review_receipt_path "$VERDICT")"
    if { [ "$VERDICT" = "FIX-THEN-SHIP" ] || [ "${IMPL_NOOP_EQUIVALENT:-0}" -eq 1 ]; }; then
      escalate_finish '{"detail":{"reason":"round delivered no change over the reviewed head"}}'
    fi
    escalate_finish '{"detail":{"reason":"review diff is empty (0 files)"}}'
  fi
  REVIEW_STDOUT_R2="$(mktemp -t ticket-run-review-r2-XXXXXX.out)"
  # 指定審查者時，送審前比對實際交件的引擎 (Fleet-Task 01MAGKNZE7THCFNBPGSJGBTV01): the
  # round-2 seat guard above only judges the seat the WALK picked — the no_op partner
  # handoff (retry_noop) can still land the round on a seat the pinned reviewer would
  # judge as its own. Check the seat that ACTUALLY submitted (IMPL_ACTUAL_MODEL) too.
  # pinned-selfreview-c-begin (the routing test's negative control deletes this block)
  if pinned_selfreview; then
    pinned_selfreview_note "escalating instead of a self-review"
    escalate_finish "$(node -e '
      const [im, rm, why] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{reason:"pinned reviewer " + rm + " would review its own work: implementer model " + im + " is the " + why,implementer_model:im||null,reviewer_model:rm||null}}));
    ' "${IMPL_ACTUAL_MODEL:-${IMPL_MODEL:-}}" "${REVIEW_MODEL:-${REVIEW_RUNNER:-}}" "$PINNED_SELFREVIEW_WHY")"
  fi
  # pinned-selfreview-c-end
  review_with_retry "$REVIEW_LOG_R2" "$REVIEW_STDOUT_R2"
  if review_passed; then
    REVIEW_STEP_STATUS="ok_r2"
  elif [ "$REVIEW_RC" -ne 0 ]; then
    REVIEW_STEP_STATUS="rc=$REVIEW_RC"
  else
    REVIEW_STEP_STATUS="needs_fix_r2"
  fi
  LAST_REVIEW="$(review_receipt_path "$VERDICT")"
  # astra review-resend-history: round 2 keeps its own history too — the first attempt of
  # the round, then the resend (if any), each with its own log, timestamps AND status.
  # astra review-first-status: the first attempt carries its OWN classification with the
  # round-2 suffix, never the re-send's (a no_verdict followed by a SHIP-AS-IS re-send
  # records the first attempt as rc=1, not as ok_r2).
  FIRST_R2_STATUS="$REVIEW_FIRST_STATUS"
  [ "$FIRST_R2_STATUS" = ok ] && FIRST_R2_STATUS=ok_r2
  [ "$FIRST_R2_STATUS" = needs_fix ] && FIRST_R2_STATUS=needs_fix_r2
  record_step "review_r$ROUNDS" "$FIRST_R2_STATUS" "$HEAD_SHA" "$REVIEW_FIRST_LOG" "$REVIEW_FIRST_STARTED" "$REVIEW_FIRST_ENDED"
  if [ "$REVIEW_FALLBACK_COUNT" -gt 0 ]; then
    for ((i=0; i<$REVIEW_FALLBACK_COUNT; i++)); do
      fallback_step="review_r${ROUNDS}_fallback"
      [ "$i" -eq 0 ] || fallback_step="${fallback_step}_$((i + 1))"
      record_step "$fallback_step" "${REVIEW_FALLBACK_STATUSES[$i]}" "$HEAD_SHA" "${REVIEW_FALLBACK_LOGS[$i]}" "${REVIEW_FALLBACK_STARTS[$i]}" "${REVIEW_FALLBACK_ENDS[$i]}"
    done
  elif [ -n "$REVIEW_RESEND_LOG" ]; then
    record_step "review_r${ROUNDS}_resend" "$REVIEW_STEP_STATUS" "$HEAD_SHA" "$REVIEW_RESEND_LOG" "$REVIEW_RESEND_STARTED" "$REVIEW_RESEND_ENDED"
  fi
  # Unit 3: the round-2 review outcome lands on the durable row — receipt on pass,
  # the review failure stage + evidence on any non-pass (same rule as round 1).
  if review_passed; then
    completion_review_receipt "$HEAD_SHA" "$REVIEW_LOG_R2"
    completion_set_row "$HEAD_SHA" "$(node -e '
      const [sha, verdict, log] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({ review: { sha, verdict, receipt: log } }));
    ' "$HEAD_SHA" "$VERDICT" "$REVIEW_LOG_R2")"
  else
    completion_failure_row "$HEAD_SHA" review "$VERDICT"
  fi
  # The review comment rides BOTH outcomes, same rule as round 1: pass keeps the bare
  # line, failure carries review_rc=<n> (a round-2 review that ends the run must still
  # leave one line on the ticket).
  if review_passed; then
    intake_comment "review" "$HEAD_SHA12" "$LAST_REVIEW" "-" "-" "-" "ticket"
  else
    intake_comment "review" "$HEAD_SHA12" "$LAST_REVIEW" "-" "-" "-" "ticket" --detail "review_rc=$REVIEW_RC"
  fi
  if review_passed; then
    break # shipped: fall through to the suites gate
  fi
  # Still short after the re-dispatch.
  if [ "$ROUNDS" -ge "$MAX_ROUNDS" ]; then
    # The MAX_ROUNDS-bound round the loop just dispatched was itself a repair of the same
    # candidate — it rides the SAME cross-class budget as every other round (第 3 輪禁止預留:
    # the budget bounds EVERY repair class, and a round the in-invocation bound allows must
    # spend from it, never run free). With the default cap=2 the budget is exhausted here and
    # the spend is refused (fixcap_exhausted), so nothing is recorded — the ticket parks on
    # the escalation wait exactly as before. With a lifted cap (the negative control) this is
    # the round-3 spend the run records before escalating.
    if ! fixcap_exhausted; then
      FIXCAP_SPENT_ROUND=""
      fixcap_spend review "${HEAD_SHA:-}"
    fi
    # Repair rounds spent, still short: terminal escalated. One line on the task, no more
    # automatic dispatch — the brief rewrite or the engine choice is a human call now.
    # review_exhausted marks THIS escalation as review-driven for the writeback's reason=
    # (firstFinding is honest here; every other escalated shape must not use it). The
    # findings are re-extracted from the LAST round's REVIEW_JSON: the loop-top extraction
    # holds the PREVIOUS round's review, and the reason= must name what the final review
    # said (01MAGKNZE7THCFNBPGSJGBTV01).
    extract_review_findings
    escalate_finish "$(node -e '
      const [rc,verdict,log,rounds,cap] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{review_rc:Number(rc),verdict:verdict||null,review_log:log,review_exhausted:true,reason:"repair rounds spent (rounds=" + rounds + "/" + cap + "), still short of SHIP-AS-IS"}}));
    ' "$REVIEW_RC" "$VERDICT" "$REVIEW_LOG_R2" "$ROUNDS" "$FIX_ROUND_CAP")"
  fi
  # (Unreachable with the default MAX_ROUNDS=3; kept only so a lifted cap loops instead of falling
  # through to the merge gate without a SHIP-AS-IS verdict.)
done
fi
HEAD_SHA="$(git_t rev-parse "$BRANCH" 2>/dev/null)" || \
  fail_review_git '{"detail":"branch tip not resolvable at repo-root"}'
HEAD_SHA12="${HEAD_SHA:0:12}"

# ---- step 3: affected suites ----
# Custom test gate (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2): a fleet or hangar target
# repo carries its own gate instead of the autopilot affected-suites selection. When
# TICKET_RUN_TEST_GATE_CMD is set, the tests step runs that trusted
# space-split template (like REGATE_CMD) inside the run worktree — GATE_WORKTREE /
# GATE_BASE in env, nothing appended to the command — and its rc is authoritative: the
# --known-red deduction (which parses the affected-suites rc=<n> <path> contract)
# never applies to its output. Preflight runs AFTER the run worktree exists:
# a relative first word (e.g. ./deploy/gate-select.sh) resolves against the
# run worktree, an absolute one against the filesystem, a bare one via
# command -v; unresolved or empty finishes the run red before anything runs.
# Set-but-empty is a configured gate that runs nothing (red), not an unconfigured one.
if [ -n "${TICKET_RUN_TEST_GATE_CMD+set}" ]; then
  TEST_GATE_ACTIVE=1
fi
# Unit 3 (intent-first): the gate intent is journaled before the suites run, so a kill
# mid-gate leaves the row carrying a gate intent with no receipt.
if [ "$COMPLETION_ENABLED" -eq 1 ] && [ -n "${HEAD_SHA:-}" ]; then completion_gate_intent "$HEAD_SHA"; fi
TESTS_LOG="$(mktemp -t ticket-run-tests-XXXXXX.log)"
TESTS_STARTED="$(now_iso)"
# lev-trgap2 gap 3 (01M9YRR4CV): suites and the merge never check a branch out at
# repo-root. An untracked file sitting there that the branch also carries makes
# `git checkout <branch>` fail (checkout_rc=1) and used to end the run terminal red
# before the suites even ran. Instead a detached worktree is added at $HEAD_SHA under
# the fast root (TMPDIR when no fast root is reachable): the repo-root checkout is
# never touched, so whatever the operator left there stays put.
# (RUN_WT and cleanup_run_wt are defined once, next to the EXIT trap setup; this step
# only uses them.)
run_wt_root() { # -> a writable directory for the run worktree
  # The fast data disk when it is reachable (the review placement root's parent), else
  # TMPDIR (which itself falls back to /tmp). Never an empty or non-writable choice:
  # the $r/tmp subdir the fast-root branch returns is created and re-checked first, so
  # a parent that exists but has no tmp/ under it yet (or a tmp/ that is not a
  # writable directory) never yields a worktree path that mktemp/ENOENT will reject.
  local r cfg
  r="${AUTOPILOT_FAST_ROOT:-}"
  cfg="${HOME:-}/.config/autopilot/fast-root"
  if [ -z "$r" ] && [ -r "$cfg" ]; then IFS= read -r r <"$cfg" || true; fi
  if [ "$r" != off ] && [ -n "$r" ] && [ -d "$r" ] && [ -w "$r" ]; then
    mkdir -p "$r/tmp" 2>/dev/null || true
    if [ -d "$r/tmp" ] && [ -w "$r/tmp" ]; then
      echo "$r/tmp"; return 0
    fi
  fi
  echo "${TMPDIR:-/tmp}"
}
RUN_WT_PARENT="$(run_wt_root)"
RUN_WT="$(mktemp -u -d "$RUN_WT_PARENT/ticket-run-wt-XXXXXX" 2>/dev/null)" || RUN_WT=""
if [ -n "$RUN_WT" ] && ! git_t worktree add --quiet --detach "$RUN_WT" "$HEAD_SHA" >>"$TESTS_LOG" 2>&1; then
  RUN_WT=""
fi
if [ -z "$RUN_WT" ]; then
  TESTS_ENDED="$(now_iso)"
  record_step "tests" "failed" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$TESTS_ENDED"
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  finish "red" 1 "$(node -e '
    process.stdout.write(JSON.stringify({detail:{tests_log:process.argv[1],reason:"run worktree unavailable"}}));
  ' "$TESTS_LOG")"
fi
if [ "${TEST_GATE_ACTIVE:-0}" = 1 ]; then
  # Expand the template only now: it may name $GATE_WORKTREE / $GATE_BASE. nounset is
  # lifted so an unset name expands empty, and a broken template leaves GATE_ARGS empty —
  # both end in test_gate_cmd_not_found below, never in the default suites.
  GATE_WORKTREE="$RUN_WT"
  GATE_BASE="$BASE"
  GATE_ARGS=()
  _gate_opts="$-"
  set +u
  eval "GATE_ARGS=(${TICKET_RUN_TEST_GATE_CMD})" 2>>"$TESTS_LOG" || GATE_ARGS=()
  case "$_gate_opts" in *u*) set -u ;; esac
  # Preflight, now that the run worktree exists: a relative first word must
  # resolve inside it (the candidate's own tree, not the caller's checkout —
  # the gate runs with cwd=RUN_WT, so a caller-only relative path would only
  # fail later as rc 127; fail fast here instead).
  _gate_first="${GATE_ARGS[0]:-}"
  # Path-bearing first words resolve ONLY against RUN_WT (relative) or the
  # filesystem (absolute) — never command -v, which would check the caller's
  # cwd and pass a gate the run worktree does not have. Bare names use PATH.
  if [ -z "$_gate_first" ] \
     || ! { [[ $_gate_first != */* ]] && command -v -- "$_gate_first" >/dev/null 2>&1 \
         || { [[ $_gate_first == */* && $_gate_first != /* ]] && [[ -f $RUN_WT/$_gate_first && -x $RUN_WT/$_gate_first ]]; } \
         || { [[ $_gate_first == /* && -f $_gate_first && -x $_gate_first ]]; }; }; then
    TESTS_ENDED="$(now_iso)"
    record_step "tests" "failed" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$TESTS_ENDED"
    record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
    finish "red" 1 "$(node -e '
      process.stdout.write(JSON.stringify({detail:{reason:"test_gate_cmd_not_found",gate_cmd:process.argv[1]}}));
    ' "$TICKET_RUN_TEST_GATE_CMD")"
  fi
fi
# AUTOPILOT_MODS_REAL_CLAUDE (mods/lib/real-claude-env.sh) is passed through unchanged to the suites;
# unset or empty keeps the sentinel claude (rc 97) behaviour.
mods_real_claude="${AUTOPILOT_MODS_REAL_CLAUDE:-}"
if [ -n "$mods_real_claude" ]; then
  export AUTOPILOT_MODS_REAL_CLAUDE="$mods_real_claude"
fi
if [ "${TEST_GATE_ACTIVE:-0}" = 1 ]; then
  # Custom gate (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2): trusted template from
  # TICKET_RUN_TEST_GATE_CMD, run inside the run worktree with GATE_WORKTREE /
  # GATE_BASE in env. The default suites gate never runs.
  ( cd "$RUN_WT" && GATE_WORKTREE="$RUN_WT" GATE_BASE="$BASE" \
      timeout "$TIMEOUT_TEST_GATE" "${GATE_ARGS[@]}" ) >>"$TESTS_LOG" 2>&1
else
  ( cd "$RUN_WT" && timeout "$TIMEOUT_TESTS" node "$SUITES_SCRIPT" --root "$RUN_WT" --base "$BASE" --fast --run ) >>"$TESTS_LOG" 2>&1
fi
TESTS_RC=$?
# --known-red: baseline reds never stall the ticket. The red set is the log's rc!=0
# paths (the affected-suites contract line `rc=<n> <path>`); a path listed in the
# --known-red file (one path per line, blank/# lines ignored) is deducted and the run
# continues — only a red OUTSIDE the list is terminal red. The absorbed paths ride
# the --out JSON as "known_red"; a suites exit that no rc line explains (timeout,
# budget, whole-run skip) is NOT absorbed by any list and stays red.
TESTS_STEP_STATUS="$([ "$TESTS_RC" -eq 0 ] && echo ok || echo "rc=$TESTS_RC")"
# Under a custom gate the rc is authoritative (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2):
# the deduction parses the affected-suites contract, which the gate's output is not.
if [ "$TESTS_RC" -ne 0 ] && [ -n "$KNOWN_RED" ] && [ "${TEST_GATE_ACTIVE:-0}" != 1 ]; then
  HAS_KNOWN_RED_FLAG="1"
  KNOWN_RED_JSON="$(node -e '
    const fs = require("fs");
    const [logFile, knownFile, rawRc, repo, base, parent, timeoutSeconds] = process.argv.slice(1);
    const { spawnSync } = require("child_process");
    const path = require("path");
    const log = fs.readFileSync(logFile, "utf8").split(/\r?\n/);
    const red = [];
    for (const line of log) {
      const m = /^rc=(\d+)\s+(\S+)\s*$/.exec(line);
      if (m && m[1] !== "0" && !red.includes(m[2])) red.push(m[2]);
    }
    const known = new Set();
    for (const line of fs.readFileSync(knownFile, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (t && !t.startsWith("#")) known.add(t);
    }
    const absorbed = [];
    const fresh = red.filter((p) => !known.has(p));
    const candidates = red.filter((p) => known.has(p));
    const rc = Number(rawRc);
    const summary = log.find((line) => /^summary: \d+ run, \d+ failed\b/.test(line));
    const m = summary && /^summary: \d+ run, (\d+) failed\b/.exec(summary);
    const incomplete = (Number.isFinite(rc) && rc >= 124) || !m || Number(m[1]) !== red.length;
    if (incomplete) fresh.push(...candidates);
    else if (candidates.length) {
      let baseDir;
      try {
        baseDir = fs.mkdtempSync(path.join(parent, "ticket-run-wt-"));
        fs.rmdirSync(baseDir);
        const added = spawnSync("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", baseDir, base], {encoding:"utf8"});
        if (added.status !== 0) throw new Error("base worktree unavailable");
        const normalize = (line) => line.replace(/\x1b\[[0-9;]*m/g, "")
          .replace(/:\d+(?::\d+)?\b/g, ":#")
          .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec(?:onds?)?|s)\b/gi, "<time>")
          .replace(/\b\d{4}-\d\d-\d\d[T ][0-9:.]+Z?\b/g, "<time>")
          .replace(/\s+/g, " ").trim();
        // A FAIL match is not only the word FAIL: node --test reports failures as
        // "✖ <test>" (spec reporter) or "not ok <n> - <test>" (TAP), and its summary
        // lines ("ℹ fail 1" / "# fail 1") match the FAIL word alone. Without the
        // reporter lines, fixing one baseline failure while breaking a DIFFERENT test
        // in the same .test.js leaves an identical "fail 1" summary and the swap is
        // falsely absorbed as known_red.
        const failures = (text) => text.split(/\r?\n/).filter((line) => /\bFAIL(?:ED)?\b|^\s*(?:✖|not ok\b)/i.test(line)).map(normalize);
        let chunk = [];
        const outputs = new Map();
        for (const line of log) {
          const m = /^rc=\d+\s+(\S+)\s*$/.exec(line);
          if (m) { outputs.set(m[1], chunk.join("\n")); chunk = []; } else chunk.push(line);
        }
        for (const name of candidates) {
          if (path.isAbsolute(name) || name.split("/").includes("..")) { fresh.push(name); continue; }
          const spec = name.endsWith(".sh") ? ["bash", [name]] : name.endsWith(".test.js") ? ["node", ["--test", name]] : null;
          if (!spec) { fresh.push(name); continue; }
          const result = spawnSync(spec[0], spec[1], {cwd:baseDir, encoding:"utf8", timeout:Number(timeoutSeconds)*1000, maxBuffer:16*1024*1024});
          const baseline = new Set(failures((result.stdout || "") + "\n" + (result.stderr || "")));
          const actual = failures(outputs.get(name) || "");
          if (result.error || result.status === null || result.status === 0 || !baseline.size || !actual.length || actual.some((line) => !baseline.has(line))) fresh.push(name);
          else absorbed.push(name);
        }
      } catch { for (const name of candidates) if (!absorbed.includes(name) && !fresh.includes(name)) fresh.push(name); }
      finally {
        if (baseDir) {
          spawnSync("git", ["-C", repo, "worktree", "remove", "--force", baseDir]);
          fs.rmSync(baseDir, {recursive:true, force:true});
        }
      }
    }
    // Fail closed on INCOMPLETE evidence: the deduction only holds when the log accounts
    // for the whole run. (a) A timeout/signal kill (rc 124/125/126/127/128+n, or a signal
    // number the outer timeout uses) means the run never finished — a listed known red
    // cannot certify the suites that never ran. (b) A non-zero exit with no rc line to
    // name at all is red whatever the list says. (c) The log must carry a summary line
    // whose failed count equals the named red count: a run cut before its summary
    // (timeout kill, abort) reports fewer reds than it actually produced, so red.length
    // alone would under-count and the absorbed reset would wave an unfinished run through.
    if ((Number.isFinite(rc) && (rc >= 124 || (rc >= 128 && rc <= 160))) || (red.length === 0 && rc !== 0)) {
      fresh.push("(suites exit without a named red)");
    } else if (Number.isFinite(rc) && rc !== 0) {
      if (!m || Number(m[1]) !== red.length) fresh.push("(incomplete suites evidence)");
    }
    process.stdout.write(JSON.stringify({ absorbed, fresh }));
  ' "$TESTS_LOG" "$KNOWN_RED" "$TESTS_RC" "$REPO_ROOT" "$BASE" "$RUN_WT_PARENT" "$TIMEOUT_TESTS")" || KNOWN_RED_JSON=""
  if [ -n "$KNOWN_RED_JSON" ]; then
    KNOWN_RED_ABSORBED="$(node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).absorbed))' "$KNOWN_RED_JSON")"
    KNOWN_RED_FRESH="$(node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).fresh))' "$KNOWN_RED_JSON")"
    TESTS_FRESH_COUNT="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).fresh.length))' "$KNOWN_RED_JSON")"
    KNOWN_RED_JSON="$KNOWN_RED_ABSORBED"
    if [ "$TESTS_FRESH_COUNT" != "0" ]; then
      TESTS_STEP_STATUS="rc=$TESTS_RC"
      record_step "tests" "$TESTS_STEP_STATUS" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$(now_iso)"
      record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
      # Unit 3: a red outside the known-red list is the gate_red stage on the durable row.
      if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_gate_failure_row "$HEAD_SHA" "known_red_not_absorbed: $KNOWN_RED_FRESH"; fi
      # The regate class spends from the SAME per-ticket budget as every other class (plan §3,
      # unit u2); a red outside the known-red list is a repair of the candidate exactly like a
      # plain red gate. The wait is written whenever the budget is exhausted AFTER the spend
      # attempt — including when it was ALREADY spent by an earlier class (two review
      # repairs): fixcap_gate_spent then refuses the spend and returns, and the wait must
      # still park the ticket, or the red terminal leaves it open for the next sweep.
      if fixcap_gate_spent; then
        FIXCAP_REGATE_SPENT="$FIXCAP_SPENT_ROUND"
      fi
      if fixcap_exhausted; then
        fixcap_write_wait "$(fixcap_note regate "a red outside the known-red list ended the gate")"
      fi
      finish "red" "$TESTS_RC" "$(node -e '
        const [rc,log,freshJson,spent,cap] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({detail:{tests_rc:Number(rc),tests_log:log,new_red:JSON.parse(freshJson),fix_class:"regate",fix_rounds_spent:spent===""?null:Number(spent),fix_round_cap:Number(cap)}}));
      ' "$TESTS_RC" "$TESTS_LOG" "$KNOWN_RED_FRESH" "${FIXCAP_REGATE_SPENT:-}" "$FIX_ROUND_CAP")"
    fi
    # Every red path was absorbed AND the log is complete: the red set is empty, the run
    # continues. TESTS_RC goes back to 0 so the generic red check below does not fire on
    # the absorbed exit code.
    TESTS_RC=0
    TESTS_STEP_STATUS="ok"
    echo "ticket-run: known-red absorbed $(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).length))' "$KNOWN_RED_JSON") baseline red path(s); tests step continues" >&2
  fi
fi
TESTS_ENDED="$(now_iso)"
# gate_run=<id> / load=<套件數/秒>: the suites script prints no run id and the wall seconds
# only at the end of a full run; both stay "-" until Q2a's hot-path lane gives the line real
# values (the grammar is fixed; the placeholders are this lane's honest unknowns).
record_step "tests" "$TESTS_STEP_STATUS" "$HEAD_SHA" "$TESTS_LOG" "$TESTS_STARTED" "$TESTS_ENDED"
intake_comment "gate" "$HEAD_SHA12" "$LAST_REVIEW" "-" "-" "-" "ticket"
if [ "$TESTS_RC" -ne 0 ]; then
  record_step "merge" "skipped" "" "" "$(now_iso)" "$(now_iso)"
  # Unit 3: a red gate is the gate_red stage on the durable row (intent already journaled
  # before the suites ran; the failure evidence names the tests log and the rc).
  if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_gate_failure_row "$HEAD_SHA" "tests_rc=$TESTS_RC log=$TESTS_LOG"; fi
  # THE REGATE CLASS (plan §3, unit u2): a red gate is a repair of this candidate, so it spends
  # from the SAME per-ticket budget the review ladder spends from — the cap is 2 across all
  # three classes, never 2 per class. The run parks the ticket on the typed escalation wait
  # whenever the budget is exhausted AFTER the spend attempt: when the spend empties it, and
  # when it was ALREADY spent by an earlier class (two review repairs) — the exhausted
  # fixcap_gate_spent return then spends nothing, and without the wait the red terminal would
  # leave the ticket open for the next sweep. A red gate WITH budget left keeps its own `red`
  # terminal and no wait — the next entry may still repair it.
  if fixcap_gate_spent; then
    FIXCAP_REGATE_SPENT="$FIXCAP_SPENT_ROUND"
  fi
  if fixcap_exhausted; then
    fixcap_write_wait "$(fixcap_note regate "the gate went red on the candidate")"
  fi
  # A custom gate's rc is authoritative (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2):
  # the red terminal carries the gate's own rc, not a flattened 1.
  GATE_EXIT=1
  [ "${TEST_GATE_ACTIVE:-0}" = 1 ] && GATE_EXIT="$TESTS_RC"
  # No test gate configured anywhere for this repo: the autopilot default selected
  # zero suites for a non-prose diff. The exit code is unchanged — one explicit line
  # on stderr (and in the detail) tells the operator what to set.
  NO_GATE_HINT=""
  if [ "${TEST_GATE_ACTIVE:-0}" != 1 ] && grep -q 'empty suites is not a pass' "$TESTS_LOG" 2>/dev/null; then
    NO_GATE_HINT='no test gate configured: set TICKET_RUN_TEST_GATE_CMD (e.g. bash deploy/gate-select.sh) for this repo; empty selection is not a pass'
    echo "$NO_GATE_HINT" >&2
  fi
  # The tests step saw a checkout it could not read (borrowed objects hidden from the test
  # isolation): name it as unverified. Label only — the run stays red and nothing merges.
  ENV_UNVERIFIED=""
  if grep -q 'unable to normalize alternate object path' "$TESTS_LOG" 2>/dev/null; then
    ENV_UNVERIFIED='沒驗到：測試環境看不到借用的物件庫（unable to normalize alternate object path），相關紅題不能判定是改動造成；仍不放行'
    echo "$ENV_UNVERIFIED" >&2
  fi
  finish "red" "$GATE_EXIT" "$(node -e '
    const [rc,log,spent,cap,hint,unverified] = process.argv.slice(1);
    const detail={tests_rc:Number(rc),tests_log:log,fix_class:"regate",fix_rounds_spent:spent===""?null:Number(spent),fix_round_cap:Number(cap)};
    if (hint) detail.no_test_gate=hint;
    if (unverified) detail.unverified=unverified;
    process.stdout.write(JSON.stringify({detail}));
  ' "$TESTS_RC" "$TESTS_LOG" "${FIXCAP_REGATE_SPENT:-}" "$FIX_ROUND_CAP" "$NO_GATE_HINT" "$ENV_UNVERIFIED")"
fi
# Unit 3: the gate receipt — the suites log IS the evidence the gate certified this sha.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then
  completion_gate_receipt "$HEAD_SHA" "$TESTS_LOG"
  completion_set_row "$HEAD_SHA" "$(node -e '
    const [sha, log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ gate: { sha, status: "green", receipt: log } }));
  ' "$HEAD_SHA" "$TESTS_LOG")"
fi
# The tests log is the affected-suites contract output for this run's diff. When the merge
# step lands through land-branch (see the merge section), it is handed over as
# --suites-result: land-branch reads the same rc lines and never re-runs the suites.

# ---- step 4: hot-path judgement, then merge ----
# The judgement runs BEFORE any merge git command: a hot branch is reviewed and gated
# like any other, but the merge path is refused (exit 5, terminal hot_path) — it waits
# for the next train batch. A judge failure is terminal too (fail closed: never merge on
# an unreadable judgement, exit 3).
HOT_LOG="$(mktemp -t ticket-run-hot-XXXXXX.log)"
HOT_STARTED="$(now_iso)"
HOT_JSON="$(mktemp -t ticket-run-hot-XXXXXX.json)"
timeout "$TIMEOUT_GIT" node "$HOT_JUDGE_COPY" --repo-root "$REPO_ROOT" --base "$BASE_SHA" --head "$HEAD_SHA" >"$HOT_JSON" 2>>"$HOT_LOG"
HOT_RC=$?
HOT_ENDED="$(now_iso)"
if [ "$HOT_RC" -ne 0 ]; then
  { printf '\n--- hot-path stdout ---\n'; cat "$HOT_JSON"; } >>"$HOT_LOG" 2>/dev/null || true
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  finish "hot_judge_failed" 3 "$(node -e '
    const [rc,log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{hot_rc:Number(rc),hot_log:log,reason:"hot-path judgement failed; refusing to merge"}}));
  ' "$HOT_RC" "$HOT_LOG")"
fi
HOT_VERDICT="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.hot===true?"1":"0")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_VERDICT=""
HOT_MATCHED="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(Array.isArray(j.matched)?j.matched.join(","):"")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_MATCHED=""
HOT_CONFIG="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(typeof j.config==="string"?j.config:"")}catch{process.stdout.write("")}' "$HOT_JSON" 2>/dev/null)" || HOT_CONFIG=""
# An unparseable verdict JSON is a judge failure, not a silent "not hot".
if [ "$HOT_VERDICT" != "0" ] && [ "$HOT_VERDICT" != "1" ]; then
  { printf '\n--- hot-path stdout (unparseable) ---\n'; cat "$HOT_JSON"; } >>"$HOT_LOG" 2>/dev/null || true
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  finish "hot_judge_failed" 3 "$(node -e '
    const [log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{hot_log:log,reason:"hot-path verdict unparseable; refusing to merge"}}));
  ' "$HOT_LOG")"
fi
# Built from the verdict file itself: matched paths keep their own text (a comma in a path
# is not a separator), and a failed rebuild still carries the verdict, never a silent false.
HOT_STATE="$(node -e '
  const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  process.stdout.write(JSON.stringify({hot:j.hot===true,matched:Array.isArray(j.matched)?j.matched:[],config:typeof j.config==="string"?j.config:null}));
' "$HOT_JSON")" || HOT_STATE="{\"hot\":$([ "$HOT_VERDICT" = "1" ] && echo true || echo false),\"matched\":[],\"config\":null}"
# The top-level "hot" key carries the judgement on EVERY terminal write from here on.
# The judgement is NOT a step record: the step vocabulary stays impl/review/tests/merge
# (the [intake] comment vocabulary is review|gate|merge|live|readback|handin), and the
# hot log is attached to the merge record / hot_path detail instead.
HAS_HOT_FLAG="1"

if [ "$HOT_VERDICT" = "1" ]; then
  # Hot branch: reviewed and gated, but never auto-merged. The lane owns the typed wait
  # (train:<repo>) on the ticket; this run only refuses the merge and says why. The extra
  # JSON must NOT carry a top-level "hot" key: Object.assign would overwrite the
  # {hot,matched,config} object write_state already placed there.
  record_step "merge" "skipped" "" "$HOT_LOG" "$(now_iso)" "$(now_iso)"
  # Unit 3: the train wait is PERSISTED on the durable row before the refusal finishes —
  # stage train_wait with the hot judgement receipt — so a restart still sees the wait
  # instead of re-judging or merging a hot branch.
  if [ "$COMPLETION_ENABLED" -eq 1 ]; then completion_train_wait_row "$HEAD_SHA" "$HOT_STATE" "$HOT_LOG"; fi
  finish "hot_path" 5 "$(node -e '
    const [head,state,log] = process.argv.slice(1);
    const s = JSON.parse(state);
    process.stdout.write(JSON.stringify({head:head,matched:s.matched,config:s.config,
      detail:{reason:"branch touches a hot path; waits for the next train batch (typed wait train:<repo> on the ticket)",hot_log:log}}));
  ' "$HEAD_SHA" "$HOT_STATE" "$HOT_LOG")"
fi

MERGE_LOG="$(mktemp -t ticket-run-merge-XXXXXX.log)"
MERGE_STARTED="$(now_iso)"
MERGE_MODEL="${REVIEW_MODEL_ECHO:-${REVIEW_MODEL:-unknown}}"
# The reviewer seat the verdict actually came from (same echo rule as the model); the
# land-branch review JSON below carries it so the landing trailer names the real seat.
MERGE_RUNNER="${REVIEW_RUNNER_ECHO:-${REVIEW_RUNNER:-ticket-run}}"
MERGE_DATE="$(date -u +%Y-%m-%d)"
MSG_FILE="$(mktemp -t ticket-run-merge-msg-XXXXXX)"
{
  echo "Merge $BRANCH: $FLEET_TASK"
  echo ""
  # The qc-gate PASS form land-branch writes (land-branch.js commitMessage):
  # "QC-Verdict: PASS (reviewer <runner> <model>, <YYYY-MM-DD>)". The direct merge
  # path used to write "(<model> SHIP-AS-IS, <date>)" — the same gate accepts both
  # (qc_has_evidence greps `QC-Verdict: PASS`), but one canonical shape keeps the
  # merge message identical whichever path lands it.
  echo "QC-Verdict: PASS (reviewer $MERGE_RUNNER $MERGE_MODEL, $MERGE_DATE)"
  echo "Fleet-Task: $FLEET_TASK"
} > "$MSG_FILE"

# ---- merge path: land-branch when --known-red was given, direct git merge otherwise ----
# With --known-red the run's red decision is NOT a bare exit code any more (the list
# deducted baseline reds), so the merge rides land-branch.js: it re-checks the red set
# from the SAME tests log (--suites-result — no suites re-run), applies --known-red,
# merges --no-ff and (unless --no-push) pushes develop. Both merge paths take the review
# receipt's head_sha (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A) — the sha the SHIP-AS-IS
# verdict was given — and refuse when the branch tip moved past it (land-branch: status
# review_head_moved; the direct path below: terminal review_head_moved).
MERGE_SHA=""
merge_ok=1
# A detached worktree has no upstream of its own; the remote branch is named by BASE's
# remote prefix (origin/develop -> origin develop). Computed for BOTH merge paths: the
# ancestry pre-check below decides on refs/remotes/<remote>/develop whichever path runs.
REMOTE_NAME="${BASE%%/*}"
[ "$REMOTE_NAME" = "$BASE" ] && REMOTE_NAME=origin
# Unit 3 (merge-time triple check, fail closed): the CURRENT branch tip must equal the
# sha the review receipt pinned AND the sha the green gate certified; any mismatch or
# any missing reviewed/gated receipt on the durable row refuses BOTH merge paths before
# any merge git write. The check is the queue's own reading (lib/completion-queue.js
# list) — nothing here trusts an in-memory variable alone.
MERGE_CHECK_REFUSE=""
if [ "$COMPLETION_ENABLED" -eq 1 ]; then
  if [[ ! "${REVIEW_HEAD_SHA_ECHO:-}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    MERGE_CHECK_REFUSE="the review receipt carries no usable head_sha; the triple check cannot run"
  elif ! completion_merge_check "$REVIEW_HEAD_SHA_ECHO" "$REVIEW_HEAD_SHA_ECHO"; then
    MERGE_CHECK_REFUSE="tip/review/gate triple check failed (moved tip, mismatched sha, or missing reviewed/gated receipt)"
  fi
  if [ -n "$MERGE_CHECK_REFUSE" ]; then
    echo "ticket-run: completion merge check refused: $MERGE_CHECK_REFUSE" >>"$MERGE_LOG"
    MERGE_ENDED="$(now_iso)"
    record_step "merge" "merge_check_failed" "" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
    if [ "$COMPLETION_ENABLED" -eq 1 ]; then
      completion_failure_row "$HEAD_SHA" merge_check "$MERGE_CHECK_REFUSE"
      completion_set_row "$HEAD_SHA" "$(node -e '
        const [detail] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({ stage: "merge_failed", failure: { kind: "merge_check", detail, retryable: true } }));
      ' "$MERGE_CHECK_REFUSE")"
    fi
    finish "merge_failed" 1 "$(node -e '
      const [log, detail] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{merge_log:log, reason:detail}}));
    ' "$MERGE_LOG" "$MERGE_CHECK_REFUSE")"
  fi
fi
# Unit 3 (ancestry fail-closed, both merge paths): BEFORE the land-branch/direct split,
# ask the destination ref's ancestry whether the reviewed sha already landed. already_merged
# closes the run merged with no second merge (the shared failure handler below); anything
# other than a real not_merged answer stops the merge — undecidable persists blocked. A
# lost merge receipt on the known-red/land-branch path used to skip this question entirely
# and retry as merge_failed. A refused precheck sets merge_ok=0 AND bypasses BOTH merge
# paths so the shared handler's MERGE_ALREADY/MERGE_INDECIDE branches run.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then
  if ! completion_ancestry_precheck; then
    merge_ok=0
  fi
fi
# Unit 3 (ancestry fail-closed, known-red path): when the ancestry precheck above refused
# the merge (MERGE_ALREADY / MERGE_INDECIDE set, merge_ok=0), land-branch must NOT run —
# fall through to the else (direct) branch, whose merge ops are all guarded on merge_ok and
# whose shared failure handler closes the row: already_merged => merged with no second
# merge, undecidable => blocked (fail closed) — instead of retrying a lost receipt as
# merge_failed.
if [ -n "$KNOWN_RED" ] && [ "$merge_ok" -eq 1 ]; then
  # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): the receipt's head_sha
  # must be usable BEFORE the handoff is built. run_review's echo is kept only when it is
  # 40/64 lowercase hex (case-folded), so anything else here — absent, blank, uppercase,
  # short — means the receipt pins nothing mergeable. The old rebuild dropped such a sha
  # silently and land-branch fell back to the mutable branch name (review A, merge B);
  # the run now refuses with terminal review_head_moved before land-branch is called.
  if [[ ! "${REVIEW_HEAD_SHA_ECHO:-}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    echo "ticket-run: review receipt carries no usable head_sha (40/64 lowercase hex); refusing to merge (the branch-name fallback is gone — review_head_moved)" >>"$MERGE_LOG"
    MERGE_ENDED="$(now_iso)"
    record_step "merge" "land_review_head_moved" "" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
    finish "review_head_moved" 1 "$(node -e '
      const [log, receipt] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{merge_log:log, review_head_sha:receipt||null, branch_tip:null, reason:"the review receipt carries no usable head_sha (40/64 lowercase hex); the branch-name fallback is gone"}}));
    ' "$MERGE_LOG" "${REVIEW_HEAD_SHA_ECHO:-}")"
  fi
  REVIEW_JSON_FILE="$(mktemp -t ticket-run-review-json-XXXXXX.json)"
  # land-branch refuses a SHIP-AS-IS review with an empty model (usage exit 2), so an
  # unresolved review model rides as the runner name, never as an empty string.
  # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: the rebuilt handoff JSON also carries the
  # review receipt's head_sha (validated above — an unusable one already refused here) —
  # land-branch merges that SHA itself and refuses when the branch tip moved past it.
  node -e '
    const [model, runner, headSha] = process.argv.slice(1);
    const j = {verdict:"SHIP-AS-IS", model: model.trim() || "ticket-run", runner: runner.trim() || "ticket-run"};
    if (/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha.trim())) j.head_sha = headSha.trim();
    process.stdout.write(JSON.stringify(j));
  ' "$MERGE_MODEL" "$MERGE_RUNNER" "${REVIEW_HEAD_SHA_ECHO:-}" > "$REVIEW_JSON_FILE"
  LAND_ARGS=(
    --branch "$BRANCH"
    --review-json "$REVIEW_JSON_FILE"
    --fleet-task "$FLEET_TASK"
    --body-file "$MSG_FILE"
    # Gap 4: the landing names the generation that PASSED — ROUNDS is the round the
    # SHIP-AS-IS verdict came from (1 on the first round, 2 after the ladder), never a
    # hardcoded 1: a round-2 ship must carry Review-Generation: 2 like land-branch's own
    # contract says ("n is the generation of the review that passed").
    --review-generation "${ROUNDS:-1}"
    --known-red "$KNOWN_RED"
    --suites-result "$TESTS_LOG"
    --base-ref "$BASE"
  )
  [ "$NO_PUSH" -eq 0 ] && LAND_ARGS+=(--push)
  # The land line's post-live fields are given only when the caller set them
  # (TICKET_RUN_LAND_HOSTS / _KIND / _NEXT, e.g. a train caller that already
  # knows the hosts); unset, land-branch derives kind/next/hosts itself from
  # the ticket's done_when and the change set.
  [ -n "${TICKET_RUN_LAND_HOSTS:-}" ] && LAND_ARGS+=(--hosts "$TICKET_RUN_LAND_HOSTS")
  [ -n "${TICKET_RUN_LAND_KIND:-}" ] && LAND_ARGS+=(--kind "$TICKET_RUN_LAND_KIND")
  [ -n "${TICKET_RUN_LAND_NEXT:-}" ] && LAND_ARGS+=(--next "$TICKET_RUN_LAND_NEXT")
  LAND_STDOUT_FILE="$(mktemp -t ticket-run-land-stdout-XXXXXX.out)"
  # land-branch merges on a detached HEAD inside the repo it is run from and pushes/
  # reaps from there (the suites argv it may run is relative to that root too). It runs
  # in the run worktree (lev-trgap2 gap 3): repo-root is never checked out, so untracked
  # files carried there cannot block the landing; the worktree shares the object DB and
  # refs, so the merge commit and the reap land in the real repo.
  ( cd "$RUN_WT" && node "$LAND_SCRIPT" "${LAND_ARGS[@]}" ) >"$LAND_STDOUT_FILE" 2>>"$MERGE_LOG"
  LAND_RC=$?
  cat "$LAND_STDOUT_FILE" >>"$MERGE_LOG"
  # land-branch's one JSON line on stdout carries the merge sha; read it BEFORE the
  # temp file goes away.
  LAND_SHA="$(node -e '
    try {
      const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop());
      process.stdout.write(typeof j.sha === "string" ? j.sha : "");
    } catch { process.stdout.write(""); }
  ' "$LAND_STDOUT_FILE" 2>/dev/null)" || LAND_SHA=""
  if [ "$LAND_RC" -ne 0 ]; then
    # land-branch names its refusals in the one JSON line on stdout (status + new_red);
    # surface them on the terminal detail so the ticket line says WHY it blocked.
    LAND_STATUS="$(node -e '
      try {
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop());
        process.stdout.write(typeof j.status === "string" ? j.status : "");
      } catch { process.stdout.write(""); }
    ' "$LAND_STDOUT_FILE" 2>/dev/null)" || LAND_STATUS=""
    LAND_NEW_RED="$(node -e '
      try {
        const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop());
        process.stdout.write(Array.isArray(j.new_red) ? j.new_red.join("\n") : "");
      } catch { process.stdout.write(""); }
    ' "$LAND_STDOUT_FILE" 2>/dev/null)" || LAND_NEW_RED=""
    # The CONFLICT lines the merge left in MERGE_LOG: conflict kind (the parenthesized word,
    # e.g. content / add/add / modify/delete) and the path ONLY, at most 5, each masked and
    # capped. They ride the terminal detail (conflict), one stderr line each, and the
    # writeback comment's reason= (the filenames) — never the raw log line.
    LAND_CONFLICTS="$(node -e '
    const fs = require("fs");
    const { maskSecrets } = require(process.argv[1]);
    let lines = [];
    try { lines = fs.readFileSync(process.argv[2], "utf8").split("\n"); } catch {}
    const out = [];
    for (const l of lines) {
      const m = /^CONFLICT \(([^)]+)\): (.*)$/.exec(l);
      if (!m) continue;
      const file = m[2].replace(/^Merge conflict in\s+/, "").trim();
      out.push(maskSecrets(`${m[1]}: ${file}`).replace(/\s+/g, " ").slice(0, 160));
      if (out.length >= 5) break;
    }
    process.stdout.write(out.join("\n"));
  ' "$SELF_DIR/lib/mask-secrets.js" "$MERGE_LOG" 2>/dev/null)" || LAND_CONFLICTS=""
    if [ -n "$LAND_CONFLICTS" ]; then
      printf '%s\n' "$LAND_CONFLICTS" | while IFS= read -r c; do
        [ -n "$c" ] && echo "ticket-run: merge conflict: ${c/: / }" >&2
      done
    fi
    rm -f "$LAND_STDOUT_FILE" "$REVIEW_JSON_FILE"
    MERGE_ENDED="$(now_iso)"
    record_step "merge" "$([ -n "$LAND_STATUS" ] && echo "land_$LAND_STATUS" || echo failed)" "" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
    # The refusal is classified like every other terminal, never as a blanket "red": a red
    # terminal means the TESTS were not green. land-branch's own status says which kind of
    # stop this was — a push failure is push_failed, a conflict/merge/other landing failure
    # is merge_failed, and only a suite refusal (new_red: the log carried a red outside the
    # list, including land-branch's own incomplete-evidence reading) is red. An unparseable
    # or missing status is a landing failure. Every refusal exits 1
    # (land-branch's own exit contract: 0 only for landed/merged_not_pushed).
    case "$LAND_STATUS" in
      new_red) LAND_TERMINAL="red" ;;
      push_failed) LAND_TERMINAL="push_failed" ;;
      review_head_moved) LAND_TERMINAL="review_head_moved" ;;
      # mechanism_gate_failed (new mechanism without Plan / Fix-of) deliberately
      # falls to the catch-all merge_failed terminal with NO fixcap spend below:
      # the content needs a Plan or a Fix-of, not a repair round.
      conflict|merge_failed) LAND_TERMINAL="merge_failed" ;;
      *) LAND_TERMINAL="merge_failed" ;;
    esac
    # THE CONFLICT CLASS (plan §3, unit u2): a landing failure the queue says to retry (the
    # conflict/merge_failed statuses, and any refusal land-branch did not name) is a repair of
    # this candidate — the candidate is still the same work, only its landing broke. It spends
    # from the SAME per-ticket budget as the review and regate classes (the cap is 2 across all
    # three, never 2 per class). The typed escalation wait is written whenever the budget is
    # exhausted AFTER the spend attempt: when the spend empties it, and when it was ALREADY
    # spent by an earlier class (the exhausted fixcap_landing_spent return spends nothing, and
    # without the wait the merge_failed terminal would leave the ticket open for the next
    # sweep). A push failure and a suite refusal (new_red) are NOT a repair of the candidate:
    # the work merged or the gate went red, so neither spends here.
    case "$LAND_STATUS" in
      conflict|merge_failed|"")
        if fixcap_landing_spent; then
          FIXCAP_CONFLICT_SPENT="$FIXCAP_SPENT_ROUND"
        fi
        if fixcap_exhausted; then
          fixcap_write_wait "$(fixcap_note conflict "the landing of the candidate failed")"
        fi ;;
    esac
    # Unit 3: the refusal's stage lands on the durable row — merge_failed for a landing
    # failure, gate_red when land-branch itself read a red (new_red), merge_failed for
    # push_failed/review_head_moved (the merge never completed).
    if [ "$COMPLETION_ENABLED" -eq 1 ]; then
      case "$LAND_STATUS" in
        new_red)
          completion_gate_failure_row "$HEAD_SHA" "land_new_red: $LAND_NEW_RED" ;;
        push_failed|review_head_moved|merge_failed|conflict|*)
          completion_failure_row "$HEAD_SHA" merge "land_status=$LAND_STATUS"
          completion_set_row "$HEAD_SHA" "$(node -e '
            const [status] = process.argv.slice(1);
            process.stdout.write(JSON.stringify({ stage: "merge_failed", failure: { kind: "land", detail: `land_status=${status}`, retryable: true } }));
          ' "${LAND_STATUS:-unknown}")" ;;
      esac
    fi
    finish "$LAND_TERMINAL" 1 "$(node -e '
      const [rc,log,status,newRed,spent,cap,conflicts] = process.argv.slice(1);
      const doc = {detail:{land_rc:Number(rc),land_status:status||null,merge_log:log,new_red:newRed?newRed.split("\n"):[],fix_class:spent===""?null:"conflict",fix_rounds_spent:spent===""?null:Number(spent),fix_round_cap:Number(cap)}};
      if (conflicts) doc.detail.conflict = conflicts.split("\n");
      process.stdout.write(JSON.stringify(doc));
    ' "$LAND_RC" "$MERGE_LOG" "$LAND_STATUS" "$LAND_NEW_RED" "${FIXCAP_CONFLICT_SPENT:-}" "$FIX_ROUND_CAP" "$LAND_CONFLICTS")"
  fi
  rm -f "$LAND_STDOUT_FILE" "$REVIEW_JSON_FILE"
  # The merge sha is land-branch's own answer: it merges on a detached HEAD (the merge
  # commit is NOT on the branch ref) and deletes the branch when --push reaped it, so
  # rev-parse $BRANCH would be wrong. The sha field is the merge commit either way.
  MERGE_SHA="$LAND_SHA"
  if [ -z "$MERGE_SHA" ]; then
    merge_ok=0
    echo "ticket-run: land-branch answered rc=$LAND_RC without a merge sha" >>"$MERGE_LOG"
  fi
else
  # The ancestry precheck above may have refused the merge (known-red path with
  # merge_ok=0): land-branch was skipped; log it, and let the guarded merge ops below
  # fall straight to the shared failure handler (MERGE_ALREADY / MERGE_INDECIDE).
  if [ -n "$KNOWN_RED" ] && [ "$merge_ok" -ne 1 ]; then
    echo "ticket-run: ancestry precheck refused the merge (already/indeterminate); land-branch skipped — fail closed" >>"$MERGE_LOG"
  fi
  # lev-trgap2 gap 3 (01M9YRR4CV): the direct merge runs in the run worktree, detached
  # on develop — repo-root is never checked out, so untracked files it carries cannot
  # block the merge. The merge commit lands in the shared object DB; with a push the
  # remote develop moves and the local develop ref follows best-effort, so the merge
  # never sits only in the worktree.
  wt_git() { timeout "$TIMEOUT_GIT" git -C "$RUN_WT" "$@"; }
  # Sync by ANCESTRY only, never by ref overwrite: an update-ref of develop onto the
  # remote would discard unpushed local commits (a prior --no-push merge) or paper over
  # diverged history. Three cases, judged with merge-base --is-ancestor:
  #   develop is an ancestor of the fetch → the remote moved: detach onto FETCH_HEAD;
  #   the fetch is an ancestor of develop  → local is ahead: detach onto develop;
#   neither                               → diverged: merge_ok=0, fail closed.
  # The ancestry precheck above already decided for BOTH paths; this flag is kept only so
  # the merge sync below does not run on a refused precheck (merge_ok=0).
  # FETCH FIRST, and every detach names an explicit sha or ref, never the bare name
  # develop (01MA9T6KSYQ9FE812262ZW8WP7): the old order ran `checkout --detach develop`
  # BEFORE the fetch, and in a repo with NO local develop branch git expanded the name
  # with dwim into `checkout -b develop --track`, which refuses --detach ("fatal:
  # '--detach' cannot be used with '-b/-B/--orphan'") — terminal merge_failed. When the
  # local branch exists the shas below are exactly what the old bare-name checkouts
  # resolved to; when it does not, the fetched remote tip carries the sync.
  if [ -n "${MERGE_ALREADY:-}" ] || [ -n "${MERGE_INDECIDE:-}" ]; then
    merge_ok=0
  fi
  # 01MA9T6KSYQ9FE812262ZW8WP7 merge sync: fetch the remote develop, then detach onto
  # explicit shas (never the bare name — a repo without a local develop branch would
  # dwim it into -b, which refuses --detach). The negative control in
  # hooks/tests/ticket-run-integration.test.sh case 25 rebuilds the pre-fix shape by
  # deleting this block (anchored on the MUTANT-ANCHOR markers below) and restoring the
  # pre-fix bare-name detach line. Keep the markers unique.
  # MUTANT-ANCHOR-BEGIN 01MA9T6KSYQ9FE812262ZW8WP7
  if [ "$merge_ok" -eq 1 ]; then
    if ! wt_git fetch "$REMOTE_NAME" develop >>"$MERGE_LOG" 2>&1; then
      merge_ok=0
    else
      # The fetched remote tip: the tracking ref when this repo's fetch refspec covers
      # develop, else FETCH_HEAD itself (a successful single-branch fetch sets it).
      REMOTE_DEVELOP_REV="$(wt_git rev-parse --verify --quiet "refs/remotes/$REMOTE_NAME/develop" 2>>"$MERGE_LOG" | tr -d ' \n')" || REMOTE_DEVELOP_REV=""
      [ -n "$REMOTE_DEVELOP_REV" ] || REMOTE_DEVELOP_REV=FETCH_HEAD
      DEVELOP_REV="$(wt_git rev-parse --verify --quiet refs/heads/develop 2>>"$MERGE_LOG" | tr -d ' \n')" || DEVELOP_REV=""
      if [ -z "$DEVELOP_REV" ]; then
        # No local develop branch: the remote tip IS the sync base — detach onto its
        # explicit sha (never the dwim-expanded bare name).
        wt_git checkout --detach "$REMOTE_DEVELOP_REV" >>"$MERGE_LOG" 2>&1 || merge_ok=0
      elif wt_git merge-base --is-ancestor "$DEVELOP_REV" FETCH_HEAD >>"$MERGE_LOG" 2>&1; then
        wt_git checkout --detach FETCH_HEAD >>"$MERGE_LOG" 2>&1 || merge_ok=0
      elif wt_git merge-base --is-ancestor FETCH_HEAD "$DEVELOP_REV" >>"$MERGE_LOG" 2>&1; then
        wt_git checkout --detach "$DEVELOP_REV" >>"$MERGE_LOG" 2>&1 || merge_ok=0
      else
        merge_ok=0
        echo "ticket-run: develop and $REMOTE_NAME/develop diverged; refusing to merge over either side" >>"$MERGE_LOG"
      fi
    fi
  fi
  # MUTANT-ANCHOR-END 01MA9T6KSYQ9FE812262ZW8WP7
  if [ "$merge_ok" -eq 1 ]; then
    # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: the direct merge takes the review receipt's
    # head_sha — the sha the SHIP-AS-IS verdict was actually given — not the mutable
    # branch name. When the branch tip has moved past the reviewed sha (review A, merge
    # B) the run refuses BEFORE the merge: the reason goes to the merge log and the
    # terminal is review_head_moved with the receipt sha and the current tip named.
    # Round 2 (fail closed): a receipt with NO usable head_sha (absent, blank, not 40/64
    # lowercase hex after the case-fold) ALSO refuses here — the branch-name fallback is
    # gone; merging an unreviewed branch name would let review A land at tip B.
    if [[ ! "${REVIEW_HEAD_SHA_ECHO:-}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
      merge_ok=0
      REVIEW_HEAD_MOVER=1
      echo "ticket-run: review receipt carries no usable head_sha (40/64 lowercase hex); refusing to merge — the branch-name fallback is gone (review_head_moved)" >>"$MERGE_LOG"
    else
      RECEIVED_HEAD_SHA="$REVIEW_HEAD_SHA_ECHO"
      BRANCH_TIP_SHA="$(wt_git rev-parse --verify --quiet "refs/heads/$BRANCH^{commit}" 2>>"$MERGE_LOG" | tr -d ' \n')" || BRANCH_TIP_SHA=""
      if [ -z "$BRANCH_TIP_SHA" ]; then
        merge_ok=0
        REVIEW_HEAD_MOVER=1
        echo "ticket-run: review receipt pins ${RECEIVED_HEAD_SHA:0:12}… but branch $BRANCH no longer resolves; refusing to merge" >>"$MERGE_LOG"
      elif [ "$BRANCH_TIP_SHA" != "$RECEIVED_HEAD_SHA" ]; then
        merge_ok=0
        REVIEW_HEAD_MOVER=1
        echo "ticket-run: review receipt head_sha ${RECEIVED_HEAD_SHA:0:12}… is not the branch tip ${BRANCH_TIP_SHA:0:12}… (the branch moved after the review; merging the tip would merge unreviewed commits)" >>"$MERGE_LOG"
      else
        MERGE_TARGET="$RECEIVED_HEAD_SHA"
        echo "ticket-run: review receipt head_sha ${RECEIVED_HEAD_SHA:0:12}… == branch tip; merging the reviewed sha itself" >>"$MERGE_LOG"
      fi
    fi
  fi
  # The ancestry decision already ran BEFORE this path was chosen (completion_ancestry_precheck,
  # above the land-branch/direct split) — see the merge_ok sync in the merge sync above.
  if [ "$merge_ok" -eq 1 ]; then
    # AUTOPILOT_MERGE_MESSAGE_FILE: repo hooks (.githooks/pre-merge-commit and friends)
    # read the merge message from this file when set; keep it in the environment of the
    # merge so a hook gate sees the same text git records.
    if ! AUTOPILOT_MERGE_MESSAGE_FILE="$MSG_FILE" wt_git merge --no-ff "$MERGE_TARGET" -F "$MSG_FILE" >>"$MERGE_LOG" 2>&1; then
      wt_git merge --abort >>"$MERGE_LOG" 2>&1 || true
      merge_ok=0
    fi
  fi
  if [ "$merge_ok" -eq 1 ]; then
    MERGE_SHA="$(wt_git rev-parse HEAD 2>/dev/null)"
    REV_RC=$?
    if [ "$REV_RC" -ne 0 ] || [ -z "$MERGE_SHA" ]; then
      merge_ok=0
      MERGE_SHA=""
      echo "ticket-run: git rev-parse HEAD failed rc=$REV_RC" >>"$MERGE_LOG"
    fi
  fi
  # Is develop checked out in ANY worktree of this repo? (The run worktree is
  # detached, so it never counts.) Porcelain v2 worktree records: the branch line
  # reads "refs/heads/<name>" for the checkout's branch, absent when detached.
  # This detection runs BEFORE the push: a failed listing must abort with
  # merge_ok=0 while origin/develop is still untouched, never after the push has
  # already moved the remote (split-brain between the remote and the reported state).
  WT_LIST_OUT="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" worktree list --porcelain 2>>"$MERGE_LOG")" || WT_LIST_OUT=""
  if [ -z "$WT_LIST_OUT" ]; then
    echo "ticket-run: worktree detection failed; leaving refs/heads/develop untouched" >>"$MERGE_LOG"
    merge_ok=0
  fi
  if [ "$merge_ok" -eq 1 ] && [ "$NO_PUSH" -eq 0 ]; then
    timeout "$TIMEOUT_GIT" git -C "$RUN_WT" push origin HEAD:develop >>"$MERGE_LOG" 2>&1
    PUSH_RC=$?
    if [ "$PUSH_RC" -ne 0 ]; then
      MERGE_ENDED="$(now_iso)"
      record_step "merge" "push_failed" "$MERGE_SHA" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
      intake_comment "merge" "${MERGE_SHA:0:12}" "$LAST_REVIEW" "-" "-" "-" "ticket"
      finish "push_failed" 1 "$(node -e '
        const [rc,log] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({detail:{push_rc:Number(rc),merge_log:log}}));
      ' "$PUSH_RC" "$MERGE_LOG")"
    fi
    # Push succeeded: write the [land] line through the shared rail. A
    # writeback failure never changes the merge result or the exit code.
    # AUTOPILOT_TICKET_RUN_NO_COMMENT=1 skips the fleet comment inside the
    # writer; the local record is still written.
    if [ -n "$MERGE_SHA" ]; then
      LAND_WB_ARGS=(
        --repo "$REPO_ROOT" --merge "$MERGE_SHA" --target develop
        --fleet-task "$FLEET_TASK" --cleanup ok
      )
      [ -n "${TICKET_RUN_LAND_HOSTS:-}" ] && LAND_WB_ARGS+=(--hosts "$TICKET_RUN_LAND_HOSTS")
      [ -n "${TICKET_RUN_LAND_KIND:-}" ] && LAND_WB_ARGS+=(--kind "$TICKET_RUN_LAND_KIND")
      [ -n "${TICKET_RUN_LAND_NEXT:-}" ] && LAND_WB_ARGS+=(--next "$TICKET_RUN_LAND_NEXT")
      timeout "$TIMEOUT_GIT" node "$LAND_WRITEBACK_SCRIPT" "${LAND_WB_ARGS[@]}" >>"$MERGE_LOG" 2>&1 || \
        echo "ticket-run: land-writeback failed (merge already pushed; terminal unchanged)" >>"$MERGE_LOG"
    fi
  fi
  if [ "$merge_ok" -eq 1 ] && [ -n "$MERGE_SHA" ]; then
    # Move repo-root's develop onto the merge commit. NEVER by a bare update-ref while
    # the branch is checked out in $REPO_ROOT: update-ref moves the ref without touching
    # that checkout's index or working tree, so every merged file would sit staged as a
    # deletion (or revert) there and a later commit in repo-root would silently revert
    # the merged work. Which checkout holds the branch decides the move:
    #   develop checked out in $REPO_ROOT (the main checkout) → git merge --ff-only
    #     there: ref, index and working tree move together. When git refuses because an
    #     untracked file of the operator's would be overwritten, the file is backed up,
    #     moved aside, the merge retried, and the operator's file restored afterwards
    #     (the operator's copy wins; nothing is deleted);
    #   otherwise, when develop is checked out in ANOTHER worktree → refuse the ref
    #     move (an update-ref here would move the ref under that checkout's index the
    #     same way); the merge commit stays in the object DB (and on the remote when
    #     pushed);
    #   develop checked out nowhere → plain update-ref, best effort.
    # A refused move never fails the run: the merge commit is already in the object DB
    # and, when pushed, on the remote; the next sync re-reads the remote.
    # The worktree detection that decides this ran BEFORE the push (above): a failed
    # listing already set merge_ok=0, so this block is unreachable for that case.
    REPO_ROOT_HEAD="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" symbolic-ref --short -q HEAD 2>>"$MERGE_LOG" | tr -d ' \n')" || REPO_ROOT_HEAD=""
    REPO_ROOT_COMMON="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-common-dir 2>>"$MERGE_LOG" | tr -d ' \n')" || REPO_ROOT_COMMON=""
    REPO_ROOT_GITDIR="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" rev-parse --path-format=absolute --git-dir 2>>"$MERGE_LOG" | tr -d ' \n')" || REPO_ROOT_GITDIR=""
    DEVELOP_IN_WORKTREE=""
    if printf '%s\n' "$WT_LIST_OUT" | grep -q '^branch refs/heads/develop$'; then
      DEVELOP_IN_WORKTREE=1
    fi
    if [ "$REPO_ROOT_HEAD" = develop ] && [ -n "$REPO_ROOT_COMMON" ] && [ "$REPO_ROOT_COMMON" = "$REPO_ROOT_GITDIR" ]; then
      # develop is the main checkout's branch: merge it forward in place.
      FF_OUT=""
      if live_ff_blocked "$REPO_ROOT"; then
        FF_OUT="$LIVE_FF_HINT"
        printf '%s\n' "$FF_OUT" >>"$MERGE_LOG"
      elif ! FF_OUT="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" merge --ff-only "$MERGE_SHA" 2>&1)"; then
        printf '%s\n' "$FF_OUT" >>"$MERGE_LOG"
        # Untracked-collision shape only: git refuses before touching anything when an
        # untracked file of the operator's would be overwritten. Move each named file
        # aside (backup), retry once, and put the operator's file back afterwards.
        BLOCKED_UNTRACKED="$(printf '%s\n' "$FF_OUT" | sed -n '/untracked working tree files/,/Please move or remove/p' | sed -n 's/^[[:space:]]\{1,\}//p' | grep -v '^$' | grep -v 'working tree' | grep -v 'Please move' || true)"
        if [ -n "$BLOCKED_UNTRACKED" ]; then
          # A DIRECTORY here (mktemp -d, not -u): a name-only mktemp path would collide
          # with the first backup file when that file sits at the backup root.
          WT_BACKUP="$(mktemp -d -t ticket-run-develop-backup-XXXXXX)" || WT_BACKUP=""
          if [ -n "$WT_BACKUP" ]; then
            RESTORE_OK=1
            # Only paths whose backup COMPLETED (mkdir + cp + rm all ok) are recorded and
            # later restored: a cp -a that fails mid-copy can leave a truncated file at
            # $WT_BACKUP/files/<path> while the operator's file in $REPO_ROOT is intact
            # (the rm was skipped), and restoring from that partial backup would clobber
            # the intact file with the truncated one.
            BACKED_UP_PATHS=()
            while IFS= read -r blocked_path; do
              [ -n "$blocked_path" ] || continue
              [ -f "$REPO_ROOT/$blocked_path" ] || continue
              if ! mkdir -p "$WT_BACKUP/files/$(dirname -- "$blocked_path")" 2>>"$MERGE_LOG" ||
                 ! cp -a -- "$REPO_ROOT/$blocked_path" "$WT_BACKUP/files/$blocked_path" 2>>"$MERGE_LOG" ||
                 ! rm -f -- "${REPO_ROOT:?}/${blocked_path:?}" 2>>"$MERGE_LOG"; then
                echo "ticket-run: could not back up $blocked_path; backup kept at $WT_BACKUP" >>"$MERGE_LOG"
                RESTORE_OK=0
              else
                BACKED_UP_PATHS+=("$blocked_path")
              fi
            done <<< "$BLOCKED_UNTRACKED"
            # The retry runs only when every backup completed (RESTORE_OK=1): with a
            # partial backup the operator's file is still in place, so the collision
            # would refuse again anyway — retrying would churn the checkout on a state
            # that cannot land. Every recorded path is restored whether the retry
            # succeeded or not: on success the merged checkout now holds a tracked
            # version at each path, and the operator's copy wins over it (nothing is
            # deleted); on failure the paths were moved aside, so they go back as they
            # were. Only recorded paths restore — a failed backup's (possibly truncated)
            # copy is never written back over the intact operator file.
            if [ "$RESTORE_OK" -eq 1 ]; then
              if live_ff_blocked "$REPO_ROOT"; then
                FF_OUT="$LIVE_FF_HINT"
                printf '%s\n' "$FF_OUT" >>"$MERGE_LOG"
              elif FF_OUT="$(timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" merge --ff-only "$MERGE_SHA" 2>&1)"; then
                :
              else
                printf '%s\n' "$FF_OUT" >>"$MERGE_LOG"
              fi
            fi
            if [ "${#BACKED_UP_PATHS[@]}" -gt 0 ]; then
              while IFS= read -r blocked_path; do
                [ -n "$blocked_path" ] || continue
                [ -f "$WT_BACKUP/files/$blocked_path" ] || continue
                if ! mkdir -p -- "$REPO_ROOT/$(dirname -- "$blocked_path")" 2>>"$MERGE_LOG" ||
                   ! cp -a -- "$WT_BACKUP/files/$blocked_path" "$REPO_ROOT/$blocked_path" 2>>"$MERGE_LOG"; then
                  echo "ticket-run: could not restore $blocked_path after the collision retry; backup kept at $WT_BACKUP" >>"$MERGE_LOG"
                  RESTORE_OK=0
                fi
              done < <(printf '%s\n' "${BACKED_UP_PATHS[@]}")
            fi
            [ "$RESTORE_OK" -eq 1 ] && rm -rf -- "$WT_BACKUP" || true
          fi
        fi
      fi
    elif [ -n "$DEVELOP_IN_WORKTREE" ]; then
      # develop is checked out in SOME worktree but not in repo-root (repo-root is a
      # linked worktree on another branch, or develop lives in a side worktree): an
      # update-ref here would move the ref under that worktree's checkout the same way
      # (ref moved, index and working tree not). Refuse the ref move; the merge commit
      # is already in the object DB and, when pushed, on the remote.
      echo "ticket-run: refs/heads/develop is checked out in another worktree; leaving the ref where it is (merge commit $MERGE_SHA is in the object DB)" >>"$MERGE_LOG"
    else
      # develop is not checked out anywhere: a plain ref move cannot corrupt an index.
      timeout "$TIMEOUT_GIT" git -C "$REPO_ROOT" update-ref refs/heads/develop "$MERGE_SHA" >>"$MERGE_LOG" 2>&1 || true
    fi
  fi
fi
MERGE_ENDED="$(now_iso)"
record_step "merge" "$([ "$merge_ok" -eq 1 ] && echo ok || echo failed)" "${MERGE_SHA:-}" "$MERGE_LOG" "$MERGE_STARTED" "$MERGE_ENDED"
intake_comment "merge" "${MERGE_SHA:0:12}" "$LAST_REVIEW" "-" "-" "-" "ticket"
# Unit 2 (intent-first): record the merge intent on every registered row BEFORE
# the merge commit exists; the receipt lands with the merged terminal below.
# Unit 3: a SUPERSEDED row never takes the merged intent — it was replaced by a repair
# (superseded_by set); its own pipeline ended with the repair.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then
  for _csha in $(node "$COMPLETION_QUEUE_JS" list --task "$FLEET_TASK" 2>/dev/null | node -e '
    let s=""; process.stdin.on("data",(d)=>{s+=d}); process.stdin.on("end",()=>{
      try { for (const r of (JSON.parse(s).rows||[])) if (!r.superseded_by) process.stdout.write(r.commit_sha+"\n"); } catch {}
    });'); do
    completion_transition "$_csha" "merged" --intent
  done
fi

if [ "$merge_ok" -ne 1 ] || [ -z "$MERGE_SHA" ]; then
  # checkout/pull/merge failed (the task names only push_failed for push; a failed
  # merge gets its own terminal so the state file never claims a push problem).
  # Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A: a review-receipt head refusal (the branch
  # moved past the reviewed sha, the receipt sha no longer resolves, or the receipt
  # carries NO usable head_sha — round 2 fail closed) gets its own terminal
  # review_head_moved — the merge log carries the reason, the detail names the
  # receipt sha and the current tip so the ticket line says WHY it blocked.
  # Unit 3: a direct-path merge failure lands on the durable row as merge_failed —
  # intent first, receipt with the merge log. The two ancestry outcomes get their own
  # treatment BEFORE that: already merged closes the row merged (the merge DID happen —
  # the receipt was lost); indeterminate persists blocked (fail closed).
  if [ "$COMPLETION_ENABLED" -eq 1 ]; then
    if [ -n "${MERGE_ALREADY:-}" ]; then
      completion_transition "$HEAD_SHA" "merged" --intent
      completion_transition "$HEAD_SHA" "merged" --receipt-kind merge --receipt-path "$MERGE_LOG" --detail "ancestry: already_merged (${DEST_REF_FULL:-?})"
      completion_set_row "$HEAD_SHA" "$(node -e '
        const [sha, log, dest] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({ merge: { sha, destination: dest, receipt: log }, failure: null }));
      ' "$HEAD_SHA" "$MERGE_LOG" "${DEST_REF_FULL:-}")"
      finish "merged" 0 "$(node -e '
        const [sha, log] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({merge_sha:sha, merge_log:log, reason:"the review sha is already an ancestor of the destination ref; the merge already happened (ancestry check)"}));
      ' "$HEAD_SHA" "$MERGE_LOG")"
    fi
    if [ -n "${MERGE_INDECIDE:-}" ]; then
      completion_failure_row "$HEAD_SHA" merge "ancestry_indeterminate"
      completion_set_row "$HEAD_SHA" "$(node -e '
        const [log] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({ stage: "blocked", failure: { kind: "ancestry_indeterminate", detail: `merge_log=${log}`, retryable: false } }));
      ' "$MERGE_LOG")"
      finish "blocked" 4 "$(node -e '
        const [log] = process.argv.slice(1);
        process.stdout.write(JSON.stringify({detail:{merge_log:log, reason:"the destination ancestry is undecidable; refusing to merge — blocked (fail closed)"}}));
      ' "$MERGE_LOG")"
    fi
    completion_failure_row "$HEAD_SHA" merge "merge_ok=$merge_ok"
    completion_set_row "$HEAD_SHA" "$(node -e '
      const [log] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({ stage: "merge_failed", failure: { kind: "merge", detail: `merge_log=${log}`, retryable: true } }));
    ' "$MERGE_LOG")"
  fi
  if [ -n "${REVIEW_HEAD_MOVER:-}" ]; then
    finish "review_head_moved" 1 "$(node -e '
      const [log, receipt, tip, reason] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({detail:{merge_log:log, review_head_sha:receipt||null, branch_tip:tip||null, reason}}));
    ' "$MERGE_LOG" "${REVIEW_HEAD_SHA_ECHO:-}" "${BRANCH_TIP_SHA:-}" "the review receipt does not pin the branch tip the verdict was given (moved past, unresolvable, or no usable head_sha); refusing to merge")"
  fi
  finish "merge_failed" 1 "$(node -e '
    const [log] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({detail:{merge_log:log}}));
  ' "$MERGE_LOG")"
fi

# ---- step 5: finish the merged run and hand in after live readback ----
# Unit 2: the merged terminal closes every registered row — intent first (done
# above, before the merge commit existed), receipt now with the merge sha.
# Unit 3: a SUPERSEDED row never takes the merged receipt either — it was replaced by
# a repair; the merge receipt rides the rows that were actually merged.
if [ "$COMPLETION_ENABLED" -eq 1 ]; then
  for _csha in $(node "$COMPLETION_QUEUE_JS" list --task "$FLEET_TASK" 2>/dev/null | node -e '
    let s=""; process.stdin.on("data",(d)=>{s+=d}); process.stdin.on("end",()=>{
      try { for (const r of (JSON.parse(s).rows||[])) if (!r.superseded_by) process.stdout.write(r.commit_sha+"\n"); } catch {}
    });'); do
    completion_transition "$_csha" "merged" --receipt-kind merge --receipt-path "$MERGE_LOG"
    completion_set_row "$_csha" "$(node -e '
      const [sha, log] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({ merge: { sha, destination: "develop", receipt: log } }));
    ' "$MERGE_SHA" "$MERGE_LOG")"
  done
fi
finish "merged" 0 "$(node -e '
  const [sha] = process.argv.slice(1);
  process.stdout.write(JSON.stringify({merge_sha:sha}));
' "$MERGE_SHA")"
