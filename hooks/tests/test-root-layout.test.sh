#!/usr/bin/env bash
# test-root-layout.test.sh — every test-produced directory lives under the
# recognised test root ${TMPDIR:-/tmp}/autopilot-tests-<uid>/ (0700); a run
# only deletes its own run dir, and only when the path is verified to sit
# strictly under the root.
#
# Negative control (case 4): the "under the root" check is removed from a
# mutated copy of rm_run_tmp and the outside-root deletion then succeeds —
# proving the guard, not the sandbox, is what protects other directories.
# The mutation is exercised against fake dirs only; nothing outside the
# test root is ever created for deletion by the positive cases.
. "$(dirname "$0")/lib.sh"

# Reaper cases (8-11) drive suite_residue_reap directly.
. "$REPO_ROOT/scripts/lib/worktree-reap.sh"
. "$REPO_ROOT/scripts/lib/prune-tmp-residue.sh"
. "$REPO_ROOT/hooks/tests/lib/suite-residue-reap.sh"

# ── Case 1: TEST_TMP sits under the test root when the root is writable ──
# (On a host whose TMPDIR/base is read-only the root cannot be created and
# __test_alloc_tmp falls back to the big-scratch/repo roots; the guard cases
# below still hold because rm_run_tmp refuses anything outside the root.)
if [ -d "$(autopilot_test_root)" ]; then
  assert_contains "$TEST_TMP" "$(autopilot_test_root)/" "case1: TEST_TMP is under the test root"
  ROOT_MODE="$(stat -c '%a' "$(autopilot_test_root)")"
  assert_eq "$ROOT_MODE" "700" "case1: test root is 0700"
else
  echo "SKIP case1: test root not writable on this host ($(autopilot_test_root))" >&2
fi
assert_eq "$TEST_ROOT" "$(autopilot_test_root)" "case1: TEST_ROOT matches autopilot_test_root"
assert_eq "$TEST_RUN" "$TEST_TMP" "case1: TEST_RUN is this run's dir"

# ── Case 2: cleanup deletes only this run; a sibling run survives ──
# When the shared test root is writable, the runs come from alloc_run_tmp.
# When it is not (read-only host /tmp), re-pin AUTOPILOT_TEST_ROOT to a
# sandbox dir inside TEST_TMP's parent and allocate there instead — the
# guard under test is the same.
if [ ! -d "$(autopilot_test_root)" ]; then
  AUTOPILOT_TEST_ROOT="$(mktemp -d "$(dirname "$TEST_TMP")/fake-root-XXXXXX" 2>/dev/null || true)"
  [ -n "$AUTOPILOT_TEST_ROOT" ] || AUTOPILOT_TEST_ROOT=""
fi
if [ -n "${AUTOPILOT_TEST_ROOT:-}" ]; then
  SIBLING="$(alloc_run_tmp sibling 2>/dev/null || true)"
  OWN="$(alloc_run_tmp own 2>/dev/null || true)"
  if [ -n "$SIBLING" ] && [ -n "$OWN" ]; then
    assert_contains "$OWN" "$(autopilot_test_root)/" "case2: own run is under the root"
    rm_run_tmp "$OWN" 2>/dev/null || fail "case2: rm_run_tmp refuses its own run dir"
    assert_file_absent "$OWN" "case2: own run dir deleted"
    assert_file_exists "$SIBLING" "case2: sibling run survives cleanup of own run"
    rm_run_tmp "$SIBLING" 2>/dev/null || fail "case2: cannot clean sibling"
  else
    echo "SKIP case2: alloc_run_tmp failed" >&2
  fi
else
  echo "SKIP case2: no writable sandbox root" >&2
fi

# ── Case 3: paths outside the root are refused ──
# Probe sits NEXT TO the root (parent of the root), never inside it: lib.sh
# re-points TMPDIR under TEST_TMP, so a bare mktemp lands inside the root
# and would legitimately be deleted.
OUTSIDE="$(mktemp -d "$(dirname "$(autopilot_test_root)")/outside-run-probe-XXXXXX" 2>/dev/null || true)"
if [ -n "$OUTSIDE" ] && [ -d "$OUTSIDE" ]; then
  if rm_run_tmp "$OUTSIDE" 2>/dev/null; then
    fail "case3: rm_run_tmp deleted a path outside the test root: $OUTSIDE"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  assert_file_exists "$OUTSIDE" "case3: outside dir still exists after refusal"
  rm -rf "$OUTSIDE"
