#!/usr/bin/env bash
# Guard stats rows + 14-day report, and the suite quarantine list (PM 01M8XFPQE1).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-gstats.XXXXXX")"
trap 'rm -rf "$T"; cleanup_test_tmp' EXIT
export HOME="$T/home"
mkdir -p "$HOME"
export AUTOPILOT_GUARD_STATS="$T/state/guard-stats.jsonl"
fail=0
ok() { echo "PASS $1"; }
no() { echo "FAIL $1"; fail=1; }

# A probe guard that denies, one that allows, one that is only required.
cat >"$T/probe.js" <<EOF
require('$ROOT/hooks/_shared/hook-log.js').armStats('probe', module);
if (process.argv[2] === 'deny') process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny' } }));
if (process.argv[2] === 'exit2') process.exitCode = 2;
EOF
node "$T/probe.js" allow >/dev/null
node "$T/probe.js" deny >"$T/deny.out"
node "$T/probe.js" exit2
ec=$?
got="$(node -e 'console.log(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map((l)=>JSON.parse(l)).map((r)=>r.result+":"+(r.seconds>0)).join(" "))' "$AUTOPILOT_GUARD_STATS")"
[ "$got" = "allow:true block:true block:true" ] && ok rows || no "rows: $got"
grep -q permissionDecision "$T/deny.out" && [ "$ec" -eq 2 ] && ok guard-unchanged || no guard-unchanged
node -e "require('$T/probe.js')"
[ "$(wc -l <"$AUTOPILOT_GUARD_STATS")" -eq 3 ] && ok require-silent || no require-silent
# negative control: switched off writes nothing
AUTOPILOT_GUARD_STATS=off node "$T/probe.js" deny >/dev/null
[ "$(wc -l <"$AUTOPILOT_GUARD_STATS")" -eq 3 ] && ok off || no off
# an unwritable stats file never changes the guard result
AUTOPILOT_GUARD_STATS="$T/probe.js/x" node "$T/probe.js" allow && ok unwritable || no unwritable
# a FIFO with no reader must not hang the guard
mkfifo "$T/fifo"
AUTOPILOT_GUARD_STATS="$T/fifo" timeout 20 node "$T/probe.js" allow && ok fifo || no fifo

# seat field (單 01MAKQK7M6B8X0KF897WM3HM6Q): env-only resolution, AUTOPILOT_FLEET_ADDRESS first
# (@suffix dropped, last ns/courier segment kept), then FLEET_ADDRESS, then FLEET_SEAT; with none of
# them the row keeps the old key shape without a seat field. No extra process, no hub, no config read.
seat_of() { # seat_of <var=value...> -> the seat value of one fresh probe row
  local f="$T/seat-$$.jsonl"
  env AUTOPILOT_GUARD_STATS="$f" AUTOPILOT_HOOK_LOG=off "$@" node "$T/probe.js" allow >/dev/null
  node -e "const r=require('fs').readFileSync(process.argv[1],'utf8').trim().split('\n').pop();console.log(JSON.parse(r).seat===undefined?'<none>':JSON.parse(r).seat)" "$f"
  rm -f "$f"
}
[ "$(seat_of AUTOPILOT_FLEET_ADDRESS='cookys/openclaw/pm--claude@hostx' FLEET_ADDRESS='other/x' FLEET_SEAT='zz')" = 'pm--claude' ] && ok seat-address || no "seat-address: $(seat_of AUTOPILOT_FLEET_ADDRESS='cookys/openclaw/pm--claude@hostx' FLEET_ADDRESS='other/x' FLEET_SEAT='zz')"
[ "$(seat_of FLEET_ADDRESS='cookys/openclaw/worker--claude' FLEET_SEAT='zz')" = 'worker--claude' ] && ok seat-address2 || no "seat-address2: $(seat_of FLEET_ADDRESS='cookys/openclaw/worker--claude' FLEET_SEAT='zz')"
[ "$(seat_of FLEET_SEAT='solo-seat')" = 'solo-seat' ] && ok seat-fleetseat || no "seat-fleetseat: $(seat_of FLEET_SEAT='solo-seat')"
[ "$(seat_of FLEET_ADDRESS='@')" = '<none>' ] && ok seat-none || no "seat-none: $(seat_of FLEET_ADDRESS='@')"
# 反例: resolving the seat through `fleet whoami`, a config file, or any spawned process turns the
# no-extra-process case below red; defaulting a missing seat to '' instead of omitting the field
# breaks seat-none.

