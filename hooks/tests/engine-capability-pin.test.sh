#!/usr/bin/env bash
. "$(dirname "$0")/isolate-entry.sh"
# Independent depth-0 harness for the operator pin store (plan
# 2026-09-11-operator-pin-supersedes-qualification P1 / KR6):
# pin-seat / unpin-seat / pins over pins.jsonl via writeSnapshot.
# Never touch ~/.autopilot — isolated CAP=$(mktemp -d) only.
# Never assert through a pipeline (node … | grep hides a crash).
# RED at base 80377e7f: FAIL: 10: two qc_panel engines → count=1 out=[{"engine":"glm-b",...}]
# preservation guard (green at base): 4 same-role replacement; 11 same qc tuple replacement
# RED at base 80377e7f: FAIL: 12: same engine+runner glm vs @none → count=1
# RED at base 80377e7f: FAIL: 13: ec=2 err=ERROR: unknown option for unpin-seat: --engine
# RED at base 80377e7f: FAIL: 13b: ec=2 err=ERROR: unknown option for unpin-seat: --engine
# RED at base 80377e7f: FAIL: 14: no-selector unpin → ec=0 removed=1
# RED at base 80377e7f: FAIL: 15: implementer selector → ec=2 err=ERROR: unknown option for unpin-seat: --engine

set -uo pipefail
# Ambient mission harness env must not poison hermetic unit tests.
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CLI="$ROOT/scripts/engine-capability-state.js"
LIB="$ROOT/scripts/lib/jsonl-store.js"
PASS=0; FAIL=0
# Test root (hooks/tests/lib.sh convention): allocate under
# ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (700), never bare /tmp.
_AP_TEST_ROOT="${TMPDIR:-/tmp}/autopilot-tests-$(id -u)"
mkdir -p "$_AP_TEST_ROOT" 2>/dev/null && chmod 700 "$_AP_TEST_ROOT" 2>/dev/null || true
CAP="$(mktemp -d "$_AP_TEST_ROOT/run-XXXXXX" 2>/dev/null || mktemp -d)"
OUT="$CAP/out.txt"
ERR="$CAP/err.txt"
trap 'rm -rf "$CAP"' EXIT

ok()  { PASS=$((PASS+1)); printf 'PASS: %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL: %s\n' "$1"; }

reset_pins() {
  rm -f "$CAP/pins.jsonl" "$CAP/.lock" "$OUT" "$ERR"
}

pin_cmd() {
  # Usage: pin_cmd <role> <reason> [extra args…]
  local role="$1" reason="$2"
  shift 2
  node "$CLI" pin-seat \
    --engine gemini-3.8-flash-low \
    --runner agy \
    --role "$role" \
    --effort low \
    --endpoint local \
    --reason "$reason" \
    --operator cookys \
    --store "$CAP" \
    "$@"
}

# ── 1: round-trip: pin-seat then pins → exactly one seven-key row, no expiry ──
reset_pins
pin_cmd implementer 'owner ruling' >"$OUT" 2>"$ERR"
ec=$?
node "$CLI" pins --role implementer --store "$CAP" >"$OUT" 2>"$ERR"
ec_pins=$?
count=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.length))' "$OUT")
keys=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(Object.keys(d[0]||{}).sort().join(","))' "$OUT")
if [ "$ec" = "0" ] && [ "$ec_pins" = "0" ] && [ "$count" = "1" ] \
  && [ "$keys" = "effort,endpoint,engine,operator,pinned_at,reason,role,runner" ]; then
  ok "1: round-trip pin-seat → pins returns one row with pinned_at and no expiry key"
else
  bad "1: ec=$ec ec_pins=$ec_pins count=$count keys=$keys out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 2: --expires <date> exits non-zero and stderr names expires ──
reset_pins
pin_cmd implementer 'owner ruling' --expires 2026-12-01 >"$OUT" 2>"$ERR"
ec=$?
if [ "$ec" != "0" ] && grep -q 'expires' "$ERR"; then
  ok "2: --expires 2026-12-01 rejected naming expires (ec=$ec)"
else
  bad "2: ec=$ec err=$(cat "$ERR")"
fi

# ── 3: omitting --operator exits non-zero and stderr names operator ──
reset_pins
node "$CLI" pin-seat \
  --engine gemini-3.8-flash-low \
  --runner agy \
  --role implementer \
  --effort low \
  --endpoint local \
  --reason 'owner ruling' \
  --store "$CAP" >"$OUT" 2>"$ERR"
