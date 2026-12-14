#!/usr/bin/env bash
set -eu
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/manifests"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
SCRIPT="$REPO_ROOT/scripts/ticket-dup-runs.sh"
[ "$(bash "$SCRIPT")" = 0 ] || exit 1
node - "$AUTOPILOT_DISPATCH_RUNS_DIR" <<'NODE'
const fs = require('fs'), path = require('path');
const dir = process.argv[2], now = Date.now()/1000;
const A='01M9SQR2HAGJFW0P9C8JKV761D', B='01M9SQR2HAGJFW0P9C8JKV761E', C='01M9SQR2HAGJFW0P9C8JKV761F';
function put(name, task, start, end, extra={}) {
  fs.writeFileSync(path.join(dir, name+'.manifest.json'), JSON.stringify({role:'implementer',fleet_task:task,started_epoch:now+start,ended_epoch:now+end,...extra}));
}
put('a1',A,-100,-40); put('a2',A,-50,-10); put('a3',A,-20,-5);
put('b1',B,-100,-80); put('b2',B,-80,-60); // touching is not overlapping
put('c1',C,-100,-40); put('c2',C,-50,-10,{role:'reviewer'});
put('c3',C,-50,-10,{fleet_readonly:true});
put('old1',C,-10000,-8000); put('old2',C,-9000,-7500);
fs.writeFileSync(path.join(dir,'log'), `Fleet-Task: ${C}\n`);
put('c4',null,-50,-10,{log_path:path.join(dir,'log')});
NODE
[ "$(bash "$SCRIPT")" = 2 ] || { echo 'FAIL overlapping ticket count' >&2; exit 1; }
[ "$(bash "$SCRIPT" --hours .001)" = 0 ] || { echo 'FAIL window filter' >&2; exit 1; }
if bash "$SCRIPT" --hours nope >/dev/null 2>&1; then echo 'FAIL invalid argument' >&2; exit 1; fi
printf 'PASS ticket duplicate report\n'
