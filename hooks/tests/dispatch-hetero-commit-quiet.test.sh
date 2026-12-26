#!/usr/bin/env bash
# Commit-quiescence supervision (--commit-quiet-secs) for dispatch-hetero.sh implement stage.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i
# Host git config (global core.hooksPath lab pre-commit scan, signing, templates) must not reach the stub's commits.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_HETERO_CQ_DIAG=1

DEFAULT_CAP_ISOLATION_DIR="$TEST_TMP/engine-capability-default"
mkdir -p "$DEFAULT_CAP_ISOLATION_DIR"
export ENGINE_CAPABILITY_DIR="$DEFAULT_CAP_ISOLATION_DIR"

# lib.sh exports the shared stub AUTOPILOT_FLEET_TASK, so every dispatch-hetero run in this
# suite resolves the SAME ticket. Without a per-suite lock dir they flock the machine-wide
# default (/tmp/autopilot-ticket-locks-<uid>) and any concurrent holder of that stub ticket
# (another parallel suite, a live dispatch) answers lane_busy exit 0 before the runner starts
# (host red 01MAAETYPNVC9Z66KGXJHH78Y5: DIAG out {"status":"lane_busy",...}). Pin a
# suite-owned dir, the same sanctioned override dispatch-hetero-provider-error uses.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hosts without unprivileged user namespaces cannot run the bwrap Claude-home deny
# sandbox; grok workers then die precondition_failed before commit-quiet starts
# (this sandbox: bwrap probe rc=1). Commit-quiet supervision is independent of
# that deny wrapper — same off-switch dispatch-hetero-wall-timeout.test.sh uses.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
echo "create ok.txt" > "$PROMPT"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"

json_get() {
  echo "$1" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{const o=JSON.parse(d);console.log(o[process.argv[1]]===undefined?'':String(o[process.argv[1]]))}catch(e){console.log('')}})" "$2"
}

last_json() {
  printf '%s\n' "$1" | grep '^{' | tail -n 1
}

# Stub grok: MODE=commit_sleep (idle, no child process) | commit_busy (a 12s foreground tool child, then a
# second commit) | commit_chatter | dirty_sleep.
install_stub() { # dest mode pidfile: mode and pidfile are baked into the stub, not read from the environment the rail hands the worker
  local dest="$1" bake_mode="${2:-}" bake_pidf="${3:-}"
  {
    echo '#!/usr/bin/env bash'
    sed -n '/^if \[ "\${1:-}" = "--list-models" \]/,/^esac$/p' hooks/tests/dispatch-hetero-wall-timeout.test.sh
    printf 'HETERO_TEST_MODE=%q\nHETERO_TEST_PIDFILE=%q\n' "$bake_mode" "$bake_pidf"
    cat <<'BODY'
echo "$$" > "$HETERO_TEST_PIDFILE"
case "$HETERO_TEST_MODE" in
  commit_sleep) echo ok > ok.txt; git add ok.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m c; read -t 120 _ <> "$HETERO_TEST_PIDFILE.fifo" ;;
  commit_busy) echo ok > ok.txt; git add ok.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m c; sleep 12; echo second > second.txt; git add second.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m second ;;
  commit_chatter) echo ok > ok.txt; git add ok.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m c; while :; do echo tick; sleep 1; done ;;
  dirty_sleep) echo ok > ok.txt; sleep 120 ;;
  late_commit) trap 'date +%s > "$HETERO_TEST_PIDFILE.term"; exit 0' TERM; read -t 12 _ <> "$HETERO_TEST_PIDFILE.fifo"; echo ok > ok.txt; git add ok.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m c; date +%s > "$HETERO_TEST_PIDFILE.commit"; read -t 120 _ <> "$HETERO_TEST_PIDFILE.fifo" ;;
  orphan_sleep) git checkout -q --orphan other; git rm -rfq . 2>/dev/null; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q --allow-empty -m orphan; read -t 120 _ <> "$HETERO_TEST_PIDFILE.fifo" ;;
  self_exit) echo ok > ok.txt; git add ok.txt; git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.email=t@t -c user.name=t commit -q -m c; date +%s%3N > "$HETERO_TEST_PIDFILE.exitms"; exit 0 ;;
esac
exit 0
BODY
  } > "$dest"
  chmod +x "$dest"
}

