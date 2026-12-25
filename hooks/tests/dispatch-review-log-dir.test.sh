# fast-gate: full-only (re-invokes dispatch-review.sh end to end; same class as verdict-reask)
# isolation-exempt: re-invokes a dispatch rail end to end (same class as dispatch-detach-functions.test.sh; the rail's sandbox preflight needs the host namespace)
#!/usr/bin/env bash
# dispatch-review-log-dir.test.sh — the review raw log lives in review-logs/ under the runs
# directory, never in the temp root (Fleet-Task 01MAEJYRZ78J2R6PKNBTW3730B).
#
# The review rail never deletes its own raw log at exit (the caller reads `raw_log` after the
# process ends, on reviewed AND no_verdict exits), so the temp root accumulated thousands of
# dispatch-review-log-* files. The log now lands in <runs dir>/review-logs/ (0700 dir, 0600
# file, author-logs pattern) and every dispatch start prunes own-format files older than
# 3 days via the shared sweeper in scripts/lib/repo-identity.sh.
#
#   (a) success: raw_log points at a real file under review-logs/ with the engine's output;
#       the temp root gains no dispatch-review-log-*
#   (b) failure (runner exits nonzero): same, with the failure chrome in the log
#   (c) sweep negative control built in: a 4-day-old matching file is pruned at the next
#       dispatch start, while a 1-day-old matching file, a differently named file and a
#       symlink survive — and the freshly created log of the run itself is kept.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STABLE_POLLS=1
. "$(dirname "$0")/lib.sh"

DR="$REPO_ROOT/scripts/dispatch-review.sh"
# Tests never call the real fleet CLI (hetero-child-event's `timeout 5 fleet whoami`).
mkdir -p "$TEST_TMP/fakebin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$TEST_TMP/fakebin/fleet"
chmod +x "$TEST_TMP/fakebin/fleet"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/fakebin/fleet"

# Pin the runs directory: everything the rail persists lands HERE, deterministically.
RUNS="$TEST_TMP/runs"
mkdir -p "$RUNS"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS"
LOGDIR="$RUNS/review-logs"

DIFF="$TEST_TMP/d.diff"
cat > "$DIFF" <<'DIFF_EOF'
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
DIFF_EOF

# Fake codex runner: (ok) emits a valid anchored verdict; (fail) writes recognizable stderr
# and exits 7. Both record everything they would have printed, so the raw_log content check
# has a stable needle.
cat > "$TEST_TMP/fake-runner.sh" <<'RUNNER_EOF'
#!/usr/bin/env bash
prompt="$(cat)"
case "${FAKE_SEQ:-ok}" in
  ok)
    begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
    end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
    [ -n "$begin" ] && [ -n "$end" ] || { echo "fake-runner: no framing markers on stdin" >&2; exit 9; }
    printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=closure; evidence=an anchored English verdict was produced; conclusion=no in-scope blocker remains\n%s\n' "$begin" "$end"
    ;;
  fail)
    echo "fake-runner boom marker rc-7" >&2
    exit 7
    ;;
esac
RUNNER_EOF
chmod +x "$TEST_TMP/fake-runner.sh"
FAKE="$TEST_TMP/fake-runner.sh"

json_field() { # <file> <field>
  node -e 'const fs=require("fs"); const o=JSON.parse(fs.readFileSync(process.argv[1],"utf8").trim().split("\n").filter(l=>l.startsWith("{")).pop());
    const v=o[process.argv[2]];
    process.stdout.write(v===undefined?"<missing>":(v===null?"<null>":String(v)));' "$1" "$2"
}
# temp_root_review_logs — dispatch-review-log-* files sitting directly in the TEMP ROOT
temp_root_review_logs() { find "$TMPDIR" -maxdepth 1 -name 'dispatch-review-log-*' 2>/dev/null | wc -l | tr -d ' '; }

run_review() { # <tag>
  bash "$DR" --runner codex --model gpt-test --diff-file "$DIFF" --bin "$FAKE" --timeout 30s \
    > "$TEST_TMP/out-$1.json" 2> "$TEST_TMP/err-$1.txt"
}

# ── (a) success ──────────────────────────────────────────────────────────────
FAKE_SEQ=ok run_review ok
RC_OK=$?
assert_eq "0" "$RC_OK" "ok: review exits 0"
assert_eq "reviewed" "$(json_field "$TEST_TMP/out-ok.json" status)" "ok: status reviewed"
RAW="$(json_field "$TEST_TMP/out-ok.json" raw_log)"
assert_contains "$RAW" "$LOGDIR/" "ok: raw_log is under the runs dir's review-logs/"
assert_file_exists "$RAW" "ok: raw_log file exists (the caller reads it after the rail exits)"
assert_contains "$(cat "$RAW" 2>/dev/null)" "VERDICT: SHIP-AS-IS" "ok: raw_log carries the engine output"
[ -f "$RAW" ] && [ ! -L "$RAW" ] && assert_eq "600" "$(stat -c %a "$RAW" 2>/dev/null | cut -c1-3 | sed 's/^0*//')" "ok: raw_log file is 0600"
assert_eq "0" "$(temp_root_review_logs)" "ok: the temp root gains no dispatch-review-log-*"

