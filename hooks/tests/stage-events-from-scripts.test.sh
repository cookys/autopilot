# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Stage events written by the transition script itself (fleet progress via stage-event.js).
# RED before the helper and the four call sites: no fleet log line, or a second call, or a changed exit.
. "$(dirname "$0")/lib.sh"
unset GIT_ALLOW_PROTOCOL AUTOPILOT_PARENT_SESSION_ID
export GIT_CONFIG_COUNT=0

TASK="01M7SCEH0RR5R3X691EF024RT5"
BIN="$TEST_TMP/bin"
mkdir -p "$BIN"
FLEET_LOG="$TEST_TMP/fleet.log"
cat > "$BIN/fleet" << 'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "${FLEET_LOG:?}"
rc="${FLEET_RC:-0}"
if [ "$rc" != "0" ]; then
  echo "stub failed" >&2
  exit "$rc"
fi
if [ "$1" = "task" ] && [ "$2" = "show" ]; then
  printf '%s\n' '{"status":"open","title":"[XS] stage event"}'
fi
exit 0
EOF
chmod +x "$BIN/fleet"
export FLEET_BIN="$BIN/fleet" FLEET_LOG
export PATH="$BIN:$PATH"
MODE="$TEST_TMP/mode"
mkdir -p "$MODE"
export AUTOPILOT_SESSION_MODE_DIR="$MODE"
unset AUTOPILOT_SESSION_ID

updates() { grep -c 'task update ' "$FLEET_LOG" 2>/dev/null || true; }
reset_log() { : > "$FLEET_LOG"; export FLEET_RC=0; }

# --- check-test-outcome ---
QC_REPO="$TEST_TMP/qc-repo"
mkdir -p "$QC_REPO/scripts"
git -C "$QC_REPO" init -q -b main
git -C "$QC_REPO" config user.email t@local
git -C "$QC_REPO" config user.name t
printf 'base\n' > "$QC_REPO/scripts/stage-ev-widget.js"
printf '%s\n' 'echo scripts/stage-ev-widget.js' 'exit 0' > "$QC_REPO/scripts/stage-ev-widget.test.js"
git -C "$QC_REPO" add scripts
git -C "$QC_REPO" commit -qm base
BASE_SHA="$(git -C "$QC_REPO" rev-parse HEAD)"
printf 'changed\n' > "$QC_REPO/scripts/stage-ev-widget.js"
git -C "$QC_REPO" add scripts/stage-ev-widget.js
git -C "$QC_REPO" commit -qm change
HEAD_SHA="$(git -C "$QC_REPO" rev-parse HEAD)"
REC="$TEST_TMP/qc-record.json"
node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify({schema:1, head:process.argv[2], suites:[{path:"scripts/stage-ev-widget.test.js", rc:0}]}))' "$REC" "$HEAD_SHA"

run_qc() {
  node "$REPO_ROOT/scripts/check-test-outcome.js" --root "$QC_REPO" --base "$BASE_SHA" --head "$HEAD_SHA" --rerun none --record-file "$REC" "$@"
}

reset_log
QC_OUT="$(run_qc --fleet-task "$TASK" 2>"$TEST_TMP/qc.err")"
QC_RC=$?
assert_exit_code "$QC_RC" "0" "qc pass exits 0"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:review/qc-pass] $HEAD_SHA" "qc pass writes [stage:review/qc-pass]"
BEFORE="$(updates)"
run_qc --fleet-task "$TASK" >/dev/null 2>"$TEST_TMP/qc2.err"
assert_eq "$(updates)" "$BEFORE" "qc rerun writes no second call"
reset_log
rm -f "$MODE/stage-events.json"
NO_OUT="$(node "$REPO_ROOT/scripts/check-test-outcome.js" --root "$QC_REPO" --base "$BASE_SHA" --head "$HEAD_SHA" --rerun none --record-file "$REC" 2>"$TEST_TMP/qc-none.err")"
assert_eq "$(updates)" "0" "qc with no task id writes no fleet call"
assert_not_contains "$(cat "$TEST_TMP/qc-none.err")" "stage-event:" "qc with no task id prints no stage-event line"
reset_log
export FLEET_RC=1
FAIL_ERR="$TEST_TMP/qc-fleet.err"
node "$REPO_ROOT/scripts/check-test-outcome.js" --root "$QC_REPO" --base "$BASE_SHA" --head "$HEAD_SHA" --rerun none --record-file "$REC" --fleet-task "$TASK" >"$TEST_TMP/qc-fleet.out" 2>"$FAIL_ERR"
FAIL_RC=$?
assert_exit_code "$FAIL_RC" "0" "qc fleet failure keeps exit 0"
assert_eq "$(grep -c '^stage-event: ' "$FAIL_ERR")" "1" "qc fleet failure is one stderr line"
export FLEET_RC=0

