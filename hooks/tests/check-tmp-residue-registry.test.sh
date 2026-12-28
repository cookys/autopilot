#!/usr/bin/env bash
# check-tmp-residue-registry.test.sh — KR5 of project/plans/_archive/2026/10/2026-10-12-tmp-residue-containment.md.
# The gate scripts/check-tmp-residue-registry.js must block an unregistered temp reference at the
# two real entry points, not merely exist:
#   - `--self-test` exits 0 and prints a verdict for every planted fixture (each negative exits 1,
#     each positive twin exits 0);
#   - the REAL .githooks/pre-commit, run by `git commit` in a scratch clone with core.hooksPath set,
#     rejects a staged file that plants an unregistered mkdtemp (exit 1, gate message) and lets an
#     unrelated clean change through (exit 0);
#   - scripts/preflight-release.sh's gate step fails on the same clone and passes on the clean one.
. "$(dirname "$0")/lib.sh"
# This sandbox exports an empty GIT_ALLOW_PROTOCOL plus protocol.allow=never, which blocks
# `git clone --local` (file transport). Drop that lockdown for the scratch clone only: unset the
# allow var AND the GIT_CONFIG_KEY_n/VALUE_n family that carries protocol.*=never as env config
# (same shape as ticket-run-prelude.sh / dispatch-hetero-prelude.sh). GIT_CONFIG_COUNT=0 alone is
# not enough: it only zeroes the index of that family, and lib.sh's env hygiene unsets the count
# right after this file is sourced anyway — the KEY_n/VALUE_n values would still bind.
unset GIT_ALLOW_PROTOCOL
for _ctrr_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_ctrr_i}" "GIT_CONFIG_VALUE_${_ctrr_i}"
done
unset _ctrr_i
unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS

GATE="$REPO_ROOT/scripts/check-tmp-residue-registry.js"

# ── Case 1: the gate is clean on this repo; the self-test passes with every fixture accounted for ──
node "$GATE" >"$TEST_TMP/gate.out" 2>&1
assert_eq "$?" "0" "case1: gate exits 0 on the repo"

ST="$(node "$GATE" --self-test 2>&1)"
assert_eq "$?" "0" "case1: --self-test exits 0"
for fx in "unregistered literal prefix" "success-path-only rmSync" "allocation before the try" \
          "mktemp before its trap" "unextractable prefix, no allowlist" "reaper-only prefix (parity)" \
          "bare /tmp/ literal"; do
  assert_contains "$ST" "PASS  $fx: expect exit 1" "case1: planted fixture '$fx' makes the gate exit 1"
done
for fx in "clean fixture repo" "registered literal prefix" "alloc first in try + finally rm" \
          "shell trap (guarded) before mktemp" "allowlisted unextractable prefix"; do
  assert_contains "$ST" "PASS  $fx: expect exit 0" "case1: positive control '$fx' exits 0"
done

