#!/usr/bin/env bash
# Same scenario through the bash commit-quiet loop and ap-watch-commit.
# Exit code of the supervisor and whether the leader is still alive must match.
# Both sides go through _supervise_commit_quiet, so the way the shell starts the
# watcher (flags, environment) is part of what is compared.
# AUTOPILOT_AP_WATCH_COMMIT must be the built binary. Pass "measure" to also
# time a 60s idle leader (CPU ms and poll wakes, old beside new).
set -u
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN="${AUTOPILOT_AP_WATCH_COMMIT:-}"
[ -n "$BIN" ] && [ -x "$BIN" ] || { echo "skip: set AUTOPILOT_AP_WATCH_COMMIT" >&2; exit 0; }
. "$ROOT/hooks/tests/lib.sh"

SCRATCH="$ROOT/.scratch/ap-watch-parity-$$"
mkdir -p "$SCRATCH"
export TMPDIR="$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT

fail() { echo "FAIL $*" >&2; exit 1; }
pass=0
ok() { pass=$((pass + 1)); echo "ok $*"; }

LIB="$SCRATCH/lib.sh"
awk '
  /^_watchdog_proc_stat_rest\(\)/ {p=1}
  /^_watchdog_proc_starttime\(\)/ {p=1}
  /^_worker_has_busy_descendant\(\)/ {p=1}
  /^wt_gitfile_resolve\(\)/ {p=1}
  /^wt_gitfile_check\(\)/ {p=1}
  /^_wt_safe_run\(\)/ {p=1}
  /^_wt_junk_excludes_file\(\)/ {p=1}
  /^_wt_git\(\)/ {p=1}
  /^_cq_diag\(\)/ {p=1}
  /^_ap_watch_commit_bin\(\)/ {p=1}
  /^_cq_leader_identity\(\)/ {p=1}
  /^_cq_group_members\(\)/ {p=1}
  /^_cq_still_live\(\)/ {p=1}
  /^_supervise_commit_quiet\(\)/ {p=1}
  p { print }
  p && /^}$/ { p=0 }
' "$ROOT/scripts/dispatch-hetero.sh" > "$LIB"
[ -s "$LIB" ] || fail "extract bash helpers"
# shellcheck disable=SC1090
. "$LIB"
_cq_diag() { return 0; }
_watchdog_signal_worker() { kill "-$1" "-${WORKER_SID:?}" 2>/dev/null || true; }
_worker_tree_diag() { printf ''; }

# The watcher as the shell starts it, with every exit code on record: a code
# other than 0 sends the shell to its own loop, which would compare old with old.
NATIVE_LOG="$SCRATCH/native.log"
WRAP="$SCRATCH/ap-watch-commit-logged"
cat > "$WRAP" <<EOF
#!/usr/bin/env bash
printf 'start %s\\n' "\$*" >> "$NATIVE_LOG"
"$BIN" "\$@"
rc=\$?
printf 'rc %s\\n' "\$rc" >> "$NATIVE_LOG"
exit "\$rc"
EOF
chmod +x "$WRAP"

DRIVE="$SCRATCH/drive.sh"
cat > "$DRIVE" <<EOF
. "$LIB"
_watchdog_signal_worker() { printf '%s\\n' "\$1" >> "\${SIGNAL_LOG:-/dev/null}"; kill "-\$1" "-\${WORKER_SID:?}" 2>/dev/null || true; }
_worker_tree_diag() { printf ''; }
# Not exported, as in the dispatcher.
WT_GITFILE_EXPECTED="\$DRIVE_GITDIR"
[ "\$DRIVE_TAG" != old ] || _ap_watch_commit_bin() { return 1; }
[ -z "\${DRIVE_EXTRA:-}" ] || . "\$DRIVE_EXTRA"
_supervise_commit_quiet "\$1"
printf '%s %s\\n' "\$?" "\${COMMIT_QUIET_ENDED:-0}"
EOF

starttime_of() {
  local s rest
  IFS= read -r s < "/proc/$1/stat" || return 1
  rest="${s##*) }"
  # shellcheck disable=SC2086
  set -- $rest
  printf '%s' "${20:-}"
}

prep_wt() {
  local origin="$1" wt="$2" mode="$3"
  git init -q -b main "$origin"
  git -C "$origin" config user.email t@example.com
  git -C "$origin" config user.name t
  echo base > "$origin/a.txt"
  git -C "$origin" add a.txt
  git -C "$origin" commit -q -m base
  git -C "$origin" worktree add -q -b lane "$wt"
  if [ "$mode" = "committed" ]; then
    echo more >> "$wt/a.txt"
    git -C "$wt" add a.txt
    git -C "$wt" commit -q -m more
  fi
  if [ "$mode" = "dirty" ]; then
    echo more >> "$wt/a.txt"
    git -C "$wt" add a.txt
    git -C "$wt" commit -q -m more
    echo dirty > "$wt/untracked.txt"
  fi
  if [ "$mode" = "junk" ]; then
    echo more >> "$wt/a.txt"
    git -C "$wt" add a.txt
    git -C "$wt" commit -q -m more
    mkdir -p "$wt/target/release"
    echo obj > "$wt/target/release/out.o"
  fi
  if [ "$mode" = "orphan" ]; then
    git -C "$wt" checkout -q --orphan unrelated
    git -C "$wt" commit -q -m orphan
  fi
}

