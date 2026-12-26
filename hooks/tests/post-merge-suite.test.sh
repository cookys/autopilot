# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# post-merge-suite.test.sh — the summary JSON must be written even when the base comparison fails,
# and the verdict must fail closed (new_red unknown, never green) instead of exiting early.
# RED (pre-fix): a base worktree add failure hit `exit 2` before the summary JSON was written, so
# new_red was undetermined and the run produced no post-merge.json at all.
# The scratch repo's only selected suite is red on head AND red on base, so a successful base
# comparison leaves new_red empty (a pre-existing red, not a new one) — that is what makes the
# positive control green and the failure case's "unknown" the only signal of trouble.
# Cases 6-9 cover --once: an existing receipt for the sha ends the call without running (green 0,
# red 1), a held per-sha lock ends it with 5, and a receipt naming a different sha does not
# suppress the run (positive control).
# suite-timeout-secs: 180
. "$(dirname "$0")/lib.sh"

PMS="$REPO_ROOT/scripts/post-merge-suite.sh"

# post-merge-suite calls `fleet` directly (not AUTOPILOT_FLEET_BIN). A no-op `fleet` first on PATH
# shadows lib.sh's sentinel so the real courier (and its outbound log) is never touched; every
# other PATH entry is kept so git/node/timeout still resolve.
FLEET_STUB_DIR="$TEST_TMP/fleet-stub"; mkdir -p "$FLEET_STUB_DIR"
printf '#!/bin/sh\nexit 0\n' > "$FLEET_STUB_DIR/fleet"; chmod +x "$FLEET_STUB_DIR/fleet"

make_repo() { # <dir>
  local d="$1"
  mkdir -p "$d"
  git -C "$d" init -q -b main
  git -C "$d" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
  mkdir -p "$d/scripts" "$d/hooks/tests"
  printf 'console.log("other");\n' > "$d/scripts/other.js"
  printf '#!/usr/bin/env bash\nnode "$ROOT/scripts/other.js" >/dev/null 2>&1 || true\nexit 1\n' \
    > "$d/hooks/tests/other.test.sh"
  git -C "$d" add -A
  git -C "$d" -c user.email=t@t -c user.name=t commit -q -m add-suite
  printf 'console.log("other-changed");\n' > "$d/scripts/other.js"
  git -C "$d" add -A
  git -C "$d" -c user.email=t@t -c user.name=t commit -q -m change
}

# Runs post-merge-suite in <repo>; sets PMS_RC and writes PMS_OUT/PMS_ERR. Extra args are env
# assignments applied to the run (e.g. AUTOPILOT_TEST_POST_MERGE_BASE_WT_FAIL=1).
run_pms() { # <repo> <out> [ENV=VAL ...]
  local repo="$1" out="$2"; shift 2
  local base head
  base=$(git -C "$repo" rev-parse HEAD~1)
  head=$(git -C "$repo" rev-parse HEAD)
  PMS_OUT="$TEST_TMP/pms.out"; PMS_ERR="$TEST_TMP/pms.err"
  ( cd "$repo" && env PATH="$FLEET_STUB_DIR:$PATH" \
      AUTOPILOT_GATE_RECEIPT=off AUTOPILOT_TEST_POST_MERGE_MAX_S=120 "$@" \
      bash "$PMS" --merged "$head" --base "$base" --notify test-user --out "$out" \
      >"$PMS_OUT" 2>"$PMS_ERR" )
  PMS_RC=$?
}

json_field() { # <file> <field>  -> prints the field (booleans as true/false, strings raw)
  node -e '
    const d = require(process.argv[1]);
    const v = d[process.argv[2]];
    process.stdout.write(typeof v === "boolean" ? String(v) : String(v ?? ""));
  ' "$1" "$2"
}

# ── Case 1: base comparison fails -> summary still written, new_red unknown, not green ──
REPO1="$TEST_TMP/repo1"; OUT1="$TEST_TMP/out1"; mkdir -p "$OUT1"
make_repo "$REPO1"
run_pms "$REPO1" "$OUT1" AUTOPILOT_TEST_POST_MERGE_BASE_WT_FAIL=1
assert_file_exists "$OUT1/post-merge.json" "case1: summary JSON written despite the base-compare failure"
assert_eq "true" "$(json_field "$OUT1/post-merge.json" new_red_unknown)" \
  "case1: new_red is reported unknown, not judged"
