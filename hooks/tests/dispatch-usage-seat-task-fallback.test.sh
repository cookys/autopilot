#!/usr/bin/env bash
# dispatch-usage-seat-task-fallback.test.sh — seat/upstream fallbacks in the dispatch_usage/1 ledger.
#
# (a) scripts/lib/dispatch-usage.js: when the seat is empty but the upstream task id is known, the row's
#     seat falls back to the task's assignee address (`<fleet> task show <id> --json`, FLEET_BIN stub here),
#     with seat_source "upstream_assignee". A failing fleet leaves the seat null and the write still succeeds;
#     a seat resolved from env never calls fleet at all.
# (b) scripts/dispatch-review.sh: with no AUTOPILOT_UPSTREAM_TASK_ID but --head-sha in a git repo, the head
#     commit's `Fleet-Task: <26-code>` trailer is exported as AUTOPILOT_UPSTREAM_TASK_ID.
# Sandbox HOME + AUTOPILOT_STATE_DIR; no network, no real fleet.
. "$(dirname "$0")/lib.sh"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_STATE_DIR="$(mktemp -d -p /dev/shm autopilot-test-dul-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_STATE_DIR"; cleanup_test_tmp' EXIT
export DISPATCH_QUIET=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_IDENTITY_CACHE=0   # never read or write the real identity cache
export AUTOPILOT_HUB_BREAKER=0      # the fallback probe is a plain spawn; no breaker state on the host
# Every fleet-family env var cleared: cases below set exactly what they test.
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT FLEET_BIN \
  AUTOPILOT_FLEET_TASK AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_UPSTREAM_MESSAGE_ID \
  AUTOPILOT_REQUESTER_MEMBER CLAUDE_CODE_SESSION_ID 2>/dev/null || true