# run_one tag rp wt log base diff quiet gitdir cap_s -> prints "rc signalled"
run_one() {
  local tag="$1" rp="$2" wt="$3" log="$4" base="$5" diff="$6" quiet="$7" gitdir="$8" cap="$9"
  local out rc=0
  : > "$NATIVE_LOG"
  out="$(
    export WT="$wt" LOG="$log" BASE_SHA="$base" DIFF_BASE_SHA="$diff"
    export COMMIT_QUIET_SECS="$quiet" WORKER_RP_START WORKER_SID
    export DRIVE_GITDIR="$gitdir" DRIVE_TAG="$tag" DRIVE_EXTRA="${DRIVE_EXTRA:-}" SIGNAL_LOG="${SIGNAL_LOG:-}"
    export SCRATCH="$SCRATCH_FLAG" HETERO_COMMIT_QUIET_POLL="${POLL:-$quiet}"
    export AUTOPILOT_AP_WATCH_COMMIT="$WRAP"
    unset AUTOPILOT_NATIVE_BIN_DIR AUTOPILOT_HETERO_CQ_DIAG WT_GITFILE_EXPECTED
    timeout "$cap" bash "$DRIVE" "$rp"
  )" || rc=$?
  if [ "$tag" = "old" ]; then
    [ ! -s "$NATIVE_LOG" ] || fail "the old side started the native watcher"
  else
    grep -q '^start ' "$NATIVE_LOG" || fail "the new side never started the native watcher"
    ! grep -q '^rc [1-9]' "$NATIVE_LOG" || fail "the native watcher gave up: $(cat "$NATIVE_LOG")"
  fi
  if [ "$rc" -eq 124 ]; then
    printf '124 0\n'
    return 0
  fi
  printf '%s\n' "$out"
}

still_alive() { kill -0 "$1" 2>/dev/null; }

reap() {
  local sid="$1" rp="$2"
  kill -KILL -"$sid" 2>/dev/null || true
  wait "$rp" 2>/dev/null || true
}

# compare name mode spawn_fn quiet cap
compare() {
  local name="$1" mode="$2" spawn="$3" quiet="$4" cap="$5"
  local tag wt origin log gitdir base diff rp st sid res alive_flag
  local -a results=() alives=()
  for tag in old new; do
    origin="$SCRATCH/$name-$tag/origin"
    wt="$SCRATCH/$name-$tag/wt"
    log="$SCRATCH/$name-$tag/agent.log"
    mkdir -p "$SCRATCH/$name-$tag"
    prep_wt "$origin" "$wt" "$mode"
    gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
    if [ "$mode" = "base" ] || [ "$mode" = "orphan" ]; then
      base="$(git -C "$wt" rev-parse HEAD)"
    else
      base="$(git -C "$wt" rev-parse HEAD~1)"
    fi
    diff="$base"
    : > "$log"
    rp="$($spawn)" || fail "$name spawn"
    st="$(starttime_of "$rp")" || fail "$name starttime $rp"
    sid="$(ps -o pgid= -p "$rp" | tr -d ' ')"
    WORKER_RP_START="$st"
    WORKER_SID="$sid"
    if [ "$name" = "log-grows" ]; then
      ( while still_alive "$rp"; do echo line >> "$log"; sleep 0.3; done ) &
      echo $! > "$SCRATCH/$name-$tag.writer"
    fi
    if [ "$name" = "proc-unreadable" ]; then
      chmod a-r "/proc/$rp/stat" 2>/dev/null || true
    fi
    if [ "$mode" = "orphan" ]; then base="$(git -C "$origin" rev-parse main)"; diff="$base"; fi
    res="$(run_one "$tag" "$rp" "$wt" "$log" "$base" "$diff" "$quiet" "$gitdir" "$cap")" || fail "$name $tag run"
    if still_alive "$rp"; then alive_flag=1; else alive_flag=0; fi
    results+=("$res")
    alives+=("$alive_flag")
    if [ "$name" = "log-grows" ]; then
      kill "$(cat "$SCRATCH/$name-$tag.writer")" 2>/dev/null || true
    fi
    reap "$sid" "$rp"
  done
  [ "${results[0]}" = "${results[1]}" ] || fail "$name result old=${results[0]} new=${results[1]}"
  [ "${alives[0]}" = "${alives[1]}" ] || fail "$name alive old=${alives[0]} new=${alives[1]}"
  LAST_RESULT="${results[0]}"
  ok "$name result=${results[0]} alive=${alives[0]}"
}

