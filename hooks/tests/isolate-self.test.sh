#!/usr/bin/env bash
# isolation-exempt: tests the isolation entry point itself; this orchestrator never signals the host and only runs signal code inside confirmed isolation
#
# isolate-self.test.sh — every autopilot test enters the private process-space
# isolation first (hooks/tests/lib.sh for *.test.sh, hooks/tests/isolate-self.js
# for node tests). When isolation cannot start (exit 97),
# hooks/tests/isolation-fallback.sh decides: inside the engine sandbox (pid 1
# bwrap, no tmux socket, no session bus) tests run without the layer; on a real
# host they fail closed with 97. Covers:
#   - not isolated -> re-exec exactly once, no infinite loop (bash + node)
#   - isolated test assertion goes red when lib.sh's re-exec block is removed
#     from a copy (negative control, signal-free)
#   - failure exit code and output propagate unchanged
#   - exit 97 + not the engine sandbox: fail closed with 97, body never runs
#   - the three isolation-fallback.sh conditions, fed fake paths (test seam)
#   - exit 97 + engine sandbox: tests run without the layer (signal/tmux tests
#     still SKIP via the danger scan)
#   - a test's own exit 97 (run marker written) passes through, run exactly once
#   - real isolation (when bwrap can create a namespace): a fake test confirms
#     isolation before sending TERM to -1 and group 1; an outer decoy survives.
#   - stale AUTOPILOT_ISOLATED=1 (plus a fake marker path) outside isolation
#     re-enters isolation and drops the stale env (bash + node); signal
#     detection only reads the file, never sends a signal.
#   - `// isolation-exempt:` is honoured in node tests; reverting lib.sh to
#     flag-only trust makes the stale-flag case red (reverse verification).
# Safety: the outer process never sends a signal or calls tmux. The only signal
# sends live in a child that first verifies AUTOPILOT_ISOLATED=1, the isolation
# marker token, and a different PID namespace; when bwrap is unavailable that
# child is never run.
ORIG_HOME="${HOME:-}"
[ -n "$ORIG_HOME" ] || ORIG_HOME=/nonexistent-autopilot-home
. "$(dirname "$0")/lib.sh"

LIB="$REPO_ROOT/hooks/tests/lib.sh"
RUNNER="$REPO_ROOT/scripts/isolated-run.sh"
NODE_MODULE="$REPO_ROOT/hooks/tests/isolate-self.js"
ENTRY="$REPO_ROOT/hooks/tests/isolate-entry.sh"
FB="$REPO_ROOT/hooks/tests/isolation-fallback.sh"
FAKE_BIN="$TEST_TMP/fakebin"
mkdir -p "$FAKE_BIN"
printf '#!/bin/sh\nexit 1\n' > "$FAKE_BIN/bwrap"
chmod +x "$FAKE_BIN/bwrap"

count_lines() {
  local n
  n="$(grep -c . "$1" 2>/dev/null || true)"
  printf '%s' "${n:-0}"
}

# Fake AF_UNIX socket file for the isolation-fallback.sh tmux condition: the
# bind() file persists after the helper exits, and [ -S ] sees a socket.
mksocket() { # <path>
  python3 -c "import socket; s=socket.socket(socket.AF_UNIX); s.bind('$1')" 2>/dev/null
}

# Fake isolation runner that always exits 97 (isolation could not start) and
# counts its invocations in $FAKE_RUNNER_COUNT.
write_runner_97() { # <path>
  cat > "$1" <<'SH'
#!/usr/bin/env bash
printf 'runner\n' >> "$FAKE_RUNNER_COUNT"
while [ "$#" -gt 0 ]; do
  case "$1" in --) shift; break ;; *) shift ;; esac
done
exit 97
SH
  chmod +x "$1"
}

# Repo-shaped fixture whose isolation entry consults a CONTROLLED
# isolation-fallback.sh: the wrapper forwards to the REAL condition logic
# with fake paths fed through the test seam (FAKE_COMM / FAKE_TMUX /
# FAKE_BUS). Production paths never read these variables; the wrapper only
# exists inside the fixture.
mk_iso_fixture() { # <dir>
  mkdir -p "$1/hooks/tests" "$1/scripts"
  ln -s "$REPO_ROOT/scripts/lib" "$1/scripts/lib"
  ln -s "$REPO_ROOT/src" "$1/src"
  ln -s "$REPO_ROOT/hooks/tests/lib" "$1/hooks/tests/lib"
  cp "$LIB" "$1/hooks/tests/lib.sh"
  cp "$ENTRY" "$1/hooks/tests/isolate-entry.sh"
  cat > "$1/hooks/tests/isolation-fallback.sh" <<'SH'
#!/usr/bin/env bash
. "${ISO_FB_REAL:?}"
isolation_fallback_ok "${FAKE_COMM:?}" "${FAKE_TMUX:?}" "${FAKE_BUS:?}"
SH
}

# Node fixture: a copy of isolate-self.js with the same controlled fallback
# next to it (the module resolves the fallback via its own directory) and the
# shared verifier linked in.
mk_node_fixture() { # <dir>
  mkdir -p "$1/hooks/tests" "$1/hooks/tests/lib"
  cp "$NODE_MODULE" "$1/hooks/tests/isolate-self.js"
  ln -s "$REPO_ROOT/hooks/tests/lib/iso-verified.sh" "$1/hooks/tests/lib/iso-verified.sh"
  cat > "$1/hooks/tests/isolation-fallback.sh" <<'SH'
#!/usr/bin/env bash
. "${ISO_FB_REAL:?}"
isolation_fallback_ok "${FAKE_COMM:?}" "${FAKE_TMUX:?}" "${FAKE_BUS:?}"
SH
}

write_runner() { # <path> <isolated:1|0>
  if [ "$2" = "1" ]; then
    cat > "$1" <<'SH'
#!/usr/bin/env bash
printf 'runner\n' >> "$FAKE_RUNNER_COUNT"
while [ "$#" -gt 0 ]; do
  case "$1" in --) shift; break ;; *) shift ;; esac
done
# Emulate scripts/isolated-run.sh's inner env: marker file + token + an
# outer PID namespace that differs from this namespace, not just the flag.
_iso_fake_dir="$(dirname "$FAKE_RUNNER_COUNT")"
printf 'fake-iso-token\n' > "$_iso_fake_dir/fake-iso-marker"
AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$_iso_fake_dir/fake-iso-marker" \
  AUTOPILOT_ISO_TOKEN=fake-iso-token AUTOPILOT_ISO_OUTER_PIDNS='pidns:[999999]' \
  exec "$@"
SH
  else
    cat > "$1" <<'SH'
#!/usr/bin/env bash
printf 'runner\n' >> "$FAKE_RUNNER_COUNT"
while [ "$#" -gt 0 ]; do
  case "$1" in --) shift; break ;; *) shift ;; esac
done
exec "$@"
SH
  fi
  chmod +x "$1"
}

# --- 1. not isolated: re-exec once, only once (bash) -------------------------
FAKE_RUNNER="$TEST_TMP/fake-runner.sh"
write_runner "$FAKE_RUNNER" 1
FAKE_ONCE="$TEST_TMP/fake-once.test.sh"
cat > "$FAKE_ONCE" <<'SH'
#!/usr/bin/env bash
printf 'start\n' >> "$FAKE_START_COUNT"
. "$FAKE_LIB"
if [ "${AUTOPILOT_ISOLATED:-}" = "1" ]; then
  printf 'inside-isolation\n'
  exit 0
fi
printf 'outside-isolation-FAIL\n' >&2
exit 3
SH
chmod +x "$FAKE_ONCE"
START_COUNT="$TEST_TMP/once-starts"
RUNNER_COUNT="$TEST_TMP/once-runners"
: > "$START_COUNT"
: > "$RUNNER_COUNT"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$LIB" FAKE_START_COUNT="$START_COUNT" FAKE_RUNNER_COUNT="$RUNNER_COUNT" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$FAKE_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "bash re-exec under isolation exits 0"
assert_contains "$OUT" "inside-isolation" "bash test runs inside isolation"
assert_eq "$(count_lines "$START_COUNT")" "2" "bash test starts once + one re-exec (no loop)"
assert_eq "$(count_lines "$RUNNER_COUNT")" "1" "isolation runner called exactly once"

