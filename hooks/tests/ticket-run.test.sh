#!/usr/bin/env bash
SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/ticket-run.sh"
. "$(dirname "$0")/lib/ticket-run-prelude.sh"

make_repo snapshot
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
printf 'fail\n' > "$MODE_DIR/pins-tsv"
base="$(git -C "$WORK" rev-parse develop)"
tip="$(git -C "$WORK" rev-parse feat/ticket)"
export TICKET_RUN_PINS_SNAPSHOT="$TEST_TMP/pins-snapshot.json"
printf '{"generated_at":"now","host":"hangar","user":"test","rows":[{"subject":"app live","host":"h","live_sha":"%s"},{"subject":"empty live","host":"h","live_sha":null}]}\n' "$tip" > "$TICKET_RUN_PINS_SNAPSHOT"
run_ticket "$WORK" "$TEST_TMP/snapshot-state.json" --live "app=$base" --live "empty=$base"
assert_eq "0" "$TICKET_RC" "snapshot readback succeeds without pins-json"
assert_eq "verified,snapshot,not_applicable,snapshot_null,snapshot" "$(node -e 'const x=JSON.parse(process.argv[1]).live;process.stdout.write([x[0].status,x[0].source,x[1].status,x[1].reason,x[1].source].join(","))' "$TICKET_OUT")" "snapshot ancestry and null"

unset TICKET_RUN_PINS_SNAPSHOT
make_repo pins_fallback
printf 'host\tsubject\tlive_sha\tupstream\tbehind\treason\nh\tapp live\tabcdef12\tmain\t0\t\n' > "$MODE_DIR/fallback"
printf 'fallback\n' > "$MODE_DIR/pins-tsv"
run_ticket "$WORK" "$TEST_TMP/fallback-state.json" --live app=abcdef12
assert_eq "0" "$TICKET_RC" "unset snapshot uses pins-json"
assert_eq "verified" "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).live[0].status)' "$TICKET_OUT")" "pins-json result is used"
finalize_test
