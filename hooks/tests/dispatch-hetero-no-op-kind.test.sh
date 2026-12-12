#!/usr/bin/env bash
# no_op_kind classification (01M9K9EM79K96S5PTNVZQ6WQER): the result JSON's no_op field
# splits the old overloaded no_op into already_equivalent | refused | unclassified.
# _no_op_kind is extracted verbatim from scripts/dispatch-hetero.sh with awk and eval'd —
# no real dispatch runs here (too slow; the wiring is covered by the sibling suites).
# Negative control: a mid-line "maybe NO_OP: refused" must NOT classify — markers count
# only at line start.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
[ -r "$SCRIPT" ] || { echo "FAIL [$TEST_NAME] script not readable: $SCRIPT" >&2; exit 1; }

# Extract the _no_op_kind function definition (comment block above it included) and eval it,
# so the test runs the SHIPPED code, never a copy.
_no_op_kind_def="$(awk '/^# no_op_kind <notes_file>/ {inblock=1} inblock {print} /^_no_op_kind\(\) \{$/ {if (inblock) grab=1} grab && /^}$/ {exit}' "$SCRIPT")"
if [ -z "$_no_op_kind_def" ]; then
  fail "could not extract the _no_op_kind function from $SCRIPT"
  finalize_test
fi
# shellcheck disable=SC1090
eval "$_no_op_kind_def"
if ! declare -F _no_op_kind >/dev/null 2>&1; then
  fail "_no_op_kind did not load from the script"
  finalize_test
fi

NOTES="$TEST_TMP/notes.md"
classify() { _no_op_kind "${1:-}" "${2:-}"; }

# 1. notes carry already_equivalent
printf '## Tests\n0 bash x\n## Risk\nlow\nok\nNO_OP: already_equivalent\n' > "$NOTES"
assert_eq "$(classify "$NOTES" "")" "already_equivalent" "notes already_equivalent marker classifies"

# 2. notes carry refused
printf '## Tests\n0 bash x\n## Risk\nlow\nok\nNO_OP: refused base branch not merged yet\n' > "$NOTES"
assert_eq "$(classify "$NOTES" "")" "refused" "notes refused marker classifies"

# 3. neither marker anywhere
printf '## Tests\n0 bash x\n## Risk\nlow\nall good\n' > "$NOTES"
assert_eq "$(classify "$NOTES" "done, nothing to change")" "unclassified" "no markers classifies unclassified"

# 4. only the last message carries refused (notes clean/absent)
assert_eq "$(classify "" "NO_OP: refused cannot reach the host")" "refused" "last-message-only refused marker classifies"

# 5. last message alone carries already_equivalent (symmetry case for 4)
assert_eq "$(classify "$NOTES" "NO_OP: already_equivalent")" "already_equivalent" "last-message-only already_equivalent marker classifies"

# 6. NEGATIVE CONTROL: mid-line mention is not a marker — must stay unclassified
printf '## Tests\n0 bash x\n## Risk\nlow\nmaybe NO_OP: refused is wrong here\n' > "$NOTES"
assert_eq "$(classify "$NOTES" "")" "unclassified" "negative control: mid-line NO_OP mention must not classify"

# 7. precedence: notes already_equivalent beats a refused marker in the last message
printf 'NO_OP: already_equivalent\n' > "$NOTES"
assert_eq "$(classify "$NOTES" "NO_OP: refused too late")" "already_equivalent" "notes already_equivalent wins over last-message refused"

# 8. no notes file, no message → unclassified (empty/absent inputs never crash)
assert_eq "$(classify "" "")" "unclassified" "empty inputs classify unclassified"

# 9. the worker prompt keeps the marker text: every double-quoted "Before finishing" line escapes the
#    backticks around NO_OP, so bash does not command-substitute them away while building the prompt.
SCRIPT_UNDER_TEST="${SCRIPT_UNDER_TEST:-$(dirname "$0")/../../scripts/dispatch-hetero.sh}"
bad_sites=$(grep -nE '^Before finishing' "$SCRIPT_UNDER_TEST" | grep -E '[^\\]`NO_OP' | wc -l | tr -d ' ')
assert_eq "$bad_sites" "0" "prompt lines escape the NO_OP backticks"
expanded=$(L=$(grep -m1 -E '^Before finishing' "$SCRIPT_UNDER_TEST"); bash -c "x=\"$L\"; printf '%s' \"\$x\"" 2>/dev/null)
case "$expanded" in *'NO_OP: already_equivalent'*'NO_OP: refused'*) ok=yes ;; *) ok=no ;; esac
assert_eq "$ok" "yes" "the expanded prompt still carries both NO_OP markers"

finalize_test
