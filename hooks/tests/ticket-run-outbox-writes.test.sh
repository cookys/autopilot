#!/usr/bin/env bash
# ticket-run-outbox-writes.test.sh — ticket-run's fleet writes survive a DETACHED run
# (ticket 01M9TH43500T3NVNW7517GKB3V). dispatch-ticket starts ticket-run with setsid, outside
# the seat's process tree, and fleet refuses every write from such a process with
# `refused: seat_mismatch` / `refused: unattributed` — a merged ticket used to end
# evidence_missing and stay `running` forever. The fix routes every ticket-run write through
# scripts/lib/fleet-seat-write.js: direct first, and ONLY a seat-identity refusal parks the
# row in the seat write outbox (scripts/lib/fleet-write-outbox.js) for the seat's next
# FOREGROUND flushSeat — ordered (`after:` chains), never lost, and visible in the --out JSON.
#
# The fake fleet (below) models the hub: reads (`task show`) always answer; writes need the
# seat marker (FLEET_SEAT_MARKER — the stand-in for the seat's own foreground identity) unless
# FAKE_FLEET_MODE=allow; only DELIVERED writes are logged. The show answer is STATE-FAITHFUL:
# the done_when item carries its evidence ref only after an attach row really landed in the
# delivered-write log, so the writeback's re-read sees exactly what the hub sees — while the
# attach is still parked in the outbox the ticket reads bare, and the writeback must judge the
# evidence from the OUTBOX (queued attach = in flight), not from the ticket.
#
# Cases:
#   1. direct    — a run whose writes all land synchronously queues NOTHING (and creates no
#                  outbox dir): direct stays direct, no extra hop.
#   2. queued    — a detached run's writes (stage comments, delivery receipt, writeback,
#                  close) all queue, chained `after` one another; the foreground flush
#                  delivers them in order: attach < writeback < close.
#   3. blocked   — the writeback row refused TERMINALLY during the flush dead-letters, and
#                  the close row behind it is blocked (never sent, traced in dead.jsonl).
#   4. note      — a merged run whose close is still queued says so in the result file
#                  (outbox.note) AND on stderr: 合併了，但單還沒結，排在佇列裡.
#   5. auto-close— the whole flow, then the foreground flush: the ticket IS closed
#                  (`task result <id> done` in the fake fleet's delivered log).
#   5b. product   — close_merged_ticket classifies the REAL merge (stage-event.js
#                  mergedWaitSkipReason): only a test/docs merge auto-closes; a merge
#                  carrying product code is withheld (合併包含產品碼或無法判定變更，單未結)
#                  and no `--waiting-on release:` row is written any more — the close cases
#                  therefore run on TEST-ONLY merges (the fixtures), never a stub answer.
#   6. drainer   — the detached drainer honours `after` on identity-free rows the same way:
#                  delivers behind a delivered head in order, and blocks (traced) behind a
#                  dead one.
# Negative controls (deliberately broken variants shown red):
#   NC1 — queue-on-refusal removed (seatWrite's seat-refusal branch -> if (false)): the
#         auto-close observable flips (the close never reaches fleet).
#   NC2 — `after` protection removed from flushSeat: a non-terminal refusal on the attach
#         row lets the writeback jump the queue (the order assertion flips).
#   NC3 — the classifier forced always-closeable (mergedWaitSkipReason -> 'no_product_files'
#         unconditionally): the 5b withheld observable flips (the product merge closes).
. "$(dirname "$0")/lib.sh"
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# ---- the marker-aware fake fleet (replaces the prelude's plain recorder) ----------------
cat > "$FAKE_FLEET" <<'EOF'
#!/usr/bin/env bash
# reads always answer; writes need the seat marker in `seat` mode; only DELIVERED writes log.
if [ "$1 $2" = "task show" ]; then
  # STATE-FAITHFUL: the done_when item carries a ref only when an attach was really DELIVERED —
  # the delivered-write log is the hub's truth (reads are never logged themselves). Before that
  # first attach lands, every read answers bare, so the writeback's re-read sees exactly what
  # the hub sees and a queued (not yet delivered) attach must be judged from the outbox, not
  # from the ticket.
  # obstest-1224 T2 (rerun): when FAKE_COMMENTS_FILE is set, `task show` answers with the
  # comments ACTUALLY POSTED (one record per `---comment---`-terminated block) — the on-ticket
  # state lib/fleet-task.js writebackVerified's pre-read re-reads before any retry.
  if [ -n "${FAKE_COMMENTS_FILE:-}" ]; then
    FAKE_COMMENTS_FILE="$FAKE_COMMENTS_FILE" node -e '
      const fs = require("fs");
      let raw = "";
      try { raw = fs.readFileSync(process.env.FAKE_COMMENTS_FILE, "utf8"); } catch { /* none yet */ }
      const comments = raw.split("\n---comment---\n").map((t) => t.replace(/\n$/, "")).filter((t) => t.trim());
      process.stdout.write(JSON.stringify({ task_id: "01M9GB2AN9A20M8P01Z64NRXK9", state: "open", revision: "rev-ticketrun", comments: comments.map((text) => ({ text })), done_when_items: [] }));
    '
    exit 0
  fi
  if [ "${FAKE_NO_ITEMS:-0}" = 1 ]; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"done_when_items":[]}'
  # obsfin3-1224: the hub's answer includes what is IN FLIGHT — an attach row parked in the
  # seat's outbox (queued, not yet delivered) already reads as evidence aa (another round's
  # ref, never this run's own commit), so the writeback judges a ref and the close-gap check
  # lets the auto-close fire. FAKE_BARE_UNTIL_ATTACH=1 opts out (the queued-evidence case,
  # whose run legitimately withholds the close on the in-flight item).
  elif [ "${FAKE_BARE_UNTIL_ATTACH:-0}" != 1 ] && [ -n "${AUTOPILOT_STATE_DIR:-}" ] && [ -n "${FLEET_SEAT:-}" ] \
    && grep -q '"task","done-when"' "$AUTOPILOT_STATE_DIR/fleet-write-outbox/$FLEET_SEAT/outbox.jsonl" 2>/dev/null; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"done_when_items":[{"text":"evidence item","evidence":"aa","evidence_by_assignee":true}]}'
  elif grep -q '^task done-when .* attach 1 ' "$FAKE_FLEET_LOG" 2>/dev/null; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"done_when_items":[{"text":"evidence item","evidence":"aa","evidence_by_assignee":true}]}'
  else
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"open","revision":"rev-ticketrun","comments":[],"done_when_items":[{"text":"bare item"}]}'
  fi
  exit 0
fi
# obsfin3-1224: the close-gap check reads `tasks --all --json` — a READ, answered before any
# seat check. Default: only this ticket, no sub-tasks. FAKE_TASKS_FILE serves a custom list;
# FAKE_TASKS_FAIL fails the command; FAKE_TASKS_BADJSON answers unparseable stdout; stderr
# carries a warning line on every answer (only stdout may be parsed).
if [ "$1" = "tasks" ]; then
  printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
  printf 'warning: fake fleet tasks noise\n' >&2
  if [ -n "${FAKE_TASKS_FAIL:-}" ]; then exit 1; fi
  if [ -n "${FAKE_TASKS_BADJSON:-}" ]; then printf '%s\n' 'not json at all'; exit 0; fi
  if [ -n "${FAKE_TASKS_FILE:-}" ]; then cat "$FAKE_TASKS_FILE"; exit 0; fi
  printf '%s\n' '[{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","parent_task_id":null,"parent_id":null}]'
  exit 0
fi
# T3 (obsfold-1224): a NON-seat refusal on the writeback comment. It must precede the seat
# check: seatWrite sees a refusal that is NOT seat_mismatch/unattributed and returns
# ok:false — nothing is queued, the caller reports the fleet reason.
if [ -n "${FAKE_REFUSE_WRITEBACK_SECRET:-}" ] && [ "$2" = "comment" ] && printf '%s' "$4" | grep -q '^\[writeback\]'; then
  printf 'refused: secret_detected: comment matched credential pattern long_hex_run\n' >&2
  exit 1
fi
case "${FAKE_FLEET_MODE:-seat}" in
  seat)
    if [ -z "${FLEET_SEAT_MARKER:-}" ]; then
      printf 'refused: seat_mismatch (detached run has no seat identity)\n' >&2
      exit 1
    fi
    ;;
esac
# M1 (obsfold-1224): the REAL fleet refuses any task write whose text carries a 32+ hex run
# (secret_detected / long_hex_run). Model that rule for the update/progress/result/comment
# rows; `task done-when ... attach` is exempt — the evidence attach must carry the FULL
# commit sha. Guarded writes are marked writes: in detached mode the seat check above has
# already refused (and the run queued), so this fires on the flush's delivery attempt.
if [ -n "${FAKE_FLEET_HEX_GUARD:-}" ] && [ "$1" = "task" ]; then
  case "$2" in
    update|progress|result|comment)
      if printf '%s\n' "$*" | grep -qE '[0-9a-fA-F]{32,}'; then
        printf 'refused: secret_detected: comment matched credential pattern long_hex_run\n' >&2
        exit 1
      fi
      ;;
  esac
fi
# a MARKED attach refused once with a NON-terminal refusal: the row is kept and rows behind
# it must wait for it when they carry `after` (order case).
if [ -n "${FAKE_FLEET_FAIL_ONCE_ATTACH:-}" ] && [ "$1 $2" = "task done-when" ] && [ ! -f "$FAKE_FLEET_FAIL_STAMP" ]; then
  mkdir -p "$(dirname "$FAKE_FLEET_FAIL_STAMP")"
  : > "$FAKE_FLEET_FAIL_STAMP"
  printf 'refused: busy\n' >&2
  exit 1
fi
# the writeback comment refused TERMINALLY during a flush: dead-letters at once; the close
# row behind it must be blocked, never sent.
if [ -n "${FAKE_REFUSE_WRITEBACK_TERMINAL:-}" ] && [ "$2" = "comment" ] && printf '%s' "$4" | grep -q '^\[writeback\]'; then
  printf 'refused: task_terminal\n' >&2
  exit 1
fi
# obsfin2-1224: the CLOSE refused with a GENERAL reason (not a seat identity, not
# blocked_after) — close_merged_ticket must report this reason verbatim. Default off.
if [ -n "${FAKE_REFUSE_CLOSE_GENERAL:-}" ] && [ "$1 $2" = "task result" ] && [ "$4" = "done" ]; then
  printf 'refused: close_rejected_by_hub\n' >&2
  exit 1