# ── Case 2: scratch clone, real pre-commit ──
# The clone's location is probed, not hard-coded, because two host conditions must both hold:
#  (a) the test-identity gate (.githooks/lib/test-identity-gate.sh) honours
#      autopilot.testIdentityGate=off ONLY in a scratch repo whose common dir sits under TMPDIR;
#      a host whose TMPDIR is not the gate's own TMPDIR gets every commit in the clone refused;
#  (b) under the parallel umbrella runner several suites share one ${TMPDIR}, so the fixed name
#      `clone` can collide with another run's leftover, and the clone then fails on a directory
#      that is not empty. mktemp -d gives this run its own parent; lib.sh's EXIT trap removes it.
# Candidate order: a unique dir under the (lib.sh-redirected) TMPDIR first; when the identity gate
# refuses that clone — its refusal text names itself — fall back to a unique dir under /tmp, which
# is the gate's own fallback TMPDIR. Anything else that fails (cross-device clone, unwritable
# parent) keeps the first candidate's error for the case2 assertion to report.
setup_scratch_clone() { # <parent-dir> <err-file>; returns 0 ready, 1 refused by the identity gate, 2 other failure
  local parent="$1" errf="$2" probe_out
  CL="$parent/clone"
  # --no-hardlinks: TMPDIR may sit on another filesystem than the repo (affected-suites uses /tmp/asj.*, repos live on /fast); a hardlinking
  # --local clone then dies with EXDEV (exit 128). Copy objects instead.
  git clone -q --local --no-hardlinks "$REPO_ROOT" "$CL" >"$errf" 2>&1 || return 2
  # Overlay modified tracked files only (untracked files may be other parallel suites' transient
  # droppings in a shared snapshot; empty once the change is committed,
  # so the clone then tests exactly HEAD), then record a baseline with hooks off so the real hook only
  # sees the planted/clean change.
  while IFS= read -r f; do
    [ -f "$REPO_ROOT/$f" ] || continue
    mkdir -p "$CL/$(dirname "$f")"
    cp "$REPO_ROOT/$f" "$CL/$f"
  done < <(git -C "$REPO_ROOT" ls-files -m)
  git -C "$CL" -c core.hooksPath=/dev/null add -A >/dev/null 2>&1
  # A baseline commit needs SOMETHING to commit: a clean clone (no modified tracked files, e.g. a
  # fixture repo) leaves `git commit` exiting 1 with "nothing to commit", which is not a gate
  # failure. --allow-empty makes the baseline unconditional; the real pre-commit still runs on it.
  git -C "$CL" -c core.hooksPath=/dev/null commit -q --no-verify --allow-empty -m "baseline" >>"$errf" 2>&1 || return 2
  git -C "$CL" config core.hooksPath .githooks
  git -C "$CL" config autopilot.testIdentityGate off
  # Probe the bypass: one commit through the real hook. The identity gate's refusal names itself
  # ("test-identity-gate: ..."); anything else it says here is left for case2a to judge.
  echo "identity probe $$" >> "$CL/project/plans/_archive/2026/10/2026-10-12-tmp-residue-containment.md"
  git -C "$CL" add project/plans/_archive/2026/10/2026-10-12-tmp-residue-containment.md
  probe_out="$(git -C "$CL" commit -q -m "chore: identity probe" 2>&1)"
  case "$probe_out" in
    *test-identity-gate*) printf '%s\n' "$probe_out" >>"$errf"; return 1 ;;
  esac
  return 0
}
export GIT_AUTHOR_NAME=tmp-gate GIT_AUTHOR_EMAIL=tmp-gate@example.invalid
export GIT_COMMITTER_NAME=tmp-gate GIT_COMMITTER_EMAIL=tmp-gate@example.invalid

# Parents are removed here, not only via lib.sh: the /tmp fallback is outside $TEST_TMP
# (the identity gate's own TMPDIR), and a primary parent is outside it too when TMPDIR is.
CL_PRIMARY_PARENT=""
CL_ALT_PARENT=""
release_scratch_parents() {
  local p
  for p in "${CL_PRIMARY_PARENT:-}" "${CL_ALT_PARENT:-}"; do
    [ -n "$p" ] || continue
    chmod -R u+w "$p" 2>/dev/null || true
    rm -rf "$p"
  done
  CL_PRIMARY_PARENT=""
  CL_ALT_PARENT=""
}
cleanup_scratch_clone_dirs() {
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  release_scratch_parents
  cleanup_test_tmp
}
trap cleanup_scratch_clone_dirs EXIT

# Always records setup_scratch_clone's status, including 0. `cmd || CL_RC=$?` leaves a
# previous refusal (1) in place when the fallback clone succeeds.
record_scratch_clone() { # <parent> <err-file>
  CL_RC=0
  setup_scratch_clone "$1" "$2" || CL_RC=$?
}

begin_scratch_clone() { # <err-file>
  local errf="$1" made
  CL_RC=0
  CL_PRIMARY_PARENT=""
  CL_ALT_PARENT=""
  # Unchecked mktemp would call setup_scratch_clone with an empty parent.
  if ! made="$(mktemp -d "$TMPDIR/scratch-clone-XXXXXX" 2>>"$errf")"; then
    CL_RC=2
    return 0
  fi
  CL_PRIMARY_PARENT="$made"
  record_scratch_clone "$CL_PRIMARY_PARENT" "$errf"
  if [ "$CL_RC" -eq 1 ]; then
    # The gate's fallback TMPDIR is /tmp; a host that runs suites with a redirected TMPDIR still
    # has a writable /tmp for scratch (the gate itself probes it). mktemp -d, not a fixed name.
    echo "identity gate refused the TMPDIR clone; retrying under /tmp" >&2
    if ! CL_ALT_PARENT="$(mktemp -d /tmp/scratch-clone-XXXXXX 2>/dev/null)"; then
      CL_ALT_PARENT=""
      CL_RC=2
      return 0
    fi
    record_scratch_clone "$CL_ALT_PARENT" "$errf"
    if [ "$CL_RC" -ne 0 ]; then
      # Both locations refused: keep the last candidate's error for the case2 assertion.
      CL="$CL_ALT_PARENT/clone"
    fi
  fi
}