spawn_sleep() { setsid sleep 40 >/dev/null 2>&1 & echo $!; }
spawn_busy() { setsid bash -c 'sleep 40 & wait' >/dev/null 2>&1 & echo $!; }
spawn_short() { setsid sleep 1 >/dev/null 2>&1 & echo $!; }
spawn_setsid_idle() { setsid bash -c 'exec -a setsid sleep 40' >/dev/null 2>&1 & echo $!; }
spawn_env_idle() { setsid bash -c 'exec -a env sleep 40' >/dev/null 2>&1 & echo $!; }
spawn_bwrap_idle() { setsid bash -c 'exec -a bwrap sleep 40' >/dev/null 2>&1 & echo $!; }
spawn_bwrap_busy() { setsid bash -c 'exec -a bwrap bash -c "sleep 40 & wait"' >/dev/null 2>&1 & echo $!; }
spawn_zombie() { setsid python3 -c 'import os,time; os.fork() or os._exit(0); time.sleep(40)' >/dev/null 2>&1 & echo $!; }

# Real wrapper names (comm comes from the file name, not from argv0) that stay
# alive above one idle worker.
WRAPDIR="$SCRATCH/wrap"
mkdir -p "$WRAPDIR"
for w in setsid env bwrap; do ln -s "$(command -v bash)" "$WRAPDIR/$w"; done
spawn_hop() { setsid "$WRAPDIR/$1" -c 'sleep 40 & wait' >/dev/null 2>&1 & echo $!; }
spawn_hop_setsid() { spawn_hop setsid; }
spawn_hop_env() { spawn_hop env; }
spawn_hop_bwrap() { spawn_hop bwrap; }

SCRATCH_FLAG=0
compare committed-quiet committed spawn_sleep 2 12
compare tests-still-running committed spawn_busy 2 6
compare log-grows committed spawn_sleep 2 6
compare dirty-tree dirty spawn_sleep 2 6
compare leader-exits committed spawn_short 30 8
compare wrap-setsid committed spawn_setsid_idle 2 12
compare wrap-env committed spawn_env_idle 2 12
compare wrap-bwrap committed spawn_bwrap_idle 2 12
compare wrap-bwrap-busy committed spawn_bwrap_busy 2 6
compare zombie-child committed spawn_zombie 2 12
compare hop-setsid committed spawn_hop_setsid 2 12
compare hop-env committed spawn_hop_env 2 12
compare hop-bwrap committed spawn_hop_bwrap 2 12
# Build junk the shell excludes from status must not look dirty to the watcher.
compare junk-target junk spawn_sleep 2 12
# HEAD that does not descend from base: never quiet, except in scratch mode.
# With --scratch passed by mistake the first of these ends the worker.
compare unrelated-head orphan spawn_sleep 2 8
SCRATCH_FLAG=1
compare unrelated-head-scratch orphan spawn_sleep 2 12
SCRATCH_FLAG=0
[ "${LAST_RESULT}" = "0 1" ] || fail "scratch mode did not end the worker: $LAST_RESULT"

# setup_one name tag mode: one worktree; sets wt log gitdir base.
setup_one() {
  mkdir -p "$SCRATCH/$1-$2"
  wt="$SCRATCH/$1-$2/wt"
  log="$SCRATCH/$1-$2/agent.log"
  prep_wt "$SCRATCH/$1-$2/origin" "$wt" "$3"
  gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
  base="$(git -C "$wt" rev-parse HEAD~1)"
  : > "$log"
}
# adopt pid: record it as the leader; sets sid.
adopt() {
  WORKER_RP_START="$(starttime_of "$1")" || fail "starttime $1"
  sid="$(ps -o pgid= -p "$1" | tr -d ' ')"
  WORKER_SID="$sid"
}
now_ms() { echo $(($(date +%s%N) / 1000000)); }

# The leader ends on TERM, a member of its group ignores it: the member must get
# KILL after the grace period.
group_survivor() {
  local tag wt log gitdir base rp sid res member
  for tag in old new; do
    setup_one group-survivor "$tag" committed
    member="$SCRATCH/group-survivor-$tag/member"
    rp="$(MEMBER="$member" setsid "$WRAPDIR/bwrap" -c '
      trap "exit 0" TERM
      ( trap "" TERM; echo "$BASHPID" > "$MEMBER"; exec sleep 60 ) &
      wait' >/dev/null 2>&1 & echo $!)"
    while [ ! -s "$member" ]; do sleep 0.05; done
    adopt "$rp"
    res="$(run_one "$tag" "$rp" "$wt" "$log" "$base" "$base" 2 "$gitdir" 25)" || fail "group-survivor $tag run"
    sleep 0.2
    [ "$res" = "0 1" ] || fail "group-survivor $tag result $res"
    ! still_alive "$rp" || fail "group-survivor $tag leader still alive"
    ! still_alive "$(cat "$member")" || { reap "$sid" "$rp"; fail "group-survivor $tag member outlived the grace period"; }
  done
  ok "group-survivor killed after grace (old and new)"
}
group_survivor

