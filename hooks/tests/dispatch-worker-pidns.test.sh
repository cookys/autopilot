#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-worker-pidns.test.sh — host PID namespace + group-signal guard for the two
# dispatch paths that used to run without their own PID namespace:
#   1. dispatch-author.sh ccshim_scratch_setup (_LOCAL_WRAP, --runner local / local cc-shim)
#   2. dispatch-hetero.sh run_worker claude-native (host isolation bwrap when --sandbox bwrap
#      and NONCLAUDE_HOME_DENY are both off)
#   3. worker_group_signal_target: group ids must be integers > 1; an empty id is refused
#      silently (no output), while 0/1/negative/non-numeric print one refusal line and kill nothing.
# Behavioral segments need real bubblewrap (user namespaces); static/argv and mutation
# negative controls always run.
TEST_START_SECONDS=$SECONDS
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
DENY_LIB="$REPO_ROOT/scripts/lib/worker-containment.sh"

extract_fn() { # extract_fn <script> <name> <out-file>
  local script="$1" name="$2" out="$3"
  awk -v f="$name" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$script" > "$out"
  grep -q "^${name}() {" "$out" || { echo "could not extract $name from $script" >&2; return 9; }
}

# ---------------------------------------------------------------------------
# Part 1: group-signal guard (empty, 0, 1, negative, non-numeric refused)
# ---------------------------------------------------------------------------
WD_FNS="$TEST_TMP/watchdog-fns.sh"
: > "$WD_FNS"
extract_fn "$DENY_LIB" worker_group_signal_target "$TEST_TMP/helper-fn.sh" || fail "extract worker_group_signal_target"
extract_fn "$HETERO" _watchdog_signal_worker "$TEST_TMP/watchdog-signal-fn.sh" || fail "extract _watchdog_signal_worker"
cat "$TEST_TMP/helper-fn.sh" "$TEST_TMP/watchdog-signal-fn.sh" > "$WD_FNS"

GS_DIR="$TEST_TMP/group-signal"; mkdir -p "$GS_DIR"
GS_BAD="EMPTY 0 1 -1 -99 abc 2abc 01"
gs_value() { [ "$1" = EMPTY ] && printf '' || printf '%s' "$1"; }

judge_no_kill_and_one_line() { # <label> <kill-log> <stderr-file>
  local label="$1" klog="$2" err="$3" lines
  [ -s "$klog" ] && { fail "$label: kill was invoked: $(tr '\n' ' ' < "$klog")"; return 1; }
  lines="$(wc -l < "$err" | tr -d ' ')"
  [ "$lines" -eq 1 ] || { fail "$label: expected exactly one refusal line, got $lines: $(cat "$err")"; return 1; }
  grep -q '^worker_group_signal_refused:' "$err" || { fail "$label: refusal line missing prefix: $(cat "$err")"; return 1; }
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
}

judge_no_kill_silent() { # <label> <kill-log> <stderr-file>
  local label="$1" klog="$2" err="$3"
  [ -s "$klog" ] && { fail "$label: kill was invoked: $(tr '\n' ' ' < "$klog")"; return 1; }
  [ -s "$err" ] && { fail "$label: expected silent refusal, got: $(cat "$err")"; return 1; }
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
}

judge_invalid_group_id() { # <label> <raw-token> <kill-log> <stderr-file>
  local label="$1" tok="$2" klog="$3" err="$4"
  if [ "$tok" = EMPTY ]; then
    judge_no_kill_silent "$label" "$klog" "$err"
  else
    judge_no_kill_and_one_line "$label" "$klog" "$err"
  fi
}

judge_kill_valid() { # <label> <kill-log>
  local label="$1" klog="$2"
  grep -qx -- '-TERM -4242' "$klog" || { fail "$label: valid group was not TERM'd: $(tr '\n' ' ' < "$klog")"; return 1; }
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
}

for v in $GS_BAD; do
  val="$(gs_value "$v")"
  # helper directly
  klog="$GS_DIR/helper.$v.kill"; err="$GS_DIR/helper.$v.err"; : > "$klog"
  KILL_LOG="$klog" bash -c '
    . "$1"
    kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
    worker_group_signal_target "$2"
  ' _ "$DENY_LIB" "$val" 2>"$err" || true
  judge_invalid_group_id "helper($v)" "$v" "$klog" "$err" || true

  # reap_container
  klog="$GS_DIR/reap.$v.kill"; err="$GS_DIR/reap.$v.err"; : > "$klog"
  KILL_LOG="$klog" bash -c '
    kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
    sleep() { :; }
    . "$1"
    _self_pgid() { echo 999999; }
    SCOPE_UNIT=""
    WORKER_SID="$2"
    reap_container
  ' _ "$DENY_LIB" "$val" 2>"$err" || true
  judge_invalid_group_id "reap_container($v)" "$v" "$klog" "$err" || true

  # _watchdog_signal_worker non-scope (WORKER_SID)
  klog="$GS_DIR/wd.sid.$v.kill"; err="$GS_DIR/wd.sid.$v.err"; : > "$klog"
  KILL_LOG="$klog" bash -c '
    kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
    sleep() { :; }
    _self_pgid() { echo 999999; }
    . "$1"
    SCOPE_UNIT=""
    WORKER_SID="$2"
    _watchdog_signal_worker TERM
  ' _ "$WD_FNS" "$val" 2>"$err" || true
  judge_invalid_group_id "_watchdog_signal_worker(sid=$v)" "$v" "$klog" "$err" || true

  # _watchdog_signal_worker scope fallback (WORKER_FALLBACK_PGID)
  klog="$GS_DIR/wd.pgid.$v.kill"; err="$GS_DIR/wd.pgid.$v.err"; : > "$klog"
  KILL_LOG="$klog" bash -c '
    kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
    sleep() { :; }
    systemctl() { return 1; }
    _self_pgid() { echo 999999; }
    . "$1"
    SCOPE_UNIT="test.scope"
    WORKER_FALLBACK_PGID="$2"
    _watchdog_signal_worker TERM
  ' _ "$WD_FNS" "$val" 2>"$err" || true
  judge_invalid_group_id "_watchdog_signal_worker(fallback=$v)" "$v" "$klog" "$err" || true