# refuse path still names review/qc-fail
reset_log
rm -f "$MODE/stage-events.json"
node "$REPO_ROOT/scripts/check-test-outcome.js" --root "$QC_REPO" --base "$BASE_SHA" --head "$HEAD_SHA" --rerun none --record-file "$TEST_TMP/missing-record.json" --fleet-task "$TASK" >"$TEST_TMP/qc-red.out" 2>"$TEST_TMP/qc-red.err"
RED_RC=$?
assert_exit_code "$RED_RC" "1" "qc missing record stays exit 1"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:review/qc-fail] $HEAD_SHA" "qc fail writes [stage:review/qc-fail]"

# --- land-branch ---
reset_log
rm -f "$MODE/stage-events.json"
LAND="$REPO_ROOT/scripts/land-branch.js"
BARE="$TEST_TMP/land.git"
WORK="$TEST_TMP/land"
git init -q --bare "$BARE"
git clone -q "$BARE" "$WORK"
git -C "$WORK" checkout -q -b develop
printf 'base\n' > "$WORK/a.txt"
git -C "$WORK" add a.txt
git -C "$WORK" -c user.email=t@local -c user.name=t commit -qm base
git -C "$WORK" push -q -u origin develop
git -C "$WORK" checkout -q -b feat/land
printf 'feature\n' > "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" -c user.email=t@local -c user.name=t commit -qm feature
git -C "$WORK" checkout -q develop
printf '%s\n' 'land it' > "$TEST_TMP/body.txt"
# Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A (round 2, fail closed): the receipt must carry the
# branch tip it was given — land-branch refuses a SHIP-AS-IS review with no usable head_sha.
LAND_TIP="$(git -C "$WORK" rev-parse 'feat/land^{commit}')"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({verdict:"SHIP-AS-IS", model:"grok-4.7", runner:"t", head_sha:process.argv[2]}))' "$TEST_TMP/review.json" "$LAND_TIP"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$TEST_TMP/ok.sh"
chmod +x "$TEST_TMP/ok.sh"
SUITES_JSON="$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$TEST_TMP/ok.sh")"
CHECKS_JSON="$(node -e 'process.stdout.write(JSON.stringify([process.argv.slice(1)]))' "$TEST_TMP/ok.sh")"
(
  cd "$WORK"
  LAND_BRANCH_SUITES_CMD="$SUITES_JSON" LAND_BRANCH_CHECK_CMDS="$CHECKS_JSON" \
    node "$LAND" --branch feat/land --review-json "$TEST_TMP/review.json" --fleet-task "$TASK" --body-file "$TEST_TMP/body.txt" --review-generation 1 --suites affected
) >"$TEST_TMP/land.out" 2>"$TEST_TMP/land.err"
LAND_RC=$?
MERGE_SHA="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sha)' "$TEST_TMP/land.out")"
assert_exit_code "$LAND_RC" "0" "land exits 0"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:merged] $MERGE_SHA" "land writes [stage:merged]"
BEFORE="$(updates)"
node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3]})' \
  "$REPO_ROOT/scripts/lib/stage-event.js" "$TASK" "$MERGE_SHA"
