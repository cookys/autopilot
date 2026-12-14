#!/usr/bin/env bash
# ticket-dup-runs.test.sh — overlapping-implementer-run report.
# Each exclusion (reviewer role, fleet_readonly, zero-duration filter) gets its OWN ticket with
# exactly one overlapping eligible run, so removing that exclusion turns the expected count red.
# A separate positive log-fallback case keeps the log-derived ticket path covered.
# Negative controls run against a COPY of the script in the test sandbox; the shipped script is
# never modified.
set -eu
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/manifests"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
SCRIPT="$REPO_ROOT/scripts/ticket-dup-runs.sh"
[ "$(timeout 30 bash "$SCRIPT")" = 0 ] || { echo 'FAIL empty dir count' >&2; exit 1; }
node - "$AUTOPILOT_DISPATCH_RUNS_DIR" <<'NODE'
const fs = require('fs'), path = require('path');
const dir = process.argv[2], now = Date.now()/1000;
const A='01M9SQR2HAGJFW0P9C8JKV761D', B='01M9SQR2HAGJFW0P9C8JKV761E',
      RV='01M9SQR2HAGJFW0P9C8JKV761F', RO='01M9SQR2HAGJFW0P9C8JKV7620',
      Z='01M9SQR2HAGJFW0P9C8JKV7621', G='01M9SQR2HAGJFW0P9C8JKV7622',
      D='01M9SQR2HAGJFW0P9C8JKV7623';
function put(name, task, start, end, extra={}) {
  fs.writeFileSync(path.join(dir, name+'.manifest.json'), JSON.stringify({role:'implementer',fleet_task:task,started_epoch:now+start,ended_epoch:now+end,...extra}));
}
// A: genuine overlap, two implementer runs — the one expected duplicate.
put('a1',A,-100,-40); put('a2',A,-50,-10);
// B: touching intervals are not overlapping.
put('b1',B,-100,-80); put('b2',B,-80,-60);
// RV: a review-class run overlapping an implementer run; excluded by the review/readback rule,
// own ticket. role stays implementer so ONLY this exclusion drops it (removing the rule counts it).
put('rv1',RV,-100,-40); put('rv2',RV,-50,-10,{brief_header:{role:'reviewer'}});
// RO: fleet_readonly run overlapping an implementer run; excluded by the readonly rule, own ticket.
put('ro1',RO,-100,-40); put('ro2',RO,-50,-10,{fleet_readonly:true});
// Z: zero-duration run (end == start) nested inside a real run; the end<=start filter drops it.
put('z1',Z,-100,-40); put('z2',Z,-50,-50);
// G: positive log-fallback case: no fleet_task field, the ticket comes from the log's Fleet-Task line.
put('g1',null,-100,-40,{log_path:path.join(dir,'g-log')});
fs.writeFileSync(path.join(dir,'g-log'), `Fleet-Task: ${G}\n`);
// D: old runs outside the window overlap each other; the window filter must drop them.
put('d1',D,-10000,-8000); put('d2',D,-9000,-7500);
NODE
# 1 expected: only ticket A overlaps (RV/RO/Z/G/D are each excluded by their rule).
[ "$(timeout 30 bash "$SCRIPT")" = 1 ] || { echo 'FAIL expected overlapping ticket count 1' >&2; exit 1; }
# Window filter: a .001h window excludes every fixture run.
[ "$(timeout 30 bash "$SCRIPT" --hours .001)" = 0 ] || { echo 'FAIL window filter' >&2; exit 1; }
if timeout 30 bash "$SCRIPT" --hours nope >/dev/null 2>&1; then echo 'FAIL invalid argument' >&2; exit 1; fi
# Negative controls: remove ONE exclusion from a COPY of the script (Node string surgery, so the
# match is exact); the count must go red (1 -> 2). The copy lives in the real scripts dir so its
# SELF_DIR still resolves lib/runtime-paths.js; the sandbox TMPDIR keeps any stray writes contained.
neg_control() {
  local label="$1" from="$2" to="${3:-}" copy="$REPO_ROOT/scripts/.ticket-dup-runs-neg-control.$$.sh"
  node -e '
const fs = require("fs");
const [src, from, to, out] = process.argv.slice(1);
const text = fs.readFileSync(src, "utf8");
if (!text.includes(from)) { console.error("neg control: pattern not found: " + from); process.exit(1); }
fs.writeFileSync(out, text.replace(from, to));
' "$SCRIPT" "$from" "$to" "$copy" || { echo "FAIL negative control '$label': pattern missing" >&2; exit 1; }
  local got
  got="$(timeout 30 bash "$copy")"
  rm -f "$copy"
  [ "$got" = 2 ] || { echo "FAIL negative control '$label': expected 2 got $got" >&2; exit 1; }
}
neg_control reviewer-exclusion "|| /review|readback/i.test(String(m.brief_header?.role || m.dispatch_rail || m.rail || ''))"
neg_control readonly-exclusion "|| m.fleet_readonly"
neg_control zero-duration-filter "if (end <= start ||" "if (false ||"
printf 'PASS ticket duplicate report\n'