fi
# the attach refused with done_when_evidence_exists: the evidence is ALREADY on the ticket —
# the row must be recorded done (as good as delivered), never dead, and the rows behind it
# must proceed.
if [ -n "${FAKE_REFUSE_ATTACH_EVIDENCE_EXISTS:-}" ] && [ "$1 $2" = "task done-when" ] && [ "$4" = "attach" ]; then
  printf 'refused: done_when_evidence_exists (item already has evidence)\n' >&2
  exit 1
fi
# the attach refused with done_when_cmd_evidence_requester_only: a TERMINAL refusal — the row
# dead-letters at once (traced with the reason) and the rows behind it are blocked.
if [ -n "${FAKE_REFUSE_ATTACH_REQUESTER_ONLY:-}" ] && [ "$1 $2" = "task done-when" ] && [ "$4" = "attach" ]; then
  printf 'refused: done_when_cmd_evidence_requester_only\n' >&2
  exit 1
fi
# the first event emit refused terminally (drainer blocked-row case).
if [ -n "${FAKE_REFUSE_FIRST_EVENT:-}" ] && [ "$1 $2" = "event emit" ] && [ ! -f "$FAKE_FLEET_FAIL_STAMP" ]; then
  mkdir -p "$(dirname "$FAKE_FLEET_FAIL_STAMP")"
  : > "$FAKE_FLEET_FAIL_STAMP"
  printf 'refused: task_terminal\n' >&2
  exit 1
fi
# obstest-1224 T2 (rerun): record the posted comment body so `task show` can read it back —
# only DELIVERED comments (this sits after every refusal branch above).
if [ -n "${FAKE_COMMENTS_FILE:-}" ] && [ "$1 $2" = "task comment" ]; then
  printf '%s\n---comment---\n' "$4" >> "$FAKE_COMMENTS_FILE"
fi
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
exit 0
EOF
chmod +x "$FAKE_FLEET"

# ---- the fake implementer commits a TEST file (the close-rule fixture) ------------------
# close_merged_ticket runs the REAL merge classifier (stage-event.js mergedWaitSkipReason)
# on this run's merge: only a merge whose every file is test/docs answers no_product_files
# and lets the close fire. The prelude fake commits impl.txt at the repo root — a PRODUCT
# path — which would withhold every close. This suite replaces the fake with the same
# committed/changing contract (round 2 appends, so a second dispatch still commits), but
# the commit touches hooks/tests/ (a test path); the product-merge cases (5b, 10,
# NC-waitclose) get their product file from make_repo's b.txt instead. Each case merges at
# most once in its own repo, so the prior-merge ancestor check never leaks between cases.
cat > "$FAKE_HETERO" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_ARGS_FILE"
printf '%s\n' "${AUTOPILOT_HETERO_REUSE_BRANCH:-unset}" >> "$TICKET_RUN_FAKE_ARGS_FILE.reuse"
MODE="$(cat "$TICKET_RUN_FAKE_MODE_DIR/hetero" 2>/dev/null || echo committed)"
case "$MODE" in
  committed|changing)
    cd "$TICKET_RUN_REPO" || exit 1
    git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
    _het_n="$(grep -c -- '--prompt-file' "$TICKET_RUN_FAKE_ARGS_FILE" 2>/dev/null || echo 0)"
    if [ "$MODE" = changing ] || [ "$_het_n" -ge 2 ]; then
      printf '%s\n' impl >> hooks/tests/fixture-impl.test.sh
    else
      printf '%s\n' impl > hooks/tests/fixture-impl.test.sh
    fi
    git add hooks/tests/fixture-impl.test.sh
    git commit -qm "impl: $TICKET_RUN_FLEET"
    SHA="$(git rev-parse HEAD)"
    printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
    exit 0 ;;
  *)
    printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"already_equivalent","commit":null}\n'
    exit 0 ;;
esac
EOF

# ---- helpers ------------------------------------------------------------------------------
CASE_STATE=""   # per-case sandbox state dir (holds the seat's outbox)
case_env() { # <case> — a fresh state dir + seat for one case
  CASE_STATE="$TEST_TMP/state-$1"
  mkdir -p "$CASE_STATE"
  export AUTOPILOT_STATE_DIR="$CASE_STATE"
  export FLEET_SEAT="seat-$1"
}
flush_seat() { # — one foreground flushSeat for the current case's seat; prints the result JSON
  # FLEET_SEAT_MARKER: the flush runs in the seat's own foreground process — the marker is
  # what the fake fleet accepts as that identity.
  FLEET_SEAT_MARKER=1 node -e '
    const o = require(process.argv[1]);
    process.stdout.write(JSON.stringify(o.flushSeat(process.env, { maxRows: 20, budgetMs: 30000 })) + "\n");
  ' "${FLUSH_LIB:-$REPO_ROOT/scripts/lib/fleet-write-outbox.js}"
}
drain_seat() { # — a foreground pass of the detached drainer (exits when nothing identity-free remains)
  node "$REPO_ROOT/scripts/fleet-outbox-drain.js"
}
state_field() { # <out file> <key> — one top-level field of the result JSON
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const v = j[process.argv[2]];
    process.stdout.write(v == null ? "" : (typeof v === "string" ? v : JSON.stringify(v)));
  ' "$1" "$2"
}
outbox_field() { # <out file> <node expr over the outbox object> — one field of the result's outbox
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const fn = eval("(" + process.argv[2] + ")");
    process.stdout.write(String(fn(j.outbox || {})));
  ' "$1" "$2"
}
wb_field() { # <out file> <node expr over the writeback record> — one field of the result's writeback
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const fn = eval("(" + process.argv[2] + ")");
    process.stdout.write(String(fn(j.writeback || {})));
  ' "$1" "$2"
}
log_index() { # <needle> — 1-based first delivered line containing <needle>, 0 when absent
  local i=0 line
  while IFS= read -r line; do
    i=$((i + 1))
    case "$line" in *"$1"*) printf '%s' "$i"; return 0 ;; esac
  done < "$FAKE_FLEET_LOG"
  printf '0'
}
chain_verdict() { # <out file> [last purpose, default close] — the queued purposes + the after-chain in one verdict string
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const q = (j.outbox && j.outbox.queued) || [];
    const by = {};
    for (const r of q) by[r.purpose] = r;
    const last = process.argv[2] || "close";
    const needs = ["intake:gate", "intake:merge", "intake:handin", "stage_event", "delivery_receipt", "writeback", last];
    const missing = needs.filter((p) => !by[p]);
    if (missing.length) { process.stdout.write("missing:" + missing.join(",")); process.exit(0); }
    const ok = by["writeback"].after === by["delivery_receipt"].id && by[last].after === by["writeback"].id;
    process.stdout.write(ok ? "chain-ok" : "chain-broken");
  ' "$1" "${2:-}"
}
product_fixture() { # <name> — a repo whose run merges PRODUCT CODE (make_repo's b.txt): the close is withheld
  make_repo "$1"
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'ship\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
}
merged_fixture() { # <name> — a repo whose run merges TEST/DOCS ONLY: the real classifier must call it closeable
  product_fixture "$1"
  # Replace make_repo's product branch commit (b.txt) with a test-file change. The merge
  # then brings hooks/tests/fixture.test.sh + the fake hetero's hooks/tests/fixture-impl.test.sh —
  # every file test/docs, mergedWaitSkipReason answers no_product_files, the close fires.
  git -C "$WORK" checkout -q -B feat/ticket develop
  printf 'feature\n' > "$WORK/hooks/tests/fixture.test.sh"
  git -C "$WORK" add hooks/tests/fixture.test.sh
  git -C "$WORK" commit -qm feature
  git -C "$WORK" checkout -q develop
}

# sha_of <row line> — the FULL hex run of a stage row ([stage:merged] <hex>) or a close row
# (sha=<hex>). The ONE extractor for every sha assertion below (the hexguard formal asserts,
# NC-sha, NC-20hex): the sed style used to be repeated at each site, and a copy pinned at
# exactly {16} silently truncated a longer sha into a green — an extraction that returns the
# whole run is what keeps NC-20hex red.
sha_of() {
  printf '%s' "$1" | sed -nE 's/.*\[stage:merged\] ([0-9a-f]+).*/\1/p; s/.* sha=([0-9a-f]+).*/\1/p'
}