ec=$?
if [ "$ec" != "0" ] && grep -q 'operator' "$ERR"; then
  ok "3: omitting --operator rejected naming operator (ec=$ec)"
else
  bad "3: ec=$ec err=$(cat "$ERR")"
fi

# ── 4: replacement — two pin-seat on SAME role → one row, second reason ──
reset_pins
pin_cmd implementer 'first reason' >"$OUT" 2>"$ERR"
pin_cmd implementer 'second reason' >"$OUT" 2>"$ERR"
node "$CLI" pins --role implementer --store "$CAP" >"$OUT" 2>"$ERR"
count=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.length))' "$OUT")
reason=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d[0]&&d[0].reason))' "$OUT")
# preservation guard (green at base)
if [ "$count" = "1" ] && [ "$reason" = "second reason" ]; then
  ok "4: same-role replacement leaves one row with second reason"
else
  bad "4: count=$count reason=$reason out=$(cat "$OUT")"
fi

# ── 5: unpin-seat twice — idempotent at the STATE level, not just the exit code.
# A second call that recreated or corrupted the store would still pass an
# exit-code-only + row-count-only check, so this seeds a second, unrelated
# role, captures the full file after the first unpin, and requires the second
# unpin to leave the file BYTE-IDENTICAL with the unrelated role's row intact.
reset_pins
pin_cmd implementer 'owner ruling' >"$OUT" 2>"$ERR"
pin_cmd reviewer 'unrelated seat' >"$OUT" 2>"$ERR"
node "$CLI" unpin-seat --role implementer --store "$CAP" >"$OUT" 2>"$ERR"
ec1=$?
snapshot1=$(cat "$CAP/pins.jsonl")
node "$CLI" unpin-seat --role implementer --store "$CAP" >"$OUT" 2>"$ERR"
ec2=$?
snapshot2=$(cat "$CAP/pins.jsonl")
unrelated_present=$(node -e '
  const fs=require("fs");
  const lines=fs.readFileSync(process.argv[1],"utf8").split(/\r?\n/).filter(l=>l.trim().length>0);
  const rows=lines.map((l)=>JSON.parse(l));
  process.stdout.write(rows.some((r)=>r.role==="reviewer") ? "yes" : "no");
' "$CAP/pins.jsonl")
if [ "$ec1" = "0" ] && [ "$ec2" = "0" ] && [ "$snapshot1" = "$snapshot2" ] && [ "$unrelated_present" = "yes" ]; then
  ok "5: unpin-seat twice is byte-identical at the file level; unrelated role's row survives"
else
  identical=$([ "$snapshot1" = "$snapshot2" ] && echo yes || echo no)
  bad "5: ec1=$ec1 ec2=$ec2 identical=$identical unrelated_present=$unrelated_present"
fi

# ── 6: concurrency — two pin-seat DIFFERENT roles in parallel both land ──
reset_pins
pin_cmd implementer 'impl pin' >"$CAP/p1.out" 2>"$CAP/p1.err" &
pid1=$!
pin_cmd reviewer 'rev pin' >"$CAP/p2.out" 2>"$CAP/p2.err" &
pid2=$!
wait "$pid1"; r1=$?
wait "$pid2"; r2=$?
node "$CLI" pins --store "$CAP" >"$OUT" 2>"$ERR"
parse_ok=$(node -e '
  const fs=require("fs");
  try {
    const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    if (!Array.isArray(d)) { process.stdout.write("not-array"); process.exit(0); }
    const roles=d.map(r=>r.role).sort().join(",");
    process.stdout.write(d.length+"|"+roles);
  } catch (e) { process.stdout.write("parse-fail:"+e.message); }
' "$OUT")
file_parse_ok=$(node -e '
  const fs=require("fs");
  const p=require("path");
  const f=p.join(process.argv[1],"pins.jsonl");
  try {
    const lines=fs.readFileSync(f,"utf8").split(/\r?\n/).filter(l=>l.trim().length>0);
    for (const l of lines) JSON.parse(l);
    process.stdout.write("ok:"+lines.length);
  } catch (e) { process.stdout.write("fail:"+e.message); }
' "$CAP")
if [ "$r1" = "0" ] && [ "$r2" = "0" ] && [ "$parse_ok" = "2|implementer,reviewer" ] && [ "$file_parse_ok" = "ok:2" ]; then
  ok "6: concurrent pin-seat on different roles both land; file parses"
else
  bad "6: r1=$r1 r2=$r2 parse_ok=$parse_ok file=$file_parse_ok p1=$(cat "$CAP/p1.err") p2=$(cat "$CAP/p2.err")"
fi

# ── 7: crash atomicity — kill between temp-write and rename; pre-call rows intact ──
reset_pins
pin_cmd implementer 'pre-crash row' >"$OUT" 2>"$ERR"
cp "$CAP/pins.jsonl" "$CAP/pins.pre.jsonl"
node -e '
  const fs = require("fs");
  const store = require(process.argv[1]);
  const pinsFile = process.argv[2];
  const pre = fs.readFileSync(pinsFile, "utf8");
  fs.renameSync = function () { process.exit(42); };
  try {
    store.writeSnapshot(pinsFile, [{
      engine: "crash-engine",
      runner: "agy",
      role: "reviewer",
      effort: "low",
      endpoint: "local",
      reason: "should-not-land",
      operator: "cookys",
    }]);
    process.exit(0);
  } catch (e) {
    process.stderr.write(String(e && e.message || e));
    process.exit(1);
  }
' "$LIB" "$CAP/pins.jsonl" >"$OUT" 2>"$ERR"
crash_ec=$?
pre_bytes=$(cat "$CAP/pins.pre.jsonl")
post_bytes=$(cat "$CAP/pins.jsonl")
still_parses=$(node -e '
  const fs=require("fs");
  try {
    const lines=fs.readFileSync(process.argv[1],"utf8").split(/\r?\n/).filter(l=>l.trim().length>0);
    const rows=lines.map(JSON.parse);
    process.stdout.write(rows.length===1 && rows[0].reason==="pre-crash row" ? "ok" : "bad-shape");
  } catch (e) { process.stdout.write("parse-fail"); }
' "$CAP/pins.jsonl")
if [ "$crash_ec" = "42" ] && [ "$pre_bytes" = "$post_bytes" ] && [ "$still_parses" = "ok" ]; then
  ok "7: crash between temp-write and rename leaves pins.jsonl intact and parseable"
else
  bad "7: crash_ec=$crash_ec still_parses=$still_parses pre_eq_post=$([ "$pre_bytes" = "$post_bytes" ] && echo yes || echo no) err=$(cat "$ERR")"
fi

# ── 8: behavioral proof — pinSeat AND unpinSeat each actually take the write
# lock. A grep over the section's source text passed even when the CODE didn't
# lock, because the section's own COMMENT mentions withWriteLock/writeSnapshot
# (reproduced: removing withWriteLock from unpinSeat left the old grep-based
# test PASSING). Instead: hold $CAP/.lock with a live PID, launch the mutator
# in the background, and assert it is STILL RUNNING a beat later — a mutator
# that skips withWriteLock finishes almost instantly and this fails. Then
# release the lock and confirm the mutator completes and actually applied.
reset_pins
pin_cmd implementer 'seed row' >"$OUT" 2>"$ERR"

# -- pinSeat must block on a live-held lock --
sleep 300 & holder_pid=$!
printf '%s' "$holder_pid" > "$CAP/.lock"
pin_cmd reviewer 'should block on lock' >"$CAP/pin8.out" 2>"$CAP/pin8.err" &
pin_bg_pid=$!
sleep 0.5
if kill -0 "$pin_bg_pid" 2>/dev/null; then pin_still_running=yes; else pin_still_running=no; fi
rm -f "$CAP/.lock"
kill "$holder_pid" 2>/dev/null; wait "$holder_pid" 2>/dev/null
wait "$pin_bg_pid"; pin_ec=$?
pin_landed=$(node -e '
  const fs=require("fs");
  const lines=fs.readFileSync(process.argv[1],"utf8").split(/\r?\n/).filter(l=>l.trim().length>0);
  const rows=lines.map((l)=>JSON.parse(l));
  process.stdout.write(rows.some((r)=>r.role==="reviewer") ? "yes" : "no");
' "$CAP/pins.jsonl")

# -- unpinSeat must block on a live-held lock --
sleep 300 & holder_pid2=$!
printf '%s' "$holder_pid2" > "$CAP/.lock"
node "$CLI" unpin-seat --role implementer --store "$CAP" >"$CAP/unpin8.out" 2>"$CAP/unpin8.err" &
unpin_bg_pid=$!
sleep 0.5
if kill -0 "$unpin_bg_pid" 2>/dev/null; then unpin_still_running=yes; else unpin_still_running=no; fi
rm -f "$CAP/.lock"
kill "$holder_pid2" 2>/dev/null; wait "$holder_pid2" 2>/dev/null
wait "$unpin_bg_pid"; unpin_ec=$?
unpin_landed=$(node -e '
  const fs=require("fs");
  const lines=fs.readFileSync(process.argv[1],"utf8").split(/\r?\n/).filter(l=>l.trim().length>0);
  const rows=lines.map((l)=>JSON.parse(l));
  process.stdout.write(rows.some((r)=>r.role==="implementer") ? "still-there" : "removed");
' "$CAP/pins.jsonl")

if [ "$pin_still_running" = "yes" ] && [ "$pin_ec" = "0" ] && [ "$pin_landed" = "yes" ] \
  && [ "$unpin_still_running" = "yes" ] && [ "$unpin_ec" = "0" ] && [ "$unpin_landed" = "removed" ]; then
  ok "8: pinSeat and unpinSeat each block on a live-held lock (behavioral, not a token grep)"
else
  bad "8: pin_still_running=$pin_still_running pin_ec=$pin_ec pin_landed=$pin_landed unpin_still_running=$unpin_still_running unpin_ec=$unpin_ec unpin_landed=$unpin_landed pin_err=$(cat "$CAP/pin8.err" 2>/dev/null) unpin_err=$(cat "$CAP/unpin8.err" 2>/dev/null)"
fi

# ── 9: unparsable stored row fails LOUD (names the file + 1-based line number)
# instead of being silently discarded. Reproduced: appending garbage then
# pin-seat-ing a different role used to make the garbage line vanish from
# pins.jsonl with nothing reported (readPinRows skipped it; the next
# writeSnapshot persisted only the survivors).
reset_pins
pin_cmd implementer 'valid row' >"$OUT" 2>"$ERR"
printf 'THIS IS NOT JSON {{{\n' >> "$CAP/pins.jsonl"
before_bytes=$(cat "$CAP/pins.jsonl")
line_no=$(wc -l < "$CAP/pins.jsonl" | tr -d ' ')

node "$CLI" pins --store "$CAP" >"$OUT" 2>"$ERR"
pins_ec=$?
pins_names_file=$(grep -qF "$CAP/pins.jsonl" "$ERR" && echo yes || echo no)
pins_names_line=$(grep -q "line $line_no" "$ERR" && echo yes || echo no)
after1=$(cat "$CAP/pins.jsonl")

pin_cmd reviewer 'attempted pin' >"$OUT" 2>"$ERR"
pinseat_ec=$?
pinseat_names_file=$(grep -qF "$CAP/pins.jsonl" "$ERR" && echo yes || echo no)
pinseat_names_line=$(grep -q "line $line_no" "$ERR" && echo yes || echo no)
after2=$(cat "$CAP/pins.jsonl")

node "$CLI" unpin-seat --role implementer --store "$CAP" >"$OUT" 2>"$ERR"
unpinseat_ec=$?
unpinseat_names_file=$(grep -qF "$CAP/pins.jsonl" "$ERR" && echo yes || echo no)
unpinseat_names_line=$(grep -q "line $line_no" "$ERR" && echo yes || echo no)
after3=$(cat "$CAP/pins.jsonl")

if [ "$pins_ec" != "0" ] && [ "$pins_names_file" = "yes" ] && [ "$pins_names_line" = "yes" ] \
  && [ "$pinseat_ec" != "0" ] && [ "$pinseat_names_file" = "yes" ] && [ "$pinseat_names_line" = "yes" ] \
  && [ "$unpinseat_ec" != "0" ] && [ "$unpinseat_names_file" = "yes" ] && [ "$unpinseat_names_line" = "yes" ] \
  && [ "$after1" = "$before_bytes" ] && [ "$after2" = "$before_bytes" ] && [ "$after3" = "$before_bytes" ]; then
  ok "9: unparsable row fails loud on pins/pin-seat/unpin-seat naming file+line; pins.jsonl byte-unchanged"
else
  bad "9: pins_ec=$pins_ec(file=$pins_names_file,line=$pins_names_line) pinseat_ec=$pinseat_ec(file=$pinseat_names_file,line=$pinseat_names_line) unpinseat_ec=$unpinseat_ec(file=$unpinseat_names_file,line=$unpinseat_names_line) err1=$(cat "$ERR")"
fi

qc_pin() {
  local engine="$1" runner="$2" endpoint="$3" reason="$4"
  node "$CLI" pin-seat \
    --engine "$engine" --runner "$runner" --role qc_panel --effort high \
    --endpoint "$endpoint" --reason "$reason" --operator cookys --store "$CAP"
}

# ── 10: two qc_panel pins, different engines → two rows ──
reset_pins
qc_pin glm-a cc-shim @none 'seat a' >"$OUT" 2>"$ERR"
qc_pin glm-b cc-shim @none 'seat b' >"$OUT" 2>"$ERR"
node "$CLI" pins --role qc_panel --store "$CAP" >"$OUT" 2>"$ERR"
count=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.length))' "$OUT")
if [ "$count" = "2" ]; then
  ok "10: two qc_panel engines leave two rows"
else
  bad "10: two qc_panel engines → count=$count out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 11: same engine+runner+endpoint twice → one row, second reason ──
# preservation guard (green at base)
reset_pins
qc_pin glm-a cc-shim @none 'first qc' >"$OUT" 2>"$ERR"
qc_pin glm-a cc-shim @none 'second qc' >"$OUT" 2>"$ERR"
node "$CLI" pins --role qc_panel --store "$CAP" >"$OUT" 2>"$ERR"
count=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.length))' "$OUT")
reason=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d[0]&&d[0].reason))' "$OUT")
if [ "$count" = "1" ] && [ "$reason" = "second qc" ]; then
  ok "11: same qc tuple replacement leaves one row with second reason"
