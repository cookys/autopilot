#!/usr/bin/env bash
# post-merge-suite.sh — full affected run once per release train. Start it in the background; it never pushes or reverts.
#
# Usage:
#   scripts/post-merge-suite.sh [--once] --merged <sha> --base <sha> --notify <fleet address> [--out <dir>] [--max-min <n>]
#
# --once dedupes repeat calls for the same <merged>: an existing merge-gate receipt ends the call without running (green exits
# 0, red exits 1, after a "post-merge-suite: receipt exists sha=<sha> result=<green|red>" line); a run already in flight for the
# sha holds a per-sha flock and the repeat call exits 5 ("already running"); the receipt is re-checked once the lock is taken.
#
# --max-min caps the whole run (default 90, or AUTOPILOT_POST_MERGE_MAX_MIN): the affected run and every base rerun share
# one deadline. Past it the running process group is killed, the merge counts as red (receipt red, exit 3), the summary
# (post-merge-<short>.json, and post-merge.json) still gets written (timed_out:true, not_finished:[paths, base reruns as base:<path>]), gate-time-watch still runs, and
# the notify address gets one
#   post-merge TIMEOUT on <short> after <n> min: <k> suite(s) finished, <r> red so far; not finished: <paths>; red: <paths>; new red: <paths>; rerun or revert ...
# line, so an unfinished run never lingers on the host for hours. not_finished comes from the run's own
# `scheduled:` lines (affected-suites prints every entry it will execute before running any of them,
# then a `schedule-end` marker; only the lines before the marker count, so a suite that prints a
# `scheduled:` line of its own into the same log — serial mode streams suite stdout there — cannot
# fake an entry, and a log without the marker is read as if every scheduled line counted) minus
# the entries that printed an rc line — the selection is never re-read; only when the run never printed a
# single scheduled line does it fall back to `(selection unreadable)`. A kill counts as a timeout only on
# timeout's 124, or a 137 at or past the deadline (an OOM kill earlier is not).
#
# In a detached worktree of <merged>, runs
#   node scripts/affected-suites.js --base <base> --head <merged> --run --jobs <max(2, min(8, nproc/4)); AUTOPILOT_TEST_JOBS, then AUTOPILOT_POST_MERGE_JOBS override>
# (affected-suites runs the entries in that many parallel jobs, each with its own TMPDIR, under nice -n 10 / ionice -c3 here; its output lists stay in selection order)
# (wrapped in `heavy-run -m 4G --` when heavy-run is on PATH, so an OOM or CPU hog stays in its own scope)
# (the copy inside that worktree when it exists, otherwise this repo's script with --root).
# Every red is rerun once, alone, in a detached worktree of <base>. A red that is green on base
# (or absent there) is NEW. Any red that never finishes its base comparison (cut run, deadline
# spent before the rerun, rerun timed out, base worktree add failed) leaves new_red_unknown
# true, so the verdict fails closed (never green). Writes <out>/post-merge-<short>.json and keeps <out>/post-merge.json as a copy of
# the latest (back-to-back runs on the same clone do not overwrite each other):
#   {merged, base, selected, red, new_red:[paths], wall_s, timed_out, not_finished:[paths, base reruns as base:<path>], new_red_unknown, base_error}
# Every finished run sends one completion line to <notify> (the TIMEOUT line above when cut):
#   green: "post-merge GREEN on <short>: N suite(s)"; new red: "post-merge NEW red on <short>: <paths>; revert with git revert -m 1 <merged>";
#   a failed base comparison sends its BASE COMPARE FAILED line; the over-90-min line, when set, is sent before the completion line.
# Then writes a merge-gate receipt (scripts/gate-receipt.js: green = no new red, red = any new red) as a git note pushed to origin;
# AUTOPILOT_GATE_RECEIPT=off skips it. If the fleet binary is not on PATH, prints the line and exits 4.
# Exit: 0 no new red, 1 new red, 2 usage or a run that produced no rc lines, 3 timed out, 4 fleet absent, 5 --once and the sha is already running, 143/130 stopped by TERM/INT (child group killed, worktrees removed).
# Contract: this header. Called once per release train, not after each merge (CLAUDE.md Process rules).