# A recorded member whose number now belongs to another process is not live, so
# it is never signalled. (The native side has the same case as a unit test.)
member_reuse() {
  local rp st
  rp="$(spawn_sleep)"
  st="$(starttime_of "$rp")"
  [ "$(_cq_still_live "$rp $st")" = "$rp $st" ] || fail "member-reuse: the real member is not live"
  [ -z "$(_cq_still_live "$rp $((st + 1))")" ] || fail "member-reuse: a reused number passes"
  reap "$rp" "$rp"
  ok "member-reuse: a reused number is not signalled"
}
member_reuse

# Bash loop: an identity it cannot read is busy (no TERM); unreadable only after
# TERM means no KILL.
identity_unreadable() {
  local wt log gitdir base rp sid res
  SIGNAL_LOG="$SCRATCH/identity.signals"
  DRIVE_EXTRA="$SCRATCH/identity.extra"
  setup_one identity-term old committed
  cat > "$DRIVE_EXTRA" <<'EOF'
eval "real_starttime() $(declare -f _watchdog_proc_starttime | tail -n +2)"
_watchdog_proc_starttime() {
  case " ${FUNCNAME[*]} " in *" _worker_has_busy_descendant "*) real_starttime "$1"; return ;; esac
  return 2
}
EOF
  : > "$SIGNAL_LOG"
  rp="$(spawn_sleep)"; adopt "$rp"
  res="$(run_one old "$rp" "$wt" "$log" "$base" "$base" 2 "$gitdir" 10)" || fail "identity-term run"
  still_alive "$rp" || fail "identity-term: signalled a leader it could not verify"
  [ "$res" = "124 0" ] && [ ! -s "$SIGNAL_LOG" ] || fail "identity-term res=$res signals=$(tr '\n' ' ' < "$SIGNAL_LOG")"
  reap "$sid" "$rp"

  setup_one identity-kill old committed
  cat > "$DRIVE_EXTRA" <<'EOF'
eval "real_starttime() $(declare -f _watchdog_proc_starttime | tail -n +2)"
_watchdog_proc_starttime() { [ ! -s "$SIGNAL_LOG" ] || return 2; real_starttime "$1"; }
EOF
  : > "$SIGNAL_LOG"
  rp="$(setsid bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 & echo $!)"; sleep 0.3; adopt "$rp"
  res="$(run_one old "$rp" "$wt" "$log" "$base" "$base" 2 "$gitdir" 25)" || fail "identity-kill run"
  still_alive "$rp" || fail "identity-kill: KILL sent to a leader it could not verify"
  [ "$(cat "$SIGNAL_LOG")" = TERM ] || fail "identity-kill signals=$(tr '\n' ' ' < "$SIGNAL_LOG")"
  reap "$sid" "$rp"
  SIGNAL_LOG=""
  DRIVE_EXTRA=""
  ok "identity-unreadable: bash loop sends neither TERM nor KILL"
}
identity_unreadable

# The tree is dirty for 1.5s inside the quiet window and clean again before it
# ends. The bash loop looks every poll and restarts; the watcher must as well.
dirty_inside_window() {
  local tag wt log gitdir base rp sid res t0 took
  for tag in old new; do
    setup_one dirty-inside "$tag" committed
    rp="$(spawn_sleep)"; adopt "$rp"
    ( sleep 5; echo x >> "$wt/a.txt"; sleep 1.5; git -C "$wt" checkout -q -- a.txt ) &
    t0="$(now_ms)"
    res="$(POLL=1 run_one "$tag" "$rp" "$wt" "$log" "$base" "$base" 4 "$gitdir" 30)" || fail "dirty-inside $tag run"
    took=$(($(now_ms) - t0))
    [ "$res" = "0 1" ] || fail "dirty-inside $tag result $res"
    [ "$took" -ge 9500 ] || fail "dirty-inside $tag ended after ${took}ms, less than 4s after the tree was clean again"
    reap "$sid" "$rp"
  done
  ok "dirty-inside-window restarts the window (old and new)"
}
dirty_inside_window

