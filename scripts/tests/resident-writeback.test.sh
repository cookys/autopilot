#!/usr/bin/env bash
# Plan 2026-12-16 deliverable 3 (verified writeback + batch report): ticket-run re-reads the
# ORIGINAL ticket before commenting, checks the claimed version + every done_when evidence
# item, posts ONE idempotent comment under the (run ID, ticket, version) key, and retries only
# after a readback confirms the write did not land. refill-sweep --writeback-report aggregates
# a batch into exactly one summary + one exception list without ever creating a ticket.
# done_when coverage: all fields, per-item correspondence, writeback-after-reread, retry
# idempotency. Negative controls: version changed / evidence missing / comment timeout /
# ticket unreadable — each must NOT claim success, NOT duplicate a comment, and leave the
# task create/dispatch call count at zero.
# Isolated HOME, stub fleet, no live courier.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

TICKET_RUN="$REPO_ROOT/scripts/ticket-run.sh"
SWEEP="$REPO_ROOT/scripts/refill-sweep.sh"
LIB_JS="$REPO_ROOT/scripts/lib/fleet-task.js"

# Crockford ULID alphabet only (no I, L, O, U).
T_OK=01WBCKK0000000000000000000
T_VER=01WBCKVR000000000000000000
T_EVI=01WBCKEV000000000000000000
T_TO=01WBCKTM000000000000000000
T_UNR=01WBCKNR000000000000000000
T_IDEM=01WBCKDM000000000000000000
T_TOFU=01WBCKTF000000000000000000
T_TOFU2=01WBCKTG000000000000000000
T_REV1=01WBCKR1000000000000000000
T_CRASH=01WBCKCR000000000000000000

export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"

# Detached children must not inherit the test harness sandbox locks.
[ -z "$__TEST_LIVE_LOCK_FD" ] || { exec {__TEST_LIVE_LOCK_FD}>&-; }
[ -z "$__TEST_SHORT_LOCK_FD" ] || { exec {__TEST_SHORT_LOCK_FD}>&-; }

# ---- stub fleet: answers `task show` from a fixture, accumulates comments, counts verbs ----
STUB="$TEST_TMP/stub"
mkdir -p "$STUB"
CALLS="$TEST_TMP/fleet-calls"
SHOW="$TEST_TMP/show.json"
COMMENTS="$TEST_TMP/comments.log"
SHOW_TAGS="$TEST_TMP/show-tags"
: > "$CALLS"; : > "$COMMENTS"; : > "$SHOW_TAGS"
export FAKE_CALLS="$CALLS" FAKE_SHOW_JSON="$SHOW" FAKE_COMMENTS="$COMMENTS" FAKE_SHOW_TAGS="$SHOW_TAGS"
cat > "$STUB/fleet" <<'FLEET'
#!/usr/bin/env bash
# Every verb is logged to $FAKE_CALLS; the tests count everything that is NOT task show /
# task comment / task update as a task create/dispatch call and assert it stays 0.
verb="$1 $2"
printf '%s\n' "$*" >> "$FAKE_CALLS"
case "$verb" in
  "task comment")
    # Fault injection on the write:
    #   STUB_COMMENT_TIMEOUT=1  timed out but the hub landed it -> readback finds the key
    #   STUB_COMMENT_TIMEOUT=2  timed out AND lost -> the fallback write also times out
    #   STUB_COMMENT_FAIL=1     a definite failure (exit 1): not an unknown outcome
    if [ "${STUB_COMMENT_FAIL:-0}" = 1 ]; then
      echo "stub: comment refused" >&2
      exit 1
    fi
    case "${STUB_COMMENT_TIMEOUT:-0}" in
      1) # timed out but landed: append, then exit 124
        printf '%s\n' "${4:-}" >> "$FAKE_COMMENTS"
        exit 124 ;;
      2) # timed out and lost: never appended, exit 124
        exit 124 ;;
    esac
    printf '%s\n' "${4:-}" >> "$FAKE_COMMENTS"
    exit 0 ;;
  "task show")
    [ "${STUB_SHOW_FAIL:-0}" = 1 ] && exit 7
    # Phase-tagged fault knobs (a task show logs itself BEFORE the case runs, so $FAKE_CALLS
    # already carries this call). Counting raw show calls is not enough: the ticket carries
    # several reads before the writeback (claim gate, delivery receipt), so the knobs key on
    # WHAT the caller is doing instead of on a call number. The stub appends one tag per show
    # to $FAKE_SHOW_TAGS (one line each; the tag lines never enter $FAKE_CALLS).
    if [ "${STUB_COMMENT_TIMEOUT:-0}" != 0 ] && grep -q '^task comment' "$FAKE_CALLS" 2>/dev/null; then
      echo writeback-followup >> "$FAKE_SHOW_TAGS"
      # STUB_SHOW_FAIL_AFTER_COMMENT=1: the follow-up read AFTER an unknown-outcome write
      # fails (exit 7) — the outcome stays unconfirmed.
      if [ "${STUB_SHOW_FAIL_AFTER_COMMENT:-0}" = 1 ]; then
        exit 7
      fi
      # STUB_SHOW_NO_COMMENTS_AFTER_COMMENT=1: from the follow-up read onward the fixture is
      # served WITHOUT its comments array — task show succeeds but readComments cannot confirm
      # the key either way.
      if [ "${STUB_SHOW_NO_COMMENTS_AFTER_COMMENT:-0}" = 1 ]; then
        node -e '
          const fs = require("fs");
          const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          delete doc.comments;
          process.stdout.write(JSON.stringify(doc) + "\n");
        ' "$FAKE_SHOW_JSON"
        exit 0
      fi
    fi
    # STUB_FLIP_AFTER_SHOWN=1: serve the fixture as-is for the FIRST task show, then a rev-2
    # copy for every show after it (deterministic version-change negative control).
    if [ "${STUB_FLIP_AFTER_SHOWN:-0}" = 1 ]; then
      n="$(grep -c '^task show' "$FAKE_CALLS" 2>/dev/null)" || n=0
      if [ "${n:-0}" -ge 2 ]; then
        node -e '
          const fs = require("fs");
          const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
          doc.revision = "rev-2";
          process.stdout.write(JSON.stringify(doc) + "\n");
        ' "$FAKE_SHOW_JSON"
        exit 0
      fi
    fi
    echo plain >> "$FAKE_SHOW_TAGS"
    cat "$FAKE_SHOW_JSON"
    exit 0 ;;