# guard: if re-exec already happened but isolation still did not take, do not
# loop; a non-dangerous test continues with one explanatory line. The
# fixture's CONTROLLED fallback approves the run, so the case answers the same
# on a real host and inside the engine sandbox (the real isolation-fallback.sh
# would fail closed with 97 on a host, which is covered by case 4 (i)).
BROKEN_RUNNER="$TEST_TMP/broken-runner.sh"
write_runner "$BROKEN_RUNNER" 0
BROKEN_START="$TEST_TMP/broken-starts"
BROKEN_RUNNER_COUNT="$TEST_TMP/broken-runners"
: > "$BROKEN_START"
: > "$BROKEN_RUNNER_COUNT"
FB_BROKEN="$TEST_TMP/fb-broken"
mk_iso_fixture "$FB_BROKEN"
FB_IN_BROKEN="$TEST_TMP/fb-inputs-broken"
mkdir -p "$FB_IN_BROKEN/tmux-empty"
printf 'bwrap\n' > "$FB_IN_BROKEN/comm"
BROKEN_ONCE="$TEST_TMP/fake-broken.test.sh"
cat > "$BROKEN_ONCE" <<'SH'
#!/usr/bin/env bash
printf 'start\n' >> "$FAKE_START_COUNT"
. "$FAKE_LIB"
printf 'ran-once\n'
exit 0
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$FB_BROKEN/hooks/tests/lib.sh" FAKE_START_COUNT="$BROKEN_START" FAKE_RUNNER_COUNT="$BROKEN_RUNNER_COUNT" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_BROKEN/comm" \
  FAKE_TMUX="$FB_IN_BROKEN/tmux-empty" FAKE_BUS="$FB_IN_BROKEN/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$BROKEN_RUNNER" \
  bash "$BROKEN_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "broken isolation re-exec does not loop"
assert_eq "$(count_lines "$BROKEN_RUNNER_COUNT")" "1" "broken runner invoked once only"
assert_eq "$(count_lines "$BROKEN_START")" "2" "broken isolation starts twice at most"
assert_contains "$OUT" "running without isolation" "broken isolation prints one explanation"
assert_contains "$OUT" "ran-once" "non-dangerous test still runs after broken isolation"

# --- 1b. no run-marker residue: repo root and TMPDIR stay clean ---------------
# The run-marker directory lives under TMPDIR (bound --rw into the runner) and
# is reaped when the entry returns; a leftover autopilot-test-iso-run-* dir in
# the repo root would turn every test of a copied repo red. Before/after
# counts keep the check independent of pre-existing trees.
count_run_dirs() { # <dir> -> number of autopilot-test-iso-run-* entries
  find "$1" -maxdepth 1 -name 'autopilot-test-iso-run-*' 2>/dev/null | wc -l
}
RESIDUE_ROOT_BEFORE="$(count_run_dirs "$REPO_ROOT")"
RESIDUE_TMP_BEFORE="$(count_run_dirs "${TMPDIR:-/tmp}")"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$LIB" FAKE_START_COUNT="$START_COUNT" FAKE_RUNNER_COUNT="$RUNNER_COUNT" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$FAKE_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "residue control: the fake test still runs under isolation"
assert_eq "$(count_run_dirs "$REPO_ROOT")" "$RESIDUE_ROOT_BEFORE" "repo root keeps no run-marker dir after the entry ran"
assert_eq "$(count_run_dirs "${TMPDIR:-/tmp}")" "$RESIDUE_TMP_BEFORE" "TMPDIR keeps no run-marker dir after the entry ran"

# --- 2. failure exit code and output propagate unchanged ---------------------
FAIL_TEST="$TEST_TMP/fake-fail.test.sh"
cat > "$FAIL_TEST" <<'SH'
#!/usr/bin/env bash
. "$FAKE_LIB"
printf 'out-before-failure\n'
printf 'err-before-failure\n' >&2
exit 7
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$LIB" FAKE_RUNNER_COUNT="$RUNNER_COUNT" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$FAIL_TEST" 2>&1)"; RC=$?
assert_exit_code "$RC" 7 "failing test exit code propagates through re-exec"
assert_contains "$OUT" "out-before-failure" "failing test stdout preserved"
assert_contains "$OUT" "err-before-failure" "failing test stderr preserved"

# --- 3. reverse verification: remove re-exec block -> assertion goes red -----
# A copied lib.sh lives in a repo-shaped fixture so it can finish initialising
# after the block is removed. No signal code runs in this control.
REV="$TEST_TMP/rev-fixture"
mkdir -p "$REV/hooks/tests" "$REV/scripts"
ln -s "$REPO_ROOT/scripts/lib" "$REV/scripts/lib"
ln -s "$REPO_ROOT/src" "$REV/src"
cp "$LIB" "$REV/hooks/tests/lib.sh"
cp "$ENTRY" "$REV/hooks/tests/isolate-entry.sh"
ln -s "$REPO_ROOT/hooks/tests/lib" "$REV/hooks/tests/lib"
cp "$FAKE_RUNNER" "$REV/scripts/isolated-run.sh"
REV_START="$TEST_TMP/rev-starts"
REV_RUNNER_COUNT="$TEST_TMP/rev-runners"
: > "$REV_START"
: > "$REV_RUNNER_COUNT"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$REV/hooks/tests/lib.sh" FAKE_START_COUNT="$REV_START" \
  FAKE_RUNNER_COUNT="$REV_RUNNER_COUNT" AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$FAKE_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "reverse-control baseline runs isolated"
assert_contains "$OUT" "inside-isolation" "reverse-control baseline sees isolation"
assert_not_contains "$OUT" "running without isolation" "reverse-control baseline is isolated (no no-isolation note)"
sed '/^# isolation-self-re-exec-begin$/,/^# isolation-self-re-exec-end$/d' \
  "$ENTRY" > "$REV/hooks/tests/lib-noreexec.sh"
if cmp -s "$ENTRY" "$REV/hooks/tests/lib-noreexec.sh"; then
  fail "reverse-control mutant did not change lib.sh (anchor drifted)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
REV_START_M="$TEST_TMP/rev-starts-mutant"
REV_RUNNER_M="$TEST_TMP/rev-runners-mutant"
: > "$REV_START_M"
: > "$REV_RUNNER_M"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$REV/hooks/tests/lib-noreexec.sh" FAKE_START_COUNT="$REV_START_M" \
  FAKE_RUNNER_COUNT="$REV_RUNNER_M" AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$FAKE_ONCE" 2>&1)"; RC=$?
case "$RC" in
  0) fail "reverse control: without the re-exec block the isolation assertion still passed (rc 0)" ;;
  *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
esac
assert_contains "$OUT" "outside-isolation-FAIL" "reverse control: assertion is red without re-exec"
assert_not_contains "$OUT" "inside-isolation" "reverse control: no isolation reached"
assert_eq "$(count_lines "$REV_RUNNER_M")" "0" "reverse control never calls the isolation runner"
assert_eq "$(count_lines "$REV_START_M")" "1" "reverse control starts only once (no re-exec)"

# --- 4. exit 97: isolation-fallback.sh decides (bash entry) ------------------
# (i) 97 and NOT inside the engine sandbox: the test fails closed with 97, the
# body never runs, and the runner is never invoked a second time.
FAKE_BIN_ENV="PATH=$FAKE_BIN:$PATH"
R97="$TEST_TMP/fake-runner-97.sh"
FAKE_RUNNER_COUNT="$TEST_TMP/r97-runners"
: > "$FAKE_RUNNER_COUNT"
write_runner_97 "$R97"
FB_NOSANDBOX="$TEST_TMP/fb97-nosandbox"
mk_iso_fixture "$FB_NOSANDBOX"
FB_IN_NOSANDBOX="$TEST_TMP/fb-inputs-nosandbox"
mkdir -p "$FB_IN_NOSANDBOX"
printf 'init\n' > "$FB_IN_NOSANDBOX/comm"
DANGER_TEST="$TEST_TMP/fake-danger.test.sh"
DANGER_SENTINEL="$TEST_TMP/danger-ran"
cat > "$DANGER_TEST" <<'SH'
#!/usr/bin/env bash
unused_signal='kill -TERM -1'
. "$FAKE_LIB"
printf 'ran-dangerously\n' > "$FAKE_SENTINEL"
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$FB_NOSANDBOX/hooks/tests/lib.sh" FAKE_SENTINEL="$DANGER_SENTINEL" \
  FAKE_RUNNER_COUNT="$FAKE_RUNNER_COUNT" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$R97" \
  bash "$DANGER_TEST" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "97 + not sandbox: test fails closed with 97"
assert_contains "$OUT" "隔離起不來，這支測試不在主機上直接跑" "97 + not sandbox: prints the fail-closed line"
assert_contains "$OUT" "pid 1 comm is init, not bwrap" "97 + not sandbox: fallback reason printed"
assert_file_absent "$DANGER_SENTINEL" "97 + not sandbox: test body never ran"
assert_eq "$(count_lines "$FAKE_RUNNER_COUNT")" "1" "97 + not sandbox: runner called exactly once (no rerun)"

