# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
enable_legacy_scorecard_test_projection

echo "--- Setting up contract dispatch test environment ---"

STUB="$TEST_TMP/codex"
MINI_REPO="$TEST_TMP/consuming-repo"
ENGINE_SCORES_DIR="$TEST_TMP/engine-scores"
ENGINE_CAPS_DIR="$TEST_TMP/engine-caps"
SESSION_MODE_DIR="$TEST_TMP/session-mode"
RUN_MARKER_PATH="$TEST_TMP/run-marker"
PREFLIGHT_SENTINEL_PATH="$TEST_TMP/preflight-sentinel"

mkdir -p "$MINI_REPO" "$ENGINE_SCORES_DIR" "$ENGINE_CAPS_DIR" "$SESSION_MODE_DIR"

# Paths are baked into the stub: 2ae7b161ff starts every worker under env -i +
# WORKER_ENV_ALLOWLIST_*, so PREFLIGHT_SENTINEL never reaches the child. And because the
# worker sandbox is read-only outside its own worktree, the stub cannot leave the run
# marker in TEST_TMP: it writes run-marker.txt at the worktree root and commits it, and
# the test reads the marker back from the branch tip with git show.
cat > "$STUB" <<EOF_STUB
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
echo done > done.txt
if [ -e "$PREFLIGHT_SENTINEL_PATH" ]; then
  echo PREFLIGHT_RAN > run-marker.txt
else
  echo "RAN_MARKER" > run-marker.txt
fi
git add done.txt run-marker.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub work"
if [ -e "$PREFLIGHT_SENTINEL_PATH" ]; then
  exit 73
fi
exit 0
EOF_STUB
chmod +x "$STUB"

git -C "$MINI_REPO" init -b main -q
git -C "$MINI_REPO" config user.email "t@t"
git -C "$MINI_REPO" config user.name "t"

mkdir -p "$MINI_REPO/docs/plans"
mkdir -p "$MINI_REPO/.claude"

printf 'Prereq content\n' > "$MINI_REPO/preq.txt"
git -C "$MINI_REPO" add -A
git -C "$MINI_REPO" commit -q -m "A"
DEP_SHA=$(git -C "$MINI_REPO" rev-parse HEAD)

printf '## Unit spec\n' > "$MINI_REPO/docs/plans/spec.md"
printf 'Stable body\n' >> "$MINI_REPO/docs/plans/spec.md"
printf '# Review Loop Config\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_engine: gpt-5.3-codex-spark\n- implementer_runner: codex\n- override: reviewer | until 2099-01-01 | test fixture seat\n- reviewer_engine: claude-opus\n- reviewer_runner: claude-native\n- implementer_effort: high\n- reviewer_effort: low\n' > "$MINI_REPO/.claude/review-loop-config.md"
printf 'Secret\n' > "$MINI_REPO/secret.txt"
git -C "$MINI_REPO" add -A
git -C "$MINI_REPO" commit -q -m "B"
BASE_SHA=$(git -C "$MINI_REPO" rev-parse HEAD)

VALID_CONTRACT="$TEST_TMP/contract.json"
INVALID_CONTRACT="$TEST_TMP/bad-contract.json"

cat > "$VALID_CONTRACT" <<EOF_CONTRACT
{
  "schema": 1,
  "unit_id": "c2-fixture-unit",
  "role": "implementer",
  "goal": "fixture",
  "spec": {"path": "docs/plans/spec.md", "section": "Unit spec"},
  "base_sha": "$BASE_SHA",
  "depends_on": ["$DEP_SHA"],
  "scope": {"allow_paths": ["done.txt", "run-marker.txt"], "deny_paths": ["secret/**"], "max_files": 2, "max_diff_lines": 50},
  "go": {"required_paths": ["docs/plans/spec.md"], "required_engine_role": "implementer", "required_red_command": ["bash", "-n", "docs/plans/spec.md"]},
  "no_go": {"on_missing_spec": "stop", "on_dirty_base": "stop", "on_unknown_engine": "stop", "on_quota_unavailable": "stop", "on_scope_violation": "stop", "on_budget_exceeded": "stop", "on_clarification_needed": "stop", "forbidden_actions": ["push", "merge", "network", "dependency-change"]},
  "output": {"kind": "commit", "paths": ["done.txt", "run-marker.txt"]},
  "acceptance": [{"argv": ["true"], "exit": 0}],
  "budget": {"wall_seconds": 120, "max_attempts": 1, "max_context_files": 4}
}
EOF_CONTRACT