esac
exit 1
FLEET
chmod +x "$STUB/fleet"
export FLEET_BIN="$STUB/fleet"

# ---- stub rails: the impl "commits" on the run's branch, review ships, suites green ----
RAILS="$TEST_TMP/rails"
mkdir -p "$RAILS"
cat > "$RAILS/hetero" <<'HETERO'
#!/usr/bin/env bash
# One commit on the run's branch; result JSON matches what ticket-run parses.
cd "$REPO_FOR_IMPL" || exit 1
git checkout -q "$IMPL_BRANCH" 2>/dev/null
echo change > wb-change.txt
git add wb-change.txt
git -c user.email=wb@test -c user.name=wb commit -qm "wb impl"
sha="$(git rev-parse HEAD)"
printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$sha" "$sha"
HETERO
cat > "$RAILS/review" <<'REVIEW'
#!/usr/bin/env bash
# Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): the receipt must carry the
# reviewed tip or the merge refuses — echo the --head-sha argv the run handed us.
_prev=""
_head=""
for _a in "$@"; do
  if [ "$_prev" = "--head-sha" ]; then _head="$_a"; fi
  _prev="$_a"
done
printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS","head_sha":"%s"}\n' "$_head"
REVIEW
cat > "$RAILS/suites.js" <<'SUITES'
#!/usr/bin/env node
process.exit(0)
SUITES
cat > "$RAILS/hot-path.js" <<'HOT'
#!/usr/bin/env node
process.stdout.write('{"hot":false,"matched":[]}\n')
HOT
chmod +x "$RAILS/hetero" "$RAILS/review" "$RAILS/suites.js" "$RAILS/hot-path.js"

# ---- fixture builders ----
mk_show() { # revision items_json (each item gets evidence ev-<n>) [assignee]
  node -e '
    const [rev, itemsJson, assignee] = process.argv.slice(1);
    const items = JSON.parse(itemsJson);
    process.stdout.write(JSON.stringify({
      title: "t", body: "b", revision: rev,
      done_when_items: items.map((t, i) => ({ text: t, evidence: "ev-" + (i + 1) })),
      assignee: assignee || "alpha--seat",
      comments: [],
    }) + "\n");
  ' "$1" "$2" "${3:-alpha--seat}" > "$SHOW"
}

