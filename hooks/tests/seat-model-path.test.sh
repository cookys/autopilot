#!/usr/bin/env bash
# BL-0291: a model id may contain "/" and "." (opencode-go/x.y). A path built from
# that id must stay inside the seat directory. ".." is traversal and is refused.
. "$(dirname "$0")/lib.sh"

STUB="$REPO_ROOT/hooks/tests/lib/review-candidate-stub-review.sh"
DIFF="$TEST_TMP/seat.diff"
printf 'diff\n' > "$DIFF"
export RC_LOG="$TEST_TMP/models.log"

assert_traversal_stays_inside() {
  local parent="$TEST_TMP/parent" inside="$TEST_TMP/parent/receipts"
  mkdir -p "$inside"
  RC_DIFF_DIR="$inside" RC_PACKET_DIR="" "$STUB" --model '../pwn' --diff-file "$DIFF" >/dev/null
  assert_file_absent "$parent/pwn.diff" "model ../pwn does not write next to the receipt dir"
  local escaped
  escaped=$(find "$TEST_TMP" -name 'pwn.diff' ! -path "$inside/*" | wc -l | tr -d ' ')
  assert_eq "$escaped" "0" "model ../pwn does not write a pwn.diff outside the receipt dir"
}

assert_provider_model_stays_inside() {
  local inside="$TEST_TMP/ok"
  mkdir -p "$inside"
  RC_DIFF_DIR="$inside" RC_PACKET_DIR="" "$STUB" --model 'opencode-go/x.y' --diff-file "$DIFF" >/dev/null
  local n
  n=$(find "$inside" -name 'x.y.diff' | wc -l | tr -d ' ')
  assert_eq "$n" "1" "model opencode-go/x.y still records a receipt under the receipt dir"
  local outside
  outside=$(find "$TEST_TMP" -name 'x.y.diff' ! -path "$inside/*" | wc -l | tr -d ' ')
  assert_eq "$outside" "0" "model opencode-go/x.y does not write outside the receipt dir"
}

assert_traversal_stays_inside
assert_provider_model_stays_inside
finalize_test
