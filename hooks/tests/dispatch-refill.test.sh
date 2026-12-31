#!/usr/bin/env bash
# dispatch-refill.test.sh — unit tests for scripts/dispatch-refill.sh.
#   3. both digest-slots held → `refill: slots full`, nothing dispatched
#   4. --dry-run → nothing dispatched, claims released
#   7. negative control (claim-leak): a failed mktemp exits 1 but releases BOTH holds, and the
#      slot acquire carries --ttl so an abandoned slot expires instead of cutting the cap.
#   8. negative control (unshipped-claim): the fake fleet answers the SHIPPED `lock` family only
#      (no `claim` subcommand, as the real CLI is) — a `claim` call must be a loud error, never
#      a silent `refill: none` / `refill: slots full`.
#   9. negative control (merged-check-timeout): the merged-check carries `timeout N` (N read from
#      candidate_is_startable, never a literal), so a wedged check cannot hang refill; the green
#      reading must sit in [N, N+2] and a mutant without the timeout is RED — refill never finishes.
#  10. negative control (detach-disarm-leaks): a failed detach (runs dir not creatable, or the
#      dispatch log not openable) exits 1 WITH both holds released — never `refill: dispatched`
#      with the holds leaked to the TTL. A mutant that disarms the trap unconditionally is RED.
#  11. negative control (lock-timeout-as-busy): a hung `lock acquire` killed by the script's own
#      `timeout 10` (rc 124) must be a hard error (exit 1, nothing dispatched) — never `refill:
#      slots full` (exit 0), which silently stops auto-refill. The CLI's `fleet lock` banner
#      precedes the hub call, so a mutant that greps the banner before checking rc reads the
#      timeout as busy — RED.
#  12. a non-held lock error (hub unreachable, no `held` refusal) is a hard error, never `slots full`.
#  13. criterion 2 (dispatch side): the pinned ticket's OWN show row decides eligibility — a
#      typed-wait pin or a pin in a state OTHER than open/queued is refused non-zero with no claim
#      taken; a mutant that drops both checks dispatches the waiting ticket — RED before GREEN.
#  14. a pinned ticket the hub parks in `queued` IS refillable (the hub's freshly dispatched seats
#      land in queued; refusing it failed every pinned fleet seat), while `done` stays refused.
#  15. a pinned ticket the seat ALREADY ACCEPTED (task_accepted / running) IS refillable — the
#      seat's own ticket must be refillable by the seat itself (fleet 01MA5AK0K3HWX02JVDS3B8V4NF)
#      — while a LIVE dispatch holding the ticket is still refused (held ticket lock: non-zero;
#      live admission lease: blocked, exit 0).
#  10c. a child that exits non-zero inside the detach window reports its rc AND the tail of its
#      dispatch log verbatim — the real reason is never masked by a generic "log not started".
#  16. negative control (false-cleanup-reason): early exits leave no dispatch-refill-lockerr-* /
#      dispatch-refill-brief-* scratch. slots-full and lock-unusable used to leak the lockerr
#      capture (created before the claim trap); a runs-dir mkdir failure used to leak the brief
#      (created before fg_cleanup / the wrapper trap). Shown RED before GREEN.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"

# ---- case 3: both slots held → slots full, nothing dispatched ------------------------------------------
setup_fleet
printf 'full\n' > "$FLEET_MODE_DIR/slots"
out="$(run_refill_stdout)"; rc=$?
assert_eq "$rc" "0" "case3: exit 0"
assert_eq "$out" "refill: slots full" "case3: prints slots full"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case3: ticket-run not called"

# ---- case 4: --dry-run dispatches nothing and releases --------------------------------------------------
setup_fleet
out="$(run_refill --dry-run)"; rc=$?
assert_eq "$rc" "0" "case4: exit 0"
assert_contains "$out" "dry-run" "case4: says dry-run"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case4: ticket-run not called"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest-slot:1" "case4: slot released"
assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest:$ID_B" "case4: ticket claim released"

# ---- case 7 (negative control): a failed mktemp releases both holds -----------------------------------
# The slot and the ticket are held BEFORE the brief's mktemp runs. If that exit leaks them, one
# abandoned slot permanently cuts the cap of 2 (two leaks and every later refill says slots full).
# Shown RED before GREEN.
setup_fleet
NOMKTEMP_DIR="$TEST_TMP/nomktemp-bin"; mkdir -p "$NOMKTEMP_DIR"
# Fail ONLY the brief's mktemp (the one that must not leak a hold), not the script's earlier
# lock-error scratch file: a shim that broke every mktemp would stop the script before it ever
# takes a hold, and the leak this case pins would never be exercised.
printf '#!/bin/sh\ncase "$*" in *dispatch-refill-brief-*) exit 1 ;; esac\nexec /bin/mktemp "$@"\n' > "$NOMKTEMP_DIR/mktemp"
chmod +x "$NOMKTEMP_DIR/mktemp"
out="$(PATH="$NOMKTEMP_DIR:$PATH" bash -c 'bash "'"$SCRIPT"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' 2>&1)"; rc=$?
assert_eq "$rc" "1" "case7: mktemp failure exits 1"
assert_contains "$out" "mktemp failed" "case7: says mktemp failed"
args7="$(cat "$FLEET_ARGS_FILE")"
# The holds were already taken when the brief's mktemp failed: both must be released.
assert_contains "$args7" "lock acquire digest-slot:1 --ttl" "case7: the slot acquire carries --ttl"
assert_contains "$args7" "lock release digest-slot:1" "case7: GREEN — the slot is released on that exit"
assert_contains "$args7" "lock release digest:$ID_B" "case7: GREEN — the ticket hold is released too"

