#!/usr/bin/env bash
# ls-observe.sh: header, same-day replace, expiry, n/a, false-positive classify, dispatch dedupe.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }

# Stub fleet. Records every invocation. Never the real fleet binary.
cat > "$T/fleet" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FLEET_LOG"
cmd="$1"; shift || true
if [ "$cmd" = "dispatch" ] && [ -n "${FLEET_DISPATCH_FAIL:-}" ]; then
  exit 1
fi
if [ "$cmd" = "dispatch" ] || [ "$cmd" = "send" ]; then
  exit 0
fi
if [ "${FLEET_MODE:-ok}" = "down" ]; then
  echo "down" >&2
  exit 1
fi
if [ "$cmd" = "feed" ] && [ "${1:-}" = "events" ]; then
  cat "$FLEET_PM_JSON"
  exit 0
fi
if [ "$cmd" = "feed" ] && [ "${1:-}" = "show" ]; then
  if [ -n "${FLEET_FAIL_LANE:-}" ] && [[ "$*" == *"$FLEET_FAIL_LANE"* ]]; then
    echo "lane down" >&2
    exit 1
  fi
  cat "$FLEET_LINE_JSON"
  exit 0
fi
if [ "$cmd" = "tasks" ]; then
  cat "$FLEET_RESCUE_JSON"
  exit 0
fi
echo "unexpected: $cmd" >&2
exit 1
EOF
chmod +x "$T/fleet"

printf '%s\n' '- lane-a' > "$T/roster.yml"
printf '%s\n' '{"events":[{"at":"2026-12-04T01:00:00Z","kind":"child-start"}]}' > "$T/pm.json"

# Deliberately false-positive stale: newer receipt inside ttl. A flag-trusting count would call this real.
NOW=6000
cat > "$T/lines.json" <<EOF
{"events":[
  {"family":"stale","at":"2026-12-04T01:00:00Z","flagged_at_ms":1000,"receipt_at_ms":5000,"now_ms":${NOW},"ttl_ms":10000},
  {"family":"source_down","at":"2026-12-04T01:00:00Z","now_ms":10000,"fresh_ms":1000,"generator_at_ms":1,"courier_at_ms":1},
  {"family":"rejected","at":"2026-12-04T01:00:00Z","last_reject_at_ms":50,"last_accepted_at_ms":10},
  {"family":"receipt_mismatch","at":"2026-12-04T01:00:00Z","derived":"a","row_value":"b"},
  {"family":"stale","at":"2026-12-03T01:00:00Z","flagged_at_ms":1,"receipt_at_ms":0,"now_ms":9,"ttl_ms":1}
]}
EOF
printf '%s\n' '{"tasks":[{"tag":"rescue","at":"2026-12-04T02:00:00Z","ok":false,"seconds":4},{"tag":"rescue","at":"2026-12-04T03:00:00Z","ok":true,"seconds":6}]}' > "$T/rescue.json"

export FLEET_LOG="$T/fleet.log"
export FLEET_PM_JSON="$T/pm.json"
export FLEET_LINE_JSON="$T/lines.json"
export FLEET_RESCUE_JSON="$T/rescue.json"
export FLEET_MODE=ok
export AUTOPILOT_FLEET_BIN="$T/fleet"
export XDG_STATE_HOME="$T/state"
export LS_OBSERVE_OUT="$T/out/ls-observe.tsv"
export LS_ROSTER="$T/roster.yml"
export LS_OBSERVE_TODAY="2026-12-04"
export LS_PM_ADDR="example/courier/pm--placeholder"
export LS_OWNER_STALE="example/courier/fleet--placeholder"
unset LS_OBSERVE_ALLOW_TIMER_DISABLE || true
: > "$FLEET_LOG"

# Negative control shown red: the fixture's stale row is contradicted, so a counter of "real" is the wrong answer.
node -e '
  const {classify}=require(process.argv[1]);
  const ev={flagged_at_ms:1000,receipt_at_ms:5000,now_ms:6000,ttl_ms:10000};
  if (classify("stale", ev) === "real") { console.error("RED expected false"); process.exit(2); }
' "$HERE/lib/ls-observe-classify.js" || fail "classify negative control"