# Only ignored files change inside the window: no restart, as with git status.
ignored_inside_window() {
  local wt log gitdir base rp sid res t0 took
  setup_one ignored-inside new junk
  rp="$(spawn_sleep)"; adopt "$rp"
  ( sleep 4.5; echo y > "$wt/target/release/new.o"; mkdir -p "$wt/node_modules/m"; echo z > "$wt/node_modules/m/i.js" ) &
  t0="$(now_ms)"
  res="$(run_one new "$rp" "$wt" "$log" "$base" "$base" 3 "$gitdir" 20)" || fail "ignored-inside run"
  took=$(($(now_ms) - t0))
  [ "$res" = "0 1" ] && [ "$took" -lt 7300 ] || fail "ignored-inside result $res after ${took}ms"
  reap "$sid" "$rp"
  ok "ignored-inside-window does not restart the window (${took}ms)"
}
ignored_inside_window

# Pid reused: recorded starttime does not match. Neither side may signal.
pid_reuse() {
  local tag rp st sid res alive_flag wt origin log gitdir base
  local -a results=() alives=()
  for tag in old new; do
    origin="$SCRATCH/reuse-$tag/origin"
    wt="$SCRATCH/reuse-$tag/wt"
    log="$SCRATCH/reuse-$tag/agent.log"
    mkdir -p "$SCRATCH/reuse-$tag"
    prep_wt "$origin" "$wt" committed
    gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
    base="$(git -C "$wt" rev-parse HEAD~1)"
    : > "$log"
    rp="$(spawn_sleep)"
    st="$(starttime_of "$rp")"
    sid="$(ps -o pgid= -p "$rp" | tr -d ' ')"
    WORKER_RP_START=$((st + 1))
    WORKER_SID="$sid"
    res="$(run_one "$tag" "$rp" "$wt" "$log" "$base" "$base" 2 "$gitdir" 8)"
    if still_alive "$rp"; then alive_flag=1; else alive_flag=0; fi
    results+=("$res")
    alives+=("$alive_flag")
    reap "$sid" "$rp"
  done
  [ "${alives[0]}" = "1" ] && [ "${alives[1]}" = "1" ] || fail "pid-reuse killed a live leader old=${alives[0]} new=${alives[1]} res=${results[*]}"
  [ "${results[0]}" = "${results[1]}" ] || fail "pid-reuse result old=${results[0]} new=${results[1]}"
  ok "pid-reuse result=${results[0]} alive=1"
}
pid_reuse

# Unreadable /proc stat counts as busy: leader must still be alive when the cap hits.
if chmod a-r "/proc/$$/stat" 2>/dev/null && ! cat "/proc/$$/stat" >/dev/null 2>&1; then
  chmod a+r "/proc/$$/stat" 2>/dev/null || true
  compare proc-unreadable committed spawn_sleep 2 6
else
  chmod a+r "/proc/$$/stat" 2>/dev/null || true
  echo "note: this host ignores chmod on /proc; proc-unreadable uses a fixture for the native walker"
  fix="$SCRATCH/procfix/99"
  mkdir -p "$fix/task/99"
  printf '99 (x) S 1 99 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5\n' > "$fix/stat"
  chmod 000 "$fix/stat"
  mkdir -p "$fix/task/99"
  : > "$fix/task/99/children"
  AUTOPILOT_AP_WATCH_PROC="$SCRATCH/procfix" \
    timeout 4 "$BIN" --pid 99 --start 5 --log "$SCRATCH/none.log" \
      --worktree "$SCRATCH/reuse-new/wt" --base abc --diff-base abc --quiet 1 \
      >"$SCRATCH/fix.out" 2>"$SCRATCH/fix.err" || true
  # Cap hit with no stdout means it did not signal and did not treat the pid as gone.
  [ ! -s "$SCRATCH/fix.out" ] || fail "proc fixture produced $(cat "$SCRATCH/fix.out")"
  ok "proc-unreadable fixture stayed busy"
fi