# (iii) 97 and ALL three engine-sandbox conditions hold: the test runs without
# the isolation layer, exactly as the fallback promises.
FB_SANDBOX="$TEST_TMP/fb97-sandbox"
mk_iso_fixture "$FB_SANDBOX"
FB_IN_SANDBOX="$TEST_TMP/fb-inputs-sandbox"
mkdir -p "$FB_IN_SANDBOX/tmux-empty"
printf 'bwrap\n' > "$FB_IN_SANDBOX/comm"
NORMAL_TEST="$TEST_TMP/fake-normal.test.sh"
NORMAL_SENTINEL="$TEST_TMP/normal-ran"
cat > "$NORMAL_TEST" <<'SH'
#!/usr/bin/env bash
. "$FAKE_LIB"
printf 'ran-normally\n'
printf 'ran\n' > "$FAKE_SENTINEL"
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$FB_SANDBOX/hooks/tests/lib.sh" FAKE_SENTINEL="$NORMAL_SENTINEL" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$R97" \
  bash "$NORMAL_TEST" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "97 + engine sandbox: test still runs"
assert_contains "$OUT" "already inside the engine sandbox" "97 + engine sandbox: prints the sandbox note"
assert_contains "$OUT" "ran-normally" "97 + engine sandbox: test body ran"
assert_file_exists "$NORMAL_SENTINEL" "97 + engine sandbox: test side effect landed"

# Engine sandbox + a signal/tmux-shaped test: the danger scan still SKIPs it
# even though the fallback approved the run.
TMUX_TEST="$TEST_TMP/fake-tmux.test.sh"
TMUX_SENTINEL="$TEST_TMP/tmux-ran"
cat > "$TMUX_TEST" <<'SH'
#!/usr/bin/env bash
unused_tmux='tmux kill-server'
. "$FAKE_LIB"
printf 'ran-tmux\n' > "$FAKE_SENTINEL"
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$FB_SANDBOX/hooks/tests/lib.sh" FAKE_SENTINEL="$TMUX_SENTINEL" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$R97" \
  bash "$TMUX_TEST" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "97 + engine sandbox: signal test exits with skip convention"
assert_contains "$OUT" "SKIP [" "97 + engine sandbox: signal test prints skip line"
assert_file_absent "$TMUX_SENTINEL" "97 + engine sandbox: signal test body never ran"

# --- 4b. the three conditions, fed fake paths (real isolation-fallback.sh) ---
FBC="$TEST_TMP/fb-conditions"
mkdir -p "$FBC"
printf 'bwrap\n' > "$FBC/comm-bwrap"
printf 'systemd\n' > "$FBC/comm-init"
: > "$FBC/bus"
# The fake tmux-socket dir lives under /dev/shm: AF_UNIX bind paths are capped
# at 108 bytes and this worktree's TEST_TMP can exceed that.
FB_TMUX_DIR="$(mktemp -d /dev/shm/fb-tmux-XXXXXX 2>/dev/null || true)"
[ -n "$FB_TMUX_DIR" ] || FB_TMUX_DIR="$FBC/tmux-socket"
mksocket "$FB_TMUX_DIR/default"
bash "$FB" "$FBC/comm-bwrap" "$FBC/no-such-tmux" "$FBC/no-such-bus" 2>/dev/null; RC=$?
assert_exit_code "$RC" 0 "fallback: pid1 bwrap + no tmux socket + no bus holds (executable form)"
bash "$FB" "$FBC/comm-init" "$FBC/no-such-tmux" "$FBC/no-such-bus" 2>/dev/null; RC=$?
assert_exit_code "$RC" 1 "fallback: pid 1 not bwrap -> red"
if [ -S "$FB_TMUX_DIR/default" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  bash "$FB" "$FBC/comm-bwrap" "$FB_TMUX_DIR" "$FBC/no-such-bus" 2>/dev/null; RC=$?
  assert_exit_code "$RC" 1 "fallback: tmux socket present -> red"
  bash "$FB" "$FBC/comm-bwrap" "$FBC/no-such-tmux" "$FBC/bus" 2>/dev/null; RC=$?
  assert_exit_code "$RC" 1 "fallback: session bus present -> red"
  ( . "$FB" && isolation_fallback_ok "$FBC/comm-bwrap" "$FBC/no-such-tmux" "$FBC/no-such-bus" ) 2>/dev/null; RC=$?
  assert_exit_code "$RC" 0 "fallback: sourced form answers the same question"
  # Production paths never read environment variables: hostile values plus
  # good arguments still answer from the arguments alone.
  env AUTOPILOT_ISO_FALLBACK_COMM=/nonexistent AUTOPILOT_ISO_FALLBACK_TMUX_DIR=/nonexistent \
    AUTOPILOT_ISO_FALLBACK_BUS=/nonexistent \
    bash "$FB" "$FBC/comm-bwrap" "$FBC/no-such-tmux" "$FBC/no-such-bus" 2>/dev/null; RC=$?
  assert_exit_code "$RC" 0 "fallback: environment variables never override the real paths"
else
  fail "fixture: could not create a fake AF_UNIX socket under $FB_TMUX_DIR"
fi

# --- 4c. the test's own exit 97 runs exactly once (run-marker contract) ------
# The fixture's fallback would APPROVE a host run; the run marker written by
# the inner side must short-circuit before it, so the code passes through and
# the body never runs a second time.
FB_MARKER="$TEST_TMP/fb97-marker"
mk_iso_fixture "$FB_MARKER"
FB_IN_MARKER="$TEST_TMP/fb-inputs-marker"
mkdir -p "$FB_IN_MARKER"
printf 'bwrap\n' > "$FB_IN_MARKER/comm"
MARKER97_SH="$TEST_TMP/fake-exit97.test.sh"
MARKER_START="$TEST_TMP/marker-starts"
MARKER_RUNNERS="$TEST_TMP/marker-runners"
: > "$MARKER_START"
: > "$MARKER_RUNNERS"
cat > "$MARKER97_SH" <<'SH'
#!/usr/bin/env bash
printf 'start\n' >> "$FAKE_START_COUNT"
. "$FAKE_LIB"
printf 'inner-ran\n' >> "$FAKE_START_COUNT"
exit 97
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_LIB="$FB_MARKER/hooks/tests/lib.sh" FAKE_START_COUNT="$MARKER_START" \
  FAKE_RUNNER_COUNT="$MARKER_RUNNERS" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_MARKER/comm" \
  FAKE_TMUX="$FB_IN_MARKER/no-such-tmux" FAKE_BUS="$FB_IN_MARKER/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$MARKER97_SH" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "own 97: passes through unchanged"
assert_eq "$(count_lines "$MARKER_RUNNERS")" "1" "own 97: runner called exactly once"
assert_eq "$(grep -c '^start$' "$MARKER_START")" "2" "own 97: outer + inner start, never a second run"
assert_eq "$(grep -c '^inner-ran$' "$MARKER_START")" "1" "own 97: the inner body ran exactly once"
assert_not_contains "$OUT" "隔離起不來" "own 97: not misread as isolation failure"
assert_not_contains "$OUT" "running without isolation" "own 97: never reruns the test unisolated"

# --- 5. node module: re-exec once, loop guard, and exit 97 skip --------------
NODE_ONCE="$TEST_TMP/fake-node-once.test.js"
cat > "$NODE_ONCE" <<'JS'
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_START_COUNT, 'start\n');
require(process.env.FAKE_MODULE);
if (process.env.AUTOPILOT_ISOLATED !== '1') { process.stderr.write('outside-node\n'); process.exit(3); }
fs.writeFileSync(process.env.FAKE_DONE, 'inside\n');
JS
NODE_START="$TEST_TMP/node-starts"
NODE_RUNNERS="$TEST_TMP/node-runners"
NODE_DONE="$TEST_TMP/node-done"
: > "$NODE_START"
: > "$NODE_RUNNERS"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE="$NODE_MODULE" FAKE_START_COUNT="$NODE_START" \
  FAKE_RUNNER_COUNT="$NODE_RUNNERS" FAKE_DONE="$NODE_DONE" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  node "$NODE_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "node re-exec under isolation exits 0"
assert_eq "$(count_lines "$NODE_START")" "2" "node test starts once + one re-exec"
assert_eq "$(count_lines "$NODE_RUNNERS")" "1" "node isolation runner called exactly once"
assert_file_exists "$NODE_DONE" "node test ran inside isolation"