# A full-visibility mirror of the repo for a mutant: the mutant must be visible to EVERY entry
# (the seam, lib/fleet-task's comment, stage-event, attach-receipt), so the sandbox mirrors the
# whole scripts tree (symlinks, `cp -rs`) with the sibling top-level dirs linked in for the
# `../src` require escapes, and the mutant replaces one file in the mirror.
nc_sandbox() { # <dir> — a full-visibility mirror of the repo for a mutant
  mkdir -p "$1"
  for __e in "$REPO_ROOT"/*; do
    case "$(basename "$__e")" in scripts) continue ;; esac # cp -rs creates the scripts mirror itself
    ln -sfn "$__e" "$1/$(basename "$__e")"
  done
  cp -rs "$REPO_ROOT/scripts" "$1/scripts"
  # scripts/lib as REAL copies: node resolves requires through realpaths, so a symlinked lib
  # would load the REAL fleet-seat-write.js and hide the mutant from lib/fleet-task and
  # stage-event; with real copies every lib cross-require lands in the mirror.
  rm -rf "$1/scripts/lib"
  cp -r "$REPO_ROOT/scripts/lib" "$1/scripts/lib"
  # attach-receipt.js resolves its lib requires via __dirname — a real copy for the same reason.
  rm -f "$1/scripts/attach-receipt.js"
  cp "$REPO_ROOT/scripts/attach-receipt.js" "$1/scripts/attach-receipt.js"
}

# A stage-event stub that emits the [stage:merged] line through the SAME seat-write entry the
# real one uses (a detached run still queues its stage_event row, so the chain and the
# queued-purpose assertions stay intact). It no longer shapes the close decision: the product
# reads the answer of the REAL classifier (close_merged_ticket -> stage-event.js
# mergedWaitSkipReason on this run's merge), never the stage-event's skip reason. What makes
# a close case closeable is the FIXTURE — merged_fixture's test-only merge; the product-merge
# cases (5b, 10, NC-waitclose) run the real stage-event or a failing one instead.
NO_WAIT_STAGE_EVENT="$TEST_TMP/stage-event-no-wait.js"
cat > "$NO_WAIT_STAGE_EVENT" <<EOF
'use strict';
const seatWrite = require(process.env.AUTOPILOT_FLEET_SEAT_WRITE_JS || '$REPO_ROOT/scripts/lib/fleet-seat-write.js');
module.exports = {
  emitStage({ taskId, stage, sha, detail } = {}) {
    if (!taskId || !stage || !sha) return { ok: true, skipped: 'incomplete' };
    const r = seatWrite.seatWrite({ argv: ['task', 'update', taskId, '[stage:' + stage + '] ' + (detail == null || detail === '' ? sha : detail)], purpose: 'stage_event', timeoutMs: 15000 });
    // skipped: no_product_files — emit_merged_stage_event reads this as "the wait was
    // deliberately not written (pure test/docs merge)" and lets the close fire.
    return r.ok ? { ok: true, skipped: 'no_product_files' } : { ok: false, error: r.error };
  },
};
EOF

# ---- 1. direct: a run whose writes land synchronously queues nothing ----------------------
case_env direct
merged_fixture direct
STATE="$TEST_TMP/state-direct.json"
FAKE_FLEET_MODE=allow AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "direct: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "direct: terminal merged"
assert_eq "[]" "$(outbox_field "$STATE" "o => JSON.stringify(o.queued || null)")" "direct: no row queued"
assert_eq "direct" "$(outbox_field "$STATE" "o => o.close")" "direct: the close was sent synchronously"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "direct: the close reached fleet"
assert_file_absent "$CASE_STATE/fleet-write-outbox" "direct: no outbox dir is created for a direct-only run"

# ---- 2. queued: a detached run parks every write; the foreground flush delivers in order ---
case_env queued
merged_fixture queued
STATE="$TEST_TMP/state-queued.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "queued: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "queued: terminal merged"
assert_eq "queued" "$(outbox_field "$STATE" "o => o.close")" "queued: the close is parked, not sent"
assert_eq "chain-ok" "$(chain_verdict "$STATE")" "queued: every purpose row present, after-chain intact"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "queued: nothing delivered before the flush"
# the seat's foreground flush, in two passes: the first refused ONCE on the attach
# (non-terminal), so the after-chain must hold the writeback and the close back.
FAKE_FLEET_FAIL_ONCE_ATTACH=1 FAKE_FLEET_FAIL_STAMP="$TEST_TMP/attach-failed-once" flush_seat >/dev/null
flush_seat >/dev/null
attach_at="$(log_index "task done-when $FLEET_ID attach")"
writeback_at="$(log_index "[writeback]")"
close_at="$(log_index "task result $FLEET_ID done")"
assert_neq "0" "$attach_at" "queued: the attach was delivered by the flush"
assert_neq "0" "$writeback_at" "queued: the writeback was delivered by the flush"
assert_neq "0" "$close_at" "queued: the close was delivered by the flush"
[ "$attach_at" -lt "$writeback_at" ] && [ "$writeback_at" -lt "$close_at" ] \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
  || fail "queued: delivery order is attach < writeback < close (attach@$attach_at writeback@$writeback_at close@$close_at)"

# ---- 2b. queued evidence: an attach parked in the outbox is evidence in flight, not missing --
# The hub answers bare (the attach is NOT delivered yet — FAKE_BARE_UNTIL_ATTACH opts this
# case out of the default in-flight-aware answer), so the writeback must judge the
# OUTBOX: the queued attach marks its done_when item queued, the run stays success, and the
# handin/close rows still chain behind the attach row. obsfin3-1224: an item whose only
# evidence is this run's in-flight attach is exactly what the close-gap check withholds on —
# the run leaves NO close row; the chain's last row is the close_note comment (after = the
# writeback row), and the result file records the withheld close with the gap.
case_env queuedevid
merged_fixture queuedevid
STATE="$TEST_TMP/state-queuedevid.json"
FAKE_BARE_UNTIL_ATTACH=1 AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "queued-evidence: run exits 0"
assert_eq "success" "$(wb_field "$STATE" "w => w.verdict")" "queued-evidence: the writeback verdict is success, not evidence_missing"
assert_eq "true" "$(wb_field "$STATE" "w => String((w.done_when || []).some(e => e.queued === true && e.ref === null))")" "queued-evidence: the result file marks the bare item as queued"
assert_eq "chain-ok" "$(chain_verdict "$STATE" close_note)" "queued-evidence: handin (delivery_receipt) and the close_note chain after the attach"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "queued-evidence: the close is withheld — an in-flight item is not acceptance"
flush_seat >/dev/null
assert_neq "0" "$(log_index "已合併，還差：驗收條件 1「bare item」")" "queued-evidence: the close_note comment names the queued item"

# ---- 3. blocked: the writeback row dies terminally, the close row behind it is blocked -----
case_env blocked
merged_fixture blocked
STATE="$TEST_TMP/state-blocked.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "blocked: run exits 0"
CLOSE_ROW="$(outbox_field "$STATE" "o => { const q = o.queued || []; const w = q.find(r => r.purpose === 'writeback'); const c = q.find(r => r.purpose === 'close'); return w && c && c.after === w.id ? 'linked' : 'unlinked'; }")"
assert_eq "linked" "$CLOSE_ROW" "blocked: the close row waits for the writeback row in the result file"
FAKE_REFUSE_WRITEBACK_TERMINAL=1 flush_seat >/dev/null
assert_eq "0" "$(log_index "[writeback]")" "blocked: the writeback row never delivered"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "blocked: the close row never delivered"
DEAD_FILE="$CASE_STATE/fleet-write-outbox/seat-blocked/dead.jsonl"
assert_file_exists "$DEAD_FILE" "blocked: the dead journal carries the trace"
assert_contains "$(cat "$DEAD_FILE")" "task_terminal" "blocked: the writeback row dead-lettered on the terminal refusal"
assert_contains "$(cat "$DEAD_FILE")" "blocked_after:" "blocked: the close row is recorded as blocked behind it"

# ---- 3b. evidence-exists: an attach refused done_when_evidence_exists is as good as delivered
case_env evexists
merged_fixture evexists
STATE="$TEST_TMP/state-evexists.json"
run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "evidence-exists: run exits 0"
FAKE_REFUSE_ATTACH_EVIDENCE_EXISTS=1 flush_seat >/dev/null
assert_neq "0" "$(log_index "[writeback]")" "evidence-exists: the rows behind the attach still delivered"
assert_eq "" "$(cat "$CASE_STATE/fleet-write-outbox/seat-evexists/outbox.jsonl" 2>/dev/null)" "evidence-exists: the attach row is resolved, not stuck pending"
assert_file_absent "$CASE_STATE/fleet-write-outbox/seat-evexists/dead.jsonl" "evidence-exists: no dead trace — the refusal is not a failure"

# ---- 3c. requester-only: done_when_cmd_evidence_requester_only is a TERMINAL refusal ---------
case_env reqonly
merged_fixture reqonly
STATE="$TEST_TMP/state-reqonly.json"
run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "requester-only: run exits 0"
FAKE_REFUSE_ATTACH_REQUESTER_ONLY=1 flush_seat >/dev/null
assert_eq "0" "$(log_index "[writeback]")" "requester-only: the writeback row behind the dead attach is never delivered"
DEAD_FILE="$CASE_STATE/fleet-write-outbox/seat-reqonly/dead.jsonl"
assert_file_exists "$DEAD_FILE" "requester-only: the dead journal carries the trace"
assert_contains "$(cat "$DEAD_FILE")" "done_when_cmd_evidence_requester_only" "requester-only: the attach row dead-lettered with its reason"
assert_contains "$(cat "$DEAD_FILE")" "blocked_after:" "requester-only: the row chained behind is recorded as blocked"

# ---- 4. note: merged but the close still queued — the result file and stderr say so --------
case_env note
merged_fixture note
STATE="$TEST_TMP/state-note.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "note: run exits 0 (neither a success claim nor a failure)"
assert_eq "queued" "$(outbox_field "$STATE" "o => o.close")" "note: the close is still parked"
assert_eq "合併了，但單還沒結，排在佇列裡" "$(outbox_field "$STATE" "o => o.note || ''")" "note: the result file carries the sentence"
assert_contains "$TICKET_ERR" "合併了，但單還沒結，排在佇列裡" "note: stderr carries the sentence"

# ---- 5. auto-close: the whole flow, then the foreground flush — the ticket IS closed --------
# The test-only merge (merged_fixture) is what the real classifier calls closeable: the run
# queues every write including the close, and the foreground flush delivers them.
case_env autoclose
merged_fixture autoclose
STATE="$TEST_TMP/state-autoclose.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "auto-close: run exits 0"
flush_seat >/dev/null
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "auto-close: the flush closed the ticket (task result done in the fleet record)"

# ---- 5b. product merge: a run whose merge carries PRODUCT code does NOT close ---------------
# close_merged_ticket classifies THIS run's merge (stage-event.js mergedWaitSkipReason): only
# a test/docs merge auto-closes. The merge here brings make_repo's b.txt — a product file — so
# the close is withheld and stderr says so. The product writes no typed release wait any more
# (the merged stage event is the [stage:merged] line only), so no `--waiting-on release:` row
# exists before or after the flush; the ticket stays open for the readback era's successor.
case_env waitrelease
product_fixture waitrelease
STATE="$TEST_TMP/state-waitrelease.json"
run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "online-wait: run exits 0"
assert_eq "withheld" "$(outbox_field "$STATE" "o => o.close")" "online-wait: the close is withheld (neither queued nor sent)"
assert_contains "$TICKET_ERR" "合併包含產品碼或無法判定變更，單未結" "online-wait: stderr names the product-code withholding"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "online-wait: nothing closed the ticket"
assert_eq "0" "$(log_index '--waiting-on release:')" "online-wait: the merge wrote no --waiting-on release: row"
flush_seat >/dev/null
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "online-wait: still not closed after the flush"
assert_eq "0" "$(log_index '--waiting-on release:')" "online-wait: the flush delivered no --waiting-on release: row either"

# ---- NC (online-wait): the classifier forced always-closeable -> the withheld close fires (red)
# The SAME product-code merge as 5b, run by a sandbox ticket-run whose stage-event classifier
# (mergedWaitSkipReason) is mutated to answer no_product_files UNCONDITIONALLY: the close is
# queued and delivered — exactly the observable flip 5b's withheld assertions must catch.
NCWAIT_DIR="$TEST_TMP/nc-waitclose"
nc_sandbox "$NCWAIT_DIR"
rm -f "$NCWAIT_DIR/scripts/lib/stage-event.js" # the mirror symlink resolves to the source: sed_mutant refuses same-file
sed_mutant "$REPO_ROOT/scripts/lib/stage-event.js" "$NCWAIT_DIR/scripts/lib/stage-event.js" \
  "s/return files.every((f) => !productish(f)) ? 'no_product_files' : '';/return 'no_product_files';/"
NCWAIT_SCRIPT_SAVE="$SCRIPT"
SCRIPT="$NCWAIT_DIR/scripts/ticket-run.sh"
case_env ncwaitclose
product_fixture ncwaitclose
STATE="$TEST_TMP/state-ncwaitclose.json"
run_ticket "$WORK" "$STATE"
SCRIPT="$NCWAIT_SCRIPT_SAVE"
assert_eq "0" "$TICKET_RC" "NC-waitclose: the mutant run still exits 0"
assert_eq "queued" "$(outbox_field "$STATE" "o => o.close")" "NC-waitclose (red): with the classifier forced closeable, the product-code merge's close is parked — 5b's withheld assertion flips"
flush_seat >/dev/null
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC-waitclose (red): the close delivers — 5b's no-close assertion flips"

# ---- NC1: queue-on-refusal removed -> the auto-close observable flips (red) ----------------
NC1_DIR="$TEST_TMP/nc1"
nc_sandbox "$NC1_DIR"
rm -f "$NC1_DIR/scripts/lib/fleet-seat-write.js" # the mirror symlink resolves to the source: sed_mutant refuses same-file
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$NC1_DIR/scripts/lib/fleet-seat-write.js" \
  's/if (SEAT_REFUSAL_RE.test(stderr)) {/if (false) {/'
case_env nc1run
merged_fixture nc1run
STATE="$TEST_TMP/state-nc1.json"
AUTOPILOT_FLEET_SEAT_WRITE_JS="$NC1_DIR/scripts/lib/fleet-seat-write.js" \
AUTOPILOT_FLEET_TASK_JS="$NC1_DIR/scripts/lib/fleet-task.js" \
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" \
AUTOPILOT_ATTACH_RECEIPT_JS="$NC1_DIR/scripts/attach-receipt.js" \
  run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "NC1: the mutated run still exits 0 (writes lost silently, as before the fix)"
# NO flush before this: with the queue segment removed NOTHING is parked (the outbox stays
# empty), while the fixed lib parks stage comments, attach, writeback and close. The delivery
# assert below stays true both ways without a flush (nothing delivers pre-flush) — this
# result-file assert is what actually bites.
assert_eq "0" "$(outbox_field "$STATE" "o => (o.queued || []).length")" "NC1 (red): with queue-on-refusal removed, no row is parked in the outbox"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "NC1 (red): with queue-on-refusal removed, the close never reaches fleet"

# ---- 6. drainer: identity-free rows honour `after` the same way ----------------------------
case_env drainok
merged_fixture drainok
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const a = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "one"] }, { env: process.env });
  const b = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "two"], after: a.id }, { env: process.env });
  if (!a.ok || !b.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 drain_seat >/dev/null
drain_one_at="$(log_index "event emit one")"
drain_two_at="$(log_index "event emit two")"
assert_neq "0" "$drain_one_at" "drainer: the head row delivered"
assert_neq "0" "$drain_two_at" "drainer: the after row delivered"
[ "$drain_one_at" -lt "$drain_two_at" ] \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
  || fail "drainer: order one < two (one@$drain_one_at two@$drain_two_at)"

case_env drainblocked
merged_fixture drainblocked
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 FAKE_REFUSE_FIRST_EVENT=1 FAKE_FLEET_FAIL_STAMP="$TEST_TMP/event-failed-once" node -e '
  const o = require(process.argv[1]);
  const a = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "head"] }, { env: process.env });
  const b = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "behind"], after: a.id }, { env: process.env });
  if (!a.ok || !b.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 FAKE_REFUSE_FIRST_EVENT=1 FAKE_FLEET_FAIL_STAMP="$TEST_TMP/event-failed-once" drain_seat >/dev/null
assert_eq "0" "$(log_index "event emit behind")" "drainer blocked: the row behind a dead head is never sent"
assert_contains "$(cat "$CASE_STATE/fleet-write-outbox/seat-drainblocked/dead.jsonl")" "blocked_after:" "drainer blocked: the blocked row is traced"

# ---- 6b. compact: a row chained to a delivered-then-compacted predecessor still delivers -----
# The first drain delivers the head and compacts (the outbox emptied, so compact wipes the done
# journal too); the dependent row is enqueued AFTER that — its predecessor exists only as
# "delivered and compacted away", which must read ok, not pending forever.
case_env draincompact
merged_fixture draincompact
HEAD_ID="$(FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const a = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "head-compact"] }, { env: process.env });
  if (!a.ok) process.exit(1);
  process.stdout.write(a.id);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js")"
export HEAD_ID
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 drain_seat >/dev/null
assert_eq "" "$(cat "$CASE_STATE/fleet-write-outbox/seat-draincompact/done.jsonl" 2>/dev/null)" "compact: the first drain delivered the head and wiped the done journal (precondition)"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const b = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["event", "emit", "behind-compact"], after: process.env.HEAD_ID }, { env: process.env });
  if (!b.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" AUTOPILOT_WRITE_OUTBOX_KICK=0 drain_seat >/dev/null
assert_neq "0" "$(log_index "event emit behind-compact")" "compact: a row chained to a delivered+compacted predecessor still delivers"

# ---- NC2: `after` protection removed from flushSeat -> the order observable flips (red) ----
NC2_DIR="$TEST_TMP/nc2"
nc_sandbox "$NC2_DIR"
rm -f "$NC2_DIR/scripts/lib/fleet-write-outbox.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-write-outbox.js" "$NC2_DIR/scripts/lib/fleet-write-outbox.js" \
  's/if (r.after) {/if (false \&\& r.after) {/'
case_env nc2run
merged_fixture nc2run
STATE="$TEST_TMP/state-nc2.json"
run_ticket "$WORK" "$STATE"
# flush 1 refuses the attach once (non-terminal): without the after guard the mutant lets the
# writeback and the close jump the parked attach; flush 2 then delivers the attach last.
FAKE_FLEET_FAIL_ONCE_ATTACH=1 FAKE_FLEET_FAIL_STAMP="$TEST_TMP/nc2-attach-failed-once" FLUSH_LIB="$NC2_DIR/scripts/lib/fleet-write-outbox.js" flush_seat >/dev/null
flush_seat >/dev/null
nc2_attach="$(log_index "task done-when $FLEET_ID attach")"
nc2_writeback="$(log_index "[writeback]")"
# Positions first, order second (obstest-1224 item 4): a row that was NEVER SENT sits at 0 and
# would read as "before" any delivered row — the reorder observable needs BOTH rows delivered.
assert_neq "0" "$nc2_attach" "NC2: the attach delivered (on the second flush) — 0 would mean never sent, not reordered"
assert_neq "0" "$nc2_writeback" "NC2: the writeback delivered (on the first flush) — 0 would mean never sent, not reordered"
[ "$nc2_attach" -gt "$nc2_writeback" ] \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
  || fail "NC2 (red): without the after guard the writeback still waits for the attach"

# ---- 7. hexguard: queued rows carry NO 32+ hex run (obsfold-1224 T1/T2/M1) ------------------
# The fake fleet now enforces the real rule (any 32+ hex run in an update/progress/result/
# comment text = secret_detected refusal). A detached run whose merge sha is a 40-hex must
# still deliver EVERY row: the seat-write entry shortens the text args BEFORE the queue
# decision (M1), so the stored row and the flushed argv are both clean, the `after` chain is
# never stuck behind a refused row (M1), and the delivered writeback key is the shortened one
# (T2). The done-when attach keeps its FULL commit sha (the one exempt arg).
case_env hexguard
merged_fixture hexguard
STATE="$TEST_TMP/state-hexguard.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" FAKE_FLEET_HEX_GUARD=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "hexguard: merged run exits 0"
assert_eq "merged" "$(state_field "$STATE" terminal)" "hexguard: terminal merged"
# The expected short sha comes from the test's OWN git lookup (the merge commit is develop's
# tip after the run), never from the output under test — obstest-1224 item 3.
EXPECTED_MERGE_SHA16="$(git -C "$WORK" rev-parse develop 2>/dev/null)"
EXPECTED_MERGE_SHA16="${EXPECTED_MERGE_SHA16:0:16}"
assert_file_exists "$CASE_STATE/fleet-write-outbox/seat-hexguard/outbox.jsonl" "hexguard: rows were queued"
HEX_LONG="$(grep -v '"task","done-when"' "$CASE_STATE/fleet-write-outbox/seat-hexguard/outbox.jsonl" | grep -cE '[0-9a-fA-F]{32,}' || true)"
assert_eq "0" "$HEX_LONG" "hexguard (T1): no stored argv carries a 32+ hex run — shortened before enqueue, the 10-min dedupe hash runs on the shortened content (the done-when attach legitimately keeps its full sha)"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
assert_neq "0" "$(log_index '[stage:merged]')" "hexguard (M1): the [stage:merged] row delivered — its sha was shortened"
assert_neq "0" "$(log_index '[writeback]')" "hexguard (M1): the writeback row delivered"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "hexguard (M1): the close row delivered — nothing stuck behind a refused row"
STAGE_LINE="$(grep '\[stage:merged\]' "$FAKE_FLEET_LOG" | head -1)"
# obsfin-1224: extract the FULL hex run, then compare it to the expected 16 — an extraction
# pinned at exactly {16} would silently truncate a longer sha and the equality could never
# detect a row whose sha carries extra hex (the NC-20hex case below is red on purpose).
STAGE_SHA="$(sha_of "$STAGE_LINE")"
assert_eq "$EXPECTED_MERGE_SHA16" "$STAGE_SHA" "hexguard (M1): the stage row's sha field EQUALS the merge sha the test itself looked up from git (shortened)"
CLOSE_LINE="$(grep "task result $FLEET_ID done" "$FAKE_FLEET_LOG" | head -1)"
CLOSE_SHA="$(sha_of "$CLOSE_LINE")"
assert_eq "$EXPECTED_MERGE_SHA16" "$CLOSE_SHA" "hexguard (M1): the close row's sha field equals the same git-derived expected short sha"
assert_neq "0" "$(log_index 'task done-when')" "hexguard (M1): the attach row delivered"
ATTACH_LINE="$(grep 'task done-when' "$FAKE_FLEET_LOG" | grep ' attach ' | head -1)"
assert_neq "0" "$(printf '%s' "$ATTACH_LINE" | grep -cE '[0-9a-f]{40}')" "hexguard (M1): the attach row keeps the FULL 40-hex commit"
# T3: the delivered writeback body carries the merge=/tests=/review= fields, the merge sha
# already shortened (16 hex) — the queue path must not lose the mainline body composition.
WB_BODY="$(grep -A9 '\[writeback\] key=' "$FAKE_FLEET_LOG" || true)"
assert_contains "$WB_BODY" "merge=" "hexguard (T3): the queued writeback body carries merge="
assert_contains "$WB_BODY" "tests=ok" "hexguard (T3): the queued writeback body carries tests="
assert_contains "$WB_BODY" "review=" "hexguard (T3): the queued writeback body carries review="
assert_eq "1" "$(printf '%s\n' "$WB_BODY" | grep -cE '^merge=[0-9a-f]{16}$')" "hexguard (T3): merge= carries the short (16-char) sha"
# T2: the delivered comment's first line IS the lib's shortened key, byte for byte — the FULL
# first line (everything after `task comment <id> ` on the delivered row), not a prefix of it:
# any extra character appended to the key line must fail this equality (obstest-1224 item 1).
WB_FIRST_LINE="$(grep "^task comment $FLEET_ID \[writeback\] key=" "$FAKE_FLEET_LOG" | head -1 | sed "s/^task comment $FLEET_ID //")"
WB_RUNID="$(wb_field "$STATE" "w => w.run_id")"
WB_VER="$(wb_field "$STATE" "w => w.version || ''")"
T2_KEY_EXPECTED="$(WB_RUNID="$WB_RUNID" WB_VER="$WB_VER" FLEET_ID="$FLEET_ID" \
FLEET_TASK_LIB="$REPO_ROOT/scripts/lib/fleet-task.js" node -e '
  const ft = require(process.env.FLEET_TASK_LIB);
  process.stdout.write(ft.writebackKey(process.env.WB_RUNID, process.env.FLEET_ID, process.env.WB_VER));
')"
assert_eq "$T2_KEY_EXPECTED" "$WB_FIRST_LINE" "hexguard (T2): the delivered comment's FULL first line equals the lib's shortened writebackKey, byte for byte"
assert_eq "0" "$(printf '%s' "$WB_FIRST_LINE" | grep -cE '[0-9a-fA-F]{32}')" "hexguard (T2): the delivered key carries no 32+ hex run"

# ---- 7b. T2 rerun: a writeback whose key is ALREADY on the ticket posts no second comment ---
# lib/fleet-task.js writebackVerified reads the ticket's comments BEFORE any comment and skips
# when a comment's FIRST line equals the key byte for byte. The fake fleet's task show now
# answers from $FAKE_COMMENTS_FILE (what the hub really has), so the second call with the SAME
# (run id, ticket, version) key re-reads the first call's comment off the ticket.
case_env wbrerun
WB_COMMENTS="$TEST_TMP/wb-comments.txt"
: > "$WB_COMMENTS"
run_wb_twice() { # <fleet-task lib> <comments file> — two writebackVerified calls, same key; prints the record
  WB_LIB="$1" WB_COMMENTS="$2" WB_RUN_ID="ticket-run-wbrerun" WB_TASK="$FLEET_ID" WB_VER="rev-ticketrun" \
  FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" FAKE_COMMENTS_FILE="$2" node -e '
    const ft = require(process.env.WB_LIB);
    const body = "merge=aaaa1111 tests=ok review=pass";
    const r1 = ft.writebackVerified(process.env.WB_TASK, process.env.WB_RUN_ID, process.env.WB_VER, body, () => ({ ok: true, verdict: "success" }), { timeoutMs: 5000 });
    const r2 = ft.writebackVerified(process.env.WB_TASK, process.env.WB_RUN_ID, process.env.WB_VER, body, () => ({ ok: true, verdict: "success" }), { timeoutMs: 5000 });
    process.stdout.write(JSON.stringify({ key: ft.writebackKey(process.env.WB_RUN_ID, process.env.WB_TASK, process.env.WB_VER), c1: r1.comments, c2: r2.comments, already: Boolean(r2.already_present) }));
  '
}
WB_RESULT="$(run_wb_twice "$REPO_ROOT/scripts/lib/fleet-task.js" "$WB_COMMENTS")"
WB_C1="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).c1))' "$WB_RESULT")"
WB_C2="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).c2))' "$WB_RESULT")"
WB_ALREADY="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).already))' "$WB_RESULT")"
WB_KEY="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).key))' "$WB_RESULT")"
assert_eq "1" "$WB_C1" "rerun (T2): the first writeback posts exactly one comment"
assert_eq "0" "$WB_C2" "rerun (T2): the second call with the SAME key posts NO second comment — the ticket already carries it"
assert_eq "true" "$WB_ALREADY" "rerun (T2): the second call reports already_present"
assert_eq "1" "$(grep -c '^---comment---$' "$WB_COMMENTS")" "rerun (T2): the on-ticket comment store holds exactly one comment after the rerun"
assert_eq "$WB_KEY" "$(sed -n '1p' "$WB_COMMENTS")" "rerun (T2): the stored comment's first line is the key, byte for byte"

# ---- NC (T2): one extra char on the comment's first line -> the guards above flip (red) -----
# A mutant lib that appends one character to the body's first line: the delivered first line no
# longer equals the real lib's key, and the on-ticket duplicate check misses — the rerun posts
# a SECOND comment (obstest-1224 item 1's negative control, a fixed case, not a manual edit).
NCT2_DIR="$TEST_TMP/nc-t2key"
nc_sandbox "$NCT2_DIR"
rm -f "$NCT2_DIR/scripts/lib/fleet-task.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-task.js" "$NCT2_DIR/scripts/lib/fleet-task.js" \
  's/const body = `${key}\\n${text}`;/const body = `${key}x\\n${text}`;/'
NC_T2_COMMENTS="$TEST_TMP/nc-t2-comments.txt"
: > "$NC_T2_COMMENTS"
WB_RESULT="$(run_wb_twice "$NCT2_DIR/scripts/lib/fleet-task.js" "$NC_T2_COMMENTS")"
NC_T2_FIRST="$(sed -n '1p' "$NC_T2_COMMENTS")"
NC_T2_COUNT="$(grep -c '^---comment---$' "$NC_T2_COMMENTS")"
NC_T2_KEY_EXPECTED="$(WB_RUN_ID="ticket-run-wbrerun" WB_TASK="$FLEET_ID" WB_VER="rev-ticketrun" \
  FLEET_TASK_LIB="$REPO_ROOT/scripts/lib/fleet-task.js" node -e '
  const ft = require(process.env.FLEET_TASK_LIB);
  process.stdout.write(ft.writebackKey(process.env.WB_RUN_ID, process.env.WB_TASK, process.env.WB_VER));
')"
assert_neq "$NC_T2_KEY_EXPECTED" "$NC_T2_FIRST" "NC-T2 (red): with one extra char on the first line, the posted line no longer equals the lib's key — the byte-for-byte equality above is what bites"
assert_eq "1" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).c2))' "$WB_RESULT")" "NC-T2 (red): the off-by-one first line defeats the pre-read — the rerun call posts a duplicate comment of its own"
assert_eq "2" "$NC_T2_COUNT" "NC-T2 (red): the on-ticket store carries TWO comments under the mutant"

# ---- NC (M1/T1): the entry/send shortening removed -> the enforcing fleet refuses (red) -----
# Both seams mutated: seatWrite's entry shortening (rows are STORED with long hex) and
# flushSeat's send-time shortening (legacy rows are SENT with long hex). The run still
# queues, but at delivery the enforcing fleet refuses the stage and close rows — and every
# row chained behind them is stuck.
NC4_DIR="$TEST_TMP/nc4"
nc_sandbox "$NC4_DIR"
rm -f "$NC4_DIR/scripts/lib/fleet-seat-write.js" "$NC4_DIR/scripts/lib/fleet-write-outbox.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$NC4_DIR/scripts/lib/fleet-seat-write.js" \
  's/const sendArgv = shortenArgvText(argv);/const sendArgv = argv;/'
sed_mutant "$REPO_ROOT/scripts/lib/fleet-write-outbox.js" "$NC4_DIR/scripts/lib/fleet-write-outbox.js" \
  's/const sendArgv = shortenRowArgv(r.argv);/const sendArgv = r.argv;/'
case_env nc4run
merged_fixture nc4run
STATE="$TEST_TMP/state-nc4.json"
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" FAKE_FLEET_HEX_GUARD=1 \
AUTOPILOT_FLEET_SEAT_WRITE_JS="$NC4_DIR/scripts/lib/fleet-seat-write.js" \
AUTOPILOT_FLEET_TASK_JS="$NC4_DIR/scripts/lib/fleet-task.js" \
  run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "NC-M1: the mutant run still exits 0 (writes queued, as before the fix)"
HEX_LONG="$(grep -v '"task","done-when"' "$CASE_STATE/fleet-write-outbox/seat-nc4run/outbox.jsonl" | grep -cE '[0-9a-fA-F]{32,}' || true)"
assert_neq "0" "$HEX_LONG" "NC-M1 (red): without the entry shortening the STORED argv carries long hex (the deliberately full-length done-when attach row excluded, as in the positive case)"
FAKE_FLEET_HEX_GUARD=1 FLUSH_LIB="$NC4_DIR/scripts/lib/fleet-write-outbox.js" flush_seat >/dev/null
assert_eq "0" "$(log_index '[stage:merged]')" "NC-M1 (red): without the shortening the stage row is refused, never delivered"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "NC-M1 (red): the close row behind it is stuck, never delivered"

# ---- NC (sha field): the stage row's sha corrupted -> the git-derived equality fails (red) --
# A deliberately broken stage-event (ticket-run's own env seam) that emits a 16-hex DIFFERENT
# from the real merge sha's first 16 chars: the hexguard case's assert_eq against the
# git-derived expected value must be able to fail — it does not compare the line to itself
# (obstest-1224 item 3's negative control, a fixed case, not a manual edit).
NCSHA_EVENT="$TEST_TMP/stage-event-wrong-sha.js"
cat > "$NCSHA_EVENT" <<EOF
'use strict';
const seatWrite = require(process.env.AUTOPILOT_FLEET_SEAT_WRITE_JS || '$REPO_ROOT/scripts/lib/fleet-seat-write.js');
module.exports = {
  emitStage({ taskId, stage, sha } = {}) {
    if (!taskId || !stage || !sha) return { ok: true, skipped: 'incomplete' };
    const short = String(sha).replace(/[0-9a-fA-F]{32,}/g, (m) => m.slice(0, 16));
    const wrong = short.slice(0, 15) + (short.slice(15, 16) === '0' ? '1' : '0');
    const r = seatWrite.seatWrite({ argv: ['task', 'update', taskId, '[stage:' + stage + '] ' + wrong], purpose: 'stage_event', timeoutMs: 15000 });
    return r.ok ? { ok: true, skipped: 'no_product_files' } : { ok: false, error: r.error };
  },
};
EOF
case_env ncsha
merged_fixture ncsha
STATE="$TEST_TMP/state-ncsha.json"
AUTOPILOT_STAGE_EVENT_JS="$NCSHA_EVENT" FAKE_FLEET_HEX_GUARD=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "NC-sha: the corrupted-sha run still exits 0"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
NCSHA_LINE="$(grep '\[stage:merged\]' "$FAKE_FLEET_LOG" | head -1)"
NCSHA_SHA="$(sha_of "$NCSHA_LINE")"
NCSHA_EXPECTED="$(git -C "$WORK" rev-parse develop 2>/dev/null)"
# The extraction must yield a real value BEFORE the inequality below can mean anything: an
# empty extraction compares empty != sha16 and would be red for the wrong reason.
assert_neq "" "$NCSHA_SHA" "NC-sha: the full-hex extraction is non-empty (the comparison below compares a real value, not an extraction artifact)"
assert_neq "${NCSHA_EXPECTED:0:16}" "$NCSHA_SHA" "NC-sha (red): with the stage sha corrupted, the row no longer equals the git-derived expected short sha"

# ---- NC (20hex): a stage row carrying a LONGER sha -> the full-hex equality fails (red) -----
# obsfin-1224: the extraction above is now the FULL hex run compared for equality with the
# expected 16 — this fixed case shows it CAN fail: a stage-event that emits 20 hex chars
# (4 more than expected, still under the fleet's 32-hex refusal) makes the equality red,
# which the old {16}-pinned extraction silently truncated into a green.
NC20_EVENT="$TEST_TMP/stage-event-20hex-sha.js"
cat > "$NC20_EVENT" <<EOF
'use strict';
const seatWrite = require(process.env.AUTOPILOT_FLEET_SEAT_WRITE_JS || '$REPO_ROOT/scripts/lib/fleet-seat-write.js');
module.exports = {
  emitStage({ taskId, stage, sha } = {}) {
    if (!taskId || !stage || !sha) return { ok: true, skipped: 'incomplete' };
    const wrong = String(sha).slice(0, 20); // the RAW sha's first 20 hex chars: 4 MORE than the expected 16, still under the 32-hex refusal
    const r = seatWrite.seatWrite({ argv: ['task', 'update', taskId, '[stage:' + stage + '] ' + wrong], purpose: 'stage_event', timeoutMs: 15000 });
    return r.ok ? { ok: true, skipped: 'no_product_files' } : { ok: false, error: r.error };
  },
};
EOF
case_env nc20sha
merged_fixture nc20sha
STATE="$TEST_TMP/state-nc20sha.json"
AUTOPILOT_STAGE_EVENT_JS="$NC20_EVENT" FAKE_FLEET_HEX_GUARD=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "NC-20hex: the long-sha run still exits 0"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
NC20_LINE="$(grep '\[stage:merged\]' "$FAKE_FLEET_LOG" | head -1)"
NC20_SHA="$(sha_of "$NC20_LINE")"
NC20_EXPECTED="$(git -C "$WORK" rev-parse develop 2>/dev/null)"
assert_neq "" "$NC20_SHA" "NC-20hex: the extraction is non-empty (precondition)"
assert_neq "${NC20_EXPECTED:0:16}" "$NC20_SHA" "NC-20hex (red): a stage row submitting a 20-char commit sha FAILS the full-hex equality the hexguard case asserts"
# The extraction must return the WHOLE run: the row's sha equals the expected commit's first
# 20 chars — an extraction pinned at {16} would truncate and could never see the extra hex.
assert_eq "${NC20_EXPECTED:0:20}" "$NC20_SHA" "NC-20hex: the extracted value EQUALS the expected commit's first 20 chars (the full run, not a truncated prefix)"

# ---- NC (extractor): the shared extraction pinned back at exactly 16 chars (red) -----------
# The fixed mutant behind sha_of: a {16}-pinned extractor truncates the 20-char row to its
# LAST 16 hex chars, so the NC-20hex equality above (extracted == expected[:20]) no longer
# holds — which is exactly the silent green the repeated sed copies used to produce.
sha_of_pinned() {
  printf '%s' "$1" | sed -nE 's/.*\[stage:merged\] ([0-9a-f]{16}).*/\1/p; s/.* sha=([0-9a-f]{16}).*/\1/p'
}
NC20_PINNED="$(sha_of_pinned "$NC20_LINE")"
assert_neq "${NC20_EXPECTED:0:20}" "$NC20_PINNED" "NC-extractor (red): with the extraction pinned at 16, the NC-20hex equality FAILS — the truncation sha_of exists to catch"

