#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_USAGE_HOST=fixture AUTOPILOT_USAGE_RETRY_SECONDS=0
export FLEET_BIN="$TEST_TMP/fleet" TRACE="$TEST_TMP/calls"
export REF
REF=$(printf '%064d' 1)
cat > "$FLEET_BIN" <<'STUB'
#!/usr/bin/env bash
set -eu
printf '%s\n' "$1" >> "$TRACE"
case "$1" in
  upload)
    node -e "if(JSON.parse(require('fs').readFileSync(process.argv[1])).schema !== 'usage-week-bundle/1')process.exit(1)" "$2"
    printf '%s\n' "$REF" ;;
  send)
    [[ "$#" = 5 && "$2" = "$AUTOPILOT_USAGE_PUSH_TO" && "$3" = '[usage-week] fixture 2026-W49' &&
       ! "$3" =~ [[:xdigit:]]{64} && "$4" = --attach && "$5" = "$REF" ]] || exit 9
    if [[ "$MODE" = fail || ( "$MODE" = retry && ! -f "$TRACE.first" ) ]]; then touch "$TRACE.first"; exit 1; fi ;;
  *) exit 8 ;;
esac
STUB
chmod +x "$FLEET_BIN"
export MODE=success
run_export() {
  bash "$REPO_ROOT/scripts/usage-week-export.sh" --now 2026-12-07T05:00:00Z \
    --projects-dir "$TEST_TMP/projects" --state-dir "$TEST_TMP/state" \
    --peers-json "$TEST_TMP/peers" --directory-text "$TEST_TMP/directory" 2>"$TEST_TMP/log"
}
for addr in '' 'member' 'group/member' '/group/member' 'ns/group/member/' 'ns//member' 'ns/group/two words'; do
  export AUTOPILOT_USAGE_PUSH_TO="$addr"
  run_export
  assert_exit_code "$?" 2 'invalid recipient'
done
assert_file_absent "$TRACE" 'invalid address called fleet'
export AUTOPILOT_USAGE_PUSH_TO='example/group/member'
run_export
assert_exit_code "$?" 0 'successful upload and attached send'
assert_eq "$(cat "$TRACE")" $'upload\nsend' 'call sequence'
export MODE=retry
: > "$TRACE"
run_export
assert_exit_code "$?" 0 'one retry recovered'
assert_eq "$(grep -c '^send$' "$TRACE")" 2 'one retry'
export MODE=fail
: > "$TRACE"
run_export
assert_neq "$?" 0 'second failure is terminal'
assert_eq "$(grep -c '^send$' "$TRACE")" 2 'two attempts total'
assert_contains "$(cat "$TEST_TMP/log")" 'failed' 'journal line after exhaustion'
assert_not_contains "$(cat "$TEST_TMP/log")" "$REF" 'no ref in log'
export AUTOPILOT_USAGE_HOST="$REF" MODE=success
: > "$TRACE"
run_export
assert_neq "$?" 0 'hex in host cannot enter message'
assert_eq "$(grep -c '^send$' "$TRACE")" 0 'unsafe body never sent'
finalize_test