NODE_START_B="$TEST_TMP/node-starts-broken"
NODE_RUNNERS_B="$TEST_TMP/node-runners-broken"
NODE_DONE_B="$TEST_TMP/node-done-broken"
NFIX_NOSANDBOX="$TEST_TMP/nfix-nosandbox"
mk_node_fixture "$NFIX_NOSANDBOX"
: > "$NODE_START_B"
: > "$NODE_RUNNERS_B"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE="$NFIX_NOSANDBOX/hooks/tests/isolate-self.js" FAKE_START_COUNT="$NODE_START_B" \
  FAKE_RUNNER_COUNT="$NODE_RUNNERS_B" FAKE_DONE="$NODE_DONE_B" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$BROKEN_RUNNER" \
  node "$NODE_ONCE" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "node loop guard fails closed with 97 instead of recursing"
assert_eq "$(count_lines "$NODE_RUNNERS_B")" "1" "node broken runner invoked once only"
assert_contains "$OUT" "SKIP [" "node loop guard prints skip line"
assert_file_absent "$NODE_DONE_B" "node loop guard never runs signal code unisolated"

# Node entry, exit 97: the fixture's controlled fallback decides.
# (i) 97 and NOT the engine sandbox: fail closed with 97, body never runs.
NODE97="$TEST_TMP/fake-node-97.test.js"
NODE_SENTINEL="$TEST_TMP/node-danger-ran"
cat > "$NODE97" <<'JS'
'use strict';
require(process.env.FAKE_MODULE_NFIX);
require('node:fs').writeFileSync(process.env.FAKE_SENTINEL, 'ran\n');
JS
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE_NFIX="$NFIX_NOSANDBOX/hooks/tests/isolate-self.js" FAKE_SENTINEL="$NODE_SENTINEL" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$R97" \
  node "$NODE97" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "node: 97 + not sandbox fails closed with 97"
assert_contains "$OUT" "隔離起不來，這支測試不在主機上直接跑" "node: 97 + not sandbox prints the fail-closed line"
assert_file_absent "$NODE_SENTINEL" "node: 97 + not sandbox body never ran"

# (iii) 97 and all three conditions: the node test runs without the layer.
NFIX_SANDBOX="$TEST_TMP/nfix-sandbox"
mk_node_fixture "$NFIX_SANDBOX"
NODE97C="$TEST_TMP/fake-node-sandbox.test.js"
NODE_DONE_C="$TEST_TMP/node-sandbox-done"
rm -f "$NODE_DONE_C"
cat > "$NODE97C" <<'JS'
'use strict';
require(process.env.FAKE_MODULE_NFIX);
require('node:fs').writeFileSync(process.env.FAKE_DONE, 'ran\n');
JS
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE_NFIX="$NFIX_SANDBOX/hooks/tests/isolate-self.js" FAKE_DONE="$NODE_DONE_C" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$R97" \
  node "$NODE97C" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "node: 97 + engine sandbox runs the test"
assert_contains "$OUT" "already inside the engine sandbox" "node: 97 + engine sandbox prints the note"
assert_file_exists "$NODE_DONE_C" "node: 97 + engine sandbox body ran"

# The unverified second entry must consult the same controlled fallback.
NODE_REENTRY_APPROVED="$TEST_TMP/node-reentry-approved"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED HOME="$ORIG_HOME" \
  AUTOPILOT_ISO_SELF_REEXEC=1 FAKE_MODULE_NFIX="$NFIX_SANDBOX/hooks/tests/isolate-self.js" \
  FAKE_DONE="$NODE_REENTRY_APPROVED" ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  node "$NODE97C" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "node unverified re-entry: approved fallback exits 0"
assert_file_exists "$NODE_REENTRY_APPROVED" "node unverified re-entry: approved fallback runs body"

NODE_REENTRY_DENIED="$TEST_TMP/node-reentry-denied"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED HOME="$ORIG_HOME" \
  AUTOPILOT_ISO_SELF_REEXEC=1 FAKE_MODULE_NFIX="$NFIX_NOSANDBOX/hooks/tests/isolate-self.js" \
  FAKE_SENTINEL="$NODE_REENTRY_DENIED" ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  node "$NODE97" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "node unverified re-entry: denied fallback exits 97"
assert_file_absent "$NODE_REENTRY_DENIED" "node unverified re-entry: denied fallback never runs body"

# Negative control: revert only the copied module's second-entry branch to
# unconditional skip; the same approval contract must then fail.
NODE_REENTRY_MUTANT="$TEST_TMP/nfix-reentry-mutant"
mk_node_fixture "$NODE_REENTRY_MUTANT"
node - "$NODE_REENTRY_MUTANT/hooks/tests/isolate-self.js" <<'JS'
const fs = require('node:fs');
const file = process.argv[2];
const src = fs.readFileSync(file, 'utf8');
const start = src.indexOf('      // Second entry (AUTOPILOT_ISO_SELF_REEXEC=1)');
const end = src.indexOf('\n    }\n  }\n}', start);
if (start < 0 || end < 0) process.exit(1);
fs.writeFileSync(file, src.slice(0, start) + "      skip(file, 'negative control');" + src.slice(end));
JS
NODE_REENTRY_MUTANT_DONE="$TEST_TMP/node-reentry-mutant-done"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED HOME="$ORIG_HOME" \
  AUTOPILOT_ISO_SELF_REEXEC=1 FAKE_MODULE_NFIX="$NODE_REENTRY_MUTANT/hooks/tests/isolate-self.js" \
  FAKE_DONE="$NODE_REENTRY_MUTANT_DONE" ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  node "$NODE97C" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "negative control: unconditional skip rejects approved re-entry"
if [ "$RC" -eq 0 ] && [ -f "$NODE_REENTRY_MUTANT_DONE" ]; then NC_RC=0; else NC_RC=1; fi
assert_exit_code "$NC_RC" 1 "negative control: approved body contract turns red"

# (iv) the test's own exit 97 passes through via the run marker, run once.
NFIX_MARKER="$TEST_TMP/nfix-marker"
mk_node_fixture "$NFIX_MARKER"
NODE97M="$TEST_TMP/fake-node-marker.test.js"
NODE_START_M="$TEST_TMP/node-marker-starts"
NODE_RUNNERS_M="$TEST_TMP/node-marker-runners"
: > "$NODE_RUNNERS_M"
NODE_DONE_M="$TEST_TMP/node-marker-done"
: > "$NODE_START_M"
rm -f "$NODE_DONE_M"
cat > "$NODE97M" <<'JS'
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_START_COUNT, 'start\n');
require(process.env.FAKE_MODULE_NFIX);
fs.writeFileSync(process.env.FAKE_DONE, 'ran\n');
process.exit(97);
JS
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE_NFIX="$NFIX_MARKER/hooks/tests/isolate-self.js" \
  FAKE_START_COUNT="$NODE_START_M" FAKE_DONE="$NODE_DONE_M" \
  FAKE_RUNNER_COUNT="$NODE_RUNNERS_M" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_MARKER/comm" \
  FAKE_TMUX="$FB_IN_MARKER/no-such-tmux" FAKE_BUS="$FB_IN_MARKER/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  node "$NODE97M" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "node: own 97 passes through unchanged"
assert_eq "$(count_lines "$NODE_START_M")" "2" "node: own 97 starts outer + inner only"
assert_eq "$(count_lines "$NODE_RUNNERS_M")" "1" "node: own 97 runner called exactly once"
assert_file_exists "$NODE_DONE_M" "node: own 97 inner body ran"
assert_not_contains "$OUT" "隔離起不來" "node: own 97 not misread as isolation failure"

# --- 6. real isolation (only where bwrap can create a namespace) -------------
timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" bash "$RUNNER" --workdir "$REPO_ROOT" -- true >/dev/null 2>&1
PROBE_RC=$?
if [ "$PROBE_RC" -eq 97 ]; then
  echo "SKIP [isolate-self] real bwrap isolation unavailable (exit 97); decoy signal case skipped"
else
  timeout -k 1 3 sleep 30 &
  DECOY_PID=$!
  REAL_INNER="$TEST_TMP/real-inner.test.sh"
  cat > "$REAL_INNER" <<'SH'
#!/usr/bin/env bash
. "$FAKE_LIB"
if [ "${AUTOPILOT_ISOLATED:-}" != "1" ]; then printf 'NOT-ISOLATED\n' >&2; exit 9; fi
[ -n "${AUTOPILOT_ISO_MARKER:-}" ] || { printf 'NO-MARKER\n' >&2; exit 9; }
[ -f "$AUTOPILOT_ISO_MARKER" ] || { printf 'NO-MARKER-FILE\n' >&2; exit 9; }
[ "$(cat "$AUTOPILOT_ISO_MARKER" 2>/dev/null || true)" = "${AUTOPILOT_ISO_TOKEN:-}" ] \
  || { printf 'BAD-MARKER\n' >&2; exit 9; }