else
  bad "11: count=$count reason=$reason out=$(cat "$OUT")"
fi

# ── 12: same engine+runner at glm and @none → two rows ──
reset_pins
qc_pin glm-a cc-shim glm 'ep glm' >"$OUT" 2>"$ERR"
qc_pin glm-a cc-shim @none 'ep none' >"$OUT" 2>"$ERR"
node "$CLI" pins --role qc_panel --store "$CAP" >"$OUT" 2>"$ERR"
count=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.length))' "$OUT")
if [ "$count" = "2" ]; then
  ok "12: glm vs @none are distinct qc pins"
else
  bad "12: same engine+runner glm vs @none → count=$count out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 13: unpin selector --endpoint glm removes that row only ──
reset_pins
qc_pin glm-a cc-shim glm 'ep glm' >"$OUT" 2>"$ERR"
qc_pin glm-a cc-shim @none 'ep none' >"$OUT" 2>"$ERR"
qc_pin glm-b cc-shim @none 'other eng' >"$OUT" 2>"$ERR"
node "$CLI" unpin-seat --role qc_panel --engine glm-a --runner cc-shim --endpoint glm --store "$CAP" >"$OUT" 2>"$ERR"
ec=$?
removed=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.removed))' "$OUT")
surv=$(node -e '
  const {spawnSync}=require("child_process");
  const r=spawnSync("node",[process.argv[1],"pins","--role","qc_panel","--store",process.argv[2]],{encoding:"utf8"});
  const rows=JSON.parse(r.stdout);
  const keys=rows.map((x)=>`${x.engine}|${x.endpoint===null?"@none":x.endpoint}`).sort().join(",");
  process.stdout.write(keys);
' "$CLI" "$CAP")
if [ "$ec" = "0" ] && [ "$removed" = "1" ] && [ "$surv" = "glm-a|@none,glm-b|@none" ]; then
  ok "13: unpin glm removes that row; @none and other engine survive"
else
  bad "13: ec=$ec removed=$removed surv=$surv out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 13b: omitted --endpoint removes the null-endpoint row only ──
reset_pins
qc_pin glm-a cc-shim glm 'ep glm' >"$OUT" 2>"$ERR"
qc_pin glm-a cc-shim @none 'ep none' >"$OUT" 2>"$ERR"
node "$CLI" unpin-seat --role qc_panel --engine glm-a --runner cc-shim --store "$CAP" >"$OUT" 2>"$ERR"
ec=$?
removed=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.removed))' "$OUT")
surv=$(node -e '
  const {spawnSync}=require("child_process");
  const r=spawnSync("node",[process.argv[1],"pins","--role","qc_panel","--store",process.argv[2]],{encoding:"utf8"});
  const rows=JSON.parse(r.stdout);
  const keys=rows.map((x)=>`${x.engine}|${x.endpoint===null?"@none":x.endpoint}`).sort().join(",");
  process.stdout.write(keys);
' "$CLI" "$CAP")
if [ "$ec" = "0" ] && [ "$removed" = "1" ] && [ "$surv" = "glm-a|glm" ]; then
  ok "13b: omitted --endpoint unpins @none only; glm survives"
else
  bad "13b: ec=$ec removed=$removed surv=$surv out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 14: unpin qc_panel with no selector removes all qc rows ──
reset_pins
qc_pin glm-a cc-shim @none 'a' >"$OUT" 2>"$ERR"
qc_pin glm-b cc-shim @none 'b' >"$OUT" 2>"$ERR"
qc_pin glm-c cc-shim glm 'c' >"$OUT" 2>"$ERR"
node "$CLI" unpin-seat --role qc_panel --store "$CAP" >"$OUT" 2>"$ERR"
ec=$?
removed=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(d.removed))' "$OUT")
if [ "$ec" = "0" ] && [ "$removed" = "3" ]; then
  ok "14: unpin qc_panel without selector reports removed:3"