run_case() { # mode extra-args... ; sets OUT ELAPSED PIDF
  local mode="$1"; shift
  local stub="$TEST_TMP/stub-$mode" runs="$TEST_TMP/runs-$mode"
  PIDF="$TEST_TMP/$mode.pid"; : > "$PIDF"; mkdir -p "$runs"; rm -f "$PIDF.fifo"; mkfifo "$PIDF.fifo"
  install_stub "$stub" "$mode" "$PIDF"
  local start; start="$(date +%s)"
  OUT="$(cd "$SBX" && timeout "$(test_timing_scale 90)" env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_PIDFILE="$PIDF" HETERO_TEST_MODE="$mode" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch "feat/cq-$mode-$RANDOM" --prompt-file "$PROMPT" --timeout 60s "$@" 2>&1)" || true
  ELAPSED=$(( $(date +%s) - start ))
  local _lg3; _lg3="$(printf '%s\n' "$OUT" | sed -n 's/.* log=\([^ ]*\).*/\1/p' | head -n 1)"
  if [ -n "$_lg3" ] && [ -f "$_lg3.cqdiag" ]; then tail -n 6 "$_lg3.cqdiag" | cut -c1-400 | sed "s/^/DIAG cq[$mode]: /" >&2; fi
  if [ ! -s "$PIDF" ]; then # stub never ran: print what the rail saw so a host difference is visible
    {
      echo "DIAG[$mode] stub never wrote pidfile"
      echo "DIAG stub=$stub executable=$([ -x "$stub" ] && echo yes || echo no)"
      ls -l "$stub" 2>&1 | sed 's/^/DIAG /'
      echo "DIAG PATH3=$(echo "$PATH" | cut -d: -f1-3)"
      echo "DIAG grok-on-PATH=$(command -v grok || echo none)"
      echo "DIAG git=$(git --version) user=$(id -un)"
      printf '%s\n' "$OUT" | tail -12 | cut -c1-300 | sed 's/^/DIAG out: /'
      printf '%s\n' "$OUT" | grep '^{' | tail -n 1 | cut -c1-1500 | sed 's/^/DIAG json: /'
      local _lg; _lg="$(printf '%s\n' "$OUT" | sed -n 's/.* log=\([^ ]*\).*/\1/p' | head -n 1)"
      [ -n "$_lg" ] && [ -f "$_lg.cqdiag" ] && tail -n 12 "$_lg.cqdiag" | cut -c1-400 | sed 's/^/DIAG cq: /'
      if [ -n "$_lg" ] && [ -f "$_lg" ]; then tail -n 25 "$_lg" | cut -c1-300 | sed 's/^/DIAG runlog: /'; else echo "DIAG runlog: none ($_lg)"; fi
    } >&2
  fi
}
no_child() { local p; p="$(cat "$PIDF" 2>/dev/null)"; [ -n "$p" ] || fail "$1: no pidfile"; ! kill -0 "$p" 2>/dev/null || fail "$1: stub $p still alive"; }

run_case commit_sleep --commit-quiet-secs 3
J="$(last_json "$OUT")"
[ "$ELAPSED" -lt "$(test_timing_scale 40)" ] || fail "commit_sleep took ${ELAPSED}s"
assert_eq "$(json_get "$J" status)" committed "commit_sleep status"
assert_eq "$(json_get "$J" note)" ended_after_commit_quiet "commit_sleep note"
assert_eq "$(json_get "$J" timed_out)" false "commit_sleep timed_out"
no_child commit_sleep

# A running tool (descendant process) is not "done": 12s of silent child work, then a second
# commit, must survive a 3s quiet window (regression: 134s kill of a 180s foreground test run).
run_case commit_busy --commit-quiet-secs 3 --timeout 60s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" "" "busy tool no note"
assert_eq "$(json_get "$J" timed_out)" false "busy tool not timed out"
assert_eq "$(json_get "$J" files_changed)" 2 "busy tool second commit kept"

# Detached path: the flag and the supervisor must cross the setsid re-exec boundary.
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$TEST_TMP/ledger" >/dev/null
run_case commit_sleep --commit-quiet-secs 3 --timeout 40s --ledger "$TEST_TMP/ledger" --run-id detached --stage implement
J="$(last_json "$OUT")"
[ "$ELAPSED" -lt "$(test_timing_scale 100)" ] || fail "detached commit_sleep took ${ELAPSED}s"
assert_eq "$(json_get "$J" status)" committed "detached status"
assert_eq "$(json_get "$J" note)" ended_after_commit_quiet "detached note"
assert_eq "$(json_get "$J" timed_out)" false "detached timed_out"
no_child commit_sleep

