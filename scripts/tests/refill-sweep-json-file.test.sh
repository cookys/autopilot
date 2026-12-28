#!/usr/bin/env bash
# refill-sweep JSON consumers read a run-scoped file instead of a stdin pipe.
# A node abort (exit 134 + glibc text) is retried once; a recovered round keeps
# the real counts and does not leak the glibc line. Negative control: the same
# shim against a copy with retry stripped must go red.
# Fleet-Task: 01MA8HYZGPG01RVYYJ25502X8A
. "$(dirname "$0")/../../hooks/tests/lib.sh"

SCRIPT="${REFILL_SWEEP_TEST_SCRIPT:-$REPO_ROOT/scripts/refill-sweep.sh}"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
export AUTOPILOT_REFILL_PER_SEAT=8 AUTOPILOT_REFILL_MACHINE_CAP=92
export FAKE_DIR="$TEST_TMP/fleet" FAKE_CALLS="$TEST_TMP/calls"
export AUTOPILOT_REFILL_DISPATCH_RUN_DIRS="$TEST_TMP/runs-empty"
mkdir -p "$AUTOPILOT_REFILL_DISPATCH_RUN_DIRS" "$FAKE_DIR" "$HOME" "$AUTOPILOT_STATE_DIR" "$TEST_TMP/bin"

REAL_NODE="$(command -v node)"
[ -n "$REAL_NODE" ] && [ -x "$REAL_NODE" ] || fail 'real node is on PATH before the shim'

cat > "$FAKE_DIR/board.js" <<'BOARD'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.FAKE_DIR + '/board', 'utf8'));
BOARD
export REFILL_SWEEP_BOARD_JS="$FAKE_DIR/board.js"
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$FAKE_DIR/board"

cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
case "$1 $2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') printf '\n' ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') cat "$FAKE_DIR/queue" ;;
  *) exit 1 ;;
esac
FLEET
chmod +x "$FAKE_DIR/fleet"
export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"

cat > "$FAKE_DIR/refill" <<'REFILL'
#!/usr/bin/env bash
echo 'refill: none'
REFILL
chmod +x "$FAKE_DIR/refill"
export REFILL_SWEEP_REFILL_SH="$FAKE_DIR/refill"
cat > "$FAKE_DIR/check.js" <<'CHECK'
process.exit(0);
CHECK
export REFILL_SWEEP_CHECK_MERGED_JS="$FAKE_DIR/check.js"

# One running ticket (state_running) and one startable open ticket. The running row carries a
# fresh last_progress_at: since the in-flight rework a state label alone is not a live run.
NOW_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s\n' "[{\"task_id\":\"01RRRRRRRRRRRRRRRRRRRRRRRR\",\"state\":\"running\",\"title\":\"busy\",\"refill_ok\":true,\"last_progress_at\":\"$NOW_ISO\"},{\"task_id\":\"01AAAAAAAAAAAAAAAAAAAAAAAA\",\"state\":\"open\",\"priority\":\"P1\",\"title\":\"first\",\"refill_ok\":true}]" > "$FAKE_DIR/queue"
printf 'alpha\t%s\n' "$REPO_ROOT" > "$AUTOPILOT_STATE_DIR/refill-sweep-seats.tsv"

# Shim: the first node -e whose program extracts running state ids exits 134
# and prints the glibc abort line; every later call (and every other node) is
# the real binary. NODE_SHIM_ALWAYS=1 keeps aborting that program.
NODE_SHIM_COUNT="$TEST_TMP/node-shim-count"
printf '0\n' > "$NODE_SHIM_COUNT"
cat > "$TEST_TMP/bin/node" <<SHIM
#!/usr/bin/env bash
real='$REAL_NODE'
count_file='$NODE_SHIM_COUNT'
always="\${NODE_SHIM_ALWAYS:-0}"
is_state_ids=0
prev=""
for arg in "\$@"; do
  if [ "\$prev" = "-e" ]; then
    case "\$arg" in
      *'state === "running"'*|*"state === 'running'"*) is_state_ids=1 ;;
    esac
  fi
  prev="\$arg"
done
if [ "\$is_state_ids" -eq 1 ]; then
  n=\$(cat "\$count_file" 2>/dev/null || printf '0')
  n=\$((n + 1))
  printf '%s\n' "\$n" > "\$count_file"
  if [ "\$always" = "1" ] || [ "\$n" -eq 1 ]; then
    printf 'free(): invalid next size (normal)\n' >&2
    exit 134
  fi