bash "$HERE/ls-observe.sh" >"$T/run1.out" 2>"$T/run1.err"
[ -f "$LS_OBSERVE_OUT" ] || fail "tsv missing"
head -1 "$LS_OBSERVE_OUT" | grep -qx 'date_utc	pm_status_subagents	stale_real	stale_false	source_down_real	source_down_false	rejected_real	rejected_false	receipt_mismatch_real	receipt_mismatch_false	rescue_count	rescue_success_pct	rescue_avg_seconds' || fail "header"
rows="$(tail -n +2 "$LS_OBSERVE_OUT" | wc -l)"
[ "$rows" = "1" ] || fail "expected 1 data row, got $rows"
row="$(tail -n 1 "$LS_OBSERVE_OUT")"
printf '%s\n' "$row" | awk -F'\t' '$1!="2026-12-04"{exit 1}' || fail "date"
# Negative control: the fixture has a child-start. Counting it would yield 1.
# fleet feed has no events subcommand and no progress-inquiry marker, so the cell is n/a.
printf '%s\n' "$row" | awk -F'\t' '$2!="n/a"{exit 1}' || fail "pm must be n/a, got $row"
grep -q 'no progress-inquiry marker' "$XDG_STATE_HOME/autopilot/ls-observe-audit.jsonl" || fail "audit missing pm note"
printf '%s\n' "$row" | awk -F'\t' '$3!=0 || $4!=1 {exit 1}' || fail "stale real/false want 0/1 got $row"
printf '%s\n' "$row" | awk -F'\t' '$5!=1 || $6!=0 {exit 1}' || fail "source_down"
printf '%s\n' "$row" | awk -F'\t' '$7!=1 || $8!=0 {exit 1}' || fail "rejected"
printf '%s\n' "$row" | awk -F'\t' '$9!=1 || $10!=0 {exit 1}' || fail "mismatch"
printf '%s\n' "$row" | awk -F'\t' '$11!=2 || $12!=50 || $13!=5 {exit 1}' || fail "rescue $row"

# Same-day rerun replaces; dispatch not repeated.
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/run2.err"
rows="$(tail -n +2 "$LS_OBSERVE_OUT" | wc -l)"
[ "$rows" = "1" ] || fail "rerun row count $rows"
disp="$(grep -c '^dispatch ' "$FLEET_LOG" || true)"
[ "$disp" = "2" ] || fail "expected 2 dispatches (stale+rescue) once, got $disp"
sendn="$(grep -c '^send ' "$FLEET_LOG" || true)"
[ "$sendn" = "1" ] || fail "expected 1 fyi, got $sendn"
grep -q 'example/courier/fleet--placeholder' "$FLEET_LOG" || fail "owner env not used"
grep -q 'example/courier/pm--placeholder' "$FLEET_LOG" || fail "pm addr not used"
# The stub path is the only fleet invoked.
grep -q "$T/fleet" <<<"$AUTOPILOT_FLEET_BIN" || fail "stub bin"
if [ -x /usr/bin/fleet ]; then
  grep -q '/usr/bin/fleet' "$FLEET_LOG" && fail "real fleet recorded" || true
fi

# n/a when sources are down and the roster is missing.
export FLEET_MODE=down
export LS_OBSERVE_TODAY="2026-12-05"
export LS_ROSTER="$T/missing-roster.yml"
: > "$FLEET_LOG"
bash "$HERE/ls-observe.sh" >"$T/na.out" 2>"$T/na.err"
echo "$?" >/dev/null
na="$(awk -F'\t' '$1=="2026-12-05"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$na" | grep -q $'n/a\tn/a' || fail "n/a row: $na"
# every metric cell is n/a
printf '%s\n' "$na" | awk -F'\t' '{for(i=2;i<=NF;i++) if($i!="n/a") exit 1}' || fail "not all n/a: $na"
grep -q 'unavailable' "$T/na.err" || fail "missing stderr note"
[ "$(wc -l < "$FLEET_LOG")" = "0" ] || true
# down mode still invoked fleet (attempts) — script exit was 0 because set -e is in the test and the script returned
# Confirm exit 0 explicitly.
set +e
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/na2.err"
rc=$?
set -e
[ "$rc" = "0" ] || fail "n/a run exit $rc"

