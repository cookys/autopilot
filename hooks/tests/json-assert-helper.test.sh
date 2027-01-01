#!/usr/bin/env bash
# json-assert-helper.test.sh — unit coverage for hooks/tests/lib/json-assert.sh.
# Fixed strings only (no dispatch run, no runner binary, no network): mixed
# multi-line JSON parsing, result-object selection, dotted-path keys, the
# null→empty json_field contract, and the fail branches of assert_json /
# assert_not_json (including the truncated-tail rule).
#
# Proving an assert FAILS: fail() in lib.sh only records into the shell's own
# __TEST_FAIL_MSGS and prints "FAIL [<test name>]" on stderr, and a return code
# alone cannot tell the branches apart — so each negative case runs the helper
# in a SUBSHELL and checks the captured output for the FAIL record. The
# subshell's fail list dies with it, so a proven-red helper never reddens
# this suite.
. "$(dirname "$0")/lib.sh"

# helper_subshell_check <want: yes|no> <label> <cmd...>: run <cmd...> in a
# subshell with stderr merged in; PASS when a fail() record ("FAIL [") is
# present exactly as <want> says.
helper_subshell_check() {
  local want="$1" label="$2"; shift 2
  local out
  out="$( "$@" 2>&1 )"
  if [[ "$out" == *"FAIL ["* ]]; then
    if [ "$want" = yes ]; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "$label: unexpected FAIL record: $out"
    fi
  else
    if [ "$want" = no ]; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "$label: expected a FAIL record, got none (output: $out)"
    fi
  fi
}

# ── 1. mixed output: diagnostics around a MULTI-LINE result object ──────────
# The scan is char-wise: the broken `{ "not": json }` diagnostic must not hide
# the pretty-printed result that follows, and a `}` inside a string value must
# not end the block early.
MIXED="$(printf 'dispatch-hetero: pre-dispatch diagnostic\n{"note":"diagnostic object without status"}\nworker said: { "not": json }\n{\n  "status": "committed",\n  "run_id": "hetero-feat-x1",\n  "worktree": "/tmp/wt one",\n  "usage": null,\n  "containment": {"contained": true, "note": "a } brace inside a string"},\n  "retention_lease": {"owner": "test-campaign", "reason_sha256": "ab", "expires_at": 123}\n}\ntrailing diagnostic text\n')"
assert_json "$MIXED" status '"committed"' "mixed: result object parsed from multi-line JSON between diagnostics"
assert_eq "committed" "$(json_field "$MIXED" status)" "mixed: json_field reads the result object's top-level status"
assert_eq "/tmp/wt one" "$(json_field "$MIXED" worktree)" "mixed: string values print raw, spaces kept"
assert_eq "true" "$(json_field "$MIXED" containment.contained)" "mixed: dotted path walks a nested object from the top level"
assert_json "$MIXED" retention_lease.owner '"test-campaign"' "mixed: lease owner via full dotted path"
assert_eq '{"contained":true,"note":"a } brace inside a string"}' "$(json_field "$MIXED" containment)" "mixed: object values print as compact JSON; braces inside strings do not end the block"

# Result-object selection: the LAST object carrying a top-level status wins;
# an earlier one is never consulted. With no status anywhere, the last object.
TWO_STATUS='{"status":"committed","tag":"first"} mid {"status":"failure","tag":"last"}'
assert_eq "failure" "$(json_field "$TWO_STATUS" status)" "result object: the last status-carrying object wins"
assert_eq "last" "$(json_field "$TWO_STATUS" tag)" "result object: fields come from that last object, not the earlier one"
helper_subshell_check yes "result object: an earlier object's status must not satisfy assert_json" \
  assert_json "$TWO_STATUS" status '"committed"' "subshell proof"
assert_eq "2" "$(json_field '{"a":1} {"b":2}' b)" "no status anywhere: the last collected object is the result object"

# ── 2. nested same-name keys must not falsely pass ───────────────────────────
NESTED='{"status":"failure","detail":{"status":"committed"},"wrap":{"contained":true}}'
helper_subshell_check yes "nested: a nested same-name key must not satisfy a top-level assert_json" \
  assert_json "$NESTED" status '"committed"' "subshell proof"
helper_subshell_check yes "nested: a key that exists only nested must not satisfy assert_json" \
  assert_json "$NESTED" contained 'true' "subshell proof"
helper_subshell_check no "nested: the full dotted path does satisfy assert_json" \
  assert_json "$NESTED" detail.status '"committed"' "subshell proof"
helper_subshell_check no "nested: assert_not_json passes when the key is not top-level" \
  assert_not_json "$NESTED" contained 'true' "subshell proof"

# ── 3. truncated result tail: assert_not_json must fail, never pass over it ──
TRUNC='{"status":"committed","run_id":"hetero-t1"} done {"status":"no_op","worktree":"/tm'
helper_subshell_check yes "truncated: an unparseable tail fragment fails assert_not_json even when the key differs" \
  assert_not_json "$TRUNC" status '"no_op"' "subshell proof"
BADFRAG='{"status":"committed"} x {"a" "b"} y'
helper_subshell_check yes "truncated: a tail fragment that does not parse to completion fails assert_not_json" \
  assert_not_json "$BADFRAG" status '"no_op"' "subshell proof"
CLEAN='{"status":"committed","run_id":"hetero-t1"} done {"note":"complete tail"}'
helper_subshell_check no "truncated control: a complete parseable tail object does not trip the rule" \
  assert_not_json "$CLEAN" status '"no_op"' "subshell proof"
helper_subshell_check yes "no result object: assert_not_json never passes empty" \
  assert_not_json "just diagnostics, no json at all" status '"x"' "subshell proof"

INNER='{"status":"dirty","containment":{"contained":true},"worktree":"/tm'
helper_subshell_check yes "truncated: a complete inner object of a cut-off result must not satisfy assert_not_json" \
  assert_not_json "$INNER" status '"dirty"' "subshell proof"

# ── 4. null values (and missing keys) print the EMPTY string ────────────────
NULLTXT='{"status":"committed","usage":null,"nested":{"x":null}}'
assert_eq "" "$(json_field "$NULLTXT" usage)" "null: json_field prints the empty string for a null value"
assert_eq "" "$(json_field "$NULLTXT" missing_key)" "null: json_field prints the empty string for a missing key"
assert_eq "" "$(json_field "$NULLTXT" nested.x)" "null: a null at a dotted path prints the empty string"
assert_eq "" "$(json_field "$NULLTXT" nested.x.deeper)" "null: walking through a null is not found, empty string"
assert_eq "" "$(json_field "no json here" status)" "null: text without JSON prints the empty string"
# The callers' `assert_json <key> 'null'` form still matches an explicit null.
assert_json "$NULLTXT" usage 'null' "null: assert_json matches an explicit null value at the top level"

finalize_test "json-assert-helper"