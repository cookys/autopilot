#!/usr/bin/env bash
# usage: hp-run.sh <cand worktree> <out dir> <task id>   -> "$O/qc/qc.log", $O/ab.out, $O/result.txt (DONE|FAIL ...)
set -u
source "$(dirname "$0")/common.sh"
W=$1; O=$2; T=$3; mkdir -p "$O/bin-base" "$O/bin-cand" "$O/qc" "$O/ab"
echo "FAIL incomplete" > "$O/result.txt"
cd "$W" || exit 9
B=$(git merge-base "$BASE" HEAD); C=$(git rev-parse HEAD); echo "base=$B cand=$C" > "$O/ids.txt"
# The hotpath gate evaluates the candidate: run it inside the sandbox (candidate
# tree read-only, disposable HOME) from the trusted gate entry point in REPO,
# never as a bare script from the candidate worktree.
( HP_GATE_DIR=$O/qc HP_BASE=$B HP_CANDIDATE=$C HP_REPO=$W HP_AP=$AP timeout 900 \
    bash "$BIN/cand-sandbox.sh" --run-dir "$O/qc-sandbox" --ro "$W" -- \
    bash "$REPO"/deploy/hotpath-qc.sh > "$O/qc/qc.log" 2>&1; rc=$?; echo "qc rc=$rc" >> "$O/qc/qc.log"; exit "$rc" ) &
QP=$!
BW=$O/basewt
fail_build() {
  echo "FAIL build $1" > "$O/result.txt"
  wait "$QP"
  exit 1
}
[[ $B =~ ^[a-f0-9]{40}$ ]] || fail_build base
git worktree add -q --detach "$BW" "$B" 2>>"$O/build.log" || fail_build base
trap 'git worktree remove --force "$BW" 2>/dev/null' EXIT
export SANDBOX_CARGO_SHARED_TARGET=1
build_release() (
  cd "$1/courier" || exit 1
  CARGO_TARGET_DIR=$2 timeout 2400 bash "$REPO"/deploy/sandbox-cargo.sh build --release -p fleet-courierd -p fleet-cli || exit 1
  cp "$2/release/fleet-courierd" "$2/release/fleet" "$3/"
)
build_release "$W" "$O/tcand" "$O/bin-cand" >>"$O/build.log" 2>&1 || fail_build cand
# Keep only complete binary pairs. Measurement still uses the matching base worktree.
cache=$(dirname "$O")/hp-base-cache
cached_base() (
  set -e
  mkdir -p "$cache"
  exec 8>"$cache/$B.lock"
  flock 8
  if [[ ! -x $cache/$B/fleet || ! -x $cache/$B/fleet-courierd ]]; then
    tmp=$(mktemp -d "$cache/$B.XXXXXX")
    trap 'rm -rf -- "$tmp"' EXIT
    mkdir "$tmp/bin"
    build_release "$BW" "$tmp/target" "$tmp/bin"
    rm -rf -- "${cache:?}/${B:?}"
    mv "$tmp/bin" "$cache/$B"
  fi
  cp "$cache/$B/fleet" "$cache/$B/fleet-courierd" "$O/bin-base/"
)
cached_base >>"$O/build.log" 2>&1 || fail_build base
# The A/B measurement executes candidate code: sandbox it (candidate tree
# read-only, disposable HOME) from the trusted entry point in REPO.
HP_GATE_DIR=$O/ab HP_OUT=$O/ab HP_REPO=$W HP_BASE=$B HP_CANDIDATE=$C HP_TASK=$T HOTPATH_BASE_COURIERD=$O/bin-base/fleet-courierd HOTPATH_BASE_FLEET=$O/bin-base/fleet HOTPATH_CAND_COURIERD=$O/bin-cand/fleet-courierd HOTPATH_CAND_FLEET=$O/bin-cand/fleet HOTPATH_BASE_ROOT=$BW HOTPATH_CAND_ROOT=$W HOTPATH_AB_MEASURE=40 timeout 1800 \
  bash "$BIN/cand-sandbox.sh" --run-dir "$O/ab-sandbox" --ro "$W" --ro "$BW" -- \
  bash "$REPO"/deploy/hotpath-ab.sh > "$O/ab.out" 2>&1
ab_rc=$?
echo "ab rc=$ab_rc" >> "$O/ab.out"
qc_rc=0
wait "$QP" || qc_rc=$?
if (( ab_rc != 0 || qc_rc != 0 )); then
  echo "FAIL qc or ab" > "$O/result.txt"
  exit 1
fi
# DONE needs an affirmative no-worse measurement receipt: the A/B script must
# state one, exit zero, and never say WORSE. A missing or adverse receipt fails.
ab_line=$(grep -h 'hotpath-ab:' "$O/ab.out" | tail -1)
if [[ -z $ab_line ]] || grep -q 'WORSE' <<<"$ab_line" || ! grep -Eq '^hotpath-ab: no worse( .*)?$' <<<"$ab_line"; then
  echo "FAIL ab receipt missing or adverse" > "$O/result.txt"
  exit 1
fi
echo "DONE qc rc=0 $ab_line" > "$O/result.txt"