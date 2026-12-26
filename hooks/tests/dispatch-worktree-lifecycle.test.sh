# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# WLB P0 failure oracle. Production is expected to be RED until Phase 1 adds
# the locked per-root occupancy budget. All repositories and worktrees live
# under TEST_TMP; no real provider or model is invoked.
. "$(dirname "$0")/lib.sh"
# An empty GIT_ALLOW_PROTOCOL forbids the file-origin fixtures below.
if [ -z "${GIT_ALLOW_PROTOCOL:-}" ]; then unset GIT_ALLOW_PROTOCOL; fi
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the lifecycle rail's records into the live runtime log. Point it at
# the test's own temp dir (same pattern as advisory-relay.test.sh).
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"
mkdir -p "$XDG_RUNTIME_DIR"
pin_fake_build_host

DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"
WORKTREE_REAPER="$REPO_ROOT/scripts/reap-dispatch-worktrees.sh"
BRANCH_REAPER="$REPO_ROOT/scripts/reap-dispatch-branches.sh"
RECEIPT="$REPO_ROOT/scripts/lifecycle-residue-receipt.js"
ROOT_RUN_ID="wlb-root-p0"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s\n' "create the fixture artifact" > "$PROMPT"
# The barrier stub's release signal. The stub body carries the path as a literal:
# the agy worker runs under `env -i` with a fixed allowlist (WORKER_ENV_ALLOWLIST_AGY),
# so an exported variable never reaches the stub and the barrier always timed out.
RELEASE_FILE="$TEST_TMP/release-concurrent"

# Canonical strict agy envelope used by production dispatch parsing. Fake agents
# must exercise the same response/usage boundary as the live runner.
AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
response="${1:-self-report: DONE}"
RESPONSE="$response" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: {
      cache_read_tokens: 0,
      input_tokens: 1,
      output_tokens: 1,
      thinking_tokens: 0,
      total_tokens: 2,
    },
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"
export AGY_FIXTURE_HELPER

STUB_AGY="$TEST_TMP/agy-commit"
cat > "$STUB_AGY" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "fixture" > wlb-leaf.txt
git add wlb-leaf.txt
git -c user.email=wlb@test -c user.name=wlb commit -q -m "test: retained leaf"
"$AGY_FIXTURE_HELPER"
STUB
chmod +x "$STUB_AGY"
make_agy_stub_versioned "$STUB_AGY"

STUB_BARRIER="$TEST_TMP/agy-barrier"
cat > "$STUB_BARRIER" <<'STUB'
#!/usr/bin/env bash
release_file="__WLB_RELEASE_FILE__"
deadline=$((SECONDS + 20))
while [ ! -f "$release_file" ]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    printf '%s\n' "barrier timeout" >&2
    exit 124
  fi
  sleep 0.05
done
printf '%s\n' "fixture" > wlb-leaf.txt
git add wlb-leaf.txt
git -c user.email=wlb@test -c user.name=wlb commit -q -m "test: concurrent retained leaf"
"$AGY_FIXTURE_HELPER"
STUB
sed -i "s|__WLB_RELEASE_FILE__|$RELEASE_FILE|" "$STUB_BARRIER"
chmod +x "$STUB_BARRIER"
make_agy_stub_versioned "$STUB_BARRIER"

init_repo() {
  local repo="$1" common
  mkdir -p "$repo"
  git -C "$repo" init -q -b develop
  git -C "$repo" -c user.email=wlb@test -c user.name=wlb \
    commit -q --allow-empty -m "fixture base"
  common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)"
  mkdir -p "$common/info"
  printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
    >> "$common/info/exclude"
}

# The removal rule keeps a tip that is not on a remote develop/main.
# Crash-window and dead-clean fixtures publish that tip to a local bare origin.
publish_origin() {
  local repo="$1" bare="${1}.origin.git"
  git init -q --bare "$bare"
  git -C "$bare" symbolic-ref HEAD refs/heads/develop
  git -C "$repo" remote add origin "$bare"
  git -C "$repo" -c protocol.file.allow=always push -q origin develop
}

linked_worktree_count() {
  local repo="$1"
  git -C "$repo" worktree list --porcelain \
    | awk '/^worktree / { count += 1 } END { print (count > 0 ? count - 1 : 0) }'
}

dispatch_leaf() {
  local repo="$1" branch="$2" run_id="$3" stub="$4"
  local keep_args=()
  [ "${DISPATCH_LEAF_KEEP:-1}" = "0" ] || keep_args+=(
    --keep-worktree
    --retain-owner "$ROOT_RUN_ID"
    --retain-reason lifecycle-budget-test
    --retain-until "$(( $(date +%s) + 3600 ))"
  )
  (
    cd "$repo" || exit 98
    env \
      HOME="$HOOK_HOME" \
      AUTOPILOT_DISPATCH_MANIFEST=0 \
      AUTOPILOT_PARENT_RUN_ID="wlb-parent-p0" \
      AUTOPILOT_ROOT_RUN_ID="$ROOT_RUN_ID" \
      AUTOPILOT_WORKTREE_ROOT_RUN_ID="$ROOT_RUN_ID" \
      AUTOPILOT_DISPATCH_DEPTH=1 \
      "$DISPATCH" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
        --branch "$branch" \
        --prompt-file "$PROMPT" \
        --runner agy \
        --agy-bin "$stub" \
        --context-window off \
        --run-id "$run_id" \
        "${keep_args[@]}"
  )
}