cat > "$INVALID_CONTRACT" <<EOF_BAD_CONTRACT
{
  "schema": 1,
  "role": "implementer",
  "goal": "fixture",
  "spec": {"path": "docs/plans/spec.md", "section": "Unit spec"},
  "base_sha": "$BASE_SHA",
  "depends_on": ["$DEP_SHA"],
  "scope": {"allow_paths": ["done.txt", "run-marker.txt"], "deny_paths": ["secret/**"], "max_files": 2, "max_diff_lines": 50},
  "go": {"required_paths": ["docs/plans/spec.md"], "required_engine_role": "implementer"},
  "no_go": {"on_missing_spec": "stop", "on_dirty_base": "stop", "on_unknown_engine": "stop", "on_quota_unavailable": "stop", "on_scope_violation": "stop", "on_budget_exceeded": "stop", "on_clarification_needed": "stop", "forbidden_actions": ["push", "merge", "network", "dependency-change"]},
  "output": {"kind": "commit", "paths": ["done.txt", "run-marker.txt"]},
  "acceptance": [{"argv": ["true"], "exit": 0}],
  "budget": {"wall_seconds": 120, "max_attempts": 1, "max_context_files": 4}
}
EOF_BAD_CONTRACT

ENGINE_ROW='{"engine":"gpt-5.3-codex-spark","runner":"codex","family":"openai","role":"implementer","model_version":"v1","version_source":"manual","corpus_version":"c@1","harness_version":"h@1","runner_version":"rv1","prompt_config_hash":"sha256:x","date":"2026-06-30","quality":{"corpus_pass":"10/10","false_pass_critical":0,"specificity":"3/3"},"capability_score":0.9,"cost":{"source":"manual","usd_per_mtok_input":0,"usd_per_mtok_output":0,"sample_tokens":0},"latency":{"sample_wall_time_s":0},"status":"qualified","qualified_at":"2026-06-30"}'
RUNTIME_UTC=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# Exact resolver tuple: implementer_effort defaults to high; endpoint "" → null/@none.
ENGINE_EVENT="{\"schema_version\":1,\"observed_at\":\"$RUNTIME_UTC\",\"runner\":\"codex\",\"model\":\"gpt-5.3-codex-spark\",\"role\":\"implementer\",\"effort\":\"high\",\"endpoint\":null,\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"reset_at\":null,\"evidence\":\"test\"}}}"

printf '%s\n' "$ENGINE_ROW" > "$TEST_TMP/engine-row.json"
printf '%s\n' "$ENGINE_EVENT" > "$TEST_TMP/engine-event.json"
if ! ENGINE_SCORECARD_DIR="$ENGINE_SCORES_DIR" node "$REPO_ROOT/scripts/engine-scorecard.js" record --file "$TEST_TMP/engine-row.json" > /dev/null; then
    fail "Infrastructure error: scorecard seeding failed"
fi
if ! ENGINE_CAPABILITY_DIR="$ENGINE_CAPS_DIR" node "$REPO_ROOT/scripts/engine-capability-state.js" record --file "$TEST_TMP/engine-event.json" > /dev/null; then
    fail "Infrastructure error: capability seeding failed"
fi

json_get() {
    local json="$1"
    local key="$2"
    echo "$json" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);console.log(o['$key']===undefined?'':o['$key'])}catch(e){console.log('')}})"
}

CHECKER_OUT=$(ENGINE_SCORECARD_DIR="$ENGINE_SCORES_DIR" ENGINE_CAPABILITY_DIR="$ENGINE_CAPS_DIR" node "$REPO_ROOT/scripts/dispatch-contract.js" check --contract "$VALID_CONTRACT" --repo "$MINI_REPO" --json 2>&1)
CHECKER_JSON=$(echo "$CHECKER_OUT" | grep '^{' | tail -n 1)
GATE_VERDICT=$(json_get "$CHECKER_JSON" "verdict")
if [ "$GATE_VERDICT" != "GO" ]; then
    fail "Infrastructure error: valid contract did not produce exact GO from checker. Out: $CHECKER_OUT"