if [ "${1:-}" = "measure" ]; then
  measure() {
    local tag="$1" rp wt origin log gitdir base sid st
    origin="$SCRATCH/meas-$tag/origin"
    wt="$SCRATCH/meas-$tag/wt"
    log="$SCRATCH/meas-$tag/agent.log"
    mkdir -p "$SCRATCH/meas-$tag"
    prep_wt "$origin" "$wt" base
    gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
    base="$(git -C "$wt" rev-parse HEAD)"
    : > "$log"
    rp="$(setsid sleep 60 >/dev/null 2>&1 & echo $!)"
    st="$(starttime_of "$rp")"
    sid="$(ps -o pgid= -p "$rp" | tr -d ' ')"
    WORKER_RP_START="$st"
    WORKER_SID="$sid"
    if [ "$tag" = "old" ]; then
      /usr/bin/time -f 'user_s=%U sys_s=%S' -o "$SCRATCH/meas-old.time" \
        bash -c '
          # shellcheck disable=SC1090
          . "'"$LIB"'"
          _cq_diag() { return 0; }
          _watchdog_signal_worker() { kill "-$1" "-${WORKER_SID:?}" 2>/dev/null || true; }
          export WT="'"$wt"'" LOG="'"$log"'" BASE_SHA="'"$base"'" DIFF_BASE_SHA="'"$base"'"
          export COMMIT_QUIET_SECS=120 WORKER_RP_START="'"$st"'" WORKER_SID="'"$sid"'"
          export WT_GITFILE_EXPECTED="'"$gitdir"'" HETERO_COMMIT_QUIET_POLL=10
          _ap_watch_commit_bin() { return 1; }
          before=$(awk "\$1==\"voluntary_ctxt_switches:\" {print \$2}" /proc/$$/status)
          _supervise_commit_quiet "'"$rp"'"
          after=$(awk "\$1==\"voluntary_ctxt_switches:\" {print \$2}" /proc/$$/status)
          echo wakes=$((after - before))
        ' > "$SCRATCH/meas-old.out"
    else
      AUTOPILOT_AP_WATCH_ACCOUNT=1 WT_GITFILE_EXPECTED="$gitdir" \
        /usr/bin/time -f 'user_s=%U sys_s=%S' -o "$SCRATCH/meas-new.time" \
        "$BIN" --pid "$rp" --start "$st" --log "$log" --worktree "$wt" \
          --base "$base" --diff-base "$base" --quiet 120 \
          >"$SCRATCH/meas-new.out" 2>"$SCRATCH/meas-new.err"
    fi
    reap "$sid" "$rp"
  }
  measure old & measure new &
  wait
  echo "MEASURE old $(tr '\n' ' ' < "$SCRATCH/meas-old.out") $(cat "$SCRATCH/meas-old.time")"
  echo "MEASURE new $(tr '\n' ' ' < "$SCRATCH/meas-new.err") $(cat "$SCRATCH/meas-new.time")"
fi

# Native-only regressions. The bash reference loop predates the head==base,
# branch-ref-stamp and pre-TERM recheck refinements, so these assert the native
# behaviour directly instead of old-vs-new equality.

# HEAD == base must never be eligible, even when diff-base is an older commit.
head_eq_base() {
  local tag rp st sid wt origin log gitdir base diff res alive_flag
  local -a results=() alives=()
  for tag in old new; do
    origin="$SCRATCH/head-eq-base-$tag/origin"
    wt="$SCRATCH/head-eq-base-$tag/wt"
    log="$SCRATCH/head-eq-base-$tag/agent.log"
    mkdir -p "$SCRATCH/head-eq-base-$tag"
    prep_wt "$origin" "$wt" committed
    gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
    base="$(git -C "$wt" rev-parse HEAD)"
    diff="$(git -C "$wt" rev-parse HEAD~1)"
    : > "$log"
    rp="$(spawn_sleep)" || fail "head-eq-base spawn"
    st="$(starttime_of "$rp")" || fail "head-eq-base starttime $rp"
    sid="$(ps -o pgid= -p "$rp" | tr -d ' ')"
    WORKER_RP_START="$st"
    WORKER_SID="$sid"
    res="$(run_one native "$rp" "$wt" "$log" "$base" "$diff" 1 "$gitdir" 5)"
    if still_alive "$rp"; then alive_flag=1; else alive_flag=0; fi
    results+=("$res")
    alives+=("$alive_flag")
    reap "$sid" "$rp"
  done
  [ "${results[0]}" = "124 0" ] && [ "${results[1]}" = "124 0" ] \
    || fail "head-eq-base signalled with HEAD==base: ${results[*]}"
  [ "${alives[0]}" = "1" ] && [ "${alives[1]}" = "1" ] || fail "head-eq-base killed a leader"
  ok "head-eq-base never signals (HEAD==base, older diff-base)"
}

# A branch-ref update (loose-ref rewrite in the common dir, HEAD file and
# packed-refs untouched) must reset the quiet window.
branch_ref_reset() {
  local wt origin log gitdir base rp st sid up c3 out rc t0 t1 elapsed
  wt="$SCRATCH/branch-ref-reset/wt"
  origin="$SCRATCH/branch-ref-reset/origin"
  log="$SCRATCH/branch-ref-reset/agent.log"
  mkdir -p "$SCRATCH/branch-ref-reset"
  prep_wt "$origin" "$wt" committed
  gitdir="$(git -C "$wt" rev-parse --absolute-git-dir)"
  base="$(git -C "$wt" rev-parse HEAD~1)"
  : > "$log"
  # Commit object exists up front; the mid-run update only rewrites the ref.
  c3="$(git -C "$wt" commit-tree 'HEAD^{tree}' -p HEAD -m c3)"
  rp="$(spawn_sleep)" || fail "branch-ref-reset spawn"
  st="$(starttime_of "$rp")" || fail "branch-ref-reset starttime $rp"
  sid="$(ps -o pgid= -p "$rp" | tr -d ' ')"
  WORKER_RP_START="$st"
  WORKER_SID="$sid"
  ( sleep 1.2; git -C "$wt" update-ref refs/heads/lane "$c3" ) & up=$!
  t0=$(date +%s%N)
  out="$(WT_GITFILE_EXPECTED="$gitdir" timeout 8 "$BIN" --pid "$rp" --start "$st" \
    --log "$log" --worktree "$wt" --base "$base" --diff-base "$base" --quiet 1)"
  rc=$?
  t1=$(date +%s%N)
  kill "$up" 2>/dev/null || true
  elapsed=$(( (t1 - t0) / 1000000 ))
  [ "$out" = "quiet" ] || fail "branch-ref-reset did not settle (rc=$rc out=$out)"
  [ "$elapsed" -ge 2600 ] || fail "branch-ref-reset signalled before update+quiet: ${elapsed}ms"
  reap "$sid" "$rp"
  ok "branch-ref-reset defers signal past the ref update (${elapsed}ms)"
}