done

# valid id > 1 is still signalled in every path
klog="$GS_DIR/reap.valid.kill"; : > "$klog"
KILL_LOG="$klog" bash -c '
  kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
  sleep() { :; }
  . "$1"
  _self_pgid() { echo 999999; }
  SCOPE_UNIT=""
  WORKER_SID="4242"
  reap_container
' _ "$DENY_LIB" 2>/dev/null || true
judge_kill_valid "reap_container(4242)" "$klog" || true

klog="$GS_DIR/wd.sid.valid.kill"; : > "$klog"
KILL_LOG="$klog" bash -c '
  kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
  sleep() { :; }
  _self_pgid() { echo 999999; }
  . "$1"
  SCOPE_UNIT=""
  WORKER_SID="4242"
  _watchdog_signal_worker TERM
' _ "$WD_FNS" 2>/dev/null || true
judge_kill_valid "_watchdog_signal_worker(sid=4242)" "$klog" || true

klog="$GS_DIR/wd.pgid.valid.kill"; : > "$klog"
KILL_LOG="$klog" bash -c '
  kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
  sleep() { :; }
  systemctl() { return 1; }
  _self_pgid() { echo 999999; }
  . "$1"
  SCOPE_UNIT="test.scope"
  WORKER_FALLBACK_PGID="4242"
  _watchdog_signal_worker TERM
' _ "$WD_FNS" 2>/dev/null || true
judge_kill_valid "_watchdog_signal_worker(fallback=4242)" "$klog" || true

# ---------------------------------------------------------------------------
# Part 1b: the group-signal path blocks empty/0/1/-1/text and signals >1;
# mutation negative control removes the >1 guard and the judgment must go red.
# ---------------------------------------------------------------------------
group_signal_path_probe() { # <fns-file> <target> <kill-log> <stderr-file>
  local fns="$1" target="$2" klog="$3" err="$4"
  KILL_LOG="$klog" bash -c '
    kill() { printf "%s\n" "$*" >> "$KILL_LOG"; }
    sleep() { :; }
    _self_pgid() { echo 999999; }
    . "$1"
    SCOPE_UNIT=""
    WORKER_SID="$2"
    _watchdog_signal_worker TERM
  ' _ "$fns" "$target" 2>"$err" || true
}

for bad_tok in EMPTY 0 1 -1 text; do
  bad_val="$(gs_value "$bad_tok")"
  klog="$GS_DIR/path.$bad_tok.kill"; err="$GS_DIR/path.$bad_tok.err"; : > "$klog"
  group_signal_path_probe "$WD_FNS" "$bad_val" "$klog" "$err"
  judge_invalid_group_id "signal-path($bad_tok)" "$bad_tok" "$klog" "$err" || true
done

klog="$GS_DIR/path.valid.kill"; err="$GS_DIR/path.valid.err"; : > "$klog"
group_signal_path_probe "$WD_FNS" "4242" "$klog" "$err"
judge_kill_valid "signal-path(4242)" "$klog" || true

# negative control: removing the >1 guard makes the same bad-id probe send a signal
GS_MUT="$TEST_TMP/group-signal-mutant.sh"
sed_mutant "$DENY_LIB" "$GS_MUT" '/^  case "\$id" in$/,/^  esac$/d' \
  || fail "mutant anchor (worker_group_signal_target case guard) did not match"
GS_MUT_FNS="$TEST_TMP/group-signal-mut-fns.sh"
extract_fn "$GS_MUT" worker_group_signal_target "$GS_MUT_FNS" || fail "extract mutant worker_group_signal_target"
GS_MUT_WD_FNS="$TEST_TMP/group-signal-mut-wd-fns.sh"
cat "$GS_MUT_FNS" "$TEST_TMP/watchdog-signal-fn.sh" > "$GS_MUT_WD_FNS"
klog="$GS_DIR/mut.1.kill"; err="$GS_DIR/mut.1.err"; : > "$klog"
group_signal_path_probe "$GS_MUT_WD_FNS" "1" "$klog" "$err"
if [ ! -s "$klog" ]; then
  fail "negative control: guard-removed mutant did not reach kill for group id 1"
elif ( judge_no_kill_and_one_line "mutant(1)" "$klog" "$err" ) >/dev/null 2>&1; then
  fail "negative control: guard-removed mutant was still judged as blocking group id 1"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# ---------------------------------------------------------------------------