fi

EXPECTED_CONTRACT_SHA=$(json_get "$CHECKER_JSON" "contract_sha256")
EXPECTED_SPEC_SHA=$(json_get "$CHECKER_JSON" "spec_sha256")

run_dispatch() {
    local branch_name="$1"
    shift
    rm -f "$RUN_MARKER_PATH"
    printf 'Do the needful.\n' > "$TEST_TMP/prompt-$branch_name.txt"
    (
        cd "$MINI_REPO" || exit 9
        ENGINE_SCORECARD_DIR="$ENGINE_SCORES_DIR" ENGINE_CAPABILITY_DIR="$ENGINE_CAPS_DIR" \
        AUTOPILOT_DISPATCH_MANIFEST=0 DISPATCH_QUIET=1 \
        AUTOPILOT_SESSION_MODE_DIR="$SESSION_MODE_DIR" \
        RUN_MARKER_PATH="$RUN_MARKER_PATH" \
        TMPDIR="$CASE_TMP" \
        "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
            --branch "$branch_name" \
            --prompt-file "$TEST_TMP/prompt-$branch_name.txt" \
            --runner codex --pin-reason "test fixture" \
            --model gpt-5.3-codex-spark --pin-reason "test fixture" \
            --codex-bin "$STUB" \
            "$@" 2>&1
    )
}

get_last_json() {
    echo "$1" | grep '^{' | tail -n 1
}

# The registry, not a directory listing: the rail places worktrees under the consuming repo's
# .claude/worktrees/ (or the temp dir on fallback), so a find in one directory can miss them.
assert_no_hetero_worktrees() {
    local count
    count=$(git -C "$MINI_REPO" worktree list --porcelain 2>/dev/null | grep -c '^worktree .*/hetero-' || true)
    assert_eq "0" "$count"
}

# A pass case legitimately leaves its hetero worker worktree registered in $MINI_REPO; the
# next case's assert_no_hetero_worktrees expects 0, so every pass case removes the worktrees
# its own dispatch created after its assertions are done. Only paths containing /hetero- are
# candidates — the main checkout and any non-hetero worktree are never touched.
cleanup_case_worktrees() {
    local wt
    while IFS= read -r wt; do
        git -C "$MINI_REPO" worktree remove --force "$wt" >/dev/null 2>&1 || true
    done < <(git -C "$MINI_REPO" worktree list --porcelain 2>/dev/null | sed -n 's|^worktree \(.*\/hetero-.*\)$|\1|p')
    git -C "$MINI_REPO" worktree prune
}

# The stub commits its run marker as run-marker.txt at the worker worktree root (the worker
# sandbox is read-only outside the worktree), so markers are read from the branch tip.
read_marker() {
    local branch="$1"
    git -C "$MINI_REPO" show "$branch:run-marker.txt" 2>/dev/null || true
}

assert_marker_present() {
    # assert_marker_present <branch> <expected content>
    assert_eq "$(read_marker "$1")" "$2" "assert_marker_present [$1]"
}

assert_marker_absent() {
    # assert_marker_absent <branch>: passes when the branch does not exist or its tip
    # has no run-marker.txt; fails when the branch tip carries one.
    if git -C "$MINI_REPO" show-ref --verify --quiet "refs/heads/$1" \
        && git -C "$MINI_REPO" cat-file -e "refs/heads/$1:run-marker.txt" 2>/dev/null; then
        fail "assert_marker_absent [$1]: branch tip has run-marker.txt: $(git -C "$MINI_REPO" show "$1:run-marker.txt" 2>/dev/null)"
    fi
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
}


echo "--- R0: positive control — a plain dispatch proves the marker mechanism itself works ---"
CASE_TMP="$TEST_TMP/case-r0"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t0" --base main)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_marker_present "t0" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R1: Strict contract flags alone fail (precondition) ---"
CASE_TMP="$TEST_TMP/case-r1a"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t1a" --strict-contract)
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "--strict-contract requires --contract-file"
assert_marker_absent "t1a"
assert_no_hetero_worktrees