# the hook's own output and exit code are unchanged when the seat is resolved
seat_out="$(env AUTOPILOT_GUARD_STATS="$T/seat-out.jsonl" AUTOPILOT_FLEET_ADDRESS='a/b/seat--x' node "$T/probe.js" deny)"
plain_out="$(node "$T/probe.js" deny </dev/null)"
[ "$seat_out" = "$plain_out" ] && [ -n "$seat_out" ] && ok seat-output || no seat-output
env AUTOPILOT_GUARD_STATS="$T/seat-rc.jsonl" AUTOPILOT_FLEET_ADDRESS='a/b/seat--x' node "$T/probe.js" exit2; seat_ec=$?
[ "$seat_ec" -eq 2 ] && ok seat-exitcode || no "seat-exitcode: $seat_ec"
grep -q '"seat":"seat--x"' "$T/seat-rc.jsonl" && ok seat-recorded || no seat-recorded

# no extra process for the seat name: with spawn/exec stubbed to throw, the row is still written
node -e "
const cp = require('child_process');
for (const k of ['spawn', 'execSync', 'execFileSync', 'execFile', 'fork']) cp[k] = () => { throw new Error('spawned'); };
process.env.AUTOPILOT_GUARD_STATS = '$T/nospawn.jsonl';
process.env.AUTOPILOT_FLEET_ADDRESS = 'ns/courier/probe--seat';
const { recordStat } = require('$ROOT/hooks/_shared/hook-log.js');
recordStat('probe', 'allow', 0.5);
const fs = require('fs');
const row = JSON.parse(fs.readFileSync(process.env.AUTOPILOT_GUARD_STATS, 'utf8').trim());
if (row.seat !== 'probe--seat') process.exit(1);
" && ok seat-no-spawn || no seat-no-spawn
# 反例: making hook-log.js shell out for the seat (fleet whoami, hostname, ...) makes the stubbed
# recordStat throw, no row lands and this case goes red.

# gate-events rows resolve the seat through the same chain (FLEET_SEAT is the old fallback)
ge="$T/gate-events.jsonl"
printf '{"tool_name":"Bash"}' >"$T/ge-payload"
env AUTOPILOT_GATE_EVENTS="$ge" AUTOPILOT_FLEET_ADDRESS='ns/courier/gate--seat' node "$ROOT/hooks/_shared/gate-registry.js" record g1 0 "$T/ge-payload" '' 0 </dev/null >/dev/null 2>&1
grep -q '"seat":"gate--seat"' "$ge" && ok seat-gate-events || no seat-gate-events
# 反例: reverting recordGate's seat to `env.FLEET_SEAT || ''` drops the resolved name and this goes red.

# report: young data is not due; 15-day-old data is due once.
due() { node -e "const r=require('$ROOT/hooks/_shared/hook-log.js').reportIfDue();console.log(r||'none')"; }
[ "$(due)" = none ] && ok not-due || no not-due
old="$(date -u -d '15 days ago' +%Y-%m-%dT%H:%M:%S.000Z)"
new="$(date -u -d '1 day ago' +%Y-%m-%dT%H:%M:%S.000Z)"
printf '{"hook":"old-g","result":"block","seconds":1,"at":"%s"}\n{"hook":"new-g","result":"block","seconds":2,"at":"%s"}\n' "$old" "$new" >"$AUTOPILOT_GUARD_STATS"
r="$(due)"
if [ -f "$r" ] && grep -q '| new-g | 1 | 0 | 0 | 0 | 1 | 0 | 2 | 2 |' "$r" && ! grep -q 'old-g' "$r"; then ok report; else no "report: $r"; fi
[ "$(due)" = none ] && ok due-once || no due-once

# quarantine: the real list names existing suites, and run.sh / affected-suites skip a listed one.
while IFS= read -r line; do
  line="${line%%#*}"
  line="${line//[[:space:]]/}"
  [ -z "$line" ] || [ -f "$ROOT/$line" ] || no "listed suite missing: $line"