extract_worktree() {
  printf '%s' "$1" | sed -n 's/.*"worktree": "\([^"]*\)".*/\1/p' | tail -n 1
}

# Sequential polarity: four live owned leaves fill the budget. The fifth must
# fail before branch/worktree creation. Current production admits it: RED.
SEQ_REPO="$TEST_TMP/sequential-repo"
init_repo "$SEQ_REPO"
SEQ_LOCK_FDS=()

for index in 1 2 3 4; do
  output_file="$TEST_TMP/sequential-$index.out"
  dispatch_leaf \
    "$SEQ_REPO" \
    "hetero/wlb-sequential-$index" \
    "wlb-sequential-$index" \
    "$STUB_AGY" >"$output_file" 2>&1
  rc=$?
  output="$(cat "$output_file")"
  assert_exit_code "$rc" "0" "sequential leaf $index is admitted"
  assert_contains "$output" '"status": "committed"' \
    "sequential leaf $index commits"
  worktree="$(extract_worktree "$output")"
  assert_neq "$worktree" "" "sequential leaf $index reports its retained worktree"
  assert_file_exists "$worktree/.autopilot-worktree.lock" \
    "sequential leaf $index has a lifetime lock"
  assert_contains "$(cat "$worktree/.autopilot-worktree")" "schema=2" \
    "sequential leaf $index publishes a schema-2 marker"
  assert_contains "$(cat "$worktree/.autopilot-worktree")" "root_run_id=$ROOT_RUN_ID" \
    "sequential leaf $index records exact root lineage"
  assert_contains "$(cat "$worktree/.autopilot-worktree")" "run_id=wlb-sequential-$index" \
    "sequential leaf $index records exact run lineage"
  exec {held_fd}>>"$worktree/.autopilot-worktree.lock"
  flock -x "$held_fd"
  SEQ_LOCK_FDS+=("$held_fd")
done

assert_eq "$(linked_worktree_count "$SEQ_REPO")" "4" \
  "four held same-root leaves fill the occupancy budget"

SEQ_FIFTH_OUT="$TEST_TMP/sequential-fifth.out"
dispatch_leaf \
  "$SEQ_REPO" \
  "hetero/wlb-sequential-5" \
  "wlb-sequential-5" \
  "$STUB_AGY" >"$SEQ_FIFTH_OUT" 2>&1
SEQ_FIFTH_RC=$?
SEQ_FIFTH_TEXT="$(cat "$SEQ_FIFTH_OUT")"
assert_exit_code "$SEQ_FIFTH_RC" "2" \
  "RED: fifth same-root leaf is rejected before creation"
assert_contains "$SEQ_FIFTH_TEXT" '"status": "precondition_failed"' \
  "RED: fifth leaf reports precondition failure"
assert_contains "$SEQ_FIFTH_TEXT" '"resource_budget"' \
  "RED: fifth leaf names the worktree resource budget"
printf '%s\n' "$SEQ_FIFTH_TEXT" | tail -n 1 | node -e '
const value = JSON.parse(require("fs").readFileSync(0, "utf8"));
if (value.status !== "precondition_failed"
    || value.run_id !== "wlb-sequential-5"
    || value.dispatcher_called !== false
    || value.model_calls !== 0
    || value.mutation_attempts !== 0
    || value.gate_attempts !== 0
    || value.resources_created !== 0
    || value.zero_diff_receipt_digest !== null
    || value.resource_budget.resource !== "leaf_worktrees"
    || value.resource_budget.count !== 4
    || value.resource_budget.limit !== 4) process.exit(1);
'
assert_exit_code "$?" "0" \
  "budget rejection is parseable JSON with exact machine-readable details"
FIFTH_REF="$(
  git -C "$SEQ_REPO" rev-parse --verify --quiet \
    refs/heads/hetero/wlb-sequential-5 2>/dev/null || true
)"
assert_eq "$FIFTH_REF" "" "RED: rejected fifth leaf leaks no branch"
assert_eq "$(linked_worktree_count "$SEQ_REPO")" "4" \
  "RED: rejected fifth leaf leaks no registered worktree"

# P4 dogfood: integrate the four retained leaves, release their lifetime locks,
# and carry the exact root identity through worktree reap, branch disposition,
# receipt issuance, and receipt freshness validation.
for index in 1 2 3 4; do
  git -C "$SEQ_REPO" \
    -c user.email=wlb@test -c user.name=wlb \
    merge -q --no-edit "hetero/wlb-sequential-$index"
  assert_exit_code "$?" "0" \
    "dogfood leaf $index is integrated before destructive disposition"
