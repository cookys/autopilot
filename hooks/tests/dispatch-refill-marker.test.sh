#!/usr/bin/env bash
# dispatch-refill-marker.test.sh — a live l5/l6 marker left by ANOTHER
# conversation in the shared marker dir must not block background refill.
#
# The fake ticket-run runs the REAL check_session_mode_gate, extracted verbatim
# from scripts/dispatch-hetero.sh (heredoc-aware awk), with a die_precondition
# stub and SELF_DIR set. A valid l5 marker (repo_root = the sandbox repo,
# expires_at in the future) is planted in the marker dir the test hands to
# dispatch-refill.sh as AUTOPILOT_SESSION_MODE_DIR. The gate itself is never
# touched: case 2 proves the same marker still blocks a direct (unmasked) call.
#
#   1. foreground and background refill both dispatch with the foreign l5
#      marker present, and the child-scoped empty marker dir is removed after
#      the run (the fake records the dir it was handed; the test checks it is
#      gone and the shared dir is untouched).
#   2. the same marker, gate called directly without the mask: blocked.
#   3. negative control: a dispatch-refill.sh mutant with the mask removed
#      (foreground) is RED — the fake ticket-run dies in the gate and refill
#      exits non-zero. The mutant lives next to the real script and is removed
#      by trap.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/dispatch-refill-fixture.sh"
# The gate skips another session's marker when it knows its own session id (9904e08e00). The
# cases below are about the fail-closed path (no own id), so the caller's id must not leak in.
unset CLAUDE_CODE_SESSION_ID

# ---- extract the real gate from dispatch-hetero.sh -----------------------------------------
# Heredoc-aware: the first bare `}` inside the function closes the embedded
# node loop, not the function; only a `}` outside the <<'NODE' heredoc ends it.
GATE_FILE="$TEST_TMP/gate-fn.sh"
awk '
  /^check_session_mode_gate\(\) \{/ { f = 1 }
  f && /<<.NODE/ { heredoc = 1 }
  f && $0 == "NODE" { heredoc = 0 }
  f { print }
  f && !heredoc && /^\}$/ { exit }
' "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$GATE_FILE"
[ -s "$GATE_FILE" ] || fail "could not extract check_session_mode_gate"
grep -q 'active session-mode=' "$GATE_FILE" || fail "extracted gate lacks the refusal line"
tail -1 "$GATE_FILE" | grep -qx '}' || fail "extracted gate does not end at the function close"

# Fake ticket-run: run the real gate against the repo named by --repo-root,
# record the AUTOPILOT_SESSION_MODE_DIR it was handed, then behave like the
# fixture fake (write --out, exit 0).
GATE_TICKET_RUN="$TEST_TMP/gate-ticket-run.sh"
cat > "$GATE_TICKET_RUN" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "dir=\${AUTOPILOT_SESSION_MODE_DIR:-<unset>}" >> "$TEST_TMP/gate-dir.txt"
printf '%s\\n' "\$*" >> "\$TICKET_RUN_ARGS_FILE"
out=""; brief=""; repo=""; prev=""
for a in "\$@"; do
  [ "\$prev" = "--out" ] && out="\$a"
  [ "\$prev" = "--brief" ] && brief="\$a"
  [ "\$prev" = "--repo-root" ] && repo="\$a"
  prev="\$a"
done
die_precondition() { echo "precondition: \$*" >&2; exit 1; }
SELF_DIR="$REPO_ROOT/scripts"
. "$GATE_FILE"
cd "\$repo" || exit 1
check_session_mode_gate || exit 1
[ -n "\$out" ] && printf '{"terminal":"merged"}\\n' > "\$out"
exit 0
EOF
chmod +x "$GATE_TICKET_RUN"

# The marker dir the test controls: dispatch-refill.sh inherits it from the
# environment, so an unmasked run would see the foreign l5 marker below.
MARKER_DIR="$TEST_TMP/foreign-markers"; mkdir -p "$MARKER_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$MARKER_DIR"
# The gate sweeps through session-mode.js; it must not find a live marker and
# delete it — expires_at is an hour out, so the sweep keeps it.
printf '{"session_id":"other-conversation","level":"l5","repo_root":"%s","started_at":"%s","expires_at":"%s"}\n' \
  "$(cd "$WORK" && pwd -P)" "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  "$(date -u -d '1 hour' +%Y-%m-%dT%H:%M:%SZ)" > "$MARKER_DIR/other-conversation.json"
: > "$TEST_TMP/gate-dir.txt"
export DISPATCH_REFILL_TICKET_RUN="$GATE_TICKET_RUN"

