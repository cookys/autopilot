#!/usr/bin/env bash
# isolation-exempt: tests scripts/isolated-run.sh itself (fail-closed and nested-namespace cases)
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
unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
. "$(dirname "$0")/lib.sh"

ISO="$REPO_ROOT/scripts/isolated-run.sh"
# Per-run random suffix for mutant filenames: parallel suites share
# $REPO_ROOT/scripts, so a fixed name would let two runs clobber each
# other. Cleanup removes only the file this run created.
_MUTANT_SUFFIX="$$-$RANDOM-$RANDOM"
# Intermediate files used while generating mutants live under TEST_TMP, never
# next to scripts/.
_iso_mutant_tmp() {
  printf '%s/%s.tmp\n' "$TEST_TMP" "${1##*/}"
}
# _iso_poll <attempts> <interval> <shell-cmd...>: re-evaluate the command
# every interval until it exits 0 (return 0) or the attempts run out
# (return 1). Replaces fixed "sleep, then check once" waits so a case
# proceeds the moment its condition holds instead of paying the whole
# sleep under load.
_iso_poll() {
  local _attempts="$1" _interval="$2"; shift 2
  local _i
  for (( _i = 0; _i < _attempts; _i++ )); do
    if "$@"; then return 0; fi
    sleep "$_interval"
  done
  "$@"
}
# Exclusive-flock probes used by the signal cases: the inner command holds an
# exclusive flock on a workdir file, and the outer side verifies the lock is
# held before the signal and released afterwards (namespace PIDs recorded
# inside are not host PIDs and can never be checked from outside).
_iso_lock_held() {
  timeout -k 5 5 flock -n "$1" true >/dev/null 2>&1 && return 1
  return 0
}
_iso_lock_free() {
  timeout -k 5 5 flock -n "$1" true >/dev/null 2>&1
}
# Round 12/16: cleanup may only signal PIDs/process groups/paths this suite
# itself registered, and only when the path or command line still matches the
# registration. _ISO_OWN_PIDS holds recorded child PIDs (checked to still name
# this shell as parent), _ISO_OWN_PATHS registered files/dirs outside
# TEST_TMP (exact path only), _ISO_OWN_GROUPS filler process groups (leader
# command line must carry the registered marker), and _ISO_OWN_SCOPES
# transient systemd user scopes. Signal traps and EXIT all run the same guarded
# cleanup, so an interrupted run leaves nothing behind; subshells inherit the
# EXIT trap and are skipped by the BASHPID guard.
_ISO_OWN_PIDS=()
_ISO_OWN_PATHS=()
_ISO_OWN_GROUPS=()
_ISO_OWN_SCOPES=()
_iso_own_file() { [ -n "${1:-}" ] && _ISO_OWN_PATHS+=("file|$1"); }
_iso_own_dir() { [ -n "${1:-}" ] && _ISO_OWN_PATHS+=("dir|$1"); }
_iso_own_group() { [ -n "${1:-}" ] && [ -n "${2:-}" ] && _ISO_OWN_GROUPS+=("$1|$2"); }
_iso_own_scope() { [ -n "${1:-}" ] && _ISO_OWN_SCOPES+=("$1"); }
_iso_own_live() { # <pid>: 1 when <pid> is a live child of this shell
  local _pid="${1:-}" _ppid
  [ -n "$_pid" ] && case "$_pid" in *[!0-9]*) return 1 ;; esac || return 1
  [ "$_pid" -gt 1 ] 2>/dev/null || return 1
  _ppid="$(timeout -k 5 10 ps -o ppid= -p "$_pid" 2>/dev/null | tr -d '[:space:]' || true)"
  [ "$_ppid" = "$$" ]
}
_iso_cmdline_matches() { # <pid> <needle>
  local _c=""
  [ -n "${1:-}" ] && [ -n "${2:-}" ] || return 1
  [ -r "/proc/$1/cmdline" ] || return 1
  _c="$(timeout -k 5 5 tr '\000' ' ' < "/proc/$1/cmdline" 2>/dev/null || true)"
  case "$_c" in *"$2"*) return 0 ;; esac
  return 1
}
_iso_reap_own() { # TERM then KILL registered live children only
  local _pid _i
  for _pid in "${_ISO_OWN_PIDS[@]}"; do
    _iso_own_live "$_pid" || continue
    kill -TERM "$_pid" 2>/dev/null || true
    for _i in 1 2 3 4 5 6 7 8 9 10; do
      _iso_own_live "$_pid" || break
      sleep 0.1
    done
    _iso_own_live "$_pid" && kill -KILL "$_pid" 2>/dev/null || true
    wait "$_pid" 2>/dev/null || true
  done
  _ISO_OWN_PIDS=()
}
_iso_reap_groups() {
  local _e _pgid _marker _i
  for _e in "${_ISO_OWN_GROUPS[@]}"; do
    _pgid="${_e%%|*}"; _marker="${_e#*|}"
    case "$_pgid" in ''|*[!0-9]*) continue ;; esac
    [ "$_pgid" -gt 1 ] 2>/dev/null || continue
    _iso_cmdline_matches "$_pgid" "$_marker" || continue
    kill -KILL -"$_pgid" 2>/dev/null || true
    for _i in 1 2 3 4 5; do
      _iso_cmdline_matches "$_pgid" "$_marker" || break
      sleep 0.1
    done
  done
  _ISO_OWN_GROUPS=()
}
_iso_remove_own_paths() {
  local _e _kind _path
  for _e in "${_ISO_OWN_PATHS[@]}"; do
    _kind="${_e%%|*}"; _path="${_e#*|}"
    case "$_path" in ''|/*) ;; *) continue ;; esac
    [ -n "$_path" ] || continue
    if [ "$_kind" = "dir" ]; then
      if [ -L "$_path" ]; then
        timeout -k 5 10 rm -f -- "$_path" 2>/dev/null || true
      elif [ -d "$_path" ]; then
        timeout -k 5 10 chmod -R u+rwx -- "$_path" 2>/dev/null || true
        timeout -k 5 10 rm -rf -- "$_path" 2>/dev/null || true
      fi
    else
      timeout -k 5 10 rm -f -- "$_path" 2>/dev/null || true
    fi
  done
  _ISO_OWN_PATHS=()
}
_iso_reap_own_scopes() {
  local _u
  if command -v systemctl >/dev/null 2>&1; then
    for _u in "${_ISO_OWN_SCOPES[@]}"; do
      case "$_u" in ''|*[!A-Za-z0-9_.@-]*) continue ;; esac
      timeout -k 5 10 systemctl --user stop "$_u" >/dev/null 2>&1 || true
    done
  fi
  _ISO_OWN_SCOPES=()
}
_iso_cleanup_all() {
  [ "${BASHPID:-}" = "${__TEST_TOP_BASHPID:-}" ] || return 0
  [ "${__ISO_CLEANED:-0}" = "1" ] && return 0
  __ISO_CLEANED=1
  trap '' TERM INT HUP
  _iso_reap_groups
  _iso_reap_own_scopes
  _iso_reap_own
  _iso_remove_own_paths
  cleanup_test_tmp
}
# Chain after lib.sh's cleanup_test_tmp (a plain `trap` would replace it):
# reap this suite's own registered children/paths first, then remove TEST_TMP.
trap _iso_cleanup_all EXIT
trap '_iso_cleanup_all; exit 143' TERM
trap '_iso_cleanup_all; exit 130' INT
trap '_iso_cleanup_all; exit 129' HUP
unset AUTOPILOT_ISO_TMP_PARENT AUTOPILOT_ISOLATED AUTOPILOT_ISO_MARKER \
  AUTOPILOT_ISO_TOKEN AUTOPILOT_ISO_OUTER_PIDNS AUTOPILOT_ISO_TEST_HIDE_CHANNELS \
  DBUS_SESSION_BUS_ADDRESS TMUX TMUX_PANE TMUX_TMPDIR 2>/dev/null || true

if [ ! -x "$ISO" ]; then fail "isolated-run.sh missing or not executable: $ISO"; finalize_test; fi

# --- Round 15: signal-case launcher ------------------------------------------
# This host's timeout is uutils timeout: as a background job it ignores INT,
# and on TERM it returns 124 itself instead of the script's exit code. Signal
# cases therefore must not put `timeout` around the script under test. This
# small python3 launcher resets INT/TERM to the default disposition before
# starting the script, waits up to 10s for the inner command to write a start
# file (explicit no-start failure otherwise), sends the requested signal
# directly to the script PID, waits up to 20s (force-killing the script and
# reporting status=stuck when it hangs), and prints:
#   rc=<shell-style rc> elapsed=<seconds after the signal> status=ok|no-start|stuck
ISO_SIGNAL_LAUNCHER="$TEST_TMP/iso-signal-launcher.py"
cat > "$ISO_SIGNAL_LAUNCHER" <<'PY'
import fcntl
import os
import signal
import subprocess
import sys
import time


def lock_held(path):
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return None
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:
            return None
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    finally:
        os.close(fd)


def main():
    if len(sys.argv) < 4:
        print("rc=2 elapsed=0.000 status=usage", flush=True)
        return 0
    sig_name = sys.argv[1].upper()
    start_path = sys.argv[2]
    cmd = sys.argv[3:]
    sig = getattr(signal, "SIG" + sig_name, None)
    if not isinstance(sig, int):
        print("rc=2 elapsed=0.000 status=bad-signal", flush=True)
        return 0
    signal.signal(signal.SIGINT, signal.SIG_DFL)
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL)
    start_deadline = time.monotonic() + 10.0
    started = False
    while time.monotonic() < start_deadline:
        if os.path.exists(start_path):
            started = True
            break
        if proc.poll() is not None:
            break
        time.sleep(0.02)
    if not started:
        if proc.poll() is None:
            proc.kill()
        try:
            proc.wait(timeout=5.0)
        except Exception:
            pass
        rc = proc.returncode
        shell_rc = 128 + (-rc) if rc is not None and rc < 0 else (rc if rc is not None else 1)
        print("rc=%d elapsed=0.000 lock=none status=no-start" % shell_rc, flush=True)
        return 0
    lock_path = os.environ.get("ISO_SIGNAL_LOCK", "")
    lock_state = "none"
    if lock_path:
        lock_state = "missing"
        lock_deadline = time.monotonic() + 10.0
        while time.monotonic() < lock_deadline:
            if lock_held(lock_path):
                lock_state = "held"
                break
            if proc.poll() is not None:
                break
            time.sleep(0.02)
        if lock_state != "held":
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            try:
                proc.wait(timeout=5.0)
            except Exception:
                pass
            rc = proc.returncode
            shell_rc = 128 + (-rc) if rc is not None and rc < 0 else (rc if rc is not None else 1)
            print("rc=%d elapsed=0.000 lock=%s status=no-lock" % (shell_rc, lock_state), flush=True)
            return 0
    t0 = time.monotonic()
    try:
        os.kill(proc.pid, sig)
    except ProcessLookupError:
        pass
    status = "ok"
    try:
        proc.wait(timeout=20.0)
    except subprocess.TimeoutExpired:
        status = "stuck"
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            pass
    elapsed = time.monotonic() - t0
    rc = proc.returncode
    shell_rc = 128 + (-rc) if rc is not None and rc < 0 else (rc if rc is not None else 1)
    print("rc=%d elapsed=%.3f lock=%s status=%s" % (shell_rc, elapsed, lock_state, status), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
PY
# Parse the launcher's single result line into _ISO_SIG_RC / _ISO_SIG_ELAPSED /
# _ISO_SIG_STATUS. Missing fields stay empty so the caller's assertions fail.
_iso_signal_result() {
  local _out="$1" _line
  _ISO_SIG_RC=""
  _ISO_SIG_ELAPSED=""
  _ISO_SIG_STATUS=""
  while IFS= read -r _line; do
    case "$_line" in
      rc=*\ elapsed=*\ status=*)
        _ISO_SIG_RC="${_line#rc=}"; _ISO_SIG_RC="${_ISO_SIG_RC%% *}"
        _ISO_SIG_ELAPSED="${_line#*elapsed=}"; _ISO_SIG_ELAPSED="${_ISO_SIG_ELAPSED%% *}"
        _ISO_SIG_STATUS="${_line##*status=}"
        ;;
    esac
  done <<EOF
$_out
EOF
}
# 0 while <pid> is a live, non-zombie process; a zombie or reaped PID is gone.
_iso_live_pid() {
  local _pid="${1:-}" _stat _rest _state
  case "$_pid" in ''|*[!0-9]*) return 1 ;; esac
  [ "$_pid" -gt 1 ] 2>/dev/null || return 1
  kill -0 "$_pid" 2>/dev/null || return 1
  read -r _stat 2>/dev/null < "/proc/$_pid/stat" || return 1
  _rest="${_stat##*) }"
  _state="${_rest%% *}"
  [ -n "$_state" ] && [ "$_state" != "Z" ]
}

# --- Usage: no command -> exit 2 + usage line -------------------------------
OUT="$(timeout -k 5 30 bash "$ISO" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "no command exits 2"
assert_contains "$OUT" "Usage" "no command prints usage"
OUT="$(timeout -k 5 30 bash "$ISO" -- 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "'--' alone exits 2"

# --- Fail-closed: no bwrap on PATH -> 97, command never runs ----------------
FAKE_BIN="$TEST_TMP/no-bwrap-bin"
timeout -k 5 10 mkdir -p "$FAKE_BIN"
for _u in bash sh mktemp mkdir rm cat readlink printf timeout; do
  _p="$(command -v "$_u" 2>/dev/null || true)"
  [ -n "$_p" ] && ln -sf "$_p" "$FAKE_BIN/$_u"
done
NO_BWRAP_WORK="$TEST_TMP/no-bwrap-work"
timeout -k 5 10 mkdir -p "$NO_BWRAP_WORK"
MARKER_OUT="$NO_BWRAP_WORK/bwrap-absent-marker"
# PATH has no touch, so the marker is written with the shell's `: > file`
# builtin. Prove first that the same fake PATH can perform that exact write,
# then remove the marker and confirm the isolated run never recreates it.
timeout -k 5 10 rm -f -- "$MARKER_OUT"
if timeout -k 5 10 env PATH="$FAKE_BIN" sh -c ': > "$1"' _ "$MARKER_OUT"; then
  assert_file_exists "$MARKER_OUT" "no-bwrap fake PATH can write the marker with shell redirection"
else
  fail "no-bwrap fake PATH cannot write the marker with shell redirection"
fi
timeout -k 5 10 rm -f -- "$MARKER_OUT"
assert_file_absent "$MARKER_OUT" "no-bwrap marker removed before the isolated run"
OUT="$(timeout -k 5 30 env PATH="$FAKE_BIN" bash "$ISO" --workdir "$NO_BWRAP_WORK" -- sh -c ': > "$1"' _ "$MARKER_OUT" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "bwrap absent exits 97"
assert_file_absent "$MARKER_OUT" "bwrap absent: command is not executed"

# --- Round 3: workdir/home refusal (no namespace needed: exits before bwrap) --
# Fake home whose account-database home is also faked: a stub getent answers
# only the passwd lookup, so neither the real home nor the real account home
# is ever used. The stub is first on PATH for these cases only.
R3_HOME="$TEST_TMP/r3-home"
R3_WORK="$TEST_TMP/r3-work"
R3_FAKE_BIN="$TEST_TMP/r3-bin"
mkdir -p "$R3_HOME" "$R3_WORK" "$R3_FAKE_BIN"
cat > "$R3_FAKE_BIN/getent" <<EOF
#!/bin/sh
# Fake account database: the only user resolves to the fake home.
if [ "\$1" = "passwd" ]; then
  printf 'testuser:x:1000:1000:Test User::%s:/bin/sh\n' "$R3_HOME"
  exit 0
fi
exec /usr/bin/getent "\$@"
EOF
chmod +x "$R3_FAKE_BIN/getent"
R3_PATH="$R3_FAKE_BIN:$PATH"

# Running from inside the fake home (not a git repo) must refuse with exit 2
# and the command must never run.
R3_MARKER="$R3_HOME/r3-home-marker"
timeout -k 5 10 rm -f -- "$R3_MARKER"
(cd "$R3_HOME" && timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" -- touch "$R3_MARKER" 2>/dev/null); RC=$?
assert_exit_code "$RC" 2 "running from the fake home exits 2"
assert_file_absent "$R3_MARKER" "home workdir refusal: command never ran"

# --workdir pointing at the fake home is refused, too.
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R3_HOME" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--workdir at the home exits 2"
assert_contains "$OUT" "refus" "--workdir at the home prints a refusal reason"

# --workdir at the root is refused, and --rw at the home is refused.
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir / -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--workdir at the root exits 2"
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R3_WORK" --rw "$R3_HOME" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--rw at the home exits 2"
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R3_WORK" --rw / -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 16: --rw at the root exits 2"

# A workdir under the home whose first component is not a login name is not
# refused for the homeish reason (on a host without namespaces it exits 97
# instead; either way it must not print the home refusal). A first-level
# login directory under the home is refused.
mkdir -p "$R3_HOME/proj/sub"
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R3_HOME/proj" -- true 2>&1)"; RC=$?
case "$OUT" in
  *refus*home*) fail "workdir under home (non-login first component) refused as homeish" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
mkdir -p "$R3_HOME/.config/app"
OUT="$(timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R3_HOME/.config/app" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--workdir under a first-level login directory exits 2"

# --- Cleanup must not scan the host's process table (round 10) -------------
# The old EXIT cleanup ran _iso_tmp_has_processes, one readlink per
# /proc/[0-9]*/cwd, before deleting the private /tmp: on a host with
# thousands of processes the cleanup took minutes and an outer timeout's
# TERM could not stop it, because TERM re-entered the same cleanup. bwrap
# has its own PID namespace and is waited on, so no process scan is
# needed. These timing cases therefore run BEFORE the namespace probe:
# the probe-failure path still allocates a private /tmp, then exits 97
# through the cleanup trap, and the refusal path never allocates one.
# A normal `true` run (exit 0 on a namespace-capable host, 97 when the
# probe fails) and a rejected --workdir run (exit 2) must each finish
# end-to-end in under 10 seconds. Every command is prefixed with timeout.
_iso_r10_work="$TEST_TMP/r10-work"; mkdir -p "$_iso_r10_work"
_iso_r10_parent="$TEST_TMP/r10-iso-parent"; mkdir -p "$_iso_r10_parent"
_iso_r10_start=$(timeout -k 5 10 date +%s%N)
timeout -k 5 30 env AUTOPILOT_ISO_TMP_PARENT="$_iso_r10_parent" \
  timeout -k 5 30 bash "$ISO" --workdir "$_iso_r10_work" -- true >/dev/null 2>&1
_iso_r10_rc=$?
_iso_r10_elapsed=$(timeout -k 5 10 awk -v s="$_iso_r10_start" -v e="$(timeout -k 5 10 date +%s%N)" \
  'BEGIN{printf "%.2f", (e-s)/1e9}')
case "$_iso_r10_rc" in
  0|97) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "round 10: normal run exits $_iso_r10_rc, expected 0 (or 97 without namespaces)" ;;
esac
timeout -k 5 10 awk -v e="$_iso_r10_elapsed" 'BEGIN{exit !(e < 10)}' \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
  || fail "round 10: normal run took ${_iso_r10_elapsed}s, expected < 10s"
timeout -k 5 10 find "$_iso_r10_parent" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | grep -q . \
  && fail "round 10: normal run leaked a private /tmp dir" \
  || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
_iso_r10_start=$(timeout -k 5 10 date +%s%N)
timeout -k 5 30 bash "$ISO" --workdir "$TEST_TMP/r10-no-such-dir" -- true >/dev/null 2>&1
_iso_r10_rc=$?
_iso_r10_elapsed=$(timeout -k 5 10 awk -v s="$_iso_r10_start" -v e="$(timeout -k 5 10 date +%s%N)" \
  'BEGIN{printf "%.2f", (e-s)/1e9}')