assert_contains "$(json_field "$OUT1/post-merge.json" base_error)" "base worktree add failed" \
  "case1: the failure reason is recorded in base_error"
if [ "$PMS_RC" -eq 0 ]; then rc1="1"; else rc1="0"; fi
assert_eq "0" "$rc1" "case1: a failed base comparison is not green (rc=$PMS_RC)"

# ── Case 2 (positive control): base comparison succeeds -> new_red judged, not unknown ──
REPO2="$TEST_TMP/repo2"; OUT2="$TEST_TMP/out2"; mkdir -p "$OUT2"
make_repo "$REPO2"
run_pms "$REPO2" "$OUT2"
assert_file_exists "$OUT2/post-merge.json" "case2: summary JSON written on a clean base comparison"
assert_eq "false" "$(json_field "$OUT2/post-merge.json" new_red_unknown)" \
  "case2: new_red is judged (not unknown) when the base comparison completes"
assert_eq "" "$(json_field "$OUT2/post-merge.json" base_error)" "case2: no base_error on success"

# ── Case 3 (negative control): run cut at the cap -> not_finished lists the real scheduled suite ──
# The scratch repo's head changes a file no suite references (full mode); the only entry the
# full run schedules there is an always-run suite, which sleeps until the cap cuts the run.
# Without the fix, the bounded selection re-read yields no list in full mode, so not_finished
# has no real path and this case is red.
REPO3="$TEST_TMP/repo3"; OUT3="$TEST_TMP/out3"; mkdir -p "$OUT3"
make_repo "$REPO3"
printf 'console.log("unreferenced");\n' > "$REPO3/scripts/unref.js"
printf '#!/bin/sh\nsleep 300\nexit 1\n' > "$REPO3/hooks/tests/check-js-syntax.test.sh"
git -C "$REPO3" add -A
git -C "$REPO3" -c user.email=t@t -c user.name=t commit -q -m full
run_pms "$REPO3" "$OUT3" AUTOPILOT_TEST_POST_MERGE_MAX_S=8
assert_eq "3" "$PMS_RC" "case3: a run cut at the cap exits 3 (rc=$PMS_RC)"
assert_eq "true" "$(json_field "$OUT3/post-merge.json" timed_out)" "case3: timed_out is true on a cut run"
assert_contains "$(json_field "$OUT3/post-merge.json" not_finished)" "hooks/tests/check-js-syntax.test.sh" \
  "case3: not_finished lists the real scheduled suite left running by the cut"
assert_not_contains "$(json_field "$OUT3/post-merge.json" not_finished)" "(selection unreadable)" \
  "case3: not_finished only falls back to (selection unreadable) when no list exists at all"

# ── Case 4 (negative control): suite output that echoes `scheduled:` must not enter not_finished ──
# JOBS=1 (serial): each suite's stdout streams straight into the run log. One suite prints
# `scheduled: nightly` and then sleeps past the cap; nightly was never selected, so it must not
# land in not_finished, while both suites that the cut really left unfinished must. Without the
# schedule-end marker (affected-suites) and the before-the-marker rule (this parser), nightly is
# read back as scheduled and this case is red.
REPO4="$TEST_TMP/repo4"; OUT4="$TEST_TMP/out4"; mkdir -p "$OUT4"
make_repo "$REPO4"
# two.test.sh references two.js (textually, like other.test.sh does) so the changed two.js stays
# selective; without the reference it would flip the run to full mode and nothing would schedule.
printf 'console.log("two");\n' > "$REPO4/scripts/two.js"
printf '#!/bin/sh\nnode "$ROOT/scripts/two.js" >/dev/null 2>&1 || true\nsleep 300\nexit 1\n' > "$REPO4/hooks/tests/two.test.sh"
printf '#!/bin/sh\necho "scheduled: nightly"\nsleep 300\nexit 1\n' > "$REPO4/hooks/tests/other.test.sh"
printf 'console.log("two-changed");\n' > "$REPO4/scripts/two.js"
git -C "$REPO4" add -A
git -C "$REPO4" -c user.email=t@t -c user.name=t commit -q -m sleepy
run_pms "$REPO4" "$OUT4" AUTOPILOT_POST_MERGE_JOBS=1 AUTOPILOT_TEST_POST_MERGE_MAX_S=8
assert_eq "3" "$PMS_RC" "case4: a cut serial run exits 3 (rc=$PMS_RC)"
assert_not_contains "$(json_field "$OUT4/post-merge.json" not_finished)" "nightly" \
  "case4: a scheduled: line printed by suite output after the marker is not counted"
