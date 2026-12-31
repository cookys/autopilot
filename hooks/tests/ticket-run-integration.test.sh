# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

# ---- 5. red ----
make_repo red
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'fail\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-red.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "1" "red exits 1"
assert_eq "red" "$(jfield "$TICKET_OUT" terminal)" "terminal red"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "review ok before red"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped after red"
# the suites fake ran inside the repo on the right base
SUITES_ARGS="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.tests_log)||"")' "$TICKET_OUT")"
assert_file_exists "$SUITES_ARGS" "red attaches the tests log path"

# ---- 6. dry_run ----
make_repo dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-dry.json"
BEFORE_FEAT="$(git -C "$WORK" rev-parse feat/ticket)"
BEFORE_DEVELOP="$(git -C "$WORK" rev-parse develop)"
run_ticket "$WORK" "$STATE" --dry-run
assert_eq "$TICKET_RC" "0" "dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "terminal dry_run"
# nothing executed: branch tips and fake-mode reads untouched
assert_eq "$BEFORE_FEAT" "$(git -C "$WORK" rev-parse feat/ticket)" "dry-run did not move feat/ticket"
assert_eq "$BEFORE_DEVELOP" "$(git -C "$WORK" rev-parse develop)" "dry-run did not move develop"
assert_file_absent "$WORK/impl.txt" "dry-run ran no implementer"
assert_contains "$TICKET_OUT" '"dry_run"' "state json says dry_run"

# ---- 7. suites run at the $BRANCH tip in the run worktree (lev-trgap2 gap 3) ----
make_repo suites_branch
printf 'committed_on_develop\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-suites-branch.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "checkout-before-suites exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "checkout-before-suites still merges"
# The stub records where it actually ran: a detached worktree at the branch tip, so the
# branch name is empty but HEAD == the branch tip. Repo-root stays on develop (the
# checkout it used to need is gone).
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt")"
assert_contains "$FAKE_ARGS" "SHOW_HEAD=$(git -C "$WORK" rev-parse feat/ticket)" "suites ran at the branch tip in the run worktree"
# The suites script lives in the plugin checkout, not in --repo-root: without --root it
# diffs the plugin checkout and selects nothing (01M9KDZ5R4 merged after "selected 0 of 1355").
assert_contains "$FAKE_ARGS" "--root
" "suites get an explicit --root (the run worktree)"
assert_eq "develop" "$(git -C "$WORK" branch --show-current)" "repo-root was never checked out — it still sits on develop"
TESTS_LOG_PATH="$(step_field "$TICKET_OUT" tests log)"
assert_file_exists "$TESTS_LOG_PATH" "tests step records its log"
assert_eq "0" "$(git -C "$WORK" worktree list --porcelain 2>/dev/null | grep -c "ticket-run-wt" || true)" "the run worktree is removed on exit"

# ---- 7b. a pretty-printed (multi-line) rail result is still read (01M9KVHA1C misread it as impl_failed) ----
make_repo pretty_json
printf 'committed_pretty\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-pretty.json"
run_ticket "$WORK" "$STATE"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "multi-line rail JSON is parsed, run merges"

# ---- 7c. lev-trgap2 gap 1 (01M9YRR4CV): a committed dispatch whose result JSON never
# reached stdout is still read from the log — not judged impl_failed on an empty capture.
# The fake commits for real but prints the rail JSON to stderr only (stdout empty).
make_repo stderr_json
printf 'committed_stderr_only\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-stderr-json.json"
run_ticket "$WORK" "$STATE"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "a committed dispatch with empty stdout still merges (log fallback)"
assert_eq "ok" "$(step_field "$TICKET_OUT" impl status)" "impl step is ok when the log carries the result JSON"
IMPL_LOG_PATH="$(step_field "$TICKET_OUT" impl log)"
assert_file_exists "$IMPL_LOG_PATH" "impl step records its log"
assert_contains "$(cat "$IMPL_LOG_PATH" 2>/dev/null)" '"status":"committed"' "the impl log carries the rail result the gate read"

# ---- 7d. lev-trgap2 gap 3 (01M9YRR4CV): an untracked file at repo-root that the branch
# ALSO carries no longer kills the run. RED pre-fix: `git checkout feat/ticket` at
# repo-root fails (checkout_rc=1, terminal red) because the untracked b.txt would be
# overwritten by the branch's tracked b.txt. Post-fix the suites and the merge run in a
# detached run worktree; repo-root is never checked out and the untracked file stays.
make_repo wt_clash
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
# The branch already carries b.txt (make_repo commits it on feat/ticket); repo-root sits
# on develop, where an untracked b.txt collides with the checkout.
printf 'untracked operator file\n' > "$WORK/b.txt"
STATE="$TEST_TMP/state-wt-clash.json"
run_ticket "$WORK" "$STATE" --from-branch feat/ticket
assert_eq "$TICKET_RC" "0" "wt-clash: the run exits 0 despite the repo-root collision"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "wt-clash: terminal merged — the checkout never ran at repo-root"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "wt-clash: tests step ok in the run worktree"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "wt-clash: merge step ok"
assert_eq "untracked operator file" "$(cat "$WORK/b.txt" 2>/dev/null)" "wt-clash: the repo-root untracked file is untouched"
assert_eq "develop" "$(git -C "$WORK" branch --show-current)" "wt-clash: repo-root still sits on develop"
assert_contains "$(git -C "$WORK" log --format=%s develop | head -1)" "Merge feat/ticket" "wt-clash: the merge landed on develop"