# Expiry: no new row, one-line expired, exit 0. Timer disable stays off unless the unit env is set.
before="$(wc -l < "$LS_OBSERVE_OUT")"
export LS_OBSERVE_TODAY="2026-12-13"
set +e
out="$(bash "$HERE/ls-observe.sh" 2>"$T/exp.err")"
rc=$?
set -e
[ "$rc" = "0" ] || fail "expiry rc $rc"
[ "$out" = "expired" ] || fail "expiry stdout [$out]"
after="$(wc -l < "$LS_OBSERVE_OUT")"
[ "$before" = "$after" ] || fail "expiry wrote a row"
grep -q '"expired":true' "$XDG_STATE_HOME/autopilot/ls-observe-audit.jsonl" || fail "audit expired"
# audit exists for the normal day too
grep -q '"date":"2026-12-04"' "$XDG_STATE_HOME/autopilot/ls-observe-audit.jsonl" || fail "audit day"

# Installer dry-run must not create units or call systemctl.
export HOME="$T/home"
export XDG_CONFIG_HOME="$T/cfg"
mkdir -p "$HOME"
out="$(bash "$HERE/install-ls-observe-timer.sh" --dry-run)"
printf '%s\n' "$out" | grep -q 'would enable --now ls-observe.timer' || fail "dry-run text"
[ ! -e "$XDG_CONFIG_HOME/systemd/user/ls-observe.timer" ] || fail "dry-run wrote a unit"

# Real zero: empty feeds are 0, not n/a.
export FLEET_MODE=ok
export LS_OBSERVE_TODAY="2026-12-06"
export LS_ROSTER="$T/roster.yml"
printf '%s\n' '{"events":[]}' > "$T/pm.json"
printf '%s\n' '{"events":[]}' > "$T/lines.json"
printf '%s\n' '{"tasks":[]}' > "$T/rescue.json"
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/zero.err"
z="$(awk -F'\t' '$1=="2026-12-06"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$z" | awk -F'\t' '$2!="n/a" || $4!=0 || $11!=0 {exit 1}' || fail "zero row $z"
printf '%s\n' "$z" | awk -F'\t' '$12!="n/a" || $13!="n/a" {exit 1}' || fail "empty rescue pct should be n/a: $z"

# Negative control: a calendar-day filter drops the previous afternoon.
# Window ending 2026-12-07T06:10Z includes 2026-12-06T12:00Z and excludes 2026-12-06T01:00Z.
export LS_OBSERVE_TODAY="2026-12-07"
cat > "$T/lines.json" <<'EOF'
{"events":[
  {"family":"stale","at":"2026-12-06T12:00:00Z","flagged_at_ms":1000,"receipt_at_ms":5000,"now_ms":6000,"ttl_ms":10000},
  {"family":"stale","at":"2026-12-06T01:00:00Z","flagged_at_ms":9,"receipt_at_ms":1,"now_ms":9,"ttl_ms":1}
]}
EOF
printf '%s\n' '{"events":[]}' > "$T/pm.json"
printf '%s\n' '{"tasks":[]}' > "$T/rescue.json"
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/win.err"
w="$(awk -F'\t' '$1=="2026-12-07"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$w" | awk -F'\t' '$4!=1 {exit 1}' || fail "window should count previous afternoon: $w"
grep -q '2026-12-07T06:10:00Z' "$(dirname "$LS_OBSERVE_OUT")/ls-observe.watermark" || fail "watermark end"
# Same window again still one row for that end date.
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/win2.err"
rows="$(awk -F'\t' '$1=="2026-12-07"' "$LS_OBSERVE_OUT" | wc -l)"
[ "$rows" = "1" ] || fail "same-window rerun rows $rows"
# A later run starts at the watermark, not a fresh 24h. 12:00 is before a
# watermark moved to 20:00; a fixed 24h window would still count it.
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  j.window_end = "2026-12-07T20:00:00Z";
  fs.writeFileSync(p, JSON.stringify(j) + "\n");