assert_contains "$(json_field "$OUT4/post-merge.json" not_finished)" "hooks/tests/other.test.sh" \
  "case4: not_finished still lists the suite left running by the cut"
assert_contains "$(json_field "$OUT4/post-merge.json" not_finished)" "hooks/tests/two.test.sh" \
  "case4: not_finished lists the second suite left running by the cut"

# ── Case 5 (negative control): a value option as the last argument must fail fast, not spin ──
# Without the `[ $# -ge 2 ]` guard, `shift 2` fails to advance when the option has no value, so
# the arg loop spins forever and this times out with 124 instead of exiting 2.
timeout 5 bash "$PMS" --notify >"$TEST_TMP/pms-notify.out" 2>"$TEST_TMP/pms-notify.err"
assert_eq "2" "$?" "case5: --notify without a value exits 2 within 5 s (arg loop does not spin)"
assert_contains "$(cat "$TEST_TMP/pms-notify.err")" "post-merge-suite: --notify needs a value" \
  "case5: the error names the option that needs a value"
timeout 5 bash "$PMS" --merged >"$TEST_TMP/pms-merged.out" 2>"$TEST_TMP/pms-merged.err"
assert_eq "2" "$?" "case5: --merged without a value exits 2 within 5 s"
assert_contains "$(cat "$TEST_TMP/pms-merged.err")" "post-merge-suite: --merged needs a value" \
  "case5: the error names --merged"

# ── --once helpers (cases 6-9) ──

# Runs post-merge-suite --once in <repo>; the lock state is pinned under TEST_TMP so a --once run
# never touches the real state dir. Sets PMS_RC and writes PMS_OUT/PMS_ERR.
run_pms_once() { # <repo> <out> [ENV=VAL ...]
  local repo="$1" out="$2"; shift 2
  local base head
  base=$(git -C "$repo" rev-parse HEAD~1)
  head=$(git -C "$repo" rev-parse HEAD)
  PMS_OUT="$TEST_TMP/pms-once.out"; PMS_ERR="$TEST_TMP/pms-once.err"
  ( cd "$repo" && env PATH="$FLEET_STUB_DIR:$PATH" \
      AUTOPILOT_GATE_RECEIPT=off AUTOPILOT_TEST_POST_MERGE_MAX_S=120 XDG_STATE_HOME="$TEST_TMP/state" \
      "$@" bash "$PMS" --once --merged "$head" --base "$base" --notify test-user --out "$out" \
      >"$PMS_OUT" 2>"$PMS_ERR" )
  PMS_RC=$?
}

# A fake repo whose selected suite touches <marker> when it runs, so "no test ran" is observable.
make_repo_with_marker() { # <dir> <marker>
  make_repo "$1"
  printf '#!/usr/bin/env bash\ntouch "%s"\nnode "$ROOT/scripts/other.js" >/dev/null 2>&1 || true\nexit 1\n' "$2" \
    > "$1/hooks/tests/other.test.sh"
  printf 'console.log("other-changed-2");\n' > "$1/scripts/other.js"
  git -C "$1" add -A
  git -C "$1" -c user.email=t@t -c user.name=t commit -q -m marker-suite
}

# Writes a merge-gate receipt note on <attach-to> whose sha field names <content-sha>.
write_receipt_note() { # <repo> <attach-to> <content-sha> <result>
  git -C "$1" -c user.email=t@t -c user.name=t notes --ref=refs/notes/merge-gate-receipts add \
    -m "{\"sha\":\"$3\",\"result\":\"$4\",\"time\":\"2026-12-26T00:00:00Z\"}" "$2"
}