assert_exit_code "$_iso_r10_rc" 2 "round 10: rejected --workdir exits 2"
timeout -k 5 10 awk -v e="$_iso_r10_elapsed" 'BEGIN{exit !(e < 10)}' \
  && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
  || fail "round 10: rejected --workdir took ${_iso_r10_elapsed}s, expected < 10s"

# Negative control for the timing case: re-add the per-process scan to a
# copy of the script, then put a fake readlink first on PATH that sleeps
# 0.05s on every call, with 300 filler processes alive. The scan then
# takes ~300 * 0.05s (~15s, well past the 10s budget) even on an empty
# host, while the fixed script is unaffected (it never calls readlink on
# /proc/*/cwd). If the mutant still finishes under 10s, the timing case
# is not actually detecting the scan.
R10_FAKE_BIN="$TEST_TMP/r10-bin"; mkdir -p "$R10_FAKE_BIN"
cat > "$R10_FAKE_BIN/readlink" <<'R10EOF'
#!/bin/sh
# Fake readlink: 0.05s per call, then delegate to the real one.
timeout -k 5 10 sleep 0.05
exec /usr/bin/readlink "$@"
R10EOF
chmod +x "$R10_FAKE_BIN/readlink"
R10_MUTANT="$REPO_ROOT/scripts/isolated-run-procscan-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R10_MUTANT"
cp "$ISO" "$R10_MUTANT"
# Re-insert the old _iso_tmp_has_processes definition right before
# _iso_cleanup and restore the scan inside the retry loop. The awk guard
# fires only when both anchors are still present; a missed anchor leaves
# the mutant identical and the cmp check below fails loudly.
awk '
  /^_iso_cleanup\(\) \{/ && !inserted {
    print "_iso_tmp_has_processes() {"
    print "  local _p _cwd"
    print "  for _p in /proc/[0-9]*; do"
    print "    [ \"$_p\" = \"/proc/$$\" ] && continue"
    print "    _cwd=\"$(readlink \"$_p/cwd\" 2>/dev/null || true)\""
    print "    case \"$_cwd\" in"
    print "      \"$_iso_tmp\"|\"$_iso_tmp\"/*) return 0 ;;"
    print "    esac"
    print "  done"
    print "  return 1"
    print "}"
    inserted = 1
  }
  /rm -rf -- "\$_iso_tmp" 2>\/dev\/null \|\| true/ && !scanned {
    print "          if _iso_tmp_has_processes; then sleep 0.2; fi"
    scanned = 1
  }
  { print }
' "$R10_MUTANT" > "$(_iso_mutant_tmp "$R10_MUTANT")" && mv "$(_iso_mutant_tmp "$R10_MUTANT")" "$R10_MUTANT"
if cmp -s "$ISO" "$R10_MUTANT"; then
  fail "round 10: process-scan mutant did not change the script (anchor drifted)"
else
  bash -n "$R10_MUTANT" || fail "round 10: process-scan mutant fails bash -n"
  # 300 filler processes in a dedicated process group, registered with a
  # unique command-line marker so cleanup only kills a group whose leader
  # command line still matches the registration.
  R10_FILLER_MARK="r10-filler-$$-$RANDOM"
  setsid bash -c 'for _i in $(seq 1 300); do timeout -k 5 30 sleep 30 & done; wait' _ "$R10_FILLER_MARK" >/dev/null 2>&1 &
  _R10_FILLER_PGID=$!
  _iso_own_group "$_R10_FILLER_PGID" "$R10_FILLER_MARK"
  _ISO_OWN_PIDS+=("$_R10_FILLER_PGID")
  # Wait until the fillers are actually alive before timing the mutant.
  _r10_ready=0
  for _i in $(seq 1 50); do
    if [ "$(timeout -k 5 10 bash -c 'ls -d /proc/[0-9]* 2>/dev/null | wc -l')" -ge 300 ]; then _r10_ready=1; break; fi
    timeout -k 5 10 sleep 0.1
  done
  if [ "$_r10_ready" -eq 0 ]; then
    fail "round 10: filler processes never reached 300 (got $(timeout -k 5 10 bash -c 'ls -d /proc/[0-9]* 2>/dev/null | wc -l'))"
  else
    # The mutant run is bounded by timeout -k 2 12: on a busy host the
    # per-process scan can take minutes and an outer TERM alone cannot stop
    # it (the cleanup trap re-enters the scan). -k 2 escalates to KILL, so a
    # run that outlives the 12s budget is killed and its exit code (124 on
    # TERM, 137 after the KILL) is itself the expected >= 10s red result —
    # the elapsed-time check alone would report the same outcome but only
    # after the full scan finished.
    _r10_start=$(timeout -k 5 10 date +%s%N)
    timeout -k 2 12 env PATH="$R10_FAKE_BIN:$PATH" AUTOPILOT_ISO_TMP_PARENT="$_iso_r10_parent" \
      timeout -k 2 12 bash "$R10_MUTANT" --workdir "$_iso_r10_work" -- true >/dev/null 2>&1
    _r10_rc=$?
    _r10_elapsed=$(timeout -k 5 10 awk -v s="$_r10_start" -v e="$(timeout -k 5 10 date +%s%N)" \
      'BEGIN{printf "%.2f", (e-s)/1e9}')
    case "$_r10_rc" in
      124|137) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
      *) timeout -k 5 10 awk -v e="$_r10_elapsed" 'BEGIN{exit !(e >= 10)}' \
        && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) \
        || fail "negative control: process-scan mutant finished in ${_r10_elapsed}s (rc $_r10_rc, expected >= 10s under slow readlink)" ;;
    esac
  fi
  # The group leader is this test's own child, so a plain kill of the
  # group is safe here; the launcher is dropped from the recorded list
  # once the group is dead so the EXIT reap has nothing left to signal.
  kill -KILL -"$_R10_FILLER_PGID" 2>/dev/null || true
  wait "$_R10_FILLER_PGID" 2>/dev/null || true
  _ISO_OWN_PIDS=()
fi
rm -f -- "$R10_MUTANT"
assert_file_absent "$R10_MUTANT" "round 10: process-scan mutant removed"

# --- Round 11: reaped PIDs must never be signalled ---------------------------
# A `wait` that returned leaves _iso_bwrap_pid holding a number the kernel
# may recycle; the EXIT cleanup then signalled whatever process reused it.
# These cases use a fake bwrap that execs the command, so no real namespace
# is needed and they run before the namespace probe below. First, a copy
# whose _iso_bwrap_pid is poisoned at exit with the PID of an unrelated
# sleep the test started: the sleep must survive. Second, the helper's
# guard must reject empty/0/1/non-numeric values without calling kill.
R11_FAKE_BIN="$TEST_TMP/r11-bin"
R11_WORK="$TEST_TMP/r11-work"
R11_PARENT="$TEST_TMP/r11-iso-parent"
mkdir -p "$R11_FAKE_BIN" "$R11_WORK" "$R11_PARENT"
printf '%s\n' '#!/usr/bin/env bash' \
  'while [ $# -gt 0 ]; do' \
  '  if [ "$1" = "--" ]; then shift; exec "$@"; fi' \
  '  shift' \
  'done' \
  'exit 97' > "$R11_FAKE_BIN/bwrap"
chmod +x "$R11_FAKE_BIN/bwrap"
R11_MUTANT="$REPO_ROOT/scripts/isolated-run-stalepid-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R11_MUTANT"
cp "$ISO" "$R11_MUTANT"
awk '/^exit "\$_iso_rc"$/{print "  _iso_bwrap_pid=\"${_iso_poison_pid:-}\""} {print}' \
  "$R11_MUTANT" > "$(_iso_mutant_tmp "$R11_MUTANT")" && mv "$(_iso_mutant_tmp "$R11_MUTANT")" "$R11_MUTANT"
if cmp -s "$ISO" "$R11_MUTANT"; then
  fail "round 11: stale-PID mutant did not change the script (anchor drifted)"
else
  bash -n "$R11_MUTANT" || fail "round 11: stale-PID mutant fails bash -n"
  # The victim is the test's own sleep, not a child of the script under
  # test: a cleanup that signals the stale number kills it. Record it so
  # the EXIT reap can take it down if this case fails partway.
  sleep 30 & _r11_victim=$!
  _ISO_OWN_PIDS+=("$_r11_victim")
  _iso_poll 10 0.1 bash -c 'kill -0 "$1" 2>/dev/null' _ "$_r11_victim"
  # The mutant is bounded by timeout -k 5 60: it is expected to finish
  # normally and exit 0.
  timeout -k 5 60 env -u TMPDIR PATH="$R11_FAKE_BIN:$PATH" \
    AUTOPILOT_ISO_TMP_PARENT="$R11_PARENT" _iso_poison_pid="$_r11_victim" \
    timeout -k 5 60 bash "$R11_MUTANT" --workdir "$R11_WORK" -- true >/dev/null 2>&1
  _r11_rc=$?
  case "$_r11_rc" in
    0) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "round 11: poisoned stale-PID copy exited $_r11_rc, expected 0" ;;
  esac
  if kill -0 "$_r11_victim" 2>/dev/null; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "round 11: stale PID cleanup killed unrelated sleep $_r11_victim"
  fi
  kill -TERM "$_r11_victim" 2>/dev/null; wait "$_r11_victim" 2>/dev/null || true
  _ISO_OWN_PIDS=()
fi
rm -f -- "$R11_MUTANT"
assert_file_absent "$R11_MUTANT" "round 11: stale-PID mutant removed"

# Guard cases: source only the three helpers and shadow `kill` with a
# recorder, then probe empty, 0, 1, and non-numeric values. None of them
# may reach kill. (kill is a shell builtin, so the shadow must be a
# function, not a PATH stub.)
_R11_HELPERS="$(mktemp "$TEST_TMP/r11-helpers.XXXXXX" 2>/dev/null || true)"
if [ -z "$_R11_HELPERS" ] || ! grep -q '^_iso_signal_pid() {' "$ISO"; then
  fail "round 11: signal helper _iso_signal_pid not found in $ISO"
fi
if [ -n "$_R11_HELPERS" ]; then
  awk '/^_iso_pid_is_own_live\(\) \{/,/^_iso_reap_child\(\) \{/' "$ISO" \
    | sed '/^_iso_reap_child/,$d' > "$_R11_HELPERS"
  awk '/^_iso_reap_child\(\) \{/,/^}/' "$ISO" >> "$_R11_HELPERS"
  timeout -k 5 10 bash -n "$_R11_HELPERS" || fail "round 11: helper extraction fails bash -n"
  _r11_kill_log="$TEST_TMP/r11-kill-log"
  timeout -k 5 30 bash -c '
    _log="$1"
    kill() { printf "kill %s\n" "$*" >> "$_log"; }
    kill __record_probe__
    _iso_bwrap_pid=""
    . "$2"
    for _v in "" 0 1 -1 -42 abc 12x; do
      _iso_signal_pid TERM "$_v" || true
    done
  ' _ "$_r11_kill_log" "$_R11_HELPERS" 2>/dev/null
  if [ ! -s "$_r11_kill_log" ] || ! grep -qx 'kill __record_probe__' "$_r11_kill_log"; then
    fail "round 11: fake kill recorder did not record the probe call (log missing or empty)"
  elif [ "$(wc -l < "$_r11_kill_log")" -ne 1 ] || grep -vqx 'kill __record_probe__' "$_r11_kill_log"; then
    fail "round 11: signal helper called kill for an invalid PID: $(cat "$_r11_kill_log")"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  rm -f -- "$_R11_HELPERS"
fi
# --- Fleet tmux vars on the isolated-run argv (no real namespace, no tmux) ---
# A fake bwrap records the argv and execs the command, so this runs on a host
# that cannot create a user namespace. The command itself is not sandboxed here;
# reachability inside a real namespace is covered by dispatch-hetero-sandbox-notmux.
RFT_BIN="$TEST_TMP/rft-bin"
RFT_WORK="$TEST_TMP/rft-work"
RFT_HOME="$TEST_TMP/rft-home"
RFT_LOG="$TEST_TMP/rft-argv"
mkdir -p "$RFT_BIN" "$RFT_WORK" "$RFT_HOME"
cat > "$RFT_BIN/bwrap" <<'EOF'
#!/usr/bin/env bash
# The namespace probe has no AUTOPILOT_ISOLATED setenv; succeed without exec.
case " $* " in
  *" AUTOPILOT_ISOLATED "*) ;;
  *) exit 0 ;;
esac
printf '%s\n' "$@" > "$RFT_ARGV_LOG"
cmd=()
while [ $# -gt 0 ]; do
  case "$1" in
    --unsetenv) shift; unset "$1"; shift ;;
    --) shift; cmd=("$@"); break ;;
    *) shift ;;
  esac
done
exec "${cmd[@]}"
EOF
chmod +x "$RFT_BIN/bwrap"
RFT_PLAIN="$TEST_TMP/rft-plain"
mkdir -p "$RFT_PLAIN"
printf 'sock\n' > "$RFT_PLAIN/s.sock"
printf 'sib\n' > "$RFT_PLAIN/other"
unset TMUX TMUX_PANE TMUX_TMPDIR FLEET_TMUX FLEET_TMUX_TMPDIR FLEET_TMUX_SANDBOX
OUT="$(env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR -u FLEET_TMUX -u FLEET_TMUX_TMPDIR -u FLEET_TMUX_SANDBOX \
  PATH="$RFT_BIN:$PATH" RFT_ARGV_LOG="$RFT_LOG" HOME="$RFT_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$RFT_WORK" -- \
  sh -c 'printf "FT=[%s]\nTM=[%s]\n" "${FLEET_TMUX-}" "${TMUX-}"' 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "isolated-run with no fleet vars still runs under the fake bwrap"
assert_contains "$OUT" "FT=[]" "isolated-run with no fleet vars: FLEET_TMUX is empty inside"
if grep -q -- '--unsetenv FLEET_TMUX' "$RFT_LOG"; then
  fail "isolated-run argv gained --unsetenv FLEET_TMUX when the three were unset"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
: > "$RFT_LOG"
OUT="$(env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR -u FLEET_TMUX_TMPDIR -u FLEET_TMUX_SANDBOX \
  FLEET_TMUX="" PATH="$RFT_BIN:$PATH" RFT_ARGV_LOG="$RFT_LOG" HOME="$RFT_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$RFT_WORK" -- \
  sh -c 'if [ "${FLEET_TMUX+x}" ]; then echo PRESENT; else echo ABSENT; fi' 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "isolated-run with empty fleet variable succeeds"
assert_contains "$OUT" "ABSENT" "isolated-run removes an explicitly empty FLEET_TMUX"
assert_contains "$(paste -sd' ' "$RFT_LOG")" "--unsetenv FLEET_TMUX --unsetenv FLEET_TMUX_TMPDIR --unsetenv FLEET_TMUX_SANDBOX" "empty fleet variable unsets all three"
: > "$RFT_LOG"
OUT="$(env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR \
  FLEET_TMUX="$RFT_PLAIN/s.sock,4,1" FLEET_TMUX_TMPDIR="" FLEET_TMUX_SANDBOX=sandbox \
  PATH="$RFT_BIN:$PATH" RFT_ARGV_LOG="$RFT_LOG" HOME="$RFT_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$RFT_WORK" -- \
  sh -c 'printf "FT=[%s]\nTS=[%s]\nTM=[%s]\n" "${FLEET_TMUX-}" "${FLEET_TMUX_SANDBOX-}" "${TMUX-}"' 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "isolated-run with fleet vars runs under the fake bwrap"
assert_contains "$OUT" "FT=[]" "isolated-run unsets FLEET_TMUX inside"
assert_contains "$OUT" "TS=[]" "isolated-run unsets FLEET_TMUX_SANDBOX inside"
assert_contains "$OUT" "TM=[]" "isolated-run still unsets TMUX when fleet vars are set"
RFT_ARGV_TEXT="$(paste -sd' ' "$RFT_LOG")"
assert_contains "$RFT_ARGV_TEXT" "--unsetenv FLEET_TMUX" "isolated-run argv unsets FLEET_TMUX when it is set"
assert_contains "$RFT_ARGV_TEXT" "--ro-bind /dev/null $RFT_PLAIN/s.sock" \
  "isolated-run covers only the plain socket file"
assert_not_contains "$RFT_ARGV_TEXT" "--tmpfs $RFT_PLAIN" \
  "isolated-run does not cover the plain socket directory"
# Negative: drop the fleet --unsetenv block. The inside probe must show FLEET_TMUX.
RFT_MUT="$REPO_ROOT/scripts/isolated-run-fleet-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$RFT_MUT"
awk '
  /^if \[ -n .*FLEET_TMUX\+x/ { skip=1 }
  skip && /^fi$/ { skip=0; next }
  skip { next }
  { print }
' "$ISO" > "$RFT_MUT"
chmod +x "$RFT_MUT"
if grep -q -- '--unsetenv FLEET_TMUX' "$RFT_MUT"; then
  fail "isolated-run fleet mutant still unsets FLEET_TMUX"
else
  OUT="$(env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR \
    FLEET_TMUX="$RFT_PLAIN/s.sock,4,1" FLEET_TMUX_SANDBOX=sandbox \
    PATH="$RFT_BIN:$PATH" RFT_ARGV_LOG="$RFT_LOG" HOME="$RFT_HOME" \
    timeout -k 5 30 bash "$RFT_MUT" --workdir "$RFT_WORK" -- \
    sh -c 'printf "FT=[%s]\n" "${FLEET_TMUX-}"' 2>&1)" || true
  case "$OUT" in
    *'FT=[]'*) fail "negative control: without fleet --unsetenv the child still saw an empty FLEET_TMUX" ;;
    *"FT=[$RFT_PLAIN/s.sock,4,1]"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "negative control: unexpected fleet probe: $(printf '%s' "$OUT" | head -c 200)" ;;
  esac
fi
rm -f -- "$RFT_MUT"
assert_file_absent "$RFT_MUT" "isolated-run fleet mutant removed"

# --- Round 14: pre-namespace validation and explanation cases ----------------
# Bad TMPDIR values are refused with exit 2 before any private directory is
# allocated, and the command never runs.
R14_TMP_PARENT="$TEST_TMP/r14-tmpdir-parent"
timeout -k 5 10 mkdir -p "$R14_TMP_PARENT"
for _r14_bad_tmp in "/tmp/r14/../escape" "relative-r14-tmp" "/"; do
  R14_TMP_MARKER="$R3_WORK/r14-tmpdir-marker"
  timeout -k 5 10 rm -f -- "$R14_TMP_MARKER"
  OUT="$(AUTOPILOT_ISO_TMP_PARENT="$R14_TMP_PARENT" TMPDIR="$_r14_bad_tmp" \
    timeout -k 5 30 bash "$ISO" --workdir "$R3_WORK" -- touch "$R14_TMP_MARKER" 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 14: bad TMPDIR '$_r14_bad_tmp' exits 2"
  assert_contains "$OUT" "TMPDIR" "round 14: bad TMPDIR '$_r14_bad_tmp' prints a refusal"
  assert_file_absent "$R14_TMP_MARKER" "round 14: bad TMPDIR '$_r14_bad_tmp': command never ran"