# Part 2: claude-native bwrap argv + refuse-when-bwrap-fails
# ---------------------------------------------------------------------------
FAKE_BIN="$TEST_TMP/fake-bwrap-bin"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/bwrap" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$FAKE_BIN/bwrap"
CN_FNS="$TEST_TMP/cnative-fns.sh"
extract_fn "$HETERO" cnative_bwrap_setup "$CN_FNS" || fail "extract cnative_bwrap_setup"

TMUX_UID_DIR="$TEST_TMP/tmux-uid-seam"; mkdir -p "$TMUX_UID_DIR"
HOST_TMUX_TMP="$TEST_TMP/host-tmux-tmp"; mkdir -p "$HOST_TMUX_TMP/tmux-$(id -u)"
CN_ARGV="$TEST_TMP/cnative-argv.txt"
(
  . "$CN_FNS"
  PATH="$FAKE_BIN:$PATH"
  IS_CNATIVE=1 SANDBOX=off NONCLAUDE_HOME_DENY_ACTIVE=0
  AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
  HETERO_TEST_TMUX_UID_DIR="$TMUX_UID_DIR"
  _AP_HOST_TMUX_TMPDIR="$HOST_TMUX_TMP"
  cnative_bwrap_setup || exit 9
  printf '%s\n' "${CNATIVE_BWRAP_ARGV[@]}"
) > "$CN_ARGV" || fail "cnative_bwrap_setup (fake bwrap) failed"

has_unshare_pid() { grep -qxF -- '--unshare-pid' "$1"; }
CN_TEXT="$(paste -sd' ' "$CN_ARGV")"
assert_contains "$CN_TEXT" "--die-with-parent" "cnative wrapper has --die-with-parent"
assert_contains "$CN_TEXT" "--bind / /" "cnative wrapper keeps the filesystem writable"
assert_not_contains "$CN_TEXT" "--ro-bind / /" "cnative wrapper does not make / read-only"
assert_contains "$CN_TEXT" "--tmpfs /dev/shm" "cnative wrapper gives private /dev/shm"
assert_contains "$CN_TEXT" "--tmpfs /run/user" "cnative wrapper empties /run/user"
assert_contains "$CN_TEXT" "--tmpfs $TMUX_UID_DIR" "cnative wrapper masks the tmux uid dir"
assert_contains "$CN_TEXT" "--tmpfs $HOST_TMUX_TMP/tmux-$(id -u)" "cnative wrapper masks saved TMUX_TMPDIR tmux dir"
assert_not_contains "$CN_TEXT" "--setenv" "cnative wrapper does not rewrite env (CLAUDE_CONFIG_DIR/HOME untouched)"
assert_not_contains "$CN_TEXT" ".claude" "cnative wrapper does not mask Claude config/login paths"
assert_not_contains "$CN_TEXT" "CLAUDE_CONFIG_DIR" "cnative wrapper leaves CLAUDE_CONFIG_DIR alone"
if has_unshare_pid "$CN_ARGV"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "cnative wrapper carries --unshare-pid"
fi

# negative control: removing --unshare-pid from the assembly turns the judge red
CN_MUT="$TEST_TMP/cnative-mutant.sh"
sed_mutant "$HETERO" "$CN_MUT" '/^    --unshare-pid$/d' || fail "mutant anchor (cnative --unshare-pid line) did not match"
CN_MUT_FNS="$TEST_TMP/cnative-mut-fns.sh"
extract_fn "$CN_MUT" cnative_bwrap_setup "$CN_MUT_FNS" || fail "extract mutant cnative_bwrap_setup"
CN_MUT_ARGV="$TEST_TMP/cnative-mut-argv.txt"
(
  . "$CN_MUT_FNS"
  PATH="$FAKE_BIN:$PATH"
  IS_CNATIVE=1 SANDBOX=off NONCLAUDE_HOME_DENY_ACTIVE=0
  _AP_HOST_TMUX_TMPDIR=""
  cnative_bwrap_setup || exit 9
  printf '%s\n' "${CNATIVE_BWRAP_ARGV[@]}"
) > "$CN_MUT_ARGV" || fail "mutant cnative_bwrap_setup failed"
if has_unshare_pid "$CN_MUT_ARGV"; then
  fail "negative control: mutant cnative argv still carries --unshare-pid (judgment is broken)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# _worker_has_busy_descendant must unwrap the new bwrap wrapper layer like setsid/env/unshare.
BUSY_BODY="$(sed -n '/^_worker_has_busy_descendant() {/,/^}$/p' "$HETERO")"
assert_contains "$BUSY_BODY" '= bwrap ]' "_worker_has_busy_descendant unwraps the cnative bwrap layer"

# detach state carries the wrapper array (like WORKER_MOUNT_PREFIX)
DETACH_STATE_BLOCK="$(sed -n '/^dispatch_detached_run() {/,/^}/p' "$HETERO" | head -n 120)"
assert_contains "$DETACH_STATE_BLOCK" "CNATIVE_BWRAP_ARGV" "detach state serializes CNATIVE_BWRAP_ARGV"

