#!/usr/bin/env bash
# scripts/tests/ticket-run-refill-trigger.test.sh — S1 of
# project/plans/2026-12-19-lane-pipe-cutover.md (Fleet-Task 01MA5P35TD47ZYS64P6YQDVNYV).
#
# After ticket-run writes a terminal --out (merged/landed, escalated, failed),
# AUTOPILOT_AUTO_REFILL=1 backgrounds one dispatch-refill.sh --target <water-level>
# so the released slot is refilled without waiting for the sweep.
#
# Acceptance:
#   (a) landed (merged) and escalated each trigger exactly one --target call, and
#       census gains one row with started ≤ target − active
#   (b) AUTOPILOT_AUTO_REFILL unset → 0 calls
#   (c) stub rc≠0 does not change ticket-run rc or --out
# Negative control: moving the trigger before the --out write (or deleting it)
# must make this suite red (refill cannot see the released slot / call count 0).
#
# Fixture stubs fleet (prelude) and dispatch-refill (farm SELF_DIR). No real
# ticket, merge, engine, or fleet.
__HERE="$(cd "$(dirname "$0")/../.." && pwd)"
export TEST_NAME="ticket-run-refill-trigger"
SCRIPT="$__HERE/scripts/ticket-run.sh"
. "$__HERE/hooks/tests/lib.sh"
. "$__HERE/hooks/tests/lib/ticket-run-prelude.sh"