[ -n "${AUTOPILOT_ISO_OUTER_PIDNS:-}" ] || { printf 'NO-OUTER-NS\n' >&2; exit 9; }
cur_ns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
[ -n "$cur_ns" ] && [ "$cur_ns" != "$AUTOPILOT_ISO_OUTER_PIDNS" ] \
  || { printf 'SAME-PIDNS\n' >&2; exit 9; }
printf 'confirmed-isolated\n'
kill -s TERM -- -1 2>/dev/null || true
kill -s TERM -1 2>/dev/null || true
printf 'signals-attempted\n'
SH
  chmod +x "$REAL_INNER"
  OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
    -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" FAKE_LIB="$LIB" \
    bash "$REAL_INNER" 2>&1)"; RC=$?
  assert_contains "$OUT" "confirmed-isolated" "real isolation: child confirmed isolation before signalling"
  assert_not_contains "$OUT" "NOT-ISOLATED" "real isolation: child never signals outside isolation"
  assert_not_contains "$OUT" "BAD-MARKER" "real isolation: marker token verified"
  assert_not_contains "$OUT" "SAME-PIDNS" "real isolation: PID namespace changed"
  case "$RC" in
    0|143) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
    *) fail "real isolation: signal child exited $RC (expected 0 or 143)" ;;
  esac
  if [ -r "/proc/$DECOY_PID/stat" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "real isolation: outer decoy process $DECOY_PID did not survive -1 / group-1 TERM"
  fi
  wait "$DECOY_PID" 2>/dev/null || true
fi

# --- 7. stale AUTOPILOT_ISOLATED=1 + fake marker must re-enter isolation -----
# Outside isolation, AUTOPILOT_ISOLATED=1 with a fake marker path is not proof
# of isolation: lib.sh must clear the stale env and re-exec once. The fake
# test records the env it saw; only the marker file is consulted, never a
# signal.
STALE_MARKER="$TEST_TMP/no-such-marker"
STALE_FILE_MARKER="$TEST_TMP/stale-marker"
printf 'stale-token\n' > "$STALE_FILE_MARKER"
STALE_TEST="$TEST_TMP/fake-stale.test.sh"
cat > "$STALE_TEST" <<'SH'
#!/usr/bin/env bash
printf 'start\n' >> "$FAKE_START_COUNT"
. "$FAKE_LIB"
# Distinguish the stale outer env (TOKEN=stale-token) from the runner's
# inner env (TOKEN=fake-iso-token): only the latter proves the re-exec.
if [ "${AUTOPILOT_ISO_TOKEN:-}" = "fake-iso-token" ]; then
  printf 'runner-env\n'
elif [ "${AUTOPILOT_ISO_TOKEN:-}" = "stale-token" ] || [ "${AUTOPILOT_ISO_TOKEN:-}" = "wrong-token" ]; then
  printf 'stale-env-leaked\n'
else
  printf 'no-iso-env\n'
fi
SH
STALE_START="$TEST_TMP/stale-starts"
STALE_RUNNERS="$TEST_TMP/stale-runners"
: > "$STALE_START"
: > "$STALE_RUNNERS"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC -u AUTOPILOT_TEST_ISO_RUNNER \
  HOME="$ORIG_HOME" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_MARKER" AUTOPILOT_ISO_TOKEN=stale-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_LIB="$LIB" FAKE_START_COUNT="$STALE_START" FAKE_RUNNER_COUNT="$STALE_RUNNERS" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$STALE_TEST" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "stale AUTOPILOT_ISOLATED=1 re-enters isolation and exits 0"
assert_eq "$(count_lines "$STALE_RUNNERS")" "1" "stale flag triggers exactly one re-exec"
assert_eq "$(count_lines "$STALE_START")" "2" "stale flag starts twice at most (outer + one re-exec)"
assert_contains "$OUT" "runner-env" "stale iso env is cleared and runner env entered"

# Same stale-flag case, but the marker file holds the WRONG token: still not
# isolated, so it must re-exec exactly once and clear the env.
STALE_WRONG="$TEST_TMP/fake-stale-wrong.test.sh"
sed 's/stale-token/wrong-token/' "$STALE_TEST" > "$STALE_WRONG"
STALE_W_START="$TEST_TMP/stale-wrong-starts"
STALE_W_RUNNERS="$TEST_TMP/stale-wrong-runners"
: > "$STALE_W_START"
: > "$STALE_W_RUNNERS"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC -u AUTOPILOT_TEST_ISO_RUNNER \
  HOME="$ORIG_HOME" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_FILE_MARKER" AUTOPILOT_ISO_TOKEN=wrong-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_LIB="$LIB" FAKE_START_COUNT="$STALE_W_START" FAKE_RUNNER_COUNT="$STALE_W_RUNNERS" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$STALE_WRONG" 2>&1)"; RC=$?
assert_eq "$(count_lines "$STALE_W_RUNNERS")" "1" "marker token mismatch triggers exactly one re-exec"
assert_contains "$OUT" "runner-env" "marker token mismatch clears the stale iso env"

# Node entry: a stale flag with a fake marker path must re-exec via
# isolate-self.js and run inside the fake runner; the stale env is dropped.
NODE_STALE="$TEST_TMP/fake-node-stale.test.js"
cat > "$NODE_STALE" <<'JS'
'use strict';
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_START_COUNT, 'start\n');
require(process.env.FAKE_MODULE);
if (process.env.AUTOPILOT_ISO_TOKEN !== 'fake-iso-token') {
  process.stderr.write('stale-env-leaked-node\n');
  process.exit(3);
}
fs.writeFileSync(process.env.FAKE_DONE, 'inside-node\n');
JS
NODE_STALE_START="$TEST_TMP/node-stale-starts"
NODE_STALE_RUNNERS="$TEST_TMP/node-stale-runners"
NODE_STALE_DONE="$TEST_TMP/node-stale-done"
: > "$NODE_STALE_START"
: > "$NODE_STALE_RUNNERS"
rm -f "$NODE_STALE_DONE"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC -u AUTOPILOT_TEST_ISO_RUNNER \
  HOME="$ORIG_HOME" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_MARKER" AUTOPILOT_ISO_TOKEN=stale-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_MODULE="$NODE_MODULE" FAKE_START_COUNT="$NODE_STALE_START" \
  FAKE_RUNNER_COUNT="$NODE_STALE_RUNNERS" FAKE_DONE="$NODE_STALE_DONE" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  node "$NODE_STALE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "node stale flag re-enters isolation and exits 0"
assert_eq "$(count_lines "$NODE_STALE_RUNNERS")" "1" "node stale flag triggers exactly one re-exec"
assert_file_exists "$NODE_STALE_DONE" "node stale flag ran inside isolation"
assert_not_contains "$OUT" "stale-env-leaked-node" "node stale flag env cleared before re-exec"

# Node exemption: a `// isolation-exempt:` line in the first 40 lines opts
# the test out, and the runner is never called.
NODE_EXEMPT="$TEST_TMP/fake-node-exempt.test.js"
cat > "$NODE_EXEMPT" <<'JS'
// isolation-exempt: exemption marker syntax case (no re-exec expected)
'use strict';
const fs = require('node:fs');
require(process.env.FAKE_MODULE);
fs.writeFileSync(process.env.FAKE_DONE, 'exempt\n');
JS
NODE_EX_START="$TEST_TMP/node-exempt-starts"
NODE_EX_RUNNERS="$TEST_TMP/node-exempt-runners"
NODE_EX_DONE="$TEST_TMP/node-exempt-done"
: > "$NODE_EX_START"
: > "$NODE_EX_RUNNERS"
rm -f "$NODE_EX_DONE"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  FAKE_MODULE="$NODE_MODULE" FAKE_START_COUNT="$NODE_EX_START" \
  FAKE_RUNNER_COUNT="$NODE_EX_RUNNERS" FAKE_DONE="$NODE_EX_DONE" \
  AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  node "$NODE_EXEMPT" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "// isolation-exempt node test exits 0"
assert_eq "$(count_lines "$NODE_EX_RUNNERS")" "0" "// isolation-exempt node test never calls the runner"
assert_file_exists "$NODE_EX_DONE" "// isolation-exempt node test body ran directly"