# ---------------------------------------------------------------------------
# Part 3: dispatch-author local _LOCAL_WRAP argv + mutation negative control
# ---------------------------------------------------------------------------
AUTH_FNS="$TEST_TMP/author-scratch-fn.sh"
extract_fn "$AUTHOR" ccshim_scratch_setup "$AUTH_FNS" || fail "extract ccshim_scratch_setup"
AUTH_TMUX="$TEST_TMP/author-tmux-seam"; mkdir -p "$AUTH_TMUX"
AUTH_HOST_TMUX="$TEST_TMP/author-host-tmux"; mkdir -p "$AUTH_HOST_TMUX/tmux-$(id -u)"
AUTH_WRAP="$TEST_TMP/author-local-wrap.txt"
(
  . "$AUTH_FNS"
  LOCAL_RUNNER=1
  AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1
  NONCLAUDE_HOME_DENY_TMUX_UID_DIR="$AUTH_TMUX"
  _AP_HOST_TMUX_TMPDIR="$AUTH_HOST_TMUX"
  CCSHIM_CWD=""
  ccshim_scratch_setup
  printf '%s\n' "${_LOCAL_WRAP[@]}"
  rm -rf -- "$CCSHIM_CWD"
) > "$AUTH_WRAP" || fail "ccshim_scratch_setup extraction failed"
AUTH_TEXT="$(paste -sd' ' "$AUTH_WRAP")"
assert_contains "$AUTH_TEXT" "--die-with-parent" "author local wrapper has --die-with-parent"
assert_contains "$AUTH_TEXT" "--tmpfs $AUTH_TMUX" "author local wrapper masks the tmux uid dir"
assert_contains "$AUTH_TEXT" "--tmpfs $AUTH_HOST_TMUX/tmux-$(id -u)" "author local wrapper masks saved TMUX_TMPDIR tmux dir"
if has_unshare_pid "$AUTH_WRAP"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "author local wrapper carries --unshare-pid"
fi

AUTH_MUT="$TEST_TMP/author-mutant.sh"
sed_mutant "$AUTHOR" "$AUTH_MUT" 's/ --unshare-pid --die-with-parent/ --die-with-parent/' || fail "mutant anchor (author --unshare-pid) did not match"
AUTH_MUT_FNS="$TEST_TMP/author-mut-fn.sh"
extract_fn "$AUTH_MUT" ccshim_scratch_setup "$AUTH_MUT_FNS" || fail "extract mutant ccshim_scratch_setup"
AUTH_MUT_WRAP="$TEST_TMP/author-mut-wrap.txt"
(
  . "$AUTH_MUT_FNS"
  LOCAL_RUNNER=1
  CCSHIM_CWD=""
  ccshim_scratch_setup
  printf '%s\n' "${_LOCAL_WRAP[@]}"
  rm -rf -- "$CCSHIM_CWD"
) > "$AUTH_MUT_WRAP" || fail "mutant ccshim_scratch_setup failed"
if has_unshare_pid "$AUTH_MUT_WRAP"; then
  fail "negative control: mutant author wrapper still carries --unshare-pid (judgment is broken)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi

# ---------------------------------------------------------------------------
# Part 4: dispatch-hetero claude-native fail-closed when bwrap cannot be set up
# ---------------------------------------------------------------------------
CN_SBX="$TEST_TMP/cn-repo"; mkdir -p "$CN_SBX"
git -C "$CN_SBX" init -q -b develop
git -C "$CN_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
CN_PROMPT="$TEST_TMP/cn-prompt.txt"; printf 'make a small change\n' > "$CN_PROMPT"
CN_REAL_CLAUDE="$TEST_TMP/cn-real-claude"; mkdir -p "$CN_REAL_CLAUDE"
printf '{"claudeAiOauth":{"accessToken":"stub","expiresAt":%s}}\n' "$(( $(date +%s) * 1000 + 3 * 86400000 ))" > "$CN_REAL_CLAUDE/.credentials.json"
CN_HOME="$TEST_TMP/cn-home"; mkdir -p "$CN_HOME/.claude"
printf 'home-sentinel\n' > "$CN_HOME/.claude/sentinel"
printf '{"oauth":"sentinel"}\n' > "$CN_HOME/.claude.json"
CN_BIN="$TEST_TMP/cn-bin"; mkdir -p "$CN_BIN"
CN_CLAUDE_MARK="$TEST_TMP/cn-claude-called"
cat > "$CN_BIN/claude" <<EOF
#!/usr/bin/env bash
printf 'called\n' > "$CN_CLAUDE_MARK"
cat >/dev/null
printf '{"type":"result","is_error":false,"result":"done"}\n'
EOF
chmod +x "$CN_BIN/claude"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/cn-runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/cn-session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_STRIKE_WRITER=off
unset AUTOPILOT_CONFIG_FILE
HOME="$CN_HOME" node "$REPO_ROOT/scripts/run-approval.js" confirm-claude-native >/dev/null 2>&1 || fail "could not confirm claude-native in sandbox HOME"