set -u

MERGED= BASE= NOTIFY= OUT= MAX_MIN=${AUTOPILOT_POST_MERGE_MAX_MIN:-90} ONCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --merged) [ $# -ge 2 ] || { echo "post-merge-suite: --merged needs a value" >&2; exit 2; }; MERGED=${2:-}; shift 2 ;;
    --base) [ $# -ge 2 ] || { echo "post-merge-suite: --base needs a value" >&2; exit 2; }; BASE=${2:-}; shift 2 ;;
    --notify) [ $# -ge 2 ] || { echo "post-merge-suite: --notify needs a value" >&2; exit 2; }; NOTIFY=${2:-}; shift 2 ;;
    --out) [ $# -ge 2 ] || { echo "post-merge-suite: --out needs a value" >&2; exit 2; }; OUT=${2:-}; shift 2 ;;
    --max-min) [ $# -ge 2 ] || { echo "post-merge-suite: --max-min needs a value" >&2; exit 2; }; MAX_MIN=${2:-}; shift 2 ;;
    --once) ONCE=1; shift ;;
    --help|-h) sed -n '2,42p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "post-merge-suite: unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$MERGED" ] || [ -z "$BASE" ] || [ -z "$NOTIFY" ]; then
  echo "post-merge-suite: need --merged <sha> --base <sha> --notify <address>" >&2
  exit 2
fi
if ! [[ "$MAX_MIN" =~ ^[1-9][0-9]*$ ]]; then echo "post-merge-suite: --max-min needs a positive whole number of minutes" >&2; exit 2; fi
# Test seam: AUTOPILOT_TEST_POST_MERGE_MAX_S replaces the cap in seconds.
max_s=$((MAX_MIN * 60))
if [[ "${AUTOPILOT_TEST_POST_MERGE_MAX_S:-}" =~ ^[1-9][0-9]*$ ]]; then max_s=$AUTOPILOT_TEST_POST_MERGE_MAX_S; fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SCRIPT_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "post-merge-suite: not in a git repo" >&2; exit 2; }
# --once: dedupe repeat calls for the same merged sha, before any worktree or test runs.
if [ "$ONCE" = 1 ]; then
  once_sha=$(git -C "$ROOT" rev-parse --verify "$MERGED^{commit}") || exit 2
  once_receipt() { # <sha>: green|red when a well-formed receipt note exists for <sha>, else nothing
    git -C "$ROOT" notes --ref=refs/notes/merge-gate-receipts show "$1" 2>/dev/null | node -e '
      let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);if(j&&j.sha===process.argv[1]&&/^(green|red)$/.test(j.result))process.stdout.write(j.result)}catch{}});' "$1"
  }
  once_skip() { # <sha>: print the receipt line and exit (0 green / 1 red); return 1 when none exists
    local r; r=$(once_receipt "$1")
    [ -n "$r" ] || return 1
    echo "post-merge-suite: receipt exists sha=$1 result=$r"
    if [ "$r" = green ]; then exit 0; else exit 1; fi
  }
  once_skip "$once_sha"
  # Per-sha run lock, held on fd 9 until this script exits. The two spawns that run tests close
  # fd 9 in the child (9>&- is a no-op without --once) so a lingering suite process cannot hold it.
  once_lock_dir="${XDG_STATE_HOME:-$HOME/.local/state}/autopilot-dev/post-merge-once"
  mkdir -p "$once_lock_dir" 2>/dev/null
  if ! { exec 9>"$once_lock_dir/$once_sha.lock"; } 2>/dev/null; then
    echo "post-merge-suite: --once cannot open the run lock in $once_lock_dir" >&2
    exit 2
  fi
  flock -n 9 || { echo "post-merge-suite: already running sha=$once_sha"; exit 5; }
  once_skip "$once_sha"  # re-check after the lock: a run may have finished in between