# T2's key shortening itself is pinned at the unit level (fleet-task.test.js's
# "writebackKey truncates the 32-hex claim digest" — reverting writebackKey's shortHex turns
# that test red): with BOTH queue-path shortenings active (seatWrite entry + flushSeat send)
# a raw key cannot reach the stored row or the wire, so an end-to-end NC here would be
# rescued by the M1 layers and could not go red.

# ---- 8. oldqueue: a row stored by an OLDER build (long hex argv) is shortened at send --------
case_env oldqueue
: > "$FAKE_FLEET_LOG"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const r = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["task", "update", process.env.FLEET_ID, "legacy row sha=0123456789abcdef0123456789abcdef01234567"] }, { env: process.env });
  if (!r.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
assert_neq "0" "$(log_index 'legacy row')" "oldqueue (T1): the legacy long-hex row delivered under the enforcing fleet"
OLDQ_LINE="$(grep 'legacy row' "$FAKE_FLEET_LOG" | head -1)"
assert_contains "$OLDQ_LINE" "sha=0123456789abcdef" "oldqueue (T1): the flushed argv carries the SHORTENED hex"
assert_eq "0" "$(printf '%s' "$OLDQ_LINE" | grep -cE '[0-9a-fA-F]{32}')" "oldqueue (T1): no 32+ hex run survives the send"

# ---- 8b. dedupe: the SAME write twice within the dedupe window delivers once (T1/T2) --------
# Two byte-identical rows share the enqueue-time content hash, so the second row is a content
# dup inside the 10-min window: exactly ONE delivery (obstest-1224 item 2).
case_env dedupesame
: > "$FAKE_FLEET_LOG"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const argv = ["task", "comment", process.env.FLEET_ID, "dedupe probe sha=0123456789abcdef0123456789abcdef01234567"];
  const a = o.enqueue({ bin: process.env.FLEET_BIN, argv }, { env: process.env });
  const b = o.enqueue({ bin: process.env.FLEET_BIN, argv }, { env: process.env });
  if (!a.ok || !b.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
assert_neq "0" "$(log_index 'dedupe probe sha=0123456789abcdef')" "dedupe: the identical write delivered (shortened past the enforcing fleet)"
assert_eq "1" "$(grep -c 'dedupe probe sha=0123456789abcdef' "$FAKE_FLEET_LOG")" "dedupe (T2): the SAME write enqueued twice within the dedupe window delivers exactly once"

# ---- 8c. dedupe 現況: rows differing only AFTER hex char 16 are NOT deduped — two deliveries -
# 現況（記錄實際行為，不是規格）：內容雜湊算在「存進 outbox 的原始 argv」上，shortening 發生在
# 送出之前，所以「縮短後才變相同」的兩列不會去重——兩列都送出、送出內容逐位元組相同。若之後把
# 去重搬到縮短之後，這一題的期望值要跟著改成 1。
case_env dedupediff
: > "$FAKE_FLEET_LOG"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const base = "0123456789abcdef";
  const a = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["task", "comment", process.env.FLEET_ID, "diff probe sha=" + base + "0123456789abcdef01234567"] }, { env: process.env });
  const b = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["task", "comment", process.env.FLEET_ID, "diff probe sha=" + base + "fedcba987654321001234567"] }, { env: process.env });
  if (!a.ok || !b.ok) process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