FAIL_BIN="$TEST_TMP/fail-bwrap-bin"; mkdir -p "$FAIL_BIN"
cat > "$FAIL_BIN/bwrap" <<'EOF'
#!/usr/bin/env bash
echo "bwrap: fake probe failure" >&2
exit 1
EOF
chmod +x "$FAIL_BIN/bwrap"
rm -f "$CN_CLAUDE_MARK"
CN_REFUSE_OUT="$TEST_TMP/cn-refuse.out"
(
  cd "$CN_SBX" && HOME="$CN_HOME" CLAUDE_CONFIG_DIR="$CN_REAL_CLAUDE" TMPDIR="$TEST_TMP" \
    PATH="$CN_BIN:$FAIL_BIN:$PATH" DISPATCH_QUIET=1 AUTOPILOT_ENDPOINT_PREPROBE=off \
    "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner claude-native --pin-reason "test fixture" \
      --model claude-sonnet-4-6 --effort low --prompt-file "$CN_PROMPT" \
      --context-window off --branch "feat/cn-refuse-$$" 2>&1
) > "$CN_REFUSE_OUT"
CN_REFUSE_RC=$?
assert_eq "$CN_REFUSE_RC" "2" "claude-native refuses (exit 2) when bwrap probe fails"
assert_contains "$(cat "$CN_REFUSE_OUT")" '"status": "precondition_failed"' "bwrap probe failure is precondition_failed"
assert_contains "$(cat "$CN_REFUSE_OUT")" "claude-native bwrap unavailable" "bwrap probe failure names the reason"
assert_file_absent "$CN_CLAUDE_MARK" "refusal never starts claude directly (no fallback)"

# ---------------------------------------------------------------------------
# Part 5: real-bwrap behavioral checks (need working user namespaces)
# ---------------------------------------------------------------------------
BWRAP_OK=0
if command -v bwrap >/dev/null 2>&1 \
   && bwrap --die-with-parent --unshare-pid --bind / / --dev-bind /dev /dev --proc /proc true >/dev/null 2>&1; then
  BWRAP_OK=1
fi
if [ "$BWRAP_OK" -ne 1 ]; then
  echo "SKIP [dispatch-worker-pidns] real-bwrap behavioral checks: bwrap --unshare-pid cannot create a namespace on this host"
fi

marker_pids() { # marker_pids <marker>
  local mark="$1" pat out f pid
  pat="$TEST_TMP/marker-pat.$$.$BASHPID.${RANDOM:-0}"
  out="$TEST_TMP/marker-out.$$.$BASHPID.${RANDOM:-0}"
  printf '%s\n' "$mark" > "$pat"
  timeout 30 grep -lFas -f "$pat" -- /proc/[0-9]*/cmdline > "$out" 2>/dev/null || true
  if [ -s "$out" ]; then
    while IFS= read -r f; do
      [ -n "$f" ] || continue
      pid="${f#/proc/}"
      pid="${pid%/cmdline}"
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      case "$pid" in "$$"|"$BASHPID"|"$PPID") continue ;; esac
      printf '%s\n' "$pid"
    done < "$out"
  fi
  timeout 5 rm -f -- "$pat" "$out" 2>/dev/null || true
}

marker_pid_visible() { # marker_pid_visible <marker> <pid>
  local mark="$1" pid="$2"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -r "/proc/$pid/cmdline" ] || return 1
  timeout 5 grep -qasF -- "$mark" "/proc/$pid/cmdline" 2>/dev/null
}

marker_visible() { [ -n "$(marker_pids "$1")" ]; }

host_proc_count() {
  local n
  n="$(timeout 30 ls -d /proc/[0-9]* 2>/dev/null | timeout 10 wc -l)"
  printf '%s\n' "${n//[[:space:]]/}"
}

MARKER_SLEEP_SECONDS=1800
MARKER_PIDS_TO_CLEAN=()

cleanup_marker_processes() {
  local p
  for p in "${MARKER_PIDS_TO_CLEAN[@]}"; do
    kill "$p" 2>/dev/null || true
    wait "$p" 2>/dev/null || true
  done
  MARKER_PIDS_TO_CLEAN=()
}

cleanup_pidns_test() {
  [ "${BASHPID:-}" = "${__TEST_TOP_BASHPID:-}" ] || return 0
  cleanup_marker_processes
  cleanup_test_tmp || true
  return 0
}
trap cleanup_pidns_test EXIT

start_marker_process() { # <marker> <pid-var>
  local mark="$1" pidvar="$2" pid
  "$BASH" -c "exec -a '$mark' sleep $MARKER_SLEEP_SECONDS" &
  pid=$!
  printf -v "$pidvar" '%s' "$pid"
  MARKER_PIDS_TO_CLEAN+=("$pid")
}

wait_marker_visible() { # <label> <marker> <pid>
  local label="$1" mark="$2" pid="$3" i
  for ((i = 0; i < 150; i++)); do
    if marker_pid_visible "$mark" "$pid"; then
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      fail "$label: 標記行程提早結束 (marker=$mark pid=$pid)"
      return 1
    fi
    timeout 2 sleep 0.1
  done
  fail "$label: marker process not visible after 15s (marker=$mark pid=$pid)"
  return 1
}

require_marker_alive() { # <label> <marker> <pid>
  local label="$1" mark="$2" pid="$3"
  if ! kill -0 "$pid" 2>/dev/null || ! marker_pid_visible "$mark" "$pid"; then
    fail "$label: 標記行程提早結束 (marker=$mark pid=$pid)"
    return 1
  fi
  return 0
}