# RED: a mutant without the EXIT trap exits 1 with both holds still taken.
MUTANT7_DIR="$TEST_TMP/mutant7-scripts"; mkdir -p "$MUTANT7_DIR"
sed 's|^trap release_all_claims EXIT$|:                              # MUTANT: no EXIT trap|' "$SCRIPT" > "$MUTANT7_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT7_DIR/dispatch-refill.sh"; then
  fail "case7: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT7_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT7_DIR/lib"
  setup_fleet
  out7m="$(PATH="$NOMKTEMP_DIR:$PATH" bash -c 'bash "'"$MUTANT7_DIR/dispatch-refill.sh"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' 2>&1)"; rc7m=$?
  assert_eq "$rc7m" "1" "case7: RED — the mutant also exits 1"
  args7m="$(cat "$FLEET_ARGS_FILE")"
  assert_contains "$args7m" "lock acquire digest-slot:1" "case7: RED — the mutant took the slot"
  assert_not_contains "$args7m" "lock release digest-slot:1" "case7: RED — the mutant LEAKED the slot"
  assert_not_contains "$args7m" "lock release digest:$ID_B" "case7: RED — the mutant LEAKED the ticket hold"
  # GREEN: the real script, same failing mktemp, releases both.
  setup_fleet
  bash -c 'PATH="'"$NOMKTEMP_DIR"':$PATH" bash "'"$SCRIPT"'" --seat "ns/courier/test--claude" --repo-root "'"$WORK"'"' >/dev/null 2>&1
  assert_contains "$(cat "$FLEET_ARGS_FILE")" "lock release digest-slot:1" "case7: GREEN — the real script released the slot"
fi