eq() { assert_eq "$2" "$1" "$3"; }
raw_rows() { cat "$AUTOPILOT_STATE_DIR"/dispatch-usage-*.jsonl 2>/dev/null; }
rows() {
  raw_rows | node -e '
    const last = new Map();
    for (const l of require("fs").readFileSync(0, "utf8").split("\n").filter(Boolean)) { const r = JSON.parse(l); last.set(r.run_id, l); }
    for (const l of last.values()) console.log(l);'
}
reset_rows() { rm -f "$AUTOPILOT_STATE_DIR"/dispatch-usage-*.jsonl; }
# row_get <n> <js expression over r>
row_get() {
  rows | sed -n "${1}p" | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = eval(process.argv[1]); process.stdout.write(v === null || v === undefined ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$2"
}

# ---- fake fleet: answers `task show <id> --json` with a task whose assignee is cookys/h/seat-x -----------
FAKE_FLEET="$TEST_TMP/fake-fleet"
FAKE_FLEET_MARKER="$TEST_TMP/fake-fleet-called"
TASK_ID="01M9K9EM79K96S5PTNVZQ6WQER"   # 26 Crockford chars, the shape the writer validates
cat > "$FAKE_FLEET" <<'EOS'
#!/usr/bin/env bash
touch "$FAKE_FLEET_MARKER"
if [ "$1 $2" = "task show" ] && [ "$3" = "$FAKE_TASK_ID" ] && [ "$4" = "--json" ]; then
  printf '{"task_id":"%s","state":"running","assignee":"seat-x","assignee_addr":"cookys/h/seat-x@sess-1"}\n' "$FAKE_TASK_ID"
  exit 0
fi
exit 1
EOS
chmod +x "$FAKE_FLEET"
export FAKE_FLEET_MARKER FAKE_TASK_ID="$TASK_ID"
export FLEET_BIN="$FAKE_FLEET"   # every case below resolves the fleet binary through FLEET_BIN

# ---- (i) no seat env, no session id, upstream known: seat is the task's assignee -------------------------
reset_rows
res="$TEST_TMP/res.json"; printf '{"runner":"grok","model":"m","status":"committed","run_id":"seat-fb-1"}\n' > "$res"
node "$REPO_ROOT/scripts/lib/dispatch-usage.js" append --from-result "$res" --role author \
  --run-id seat-fb-1 --ended-at 1793000000 --wall-secs 5 --upstream-task-id "$TASK_ID" 2>"$TEST_TMP/i.err"
eq "0" "$?" "(i) writer exits 0"
eq "1" "$(rows | grep -c . || true)" "(i) exactly one row"
eq "cookys/h/seat-x" "$(row_get 1 r.seat)" "(i) seat is the task assignee (@suffix dropped)"
eq "upstream_assignee" "$(row_get 1 r.seat_source)" "(i) seat_source is upstream_assignee"
eq "$TASK_ID" "$(row_get 1 r.upstream.task_id)" "(i) upstream task recorded"
eq "cookys/h/seat-x" "$(row_get 1 r.requester.member)" "(i) requester.member defaults to the fallback seat"
assert_file_exists "$FAKE_FLEET_MARKER" "(i) the fake fleet was called"
rm -f "$FAKE_FLEET_MARKER"

# ---- (ii) negative control: fake fleet exits 1 -> seat stays null, the write still succeeds --------------
cat > "$FAKE_FLEET" <<'EOS'
#!/usr/bin/env bash
exit 1
EOS
reset_rows
node "$REPO_ROOT/scripts/lib/dispatch-usage.js" append --from-result "$res" --role author \
  --run-id seat-fb-2 --ended-at 1793000001 --upstream-task-id "$TASK_ID" 2>"$TEST_TMP/ii.err"
eq "0" "$?" "(ii) writer still exits 0 when fleet fails"
eq "1" "$(rows | grep -c . || true)" "(ii) row still written"
eq "null" "$(row_get 1 r.seat)" "(ii) seat stays null on fleet failure"
eq "null" "$(row_get 1 r.seat_source)" "(ii) seat_source stays null"
eq "$TASK_ID" "$(row_get 1 r.upstream.task_id)" "(ii) upstream task still recorded"
rm -f "$FAKE_FLEET_MARKER"

# ---- (iii) env FLEET_ADDRESS wins: seat from env, fake fleet never called --------------------------------
reset_rows
FLEET_ADDRESS="ns/cour/env-seat" node "$REPO_ROOT/scripts/lib/dispatch-usage.js" append --from-result "$res" --role author \
  --run-id seat-fb-4 --ended-at 1793000003 --upstream-task-id "$TASK_ID" 2>"$TEST_TMP/iii.env"
eq "0" "$?" "(iii) writer exits 0"
eq "ns/cour/env-seat" "$(row_get 1 r.seat)" "(iii) seat from env wins"
eq "env" "$(row_get 1 r.seat_source)" "(iii) seat_source is env"
assert_file_absent "$FAKE_FLEET_MARKER" "(iii) the fake fleet was NOT called when env gave the seat"
rm -f "$FAKE_FLEET_MARKER"

# ---- (b) dispatch-review trailer: head commit's Fleet-Task line becomes AUTOPILOT_UPSTREAM_TASK_ID -------
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
REPO="$TEST_TMP/trailer-repo"; mkdir -p "$REPO"
$GIT -C "$REPO" init -q
printf 'x\n' > "$REPO/f.txt"
$GIT -C "$REPO" add f.txt
$GIT -C "$REPO" commit -q -m "feat: trailer test

Fleet-Task: $TASK_ID"
SHA="$($GIT -C "$REPO" rev-parse HEAD)"
# Extract the trailer-binding definitions from the script and drive them in the repo (the whole rail is
# not sourced: it would reach for real runners). The definitions are the script's own bytes, so the test
# drives what ships. The range covers review_bind_upstream_task_from_head AND its helper
# review_bind_task_trailer through the script's own invocation line — the first calls the second, and
# an extraction that stops at the first closing brace drops the helper and reads the commit's
# trailer line out of scope (32b21a9e7b split the two functions apart).
FN_FILE="$TEST_TMP/trailer-fn.sh"
awk '/^review_bind_upstream_task_from_head\(\) \{$/{f=1} f{print} /^review_bind_upstream_task_from_head \|\| true$/{exit}' "$REPO_ROOT/scripts/dispatch-review.sh" > "$FN_FILE"
assert_file_exists "$FN_FILE" "(b) the trailer function was extracted from dispatch-review.sh"
# Needle is the helper's own commit read: git's FORMAL trailer parsing, not a scan of the raw
# message. A "Fleet-Task:" line in the commit BODY is not a trailer, so the binder must ask git
# for the trailer (scripts/dispatch-review.sh review_bind_task_trailer; same rule as
# scripts/lib/fleet-task-ref.js). This string occurs only inside the helper, so it still proves
# the extraction range reached past the first closing brace.
assert_contains "$(cat "$FN_FILE")" "log -1 --format='%(trailers:key=Fleet-Task,valueonly,unfold)'" "(b) the extracted function reads the commit's Fleet-Task trailer via git trailer parsing"
(
  cd "$REPO" || exit 1
  HEAD_SHA="$SHA"
  unset AUTOPILOT_UPSTREAM_TASK_ID
  . "$FN_FILE"
  review_bind_upstream_task_from_head
  printf '%s' "${AUTOPILOT_UPSTREAM_TASK_ID:-}"
) > "$TEST_TMP/trailer.out"
eq "$TASK_ID" "$(cat "$TEST_TMP/trailer.out")" "(b) head commit trailer exported as AUTOPILOT_UPSTREAM_TASK_ID"
# negative control: no trailer in the commit -> env untouched, function still exits 0
$GIT -C "$REPO" commit -q --allow-empty -m "chore: no trailer"
SHA2="$($GIT -C "$REPO" rev-parse HEAD)"
(
  cd "$REPO" || exit 1
  HEAD_SHA="$SHA2"
  unset AUTOPILOT_UPSTREAM_TASK_ID
  . "$FN_FILE"
  review_bind_upstream_task_from_head
  printf 'rc=%s id=%s' "$?" "${AUTOPILOT_UPSTREAM_TASK_ID:-}"
) > "$TEST_TMP/trailer2.out"
eq "rc=0 id=" "$(cat "$TEST_TMP/trailer2.out")" "(b) no trailer leaves the env untouched (negative control)"
# explicit env wins over the trailer
(
  cd "$REPO" || exit 1
  HEAD_SHA="$SHA"
  export AUTOPILOT_UPSTREAM_TASK_ID="01M9ZZZZZZZZZZZZZZZZZZZZZZ"
  . "$FN_FILE"
  review_bind_upstream_task_from_head
  printf '%s' "${AUTOPILOT_UPSTREAM_TASK_ID:-}"
) > "$TEST_TMP/trailer3.out"
eq "01M9ZZZZZZZZZZZZZZZZZZZZZZ" "$(cat "$TEST_TMP/trailer3.out")" "(b) explicit AUTOPILOT_UPSTREAM_TASK_ID wins over the trailer"

finalize_test