# ── (b) failure: the log must survive exactly as on the success path ─────────
FAKE_SEQ=fail run_review fail
RC_FAIL=$?
assert_neq "0" "$RC_FAIL" "fail: runner rc 7 is a nonzero exit"
assert_eq "no_verdict" "$(json_field "$TEST_TMP/out-fail.json" status)" "fail: status no_verdict"
RAW="$(json_field "$TEST_TMP/out-fail.json" raw_log)"
assert_contains "$RAW" "$LOGDIR/" "fail: raw_log is under review-logs/"
assert_file_exists "$RAW" "fail: raw_log file exists on the failure path too"
assert_contains "$(cat "$RAW" 2>/dev/null)" "fake-runner boom marker rc-7" "fail: raw_log carries the failure chrome"
assert_eq "0" "$(temp_root_review_logs)" "fail: the temp root gains no dispatch-review-log-*"

# ── (c) the 3-day sweep at dispatch start: exactly the expired own-format file goes ──
mkdir -p "$LOGDIR"
OLD_LOG="$LOGDIR/dispatch-review-log-old444"
NEW_LOG="$LOGDIR/dispatch-review-log-new111"
OTHER="$LOGDIR/not-a-review-log"
LNK="$LOGDIR/dispatch-review-log-lnk222"
LNK_TARGET="$TEST_TMP/lnk-target.txt"
printf 'old log body\n' > "$OLD_LOG";  touch -d '4 days ago' "$OLD_LOG"
printf 'new log body\n' > "$NEW_LOG";  touch -d '1 days ago' "$NEW_LOG"
printf 'other scratch\n' > "$OTHER";   touch -d '4 days ago' "$OTHER"
printf 'link target body\n' > "$LNK_TARGET"
ln -s "$LNK_TARGET" "$LNK"; touch -d '4 days ago' "$LNK_TARGET"

FAKE_SEQ=ok run_review sweep
RC_SWEEP=$?
assert_eq "0" "$RC_SWEEP" "sweep: review exits 0"
[ -e "$OLD_LOG" ] && fail "sweep: the 4-day-old matching file was NOT pruned" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
assert_file_exists "$NEW_LOG" "sweep: the 1-day-old matching file survives"
assert_file_exists "$OTHER" "sweep: a differently named file is untouched"
[ -L "$LNK" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) || fail "sweep: the symlink survived"
assert_contains "$(cat "$LNK_TARGET" 2>/dev/null)" "link target body" "sweep: the symlink target is untouched"
assert_file_exists "$(json_field "$TEST_TMP/out-sweep.json" raw_log)" "sweep: this run's own fresh log is kept"
assert_eq "0" "$(temp_root_review_logs)" "sweep: still no dispatch-review-log-* in the temp root"

# Negative control for the sweep assertion itself: a 4-day-old matching file placed in the
# temp root is NOT this rail's job (it must never sweep the temp root) — it survives, which
# is what pins "the pruner only ever touches review-logs/".
OLD_IN_ROOT="$TMPDIR/dispatch-review-log-root99"
printf 'root body\n' > "$OLD_IN_ROOT"; touch -d '4 days ago' "$OLD_IN_ROOT"
FAKE_SEQ=ok run_review root
assert_file_exists "$OLD_IN_ROOT" "negative control: the rail never prunes the temp root"

# ── (d) degraded path: runs dir refused (symlink leaf) → the fallback raw log still exists ──
# runtime-paths refuses a symlink as the runs-dir leaf; the rail must carry on with the
# temp-root fallback (author-rail shape) instead of dying on set -u or a missing log.
mkdir -p "$TEST_TMP/runs-real"
ln -s "$TEST_TMP/runs-real" "$TEST_TMP/runs-link"
AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-link" FAKE_SEQ=ok run_review degraded
RC_DEG=$?
assert_eq "0" "$RC_DEG" "degraded: the review still exits 0 when the runs dir is refused"
RAW="$(json_field "$TEST_TMP/out-degraded.json" raw_log)"
assert_eq "reviewed" "$(json_field "$TEST_TMP/out-degraded.json" status)" "degraded: status reviewed"
assert_file_exists "$RAW" "degraded: raw_log points at a real file"
assert_contains "$(cat "$RAW" 2>/dev/null)" "VERDICT: SHIP-AS-IS" "degraded: raw_log carries the engine output"

finalize_test