done
R14_TMP_LEFTOVER="$(timeout -k 5 10 find "$R14_TMP_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$R14_TMP_LEFTOVER" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "round 14: rejected TMPDIR allocated a private dir: $R14_TMP_LEFTOVER"; fi
# Negative control: dropping the TMPDIR check must stop refusing with exit 2.
R14_TMP_MUTANT="$REPO_ROOT/scripts/isolated-run-badtmpdir-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_TMP_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_TMP_MUTANT"
timeout -k 5 10 sed -i 's/^if _iso_tmpdir_is_bad; then$/if false; then/' "$R14_TMP_MUTANT"
if cmp -s "$ISO" "$R14_TMP_MUTANT"; then
  fail "round 14: bad-TMPDIR mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_TMP_MUTANT" || fail "round 14: bad-TMPDIR mutant fails bash -n"
  AUTOPILOT_ISO_TMP_PARENT="$R14_TMP_PARENT" TMPDIR="relative-r14-mutant-$$" \
    timeout -k 5 30 bash "$R14_TMP_MUTANT" --workdir "$R3_WORK" -- true >/dev/null 2>&1
  _r14_tmp_rc=$?
  if [ "$_r14_tmp_rc" -eq 2 ]; then
    fail "negative control: without the TMPDIR check the mutant still exited 2"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
timeout -k 5 10 rm -f -- "$R14_TMP_MUTANT"
assert_file_absent "$R14_TMP_MUTANT" "round 14: bad-TMPDIR mutant removed"

# Invalid git metadata is refused with exit 2: a workdir .git/commondir that
# does not point at a real common dir (missing objects/refs) and a gitdir
# resolving into a home executable directory.
R14_GIT_BAD="$TEST_TMP/r14-git-bad-commondir"
timeout -k 5 20 mkdir -p "$R14_GIT_BAD"
timeout -k 5 20 git -C "$R14_GIT_BAD" init -q
timeout -k 5 10 mkdir -p "$TEST_TMP/r14-not-git"
printf '%s\n' "$TEST_TMP/r14-not-git" > "$R14_GIT_BAD/.git/commondir"
R14_GIT_MARKER="$R14_GIT_BAD/r14-git-bad-marker"
timeout -k 5 10 rm -f -- "$R14_GIT_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R14_GIT_BAD" -- touch "$R14_GIT_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 14: invalid commondir exits 2"
assert_contains "$OUT" "git metadata" "round 14: invalid commondir prints a git metadata refusal"
assert_file_absent "$R14_GIT_MARKER" "round 14: invalid commondir: command never ran"
R14_EXE_GIT_REAL="$R3_HOME/.local/bin/fakegit"
timeout -k 5 10 mkdir -p "$R14_EXE_GIT_REAL/objects" "$R14_EXE_GIT_REAL/refs" "$TEST_TMP/r14-git-exe"
printf 'ref: refs/heads/main\n' > "$R14_EXE_GIT_REAL/HEAD"
printf 'gitdir: %s\n' "$R14_EXE_GIT_REAL" > "$TEST_TMP/r14-git-exe/.git"
R14_GIT_EXE_MARKER="$TEST_TMP/r14-git-exe/r14-git-exe-marker"
timeout -k 5 10 rm -f -- "$R14_GIT_EXE_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$TEST_TMP/r14-git-exe" -- touch "$R14_GIT_EXE_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 14: gitdir resolving into an executable home dir exits 2"
assert_contains "$OUT" "git" "round 14: executable-home gitdir prints a refusal"
assert_file_absent "$R14_GIT_EXE_MARKER" "round 14: executable-home gitdir: command never ran"
R14_GIT_MUTANT="$REPO_ROOT/scripts/isolated-run-badgit-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_GIT_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_GIT_MUTANT"
timeout -k 5 10 sed -i 's/^    \[ -n "\$_iso_cd_real" \] && \[ "\$_iso_cd_real" = "\$_iso_gitdir_real" \] \\$/    true \\/' "$R14_GIT_MUTANT"
timeout -k 5 10 sed -i 's/^      || _iso_git_refuse "git-common-dir is not itself"$/      || true/' "$R14_GIT_MUTANT"
timeout -k 5 10 sed -i 's/^    if _iso_is_sensitive_home_dir "\$_iso_g"; then$/    if false; then/' "$R14_GIT_MUTANT"
if cmp -s "$ISO" "$R14_GIT_MUTANT"; then
  fail "round 14: bad-git mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_GIT_MUTANT" || fail "round 14: bad-git mutant fails bash -n"
  HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$R14_GIT_MUTANT" --workdir "$R14_GIT_BAD" -- true >/dev/null 2>&1
  _r14_git_rc=$?
  if [ "$_r14_git_rc" -eq 2 ]; then
    fail "negative control: without git validation the commondir mutant still exited 2"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
timeout -k 5 10 rm -f -- "$R14_GIT_MUTANT"
assert_file_absent "$R14_GIT_MUTANT" "round 14: bad-git mutant removed"

# Round 16: linked-worktree gitdir must point back to this workdir's .git.
# Craft a structure with valid HEAD/objects/refs whose inner gitdir file
# points somewhere else; the real script refuses exit 2, and a mutant with
# the back-pointer check removed must stop refusing (reverse validation).
R16_BACK_BASE="$TEST_TMP/r16-git-back"
R16_BACK_COMMON="$R16_BACK_BASE/common"
R16_BACK_WORK="$R16_BACK_BASE/work"
timeout -k 5 10 mkdir -p "$R16_BACK_COMMON/.git/objects" "$R16_BACK_COMMON/.git/refs" \
  "$R16_BACK_COMMON/.git/worktrees/wt" "$R16_BACK_WORK" "$TEST_TMP/r16-other-work"
printf 'ref: refs/heads/main\n' > "$R16_BACK_COMMON/.git/worktrees/wt/HEAD"
printf 'gitdir: %s\n' "$R16_BACK_COMMON/.git/worktrees/wt" > "$R16_BACK_WORK/.git"
printf 'gitdir: %s\n' "$TEST_TMP/r16-other-work/.git" > "$TEST_TMP/r16-other-work/.git"
printf '%s\n' "$TEST_TMP/r16-other-work/.git" > "$R16_BACK_COMMON/.git/worktrees/wt/gitdir"
R16_BACK_MARKER="$R16_BACK_WORK/r16-back-marker"
timeout -k 5 10 rm -f -- "$R16_BACK_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R16_BACK_WORK" -- touch "$R16_BACK_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 16: worktree gitdir not pointing back exits 2"
assert_contains "$OUT" "git" "round 16: bad worktree back-pointer prints a git refusal"
assert_file_absent "$R16_BACK_MARKER" "round 16: bad worktree back-pointer never runs the command"
R16_BACK_MUTANT="$REPO_ROOT/scripts/isolated-run-r16-back-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R16_BACK_MUTANT"
timeout -k 5 10 cp "$ISO" "$R16_BACK_MUTANT"
timeout -k 5 10 sed -i 's#^  _iso_back_expect="\$(_iso_realpath "\$_iso_git_gitfile" 2>/dev/null || true)"$#  _iso_back_expect="$_iso_back_real"#' "$R16_BACK_MUTANT"
if cmp -s "$ISO" "$R16_BACK_MUTANT"; then
  fail "round 16: back-pointer mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R16_BACK_MUTANT" || fail "round 16: back-pointer mutant fails bash -n"
  timeout -k 5 30 env HOME="$R3_HOME" PATH="$R3_PATH" \
    bash "$R16_BACK_MUTANT" --workdir "$R16_BACK_WORK" -- true >/dev/null 2>&1
  _r16_back_rc=$?
  case "$_r16_back_rc" in
    0|97) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "negative control: without the back-pointer check the mutant exited $_r16_back_rc, expected allow (0, or 97 without namespaces)" ;;
  esac
fi
timeout -k 5 10 rm -f -- "$R16_BACK_MUTANT"
assert_file_absent "$R16_BACK_MUTANT" "round 16: back-pointer mutant removed"

# Round 16: the unwritable tool/.cargo/config list applies to --workdir and --rw.
timeout -k 5 10 mkdir -p "$R3_HOME/.local/lib" "$R3_HOME/.local/opt" "$R3_HOME/.local/share/uv" \
  "$R3_HOME/.rustup" "$R3_HOME/.bun" "$R3_HOME/.cargo/credentials.d" "$R3_HOME/.cargo/registry"
printf 'x\n' > "$R3_HOME/.gitconfig"
for _r16_sens in "$R3_HOME/.local/lib" "$R3_HOME/.local/opt" "$R3_HOME/.local/share/uv" \
  "$R3_HOME/.rustup" "$R3_HOME/.bun" "$R3_HOME/.gitconfig" "$R3_HOME/.cargo/credentials.d"; do
  OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R3_WORK" --rw "$_r16_sens" -- true 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 16: --rw sensitive path $_r16_sens exits 2"
done
for _r16_wd_sens in "$R3_HOME/.local/lib" "$R3_HOME/.cargo/credentials.d"; do
  OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$_r16_wd_sens" -- true 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 16: --workdir sensitive path $_r16_wd_sens exits 2"
done

# --- Round 17: git metadata file kinds, alternates removal, dual-path refusal
# .git/commondir as a named pipe must be refused exit 2 within 5 seconds
# without opening (reading) it.
R17_FIFO_REPO="$TEST_TMP/r17-commondir-fifo"
timeout -k 5 20 mkdir -p "$R17_FIFO_REPO"
timeout -k 5 20 git -C "$R17_FIFO_REPO" init -q
timeout -k 5 10 mkfifo "$R17_FIFO_REPO/.git/commondir"
R17_FIFO_MARKER="$R17_FIFO_REPO/r17-commondir-marker"
timeout -k 5 10 rm -f -- "$R17_FIFO_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 2 5 bash "$ISO" --workdir "$R17_FIFO_REPO" -- touch "$R17_FIFO_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 17: FIFO commondir exits 2 within 5s"
assert_contains "$OUT" "$R17_FIFO_REPO/.git/commondir" "round 17: FIFO commondir refusal names the path"
assert_file_absent "$R17_FIFO_MARKER" "round 17: FIFO commondir: command never ran"

# alternates is no longer read: a symlink to a fake login file must not leak
# its marker word, and no alternate warning is printed.
R17_ALT_MARKER="ISO_R17_ALT_SECRET_MARKER_$$_$RANDOM"
R17_ALT_LOGIN="$R3_HOME/.ssh/id_r17_secret"
timeout -k 5 10 mkdir -p "$R3_HOME/.ssh"
printf '%s\n' "$R17_ALT_MARKER" > "$R17_ALT_LOGIN"
R17_ALT_REPO="$TEST_TMP/r17-alt-repo"
timeout -k 5 20 mkdir -p "$R17_ALT_REPO"
timeout -k 5 20 git -C "$R17_ALT_REPO" init -q
timeout -k 5 10 mkdir -p "$R17_ALT_REPO/.git/objects/info"
timeout -k 5 10 ln -s "$R17_ALT_LOGIN" "$R17_ALT_REPO/.git/objects/info/alternates"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R17_ALT_REPO" -- true 2>&1)"; RC=$?
case "$RC" in
  0|97) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "round 17: alternates symlink workdir exited $RC, expected 0 (or 97 without namespaces)" ;;
esac
assert_not_contains "$OUT" "$R17_ALT_MARKER" "round 17: alternates symlink does not leak fake login marker"
assert_not_contains "$OUT" "alternate" "round 17: alternates file is not read or warned about"

# $HOME login config directory symlinked outside the home: --workdir, --rw and
# --ro all refuse exit 2 because the normalized user path is checked too. A
# mutant that checks only the resolved real path lets all three through.
R17_SYMLINK_HOME="$TEST_TMP/r17-symlink-home"
R17_SYMLINK_OUT="$TEST_TMP/r17-symlink-out"
R17_SYMLINK_WORK="$TEST_TMP/r17-symlink-work"
timeout -k 5 10 mkdir -p "$R17_SYMLINK_HOME" "$R17_SYMLINK_OUT" "$R17_SYMLINK_WORK"
timeout -k 5 10 ln -s "$R17_SYMLINK_OUT" "$R17_SYMLINK_HOME/.config"
for _r17_kind in workdir rw ro; do
  case "$_r17_kind" in
    workdir) _r17_args=(--workdir "$R17_SYMLINK_HOME/.config" --) ;;
    rw) _r17_args=(--workdir "$R17_SYMLINK_WORK" --rw "$R17_SYMLINK_HOME/.config" --) ;;
    ro) _r17_args=(--workdir "$R17_SYMLINK_WORK" --ro "$R17_SYMLINK_HOME/.config" --) ;;
  esac
  OUT="$(HOME="$R17_SYMLINK_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" "${_r17_args[@]}" true 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 17: symlinked login config via $_r17_kind exits 2"
done
R17_SYMLINK_MUTANT="$REPO_ROOT/scripts/isolated-run-r17-realonly-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R17_SYMLINK_MUTANT"
timeout -k 5 10 cp "$ISO" "$R17_SYMLINK_MUTANT"
timeout -k 5 10 sed -i 's#^  for _p in "\$_norm" "\$_real"; do$#  for _p in "$_real"; do#' "$R17_SYMLINK_MUTANT"
if timeout -k 5 10 cmp -s "$ISO" "$R17_SYMLINK_MUTANT"; then
  fail "round 17: real-only mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R17_SYMLINK_MUTANT" || fail "round 17: real-only mutant fails bash -n"
  _r17_realonly_allowed=1
  for _r17_kind in workdir rw ro; do
    case "$_r17_kind" in
      workdir) _r17_args=(--workdir "$R17_SYMLINK_HOME/.config" --) ;;
      rw) _r17_args=(--workdir "$R17_SYMLINK_WORK" --rw "$R17_SYMLINK_HOME/.config" --) ;;
      ro) _r17_args=(--workdir "$R17_SYMLINK_WORK" --ro "$R17_SYMLINK_HOME/.config" --) ;;
    esac
    HOME="$R17_SYMLINK_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$R17_SYMLINK_MUTANT" "${_r17_args[@]}" true >/dev/null 2>&1
    _r17_mut_rc=$?
    case "$_r17_mut_rc" in
      0|97) ;;
      *) _r17_realonly_allowed=0 ;;
    esac
  done
  if [ "$_r17_realonly_allowed" -eq 1 ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "negative control: real-only-path mutant still refused a symlinked login config"
  fi
fi
timeout -k 5 10 rm -f -- "$R17_SYMLINK_MUTANT"
assert_file_absent "$R17_SYMLINK_MUTANT" "round 17: real-only mutant removed"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R3_HOME" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 17: home workdir still refused"
assert_not_contains "$OUT" "$R17_ALT_MARKER" "round 17: refusal message does not leak fake login file content"

# Cache paths in .cargo itself, executable dirs or config dirs are refused
# exit 2 through the shared path check, naming the path.
timeout -k 5 10 mkdir -p "$R3_HOME/.cargo/credentials.d" "$R3_HOME/.npm-global" "$R3_HOME/.local/bin"
printf 'plain-marker\n' > "$R3_HOME/.cargo/credentials.d/creds.toml"
printf 'tool\n' > "$R3_HOME/.local/bin/r14-tool"
for _r14_cache in "$R3_HOME/.cargo" "$R3_HOME/.npm-global" "$R3_HOME/.local/bin" "$R3_HOME/.config/app"; do
  OUT="$(env -u CARGO_HOME HOME="$R3_HOME" PATH="$R3_PATH" CARGO_TARGET_DIR="$_r14_cache" \
    timeout -k 5 30 bash "$ISO" --workdir "$R3_WORK" -- true 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 17: unsafe cache $_r14_cache exits 2"
  assert_contains "$OUT" "refus" "round 17: unsafe cache $_r14_cache prints a refusal"
  assert_contains "$OUT" "$_r14_cache" "round 17: unsafe cache $_r14_cache is named"
done
R14_CACHE_MUTANT="$REPO_ROOT/scripts/isolated-run-badcache-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_CACHE_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_CACHE_MUTANT"
timeout -k 5 10 awk '/^_iso_is_sensitive_home_dir\(\) \{/ { print; print "  return 1"; next } { print }' \
  "$R14_CACHE_MUTANT" > "$(_iso_mutant_tmp "$R14_CACHE_MUTANT")"
timeout -k 5 10 mv "$(_iso_mutant_tmp "$R14_CACHE_MUTANT")" "$R14_CACHE_MUTANT"
if cmp -s "$ISO" "$R14_CACHE_MUTANT"; then
  fail "round 14: bad-cache mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_CACHE_MUTANT" || fail "round 14: bad-cache mutant fails bash -n"
  OUT_MUT="$(env -u CARGO_HOME HOME="$R3_HOME" PATH="$R3_PATH" CARGO_TARGET_DIR="$R3_HOME/.cargo" \
    timeout -k 5 30 bash "$R14_CACHE_MUTANT" --workdir "$R3_WORK" -- true 2>&1)"; _r14_cache_mut_rc=$?
  if [ "$_r14_cache_mut_rc" -eq 2 ]; then
    fail "negative control: without the cache path check the mutant still refused .cargo (output: $OUT_MUT)"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
timeout -k 5 10 rm -f -- "$R14_CACHE_MUTANT"
assert_file_absent "$R14_CACHE_MUTANT" "round 14: bad-cache mutant removed"

# --- Round 18: .git pointer content is not echoed; symlinked home login dirs
# A .git file whose first line carries a marker word and points at a missing
# directory must be refused without printing the pointer content.
R18_GIT_MARKER="ISO_R18_GIT_SECRET_$$_$RANDOM"
R18_GIT_WORK="$TEST_TMP/r18-git-marker-work"
R18_GIT_MISSING="$TEST_TMP/$R18_GIT_MARKER-missing"
R18_GIT_CMD_MARKER="$R18_GIT_WORK/r18-git-marker-ran"
timeout -k 5 10 mkdir -p "$R18_GIT_WORK"
printf 'gitdir: %s\n' "$R18_GIT_MISSING" > "$R18_GIT_WORK/.git"
timeout -k 5 10 rm -f -- "$R18_GIT_CMD_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" --workdir "$R18_GIT_WORK" -- touch "$R18_GIT_CMD_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 18: missing .git pointer exits 2"
assert_not_contains "$OUT" "$R18_GIT_MARKER" "round 18: .git pointer refusal does not leak file content"
assert_file_absent "$R18_GIT_CMD_MARKER" "round 18: missing .git pointer: command never ran"

# A home that is itself a symlink, with a login directory inside linking out,
# is refused for --workdir, --rw and --ro through the normalized home list.
# A mutant that drops that list must allow all three.
R18_HOME_REAL="$TEST_TMP/r18-home-real"
R18_HOME_LINK="$TEST_TMP/r18-home-link"
R18_HOME_OUT="$TEST_TMP/r18-home-out"
R18_HOME_WORK="$TEST_TMP/r18-home-work"
timeout -k 5 10 mkdir -p "$R18_HOME_REAL" "$R18_HOME_OUT" "$R18_HOME_WORK"
timeout -k 5 10 ln -s "$R18_HOME_REAL" "$R18_HOME_LINK"
timeout -k 5 10 ln -s "$R18_HOME_OUT" "$R18_HOME_REAL/.config"
for _r18_kind in workdir rw ro; do
  case "$_r18_kind" in
    workdir) _r18_args=(--workdir "$R18_HOME_LINK/.config" --) ;;
    rw) _r18_args=(--workdir "$R18_HOME_WORK" --rw "$R18_HOME_LINK/.config" --) ;;
    ro) _r18_args=(--workdir "$R18_HOME_WORK" --ro "$R18_HOME_LINK/.config" --) ;;
  esac
  OUT="$(HOME="$R18_HOME_LINK" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" "${_r18_args[@]}" true 2>&1)"; RC=$?
  assert_exit_code "$RC" 2 "round 18: symlinked home login dir via $_r18_kind exits 2"
