#!/usr/bin/env bash
# BL-0423: a dead courier (exit 9) must not stall a panel claim for the
# fleet-decision default retry cadence (3 attempts x 10 s sleep = ~20 s),
# which exceeds the pane's 8 s claim process limit (mods/live/register.ts
# CLAIM_MS) and so is always killed before it can report. The pane claim
# (scripts/decision-claim.js) retries just as many times, but with a short
# default delay, so it reports `courier unreachable` inside its limit.
. "$(dirname "$0")/lib.sh"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export AUTOPILOT_PROBE_CACHE=0
# No retry knobs: the defaults under test are the pane's own.
unset AUTOPILOT_CLAIM_RETRIES AUTOPILOT_CLAIM_RETRY_MS AUTOPILOT_FLEET_BIN
CLAIM="$REPO_ROOT/scripts/decision-claim.js"
STUB="$TEST_TMP/stub"; mkdir -p "$STUB"
cat > "$STUB/fleet" <<'JS'
#!/usr/bin/env node
const fs = require('fs');
const D = process.env.STUB_DIR; const a = process.argv.slice(2);
fs.appendFileSync(D + '/calls', a.join(' ') + '\n');
if (a[0] === '--help') { process.stdout.write('fleet — courier CLI\n\nUSAGE:\n  fleet decision claim|verify|list <card_id>\n'); process.exit(1); }
if (a[0] === 'decision' && a[1] === 'claim') process.exit(9); // courier down
process.exit(1);
JS
chmod +x "$STUB/fleet"
export STUB_DIR="$STUB" AUTOPILOT_FLEET_BIN="$STUB/fleet"

start=$(date +%s%N)
OUT="$(node "$CLAIM" d-bl0423 --option Alpha)"; RC=$?
end=$(date +%s%N)
ELAPSED_MS=$(( (end - start) / 1000000 ))
assert_eq "$RC" 0 "dead courier: claim still exits 0 with a JSON result"
assert_contains "$OUT" '"ok":false' "dead courier: ok is false"
assert_contains "$OUT" '"reason":"courier unreachable"' "dead courier: reason names the unreachable courier"
assert_eq "$(grep -c '^decision claim ' "$STUB/calls")" 3 "dead courier: still 3 bounded attempts (no retry dropped)"
if [ "$ELAPSED_MS" -ge 5000 ]; then
  fail "dead courier: took ${ELAPSED_MS} ms (>= 5000) — the 10 s retry cadence stalls the batch"
fi
finalize_test