assert_eq "2" "$(grep -c 'diff probe sha=0123456789abcdef' "$FAKE_FLEET_LOG")" "dedupe 現況: two writes differing only after hex char 16 hash differently (raw argv) and deliver twice, byte-identical after shortening"

# ---- NC (T1c): flushSeat's send-time shortening removed -> the legacy row is refused (red) ---
NC6_DIR="$TEST_TMP/nc6"
nc_sandbox "$NC6_DIR"
rm -f "$NC6_DIR/scripts/lib/fleet-write-outbox.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-write-outbox.js" "$NC6_DIR/scripts/lib/fleet-write-outbox.js" \
  's/const sendArgv = shortenRowArgv(r.argv);/const sendArgv = r.argv;/'
case_env oldqueuenc
: > "$FAKE_FLEET_LOG"
FAKE_FLEET_MODE=allow FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" AUTOPILOT_WRITE_OUTBOX_KICK=0 node -e '
  const o = require(process.argv[1]);
  const r = o.enqueue({ bin: process.env.FLEET_BIN, argv: ["task", "update", process.env.FLEET_ID, "legacy row sha=0123456789abcdef0123456789abcdef01234567"] }, { env: process.env });
  if (!r.ok) process.exit(1);
' "$NC6_DIR/scripts/lib/fleet-write-outbox.js"
FAKE_FLEET_HEX_GUARD=1 FLUSH_LIB="$NC6_DIR/scripts/lib/fleet-write-outbox.js" flush_seat >/dev/null
assert_eq "0" "$(log_index 'legacy row')" "NC-T1c (red): without the send-time shortening the enforcing fleet refuses the legacy row"