else
  bad "14: no-selector unpin → ec=$ec removed=$removed out=$(cat "$OUT") err=$(cat "$ERR")"
fi

# ── 15: selector on implementer is refused ──
reset_pins
pin_cmd implementer 'owner ruling' >"$OUT" 2>"$ERR"
node "$CLI" unpin-seat --role implementer --engine x --runner y --store "$CAP" >"$OUT" 2>"$ERR"
ec=$?
if [ "$ec" != "0" ] && grep -q 'apply to --role qc_panel only' "$ERR"; then
  ok "15: selector on implementer names qc_panel-only rule"
else
  bad "15: implementer selector → ec=$ec err=$(cat "$ERR")"
fi

# ── 16: a JSON-valid pin row that fails validatePinRow is refused (names the
# file + line), and a valid row is still accepted.
# RED at 2871a3c3a: FAIL: 16b: ec=0 file=no line=no row=no err= out=[{"engine":"gemini-3.8-flash-low",...,"expires":null},{"engine":"not a token"}]
PIN16_DIR="$(mktemp -d)"
export ENGINE_CAPABILITY_DIR="$PIN16_DIR"
export AUTOPILOT_STRIKE_WRITER=off
pin_cmd() {
  local role="$1" reason="$2"
  shift 2
  node "$CLI" pin-seat \
    --engine gemini-3.8-flash-low \
    --runner agy \
    --role "$role" \
    --effort low \
    --endpoint local \
    --reason "$reason" \
    --operator cookys \
    --store "$ENGINE_CAPABILITY_DIR" \
    "$@"
}
pin_cmd implementer 'valid stored row' >"$OUT" 2>"$ERR"
node "$CLI" pins >"$OUT" 2>"$ERR"
valid_ec=$?
valid_hit=$(grep -q 'implementer' "$OUT" && echo yes || echo no)
if [ "$valid_ec" = "0" ] && [ "$valid_hit" = "yes" ]; then
  ok "16a: valid pin row is still accepted under ENGINE_CAPABILITY_DIR"