' "$(dirname "$LS_OBSERVE_OUT")/ls-observe.watermark"
export LS_OBSERVE_TODAY="2026-12-08"
cat > "$T/lines.json" <<'EOF'
{"events":[
  {"family":"stale","at":"2026-12-07T12:00:00Z","flagged_at_ms":1000,"receipt_at_ms":5000,"now_ms":6000,"ttl_ms":10000},
  {"family":"stale","at":"2026-12-07T21:00:00Z","flagged_at_ms":9,"receipt_at_ms":1,"now_ms":9,"ttl_ms":1}
]}
EOF
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/wm.err"
w8="$(awk -F'\t' '$1=="2026-12-08"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$w8" | awk -F'\t' '$3!=1 || $4!=0 {exit 1}' || fail "watermark window: $w8"

# Negative control: one failed lane must not publish a partial total, but a
# false positive from a lane that did read still opens a ticket.
export LS_OBSERVE_TODAY="2026-12-09"
printf '%s\n' '- lane-a' '- lane-b' > "$T/roster.yml"
export FLEET_FAIL_LANE="lane-b"
cat > "$T/lines.json" <<'EOF'
{"events":[
  {"family":"stale","at":"2026-12-09T01:00:00Z","flagged_at_ms":1000,"receipt_at_ms":5000,"now_ms":6000,"ttl_ms":10000}
]}
EOF
: > "$FLEET_LOG"
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/part.err"
p="$(awk -F'\t' '$1=="2026-12-09"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$p" | awk -F'\t' '{for(i=3;i<=10;i++) if($i!="n/a") exit 1}' || fail "partial totals must be n/a: $p"
grep -q 'dispatch --to example/courier/fleet--placeholder' "$FLEET_LOG" || fail "partial false positive did not ticket"
unset FLEET_FAIL_LANE
printf '%s\n' '- lane-a' > "$T/roster.yml"

# Negative control: Math.round(100*199/200) is 100, which would hide one failure.
# The ticket must follow rescue_failed. Average uses only measured durations
# (the failure has seconds 10; the successes have none) so the mean is 10, not 10/200.
export LS_OBSERVE_TODAY="2026-12-10"
node -e '
  const tasks = [{tag:"rescue", at:"2026-12-10T01:00:00Z", ok:false, seconds:10}];
  for (let i = 0; i < 199; i++) tasks.push({tag:"rescue", at:"2026-12-10T01:00:00Z", ok:true});
  require("fs").writeFileSync(process.argv[1], JSON.stringify({tasks}));
' "$T/rescue.json"
printf '%s\n' '{"events":[]}' > "$T/lines.json"
: > "$FLEET_LOG"
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/resc.err"
r="$(awk -F'\t' '$1=="2026-12-10"{print}' "$LS_OBSERVE_OUT")"
printf '%s\n' "$r" | awk -F'\t' '$12!=100 || $13!=10 {exit 1}' || fail "rounded pct / measured avg: $r"
grep -q 'dispatch .*rescue' "$FLEET_LOG" || fail "rescue_failed did not ticket when pct rounds to 100"

# Timer must not schedule a day after 2026-12-12, and the last permitted run disables it.
grep -q '2026-12-13' "$HERE/systemd/ls-observe.timer" && fail "timer lists a day after the deadline"
grep -F -q 'OnCalendar=*-*-* ' "$HERE/systemd/ls-observe.timer" && fail "timer is unbounded"
grep -q 'OnCalendar=2026-12-12 06:10:00 UTC' "$HERE/systemd/ls-observe.timer" || fail "timer missing final day"
grep -q '\${' "$HERE/systemd/ls-observe.service" && fail "service still has a shell expansion systemd would eat"
mkdir -p "$T/bin"
cat > "$T/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
exit 0
EOF
chmod +x "$T/bin/systemctl"
export SYSTEMCTL_LOG="$T/systemctl.log"
: > "$SYSTEMCTL_LOG"
export PATH="$T/bin:$PATH"
export LS_OBSERVE_ALLOW_TIMER_DISABLE=1
export LS_OBSERVE_TODAY="2026-12-12"
printf '%s\n' '{"events":[]}' > "$T/lines.json"
printf '%s\n' '{"tasks":[]}' > "$T/rescue.json"
bash "$HERE/ls-observe.sh" >/dev/null 2>"$T/last.err"
grep -q 'disable --now ls-observe.timer' "$SYSTEMCTL_LOG" || fail "final run did not disable timer"
unset LS_OBSERVE_ALLOW_TIMER_DISABLE

