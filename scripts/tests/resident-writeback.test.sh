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
: > "$CALLS"; : > "$COMMENTS"
export FAKE_CALLS="$CALLS" FAKE_SHOW_JSON="$SHOW" FAKE_COMMENTS="$COMMENTS"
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
    # STUB_FLIP_AFTER_SHOWN=1: serve the fixture as-is for the FIRST show, then a rev-2 copy
    # for every show after it (deterministic version-change negative control).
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
printf '{"runner":"agy","model":"gemini-4-neon-high","status":"reviewed","verdict":"SHIP-AS-IS"}\n'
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

# ============================ retry idempotency: timeout then readback, no duplicate ============================
# A re-entered run (fixed run id) whose comment ALREADY landed on the ticket: the write times
# out, the readback finds the key, and NO second comment is posted. The ticket's comments
# carry the EXACT key this run will compute, so the readback match is deterministic.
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
rc="$(export REFILL_TICKET_RUN_ID="$IDEM_RUN_ID" STUB_COMMENT_TIMEOUT=1; run_ticket "$T_IDEM" idem feat/wb-idem)"
unset REFILL_TICKET_RUN_ID STUB_COMMENT_TIMEOUT
assert_eq "$rc" "0" "re-entered run with a landed comment still exits merged"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.writeback)" "written" "idempotent re-run reports written"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.idempotent_hit)" "true" "idempotent re-run flags the readback hit"
assert_eq "$(state_field "$TEST_TMP/state-idem.json" writeback.comments)" "0" "idempotent re-run posted no NEW comment"
# The readback guard must fire: the run attempted the write ONCE (the timed-out attempt), found
# the key already on the ticket, and posted NO second comment with the same key.
idem_attempts="$(grep -c '^task comment' "$CALLS" 2>/dev/null)" || idem_attempts=0
assert_eq "$idem_attempts" "1" "idempotent re-run attempted the write exactly once (no blind retry)"
assert_eq "$(writeback_comment_count "$IDEM_RUN_ID|$T_IDEM|rev-ok")" "1" "the key appears exactly once on the ticket (no duplicate)"
assert_eq "$(create_dispatch_count)" "0" "idempotent re-run creates or dispatches no task"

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

finalize_test