else
  bad "16a: valid row ec=$valid_ec hit=$valid_hit out=$(cat "$OUT") err=$(cat "$ERR")"
fi
printf '%s\n' '{"engine":"not a token"}' >> "$ENGINE_CAPABILITY_DIR/pins.jsonl"
bad_line=$(wc -l < "$ENGINE_CAPABILITY_DIR/pins.jsonl" | tr -d ' ')
node "$CLI" pins >"$OUT" 2>"$ERR"
bad_ec=$?
bad_names_file=$(grep -qF "$ENGINE_CAPABILITY_DIR/pins.jsonl" "$ERR" && echo yes || echo no)
bad_names_line=$(grep -q "line $bad_line" "$ERR" && echo yes || echo no)
bad_names_row=$(grep -q "pin row" "$ERR" && echo yes || echo no)
if [ "$bad_ec" != "0" ] && [ "$bad_names_file" = "yes" ] && [ "$bad_names_line" = "yes" ] && [ "$bad_names_row" = "yes" ]; then
  ok "16b: schema-invalid but JSON-valid pin row fails loud naming file, line, and pin row"
else
  bad "16b: ec=$bad_ec file=$bad_names_file line=$bad_names_line row=$bad_names_row err=$(cat "$ERR") out=$(cat "$OUT")"
fi
unset ENGINE_CAPABILITY_DIR AUTOPILOT_STRIKE_WRITER
rm -rf "$PIN16_DIR"

echo "----"
echo "engine-capability-pin harness: $PASS passed, $FAIL failed"
[ "$FAIL" = "0" ]