# Installer: env file path is the unit EnvironmentFile, including a custom XDG config home.
# Resolved LS_OBSERVE_OUT follows --pm-log-dir and is printed. ExecStart is the script path.
export XDG_CONFIG_HOME="$T/cfg"
export HOME="$T/home"
mkdir -p "$HOME"
: > "$SYSTEMCTL_LOG"
bash "$HERE/install-ls-observe-timer.sh" --pm-log-dir "$T/pm-log" >"$T/inst.out"
envf="$XDG_CONFIG_HOME/autopilot/ls-observe.env"
unit="$XDG_CONFIG_HOME/systemd/user/ls-observe.service"
[ -f "$envf" ] || fail "env file missing"
grep -qx "LS_OBSERVE_OUT=$T/pm-log/ls-observe.tsv" "$envf" || fail "env out: $(cat "$envf")"
grep -q "EnvironmentFile=-$envf" "$unit" || fail "unit EnvironmentFile is not the env file: $(grep EnvironmentFile "$unit")"
grep -q "ExecStart=$HERE/ls-observe.sh" "$unit" || fail "ExecStart was not the resolved script"
grep -q "ls-observe destination: $T/pm-log/ls-observe.tsv" "$T/inst.out" || fail "installer did not print destination"
# Without a PM log dir the destination is the XDG state path, not a hard-coded home.
rm -f "$envf"
export XDG_STATE_HOME="$T/state2"
bash "$HERE/install-ls-observe-timer.sh" >"$T/inst2.out"
grep -qx "LS_OBSERVE_OUT=$T/state2/autopilot/ls-observe.tsv" "$envf" || fail "default out: $(cat "$envf")"
grep -q "ls-observe destination: $T/state2/autopilot/ls-observe.tsv" "$T/inst2.out" || fail "default destination not printed"

# Review round 2: an indented roster entry names the lane without indent or hyphen, and a failed source holds the watermark.
export XDG_STATE_HOME="$T/state3"
export LS_OBSERVE_OUT="$T/out3/ls-observe.tsv"
printf '%s\n' '  - lane-a' > "$T/roster3.yml"
export LS_ROSTER="$T/roster3.yml"
: > "$FLEET_LOG"
bash "$HERE/ls-observe.sh" >/dev/null 2>&1
grep -q 'show line.lane-a' "$FLEET_LOG" || fail "indented roster entry was not read as lane-a: $(cat "$FLEET_LOG")"
[ -f "$T/out3/ls-observe.watermark" ] || fail "watermark missing after a complete run"
rm -f "$T/out3/ls-observe.watermark"
export LS_OBSERVE_TODAY="2026-12-05"
FLEET_FAIL_LANE=lane-a bash "$HERE/ls-observe.sh" >/dev/null 2>&1
[ ! -f "$T/out3/ls-observe.watermark" ] || fail "watermark advanced although a lane failed"

# PM ruling: a failed correction dispatch keeps the watermark, and the next run sends the ticket again.
export XDG_STATE_HOME="$T/state4"
export LS_OBSERVE_OUT="$T/out4/ls-observe.tsv"
export LS_ROSTER="$T/roster.yml"
export LS_OBSERVE_TODAY="2026-12-10"
printf '%s\n' '{"tasks":[{"tag":"rescue","at":"2026-12-10T01:00:00Z","ok":false,"seconds":10}]}' > "$T/rescue.json"
printf '%s\n' '{"events":[]}' > "$T/lines.json"
: > "$FLEET_LOG"
FLEET_DISPATCH_FAIL=1 bash "$HERE/ls-observe.sh" >/dev/null 2>&1
grep -q '^dispatch ' "$FLEET_LOG" || fail "dispatch was not attempted in the failure run"
[ ! -f "$T/out4/ls-observe.watermark" ] || fail "watermark advanced although the correction dispatch failed"
: > "$FLEET_LOG"
bash "$HERE/ls-observe.sh" >/dev/null 2>&1
grep -q '^dispatch ' "$FLEET_LOG" || fail "next run did not retry the dropped correction ticket"
[ -f "$T/out4/ls-observe.watermark" ] || fail "watermark missing after dispatch succeeded"

echo "ls-observe.test.sh: ok"