# Stale iso flags + exit-97 launcher: a signal-shaped fake test on a real host
# fails closed with 97, never runs on the host. The real runner exits 97
# because FAKE_BIN's fake bwrap exits 1; the stale flag + fake marker must not
# suppress the re-exec attempt, and the (not-a-sandbox) fallback decides.
STALE97_SH="$TEST_TMP/fake-stale-97.test.sh"
STALE97_SH_SENTINEL="$TEST_TMP/stale-97-sh-ran"
cat > "$STALE97_SH" <<'SH'
#!/usr/bin/env bash
unused_signal='kill -TERM -1'
. "$FAKE_LIB"
printf 'ran\n' > "$FAKE_SENTINEL"
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC -u AUTOPILOT_TEST_ISO_RUNNER \
  HOME="$ORIG_HOME" "$FAKE_BIN_ENV" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_MARKER" AUTOPILOT_ISO_TOKEN=stale-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_LIB="$FB_NOSANDBOX/hooks/tests/lib.sh" FAKE_SENTINEL="$STALE97_SH_SENTINEL" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  bash "$STALE97_SH" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "stale flag + exit 97: shell signal-shaped test fails closed with 97"
assert_eq "$(printf '%s\n' "$OUT" | grep -c '隔離起不來' || true)" "1" "stale flag + exit 97: exactly one fail-closed line"
assert_file_absent "$STALE97_SH_SENTINEL" "stale flag + exit 97: shell test body never ran"

STALE97_NODE="$TEST_TMP/fake-stale-97.test.js"
STALE97_NODE_SENTINEL="$TEST_TMP/stale-97-node-ran"
cat > "$STALE97_NODE" <<'JS'
'use strict';
// would-be signal call, kept as a string: process.kill(-1, 'SIGTERM')
require(process.env.FAKE_MODULE_NFIX);
require('node:fs').writeFileSync(process.env.FAKE_SENTINEL, 'ran\n');
JS
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC \
  HOME="$ORIG_HOME" "$FAKE_BIN_ENV" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_MARKER" AUTOPILOT_ISO_TOKEN=stale-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_MODULE_NFIX="$NFIX_NOSANDBOX/hooks/tests/isolate-self.js" FAKE_SENTINEL="$STALE97_NODE_SENTINEL" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_NOSANDBOX/comm" \
  FAKE_TMUX="$FB_IN_NOSANDBOX/no-such-tmux" FAKE_BUS="$FB_IN_NOSANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$RUNNER" \
  node "$STALE97_NODE" 2>&1)"; RC=$?
assert_exit_code "$RC" 97 "stale flag + exit 97: node signal-shaped test fails closed with 97"
assert_eq "$(printf '%s\n' "$OUT" | grep -c '隔離起不來' || true)" "1" "stale flag + exit 97: node prints exactly one fail-closed line"
assert_file_absent "$STALE97_NODE_SENTINEL" "stale flag + exit 97: node test body never ran"

# --- 8. reverse verification: flag-only trust makes the stale case red -------
# Revert the isolate-entry.sh re-exec guard to the old AUTOPILOT_ISOLATED check
# AND drop the verification + flag-clearing block that precedes it. With the verifier
# linked in, verification alone would clear the stale env and the flag-only
# guard would then re-exec, so the mutant must remove both halves; only then
# does the stale-flag fake test skip the re-exec, keep the stale env, and
# print stale-env-leaked (exit 0) — i.e. the case above goes red.
REV2="$TEST_TMP/rev2-fixture"
mkdir -p "$REV2/hooks/tests" "$REV2/scripts"
ln -s "$REPO_ROOT/scripts/lib" "$REV2/scripts/lib"
ln -s "$REPO_ROOT/src" "$REV2/src"
cp "$LIB" "$REV2/hooks/tests/lib.sh"
cp "$ENTRY" "$REV2/hooks/tests/isolate-entry.sh"
ln -s "$REPO_ROOT/hooks/tests/lib" "$REV2/hooks/tests/lib"
cp "$FAKE_RUNNER" "$REV2/scripts/isolated-run.sh"
python3 - "$REV2/hooks/tests/isolate-entry.sh" <<'PY'
import re, sys
p = sys.argv[1]
s = open(p).read()
# Drop the verification + flag-clear block (from the verifier path up to the
# unset of the scratch variable) and force __iso_verified=0 in its place.
pat = re.compile(
    r'^__iso_verify_script=.*?\n'
    r'^(?:.*\n)*?'
    r'^unset __iso_verify_script\n',
    re.M,
)
s2, n = pat.subn('__iso_verified=0\n', s, count=1)
assert n == 1, 'anchor for verification/flag-clear block missing'
assert 'unset AUTOPILOT_ISOLATED' not in s2, 'mutant still clears iso flags'
s = s2
old = 'if [ "$__iso_verified" -ne 1 ] && [ "${#BASH_SOURCE[@]}" -gt 1 ]; then'
new = 'if [ "${AUTOPILOT_ISOLATED:-}" != "1" ] && [ "${#BASH_SOURCE[@]}" -gt 1 ]; then'
assert old in s, 'anchor for flag-only revert missing'
open(p, 'w').write(s.replace(old, new, 1))
PY
REV2_START="$TEST_TMP/rev2-starts"
REV2_RUNNERS="$TEST_TMP/rev2-runners"
: > "$REV2_START"
: > "$REV2_RUNNERS"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISO_SELF_REEXEC -u AUTOPILOT_TEST_ISO_RUNNER \
  HOME="$ORIG_HOME" \
  AUTOPILOT_ISOLATED=1 AUTOPILOT_ISO_MARKER="$STALE_MARKER" AUTOPILOT_ISO_TOKEN=stale-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[424242]' \
  FAKE_LIB="$REV2/hooks/tests/lib.sh" FAKE_START_COUNT="$REV2_START" \
  FAKE_RUNNER_COUNT="$REV2_RUNNERS" AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
  bash "$STALE_TEST" 2>&1)"; RC=$?
assert_eq "$(count_lines "$REV2_RUNNERS")" "0" "reverse control: flag-only lib.sh never re-execs on a stale flag"
assert_contains "$OUT" "stale-env-leaked" "reverse control: flag-only trust leaves stale env (case goes red)"
assert_not_contains "$OUT" "runner-env" "reverse control: no runner env under flag-only trust"

