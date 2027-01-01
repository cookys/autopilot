#!/usr/bin/env bash
# scripts/tests/branch-test-report-disk.test.sh — the branch's compile dir goes before the base is built
# Fleet-Task 01MB9PA1F1GW3JRP0MAXATCJE5
#
# All fakes (no cargo, bwrap or fleet): a fake isolate that just runs the command, and a fake
# courier-test.sh that writes an "artifact" into CARGO_TARGET_DIR and reports, on the base run,
# whether the branch's compile dir is still there. A branch file `hack` changes what it leaves
# behind, for the cases where nothing may be removed.
set -u
T="$(mktemp -d)"
trap 'rm -rf "${T:?}"' EXIT
export HOME="$T/home"
mkdir -p "$HOME"
unset GATE_FAST_POOL CARGO_BUILD_JOBS SANDBOX_CARGO_SLOT_ROOT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TOOL="$ROOT/scripts/lib/branch-test-report.js"
fails=0
ok() { printf 'ok - %s\n' "$1"; }
bad() { fails=$((fails + 1)); printf 'FAIL - %s\n' "$1"; }
has() { if grep -qF -- "$2" "$3"; then ok "$1"; else bad "$1 (no '$2')"; fi; }
hasnt() { if grep -qF -- "$2" "$3"; then bad "$1 (found '$2')"; else ok "$1"; fi; }

printf '%s\n' \
  'while [ $# -gt 0 ]; do' \
  '  case "$1" in' \
  '    --workdir) shift; d=$1 ;;' \
  '    --) shift; break ;;' \
  '  esac' \
  '  shift' \
  'done' \
  'cd "$d" && exec "$@"' > "$T/isolate.sh"

cat > "$T/courier-test.sh" <<'FAKE'
echo "POOL=${GATE_FAST_POOL:-unset} JOBS=${CARGO_BUILD_JOBS:-unset}"
box="$(dirname "$(dirname "$CARGO_TARGET_DIR")")"
mkdir -p "$CARGO_TARGET_DIR"; echo built > "$CARGO_TARGET_DIR/artifact"
if [ "$(basename "$box")" = base ]; then
  if [ -e "$box/../branch/target/wt-tree/artifact" ]; then echo BRANCH_TARGET=present; else echo BRANCH_TARGET=gone; fi
elif [ -f hack ]; then
  . ./hack
fi
if [ -s reds ]; then
  echo "gate-fast: 1 binaries, 1 tests passed, 1 binaries failed"
  echo "gate-fast: ---- bin exit 101; failing: $(paste -sd, reds | sed 's/,/, /g')"
  exit 1
fi
echo "gate-fast: 1 binaries, 1 tests passed, 0 binaries failed"
FAKE

# $1 name, $2 branch's red lines ('' = green), $3 hack script the branch run sources ('' = none)
make_repo() {
  R="$T/$1"
  mkdir -p "$R/deploy"
  printf '%s\n' 'printf "gate-select: plan\n  courier-test all\n"' > "$R/deploy/gate-select.sh"
  cp "$T/courier-test.sh" "$R/deploy/courier-test.sh"
  echo old_red > "$R/reds"
  git -C "$R" init -q -b main && git -C "$R" add -A && git -C "$R" commit -qm main
  MAIN="$(git -C "$R" rev-parse HEAD)"
  git -C "$R" checkout -qb branch
  if [ -n "$2" ]; then printf '%b\n' "$2" > "$R/reds"; else : > "$R/reds"; fi
  [ -z "$3" ] || printf '%s\n' "$3" > "$R/hack"
  git -C "$R" add -A && git -C "$R" commit -qm branch --allow-empty
  SHA="$(git -C "$R" rev-parse HEAD)"
}

# $1 name; LOG and OUT are left for the asserts; SCRATCH overrides the scratch root
report() {
  LOG="$T/logs/$1.log"; OUT="$T/$1.json"
  local scratch="${SCRATCH:-$T/scratch}"
  mkdir -p "$T/logs" "$scratch"
  AUTOPILOT_BRANCH_TEST_SCRATCH="$scratch" timeout 60 node "$TOOL" --repo "$T/$1" --sha "$SHA" --base "$MAIN" \
    --log "$LOG" --suites /nonexistent --isolate "$T/isolate.sh" --timeout 40 > "$OUT"
}

# red branch: result kept first, branch compile dir gone when the base builds; defaults
make_repo red 'old_red\nnew_red' ''
report red
has 'red: branch compile dir is gone when the base builds' 'BRANCH_TARGET=gone' "$LOG"
has 'red: new red unchanged' '"new_red":["bin::new_red"]' "$OUT"
has 'red: old red unchanged' '"old_red":["bin::old_red"]' "$OUT"
has 'red: branch result written' '"bin::new_red"' "$LOG.branch.json"
has 'defaults: pool 8, jobs 8' 'POOL=8 JOBS=8' "$LOG"