# Filesystem failures in the fast-root fallback and collision backup stay nonfatal.
make_repo fs_fallback
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$TEST_TMP/fast-fallback" "$TEST_TMP/fs-fake-bin"
printf 'not a directory\n' > "$TEST_TMP/fast-fallback/tmp"
printf 'operator file\n' > "$WORK/b.txt"
FS_REAL_MKDIR="$(command -v mkdir)"
cat > "$TEST_TMP/fs-fake-bin/mkdir" <<EOF
#!/usr/bin/env bash
case "\$*" in *ticket-run-develop-backup-*/files/*) exit 1 ;; esac
exec "$FS_REAL_MKDIR" "\$@"
EOF
chmod +x "$TEST_TMP/fs-fake-bin/mkdir"
AUTOPILOT_FAST_ROOT="$TEST_TMP/fast-fallback" PATH="$TEST_TMP/fs-fake-bin:$PATH" \
  run_ticket "$WORK" "$TEST_TMP/state-fs-fallback.json" --from-branch feat/ticket
assert_eq "0" "$TICKET_RC" "filesystem failures do not abort the run"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "fallback and backup failure write terminal state"
assert_eq "operator file" "$(cat "$WORK/b.txt")" "failed backup leaves operator file intact"
assert_contains "$(cat "$(step_field "$TICKET_OUT" merge log)")" "could not back up b.txt" "backup failure is logged"

# A failed worktree listing must never move develop under an existing checkout, and
# must abort BEFORE the push: a listing that fails after origin/develop already moved
# would split-brain the remote against the reported state (terminal merge_failed while
# the remote carries the merge). The run below pushes (--no-push is NOT passed), so the
# $BARE remote is the split-brain witness: its develop must stay at the pre-run sha.
make_repo wt_list_failure
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WT_LIST_BEFORE="$(git -C "$WORK" rev-parse develop)"
BARE_BEFORE="$(git -C "$BARE" rev-parse develop)"
mkdir -p "$TEST_TMP/wt-list-fake-bin"
WT_LIST_REAL_GIT="$(command -v git)"
cat > "$TEST_TMP/wt-list-fake-bin/git" <<EOF
#!/usr/bin/env bash
case "\$*" in *'worktree list --porcelain'*) exit 1 ;; esac
exec "$WT_LIST_REAL_GIT" "\$@"
EOF
chmod +x "$TEST_TMP/wt-list-fake-bin/git"
(
  cd "$WORK" || exit 99
  PATH="$TEST_TMP/wt-list-fake-bin:$PATH" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  TICKET_RUN_OUT="$TEST_TMP/state-wt-list-failure.json" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wt-list-failure.json" --from-branch feat/ticket
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "1" "$TICKET_RC" "worktree detection failure exits nonzero"
assert_eq "merge_failed" "$(jfield "$TICKET_OUT" terminal)" "worktree detection failure writes terminal state"
assert_eq "$WT_LIST_BEFORE" "$(git -C "$WORK" rev-parse develop)" "worktree detection failure leaves develop untouched"
assert_eq "$BARE_BEFORE" "$(git -C "$BARE" rev-parse develop)" "worktree detection failure leaves the remote develop untouched (no split-brain: detection runs before the push)"
assert_contains "$(cat "$(step_field "$TICKET_OUT" merge log)")" "worktree detection failed" "worktree detection failure is logged"

# ---- 8. --out already holds step 1 while step 2 (review) is still running ----
make_repo mid_out
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-mid-out.json"
SNAP="$TEST_TMP/out-during-review.json"
export TICKET_RUN_OUT_SNAPSHOT="$SNAP"
run_ticket "$WORK" "$STATE"
unset TICKET_RUN_OUT_SNAPSHOT
assert_eq "$TICKET_RC" "0" "mid-out run exits 0"
assert_file_exists "$SNAP" "review stub copied --out while review was running"
assert_eq "ok" "$(step_field "$(cat "$SNAP")" impl status)" "--out during review already records impl ok"
assert_eq "" "$(step_field "$(cat "$SNAP")" review status)" "--out during review does not yet record review"

# ---- 9. a failing git call still writes the terminal JSON (no silent abort) ----
make_repo git_fail
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-git-fail.json"
run_ticket "$WORK" "$STATE" --base refs/does-not-exist
assert_eq "$TICKET_RC" "1" "unresolvable base exits 1"
assert_file_exists "$STATE" "unresolvable base writes --out JSON"
assert_eq "needs_fix" "$(jfield "$(cat "$STATE")" terminal)" "--out terminal is needs_fix"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "stdout terminal matches --out"
assert_eq "failed" "$(step_field "$TICKET_OUT" review status)" "review step status failed on git error"

# ---- 10. stderr JSON must not override the stdout verdict ----
make_repo stderr_verdict
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'stderr_verdict\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-stderr-verdict.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "stderr verdict poison still exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "stdout SHIP-AS-IS wins over stderr verdict JSON"
assert_eq "ok" "$(step_field "$(cat "$STATE")" review status)" "--out review step stays ok when stderr carries another verdict"

# ---- 11. review diff is three-dot: commits only on base are not reversed ----
make_repo threedot
# develop gains an unrelated commit the feature branch does not contain.
git -C "$WORK" checkout -q develop
printf 'unrelated\n' > "$WORK/c.txt"
git -C "$WORK" add c.txt
git -C "$WORK" commit -qm 'unrelated on develop'
git -C "$WORK" push -q origin develop
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-threedot.json"
DIFF_SNAP="$TEST_TMP/review-diff.snap"
export TICKET_RUN_DIFF_SNAPSHOT="$DIFF_SNAP"
run_ticket "$WORK" "$STATE"
unset TICKET_RUN_DIFF_SNAPSHOT
assert_eq "$TICKET_RC" "0" "three-dot diff run exits 0"
assert_file_exists "$DIFF_SNAP" "review stub saved the diff file"
assert_contains "$(cat "$DIFF_SNAP")" "impl.txt" "three-dot diff includes the branch change"
assert_not_contains "$(cat "$DIFF_SNAP")" "c.txt" "three-dot diff omits the reverse of a base-only commit"
assert_not_contains "$(cat "$DIFF_SNAP")" "unrelated" "three-dot diff omits base-only file content"

# ---- 12. --live readback: verified when every hangar live row matches by prefix ----
make_repo live_ok
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\tabcdef1234\tmain\t0\t\nhangar-b\thangar live\tabcdef12\tmain\t0\t\n' > "$MODE_DIR/verified"
printf 'verified\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-ok.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "live verified exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when live verifies"
assert_eq "verified" "$(step_field "$TICKET_OUT" live status)" "step live verified"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).map((x)=>x.status).join(","))' "$TICKET_OUT")" "top-level live array says verified"
assert_eq "hangar" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.name||"")' "$TICKET_OUT")" "live entry names the host group"
assert_eq "abcdef12" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.sha||"")' "$TICKET_OUT")" "live entry keeps the expected sha"
# the readback ran after merge: the live step is the LAST step record
assert_eq "live" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.steps[j.steps.length-1].step)' "$TICKET_OUT")" "live step runs after merge"
assert_contains "$(fleet_log | grep -- 'step=handin ')" "readback=0 next=finish-triage" "verified handin routes to finish-triage"

# ---- 13. --live readback: one unreadable row fails closed (negative control) ----
make_repo live_unreadable
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\t\nhangar-b\thangar live\tabcdef12\tmain\t0\t\n' > "$MODE_DIR/unreadable"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-unreadable.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "4" "live not_met exits 4"
assert_eq "live_not_met" "$(jfield "$TICKET_OUT" terminal)" "terminal live_not_met"
assert_eq "not_met" "$(step_field "$TICKET_OUT" live status)" "step live not_met"
assert_eq "unreadable host=hangar-a" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.reason||"")' "$TICKET_OUT")" "live reason names the unreadable host"
LIVE_COMMENTS="$(fleet_log)"
assert_contains "$(printf '%s\n' "$LIVE_COMMENTS" | grep -- 'step=handin ')" "readback=4 next=ticket" "failed live handin routes to ticket"
assert_eq "readback handin" "$(printf '%s\n' "$LIVE_COMMENTS" | sed -n 's/.*step=\(readback\|handin\) .*/\1/p' | paste -sd ' ' -)" "handin follows failed live readback"

# ---- 13b. repeatable --live: two specs, one verified one not (argv parsing + per-name judge) ----
make_repo live_two
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\tabcdef1234\tmain\t0\t\napi-b\tapi live\tdeadbeef\tmain\t0\t\n' > "$MODE_DIR/two"
printf 'two\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-two.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12 --live api=cafe1234
assert_eq "$TICKET_RC" "4" "one of two live specs failing exits 4"
assert_eq "live_not_met" "$(jfield "$TICKET_OUT" terminal)" "terminal live_not_met with two specs"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).find((x)=>x.name==="hangar").status)' "$TICKET_OUT")" "hangar verifies by prefix"
assert_eq "mismatch host=api-b live=deadbeef" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[]).find((x)=>x.name==="api").reason)' "$TICKET_OUT")" "api mismatch names host and live sha"

# ---- 13d. --live with a failed review: the pre-live terminal is kept, live still recorded ----
# Round 1 needs_fix with findings starts the ladder; round 2 (no review_r2 override ->
# still fixing) ends escalated. The point of the case: live_not_met must NOT hide the
# earlier failure — the terminal stays the ladder's, not live's.
make_repo live_needs_fix
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-needs-fix.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "3" "escalated with --live exits 3 (the ladder's terminal, not live's)"
assert_eq "escalated" "$(jfield "$TICKET_OUT" terminal)" "the earlier failure is not hidden by live_not_met"
assert_eq "not_met" "$(step_field "$TICKET_OUT" live status)" "live step still recorded after escalation"

# ---- 13e. --live readback: not_own_account and non-git rows are not applicable ----
make_repo live_not_applicable
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\tnot_own_account\nhangar-b\thangar live\t2.1.325\tmain\t0\t\n' > "$MODE_DIR/not_applicable"
printf 'not_applicable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-not-applicable.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "all-not-applicable live exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when every row is not applicable"
assert_eq "not_applicable" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.status||"")' "$TICKET_OUT")" "live entry status is not_applicable"
assert_eq "not_applicable rows=2" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.reason||"")' "$TICKET_OUT")" "live reason counts the not-applicable rows"

# ---- 13f. --live readback: judgeable row still judged when not-applicable rows exist ----
make_repo live_na_plus_match
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nhangar-a\thangar live\t-\tmain\t0\tnot_own_account\nhangar-b\thangar live\t2.1.325\tmain\t0\t\nhangar-c\thangar live\tabcdef1234\tmain\t0\t\n' > "$MODE_DIR/na_plus_match"
printf 'na_plus_match\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-na-plus-match.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "live with one judgeable row exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "terminal stays merged when the judgeable row verifies"
assert_eq "verified" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.live||[])[0]?.status||"")' "$TICKET_OUT")" "the judgeable row still verifies by prefix"

# ---- 13c. --dry-run --live: the readback never runs (pins-json not executed, exit 0) ----
make_repo live_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'unreadable\n' > "$MODE_DIR/pins-tsv"
STATE="$TEST_TMP/state-live-dry.json"
run_ticket "$WORK" "$STATE" --dry-run --live hangar=abcdef12
assert_eq "$TICKET_RC" "0" "dry-run with --live exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "dry-run with --live stays terminal dry_run"
assert_eq "" "$(step_field "$TICKET_OUT" live status)" "dry-run records no live step"

# ---- 14. --allow-merged is passed through to dispatch-hetero ----
make_repo allow_merged
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-allow-merged.json"
run_ticket "$WORK" "$STATE" --allow-merged
assert_eq "$TICKET_RC" "0" "--allow-merged run still exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "--allow-merged run merges"
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_contains "$FAKE_ARGS" "--allow-merged" "impl rail received --allow-merged"