done
# The shared deletion rule keeps a tip that is not on remote develop/main
# (no_remote_backup). Publish the merged develop so the four integrated leaf
# tips are remotely backed before the reap judges them.
publish_origin "$SEQ_REPO"
for held_fd in "${SEQ_LOCK_FDS[@]}"; do
  exec {held_fd}>&-
done

SEQ_WORKTREE_RESULT="$TEST_TMP/sequential-worktree-reap.json"
"$WORKTREE_REAPER" reap --repo "$SEQ_REPO" \
  --root-run-id "$ROOT_RUN_ID" --yes > "$SEQ_WORKTREE_RESULT"
assert_exit_code "$?" "0" "dogfood controller reaps four exact clean leaves"
node - "$SEQ_WORKTREE_RESULT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.root_run_id !== "wlb-root-p0"
    || value.owned_worktree_count !== 0
    || value.reaped.length !== 4
    || value.branch_inventory.length !== 4) process.exit(1);
NODE
assert_exit_code "$?" "0" \
  "dogfood worktree result reports zero owned leaves and four exact branches"
assert_eq "$(linked_worktree_count "$SEQ_REPO")" "0" \
  "dogfood worktree reap leaves no registered fixture leaf"

SEQ_BRANCH_RESULT="$TEST_TMP/sequential-branch-reap.json"
"$BRANCH_REAPER" reap --repo "$SEQ_REPO" --into develop \
  --inventory-file "$SEQ_WORKTREE_RESULT" --yes \
  --bundle-dir "$TEST_TMP/sequential-dogfood-bundles" > "$SEQ_BRANCH_RESULT"
assert_exit_code "$?" "0" \
  "dogfood exact inventory reaps all four contained branches"
for index in 1 2 3 4; do
  if git -C "$SEQ_REPO" show-ref --verify --quiet \
      "refs/heads/hetero/wlb-sequential-$index"; then
    fail "dogfood contained branch $index survives exact disposition"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
done

SEQ_RECEIPT="$TEST_TMP/sequential-lifecycle-receipt.json"
node "$RECEIPT" issue --repo "$SEQ_REPO" --root-run-id "$ROOT_RUN_ID" \
  --worktree-result "$SEQ_WORKTREE_RESULT" \
  --branch-result "$SEQ_BRANCH_RESULT" --out "$SEQ_RECEIPT" >/dev/null
assert_exit_code "$?" "0" "dogfood lifecycle receipt is issued"
node - "$SEQ_RECEIPT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!value.zero_residue || value.owned_worktrees.length !== 0
    || value.branches.length !== 4
    || !value.branches.every((item) => item.disposition === "reaped")) {
  process.exit(1);
}
NODE
assert_exit_code "$?" "0" \
  "dogfood receipt proves zero owned worktrees and four branch dispositions"
node "$RECEIPT" check --repo "$SEQ_REPO" --root-run-id "$ROOT_RUN_ID" \
  --receipt "$SEQ_RECEIPT" >/dev/null
assert_exit_code "$?" "0" \
  "dogfood receipt remains fresh for the exact repository and root run"

# Concurrent polarity: the barrier keeps the first four workers live while all
# eight creators race. A common-dir transaction must yield exactly 4 + 4.
CONCURRENT_REPO="$TEST_TMP/concurrent-repo"
init_repo "$CONCURRENT_REPO"
PIDS=()

for index in 1 2 3 4 5 6 7 8; do
  (
    # The eight creators are siblings committing hetero/wlb-concurrent-* refs in
    # ONE checkout. Since 3f5c8588 (main-checkout boundary) any ref delta other
    # than a leaf's own branch is main_checkout_mutated unless the caller declares
    # the sibling namespace it owns — the documented env default for that.
    export AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX="refs/heads/hetero/"
    # lib.sh pins ONE fleet task for every suite, and the per-ticket admission
    # lock (one implementation per ticket; a held lock is a non-blocking
    # lane_busy, exit 75) would serialize these racers down to a single winner.
    # Give each creator its own ticket so the per-root occupancy budget — the
    # layer under test — is the only arbiter of the race.
    export AUTOPILOT_FLEET_TASK="01ARZ3NDEKTSV4RRFFQ69G5FA${index}"
    dispatch_leaf \
      "$CONCURRENT_REPO" \
      "hetero/wlb-concurrent-$index" \
      "wlb-concurrent-$index" \
      "$STUB_BARRIER" \
      >"$TEST_TMP/concurrent-$index.out" 2>&1
    printf '%s\n' "$?" >"$TEST_TMP/concurrent-$index.rc"
  ) &
  PIDS+=("$!")
done