# --- 9. verified isolation: TMPDIR=/tmp + nested-bwrap probe -----------------
# Inside verified isolation the bash and node entries must set TMPDIR=/tmp
# (before test temp dirs are allocated) and, only when the switch is unset,
# set AUTOPILOT_NONCLAUDE_HOME_DENY=0 when a nested bwrap cannot start. A
# caller-set value is kept; unverified runs touch neither variable. Fake
# bwrap executables in the test's own temp dir, first on PATH, control the
# probe outcome. The fake runner supplies verified isolation (marker file +
# token + different PID namespace), so the checks run with or without real
# bwrap on the host.
ISO_BIN="$TEST_TMP/iso-bwrap-bin"
mkdir -p "$ISO_BIN"
write_fake_bwrap() { # <name> <exit-code when --ro-bind present>
  mkdir -p "$ISO_BIN/$1"
  # Simulate real bwrap: without --ro-bind / / the sandbox rootfs is empty,
  # so `true` cannot be found and the probe fails even when a nested
  # sandbox can start. A fake that succeeds unconditionally would mask a
  # probe that forgets the bind.
  cat > "$ISO_BIN/$1/bwrap" <<SH
#!/bin/sh
for a in "\$@"; do [ "\$a" = "--ro-bind" ] && exit $2; done
exit 1
SH
  chmod +x "$ISO_BIN/$1/bwrap"
}
write_fake_bwrap bad 1
write_fake_bwrap good 0
ISO_BASH="$TEST_TMP/fake-iso-env.test.sh"
cat > "$ISO_BASH" <<'SH'
#!/usr/bin/env bash
. "$FAKE_LIB"
printf 'TMPDIR=%s\n' "${__TEST_ORIG_TMPDIR-__unset__}"
printf 'DENY=%s\n' "${AUTOPILOT_NONCLAUDE_HOME_DENY-__unset__}"
SH
ISO_NODE="$TEST_TMP/fake-iso-env.test.js"
cat > "$ISO_NODE" <<'JS'
'use strict';
require(process.env.FAKE_MODULE);
process.stdout.write(`TMPDIR=${process.env.TMPDIR ?? '__unset__'}\n`);
process.stdout.write(`DENY=${process.env.AUTOPILOT_NONCLAUDE_HOME_DENY ?? '__unset__'}\n`);
JS
# Unverified node runs skip via the entry point unless the test is exempt;
# the exempt variant lets applyIsolatedEnv run (and stay a no-op).
ISO_NODE_EXEMPT="$TEST_TMP/fake-iso-env-unverified.test.js"
cat > "$ISO_NODE_EXEMPT" <<'JS'
// isolation-exempt: iso-env unverified case observes untouched env (no re-exec expected)
'use strict';
require(process.env.FAKE_MODULE);
process.stdout.write(`TMPDIR=${process.env.TMPDIR ?? '__unset__'}\n`);
process.stdout.write(`DENY=${process.env.AUTOPILOT_NONCLAUDE_HOME_DENY ?? '__unset__'}\n`);
JS
run_iso_bash() { # <bindir> <env...> -- extra env for the outer process
  local bindir="$1"; shift
  timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
    -u AUTOPILOT_TEST_ISO_RUNNER -u AUTOPILOT_NONCLAUDE_HOME_DENY \
    HOME="$ORIG_HOME" PATH="$bindir:$PATH" \
    FAKE_LIB="$LIB" AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
    FAKE_RUNNER_COUNT="$TEST_TMP/iso-env-runners" "$@" \
    bash "$ISO_BASH" 2>&1
}
run_iso_node() { # <bindir> <env...>
  local bindir="$1"; shift
  timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
    -u AUTOPILOT_TEST_ISO_RUNNER -u AUTOPILOT_NONCLAUDE_HOME_DENY \
    HOME="$ORIG_HOME" PATH="$bindir:$PATH" \
    FAKE_MODULE="$NODE_MODULE" AUTOPILOT_TEST_ISO_RUNNER="$FAKE_RUNNER" \
    FAKE_RUNNER_COUNT="$TEST_TMP/iso-env-runners" "$@" \
    node "$ISO_NODE" 2>&1
}
# (a) verified, probe fails, switch unset -> TMPDIR=/tmp, DENY=0 (bash + node).
OUT="$(run_iso_bash "$ISO_BIN/bad" TMPDIR="$TEST_TMP/outer-tmp")"; RC=$?
assert_exit_code "$RC" 0 "iso-env bash verified+probe-fail exits 0"
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env bash verified sets TMPDIR=/tmp"
assert_contains "$OUT" 'DENY=0' "iso-env bash verified+probe-fail sets DENY=0"
OUT="$(run_iso_node "$ISO_BIN/bad" TMPDIR="$TEST_TMP/outer-tmp")"; RC=$?
assert_exit_code "$RC" 0 "iso-env node verified+probe-fail exits 0"
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env node verified sets TMPDIR=/tmp"
assert_contains "$OUT" 'DENY=0' "iso-env node verified+probe-fail sets DENY=0"
# probe succeeds -> switch left unset (bash + node). The arg-checking fake
# returns 1 unless the probe passes --ro-bind / /, so reverting either
# probe to `bwrap --unshare-pid true` makes these two cases go red.
OUT="$(run_iso_bash "$ISO_BIN/good" TMPDIR="$TEST_TMP/outer-tmp")"; RC=$?
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env bash verified+probe-ok keeps TMPDIR=/tmp"
assert_contains "$OUT" 'DENY=__unset__' "iso-env bash verified+probe-ok leaves DENY unset"
OUT="$(run_iso_node "$ISO_BIN/good" TMPDIR="$TEST_TMP/outer-tmp")"; RC=$?
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env node verified+probe-ok keeps TMPDIR=/tmp"
assert_contains "$OUT" 'DENY=__unset__' "iso-env node verified+probe-ok leaves DENY unset"
# (b) verified, switch already 1 -> kept (bash + node).
OUT="$(run_iso_bash "$ISO_BIN/bad" TMPDIR="$TEST_TMP/outer-tmp" AUTOPILOT_NONCLAUDE_HOME_DENY=1)"; RC=$?
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env bash verified keeps TMPDIR=/tmp with preset DENY=1"
assert_contains "$OUT" 'DENY=1' "iso-env bash verified keeps preset DENY=1"
OUT="$(run_iso_node "$ISO_BIN/bad" TMPDIR="$TEST_TMP/outer-tmp" AUTOPILOT_NONCLAUDE_HOME_DENY=1)"; RC=$?
assert_contains "$OUT" 'TMPDIR=/tmp' "iso-env node verified keeps TMPDIR=/tmp with preset DENY=1"
assert_contains "$OUT" 'DENY=1' "iso-env node verified keeps preset DENY=1"
# (c) unverified -> both variables keep outer values (bash + node). The bash
# case uses the broken runner and the fixture's CONTROLLED fallback (the real
# isolation-fallback.sh would fail closed with 97 on a host), so lib.sh falls
# through and runs the body without isolation in BOTH environments; the node
# case uses the exempt variant so the module does not skip before
# applyIsolatedEnv.
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER -u AUTOPILOT_NONCLAUDE_HOME_DENY \
  HOME="$ORIG_HOME" PATH="$ISO_BIN/bad:$PATH" TMPDIR="$TEST_TMP/outer-tmp" \
  FAKE_LIB="$FB_SANDBOX/hooks/tests/lib.sh" \
  ISO_FB_REAL="$FB" FAKE_COMM="$FB_IN_SANDBOX/comm" \
  FAKE_TMUX="$FB_IN_SANDBOX/tmux-empty" FAKE_BUS="$FB_IN_SANDBOX/no-such-bus" \
  AUTOPILOT_TEST_ISO_RUNNER="$BROKEN_RUNNER" \
  bash "$ISO_BASH" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "iso-env bash unverified exits 0"
assert_contains "$OUT" "TMPDIR=$TEST_TMP/outer-tmp" "iso-env bash unverified keeps TMPDIR"
assert_contains "$OUT" 'DENY=__unset__' "iso-env bash unverified keeps DENY unset"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER -u AUTOPILOT_NONCLAUDE_HOME_DENY \
  HOME="$ORIG_HOME" PATH="$ISO_BIN/bad:$PATH" TMPDIR="$TEST_TMP/outer-tmp" \
  FAKE_MODULE="$NODE_MODULE" \
  node "$ISO_NODE_EXEMPT" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "iso-env node unverified exits 0"
assert_contains "$OUT" "TMPDIR=$TEST_TMP/outer-tmp" "iso-env node unverified keeps TMPDIR"
assert_contains "$OUT" 'DENY=__unset__' "iso-env node unverified keeps DENY unset"

# --- 10. repo-external probe: the entry carries the script itself in ---------
# A test's entry script can sit outside the workdir the isolation points at
# (a probe under $TMPDIR next to the repo). The namespace starts with a
# private /tmp and empty homes, so without help the inner run dies with
# "No such file". (a) With a recording fake runner: the entry must hand the
# runner exactly that ONE file read-only (--ro <probe>, never the directory
# holding it — that may be the home) with $0 and the arguments intact, and the
# probe must run to completion. A mutant of isolate-entry.sh with the carry
# block removed records no --ro: the assertions above go red. (b) With the
# real runner where namespaces work, the probe runs inside isolation and the
# sibling next to it stays invisible; where isolation cannot start, the case
# records the approved fallback run instead.
ISO_PROBE_FIXTURE="$TEST_TMP/iso-probe-fixture"
mk_iso_fixture "$ISO_PROBE_FIXTURE"
ISO_PROBE_DIR_A="$(mktemp -d "$TEST_TMP/iso-probe-outer-XXXXXX")"
ISO_A_PROBE="$ISO_PROBE_DIR_A/probe.sh"
printf 'sibling\n' > "$ISO_PROBE_DIR_A/sibling.txt"
ISO_A_SENTINEL="$TEST_TMP/iso-probe-a-ran"
ISO_A_LOG="$TEST_TMP/iso-probe-a-args"
: > "$ISO_A_LOG"
ISO_A_RUNNER="$TEST_TMP/iso-probe-rec-runner.sh"
cat > "$ISO_A_RUNNER" <<'SH'
#!/usr/bin/env bash
{ for a in "$@"; do printf '%s\n' "$a"; done; } >> "$ISO_PROBE_RUNNER_LOG"
while [ "$#" -gt 0 ]; do
  case "$1" in --) shift; break ;; *) shift ;; esac
done
# Emulate the runner's inner env (marker file + token + a PID namespace that
# differs from the recorded outer one), so the inner run is VERIFIED and the
# fixture's controlled fallback is never consulted.
_iso_fake_dir="$(dirname "$ISO_PROBE_RUNNER_LOG")"
printf 'fake-iso-token\n' > "$_iso_fake_dir/fake-iso-marker"
AUTOPILOT_ISOLATED=1 \
  AUTOPILOT_ISO_MARKER="$_iso_fake_dir/fake-iso-marker" \
  AUTOPILOT_ISO_TOKEN=fake-iso-token \
  AUTOPILOT_ISO_OUTER_PIDNS='pidns:[999999]' \
  exec "$@"
SH
chmod +x "$ISO_A_RUNNER"
cat > "$ISO_A_PROBE" <<'SH'
#!/usr/bin/env bash
. "$ISO_PROBE_LIB"
printf 'probe-ran\n' > "$ISO_PROBE_SENTINEL"
SH
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  ISO_PROBE_LIB="$ISO_PROBE_FIXTURE/hooks/tests/lib.sh" \
  ISO_PROBE_SENTINEL="$ISO_A_SENTINEL" ISO_PROBE_RUNNER_LOG="$ISO_A_LOG" \
  AUTOPILOT_TEST_ISO_RUNNER="$ISO_A_RUNNER" \
  bash "$ISO_A_PROBE" arg1 arg2 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "repo-external probe re-exec exits 0"