# ---- 15. --from-branch: intake entry skips impl, starts at review ----
# The branch was already delivered (a local implementer's dispatch-hetero run returned
# status committed). The run must NOT dispatch the impl rail, must still review and
# merge, and the state must carry no impl step at all.
make_repo from_branch
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-from-branch.json"
# The branch tip must exist WITHOUT the impl fake committing: pre-commit it by hand.
git -C "$WORK" checkout -q feat/ticket
printf 'pre-committed\n' > "$WORK/pre.txt"
git -C "$WORK" add pre.txt
git -C "$WORK" commit -qm "pre: $FLEET_ID"
git -C "$WORK" checkout -q develop
run_ticket "$WORK" "$STATE" --from-branch feat/ticket
assert_eq "$TICKET_RC" "0" "--from-branch run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "--from-branch run merges"
FAKE_ARGS="$(cat "$TEST_TMP/fake-args.txt" 2>/dev/null)"
assert_not_contains "$FAKE_ARGS" "--prompt-file" "--from-branch never dispatches the impl rail"
assert_not_contains "$FAKE_ARGS" "--no-campaign" "--from-branch never dispatches the impl rail (no-campaign)"
assert_eq "" "$(step_field "$TICKET_OUT" impl status)" "--from-branch records no impl step"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "--from-branch still reviews"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "--from-branch still runs the gates"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "--from-branch still merges"
# the merge happened: develop moved, and the merge commit exists
assert_contains "$(git -C "$WORK" log --format=%s develop | head -1)" "Merge feat/ticket" "--from-branch merged into develop"
# --from-branch with an impl runner/model is a usage error, not a silent drop
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$WORK" --from-branch feat/ticket --impl-runner local >/dev/null 2>&1
assert_eq "2" "$?" "--from-branch with --impl-runner exits 2"
bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
  --repo-root "$WORK" --from-branch feat/ticket --impl-model some-model >/dev/null 2>&1
assert_eq "2" "$?" "--from-branch with --impl-model exits 2"
# negative control: --from-branch on a branch that does not exist ends needs_fix, not merged
make_repo from_branch_missing
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-from-branch-missing.json"
# run_ticket hardcodes --branch feat/ticket, so invoke the script directly for this case.
# The D2 claim gate (merge 068833c393) reads `task show` BEFORE anything starts, so this
# raw subshell needs the same FLEET_BIN seam run_ticket passes — without it the gate calls
# the lib.sh sentinel and the run dies exit 4 before the missing-branch path is reached.
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/no-such-branch" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/no-such-branch \
    --repo-root "$WORK" --out "$STATE" --no-push --from-branch feat/no-such-branch
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$TICKET_RC" "1" "--from-branch on a missing branch exits 1"
assert_eq "needs_fix" "$(jfield "$TICKET_OUT" terminal)" "--from-branch on a missing branch is needs_fix"
assert_eq "failed" "$(step_field "$TICKET_OUT" review status)" "missing branch surfaces as a failed review step"