assert_eq "$(updates)" "$BEFORE" "merged rerun same key writes no second call"
# S8: the merged write parks the task on the typed release wait and carries the next step.
assert_contains "$(cat "$FLEET_LOG")" "task progress $TASK waiting --waiting-on release:" "merged writes the release wait"
assert_contains "$(cat "$FLEET_LOG")" "@${MERGE_SHA:0:10}" "release wait names repo at the first 10 sha chars"
assert_contains "$(cat "$FLEET_LOG")" "換版上線後在原單讀回交件 by $(node -e 'process.stdout.write(new Date(Date.now()+24*60*60*1000).toISOString().slice(0,10))')" "merged next step carries the readback date (UTC tomorrow)"
assert_contains "$(cat "$FLEET_LOG")" "--next-step " "merged wait carries --next-step"
reset_log
rm -f "$MODE/stage-events.json"
# No task id: no fleet call at all, including the wait.
node -e 'require(process.argv[1]).emitStage({stage:"merged", sha:"abc", detail:"abc"})' "$REPO_ROOT/scripts/lib/stage-event.js"
assert_eq "$(updates)" "0" "merged with no task id writes no fleet call"
assert_not_contains "$(cat "$FLEET_LOG")" "task progress " "merged with no task id writes no wait"
reset_log
rm -f "$MODE/stage-events.json"
# A non-merged stage keeps the single progress call: no wait, no next step.
node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"build", sha:process.argv[3], detail:process.argv[3]})' \
  "$REPO_ROOT/scripts/lib/stage-event.js" "$TASK" "$MERGE_SHA"