# ---- case 8 (negative control): a `fleet claim` call is a loud error, never a quiet no-op --------------
# The rule this pins: the script must call the SHIPPED `lock` family. Two halves.
#
# 8a. A CLI that ships `lock` → the real script succeeds through the lock family, and never
#     calls the unshipped `claim`. (The stub above has no `claim` subcommand, so a stray call
#     would be an unknown-command error.)
setup_fleet
out8="$(run_refill)"; rc8=$?
assert_eq "$rc8" "0" "case8a: exit 0 through the shipped lock family"
assert_contains "$out8" "refill: dispatched" "case8a: dispatched"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" " claim " "case8a: no unshipped \`fleet claim\` call"

# 8b. A CLI whose `lock` family is missing (older CLI: no `lock` subcommand at all) must be a
#     non-zero error, never `refill: slots full` / `refill: none` — reading a broken lock as
#     "busy" is what made auto-refill a silent no-op the finish hook kept re-spawning.
NO_LOCK_BIN="$TEST_TMP/nolock-bin"; mkdir -p "$NO_LOCK_BIN"
# Everything the script reads works (queue, show, comment); only the `lock` family is missing.
printf '%s\n' '#!/usr/bin/env bash' \
  'printf "%s\\n" "$*" >> "$FLEET_ARGS_FILE"' \
  'mode() { cat "$FLEET_MODE_DIR/$1" 2>/dev/null; }' \
  'case "$1 ${2:-}" in' \
  '  "task list") printf "unknown flag\\n" >&2; exit 2 ;;' \
  '  "tasks --assignee") mode queue; exit 0 ;;' \
  '  "task show") mode show_body; exit 0 ;;' \
  '  "task approvals") printf "%s\\n" "{\"approvals\":[]}"; exit 0 ;;' \
  '  "task comment") exit 0 ;;' \
  '  "lock"*) printf "fleet — courier CLI\\n\\nUSAGE:\\n" >&2; exit 1 ;;' \
  '  "claim"*) printf "fleet — courier CLI\\n\\nUSAGE:\\n" >&2; exit 1 ;;' \
  '  *) exit 1 ;;' \
  'esac' > "$NO_LOCK_BIN/fleet"
chmod +x "$NO_LOCK_BIN/fleet"
setup_fleet
AUTOPILOT_FLEET_BIN="$NO_LOCK_BIN/fleet" out_nolock="$(run_refill)"; rc_nolock=$?
assert_neq "$rc_nolock" "0" "case8b: GREEN — a CLI without \`lock\` is a non-zero error"
assert_not_contains "$out_nolock" "refill: slots full" "case8b: never prints slots full on a broken lock"
assert_not_contains "$out_nolock" "refill: none" "case8b: never prints none on a broken lock"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case8b: nothing dispatched on a broken lock"
unset AUTOPILOT_FLEET_BIN
export AUTOPILOT_FLEET_BIN="$FLEET_STUB_DIR/fleet"

# 8c. The rule this pins, stated as the mutation it defends: reverting to `fleet claim` must
#     NOT be able to reach a dispatch or a quiet success. On the stub (which ships `lock` but
#     not `claim`) the reverted script fails loudly; on the no-`lock` CLI it also fails loudly.
#     Either way it never prints `refill: dispatched` and never exits 0 quietly.
MUTANT8_DIR="$TEST_TMP/mutant8-scripts"; mkdir -p "$MUTANT8_DIR"
sed 's|timeout 10 "\$FLEET" lock acquire "\$1" --ttl "\$2"|timeout 10 "$FLEET" claim "$1" --ttl "$2"|' "$SCRIPT" > "$MUTANT8_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT8_DIR/dispatch-refill.sh"; then
  fail "case8: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT8_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT8_DIR/lib"
  # On the CLI that ships `lock` but not `claim`:
  setup_fleet
  out8m="$(AUTOPILOT_FLEET_BIN="$FLEET_STUB_DIR/fleet" bash "$MUTANT8_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc8m=$?
  assert_not_contains "$out8m" "refill: dispatched" "case8c: the claim-mutant never dispatches"
  assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case8c: nothing dispatched by the claim-mutant"
  assert_neq "$rc8m" "0" "case8c: GREEN — reverting to \`fleet claim\` fails non-zero, not quietly"
  # And the real script on that same CLI does dispatch: the lock family is what works.
  setup_fleet
  out8g="$(run_refill)"; assert_contains "$out8g" "refill: dispatched" "case8c: GREEN — the real script dispatches via \`lock\`"
fi

# ---- case 9 (negative control): the merged-check carries a timeout -------------------------------------
# A wedged git (index lock, wedged fs) inside check-fleet-task-merged.js must NOT hang refill: on
# the claim walk a hang would pin a held digest-slot until the process dies. The timeout bounds
# every candidate check; a candidate that does not answer in time is skipped, exactly like a
# checker failure (fail closed). The hang stub outlasts both bounds, so WITHOUT the timeout the pick
# loop never finishes — the mutant run below can never print `refill: none`. Shown RED before GREEN.
# The GREEN queue is ONE unmerged ticket on purpose: the timeout is proven by the mutant's death
# (124 at the outer kill below N) and by the green run finishing bounded; counting checker calls in
# the fixture queue would make the timing assertion depend on the candidate count.
# The bound N is READ from the script (candidate_is_startable's `timeout N`), never pinned as a
# literal: `$SECONDS` around `timeout N` is N or N+1, so a hardcoded green value reddens a
# correct script. The mutant's outer kill sits BELOW N (a killed-at-kill run proves the mutant
# was still stuck inside the check); the green run's outer timeout sits ABOVE N+2.
# RED: a mutant with the timeout stripped from candidate_is_startable never finishes.
N9="$(sed -n 's|^  timeout \([0-9]\{1,\}\) node "\$CHECK_MERGED_JS".*|\1|p' "$SCRIPT" | head -n 1)"
case "$N9" in ''|*[!0-9]*) fail "case9: could not read the merged-check timeout N from $SCRIPT"; N9=20 ;; esac
# Scale only the two expected inner calls. Outer guards and unrelated commands pass through.
export REFILL_REAL_TIMEOUT="$(command -v timeout)" REFILL_MERGED_SECONDS="$N9"
export REFILL_TEST_SECONDS="${REFILL_TEST_SECONDS:-2}"
cat > "$GIT_STUB_DIR/timeout" <<'EOF'
#!/usr/bin/env bash
if [[ $1 == "$REFILL_MERGED_SECONDS" && $2 == node && $3 == */check-fleet-task-merged.js ]] ||
   [[ $1 == 10 && $2 == "$AUTOPILOT_FLEET_BIN" && $3 == lock && $4 == acquire ]]; then
  shift
  set -- "$REFILL_TEST_SECONDS" "$@"
fi
exec "$REFILL_REAL_TIMEOUT" "$@"
EOF
chmod +x "$GIT_STUB_DIR/timeout"
N9=$REFILL_TEST_SECONDS
KILL9=$((N9 - 1))
OUTER9=$((N9 + 5))    # the green run's outer timeout: above N+2, so a correct script is never killed
MUTANT9_DIR="$TEST_TMP/mutant9-scripts"; mkdir -p "$MUTANT9_DIR"
sed 's|timeout '"$REFILL_MERGED_SECONDS"' node "\$CHECK_MERGED_JS"|node "$CHECK_MERGED_JS"|' "$SCRIPT" > "$MUTANT9_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT9_DIR/dispatch-refill.sh"; then
  fail "case9: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT9_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT9_DIR/lib"
  # The mutant would outlast KILL9; bound it from the outside at KILL9 (< N, so a killed-at-
  # KILL9 run proves the mutant was still stuck inside the check).
  # The queue is ONE unmerged ticket on purpose: the mutant dies on the FIRST checker call either
  # way, but the GREEN run must stay bounded by exactly ONE timeout (N seconds) — with the fixture
  # queue the pick phase hangs the checker twice (ID_A, then ID_B) and the wall time would
  # depend on the candidate count, a fixture detail rather than the fix.
  setup_fleet
  printf '[\n{"task_id":"%s","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"second priority","refill_ok":true}\n]\n' "$ID_B" > "$FLEET_MODE_DIR/queue"
  printf 'hang\n' > "$FLEET_MODE_DIR/git_mode"
  out9m="$(PATH="$GIT_STUB_DIR:$PATH" timeout "$KILL9" bash "$MUTANT9_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc9m=$?
  assert_eq "$rc9m" "124" "case9: RED — without the timeout the merged-check hangs (outer kill at ${KILL9}s, below N=$N9)"
  # pkill by exact command line, not by fragment: `pkill -f dispatch-refill.sh` would also
  # match the green run's OWN command line (bash <path>/dispatch-refill.sh --seat ...) and kill
  # it mid-flight. The mutant copy lives under mutant9-scripts/, so that suffix is unique to it.
  pkill -f "mutant9-scripts/dispatch-refill.sh" >/dev/null 2>&1 || true
  pkill -f "$GIT_STUB_DIR/git" >/dev/null 2>&1 || true
  # GREEN: the real script, same wedged git and same one-ticket queue, is bounded by its own
  # timeout N and answers: the one candidate is skipped after ~N seconds, nothing is startable,
  # exit 0. The green reading must sit in [N, N+2]: `$SECONDS` around `timeout N` is N or N+1
  # (the wall clock can tick once more before the assertion reads it), and N+2 leaves one second
  # of slack for process-start overhead — the outer timeout OUTER9 > N+2 must never fire.
  setup_fleet
  printf '[\n{"task_id":"%s","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"second priority","refill_ok":true}\n]\n' "$ID_B" > "$FLEET_MODE_DIR/queue"
  printf 'hang\n' > "$FLEET_MODE_DIR/git_mode"
  t9s=$SECONDS
  out9g="$(PATH="$GIT_STUB_DIR:$PATH" timeout "$OUTER9" bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc9g=$?
  t9=$((SECONDS - t9s))
  assert_eq "$rc9g" "0" "case9: GREEN — the real script finishes despite the wedged check"
  # The wedged candidate is skipped WITH its reason (the merged-check tail names
  # its verdict), then `refill: none`: two lines, skip first.
  assert_eq "$out9g" "refill: skip task=$ID_B reason=merged_check_unreadable
refill: none" "case9: GREEN — a wedged candidate is skipped with its reason, so none is startable"
  # The reading must sit in [N, N+2] — NOT pinned at the literal N: `$SECONDS` around
  # `timeout N` is N or N+1 (the wall clock can tick once more before the assertion reads it),
  # and N+2 leaves one second of slack for process-start overhead. A hardcoded green value
  # (the old literal 20) reddens a correct script whose N moves; a mutant that skips the
  # candidate instantly reads < N; an outer kill that fires reads > N+2.
  if [ "$t9" -lt "$N9" ] || [ "$t9" -gt $((N9 + 2)) ]; then
    fail "case9: GREEN — wall time $t9 outside [$N9, $((N9 + 2))]: the bound is not the script's own timeout N (outer kill at ${OUTER9}s)"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  # And with git healthy again the queue dispatches normally (the timeout did not break the path).
  setup_fleet
  out9h="$(run_refill)"; rc9h=$?
  assert_eq "$rc9h" "0" "case9: healthy git still exits 0"
  assert_contains "$out9h" "refill: dispatched" "case9: healthy git still dispatches"
  settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
fi

# ---- case 10 (negative control): a failed detach leaks no hold -------------------------------------------
# After both holds are taken, two failure points used to leak them until the 6000s TTL while the
# script still printed `refill: dispatched`: (a) the runs dir could not be created and
# `mkdir -p ... || true` swallowed it, (b) the dispatch log could not be opened (the background
# job dies on the failed redirection, so the wrapper releaser never starts) and `trap - EXIT`
# ran anyway. Both must now exit 1 with the trap STILL armed — both holds released, nothing
# dispatched. Shown RED before GREEN.
# 10a. the runs dir path is a regular file (not a directory): mkdir -p fails on it.
setup_fleet
rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
out10a="$(run_refill)"; rc10a=$?
assert_eq "$rc10a" "1" "case10a: mkdir failure exits 1"
assert_not_contains "$out10a" "refill: dispatched" "case10a: never claims dispatched when the runs dir failed"
args10a="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args10a" "lock acquire digest-slot:1" "case10a: the slot was taken first"
assert_contains "$args10a" "lock release digest-slot:1" "case10a: GREEN — the slot is released on that exit"
assert_contains "$args10a" "lock release digest:$ID_B" "case10a: GREEN — the ticket hold is released too"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case10a: nothing dispatched"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

# 10b. the runs dir exists but the dispatch LOG path is a directory: the background job dies on
# the failed redirection before the wrapper runs — the detach FAILED (no child, no releaser).
# The redirection failure lands within milliseconds, inside the poll window, so the verdict is the
# early one: the report says the child exited (no log was ever written — the path is a directory).
setup_fleet
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
out10b="$(run_refill)"; rc10b=$?
assert_eq "$rc10b" "1" "case10b: detach failure exits 1"
assert_not_contains "$out10b" "refill: dispatched" "case10b: never claims dispatched when the detach failed"
assert_contains "$out10b" "before detach" "case10b: says the child exited before detach"
assert_contains "$out10b" "dispatch log does not exist" "case10b: the log was never started (the path is a directory)"
args10b="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args10b" "lock release digest-slot:1" "case10b: GREEN — the slot is released, not leaked to the TTL"
assert_contains "$args10b" "lock release digest:$ID_B" "case10b: GREEN — the ticket hold is released too"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case10b: nothing dispatched"
rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"

# 10c. the child WRAPPer ran but ticket-run exited non-zero INSIDE the detach window: the real
# reason (ticket-run's own stderr, e.g. a claim-gate refusal) must survive verbatim into refill's
# stderr together with the child's exit code — the old fixed "dispatch log not started" line
# masked it. The fake ticket-run prints the reason and exits 4, like the pre-fix ticket-run's
# revision-less show refusal did. It must exit within the 0.5s detach poll window: a wrapper that
# outlives the window is read as healthy-detached (exit 0), which would vacuously satisfy the
# "child exited" assertions below.
setup_fleet
cat > "$TEST_TMP/fake-ticket-run-norev.sh" <<'EOF'
#!/usr/bin/env bash
echo "ticket-run: task show carries no revision" >&2
exit 4
EOF
chmod +x "$TEST_TMP/fake-ticket-run-norev.sh"
out10c="$(DISPATCH_REFILL_TICKET_RUN="$TEST_TMP/fake-ticket-run-norev.sh" run_refill)"; rc10c=$?
assert_eq "$rc10c" "1" "case10c: a child that exited non-zero before detach fails the refill"
assert_not_contains "$out10c" "refill: dispatched" "case10c: never claims dispatched"
assert_contains "$out10c" "child exited rc=4 before detach" "case10c: the child's exit code is reported"
assert_contains "$out10c" "ticket-run: task show carries no revision" "case10c: the child's real reason survives verbatim"
assert_contains "$out10c" "last 20 lines of" "case10c: the dispatch log tail is pointed at"
args10c="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args10c" "lock release digest-slot:1" "case10c: GREEN — the slot is released, not leaked to the TTL"
assert_contains "$args10c" "lock release digest:$ID_B" "case10c: GREEN — the ticket hold is released too"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case10c: the real ticket-run was not called (the fake ran instead)"
rm -f "$TEST_TMP/fake-ticket-run-norev.sh"

# RED (10a): a mutant that keeps the old `mkdir ... || true` prints dispatched and releases
# nothing on the runs-dir-failure path. (Plain sed with the file's own cmp guard: sed_mutant
# refuses expressions containing `||`.)
MUTANT10A_DIR="$TEST_TMP/mutant10a-scripts"; mkdir -p "$MUTANT10A_DIR"
sed -e 's|^mkdir -p "\$out_dir" 2>/dev/null .*$|mkdir -p "$out_dir" 2>/dev/null \|\| true|' -e 's|^  if \[ "\$detach_child_rc" -ne 0 \]; then$|  if false; then|' "$SCRIPT" > "$MUTANT10A_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT10A_DIR/dispatch-refill.sh"; then
  fail "case10a: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT10A_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT10A_DIR/lib"
  setup_fleet
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
  printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
  out10am="$(bash "$MUTANT10A_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc10am=$?
  assert_eq "$rc10am" "0" "case10a: RED — the mutant prints dispatched (0) instead of failing"
  assert_contains "$out10am" "refill: dispatched" "case10a: RED — the mutant claims a dispatch that never started"
  args10am="$(cat "$FLEET_ARGS_FILE")"
  assert_not_contains "$args10am" "lock release digest-slot:1" "case10a: RED — the mutant LEAKED the slot until the TTL"
  assert_not_contains "$args10am" "lock release digest:$ID_B" "case10a: RED — the mutant LEAKED the ticket hold"
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
fi

# RED (10b): a mutant that disarms the trap without verifying the child started leaks both holds
# on the detach-failure path: the wrapper never ran, so nothing releases them until the TTL.
# The early-verdict check is replaced by `if false` — the poll still runs, but its verdict is
# never acted on, so the trap disarms with the detach unverified, exactly like the pre-fix script.
MUTANT10B_DIR="$TEST_TMP/mutant10b-scripts"; mkdir -p "$MUTANT10B_DIR"
sed 's|^if \[ "\$detach_exited" -eq 1 \]; then$|if false; then|' "$SCRIPT" > "$MUTANT10B_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT10B_DIR/dispatch-refill.sh"; then
  fail "case10b: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT10B_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT10B_DIR/lib"
  setup_fleet
  mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
  out10bm="$(bash "$MUTANT10B_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc10bm=$?
  assert_eq "$rc10bm" "0" "case10b: RED — the mutant prints dispatched (0) instead of failing"
  assert_contains "$out10bm" "refill: dispatched" "case10b: RED — the mutant claims a dispatch that never started"
  args10bm="$(cat "$FLEET_ARGS_FILE")"
  assert_not_contains "$args10bm" "lock release digest-slot:1" "case10b: RED — the mutant LEAKED the slot until the TTL"
  assert_not_contains "$args10bm" "lock release digest:$ID_B" "case10b: RED — the mutant LEAKED the ticket hold"
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR/refill-$ID_B.dispatch.log"
fi

# ---- case 11 (negative control): a hung lock acquire is a hard error, never "busy" ------------------------
# The CLI prints its `fleet lock: ...` banner BEFORE the hub call, so a banner on stderr does not
# prove the answer is complete: a hung acquire killed by the script's own `timeout 10` carries
# the banner AND exits 124. Reading that as busy would exit 0 with `refill: slots full` and
# silently stop auto-refill — the silent no-op the lock section exists to remove. rc 124 must be
# decided BEFORE the banner grep: exit 1, nothing dispatched, holds released. Shown RED before GREEN.
setup_fleet
printf '%s\n' "$((REFILL_TEST_SECONDS + 3))" > "$FLEET_MODE_DIR/lock_hang"
out11="$(PATH="$GIT_STUB_DIR:$PATH" run_refill)"; rc11=$?
assert_eq "$rc11" "1" "case11: a hung acquire (rc 124) exits 1"
assert_not_contains "$out11" "refill: slots full" "case11: never prints slots full on a hung acquire"
assert_not_contains "$out11" "refill: dispatched" "case11: never dispatches on a hung acquire"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case11: nothing dispatched"
args11="$(cat "$FLEET_ARGS_FILE")"
assert_contains "$args11" "lock acquire digest-slot:1" "case11: the slot acquire was attempted"

# RED: a mutant that reads any `fleet lock` banner as busy (the pre-g4 rule) turns a hub error
# that is not a held refusal (lock_err: banner + error, rc 1) into "busy": both slots "full", exit
# 0 with `refill: slots full` instead of failing. The real script treats only `held` as busy.
MUTANT11_DIR="$TEST_TMP/mutant11-scripts"; mkdir -p "$MUTANT11_DIR"
sed "s|grep -q 'held' \"\$LOCK_ERR_FILE\"|grep -q 'fleet lock' \"\$LOCK_ERR_FILE\"|" "$SCRIPT" > "$MUTANT11_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT11_DIR/dispatch-refill.sh"; then
  fail "case11: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT11_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT11_DIR/lib"
  setup_fleet
  printf '1\n' > "$FLEET_MODE_DIR/lock_err"
  out11m="$(bash "$MUTANT11_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" 2>&1)"; rc11m=$?
  rm -f "$FLEET_MODE_DIR/lock_err"
  assert_eq "$rc11m" "0" "case11: RED — the banner-as-busy mutant reads a hub error as busy and exits 0"
  assert_contains "$out11m" "refill: slots full" "case11: RED — the mutant prints slots full (the silent no-op)"
  # GREEN again: the real script, same hung acquire, fails loudly.
  setup_fleet
  printf '%s\n' "$((REFILL_TEST_SECONDS + 3))" > "$FLEET_MODE_DIR/lock_hang"
  out11g="$(PATH="$GIT_STUB_DIR:$PATH" run_refill)"; assert_eq "$?" "1" "case11: GREEN — the real script exits 1 on the same hung acquire"
  assert_not_contains "$out11g" "refill: slots full" "case11: GREEN — never slots full"
fi

# ---- case 12: a non-held lock error is a hard error, never `slots full` ---------------------------------
setup_fleet
printf '1\n' > "$FLEET_MODE_DIR/lock_err"
out="$(run_refill 2>/dev/null)"; rc=$?
rm -f "$FLEET_MODE_DIR/lock_err"
assert_eq "$rc" "1" "case12: a hub error on acquire exits 1"
assert_not_contains "$out" "slots full" "case12: a hub error is not reported as slots full"
assert_eq "$(grep -c . "$TICKET_RUN_ARGS_FILE" 2>/dev/null || true)" "0" "case12: ticket-run not called"

# ---- case 13 (criterion 2, dispatch side): the pinned ticket's OWN row decides eligibility -------------------
# --task pins the courier's ticket: the pinned eligibility reads the ticket's OWN show row (the
# same per-row rule the queue filter applies — state `open`, waiting_on empty), never the queue.
# A pinned ticket that is not open or carries a typed wait is REFUSED non-zero with no claim taken
# (the relay must not report ok for an undispatched lease, and the refused lease stays refillable).
# Per-ticket (機制 5): one waiting pin is refused on its own row and never touches the seat's other
# tickets. Shown RED before GREEN: the mutant that drops both checks dispatches the waiting ticket.
# 13a. the pinned ticket's own row carries a typed wait:
setup_fleet
printf '{"title":"waiting ticket","body":"do the thing","state":"open","waiting_on":"release:x","refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out13a="$(run_refill_stdout --task "$ID_C" --foreground 2>&1)"; rc13a=$?
assert_eq "$rc13a" "1" "case13a: a pinned typed-wait ticket is refused non-zero"
assert_contains "$out13a" "typed wait" "case13a: the refusal names the typed wait"
# The run under test removed the count file above: a refusal leaves no ticket-run line at all,
# so a missing-or-empty file IS the 0 count (a bare `grep -c .` prints nothing on a missing file,
# which this test suite once read as a failed assertion instead of a clean zero).
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case13a: ticket-run not called"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest" "case13a: no claim is taken for a refused pinned ticket"
# 13b. the pinned ticket's own row left the refillable states (done is the live shape the old
# refusal caught; the message since widened to "state not dispatchable"):
setup_fleet
printf '{"title":"done","body":"do the thing","state":"done","refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out13b="$(run_refill_stdout --task "$ID_F" --foreground 2>&1)"; rc13b=$?
assert_eq "$rc13b" "1" "case13b: a pinned done ticket is refused non-zero"
assert_contains "$out13b" "state not dispatchable" "case13b: the refusal names the state"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case13b: ticket-run not called"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest" "case13b: no claim is taken for a refused pinned ticket"
# 13c. GREEN: the pinned open ticket WITHOUT a wait dispatches — the checks refuse waits and
# non-open states, never everything:
setup_fleet
printf '{"title":"second priority","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out13c="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc13c=$?
assert_eq "$rc13c" "0" "case13c: a pinned open ticket without a wait dispatches"
assert_contains "$out13c" "refill: foreground task=$ID_B" "case13c: the pinned ticket is the one dispatched"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case13c: ticket-run carries the pinned ticket"

# RED: the mutant drops BOTH eligibility checks (the state gate and the typed-wait gate) — the
# pinned waiting ticket then dispatches like any other startable one. Shown RED before GREEN.
MUT13_DIR="$TEST_TMP/mutant13-scripts"; mkdir -p "$MUT13_DIR"
cp "$SCRIPT" "$MUT13_DIR/dispatch-refill.sh"; cp -r "$REPO_ROOT/scripts/lib" "$MUT13_DIR/lib"
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT13_DIR/lib/dispatch-eligibility.js" "s|if (!held) return { ok: false, reason: 'state_not_pickable', state }|if (false) return null|" \
  || fail "case13: negative control: mutation anchor missed (state gate)"
sed_mutate "$MUT13_DIR/lib/dispatch-eligibility.js" "s|if (state !== 'queued' \&\& hasWait(row.waiting_on)) return|if (false) return|" \
  || fail "case13: negative control: mutation anchor missed (typed-wait gate)"
sed_mutate "$MUT13_DIR/lib/dispatch-eligibility.js" "s|return v.ok \&\& hasWait(row.waiting_on) ? .*|return v|" \
  || fail "case13: negative control: mutation anchor missed (pinned typed-wait gate)"
ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT13_DIR/check-fleet-task-merged.js"
setup_fleet
printf '{"title":"waiting ticket","body":"do the thing","state":"open","waiting_on":"release:x","refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out13m="$(bash "$MUT13_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_C" --foreground 2>&1)"; rc13m=$?
assert_eq "$rc13m" "0" "case13: RED — without the eligibility checks the mutant dispatches the waiting ticket"
assert_contains "$out13m" "refill: foreground task=$ID_C" "case13: RED — the mutant dispatched the typed-wait ticket"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_C" "case13: RED — ticket-run ran the waiting ticket"
# GREEN: the real script refuses the same row.
setup_fleet
printf '{"title":"waiting ticket","body":"do the thing","state":"open","waiting_on":"release:x","refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out13g="$(run_refill_stdout --task "$ID_C" --foreground 2>&1)"; rc13g=$?
assert_eq "$rc13g" "1" "case13: GREEN — the real script refuses the typed-wait ticket"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case13: GREEN — ticket-run not called"

# ---- case 14: a pinned ticket the hub parks in `queued` IS refillable; `done` stays refused ----------
# The hub's `fleet task show <id> --json` row for a freshly dispatched seat carries state "queued":
# the pre-fix gate (state must be exactly `open`) refused it and every pinned fleet dispatch
# failed. The gate now accepts open OR queued; every other state (done) is still refused on its
# own row. Shown RED before GREEN: the mutant restores the open-only gate.
# 14a. the pinned ticket's own row says queued:
setup_fleet
printf '{"title":"queued ticket","body":"do the thing","state":"queued","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out14a="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc14a=$?
assert_eq "$rc14a" "0" "case14a: a pinned queued ticket dispatches"
assert_contains "$out14a" "refill: foreground task=$ID_B" "case14a: the pinned ticket is the one dispatched"
assert_not_contains "$out14a" "state not dispatchable" "case14a: never refused as not dispatchable"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case14a: ticket-run carries the pinned ticket"
# 14b. the pinned ticket's own row says done — still refused (the gate widens, it does not open):
setup_fleet
printf '{"title":"done ticket","body":"do the thing","state":"done","refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out14b="$(run_refill_stdout --task "$ID_C" --foreground 2>&1)"; rc14b=$?
assert_eq "$rc14b" "1" "case14b: a pinned done ticket is refused non-zero"
assert_contains "$out14b" "state not dispatchable" "case14b: the refusal names the state"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case14b: ticket-run not called"
assert_not_contains "$(cat "$FLEET_ARGS_FILE")" "lock acquire digest" "case14b: no claim is taken for a refused pinned ticket"

# RED: the mutant restores the open+queued-only gate — the queued pin is refused again (the
# pre-fix failure shape), proving the queued acceptance is what makes 14a green.
MUT14_DIR="$TEST_TMP/mutant14-scripts"; mkdir -p "$MUT14_DIR"
cp "$SCRIPT" "$MUT14_DIR/dispatch-refill.sh"; cp -r "$REPO_ROOT/scripts/lib" "$MUT14_DIR/lib"
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT14_DIR/lib/dispatch-eligibility.js" "s|if (state !== 'open' \&\& state !== 'queued') {|if (state !== 'open') {|" \
  || fail "case14: negative control: mutation anchor missed"
ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT14_DIR/check-fleet-task-merged.js"
setup_fleet
printf '{"title":"queued ticket","body":"do the thing","state":"queued","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out14m="$(bash "$MUT14_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --foreground 2>&1)"; rc14m=$?
assert_eq "$rc14m" "1" "case14: RED — the open-only mutant refuses the queued pin"
assert_contains "$out14m" "state not dispatchable" "case14: RED — the mutant refuses with the widened message"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case14: RED — the mutant dispatched nothing"

# ---- case 15: a pinned ticket the seat ALREADY ACCEPTED (task_accepted / running) IS refillable;
# the live-dispatch guards still refuse a held ticket ------------------------------------------
# A fleet seat's courier accepts the ticket (task_accepted) the moment it lands; the pre-fix gate
# refused every such pin, so the seat could never refill its own accepted ticket. The gate now
# accepts open, queued, task_accepted and running; a LIVE dispatch on a held-state ticket is
# still refused by the existing machinery: the per-ticket digest claim ("per-ticket lock held
# elsewhere", non-zero) and the admission lease ("refill: blocked", exit 0). Shown RED before
# GREEN: the mutant restores the open+queued-only gate.
# 15a. the pinned ticket's own row says task_accepted, nothing holds it:
setup_fleet
printf '{"title":"accepted ticket","body":"do the thing","state":"task_accepted","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out15a="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc15a=$?
assert_eq "$rc15a" "0" "case15a: a pinned task_accepted ticket with no live hold dispatches"
assert_contains "$out15a" "refill: foreground task=$ID_B" "case15a: the pinned ticket is the one dispatched"
assert_not_contains "$out15a" "state not dispatchable" "case15a: never refused as not dispatchable"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case15a: ticket-run carries the pinned ticket"
# 15b. the pinned ticket's own row says running, nothing holds it:
setup_fleet
printf '{"title":"running ticket","body":"do the thing","state":"running","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out15b="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc15b=$?
assert_eq "$rc15b" "0" "case15b: a pinned running ticket with no live hold dispatches"
assert_contains "$out15b" "refill: foreground task=$ID_B" "case15b: the pinned ticket is the one dispatched"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case15b: ticket-run carries the pinned ticket"
# 15c. task_accepted BUT a live dispatch holds the ticket lock (claim_fail names the id): refused
# non-zero with the held-lock reason — the widened gate never double-dispatches a held ticket.
setup_fleet
printf ' %s \n' "$ID_B" > "$FLEET_MODE_DIR/claim_fail"
printf '{"title":"accepted ticket","body":"do the thing","state":"task_accepted","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out15c="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc15c=$?
assert_eq "$rc15c" "1" "case15c: a pinned task_accepted ticket with a held ticket lock exits 1 (not 0)"
assert_contains "$out15c" "per-ticket lock held elsewhere" "case15c: the held-lock refusal carries the reason"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case15c: ticket-run not called"
# 15d. task_accepted BUT the admission lease is live (unexpired, holder alive): refused with the
# blocked line, exit 0, nothing started — the second live-dispatch guard.
setup_fleet
printf '{"title":"accepted ticket","body":"do the thing","state":"task_accepted","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
mkdir -p "${AUTOPILOT_STATE_DIR:-$HOME/.autopilot/state}/refill-leases"
printf '{"task_id":"%s","attempt_id":"live1","stage":"running","lease_until":%s,"pid":%s}\n' \
  "$ID_B" "$(( $(date +%s) + 6000 ))" "$$" \
  > "${AUTOPILOT_STATE_DIR:-$HOME/.autopilot/state}/refill-leases/$ID_B.json"
out15d="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc15d=$?
assert_eq "$rc15d" "0" "case15d: a pinned task_accepted ticket with a live lease ends refused-but-ok"
assert_contains "$out15d" "refill: blocked" "case15d: the live-lease refusal prints the blocked line"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case15d: ticket-run not called"
clear_lease_store

# RED: the mutant restores the open+queued-only gate — the task_accepted pin is refused again
# (the pre-fix failure shape: a seat that already accepted its ticket could not refill it
# itself, fleet 01MA5AK0K3HWX02JVDS3B8V4NF), proving the held-state acceptance is what makes
# 15a green.
MUT15_DIR="$TEST_TMP/mutant15-scripts"; mkdir -p "$MUT15_DIR"
cp "$SCRIPT" "$MUT15_DIR/dispatch-refill.sh"; cp -r "$REPO_ROOT/scripts/lib" "$MUT15_DIR/lib"
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-eligibility.js" "$MUT15_DIR/lib/dispatch-eligibility.js" "s|const held = c.ownHeld === true \&\& .*$|const held = false|" \
  || fail "case15: negative control: mutation anchor missed"
ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUT15_DIR/check-fleet-task-merged.js"
setup_fleet
printf '{"title":"accepted ticket","body":"do the thing","state":"task_accepted","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"
out15m="$(bash "$MUT15_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --foreground 2>&1)"; rc15m=$?
assert_eq "$rc15m" "1" "case15: RED — the open+queued-only mutant refuses the task_accepted pin"
assert_contains "$out15m" "state not dispatchable" "case15: RED — the mutant refuses with the widened message"
assert_eq "$([ -s "$TICKET_RUN_ARGS_FILE" ] && echo 1 || echo 0)" "0" "case15: RED — the mutant dispatched nothing"

# ---- case 16 (negative control): early exits leave no lockerr/brief scratch -----------------------------
# lockerr is allocated before any hold; slots-full (:1757) and lock-unusable (:1748) used to exit
# before release_all_claims was trapped, leaving dispatch-refill-lockerr-*. The brief is allocated
# before fg_cleanup / the wrapper trap; a runs-dir mkdir failure (:1943) used to leave
# dispatch-refill-brief-*. Both prefixes must be gone on those normal exits. Shown RED before GREEN.
count_scratch_prefix() { # $1 = glob under $TMPDIR
  local n=0 f
  for f in "$TMPDIR"/$1; do
    [ -e "$f" ] && n=$((n + 1))
  done
  printf '%s' "$n"
}
clear_refill_scratch() {
  rm -f "$TMPDIR"/dispatch-refill-lockerr-* "$TMPDIR"/dispatch-refill-brief-*
}

# 16a. slots full (exit 0) must not leave the lockerr capture.
setup_fleet
: > "$FLEET_MODE_DIR/lock_err"
clear_refill_scratch
printf 'full\n' > "$FLEET_MODE_DIR/slots"
out16a="$(run_refill_stdout)"; rc16a=$?
assert_eq "$rc16a" "0" "case16a: slots full exits 0"
assert_eq "$out16a" "refill: slots full" "case16a: prints slots full"
assert_eq "$(count_scratch_prefix 'dispatch-refill-lockerr-*')" "0" "case16a: GREEN — slots full leaves no dispatch-refill-lockerr-*"
assert_eq "$(count_scratch_prefix 'dispatch-refill-brief-*')" "0" "case16a: slots full never allocated a brief"

# 16b. lock unusable (exit 1) must not leave the lockerr capture.
setup_fleet
clear_refill_scratch
printf '1\n' > "$FLEET_MODE_DIR/lock_err"
out16b="$(run_refill)"; rc16b=$?
assert_eq "$rc16b" "1" "case16b: lock unusable exits 1"
assert_contains "$out16b" "fleet lock unusable" "case16b: says lock unusable"
assert_eq "$(count_scratch_prefix 'dispatch-refill-lockerr-*')" "0" "case16b: GREEN — lock unusable leaves no dispatch-refill-lockerr-*"
assert_eq "$(count_scratch_prefix 'dispatch-refill-brief-*')" "0" "case16b: lock unusable never allocated a brief"
rm -f "$FLEET_MODE_DIR/lock_err"

# 16c. runs-dir mkdir failure after the brief exists must not leave the brief (or lockerr).
setup_fleet
: > "$FLEET_MODE_DIR/lock_err"
clear_refill_scratch
rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
out16c="$(run_refill)"; rc16c=$?
assert_eq "$rc16c" "1" "case16c: mkdir failure exits 1"
assert_contains "$out16c" "cannot create runs dir" "case16c: says cannot create runs dir"
assert_eq "$(count_scratch_prefix 'dispatch-refill-brief-*')" "0" "case16c: GREEN — mkdir failure leaves no dispatch-refill-brief-*"
assert_eq "$(count_scratch_prefix 'dispatch-refill-lockerr-*')" "0" "case16c: mkdir failure leaves no dispatch-refill-lockerr-*"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"

# RED: a mutant with no EXIT trap at all leaks both prefixes on the same early exits.
MUTANT16_DIR="$TEST_TMP/mutant16-scripts"; mkdir -p "$MUTANT16_DIR"
sed -e 's|^trap cleanup_lockerr_scratch EXIT$|:                              # MUTANT: no lockerr EXIT trap|' \
    -e 's|^trap release_all_claims EXIT$|:                              # MUTANT: no EXIT trap|' \
    -e 's|  \[ -n "${brief_file:-}" \] \&\& rm -f -- "$brief_file"|  : # MUTANT: brief not removed|' \
    "$SCRIPT" > "$MUTANT16_DIR/dispatch-refill.sh"
if cmp -s "$SCRIPT" "$MUTANT16_DIR/dispatch-refill.sh"; then
  fail "case16: mutant identical to the real script (mutation anchor missed)"
else
  ln -s "$REPO_ROOT/scripts/check-fleet-task-merged.js" "$MUTANT16_DIR/check-fleet-task-merged.js"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT16_DIR/lib"
  setup_fleet
  : > "$FLEET_MODE_DIR/lock_err"
  clear_refill_scratch
  printf 'full\n' > "$FLEET_MODE_DIR/slots"
  bash "$MUTANT16_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
  assert_neq "$(count_scratch_prefix 'dispatch-refill-lockerr-*')" "0" "case16: RED — the trapless mutant LEAKED dispatch-refill-lockerr-* on slots full"
  setup_fleet
  : > "$FLEET_MODE_DIR/lock_err"
  clear_refill_scratch
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
  printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
  bash "$MUTANT16_DIR/dispatch-refill.sh" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
  assert_neq "$(count_scratch_prefix 'dispatch-refill-brief-*')" "0" "case16: RED — the trapless mutant LEAKED dispatch-refill-brief-* on mkdir failure"
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
  # GREEN: the real script, same early exits, leaves neither prefix.
  setup_fleet
  : > "$FLEET_MODE_DIR/lock_err"
  clear_refill_scratch
  printf 'full\n' > "$FLEET_MODE_DIR/slots"
  bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
  assert_eq "$(count_scratch_prefix 'dispatch-refill-lockerr-*')" "0" "case16: GREEN — the real script left no lockerr on slots full"
  setup_fleet
  : > "$FLEET_MODE_DIR/lock_err"
  clear_refill_scratch
  rm -rf "$AUTOPILOT_DISPATCH_RUNS_DIR"
  printf 'not a dir\n' > "$AUTOPILOT_DISPATCH_RUNS_DIR"
  bash "$SCRIPT" --seat "ns/courier/test--claude" --repo-root "$WORK" >/dev/null 2>&1
  assert_eq "$(count_scratch_prefix 'dispatch-refill-brief-*')" "0" "case16: GREEN — the real script left no brief on mkdir failure"
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
fi

finalize_test