# ---- 16. hot path: a branch touching a hot path is never auto-merged ----
# The repo's .autopilot/hot-paths.json lists hub/**; the branch changes hub/x.txt. Review
# and gates pass, but the merge path is refused: exit 5, terminal hot_path, develop unmoved.
# The config is committed on develop AND pushed before the branch is cut: the judgement
# judges against --base, whose default is origin/develop (the remote ref, not the local
# branch), and reads the config from that base ref via git show — never the checked-out
# working tree, so a branch-local or uncommitted config file is not the policy.
make_repo hot_branch
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":["hub/**"]}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "hot config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hub"
printf 'hot change\n' > "$WORK/hub/x.txt"
git -C "$WORK" add hub/x.txt
git -C "$WORK" commit -qm "hot: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP="$(git -C "$WORK" rev-parse develop)"
STATE="$TEST_TMP/state-hot.json"
run_ticket "$WORK" "$STATE" --live hangar=abcdef12
assert_contains "$(fleet_log | grep -- 'step=readback ')" "hot=1" "hot branch live readback reports hot=1"
assert_eq "$TICKET_RC" "5" "hot branch exits 5"
assert_eq "hot_path" "$(jfield "$TICKET_OUT" terminal)" "terminal hot_path"
assert_eq "$BEFORE_DEVELOP" "$(git -C "$WORK" rev-parse develop)" "hot branch did not move develop"
assert_eq "ok" "$(step_field "$TICKET_OUT" review status)" "hot branch still reviewed ok"
assert_eq "ok" "$(step_field "$TICKET_OUT" tests status)" "hot branch still gated ok"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped for a hot branch"
assert_eq "true" "$(jfield "$TICKET_OUT" hot | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).hot?"true":"false"))')" "state records hot=true"
HOT_MATCHED="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.hot&&j.hot.matched||[]).join(","))' "$TICKET_OUT")"
assert_eq "hub/x.txt" "$HOT_MATCHED" "state names the matched hot file"
HOT_LOG_FIELD="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.hot_log)||"")' "$TICKET_OUT")"
assert_file_exists "$HOT_LOG_FIELD" "hot_path attaches the judgement log"
# the same terminal lands in the --out file, not only on stdout
assert_eq "hot_path" "$(jfield "$(cat "$STATE")" terminal)" "--out file carries terminal hot_path"
# negative control (reverse probe): REMOVE the judgement — the same branch would merge.
# With the hot-path lib replaced by a fake that always says hot=false, the run must merge
# (exit 0, develop moved). This proves the exit-5 refusal comes from the judgement, not
# from something else about the fixture.
TICKET_RUN_HOT_PATH_FAKE="$TEST_TMP/fake-hot-path-false.js"
cat > "$TICKET_RUN_HOT_PATH_FAKE" <<'EOF'
#!/usr/bin/env node
process.stdout.write('{"hot":false,"matched":[],"files":[],"config":null,"reason":"fake: judgement disabled"}\n');
EOF
make_repo hot_branch_negctl
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":["hub/**"]}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "hot config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
mkdir -p "$WORK/hub"
printf 'hot change\n' > "$WORK/hub/x.txt"
git -C "$WORK" add hub/x.txt
git -C "$WORK" commit -qm "hot negctl: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP_NEG="$(git -C "$WORK" rev-parse develop)"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_HOT_PATH="$TICKET_RUN_HOT_PATH_FAKE" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-hot-negctl.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
TICKET_RC=$?
TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$TICKET_RC" "0" "negative control: with the judgement disabled the hot-looking branch merges (exit 0)"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "negative control: terminal merged without the judgement"
assert_neq "$BEFORE_DEVELOP_NEG" "$(git -C "$WORK" rev-parse develop)" "negative control: develop moved without the judgement"

# ---- 16b. the judge that runs is a snapshot taken before checkout, not the path itself ----
# ticket-run checks the branch out before judging; when the judge lives in that checkout the
# branch could swap it. The run must execute a copy made at startup, so the judge's own
# path (argv[1]) differs from TICKET_RUN_HOT_PATH.
TICKET_RUN_HOT_PATH_SELF="$TEST_TMP/fake-hot-path-self.js"
cat > "$TICKET_RUN_HOT_PATH_SELF" <<'EOF2'
#!/usr/bin/env node
require('fs').writeFileSync(process.env.JUDGE_PATH_OUT, process.argv[1]);
process.stdout.write('{"hot":false,"matched":[],"files":[],"config":null,"reason":"fake"}\n');
EOF2
make_repo hot_judge_snapshot
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
git -C "$WORK" checkout -q feat/ticket
printf 'x\n' > "$WORK/snap.txt"
git -C "$WORK" add snap.txt
git -C "$WORK" commit -qm "snapshot: $FLEET_ID"
git -C "$WORK" checkout -q develop
rm -f "$TEST_TMP/judge-path.txt"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  JUDGE_PATH_OUT="$TEST_TMP/judge-path.txt" \
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" \
  TICKET_RUN_REVIEW="$FAKE_REVIEW" \
  TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_HOT_PATH="$TICKET_RUN_HOT_PATH_SELF" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
  TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" \
  TICKET_RUN_BRANCH="feat/ticket" \
  TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-hot-snapshot.json" --no-push
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
JUDGE_RAN="$(cat "$TEST_TMP/judge-path.txt" 2>/dev/null)"
assert_neq "" "$JUDGE_RAN" "judge snapshot: the judge ran"
assert_neq "$TICKET_RUN_HOT_PATH_SELF" "$JUDGE_RAN" "judge snapshot: the judge ran from a startup copy, not the live path"

# ---- 17. hot-path judge failure is terminal hot_judge_failed, exit 3 (fail closed) ----
# An invalid config (globs not a list) makes the judgement exit 3; the run must refuse
# to merge on an unreadable judgement instead of defaulting to "not hot". The invalid
# config is committed on develop and pushed (the base is origin/develop by default): the
# judgement reads the config from the base ref, so a branch-local bad file is not the
# policy — the base's is.
make_repo hot_judge_fail
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mkdir -p "$WORK/.autopilot"
printf '{"globs":3}\n' > "$WORK/.autopilot/hot-paths.json"
git -C "$WORK" add .autopilot/hot-paths.json
git -C "$WORK" commit -qm "bad config on base: $FLEET_ID"
git -C "$WORK" push -q origin develop
git -C "$WORK" checkout -q feat/ticket
printf 'x\n' > "$WORK/x.txt"
git -C "$WORK" add x.txt
git -C "$WORK" commit -qm "bad config: $FLEET_ID"
git -C "$WORK" checkout -q develop
BEFORE_DEVELOP_JF="$(git -C "$WORK" rev-parse develop)"
STATE="$TEST_TMP/state-hot-judge-fail.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "3" "invalid hot config exits 3"
assert_eq "hot_judge_failed" "$(jfield "$TICKET_OUT" terminal)" "terminal hot_judge_failed"
assert_eq "$BEFORE_DEVELOP_JF" "$(git -C "$WORK" rev-parse develop)" "judge failure did not move develop"
assert_eq "skipped" "$(step_field "$TICKET_OUT" merge status)" "merge skipped when the judgement failed"
HOT_LOG_JF="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write((j.detail&&j.detail.hot_log)||"")' "$TICKET_OUT")"
assert_file_exists "$HOT_LOG_JF" "hot_judge_failed attaches the judgement log"
assert_eq "3" "$(detail_field "$TICKET_OUT" hot_rc)" "detail keeps the judge rc"

# ---- 18. no hot-paths config at all: every branch is non-hot and merges (default) ----
make_repo hot_absent
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-hot-absent.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "absent hot config exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "absent hot config merges (all paths non-hot)"
assert_eq "false" "$(jfield "$TICKET_OUT" hot | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.parse(s).hot?"true":"false"))')" "state records hot=false without a config"
assert_eq "null" "$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.hot&&j.hot.config===null?"null":"set")' "$TICKET_OUT")" "state records config=null without a config file"

# ---- 18b. delivery receipt: the merged terminal attaches the done_when refs (21) and a
# mutant without the wiring is RED (22). The fake fleet (FLEET_BIN seam) answers `task show`
# from $FAKE_SHOW_JSON: two done_when items — one bare, one already carrying an evidence ref.
# Only the bare one may be attached, with the merge sha, on the merged terminal only. ----
FAKE_SHOW="$TEST_TMP/fake-show.json"
cat > "$FAKE_SHOW" <<EOF
{"task_id":"$FLEET_ID","state":"running","revision":"rev-ticketrun","done_when":{"total":2,"checked":0},
 "done_when_items":[{"text":"bare item"},{"text":"has ref","evidence":"aa","evidence_by_assignee":true}]}
EOF
FAKE_FLEET_SHOW="$TEST_TMP/fake-fleet-show.sh"
cat > "$FAKE_FLEET_SHOW" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; fi
# obsfin3-1224: the close-gap check reads `tasks --all --json` (a JSON ARRAY) before
# closing — only this ticket, no sub-tasks.
if [ "$1" = "tasks" ]; then
  printf '%s\n' '[{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","parent_task_id":null,"parent_id":null}]'
  exit 0
fi
exit 0
EOF
chmod +x "$FAKE_FLEET_SHOW"
run_ticket_show() { # <repo> <out> — like run_ticket, but FLEET_BIN answers task show
  local repo="$1" out="$2"; shift 2
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  rm -f "$MODE_DIR/review-calls"
  (
    cd "$repo" || exit 99
    FLEET_BIN="$FAKE_FLEET_SHOW" \
    FAKE_SHOW_JSON="$FAKE_SHOW" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$repo" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$repo" --out "$out" --no-push "$@"
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
  return "$TICKET_RC"
}

make_repo receipt
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-receipt.json"
run_ticket_show "$WORK" "$STATE"
MERGE_SHA_RECEIPT="$(jfield "$TICKET_OUT" merge_sha)"
assert_eq "$TICKET_RC" "0" "receipt run exits 0"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "receipt run terminal merged"
assert_contains "$(fleet_log)" "task done-when $FLEET_ID attach 1 $MERGE_SHA_RECEIPT" "merged attaches the bare done_when item with the merge sha"
assert_not_contains "$(fleet_log)" "attach 2" "an item that already has a ref is never attached"
assert_not_contains "$TICKET_ERR" "delivery receipt" "a successful attach prints nothing"

make_repo receipt_dry
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-receipt-dry.json"
run_ticket_show "$WORK" "$STATE" --dry-run
assert_eq "$TICKET_RC" "0" "dry-run receipt exits 0"
assert_not_contains "$(fleet_log)" "done-when" "dry-run attaches nothing"

# ---- 22. negative control: the merged attach is decided by the wiring (mutant is RED) ----
# Mutate the script: finish()'s merged branch no longer calls attach_delivery_receipt. The
# mutant merges fine, and its fleet log must go red on case 21's UNCHANGED acceptance lines
# — the attach call absent for the intended reason. The control asserts the mutant's outcome
# (a normal assertion): with the wiring restored, the acceptance PASSES and these reds
# disappear — the same genuine-red contract as every other case here, without the old shape's
# blind spot (asserting the defective behavior directly stayed green under the mutation).
# If the mutation did not apply, this control proves nothing.
make_repo receipt_mutant
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT_R_DIR="$TEST_TMP/mutant-scripts-r"; mkdir -p "$MUT_R_DIR"
sed 's|^    \[ "\$terminal" = "merged" \] \&\& attach_delivery_receipt "\$STATE_TMP".*$|    : # MUTANT: delivery receipt not wired into the merged terminal|' "$SCRIPT" > "$MUT_R_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT_R_DIR/ticket-run.sh"; then
  fail "case22: mutant identical to the real script (merged-branch attach anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_R_DIR/lib"
  cp "$REPO_ROOT/scripts/attach-receipt.js" "$MUT_R_DIR/attach-receipt.js"
  # Same SELF_DIR convention as case20's land-branch copy: the claim gate reads
  # "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393); without it the mutant dies
  # "claim version failed; nothing started" (exit 4) before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_R_DIR/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET_SHOW" \
    FAKE_SHOW_JSON="$FAKE_SHOW" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT_R_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mutant-r.json" --no-push
  ) >"$TEST_TMP/ticket-run-r.out" 2>/dev/null
  MUT_R_RC=$?
  MUT_R_OUT="$(cat "$TEST_TMP/ticket-run-r.out" 2>/dev/null)"
  assert_eq "0" "$MUT_R_RC" "case22: the mutant still merges (exit 0) — the wiring never changed the terminal"
  assert_eq "merged" "$(jfield "$MUT_R_OUT" terminal)" "case22: the mutant terminal stays merged"
  # Case 21's UNCHANGED acceptance, verbatim, against the mutant's own merge sha and fleet log.
  MUT_R_MERGE_SHA="$(jfield "$MUT_R_OUT" merge_sha)"
  assert_not_contains "$(fleet_log)" "task done-when $FLEET_ID attach 1 $MUT_R_MERGE_SHA" \
    "case22: RED (intended) — without the wiring the acceptance's attach line is absent from the fleet log"
  assert_not_contains "$(fleet_log)" "attach 2" \
    "case22: the has-ref guard is untouched — the break is exactly where the wiring was removed"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 19. --from-branch --dry-run: impl line says skipped, nothing executes ----
make_repo from_dry
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
: > "$TEST_TMP/fake-args.txt"
STATE="$TEST_TMP/state-from-dry.json"
run_ticket "$WORK" "$STATE" --from-branch feat/ticket --dry-run
assert_eq "$TICKET_RC" "0" "--from-branch dry-run exits 0"
assert_eq "dry_run" "$(jfield "$TICKET_OUT" terminal)" "--from-branch dry-run stays terminal dry_run"
assert_contains "$TICKET_ERR" "impl:    skipped" "--from-branch dry-run prints the impl skip line"
assert_not_contains "$TEST_TMP/fake-args.txt" "--prompt-file" "--from-branch dry-run dispatched no impl rail"

# ---- 20. negative control: the merged release wait is decided by the wiring (mutant is RED) ----
# Mutate the script: finish()'s merged branch no longer calls emit_merged_stage_event. The
# mutant merges fine but writes no [stage:merged] and parks no release wait; case 2's four
# assertions go red without it. If the mutation did not apply, this control proves nothing.
make_repo stage_wired
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
MUT4E_DIR="$TEST_TMP/mutant-scripts-4e"; mkdir -p "$MUT4E_DIR"
sed 's|^    \[ "\$terminal" = "merged" \] \&\& emit_merged_stage_event "\${MERGE_SHA:-\$HEAD_SHA}" "\$HEAD_SHA"$|    : # MUTANT: stage event not wired into the merged terminal|' "$SCRIPT" > "$MUT4E_DIR/ticket-run.sh"
if cmp -s "$SCRIPT" "$MUT4E_DIR/ticket-run.sh"; then
  fail "case20: mutant identical to the real script (merged-branch call anchor missed)"
else
  ln -sfn "$REPO_ROOT/scripts/lib" "$MUT4E_DIR/lib"
  # The claim gate reads "$SELF_DIR/refill-claim.sh" (D2, merge 068833c393) and the mutant's
  # SELF_DIR is this dir: without the copy the mutant dies exit 4 before any dispatch.
  cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT4E_DIR/refill-claim.sh"
  : > "$FAKE_FLEET_LOG"
  rm -f "$MODE_DIR/review-calls"
  : > "$TEST_TMP/fake-args.txt"
  (
    cd "$WORK" || exit 99
    FLEET_BIN="$FAKE_FLEET" \
    TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
    TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
    TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
    TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
    TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
    bash "$MUT4E_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
      --repo-root "$WORK" --out "$TEST_TMP/state-mutant-4e.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
  ) >"$TEST_TMP/ticket-run-4e.out" 2>/dev/null
  MUT4E_RC=$?
  assert_eq "0" "$MUT4E_RC" "case20: the mutant still merges (exit 0) — the wiring never changed the terminal"
  assert_eq "merged" "$(jfield "$(cat "$TEST_TMP/ticket-run-4e.out" 2>/dev/null)" terminal)" "case20: the mutant terminal stays merged"
  assert_not_contains "$(fleet_log)" "task progress $FLEET_ID waiting --waiting-on release:" "case20: RED — mutant writes no typed release wait"
  assert_not_contains "$(fleet_log)" "[stage:merged]" "case20: RED — mutant writes no [stage:merged] line"
  assert_not_contains "$(fleet_log)" "換版上線後在原單讀回交件 by" "case20: RED — mutant carries no readback next step"
fi
rm -f "$TEST_TMP/fake-args.txt"

# ---- 23. the hub's show row carries NO revision (version:null shape): the claim gate no longer
# refuses with exit 4 — the version falls back to the ticket digest key (refill-claim.sh's
# --revision "" fallback) and the run proceeds. The fake fleet answers `task show` with a
# version:null row; the run must get past the claim gate (into the impl ladder) and merge. ----
make_repo norev
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
NOREV_SHOW="$TEST_TMP/fake-show-norev.json"
printf '{"task_id":"%s","state":"open","version":null,"comments":[]}\n' "$FLEET_ID" > "$NOREV_SHOW"
cat > "$TEST_TMP/fake-fleet-norev.sh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON_NOREV"; fi
exit 0
EOF
chmod +x "$TEST_TMP/fake-fleet-norev.sh"
: > "$FAKE_FLEET_LOG"
: > "$TEST_TMP/fake-args.txt"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$TEST_TMP/fake-fleet-norev.sh" \
  FAKE_SHOW_JSON_NOREV="$NOREV_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-norev.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
NOREV_RC=$?
NOREV_OUT="$(cat "$TEST_TMP/ticket-run.out")"
NOREV_ERR="$(cat "$TEST_TMP/ticket-run.err")"
assert_neq "4" "$NOREV_RC" "norev: the claim gate no longer exits 4 on a revision-less show"
assert_eq "merged" "$(jfield "$NOREV_OUT" terminal)" "norev: the run proceeds past the claim gate and merges"
assert_not_contains "$NOREV_ERR" "carries no revision" "norev: no revision-less refusal is printed"
assert_contains "$(fleet_log)" "task show $FLEET_ID" "norev: the claim gate still consulted task show"
rm -f "$TEST_TMP/fake-args.txt"


# ---- 24. the writeback re-check derives its claim key the SAME way the claim gate did
# (Fleet-Task 01MA5PJR1N1C7CYT0G1AECRHDD): a ticket WITHOUT a revision claims under the
# ticket digest (sha256 prefix), so the writeback must compare against the digest — never
# task.version (the admit dedup key, free text). Cases:
#   (a) no revision + free-text version -> the writeback does NOT report version_changed
#       (the 01MA5PJR defect: the old comparison fell back to task.version and could never
#        equal the digest, so EVERY round was reported version_changed);
#   (b) revision held identical through the run -> no version_changed;
#   (c) revision moves R1 -> R2 between claim and writeback -> version_changed (a real change);
#   (d) claimed without a revision (digest), a revision APPEARS by writeback -> version_changed.
# The fake fleet serves the show row from $FAKE_SHOW_JSON; a per-case row builder writes the
# fixture, and the run's own state JSON carries the writeback record (verdict/reason).
mk_show_row() { # <json> — writes the task show fixture for the case's fake fleet
  printf '%s\n' "$1" > "$FAKE_SHOW"
  FAKE_SHOW_JSON="$FAKE_SHOW"
  export FAKE_SHOW_JSON
}
wb_field() { # <state-json> <field> — the writeback record's field (empty when absent)
  node -e 'const j=JSON.parse(process.argv[1]);const w=(j&&typeof j.writeback==="object"&&j.writeback!==null)?j.writeback:{};const v=w[process.argv[2]];process.stdout.write(v==null?"":(typeof v==="string"?v:JSON.stringify(v)))' "$1" "$2" 2>/dev/null
}

# (a) no revision, free-text version: the digest claim key matches the writeback re-check.
make_repo wb_norev_free
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mk_show_row "{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"version\":\"has space free text\",\"task\":{\"version\":\"has space free text\"},\"comments\":[]}"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-norev-free.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_A_RC=$?
WB_A_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_A_RC" "0" "wb-a: the run exits 0 on a revision-less free-text show"
assert_eq "$(jfield "$WB_A_OUT" terminal)" "merged" "wb-a: terminal merged"
assert_eq "$(wb_field "$WB_A_OUT" verdict)" "success" "wb-a: the writeback verdict is success (no version_changed on the digest key)"
assert_eq "$(wb_field "$WB_A_OUT" writeback)" "written" "wb-a: the writeback landed"

# (b) a revision held identical through the run: no version_changed.
make_repo wb_rev_same
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mk_show_row "{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"revision\":\"rev-wb-same\",\"task\":{\"state\":\"running\"},\"comments\":[]}"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-rev-same.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_B_RC=$?
WB_B_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_B_RC" "0" "wb-b: the run exits 0 when the revision stays"
assert_eq "$(wb_field "$WB_B_OUT" verdict)" "success" "wb-b: the writeback verdict is success"
assert_eq "$(wb_field "$WB_B_OUT" writeback)" "written" "wb-b: the writeback landed"

# (c) the revision moves R1 -> R2 between the claim gate and the writeback re-read.
make_repo wb_rev_move
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mk_show_row "{\"task_id\":\"$FLEET_ID\",\"state\":\"running\",\"revision\":\"rev-wb-1\",\"comments\":[]}"
WB_FLIP_FLEET="$TEST_TMP/fake-fleet-wb-flip.sh"
cat > "$WB_FLIP_FLEET" <<'WBFLEET'
#!/usr/bin/env bash
# The first task show answers rev-1 (the claim gate); every show after it answers rev-2
# (the writeback re-read sees a ticket that really moved).
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then
  n="$(grep -c '^task show' "$FAKE_FLEET_LOG" 2>/dev/null)" || n=0
  if [ "${n:-0}" -ge 2 ]; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","revision":"rev-wb-2","comments":[]}'
  else
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","revision":"rev-wb-1","comments":[]}'
  fi
  exit 0
fi
exit 0
WBFLEET
chmod +x "$WB_FLIP_FLEET"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_FLIP_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-rev-move.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_C_RC=$?
WB_C_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_C_RC" "0" "wb-c: the run exits 0 (the exception is a verdict, not a run failure)"
assert_eq "$(jfield "$WB_C_OUT" terminal)" "merged" "wb-c: terminal merged — only the writeback is refused"
assert_eq "$(wb_field "$WB_C_OUT" verdict)" "exception" "wb-c: a revision that moved is version_changed"
assert_eq "$(wb_field "$WB_C_OUT" reason)" "version_changed" "wb-c: the reason is version_changed"
# A refused writeback posts NOTHING: no [writeback] key comment. (Intake/hand-in comments are
# normal run traffic, so the check is for the writeback comment line, not every comment.)
assert_not_contains "$(fleet_log)" "[writeback]" "wb-c: version_changed posts no writeback comment"
assert_contains "$(fleet_log)" "task comment" "wb-c: the fake fleet was reached (task comment ran)"

# (d) claimed without a revision (the digest key); a revision APPEARS by writeback.
make_repo wb_rev_appear
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WB_APPEAR_FLEET="$TEST_TMP/fake-fleet-wb-appear.sh"
cat > "$WB_APPEAR_FLEET" <<'WBAFLEET'
#!/usr/bin/env bash
# The claim gate reads a row WITHOUT a revision (the run claims under the ticket digest);
# the writeback re-read answers a row that now carries one: the claim key changed shape.
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then
  n="$(grep -c '^task show' "$FAKE_FLEET_LOG" 2>/dev/null)" || n=0
  if [ "${n:-0}" -ge 2 ]; then
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","revision":"rev-appeared","task":{"state":"running"},"comments":[]}'
  else
    printf '%s\n' '{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","version":null,"task":{"state":"running"},"comments":[]}'
  fi
  exit 0
fi
exit 0
WBAFLEET
chmod +x "$WB_APPEAR_FLEET"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_APPEAR_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-rev-appear.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_D_RC=$?
WB_D_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_D_RC" "0" "wb-d: the run exits 0 (the exception is a verdict, not a run failure)"
assert_eq "$(jfield "$WB_D_OUT" terminal)" "merged" "wb-d: terminal merged — only the writeback is refused"
assert_eq "$(wb_field "$WB_D_OUT" verdict)" "exception" "wb-d: a revision appearing after a digest claim is version_changed"
assert_eq "$(wb_field "$WB_D_OUT" reason)" "version_changed" "wb-d: the reason is version_changed"
assert_not_contains "$(fleet_log)" "[writeback]" "wb-d: version_changed posts no writeback comment"
assert_contains "$(fleet_log)" "task comment" "wb-d: the fake fleet was reached (task comment ran)"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 24b. the merged writeback survives fleet's long-hex secret refusal (01MAGKNZE7THCFNBPGSJGBTV01) ----
# fleet refuses ANY comment whose body carries a 32+ hex run (secret_detected /
# 'long_hex_run'), and the merged writeback used to embed the 40-hex merge sha, the 40-hex
# commit and the 32-hex claim digest — every successful merge's writeback was refused and the
# refusal reason was dropped. The fake fleet here enforces the real rule and ACCUMULATES the
# comments it accepted (the writeback pre-read must see run 1's comment on the rerun).
WB_COMMENTS_DIR="$TEST_TMP/wb-comments"
mkdir -p "$WB_COMMENTS_DIR"
WB_SECRET_FLEET="$TEST_TMP/fake-fleet-secret.sh"
cat > "$WB_SECRET_FLEET" <<'WBSFLEET'
#!/usr/bin/env bash
# Real-rule fake fleet: `task show` serves the fixture row plus every accepted comment (one
# file per comment under $FAKE_COMMENTS_DIR); any argv carrying a 32+ hex run is refused
# with the real message and rc 1.
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then
  node -e '
    const fs = require("fs"), path = require("path");
    const row = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const texts = fs.readdirSync(process.argv[2]).sort().map((f) =>
      fs.readFileSync(path.join(process.argv[2], f), "utf8"));
    row.comments = texts.map((t) => ({ text: t }));
    process.stdout.write(JSON.stringify(row));
  ' "$FAKE_SHOW_JSON" "${FAKE_COMMENTS_DIR:-/nonexistent-wb-comments}" 2>/dev/null || cat "$FAKE_SHOW_JSON"
  printf '\n'
  exit 0
fi
if [ "$1 $2" = "task comment" ]; then
  if printf '%s\n' "$@" | grep -qE '[0-9a-fA-F]{32,}'; then
    echo "refused: secret_detected: comment matched credential pattern 'long_hex_run'" >&2
    exit 1
  fi
  if [ -n "${FAKE_COMMENTS_DIR:-}" ] && [ -d "$FAKE_COMMENTS_DIR" ]; then
    _wbc="$(mktemp "$FAKE_COMMENTS_DIR/c-XXXXXX")"
    # Trailing newline: comment files are read back concatenated (find -exec cat +), and
    # without it one comment's first line glues onto the previous file's last line.
    printf '%s\n' "$4" > "$_wbc"
  fi
  exit 0
fi
exit 0
WBSFLEET
chmod +x "$WB_SECRET_FLEET"
# Negative control (red before green): the enforcing fake refuses a 40-hex body, rc 1.
: > "$FAKE_FLEET_LOG"
WB_NC_ERR="$(FAKE_FLEET_LOG="$FAKE_FLEET_LOG" bash "$WB_SECRET_FLEET" task comment "$FLEET_ID" "commit=0123456789abcdef0123456789abcdef01234567" 2>&1 >/dev/null)" && WB_NC_RC=0 || WB_NC_RC=$?
assert_eq "$WB_NC_RC" "1" "wb-24b nc: the enforcing fake refuses a 40-hex body"
assert_contains "$WB_NC_ERR" "secret_detected" "wb-24b nc: the refusal names secret_detected"

# 題一: a merged run's writeback lands under the long-hex-refusing fleet — short sha
# everywhere, the body carries merge=/tests=/review=, the record says written.
make_repo wb_secret_short
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
WB_SHORT_SHOW="$TEST_TMP/fake-show-wb-short.json"
printf '{"task_id":"%s","state":"running","comments":[]}\n' "$FLEET_ID" > "$WB_SHORT_SHOW"
mk_show_row "$(cat "$WB_SHORT_SHOW")"
rm -rf "$WB_COMMENTS_DIR"
mkdir -p "$WB_COMMENTS_DIR"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_SECRET_FLEET" FAKE_SHOW_JSON="$FAKE_SHOW" FAKE_COMMENTS_DIR="$WB_COMMENTS_DIR" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-short.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_S_RC=$?
WB_S_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_S_RC" "0" "wb-s: the run exits 0 under the long-hex-refusing fleet"
assert_eq "$(jfield "$WB_S_OUT" terminal)" "merged" "wb-s: terminal merged"
assert_eq "$(wb_field "$WB_S_OUT" verdict)" "success" "wb-s: the writeback verdict is success"
assert_eq "$(wb_field "$WB_S_OUT" writeback)" "written" "wb-s: the writeback landed (no secret_detected refusal)"
WB_S_COUNT="$(find "$WB_COMMENTS_DIR" -type f -exec cat {} + 2>/dev/null | grep -c '^\[writeback\] key=' || true)"
assert_eq "$WB_S_COUNT" "1" "wb-s: exactly one [writeback] comment landed on the ticket"
WB_S_BODY="$(find "$WB_COMMENTS_DIR" -type f -exec cat {} + 2>/dev/null | grep -A9 '^\[writeback\] key=' || true)"
assert_contains "$WB_S_BODY" "merge=" "wb-s: the writeback body carries merge="
assert_contains "$WB_S_BODY" "tests=ok" "wb-s: the writeback body carries the tests result"
assert_contains "$WB_S_BODY" "review=SHIP" "wb-s: the writeback body carries the review verdict"
assert_eq "$(printf '%s\n' "$WB_S_BODY" | grep -cE '^merge=[0-9a-f]{16}$' || true)" "1" "wb-s: merge= carries the short (16-char) merge sha"
WB_S_LONGHEX="$(find "$WB_COMMENTS_DIR" -type f -exec cat {} + 2>/dev/null | grep -cE '[0-9a-fA-F]{32,}' || true)"
assert_eq "$WB_S_LONGHEX" "0" "wb-s: no 32+ hex run survives in any accepted comment"

# 題二: the SAME run re-run (same run id, same claim version) does not post a second
# [writeback] comment — the truncated key is already on the ticket.
WB_S_RUNID="$(wb_field "$WB_S_OUT" run_id)"
assert_contains "$WB_S_RUNID" "ticket-run-" "wb-s2: the run id is readable from the writeback record"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  REFILL_TICKET_RUN_ID="$WB_S_RUNID" \
  FLEET_BIN="$WB_SECRET_FLEET" FAKE_SHOW_JSON="$FAKE_SHOW" FAKE_COMMENTS_DIR="$WB_COMMENTS_DIR" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-short-2.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_S2_RC=$?
WB_S2_OUT="$(cat "$TEST_TMP/ticket-run.out")"
assert_eq "$WB_S2_RC" "0" "wb-s2: the rerun exits 0"
assert_eq "$(jfield "$WB_S2_OUT" terminal)" "merged" "wb-s2: the rerun merges again"
assert_eq "$(wb_field "$WB_S2_OUT" writeback)" "written" "wb-s2: the rerun reports the writeback present"
WB_S2_COUNT="$(find "$WB_COMMENTS_DIR" -type f -exec cat {} + 2>/dev/null | grep -c '^\[writeback\] key=' || true)"
assert_eq "$WB_S2_COUNT" "1" "wb-s2: the rerun does not post a second [writeback] comment"

# 題三: a refusal with a DIFFERENT reason lands in the record's error field (masked, first
# line), writeback is not_written, and the run's exit code is unchanged.
WB_OTHER_FLEET="$TEST_TMP/fake-fleet-wbother.sh"
cat > "$WB_OTHER_FLEET" <<'WBOFLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; exit 0; fi
if [ "$1" = "tasks" ]; then
  # obsfin3-1224: the close-gap check reads `tasks --all --json` (a JSON ARRAY) before
  # closing — only this ticket, no sub-tasks (the M2 NC's run must reach the close itself).
  printf '%s\n' '[{"task_id":"01M9GB2AN9A20M8P01Z64NRXK9","state":"running","parent_task_id":null,"parent_id":null}]'
  exit 0
fi
if [ "$1 $2" = "task comment" ]; then
  echo "refused: quota_exhausted: seat over the hourly write budget" >&2
  exit 1
fi
exit 0
WBOFLEET
chmod +x "$WB_OTHER_FLEET"
make_repo wb_other_reason
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
mk_show_row "$(cat "$WB_SHORT_SHOW")"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_OTHER_FLEET" FAKE_SHOW_JSON="$FAKE_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-other.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
WB_O_RC=$?
WB_O_OUT="$(cat "$TEST_TMP/ticket-run.out")"
WB_O_ERR="$(cat "$TEST_TMP/ticket-run.err")"
assert_eq "$WB_O_RC" "0" "wb-o: the run exits 0 (a refused writeback is not a run failure)"
assert_eq "$(jfield "$WB_O_OUT" terminal)" "merged" "wb-o: terminal merged"
assert_eq "$(wb_field "$WB_O_OUT" writeback)" "not_written" "wb-o: the writeback is not_written"
assert_eq "$(wb_field "$WB_O_OUT" reason)" "comment_failed" "wb-o: the reason is comment_failed"
assert_contains "$(wb_field "$WB_O_OUT" error)" "refused: quota_exhausted" "wb-o: the record's error carries the fleet's refusal reason"
assert_contains "$WB_O_ERR" "quota_exhausted" "wb-o: the refusal reason is printed on stderr too"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 24c. obsfold-1224 M2: a refused writeback keeps the ticket OPEN -----------------------
# 題三's merge parks a release wait (product files), so its close is withheld regardless of
# the writeback. Here the merge is TEST-ONLY (no release wait stands between the run and the
# close) and the writeback comment is refused: the verdict alone reads "success" while the
# comment never landed — before the M2 guard (WRITEBACK_VERDICT may read success only when
# the writeback field is written|queued) the run closed the ticket with its writeback
# missing. The close may fire ONLY on a delivered or queued writeback.
IMPL_24C_HETERO="$TEST_TMP/fake-hetero-24c.sh"
cat > "$IMPL_24C_HETERO" <<'EOF'
#!/usr/bin/env bash
# The implementer commits ONLY a test file: the merge is test-only, no release wait is
# parked, and the M2 writeback guard is the only thing deciding the close.
cd "$TICKET_RUN_REPO" || exit 1
git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
mkdir -p hooks/tests
printf 'echo ok\n' > hooks/tests/added-24c.test.sh
git add hooks/tests/added-24c.test.sh
git commit -qm "impl: $TICKET_RUN_FLEET"
SHA="$(git rev-parse HEAD)"
printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$SHA" "$SHA"
exit 0
EOF
chmod +x "$IMPL_24C_HETERO"
__FAKE_HETERO_SAVE="$FAKE_HETERO"
FAKE_HETERO="$IMPL_24C_HETERO"
fixture24c() { # <name> — a fresh repo whose merge is TEST-ONLY
  make_repo "$1"
  # make_repo's feat/ticket carries b.txt (a product file); drop it so the merge carries
  # only the impl fake's test file and the classification decides on that alone.
  git -C "$WORK" checkout -q feat/ticket
  git -C "$WORK" reset -q --hard develop
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'ship\n' > "$MODE_DIR/review"
  printf 'pass\n' > "$MODE_DIR/suites"
}
fixture24c wb_refused_open
mk_show_row "$(cat "$WB_SHORT_SHOW")"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_OTHER_FLEET" FAKE_SHOW_JSON="$FAKE_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-24c.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run-24c.out" 2>"$TEST_TMP/ticket-run-24c.err"
WB_24C_RC=$?
WB_24C_OUT="$(cat "$TEST_TMP/ticket-run-24c.out")"
assert_eq "$WB_24C_RC" "0" "wb-24c: the run exits 0"
assert_eq "$(jfield "$WB_24C_OUT" terminal)" "merged" "wb-24c: terminal merged"
assert_eq "$(wb_field "$WB_24C_OUT" writeback)" "not_written" "wb-24c (T3): the writeback is not_written"
assert_contains "$(wb_field "$WB_24C_OUT" error)" "quota_exhausted" "wb-24c (T3): the record carries the fleet refusal (out.error)"
assert_contains "$(cat "$TEST_TMP/ticket-run-24c.err")" "ticket-run: fleet refusal:" "wb-24c (T3): stderr carries the fleet refusal line"
WB_24C_CLOSE="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const o=j.outbox||{};process.stdout.write(String(o.close||"none"))' "$TEST_TMP/state-wb-24c.json")"
assert_eq "$WB_24C_CLOSE" "none" "wb-24c (M2): outbox.close is not a close — the ticket stays open"
assert_not_contains "$(cat "$FAKE_FLEET_LOG")" "task result $FLEET_ID done" "wb-24c (M2): the refused run does not close the ticket"
# obsfin-1224: the --out result file must carry the SAME writeback verdict fields the stdout
# record carries — a reader of the state file alone sees the same refusal, not a rosier one.
WB24C_FILE_WB="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((j.writeback||{}).writeback||""))}catch{process.stdout.write("<unreadable>")}' "$TEST_TMP/state-wb-24c.json")"
assert_eq "$WB24C_FILE_WB" "not_written" "wb-24c (T3): the result file's writeback state is not_written too"
WB24C_FILE_ERR="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String((j.writeback||{}).error||""))}catch{process.stdout.write("<unreadable>")}' "$TEST_TMP/state-wb-24c.json")"
assert_contains "$WB24C_FILE_ERR" "quota_exhausted" "wb-24c (T3): the result file carries the fleet refusal error too"
# NC (M2): the not_written guard reverted -> the refused run closes the ticket anyway (red).
# The mutation swaps the case word for a constant "written", so WRITEBACK_VERDICT always
# takes the verdict — exactly the pre-guard behavior.
M2NC_DIR="$TEST_TMP/mutant-scripts-m2nc"; mkdir -p "$M2NC_DIR"
sed_mutant "$SCRIPT" "$M2NC_DIR/ticket-run.sh" \
  's/case "\$wb_state" in/case "written" in/'
ln -sfn "$REPO_ROOT/scripts/lib" "$M2NC_DIR/lib"
cp "$REPO_ROOT/scripts/refill-claim.sh" "$M2NC_DIR/refill-claim.sh"
cp "$REPO_ROOT/scripts/attach-receipt.js" "$M2NC_DIR/attach-receipt.js"
cp "$REPO_ROOT/scripts/completion-repair.js" "$M2NC_DIR/completion-repair.js"
# A FRESH repo for the mutant run: the 24c run above already merged this ticket once, and
# the M3 prior-merge check correctly writes the wait for any SECOND merge of the ticket —
# the mutant's close must be observed where the M2 guard is the only gate (first merge).
fixture24c wb_refused_open_nc
mk_show_row "$(cat "$WB_SHORT_SHOW")"
: > "$FAKE_FLEET_LOG"
rm -f "$MODE_DIR/review-calls"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$WB_OTHER_FLEET" FAKE_SHOW_JSON="$FAKE_SHOW" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$M2NC_DIR/ticket-run.sh" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-wb-24c-nc.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) >"$TEST_TMP/ticket-run-24c-nc.out" 2>"$TEST_TMP/ticket-run-24c-nc.err"
WB_24CNC_RC=$?
assert_eq "$WB_24CNC_RC" "0" "wb-24c nc: the mutant run still exits 0"
assert_contains "$(cat "$FAKE_FLEET_LOG")" "task result $FLEET_ID done" "wb-24c nc (red): without the guard the refused run still closes the ticket"
FAKE_HETERO="$__FAKE_HETERO_SAVE"
rm -rf "$M2NC_DIR"
rm -f "$TEST_TMP/fake-args.txt"

# ---- 25. 01MA9T6KSYQ9FE812262ZW8WP7: a repo with NO local develop branch merges ----
# The incident: ticket-run's merge step died terminal merge_failed with the log line
# "fatal: '--detach' cannot be used with '-b/-B/--orphan'". Cause: the merge sync ran
# `git checkout --detach develop` BEFORE any fetch; in a clone whose fetch refspec does
# not create refs/heads/develop, git expanded the bare name with dwim into
# `checkout -b develop --track`, which refuses --detach. Fix: fetch FIRST, then detach
# onto an explicit sha — the fetched remote tip when no local develop branch exists.
make_repo nodetach
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
# The fixture's shape: the clone carries origin/develop but NO local develop branch, and
# the checkout sits on the feature branch (the fake implementer's default landing).
# develop is deleted only AFTER the checkout leaves it (a checked-out branch cannot be
# deleted), and the fake's landing checkout is forced: the fixture's HEAD may already
# sit on feat/ticket, where a plain `git checkout` would refuse to switch branches.
git -C "$WORK" checkout -q --force feat/ticket
git -C "$WORK" branch -D develop >/dev/null 2>&1
if git -C "$WORK" show-ref --verify --quiet refs/heads/develop; then
  fail "case25: the fixture must have NO local develop branch"
fi
STATE="$TEST_TMP/state-nodetach.json"
run_ticket "$WORK" "$STATE"
assert_eq "$TICKET_RC" "0" "case25: the run exits 0 in a repo without a local develop branch"
assert_eq "merged" "$(jfield "$TICKET_OUT" terminal)" "case25: terminal merged — the sync detaches onto the fetched remote tip, not the dwim-expanded name"
assert_eq "ok" "$(step_field "$TICKET_OUT" merge status)" "case25: merge step ok"
assert_not_contains "$(cat "$(step_field "$TICKET_OUT" merge log)" 2>/dev/null)" "'--detach' cannot be used" "case25: the merge log carries no detach/orphan conflict"
# The merge commit rides the sync base (origin/develop's sha, detached in the run
# worktree): the fake implementer commits on feat/ticket, the run merges --no-ff onto
# the detached remote tip. With --no-push the merge commit stays in the object DB and
# is reachable from the run worktree's HEAD; the branch tip itself is unchanged.
MERGE_SHA_NODT="$(jfield "$TICKET_OUT" merge_sha)"
assert_neq "" "$MERGE_SHA_NODT" "case25: the run recorded a merge sha"
assert_contains "$(git -C "$WORK" log --format=%s "$MERGE_SHA_NODT" -1 2>/dev/null)" "Merge feat/ticket" "case25: the merge commit exists and names the branch"
assert_eq "$(git -C "$WORK" rev-parse "$MERGE_SHA_NODT^2" 2>/dev/null)" "$(git -C "$WORK" rev-parse feat/ticket)" "case25: the merge's second parent is the branch tip"

# Negative control: rebuild the pre-fix merge sync in a mutant copy — the bare-name
# `checkout --detach develop` comes back BEFORE the fetch — and the SAME fixture must
# die with the incident's fatal line. The mutant lives next to the real script (SELF_DIR
# convention, as cases 20/22) and is deleted before the suite ends; never committed.
MUT_NODT_DIR="$REPO_ROOT/scripts/.ticket-run-nodetach-mutant"
MUT_NODT="$MUT_NODT_DIR/ticket-run.sh"
mkdir -p "$MUT_NODT_DIR"
cp "$SCRIPT" "$MUT_NODT"
ln -sfn "$REPO_ROOT/scripts/lib" "$MUT_NODT_DIR/lib"
cp "$REPO_ROOT/scripts/refill-claim.sh" "$MUT_NODT_DIR/refill-claim.sh"
# Revert the fix: delete the fetch-first block between the MUTANT-ANCHOR markers and
# restore the pre-fix bare-name `checkout --detach develop` where the block used to be.
# The reconstruction is a throwaway python helper under TEST_TMP (never committed);
# sed_mutant/sed_mutate refuse multi-command or ranged deletes, and a half-applied
# anchor would silently produce a mutant that proves nothing.
MUT_MK="$TEST_TMP/mkmutant-nodetach.py"
cat > "$MUT_MK" <<'PYEOF'
import sys
import pathlib

begin = "  # MUTANT-ANCHOR-BEGIN 01MA9T6KSYQ9FE812262ZW8WP7\n"
end = "  # MUTANT-ANCHOR-END 01MA9T6KSYQ9FE812262ZW8WP7\n"
mutant_line = '  wt_git checkout --detach develop >>"$MERGE_LOG" 2>&1 || merge_ok=0 # MUTANT: the pre-fix bare-name detach is back\n'
gate = '  if [ "$merge_ok" -eq 1 ]; then\n'

src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
lines = src.read_text().splitlines(keepends=True)
try:
    bi = lines.index(begin)
    ei = lines.index(end)
except ValueError:
    sys.exit("anchor marker missing")
if ei < bi:
    sys.exit("anchor order wrong")
mutant = lines[:bi] + lines[ei + 1:]
insert_at = None
for i in range(bi, len(mutant)):
    if mutant[i] == gate:
        insert_at = i
        break
if insert_at is None:
    sys.exit("no merge_ok gate found after the block")
mutant.insert(insert_at, mutant_line)
dst.write_text("".join(mutant))
PYEOF
if ! python3 "$MUT_MK" "$SCRIPT" "$MUT_NODT"; then
  fail "case25-neg: the mutant reconstruction failed (anchor markers missing)"
fi
if ! bash -n "$MUT_NODT" 2>/dev/null || ! grep -q 'checkout --detach develop' "$MUT_NODT"; then
  fail "case25-neg: the mutant is not the pre-fix shape (reconstruction failed)"
fi
# The mutant's own fixture: the SAME shape rebuilt from scratch — a fresh clone whose
# HEAD never sits on develop (the first run merged and moved refs), origin/develop with
# no local develop branch, and the feature branch carrying a fresh commit to merge.
make_repo nodetach_mut
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
git -C "$WORK" checkout -q --force feat/ticket
git -C "$WORK" branch -D develop >/dev/null 2>&1
if git -C "$WORK" show-ref --verify --quiet refs/heads/develop; then
  fail "case25-neg: the mutant fixture must have NO local develop branch"
fi
rm -f "$MODE_DIR/review-calls"
: > "$TEST_TMP/fake-args.txt"
(
  cd "$WORK" || exit 99
  FLEET_BIN="$FAKE_FLEET" \
  TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
  TICKET_RUN_HETERO="$FAKE_HETERO" TICKET_RUN_REVIEW="$FAKE_REVIEW" TICKET_RUN_SUITES="$FAKE_SUITES" \
  TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
  TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
  TICKET_RUN_REPO="$WORK" TICKET_RUN_BRANCH="feat/ticket" TICKET_RUN_FLEET="$FLEET_ID" \
  bash "$MUT_NODT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state-nodetach-mut.json" --no-push
) >"$TEST_TMP/ticket-run-nodetach-mut.out" 2>"$TEST_TMP/ticket-run-nodetach-mut.err"
MUT_NODT_RC=$?
MUT_NODT_OUT="$(cat "$TEST_TMP/ticket-run-nodetach-mut.out" 2>/dev/null)"
assert_eq "1" "$MUT_NODT_RC" "case25-neg: RED (intended) — the pre-fix shape exits 1 in the same fixture"
assert_eq "merge_failed" "$(jfield "$MUT_NODT_OUT" terminal)" "case25-neg: RED (intended) — the terminal is merge_failed, the incident's shape"
assert_contains "$(cat "$(step_field "$MUT_NODT_OUT" merge log)" 2>/dev/null)" "'--detach' cannot be used" "case25-neg: the merge log carries the incident's fatal line"
rm -rf "$MUT_NODT_DIR"
# ---- 26. repair rounds pass --allow-merged; round 1 never does ----
# (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2) The fake answers per call from $MODE_DIR/seq
# (noop | commit); the engine-swap re-dispatch inherits the round that fired it.
SEQ_HETERO="$TEST_TMP/seq-hetero.sh"
cat > "$SEQ_HETERO" <<'SEQ'
#!/usr/bin/env bash
# its own log: the review/suites fakes share TICKET_RUN_FAKE_ARGS_FILE
printf '%s\n' "$*" >> "$TICKET_RUN_FAKE_MODE_DIR/impl-args"
n="$(wc -l < "$TICKET_RUN_FAKE_MODE_DIR/impl-args")"
step="$(sed -n "${n}p" "$TICKET_RUN_FAKE_MODE_DIR/seq")"
if [ "$step" != commit ]; then
  printf '{"status":"no_op","runner":"cc-shim","model":"qwen4-a3b","endpoint":"qwen4_35b_local","no_op_kind":"unclassified","commit":null}\n'
  exit 1
fi
cd "$TICKET_RUN_REPO" || exit 1
git checkout -q "$TICKET_RUN_BRANCH" 2>/dev/null
echo "$n" >> impl.txt
git add impl.txt
git commit -qm "impl: $TICKET_RUN_FLEET"
sha="$(git rev-parse HEAD)"
printf '{"status":"committed","tip_verify":{"status":"pass","commit":"%s"},"commit":"%s"}\n' "$sha" "$sha"
SEQ
chmod +x "$SEQ_HETERO"
allow_per_call() { # -> one 0/1 per impl dispatch, space-joined
  local line out=""
  while IFS= read -r line; do
    case "$line" in *--allow-merged*) out="$out 1" ;; *) out="$out 0" ;; esac
  done < "$MODE_DIR/impl-args"
  printf '%s' "${out# }"
}
_saved_hetero="$FAKE_HETERO"; FAKE_HETERO="$SEQ_HETERO"
for _case in "noop commit commit|0 0 1|r1-swap" "commit noop commit|0 1 1|repair-swap"; do
  IFS='|' read -r _seq _want _name <<< "$_case"
  make_repo "allow_$_name"
  rm -f "$MODE_DIR/impl-args"   # the fake counts its calls per case
  printf '%s\n' $_seq > "$MODE_DIR/seq"
  printf 'committed\n' > "$MODE_DIR/hetero"
  printf 'fix\n' > "$MODE_DIR/review"
  printf 'ship\n' > "$MODE_DIR/review_r2"
  printf 'pass\n' > "$MODE_DIR/suites"
  run_ticket "$WORK" "$TEST_TMP/state-allow-$_name.json"
  assert_eq "$(jfield "$TICKET_OUT" terminal)" "merged" "$_name: run merges"
  assert_eq "$(allow_per_call)" "$_want" "$_name: --allow-merged per impl dispatch"
done
rm -f "$MODE_DIR/seq" "$MODE_DIR/review_r2"
FAKE_HETERO="$_saved_hetero"

rm -f "$TEST_TMP/fake-args.txt"
finalize_test