# ---- 8d. swdup: the SAME comment sent through seatWrite twice delivers once (obsfin-1224) ---
# The 8c record calls o.enqueue DIRECTLY (the dedupe hash runs on the STORED argv). Through
# the seatWrite ENTRY the shortening happens BEFORE enqueue, so two sends whose long-hex
# values differ only AFTER hex char 16 are stored byte-identical: one content hash, exactly
# one delivery. Seat mode (no marker) parks both rows; the foreground flush delivers the
# first and dedupes the second.
case_env swdup
: > "$FAKE_FLEET_LOG"
FAKE_FLEET_HEX_GUARD=1 FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" node -e '
  const sw = require(process.argv[1]);
  const base = "0123456789abcdef";
  const mk = (suffix) => ({ argv: ["task", "comment", process.env.FLEET_ID, "swdup probe sha=" + base + suffix], purpose: "probe" });
  const a = sw.seatWrite(mk("0123456789abcdef01234567"), { env: process.env });
  const b = sw.seatWrite(mk("fedcba987654321001234567"), { env: process.env });
  if (!a.ok || a.mode !== "queued" || !b.ok || b.mode !== "queued") process.exit(1);
' "$REPO_ROOT/scripts/lib/fleet-seat-write.js"
SWDUP_RC=$?
assert_eq "0" "$SWDUP_RC" "swdup: both sends were parked by the seat-identity refusal (queued, not sent)"
FAKE_FLEET_HEX_GUARD=1 flush_seat >/dev/null
assert_neq "0" "$(log_index 'swdup probe sha=0123456789abcdef')" "swdup: the comment delivered through the foreground flush"
assert_eq "1" "$(grep -c 'swdup probe sha=0123456789abcdef' "$FAKE_FLEET_LOG")" "swdup: the SAME comment sent twice through seatWrite delivers exactly once (shortened before enqueue -> one content hash)"