done
R18_HOME_MUTANT="$REPO_ROOT/scripts/isolated-run-r18-normhome-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R18_HOME_MUTANT"
timeout -k 5 10 cp "$ISO" "$R18_HOME_MUTANT"
timeout -k 5 10 sed -i 's#^    _iso_homes_norm+=("\$_iso_hn")$#    :#' "$R18_HOME_MUTANT"
if timeout -k 5 10 cmp -s "$ISO" "$R18_HOME_MUTANT"; then
  fail "round 18: normalized-home mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R18_HOME_MUTANT" || fail "round 18: normalized-home mutant fails bash -n"
  _r18_norm_bad=0
  for _r18_kind in workdir rw ro; do
    case "$_r18_kind" in
      workdir) _r18_args=(--workdir "$R18_HOME_LINK/.config" --) ;;
      rw) _r18_args=(--workdir "$R18_HOME_WORK" --rw "$R18_HOME_LINK/.config" --) ;;
      ro) _r18_args=(--workdir "$R18_HOME_WORK" --ro "$R18_HOME_LINK/.config" --) ;;
    esac
    _r18_mut_out="$(HOME="$R18_HOME_LINK" PATH="$R3_PATH" timeout -k 5 30 bash "$R18_HOME_MUTANT" "${_r18_args[@]}" true 2>&1)"; _r18_mut_rc=$?
    # The control's bite is the REFUSAL (exit 2): the mutant must allow the
    # path. 97 means the run was allowed and then stopped at the namespace
    # (bwrap unavailable on this host) — still not a refusal, so it passes.
    if [ "$_r18_mut_rc" -ne 0 ] && [ "$_r18_mut_rc" -ne 97 ]; then
      _r18_mut_last="${_r18_mut_out##*$'\n'}"
      fail "negative control: without the normalized home list the mutant refused a symlinked home login dir via $_r18_kind (rc $_r18_mut_rc, last line: ${_r18_mut_last:-<empty>})"
      _r18_norm_bad=1
    fi
  done
  if [ "$_r18_norm_bad" -eq 0 ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
timeout -k 5 10 rm -f -- "$R18_HOME_MUTANT"
assert_file_absent "$R18_HOME_MUTANT" "round 18: normalized-home mutant removed"

# --- Round 16: systemd user scope stops processes started inside -------------
# Run isolated-run in a transient user scope, confirm the inner process holds
# the workdir flock, stop the scope, and confirm the lock is released within
# the deadline. On a host without a systemd user bus (or namespaces), print
# an explicit SKIP with the reason instead of a failure.
if ! command -v systemd-run >/dev/null 2>&1 || ! command -v systemctl >/dev/null 2>&1; then
  echo "SKIP [isolated-run] round 16: systemd user scope test skipped: systemd-run/systemctl not available"
else
  _r16_sd_bus_out="$(timeout -k 5 10 systemd-run --user --scope --quiet true 2>&1)"; _r16_sd_bus_rc=$?
  if [ "$_r16_sd_bus_rc" -ne 0 ]; then
    echo "SKIP [isolated-run] round 16: systemd user scope test skipped: no systemd user bus (${_r16_sd_bus_out:-exit $_r16_sd_bus_rc})"
  elif ! timeout -k 5 10 bwrap --unshare-user --unshare-pid --unshare-ipc --share-net \
       --die-with-parent --bind / / --dev /dev --proc /proc --tmpfs /dev/shm -- true >/dev/null 2>&1; then
    echo "SKIP [isolated-run] round 16: systemd user scope test skipped: bwrap cannot create a namespace"
  else
    R16_SD_HOME="$TEST_TMP/r16-sd-home"
    R16_SD_WORK="$TEST_TMP/r16-sd-work"
    R16_SD_PARENT="$TEST_TMP/r16-sd-parent"
    timeout -k 5 10 mkdir -p "$R16_SD_HOME" "$R16_SD_WORK" "$R16_SD_PARENT"
    R16_SD_LOCK="$R16_SD_WORK/sd-lock"
    R16_SD_START="$R16_SD_WORK/sd-start"
    R16_SD_UNIT="iso-r16-sd-$$.scope"
    timeout -k 5 10 rm -f -- "$R16_SD_LOCK" "$R16_SD_START"
    _iso_own_scope "$R16_SD_UNIT"
    timeout -k 5 30 systemd-run --user --scope --quiet --unit="$R16_SD_UNIT" \
      env -u CARGO_HOME HOME="$R16_SD_HOME" AUTOPILOT_ISO_TMP_PARENT="$R16_SD_PARENT" \
      bash "$ISO" --workdir "$R16_SD_WORK" -- sh -c \
      'exec 8>"$1"; flock -x 8; printf started > "$2"; exec sleep 60' _ "$R16_SD_LOCK" "$R16_SD_START" \
      >/dev/null 2>&1 &
    R16_SD_PID=$!
    _ISO_OWN_PIDS+=("$R16_SD_PID")
    if _iso_poll 100 0.1 _iso_lock_held "$R16_SD_LOCK"; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "round 16: systemd scope inner process did not hold the workdir flock"
    fi
    if timeout -k 5 15 systemctl --user stop "$R16_SD_UNIT" >/dev/null 2>&1; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "round 16: systemctl --user stop $R16_SD_UNIT failed"
    fi
    if _iso_poll 50 0.1 _iso_lock_free "$R16_SD_LOCK"; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "round 16: stopping the systemd user scope left the inner process running (flock still held)"
    fi
    wait "$R16_SD_PID" 2>/dev/null || true
    _ISO_OWN_PIDS=()
  fi
fi

# --- Host namespace probe ----------------------------------------------------
if ! command -v bwrap >/dev/null 2>&1 \
  || ! bwrap --unshare-user --unshare-pid --unshare-ipc --share-net \
       --die-with-parent --bind / / --dev /dev --proc /proc --tmpfs /dev/shm -- true >/dev/null 2>&1; then
  echo "SKIP [isolated-run] bwrap cannot create a namespace on this host; namespace cases skipped"
  finalize_test
fi

ISO_PARENT="$TEST_TMP/iso-parent"
mkdir -p "$ISO_PARENT"
export AUTOPILOT_ISO_TMP_PARENT="$ISO_PARENT"

# --- Round 19: symlinked $HOME uses the resolved home ------------------------
R19_HOME_REAL="$TEST_TMP/r19-home-real"
R19_HOME_LINK="$TEST_TMP/r19-home-link"
R19_HOME_WORK="$TEST_TMP/r19-home-work"
R19_GETENT_BIN="$TEST_TMP/r19-bin"
timeout -k 5 10 mkdir -p "$R19_HOME_REAL/.npm" "$R19_HOME_WORK" "$R19_GETENT_BIN"
timeout -k 5 10 ln -s "$R19_HOME_REAL" "$R19_HOME_LINK"
cat > "$R19_GETENT_BIN/getent" <<EOF
#!/bin/sh
if [ "\$1" = "passwd" ]; then
  printf 'testuser:x:1000:1000:Test User::%s:/bin/sh\n' "$R19_HOME_LINK"
  exit 0
fi
exec /usr/bin/getent "\$@"
EOF
timeout -k 5 10 chmod +x "$R19_GETENT_BIN/getent"
OUT="$(env -u CARGO_HOME -u CARGO_TARGET_DIR NPM_CONFIG_CACHE="$R19_HOME_LINK/.npm" \
  HOME="$R19_HOME_LINK" PATH="$R19_GETENT_BIN:$PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R19_HOME_WORK" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 19: symlinked HOME true exits 0"
OUT="$(env -u CARGO_HOME -u CARGO_TARGET_DIR NPM_CONFIG_CACHE="$R19_HOME_LINK/.npm" \
  HOME="$R19_HOME_LINK" PATH="$R19_GETENT_BIN:$PATH" \
  timeout -k 5 30 bash "$ISO" --workdir "$R19_HOME_WORK" -- sh -c 'printf "home=%s\n" "$HOME"' 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 19: symlinked HOME HOME probe exits 0"
assert_contains "$OUT" "home=$R19_HOME_REAL" "round 19: inner HOME is the resolved home"

# Round 19: positive control for marker-path discipline. The same marker path
# used by the bad-TMPDIR refusal must be writable when the run is allowed.
timeout -k 5 10 rm -f -- "$R14_TMP_MARKER"
OUT="$(HOME="$R3_HOME" PATH="$R3_PATH" timeout -k 5 30 bash "$ISO" \
  --workdir "$R3_WORK" -- touch "$R14_TMP_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 19: allowed run writes the marker path"
assert_file_exists "$R14_TMP_MARKER" "round 19: marker path is writable in an allowed run"
timeout -k 5 10 rm -f -- "$R14_TMP_MARKER"

# --- Exit codes pass through -------------------------------------------------
timeout -k 5 30 bash "$ISO" true >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 0 "true exits 0"
timeout -k 5 30 bash "$ISO" -- sh -c 'exit 7' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 7 "exit 7 passes through"

# Signal death -> 128 + signal number (bash convention).
timeout -k 5 30 bash "$ISO" -- sh -c 'kill -TERM $$' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 143 "SIGTERM death maps to 143"
timeout -k 5 30 bash "$ISO" -- sh -c 'kill -INT $$' >/dev/null 2>&1; RC=$?
assert_exit_code "$RC" 130 "SIGINT death maps to 130"

# stdin / stdout / stderr pass through.
OUT="$(printf 'hello-in\n' | timeout -k 5 30 bash "$ISO" -- sh -c 'cat; echo out-line; echo err-line >&2' 2>"$TEST_TMP/iso-err")"; RC=$?
assert_exit_code "$RC" 0 "stdio passthrough rc"
assert_contains "$OUT" "hello-in" "stdin reaches the command"
assert_contains "$OUT" "out-line" "stdout passes through"
assert_contains "$(cat "$TEST_TMP/iso-err")" "err-line" "stderr passes through"

# The stdin-save fd (9) must not leak to the command: the script dups stdin
# onto fd 9 to tie it back to the background job, and the job must close it
# again before exec'ing bwrap. The probe uses [ -e ] only (any other read of
# /proc/self/fd/9 would open the very entry it counts), and the stdin content
# must still read. The run closes the suite's own fd 9 (9<&-) first so a stray
# fd held by this process could not be mistaken for the leak.
ISO_FD9_STDIN="$TEST_TMP/iso-fd9-stdin"
printf 'fd9-stdin-line\n' > "$ISO_FD9_STDIN"
OUT="$(timeout -k 5 30 bash "$ISO" -- sh -c \
  'if [ -e /proc/self/fd/9 ]; then echo fd9-visible; else echo fd9-absent; fi; cat' \
  < "$ISO_FD9_STDIN" 9<&- 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "fd 9 leak case rc"
assert_contains "$OUT" "fd9-absent" "stdin-save fd 9 is not inherited by the command"
assert_contains "$OUT" "fd9-stdin-line" "stdin content still reaches the command"

# --- PID namespace: outer sleep invisible; inner signal cannot reach it -----
sleep 30 & OUTER_SLEEP=$!
_ISO_OWN_PIDS+=("$OUTER_SLEEP")
OUT="$(timeout -k 5 30 bash "$ISO" -- sh -c 'ps -eo pid,comm 2>/dev/null || ls /proc' 2>/dev/null || true)"
# The outer sleep PID must not appear in the inner process listing.
case " $OUT " in
  *" $OUTER_SLEEP "*) fail "inner process list exposes the outer sleep pid $OUTER_SLEEP" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
# From inside, signal the outer sleep PID number: the namespace makes it a
# no-op (no such process inside), and the outer sleep must still be alive.
timeout -k 5 30 bash "$ISO" -- sh -c 'kill -TERM "$1" 2>/dev/null || true' _ "$OUTER_SLEEP" >/dev/null 2>&1
if kill -0 "$OUTER_SLEEP" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "inner signal reached the outer sleep (pid $OUTER_SLEEP is dead)"
fi
kill -TERM "$OUTER_SLEEP" 2>/dev/null; wait "$OUTER_SLEEP" 2>/dev/null || true
_ISO_OWN_PIDS=()

# --- die-with-parent: killing the outer script kills inner children ---------
# The inner process holds an exclusive flock on a file in the dedicated
# workdir passed with --workdir. Namespace PIDs written from inside are not
# host PIDs, so the outside checks the lock directly: held before the signal,
# released within the deadline after the outer script dies.
ISO_WORK="$TEST_TMP/iso-work"
mkdir -p "$ISO_WORK"
DIE_LOCK="$ISO_WORK/r16-die-lock"
timeout -k 5 10 rm -f -- "$DIE_LOCK"
OUTER_LOG="$TEST_TMP/iso-outer.log"
timeout -k 5 30 bash "$ISO" --workdir "$ISO_WORK" -- sh -c 'exec 8>"$1"; flock -x 8; exec sleep 60' _ "$DIE_LOCK" >"$OUTER_LOG" 2>&1 &
WRAPPER_PID=$!
_ISO_OWN_PIDS+=("$WRAPPER_PID")
if _iso_poll 50 0.1 _iso_lock_held "$DIE_LOCK"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "die-with-parent: inner process did not hold the workdir flock"
fi
kill -TERM "$WRAPPER_PID" 2>/dev/null; wait "$WRAPPER_PID" 2>/dev/null || true
_ISO_OWN_PIDS=()
if _iso_poll 50 0.1 _iso_lock_free "$DIE_LOCK"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "die-with-parent: workdir flock still held after the outer script death"
fi

# --- Private /tmp -------------------------------------------------------------
# Run from the dedicated workdir, not the test tmp root: on a host whose
# TMPDIR is not under /tmp, the private-/tmp parent check below would
# otherwise see $TEST_TMP itself hidden inside.
ISO_HOME="$TEST_TMP/iso-home"
mkdir -p "$ISO_HOME"
SIBLING="$ISO_PARENT/sibling-keep"
mkdir -p "$SIBLING"; printf 'keep\n' > "$SIBLING/keep.txt"
ISO_PROBE="/tmp/iso-private-probe-$$-$RANDOM"
_iso_own_file "$ISO_PROBE"
timeout -k 5 10 rm -f -- "$ISO_PROBE"
assert_file_absent "$ISO_PROBE" "private /tmp probe path is absent before the run"
OUT="$(HOME="$ISO_HOME" timeout -k 5 30 bash "$ISO" --workdir "$ISO_WORK" -- sh -c 'printf x > "$1" && echo "tmp_is_private=yes"' _ "$ISO_PROBE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "private /tmp write rc"
assert_contains "$OUT" "tmp_is_private=yes" "private /tmp is writable inside"
assert_file_absent "$ISO_PROBE" "private /tmp write is not visible outside (host /tmp)"
# The allocated dir under the parent must be gone after the run. The
# preceding case kills the outer timeout with TERM, so allow up to 3
# seconds for the cleanup trap to finish before calling it a leak.
_leftover=""
_iso_poll 12 0.25 bash -c 'test -z "$(find "$1" -maxdepth 1 -name "autopilot-iso-tmp-*" -print 2>/dev/null | head -n 1)"' _ "$ISO_PARENT"
_leftover="$(find "$ISO_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$_leftover" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "private /tmp dir leaked: $_leftover"; fi
assert_file_exists "$SIBLING/keep.txt" "sibling directory next to the private /tmp is untouched"

# Reverse verification: remove the private /tmp bind from a copy of the
# script. The mutant must behave differently from the normal run: either the
# probe lands in the host /tmp (visible outside) or the inner write fails
# because /tmp stays on the read-only root bind. Print which case was seen.
ISO_TMP_MUTANT="$REPO_ROOT/scripts/isolated-run-private-tmp-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$ISO_TMP_MUTANT"
timeout -k 5 10 cp "$ISO" "$ISO_TMP_MUTANT"
timeout -k 5 10 sed -i '\#^  --bind "\$_iso_tmp" /tmp$#d' "$ISO_TMP_MUTANT"
if cmp -s "$ISO" "$ISO_TMP_MUTANT"; then
  fail "private /tmp mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$ISO_TMP_MUTANT" || fail "private /tmp mutant fails bash -n"
  ISO_PROBE_MUT="/tmp/iso-private-probe-mutant-$$-$RANDOM"
  _iso_own_file "$ISO_PROBE_MUT"
  timeout -k 5 10 rm -f -- "$ISO_PROBE_MUT"
  assert_file_absent "$ISO_PROBE_MUT" "private /tmp mutant probe path is absent before the run"
  OUT_MUT="$(HOME="$ISO_HOME" timeout -k 5 30 bash "$ISO_TMP_MUTANT" --workdir "$ISO_WORK" -- sh -c \
    'if printf x > "$1" 2>/dev/null; then echo "mutant_write=ok"; else echo "mutant_write=failed"; fi' _ "$ISO_PROBE_MUT" 2>&1)"; RC_MUT=$?
  if [ -f "$ISO_PROBE_MUT" ]; then
    echo "NOTE [isolated-run] private /tmp mutant kind: probe file visible on host /tmp"
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    case "$OUT_MUT" in
      *mutant_write=failed*)
        echo "NOTE [isolated-run] private /tmp mutant kind: inner write failed without the private /tmp bind"
        __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
      *)
        fail "negative control: without the private /tmp bind the mutant still behaved like the normal run (rc $RC_MUT, out: $OUT_MUT)" ;;
    esac
  fi
  timeout -k 5 10 rm -f -- "$ISO_PROBE_MUT"
  assert_file_absent "$ISO_PROBE_MUT" "private /tmp mutant probe cleaned up"
fi
timeout -k 5 10 rm -f -- "$ISO_TMP_MUTANT"
assert_file_absent "$ISO_TMP_MUTANT" "private /tmp mutant removed"

# Mutant names carry a per-run random suffix so two suites running at
# once never overwrite each other; cleanup removes only this run's file.
# A run killed with TERM must still clean up its private /tmp dir: the
# cleanup trap runs on the script's exit. The signal goes through the
# python3 launcher (timeout is not wrapped around the script: uutils timeout
# ignores INT in the background and returns 124 itself on TERM), which resets
# INT/TERM to the default disposition, waits for the inner command's start
# file, sends TERM directly to the script PID, and prints its exit code and
# elapsed seconds for the assertions below.
R15_TERM_PARENT="$TEST_TMP/r15-term-parent"
timeout -k 5 10 mkdir -p "$R15_TERM_PARENT"
R15_TERM_START="$ISO_WORK/r15-term-start"
R15_TERM_LOCK="$ISO_WORK/r15-term-lock"
timeout -k 5 10 rm -f -- "$R15_TERM_START" "$R15_TERM_LOCK"
OUT="$(AUTOPILOT_ISO_TMP_PARENT="$R15_TERM_PARENT" ISO_SIGNAL_LOCK="$R15_TERM_LOCK" \
  python3 "$ISO_SIGNAL_LAUNCHER" TERM "$R15_TERM_START" \
  bash "$ISO" --workdir "$ISO_WORK" -- sh -c 'exec 8>"$1"; flock -x 8; printf started > "$2"; exec sleep 30' _ "$R15_TERM_LOCK" "$R15_TERM_START" 2>&1)"
assert_contains "$OUT" "lock=held" "TERM case: outer confirmed the workdir flock was held before signalling"
_iso_signal_result "$OUT"
assert_eq "${_ISO_SIG_STATUS:-missing}" "ok" "TERM-killed run status is ok (not no-start/stuck)"
assert_exit_code "${_ISO_SIG_RC:-}" 143 "TERM-killed run exits 143"
if timeout -k 5 10 awk -v e="${_ISO_SIG_ELAPSED:-x}" 'BEGIN{exit !(e ~ /^[0-9]+(\.[0-9]+)?$/ && e >= 0 && e < 5)}'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "TERM-killed run finished after ${_ISO_SIG_ELAPSED:-unknown}s, expected < 5s"
fi
if _iso_poll 50 0.1 _iso_lock_free "$R15_TERM_LOCK"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "TERM-killed run did not release the workdir flock within the deadline"
fi
# TERM/INT cleanup: the check waits up to 5 seconds for the cleanup trap
# (which waits for inner processes and retries deletion) instead of
# flagging a transient residue as a leak.
_term_leftover=""
_iso_poll 20 0.25 bash -c 'test -z "$(find "$1" -maxdepth 1 -name "autopilot-iso-tmp-*" -print 2>/dev/null | head -n 1)"' _ "$R15_TERM_PARENT"
_term_leftover="$(find "$R15_TERM_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$_term_leftover" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "TERM-killed run leaked its private /tmp dir: $_term_leftover"; fi