# ── Case 6: --once with a green receipt for the sha -> exit 0, no test ran ──
REPO6="$TEST_TMP/repo6"; OUT6="$TEST_TMP/out6"; mkdir -p "$OUT6"
make_repo_with_marker "$REPO6" "$TEST_TMP/marker6"
head6=$(git -C "$REPO6" rev-parse HEAD)
write_receipt_note "$REPO6" "$head6" "$head6" green
run_pms_once "$REPO6" "$OUT6"
assert_eq "0" "$PMS_RC" "case6: a green receipt ends the call with 0 (rc=$PMS_RC)"
assert_contains "$(cat "$PMS_OUT")" "receipt exists sha=$head6 result=green" "case6: prints the receipt line"
assert_file_absent "$TEST_TMP/marker6" "case6: no test ran"
assert_file_absent "$OUT6/post-merge.json" "case6: no run summary was written"

# ── Case 7: --once with a red receipt for the sha -> exit 1, no test ran ──
REPO7="$TEST_TMP/repo7"; OUT7="$TEST_TMP/out7"; mkdir -p "$OUT7"
make_repo_with_marker "$REPO7" "$TEST_TMP/marker7"
head7=$(git -C "$REPO7" rev-parse HEAD)
write_receipt_note "$REPO7" "$head7" "$head7" red
run_pms_once "$REPO7" "$OUT7"
assert_eq "1" "$PMS_RC" "case7: a red receipt ends the call with 1 (rc=$PMS_RC)"
assert_contains "$(cat "$PMS_OUT")" "receipt exists sha=$head7 result=red" "case7: prints the receipt line"
assert_file_absent "$TEST_TMP/marker7" "case7: no test ran"
assert_file_absent "$OUT7/post-merge.json" "case7: no run summary was written"

# ── Case 8: --once while another process holds the per-sha lock -> exit 5, no test ran ──
REPO8="$TEST_TMP/repo8"; OUT8="$TEST_TMP/out8"; mkdir -p "$OUT8"
make_repo_with_marker "$REPO8" "$TEST_TMP/marker8"
head8=$(git -C "$REPO8" rev-parse HEAD)
once_dir8="$TEST_TMP/state/autopilot-dev/post-merge-once"
mkdir -p "$once_dir8"
{ exec {holder8_fd}>"$once_dir8/$head8.lock"; } 2>/dev/null || fail "case8: cannot open the holder lock file"
flock -n "$holder8_fd" || fail "case8: cannot take the holder lock"
run_pms_once "$REPO8" "$OUT8"
assert_eq "5" "$PMS_RC" "case8: a held lock ends the call with 5 (rc=$PMS_RC)"
assert_contains "$(cat "$PMS_OUT")" "already running sha=$head8" "case8: prints the already-running line"
assert_file_absent "$TEST_TMP/marker8" "case8: no test ran"
assert_file_absent "$OUT8/post-merge.json" "case8: no run summary was written"

# ── Case 9 (positive control): the receipt names a different sha -> the run proceeds as usual ──
REPO9="$TEST_TMP/repo9"; OUT9="$TEST_TMP/out9"; mkdir -p "$OUT9"
make_repo_with_marker "$REPO9" "$TEST_TMP/marker9"
head9=$(git -C "$REPO9" rev-parse HEAD)
base9=$(git -C "$REPO9" rev-parse HEAD~1)
write_receipt_note "$REPO9" "$head9" "$base9" green
run_pms_once "$REPO9" "$OUT9"
assert_eq "0" "$PMS_RC" "case9: a receipt for another sha does not suppress the run (rc=$PMS_RC)"
assert_file_exists "$OUT9/post-merge.json" "case9: the run wrote its summary"
assert_file_exists "$TEST_TMP/marker9" "case9: the suite actually ran"
assert_not_contains "$(cat "$PMS_OUT")" "receipt exists" "case9: no receipt line"

finalize_test "post-merge-suite"