# Quiet long BEFORE the commit must not pre-load the counter: the worker is only ended after
# N full seconds of eligibility (commit landed, tree clean) have elapsed (regression e7ba248c).
rm -f "$TEST_TMP/late_commit.pid.commit" "$TEST_TMP/late_commit.pid.term"
HETERO_COMMIT_QUIET_POLL=1 run_case late_commit --commit-quiet-secs 5 --timeout 60s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" ended_after_commit_quiet "late commit note"
CT="$(cat "$TEST_TMP/late_commit.pid.commit" 2>/dev/null || echo 0)"
TT="$(cat "$TEST_TMP/late_commit.pid.term" 2>/dev/null || echo 0)"
[ "$CT" -gt 0 ] && [ "$TT" -gt 0 ] || fail "late_commit: missing commit/term stamps ($CT/$TT)"
[ $((TT - CT)) -ge 5 ] || fail "late_commit ended $((TT - CT))s after commit, want >= 5"

# An orphan HEAD (not a descendant of BASE) is not an advance (regression efc6bb63).
run_case orphan_sleep --commit-quiet-secs 3 --timeout 12s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" "" "orphan no note"
assert_eq "$(json_get "$J" timed_out)" true "orphan times out"

run_case commit_chatter --commit-quiet-secs 3 --timeout 12s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" "" "chatter no note"
assert_eq "$(json_get "$J" timed_out)" true "chatter times out (not stopped early)"

run_case dirty_sleep --commit-quiet-secs 3 --timeout 12s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" "" "dirty no note"
assert_eq "$(json_get "$J" timed_out)" true "dirty times out"

run_case commit_sleep --commit-quiet-secs 0 --timeout 12s
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" note)" "" "disabled no note"
assert_eq "$(json_get "$J" timed_out)" true "disabled times out"

# Quiet supervision must not fork ps/sleep on every tick when diagnostics are off.
# Startup still calls ps a handful of times; the old 0.2s loop called both dozens of times.
CQ_BIN="$TEST_TMP/cq-bin"
mkdir -p "$CQ_BIN"
CQ_PS_LOG="$TEST_TMP/cq-ps.log"
CQ_SLEEP_LOG="$TEST_TMP/cq-sleep.log"
: > "$CQ_PS_LOG"
: > "$CQ_SLEEP_LOG"
CQ_REAL_PS="$(command -v ps)"
cat > "$CQ_BIN/ps" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$CQ_PS_LOG"
exec ${CQ_REAL_PS@Q} "\$@"
EOF
chmod +x "$CQ_BIN/ps"
# Fake sleep lives in the dispatcher shell (BASH_ENV) so each call records the bash caller
# chain. reap_container's post-KILL sleep 0.2 is a different function from _supervise_commit_quiet.
CQ_SLEEP_HOOK="$TEST_TMP/cq-sleep-hook.sh"
cat > "$CQ_SLEEP_HOOK" <<'EOF'
sleep() {
  _cq_chain=""
  _cq_i=0
  while _cq_line="$(caller "$_cq_i" 2>/dev/null)"; do
    _cq_chain="${_cq_chain}|${_cq_line}"
    _cq_i=$((_cq_i + 1))
  done
  _cq_ppid_cmd="$(tr '\0' ' ' < "/proc/${PPID}/cmdline" 2>/dev/null || true)"
  printf '%s\t%s\n' "$*" "${_cq_chain}|ppid=${_cq_ppid_cmd}" >> "${CQ_SLEEP_LOG:?}"
  command sleep "$@"
}
EOF
AUTOPILOT_HETERO_CQ_DIAG=0 HETERO_COMMIT_QUIET_POLL=1 PATH="$CQ_BIN:$PATH" \
  BASH_ENV="$CQ_SLEEP_HOOK" CQ_SLEEP_LOG="$CQ_SLEEP_LOG" \
  run_case commit_sleep --commit-quiet-secs 12
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" status)" committed "quiet-poll status"
assert_eq "$(json_get "$J" note)" ended_after_commit_quiet "quiet-poll note"
CQ_SID="$(grep -c -- '-o sid=' "$CQ_PS_LOG" || true)"
CQ_PGID="$(grep -c -- '-o pgid=' "$CQ_PS_LOG" || true)"
CQ_PS_N=$((CQ_SID + CQ_PGID))
[ "$CQ_PS_N" -le 5 ] || fail "quiet-poll ps -o sid= + pgid= was $CQ_PS_N (sid=$CQ_SID pgid=$CQ_PGID), want <= 5"
# Loop naps and the containment reap both pass 0.2; only the caller chain separates them.
CQ_LOOP_N="$(awk -F '\t' '$1 == "0.2" && index($2, "_supervise_commit_quiet") { c++ } END { print c+0 }' "$CQ_SLEEP_LOG")"
CQ_REAP_N="$(awk -F '\t' '$1 == "0.2" && index($2, "reap_container") { c++ } END { print c+0 }' "$CQ_SLEEP_LOG")"
[ "$CQ_LOOP_N" -eq 0 ] || fail "quiet-poll supervise-loop sleep 0.2 was $CQ_LOOP_N, want 0 (reap_container sleep 0.2 counted separately: $CQ_REAP_N)"

