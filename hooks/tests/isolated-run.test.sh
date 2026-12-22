#!/usr/bin/env bash
# isolated-run.test.sh — scripts/isolated-run.sh wraps a command in a private
# bubblewrap user/PID/IPC namespace so signals inside can never reach the host
# (2026-12-23 incident: a stop helper signalled PID 1 as a group and killed the
# whole account). Covers: exit codes (0, 7, signal kill -> 128+signo), stdio
# pass-through, PID-namespace invisibility, inner signals not reaching an outer
# sleep, die-with-parent, private /tmp (invisible writes, cleanup, sibling
# untouched), env scrub (DBUS/TMUX/TMUX_PANE unset, /run/user empty,
# AUTOPILOT_ISOLATED=1, other vars pass through, TMPDIR value unchanged and
# writable), nesting (no double wrap, spoofed AUTOPILOT_ISOLATED still wraps),
# fail-closed 97 when bwrap is missing, and a negative control: a copy of the
# script with --unshare-pid removed must fail the invisibility check.
#
# Safety: the only process this suite ever signals is a `sleep` it started
# itself. Nothing here signals -1, 1, or any PID the suite did not start.
#
# Namespace cases are SKIPPED (not failed) on a host where bwrap cannot create
# a namespace at all, matching nonclaude-home-deny.test.sh. The fail-closed
# cases (97, usage) still run everywhere.
. "$(dirname "$0")/lib.sh"

ISO="$REPO_ROOT/scripts/isolated-run.sh"
unset AUTOPILOT_ISO_TMP_PARENT AUTOPILOT_ISOLATED AUTOPILOT_ISO_MARKER \
  AUTOPILOT_ISO_TOKEN AUTOPILOT_ISO_OUTER_PIDNS DBUS_SESSION_BUS_ADDRESS \
  TMUX TMUX_PANE 2>/dev/null || true

if [ ! -x "$ISO" ]; then fail "isolated-run.sh missing or not executable: $ISO"; finalize_test; fi

# --- Usage: no command -> exit 2 + usage line -------------------------------
OUT="$(bash "$ISO" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "no command exits 2"
assert_contains "$OUT" "Usage" "no command prints usage"
OUT="$(bash "$ISO" -- 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "'--' alone exits 2"

# --- Fail-closed: no bwrap on PATH -> 97, command never runs ----------------
FAKE_BIN="$TEST_TMP/no-bwrap-bin"
mkdir -p "$FAKE_BIN"
for _u in bash sh mktemp mkdir rm cat readlink printf; do
  _p="$(command -v "$_u" 2>/dev/null || true)"
  [ -n "$_p" ] && ln -sf "$_p" "$FAKE_BIN/$_u"
done
MARKER_OUT="$TEST_TMP/bwrap-absent-marker"
OUT="$(PATH="$FAKE_BIN" bash "$ISO" touch "$MARKER_OUT" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "bwrap absent exits 97"
assert_file_absent "$MARKER_OUT" "bwrap absent: command is not executed"

# --- Host namespace probe ----------------------------------------------------
if ! command -v bwrap >/dev/null 2>&1 \
  || ! bwrap --unshare-user --unshare-pid --unshare-ipc --share-net \
       --die-with-parent --bind / / --dev-bind /dev /dev --proc /proc -- true >/dev/null 2>&1; then
  echo "SKIP [isolated-run] bwrap cannot create a namespace on this host; namespace cases skipped"
  finalize_test
fi

ISO_PARENT="$TEST_TMP/iso-parent"
mkdir -p "$ISO_PARENT"
export AUTOPILOT_ISO_TMP_PARENT="$ISO_PARENT"

# --- Exit codes pass through -------------------------------------------------
bash "$ISO" true >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 0 "true exits 0"
bash "$ISO" -- sh -c 'exit 7' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 7 "exit 7 passes through"

# Signal death -> 128 + signal number (bash convention).
bash "$ISO" -- sh -c 'kill -TERM $$' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 143 "SIGTERM death maps to 143"
bash "$ISO" -- sh -c 'kill -INT $$' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 130 "SIGINT death maps to 130"