deadline=$((SECONDS + 20))
pre_release_registered=0
pre_release_budget_rejected=0
while true; do
  pre_release_registered="$(linked_worktree_count "$CONCURRENT_REPO")"
  completed=0
  pre_release_budget_rejected=0
  for index in 1 2 3 4 5 6 7 8; do
    if [ -f "$TEST_TMP/concurrent-$index.rc" ]; then
      completed=$((completed + 1))
      rc="$(cat "$TEST_TMP/concurrent-$index.rc")"
      output="$(cat "$TEST_TMP/concurrent-$index.out")"
      if [ "$rc" = "2" ] \
          && [[ "$output" == *'"status": "precondition_failed"'* ]] \
          && [[ "$output" == *'"resource_budget"'* ]]; then
        pre_release_budget_rejected=$((pre_release_budget_rejected + 1))
      fi
    fi
  done
  if [ $((pre_release_registered + completed)) -ge 8 ]; then
    break
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    fail "concurrent fixture did not account for all eight creators before timeout"
    break
  fi
  sleep 0.05
done
assert_eq "$pre_release_registered" "4" \
  "RED: four concurrent accepted workers remain live before release"
assert_eq "$pre_release_budget_rejected" "4" \
  "RED: four concurrent creators reject before accepted workers exit"
printf '%s\n' "release" > "$RELEASE_FILE"

for child_pid in "${PIDS[@]}"; do
  wait "$child_pid"
done

accepted=0
budget_rejected=0
unexpected=0
for index in 1 2 3 4 5 6 7 8; do
  rc="$(cat "$TEST_TMP/concurrent-$index.rc")"
  output="$(cat "$TEST_TMP/concurrent-$index.out")"
  if [ "$rc" = "0" ] && [[ "$output" == *'"status": "committed"'* ]]; then
    accepted=$((accepted + 1))
  elif [ "$rc" = "2" ] \
      && [[ "$output" == *'"status": "precondition_failed"'* ]] \
      && [[ "$output" == *'"resource_budget"'* ]]; then
    budget_rejected=$((budget_rejected + 1))
  else
    unexpected=$((unexpected + 1))
  fi
done

assert_eq "$accepted" "4" "RED: concurrent budget admits exactly four leaves"
assert_eq "$budget_rejected" "4" \
  "RED: concurrent budget rejects exactly four leaves"
assert_eq "$unexpected" "0" "concurrent fixture has no unrelated failures"
assert_eq "$(linked_worktree_count "$CONCURRENT_REPO")" "4" \
  "RED: concurrent root retains exactly four registered leaves"

# Crash-window polarity: an exact pending record makes an add-before-marker
# worktree attributable. A dead, clean, unmoved artifact is reclaimed before
# the replacement leaf is admitted. An unmarked worktree without a record is
# not ownership evidence and must survive.
RECOVERY_REPO="$TEST_TMP/recovery-repo"
init_repo "$RECOVERY_REPO"
publish_origin "$RECOVERY_REPO"
RECOVERY_BASE="$(git -C "$RECOVERY_REPO" rev-parse HEAD)"
RECOVERY_COMMON="$(git -C "$RECOVERY_REPO" rev-parse --path-format=absolute --git-common-dir)"
RECOVERY_PENDING_DIR="$RECOVERY_COMMON/autopilot-worktree-creation"
mkdir -p "$RECOVERY_PENDING_DIR"

CRASH_WT="$TEST_TMP/recovery-crash-window"
CRASH_BRANCH="wlb/recovery-crash"
git -C "$RECOVERY_REPO" worktree add -q -b "$CRASH_BRANCH" "$CRASH_WT" develop
: > "$CRASH_WT/.autopilot-worktree.lock"
CRASH_RECORD="$RECOVERY_PENDING_DIR/recovery-crash.json"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"%s","loop_id":"%s","branch":"%s","base_sha":"%s","planned_path":"%s"}\n' \
  "$ROOT_RUN_ID" "recovery-crash" "recovery-loop" "$CRASH_BRANCH" \
  "$RECOVERY_BASE" "$CRASH_WT" > "$CRASH_RECORD"

UNOWNED_WT="$TEST_TMP/recovery-unowned"
git -C "$RECOVERY_REPO" worktree add -q -b "wlb/recovery-unowned" "$UNOWNED_WT" develop

CONFLICT_WT="$TEST_TMP/recovery-marker-conflict"
CONFLICT_BRANCH="wlb/recovery-marker-conflict"
git -C "$RECOVERY_REPO" worktree add -q -b "$CONFLICT_BRANCH" "$CONFLICT_WT" develop
printf 'created_at=%s\nbranch=%s\nschema=1\n' \
  "$(date +%s)" "$CONFLICT_BRANCH" > "$CONFLICT_WT/.autopilot-worktree"
: > "$CONFLICT_WT/.autopilot-worktree.lock"
CONFLICT_RECORD="$RECOVERY_PENDING_DIR/recovery-marker-conflict.json"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"%s","loop_id":"%s","branch":"%s","base_sha":"%s","planned_path":"%s"}\n' \
  "$ROOT_RUN_ID" "recovery-conflict" "recovery-loop" "$CONFLICT_BRANCH" \
  "$RECOVERY_BASE" "$CONFLICT_WT" > "$CONFLICT_RECORD"