# ---- run_ticket <task> <label> [branch] : runs ticket-run to a terminal under the stubs ----
run_ticket() {
  local task="$1" label="$2" branch="${3:-feat/wb-$2}"
  local repo="$TEST_TMP/repo-$label"
  rm -rf "$repo"
  # The merge step fetches <remote>/develop (REMOTE_NAME is BASE's remote prefix), so the
  # fixture is a clone of a bare remote carrying develop, matching the default BASE.
  local remote="$TEST_TMP/remote-$label.git"
  rm -rf "$remote"
  git init -q --bare -b develop "$remote"
  local seed="$TEST_TMP/seed-$label"
  rm -rf "$seed"; mkdir -p "$seed"
  git -C "$seed" init -q -b develop
  git -C "$seed" config user.email wb@test; git -C "$seed" config user.name wb
  echo base > "$seed/base.txt"; git -C "$seed" add base.txt; git -C "$seed" commit -qm base
  git -C "$seed" push -q "$remote" develop
  git clone -q "$remote" "$repo"
  git -C "$repo" config user.email wb@test; git -C "$repo" config user.name wb
  git -C "$repo" checkout -q -b "$branch"
  local brief="$TEST_TMP/brief-$label.md"
  printf 'verified writeback brief for %s\n' "$task" > "$brief"
  local state="$TEST_TMP/state-$label.json"
  mkdir -p "$TEST_TMP/runs-$label"
  REPO_FOR_IMPL="$repo" IMPL_BRANCH="$branch" \
  TICKET_RUN_HETERO="$RAILS/hetero" TICKET_RUN_REVIEW="$RAILS/review" \
  TICKET_RUN_SUITES="$RAILS/suites.js" TICKET_RUN_HOT_PATH="$RAILS/hot-path.js" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$label" \
  AUTOPILOT_TICKET_RUN_NO_COMMENT=1 \
  timeout 90 bash "$TICKET_RUN" --brief "$brief" --fleet-task "$task" --branch "$branch" \
    --repo-root "$repo" --out "$state" --no-push --impl-runner grok --impl-model grok-4.7 \
    > "$TEST_TMP/out-$label" 2> "$TEST_TMP/err-$label"
  echo "$?"
}

# ---- counters / readers ----
create_dispatch_count() { # `task <verb>` lines that are NOT show / comment / update / done-when
  # The stub logs the full argv, and a multi-line comment body carries its continuation lines
  # too — so only lines that ARE a `task <verb>` call count, and only verbs that would create
  # or dispatch a NEW ticket count against the run. `task update` (merged stage event) and
  # `task done-when` (delivery-receipt attach) act on the SAME original ticket.
  local other
  other="$(grep '^task ' "$CALLS" 2>/dev/null | grep -cv -e '^task show' -e '^task comment' -e '^task update' -e '^task done-when')" || other=0
  echo "${other:-0}"
}
writeback_comment_count() { # [key-substring]
  if [ -n "${1:-}" ]; then
    grep -c "key=.*$1" "$COMMENTS" 2>/dev/null || true
  else
    grep -c '^\[writeback\] key=' "$COMMENTS" 2>/dev/null || true
  fi
}
# The batch record ticket-run persisted into a run's AUTOPILOT_DISPATCH_RUNS_DIR. MUST-FIX
# batch-exception-dropped: EVERY terminal path (success, version_changed, evidence_missing,
# ticket_unreadable, a crashed judgement pass) persists a record there, so --writeback-report
# never emits an empty exception list while a refusal exists.
runs_record_field() { # runs_dir run_id json-field
  local f
  f="$(ls "$1"/ticket-run-*-"$2".json 2>/dev/null | head -1)"
  [ -n "$f" ] || { echo ""; return; }
  node -e '
    const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    let v = d;
    for (const k of process.argv[2].split(".")) v = v && v[k];
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  ' "$f" "$3" 2>/dev/null
}
runs_record_count() { # runs_dir
  ls "$1"/ticket-run-*.json 2>/dev/null | wc -l | tr -d ' '
}
state_field() { # state_path json-path
  node -e '
    const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    let v = d;
    for (const k of process.argv[2].split(".")) v = v && v[k];
    process.stdout.write(v === undefined || v === null ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v)));
  ' "$1" "$2" 2>/dev/null
}

# ============================ positive: all fields + per-item correspondence ============================
mk_show "rev-ok" '["item one","item two"]'
rc="$(run_ticket "$T_OK" ok)"
assert_eq "$rc" "0" "verified writeback run reaches the merged terminal"
state="$TEST_TMP/state-ok.json"
assert_eq "$(state_field "$state" terminal)" "merged" "state terminal is merged"
assert_eq "$(state_field "$state" writeback.verdict)" "success" "writeback verdict is success"
assert_eq "$(state_field "$state" writeback.writeback)" "written" "writeback landed"
assert_eq "$(state_field "$state" writeback.task)" "$T_OK" "record carries the original ticket id"
assert_eq "$(state_field "$state" writeback.version)" "rev-ok" "record carries the claimed version"
assert_eq "$(state_field "$state" writeback.next)" "finish-triage" "merged terminal next step is finish-triage"
assert_eq "$(state_field "$state" writeback.owner)" "alpha--seat" "owner is the ticket assignee"
assert_eq "$(state_field "$state" writeback.comments)" "1" "record counts exactly one comment"
assert_eq "$(writeback_comment_count)" "1" "stub saw exactly one [writeback] comment"
# Per-item correspondence: every done_when item keeps its own evidence ref.
assert_eq "$(state_field "$state" writeback.done_when)" \
  '[{"n":1,"text":"item one","ref":"ev-1"},{"n":2,"text":"item two","ref":"ev-2"}]' \
  "every done_when item carries its own evidence ref"