echo "--- R1: Contract file alone fails (precondition) ---"
CASE_TMP="$TEST_TMP/case-r1b"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t1b" --contract-file "$VALID_CONTRACT" --base main)
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "--contract-file requires --strict-contract"
assert_marker_absent "t1b"
assert_no_hetero_worktrees


echo "--- R5: Active session marker blocks ---"
PAST_TS=$(date -u -d "-1 hour" +%Y-%m-%dT%H:%M:%SZ)
FUTURE_TS=$(date -u -d "+1 hour" +%Y-%m-%dT%H:%M:%SZ)
cat > "$SESSION_MODE_DIR/s1.json" <<EOF_MARKER
{"level":"l6","repo_root":"$MINI_REPO","started_at":"$PAST_TS","expires_at":"$FUTURE_TS"}
EOF_MARKER

CASE_TMP="$TEST_TMP/case-r5a"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t2a" --base main)
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "l6"
assert_marker_absent "t2a"
assert_no_hetero_worktrees

echo "--- R5: Active l5 marker blocks non-strict ---"
cat > "$SESSION_MODE_DIR/s1.json" <<EOF_MARKER
{"level":"l5","repo_root":"$MINI_REPO","started_at":"$PAST_TS","expires_at":"$FUTURE_TS"}
EOF_MARKER

CASE_TMP="$TEST_TMP/case-r5b"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t2b" --base main)
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "l5"
assert_marker_absent "t2b"
assert_no_hetero_worktrees

echo "--- R5: Expired session marker does not block ---"
PAST_TS_EXPIRED=$(date -u -d "-2 hours" +%Y-%m-%dT%H:%M:%SZ)
cat > "$SESSION_MODE_DIR/s1.json" <<EOF_MARKER
{"level":"l6","repo_root":"$MINI_REPO","started_at":"$PAST_TS","expires_at":"$PAST_TS_EXPIRED"}
EOF_MARKER

CASE_TMP="$TEST_TMP/case-r5c"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t2c" --base main)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_marker_present "t2c" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R5: Foreign repo marker does not block ---"
cat > "$SESSION_MODE_DIR/s1.json" <<EOF_MARKER
{"level":"l6","repo_root":"/some/other/path","started_at":"$PAST_TS","expires_at":"$FUTURE_TS"}
EOF_MARKER

CASE_TMP="$TEST_TMP/case-r5d"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t2d" --base main)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_marker_present "t2d" "RAN_MARKER"
cleanup_case_worktrees
rm -f "$SESSION_MODE_DIR/s1.json"


echo "--- R2: Strict NO-GO (invalid contract) ---"
CASE_TMP="$TEST_TMP/case-r2"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t3" --strict-contract --contract-file "$INVALID_CONTRACT")
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "unit_id"
assert_marker_absent "t3"
assert_no_hetero_worktrees


echo "--- R3: Strict GO (valid contract, omitted details) ---"
CASE_TMP="$TEST_TMP/case-r3"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t4" --strict-contract --contract-file "$VALID_CONTRACT")
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_contains "$json" '"unit_id": "c2-fixture-unit"'
assert_contains "$json" '"go": "GO"'
# RED at 8dc1814e1aec46e0f125bba1101f15edff004f95: omitted --timeout already dispatched,
# but result JSON had no timeout_seconds / timeout_source (defaults to contract wall 120).
assert_eq "$(json_get "$json" "timeout_seconds")" "120"
assert_eq "$(json_get "$json" "timeout_source")" "contract_wall"

CONTRACT_SHA=$(json_get "$json" "contract_sha256")
assert_eq "$CONTRACT_SHA" "$EXPECTED_CONTRACT_SHA"

SPEC_SHA=$(json_get "$json" "spec_sha256")
assert_eq "$SPEC_SHA" "$EXPECTED_SPEC_SHA"