# Same for INT, signalled directly at the script's own PID by the launcher
# (the test process itself may run with INT ignored, so the signal must not
# go through the test process's disposition). As in the TERM case, the
# launcher resets SIGINT/SIGTERM to the default disposition before starting
# the script and waits for the start file before signalling it.
R15_INT_PARENT="$TEST_TMP/r15-int-parent"
timeout -k 5 10 mkdir -p "$R15_INT_PARENT"
R15_INT_START="$ISO_WORK/r15-int-start"
R15_INT_LOCK="$ISO_WORK/r15-int-lock"
timeout -k 5 10 rm -f -- "$R15_INT_START" "$R15_INT_LOCK"
OUT="$(AUTOPILOT_ISO_TMP_PARENT="$R15_INT_PARENT" ISO_SIGNAL_LOCK="$R15_INT_LOCK" \
  python3 "$ISO_SIGNAL_LAUNCHER" INT "$R15_INT_START" \
  bash "$ISO" --workdir "$ISO_WORK" -- sh -c 'exec 8>"$1"; flock -x 8; printf started > "$2"; exec sleep 30' _ "$R15_INT_LOCK" "$R15_INT_START" 2>&1)"
assert_contains "$OUT" "lock=held" "INT case: outer confirmed the workdir flock was held before signalling"
_iso_signal_result "$OUT"
assert_eq "${_ISO_SIG_STATUS:-missing}" "ok" "INT-killed run status is ok (not no-start/stuck)"
assert_exit_code "${_ISO_SIG_RC:-}" 130 "INT-killed run exits 130"
if timeout -k 5 10 awk -v e="${_ISO_SIG_ELAPSED:-x}" 'BEGIN{exit !(e ~ /^[0-9]+(\.[0-9]+)?$/ && e >= 0 && e < 5)}'; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "INT-killed run finished after ${_ISO_SIG_ELAPSED:-unknown}s, expected < 5s"
fi
if _iso_poll 50 0.1 _iso_lock_free "$R15_INT_LOCK"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "INT-killed run did not release the workdir flock within the deadline"
fi
_int_leftover=""
_iso_poll 20 0.25 bash -c 'test -z "$(find "$1" -maxdepth 1 -name "autopilot-iso-tmp-*" -print 2>/dev/null | head -n 1)"' _ "$R15_INT_PARENT"
_int_leftover="$(find "$R15_INT_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$_int_leftover" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "INT-killed run leaked its private /tmp dir: $_int_leftover"; fi

# --- Environment --------------------------------------------------------------
OUT="$(DBUS_SESSION_BUS_ADDRESS=unix:path=/nope TMUX=/tmp/tmux-1,2,0 TMUX_PANE=%3 \
  ISO_MARKER_VALUE=pass-through-marker timeout -k 5 30 bash "$ISO" -- sh -c \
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
OUT="$(TMPDIR=/tmp timeout -k 5 30 bash "$ISO" -- sh -c 'printf "%s\n" "tmpdir=$TMPDIR"; printf x > "$TMPDIR/iso-tmpdir-probe" && echo tmpdir-writable=yes' 2>&1)"
assert_contains "$OUT" "tmpdir=/tmp" "TMPDIR value unchanged inside"
assert_contains "$OUT" "tmpdir-writable=yes" "TMPDIR under /tmp is writable inside"
assert_file_absent "/tmp/iso-tmpdir-probe" "TMPDIR probe file stays in the private /tmp"

# --- Nesting ------------------------------------------------------------------
OUT="$(timeout -k 5 30 bash "$ISO" -- timeout -k 5 30 bash "$ISO" -- sh -c 'printf "nested rc=$? iso=%s\n" "${AUTOPILOT_ISOLATED:-unset}"; exit 5' 2>&1)"; RC=$?
assert_exit_code "$RC" 5 "nested call propagates exit code"
assert_contains "$OUT" "nested rc=0" "nested call runs the command"
assert_contains "$OUT" "iso=1" "nested call stays isolated"

# Spoofed env vars alone must NOT skip the wrap: no marker file, no recorded
# PID namespace, so the script must still enter bwrap. Proof: the inner run
# sees a different PID namespace from the outer (host) one.
OUT="$(AUTOPILOT_ISOLATED=1 timeout -k 5 30 bash "$ISO" -- sh -c 'printf "pidns=%s" "$(readlink /proc/self/ns/pid)"' 2>&1)"
HOST_NS="$(readlink /proc/self/ns/pid)"
case "$OUT" in
  "pidns=$HOST_NS"*) fail "spoofed AUTOPILOT_ISOLATED skipped the wrap (same pid ns)" ;;
  pidns=*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "spoofed AUTOPILOT_ISOLATED: no pidns reported: $OUT" ;;
esac

# Drop --unshare-pid from a copy of the script: remove the word together
# with one following space when the line holds other parameters (the
# probe line), and delete the line outright when it holds only the word
# (the _iso_args array entry, which has no trailing space). Comment lines
# are left untouched.
drop_unshare_pid() {
  local _f="$1"
  awk '
    /^[[:space:]]*#/ { print; next }
    {
      orig = $0
      while (match($0, /--unshare-pid( |$)/)) {
        $0 = substr($0, 1, RSTART - 1) substr($0, RSTART + RLENGTH)
      }
      if ($0 == orig) { print; next }
      if ($0 ~ /^[[:space:]]*$/) next
      print
    }
  ' "$_f" > "$(_iso_mutant_tmp "$_f")" && mv "$(_iso_mutant_tmp "$_f")" "$_f"
}

# --- Negative control: drop --unshare-pid, invisibility must go red ----------
# The mutant lives next to the real script (same directory) and is deleted
# only after the check, by its full path. If the mutant still hides the
# outer sleep, the pid-namespace isolation is not what provides the hiding.
# Only the flag word is removed (the probe line and the _iso_args entry
# stay syntactically valid); bash -n and an exit-0 run prove the mutant is
# a real script, not a syntax error. Detection uses `ps -eo pid=` output:
# leading whitespace is stripped and the line is compared whole, so a pid
# at the start of a line counts too.
MUTANT="$REPO_ROOT/scripts/isolated-run-nopidns-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$MUTANT"
cp "$ISO" "$MUTANT"
drop_unshare_pid "$MUTANT"
if grep -v '^[[:space:]]*#' "$MUTANT" | grep -q -- '--unshare-pid'; then
  fail "negative-control mutant still contains --unshare-pid outside comments"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
if cmp -s "$ISO" "$MUTANT"; then
  fail "negative-control mutant did not change the script (anchor drifted)"
else
  bash -n "$MUTANT" || fail "negative-control mutant fails bash -n"
  # Mutant runs are bounded by timeout -k 5 60: they are expected to exit
  # normally.
  timeout -k 5 60 bash "$MUTANT" --workdir "$ISO_WORK" -- true >/dev/null 2>&1
  _mut_rc=$?
  case "$_mut_rc" in
    0) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "negative-control mutant exited $_mut_rc, expected 0" ;;
  esac
  sleep 30 & MUT_SLEEP=$!
  _ISO_OWN_PIDS+=("$MUT_SLEEP")
  MOUT="$(timeout -k 5 60 bash "$MUTANT" -- sh -c 'ps -eo pid= 2>/dev/null || ls /proc' 2>/dev/null || true)"
  _found=0
  while IFS= read -r _line; do
    _line="${_line#"${_line%%[![:space:]]*}"}"
    [ "$_line" = "$MUT_SLEEP" ] && _found=1
  done <<EOF
$MOUT
EOF
  if [ "$_found" -eq 1 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "negative control: without --unshare-pid the outer sleep was still hidden"; fi
  kill -TERM "$MUT_SLEEP" 2>/dev/null; wait "$MUT_SLEEP" 2>/dev/null || true
  _ISO_OWN_PIDS=()
fi
rm -f -- "$MUTANT"
assert_file_absent "$MUTANT" "negative-control mutant removed"

# --- Filesystem whitelist (round 2) ------------------------------------------
# All fixtures live under TEST_TMP with a FAKE home; the real home and real
# login paths are never read or written. The account-database home is the
# real one, which the script empties inside only (a tmpfs), so probes there
# assert absence, never content.
FAKE_HOME="$TEST_TMP/fake-home"
FAKE_WORK="$TEST_TMP/fake-work"
FAKE_SIBLING="$TEST_TMP/fake-sibling"
mkdir -p "$FAKE_HOME/.local/bin" "$FAKE_HOME/.local/lib" "$FAKE_HOME/.config/app" \
  "$FAKE_HOME/.ssh" "$FAKE_HOME/.cache" "$FAKE_HOME/.cargo/credentials.d" \
  "$FAKE_WORK" "$FAKE_SIBLING"
printf 'precious\n' > "$FAKE_HOME/secret.txt"
printf 'login\n' > "$FAKE_HOME/.ssh/id_fixture"
printf 'settings\n' > "$FAKE_HOME/.config/app/settings.ini"
printf 'cache\n' > "$FAKE_HOME/.cache/blob"
printf 'cred\n' > "$FAKE_HOME/.cargo/credentials.d/creds.toml"
printf 'tool\n' > "$FAKE_HOME/.local/bin/fixture-tool"
printf 'lib\n' > "$FAKE_HOME/.local/lib/fixture-lib"
printf 'global\n' > "$FAKE_SIBLING/only-here.txt"

# Home mutations are blocked and the outside file is untouched. Inside,
# the home is an empty writable tmpfs, so creation attempts succeed
# there — the assertion is on the outside: the original file still
# exists, unchanged, and no new file appears. The raw output is printed
# on failure so a red here names what the inside actually saw.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'rm -f "$1/secret.txt" 2>/dev/null; printf "changed\n" > "$1/secret.txt" 2>/dev/null; printf "new\n" > "$1/new.txt" 2>/dev/null; printf "del=%s mod=%s add=%s\n" \
    "$(test -e "$1/secret.txt" && echo present || echo absent)" \
    "$(grep -q changed "$1/secret.txt" 2>/dev/null && echo changed || echo unchanged)" \
    "$(test -e "$1/new.txt" && echo present || echo absent)"' _ "$FAKE_HOME" 2>&1)"
if [ -f "$FAKE_HOME/secret.txt" ] && [ "$(cat "$FAKE_HOME/secret.txt")" = "precious" ] \
  && [ ! -e "$FAKE_HOME/new.txt" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "fake home mutation leaked outside (inside output: $OUT)"
fi

# Login material and config dirs are absent inside (existence only).
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'for p in .ssh .config .cache .cargo/credentials.d; do test -e "$1/$p" && echo "visible:$p" || echo "hidden:$p"; done' _ "$FAKE_HOME" 2>&1)"
assert_contains "$OUT" "hidden:.ssh" "fake .ssh absent inside"
assert_contains "$OUT" "hidden:.config" "fake .config absent inside"
assert_contains "$OUT" "hidden:.cache" "fake .cache absent inside"
assert_contains "$OUT" "hidden:.cargo/credentials.d" "fake CARGO credentials absent inside"
# Tool paths are bound back read-only.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'test -f "$1/.local/bin/fixture-tool" && echo tool-visible; printf "x\n" >> "$1/.local/bin/fixture-tool" 2>/dev/null && echo tool-writable || echo tool-readonly' _ "$FAKE_HOME" 2>&1)"
assert_contains "$OUT" "tool-visible" "tool path .local/bin bound back"
assert_contains "$OUT" "tool-readonly" "tool path is read-only inside"
# bats' own program directory (bats in .local/bin runs it): that subdirectory alone,
# read-only; the rest of .local/libexec stays hidden (Fleet-Task 01MB6KY1RR39HWPWCYF2VGTG03).
mkdir -p "$FAKE_HOME/.local/libexec/bats-core"
printf 'libexec-payload-ok\n' > "$FAKE_HOME/.local/libexec/bats-core/bats"
printf 'other\n' > "$FAKE_HOME/.local/libexec/other-helper"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'cat "$1/.local/libexec/bats-core/bats" 2>/dev/null; printf "x\n" 2>/dev/null >> "$1/.local/libexec/bats-core/bats" && echo libexec-writable || echo libexec-readonly; test -e "$1/.local/libexec/other-helper" && echo sibling-seen || echo sibling-unseen' _ "$FAKE_HOME" 2>&1)"
assert_contains "$OUT" "libexec-payload-ok" "bats-core program directory readable inside"
assert_contains "$OUT" "libexec-readonly" "bats-core program directory is read-only inside"
assert_contains "$OUT" "sibling-unseen" "other files under .local/libexec stay hidden"
# Workdir is writable.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c 'printf "w\n" > work-probe.txt && echo work-writable' 2>&1)"
assert_contains "$OUT" "work-writable" "workdir writable inside"
assert_file_exists "$FAKE_WORK/work-probe.txt" "workdir write visible outside"

# Sibling workdir hidden by --hide-root; visible without it.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --hide-root "$TEST_TMP" -- sh -c \
  'test -f "$1/only-here.txt" && echo sibling-visible || echo sibling-hidden' _ "$FAKE_SIBLING" 2>&1)"