else
  echo "SKIP case3: no writable /tmp for outside probe" >&2
fi
if rm_run_tmp "$(autopilot_test_root)" 2>/dev/null; then
  fail "case3: rm_run_tmp deleted the test root itself"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# ── Case 4: negative control — drop the under-root check, deletion goes through ──
# Build a sandbox copy of rm_run_tmp with the `case "$real" in "$base"/*` guard
# replaced by an unconditional pass, then run it against a fake dir inside a
# fake root. With the guard, rm_run_tmp refuses; without it, it deletes.
FAKE_ROOT="$(mktemp -d "$(dirname "$(autopilot_test_root)")/fake-root-XXXXXX" 2>/dev/null || true)"
FAKE_OUTSIDE="$(mktemp -d "$(dirname "$(autopilot_test_root)")/outside-XXXXXX" 2>/dev/null || true)"
if [ -n "$FAKE_ROOT" ] && [ -n "$FAKE_OUTSIDE" ]; then
  rm_run_tmp "$FAKE_OUTSIDE" 2>/dev/null && fail "case4: guarded rm_run_tmp deleted outside dir" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  # Save the real bindings before rebinding to the fake root / mutated helper.
  __SAVED_TEST_ROOT="$AUTOPILOT_TEST_ROOT"
  sed -n '/^rm_run_tmp()/,/^}/p' "$REPO_ROOT/hooks/tests/lib.sh" > "$TEST_TMP/rm_run_tmp_orig.sh" || fail "case4: cannot extract rm_run_tmp"
  # Mutated variant: no under-root case guard.
  MUT="$TEST_TMP/rm_run_tmp_mut.sh"
  sed -n '/^rm_run_tmp()/,/^}/p' "$REPO_ROOT/hooks/tests/lib.sh" > "$MUT" || fail "case4: cannot extract rm_run_tmp"
  sed -i '/case "$real" in/,/esac/d' "$MUT"
  grep -q 'refusing to delete outside' "$MUT" && fail "case4: mutation did not remove the guard"
  # Re-bind the pinned root to the fake root, then source the mutated helper.
  AUTOPILOT_TEST_ROOT="$FAKE_ROOT" . "$MUT"
  if rm_run_tmp "$FAKE_OUTSIDE" 2>/dev/null; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) # expected: unguarded deletes
  else
    fail "case4: mutated (unguarded) rm_run_tmp refused — negative control is vacuous"
  fi
  assert_file_absent "$FAKE_OUTSIDE" "case4: unguarded variant deleted the outside dir (guard was load-bearing)"
  rm -rf "$FAKE_ROOT" 2>/dev/null || true
  # Restore both mutated bindings: the pinned root and the guarded rm_run_tmp,
  # so finalize_test / EXIT cleanup still targets the real root.
  AUTOPILOT_TEST_ROOT="$__SAVED_TEST_ROOT"
  unset -f rm_run_tmp
  . "$TEST_TMP/rm_run_tmp_orig.sh"
  unset __SAVED_TEST_ROOT
else
  echo "SKIP case4: cannot allocate outside probe under root parent" >&2
fi