assert_marker_present "t4" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R3b: Strict GO forwards an explicit qualification override ---"
EMPTY_ENGINE_SCORES_DIR="$TEST_TMP/empty-engine-scores"
QUALIFICATION_OVERRIDE="$TEST_TMP/qualification-override.json"
mkdir -p "$EMPTY_ENGINE_SCORES_DIR"
cat > "$QUALIFICATION_OVERRIDE" <<'EOF_OVERRIDE'
{
  "schema": 1,
  "overrides": [
    {
      "engine": "gpt-5.3-codex-spark",
      "runner": "codex",
      "role": "implementer",
      "reason": "bounded operator-authorized first use",
      "operator": "dispatch-hetero-contract-test",
      "expires": "2099-01-01"
    }
  ]
}
EOF_OVERRIDE
CASE_TMP="$TEST_TMP/case-r3b"
mkdir -p "$CASE_TMP"
rm -f "$RUN_MARKER_PATH"
out=$(ENGINE_SCORES_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_SCORECARD_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  AUTOPILOT_QUALIFICATION_OVERRIDE="$QUALIFICATION_OVERRIDE" \
  run_dispatch "t4b" --strict-contract --contract-file "$VALID_CONTRACT")
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_contains "$json" '"engine_assurance": "operator-override"'
assert_marker_present "t4b" "RAN_MARKER"
cleanup_case_worktrees


echo "--- R3c: standing operator pin, empty scorecard, NO override → admitted via --resolved-live (the managed path now produces it) ---"
PIN_CAPS_DIR="$TEST_TMP/pin-caps"
mkdir -p "$PIN_CAPS_DIR"
cp -r "$ENGINE_CAPS_DIR"/. "$PIN_CAPS_DIR"/   # same quota evidence as the other cases; only the pin is new
ENGINE_CAPABILITY_DIR="$PIN_CAPS_DIR" node "$REPO_ROOT/scripts/engine-capability-state.js" pin-seat \
  --engine gpt-5.3-codex-spark --runner codex --role implementer --effort high --endpoint @none \
  --reason 'R3c standing pin' --operator cookys --store "$PIN_CAPS_DIR" >/dev/null 2>&1 \
  || fail "R3c: pin-seat failed"