assert_contains "$OUT" "sibling-hidden" "hide-root hides the sibling workdir"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'test -f "$1/only-here.txt" && echo sibling-visible || echo sibling-hidden' _ "$FAKE_SIBLING" 2>&1)"
# Under a shared seat-tmp the cover hides siblings and homes by itself: the "visible" controls need another TMPDIR.
case "$TEST_TMP" in
  */seat-tmp/*) _ISO_IN_SHARED=1; echo "SKIP [isolated-run] visible controls: the test directory is under a shared seat-tmp" ;;
  *) _ISO_IN_SHARED=0; assert_contains "$OUT" "sibling-visible" "sibling visible without hide-root" ;;
esac

# git commit works in a normal repo and in a linked worktree.
GIT_WORK="$TEST_TMP/git-work"; mkdir -p "$GIT_WORK"
git -C "$GIT_WORK" init -q; git -C "$GIT_WORK" config user.email t@t; git -C "$GIT_WORK" config user.name t
printf 'one\n' > "$GIT_WORK/file.txt"; git -C "$GIT_WORK" add .; git -C "$GIT_WORK" commit -qm one
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$GIT_WORK" -- sh -c 'printf "two\n" >> file.txt; git add .; git commit -qm two; git log --oneline | head -1' 2>&1)"
assert_contains "$OUT" "two" "git commit inside a normal repo"
assert_contains "$(git -C "$GIT_WORK" log --oneline -1 2>/dev/null)" "two" "commit visible outside"
GIT_WT="$TEST_TMP/git-wt"
git -C "$GIT_WORK" worktree add -q "$GIT_WT" HEAD 2>/dev/null || true
if [ -d "$GIT_WT" ]; then
  OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$GIT_WT" -- sh -c 'printf "three\n" >> file.txt; git add .; git commit -qm three; git log --oneline | head -1' 2>&1)"
  assert_contains "$OUT" "three" "git commit inside a linked worktree"
  assert_contains "$(git -C "$GIT_WT" log --oneline -1 2>/dev/null)" "three" "worktree commit visible outside"
else
  fail "could not create a linked worktree fixture"
fi

# Caches writable; TMPDIR under /tmp: mktemp succeeds, value unchanged.
CACHE_DIR="$TEST_TMP/cache-dir"; mkdir -p "$CACHE_DIR"
OUT="$(HOME="$FAKE_HOME" CARGO_TARGET_DIR="$CACHE_DIR" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf "c\n" > "$1/cache-probe" && echo cache-writable' _ "$CACHE_DIR" 2>&1)"
assert_contains "$OUT" "cache-writable" "compile cache writable inside"

# Round 16: --rw ordinary directory is writable inside and persists outside.
R16_RW_DIR="$TEST_TMP/r16-rw-ordinary"
timeout -k 5 10 mkdir -p "$R16_RW_DIR"
timeout -k 5 10 rm -f -- "$R16_RW_DIR/probe"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --rw "$R16_RW_DIR" -- sh -c \
  'printf "rw\n" > "$1/probe" && echo rw-writable' _ "$R16_RW_DIR" 2>&1)"
assert_contains "$OUT" "rw-writable" "round 16: --rw ordinary directory is writable inside"
assert_file_exists "$R16_RW_DIR/probe" "round 16: --rw ordinary write visible outside"

# Round 16: a cache whose original path lies under the workdir is not mounted
# separately and its symlink is not followed; the outside target stays
# read-only. Removing the under-workdir skip (mutant) must make this go red.
R16_CACHE_WORK="$TEST_TMP/r16-cache-work"
R16_CACHE_OUT="$TEST_TMP/r16-cache-out"
timeout -k 5 10 mkdir -p "$R16_CACHE_WORK" "$R16_CACHE_OUT"
timeout -k 5 10 ln -sfn "$R16_CACHE_OUT" "$R16_CACHE_WORK/cache"
timeout -k 5 10 rm -f -- "$R16_CACHE_OUT/probe"
OUT="$(HOME="$FAKE_HOME" CARGO_TARGET_DIR="$R16_CACHE_WORK/cache" \
  timeout -k 5 30 bash "$ISO" --workdir "$R16_CACHE_WORK" -- sh -c \
  'printf "x\n" > "$1/cache/probe" 2>/dev/null && echo cache-writable || echo cache-readonly' _ "$R16_CACHE_WORK" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 16: under-workdir cache run succeeds"
assert_contains "$OUT" "cache-readonly" "round 16: under-workdir cache symlink is not followed/mounted"
assert_file_absent "$R16_CACHE_OUT/probe" "round 16: no write reaches the symlink target outside"
R16_CACHE_MUTANT="$REPO_ROOT/scripts/isolated-run-r16-cachemutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R16_CACHE_MUTANT"
timeout -k 5 10 cp "$ISO" "$R16_CACHE_MUTANT"
timeout -k 5 10 sed -i 's#^  if \[ -n "\$_iso_cache_norm" \] && { _iso_under "\$_iso_cache_norm" "\$_iso_workdir" || _iso_under "\$_iso_cache_norm" "\$_iso_workdir_given_norm"; }; then$#  if false; then#' "$R16_CACHE_MUTANT"
if cmp -s "$ISO" "$R16_CACHE_MUTANT"; then
  fail "round 16: under-workdir cache mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R16_CACHE_MUTANT" || fail "round 16: under-workdir cache mutant fails bash -n"
  timeout -k 5 10 rm -f -- "$R16_CACHE_OUT/probe"
  OUT_MUT="$(HOME="$FAKE_HOME" CARGO_TARGET_DIR="$R16_CACHE_WORK/cache" \
    timeout -k 5 30 bash "$R16_CACHE_MUTANT" --workdir "$R16_CACHE_WORK" -- sh -c \
    'printf "x\n" > "$1/cache/probe" 2>/dev/null && echo cache-writable || echo cache-readonly' _ "$R16_CACHE_WORK" 2>&1)"; _r16_cache_mut_rc=$?
  if [ "$_r16_cache_mut_rc" -ne 0 ] || [ -e "$R16_CACHE_OUT/probe" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "negative control: without the under-workdir skip the mutant matched the normal run (rc $_r16_cache_mut_rc, output: $OUT_MUT)"
  fi
fi
timeout -k 5 10 rm -f -- "$R16_CACHE_MUTANT"
assert_file_absent "$R16_CACHE_MUTANT" "round 16: under-workdir cache mutant removed"
timeout -k 5 10 rm -f -- "$R16_CACHE_OUT/probe"

OUT="$(HOME="$FAKE_HOME" TMPDIR=/tmp/iso-subdir timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf "v=%s\n" "$TMPDIR"; mktemp "$TMPDIR/iso-mk-XXXXXX" >/dev/null && echo mktemp-ok' 2>&1)"
assert_contains "$OUT" "v=/tmp/iso-subdir" "TMPDIR value unchanged (subdir under /tmp)"
assert_contains "$OUT" "mktemp-ok" "mktemp succeeds in TMPDIR subdir under /tmp"

# TMPDIR outside /tmp: fresh empty dir at the same path, value unchanged,
# original contents hidden and undeletable.
OUT_TMP="$TEST_TMP/outside-tmpdir"; mkdir -p "$OUT_TMP"; printf 'keepme\n' > "$OUT_TMP/keep.txt"
OUT="$(HOME="$FAKE_HOME" TMPDIR="$OUT_TMP" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf "v=%s\n" "$TMPDIR"; test -f "$1/keep.txt" && echo keep-visible || echo keep-hidden' _ "$OUT_TMP" 2>&1)"
assert_contains "$OUT" "v=$OUT_TMP" "TMPDIR value unchanged (outside /tmp)"
assert_contains "$OUT" "keep-hidden" "original TMPDIR contents hidden inside"
assert_file_exists "$OUT_TMP/keep.txt" "outside TMPDIR file intact after run"
assert_contains "$(cat "$OUT_TMP/keep.txt")" "keepme" "outside TMPDIR file content unchanged after run"

# Tools run inside.
for _tool in node git bash; do
  if command -v "$_tool" >/dev/null 2>&1; then
    timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- "$_tool" --version >/dev/null 2>&1
    assert_exit_code "$?" 0 "$_tool executes inside"
  fi
done

# LAN: reach an HTTP service this test started itself on 127.0.0.1.
HTTP_PORT=18931
python3 -m http.server "$HTTP_PORT" --bind 127.0.0.1 --directory "$TEST_TMP" >/dev/null 2>&1 &
HTTP_PID=$!
_ISO_OWN_PIDS+=("$HTTP_PID")
_iso_poll 20 0.1 bash -c 'kill -0 "$1" 2>/dev/null' _ "$HTTP_PID"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'curl -fsS -m 5 "http://127.0.0.1:'"$HTTP_PORT"'/fake-sibling/only-here.txt" 2>/dev/null || echo unreachable' 2>&1)"
kill "$HTTP_PID" 2>/dev/null; wait "$HTTP_PID" 2>/dev/null || true
_ISO_OWN_PIDS=()
assert_contains "$OUT" "global" "HTTP service reachable inside"

# --ro/--rw naming the fake home itself is refused with exit 2.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --ro "$FAKE_HOME" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--ro naming the home exits 2"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --rw "$FAKE_HOME" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--rw naming the home exits 2"

# Negative control (home mask): drop the empty-tmpfs-over-home loop AND the
# tool bind-back loop from a copy; the login-material check must go red
# (the home shows through). The tool bind-back loop goes too: without the
# mask the real account home's .rustup symlink target is bound back by that
# loop and the bind fails, so the mutant would die before the probe.
# The probe runs with TMPDIR unset and AUTOPILOT_ISO_TMP_PARENT pointing at
# a dedicated parent, and the fake home lives in a dedicated directory
# outside /tmp (and outside any TMPDIR), so the private-/tmp cover cannot
# hide the fake home by accident. When no writable directory outside /tmp
# exists the case is skipped with a note and not counted as a pass.
HM_BASE=""
_HM_TMP_REAL="$(cd "$TEST_TMP" 2>/dev/null && pwd -P || true)"
case "$_HM_TMP_REAL" in
  /tmp|/tmp/*) ;;
  *) HM_BASE="$TEST_TMP/hm" ;;
esac
if [ -z "$HM_BASE" ]; then
  HM_BASE="$(mktemp -d "$REPO_ROOT/.hm-home-XXXXXX" 2>/dev/null || true)"
  _iso_own_dir "$HM_BASE"
  [ -n "$HM_BASE" ] && [ -d "$HM_BASE" ] || HM_BASE=""
  case "$HM_BASE" in
    /tmp|/tmp/*) HM_BASE="" ;;
  esac
fi
if [ -z "$HM_BASE" ]; then
  echo "SKIP [isolated-run] home-mask negative control: no writable directory outside /tmp; not counted as a pass"
else
  HM_HOME="$HM_BASE/home"; HM_WORK="$HM_BASE/work"; HM_PARENT="$HM_BASE/parent"
  mkdir -p "$HM_HOME/.ssh" "$HM_WORK" "$HM_PARENT"
  printf 'login\n' > "$HM_HOME/.ssh/id_fixture"
  HOME_MUTANT="$REPO_ROOT/scripts/isolated-run-nohomemask-mutant-$_MUTANT_SUFFIX.sh"
  _iso_own_file "$HOME_MUTANT"
  cp "$ISO" "$HOME_MUTANT"
  # The home-mask loop is found by its first line AND the exact next two
  # lines (the --tmpfs append and `done`); another `for _h in "${_iso_homes[@]}"`
  # loop exists in the login-name helper, so the first line alone is not
  # enough. The tool bind-back loop is found the same way (its append line
  # names --ro-bind, unlike the PATH-tool dedup loop). Delete only the
  # three lines of each when all three match.
  awk '
    /^for _h in "\$\{_iso_homes\[@\]\}"; do$/ {
      ok1 = (getline nxt) > 0
      ok2 = ok1 && (getline dl) > 0
      if (ok2 && nxt ~ /^  _iso_args\+=\(--tmpfs "\$_h"\)$/ && dl == "done") next
      print
      if (ok1) print nxt
      if (ok2) print dl
      next
    }
    /^for \(\( _i = 0; _i < \$\{#_iso_home_bind_pairs\[@\]\}; _i \+= 2 \)\); do$/ {
      ok1 = (getline nxt) > 0
      ok2 = ok1 && (getline dl) > 0
      if (ok2 && nxt ~ /^  _iso_args\+=\(--ro-bind "\$\{_iso_home_bind_pairs\[_i\]\}" "\$\{_iso_home_bind_pairs\[_i\+1\]\}"\)$/ && dl == "done") next
      print
      if (ok1) print nxt
      if (ok2) print dl
      next
    }
    { print }
  ' "$HOME_MUTANT" > "$(_iso_mutant_tmp "$HOME_MUTANT")" && mv "$(_iso_mutant_tmp "$HOME_MUTANT")" "$HOME_MUTANT"
  if cmp -s "$ISO" "$HOME_MUTANT"; then
    fail "home-mask negative-control mutant did not change the script (anchor drifted)"
  else
    _hm_diff_lines="$(diff "$ISO" "$HOME_MUTANT" | grep -c '^< ')"
    if [ "$_hm_diff_lines" -eq 6 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "home-mask mutant removed $_hm_diff_lines lines, expected exactly 6"; fi
    bash -n "$HOME_MUTANT" || fail "home-mask mutant fails bash -n"
    # Same setting for both: no TMPDIR, private /tmp under HM_PARENT, fake
    # home outside /tmp. The real script must hide .ssh; the mutant must
    # show it. Both runs also pin the compile caches (CARGO_HOME,
    # CARGO_TARGET_DIR, npm cache, and a fake home) to this case's own
    # directories: the real account's ~/.cargo/registry is a symlink to
    # /fast/... and its npm cache lives outside /tmp, so without the
    # pin the mutant (no home mask, no bind-back) would try to bind the
    # real cache's "original path" onto the real symlink and die before
    # the probe. With caches pinned, the only difference is the mask.
    mkdir -p "$HM_BASE/cargo" "$HM_BASE/cargo-target" "$HM_BASE/npm-cache"
    _hm_cache_env() {
      env -u TMPDIR -u NPM_CONFIG_CACHE HOME="$HM_HOME" \
        CARGO_HOME="$HM_BASE/cargo" CARGO_TARGET_DIR="$HM_BASE/cargo-target" \
        NPM_CONFIG_CACHE="$HM_BASE/npm-cache" \
        AUTOPILOT_ISO_TMP_PARENT="$HM_PARENT" \
        "$@"
    }
    # The mutant run is bounded by timeout -k 5 60: it is expected to
    # finish normally and exit 0.
    _hm_cache_env timeout -k 5 60 bash "$HOME_MUTANT" --workdir "$HM_WORK" -- true >/dev/null 2>&1
    _hm_rc=$?
    case "$_hm_rc" in
      0) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
      *) fail "home-mask mutant exited $_hm_rc, expected 0" ;;
    esac
    OUT="$(_hm_cache_env timeout -k 5 30 bash "$ISO" --workdir "$HM_WORK" -- sh -c \
      'test -f "$1/.ssh/id_fixture" && echo ssh-visible || echo ssh-hidden' _ "$HM_HOME" 2>&1)"
    assert_contains "$OUT" "ssh-hidden" "home mask hides .ssh (normal script, no TMPDIR)"
    OUT="$(_hm_cache_env timeout -k 5 60 bash "$HOME_MUTANT" --workdir "$HM_WORK" -- sh -c \
      'test -f "$1/.ssh/id_fixture" && echo ssh-visible || echo ssh-hidden' _ "$HM_HOME" 2>&1)"
    case "$OUT" in
      *ssh-visible*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
      *) [ "$_ISO_IN_SHARED" = 1 ] || fail "negative control: without the home tmpfs mask, .ssh was still hidden" ;;
    esac
  fi
  rm -f -- "$HOME_MUTANT"
  assert_file_absent "$HOME_MUTANT" "home-mask negative-control mutant removed"
  rm -rf -- "$HM_BASE"
fi

# Workdir under TMPDIR (outside /tmp): the cover-first order puts the
# workdir back on top of the empty TMPDIR, so it stays writable and the
# write is visible outside. TMPDIR equal to the workdir behaves the same.
R3_TMP_WORK="$TEST_TMP/r3-tmp-work"; mkdir -p "$R3_TMP_WORK"
OUT="$(HOME="$FAKE_HOME" TMPDIR="$R3_TMP_WORK" timeout -k 5 30 bash "$ISO" --workdir "$R3_TMP_WORK" -- sh -c \
  'printf "w\n" > tmp-work-probe.txt && echo tmp-work-writable' 2>&1)"
assert_contains "$OUT" "tmp-work-writable" "workdir under TMPDIR is writable inside"
assert_file_exists "$R3_TMP_WORK/tmp-work-probe.txt" "workdir under TMPDIR write visible outside"
R3_TMP_NEST="$R3_TMP_WORK/nested"; mkdir -p "$R3_TMP_NEST"
OUT="$(HOME="$FAKE_HOME" TMPDIR="$R3_TMP_WORK" timeout -k 5 30 bash "$ISO" --workdir "$R3_TMP_NEST" -- sh -c \
  'printf "n\n" > nest-probe.txt && echo nest-writable' 2>&1)"
assert_contains "$OUT" "nest-writable" "nested workdir under TMPDIR is writable inside"
assert_file_exists "$R3_TMP_NEST/nest-probe.txt" "nested workdir under TMPDIR write visible outside"

# Tools resolved through the home: node and npm live under .local/opt on
# the host, so the .local/opt bind plus PATH-tool directory binds must
# make them run inside under a fake home.
if command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
    'node -v && npm -v' 2>&1)"; RC=$?
  assert_exit_code "$RC" 0 "node -v and npm -v run inside"
  assert_contains "$OUT" "v" "node version printed inside"
fi

# Borrowed object store: git clone --shared borrows the source objects via
# objects/info/alternates. Alternates are not auto-mounted any more, so the
# caller exposes the source explicitly with --ro; git log and commit work.
R3_SRC="$TEST_TMP/r3-src"; mkdir -p "$R3_SRC"
git -C "$R3_SRC" init -q; git -C "$R3_SRC" config user.email t@t; git -C "$R3_SRC" config user.name t
printf 'src\n' > "$R3_SRC/f.txt"; git -C "$R3_SRC" add .; git -C "$R3_SRC" commit -qm src-one
R3_BORROW="$TEST_TMP/r3-borrow"
if GIT_ALLOW_PROTOCOL=file git clone -q --shared "$R3_SRC" "$R3_BORROW" 2>/dev/null && [ -f "$R3_BORROW/.git/objects/info/alternates" ]; then
  git -C "$R3_BORROW" config user.email t@t; git -C "$R3_BORROW" config user.name t
  OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$R3_BORROW" --ro "$R3_SRC" -- sh -c \
    'git log --oneline | head -1; printf "two\n" >> f.txt; git add .; git commit -qm borrow-two; git log --oneline -1' 2>&1)"
  assert_contains "$OUT" "src-one" "git log reads a borrowed object store inside"
  assert_contains "$OUT" "borrow-two" "git commit works with a borrowed object store inside"
  assert_contains "$(git -C "$R3_BORROW" log --oneline -1 2>/dev/null)" "borrow-two" "borrowed commit visible outside"
else
  fail "could not create a --shared clone fixture with alternates"
fi

# --ro: ordinary existing paths under the home are allowed read-only; a
# first-level login directory under the home is still refused.
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --ro "$FAKE_HOME/.cache" -- sh -c \
  'test -f "$1/blob" && echo ro-cache-visible || echo ro-cache-hidden' _ "$FAKE_HOME/.cache" 2>&1)"
assert_contains "$OUT" "ro-cache-visible" "--ro allows a non-login path under the home"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --ro "$FAKE_HOME/.ssh" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--ro under a first-level login directory exits 2"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" --rw "$FAKE_HOME/.cache" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "--rw under the home (outside workdir) exits 2"

# Initial directory inside: a subdirectory of the workdir stays put
# instead of jumping to the workdir root.
mkdir -p "$FAKE_WORK/deep/sub"
OUT="$(cd "$FAKE_WORK/deep/sub" && HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf "cwd=%s\n" "$PWD"' 2>&1)"
assert_contains "$OUT" "cwd=$FAKE_WORK/deep/sub" "cwd inside the workdir is preserved"

# Fixed negative control: drop only --unshare-pid (keep the rest of the
# probe line), require bash -n and exit 0, then compare pid numbers line by
# line: `ps -eo pid=` output, leading whitespace stripped, whole-line
# comparison — a pid at the start of a line counts too.
MUTANT2="$REPO_ROOT/scripts/isolated-run-nopidns2-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$MUTANT2"
cp "$ISO" "$MUTANT2"
drop_unshare_pid "$MUTANT2"
if grep -v '^[[:space:]]*#' "$MUTANT2" | grep -q -- '--unshare-pid'; then
  fail "pidns negative-control mutant still contains --unshare-pid outside comments"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
if cmp -s "$ISO" "$MUTANT2"; then
  fail "pidns negative-control mutant did not change the script (anchor drifted)"
else
  bash -n "$MUTANT2" || fail "pidns mutant fails bash -n"
  # Mutant runs are bounded by timeout -k 5 60: they are expected to exit
  # normally.
  timeout -k 5 60 bash "$MUTANT2" --workdir "$FAKE_WORK" -- true >/dev/null 2>&1
  _mut2_rc=$?
  case "$_mut2_rc" in
    0) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "pidns mutant exited $_mut2_rc, expected 0" ;;
  esac
  sleep 30 & MUT2_SLEEP=$!
  _ISO_OWN_PIDS+=("$MUT2_SLEEP")
  MOUT="$(timeout -k 5 60 bash "$MUTANT2" --workdir "$FAKE_WORK" -- sh -c 'ps -eo pid= 2>/dev/null || ls /proc' 2>/dev/null || true)"
  _found=0
  while IFS= read -r _line; do
    _line="${_line#"${_line%%[![:space:]]*}"}"
    [ "$_line" = "$MUT2_SLEEP" ] && _found=1
  done <<EOF
$MOUT
EOF
  if [ "$_found" -eq 1 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "negative control: without --unshare-pid the outer sleep was still hidden"; fi
  kill -TERM "$MUT2_SLEEP" 2>/dev/null; wait "$MUT2_SLEEP" 2>/dev/null || true
  _ISO_OWN_PIDS=()
fi
rm -f -- "$MUTANT2"
assert_file_absent "$MUTANT2" "pidns negative-control mutant removed"

# --- Default .cargo cache + tools/bats (round 5) ------------------------------
# With CARGO_HOME unset, each home's .cargo/registry and .cargo/git (only
# those two subdirectories) come back writable; credentials-prefixed files
# under .cargo stay hidden. tools/bats comes back read-only; the rest of
# tools/ stays hidden. Fixtures use the same fake home/workdir as round 2;
# CARGO_HOME is explicitly unset so the per-home default path runs.
mkdir -p "$FAKE_HOME/.cargo/registry" "$FAKE_HOME/.cargo/git" \
  "$FAKE_HOME/tools/bats/bin" "$FAKE_HOME/tools/other"
printf 'plain-text-credential-marker\n' > "$FAKE_HOME/.cargo/credentials.toml"
printf '#!/bin/sh\necho fixture-bats\n' > "$FAKE_HOME/tools/bats/bin/bats"
chmod +x "$FAKE_HOME/tools/bats/bin/bats"
printf 'other-tool\n' > "$FAKE_HOME/tools/other/file"
OUT="$(env -u CARGO_HOME HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf "probe\n" > "$1/.cargo/registry/cache-probe" 2>/dev/null && echo registry-writable || echo registry-hidden; printf "probe\n" > "$1/.cargo/git/cache-probe" 2>/dev/null && echo git-writable || echo git-hidden; test -e "$1/.cargo/credentials.toml" && echo credentials-visible || echo credentials-hidden' _ "$FAKE_HOME" 2>&1)"
assert_contains "$OUT" "registry-writable" "default .cargo/registry writable without CARGO_HOME"
assert_contains "$OUT" "git-writable" "default .cargo/git writable without CARGO_HOME"
assert_contains "$OUT" "credentials-hidden" "default .cargo credentials file hidden without CARGO_HOME"
assert_file_exists "$FAKE_HOME/.cargo/registry/cache-probe" "default .cargo/registry write visible outside"
assert_file_exists "$FAKE_HOME/.cargo/git/cache-probe" "default .cargo/git write visible outside"
OUT="$(env -u CARGO_HOME HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'test -x "$1/tools/bats/bin/bats" && echo bats-executable || echo bats-not-executable; printf "x\n" >> "$1/tools/bats/bin/bats" 2>/dev/null && echo bats-writable || echo bats-readonly; test -e "$1/tools/other/file" && echo other-visible || echo other-hidden' _ "$FAKE_HOME" 2>&1)"
assert_contains "$OUT" "bats-executable" "tools/bats bound back read-only"
assert_contains "$OUT" "bats-readonly" "tools/bats is read-only inside"
assert_contains "$OUT" "other-hidden" "tools/other stays hidden"

# --- Symlink cache alias (round 7) --------------------------------------------
# A cache reached through a symlink in a home (e.g. ~/.cargo/registry
# pointing at a directory on another disk) must be writable at BOTH the
# real path and the original home-relative path: the empty-home mask
# hides the symlink, so the real directory is bound writable over the
# original path too. Writes through the original path land in the real
# directory, and credentials-prefixed files stay hidden.
SYMLINK_HOME="$TEST_TMP/symlink-home"
SYMLINK_WORK="$TEST_TMP/symlink-work"
SYMLINK_REAL="$TEST_TMP/symlink-real-registry"
mkdir -p "$SYMLINK_HOME/.cargo" "$SYMLINK_WORK" "$SYMLINK_REAL"
printf 'existing\n' > "$SYMLINK_REAL/existing.txt"
printf 'secret\n' > "$SYMLINK_HOME/.cargo/credentials.toml"
ln -s "$SYMLINK_REAL" "$SYMLINK_HOME/.cargo/registry"
OUT="$(env -u CARGO_HOME HOME="$SYMLINK_HOME" timeout -k 5 30 bash "$ISO" --workdir "$SYMLINK_WORK" -- sh -c \
  'test -f "$1/.cargo/registry/existing.txt" && echo orig-read-ok || echo orig-read-missing; \
   printf "new\n" > "$1/.cargo/registry/new.txt" 2>/dev/null && echo orig-write-ok || echo orig-write-failed; \
   test -f "$2/existing.txt" && echo real-read-ok || echo real-read-missing; \
   test -e "$1/.cargo/credentials.toml" && echo credentials-visible || echo credentials-hidden' _ "$SYMLINK_HOME" "$SYMLINK_REAL" 2>&1)"
assert_contains "$OUT" "orig-read-ok" "symlink cache readable at the original home path"
assert_contains "$OUT" "orig-write-ok" "symlink cache writable at the original home path"
assert_contains "$OUT" "real-read-ok" "symlink cache still readable at the real path"
assert_contains "$OUT" "credentials-hidden" "symlink cache case: credentials.toml stays hidden"
assert_file_exists "$SYMLINK_REAL/new.txt" "write through the original path lands in the real directory"
assert_contains "$(cat "$SYMLINK_REAL/new.txt" 2>/dev/null)" "new" "write through the original path keeps its content"

# --- Forced termination order (round 8) -------------------------------------
# If the forwarded TERM does not kill bwrap, the script must KILL it after
# the 3-second poll and only then wait; waiting before KILL blocks forever
# on a bwrap that ignores the forwarded signal. The real bwrap exits on
# TERM, so the reproduction uses a copy of the script whose forwarding call
# in _iso_forward_signal is neutralised to `:` (KILL still works) plus a
# TERM-ignoring inner command: the copy stands in for a bwrap that survives
# TERM. Fake bwrap here execs the inner command, so the script's bwrap PID is
# the inner command itself. The mutant must exit within 6 seconds of the
# TERM with 143, the inner process must be gone, and no private /tmp dir
# may be left behind. A guard that the mutation changed exactly one line
# keeps anchor drift from silently passing. Each target version gets its own
# private /tmp parent and workdir, so a leftover from one cannot count for the
# next.
R8_FAKE_BIN="$TEST_TMP/r8-bin"
R8_WORK="$TEST_TMP/r8-work"
R8_PARENT="$TEST_TMP/r8-iso-parent"
timeout -k 5 10 mkdir -p "$R8_FAKE_BIN" "$R8_WORK" "$R8_PARENT"
printf '%s\n' '#!/usr/bin/env bash' \
  'while [ $# -gt 0 ]; do' \
  '  if [ "$1" = "--" ]; then shift; exec "$@"; fi' \
  '  shift' \
  'done' \
  'exit 97' > "$R8_FAKE_BIN/bwrap"
chmod +x "$R8_FAKE_BIN/bwrap"
R8_MUTANT="$REPO_ROOT/scripts/isolated-run-signal0-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R8_MUTANT"
cp "$ISO" "$R8_MUTANT"
# Neutralise only the forward call inside _iso_forward_signal: forwarding
# becomes a no-op so the TERM-ignoring inner command survives the forwarded
# signal, while _iso_signal_pid KILL still reaches it. The diff guard below
# requires exactly one changed line.
sed -i 's#^  _iso_signal_pid "\$1" "\$_iso_bwrap_pid" || true$#  :#' "$R8_MUTANT"
if cmp -s "$ISO" "$R8_MUTANT"; then
  fail "forced-termination mutant did not change the script (anchor drifted)"
else
  _r8_diff_lines="$(diff "$ISO" "$R8_MUTANT" | grep -c '^< ')"
  if [ "$_r8_diff_lines" -eq 1 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "forced-termination mutant changed $_r8_diff_lines lines, expected exactly 1"; fi
  bash -n "$R8_MUTANT" || fail "forced-termination mutant fails bash -n"
  # Mutant runs are bounded by timeout -k 5 60: they are expected to exit
  # normally.
  timeout -k 5 60 bash "$R8_MUTANT" --workdir "$R8_WORK" -- true >/dev/null 2>&1
  _r8_rc=$?
  case "$_r8_rc" in
    0) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "forced-termination mutant exited $_r8_rc, expected 0" ;;
  esac
  # The TERM-ignoring inner command keeps the script's bwrap PID alive
  # past the 3-second poll in both the mutant and the real script. The
  # launcher waits for the inner command's start file, then sends TERM
  # directly to the script PID and reports rc/elapsed/status.
  _r8_idx=0
  for _r8_target in "$R8_MUTANT" "$ISO"; do
    _r8_idx=$((_r8_idx + 1))
    _r8_parent="$R8_PARENT/target-$_r8_idx"
    _r8_work="$R8_WORK/target-$_r8_idx"
    timeout -k 5 10 mkdir -p "$_r8_parent" "$_r8_work"
    _r8_start="$_r8_work/start"
    _r8_pidfile="$_r8_work/pid"
    timeout -k 5 10 rm -f -- "$_r8_start" "$_r8_pidfile"
    OUT_R8="$(env -u TMPDIR PATH="$R8_FAKE_BIN:$PATH" AUTOPILOT_ISO_TMP_PARENT="$_r8_parent" \
      python3 "$ISO_SIGNAL_LAUNCHER" TERM "$_r8_start" \
      bash "$_r8_target" --workdir "$_r8_work" -- \
      sh -c 'trap "" TERM; echo $$ > "$1/pid"; printf started > "$1/start"; while :; do sleep 1; done' _ "$_r8_work" 2>&1)"
    _iso_signal_result "$OUT_R8"
    if [ "${_ISO_SIG_STATUS:-missing}" = "ok" ]; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "forced termination: $_r8_target status=${_ISO_SIG_STATUS:-missing} (卡住/stuck or never started)"
    fi
    _r8_rc="${_ISO_SIG_RC:-}"
    _r8_elapsed="${_ISO_SIG_ELAPSED:-}"
    # The 3-second poll must have run before KILL: a sub-second exit
    # means the poll was skipped, not that KILL worked.
    if timeout -k 5 10 awk -v e="${_r8_elapsed:-x}" 'BEGIN{exit !(e ~ /^[0-9]+(\.[0-9]+)?$/ && e >= 2.5 && e < 6)}'; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "forced termination: $_r8_target exited after ${_r8_elapsed:-unknown}s, expected the 3s poll then KILL"
    fi
    assert_exit_code "$_r8_rc" 143 "forced termination: $_r8_target exits 143 after TERM"
    _r8_inner="$(timeout -k 5 10 cat "$_r8_pidfile" 2>/dev/null || true)"
    if [ -z "$_r8_inner" ]; then
      fail "forced termination: $_r8_target did not record its inner PID"
    else
      _r8_gone=0
      for (( _i = 0; _i < 20; _i++ )); do
        _iso_live_pid "$_r8_inner" || { _r8_gone=1; break; }
        timeout -k 5 10 sleep 0.1
      done
      if [ "$_r8_gone" -eq 1 ]; then
        __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
      else
        _r8_cmd="$(timeout -k 5 10 sh -c 'tr "\000" " " < "/proc/$1/cmdline" 2>/dev/null' _ "$_r8_inner" || true)"
        case "$_r8_cmd" in
          *"$_r8_work"*)
            fail "forced termination: inner process $_r8_inner survived KILL"
            # Only the recorded PID may be killed, and only after its
            # command line proves it belongs to this workdir.
            kill -KILL "$_r8_inner" 2>/dev/null || true
            ;;
          *)
            __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
            ;;
        esac
      fi
    fi
    _r8_leftover="$(timeout -k 5 10 find "$_r8_parent" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
    if [ -z "$_r8_leftover" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "forced termination: $_r8_target leaked private /tmp dir: $_r8_leftover"; fi
  done
fi
rm -f -- "$R8_MUTANT"
assert_file_absent "$R8_MUTANT" "forced-termination mutant removed"

# --- Round 14: minimal /dev and private /dev/shm (namespace) -----------------
R14_SHM_PROBE="/dev/shm/r14-shm-probe-$$"
_iso_own_file "$R14_SHM_PROBE"
timeout -k 5 10 rm -f -- "$R14_SHM_PROBE"
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'printf x > "$1" && echo shm-writable' _ "$R14_SHM_PROBE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 14: /dev/shm write inside succeeds"
assert_contains "$OUT" "shm-writable" "round 14: /dev/shm is writable inside"
assert_file_absent "$R14_SHM_PROBE" "round 14: /dev/shm write is private (absent outside)"
timeout -k 5 10 rm -f -- "$R14_SHM_PROBE"

R14_PTY_FILE="$TEST_TMP/r14-pty-name"
timeout -k 5 10 rm -f -- "$R14_PTY_FILE"
timeout -k 5 70 python3 -c 'import os,pty,sys,time; m,s=pty.openpty(); open(sys.argv[1],"w").write(os.ttyname(s)); time.sleep(60)' \
  "$R14_PTY_FILE" >/dev/null 2>&1 &
R14_PTY_PID=$!
_ISO_OWN_PIDS+=("$R14_PTY_PID")
_iso_poll 30 0.1 test -s "$R14_PTY_FILE"
R14_PTY_NAME="$(timeout -k 5 10 cat "$R14_PTY_FILE" 2>/dev/null || true)"
if [ -z "$R14_PTY_NAME" ]; then
  fail "round 14: could not create a host pty fixture"
else
  OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
    'if [ -e "$1" ]; then echo pty-visible; else echo pty-hidden; fi; printf "pts_count=%s\n" "$(ls -A /dev/pts 2>/dev/null | grep -vx ptmx | wc -l)"' _ "$R14_PTY_NAME" 2>&1)"
  assert_contains "$OUT" "pty-hidden" "round 14: host terminal is not visible in /dev/pts"
  assert_contains "$OUT" "pts_count=0" "round 14: /dev/pts lists no host terminals inside (ptmx excluded)"
fi

# Negative control: reverting to a host /dev bind (and dropping /dev/shm
# tmpfs) must expose the host pty and share /dev/shm. The pty fixture stays
# alive until after the mutant run, and the two conditions are asserted
# separately: both must hold.
R14_DEV_MUTANT="$REPO_ROOT/scripts/isolated-run-hostdev-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_DEV_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_DEV_MUTANT"
timeout -k 5 10 awk '
  /^  --dev \/dev$/ { print "  --dev-bind /dev /dev"; next }
  /^  --tmpfs \/dev\/shm$/ { next }
  { print }
' "$R14_DEV_MUTANT" > "$(_iso_mutant_tmp "$R14_DEV_MUTANT")"
timeout -k 5 10 mv "$(_iso_mutant_tmp "$R14_DEV_MUTANT")" "$R14_DEV_MUTANT"
if cmp -s "$ISO" "$R14_DEV_MUTANT"; then
  fail "round 14: host-dev mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_DEV_MUTANT" || fail "round 14: host-dev mutant fails bash -n"
  R14_SHM_MUT="/dev/shm/r14-shm-mutant-$$"
  _iso_own_file "$R14_SHM_MUT"
  timeout -k 5 10 rm -f -- "$R14_SHM_MUT"
  if [ -n "$R14_PTY_NAME" ]; then
    OUT_MUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$R14_DEV_MUTANT" --workdir "$FAKE_WORK" -- sh -c \
      'printf x > "$1" 2>/dev/null || true; if [ -e "$2" ]; then echo pty-visible; else echo pty-hidden; fi' _ "$R14_SHM_MUT" "$R14_PTY_NAME" 2>&1 || true)"
    assert_contains "$OUT_MUT" "pty-visible" "negative control: without minimal /dev the host pty is visible"
    if [ -e "$R14_SHM_MUT" ]; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "negative control: without minimal /dev the /dev/shm write did not land outside"
    fi
  fi
  timeout -k 5 10 rm -f -- "$R14_SHM_MUT"
fi
timeout -k 5 10 rm -f -- "$R14_DEV_MUTANT"
assert_file_absent "$R14_DEV_MUTANT" "round 14: host-dev mutant removed"
kill -TERM "$R14_PTY_PID" 2>/dev/null; wait "$R14_PTY_PID" 2>/dev/null || true
_ISO_OWN_PIDS=()

# --- Round 14: host service channels and TMUX_TMPDIR (namespace) -------------
R14_SRV_BASE="$(timeout -k 5 10 mktemp -d "$REPO_ROOT/.r14-iso-XXXXXX" 2>/dev/null || true)"
_iso_own_dir "$R14_SRV_BASE"
if [ -z "$R14_SRV_BASE" ] || [ ! -d "$R14_SRV_BASE" ]; then
  fail "round 14: cannot allocate a short service fixture directory"
else
  R14_SRV_DIR="$R14_SRV_BASE/srv"
  timeout -k 5 10 mkdir -p "$R14_SRV_DIR"
  R14_SRV_SOCK="$R14_SRV_DIR/svc.sock"
  timeout -k 5 30 python3 -c 'import socket,sys,time; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(5); time.sleep(30)' \
    "$R14_SRV_SOCK" >/dev/null 2>&1 &
  R14_SRV_PID=$!
  _ISO_OWN_PIDS+=("$R14_SRV_PID")
  _iso_poll 50 0.1 test -S "$R14_SRV_SOCK"
  if [ ! -S "$R14_SRV_SOCK" ]; then
    fail "round 14: fake service unix socket was not created"
  else
    OUT="$(AUTOPILOT_ISO_TEST_HIDE_CHANNELS="$R14_SRV_DIR" HOME="$FAKE_HOME" \
      timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
      'python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(1); s.connect(sys.argv[1])" "$1" 2>/dev/null && echo reachable || echo unreachable; test -e "$1" && echo path-present || echo path-hidden' \
      _ "$R14_SRV_SOCK" 2>&1)"
    assert_contains "$OUT" "unreachable" "round 14: fake service socket is unreachable inside"
    assert_contains "$OUT" "path-hidden" "round 14: fake service directory is covered inside"
    OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
      'for p in /run/fleet /run/dbus /run/docker.sock /var/run/docker.sock; do test -e "$p" && echo "present:$p" || echo "absent:$p"; done' 2>&1)"
    for _r14_ch in /run/fleet /run/dbus /run/docker.sock /var/run/docker.sock; do
      assert_contains "$OUT" "absent:$_r14_ch" "round 14: $_r14_ch is absent inside"
    done
    R14_TMUX_DIR="$R14_SRV_BASE/tmux"
    timeout -k 5 10 mkdir -p "$R14_TMUX_DIR"
    printf 'socket-placeholder\n' > "$R14_TMUX_DIR/tmux-secret"
    OUT="$(TMUX_TMPDIR="$R14_TMUX_DIR" HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
      'printf "tmuxdir=%s\n" "${TMUX_TMPDIR:-unset}"; test -e "$1/tmux-secret" && echo tmuxdir-visible || echo tmuxdir-hidden' \
      _ "$R14_TMUX_DIR" 2>&1)"
    assert_contains "$OUT" "tmuxdir=unset" "round 14: TMUX_TMPDIR is unset inside"
    assert_contains "$OUT" "tmuxdir-hidden" "round 14: an outside-/tmp TMUX_TMPDIR directory is covered inside"

    R14_CH_MUTANT="$REPO_ROOT/scripts/isolated-run-channel-mutant-$_MUTANT_SUFFIX.sh"
    _iso_own_file "$R14_CH_MUTANT"
    timeout -k 5 10 cp "$ISO" "$R14_CH_MUTANT"
    timeout -k 5 10 awk '/^_iso_add_channel_dir\(\) \{/ { print; print "  return 0"; next } { print }' \
      "$R14_CH_MUTANT" > "$(_iso_mutant_tmp "$R14_CH_MUTANT")"
    timeout -k 5 10 mv "$(_iso_mutant_tmp "$R14_CH_MUTANT")" "$R14_CH_MUTANT"
    timeout -k 5 10 sed -i 's/^  --unsetenv TMUX_TMPDIR$/  --unsetenv R14_NO_SUCH_VAR/' "$R14_CH_MUTANT"
    if cmp -s "$ISO" "$R14_CH_MUTANT"; then
      fail "round 14: channel mutant did not change the script (anchor drifted)"
    else
      timeout -k 5 10 bash -n "$R14_CH_MUTANT" || fail "round 14: channel mutant fails bash -n"
      OUT_MUT="$(AUTOPILOT_ISO_TEST_HIDE_CHANNELS="$R14_SRV_DIR" HOME="$FAKE_HOME" \
        timeout -k 5 30 bash "$R14_CH_MUTANT" --workdir "$FAKE_WORK" -- sh -c \
        'python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(1); s.connect(sys.argv[1])" "$1" 2>/dev/null && echo reachable || echo unreachable' \
        _ "$R14_SRV_SOCK" 2>&1 || true)"
      case "$OUT_MUT" in
        *reachable*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
        *) fail "negative control: without service-channel hiding the fake socket was still unreachable" ;;
      esac
      OUT_MUT="$(TMUX_TMPDIR="$R14_TMUX_DIR" HOME="$FAKE_HOME" \
        timeout -k 5 30 bash "$R14_CH_MUTANT" --workdir "$FAKE_WORK" -- sh -c \
        'printf "tmuxdir=%s\n" "${TMUX_TMPDIR:-unset}"' 2>&1 || true)"
      case "$OUT_MUT" in
        *"tmuxdir=unset"*) fail "negative control: without --unsetenv TMUX_TMPDIR the mutant still unset it" ;;
        *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
      esac
    fi
    timeout -k 5 10 rm -f -- "$R14_CH_MUTANT"
    assert_file_absent "$R14_CH_MUTANT" "round 14: channel mutant removed"
  fi
  kill -TERM "$R14_SRV_PID" 2>/dev/null; wait "$R14_SRV_PID" 2>/dev/null || true
  _ISO_OWN_PIDS=()
  timeout -k 5 10 rm -rf -- "$R14_SRV_BASE"
fi

# Malicious .npmrc in the workdir cannot redirect the npm cache mount into a
# home executable directory; the query runs from /.
R14_NPM_WORK="$TEST_TMP/r14-npm-work"
timeout -k 5 10 mkdir -p "$R14_NPM_WORK" "$FAKE_HOME/.npm-global"
printf 'cache=%s\n' "$FAKE_HOME/.npm-global" > "$R14_NPM_WORK/.npmrc"
printf 'executable-fixture\n' > "$FAKE_HOME/.npm-global/r14-exe"
timeout -k 5 10 rm -f -- "$FAKE_HOME/.npm-global/r14-evil"
OUT="$(cd "$R14_NPM_WORK" && env -u NPM_CONFIG_CACHE -u npm_config_cache -u CARGO_HOME HOME="$FAKE_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$R14_NPM_WORK" -- sh -c \
  'printf evil > "$1/r14-evil" 2>/dev/null && echo exe-writable || echo exe-readonly' _ "$FAKE_HOME/.npm-global" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 14: malicious .npmrc workdir runs inside"
assert_contains "$OUT" "exe-readonly" "round 14: workdir .npmrc does not make the executable dir writable"
assert_file_absent "$FAKE_HOME/.npm-global/r14-evil" "round 14: no write landed in the executable dir outside"
R14_NPM_MUT_WORK="$TEST_TMP/r14-npm-mut-work"
R14_NPM_REDIRECT="$TEST_TMP/r14-npm-redirect"
timeout -k 5 10 mkdir -p "$R14_NPM_MUT_WORK" "$R14_NPM_REDIRECT"
printf 'cache=%s\n' "$R14_NPM_REDIRECT" > "$R14_NPM_MUT_WORK/.npmrc"
timeout -k 5 10 rm -f -- "$R14_NPM_REDIRECT/r14-evil"
OUT="$(cd "$R14_NPM_MUT_WORK" && env -u NPM_CONFIG_CACHE -u npm_config_cache -u CARGO_HOME HOME="$FAKE_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$R14_NPM_MUT_WORK" -- sh -c \
  'printf evil > "$1/r14-evil" 2>/dev/null && echo redirect-writable || echo redirect-readonly' _ "$R14_NPM_REDIRECT" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 14: .npmrc redirect workdir runs inside"
assert_contains "$OUT" "redirect-readonly" "round 14: workdir .npmrc does not redirect the cache mount"
assert_file_absent "$R14_NPM_REDIRECT/r14-evil" "round 14: no write landed via a redirected cache outside"
R14_NPM_MUTANT="$REPO_ROOT/scripts/isolated-run-npmcwd-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_NPM_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_NPM_MUTANT"
timeout -k 5 10 sed -i 's#_iso_npm_cache="$( ( cd / && npm config get cache 2>/dev/null ) || true )"#_iso_npm_cache="$(npm config get cache 2>/dev/null || true)"#' "$R14_NPM_MUTANT"
if cmp -s "$ISO" "$R14_NPM_MUTANT"; then
  fail "round 14: npm-cwd mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_NPM_MUTANT" || fail "round 14: npm-cwd mutant fails bash -n"
  timeout -k 5 10 rm -f -- "$R14_NPM_REDIRECT/r14-evil"
  OUT_MUT="$(cd "$R14_NPM_MUT_WORK" && env -u NPM_CONFIG_CACHE -u npm_config_cache -u CARGO_HOME HOME="$FAKE_HOME" \
    timeout -k 5 30 bash "$R14_NPM_MUTANT" --workdir "$R14_NPM_MUT_WORK" -- sh -c \
    'printf evil > "$1/r14-evil" 2>/dev/null && echo redirect-writable || echo redirect-readonly' _ "$R14_NPM_REDIRECT" 2>&1 || true)"
  case "$OUT_MUT" in
    *redirect-writable*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "negative control: without the cd / the workdir .npmrc did not redirect the writable cache" ;;
  esac
fi
timeout -k 5 10 rm -f -- "$R14_NPM_MUTANT"
timeout -k 5 10 rm -f -- "$R14_NPM_REDIRECT/r14-evil"
assert_file_absent "$R14_NPM_MUTANT" "round 14: npm-cwd mutant removed"

# Cache equal to .cargo itself is refused outright; the command must not run.
R14_CARGO_SELF_MARKER="$FAKE_WORK/r14-cargo-self-marker"
timeout -k 5 10 rm -f -- "$R14_CARGO_SELF_MARKER"
OUT="$(env -u CARGO_HOME CARGO_TARGET_DIR="$FAKE_HOME/.cargo" HOME="$FAKE_HOME" \
  timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- touch "$R14_CARGO_SELF_MARKER" 2>&1)"; RC=$?
assert_exit_code "$RC" 2 "round 18: .cargo cache refusal exits 2"
assert_contains "$OUT" "refus" "round 18: .cargo cache refusal prints a refusal"
assert_file_absent "$R14_CARGO_SELF_MARKER" "round 18: .cargo cache refusal: command never ran"

# --- Round 14: broken tool symlink is skipped (namespace) --------------------
R14B_HOME="$TEST_TMP/r14-broken-home"
R14B_WORK="$TEST_TMP/r14-broken-work"
R14B_BIN="$TEST_TMP/r14-broken-bin"
timeout -k 5 10 mkdir -p "$R14B_HOME/.local/bin" "$R14B_WORK" "$R14B_BIN"
timeout -k 5 10 ln -sfn "$TEST_TMP/r14-no-such-target" "$R14B_HOME/.gitconfig"
cat > "$R14B_BIN/getent" <<EOF
#!/bin/sh
if [ "\$1" = "passwd" ]; then
  printf 'testuser:x:1000:1000:Test User::%s:/bin/sh\n' "$R14B_HOME"
  exit 0
fi
exec /usr/bin/getent "\$@"
EOF
timeout -k 5 10 chmod +x "$R14B_BIN/getent"
OUT="$(HOME="$R14B_HOME" PATH="$R14B_BIN:$PATH" timeout -k 5 30 bash "$ISO" --workdir "$R14B_WORK" -- true 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 14: broken tool symlink does not fail bwrap"
R14_BROKEN_MUTANT="$REPO_ROOT/scripts/isolated-run-brokensymlink-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_BROKEN_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_BROKEN_MUTANT"
timeout -k 5 10 awk '/^_iso_exists_resolved\(\) \{/ { print; print "  return 0"; next } { print }' \
  "$R14_BROKEN_MUTANT" > "$(_iso_mutant_tmp "$R14_BROKEN_MUTANT")"
timeout -k 5 10 mv "$(_iso_mutant_tmp "$R14_BROKEN_MUTANT")" "$R14_BROKEN_MUTANT"
if cmp -s "$ISO" "$R14_BROKEN_MUTANT"; then
  fail "round 14: broken-symlink mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_BROKEN_MUTANT" || fail "round 14: broken-symlink mutant fails bash -n"
  HOME="$R14B_HOME" PATH="$R14B_BIN:$PATH" timeout -k 5 30 bash "$R14_BROKEN_MUTANT" --workdir "$R14B_WORK" -- true >/dev/null 2>&1
  _r14_broken_rc=$?
  if [ "$_r14_broken_rc" -eq 0 ]; then
    fail "negative control: without the unresolved-symlink guard the mutant still succeeded"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
fi
timeout -k 5 10 rm -f -- "$R14_BROKEN_MUTANT"
assert_file_absent "$R14_BROKEN_MUTANT" "round 14: broken-symlink mutant removed"

# --- Round 14: cleanup removes read-only directories safely ------------------
R14_RO_PARENT="$TEST_TMP/r14-ro-parent"
R14_RO_OUTSIDE="$TEST_TMP/r14-ro-outside"
timeout -k 5 10 mkdir -p "$R14_RO_PARENT" "$R14_RO_OUTSIDE"
printf 'keep\n' > "$R14_RO_OUTSIDE/keep.txt"
timeout -k 5 10 chmod 555 "$R14_RO_OUTSIDE"
R14_RO_MODE_BEFORE="$(timeout -k 5 10 stat -c %a "$R14_RO_OUTSIDE" 2>/dev/null || true)"
OUT="$(HOME="$FAKE_HOME" AUTOPILOT_ISO_TMP_PARENT="$R14_RO_PARENT" \
  timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
  'mkdir -p /tmp/r14-ro/inner; printf x > /tmp/r14-ro/inner/f; ln -s "$1" /tmp/r14-ro/outside-link; chmod 500 /tmp/r14-ro/inner; chmod 500 /tmp/r14-ro; chmod 500 /tmp; echo ro-made' \
  _ "$R14_RO_OUTSIDE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 14: read-only private tmp run exits 0"
assert_contains "$OUT" "ro-made" "round 14: read-only directories were created inside"
R14_RO_LEFT="$(timeout -k 5 10 find "$R14_RO_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
if [ -z "$R14_RO_LEFT" ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "round 14: read-only dirs leaked the private /tmp: $R14_RO_LEFT"; fi
R14_RO_MODE_AFTER="$(timeout -k 5 10 stat -c %a "$R14_RO_OUTSIDE" 2>/dev/null || true)"
assert_eq "$R14_RO_MODE_AFTER" "$R14_RO_MODE_BEFORE" "round 14: cleanup does not follow the outside symlink"
assert_file_exists "$R14_RO_OUTSIDE/keep.txt" "round 14: outside dir behind symlink untouched"
timeout -k 5 10 chmod 755 "$R14_RO_OUTSIDE"

R14_RO_MUTANT="$REPO_ROOT/scripts/isolated-run-rocleanup-mutant-$_MUTANT_SUFFIX.sh"
_iso_own_file "$R14_RO_MUTANT"
timeout -k 5 10 cp "$ISO" "$R14_RO_MUTANT"
timeout -k 5 10 sed -i 's/^        _iso_chmod_tree "\$_iso_tmp"$/        :/' "$R14_RO_MUTANT"
if cmp -s "$ISO" "$R14_RO_MUTANT"; then
  fail "round 14: read-only-cleanup mutant did not change the script (anchor drifted)"
else
  timeout -k 5 10 bash -n "$R14_RO_MUTANT" || fail "round 14: read-only-cleanup mutant fails bash -n"
  HOME="$FAKE_HOME" AUTOPILOT_ISO_TMP_PARENT="$R14_RO_PARENT" \
    timeout -k 5 30 bash "$R14_RO_MUTANT" --workdir "$FAKE_WORK" -- sh -c \
    'mkdir -p /tmp/r14-ro/inner; printf x > /tmp/r14-ro/inner/f; chmod 500 /tmp/r14-ro/inner; chmod 500 /tmp/r14-ro; chmod 500 /tmp; echo mut-done' \
    >/dev/null 2>&1
  R14_RO_MUT_LEFT="$(timeout -k 5 10 find "$R14_RO_PARENT" -maxdepth 1 -name 'autopilot-iso-tmp-*' -print 2>/dev/null | head -n 1)"
  if [ -n "$R14_RO_MUT_LEFT" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    timeout -k 5 10 chmod -R u+rwx -- "$R14_RO_MUT_LEFT" 2>/dev/null || true
    timeout -k 5 10 rm -rf -- "$R14_RO_MUT_LEFT"
  else
    fail "negative control: without the chmod pass the read-only dirs were still cleaned up"
  fi
fi
timeout -k 5 10 rm -f -- "$R14_RO_MUTANT"
assert_file_absent "$R14_RO_MUTANT" "round 14: read-only-cleanup mutant removed"

# --- Round 15: /run covered whole, resolv.conf target restored --------------
R15_WORK="$TEST_TMP/r15-run-work"
timeout -k 5 10 mkdir -p "$R15_WORK"
cat > "$R15_WORK/r15_scan_sockets.py" <<'PY'
import os
import socket
import stat

bad = []
seen = set()
for root in ("/run", "/var/run", "/tmp", "/dev/shm"):
    if not os.path.isdir(root):
        continue
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            p = os.path.join(dirpath, name)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if not stat.S_ISSOCK(st.st_mode):
                continue
            rp = os.path.realpath(p)
            if rp in seen:
                continue
            seen.add(rp)
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(0.5)
            try:
                s.connect(p)
                bad.append(p)
            except OSError:
                pass
            finally:
                s.close()
if bad:
    print("connectable=" + ",".join(bad))
else:
    print("connectable=none")
PY
R15_RESOLV_REAL="$(timeout -k 5 10 readlink -f /etc/resolv.conf 2>/dev/null || true)"
R15_RESOLV_IS_RUN_FILE=0
if [ -n "$R15_RESOLV_REAL" ] && [ -f "$R15_RESOLV_REAL" ] && [ ! -L "$R15_RESOLV_REAL" ]; then
  case "$R15_RESOLV_REAL" in
    /run/*) R15_RESOLV_IS_RUN_FILE=1 ;;
  esac
fi
R15_RUN_EXPECTED="$TEST_TMP/r15-run-expected"
: > "$R15_RUN_EXPECTED"
if [ "$R15_RESOLV_IS_RUN_FILE" -eq 1 ]; then
  _r15_cur="$R15_RESOLV_REAL"
  _r15_lines=""
  while [ -n "$_r15_cur" ] && [ "$_r15_cur" != "/run" ] && [ "$_r15_cur" != "/" ]; do
    _r15_lines="${_r15_cur}"$'\n'"${_r15_lines}"
    _r15_cur="${_r15_cur%/*}"
  done
  printf '%s' "$_r15_lines" | timeout -k 5 10 sort > "$R15_RUN_EXPECTED"
fi
OUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$R15_WORK" -- sh -c \
  'if cat /etc/resolv.conf > "$1/resolv.inside" 2>/dev/null; then echo resolv-read-ok; else echo resolv-read-missing; fi; \
   if getent hosts localhost >/dev/null 2>&1; then echo getent-localhost-ok; else echo getent-localhost-fail; fi; \
   find /run -mindepth 1 -print 2>/dev/null | LC_ALL=C sort > "$1/run-list"; \
   python3 "$1/r15_scan_sockets.py" > "$1/socket-scan" 2>&1' _ "$R15_WORK" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "round 15: /run + resolv.conf probe runs inside"
assert_contains "$OUT" "resolv-read-ok" "round 15: /etc/resolv.conf is readable inside"
if [ "$R15_RESOLV_IS_RUN_FILE" -eq 1 ]; then
  if timeout -k 5 10 cmp -s /etc/resolv.conf "$R15_WORK/resolv.inside"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "round 15: /etc/resolv.conf content inside differs from outside"
  fi
else
  echo "SKIP [isolated-run] round 15: /etc/resolv.conf is not a /run regular file; content equality not applicable"
fi
assert_contains "$OUT" "getent-localhost-ok" "round 15: getent hosts localhost succeeds inside"
if timeout -k 5 10 cmp -s "$R15_RUN_EXPECTED" "$R15_WORK/run-list"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "round 15: /run contains unexpected entries: $(tr '\n' ' ' < "$R15_WORK/run-list" 2>/dev/null)"
fi
if timeout -k 5 10 grep -qx 'connectable=none' "$R15_WORK/socket-scan" 2>/dev/null; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "round 15: a connectable unix socket is reachable inside: $(tr '\n' ' ' < "$R15_WORK/socket-scan" 2>/dev/null)"
fi
# Negative control: removing the single ro-bind restore line must make the
# resolv.conf readability assertion above go red (no /run file inside).
if [ "$R15_RESOLV_IS_RUN_FILE" -eq 1 ]; then
  R15_RESOLV_MUTANT="$REPO_ROOT/scripts/isolated-run-r15-resolv-mutant-$_MUTANT_SUFFIX.sh"
  _iso_own_file "$R15_RESOLV_MUTANT"
  timeout -k 5 10 cp "$ISO" "$R15_RESOLV_MUTANT"
  timeout -k 5 10 sed -i 's#^  _iso_args+=(--ro-bind "\$_iso_resolv_src" "\$_iso_resolv_src")$#  :#' "$R15_RESOLV_MUTANT"
  if cmp -s "$ISO" "$R15_RESOLV_MUTANT"; then
    fail "round 15: resolv-restore mutant did not change the script (anchor drifted)"
  else
    timeout -k 5 10 bash -n "$R15_RESOLV_MUTANT" || fail "round 15: resolv-restore mutant fails bash -n"
    OUT_MUT="$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$R15_RESOLV_MUTANT" --workdir "$R15_WORK" -- sh -c \
      'cat /etc/resolv.conf >/dev/null 2>&1 && echo resolv-read-ok || echo resolv-read-missing' 2>&1 || true)"
    case "$OUT_MUT" in
      *resolv-read-ok*) fail "negative control: without the resolv restore line /etc/resolv.conf was still readable inside" ;;
      *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    esac
  fi
  timeout -k 5 10 rm -f -- "$R15_RESOLV_MUTANT"
  assert_file_absent "$R15_RESOLV_MUTANT" "round 15: resolv-restore mutant removed"
else
  echo "SKIP [isolated-run] round 15: resolv-restore negative control skipped (no /run resolv target)"
fi

# --- Other seats' temp and other accounts' homes are covered ------------------
# Dummy files only. The workdir and the seat's own TMPDIR sit under the covered seat-tmp and must still work.
_CV="$TEST_TMP/cover"; _CS="$_CV/seat-tmp"
mkdir -p "$_CS/mine/t" "$_CS/mine/work" "$_CS/other" "$_CV/homes/mate/ref"
git -C "$_CS/mine/work" init -q
mkdir -p "$_CV/sdk" "$_CV/homes/shut"; echo dummy > "$_CV/sdk/f"; ln -s "$_CV/sdk" "$_CV/homes/apps"
echo dummy > "$_CV/homes/shut/f"; chmod 0311 "$_CV/homes/shut"
echo dummy > "$_CS/other/f"; echo dummy > "$_CV/homes/mate/f"; echo dummy > "$_CV/homes/mate/ref/f"
_cv_run() {
  AUTOPILOT_ISO_TEST_HOMES_DIR="$_CV/homes" TMPDIR="$_CS/mine/t" HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" \
    --workdir "$_CS/mine/work" "$@" -- sh -c \
    'for f in "$1/other/f" "$2/mate/f" "$2/mate/ref/f" "$2/shut/f"; do [ -r "$f" ] && echo "sees ${f#"$3"/}"; done; [ "$4" = 1 ] || [ -r "$3/sdk/f" ] || echo "sdk lost"; echo x > "$1/mine/work/w" && echo x > "$TMPDIR/w" && echo writable' _ "$_CS" "$_CV/homes" "$_CV" "$_ISO_IN_SHARED" 2>&1
}
assert_eq "$(_cv_run)" "writable" "other seats' temp and other accounts' homes are hidden, own workdir and TMPDIR work"
assert_eq "$(_cv_run --ro "$_CV/homes/mate/ref")" "$(printf 'sees homes/mate/ref/f\nwritable')" "an explicit --ro puts back only the named path"
mkdir -p "$_CS/mine/home"
assert_eq "$(FAKE_HOME="$_CS/mine/home"; _cv_run)" "writable" "a HOME inside seat-tmp does not switch the cover off"
chmod 0755 "$_CV/homes/shut"
assert_file_exists "$_CS/other/f" "covering leaves the real files alone"

# --- sg is not usable inside, so it must not look usable ----------------------
_sg_names="$(for f in /usr/bin/sg /bin/sg; do [ -f "$f" ] && basename "$(readlink -f "$f")"; done | sort -u)"
if [ -n "$_sg_names" ] && grep -qvxE 'sg|newgrp' <<<"$_sg_names"; then
  echo "SKIP [isolated-run] sg: served by $_sg_names here, left visible on purpose"
elif [ -n "$_sg_names" ]; then
  assert_eq "$(HOME="$FAKE_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- sh -c \
    'for f in /usr/bin/sg /bin/sg; do [ -f "$f" ] && echo "file $f"; done; PATH=/usr/bin:/bin command -v sg; echo end' 2>&1)" "end" \
    "sg is not a regular file and not on PATH inside"
else
  echo "SKIP [isolated-run] sg: not installed here"
fi

# --- Still required: cargo runs inside ---------------------------------------
# Use the real home (not FAKE_HOME): rustup cannot find its default toolchain
# under the fake home even outside isolation. Only `cargo --version` runs and
# writes nothing; when the same command already fails with the real home,
# print why and skip.
if command -v cargo >/dev/null 2>&1; then
  if [ -z "${AUTOPILOT_TEST_REAL_HOME:-}" ]; then
    echo "SKIP [isolated-run] cargo --version: AUTOPILOT_TEST_REAL_HOME is unset"
  else
    _r14_cargo_out="$(HOME="$AUTOPILOT_TEST_REAL_HOME" timeout -k 5 30 cargo --version 2>&1)"; _r14_cargo_rc=$?
    if [ "$_r14_cargo_rc" -ne 0 ]; then
      echo "SKIP [isolated-run] cargo --version fails outside isolation with the real home (rc $_r14_cargo_rc): $_r14_cargo_out"
    else
      HOME="$AUTOPILOT_TEST_REAL_HOME" timeout -k 5 30 bash "$ISO" --workdir "$FAKE_WORK" -- cargo --version >/dev/null 2>&1
      assert_exit_code "$?" 0 "cargo executes inside"
    fi
  fi
fi

finalize_test