# Fake claude for dispatch-author local: reports visible process count and whether the
# outside test sleep (marker in its argv0) is visible from inside the sandbox.
make_author_probe() { # <script> <out-log>
  local f="$1" mark="$2"
  cat > "$f" <<EOF
#!/usr/bin/env bash
prompt="\$(cat || true)"
procs=\$(timeout 10 ls -d /proc/[0-9]* 2>/dev/null | timeout 5 wc -l)
procs="\${procs//[[:space:]]/}"
seen=0
for f in \$(printf '%s\n' '$mark' | timeout 10 grep -lFas -f - -- /proc/[0-9]*/cmdline 2>/dev/null || true); do
  p="\${f#/proc/}"; p="\${p%/cmdline}"
  case "\$p" in ''|*[!0-9]*) continue ;; esac
  [ "\$p" = "\$\$" ] && continue
  seen=1
  break
done
begin="\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
body="PROCS:\$procs
OUTSIDE_VISIBLE:\$seen"
if [ -n "\$begin" ] && [ -n "\$end" ]; then
  printf '%s\n%s\n%s\n' "\$begin" "\$body" "\$end"
else
  printf '%s\n' "\$body"
fi
EOF
  chmod +x "$f"
}

judge_isolated_log() { # judge_isolated_log <raw-log-file>
  grep -q '^OUTSIDE_VISIBLE:0$' "$1" && grep -q '^PROCS:' "$1"
}

if [ "$BWRAP_OK" -eq 1 ]; then
  # --- dispatch-author local: no outside sleep visible ---
  OUT_MARK="ap-pidns-out-$$-$(date +%s)"
  start_marker_process "$OUT_MARK" OUT_SLEEP_PID
  if wait_marker_visible "author local behavioral" "$OUT_MARK" "$OUT_SLEEP_PID"; then
    HOST_PROCS="$(host_proc_count)"
    AUTH_PROBE="$TEST_TMP/author-probe"
    make_author_probe "$AUTH_PROBE" "$OUT_MARK"
    AUTH_PROMPT="$TEST_TMP/author-prompt.txt"; printf 'Return a small result.\n' > "$AUTH_PROMPT"
    LOCAL_EP="$(node -e 'const r=require(process.argv[1]).role("implementer")||{};process.stdout.write(String(r.endpoint||""))' "$REPO_ROOT/scripts/lib/routing-table.js")"
    LOCAL_EP_VAR="AUTOPILOT_ENDPOINT_${LOCAL_EP^^}_URL"
    LOCAL_MODEL="$(node -e 'const r=require(process.argv[1]).role("implementer")||{};process.stdout.write(String(r.model||""))' "$REPO_ROOT/scripts/lib/routing-table.js")"
    [ -n "$LOCAL_EP" ] && [ -n "$LOCAL_MODEL" ] || fail "routing-table implementer endpoint/model missing"
    AUTHOR_RUN() { # <script-path> <out-var-file>
      ( unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN
        timeout 30 env "$LOCAL_EP_VAR=http://127.0.0.1:9" "AUTOPILOT_ENDPOINT_${LOCAL_EP^^}_TOKEN=fake-test-token" \
          AUTOPILOT_TEST_CN_GATE_OFF=1 DISPATCH_QUIET=1 GOV="$1" PROMPT_F="$AUTH_PROMPT" MODEL_V="$LOCAL_MODEL" BIN_V="$AUTH_PROBE" \
          bash "$1" --runner local --model "$LOCAL_MODEL" --prompt-file "$AUTH_PROMPT" \
            --bin "$AUTH_PROBE" --context-window off 2>&1 )
    }
    AOUT=""; ARAW=""
    if require_marker_alive "author local behavioral" "$OUT_MARK" "$OUT_SLEEP_PID"; then
      AOUT="$(AUTHOR_RUN "$AUTHOR")"; AUTH_RC=$?
      assert_eq "$AUTH_RC" "0" "dispatch-author --runner local exits 0 under bwrap"
      ARAW="$(printf '%s\n' "$AOUT" | grep '^{' | tail -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).raw_log||"")}catch{}})' )"
      if require_marker_alive "author local behavioral" "$OUT_MARK" "$OUT_SLEEP_PID"; then
        if [ -n "$ARAW" ] && [ -r "$ARAW" ]; then
          assert_contains "$(cat "$ARAW")" "OUTSIDE_VISIBLE:0" "author local child cannot see the outside sleep"
          APROCS="$(sed -n 's/^PROCS://p' "$ARAW" | head -1)"
          if [ -n "$APROCS" ] && [ "$APROCS" -lt "$HOST_PROCS" ]; then
            __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
          else
            fail "author local sees host-sized process table (inside=$APROCS host=$HOST_PROCS)"
          fi
          judge_isolated_log "$ARAW" || fail "author local isolation judgment failed (missing PROCS: or OUTSIDE_VISIBLE:0)"
        else
          fail "author local raw log missing: $AOUT"
        fi
      fi
    fi

    # negative control: author script without --unshare-pid shares the host PID namespace
    AUTH_MUT_TREE="$TEST_TMP/author-mut-tree"
    timeout 30 mkdir -p "$AUTH_MUT_TREE/scripts"
    timeout 30 cp -a "$REPO_ROOT/scripts/." "$AUTH_MUT_TREE/scripts/"
    sed_mutant "$AUTHOR" "$AUTH_MUT_TREE/scripts/dispatch-author.sh" 's/ --unshare-pid --die-with-parent/ --die-with-parent/' \
      || fail "author mutant tree sed failed"
    if require_marker_alive "negative control: author local mutant without --unshare-pid" "$OUT_MARK" "$OUT_SLEEP_PID"; then
      MOUT="$(AUTHOR_RUN "$AUTH_MUT_TREE/scripts/dispatch-author.sh")"; MUT_RC=$?
      MRAW="$(printf '%s\n' "$MOUT" | grep '^{' | tail -1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{process.stdout.write(JSON.parse(s).raw_log||"")}catch{}})' )"
      if [ "$MUT_RC" -ne 0 ] || [ -z "$MRAW" ] || [ ! -r "$MRAW" ] || [ ! -s "$MRAW" ] \
         || ! grep -q '^PROCS:' "$MRAW" || ! grep -q '^OUTSIDE_VISIBLE:' "$MRAW"; then
        MUT_TAIL="$(printf '%s\n' "$MOUT" | tail -n 5 | tr '\n' ' ')"
        fail "突變版沒跑起來: negative control author local mutant without --unshare-pid (rc=$MUT_RC); last 5 lines output: $MUT_TAIL"
      elif ! require_marker_alive "negative control: author local mutant without --unshare-pid" "$OUT_MARK" "$OUT_SLEEP_PID"; then
        :
      elif grep -q '^OUTSIDE_VISIBLE:1$' "$MRAW"; then
        __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
      else
        fail "negative control: author local mutant without --unshare-pid did not report OUTSIDE_VISIBLE:1: $(tr '\n' ' ' < "$MRAW")"
      fi
    fi
  fi
  cleanup_marker_processes

  # --- dispatch-hetero claude-native: isolation, exit code passthrough, timeout reap ---
  CN_MARK="ap-cn-out-$$-$(date +%s)"
  start_marker_process "$CN_MARK" CN_SLEEP_PID
  if wait_marker_visible "claude-native behavioral" "$CN_MARK" "$CN_SLEEP_PID"; then
    CN_HOST_PROCS="$(host_proc_count)"
    CN_REPORT="$TEST_TMP/cn-probe-report"
    CN_BIN2="$TEST_TMP/cn-bin2"; mkdir -p "$CN_BIN2"
    cat > "$CN_BIN2/claude" <<EOF