fi
exec "\$real" "\$@"
SHIM
chmod +x "$TEST_TMP/bin/node"
export PATH="$TEST_TMP/bin:$PATH"

reset_shim() {
  printf '0\n' > "$NODE_SHIM_COUNT"
  unset NODE_SHIM_ALWAYS || true
}

run_sweep() { # <script> <stderr-file>
  bash "$1" --repo-root "$REPO_ROOT" --seat alpha --dry-run --json 2>"$2"
}

glibc_leaked() { # <stdout> <stderr-file>
  local blob="$1"$'\n'"$(cat "$2" 2>/dev/null)"
  case "$blob" in
    *'free(): invalid next size'*|*'double free or corruption'*|*'Aborted (core dumped)'*) return 0 ;;
  esac
  return 1
}

# ---- retry once: first state_ids abort recovers --------------------------------
reset_shim
out="$(run_sweep "$SCRIPT" "$TEST_TMP/retry-stderr")"
rc=$?
assert_eq "$rc" '0' 'retry: sweep exits 0 after one node abort'
assert_contains "$out" '"startable":1' 'retry: the open ticket stays startable'
assert_contains "$out" '"title":"first"' 'retry: the candidate title is intact'
assert_contains "$out" '"state_running":1' 'retry: the running ticket is still counted'
assert_not_contains "$out" 'live_error' 'retry: a recovered abort is not recorded as live_error'
if glibc_leaked "$out" "$TEST_TMP/retry-stderr"; then
  fail 'retry: glibc abort text leaked into sweep output'
fi
assert_eq "$(cat "$NODE_SHIM_COUNT")" '2' 'retry: state_ids node ran twice (abort, then success)'

# ---- persistent abort: record live_error, never a silent empty set --------------
reset_shim
export NODE_SHIM_ALWAYS=1
out="$(run_sweep "$SCRIPT" "$TEST_TMP/persist-stderr")"
rc=$?
assert_eq "$rc" '0' 'persist: one seat failure still lets the sweep finish'
assert_contains "$out" 'live_error' 'persist: the row names the failed node read'
assert_contains "$out" 'free(): invalid next size (normal)' 'persist: live_error carries the crash line'
assert_contains "$out" 'rc=134' 'persist: live_error carries abort rc 134'
assert_not_contains "$out" '"state_running":1' 'persist: a crashed state_ids read is not treated as a counted empty success'
# Raw abort text may appear inside the recorded live_error line; it must not
# appear as an unrecorded glibc dump on stdout beside a healthy-looking row.
assert_contains "$(cat "$TEST_TMP/persist-stderr" 2>/dev/null)" 'rc=134' 'persist: the recorded diagnostic reaches stderr once'

# ---- negative control: strip retry, the success assertions go red --------------
reset_shim
MUT="$REPO_ROOT/scripts/.refill-sweep-nretry.$$.sh"
# Drop the single retry arm, leaving the then-branch no-op so the mutant stays
# valid Bash. File reads may stay; without retry the first state_ids abort is
# the last attempt, so the recovered-round assertions fail.
awk '
  BEGIN { skip=0 }
  /# REFILL_NODE_RETRY_BEGIN/ { skip=1; print "    :"; next }
  /# REFILL_NODE_RETRY_END/ { skip=0; next }
  skip==0 { print }
' "$SCRIPT" > "$MUT"
chmod +x "$MUT"
bash -n "$MUT" || fail 'negative control: retry-stripped mutant is not valid Bash'
# Mutant must still be a runnable sweep (SELF_DIR beside the real script).
mut_out="$(run_sweep "$MUT" "$TEST_TMP/mut-stderr")"
mut_rc=$?
assert_eq "$(cat "$NODE_SHIM_COUNT")" '1' 'negative control: retry stripped, state_ids node ran once'
mut_green=1
[ "$mut_rc" -eq 0 ] || mut_green=0
printf '%s' "$mut_out" | grep -Fq '"startable":1' || mut_green=0
printf '%s' "$mut_out" | grep -Fq '"state_running":1' || mut_green=0
printf '%s' "$mut_out" | grep -Fq 'live_error' && mut_green=0
if glibc_leaked "$mut_out" "$TEST_TMP/mut-stderr"; then mut_green=0; fi
rm -f "$MUT"
if [ "$mut_green" -eq 1 ]; then
  fail 'negative control: retry stripped, recovered-round assertions stayed green'
fi

finalize_test