MISMATCH_WT="$TEST_TMP/recovery-identity-mismatch"
MISMATCH_BRANCH="wlb/recovery-identity-mismatch"
git -C "$RECOVERY_REPO" worktree add -q -b "$MISMATCH_BRANCH" "$MISMATCH_WT" develop
{
  printf 'created_at=%s\n' "$(date +%s)"
  printf 'branch=%s\n' "wlb/not-the-checked-out-branch"
  printf 'base_sha=%s\n' "$RECOVERY_BASE"
  printf 'run_id=%s\n' "recovery-mismatch"
  printf 'root_run_id=%s\n' "$ROOT_RUN_ID"
  printf 'loop_id=%s\n' "recovery-loop"
  printf 'schema=2\n'
} > "$MISMATCH_WT/.autopilot-worktree"
: > "$MISMATCH_WT/.autopilot-worktree.lock"

# Simulate a consuming repository's first-ever dispatch. Production must install
# the common excludes before opening the add-before-marker crash window.
: > "$RECOVERY_COMMON/info/exclude"

RECOVERY_OUT="$TEST_TMP/recovery-dispatch.out"
dispatch_leaf \
  "$RECOVERY_REPO" \
  "hetero/wlb-recovery-replacement" \
  "wlb-recovery-replacement" \
  "$STUB_AGY" >"$RECOVERY_OUT" 2>&1
RECOVERY_RC=$?
assert_exit_code "$RECOVERY_RC" "0" \
  "replacement leaf is admitted after exact crash-window reconciliation"
assert_contains "$(cat "$RECOVERY_OUT")" '"status": "committed"' \
  "replacement leaf commits after reconciliation"
assert_file_exists "$CRASH_RECORD" \
  "reconciled pending record preserves exact branch evidence"
if grep -qxF "worktree $CRASH_WT" < <(git -C "$RECOVERY_REPO" worktree list --porcelain); then
  fail "reconciled crash-window worktree remains registered"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(
  git -C "$RECOVERY_REPO" rev-parse --verify --quiet "refs/heads/$CRASH_BRANCH" 2>/dev/null || true
)" "$RECOVERY_BASE" "crash-window branch is preserved for exact later disposition"
assert_file_exists "$UNOWNED_WT/.git" \
  "unmarked worktree without pending ownership survives reconciliation"
assert_file_exists "$CONFLICT_RECORD" \
  "pending record with a conflicting legacy marker is preserved"
assert_file_exists "$CONFLICT_WT/.git" \
  "legacy marker conflict is never treated as an absent-marker crash window"
assert_file_exists "$MISMATCH_WT/.git" \
  "schema-2 marker with mismatched checked-out branch is preserved"
assert_contains "$(cat "$RECOVERY_COMMON/info/exclude")" ".autopilot-worktree.lock" \
  "first dispatch installs bookkeeping exclusions before recovery"