done <"$ROOT/hooks/tests/lib/quarantine-suites.txt"
q=hooks/tests/opencode-discovery-probe.test.sh
fn="$(sed -n '/^function dropQuarantined/,/^}/p' "$ROOT/scripts/affected-suites.js")"
probe="const fs=require('fs'),path=require('path');const SERIAL_SUITES='hooks/tests/lib/serial-suites.txt';$fn
const r=dropQuarantined('$ROOT',{suites:['$q','hooks/tests/guard-stats.test.sh']},[]);console.log(r.doc.suites.join(','))"
[ "$(node -e "$probe" | tail -1)" = hooks/tests/guard-stats.test.sh ] && ok affected-skips || no affected-skips
[ "$(AUTOPILOT_RUN_QUARANTINED=1 node -e "$probe" | tail -1)" = "$q,hooks/tests/guard-stats.test.sh" ] && ok affected-override || no affected-override
# only an always-run hit must not excuse an empty selection
flag="const fs=require('fs'),path=require('path');const SERIAL_SUITES='hooks/tests/lib/serial-suites.txt';$fn
console.log(dropQuarantined('$ROOT',{suites:[]},['$q']).doc.quarantined)"
[ "$(node -e "$flag" | tail -1)" = 0 ] && ok empty-not-excused || no empty-not-excused
qfn="$(sed -n '/^# Quarantined suites are listed/,/^}/p' "$ROOT/hooks/tests/run.sh")"
sh_probe() { REPO_ROOT="$ROOT" TESTS_DIR="$ROOT/hooks/tests" bash -c "set -u; $qfn
if is_quarantined \"$ROOT/$1\" >/dev/null; then echo skip; else echo run; fi"; }
[ "$(sh_probe "$q")" = skip ] && ok runsh-skips || no runsh-skips
[ "$(sh_probe hooks/tests/guard-stats.test.sh)" = run ] && ok runsh-keeps || no runsh-keeps

# git-hook clock: milliseconds from EPOCHREALTIME in every hook, even when `date` mangles %3N
printf '#!/bin/sh\necho 1\n' >"$T/date"; chmod +x "$T/date"
for h in .githooks/pre-commit .githooks/pre-merge-commit .githooks/pre-push hooks/git/pre-commit; do
  sb="$(head -1 "$ROOT/$h")"; sb="${sb##*[ /]}" # the hook's own interpreter
  d="$(PATH="$T:$PATH" "$sb" -c "$(grep '^__gs_now()' "$ROOT/$h")
a=\$(__gs_now); sleep 0.3; echo \$((\$(__gs_now) - a))")"
  [ "$d" -ge 250 ] && [ "$d" -lt 5000 ] && ok "clock $h" || no "clock $h: $d"
done

# bash < 5 has no EPOCHREALTIME: fall back to a millisecond clock
for h in .githooks/pre-commit .githooks/pre-merge-commit .githooks/pre-push hooks/git/pre-commit; do
  d="$(bash -c "unset EPOCHREALTIME
$(grep '^__gs_now()' "$ROOT/$h")
a=\$(__gs_now); sleep 1.2; echo \$((\$(__gs_now) - a))")"
  [ "$d" -ge 1150 ] && [ "$d" -le 3000 ] && ok "clock-old-bash $h" || no "clock-old-bash $h: $d"
done

# a suite run by affected-suites records no guard stats
F="$T/fix"; mkdir -p "$F/hooks/tests"
g() { git -C "$F" -c user.name=t -c user.email=t@example.com -c core.hooksPath=/dev/null "$@"; }
g init -q; g commit -q --allow-empty -m a
printf '#!/usr/bin/env bash\necho "seen=${AUTOPILOT_GUARD_STATS-unset}" >"%s"\n' "$T/seen" >"$F/hooks/tests/probe.test.sh"
chmod +x "$F/hooks/tests/probe.test.sh"; g add -A; g commit -qm b
env -u AUTOPILOT_GUARD_STATS timeout 120 node "$ROOT/scripts/affected-suites.js" --root "$F" --base HEAD~1 --run --allow-missing --jobs 1 >"$T/aff.log" 2>&1
[ "$(cat "$T/seen" 2>/dev/null)" = seen=off ] && ok affected-stats-off || no "affected-stats-off: $(cat "$T/seen" 2>/dev/null) $(tail -3 "$T/aff.log")"

[ "$fail" -eq 0 ] || fail "guard-stats: $fail check(s) failed"
finalize_test
