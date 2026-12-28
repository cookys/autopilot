#!/usr/bin/env bash
# dispatch-tmpdir-private-pick.test.sh -- _dispatch_tmpdir_pick's private-directory leg
# (fast-root parent owned by another user, Fleet-Task 01MAXC1BQV50RAR62NZK2FKSQ0).
#
# The pick's -d/-w/-x checks pass a fast-root candidate whose PARENT belongs to another user
# (fast-root=/data/worktrees, /data owned by uid 1001, mode 755): the private-directory walk
# (runtime-paths.js) refuses it, so the pick must land on the next candidate (/tmp) and print one
# stderr line naming what was used and why -- the same shape as fast-root=off. The worktree itself
# may stay under the fast root; only the temp / runs directories move.
#
# Hermetic: the pick functions are extracted from dispatch-hetero.sh (the shipped code, not a copy)
# exactly like dispatch-hetero-local-sealed-default.test.sh extracts the build-output functions.
# The foreign-parent verdict cannot be made with real files without another uid, so the driver
# injects a PATH node shim that answers `tmpdir --check` on the fast candidate with the real
# walk's foreign-owner refusal and delegates everything else to the real node -- the exact
# boundary the pick calls. The worktree containment question is exercised with a real WT.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
PICK_FNS="$TEST_TMP/pick-fns.sh"
awk '/^_tmpdir_fast_root_candidate\(\) \{$/{p=1} p{print} /^if _tmpdir_is_broken; then/{exit}' "$SCRIPT" > "$PICK_FNS"
grep -q '^_dispatch_tmpdir_pick()' "$PICK_FNS" \
  || fail "tmpdir pick extraction is stale (_dispatch_tmpdir_pick is outside the pick range)"
grep -q '^_dispatch_tmpdir_private_ok()' "$PICK_FNS" \
  || fail "tmpdir pick extraction is stale (_dispatch_tmpdir_private_ok is outside the pick range)"

# Driver: <mode> <pick-fns> <repo-root> <base>
#   own            the fast root is usable: the pick uses <fast-root>/tmp, no explanation line
#   foreign-parent the fast candidate's parent is foreign-owned (shimmed walk verdict): the pick
#                  falls back to /tmp and prints one stderr line
#   off            AUTOPILOT_FAST_ROOT=off: the reference shape the fallback must match
DRIVER="$TEST_TMP/pick-driver.sh"
cat > "$DRIVER" <<'EOS'
#!/usr/bin/env bash
set -u
mode="$1" pick_fns="$2" repo_root="$3" base="$4"
export HOME="$base/home"
mkdir -p "$HOME"
WT="$base/wt"
mkdir -p "$WT"
SELF_DIR="$base/repo-scripts"
mkdir -p "$SELF_DIR/lib"
cp "$repo_root/scripts/lib/runtime-paths.js" "$SELF_DIR/lib/runtime-paths.js" \
  || { echo "driver: cannot stage runtime-paths.js" >&2; exit 3; }
case "$mode" in
  own|foreign-parent)
    export AUTOPILOT_FAST_ROOT="$base/fast"
    mkdir -p "$base/fast" ;;
  off)
    export AUTOPILOT_FAST_ROOT=off
    mkdir -p "$base/fast" ;;
esac
if [ "$mode" = foreign-parent ]; then
  SHIM="$base/shim"
  mkdir -p "$SHIM"
  _real_node="$(command -v node)" || _real_node=/usr/bin/node
  cat > "$SHIM/node" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "$SELF_DIR/lib/runtime-paths.js" ] && [ "\${2:-}" = "tmpdir" ] && [ "\${3:-}" = "--check" ] && [ "\${TMPDIR:-}" = "$base/fast/tmp" ]; then
  printf 'temp directory unusable: TMPDIR: %s is owned by uid 1001; every parent of a private directory must belong to this user or root\n' "\${TMPDIR}" >&2
  exit 1
fi
exec "$_real_node" "\$@"
EOF
  chmod +x "$SHIM/node"
  export PATH="$SHIM:$PATH"
fi
source "$pick_fns"
picked="$(_dispatch_tmpdir_pick "$WT" 2>"$base/pick.err")"
printf 'PICKED=%s\n' "$picked"
printf 'ERR=%s\n' "$(cat "$base/pick.err")"
exit 0
EOS

run_pick() { # <mode> <label>
  local base="$TEST_TMP/pick-$2"
  rm -rf "$base"; mkdir -p "$base"
  bash "$DRIVER" "$1" "$PICK_FNS" "$REPO_ROOT" "$base" 2>&1
}

out="$(run_pick own own)"
assert_contains "$out" "PICKED=$TEST_TMP/pick-own/fast/tmp" "own fast root: the pick still uses <fast-root>/tmp"
assert_not_contains "$out" "ERR=dispatch:" "own fast root: no refusal line"

out="$(run_pick foreign-parent foreign)"
assert_contains "$out" "PICKED=/tmp" "foreign-parent fast root: the pick falls back to the next candidate (/tmp)"
assert_contains "$out" "fast-root candidate $TEST_TMP/pick-foreign/fast/tmp refused by the private-directory check" \
  "foreign-parent fast root: one stderr line names the candidate and why it was refused"
assert_contains "$out" "using the next candidate" "foreign-parent fast root: the line names what was used instead"

out="$(run_pick off off)"
assert_contains "$out" "PICKED=/tmp" "off (reference): the pick uses /tmp"
assert_not_contains "$out" "ERR=dispatch:" "off (reference): no refusal line"

finalize_test