assert_eq "$(state_field "$state" writeback.gap)" "" "no gap on a fully evidenced ticket"
key="$(node -e '
  const fs = require("fs");
  const c = fs.readFileSync(process.argv[1], "utf8").split("\n").find((l) => l.startsWith("[writeback] key=")) || "";
  process.stdout.write(c.split("key=")[1] || "");
' "$COMMENTS")"
assert_contains "$key" "$T_OK|rev-ok" "comment key is (run ID, ticket, version)"
assert_eq "$(create_dispatch_count)" "0" "positive run creates or dispatches no task"

# ============================ retry idempotency: read-first, no duplicate comment ============================
# The writeback reads the ticket BEFORE any comment (MUST-FIX writeback-idempotency): a re-run
# whose comment already landed is recognized by that read, and NO comment attempt is made at
# all. The fixture carries the EXACT key this run will compute, so the pre-read match is
# deterministic. (The old shape — blind write, timeout, readback — is now covered by the
# post-timeout read sections below, which inject the fault through the stub.)
IDEM_RUN_ID="ticket-run-fixed-idem"
node -e '
  const fs = require("fs");
  const [task, rev, runId] = process.argv.slice(1);
  const key = `[writeback] key=${runId}|${task}|${rev}`;
  fs.writeFileSync(process.argv[4], JSON.stringify({ revision: rev,
    done_when_items: [{ text: "item one", evidence: "ev-1" }, { text: "item two", evidence: "ev-2" }],
    assignee: "alpha--seat", comments: [{ text: `${key}\nverdict=success terminal=merged rc=0` }] }) + "\n");
' "$T_IDEM" "rev-ok" "$IDEM_RUN_ID" "$SHOW"
: > "$CALLS"
: > "$COMMENTS"
rc="$(export REFILL_TICKET_RUN_ID="$IDEM_RUN_ID"; run_ticket "$T_IDEM" idem feat/wb-idem)"
unset REFILL_TICKET_RUN_ID
assert_eq "$rc" "0" "re-entered run with a landed comment still exits merged"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.writeback)" "written" "idempotent re-run reports written"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.idempotent_hit)" "true" "idempotent re-run flags the readback hit"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.comments)" "0" "idempotent re-run posted no NEW comment"
# The read-first guard fires BEFORE any write attempt: zero comment attempts, so a landed
# comment can never be duplicated by a retry.
idem_attempts="$(grep -c '^task comment' "$CALLS" 2>/dev/null)" || idem_attempts=0
assert_eq "$idem_attempts" "0" "idempotent re-run made no comment attempt (the pre-read found the key)"
# The key appears exactly once on the ticket: the fixture carried it and the run posted
# nothing, so the stub comment log stays EMPTY (no duplicate write). The old shape (blind
# write, then readback) logged one attempt; read-first means zero.
assert_eq "$(writeback_comment_count)" "0" "idempotent re-run posted no comment (the key was already on the ticket)"
assert_eq "$(create_dispatch_count)" "0" "idempotent re-run creates or dispatches no task"