# Real SIGKILL boundaries: every managed creation checkpoint must leave either
# recoverable pending evidence or a schema-2 marker. A subsequent creator must
# reconcile the dead clean worktree without leaving an invisible registration.
for checkpoint in after-pending after-add after-marker after-verification; do
  CRASH_REPO="$TEST_TMP/crash-$checkpoint-repo"
  init_repo "$CRASH_REPO"
  publish_origin "$CRASH_REPO"
  CRASH_COMMON="$(git -C "$CRASH_REPO" rev-parse --path-format=absolute --git-common-dir)"
  ORIGINAL_ROOT_RUN_ID="$ROOT_RUN_ID"
  ROOT_RUN_ID="wlb-crash-$checkpoint"
  (
    export AUTOPILOT_TEST_WORKTREE_CRASH_AT="$checkpoint"
    export DISPATCH_LEAF_KEEP=0
    dispatch_leaf \
      "$CRASH_REPO" \
      "wlb/crash-$checkpoint" \
      "crash-$checkpoint" \
      "$STUB_AGY"
  ) >"$TEST_TMP/crash-$checkpoint.out" 2>&1
  CRASH_RC=$?
  assert_exit_code "$CRASH_RC" "137" \
    "$checkpoint fixture terminates at the real SIGKILL boundary"
  assert_eq "$(
    git -C "$CRASH_REPO" for-each-ref --format='%(refname)' \
      refs/autopilot/lifecycle-roots/ | wc -l
  )" "1" \
    "$checkpoint occurs only after durable lifecycle-root admission"

  CRASH_RECORDS=("$CRASH_COMMON"/autopilot-worktree-creation/*.json)
  assert_file_exists "${CRASH_RECORDS[0]}" \
    "$checkpoint leaves an atomic pending creation record"
  CRASH_PLANNED_PATH="$(node -e '
const fs = require("fs");
process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).planned_path);
' "${CRASH_RECORDS[0]}")"

  dispatch_leaf \
    "$CRASH_REPO" \
    "wlb/recover-$checkpoint" \
    "recover-$checkpoint" \
    "$STUB_AGY" >"$TEST_TMP/recover-$checkpoint.out" 2>&1
  RECOVER_RC=$?
  assert_exit_code "$RECOVER_RC" "0" \
    "$checkpoint residue permits a reconciled replacement"
  assert_contains "$(cat "$TEST_TMP/recover-$checkpoint.out")" '"status": "committed"' \
    "$checkpoint replacement commits"
  if grep -qxF "worktree $CRASH_PLANNED_PATH" < <(git -C "$CRASH_REPO" worktree list --porcelain); then
    fail "$checkpoint leaves the crashed worktree registered after reconciliation"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  ROOT_RUN_ID="$ORIGINAL_ROOT_RUN_ID"
done

# Retained-state fixture inventory. P0 proves these states can be constructed
# without claiming that the not-yet-implemented lifecycle scanner handles them.
STATE_REPO="$TEST_TMP/state-repo"
init_repo "$STATE_REPO"
publish_origin "$STATE_REPO"
STATE_BASE="$(git -C "$STATE_REPO" rev-parse HEAD)"
STATE_COMMON="$(git -C "$STATE_REPO" rev-parse --path-format=absolute --git-common-dir)"
STATE_ROOT="wlb-state-root-p0"
STATE_INDEX=0

add_state_worktree() {
  local label="$1" branch="$2"
  STATE_INDEX=$((STATE_INDEX + 1))
  STATE_WT="$TEST_TMP/state-$STATE_INDEX-$label"
  git -C "$STATE_REPO" worktree add -q -b "$branch" "$STATE_WT" develop
}

write_schema2_marker() {
  local worktree="$1" branch="$2" run_id="$3" loop_id="$4"
  {
    printf 'created_at=%s\n' "$(date +%s)"
    printf 'branch=%s\n' "$branch"
    printf 'base_sha=%s\n' "$STATE_BASE"
    printf 'run_id=%s\n' "$run_id"
    printf 'root_run_id=%s\n' "$STATE_ROOT"
    printf 'loop_id=%s\n' "$loop_id"
    printf 'schema=2\n'
  } > "$worktree/.autopilot-worktree"
  : > "$worktree/.autopilot-worktree.lock"
}

add_state_worktree "clean" "hetero/custom-p0"
CLEAN_WT="$STATE_WT"
write_schema2_marker "$CLEAN_WT" "hetero/custom-p0" "state-clean" "loop-clean"

add_state_worktree "dirty" "wlb/state-dirty"
DIRTY_WT="$STATE_WT"
write_schema2_marker "$DIRTY_WT" "wlb/state-dirty" "state-dirty" "loop-dirty"
printf '%s\n' "preserve me" > "$DIRTY_WT/dirty.txt"

add_state_worktree "live" "wlb/state-live"
LIVE_WT="$STATE_WT"
write_schema2_marker "$LIVE_WT" "wlb/state-live" "state-live" "loop-live"
exec {state_live_fd}>>"$LIVE_WT/.autopilot-worktree.lock"
flock -x "$state_live_fd"

add_state_worktree "unsupported" "wlb/state-unsupported"
UNSUPPORTED_WT="$STATE_WT"
write_schema2_marker \
  "$UNSUPPORTED_WT" \
  "wlb/state-unsupported" \
  "state-unsupported" \
  "loop-unsupported"
rm -f "$UNSUPPORTED_WT/.autopilot-worktree.lock"
LOCK_TARGET="$TEST_TMP/unsupported-lock-target"
: > "$LOCK_TARGET"
ln -s "$LOCK_TARGET" "$UNSUPPORTED_WT/.autopilot-worktree.lock"

add_state_worktree "malformed" "wlb/state-malformed"
MALFORMED_WT="$STATE_WT"
write_schema2_marker \
  "$MALFORMED_WT" \
  "wlb/state-malformed" \
  "state-malformed" \
  "loop-malformed"
printf '%s\n' 'root_run_id=bad root id' >> "$MALFORMED_WT/.autopilot-worktree"

add_state_worktree "legacy" "wlb/state-legacy"
LEGACY_WT="$STATE_WT"
{
  printf 'created_at=%s\n' "$(date +%s)"
  printf 'branch=%s\n' "wlb/state-legacy"
  printf 'schema=1\n'
} > "$LEGACY_WT/.autopilot-worktree"
: > "$LEGACY_WT/.autopilot-worktree.lock"

add_state_worktree "pending" "wlb/state-pending"
PENDING_WT="$STATE_WT"
: > "$PENDING_WT/.autopilot-worktree.lock"
PENDING_DIR="$STATE_COMMON/autopilot-worktree-creation"
mkdir -p "$PENDING_DIR"
PENDING_RECORD="$PENDING_DIR/state-pending.json"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"%s","loop_id":"%s","branch":"%s","base_sha":"%s","planned_path":"%s"}\n' \
  "$STATE_ROOT" \
  "state-pending" \
  "loop-pending" \
  "wlb/state-pending" \
  "$STATE_BASE" \
  "$PENDING_WT" > "$PENDING_RECORD"

add_state_worktree "pending-moved" "wlb/state-pending-moved"
PENDING_MOVED_WT="$STATE_WT"
: > "$PENDING_MOVED_WT/.autopilot-worktree.lock"
printf '%s\n' "moved tip" > "$PENDING_MOVED_WT/moved.txt"
git -C "$PENDING_MOVED_WT" add moved.txt
git -C "$PENDING_MOVED_WT" -c user.email=wlb@test -c user.name=wlb \
  commit -q -m "test: move pending branch tip"
PENDING_MOVED_TIP="$(git -C "$PENDING_MOVED_WT" rev-parse HEAD)"
PENDING_MOVED_RECORD="$PENDING_DIR/state-pending-moved.json"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"%s","loop_id":"%s","branch":"%s","base_sha":"%s","planned_path":"%s"}\n' \
  "$STATE_ROOT" \
  "state-pending-moved" \
  "loop-pending-moved" \
  "wlb/state-pending-moved" \
  "$STATE_BASE" \
  "$PENDING_MOVED_WT" > "$PENDING_MOVED_RECORD"

assert_eq "$(linked_worktree_count "$STATE_REPO")" "8" \
  "retained-state fixture registers all eight linked worktrees"
assert_eq "$(git -C "$CLEAN_WT" status --porcelain=v1)" "" \
  "clean/dead fixture is clean"
assert_contains "$(git -C "$DIRTY_WT" status --porcelain=v1)" "dirty.txt" \
  "dirty/dead fixture is dirty"
flock -n "$LIVE_WT/.autopilot-worktree.lock" -c true >/dev/null 2>&1
assert_neq "$?" "0" "live fixture lifetime lock is held"
if [ -L "$UNSUPPORTED_WT/.autopilot-worktree.lock" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "lock-unsupported fixture uses a symlink lock"
fi
assert_contains "$(cat "$MALFORMED_WT/.autopilot-worktree")" \
  "root_run_id=bad root id" "malformed marker fixture violates field grammar"
assert_contains "$(cat "$LEGACY_WT/.autopilot-worktree")" "schema=1" \
  "legacy marker fixture remains schema 1"
assert_file_absent "$PENDING_WT/.autopilot-worktree" \
  "pending fixture remains in the add-before-marker window"
assert_file_exists "$PENDING_RECORD" "pending fixture has an exact creation record"
assert_file_exists "$PENDING_MOVED_RECORD" \
  "moved-tip pending fixture has an exact creation record"
CUSTOM_TIP="$(
  git -C "$STATE_REPO" rev-parse --verify --quiet refs/heads/hetero/custom-p0
)"
assert_eq "$CUSTOM_TIP" "$STATE_BASE" \
  "custom hetero branch fixture preserves its exact tip"

STATE_RECONCILE_OUT="$TEST_TMP/state-reconcile.out"
ORIGINAL_ROOT_RUN_ID="$ROOT_RUN_ID"
ROOT_RUN_ID="$STATE_ROOT"
dispatch_leaf \
  "$STATE_REPO" \
  "hetero/wlb-state-replacement" \
  "wlb-state-replacement" \
  "$STUB_AGY" >"$STATE_RECONCILE_OUT" 2>&1
STATE_RECONCILE_RC=$?
ROOT_RUN_ID="$ORIGINAL_ROOT_RUN_ID"
assert_exit_code "$STATE_RECONCILE_RC" "2" \
  "preserved negative states exhaust the four-leaf budget"
assert_contains "$(cat "$STATE_RECONCILE_OUT")" '"resource_budget"' \
  "preserved negative states block replacement with a resource receipt"
assert_file_absent "$CLEAN_WT/.git" \
  "dead clean schema-2 worktree is reclaimed during occupancy reconciliation"
assert_file_absent "$PENDING_WT/.git" \
  "exact dead clean add-before-marker worktree is reclaimed"
assert_file_exists "$PENDING_RECORD" \
  "reconciled add-before-marker record preserves exact branch evidence"
assert_file_exists "$DIRTY_WT/.git" \
  "dirty schema-2 worktree is preserved"
assert_file_exists "$LIVE_WT/.git" \
  "live schema-2 worktree is preserved"
assert_file_exists "$UNSUPPORTED_WT/.git" \
  "lock-unsupported schema-2 worktree is preserved"
assert_file_exists "$MALFORMED_WT/.git" \
  "malformed schema-2 worktree is preserved"
assert_file_exists "$LEGACY_WT/.git" \
  "legacy schema-1 worktree is preserved"
assert_file_exists "$PENDING_MOVED_WT/.git" \
  "pending worktree with a moved branch tip is preserved"
assert_file_exists "$PENDING_MOVED_RECORD" \
  "moved-tip pending record remains available for later disposition"
assert_eq "$(
  git -C "$STATE_REPO" rev-parse --verify --quiet refs/heads/wlb/state-pending-moved 2>/dev/null || true
)" "$PENDING_MOVED_TIP" "pending reconciliation never deletes a moved branch tip"
assert_eq "$(
  git -C "$STATE_REPO" rev-parse --verify --quiet refs/heads/wlb/state-pending 2>/dev/null || true
)" "$STATE_BASE" "unmoved add-before-marker branch is preserved for later disposition"
assert_eq "$(
  git -C "$STATE_REPO" rev-parse --verify --quiet refs/heads/hetero/custom-p0 2>/dev/null || true
)" "$CUSTOM_TIP" "normal schema-2 reclamation preserves the exact branch tip"

# No remote trunk: the same dead clean tree stays. merge_unknown is the rule.
NOORIGIN_REPO="$TEST_TMP/no-origin-repo"
mkdir -p "$NOORIGIN_REPO"
git -C "$NOORIGIN_REPO" init -q -b develop
git -C "$NOORIGIN_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "fixture base"
NOORIGIN_BASE="$(git -C "$NOORIGIN_REPO" rev-parse HEAD)"
NOORIGIN_COMMON="$(git -C "$NOORIGIN_REPO" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$NOORIGIN_COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$NOORIGIN_COMMON/info/exclude"
NOORIGIN_WT="$TEST_TMP/no-origin-clean"
git -C "$NOORIGIN_REPO" worktree add -q -b "wlb/no-origin-clean" "$NOORIGIN_WT" develop
{
  printf 'created_at=%s\n' "$(date +%s)"
  printf 'branch=%s\n' "wlb/no-origin-clean"
  printf 'base_sha=%s\n' "$NOORIGIN_BASE"
  printf 'run_id=%s\n' "no-origin-run"
  printf 'root_run_id=%s\n' "wlb-no-origin-root"
  printf 'loop_id=%s\n' "no-origin-loop"
  printf 'schema=2\n'
} > "$NOORIGIN_WT/.autopilot-worktree"
: > "$NOORIGIN_WT/.autopilot-worktree.lock"
ORIGINAL_ROOT_RUN_ID="$ROOT_RUN_ID"
ROOT_RUN_ID="wlb-no-origin-root"
dispatch_leaf \
  "$NOORIGIN_REPO" \
  "hetero/wlb-no-origin-replacement" \
  "wlb-no-origin-replacement" \
  "$STUB_AGY" >"$TEST_TMP/no-origin-dispatch.out" 2>&1
NOORIGIN_RC=$?
ROOT_RUN_ID="$ORIGINAL_ROOT_RUN_ID"
assert_exit_code "$NOORIGIN_RC" "0" \
  "a repo with no remote still admits a replacement leaf"
assert_file_exists "$NOORIGIN_WT/.git" \
  "dead clean worktree with no remote stays"

if [ ! -x "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" ]; then
  printf '%s\n' \
    "RED_EVIDENCE lifecycle_receipt_surface=missing (owned by WLB P2/P3)"
fi

for level in l5 l6; do
  LEVEL_CONTRACT="$(cat "$REPO_ROOT/skills/$level/SKILL.md")"
  assert_contains "$LEVEL_CONTRACT" "LifecycleResidueReceipt" \
    "RED: $level contract requires the lifecycle residue receipt"
  assert_contains "$LEVEL_CONTRACT" "root_run_id" \
    "RED: $level contract carries stable root resource identity"
  assert_contains "$LEVEL_CONTRACT" "max_leaf_worktrees_per_root" \
    "RED: $level contract exposes bounded leaf occupancy"
  # The finish-authority denial is worded per level: l5's contract card carries
  # it in the terminal-status gate ("... alone is not task completion"), l6's
  # rail text still says "never computes". Pin each level's own current wording.
  case "$level" in
    l5) level_finish_needle="is not task completion" ;;
    l6) level_finish_needle="never computes" ;;
  esac
  assert_contains "$LEVEL_CONTRACT" "$level_finish_needle" \
    "RED: $level lifecycle rail does not claim task finish authority"
done

for contract in \
  "$REPO_ROOT/references/hetero-dispatch.md" \
  "$REPO_ROOT/skills/ceo-agent/references/depth0-control-loop.md"; do
  CONTRACT_TEXT="$(cat "$contract")"
  assert_contains "$CONTRACT_TEXT" \
    '[[ "$campaign_id" =~ ^campaign-v1-[0-9a-f]{64}$ ]]' \
    "lifecycle recipe validates admitted campaign identity before path construction"
  assert_contains "$CONTRACT_TEXT" 'root_run_id="$campaign_id"' \
    "lifecycle recipe binds the resource root from sealed campaign identity"
  assert_contains "$CONTRACT_TEXT" \
    'mktemp -d "$lifecycle_artifact_dir/root-$root_run_id.XXXXXX"' \
    "lifecycle recipe isolates every attempt under a contained unique path"
  assert_contains "$CONTRACT_TEXT" \
    '|| exit $?' \
    "lifecycle recipe fails before stale receipt validation on command errors"
  assert_contains "$CONTRACT_TEXT" "value.zero_residue !== true" \
    "lifecycle recipe separately requires true zero-residue semantics"
done

finalize_test