# Diagnostics on: one line carries numeric sid=, pgid=, and dirty= together.
AUTOPILOT_HETERO_CQ_DIAG=1 HETERO_COMMIT_QUIET_POLL=1 \
  run_case commit_sleep --commit-quiet-secs 3
J="$(last_json "$OUT")"
CQ_LOG="$(printf '%s\n' "$OUT" | sed -n 's/.* log=\([^ ]*\).*/\1/p' | head -n 1)"
[ -n "$CQ_LOG" ] && [ -f "$CQ_LOG.cqdiag" ] || fail "cqdiag missing (log=$CQ_LOG)"
grep -E 'sid=[0-9]+.*pgid=[0-9]+.*dirty=[0-9]+' "$CQ_LOG.cqdiag" \
  || fail "cqdiag lacks one line with numeric sid=, pgid=, and dirty="

# Executor writes its end time (ms) before exiting. The rail's first post-executor line in
# this run's log is write_scope_absent_log (scope=absent). A watcher reads the log while the
# dispatch runs and stamps the first moment that line is there; later log lines do not count.
# Missing marker is a failure. Delta must be < 2s * test_timing_scale.
CQ_MARK='[dispatch-hetero] write-scope: scope=absent (no --write-scope and no SCOPE line in the brief; not checked)'
CQ_SEEN="$TEST_TMP/self_exit.markms"
CQ_LOGROOT="$TEST_TMP/self_exit.tmp"
mkdir -p "$CQ_LOGROOT"
(
  _cq_until=$((SECONDS + $(test_timing_scale 90)))
  while [ "$SECONDS" -lt "$_cq_until" ]; do
    for _cq_f in "$CQ_LOGROOT"/hetero-*cq-self_exit-*-log-*; do
      if [ -f "$_cq_f" ] && grep -F -q "$CQ_MARK" "$_cq_f" 2>/dev/null; then
        date +%s%3N > "$CQ_SEEN"; exit 0
      fi
    done
    read -t 0.1 _ <> <(:) || true
  done
) &
CQ_WATCH_PID=$!
TMPDIR="$CQ_LOGROOT" HETERO_COMMIT_QUIET_POLL=1 run_case self_exit --commit-quiet-secs 12 --timeout 60s
CQ_EXIT_MS="$(tr -cd '0-9' < "$TEST_TMP/self_exit.pid.exitms" 2>/dev/null || true)"
CQ_LOG="$(printf '%s\n' "$OUT" | sed -n 's/.* log=\([^ ]*\).*/\1/p' | head -n 1)"
[ -s "$CQ_SEEN" ] || read -t 1 _ <> <(:) || true
kill "$CQ_WATCH_PID" 2>/dev/null || true
wait "$CQ_WATCH_PID" 2>/dev/null || true
if [ -z "$CQ_EXIT_MS" ]; then
  fail "self_exit: missing executor end millisecond stamp"
elif [ -z "$CQ_LOG" ] || [ ! -f "$CQ_LOG" ]; then
  fail "self_exit: run log missing (log=$CQ_LOG)"
elif ! grep -F -q "$CQ_MARK" "$CQ_LOG"; then
  fail "self_exit: post-executor marker missing in $CQ_LOG"
elif [ ! -s "$CQ_SEEN" ]; then
  fail "self_exit: watcher never saw the marker (log=$CQ_LOG root=$CQ_LOGROOT)"
else
  CQ_MARK_MS="$(cat "$CQ_SEEN")"
  case "$CQ_LOG" in "$CQ_LOGROOT"/*) ;; *) fail "self_exit: log is outside its own dir (log=$CQ_LOG)" ;; esac
  CQ_LIM_MS=$(( $(test_timing_scale 2) * 1000 ))
  CQ_DELTA_MS=$(( CQ_MARK_MS - CQ_EXIT_MS ))
  [ "$CQ_DELTA_MS" -ge 0 ] && [ "$CQ_DELTA_MS" -lt "$CQ_LIM_MS" ] \
    || fail "self_exit: dispatch continued ${CQ_DELTA_MS}ms after executor exit (limit ${CQ_LIM_MS}ms)"
fi
J="$(last_json "$OUT")"
assert_eq "$(json_get "$J" status)" committed "self_exit status"

finalize_test