# ============================ timeout with a FAILED follow-up read: no second comment ============================
# MUST-FIX writeback-idempotency: after an unknown outcome (timeout) the follow-up read FAILS
# (STUB_SHOW_FAIL_AFTER_COMMENT=1: the writeback's read after its own timed-out comment write
# exits 7). The write timed out (STUB_COMMENT_TIMEOUT=1 lands it first, then exits 124) and the
# readback cannot confirm, so the outcome stays unknown: NO second comment goes out, the record
# says not_written with reason comment_timeout_unconfirmed, and the ticket carries exactly ONE
# [writeback] line — the duplicate the old blind retry produced can never happen now.
TOFU_RUN_ID="ticket-run-fixed-tofu"
mk_show "rev-tofu" '["item one"]'
: > "$CALLS"
: > "$COMMENTS"
rc="$(export REFILL_TICKET_RUN_ID="$TOFU_RUN_ID" STUB_COMMENT_TIMEOUT=1 STUB_SHOW_FAIL_AFTER_COMMENT=1; run_ticket "$T_TOFU" tofu feat/wb-tofu)"
unset REFILL_TICKET_RUN_ID STUB_COMMENT_TIMEOUT STUB_SHOW_FAIL_AFTER_COMMENT
assert_eq "$rc" "0" "timeout with an unreadable follow-up still exits merged"
assert_eq "$(state_field "$TEST_TMP/state-tofu.json" writeback.writeback)" "not_written" "unconfirmed timeout after a failed read is not delivered"
assert_eq "$(state_field "$TEST_TMP/state-tofu.json" writeback.reason)" "comment_timeout_unconfirmed" "failed follow-up read names the unconfirmed reason"
tofu_attempts="$(grep -c '^task comment' "$CALLS" 2>/dev/null)" || tofu_attempts=0
assert_eq "$tofu_attempts" "1" "failed follow-up read posts NO second comment (exactly one attempt)"
assert_eq "$(writeback_comment_count "$TOFU_RUN_ID|$T_TOFU|rev-tofu")" "1" "the key appears exactly once on the ticket (no duplicate)"
assert_eq "$(create_dispatch_count)" "0" "timeout-with-failed-read run creates or dispatches no task"

# ============================ timeout with a read that omits comments: no second comment ============================
# Same rule, other failure mode: the follow-up read SUCCEEDS but the ticket carries no comments
# array, so the key can be neither confirmed present nor confirmed absent. One attempt, no
# retry, not_written. STUB_SHOW_NO_COMMENTS_AFTER_COMMENT=1 serves the fixture WITHOUT its
# comments array from the post-comment read onward (the earlier reads keep their comments).
TOFU2_RUN_ID="ticket-run-fixed-tofu2"
mk_show "rev-tofu2" '["item one"]'
: > "$CALLS"
: > "$COMMENTS"
rc="$(export REFILL_TICKET_RUN_ID="$TOFU2_RUN_ID" STUB_COMMENT_TIMEOUT=1 STUB_SHOW_NO_COMMENTS_AFTER_COMMENT=1; run_ticket "$T_TOFU2" tofu2 feat/wb-tofu2)"
unset REFILL_TICKET_RUN_ID STUB_COMMENT_TIMEOUT STUB_SHOW_NO_COMMENTS_AFTER_COMMENT
assert_eq "$rc" "0" "timeout with a comments-less read still exits merged"
assert_eq "$(state_field "$TEST_TMP/state-tofu2.json" writeback.writeback)" "not_written" "unconfirmed timeout after an incomplete read is not delivered"
assert_eq "$(state_field "$TEST_TMP/state-tofu2.json" writeback.reason)" "comment_timeout_unconfirmed" "incomplete follow-up read names the unconfirmed reason"
tofu2_attempts="$(grep -c '^task comment' "$CALLS" 2>/dev/null)" || tofu2_attempts=0
assert_eq "$tofu2_attempts" "1" "incomplete follow-up read posts NO second comment (exactly one attempt)"
assert_eq "$(writeback_comment_count "$TOFU2_RUN_ID|$T_TOFU2|rev-tofu2")" "1" "the key appears exactly once on the ticket (no duplicate)"
assert_eq "$(create_dispatch_count)" "0" "timeout-with-incomplete-read run creates or dispatches no task"

# ============================ first-line exactness: rev-1 is NOT rev-10 ============================
# MUST-FIX writeback-idempotency: the readback match compares a comment's FIRST LINE to the key
# exactly. A comment whose key is ...|rev-10 must NOT make ...|rev-1 look present: the run for
# rev-1 posts its own comment instead of falsely reporting written. The fixture carries the
# rev-10 key line (a different run id AND a different version); under the old includes() match
# the pre-read would have called rev-1 present and skipped the post.
REV1_RUN_ID="ticket-run-fixed-rev1"
node -e '
  const fs = require("fs");
  const [task, runId] = process.argv.slice(1);
  // A landed comment for a DIFFERENT key: run id rev-run, version rev-10.
  const other = `[writeback] key=rev-run|${task}|rev-10\nverdict=success terminal=merged rc=0`;
  fs.writeFileSync(process.argv[3], JSON.stringify({ revision: "rev-1",
    done_when_items: [{ text: "item one", evidence: "ev-1" }],
    assignee: "alpha--seat", comments: [{ text: other }] }) + "\n");