assert_eq "$(updates)" "1" "build writes one progress line"
assert_not_contains "$(cat "$FLEET_LOG")" "task progress " "build writes no wait"
assert_not_contains "$(cat "$FLEET_LOG")" "--next-step" "build carries no next step"
assert_not_contains "$(cat "$FLEET_LOG")" "release:" "build names no release wait"
reset_log
rm -f "$MODE/stage-events.json"
# No repoRoot: the wait falls back to the directory name of the resolved root (cwd), never "undefined".
NOREPO_DIR="$TEST_TMP/norepo-root"
mkdir -p "$NOREPO_DIR"
NOREPO_SHA="$(git -C "$WORK" rev-parse HEAD~1)"
NOREPO_KEY="release:$(basename "$NOREPO_DIR")@${NOREPO_SHA:0:10}"
(
  cd "$NOREPO_DIR"
  node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3]})' \
    "$REPO_ROOT/scripts/lib/stage-event.js" "$TASK" "$NOREPO_SHA" 2>/dev/null || true
)
assert_contains "$(cat "$FLEET_LOG")" "$NOREPO_KEY" "merged without repoRoot names the cwd directory in the release wait"
assert_not_contains "$(cat "$FLEET_LOG")" "release:undefined" "merged without repoRoot never writes release:undefined"
reset_log
rm -f "$MODE/stage-events.json"
# GIT_DIR/GIT_WORK_TREE override (a land hook or any wrapping git process leaks these): with a repoRoot,
# the release wait is keyed on repoRoot's own origin, never on the repo the leaked env selects.
GR_BARE="$TEST_TMP/gr-remote-origin.git"
GR_REPO="$TEST_TMP/gr-real-repo"
git init -q --bare "$GR_BARE"
mkdir -p "$GR_REPO"
git -C "$GR_REPO" init -q -b develop
git -C "$GR_REPO" config user.email t@local
git -C "$GR_REPO" config user.name t
printf 'gr\n' > "$GR_REPO/a.txt"
git -C "$GR_REPO" add a.txt
git -C "$GR_REPO" commit -qm base
git -C "$GR_REPO" remote add origin "$GR_BARE"
git -C "$GR_REPO" push -q -u origin develop
GR_ORIGIN_NAME="$(basename "$(git -C "$GR_REPO" remote get-url origin)")"
GR_ORIGIN_NAME="${GR_ORIGIN_NAME%.git}"
GITDIR_LEAK_SHA="$(git -C "$GR_REPO" rev-parse develop)"
# Decoy worktree: a plain repo WITH an origin, so under a leaked GIT_DIR the mutant resolves the
# decoy's own remote (a repo that is not repoRoot) instead of failing to the fallback.
DECOY_BARE="$TEST_TMP/decoy-origin.git"
DECOY_WT="$TEST_TMP/decoy-wt"
git init -q --bare "$DECOY_BARE"
mkdir -p "$DECOY_WT"
git -C "$DECOY_WT" init -q -b develop
git -C "$DECOY_WT" remote add origin "$DECOY_BARE"
assert_eq "${GR_ORIGIN_NAME:-}" "gr-remote-origin" "GIT_DIR fixture: origin name resolves"
assert_eq "${#GITDIR_LEAK_SHA}" "40" "GIT_DIR fixture: repoRoot develop sha resolves"
GITDIR_KEY="release:${GR_ORIGIN_NAME}@${GITDIR_LEAK_SHA:0:10}"
(
  cd "$NOREPO_DIR"
  GIT_DIR="$DECOY_WT/.git" GIT_WORK_TREE="$DECOY_WT" \
    node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3], repoRoot:process.argv[4]})' \
      "$REPO_ROOT/scripts/lib/stage-event.js" "$TASK" "$GITDIR_LEAK_SHA" "$GR_REPO" 2>/dev/null || true
)
assert_contains "$(cat "$FLEET_LOG")" "$GITDIR_KEY" "merged with repoRoot ignores leaked GIT_DIR and keys the wait on repoRoot's origin"
assert_not_contains "$(cat "$FLEET_LOG")" "decoy-origin@" "leaked GIT_DIR does not select the decoy repo in the release wait"
reset_log
rm -f "$MODE/stage-events.json"
# Negative control for the GIT_DIR override: revert mergedRepoName to the inherited process env
# (mutant = the pre-fix spawnSync), so the leaked GIT_DIR selects the decoy repo and the two
# assertions above must go red.
MUT3="$TEST_TMP/mut-stage-event-gitenv"
mkdir -p "$MUT3/scripts"
ln -s "$REPO_ROOT/scripts/session-mode.js" "$MUT3/scripts/session-mode.js"
mkdir -p "$MUT3/scripts/lib"
for f in "$REPO_ROOT"/scripts/lib/*.js; do
  [ "$(basename "$f")" = stage-event.js ] || ln -s "$f" "$MUT3/scripts/lib/$(basename "$f")"
done
node -e '
  const fs = require("fs");
  const [src, dest] = process.argv.slice(1);
  let s = fs.readFileSync(src, "utf8");
  const drop = "    const { GIT_DIR, GIT_WORK_TREE, ...gitEnv } = process.env;\n";
  const strip = " env: gitEnv,";
  if (!s.includes(drop) || !s.includes(strip)) { console.error("git-env anchor missing"); process.exit(1); }
  s = s.replace(drop, "").replace(strip, "");
  fs.writeFileSync(dest, s);
' "$REPO_ROOT/scripts/lib/stage-event.js" "$MUT3/scripts/lib/stage-event.js"
if [ ! -f "$MUT3/scripts/lib/stage-event.js" ]; then
  fail "negative control: git-env mutant file missing ($MUT3/scripts/lib/stage-event.js) — control cannot run"
else
  reset_log
  rm -f "$MODE/stage-events.json"
  (
    cd "$NOREPO_DIR"
    GIT_DIR="$DECOY_WT/.git" GIT_WORK_TREE="$DECOY_WT" \
      node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3], repoRoot:process.argv[4]})' \
        "$MUT3/scripts/lib/stage-event.js" "$TASK" "$GITDIR_LEAK_SHA" "$GR_REPO" 2>/dev/null || true
  ) >"$TEST_TMP/mut3.out" 2>"$TEST_TMP/mut3.err"
  MUT3_RC=$?
  if [ "$MUT3_RC" -ne 0 ]; then
    fail "negative control: git-env mutant exited $MUT3_RC — it never reached the merged wait: $(head -c 200 "$TEST_TMP/mut3.err" | tr '\n' ' ')"
  elif grep -q -- "decoy-origin@" "$FLEET_LOG" && grep -q -- "--next-step " "$FLEET_LOG"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "negative control: reverted env did not select the decoy repo (anchor drifted or wait missing)"
  fi
fi
reset_log
rm -f "$MODE/stage-events.json"
# Negative control: with the --next-step argument removed from the merged branch, the merged case is red.
# The mutant sits in a fake scripts/lib whose siblings are symlinks to the real repo, so its
# ../session-mode and ./fleet-task requires resolve; only stage-event.js itself is replaced.
# The anchor strips the argument from the code line only; the header comment keeps the flag name.
MUT="$TEST_TMP/mut-stage-event"
mkdir -p "$MUT/scripts"
ln -s "$REPO_ROOT/scripts/session-mode.js" "$MUT/scripts/session-mode.js"
mkdir -p "$MUT/scripts/lib"
for f in "$REPO_ROOT"/scripts/lib/*.js; do
  [ "$(basename "$f")" = stage-event.js ] || ln -s "$f" "$MUT/scripts/lib/$(basename "$f")"
done
sed_mutant "$REPO_ROOT/scripts/lib/stage-event.js" "$MUT/scripts/lib/stage-event.js" "s/'--next-step', //"
if [ ! -f "$MUT/scripts/lib/stage-event.js" ]; then
  fail "negative control: mutant file missing ($MUT/scripts/lib/stage-event.js) — control cannot run"
else
  reset_log
  rm -f "$MODE/stage-events.json"
  (
    cd "$NOREPO_DIR"
    node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3]})' \
      "$MUT/scripts/lib/stage-event.js" "$TASK" "$MERGE_SHA"
  ) >"$TEST_TMP/mut.out" 2>"$TEST_TMP/mut.err"
  MUT_RC=$?
  if [ "$MUT_RC" -ne 0 ]; then
    fail "negative control: mutant exited $MUT_RC — it never reached the merged wait: $(head -c 200 "$TEST_TMP/mut.err" | tr '\n' ' ')"
  elif grep -q -- "--next-step " "$FLEET_LOG"; then
    fail "negative control: mutant still carries --next-step (sed did not remove the branch)"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
# Negative control for the no-repoRoot fallback: with the cwd fallback reverted to String(repoRoot),
# the merged-without-repoRoot case above must go red (release:undefined@<sha10> instead of the dir name).
MUT2="$TEST_TMP/mut-stage-event-norepo"
mkdir -p "$MUT2/scripts"
ln -s "$REPO_ROOT/scripts/session-mode.js" "$MUT2/scripts/session-mode.js"
mkdir -p "$MUT2/scripts/lib"
for f in "$REPO_ROOT"/scripts/lib/*.js; do
  [ "$(basename "$f")" = stage-event.js ] || ln -s "$f" "$MUT2/scripts/lib/$(basename "$f")"
done
sed_mutant "$REPO_ROOT/scripts/lib/stage-event.js" "$MUT2/scripts/lib/stage-event.js" "s/repoRoot || process.cwd()/String(repoRoot)/"
if [ ! -f "$MUT2/scripts/lib/stage-event.js" ]; then
  fail "negative control: no-repoRoot mutant file missing ($MUT2/scripts/lib/stage-event.js) — control cannot run"
else
  reset_log
  rm -f "$MODE/stage-events.json"
  (
    cd "$NOREPO_DIR"
    node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3]})' \
      "$MUT2/scripts/lib/stage-event.js" "$TASK" "$NOREPO_SHA"
  ) >"$TEST_TMP/mut2.out" 2>"$TEST_TMP/mut2.err"
  MUT2_RC=$?
  if [ "$MUT2_RC" -ne 0 ]; then
    fail "negative control: no-repoRoot mutant exited $MUT2_RC — it never reached the merged wait: $(head -c 200 "$TEST_TMP/mut2.err" | tr '\n' ' ')"
  elif grep -q -- "--next-step " "$FLEET_LOG" && grep -q -- "release:undefined@" "$FLEET_LOG"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "negative control: reverted fallback did not produce release:undefined (anchor drifted or wait missing)"
  fi
fi
reset_log
rm -f "$MODE/stage-events.json"

export FLEET_RC=1
rm -f "$MODE/stage-events.json"
node -e 'require(process.argv[1]).emitStage({taskId:process.argv[2], stage:"merged", sha:process.argv[3], detail:process.argv[3]})' \
  "$REPO_ROOT/scripts/lib/stage-event.js" "$TASK" "$MERGE_SHA" 2>"$TEST_TMP/land-fleet.err"
LAND_FAIL_RC=$?
assert_exit_code "$LAND_FAIL_RC" "0" "land fleet failure does not change the helper exit"
assert_eq "$(grep -c '^stage-event: ' "$TEST_TMP/land-fleet.err")" "1" "land fleet failure is one stderr line"
assert_not_contains "$(cat "$FLEET_LOG")" "task progress " "fleet failure stops before the wait call"
export FLEET_RC=0

# --- dispatch-plan-review (one generation) ---
reset_log
rm -f "$MODE/stage-events.json"
PLAN_REPO="$TEST_TMP/plan-repo"
mkdir -p "$PLAN_REPO"
git -C "$PLAN_REPO" init -q
printf '%s\n' '# Plan' 'Build the slice.' > "$PLAN_REPO/plan.md"
printf '%s\n' '# Rubric' '- R1: readiness' > "$PLAN_REPO/rubric.md"
git -C "$PLAN_REPO" add plan.md rubric.md
git -C "$PLAN_REPO" -c user.email=t@local -c user.name=t commit -qm plan
READY="$REPO_ROOT/hooks/tests/fixtures/plan-review/ready.json"
MANIFEST="$TEST_TMP/manifest.json"
cat > "$MANIFEST" << 'JSON'
{
  "schema_version": 1,
  "artifact_type": "plan_review_manifest",
  "logical_plan_id": "stage-ev-plan",
  "minimum_distinct_families": 1,
  "max_attempts_per_seat": 2,
  "seats": [
    {
      "id": "architect", "runner": "codex", "model": "gpt-fixture",
      "effort": "high", "endpoint": "default", "role": "architecture",
      "family": "openai", "readiness_status": "ready",
      "qualification_status": "qualified", "required": true,
      "excluded_families": [], "fallbacks": []
    }
  ]
}
JSON
SEQ="$(node -e 'const r=process.argv[1]; process.stdout.write(JSON.stringify({architect:[r]}))' "$READY")"
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ" AUTOPILOT_TEST_CN_GATE_OFF=1 \
  node "$REPO_ROOT/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file plan.md --rubric-file "$PLAN_REPO/rubric.md" \
    --ticket stage-ev --session-id stage-ev --generation 1 \
    --manifest-file "$MANIFEST" --state-dir "$TEST_TMP/pr-state" --fleet-task "$TASK" \
    >"$TEST_TMP/pr.out" 2>"$TEST_TMP/pr.err"
PR_RC=$?
assert_exit_code "$PR_RC" "0" "plan review generation exits 0"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:plan/review-gen1] " "plan review writes review-gen1"
assert_contains "$(cat "$FLEET_LOG")" " receipt=" "plan review line carries receipt="
assert_contains "$(cat "$FLEET_LOG")" "[stage:plan/frozen] " "plan freeze writes [stage:plan/frozen]"
assert_contains "$(cat "$FLEET_LOG")" "@" "frozen line is path@sha"
BEFORE="$(updates)"
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ" AUTOPILOT_TEST_CN_GATE_OFF=1 \
  node "$REPO_ROOT/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file plan.md --rubric-file "$PLAN_REPO/rubric.md" \
    --ticket stage-ev --session-id stage-ev --generation 1 \
    --manifest-file "$MANIFEST" --state-dir "$TEST_TMP/pr-state" --fleet-task "$TASK" \
    >"$TEST_TMP/pr2.out" 2>"$TEST_TMP/pr2.err" || true
assert_eq "$(updates)" "$BEFORE" "plan review rerun writes no second call"
reset_log
rm -rf "$TEST_TMP/pr-state-none" "$MODE/stage-events.json"
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ" AUTOPILOT_TEST_CN_GATE_OFF=1 \
  node "$REPO_ROOT/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file plan.md --rubric-file "$PLAN_REPO/rubric.md" \
    --ticket stage-ev-none --session-id stage-ev-none --generation 1 \
    --manifest-file "$MANIFEST" --state-dir "$TEST_TMP/pr-state-none" \
    >"$TEST_TMP/pr-none.out" 2>"$TEST_TMP/pr-none.err"
assert_eq "$(updates)" "0" "plan review with no task id writes no fleet call"
assert_not_contains "$(cat "$TEST_TMP/pr-none.err")" "stage-event:" "plan review with no task id prints no stage-event line"

export FLEET_RC=1
rm -rf "$TEST_TMP/pr-state-fail" "$MODE/stage-events.json"
AUTOPILOT_TEST_ALLOW_PLAN_REVIEW_SEAMS=1 AUTOPILOT_PLAN_REVIEW_RESPONSE_SEQUENCE="$SEQ" AUTOPILOT_TEST_CN_GATE_OFF=1 \
  node "$REPO_ROOT/scripts/dispatch-plan-review.js" \
    --repo-root "$PLAN_REPO" --plan-file plan.md --rubric-file "$PLAN_REPO/rubric.md" \
    --ticket stage-ev-fail --session-id stage-ev-fail --generation 1 \
    --manifest-file "$MANIFEST" --state-dir "$TEST_TMP/pr-state-fail" --fleet-task "$TASK" \
    >"$TEST_TMP/pr-fail.out" 2>"$TEST_TMP/pr-fail.err"
PR_FAIL_RC=$?
assert_exit_code "$PR_FAIL_RC" "0" "plan review fleet failure keeps exit 0"
assert_eq "$(grep -c '^stage-event: ' "$TEST_TMP/pr-fail.err")" "1" "plan review fleet failure is one stderr line"
export FLEET_RC=0

# --- hetero-review-loop finalize ---
reset_log
rm -f "$MODE/stage-events.json"
LEDGER="$TEST_TMP/ledger"
mkdir -p "$LEDGER/review-p1/g1" "$TEST_TMP/hrepo"
git -C "$TEST_TMP/hrepo" init -q
git -C "$TEST_TMP/hrepo" -c user.email=t@local -c user.name=t commit -qm --allow-empty -m base
cat > "$LEDGER/review-p1/chain.json" << 'EOF'
[
  {
    "generation": 1,
    "base": "base111",
    "head": "head111",
    "implementer_engine": "claude-sonnet-5",
    "seats": [{ "id": "s0", "status": "reviewed", "engine": "gpt-5" }],
    "status": "pending"
  }
]
EOF
printf '%s\n' '{ "base": "base111", "head": "head111" }' > "$LEDGER/review-p1/g1/range.json"
printf '%s\n' '{ "findings": [ { "id": "f1", "severity": "Minor", "seat": "s0", "text": "nit" } ] }' > "$LEDGER/review-p1/g1/findings.json"
cat > "$TEST_TMP/disp.json" << 'EOF'
{
  "schema_version": 1,
  "phase": "p1",
  "generation": 1,
  "findings": [ { "id": "f1", "disposition": "refuted", "rationale": "not a bug" } ]
}
EOF
cat > "$TEST_TMP/resolve.sh" << 'EOF'
#!/bin/bash
printf '%s\n' test
exit 0
EOF
chmod +x "$TEST_TMP/resolve.sh"
export AUTOPILOT_REVIEW_LOOP_RESOLVER="$TEST_TMP/resolve.sh"
cp -a "$LEDGER" "$TEST_TMP/ledger-pristine"
node "$REPO_ROOT/scripts/hetero-review-loop.js" finalize \
  --repo-root "$TEST_TMP/hrepo" --ledger "$LEDGER" --phase p1 --generation 1 \
  --dispositions "$TEST_TMP/disp.json" --fleet-task "$TASK" \
  >"$TEST_TMP/hr.out" 2>"$TEST_TMP/hr.err"
HR_RC=$?
assert_exit_code "$HR_RC" "0" "review finalize exits 0"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:review/gen1] " "review round writes [stage:review/gen1]"
BEFORE="$(updates)"
node "$REPO_ROOT/scripts/hetero-review-loop.js" finalize \
  --repo-root "$TEST_TMP/hrepo" --ledger "$LEDGER" --phase p1 --generation 1 \
  --dispositions "$TEST_TMP/disp.json" --fleet-task "$TASK" \
  >"$TEST_TMP/hr2.out" 2>"$TEST_TMP/hr2.err" || true
assert_eq "$(updates)" "$BEFORE" "review rerun writes no second call"
reset_log
rm -rf "$TEST_TMP/ledger-none" "$MODE/stage-events.json"
mkdir -p "$TEST_TMP/ledger-none/review-p1/g1"
cp "$TEST_TMP/ledger-pristine/review-p1/chain.json" "$TEST_TMP/ledger-none/review-p1/chain.json"
cp "$TEST_TMP/ledger-pristine/review-p1/g1/range.json" "$TEST_TMP/ledger-none/review-p1/g1/range.json"
cp "$TEST_TMP/ledger-pristine/review-p1/g1/findings.json" "$TEST_TMP/ledger-none/review-p1/g1/findings.json"
node "$REPO_ROOT/scripts/hetero-review-loop.js" finalize \
  --repo-root "$TEST_TMP/hrepo" --ledger "$TEST_TMP/ledger-none" --phase p1 --generation 1 \
  --dispositions "$TEST_TMP/disp.json" \
  >"$TEST_TMP/hr-none.out" 2>"$TEST_TMP/hr-none.err"
assert_eq "$(updates)" "0" "review with no task id writes no fleet call"
assert_not_contains "$(cat "$TEST_TMP/hr-none.err")" "stage-event:" "review with no task id prints no stage-event line"

export FLEET_RC=1
rm -rf "$TEST_TMP/ledger-fail" "$MODE/stage-events.json"
mkdir -p "$TEST_TMP/ledger-fail/review-p1/g1"
cp "$TEST_TMP/ledger-pristine/review-p1/chain.json" "$TEST_TMP/ledger-fail/review-p1/chain.json"
cp "$TEST_TMP/ledger-pristine/review-p1/g1/range.json" "$TEST_TMP/ledger-fail/review-p1/g1/range.json"
cp "$TEST_TMP/ledger-pristine/review-p1/g1/findings.json" "$TEST_TMP/ledger-fail/review-p1/g1/findings.json"
node "$REPO_ROOT/scripts/hetero-review-loop.js" finalize \
  --repo-root "$TEST_TMP/hrepo" --ledger "$TEST_TMP/ledger-fail" --phase p1 --generation 1 \
  --dispositions "$TEST_TMP/disp.json" --fleet-task "$TASK" \
  >"$TEST_TMP/hr-fail.out" 2>"$TEST_TMP/hr-fail.err"
HR_FAIL_RC=$?
assert_exit_code "$HR_FAIL_RC" "0" "review fleet failure keeps exit 0"
assert_eq "$(grep -c '^stage-event: ' "$TEST_TMP/hr-fail.err")" "1" "review fleet failure is one stderr line"
export FLEET_RC=0

# --- finish via the documented stage-advance command ---
reset_log
rm -f "$MODE/stage-events.json"
FIN_REPO="$TEST_TMP/fin"
mkdir -p "$FIN_REPO"
git -C "$FIN_REPO" init -q -b main
git -C "$FIN_REPO" config user.email t@local
git -C "$FIN_REPO" config user.name t
printf 'x\n' > "$FIN_REPO/a.txt"
git -C "$FIN_REPO" add a.txt
git -C "$FIN_REPO" commit -qm base
export AUTOPILOT_SESSION_ID="stage-ev-finish"
(
  cd "$FIN_REPO"
  node "$REPO_ROOT/scripts/session-mode.js" set --size XS --fleet-task "$TASK" >/dev/null
  node "$REPO_ROOT/scripts/stage-advance.js" --to implement >/dev/null
  node "$REPO_ROOT/scripts/stage-advance.js" --to qc-gate >/dev/null
  node "$REPO_ROOT/scripts/stage-advance.js" --to finish >"$TEST_TMP/fin.out" 2>"$TEST_TMP/fin.err"
)
FIN_RC=$?
FIN_SHA="$(git -C "$FIN_REPO" rev-parse HEAD)"
assert_exit_code "$FIN_RC" "0" "stage-advance --to finish exits 0"
assert_contains "$(cat "$FLEET_LOG")" "task update $TASK [stage:finish] $FIN_SHA" "finish writes [stage:finish]"
unset AUTOPILOT_SESSION_ID

finalize_test