#!/usr/bin/env bash
cat >/dev/null
procs=\$(timeout 10 ls -d /proc/[0-9]* 2>/dev/null | timeout 5 wc -l)
procs="\${procs//[[:space:]]/}"
seen=0
for f in \$(printf '%s\n' '$CN_MARK' | timeout 10 grep -lFas -f - -- /proc/[0-9]*/cmdline 2>/dev/null || true); do
  p="\${f#/proc/}"; p="\${p%/cmdline}"
  case "\$p" in ''|*[!0-9]*) continue ;; esac
  [ "\$p" = "\$\$" ] && continue
  seen=1
  break
done
cfg_ok=0; [ -r "\$CLAUDE_CONFIG_DIR/.credentials.json" ] && cfg_ok=1
h_ok=0; [ -r "$CN_HOME/.claude/sentinel" ] && h_ok=1
j_ok=0; [ -r "$CN_HOME/.claude.json" ] && j_ok=1
printf 'PROCS=%s\nOUTSIDE_VISIBLE=%s\nCFG_READABLE=%s\nHOME_CLAUDE=%s\nHOME_CLAUDE_JSON=%s\n' \
  "\$procs" "\$seen" "\$cfg_ok" "\$h_ok" "\$j_ok" > "$CN_REPORT"
echo cn-edited > cn_out.txt
printf '{"type":"result","is_error":false,"result":"done"}\n'
EOF
    chmod +x "$CN_BIN2/claude"
    CN_RUN() { # <bin-dir> <branch> <extra args...>
      local bd="$1" br="$2"; shift 2
      local rail="${CN_RAIL_SCRIPT:-$HETERO}"
      ( cd "$CN_SBX" && HOME="$CN_HOME" CLAUDE_CONFIG_DIR="$CN_REAL_CLAUDE" TMPDIR="$TEST_TMP" \
          PATH="$bd:$PATH" DISPATCH_QUIET=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_HETERO_SAMPLE_S=1 \
          timeout 30 "$rail" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner claude-native --pin-reason "test fixture" \
            --model claude-sonnet-4-6 --effort low --prompt-file "$CN_PROMPT" \
            --context-window off --branch "$br" "$@" 2>&1 )
    }
    rm -f "$CN_REPORT"
    if require_marker_alive "claude-native behavioral" "$CN_MARK" "$CN_SLEEP_PID"; then
      COUT="$(CN_RUN "$CN_BIN2" "feat/cn-pidns-$$")"; CRC=$?
      assert_eq "$CRC" "0" "claude-native dispatch exits 0 under bwrap"
      assert_contains "$COUT" '"status": "committed"' "claude-native dispatch commits the worker edit"
      if require_marker_alive "claude-native behavioral" "$CN_MARK" "$CN_SLEEP_PID"; then
        if [ -r "$CN_REPORT" ]; then
          assert_contains "$(cat "$CN_REPORT")" "OUTSIDE_VISIBLE=0" "claude-native child cannot see the outside sleep"
          assert_contains "$(cat "$CN_REPORT")" "CFG_READABLE=1" "claude-native seeded config dir stays readable"
          assert_contains "$(cat "$CN_REPORT")" "HOME_CLAUDE=1" "claude-native HOME/.claude is not masked"
          assert_contains "$(cat "$CN_REPORT")" "HOME_CLAUDE_JSON=1" "claude-native HOME/.claude.json is not masked"
          CPROCS="$(sed -n 's/^PROCS=//p' "$CN_REPORT" | head -1)"
          if [ -n "$CPROCS" ] && [ "$CPROCS" -lt "$CN_HOST_PROCS" ]; then
            __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
          else
            fail "claude-native sees host-sized process table (inside=$CPROCS host=$CN_HOST_PROCS)"
          fi
        else
          fail "claude-native probe report missing: $COUT"
        fi
      fi
    fi

    # negative control: claude-native script without --unshare-pid shares the host PID namespace
    CN_MUT_TREE="$TEST_TMP/cn-mut-tree"
    timeout 30 mkdir -p "$CN_MUT_TREE"
    timeout 30 cp -a "$REPO_ROOT/scripts" "$CN_MUT_TREE/scripts"
    for _d in hooks skills references platforms mods docs src; do
      [ -e "$REPO_ROOT/$_d" ] && timeout 30 ln -s "$REPO_ROOT/$_d" "$CN_MUT_TREE/$_d"
    done
    sed_mutant "$HETERO" "$CN_MUT_TREE/scripts/dispatch-hetero.sh" '/^    --unshare-pid$/d' \
      || fail "claude-native mutant tree sed failed"
    if require_marker_alive "negative control: claude-native mutant without --unshare-pid" "$CN_MARK" "$CN_SLEEP_PID"; then
      timeout 30 rm -f "$CN_REPORT"
      CN_MUT_OUT="$(CN_RAIL_SCRIPT="$CN_MUT_TREE/scripts/dispatch-hetero.sh" CN_RUN "$CN_BIN2" "feat/cn-mut-pidns-$$")"; CN_MUT_RC=$?
      if [ "$CN_MUT_RC" -ne 0 ] || [ ! -r "$CN_REPORT" ] || [ ! -s "$CN_REPORT" ] \
         || ! grep -q '^PROCS=' "$CN_REPORT" || ! grep -q '^OUTSIDE_VISIBLE=' "$CN_REPORT"; then
        CN_MUT_TAIL="$(printf '%s\n' "$CN_MUT_OUT" | tail -n 5 | tr '\n' ' ')"
        fail "突變版沒跑起來: negative control claude-native mutant without --unshare-pid (rc=$CN_MUT_RC); last 5 lines output: $CN_MUT_TAIL"
      elif ! require_marker_alive "negative control: claude-native mutant without --unshare-pid" "$CN_MARK" "$CN_SLEEP_PID"; then
        :
      elif grep -q '^OUTSIDE_VISIBLE=1$' "$CN_REPORT"; then
        __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
      else
        fail "negative control: claude-native mutant without --unshare-pid did not see OUTSIDE_VISIBLE=1: $(tr '\n' ' ' < "$CN_REPORT")"
      fi
    fi

    # exit code passthrough: claude exits 7, dispatch reports agent exit 7 (not swallowed by bwrap)
    CN_BIN_RC="$TEST_TMP/cn-bin-rc"; mkdir -p "$CN_BIN_RC"
    cat > "$CN_BIN_RC/claude" <<'EOF'