# A log write landing inside the final descendant/git check must defer the
# TERM by one window: pending events are re-fetched and re-compared first.
# A stand-in git writes the log at the end of the third status call. Calls one
# and two open the window, the third is the check before TERM, and the watcher
# waits for the call to end, so the write is always inside that check. The
# window restarted if three more status calls follow.
term_recheck() {
  local wt log gitdir base rp sid out rc calls dir="$SCRATCH/term-recheck-git"
  setup_one term-recheck new committed
  mkdir -p "$dir"
  : > "$dir/calls"
  cat > "$dir/git" <<EOF
#!/usr/bin/env bash
"$(command -v git)" "\$@"
rc=\$?
case " \$* " in
  *" status "*)
    echo s >> "$dir/calls"
    [ "\$(wc -l < "$dir/calls")" -ne 3 ] || echo x >> "$log"
    ;;
esac
exit "\$rc"
EOF
  chmod +x "$dir/git"
  rp="$(spawn_sleep)" || fail "term-recheck spawn"
  adopt "$rp"
  out="$(PATH="$dir:$PATH" WT_GITFILE_EXPECTED="$gitdir" timeout 20 "$BIN" --pid "$rp" --start "$WORKER_RP_START" \
    --log "$log" --worktree "$wt" --base "$base" --diff-base "$base" --quiet 1)"
  rc=$?
  calls="$(wc -l < "$dir/calls")"
  reap "$sid" "$rp"
  [ "$out" = "quiet" ] || fail "term-recheck never settled (rc=$rc)"
  [ "$calls" -ge 6 ] || fail "term-recheck signalled despite in-window activity ($calls status calls)"
  ok "term-recheck defers TERM past in-window activity ($calls status calls)"
}

# The native wait program erroring must fall back to the original timed wait,
# so the supervision loop cannot retry-spin.
wait_event_error_fallback() {
  local stub t0 t1 rc
  # shellcheck disable=SC1090
  . "$ROOT/scripts/lib/dispatch-author-codex-transport.sh"
  stub="$SCRATCH/failing-watcher"
  printf '#!/usr/bin/env bash\nexit 2\n' > "$stub"
  chmod +x "$stub"
  AUTOPILOT_AP_WATCH_COMMIT="$stub" codex_transport_wait_event $$ 500
  rc=$?
  [ "$rc" -eq 1 ] || fail "wait-event-error: rc=$rc, expected the timed-sleep fallback (1)"
  t0=$(date +%s%N)
  for _ in 1 2 3; do
    AUTOPILOT_AP_WATCH_COMMIT="$stub" codex_transport_wait_event $$ 500 || true
  done
  t1=$(date +%s%N)
  [ $(( (t1 - t0) / 1000000 )) -ge 1400 ] || fail "wait-event-error: immediate retry-spin"
  ok "wait-event-error falls back to the timed sleep"
}

# codex author transport: the same fake worker through the 50ms loop and through
# the watcher. Prints "exit deadline_hit incomplete_tree".
FAKE_CODEX="$SCRATCH/fake-codex"
cat > "$FAKE_CODEX" <<'EOF'
#!/usr/bin/env bash
escape() { # a TERM-ignoring child in its own session, holding none of our files
  setsid bash -c 'trap "" TERM; setsid sleep 61 & echo "$! $$" > "$ESCAPEE"; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 &
  while [ ! -s "$ESCAPEE" ]; do sleep 0.02; done
  sleep 0.1
}
case "$SCENARIO" in
  clean) sleep 0.5; exit 7 ;;
  signal) kill -TERM $$; sleep 5 ;;
  escape-at-exit) sleep 1.2; escape; exit 0 ;;
  escape-linger) sleep 1.2; escape; sleep 2; exit 0 ;;
  # worker > child > grandchild in its own session; child and worker both end first.
  grandchild)
    sleep 1.2
    ( setsid bash -c 'trap "" TERM; echo $$ > "$ESCAPEE"; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 & )
    while [ ! -s "$ESCAPEE" ]; do sleep 0.02; done
    exit 0 ;;
  # $PPID is `hold`. The worker stays in hold's session, its child is outside it.
  hold-killed) escape; echo $$ > "$ESCAPEE.worker"
    tr '\0' ' ' < "/proc/$PPID/cmdline" | grep -q ' hold --report ' || exit 9 # orphaned: hold is gone
    kill -KILL "$PPID"; sleep 60 ;;
  deadline) escape; sleep 60 ;;
  idle) exec sleep 60 ;;