# ---- case 1a: foreground refill dispatches despite the foreign l5 marker --------------------
setup_fleet
printf '{"title":"second priority","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"; : > "$TEST_TMP/gate-dir.txt"
out1a="$(run_refill_stdout --task "$ID_B" --foreground 2>&1)"; rc1a=$?
assert_eq "$rc1a" "0" "case1a: foreground refill exits 0 with a foreign l5 marker present"
assert_contains "$out1a" "refill: foreground task=$ID_B" "case1a: foreground refill dispatched"
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case1a: the gate-backed ticket-run ran"
child_dir1a="$(sed -n 's/^dir=//p' "$TEST_TMP/gate-dir.txt" | head -1)"
[ -n "$child_dir1a" ] && [ "$child_dir1a" != "<unset>" ] || fail "case1a: ticket-run got no AUTOPILOT_SESSION_MODE_DIR"
assert_neq "$child_dir1a" "$MARKER_DIR" "case1a: the child dir is not the shared marker dir"
assert_file_absent "$child_dir1a" "case1a: the child-scoped marker dir is removed after the run"
assert_file_exists "$MARKER_DIR/other-conversation.json" "case1a: the foreign marker is untouched"

# ---- case 1b: background (detached wrapper) refill dispatches the same way ------------------
setup_fleet
rm -f "$TICKET_RUN_ARGS_FILE"; : > "$TEST_TMP/gate-dir.txt"
out1b="$(run_refill 2>&1)"; rc1b=$?
assert_eq "$rc1b" "0" "case1b: background refill exits 0 with a foreign l5 marker present"
assert_contains "$out1b" "refill: dispatched task=$ID_B" "case1b: background refill dispatched"
settle '[ -s "$TICKET_RUN_ARGS_FILE" ]' || true
assert_contains "$(cat "$TICKET_RUN_ARGS_FILE" 2>/dev/null)" "--fleet-task $ID_B" "case1b: the gate-backed ticket-run ran"
child_dir1b="$(sed -n 's/^dir=//p' "$TEST_TMP/gate-dir.txt" | head -1)"
[ -n "$child_dir1b" ] && [ "$child_dir1b" != "<unset>" ] || fail "case1b: ticket-run got no AUTOPILOT_SESSION_MODE_DIR"
assert_neq "$child_dir1b" "$MARKER_DIR" "case1b: the child dir is not the shared marker dir"
# The wrapper removes the dir in its EXIT cleanup, after the detached run.
for _try in $(seq 1 100); do [ ! -e "$child_dir1b" ] && break; sleep 0.05; done
assert_file_absent "$child_dir1b" "case1b: the child-scoped marker dir is removed after the run"
assert_file_exists "$MARKER_DIR/other-conversation.json" "case1b: the foreign marker is untouched"

# ---- case 2: the same marker still blocks a direct, unmasked gate call ----------------------
gate_rc=0
( die_precondition() { echo "precondition: $*" >&2; exit 1; }
  SELF_DIR="$REPO_ROOT/scripts"
  . "$GATE_FILE"
  cd "$WORK" && check_session_mode_gate ) 2>"$TEST_TMP/gate-direct.err" || gate_rc=$?
assert_neq "$gate_rc" "0" "case2: the gate blocks the foreign l5 marker when unmasked"
assert_contains "$(cat "$TEST_TMP/gate-direct.err")" "active session-mode=l5" "case2: the refusal names the foreign l5 marker"

# ---- case 3 (negative control): mask removed → foreground refill is RED ----------------------
# Mutant: the foreground launch drops AUTOPILOT_SESSION_MODE_DIR (only the
# fg launch lines are hit — the fg_mode_dir assignments stay, harmless). It
# sits next to the real script so $SELF_DIR-relative paths resolve, and the
# trap removes it on any exit.
MUTANT="$REPO_ROOT/scripts/dispatch-refill-marker-mutant.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-refill.sh" "$MUTANT" \
  '/^    AUTOPILOT_SESSION_MODE_DIR="\$fg_mode_dir" \\$/d' \
  || fail "case3: mutation anchor missed (foreground mask line)"
trap 'rm -f "$MUTANT"' EXIT
setup_fleet
printf '{"title":"second priority","body":"do the thing","state":"open","waiting_on":null,"refill_ok":true}\n' > "$FLEET_MODE_DIR/show_body"
rm -f "$TICKET_RUN_ARGS_FILE"; : > "$TEST_TMP/gate-dir.txt"
out3="$(bash "$MUTANT" --seat "ns/courier/test--claude" --repo-root "$WORK" --task "$ID_B" --foreground 2>&1)"; rc3=$?
assert_neq "$rc3" "0" "case3: RED — without the mask the gate blocks the refill"
assert_contains "$out3" "rc=1" "case3: RED — the mutant's foreground run ends rc=1 (the gate killed ticket-run)"
assert_eq "$(grep -c '^dir=' "$TEST_TMP/gate-dir.txt" 2>/dev/null || true)" "1" "case3: the gate-backed ticket-run was attempted once"
grep -q "^dir=$MARKER_DIR\$" "$TEST_TMP/gate-dir.txt" \
  || fail "case3: RED — the mutant handed the shared marker dir to ticket-run"
rm -f "$MUTANT"; trap - EXIT

finalize_test