# ── Case 5: TEST_SHORT_TMP stays socket-bindable at TMPDIR lengths 28 and 45 ──
# A socket under $TEST_SHORT_TMP must bind (sun_path <= 108) whatever the
# caller's TMPDIR length. Re-sourcing lib.sh with a synthetic TMPDIR re-runs
# its allocation, so each length gets a fresh subshell that binds a real
# unix socket. Both lengths push "test root + /run-apt-XXXXXX" past the
# 40-char budget, so TEST_SHORT_TMP must take the short-base fallback, not
# the long root. Without the length guard the 45-char run binds under the
# long root and fails EINVAL (negative control: remove the guard and this
# case goes red).
# Record every mktemp'd base dir so the trl-* dirs under /dev/shm are
# deleted at the end of this case, using only the recorded full paths.
__TRL_BASES=()
__trl_cleanup_base() {
  [ -n "${1:-}" ] || return 0
  # Only ever delete a recorded mktemp base directly under /dev/shm.
  case "$1" in /dev/shm/trl-*) ;; *) return 0 ;; esac
  [ ! -L "$1" ] && [ -d "$1" ] || return 0
  rm -rf -- "$1"
}
for __SHORT_LEN in 28 45; do
  __SHORT_TMPDIR="$(mktemp -d /dev/shm/trl-short-XXXXXX 2>/dev/null || true)"
  __SHORT_TMPDIR="${__SHORT_TMPDIR:-}"
  __TRL_BASES+=("$__SHORT_TMPDIR")
  if [ -n "$__SHORT_TMPDIR" ]; then
    __SHORT_PAD_LEN=$(( __SHORT_LEN - ${#__SHORT_TMPDIR} ))
    if [ "$__SHORT_PAD_LEN" -lt 0 ]; then
      echo "SKIP case5 len=$__SHORT_LEN: /dev/shm base already longer than $__SHORT_LEN" >&2
      rmdir "$__SHORT_TMPDIR" 2>/dev/null || true
      continue
    fi
    __SHORT_PAD=""
    while [ "${#__SHORT_PAD}" -lt "$__SHORT_PAD_LEN" ]; do __SHORT_PAD="${__SHORT_PAD}x"; done
    __SHORT_TMPDIR="${__SHORT_TMPDIR}/${__SHORT_PAD}"
    mkdir -p "$__SHORT_TMPDIR" || { echo "SKIP case5 len=$__SHORT_LEN: cannot pad TMPDIR" >&2; continue; }
    # Subshell: re-source lib.sh under the synthetic TMPDIR (its EXIT trap
    # cleans only its own allocations), then bind a socket.
    (
      TMPDIR="$__SHORT_TMPDIR" . "$REPO_ROOT/hooks/tests/lib.sh"
      [ -n "${TEST_SHORT_TMP:-}" ] || { echo "case5 len=$__SHORT_LEN: TEST_SHORT_TMP empty" >&2; exit 1; }
      case "$TEST_SHORT_TMP" in
        */autopilot-tests-*) echo "case5 len=$__SHORT_LEN: TEST_SHORT_TMP under long root: $TEST_SHORT_TMP" >&2; exit 1 ;;
      esac
      node -e '
        const net = require("net");
        const s = net.createServer();
        s.on("error", (e) => { console.error("bind failed: " + e.code + " " + process.argv[1]); process.exit(1); });
        s.listen(process.argv[1], () => { console.log("bound " + process.argv[1]); s.close(); });
      ' "$TEST_SHORT_TMP/test-root-layout-probe.sock"
    ) >"$TEST_TMP/case5-$__SHORT_LEN.log" 2>&1
    __SHORT_RC=$?
    if [ "$__SHORT_RC" -ne 0 ]; then
      cat "$TEST_TMP/case5-$__SHORT_LEN.log" >&2
      fail "case5: TEST_SHORT_TMP socket bind failed at TMPDIR length $__SHORT_LEN (rc=$__SHORT_RC)"
    else
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    fi
    # The subshell's fallback dir is already gone (case6 proves it); the
    # padded TMPDIR itself is empty again, so the recorded base can go.
    rmdir "$__SHORT_TMPDIR" 2>/dev/null || true
  else
    echo "SKIP case5 len=$__SHORT_LEN: no writable /dev/shm" >&2
  fi
done
for __trl_base in "${__TRL_BASES[@]:-}"; do __trl_cleanup_base "$__trl_base"; done
__TRL_BASES=()

# ── Case 6: the short-base fallback dir is cleaned on normal exit ──
# When the test root is too long, TEST_SHORT_TMP is a mktemp dir under the
# short base, outside the test root. cleanup_test_tmp must delete exactly
# that recorded path (not via rm_run_tmp, which refuses outside-root paths).
# Prove it in a subshell whose TMPDIR is forced long enough to take the
# fallback: the dir must be gone after the subshell exits.
__FB_TMPDIR="$(mktemp -d /dev/shm/trl-fb-XXXXXX 2>/dev/null || true)"
__FB_BASE="$__FB_TMPDIR"
if [ -n "$__FB_TMPDIR" ]; then
  __FB_PAD_LEN=$(( 45 - ${#__FB_TMPDIR} ))
  if [ "$__FB_PAD_LEN" -lt 0 ]; then
    echo "SKIP case6: /dev/shm base already longer than 45" >&2
    rmdir "$__FB_TMPDIR" 2>/dev/null || true
  else
    __FB_PAD=""
    while [ "${#__FB_PAD}" -lt "$__FB_PAD_LEN" ]; do __FB_PAD="${__FB_PAD}x"; done
    __FB_TMPDIR="${__FB_TMPDIR}/${__FB_PAD}"
    mkdir -p "$__FB_TMPDIR" || echo "SKIP case6: cannot pad TMPDIR" >&2
    # Subshell records the fallback path OUTSIDE its own TEST_TMP (the EXIT
    # trap deletes that), then exits; cleanup_test_tmp must delete the dir.
    ( TMPDIR="$__FB_TMPDIR" . "$REPO_ROOT/hooks/tests/lib.sh"
      printf '%s' "$TEST_SHORT_TMP" > "$__FB_TMPDIR/fallback-path" )
    __FB_RC=$?
    if [ "$__FB_RC" -ne 0 ]; then
      fail "case6: subshell sourcing lib.sh under a long TMPDIR failed (rc=$__FB_RC)"
    elif [ ! -f "$__FB_TMPDIR/fallback-path" ]; then
      fail "case6: subshell did not record TEST_SHORT_TMP"
    else
      __FB_PATH="$(cat "$__FB_TMPDIR/fallback-path")"
      if [ -z "$__FB_PATH" ]; then
        fail "case6: recorded TEST_SHORT_TMP is empty"
      fi
      case "$__FB_PATH" in
        */autopilot-tests-*) fail "case6: long TMPDIR did not take the short-base fallback (got $__FB_PATH)" ;;
        *) ;;
      esac
      assert_file_absent "$__FB_PATH" "case6: short-base fallback dir removed on normal exit"
    fi
    rm -f "$__FB_TMPDIR/fallback-path"
    rmdir "$__FB_TMPDIR" 2>/dev/null || true
  fi
else
  echo "SKIP case6: no writable /dev/shm" >&2
fi
__trl_cleanup_base "$__FB_BASE"

# ── Case 7: rm_run_tmp strips a trailing slash before the symlink check ──
# A symlink given with a trailing slash must still be refused as a symlink,
# and its target must survive untouched.
__LINK_TARGET="$(mktemp -d /dev/shm/trl-link-target-XXXXXX 2>/dev/null || true)"
__LINK_BASE="$__LINK_TARGET"
if [ -n "$__LINK_TARGET" ] && [ -d "$__LINK_TARGET" ]; then
  ln -s "$__LINK_TARGET" "$TEST_TMP/case7-link"
  if rm_run_tmp "$TEST_TMP/case7-link/" 2>/dev/null; then
    fail "case7: rm_run_tmp deleted through a trailing-slash symlink"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  assert_file_exists "$__LINK_TARGET" "case7: symlink target survives trailing-slash refusal"
  rm -f "$TEST_TMP/case7-link"
  rm -rf "$__LINK_TARGET" 2>/dev/null || true
else
  echo "SKIP case7: cannot allocate symlink target" >&2
fi
__trl_cleanup_base "$__LINK_BASE"

# ── Cases 8-11: the reaper descends one level into autopilot-tests-<uid> ──
# Each case seeds an isolated TMPDIR with a fake autopilot-tests-9999 root
# (uid 9999 never matches a real run) and drives suite_residue_reap under
# it. The lock-gated decision is the same one first-layer entries use:
# free + aged lock ⇒ reaped; held lock, missing lock, or a lock directly
# in the root ⇒ skipped, and the root itself is never deleted.
__trl_reap_case_tmp() { # <n> -> isolated TMPDIR under TEST_TMP
  local d="$TEST_TMP/trl-reap-$1"
  mkdir -p "$d"
  printf '%s' "$d"
}

# ── Case 8: dead run-* (free, aged lock) is reaped; the root survives ──
C8_TMP="$(__trl_reap_case_tmp 8)"
mkdir -p "$C8_TMP/autopilot-tests-9999/run-dead-AAAA"
: > "$C8_TMP/autopilot-tests-9999/run-dead-AAAA/.autopilot-live.lock"
touch -d '2 minutes ago' "$C8_TMP/autopilot-tests-9999/run-dead-AAAA/.autopilot-live.lock"
( TMPDIR="$C8_TMP" suite_residue_reap >"$C8_TMP/.out" )
C8_OUT="$(cat "$C8_TMP/.out")"
assert_file_absent "$C8_TMP/autopilot-tests-9999/run-dead-AAAA" \
  "case8: dead run-* (free, aged .autopilot-live.lock) is reaped"
assert_file_exists "$C8_TMP/autopilot-tests-9999" \
  "case8: the autopilot-tests-<uid> root itself survives the reap"
assert_contains "$C8_OUT" "\"reaped\":1" \
  "case8: envelope reaped=1 for the dead run-*"

# ── Case 9: live run-* (lock held) survives ──
C9_TMP="$(__trl_reap_case_tmp 9)"
mkdir -p "$C9_TMP/autopilot-tests-9999/run-live-BBBB"
: > "$C9_TMP/autopilot-tests-9999/run-live-BBBB/.autopilot-live.lock"
touch -d '2 minutes ago' "$C9_TMP/autopilot-tests-9999/run-live-BBBB/.autopilot-live.lock"
( exec 9>>"$C9_TMP/autopilot-tests-9999/run-live-BBBB/.autopilot-live.lock"; flock -x 9; exec sleep 30 ) &
C9_HOLDER=$!
poll_until 5 bash -c "flock -n '$C9_TMP/autopilot-tests-9999/run-live-BBBB/.autopilot-live.lock' -c true 2>/dev/null; [ \$? -eq 1 ]" \
  || fail "case9: setup — run-* lock never observed held"
( TMPDIR="$C9_TMP" suite_residue_reap >"$C9_TMP/.out" )
C9_OUT="$(cat "$C9_TMP/.out")"
kill "$C9_HOLDER" >/dev/null 2>&1 || true
wait "$C9_HOLDER" 2>/dev/null || true
assert_file_exists "$C9_TMP/autopilot-tests-9999/run-live-BBBB" \
  "case9: live run-* (lock held) survives"
assert_contains "$C9_OUT" "\"skipped_live\":1" \
  "case9: envelope skipped_live=1 for the held run-* lock"

# ── Case 10: run-* with NO lock file survives (unknown, never reaped) ──
C10_TMP="$(__trl_reap_case_tmp 10)"
mkdir -p "$C10_TMP/autopilot-tests-9999/run-nolock-CCCC"
( TMPDIR="$C10_TMP" suite_residue_reap >"$C10_TMP/.out" )
C10_OUT="$(cat "$C10_TMP/.out")"
assert_file_exists "$C10_TMP/autopilot-tests-9999/run-nolock-CCCC" \
  "case10: run-* with no lock file survives (unknown ownership)"
assert_contains "$C10_OUT" "\"skipped_unknown\":1" \
  "case10: envelope skipped_unknown=1 for the lockless run-*"

# ── Case 11: a free, aged lock placed directly in the root does NOT doom
#    the root — it is never deleted, and only run-* children are gated ──
C11_TMP="$(__trl_reap_case_tmp 11)"
mkdir -p "$C11_TMP/autopilot-tests-9999"
: > "$C11_TMP/autopilot-tests-9999/.autopilot-live.lock"
touch -d '2 minutes ago' "$C11_TMP/autopilot-tests-9999/.autopilot-live.lock"
( TMPDIR="$C11_TMP" suite_residue_reap >"$C11_TMP/.out" )
C11_OUT="$(cat "$C11_TMP/.out")"
assert_file_exists "$C11_TMP/autopilot-tests-9999" \
  "case11: root with a free, aged lock directly inside it still survives"
assert_file_exists "$C11_TMP/autopilot-tests-9999/.autopilot-live.lock" \
  "case11: the root's own lock file is untouched (no run-* children to gate)"
assert_contains "$C11_OUT" "\"reaped\":0" \
  "case11: envelope reaped=0 — the root is never a deletion candidate"

finalize_test