# green branch: no base run, nothing removed
make_repo green '' ''
report green
has 'green: passed' '"status":"passed"' "$OUT"
hasnt 'green: nothing removed' 'removed the branch compile dir' "$LOG"

# result cannot be written: nothing removed, the run goes on
make_repo nowrite 'old_red\nnew_red' ''
mkdir -p "$T/logs/nowrite.log.branch.json"
report nowrite
has 'nowrite: compile dir kept' 'BRANCH_TARGET=present' "$LOG"
has 'nowrite: says why' 'branch compile dir kept' "$LOG"
has 'nowrite: verdict unchanged' '"new_red":["bin::new_red"]' "$OUT"

# the compile dir is a link: kept, and what it points at survives
make_repo link 'old_red\nnew_red' "mkdir -p '$T/elsewhere-link'; echo keep > '$T/elsewhere-link/artifact'; rm -r \"\${CARGO_TARGET_DIR:?}\"; ln -s '$T/elsewhere-link' \"\$CARGO_TARGET_DIR\""
report link
has 'link: says why' 'branch compile dir kept' "$LOG"
has 'link: target of the link survives' 'keep' "$T/elsewhere-link/artifact"
has 'link: verdict unchanged' '"new_red":["bin::new_red"]' "$OUT"

# a parent is a link, so the dir is outside this run's tree: kept
make_repo outside 'old_red\nnew_red' "mkdir -p '$T/elsewhere-out/wt-tree'; echo keep > '$T/elsewhere-out/wt-tree/artifact'; p=\"\$(dirname \"\${CARGO_TARGET_DIR:?}\")\"; rm -r \"\${p:?}\"; ln -s '$T/elsewhere-out' \"\$p\""
report outside
has 'outside: says why' 'branch compile dir kept' "$LOG"
has 'outside: outside dir survives' 'keep' "$T/elsewhere-out/wt-tree/artifact"

# a shared slot (owner marker): kept
make_repo slot 'old_red\nnew_red' ': > "$CARGO_TARGET_DIR/.fleet-slot-owner"'
report slot
has 'slot marker: kept' 'BRANCH_TARGET=present' "$LOG"
has 'slot marker: says why' 'branch compile dir kept' "$LOG"

# a shared slot (under the slot root): kept
make_repo slotroot 'old_red\nnew_red' ''
SCRATCH="$T/slots/scratch"
SANDBOX_CARGO_SLOT_ROOT="$T/slots" report slotroot
SCRATCH=
has 'slot root: kept' 'BRANCH_TARGET=present' "$LOG"

# no compile dir at all: the branch's result is still kept before the base runs
make_repo nodir 'old_red\nnew_red' 'rm -r "${CARGO_TARGET_DIR:?}"'
report nodir
has 'no compile dir: branch result written' '"bin::new_red"' "$LOG.branch.json"

# the compile dir is itself the slot root: kept (the fixed scratch name is not known in advance,
# so the branch run points a link that stands for the slot root at it)
make_repo isroot 'old_red\nnew_red' "ln -s \"\${CARGO_TARGET_DIR:?}\" '$T/rootlink'"
SANDBOX_CARGO_SLOT_ROOT="$T/rootlink" report isroot
has 'dir is the slot root: kept' 'BRANCH_TARGET=present' "$LOG"

# the log cannot take the cleanup's lines: nothing throws, the result does not count as kept,
# the compile dir stays and the base still runs (the preload fails exactly those appends)
printf '%s\n' \
  "const fs = require('fs');" \
  "const real = fs.appendFileSync;" \
  "fs.appendFileSync = (f, d, ...r) => {" \
  "  if (/^(branch |removed )/.test(String(d))) throw Object.assign(new Error('full'), { code: 'ENOSPC' });" \
  "  return real(f, d, ...r);" \
  "};" > "$T/fail-append.js"
make_repo nolog 'old_red\nnew_red' ''
NODE_OPTIONS="--require $T/fail-append.js" report nolog 2> "$T/nolog.err"
has 'log unwritable: compile dir kept' 'BRANCH_TARGET=present' "$LOG"
has 'log unwritable: said on stderr' 'branch compile dir kept' "$T/nolog.err"
has 'log unwritable: verdict unchanged' '"new_red":["bin::new_red"]' "$OUT"

# four reports at once: with three turns held the fourth still starts
make_repo turns '' ''
mkdir -p "$T/logs"
exec 7>>"$T/logs/turn-0.lock" 8>>"$T/logs/turn-1.lock" 9>>"$T/logs/turn-2.lock"
flock -n 7 && flock -n 8 && flock -n 9 || bad 'turns: could not hold three locks'
report turns
has 'turns: fourth report runs without queueing' '"status":"passed"' "$OUT"
exec 7>&- 8>&- 9>&-

if [ "$fails" -eq 0 ]; then echo 'all passed'; else echo "$fails failed"; fi
[ "$fails" -eq 0 ]