# stdin / stdout / stderr pass through.
OUT="$(printf 'hello-in\n' | bash "$ISO" -- sh -c 'cat; echo out-line; echo err-line >&2' 2>"$TEST_TMP/iso-err")"; RC=$?
assert_exit_code "$RC" 0 "stdio passthrough rc"
assert_contains "$OUT" "hello-in" "stdin reaches the command"
assert_contains "$OUT" "out-line" "stdout passes through"
assert_contains "$(cat "$TEST_TMP/iso-err")" "err-line" "stderr passes through"

# --- PID namespace: outer sleep invisible; inner signal cannot reach it -----
sleep 30 & OUTER_SLEEP=$!
OUT="$(bash "$ISO" -- sh -c 'ps -eo pid,comm 2>/dev/null || ls /proc' 2>/dev/null || true)"
# The outer sleep PID must not appear in the inner process listing.
case " $OUT " in
  *" $OUTER_SLEEP "*) fail "inner process list exposes the outer sleep pid $OUTER_SLEEP" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
# From inside, signal the outer sleep PID number: the namespace makes it a
# no-op (no such process inside), and the outer sleep must still be alive.
bash "$ISO" -- sh -c 'kill -TERM "$1" 2>/dev/null || true' _ "$OUTER_SLEEP" >/dev/null 2>&1
if kill -0 "$OUTER_SLEEP" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "inner signal reached the outer sleep (pid $OUTER_SLEEP is dead)"
fi
kill -TERM "$OUTER_SLEEP" 2>/dev/null; wait "$OUTER_SLEEP" 2>/dev/null || true

# --- die-with-parent: killing the outer script kills inner children ---------
ISO_PID_FILE="$TEST_TMP/iso-child-pid"
OUTER_LOG="$TEST_TMP/iso-outer.log"
bash "$ISO" -- sh -c 'sleep 60 & echo $! > "$1"; wait' _ "$ISO_PID_FILE" >"$OUTER_LOG" 2>&1 &
WRAPPER_PID=$!
for _i in 1 2 3 4 5 6 7 8 9 10; do
  [ -s "$ISO_PID_FILE" ] && break
  sleep 0.2