# ---- farm: SELF_DIR/dispatch-refill.sh is the stub; every other sibling stays real ----
FARM="$TEST_TMP/farm-scripts"
mkdir -p "$FARM"
cp "$__HERE/scripts/ticket-run.sh" "$FARM/ticket-run.sh"
chmod +x "$FARM/ticket-run.sh"
for _name in "$__HERE/scripts"/*; do
  _base="$(basename "$_name")"
  [ "$_base" = "ticket-run.sh" ] && continue
  [ "$_base" = "dispatch-refill.sh" ] && continue
  ln -s "$_name" "$FARM/$_base"
done
unset _name _base

REFILL_CALLS="$TEST_TMP/refill-calls.log"
REFILL_META="$TEST_TMP/refill-meta.log"
CENSUS="$TEST_TMP/home/state/refill-census.jsonl"
LEASE_DIR="$TEST_TMP/home/state/refill-leases"
mkdir -p "$TEST_TMP/home/state" "$LEASE_DIR"
export AUTOPILOT_STATE_DIR="$TEST_TMP/home/state"
export AUTOPILOT_HOME="$TEST_TMP/home"
export FLEET_SEAT="alpha"
export REFILL_CALLS REFILL_META CENSUS LEASE_DIR
export REFILL_STUB_RC=0
export REFILL_ACTIVE_BEFORE=2

cat > "$FARM/dispatch-refill.sh" <<'STUB'
#!/usr/bin/env bash
# Records argv, snapshots --out terminal at call time, appends one census row.
# started is min(1, max(0, target-active)) after treating a terminal --out as
# the released slot (active_before − 1). A missing or still-running --out means
# the slot is not released: active stays at active_before.
set -u
printf '%s\n' "$*" >> "${REFILL_CALLS:?}"
target=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--target" ]; then target="$a"; fi
  prev="$a"
done
out="${TICKET_RUN_OUT:-}"
term=""
if [ -n "$out" ] && [ -f "$out" ]; then
  term="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(j.terminal||""))}catch{process.stdout.write("")}' "$out" 2>/dev/null || true)"
fi
active_before="${REFILL_ACTIVE_BEFORE:-2}"
active="$active_before"
released=0
case "$term" in
  merged|escalated|impl_failed|needs_fix|red|push_failed|merge_failed|hot_path|hot_judge_failed|live_not_met|blocked|review_head_moved)
    released=1
    if [ "$active" -gt 0 ]; then active=$((active - 1)); fi
    ;;
esac
[ -n "$target" ] || target="${AUTOPILOT_REFILL_PER_SEAT:-8}"
cap=$((target - active))
[ "$cap" -ge 0 ] || cap=0
started=0
if [ "$released" -eq 1 ] && [ "$cap" -ge 1 ]; then started=1; fi
[ "$started" -le "$cap" ] || started="$cap"
mkdir -p "$(dirname "${CENSUS:?}")"
printf '{"at":"%s","seat":"%s","target":%s,"active":%s,"reserved":0,"eligible":1,"cap":%s,"started":%s,"reason":"%s","out_terminal":"%s","released":%s}\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${FLEET_SEAT:-}" "$target" "$active" "$cap" "$started" \
  "$([ "$released" -eq 1 ] && echo slot_released || echo out_not_terminal)" \
  "$term" "$released" >> "$CENSUS"
printf 'terminal=%s released=%s target=%s active=%s started=%s\n' \
  "$term" "$released" "$target" "$active" "$started" >> "${REFILL_META:?}"
exit "${REFILL_STUB_RC:-0}"
STUB
chmod +x "$FARM/dispatch-refill.sh"
SCRIPT="$FARM/ticket-run.sh"

count_lines() { # <file>
  local n=0
  if [ -f "$1" ]; then
    n="$(grep -c . "$1" || true)"
  fi
  printf '%s' "${n:-0}"
}
call_count() { count_lines "$REFILL_CALLS"; }
census_count() { count_lines "$CENSUS"; }
wait_calls() { # <n>
  local want="$1" i=0
  while [ "$i" -lt 50 ]; do
    [ "$(call_count)" -ge "$want" ] && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}
reset_refill() {
  : > "$REFILL_CALLS"
  : > "$REFILL_META"
  : > "$CENSUS"
  export REFILL_STUB_RC=0
}
meta_field() { # <key>
  node -e '
    const fs = require("fs");
    const s = fs.readFileSync(process.argv[1], "utf8");
    const m = s.match(new RegExp(process.argv[2] + "=([^\\s]*)"));
    process.stdout.write(m ? m[1] : "");
  ' "$REFILL_META" "$1"
}
last_census_field() { # <field>
  node -e '
    const fs = require("fs");
    const raw = fs.readFileSync(process.argv[1], "utf8").trim();
    if (!raw) process.exit(0);
    const lines = raw.split("\n").filter(Boolean);
    const j = JSON.parse(lines[lines.length - 1]);
    const v = j[process.argv[2]];
    process.stdout.write(v == null ? "" : String(v));
  ' "$CENSUS" "$1"
}

run_with_refill() { # <repo> <out> [extra env assignments as VAR=val ...]
  local repo="$1" out="$2"; shift 2
  reset_refill
  : > "$FAKE_FLEET_LOG"
  : > "$TEST_TMP/fake-args.txt"
  : > "$TEST_TMP/resolve-calls.log"
  rm -f "$MODE_DIR/review-calls" "$MODE_DIR/review-runners.log" "$TEST_TMP/resolve-review-count"
  (
    cd "$repo" || exit 99
    env "$@" \
      AUTOPILOT_STATE_DIR="$AUTOPILOT_STATE_DIR" \
      AUTOPILOT_HOME="$AUTOPILOT_HOME" \
      FLEET_SEAT="$FLEET_SEAT" \
      TICKET_RUN_OUT="$out" \
      REFILL_CALLS="$REFILL_CALLS" \
      REFILL_META="$REFILL_META" \
      CENSUS="$CENSUS" \
      LEASE_DIR="$LEASE_DIR" \
      REFILL_STUB_RC="${REFILL_STUB_RC:-0}" \
      REFILL_ACTIVE_BEFORE="${REFILL_ACTIVE_BEFORE:-2}" \
      FLEET_BIN="$FAKE_FLEET" \
      TICKET_RUN_RESOLVE_DISPATCH="$FAKE_RESOLVE" \
      TICKET_RUN_HETERO="$FAKE_HETERO" \
      TICKET_RUN_REVIEW="$FAKE_REVIEW" \
      TICKET_RUN_SUITES="$FAKE_SUITES" \
      TICKET_RUN_PINS_JSON_BIN="$FAKE_PINS_JSON" \
      TICKET_RUN_FAKE_MODE_DIR="$MODE_DIR" \
      TICKET_RUN_FAKE_ARGS_FILE="$TEST_TMP/fake-args.txt" \
      TICKET_RUN_REPO="$repo" \
      TICKET_RUN_BRANCH="feat/ticket" \
      TICKET_RUN_FLEET="$FLEET_ID" \
      bash "$SCRIPT" --brief "$BRIEF" --fleet-task "$FLEET_ID" --branch feat/ticket \
        --repo-root "$repo" --out "$out" --no-push
  ) >"$TEST_TMP/ticket-run.out" 2>"$TEST_TMP/ticket-run.err"
  TICKET_RC=$?
  TICKET_OUT="$(cat "$TEST_TMP/ticket-run.out")"
  TICKET_ERR="$(cat "$TEST_TMP/ticket-run.err")"
}

assert_census_started_le_cap() { # <label>
  local started target active cap
  started="$(last_census_field started)"
  target="$(last_census_field target)"
  active="$(last_census_field active)"
  cap=$((target - active))
  if [ -n "$started" ] && [ -n "$target" ] && [ -n "$active" ] && [ "$started" -le "$cap" ]; then
    assert_eq "1" "1" "$1: census started≤target−active (started=$started target=$target active=$active)"
  else
    fail "$1: census started≤target−active (started=$started target=$target active=$active)"
  fi
}

# ---- (a) landed/merged: exactly one --target call, census +1, started ≤ target−active ----
make_repo refill_merged
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE="$TEST_TMP/state-merged.json"
run_with_refill "$WORK" "$STATE" AUTOPILOT_AUTO_REFILL=1 AUTOPILOT_REFILL_PER_SEAT=2
assert_eq "$TICKET_RC" "0" "merged exits 0"
assert_eq "$(jfield "$(cat "$STATE")" terminal)" "merged" "landed/--out terminal merged"
wait_calls 1 || true
assert_eq "$(call_count)" "1" "merged: exactly one dispatch-refill call"
assert_contains "$(cat "$REFILL_CALLS" 2>/dev/null)" "--target 2" "merged: the call carries --target <water-level>"
assert_contains "$(cat "$REFILL_CALLS" 2>/dev/null)" "--seat alpha" "merged: the call carries --seat"
assert_eq "$(meta_field terminal)" "merged" "merged: refill saw the terminal --out (slot released)"
assert_eq "$(census_count)" "1" "merged: census gained one row"
assert_eq "$(last_census_field released)" "1" "merged: census records the released slot"
assert_census_started_le_cap "merged"

# ---- (a) escalated: exactly one --target call ----
make_repo refill_escalated
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'fix\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_ESC="$TEST_TMP/state-escalated.json"
run_with_refill "$WORK" "$STATE_ESC" AUTOPILOT_AUTO_REFILL=1 AUTOPILOT_REFILL_PER_SEAT=2
assert_eq "$TICKET_RC" "3" "escalated exits 3"
assert_eq "$(jfield "$(cat "$STATE_ESC")" terminal)" "escalated" "terminal escalated"
wait_calls 1 || true
assert_eq "$(call_count)" "1" "escalated: exactly one dispatch-refill call"
assert_contains "$(cat "$REFILL_CALLS" 2>/dev/null)" "--target 2" "escalated: the call carries --target <water-level>"
assert_eq "$(meta_field terminal)" "escalated" "escalated: refill saw the terminal --out (slot released)"
assert_eq "$(census_count)" "1" "escalated: census gained one row"
assert_census_started_le_cap "escalated"

# ---- (a2) AUTOPILOT_REFILL_PER_SEAT unset -> the trigger passes --target 100000, not 8 ----
make_repo refill_unset_target
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_UNSET="$TEST_TMP/state-unset-target.json"
run_with_refill "$WORK" "$STATE_UNSET" AUTOPILOT_AUTO_REFILL=1 AUTOPILOT_REFILL_PER_SEAT=
assert_eq "$TICKET_RC" "0" "unset PER_SEAT exits 0"
wait_calls 1 || true
assert_eq "$(call_count)" "1" "unset PER_SEAT: exactly one dispatch-refill call"
assert_contains "$(cat "$REFILL_CALLS" 2>/dev/null)" "--target 100000" "unset PER_SEAT: the call carries --target 100000, not a binding 8"

# ---- (a3) dispatch-hetero's own finished-row trigger, same unset env -> --target 100000 ----
# The block reaches dispatch-refill.sh only through $SELF_DIR, so it is lifted out of the real
# script and run against a stub directory.
HET_DIR="$TEST_TMP/hetero-trigger"; mkdir -p "$HET_DIR"
printf '#!/usr/bin/env bash\necho "$*" >> "%s"\n' "$HET_DIR/calls" > "$HET_DIR/dispatch-refill.sh"
awk '/^  if \[ "\$\{AUTOPILOT_AUTO_REFILL:-0\}" = "1" \]/{on=1} on{print} on && /^  fi$/{exit}' \
  "$(dirname "$0")/../dispatch-hetero.sh" > "$HET_DIR/block.sh"
env -u AUTOPILOT_REFILL_PER_SEAT AUTOPILOT_AUTO_REFILL=1 FLEET_ADDRESS=alpha IDENTITY_REPO_ROOT="$TEST_TMP" SELF_DIR="$HET_DIR" \
  bash -c '. "$SELF_DIR/block.sh"; sleep 0.1' >/dev/null 2>&1
for _ in $(seq 1 50); do [ -s "$HET_DIR/calls" ] && break; sleep 0.1; done
assert_contains "$(cat "$HET_DIR/calls" 2>/dev/null)" "--target 100000" "hetero trigger, unset PER_SEAT: --target 100000, not a binding 8"

# ---- (b) AUTOPILOT_AUTO_REFILL unset → 0 calls ----
make_repo refill_off
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_OFF="$TEST_TMP/state-off.json"
run_with_refill "$WORK" "$STATE_OFF" AUTOPILOT_REFILL_PER_SEAT=2
assert_eq "$TICKET_RC" "0" "unset AUTO_REFILL: merged still exits 0"
sleep 0.4
assert_eq "$(call_count)" "0" "AUTOPILOT_AUTO_REFILL unset: 0 dispatch-refill calls"
assert_eq "$(census_count)" "0" "AUTOPILOT_AUTO_REFILL unset: census unchanged"

# ---- (c) stub rc≠0 does not change ticket-run rc or --out ----
make_repo refill_failstub
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_OK="$TEST_TMP/state-baseline.json"
run_with_refill "$WORK" "$STATE_OK" AUTOPILOT_REFILL_PER_SEAT=2
BASE_RC="$TICKET_RC"
BASE_TERM="$(jfield "$(cat "$STATE_OK")" terminal)"
BASE_TASK="$(jfield "$(cat "$STATE_OK")" task)"
make_repo refill_failstub2
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_FAIL="$TEST_TMP/state-failstub.json"
run_with_refill "$WORK" "$STATE_FAIL" AUTOPILOT_AUTO_REFILL=1 AUTOPILOT_REFILL_PER_SEAT=2 REFILL_STUB_RC=7
wait_calls 1 || true
assert_eq "$(call_count)" "1" "failing stub still received the --target call"
assert_eq "$TICKET_RC" "$BASE_RC" "stub rc≠0: ticket-run rc unchanged"
assert_eq "$(jfield "$(cat "$STATE_FAIL")" terminal)" "$BASE_TERM" "stub rc≠0: --out terminal unchanged"
assert_eq "$(jfield "$(cat "$STATE_FAIL")" task)" "$BASE_TASK" "stub rc≠0: --out task unchanged"
assert_eq "$(jfield "$(cat "$STATE_FAIL")" terminal)" "merged" "stub rc≠0: --out still merged"

# ---- negative control: trigger moved before --out write must go red ----
MUT="$TEST_TMP/mut-before-out"
mkdir -p "$MUT"
cp "$FARM/ticket-run.sh" "$MUT/ticket-run.sh"
for _name in "$FARM"/*; do
  _base="$(basename "$_name")"
  [ "$_base" = "ticket-run.sh" ] && continue
  ln -s "$_name" "$MUT/$_base"
done
unset _name _base
python3 - "$MUT/ticket-run.sh" <<'PY'
import pathlib, re, sys
p = pathlib.Path(sys.argv[1])
s = p.read_text()
pat = re.compile(
    r'  write_state "\$terminal" "\$extra"\n'
    r'  cat "\$STATE_TMP"\n'
    r'(?:  .*\n)*?'
    r'  exit "\$rc"\n'
)
m = pat.search(s)
if not m:
    sys.stderr.write("negative-control: finish() tail not found\n")
    sys.exit(2)
tail = m.group(0)
tail_wo = re.sub(r'  trigger_refill_after_terminal \|\| true\n', '', tail)
tail_wo = re.sub(r'  # Slot release is visible only after the terminal --out is on disk\..*\n', '', tail_wo)
tail_wo = re.sub(r'  # a refill failure must not rewrite rc or the state file\.\n', '', tail_wo)
new = '  trigger_refill_after_terminal || true\n' + tail_wo
if 'trigger_refill_after_terminal()' not in s:
    sys.stderr.write("negative-control: trigger helper missing; cannot relocate\n")
    sys.exit(2)
p.write_text(s[:m.start()] + new + s[m.end():])
PY
MUT_PY=$?
assert_eq "$MUT_PY" "0" "negative control: mutant rewrite succeeded"
chmod +x "$MUT/ticket-run.sh"
SCRIPT="$MUT/ticket-run.sh"
make_repo refill_neg
printf 'committed\n' > "$MODE_DIR/hetero"
printf 'ship\n' > "$MODE_DIR/review"
printf 'pass\n' > "$MODE_DIR/suites"
STATE_NEG="$TEST_TMP/state-neg.json"
run_with_refill "$WORK" "$STATE_NEG" AUTOPILOT_AUTO_REFILL=1 AUTOPILOT_REFILL_PER_SEAT=2
wait_calls 1 || true
NEG_TERM="$(meta_field terminal)"
NEG_RELEASED="$(meta_field released)"
# Positive contract: one call AND refill saw terminal merged. The pre-write
# mutant must still call once, but --out is not yet terminal (running / absent),
# so the released slot is invisible.
assert_eq "$(call_count)" "1" "negative control: pre-write mutant still calls refill once"
assert_neq "$NEG_TERM" "merged" "negative control: pre-write refill must not see terminal merged"
assert_eq "${NEG_RELEASED:-0}" "0" "negative control: pre-write refill cannot see the released slot"
echo "RED-OK negative control: mutant calls=$(call_count) term=${NEG_TERM:-<none>} released=${NEG_RELEASED:-<none>}"

SCRIPT="$FARM/ticket-run.sh"
finalize_test