# ---- 9. close-gone: a writeback rejected by the foreground flush blocks its own close --------
# obsfin-1224 fix 1, end to end: the run queues the writeback (seat-identity refusal); a
# foreground flush racing in BEFORE the close TERMINALLY refuses it (the real flushSeat, the
# fake fleet's task_terminal refusal); close_merged_ticket then binds the close to that dead
# row (row.after = the record's write_id) and seatWrite refuses it: no close row parked, no
# close sent, the result file says refused. The timing seam is a sandbox copy of
# fleet-seat-write.js whose queued() runs the real flushSeat right after the writeback row is
# parked — the only place a flush can sit between the writeback and the close (ticket-run
# makes no fleet call between them).
CLOSEGONE_TIMING="$TEST_TMP/closegone-timing.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$CLOSEGONE_TIMING" \
  's|const q = outbox.enqueue({ bin, argv: sendArgv, stdin: row.stdin, after, purpose }, { env });|const q = outbox.enqueue({ bin, argv: sendArgv, stdin: row.stdin, after, purpose }, { env }); if (q.ok \&\& process.env.TEST_FLUSH_ON_WRITEBACK === row.purpose) { outbox.flushSeat(Object.assign({}, env, { FLEET_SEAT_MARKER: "1" }), { maxRows: 20, budgetMs: 30000 }); }|'
CLOSEGONE_DIR="$TEST_TMP/closegone-sandbox"
nc_sandbox "$CLOSEGONE_DIR"
rm -f "$CLOSEGONE_DIR/scripts/lib/fleet-seat-write.js" # the mirror symlink resolves to the source
cp "$CLOSEGONE_TIMING" "$CLOSEGONE_DIR/scripts/lib/fleet-seat-write.js"
case_env closegone
merged_fixture closegone
STATE="$TEST_TMP/state-closegone.json"
AUTOPILOT_FLEET_SEAT_WRITE_JS="$CLOSEGONE_DIR/scripts/lib/fleet-seat-write.js" \
AUTOPILOT_FLEET_TASK_JS="$CLOSEGONE_DIR/scripts/lib/fleet-task.js" \
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" FAKE_REFUSE_WRITEBACK_TERMINAL=1 \
TEST_FLUSH_ON_WRITEBACK=writeback run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "close-gone: the run exits 0 (the writeback was queued in flight, the close refused — neither is a run failure)"
assert_eq "refused" "$(outbox_field "$STATE" "o => o.close")" "close-gone: the result file records the close as refused"
CLOSEGONE_WID="$(wb_field "$STATE" "w => w.write_id || ''")"
assert_neq "" "$CLOSEGONE_WID" "close-gone: the result record carries the parked writeback row id (write_id)"
assert_eq "0" "$(outbox_field "$STATE" "o => (o.queued || []).filter(r => r.purpose === 'close').length")" "close-gone: NO close row is parked"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "close-gone: no close was sent"
assert_contains "$TICKET_ERR" "blocked_after:$CLOSEGONE_WID" "close-gone: stderr names the rejected writeback row — not a generic close refusal"

# ---- NC (close-gone): the row.after binding removed -> the close runs anyway (red) ----------
# The SAME timing (the foreground flush terminally refuses the writeback before the close)
# with seatWrite's row.after check disabled: the close is queued as an unconditional
# standalone row — exactly the pre-fix behavior the fix forbids.
CLOSEGONENC_TIMING="$TEST_TMP/closegone-nc-timing.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$CLOSEGONENC_TIMING" \
  's|const q = outbox.enqueue({ bin, argv: sendArgv, stdin: row.stdin, after, purpose }, { env });|const q = outbox.enqueue({ bin, argv: sendArgv, stdin: row.stdin, after, purpose }, { env }); if (q.ok \&\& process.env.TEST_FLUSH_ON_WRITEBACK === row.purpose) { outbox.flushSeat(Object.assign({}, env, { FLEET_SEAT_MARKER: "1" }), { maxRows: 20, budgetMs: 30000 }); }|'
CLOSEGONENC_DIR="$TEST_TMP/nc-closegone-sandbox"
nc_sandbox "$CLOSEGONENC_DIR"
rm -f "$CLOSEGONENC_DIR/scripts/lib/fleet-seat-write.js"
sed_mutant "$CLOSEGONENC_TIMING" "$CLOSEGONENC_DIR/scripts/lib/fleet-seat-write.js" \
  "s/if (afterState === .gone.)/if (false)/"
case_env closegonenc
merged_fixture closegonenc
STATE="$TEST_TMP/state-closegonenc.json"
AUTOPILOT_FLEET_SEAT_WRITE_JS="$CLOSEGONENC_DIR/scripts/lib/fleet-seat-write.js" \
AUTOPILOT_FLEET_TASK_JS="$CLOSEGONENC_DIR/scripts/lib/fleet-task.js" \
AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" FAKE_REFUSE_WRITEBACK_TERMINAL=1 \
TEST_FLUSH_ON_WRITEBACK=writeback run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "close-gone nc: the mutant run still exits 0"
assert_eq "queued" "$(outbox_field "$STATE" "o => o.close")" "close-gone nc (red): without the row.after binding the close of a run whose writeback was rejected is parked anyway (the refused assertion above flips)"

# ---- 10. stage-write failure + refused writeback, product merge: still no close -------------
# The old wait-unwritten record (RELEASE_WAIT_UNWRITTEN) is gone: a failed [stage:merged]
# write no longer mints a close state of its own, and the RELEASE_WAIT_UNWRITTEN anchor its
# negative control mutated no longer exists in ticket-run.sh. What remains observable end to
# end: the stage write FAILS (the stub refuses), the writeback is refused (a non-seat refusal
# -> not_written, so close_merged_ticket returns at its verdict guard before any
# classification) — the product-code merge is unclosed either way and nothing closes the
# ticket. The close-withholding rule for product merges itself is 5b + NC-waitclose.
WUN_EVENT="$TEST_TMP/stage-event-fail.js"
cat > "$WUN_EVENT" <<'EOF'
'use strict';
module.exports = {
  emitStage() { return { ok: false, error: 'refused: fake stage failure' }; },
};
EOF
case_env stagewritedown
product_fixture stagewritedown
STATE="$TEST_TMP/state-stagewritedown.json"
# allow mode (synchronous direct sends, as in the integration test): the writeback's direct
# attempt reaches the fake fleet, whose secret refusal is a NON-seat refusal — seatWrite
# returns ok:false, nothing is queued, the writeback is not_written. In seat mode the sticky
# queue would park the row with no fleet call and the refusal branch would never fire.
FAKE_FLEET_MODE=allow AUTOPILOT_STAGE_EVENT_JS="$WUN_EVENT" FAKE_REFUSE_WRITEBACK_SECRET=1 run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "stage-write-down: the run exits 0 (a refused writeback is not a run failure)"
assert_eq "not_written" "$(wb_field "$STATE" "w => w.writeback")" "stage-write-down: the writeback is not_written (precondition)"
assert_contains "$TICKET_ERR" "stage event not written" "stage-write-down: the failed [stage:merged] write is reported"
assert_eq "none" "$(outbox_field "$STATE" "o => o.close")" "stage-write-down: the close never fires — the product-code merge stays open"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "stage-write-down: nothing closed the ticket"

# T3 (fields/refusal) and M2 (refused writeback must not close) need the writeback row's
# DIRECT attempt at run time — in this detached fixture the sticky queue parks it instead
# (seatWrite queues behind the intake rows without sending). They live in the integration
# test's 24c, where writes go out synchronously and a refusal returns ok:false.

# ---- 11. close-after: the seat-refusal queue keeps row.after even with nothing parked --------
# obsfin2-1224 fix 1. The close arrives with row.after = the writeback row id; the upfront
# afterStateOf check reads pending, then the writeback row is dead-lettered (judged
# permanently refused) before the queue decision — `ahead` is empty, so the queued close used
# to lose its after and become an unconditional row riding past a refused writeback. One node
# process plays the whole race: park the writeback (no seat identity), flushSeat with the
# terminal refusal (the row dead-letters), patch afterStateOf to answer pending ONCE (the
# upfront check), then seatWrite the close with after = that row id.
closeafter_sequence() { # <lib-dir> [marked] — the race above in one node process; prints the record.
  # `marked` runs the close's seatWrite WITH the seat marker — a run that CARRIES a seat
  # identity (obsfin3-1224): without the pending-predecessor guard the direct send would
  # succeed and land the close past its own rejected writeback.
  CLOSEAFTER_LIB="$1" FLEET_BIN="$FAKE_FLEET" FLEET_ID="$FLEET_ID" AUTOPILOT_HUB_BREAKER=0 \
  FAKE_REFUSE_WRITEBACK_TERMINAL=1 CLOSEAFTER_MARKED="${2:-}" node -e '
    const sw = require(process.env.CLOSEAFTER_LIB + "/fleet-seat-write.js");
    const outbox = require(process.env.CLOSEAFTER_LIB + "/fleet-write-outbox.js");
    const flushEnv = Object.assign({}, process.env, { FLEET_SEAT_MARKER: "1" });
    // 1. no seat identity: the writeback row is parked
    const w = sw.seatWrite({ argv: ["task", "comment", process.env.FLEET_ID, "[writeback] key=closeafter"], purpose: "writeback" }, { env: process.env });
    if (!w.ok || w.mode !== "queued") process.exit(3);
    // 2. the send flow judges the writeback row PERMANENTLY refused: it dead-letters
    outbox.flushSeat(flushEnv, { maxRows: 20, budgetMs: 30000 });
    // 3. the race seam: at the upfront check the row still reads pending
    const orig = outbox.afterStateOf;
    let n = 0;
    outbox.afterStateOf = function (p, id) { return n++ === 0 ? "pending" : orig.call(outbox, p, id); };
    // 4. the close, bound to the now-dead writeback row — with the seat marker when marked
    const stepEnv = process.env.CLOSEAFTER_MARKED ? Object.assign({}, process.env, { FLEET_SEAT_MARKER: "1" }) : process.env;
    const c = sw.seatWrite({ argv: ["task", "result", process.env.FLEET_ID, "done", "terminal=merged run=closeafter"], purpose: "close", after: w.id }, { env: stepEnv });
    const row = sw.queuedRows(process.env, process.env.FLEET_ID).find((r) => r.purpose === "close");
    // 5. the second flush: the close must NOT ride past the dead writeback
    outbox.flushSeat(flushEnv, { maxRows: 20, budgetMs: 30000 });
    process.stdout.write(JSON.stringify({ wid: w.id, mode: c.mode, after: c.after == null ? null : c.after, queuedAfter: row ? row.after : null }));
  '
}
case_env closeafter
: > "$FAKE_FLEET_LOG"
CLOSEAFTER_RESULT="$(closeafter_sequence "$REPO_ROOT/scripts/lib")"
assert_eq "queued" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).mode))' "$CLOSEAFTER_RESULT")" "close-after: the close was parked by the seat-identity refusal, not sent"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).wid))' "$CLOSEAFTER_RESULT")" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).queuedAfter == null ? "" : JSON.parse(process.argv[1]).queuedAfter))' "$CLOSEAFTER_RESULT")" "close-after: the parked close row carries after = the writeback row id"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "close-after: the second flush does NOT deliver the close behind the dead writeback"