done
assert_file_exists "$ISO_PID_FILE" "inner background sleep started"
kill -TERM "$WRAPPER_PID" 2>/dev/null; wait "$WRAPPER_PID" 2>/dev/null || true
# Give the namespace a moment to tear down, then the inner sleep must be gone.
if [ -s "$ISO_PID_FILE" ]; then
  INNER_PID="$(cat "$ISO_PID_FILE")"
  _gone=0
  for _i in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$INNER_PID" 2>/dev/null || { _gone=1; break; }
    sleep 0.2
  done
  if [ "$_gone" -eq 1 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "inner sleep $INNER_PID survived the outer script death"; fi
fi

# --- Private /tmp -------------------------------------------------------------
SIBLING="$ISO_PARENT/sibling-keep"
mkdir -p "$SIBLING"; printf 'keep\n' > "$SIBLING/keep.txt"
OUT="$(bash "$ISO" -- sh -c 'printf x > /tmp/iso-private-probe.txt; echo "tmp_is_private=$(test -f /tmp/iso-private-probe.txt && echo yes)"' 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "private /tmp write rc"
assert_contains "$OUT" "tmp_is_private=yes" "private /tmp is writable inside"
assert_file_absent "$TEST_TMP/iso-private-probe.txt" "private /tmp write is not visible outside (repo tmp)"
# The allocated dir under the parent must be gone after the run.
_leftover="$(find "$ISO_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$_leftover" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "private /tmp dir leaked: $_leftover"; fi
assert_file_exists "$SIBLING/keep.txt" "sibling directory next to the private /tmp is untouched"

# --- Environment --------------------------------------------------------------
OUT="$(DBUS_SESSION_BUS_ADDRESS=unix:path=/nope TMUX=/tmp/tmux-1,2,0 TMUX_PANE=%3 \
  ISO_MARKER_VALUE=pass-through-marker bash "$ISO" -- sh -c \
  'printf "iso=%s dbus=%s tmux=%s pane=%s marker=%s runuser=%s\n" \
    "${AUTOPILOT_ISOLATED:-unset}" "${DBUS_SESSION_BUS_ADDRESS:-unset}" "${TMUX:-unset}" "${TMUX_PANE:-unset}" \
    "${ISO_MARKER_VALUE:-unset}" "$(ls -A /run/user 2>/dev/null | wc -l)"' 2>&1)"
assert_contains "$OUT" "iso=1" "AUTOPILOT_ISOLATED=1 inside"
assert_contains "$OUT" "dbus=unset" "DBUS_SESSION_BUS_ADDRESS unset inside"
assert_contains "$OUT" "tmux=unset" "TMUX unset inside"
assert_contains "$OUT" "pane=unset" "TMUX_PANE unset inside"
assert_contains "$OUT" "marker=pass-through-marker" "unrelated env vars pass through"
assert_contains "$OUT" "runuser=0" "/run/user is empty inside"

# TMPDIR value unchanged and really writable inside (TMPDIR under /tmp is
# recreated in the private /tmp).
OUT="$(TMPDIR=/tmp bash "$ISO" -- sh -c 'printf "%s\n" "tmpdir=$TMPDIR"; printf x > "$TMPDIR/iso-tmpdir-probe" && echo tmpdir-writable=yes' 2>&1)"
assert_contains "$OUT" "tmpdir=/tmp" "TMPDIR value unchanged inside"
assert_contains "$OUT" "tmpdir-writable=yes" "TMPDIR under /tmp is writable inside"
assert_file_absent "/tmp/iso-tmpdir-probe" "TMPDIR probe file stays in the private /tmp"

# --- Nesting ------------------------------------------------------------------
OUT="$(bash "$ISO" -- bash "$ISO" -- sh -c 'printf "nested rc=$? iso=%s\n" "${AUTOPILOT_ISOLATED:-unset}"; exit 5' 2>&1)"; RC=$?
assert_exit_code "$RC" 5 "nested call propagates exit code"
assert_contains "$OUT" "nested rc=0" "nested call runs the command"
assert_contains "$OUT" "iso=1" "nested call stays isolated"

# Spoofed env vars alone must NOT skip the wrap: no marker file, no recorded
# PID namespace, so the script must still enter bwrap. Proof: the inner run
# sees a different PID namespace from the outer (host) one.
OUT="$(AUTOPILOT_ISOLATED=1 bash "$ISO" -- sh -c 'printf "pidns=%s" "$(readlink /proc/self/ns/pid)"' 2>&1)"
HOST_NS="$(readlink /proc/self/ns/pid)"
case "$OUT" in
  "pidns=$HOST_NS"*) fail "spoofed AUTOPILOT_ISOLATED skipped the wrap (same pid ns)" ;;
  pidns=*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "spoofed AUTOPILOT_ISOLATED: no pidns reported: $OUT" ;;
esac

# --- Negative control: drop --unshare-pid, invisibility must go red ----------
# The mutant lives next to the real script (same directory) and is deleted
# only after the check, by its full path. If the mutant still hides the
# outer sleep, the pid-namespace isolation is not what provides the hiding.
MUTANT="$REPO_ROOT/scripts/isolated-run-nopidns-mutant.sh"
cp "$ISO" "$MUTANT"
sed -i '/--unshare-pid/d' "$MUTANT"
if cmp -s "$ISO" "$MUTANT"; then
  fail "negative-control mutant did not change the script (anchor drifted)"
else
  sleep 30 & MUT_SLEEP=$!
  MOUT="$(bash "$MUTANT" -- sh -c 'ps -eo pid,comm 2>/dev/null || ls /proc' 2>/dev/null || true)"
  case " $MOUT " in
    *" $MUT_SLEEP "*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "negative control: without --unshare-pid the outer sleep was still hidden" ;;
  esac
  kill -TERM "$MUT_SLEEP" 2>/dev/null; wait "$MUT_SLEEP" 2>/dev/null || true
fi
rm -f -- "$MUTANT"
assert_file_absent "$MUTANT" "negative-control mutant removed"

finalize_test