CASE_TMP="$TEST_TMP/case-r3c"
mkdir -p "$CASE_TMP"
rm -f "$RUN_MARKER_PATH"
out=$(ENGINE_SCORES_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_SCORECARD_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_CAPS_DIR="$PIN_CAPS_DIR" \
  AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/topology-r3c.json" \
  run_dispatch "t4c" --strict-contract --contract-file "$VALID_CONTRACT")
rc=$?
assert_eq "$rc" 0 "R3c: pinned seat admitted without an override file (out tail: $(printf '%s' "$out" | tail -c 400))"
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"' "R3c: committed"
assert_contains "$json" '"engine_assurance": "operator-pin"' "R3c: assurance is the pin, not an override"
assert_contains "$out" 'resolved-live: implementer via resolve-dispatch-topology.js (standing pin present)' "R3c: the rail says it produced the document"
assert_marker_present "t4c" "RAN_MARKER"
cleanup_case_worktrees
# and removing the pin refuses again — the admission is the pin's, not the wiring's
rm -f "$PIN_CAPS_DIR/pins.jsonl"
CASE_TMP="$TEST_TMP/case-r3d"
mkdir -p "$CASE_TMP"
rm -f "$RUN_MARKER_PATH"
out=$(ENGINE_SCORES_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_SCORECARD_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_CAPS_DIR="$PIN_CAPS_DIR" \
  AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/topology-r3d.json" \
  run_dispatch "t4d" --strict-contract --contract-file "$VALID_CONTRACT")
rc=$?
assert_eq "$rc" 2 "R3d: pin removed → precondition_failed"
assert_contains "$out" 'resolved-live: no standing pin for implementer' "R3d: without a pin the document is not handed over"
assert_contains "$out" 'no qualified scorecard row' "R3d: refusal names the missing evidence (tail: $(printf '%s' "$out" | grep -o '"error": .*' | cut -c1-300 | head -1))"
assert_marker_absent "t4d"
# BL-0249: the refusal names the actual seat and host and the next step.
# RED at 021c9bba6: R3d-seat/R3d-host/R3d-next FAIL -- message was the generic
# "for configured role/engine/runner (...)" with no role=/engine=/runner=/host.
assert_contains "$out" 'no qualified scorecard row for role=implementer engine=gpt-5.3-codex-spark runner=codex' "R3d-seat: refusal names the actual role/engine/runner"
assert_contains "$out" "on host $(hostname)" "R3d-host: refusal names this host"
assert_contains "$out" 'run engine-qualify for this seat on this host' "R3d-next: refusal says what to do next"
# AUTOPILOT_RESOLVED_LIVE=off restores the pre-wiring bytes: the pin exists but is not consulted
ENGINE_CAPABILITY_DIR="$PIN_CAPS_DIR" node "$REPO_ROOT/scripts/engine-capability-state.js" pin-seat \
  --engine gpt-5.3-codex-spark --runner codex --role implementer --effort high --endpoint @none \
  --reason 'R3e standing pin' --operator cookys --store "$PIN_CAPS_DIR" >/dev/null 2>&1
CASE_TMP="$TEST_TMP/case-r3e"
mkdir -p "$CASE_TMP"
rm -f "$RUN_MARKER_PATH"
out=$(ENGINE_SCORES_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_SCORECARD_DIR="$EMPTY_ENGINE_SCORES_DIR" \
  ENGINE_CAPS_DIR="$PIN_CAPS_DIR" \
  AUTOPILOT_RESOLVED_LIVE=off \
  run_dispatch "t4e" --strict-contract --contract-file "$VALID_CONTRACT")
rc=$?
assert_eq "$rc" 2 "R3e: resolved-live off → the pin is unreachable again (documented knob)"
assert_contains "$out" "no qualified scorecard row" "R3e: the refusal is the missing qualification evidence"

echo "--- R4: Disagreement on --base ---"
CASE_TMP="$TEST_TMP/case-r4a"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t5a" --strict-contract --contract-file "$VALID_CONTRACT" --base "$DEP_SHA")
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "disagrees with contract base_sha"
assert_marker_absent "t5a"

echo "--- R4: Disagreement on --model ---"
CASE_TMP="$TEST_TMP/case-r4b"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t5b" --strict-contract --contract-file "$VALID_CONTRACT" --model gpt-5.5 --pin-reason "test fixture")
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
assert_contains "$out" "disagrees with checker resolved_engine.model"
assert_marker_absent "t5b"

echo "--- R4: Caller --timeout shorter than contract wall is accepted ---"
CASE_TMP="$TEST_TMP/case-r4c-short"
mkdir -p "$CASE_TMP"
# RED at 8dc1814e1aec46e0f125bba1101f15edff004f95: wall 120 + --timeout 60s → rc 2
# precondition_failed error:
# caller --timeout (60s) disagrees with contract budget.wall_seconds (120s)
out=$(run_dispatch "t5c-short" --strict-contract --contract-file "$VALID_CONTRACT" --timeout 60s)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_eq "$(json_get "$json" "timeout_seconds")" "60"
assert_eq "$(json_get "$json" "timeout_source")" "caller_within_wall"
assert_marker_present "t5c-short" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R4: Caller --timeout equal to contract wall is accepted ---"
CASE_TMP="$TEST_TMP/case-r4c-eq"
mkdir -p "$CASE_TMP"
# RED at 8dc1814e1aec46e0f125bba1101f15edff004f95: equal --timeout 120s already GO,
# but result JSON omitted timeout_source (now caller_within_wall).
out=$(run_dispatch "t5c-eq" --strict-contract --contract-file "$VALID_CONTRACT" --timeout 120s)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_eq "$(json_get "$json" "timeout_seconds")" "120"
assert_eq "$(json_get "$json" "timeout_source")" "caller_within_wall"
assert_marker_present "t5c-eq" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R4: Disagreement on --timeout ---"
CASE_TMP="$TEST_TMP/case-r4c"
mkdir -p "$CASE_TMP"
out=$(run_dispatch "t5c" --strict-contract --contract-file "$VALID_CONTRACT" --timeout 9m)
rc=$?
assert_eq "$rc" 2
assert_contains "$out" "precondition_failed"
# RED at 8dc1814e1aec46e0f125bba1101f15edff004f95: same 9m>120 refusal, message was
# "disagrees with" rather than "exceeds".
assert_contains "$out" "exceeds contract budget.wall_seconds"
assert_marker_absent "t5c"


echo "--- R6: Legacy dispatch byte-compat ---"
CASE_TMP="$TEST_TMP/case-r6"
mkdir -p "$CASE_TMP"
rm -f "$SESSION_MODE_DIR/s1.json"
out=$(run_dispatch "t6" --base main)
rc=$?
assert_eq "$rc" 0
json=$(get_last_json "$out")
assert_contains "$json" '"status": "committed"'
assert_not_contains "$json" "unit_id"
assert_not_contains "$json" '"go"'
assert_not_contains "$json" "contract_sha256"
assert_not_contains "$json" "spec_sha256"
assert_marker_present "t6" "RAN_MARKER"
cleanup_case_worktrees

echo "--- R9: acceptance argv that cannot execute fails BEFORE the runner ---"
# spawnSync does not throw on ENOENT — it returns status=null with .error set — so the
# post-run acceptance check reports a generic "exit-code mismatch" only AFTER the engine
# has been paid for. Executability is provable at base, for free.
sed 's|"acceptance": \[{"argv": \["true"\], "exit": 0}\]|"acceptance": [{"argv": ["definitely-not-a-real-command-xyz"], "exit": 0}]|' \
  "$VALID_CONTRACT" > "$TEST_TMP/unrunnable-acceptance.json"
rm -f "$RUN_MARKER_PATH"
out=$(run_dispatch "r9" --strict-contract --contract-file "$TEST_TMP/unrunnable-acceptance.json")
json=$(get_last_json "$out")
assert_contains "$json" "precondition_failed"
assert_contains "$json" "acceptance"
assert_contains "$json" "is not executable (ENOENT)"
# The decisive property: the engine must NEVER have been started.
assert_marker_absent "r9"

echo "--- R9b: negative control — a runnable acceptance still dispatches ---"
rm -f "$RUN_MARKER_PATH"
out=$(run_dispatch "r9b" --strict-contract --contract-file "$VALID_CONTRACT")
json=$(get_last_json "$out")
assert_not_contains "$json" "precondition_failed"
cleanup_case_worktrees

echo "--- R9c: strict pre-flight checks executability without running acceptance ---"
SIDE_EFFECT_ACCEPTANCE="$TEST_TMP/acceptance-side-effect"
SIDE_EFFECT_CONTRACT="$TEST_TMP/side-effect-acceptance.json"
cat > "$SIDE_EFFECT_ACCEPTANCE" <<'EOF_SIDE_EFFECT'
#!/usr/bin/env bash
touch "$PREFLIGHT_SENTINEL"
exit 0
EOF_SIDE_EFFECT
chmod +x "$SIDE_EFFECT_ACCEPTANCE"
SIDE_EFFECT_ACCEPTANCE="$SIDE_EFFECT_ACCEPTANCE" \
node - "$VALID_CONTRACT" "$SIDE_EFFECT_CONTRACT" <<'NODE_SIDE_EFFECT'
const fs = require('fs');
const source = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
source.acceptance = [{ argv: [process.env.SIDE_EFFECT_ACCEPTANCE], exit: 0 }];
fs.writeFileSync(process.argv[3], JSON.stringify(source, null, 2));
NODE_SIDE_EFFECT
rm -f "$RUN_MARKER_PATH" "$TEST_TMP/preflight-sentinel"
out=$(PREFLIGHT_SENTINEL="$TEST_TMP/preflight-sentinel" run_dispatch "r9c" --strict-contract --contract-file "$SIDE_EFFECT_CONTRACT")
json=$(get_last_json "$out")
assert_not_contains "$json" "precondition_failed"
assert_contains "$json" '"status": "committed"'
assert_file_exists "$TEST_TMP/preflight-sentinel"
assert_not_contains "$(read_marker "r9c")" "PREFLIGHT_RAN"
cleanup_case_worktrees

finalize_test