' "$T_REV1" "$REV1_RUN_ID" "$SHOW"
: > "$CALLS"
: > "$COMMENTS"
rc="$(export REFILL_TICKET_RUN_ID="$REV1_RUN_ID"; run_ticket "$T_REV1" rev1 feat/wb-rev1)"
unset REFILL_TICKET_RUN_ID
assert_eq "$rc" "0" "rev-1 run with only a rev-10 comment exits merged"
assert_eq "$(state_field "$TEST_TMP/state-rev1.json" writeback.writeback)" "written" "rev-1 posts its own comment (rev-10 is not a match)"
assert_eq "$(state_field "$TEST_TMP/state-rev1.json" writeback.idempotent_hit)" "" "rev-1 does not report an idempotent hit from rev-10's comment"
assert_eq "$(writeback_comment_count "$REV1_RUN_ID|$T_REV1|rev-1")" "1" "the rev-1 key line appears exactly once (not satisfied by rev-10)"
# The stub comment log only carries comments POSTED during the run: exactly the rev-1 line
# (the fixture's rev-10 line lives in the show JSON, not in the log). Under the old includes()
# match the pre-read would have counted the rev-10 line as a hit and posted nothing.
assert_eq "$(writeback_comment_count)" "1" "the run posted exactly the rev-1 line (rev-10 is not a match)"
assert_eq "$(create_dispatch_count)" "0" "rev-1-vs-rev-10 run creates or dispatches no task"

# ============================ negative 1: version changed ============================
# Claim rev-1, ticket moves to rev-2 before the writeback re-read. The fixture flip is driven
# by the stub itself (deterministic, no background race): STUB_FLIP_AFTER_SHOWN=1 serves the
# rev-1 fixture for the FIRST task show and rev-2 for every show after it.
mk_show "rev-1" '["item one"]'
remote="$TEST_TMP/remote-ver.git"
rm -rf "$remote"; git init -q --bare -b develop "$remote"
seed="$TEST_TMP/seed-ver"; rm -rf "$seed"; mkdir -p "$seed"
git -C "$seed" init -q -b develop
git -C "$seed" config user.email wb@test; git -C "$seed" config user.name wb
echo base > "$seed/base.txt"; git -C "$seed" add base.txt; git -C "$seed" commit -qm base
git -C "$seed" push -q "$remote" develop
repo="$TEST_TMP/repo-ver"
rm -rf "$repo"; git clone -q "$remote" "$repo"
git -C "$repo" config user.email wb@test; git -C "$repo" config user.name wb
git -C "$repo" checkout -q -b feat/wb-ver
printf 'verified writeback brief for %s\n' "$T_VER" > "$TEST_TMP/brief-ver.md"
mkdir -p "$TEST_TMP/runs-ver"
: > "$CALLS"
: > "$COMMENTS"
REPO_FOR_IMPL="$repo" IMPL_BRANCH=feat/wb-ver STUB_FLIP_AFTER_SHOWN=1 \
TICKET_RUN_HETERO="$RAILS/hetero" TICKET_RUN_REVIEW="$RAILS/review" \
TICKET_RUN_SUITES="$RAILS/suites.js" TICKET_RUN_HOT_PATH="$RAILS/hot-path.js" \
AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-ver" AUTOPILOT_TICKET_RUN_NO_COMMENT=1 \
timeout 90 bash "$TICKET_RUN" --brief "$TEST_TMP/brief-ver.md" --fleet-task "$T_VER" \
  --branch feat/wb-ver --repo-root "$repo" --out "$TEST_TMP/state-ver.json" --no-push \
  --impl-runner grok --impl-model grok-4.7 > "$TEST_TMP/out-ver" 2> "$TEST_TMP/err-ver"
ver_rc=$?
assert_neq "$(state_field "$TEST_TMP/state-ver.json" writeback.verdict)" "success" "version change is not a success verdict"
assert_eq "$(state_field "$TEST_TMP/state-ver.json" writeback.reason)" "version_changed" "version change is the recorded exception"
assert_eq "$(writeback_comment_count)" "0" "version changed posts no comment"
assert_eq "$(create_dispatch_count)" "0" "version-changed run creates or dispatches no task"
# MUST-FIX batch-exception-dropped: the version_changed exception is persisted into the batch
# results dir too (verdict=exception / reason=version_changed / writeback=not_written), so
# --writeback-report lists it instead of reporting an empty exception list.
ver_run_id="$(state_field "$TEST_TMP/state-ver.json" writeback.run_id)"
assert_eq "$(runs_record_count "$TEST_TMP/runs-ver")" "1" "version_changed persists exactly one batch record"
assert_eq "$(runs_record_field "$TEST_TMP/runs-ver" "$ver_run_id" verdict)" "exception" "persisted version_changed record carries verdict=exception"
assert_eq "$(runs_record_field "$TEST_TMP/runs-ver" "$ver_run_id" reason)" "version_changed" "persisted version_changed record carries the reason"
assert_eq "$(runs_record_field "$TEST_TMP/runs-ver" "$ver_run_id" writeback)" "not_written" "persisted version_changed record is not_written"