# ---- NC (close-after): the row.after fallback removed -> the close rides past (red) ----------
# The same race with the fix reverted (queued(... : undefined)): the close is parked as an
# UNCONDITIONAL row and the second flush delivers it — exactly the pre-fix behavior.
# obsfin3-1224: the race now flows through the pending-predecessor queue call first, so the
# binding is reverted in BOTH paths — that call AND the seat-refusal fallback behind it
# (still live when the predecessor is delivered-and-compacted).
NCCA_DIR="$TEST_TMP/nc-closeafter"
nc_sandbox "$NCCA_DIR"
rm -f "$NCCA_DIR/scripts/lib/fleet-seat-write.js"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$NCCA_DIR/scripts/lib/fleet-seat-write.js" \
  's/: row\.after || undefined)/: undefined)/'
sed_mutate "$NCCA_DIR/scripts/lib/fleet-seat-write.js" \
  's/const q = queued(row.after);/const q = queued(undefined);/'
case_env nccloseafter
: > "$FAKE_FLEET_LOG"
NCCA_RESULT="$(closeafter_sequence "$NCCA_DIR/scripts/lib")"
assert_eq "queued" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).mode))' "$NCCA_RESULT")" "NC close-after: the mutant still parks the close (the flip below is the queue decision, not a send failure)"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC close-after (red): without the row.after fallback the close is parked unconditional and the flush sends it past the dead writeback"

# ---- 11b. close-after marked: a PENDING predecessor is never direct-sent, marker or not ----
# obsfin3-1224. The same race, but the close's seatWrite runs WITH the seat marker: the
# upfront check reads the predecessor pending and nothing is parked ahead (the flush just
# dead-lettered it), so the pre-fix code fell through to a DIRECT send — and a run with a
# seat identity lands the close past its own rejected writeback (the ticket is closed). The
# fix queues it behind the pending predecessor; the flush then blocks it (the predecessor is
# dead) and the close is never delivered.
case_env closeaftermarked
: > "$FAKE_FLEET_LOG"
CLOSEAFTERM_RESULT="$(closeafter_sequence "$REPO_ROOT/scripts/lib" marked)"
assert_eq "queued" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).mode))' "$CLOSEAFTERM_RESULT")" "close-after marked: the close was QUEUED behind the pending predecessor, never sent with the seat identity"
assert_eq "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).wid))' "$CLOSEAFTERM_RESULT")" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).after == null ? "" : JSON.parse(process.argv[1]).after))' "$CLOSEAFTERM_RESULT")" "close-after marked: the queued row carries after = the pending predecessor's id"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "close-after marked: running the send flow again does NOT deliver the close behind the dead writeback"

# ---- NC (pending-after): the pending-predecessor guard removed -> the close direct-sends (red)
NCPA_DIR="$TEST_TMP/nc-pendingafter"
nc_sandbox "$NCPA_DIR"
# obsfin4-1224: the mutant is built inside an mktemp -d and moved onto the sandbox path —
# no rm: mv replaces the target file in one step.
NCPA_MUTANT_DIR="$(mktemp -d "$TEST_TMP/ncpa-mutant-XXXXXX")"
sed_mutant "$REPO_ROOT/scripts/lib/fleet-seat-write.js" "$NCPA_MUTANT_DIR/fleet-seat-write.js" \
  "s/if (!ahead.length && afterState === 'pending' && row.after) {/if (false) {/"
mv "$NCPA_MUTANT_DIR/fleet-seat-write.js" "$NCPA_DIR/scripts/lib/fleet-seat-write.js"
case_env ncpendingafter
: > "$FAKE_FLEET_LOG"
NCPA_RESULT="$(closeafter_sequence "$NCPA_DIR/scripts/lib" marked)"
assert_eq "direct" "$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).mode))' "$NCPA_RESULT")" "NC pending-after: without the guard the seat-identity run DIRECT-SENDS the close (the queued assertion above flips)"
assert_neq "0" "$(log_index "task result $FLEET_ID done")" "NC pending-after (red): without the guard the close lands past the rejected writeback"

# ---- 12. close-refused: a general refusal on the close prints ITS OWN reason -----------------
# obsfin2-1224 fix 2. The writeback succeeds (allow mode, direct sends), the close is refused
# by the hub with a plain (non-seat, non-blocked_after) reason: close_merged_ticket must print
# that reason verbatim — 前一則寫回被拒 is for blocked_after: refusals only.
case_env closerefused
merged_fixture closerefused
STATE="$TEST_TMP/state-closerefused.json"
FAKE_FLEET_MODE=allow FAKE_REFUSE_CLOSE_GENERAL=1 AUTOPILOT_STAGE_EVENT_JS="$NO_WAIT_STAGE_EVENT" run_ticket "$WORK" "$STATE"
assert_eq "0" "$TICKET_RC" "close-refused: the run exits 0 (a refused close is not a run failure)"
assert_eq "refused" "$(outbox_field "$STATE" "o => o.close")" "close-refused: the result file records the close as refused"
assert_eq "0" "$(log_index "task result $FLEET_ID done")" "close-refused: the close never delivered"
assert_contains "$TICKET_ERR" "close refused for $FLEET_ID: refused: close_rejected_by_hub" "close-refused: stderr carries the hub's OWN reason"
assert_not_contains "$TICKET_ERR" "前一則寫回被拒" "close-refused: the blocked-after sentence is NOT misreported for a general refusal"

# ---- 13. review-stop: a run that stops on a review MUST-FIX while every write is seat-
#      refused parks the writeback row with the REAL cause and the run's commit (obsmerge1-1224).
#      The escalated detail (review_exhausted) rides extraJson and the review's first finding
#      rides firstFinding — the two develop-side argv slots — while the outbox read rides
#      outboxJs; all three sit on ONE positional string with commit/headSha, so a merge that
#      orders them wrongly loses the reason even though every row still queues.
case_env reviewstop
make_repo reviewstop
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-reviewstop.json"
# TICKET_RUN_FIX_ROUND_CAP=0: the round-1 review demands a repair with no budget left — the
# loop-top escalation carries review_exhausted, the review-driven stop whose reason= is the
# review's first finding (the writeback's extraJson slot parses the escalated detail).
FAKE_NO_ITEMS=1 TICKET_RUN_FIX_ROUND_CAP=0 run_ticket "$WORK" "$STATE"
assert_eq "3" "$TICKET_RC" "review-stop: the escalated run exits 3"
assert_eq "escalated" "$(state_field "$STATE" terminal)" "review-stop: terminal escalated"
assert_eq "queued" "$(wb_field "$STATE" "w => w.writeback")" "review-stop: the seat-refused writeback is parked in the resend queue"
assert_eq "success" "$(wb_field "$STATE" "w => w.verdict")" "review-stop: the writeback verdict is success (no done_when items to evidence)"
WB_ROW="$(node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  for (const l of rows) {
    try {
      const r = JSON.parse(l);
      if (r && r.purpose === "writeback" && Array.isArray(r.argv)) {
        process.stdout.write(r.argv.join(" "));
        break;
      }
    } catch { /* not a row line */ }
  }
' "$CASE_STATE/fleet-write-outbox/$FLEET_SEAT/outbox.jsonl")"
assert_contains "$WB_ROW" "reason=missing edge case in the parser" "review-stop: the queued comment names the review's first finding, the real stop cause"
TIP_SHA="$(git -C "$WORK" rev-parse feat/ticket)"
assert_contains "$WB_ROW" "commit=${TIP_SHA:0:16}" "review-stop: the queued record carries the run's commit (shortHex of the branch tip)"

# ---- NC (obsmerge1-1224): the caller's extraJson and outboxJs swapped -> the destructure
#      reads the outbox path as extraJson and the detail JSON as outboxJs: the escalated
#      detail (review_exhausted) no longer parses, the reason falls through to "-" and the
#      outbox read fails — the review-stop case above must go red on the reason assertion.
NCSWAP_DIR="$TEST_TMP/nc-argswap"
nc_sandbox "$NCSWAP_DIR"
rm -f "$NCSWAP_DIR/scripts/ticket-run.sh" # the mirror symlink resolves to the source: sed_mutant refuses same-file
sed_mutant "$REPO_ROOT/scripts/ticket-run.sh" "$NCSWAP_DIR/scripts/ticket-run.sh" \
  's|"\${extra:-}" "\${FIRST_FINDING:-}" "\$WRITE_OUTBOX_JS"|"\${WRITE_OUTBOX_JS}" "\${FIRST_FINDING:-}" "\${extra:-}"|'
SCRIPT_SAVE="$SCRIPT"
SCRIPT="$NCSWAP_DIR/scripts/ticket-run.sh"
case_env ncargswap
make_repo ncargswap
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-ncargswap.json"
FAKE_NO_ITEMS=1 TICKET_RUN_FIX_ROUND_CAP=0 run_ticket "$WORK" "$STATE"
SCRIPT="$SCRIPT_SAVE"
assert_eq "3" "$TICKET_RC" "NC-argswap: the mutated run still escalates and still queues the writeback"
NC_ROW="$(node -e '
  const fs = require("fs");
  const rows = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean);
  for (const l of rows) {
    try {
      const r = JSON.parse(l);
      if (r && r.purpose === "writeback" && Array.isArray(r.argv)) {
        process.stdout.write(r.argv.join(" "));
        break;
      }
    } catch { /* not a row line */ }
  }
' "$CASE_STATE/fleet-write-outbox/$FLEET_SEAT/outbox.jsonl")"
assert_contains "$NC_ROW" "reason=-" "NC-argswap (red): with the caller's extraJson/outboxJs swapped the queued comment loses the real cause — the review-stop reason assertion flips"

finalize_test