esac
EOF
chmod +x "$FAKE_CODEX"
: > "$SCRATCH/prompt"
transport_one() {
  local tag="$1" scenario="$2" limit="$3" dir="$SCRATCH/tr-$1-$2"
  mkdir -p "$dir"
  ESCAPEE="$dir/escapee" SCENARIO="$scenario" AUTOPILOT_AP_WATCH_COMMIT="$BIN" \
    env -u AUTOPILOT_AUTHOR_IDLE_S -u AUTOPILOT_CODEX_CGROUP bash -c '
      . "$1/scripts/lib/dispatch-author-codex-transport.sh"
      [ "$2" != old ] || codex_transport_watch_bin() { return 1; }
      codex_transport_run "$3" gpt-6.1-terra high "$4" "$5/out" "$5/err" "$5/last" "$6"
      echo "$RUNNER_EXIT $CODEX_DEADLINE_HIT $CODEX_INCOMPLETE_TREE"
      awk "\$1==\"voluntary_ctxt_switches:\" {print \$2}" "/proc/$$/status" > "$5/wakes"
    ' _ "$ROOT" "$tag" "$FAKE_CODEX" "$SCRATCH/prompt" "$dir" "$limit" 2>/dev/null
}
transport_case() { # scenario limit want tags...
  local scenario="$1" limit="$2" want="$3" tag res p t0 took
  shift 3
  for tag in "$@"; do
    t0="$(now_ms)"
    res="$(transport_one "$tag" "$scenario" "$limit")"
    took=$(($(now_ms) - t0))
    for p in $(cat "$SCRATCH/tr-$tag-$scenario/escapee" 2>/dev/null); do
      if still_alive "$p"; then kill -KILL "$p"; fail "transport $scenario $tag: escaped worker $p survived (result $res)"; fi
    done
    [ "$res" = "$want" ] || fail "transport $scenario $tag: result $res, want $want"
    [ "$took" -lt 20000 ] || fail "transport $scenario $tag took ${took}ms"
    [ ! -e "$SCRATCH/tr-$tag-$scenario/last.tree" ] || fail "transport $scenario $tag left its report"
  done
  ok "transport $scenario result=$want ($*)"
}
transport_case clean 60 "7 0 0" old new
transport_case signal 60 "143 0 0" old new
transport_case escape-linger 60 "0 0 1" old new
transport_case deadline 3 "124 1 0" old new
# The worker exits as soon as its child has left the group. The 50ms loop only
# catches this by luck, so there is no old side to compare with.
transport_case escape-at-exit 60 "0 0 1" new
transport_case grandchild 60 "0 0 1" new

# `hold` itself is killed: the run must be reported as an incomplete tree and the
# worker in hold's session must be ended. A child that had already left the
# session is out of reach by then; how many stay is printed, not judged.
hold_killed() {
  local dir="$SCRATCH/tr-new-hold-killed" res p left=0 worker
  res="$(transport_one new hold-killed 60)"
  worker="$(cat "$dir/escapee.worker")"
  for p in $(cat "$dir/escapee"); do
    if still_alive "$p"; then left=$((left + 1)); kill -KILL "$p"; fi
  done
  if still_alive "$worker"; then kill -KILL "$worker"; fail "hold-killed: the worker survived (result $res)"; fi
  [ "$res" = "137 0 1" ] || fail "hold-killed: result $res, want 137 0 1"
  ok "hold-killed result=$res worker ended, $left of $(wc -w < "$dir/escapee") escaped processes left"
}
hold_killed

if [ "${1:-}" = "measure" ]; then
  for tag in old new; do
    ( transport_one "$tag" idle 90 > /dev/null; times > "$SCRATCH/meas-tr-$tag" ) &
  done
  wait
  echo "MEASURE transport old wakes=$(cat "$SCRATCH/tr-old-idle/wakes") children(user sys)=$(tail -n 1 "$SCRATCH/meas-tr-old")"
  echo "MEASURE transport new wakes=$(cat "$SCRATCH/tr-new-idle/wakes") children(user sys)=$(tail -n 1 "$SCRATCH/meas-tr-new")"
fi

head_eq_base
branch_ref_reset
term_recheck
wait_event_error_fallback

echo "passed $pass"