# ============================ negative 2: evidence missing ============================
node -e '
  const fs = require("fs");
  fs.writeFileSync(process.argv[1], JSON.stringify({ revision: "rev-ev",
    done_when_items: [{ text: "item with ref", evidence: "ev-1" }, { text: "item without ref", evidence: "" }],
    assignee: "alpha--seat", comments: [] }) + "\n");
' "$SHOW"
: > "$CALLS"
: > "$COMMENTS"
printf 'verified writeback brief for %s\n' "$T_EVI" > "$TEST_TMP/brief-evi.md"
rc="$(run_ticket "$T_EVI" evi)"
assert_neq "$(state_field "$TEST_TMP/state-evi.json" writeback.verdict)" "success" "missing evidence is not a success"
assert_eq "$(state_field "$TEST_TMP/state-evi.json" writeback.reason)" "evidence_missing" "missing evidence is the recorded exception"
assert_contains "$(state_field "$TEST_TMP/state-evi.json" writeback.gap)" "2" "gap names the unevidenced item number"
assert_eq "$(writeback_comment_count)" "0" "missing evidence posts no comment"
assert_eq "$(create_dispatch_count)" "0" "missing-evidence run creates or dispatches no task"
# MUST-FIX batch-exception-dropped: the evidence_missing exception persists into the batch
# results dir (run_ticket writes each run's records under runs-<label>).
evi_run_id="$(state_field "$TEST_TMP/state-evi.json" writeback.run_id)"
assert_eq "$(runs_record_count "$TEST_TMP/runs-evi")" "1" "evidence_missing persists exactly one batch record"
assert_eq "$(runs_record_field "$TEST_TMP/runs-evi" "$evi_run_id" verdict)" "exception" "persisted evidence_missing record carries verdict=exception"
assert_eq "$(runs_record_field "$TEST_TMP/runs-evi" "$evi_run_id" reason)" "evidence_missing" "persisted evidence_missing record carries the reason"
assert_eq "$(runs_record_field "$TEST_TMP/runs-evi" "$evi_run_id" writeback)" "not_written" "persisted evidence_missing record is not_written"

# ============================ negative 3: comment timeout (write never lands) ============================
mk_show "rev-to" '["item one"]'
: > "$CALLS"
: > "$COMMENTS"
printf 'verified writeback brief for %s\n' "$T_TO" > "$TEST_TMP/brief-to.md"
rc="$(export STUB_COMMENT_TIMEOUT=2; run_ticket "$T_TO" to)"
unset STUB_COMMENT_TIMEOUT
# verdict stays success (the run itself succeeded) but the writeback is NOT delivered:
assert_eq "$(state_field "$TEST_TMP/state-to.json" writeback.verdict)" "success" "run verdict stays success"
assert_eq "$(state_field "$TEST_TMP/state-to.json" writeback.writeback)" "not_written" "unconfirmed timeout is not a delivered writeback"
assert_eq "$(state_field "$TEST_TMP/state-to.json" writeback.reason)" "comment_timeout_unconfirmed" "timeout names the unconfirmed reason"
assert_eq "$(writeback_comment_count)" "0" "unconfirmed timeout posts no duplicate comment"
assert_eq "$(create_dispatch_count)" "0" "comment-timeout run creates or dispatches no task"
# MUST-FIX batch-exception-dropped: the undelivered writeback persists into the batch results
# dir (verdict=success but writeback=not_written), so --writeback-report lists it.
to_run_id="$(state_field "$TEST_TMP/state-to.json" writeback.run_id)"
assert_eq "$(runs_record_count "$TEST_TMP/runs-to")" "1" "unconfirmed timeout persists exactly one batch record"
assert_eq "$(runs_record_field "$TEST_TMP/runs-to" "$to_run_id" writeback)" "not_written" "persisted timeout record is not_written"

# ============================ negative 4: ticket unreadable ============================
: > "$CALLS"
: > "$COMMENTS"
printf 'verified writeback brief for %s\n' "$T_UNR" > "$TEST_TMP/brief-unr.md"
rc="$(export STUB_SHOW_FAIL=1; run_ticket "$T_UNR" unr)"
unset STUB_SHOW_FAIL
# The claim gate itself refuses an unreadable ticket (exit 4) before anything starts.
assert_eq "$rc" "4" "unreadable ticket refuses the run at the claim gate"
assert_eq "$(writeback_comment_count)" "0" "unreadable ticket posts no comment"
assert_eq "$(create_dispatch_count)" "0" "unreadable-ticket run creates or dispatches no task"

