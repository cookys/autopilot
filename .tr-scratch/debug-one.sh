#!/usr/bin/env bash
# Debug: run ONLY one timeout case manually, mirroring the suite setup.
# Usage: debug-one.sh [hetero-mode]
set -uo pipefail
REPO_ROOT="$(pwd)"
unset GIT_ALLOW_PROTOCOL
for _i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do unset "GIT_CONFIG_KEY_${_i}" "GIT_CONFIG_VALUE_${_i}"; done
unset _i
unset GIT_CONFIG_COUNT
TEST_TMP="$(mktemp -d -t dbg-XXXXXX)"
HOOK_HOME="$TEST_TMP/home"; mkdir -p "$HOOK_HOME"
export HOME="$HOOK_HOME"
SCRIPT="$REPO_ROOT/scripts/ticket-run.sh"
FLEET_ID="01M9GB2AN9A20M8P01Z64NRXK9"
BRIEF="$TEST_TMP/brief.txt"; printf "%s\n" "do the thing" > "$BRIEF"
MODE_DIR="$TEST_TMP/modes"; mkdir -p "$MODE_DIR"
printf "%s\n" "${1:-timeout_retry}" > "$MODE_DIR/hetero"
printf "ship\n" > "$MODE_DIR/review"
printf "pass\n" > "$MODE_DIR/suites"
BARE="$TEST_TMP/r.git"; WORK="$TEST_TMP/r"
git init -q --bare "$BARE"
git clone -q "$BARE" "$WORK" 2>/dev/null
git -C "$WORK" checkout -q -b develop
printf "base\n" > "$WORK/a.txt"; git -C "$WORK" add a.txt; git -C "$WORK" commit -qm base
git -C "$WORK" push -q -u origin develop
git -C "$WORK" checkout -q -b feat/ticket
printf "feature\n" > "$WORK/b.txt"; git -C "$WORK" add b.txt; git -C "$WORK" commit -qm feature
git -C "$WORK" checkout -q develop
FAKE_HETERO="$TEST_TMP/fake-hetero.sh"
FAKE_REVIEW="$TEST_TMP/fake-review.sh"
FAKE_SUITES="$TEST_TMP/fake-suites.js"
FAKE_PINS_JSON="$TEST_TMP/fake-pins-json.sh"
FAKE_FLEET="$TEST_TMP/fake-fleet.sh"
FAKE_RESOLVE="$TEST_TMP/fake-resolve.sh"
sed -n "36,237p" hooks/tests/ticket-run.test.sh > "$FAKE_HETERO"
sed -n "241,346p" hooks/tests/ticket-run.test.sh > "$FAKE_REVIEW"
sed -n "350,358p" hooks/tests/ticket-run.test.sh > "$FAKE_SUITES"
sed -n "365,373p" hooks/tests/ticket-run.test.sh > "$FAKE_PINS_JSON"
sed -n "406,409p" hooks/tests/ticket-run.test.sh > "$FAKE_FLEET"
sed -n "417,420p" hooks/tests/ticket-run.test.sh > "$FAKE_RESOLVE"
export FAKE_FLEET_LOG="$TEST_TMP/fleet.log"
: > "$FAKE_FLEET_LOG"
chmod +x "$FAKE_HETERO" "$FAKE_REVIEW" "$FAKE_SUITES" "$FAKE_FLEET" "$FAKE_RESOLVE" "$FAKE_PINS_JSON"
(
  cd "$WORK" || exit 99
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
  TICKET_RUN_OUT="$TEST_TMP/state.json" \
  bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
    --repo-root "$WORK" --out "$TEST_TMP/state.json" --no-push --impl-runner cc-shim --impl-model qwen4-a3b
) > "$TEST_TMP/run.out" 2> "$TEST_TMP/run.err"
echo "RC=$?"
echo "--- stdout tail ---"; tail -3 "$TEST_TMP/run.out"
echo "--- stderr (last 10) ---"; tail -10 "$TEST_TMP/run.err"
echo "--- fake args ---"; cat "$TEST_TMP/fake-args.txt" 2>/dev/null
echo "--- reuse ---"; cat "$TEST_TMP/fake-args.txt.reuse" 2>/dev/null
echo "--- fleet log ---"; cat "$FAKE_FLEET_LOG"
echo "TEST_TMP=$TEST_TMP"