#!/usr/bin/env bash
cat >/dev/null
exit 7
EOF
    chmod +x "$CN_BIN_RC/claude"
    RCOUT="$(CN_RUN "$CN_BIN_RC" "feat/cn-rc-$$")"; RCRC=$?
    [ "$RCRC" -ne 0 ] || fail "claude-native nonzero exit was swallowed by the wrapper"
    assert_contains "$RCOUT" "agent exit 7" "claude-native child's exit code is passed through"

    # timeout: a background process started inside the worker is reaped too
    CN_BG_MARK="ap-cn-bg-$$-$(date +%s)"
    CN_STARTED="$TEST_TMP/cn-timeout-started"
    CN_BIN_TO="$TEST_TMP/cn-bin-timeout"; mkdir -p "$CN_BIN_TO"
    cat > "$CN_BIN_TO/claude" <<EOF
#!/usr/bin/env bash
cat >/dev/null
printf 'started\n' > "$CN_STARTED"
( exec -a '$CN_BG_MARK' sleep 1800 ) &
trap '' TERM
while :; do sleep 1; done
EOF
    chmod +x "$CN_BIN_TO/claude"
    rm -f "$CN_STARTED"
    TOUT="$(CN_RUN "$CN_BIN_TO" "feat/cn-to-$$" --timeout 3s --idle-timeout 3s --hard-timeout 3s)"; TORC=$?
    assert_file_exists "$CN_STARTED" "claude-native timeout worker started"
    assert_contains "$TOUT" '"timed_out": true' "claude-native run ended by wall timeout"
    sleep 0.5
    if marker_visible "$CN_BG_MARK"; then
      marker_pids "$CN_BG_MARK" | while IFS= read -r p; do kill -9 "$p" 2>/dev/null || true; done
      fail "claude-native background process survived the timeout"
    else
      __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
    fi
  fi
  cleanup_marker_processes
fi

TEST_TOTAL_SECONDS=$((SECONDS - TEST_START_SECONDS))
printf 'dispatch-worker-pidns total seconds: %s\n' "$TEST_TOTAL_SECONDS"
finalize_test