# 2f–2h exercise the clone-parent helper with a stub. The real clone runs after they restore it.
_SAVED_SETUP_SCRATCH="$(declare -f setup_scratch_clone)"
_SAVED_TMPDIR="$TMPDIR"

# 2f/2g exercise the /tmp fallback, which needs a writable /tmp — the identity gate's own
# fallback TMPDIR (it probes that path before trusting a fallback clone). A host whose /tmp is
# read-only (sandboxed lane hosts) cannot host that fallback at all, so the two cases SKIP on
# that precondition only — same guard shape as codex-plugin-package.test.sh's bwrap namespace
# precondition; on a writable-/tmp host every assertion below runs unchanged.
_TMP_FALLBACK_OK=""
if _probe="$(mktemp /tmp/ctrr-wprobe-XXXXXX 2>/dev/null)"; then
  rm -f "$_probe"
  _TMP_FALLBACK_OK=1
fi
unset _probe

if [ "$_TMP_FALLBACK_OK" != "1" ]; then
  echo "SKIP [check-tmp-residue-registry] /tmp is not writable on this host (case2f/case2g precondition: the gate's /tmp fallback)"
else
  # 2f. Fallback success must clear the identity-gate refusal (CL_RC was 1).
  _STUB_N=0
  setup_scratch_clone() {
    _STUB_N=$((_STUB_N + 1))
    if [ "$_STUB_N" -eq 1 ]; then return 1; fi
    return 0
  }
  begin_scratch_clone "$TEST_TMP/clone-rc.err"
  assert_eq "$CL_RC" "0" "case2f: /tmp fallback success resets CL_RC from 1 to 0"
  assert_eq "$_STUB_N" "2" "case2f: fallback calls setup_scratch_clone a second time"
  release_scratch_parents

  # 2g. The /tmp fallback parent is outside $TEST_TMP and the EXIT helper removes it.
  CL_ALT_PARENT="$(mktemp -d /tmp/scratch-clone-XXXXXX)"
  _ALT_LEAK="$CL_ALT_PARENT"
  case "$_ALT_LEAK" in
    /tmp/scratch-clone-*) ;;
    *) fail "case2g: fallback parent must be /tmp/scratch-clone-* (got $_ALT_LEAK)" ;;
  esac
  case "$_ALT_LEAK" in
    "$TEST_TMP"/*) fail "case2g: fallback parent must sit outside TEST_TMP" ;;
  esac
  release_scratch_parents
  if [ -e "$_ALT_LEAK" ]; then
    fail "case2g: fallback parent $_ALT_LEAK survived release_scratch_parents"
  else
    assert_eq "gone" "gone" "case2g: /tmp fallback parent is removed by release_scratch_parents"
  fi
fi
unset _TMP_FALLBACK_OK

# 2h. A failed primary mktemp is a hard failure and does not call setup_scratch_clone.
_STUB_N=0
TMPDIR="$TEST_TMP/missing-primary-base"
begin_scratch_clone "$TEST_TMP/clone-primary.err"
assert_eq "$CL_RC" "2" "case2h: failed primary mktemp sets CL_RC=2"
assert_eq "$_STUB_N" "0" "case2h: failed primary mktemp does not call setup_scratch_clone"
TMPDIR="$_SAVED_TMPDIR"
eval "$_SAVED_SETUP_SCRATCH"
unset _SAVED_SETUP_SCRATCH _SAVED_TMPDIR _STUB_N _ALT_LEAK

begin_scratch_clone "$TEST_TMP/clone.err"
assert_eq "$CL_RC" "0" "case2: scratch clone created ($(head -c 200 "$TEST_TMP/clone.err" 2>/dev/null))"
assert_eq "$(git -C "$CL" config --get core.hooksPath 2>/dev/null)" ".githooks" "case2: clone uses the repo's .githooks"

# 2a. clean change passes the real hook
echo "clean change $$" >> "$CL/project/plans/_archive/2026/10/2026-10-12-tmp-residue-containment.md"
git -C "$CL" add project/plans/_archive/2026/10/2026-10-12-tmp-residue-containment.md
OUT="$(git -C "$CL" commit -q -m "chore: clean change" 2>&1)"
assert_eq "$?" "0" "case2a: clean change is let through by the real pre-commit"
assert_not_contains "$OUT" "tmp-residue gate failed" "case2a: no gate complaint on the clean change"

# 2b. preflight gate step passes on the clean clone
PF="$(cd "$CL" && AUTOPILOT_SKIP_SLASH_PROBE=1 bash scripts/preflight-release.sh 2>&1)"
assert_contains "$PF" "✓ temp-prefix registry gate" "case2b: preflight gate step passes on the clean clone"

# 2c. planted unregistered mkdtemp is blocked (the gate runs before the slower sync rituals, so the
#     rejection below is the gate's own; the clean-change control above proves the hook otherwise passes)
cat >> "$CL/scripts/lib/semver.js" <<'PLANT'
const __planted = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'zz-planted-unregistered-'));
PLANT
git -C "$CL" add scripts/lib/semver.js
OUT="$(git -C "$CL" commit -q -m "feat: planted" 2>&1)"
RC=$?
assert_eq "$RC" "1" "case2c: real pre-commit rejects the planted file (exit 1)"
assert_contains "$OUT" "tmp-residue gate failed" "case2c: rejection comes from the tmp-residue gate"
assert_contains "$OUT" "zz-planted-unregistered-" "case2c: the message names the planted prefix"
assert_eq "$(git -C "$CL" log -1 --format=%s)" "chore: clean change" "case2c: nothing was committed"


# 2d. preflight gate step fails on the planted clone
PF="$(cd "$CL" && AUTOPILOT_SKIP_SLASH_PROBE=1 bash scripts/preflight-release.sh 2>&1)"
assert_contains "$PF" "✗ temp-prefix registry gate" "case2d: preflight gate step fails on the planted clone"
assert_contains "$PF" "zz-planted-unregistered-" "case2d: preflight output names the planted prefix"

# 2e. staged-then-reverted plant: the index holds the planted line, the worktree is clean again.
#      --staged must judge the bytes being committed, so the real hook still rejects it.
git -C "$CL" checkout -- scripts/lib/semver.js 2>/dev/null || true
git -C "$CL" show HEAD:scripts/lib/semver.js > "$TEST_TMP/semver.clean.js"
cat "$TEST_TMP/semver.clean.js" > "$CL/scripts/lib/semver.js"
printf "const __planted2 = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'zz-staged-only-'));\n" >> "$CL/scripts/lib/semver.js"
git -C "$CL" add scripts/lib/semver.js
cat "$TEST_TMP/semver.clean.js" > "$CL/scripts/lib/semver.js"
OUT="$(git -C "$CL" commit -q -m "feat: staged-only plant" 2>&1)"
RC=$?
assert_eq "$RC" "1" "case2e: pre-commit rejects a plant that exists only in the index (exit 1)"
assert_contains "$OUT" "zz-staged-only-" "case2e: the message names the index-only prefix"
git -C "$CL" reset -q HEAD -- scripts/lib/semver.js
git -C "$CL" checkout -q -- scripts/lib/semver.js

# ── Case 3: parity is enforced at the pre-commit entry point even when no shipped file changed ──
git -C "$CL" reset -q --hard HEAD
sed -i "s#^  'apt\.\*'\$#  'apt.*'\n  'zz-reaper-only-*'#" "$CL/hooks/tests/lib/suite-residue-reap.sh"
git -C "$CL" add hooks/tests/lib/suite-residue-reap.sh
OUT="$(git -C "$CL" commit -q -m "test: reaper-only prefix" 2>&1)"
assert_eq "$?" "1" "case3: reaper-only prefix is blocked by the real pre-commit"
assert_contains "$OUT" "parity_mismatch" "case3: failure is the parity check"

# ── Case 4: skip-worktree (sparse dispatch) files live in the index, not on disk ──
make_sparse_repo() { # <dir>: real reaper/registry/allowlist committed, plus a clean script
  local d="$1"
  mkdir -p "$d/hooks/tests/lib" "$d/scripts/lib"
  cp "$REPO_ROOT/hooks/tests/lib/suite-residue-reap.sh" "$d/hooks/tests/lib/suite-residue-reap.sh"
  cp "$REPO_ROOT/scripts/lib/tmp-residue-registry.json" "$d/scripts/lib/tmp-residue-registry.json"
  # Fixture-only allowlist: the real one names files this tiny repo does not have
  # (all stale). This entry is what lets ok.js pass, so reading it back from the
  # index (case 4a) is load-bearing, not incidental.
  printf '%s\n' '{"entries":[{"file":"scripts/ok.js","match":"mkdtempSync","reason":"sparse fixture: allowlisted unextractable prefix"}]}' > "$d/scripts/tmp-residue-allowlist.json"
  printf "const d = require('fs').mkdtempSync(require('path').join(base, name));\n" > "$d/scripts/ok.js"
  git -C "$d" init -q
  git -C "$d" config user.name tmp-gate
  git -C "$d" config user.email tmp-gate@example.invalid
  git -C "$d" -c core.hooksPath=/dev/null add -A
  git -C "$d" -c core.hooksPath=/dev/null commit -q --no-verify -m "baseline"
}
hide_from_disk() { # <repo> <rel...>: skip-worktree + remove from disk, index keeps the bytes
  local d="$1" rel
  shift
  git -C "$d" update-index --skip-worktree "$@"
  for rel in "$@"; do rm -f "$d/$rel"; done
}

# 4a. Reaper (and registry/allowlist) in the index only: the gate passes, and
#     the index-fallback temp dir is cleaned up.
SPARSE4A="$(mktemp -d "$TEST_TMP/sparse-4a-XXXXXX")"
make_sparse_repo "$SPARSE4A"
_REAPER_TMP_BEFORE="$(ls -d "${TMPDIR:-/tmp}"/tmp-residue-reaper-* 2>/dev/null | sort || true)"
hide_from_disk "$SPARSE4A" hooks/tests/lib/suite-residue-reap.sh scripts/lib/tmp-residue-registry.json scripts/tmp-residue-allowlist.json
OUT="$(node "$GATE" --root "$SPARSE4A" 2>&1)"
assert_eq "$?" "0" "case4a: skip-worktree reaper/registry/allowlist pass via the git index"
assert_contains "$OUT" "parity holds" "case4a: parity holds from index bytes"
assert_eq "$_REAPER_TMP_BEFORE" "$(ls -d "${TMPDIR:-/tmp}"/tmp-residue-reaper-* 2>/dev/null | sort || true)" "case4a: index-fallback temp dir is removed"
unset _REAPER_TMP_BEFORE

# 4b. Same hiding, but the index copy of the reaper disagrees with the registry:
#     parity_mismatch is still reported.
SPARSE4B="$(mktemp -d "$TEST_TMP/sparse-4b-XXXXXX")"
make_sparse_repo "$SPARSE4B"
sed -i "s#^  'apt\.\*'\$#  'apt.*'\n  'zz-reaper-only-*'#" "$SPARSE4B/hooks/tests/lib/suite-residue-reap.sh"
git -C "$SPARSE4B" add hooks/tests/lib/suite-residue-reap.sh
hide_from_disk "$SPARSE4B" hooks/tests/lib/suite-residue-reap.sh
OUT="$(node "$GATE" --root "$SPARSE4B" 2>&1)"
assert_eq "$?" "1" "case4b: index-only reaper mismatch exits 1"
assert_contains "$OUT" "parity_mismatch" "case4b: index-only reaper mismatch reports parity_mismatch"
assert_contains "$OUT" "zz-reaper-only-*" "case4b: message names the index-only prefix"

# 4c. Reaper in neither index nor disk: still reported as not found.
SPARSE4C="$(mktemp -d "$TEST_TMP/sparse-4c-XXXXXX")"
make_sparse_repo "$SPARSE4C"
git -C "$SPARSE4C" rm -q --cached hooks/tests/lib/suite-residue-reap.sh
rm -f "$SPARSE4C/hooks/tests/lib/suite-residue-reap.sh"
OUT="$(node "$GATE" --root "$SPARSE4C" 2>&1)"
assert_eq "$?" "1" "case4c: reaper missing from index and disk exits 1"
assert_contains "$OUT" "parity_mismatch" "case4c: failure is the parity check"
assert_contains "$OUT" "suite-residue-reap.sh not found" "case4c: reaper absent from index and disk reports not found"

finalize_test "check-tmp-residue-registry"