assert_file_exists "$ISO_A_SENTINEL" "repo-external probe runs to completion under the runner"
assert_eq "$(grep -cx -- '--ro' "$ISO_A_LOG")" "1" "repo-external probe: exactly one --ro reaches the runner"
assert_eq "$(grep -A1 '^--ro$' "$ISO_A_LOG" | sed -n 2p)" "$ISO_A_PROBE" "repo-external probe: the --ro path is the probe file itself"
assert_eq "$(grep -cx -- "$ISO_PROBE_DIR_A" "$ISO_A_LOG")" "0" "repo-external probe: the directory holding it is never handed over"
assert_eq "$(grep -cx -- 'arg1' "$ISO_A_LOG")" "1" "repo-external probe: the arguments pass through the re-exec unchanged"
# Negative control: remove the carry block; the runner then records no --ro
# and the assertions above go red.
ISO_PROBE_FIXTURE_MUT="$TEST_TMP/iso-probe-fixture-mutant"
mk_iso_fixture "$ISO_PROBE_FIXTURE_MUT"
sed '/^[[:space:]]*# iso-probe-carry-begin$/,/^[[:space:]]*# iso-probe-carry-end$/d' "$ENTRY" \
  > "$ISO_PROBE_FIXTURE_MUT/hooks/tests/isolate-entry.sh"
if cmp -s "$ENTRY" "$ISO_PROBE_FIXTURE_MUT/hooks/tests/isolate-entry.sh"; then
  fail "repo-external probe: carry-block mutant did not change isolate-entry.sh (anchor drifted)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
ISO_A_LOG_M="$TEST_TMP/iso-probe-a-args-mutant"
ISO_A_SENTINEL_M="$TEST_TMP/iso-probe-a-ran-mutant"
: > "$ISO_A_LOG_M"
rm -f "$ISO_A_SENTINEL_M"
OUT="$(timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
  -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
  ISO_PROBE_LIB="$ISO_PROBE_FIXTURE_MUT/hooks/tests/lib.sh" \
  ISO_PROBE_SENTINEL="$ISO_A_SENTINEL_M" ISO_PROBE_RUNNER_LOG="$ISO_A_LOG_M" \
  AUTOPILOT_TEST_ISO_RUNNER="$ISO_A_RUNNER" \
  bash "$ISO_A_PROBE" 2>&1)"; RC=$?
assert_exit_code "$RC" 0 "carry-block mutant: the probe still runs (the runner sees the host filesystem)"
assert_eq "$(grep -cx -- '--ro' "$ISO_A_LOG_M")" "0" "negative control: without the carry block no --ro reaches the runner (the case above is red)"
# (b) real runner: the probe enters isolation and only that one file is there.
ISO_B_DIR="$(mktemp -d /tmp/autopilot-iso-probe-XXXXXX 2>/dev/null || true)"
[ -n "$ISO_B_DIR" ] || ISO_B_DIR="$(mktemp -d /dev/shm/autopilot-iso-probe-XXXXXX 2>/dev/null || true)"
if [ -z "$ISO_B_DIR" ]; then
  echo "SKIP [isolate-self] case 10b: no writable dir outside the repo (/tmp, /dev/shm); real-runner probe case skipped"
else
  timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
    -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" bash "$RUNNER" --workdir "$REPO_ROOT" -- true >/dev/null 2>"$TEST_TMP/iso-probe-b-runner.err"
  ISO_B_RUNNER_RC=$?
  if [ "$ISO_B_RUNNER_RC" -eq 97 ]; then
    rm -rf -- "$ISO_B_DIR"
    echo "SKIP [isolate-self] case 10b: real bwrap isolation unavailable (exit 97); repo-external probe case skipped; runner said: $(tr '\n' ' ' < "$TEST_TMP/iso-probe-b-runner.err")"
  else
    ISO_B_PROBE="$ISO_B_DIR/probe.sh"
    ISO_B_SIBLING="$ISO_B_DIR/sibling.txt"
    printf 'sibling\n' > "$ISO_B_SIBLING"
    cat > "$ISO_B_PROBE" <<'SH'
#!/usr/bin/env bash
. "$ISO_B_LIB"
printf 'probe-ran\n'
if [ "${AUTOPILOT_ISOLATED:-}" = "1" ]; then
  if [ -e "$ISO_B_SIBLING" ]; then
    printf 'sibling-visible\n'
  else
    printf 'sibling-hidden\n'
  fi
else
  printf 'ran-unisolated\n'
fi
SH
    ISO_B_OUT="$TEST_TMP/iso-probe-b.out"
    ISO_B_ERR="$TEST_TMP/iso-probe-b.err"
    timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
      -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
      ISO_B_LIB="$LIB" ISO_B_SIBLING="$ISO_B_SIBLING" \
      AUTOPILOT_TEST_ISO_RUNNER="$RUNNER" \
      bash "$ISO_B_PROBE" >"$ISO_B_OUT" 2>"$ISO_B_ERR"; RC=$?
    assert_exit_code "$RC" 0 "repo-external probe under the real runner exits 0"
    if grep -qx 'probe-ran' "$ISO_B_OUT"; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    else
      fail "repo-external probe runs to completion under the real runner"
    fi
    # A fallback without isolation proves nothing about sibling visibility.
    if grep -qx 'sibling-hidden' "$ISO_B_OUT"; then
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    elif grep -qx 'ran-unisolated' "$ISO_B_OUT"; then
      echo "SKIP [isolate-self] case 10b: probe ran unisolated (approved engine-sandbox fallback); sibling visibility not tested"
    else
      fail "repo-external probe: the sibling next to it is visible inside isolation"
    fi
    if [ "$RC" -ne 0 ] || ! grep -qx 'probe-ran' "$ISO_B_OUT" ||
       { ! grep -qx 'sibling-hidden' "$ISO_B_OUT" && ! grep -qx 'ran-unisolated' "$ISO_B_OUT"; }; then
      printf 'repo-external probe stdout (rc=%s):\n' "$RC" >&2
      cat "$ISO_B_OUT" >&2
      printf 'repo-external probe stderr:\n' >&2
      cat "$ISO_B_ERR" >&2
    fi
    if ! grep -qx 'ran-unisolated' "$ISO_B_OUT"; then
      ISO_B_CONTROL_OUT="$TEST_TMP/iso-probe-b-control.out"
      ISO_B_CONTROL_ERR="$TEST_TMP/iso-probe-b-control.err"
      timeout -k 5 30 env -u AUTOPILOT_ISOLATED -u AUTOPILOT_ISO_SELF_REEXEC \
        -u AUTOPILOT_TEST_ISO_RUNNER HOME="$ORIG_HOME" \
        ISO_B_LIB="$LIB" ISO_B_SIBLING="$ISO_B_SIBLING" \
        bash "$RUNNER" --workdir "$REPO_ROOT" --ro "$ISO_B_PROBE" --ro "$ISO_B_SIBLING" -- \
        bash "$ISO_B_PROBE" >"$ISO_B_CONTROL_OUT" 2>"$ISO_B_CONTROL_ERR"; ISO_B_CONTROL_RC=$?
      assert_exit_code "$ISO_B_CONTROL_RC" 0 "repo-external probe negative control exits 0"
      if grep -qx 'probe-ran' "$ISO_B_CONTROL_OUT" &&
         grep -qx 'sibling-visible' "$ISO_B_CONTROL_OUT" &&
         ! grep -qx 'sibling-hidden' "$ISO_B_CONTROL_OUT"; then
        __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
      else
        fail "repo-external probe negative control: explicitly exposed sibling must be visible"
      fi
      if [ "$ISO_B_CONTROL_RC" -ne 0 ] || ! grep -qx 'probe-ran' "$ISO_B_CONTROL_OUT" ||
         ! grep -qx 'sibling-visible' "$ISO_B_CONTROL_OUT" || grep -qx 'sibling-hidden' "$ISO_B_CONTROL_OUT"; then
        printf 'repo-external probe negative control stdout (rc=%s):\n' "$ISO_B_CONTROL_RC" >&2
        cat "$ISO_B_CONTROL_OUT" >&2
        printf 'repo-external probe negative control stderr:\n' >&2
        cat "$ISO_B_CONTROL_ERR" >&2
      fi
    fi
    rm -rf -- "$ISO_B_DIR"
  fi
fi

finalize_test