fi
if [ -z "$OUT" ]; then OUT=$ROOT; fi
mkdir -p "$OUT"

full_m=$(git -C "$ROOT" rev-parse "$MERGED") || exit 2
full_b=$(git -C "$ROOT" rev-parse "$BASE") || exit 2
short=$(git -C "$ROOT" rev-parse --short "$full_m")
jobs=$(nproc 2>/dev/null || echo 2)
jobs=$((jobs / 4))
if [ "$jobs" -lt 2 ]; then jobs=2; fi
if [ "$jobs" -gt 8 ]; then jobs=8; fi  # ceiling: full mode shares HOME across jobs, and IO per 15 min is what the courier runaway alarm counts
if [[ "${AUTOPILOT_TEST_JOBS:-}" =~ ^[1-9][0-9]*$ ]]; then jobs=$AUTOPILOT_TEST_JOBS; fi
if [[ "${AUTOPILOT_POST_MERGE_JOBS:-}" =~ ^[1-9][0-9]*$ ]]; then jobs=$AUTOPILOT_POST_MERGE_JOBS; fi

# Two full worktrees (about 200 MB each) plus logs: on the big-scratch disk, not the root partition (fleet 01M97NTZ8X).
big_tmp=$(node "$SCRIPT_DIR/lib/big-tmp.js" 2>/dev/null) || big_tmp=""
[ -n "$big_tmp" ] && [ -d "$big_tmp" ] || big_tmp="${TMPDIR:-/tmp}"
case "$big_tmp" in /*) ;; *) big_tmp="$PWD/$big_tmp" ;; esac  # a relative TMPDIR must not reach git worktree add
tmp=$(mktemp -d "$big_tmp/post-merge-suite.XXXXXX")
wt=$tmp/merged
basewt=$tmp/base
cleanup() {
  git -C "$ROOT" worktree remove --force "$wt" >/dev/null 2>&1 || true
  git -C "$ROOT" worktree remove --force "$basewt" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT
# TERM/INT (kill, TaskStop, Ctrl-C): every long child runs in the background under `wait`, so the trap fires at once. It
# signals the child's own process group (timeout makes itself a group leader, so killing this shell alone left the
# suites running for hours), waits up to 5 s, KILLs the group, removes this run's worktrees and exits 143/130.
child=
on_signal() {
  trap - TERM INT
  if [ -n "$child" ]; then
    kill -TERM -- "-$child" 2>/dev/null || kill -TERM "$child" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50; do
      kill -0 "$child" 2>/dev/null || break
      sleep 0.1
    done
    kill -KILL -- "-$child" 2>/dev/null || kill -KILL "$child" 2>/dev/null
  fi
  cleanup
  exit "$1"
}
trap 'on_signal 143' TERM
trap 'on_signal 130' INT
# Runs "$@" in the background and waits, so a TERM/INT reaches on_signal without waiting for the child to end.
run_bg() { "$@" 9>&- & child=$!; wait "$child"; local rc=$?; child=; return "$rc"; }

git -C "$ROOT" worktree add --detach "$wt" "$full_m" >/dev/null || { echo "post-merge-suite: worktree add failed for $full_m" >&2; exit 2; }

start=$(date +%s)
deadline=$((start + max_s))
# Seconds left before the shared deadline (0 when spent). Test seam: AUTOPILOT_TEST_POST_MERGE_LEFT=0 pins it to spent;
# any other value is ignored (a positive pin shortened the base rerun timeout, and its 137 before the deadline
# escaped is_cap, leaving the comparison undecided while the verdict could go green — 01M9X3DBGC RED2).
left() { local n=$((deadline - $(date +%s))); if [ "$n" -lt 0 ]; then n=0; fi; if [ "${AUTOPILOT_TEST_POST_MERGE_LEFT:-}" = 0 ]; then n=0; fi; echo "$n"; }
# A kill is the cap only on timeout's own 124, or a 137 (KILL after -k) at or past the deadline; an earlier 137 is an OOM kill.
is_cap() { [ "$1" -eq 124 ] || { [ "$1" -eq 137 ] && [ "$(date +%s)" -ge "$deadline" ]; }; }
log=$tmp/run.out
# timeout runs the command in its own process group and signals the whole group on expiry (KILL 30 s later).
hr=(timeout -k 30 "${max_s}s")
if command -v heavy-run >/dev/null 2>&1; then hr+=(heavy-run -m 4G --); fi
# Low CPU and IO priority so a parallel run does not starve other work on the host.
if command -v nice >/dev/null 2>&1; then hr+=(nice -n 10); fi
if command -v ionice >/dev/null 2>&1; then hr+=(ionice -c3); fi
if [ -f "$wt/scripts/affected-suites.js" ]; then
  sel=(node "$wt/scripts/affected-suites.js" --base "$full_b" --head "$full_m")
else
  sel=(node "$SCRIPT_ROOT/scripts/affected-suites.js" --root "$wt" --base "$full_b" --head "$full_m")
fi
# AUTOPILOT_MODS_REAL_CLAUDE (mods/lib/real-claude-env.sh) is passed through unchanged to the affected run
# and its base reruns; unset or empty keeps the sentinel claude (rc 97) behaviour.
mods_real_claude="${AUTOPILOT_MODS_REAL_CLAUDE:-}"
if [ -n "$mods_real_claude" ]; then
  export AUTOPILOT_MODS_REAL_CLAUDE="$mods_real_claude"
fi
run_bg "${hr[@]}" "${sel[@]}" --run --jobs "$jobs" >"$log" 2>"$tmp/run.err"
st=$?
cat "$log"
timed_out=0
run_cut=0
if is_cap "$st"; then timed_out=1; run_cut=1; fi

declare -A RC
declare -A SCHED
order=()
sched=()
sched_closed=0
while IFS= read -r line; do
  case "$line" in
    schedule-end)
      # affected-suites prints this after the scheduled block, before the first entry runs. Serial
      # runs stream suite stdout into this same log, so a suite that prints its own `scheduled:`
      # line must not extend the list after the marker (a log without the marker, from an older
      # affected-suites, keeps the previous read: every scheduled line counts).
      sched_closed=1
      ;;
    scheduled:*)
      # affected-suites prints every entry it will execute, before running any of them.
      if [ "$sched_closed" -eq 0 ]; then
        path=${line#scheduled: }
        if [ -n "$path" ] && [ -z "${SCHED[$path]+x}" ]; then SCHED[$path]=1; sched+=("$path"); fi
      fi
      ;;
    rc=*)
      rest=${line#rc=}
      code=${rest%% *}
      path=${rest#* }
      if [ -z "${RC[$path]+x}" ]; then order+=("$path"); fi
      RC[$path]=$code
      ;;
  esac
done <"$log"

if [ "${#order[@]}" -eq 0 ] && [ "$st" -ne 0 ] && [ "$timed_out" -eq 0 ]; then
  cat "$tmp/run.err" >&2
  exit "$st"
fi

red=()
for p in "${order[@]+"${order[@]}"}"; do
  if [ "${RC[$p]}" -ne 0 ]; then red+=("$p"); fi
done

new_red=()
not_finished=()
# Base-comparison failure state: when any red cannot finish its base comparison (the base
# worktree add, the deadline spent before a rerun, a rerun that times out, or a cut run that
# skips the reruns), new_red cannot be judged. We record WHY and flag the verdict unknown so
# it fails closed (never green) instead of exiting before the summary JSON.
base_unknown=0
base_err=""
if [ "$run_cut" -eq 1 ]; then
  # The affected run was cut: the scheduled entries that printed no rc line are not finished.
  # sched comes from the run's own scheduled: lines, so the selection is never re-read (the
  # bounded re-read was slow, and a full-mode selection carries no suite list at all).
  for p in "${sched[@]+"${sched[@]}"}"; do
    if [ -z "${RC[$p]+x}" ]; then not_finished+=("$p"); fi
  done
  if [ "${#sched[@]}" -eq 0 ]; then not_finished+=("(selection unreadable)"); fi
  if [ "${#red[@]}" -gt 0 ]; then
    # The run was cut: these reds printed an rc line, but their base reruns never ran.
    base_unknown=1
    base_err="run cut at the deadline; red without base comparison: ${red[*]}"
    echo "post-merge-suite: $base_err" >&2
  fi
elif [ "${#red[@]}" -gt 0 ]; then
  # Any failure here marks the base comparison unknown (fail closed) rather than exiting before
  # the summary JSON. The seam lets the test force the failure without a real git fault.
  wt_add_rc=0
  wt_add_out=""
  if [ -n "${AUTOPILOT_TEST_POST_MERGE_BASE_WT_FAIL:-}" ]; then
    wt_add_rc=1
    wt_add_out="test seam: AUTOPILOT_TEST_POST_MERGE_BASE_WT_FAIL forced the base worktree add to fail"
  else
    wt_add_out="$(git -C "$ROOT" worktree add --detach "$basewt" "$full_b" 2>&1)" || wt_add_rc=$?
  fi
  if [ "$wt_add_rc" -ne 0 ]; then
    base_unknown=1
    base_err="base worktree add failed for ${full_b}: $(printf '%s' "$wt_add_out" | head -c 300 | tr '\n' ' ')"
    echo "post-merge-suite: $base_err" >&2
  else
    for p in "${red[@]}"; do
      if [ ! -f "$basewt/$p" ]; then new_red+=("$p"); continue; fi
      rem=$(left)
      if [ "$rem" -le 0 ]; then
        timed_out=1
        not_finished+=("base:$p")
        base_unknown=1
        base_err="deadline spent before the base rerun of $p"
        echo "post-merge-suite: $base_err" >&2
        continue
      fi
      if [[ "$p" == *.test.js ]]; then rr=(node --test "$p"); else rr=(bash "$p"); fi
      (cd "$basewt" && exec timeout -k 10 "${rem}s" "${rr[@]}") 9>&- >"$tmp/base.out" 2>"$tmp/base.err" &
      child=$!; wait "$child"; brc=$?; child=
      if is_cap "$brc"; then
        timed_out=1
        not_finished+=("base:$p")
        base_unknown=1
        base_err="base rerun of $p timed out"
        echo "post-merge-suite: $base_err" >&2
        continue
      fi
      if [ "$brc" -eq 0 ]; then new_red+=("$p"); fi
    done
  fi
fi

end=$(date +%s)
wall=$((end - start))
# Test seam: AUTOPILOT_TEST_POST_MERGE_WALL_S replaces the measured wall for the 90-minute gate only.
gate_wall=$wall
if [ -n "${AUTOPILOT_TEST_POST_MERGE_WALL_S:-}" ]; then gate_wall=$AUTOPILOT_TEST_POST_MERGE_WALL_S; fi
over_line=
if [ "$gate_wall" -gt 5400 ] && [ "$timed_out" -eq 0 ]; then
  over_min=$((gate_wall / 60))
  over_line="post-merge suite took ${over_min} min on ${short}, over 90"
fi
: >"$tmp/red.list"
: >"$tmp/new.list"
: >"$tmp/nf.list"
if [ "${#not_finished[@]}" -gt 0 ]; then printf '%s\n' "${not_finished[@]}" >"$tmp/nf.list"; fi
if [ "${#red[@]}" -gt 0 ]; then printf '%s\n' "${red[@]}" >"$tmp/red.list"; fi
if [ "${#new_red[@]}" -gt 0 ]; then printf '%s\n' "${new_red[@]}" >"$tmp/new.list"; fi

node "$SCRIPT_ROOT/scripts/gate-time-watch.js" >&2 || echo "post-merge-suite: gate-time-watch exited non-zero (ignored)" >&2

# Merge-gate receipt for the fleet rollout train: green = no NEW red, red = any NEW red. A failed receipt write never changes this script's verdict.
receipt_result=green
# Unknown new_red (base comparison failed) fails closed: it is red, never green.
if [ "${#new_red[@]}" -gt 0 ] || [ "$timed_out" -eq 1 ] || [ "$base_unknown" -eq 1 ]; then receipt_result=red; fi
if [ "${AUTOPILOT_GATE_RECEIPT:-on}" != off ]; then
  node "$SCRIPT_ROOT/scripts/gate-receipt.js" --sha "$full_m" --result "$receipt_result" --repo "$ROOT" >&2 || echo "post-merge-suite: gate-receipt exited non-zero (ignored)" >&2
fi

node - "$OUT/post-merge-${short}.json" "$full_m" "$full_b" "$wall" "${#order[@]}" "$tmp/red.list" "$tmp/new.list" "$timed_out" "$tmp/nf.list" "$base_unknown" "$base_err" <<'JS'
const fs = require('fs');
const [out, merged, base, wall, selected, redFile, newFile, timedOut, nfFile, baseUnknown, baseError] = process.argv.slice(2);
const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
fs.writeFileSync(out, JSON.stringify({
  merged, base, selected: Number(selected), red: lines(redFile), new_red: lines(newFile), wall_s: Number(wall),
  timed_out: timedOut === '1', not_finished: lines(nfFile),
  new_red_unknown: baseUnknown === '1', base_error: baseError,
}) + '\n');
JS
# post-merge.json keeps pointing at the latest run; the per-sha file is what back-to-back runs
# on the same clone must not overwrite (01MA3VE0BY90MYRCHKKQAGH0XP).
cp "$OUT/post-merge-${short}.json" "$OUT/post-merge.json"

if [ "$timed_out" -eq 1 ]; then
  nf=$(IFS=' '; echo "${not_finished[*]+"${not_finished[*]}"}")
  rs=$(IFS=' '; echo "${red[*]+"${red[*]}"}")
  ns=$(IFS=' '; echo "${new_red[*]+"${new_red[*]}"}")
  line="post-merge TIMEOUT on ${short} after $((max_s / 60)) min: ${#order[@]} suite(s) finished, ${#red[@]} red so far; not finished: ${nf:-(none listed)}; red: ${rs:-none}; new red: ${ns:-none}; rerun or revert with git revert -m 1 ${short}"
  if ! command -v fleet >/dev/null 2>&1; then printf '%s\n' "$line"; exit 4; fi
  fleet send "$NOTIFY" "$line"
  exit 3
fi

# Every finished run sends exactly one completion line, so the caller can tell green from
# "not done yet" (01MA3VE0BY90MYRCHKKQAGH0XP).
green_line="post-merge GREEN on ${short}: ${#order[@]} suite(s)"
line="$green_line"
if [ "${#new_red[@]}" -gt 0 ]; then
  paths=$(IFS=' '; echo "${new_red[*]}")
  line="post-merge NEW red on ${short}: ${paths}; revert with git revert -m 1 ${full_m}"
elif [ "$base_unknown" -eq 1 ]; then
  line="post-merge BASE COMPARE FAILED on ${short}: ${base_err}; new_red unknown (treated as red); rerun or revert with git revert -m 1 ${short}"
fi
if ! command -v fleet >/dev/null 2>&1; then
  if [ -n "$over_line" ]; then printf '%s\n' "$over_line"; fi
  printf '%s\n' "$line"
  exit 4
fi
if [ -n "$over_line" ]; then fleet send "$NOTIFY" "$over_line"; fi
fleet send "$NOTIFY" "$line"
[ "$line" = "$green_line" ] && exit 0
exit 1