# ============================ negative 5: crashed judgement pass still persists a record ============================
# MUST-FIX batch-exception-dropped: when the writeback node pass CRASHES (here: a throwing lib
# via the AUTOPILOT_FLEET_TASK_JS seam), writeback_result must still persist a SYNTHETIC record
# (verdict=exception / reason=writeback_crashed / writeback=not_written) into the batch results
# dir before returning — otherwise --writeback-report emits an empty exception list while a
# refusal lives only on the per-run --out file.
mk_show "rev-crash" '["item one"]'
: > "$CALLS"
: > "$COMMENTS"
CRASH_LIB="$TEST_TMP/crash-lib.js"
printf 'throw new Error("crash injected for the batch-exception-dropped control");\n' > "$CRASH_LIB"
rc="$(export AUTOPILOT_FLEET_TASK_JS="$CRASH_LIB"; run_ticket "$T_CRASH" crash feat/wb-crash)"
unset AUTOPILOT_FLEET_TASK_JS
assert_eq "$rc" "0" "a crashed judgement pass still exits merged"
crash_run_id="$(state_field "$TEST_TMP/state-crash.json" writeback.run_id)"
assert_eq "$(runs_record_count "$TEST_TMP/runs-crash")" "1" "crashed judgement pass persists exactly one batch record"
assert_eq "$(runs_record_field "$TEST_TMP/runs-crash" "$crash_run_id" verdict)" "exception" "persisted crash record carries verdict=exception"
assert_eq "$(runs_record_field "$TEST_TMP/runs-crash" "$crash_run_id" reason)" "writeback_crashed" "persisted crash record carries reason=writeback_crashed"
assert_eq "$(runs_record_field "$TEST_TMP/runs-crash" "$crash_run_id" writeback)" "not_written" "persisted crash record is not_written"
assert_eq "$(writeback_comment_count)" "0" "crashed judgement pass posts no comment"
assert_eq "$(create_dispatch_count)" "0" "crashed judgement pass creates or dispatches no task"

# ============================ batch report: one summary + one exception list ============================
runs="$TEST_TMP/runs-batch"
mkdir -p "$runs"
cp "$TEST_TMP"/runs-ok/*.json "$runs/" 2>/dev/null || true
node -e '
  const fs = require("fs");
  fs.writeFileSync(process.argv[1] + "/ticket-run-" + process.argv[2] + "-run-x.json", JSON.stringify({
    run_id: "run-x", task: process.argv[2], verdict: "exception", reason: "version_changed",
    writeback: "not_written", comments: 0 }));
  fs.writeFileSync(process.argv[1] + "/ticket-run-" + process.argv[3] + "-run-y.json", "not json");
' "$runs" "$T_OK" "01WBCKBT000000000000000000"
comments_before="$(writeback_comment_count)"
report_out="$(timeout 60 bash "$SWEEP" --writeback-report --seat alpha --state-dir "$runs" --run-id batch-1 2>"$TEST_TMP/report.err")"
report_rc=$?
summary_lines="$(printf '%s\n' "$report_out" | grep -c '^\[batch\] ' || true)"
exc_lines="$(printf '%s\n' "$report_out" | grep -c '^\[batch-exceptions\] ' || true)"
assert_eq "$summary_lines" "1" "the batch report prints exactly one summary line"
assert_eq "$exc_lines" "1" "the batch report prints exactly one exception list"
assert_eq "$report_rc" "1" "a batch with exceptions exits non-zero"
assert_contains "$report_out" '"seen":3' "summary counts every record"
assert_contains "$report_out" '"reason":"version_changed"' "exception list carries the reason"
assert_contains "$report_out" '"reason":"record_unreadable"' "unreadable record is an exception"
assert_eq "$(create_dispatch_count)" "0" "the batch report creates no task"
assert_eq "$(writeback_comment_count)" "$comments_before" "the batch report posts no comment"

# ============================ report scoping: no dir is a usage error, not a temp-root fallback ============================
# MUST-FIX report-unscoped-json: --writeback-report with NEITHER --state-dir NOR
# AUTOPILOT_DISPATCH_RUNS_DIR must exit 2 (a usage error). It must NOT fall through to a shared
# temp root and fold unrelated *.json into this batch's summary.
scope_err="$TEST_TMP/report-scope.err"
env -u AUTOPILOT_DISPATCH_RUNS_DIR timeout 60 bash "$SWEEP" --writeback-report --seat alpha --run-id scope-1 2>"$scope_err"
scope_rc=$?
assert_eq "$scope_rc" "2" "report with no dir set exits 2 (usage error)"
assert_contains "$(cat "$scope_err")" "needs --state-dir or AUTOPILOT_DISPATCH_RUNS_DIR" "the no-dir refusal names the missing scope"

finalize_test