#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# RED at 51def4fb
# FAIL [dispatch-hetero-watchdog-followups] assert_r6_cancel_skips_kill_when_cmdline_lacks_tag: unrelated helper 3033051 was killed
# FAIL [dispatch-hetero-watchdog-followups] 7 passed, 1 failed
#       - assert_r6_cancel_skips_kill_when_cmdline_lacks_tag: unrelated helper 3033051 was killed
# EXIT:1
#
# RED at a1ca251e:
# FAIL [dispatch-hetero-watchdog-followups] plain nojobcontrol timeout_enforced: expected 'true', got 'false'
# FAIL [dispatch-hetero-watchdog-followups] manifest timeout_enforced: expected 'true', got 'false'
# FAIL [dispatch-hetero-watchdog-followups] detached nojobcontrol timeout_enforced: expected 'true', got 'false'
# FAIL [dispatch-hetero-watchdog-followups] 2 passed, 3 failed
#       - plain nojobcontrol timeout_enforced: expected 'true', got 'false'
#       - manifest timeout_enforced: expected 'true', got 'false'
#       - detached nojobcontrol timeout_enforced: expected 'true', got 'false'
# EXIT:1
#
# RED at b9fbc8fc
# FAIL [dispatch-hetero-watchdog-followups] worker stdin target: expected '/dev/null', got 'pipe:[716059804]'
# FAIL [dispatch-hetero-watchdog-followups] 7 passed, 1 failed
#       - worker stdin target: expected '/dev/null', got 'pipe:[716059804]'
# EXIT:1
#
# Follow-ups 1/9: no-setsid / no-job-control degrade + set +m scoping.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
export AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1   # HETERO_TEST_* seams in dispatch-hetero.sh are inert without it

# The ticket-lock namespace is uid-only by design (9f47687c1a); the literal default
# /tmp/autopilot-ticket-locks-<uid> cannot be created on a read-only /tmp host. The
# suite pins it inside its own sandbox (same fix as dispatch-hetero-digest-lock.test.sh).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hosts without unprivileged user namespaces cannot run the bwrap Claude-home deny
# sandbox (489214c616); the suite's grok workers would die precondition_failed. The
# watchdog behavior under test is independent of the deny sandbox — same off-switch
# dispatch-hetero.test.sh and dispatch-hetero-digest-lock.test.sh already use.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
REAL_NODE="$(command -v node)"
# Hosts whose user namespace maps root to overflow uid 65534 make runtime-paths.js
# refuse every private dir; answer only its CLI so manifest writes still exercise the
# real dispatch path. The shim creates/chmods only a private dir under TEST_TMP;
# anything else is forwarded unchanged to the real node (no mkdir, no chmod).
write_overflow_shim() {
  local dest="$1"
  cat > "$dest" <<EOF
#!/usr/bin/env bash
test_tmp="$TEST_TMP"
real_node="$REAL_NODE"
in_test_tmp() {
  case "\$1" in
    "\$test_tmp"/*)
      case "/\$1/" in
        */../*) return 1 ;;
      esac
      return 0 ;;
  esac
  return 1
}
case "\${1:-}" in
  */runtime-paths.js)
    case "\${2:-}" in
      runs-dir)
        d="\${AUTOPILOT_DISPATCH_RUNS_DIR:-\${TMPDIR:-/tmp}/autopilot-dispatch-runs}"
        in_test_tmp "\$d" || exec "\$real_node" "\$@"
        if [ "\${3:-}" = "--ensure" ]; then mkdir -p "\$d" && chmod 700 "\$d" 2>/dev/null || true; fi
        printf '%s\n' "\$d"; exit 0 ;;
      rail-runs-dir)
        d="\${AUTOPILOT_DISPATCH_RUNS_DIR:-\${TMPDIR:-/tmp}/autopilot-dispatch-runs}"
        in_test_tmp "\$d" || exec "\$real_node" "\$@"
        printf '%s\n' "\$d"; exit 0 ;;
      tmpdir)
        d="\${TMPDIR:-/tmp}"
        in_test_tmp "\$d" || exec "\$real_node" "\$@"
        if [ "\${3:-}" = "--ensure" ]; then mkdir -p "\$d" && chmod 700 "\$d" 2>/dev/null || true; fi
        printf '%s\n' "\$d"; exit 0 ;;
    esac ;;
esac
exec "\$real_node" "\$@"
EOF
  chmod +x "$dest"
}
OVERFLOW_TRUST=0
if ! "$REAL_NODE" -e '
  const rp = require(process.argv[1]);
  const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
  process.exit(rp.evaluateRunsDir(env).decision === "refuse" ? 1 : 0);
' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$TEST_TMP/runs-probe" 2>/dev/null; then
  OVERFLOW_TRUST=1
fi
if [ "$OVERFLOW_TRUST" = 1 ]; then
  mkdir -p "$TEST_TMP/node-overflow-bin"
  write_overflow_shim "$TEST_TMP/node-overflow-bin/node"
  export PATH="$TEST_TMP/node-overflow-bin:$PATH"
fi
export AUTOPILOT_GROK_EFFORT_PROBE=0

DEFAULT_CAP_ISOLATION_DIR="$TEST_TMP/engine-capability-default"
mkdir -p "$DEFAULT_CAP_ISOLATION_DIR"
export ENGINE_CAPABILITY_DIR="$DEFAULT_CAP_ISOLATION_DIR"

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

pid_alive() {
  kill -0 "$1" 2>/dev/null
}

install_sleep_stub() {
  local dest="$1"
  cat > "$dest" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  cat <<'MODELS'
Available models

cursor-grok-4.6-low - Grok 4.6 (low)
cursor-grok-4.6-low-fast - Grok 4.6 (low, fast)
cursor-grok-4.6-medium - Grok 4.6 (medium)
cursor-grok-4.6-medium-fast - Grok 4.6 (medium, fast)
cursor-grok-4.6-high - Grok 4.6 (high)
cursor-grok-4.6-high-fast - Grok 4.6 (high, fast)
cursor-grok-4.6-xhigh - Grok 4.6 (xhigh)
cursor-grok-4.6-xhigh-fast - Grok 4.6 (xhigh, fast)
gpt-5.3-codex-low - GPT-5.3 Codex (low)
gpt-5.3-codex-low-fast - GPT-5.3 Codex (low, fast)
gpt-5.3-codex - GPT-5.3 Codex (medium)
gpt-5.3-codex-fast - GPT-5.3 Codex (medium, fast)
gpt-5.3-codex-high - GPT-5.3 Codex (high)
gpt-5.3-codex-high-fast - GPT-5.3 Codex (high, fast)
gpt-5.3-codex-xhigh - GPT-5.3 Codex (xhigh)
gpt-5.3-codex-xhigh-fast - GPT-5.3 Codex (xhigh, fast)
MODELS
  exit 0
fi
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
if [ -n "${HETERO_TEST_PIDFILE:-}" ]; then
  echo "$$" > "$HETERO_TEST_PIDFILE"
fi
if [ "${HETERO_TEST_IGNORE_TERM:-0}" = "1" ]; then
  trap '' TERM
fi
if [ "${HETERO_TEST_BUSYLOOP:-0}" = "1" ]; then
  while :; do sleep 1; done
fi
sleep "${HETERO_TEST_SLEEP:-120}"
exit 0
EOF
  chmod +x "$dest"
}

hide_cgroup_dir() {
  local hide="$1"
  mkdir -p "$hide"
  cat > "$hide/systemd-run" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  chmod +x "$hide/systemd-run"
}

LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

assert_r1_nojobcontrol_reports_unenforced() {
  local hide="$TEST_TMP/hide-cgroup-njc"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-njc" runs="$TEST_TMP/runs-njc"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  local out json mf
  out="$(cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_NO_SETSID=1 HETERO_TEST_NO_JOBCONTROL=1 HETERO_TEST_SLEEP=0 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-njc --prompt-file "$PROMPT" --timeout 3s 2>&1)" || true
  json="$(last_json "$out")"
  [ -n "$json" ] || fail "assert_r1_nojobcontrol_reports_unenforced: missing JSON: $out"
  assert_eq "$(json_get "$json" timeout_enforced)" "false" "plain nojobcontrol timeout_enforced"
  mf="$(find "$runs" -name '*.manifest.json' | head -1)"
  [ -n "$mf" ] || fail "assert_r1_nojobcontrol_reports_unenforced: no manifest"
  assert_eq "$(json_get "$(cat "$mf")" timeout_enforced)" "false" "manifest timeout_enforced"
}

assert_r1_nojobcontrol_detached_real_path() {
  local hide="$TEST_TMP/hide-cgroup-njc-d"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-njc-d"
  local runs="$TEST_TMP/runs-njc-d" ledger="$TEST_TMP/njc-d/ledger.jsonl"
  local result="${ledger}.results/wdog-njc-d.implement.result.json"
  mkdir -p "$runs" "$(dirname "$ledger")"
  bash "$LEDGER_SH" init --ledger "$ledger" >/dev/null
  install_sleep_stub "$stub"
  (
    cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      HETERO_TEST_NO_SETSID=1 HETERO_TEST_NO_JOBCONTROL=1 HETERO_TEST_SLEEP=0 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-njc-d --prompt-file "$PROMPT" --timeout 3s \
      --ledger "$ledger" --run-id wdog-njc-d --stage implement
  ) >/dev/null 2>&1 &
  if ! poll_until 55 test -f "$result"; then
    fail "assert_r1_nojobcontrol_detached_real_path: result not available within 55s"
    return
  fi
  local json
  json="$(cat "$result")"
  [ -n "$json" ] || fail "assert_r1_nojobcontrol_detached_real_path: empty result"
  assert_eq "$(json_get "$json" timeout_enforced)" "false" "detached nojobcontrol timeout_enforced"
}

assert_r1_nosetsid_with_jobcontrol_still_enforces() {
  local hide="$TEST_TMP/hide-cgroup-jc"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-jc" pidfile="$TEST_TMP/jc.pid" runs="$TEST_TMP/runs-jc"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  : > "$pidfile"
  local start now elapsed out json stubpid
  start="$(date +%s)"
  out="$(cd "$SBX" && timeout 30 env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_NO_SETSID=1 HETERO_TEST_PIDFILE="$pidfile" HETERO_TEST_SLEEP=120 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-jc --prompt-file "$PROMPT" --timeout 3s 2>&1)" || true
  now="$(date +%s)"; elapsed=$((now - start))
  json="$(last_json "$out")"
  if [ "$(json_get "$json" timeout_enforced)" != "true" ]; then
    fail "assert_r1_nosetsid_with_jobcontrol_still_enforces: expected timeout_enforced=true (got $(json_get "$json" timeout_enforced)); liveness must see the job-control worker pgid. json=$json"
    return
  fi
  [ "$elapsed" -lt 30 ] || fail "assert_r1_nosetsid_with_jobcontrol_still_enforces: took ${elapsed}s"
  assert_eq "$(json_get "$json" timed_out)" "true" "nosetsid+jobcontrol timed_out"
  assert_eq "$(json_get "$json" timeout_enforced)" "true" "nosetsid+jobcontrol timeout_enforced"
  stubpid="$(cat "$pidfile" 2>/dev/null || true)"
  [ -n "$stubpid" ] || fail "assert_r1_nosetsid_with_jobcontrol_still_enforces: no pidfile"
  if pid_alive "$stubpid"; then
    fail "assert_r1_nosetsid_with_jobcontrol_still_enforces: stub pid $stubpid still alive"
  fi
}

assert_r9_no_job_notices_on_stderr() {
  local hide="$TEST_TMP/hide-cgroup-r9"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-r9" pidfile="$TEST_TMP/r9.pid" runs="$TEST_TMP/runs-r9"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  : > "$pidfile"
  local errf="$TEST_TMP/r9.err"
  (cd "$SBX" && timeout 30 env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_NO_SETSID=1 HETERO_TEST_PIDFILE="$pidfile" HETERO_TEST_SLEEP=120 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-r9 --prompt-file "$PROMPT" --timeout 3s >/dev/null) 2>"$errf" || true
  if grep -E '^[[:space:]]*\[[0-9]+\][+ ][[:space:]]*(Terminated|Killed|Done)' "$errf" >/dev/null; then
    fail "assert_r9_no_job_notices_on_stderr: bash job-status notice in stderr: $(cat "$errf")"
  fi
}

host_has_user_scope() {
  command -v systemd-run >/dev/null 2>&1 \
    && systemd-run --user --scope --quiet -- true >/dev/null 2>&1
}

wait_pid_dead() {
  local pid="$1" limit="$2" n=0
  while [ "$n" -lt "$limit" ]; do
    pid_alive "$pid" || return 0
    sleep 1
    n=$((n + 1))
  done
  pid_alive "$pid" && return 1
  return 0
}

reap_pid() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  # Only signal a pid that is still present: after wait_pid_dead confirmed it
  # gone, a bare kill could hit a recycled pid.
  if pid_alive "$pid"; then
    kill -KILL "$pid" 2>/dev/null || true
  fi
  wait "$pid" 2>/dev/null || true
}

assert_r2_cgroup_kill_failure_falls_back_to_pgid() {
  if ! host_has_user_scope; then
    echo "SKIP assert_r2_cgroup_kill_failure_falls_back_to_pgid: no working systemd-run --user --scope on this host"
    return 0
  fi
  local stub="$TEST_TMP/grok-r2" pidfile="$TEST_TMP/r2.pid" runs="$TEST_TMP/runs-r2"
  local outf="$TEST_TMP/r2.out"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  : > "$pidfile"
  local stubpid="" dispid="" json
  (
    cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      HETERO_TEST_PIDFILE="$pidfile" HETERO_TEST_SLEEP=120 \
      HETERO_TEST_SYSTEMCTL_KILL_FAIL=1 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-r2 --prompt-file "$PROMPT" --timeout 3s
  ) >"$outf" 2>&1 &
  dispid=$!
  if ! poll_until 15 test -s "$pidfile"; then
    reap_pid "$dispid"
    fail "assert_r2_cgroup_kill_failure_falls_back_to_pgid: stub pidfile empty"
    return
  fi
  stubpid="$(cat "$pidfile" 2>/dev/null || true)"
  if ! wait_pid_dead "$stubpid" 30; then
    reap_pid "$stubpid"
    reap_pid "$dispid"
    fail "assert_r2_cgroup_kill_failure_falls_back_to_pgid: stub pid $stubpid still alive after 30s"
    return
  fi
  wait "$dispid" 2>/dev/null || true
  json="$(last_json "$(cat "$outf")")"
  [ -n "$json" ] || fail "assert_r2_cgroup_kill_failure_falls_back_to_pgid: missing JSON: $(cat "$outf")"
  assert_eq "$(json_get "$json" timed_out)" "true" "r2 cgroup fallback timed_out"
}

assert_r2_cgroup_kill_failure_detached_real_path() {
  if ! host_has_user_scope; then
    echo "SKIP assert_r2_cgroup_kill_failure_detached_real_path: no working systemd-run --user --scope on this host"
    return 0
  fi
  local stub="$TEST_TMP/grok-r2-d" pidfile="$TEST_TMP/r2-d.pid"
  local runs="$TEST_TMP/runs-r2-d" ledger="$TEST_TMP/r2-d/ledger.jsonl"
  local result="${ledger}.results/wdog-r2-d.implement.result.json"
  mkdir -p "$runs" "$(dirname "$ledger")"
  bash "$LEDGER_SH" init --ledger "$ledger" >/dev/null
  install_sleep_stub "$stub"
  : > "$pidfile"
  local stubpid="" json
  (
    cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      HETERO_TEST_PIDFILE="$pidfile" HETERO_TEST_SLEEP=120 \
      HETERO_TEST_SYSTEMCTL_KILL_FAIL=1 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-r2-d --prompt-file "$PROMPT" --timeout 3s \
      --ledger "$ledger" --run-id wdog-r2-d --stage implement
  ) >/dev/null 2>&1 &
  local wrap=$!
  if ! poll_until 55 test -f "$result"; then
    stubpid="$(cat "$pidfile" 2>/dev/null || true)"
    reap_pid "$stubpid"
    reap_pid "$wrap"
    fail "assert_r2_cgroup_kill_failure_detached_real_path: result not available within 55s"
    return
  fi
  json="$(cat "$result")"
  [ -n "$json" ] || fail "assert_r2_cgroup_kill_failure_detached_real_path: empty result"
  assert_eq "$(json_get "$json" timed_out)" "true" "r2 detached timed_out"
  stubpid="$(cat "$pidfile" 2>/dev/null || true)"
  [ -n "$stubpid" ] || fail "assert_r2_cgroup_kill_failure_detached_real_path: no pidfile"
  if ! wait_pid_dead "$stubpid" 30; then
    reap_pid "$stubpid"
    fail "assert_r2_cgroup_kill_failure_detached_real_path: stub pid $stubpid still alive"
  fi
  wait "$wrap" 2>/dev/null || true
}

assert_r6_cancel_skips_kill_when_cmdline_lacks_tag() {
  eval "$(sed -n '/^_watchdog_sleeppid_cmdline_has_tag() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_cancel_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  local tok="$TEST_TMP/dispatch-wdog-tok-r6neg"
  : > "$tok"
  WATCHDOG_TOKEN_FILE="$tok"
  WATCHDOG_PID=""
  /bin/sleep 120 &
  local helper=$!
  echo "$helper" > "${tok}.sleeppid"
  set -e -o pipefail
  _cancel_worker_watchdog
  set +e   # restore file-scope errexit state (lib.sh runs without -e)
  if ! pid_alive "$helper"; then
    fail "assert_r6_cancel_skips_kill_when_cmdline_lacks_tag: unrelated helper $helper was killed"
    return
  fi
  reap_pid "$helper"
  kill "$helper" 2>/dev/null || true
}

assert_r2_cgroup_worker_stdin_is_devnull() {
  local hide="$TEST_TMP/hide-cgroup-stdin" wrap="$TEST_TMP/wrap-systemd-run"
  local stub="$TEST_TMP/grok-stdin" runs="$TEST_TMP/runs-stdin"
  local rec="$TEST_TMP/worker-stdin.target"
  mkdir -p "$runs" "$wrap"
  : > "$rec"
  cat > "$stub" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = "--list-models" ]; then
  cat <<'MODELS'
Available models

cursor-grok-4.6-low - Grok 4.6 (low)
MODELS
  exit 0
fi
case " \$* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
readlink /proc/self/fd/0 > "$rec" || true
exit 0
EOF
  chmod +x "$stub"
  local out="" real_sr
  real_sr="$(command -v systemd-run || true)"
  if host_has_user_scope && [ -n "$real_sr" ]; then
    cat > "$wrap/systemd-run" <<WRAP
#!/usr/bin/env bash
readlink /proc/self/fd/0 > "$rec" || true
exec "$real_sr" "\$@"
WRAP
    chmod +x "$wrap/systemd-run"
    out="$(cd "$SBX" && env PATH="$wrap:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-stdin-cg --prompt-file "$PROMPT" --timeout 8s \
      < <(printf 'dispatcher-stdin-is-not-null\n') 2>&1)" || true
  else
    echo "SKIP assert_r2_cgroup_worker_stdin_is_devnull: no working systemd-run --user --scope; exercising plain path"
    hide_cgroup_dir "$hide"
    out="$(cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      HETERO_TEST_NO_SETSID=1 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-stdin-plain --prompt-file "$PROMPT" --timeout 8s \
      < <(printf 'dispatcher-stdin-is-not-null\n') 2>&1)" || true
  fi
  [ -s "$rec" ] || fail "assert_r2_cgroup_worker_stdin_is_devnull: worker did not record fd0: $out"
  local target
  target="$(cat "$rec")"
  assert_eq "$target" "/dev/null" "worker stdin target"
}

assert_r6_cancel_kills_when_cmdline_has_tag() {
  eval "$(sed -n '/^_watchdog_sleeppid_cmdline_has_tag() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_cancel_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  local tok="$TEST_TMP/dispatch-wdog-tok-r6pos"
  : > "$tok"
  local tag="${tok##*/}"
  WATCHDOG_TOKEN_FILE="$tok"
  WATCHDOG_PID=""
  bash -c 'exec -a "hetero-wall-watchdog-'"$tag"'" /bin/sleep 120' &
  local helper=$!
  echo "$helper" > "${tok}.sleeppid"
  set -e -o pipefail
  _cancel_worker_watchdog
  set +e   # restore file-scope errexit state (lib.sh runs without -e)
  if pid_alive "$helper"; then
    reap_pid "$helper"
    fail "assert_r6_cancel_kills_when_cmdline_has_tag: tagged sleeper $helper still alive"
    return
  fi
  wait "$helper" 2>/dev/null || true
  kill "$helper" 2>/dev/null || true
}

# RED at 39264663
# FAIL [dispatch-hetero-watchdog-followups] assert_r3_zombie_worker_not_stamped_timed_out: fired marker exists for zombie worker
# FAIL [dispatch-hetero-watchdog-followups] 0 passed, 1 failed
#       - assert_r3_zombie_worker_not_stamped_timed_out: fired marker exists for zombie worker
# EXIT:1
assert_r3_zombie_worker_not_stamped_timed_out() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  eval "$(sed -n '/^_self_pgid() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_stat_rest() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_starttime() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_leader_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_group_has_live_member() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^worker_group_signal_target() {/,/^}$/p' "$REPO_ROOT/scripts/lib/worker-containment.sh")"
  eval "$(sed -n '/^_watchdog_signal_worker() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_fire() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_arm_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  local zpid="" holder="" zfile="$TEST_TMP/r3-zombie.pid"
  : > "$zfile"
  # Holder stays alive and does not wait; child is its own session/group then exits.
  # The child exits only after the holder has exec'd sleep (comm=sleep): a bash holder
  # reaps a child that exits before the exec, and the zombie would never exist.
  bash -c 'setsid bash -c '"'"'c=; until [ "$c" = sleep ]; do read -r c < /proc/$PPID/comm 2>/dev/null || exit 0; done; exit 0'"'"' & echo $! > "'"$zfile"'"; exec sleep 30' &
  holder=$!
  local n=0 st=""
  while [ "$n" -lt 50 ]; do
    zpid="$(tr -d '[:space:]' < "$zfile" 2>/dev/null || true)"
    if [ -n "$zpid" ]; then
      st="$(ps -o state= -p "$zpid" 2>/dev/null | tr -d '[:space:]')"
      case "$st" in
        Z*) break ;;
      esac
    fi
    sleep 0.05
    n=$((n + 1))
  done
  case "$st" in
    Z*) ;;
    *) reap_pid "$holder"; fail "assert_r3_zombie_worker_not_stamped_timed_out: pid ${zpid:-unset} never became zombie (state='${st:-gone}')"; return ;;
  esac
  # psfix round 3: record the forked leader's starttime like run_worker does;
  # an unrecorded identity would fail closed (alive) and never prove the zombie.
  WORKER_RP="$zpid"
  WORKER_RP_START="$(_watchdog_proc_starttime "$zpid" 2>/dev/null || true)"
  WORKER_SID="$zpid"
  _arm_worker_watchdog 1
  local tok="$WATCHDOG_TOKEN_FILE"
  sleep 3
  if [ -f "${tok}.fired" ]; then
    fail "assert_r3_zombie_worker_not_stamped_timed_out: fired marker exists for zombie worker"
    rm -f "$tok" "${tok}.fired" "${tok}.sleeppid" 2>/dev/null || true
    reap_pid "$holder"
    return
  fi
  rm -f "$tok" "${tok}.fired" "${tok}.sleeppid" 2>/dev/null || true
  [ -n "${WATCHDOG_PID:-}" ] && wait "${WATCHDOG_PID}" 2>/dev/null || true
  reap_pid "$holder"

  unset SCOPE_UNIT WORKER_FALLBACK_PGID
  local live=""
  setsid /bin/sleep 30 &
  live=$!
  WORKER_RP="$live"
  WORKER_RP_START="$(_watchdog_proc_starttime "$live" 2>/dev/null || true)"
  WORKER_SID="$live"
  _arm_worker_watchdog 1
  tok="$WATCHDOG_TOKEN_FILE"
  local i=0
  while [ "$i" -lt 40 ]; do
    [ -f "${tok}.fired" ] && break
    sleep 0.1
    i=$((i + 1))
  done
  [ -f "${tok}.fired" ] || fail "assert_r3_zombie_worker_not_stamped_timed_out: live worker did not produce fired marker"
  i=0
  while [ "$i" -lt 40 ]; do
    st="$(ps -o state= -p "$live" 2>/dev/null | tr -d '[:space:]')"
    case "$st" in
      Z*|"") break ;;
    esac
    sleep 0.1
    i=$((i + 1))
  done
  st="$(ps -o state= -p "$live" 2>/dev/null | tr -d '[:space:]')"
  case "$st" in
    S|R|D|T) fail "assert_r3_zombie_worker_not_stamped_timed_out: live worker $live still running after TERM (state='$st')" ;;
  esac
  rm -f "$tok" "${tok}.fired" "${tok}.sleeppid" 2>/dev/null || true
  [ -n "${WATCHDOG_PID:-}" ] && wait "${WATCHDOG_PID}" 2>/dev/null || true
  wait "$live" 2>/dev/null || true
}

_r3_assert_no_leftover_watchdog() {
  local tmpdir="$1" label="$2"
  local f tag sp cmd
  for f in "$tmpdir"/dispatch-wdog-tok-*.sleeppid; do
    [ -e "$f" ] || continue
    tag="$(basename "${f%.sleeppid}")"
    sp="$(cat "$f" 2>/dev/null || true)"
    if [ -n "$sp" ] && [ -r "/proc/${sp}/cmdline" ]; then
      cmd="$(tr '\0' ' ' < "/proc/${sp}/cmdline" 2>/dev/null || true)"
      if [[ "$cmd" == *"hetero-wall-watchdog-${tag}"* ]]; then
        fail "${label}: leftover watchdog sleeper pid $sp tag $tag"
        return 1
      fi
    fi
  done
  return 0
}

assert_r3_natural_exit_before_deadline_not_timed_out_real_path() {
  set +e
  local hide="$TEST_TMP/hide-cgroup-r3"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-r3-nat" runs="$TEST_TMP/runs-r3-nat"
  local wdtmp="$TEST_TMP/wdog-r3-nat"
  mkdir -p "$runs" "$wdtmp"
  install_sleep_stub "$stub"
  local out json
  out="$(cd "$SBX" && env PATH="$hide:$PATH" TMPDIR="$wdtmp" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_SLEEP=0 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-r3-nat --prompt-file "$PROMPT" --timeout 30s 2>&1)" || true
  json="$(last_json "$out")"
  [ -n "$json" ] || fail "assert_r3_natural_exit_before_deadline_not_timed_out_real_path: missing JSON: $out"
  assert_eq "$(json_get "$json" timed_out)" "false" "inline natural-exit timed_out"
  _r3_assert_no_leftover_watchdog "$wdtmp" "assert_r3_natural_exit_before_deadline_not_timed_out_real_path inline"

  local stubd="$TEST_TMP/grok-r3-nat-d"
  local runsd="$TEST_TMP/runs-r3-nat-d" ledger="$TEST_TMP/r3-nat-d/ledger.jsonl"
  local wdtmpd="$TEST_TMP/wdog-r3-nat-d"
  local result="${ledger}.results/wdog-r3-nat.implement.result.json"
  mkdir -p "$runsd" "$(dirname "$ledger")" "$wdtmpd"
  bash "$LEDGER_SH" init --ledger "$ledger" >/dev/null
  install_sleep_stub "$stubd"
  (
    cd "$SBX" && env PATH="$hide:$PATH" TMPDIR="$wdtmpd" AUTOPILOT_DISPATCH_RUNS_DIR="$runsd" \
      HETERO_TEST_SLEEP=0 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stubd" \
      --branch feat/wdog-r3-nat-d --prompt-file "$PROMPT" --timeout 30s \
      --ledger "$ledger" --run-id wdog-r3-nat --stage implement
  ) >/dev/null 2>&1 &
  local wrap=$!
  if ! poll_until 55 test -f "$result"; then
    reap_pid "$wrap"
    fail "assert_r3_natural_exit_before_deadline_not_timed_out_real_path: detached result not available within 55s"
    return
  fi
  json="$(cat "$result")"
  [ -n "$json" ] || fail "assert_r3_natural_exit_before_deadline_not_timed_out_real_path: empty detached result"
  assert_eq "$(json_get "$json" timed_out)" "false" "detached natural-exit timed_out"
  wait "$wrap" 2>/dev/null || true
  _r3_assert_no_leftover_watchdog "$wdtmpd" "assert_r3_natural_exit_before_deadline_not_timed_out_real_path detached"
}

assert_r1_nojobcontrol_reports_unenforced
assert_r1_nojobcontrol_detached_real_path
assert_r1_nosetsid_with_jobcontrol_still_enforces
assert_r9_no_job_notices_on_stderr
assert_r2_cgroup_kill_failure_falls_back_to_pgid
assert_r2_cgroup_kill_failure_detached_real_path
assert_r2_cgroup_worker_stdin_is_devnull
assert_r6_cancel_skips_kill_when_cmdline_lacks_tag
assert_r6_cancel_kills_when_cmdline_has_tag
assert_r3_alive_helper_matches_exact_pgid() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  eval "$(sed -n '/^_watchdog_proc_stat_rest() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_starttime() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_leader_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_group_has_live_member() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"
  local live="" other="" holder="" zfile="$TEST_TMP/r3-pgid-z.pid"
  : > "$zfile"
  setsid /bin/sleep 30 &
  live=$!
  setsid /bin/sleep 30 &
  other=$!
  local live_pg="" other_pg="" live_start=""
  live_pg="$(ps -o pgid= -p "$live" 2>/dev/null | tr -d '[:space:]')"
  other_pg="$(ps -o pgid= -p "$other" 2>/dev/null | tr -d '[:space:]')"
  [ -n "$live_pg" ] || { wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; fail "assert_r3_alive_helper_matches_exact_pgid: live pgid empty"; return; }
  [ -n "$other_pg" ] || { wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; fail "assert_r3_alive_helper_matches_exact_pgid: other pgid empty"; return; }
  [ "$live_pg" != "$other_pg" ] || { wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; fail "assert_r3_alive_helper_matches_exact_pgid: live and other share pgid $live_pg"; return; }
  # psfix round 3: the setsid child IS the forked leader (pid == pgid == rp), so
  # record (pid, starttime) exactly like run_worker's setsid branch.
  live_start="$(_watchdog_proc_starttime "$live" 2>/dev/null || true)"
  [ -n "$live_start" ] || { wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; fail "assert_r3_alive_helper_matches_exact_pgid: live starttime unreadable"; return; }
  WORKER_RP="$live"
  WORKER_RP_START="$live_start"
  WORKER_SID="$live_pg"
  if ! _watchdog_worker_alive; then
    wait "$live" 2>/dev/null || true
    wait "$other" 2>/dev/null || true
    fail "assert_r3_alive_helper_matches_exact_pgid: live group $live_pg judged not alive"
    return
  fi
  # The child exits only after the holder has exec'd sleep (comm=sleep): a bash holder
  # reaps a child that exits before the exec, and the zombie would never exist.
  bash -c 'setsid bash -c '"'"'c=; until [ "$c" = sleep ]; do read -r c < /proc/$PPID/comm 2>/dev/null || exit 0; done; exit 0'"'"' & echo $! > "'"$zfile"'"; exec sleep 30' &
  holder=$!
  local n=0 zpid="" st="" zstart=""
  while [ "$n" -lt 50 ]; do
    zpid="$(tr -d '[:space:]' < "$zfile" 2>/dev/null || true)"
    if [ -n "$zpid" ]; then
      st="$(ps -o state= -p "$zpid" 2>/dev/null | tr -d '[:space:]')"
      case "$st" in
        Z*) break ;;
      esac
    fi
    sleep 0.05
    n=$((n + 1))
  done
  case "$st" in
    Z*) ;;
    *) wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; reap_pid "$holder"
       fail "assert_r3_alive_helper_matches_exact_pgid: pid ${zpid:-unset} never became zombie (state='${st:-gone}')"; return ;;
  esac
  # psfix round 3: the zombie was the forked leader; record its (pid, starttime)
  # while its stat is still readable. The zombie check fires on the recorded identity.
  zstart="$(_watchdog_proc_starttime "$zpid" 2>/dev/null || true)"
  [ -n "$zstart" ] || { wait "$live" 2>/dev/null || true; wait "$other" 2>/dev/null || true; reap_pid "$holder"
    fail "assert_r3_alive_helper_matches_exact_pgid: zombie starttime unreadable"; return; }
  WORKER_RP="$zpid"
  WORKER_RP_START="$zstart"
  WORKER_SID="$zpid"
  if _watchdog_worker_alive; then
    wait "$live" 2>/dev/null || true
    wait "$other" 2>/dev/null || true
    reap_pid "$holder"
    fail "assert_r3_alive_helper_matches_exact_pgid: zombie-only group judged alive (helper always-alive would pass this)"
    return
  fi
  # A recorded-but-gone pid is proven dead (no pid-1 walk, no stranger signal).
  WORKER_RP="999999999"
  WORKER_RP_START="$zstart"
  WORKER_SID=""
  if _watchdog_worker_alive; then
    wait "$live" 2>/dev/null || true
    wait "$other" 2>/dev/null || true
    reap_pid "$holder"
    fail "assert_r3_alive_helper_matches_exact_pgid: gone recorded leader judged alive"
    return
  fi
  reap_pid "$holder"
  reap_pid "$live"
  reap_pid "$other"
}

assert_r3_zombie_worker_not_stamped_timed_out
assert_r3_alive_helper_matches_exact_pgid
assert_r3_natural_exit_before_deadline_not_timed_out_real_path

# RED at a9973f44
# FAIL [dispatch-hetero-watchdog-followups] assert_r10_result_json_never_default_timeout_source: OUTPUT timeout_source line still lists quoted default before parenthetical: #     "timeout_source": "default"|"caller"|"contract_wall"|"caller_within_wall"
# FAIL [dispatch-hetero-watchdog-followups] 0 passed, 1 failed
#       - assert_r10_result_json_never_default_timeout_source: OUTPUT timeout_source line still lists quoted default before parenthetical: #     "timeout_source": "default"|"caller"|"contract_wall"|"caller_within_wall"
# EXIT:1
assert_r10_result_json_never_default_timeout_source() {
  local src_line pre
  src_line="$(awk '/^# OUTPUT:/{p=1} p && /timeout_source/{print; exit}' "$SCRIPT")"
  [ -n "$src_line" ] || fail "assert_r10_result_json_never_default_timeout_source: missing OUTPUT timeout_source line"
  pre="${src_line%%\(*}"
  if grep -q '"default"' <<<"$pre"; then
    fail "assert_r10_result_json_never_default_timeout_source: OUTPUT timeout_source line still lists quoted default before parenthetical: $src_line"
    return
  fi

  assert_r10_result_ok() {
    local json="$1" label="$2"
    local src
    src="$(json_get "$json" timeout_source)"
    if [ -n "$src" ]; then
      case "$src" in
        caller|contract_wall|caller_within_wall) ;;
        *) fail "assert_r10_result_json_never_default_timeout_source: $label timeout_source='$src' not allowed" ;;
      esac
      [ "$src" != "default" ] || fail "assert_r10_result_json_never_default_timeout_source: $label result JSON has default"
    fi
  }

  local hide="$TEST_TMP/hide-cgroup-r10"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-r10" runs="$TEST_TMP/runs-r10"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  local out json mf
  out="$(cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_SLEEP=0 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-r10-none --prompt-file "$PROMPT" 2>&1)" || true
  json="$(last_json "$out")"
  [ -n "$json" ] || fail "assert_r10_result_json_never_default_timeout_source: missing no-timeout JSON: $out"
  assert_r10_result_ok "$json" "no-timeout"
  mf="$(find "$runs" -name '*.manifest.json' | head -1)"
  [ -n "$mf" ] || fail "assert_r10_result_json_never_default_timeout_source: no manifest"
  assert_eq "$(json_get "$(cat "$mf")" timeout_source)" "default" "no-timeout manifest timeout_source"

  local stubt="$TEST_TMP/grok-r10-t" runst="$TEST_TMP/runs-r10-t"
  mkdir -p "$runst"
  install_sleep_stub "$stubt"
  out="$(cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runst" \
    HETERO_TEST_SLEEP=0 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stubt" \
    --branch feat/wdog-r10-to --prompt-file "$PROMPT" --timeout 8s 2>&1)" || true
  json="$(last_json "$out")"
  [ -n "$json" ] || fail "assert_r10_result_json_never_default_timeout_source: missing timeout JSON: $out"
  assert_r10_result_ok "$json" "short-timeout"
}

assert_r10_result_json_never_default_timeout_source

install_descendant_stub() {
  local dest="$1"
  cat > "$dest" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  cat <<'MODELS'
Available models

cursor-grok-4.6-low - Grok 4.6 (low)
gpt-5.3-codex-low - GPT-5.3 Codex (low)
MODELS
  exit 0
fi
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
sleep 120 >/dev/null 2>&1 </dev/null &
_spid=$!
if [ -n "${HETERO_TEST_PIDFILE:-}" ]; then
  echo "$_spid" > "$HETERO_TEST_PIDFILE"
fi
exit 0
EOF
  chmod +x "$dest"
}

# RED at 4543f5f1
# FAIL [dispatch-hetero-watchdog-followups] assert_r8_detached_reaps_worker_session_descendants: sleeper pid 1005381 still alive after result
# FAIL [dispatch-hetero-watchdog-followups] detached contained: expected 'false', got 'true'
assert_r8_detached_reaps_worker_session_descendants() {
  local hide="$TEST_TMP/hide-cgroup-r8"
  hide_cgroup_dir "$hide"
  # Host strace -f follows the fixture's background sleeper and holds the worker
  # open before teardown; bypass tracing so this case exercises descendant reaping.
  cat > "$hide/strace" <<'EOF'
#!/usr/bin/env bash
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ "${1:-}" = "--" ] && shift
exec "$@"
EOF
  chmod +x "$hide/strace"
  local stub="$TEST_TMP/grok-r8-d" pidfile="$TEST_TMP/r8-d.pid"
  local runs="$TEST_TMP/runs-r8-d" ledger="$TEST_TMP/r8-d/ledger.jsonl"
  local result="${ledger}.results/wdog-r8-d.implement.result.json"
  mkdir -p "$runs" "$(dirname "$ledger")"
  bash "$LEDGER_SH" init --ledger "$ledger" >/dev/null
  install_descendant_stub "$stub"
  : > "$pidfile"
  local sleeper="" json wrap
  (
    cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      HETERO_TEST_PIDFILE="$pidfile" \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
      --branch feat/wdog-r8-d --prompt-file "$PROMPT" \
      --ledger "$ledger" --run-id wdog-r8-d --stage implement
  ) >/dev/null 2>&1 &
  wrap=$!
  if ! poll_until 55 test -f "$result"; then
    sleeper="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
    reap_pid "$sleeper"
    reap_pid "$wrap"
    fail "assert_r8_detached_reaps_worker_session_descendants: result not available within 55s"
    return
  fi
  json="$(cat "$result")"
  sleeper="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
  [ -n "$sleeper" ] || fail "assert_r8_detached_reaps_worker_session_descendants: sleeper pidfile empty"
  if [ -n "$sleeper" ] && ! wait_pid_dead "$sleeper" 8; then
    fail "assert_r8_detached_reaps_worker_session_descendants: sleeper pid $sleeper still alive after result"
  fi
  if [ -n "$(json_get "$json" contained)" ]; then
    assert_eq "$(json_get "$json" contained)" "true" "detached contained"
  fi
  reap_pid "$sleeper"
  wait "$wrap" 2>/dev/null || true

  # Inline control: same descendant stub; reap_container already runs on this path.
  local stubi="$TEST_TMP/grok-r8-i" pidfilei="$TEST_TMP/r8-i.pid" runsi="$TEST_TMP/runs-r8-i"
  mkdir -p "$runsi"
  install_descendant_stub "$stubi"
  : > "$pidfilei"
  local outi jsoni sleeperi
  outi="$(cd "$SBX" && env PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runsi" \
    HETERO_TEST_PIDFILE="$pidfilei" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stubi" \
    --branch feat/wdog-r8-i --prompt-file "$PROMPT" 2>&1)" || true
  jsoni="$(last_json "$outi")"
  sleeperi="$(tr -d '[:space:]' < "$pidfilei" 2>/dev/null || true)"
  [ -n "$sleeperi" ] || fail "assert_r8 inline: sleeper pidfile empty"
  if [ -n "$sleeperi" ] && ! wait_pid_dead "$sleeperi" 8; then
    fail "assert_r8 inline: sleeper pid $sleeperi still alive"
  fi
  if [ -n "$(json_get "$jsoni" contained)" ]; then
    assert_eq "$(json_get "$jsoni" contained)" "true" "inline contained"
  fi
  reap_pid "$sleeperi"
}

assert_r8_detached_reaps_worker_session_descendants

# RED at bec1ba916360f1ccb106601ed677ffe3f5a556e6:
# FAIL [dispatch-hetero-watchdog-followups] plain empty-ps helper should return alive (fail open): expected '0', got '1'
# FAIL [dispatch-hetero-watchdog-followups] SCOPE_UNIT empty-ps helper should return alive (fail open): expected '0', got '1'
# FAIL [dispatch-hetero-watchdog-followups] 14 passed, 2 failed
#       - plain empty-ps helper should return alive (fail open): expected '0', got '1'
#       - SCOPE_UNIT empty-ps helper should return alive (fail open): expected '0', got '1'
# EXIT:1
assert_r6_alive_check_fails_open_to_firing() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  eval "$(sed -n '/^_watchdog_proc_stat_rest() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_starttime() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_leader_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_group_has_live_member() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"

  local stubdir="$TEST_TMP/r6-ps-stub"
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  chmod +x "$stubdir/ps"

  # psfix round 3: the identity model reads /proc/<pid>/stat, NOT ps; a failing
  # ps stub no longer changes the judgment. Fail-closed now comes from the
  # recorded identity: an UNRECORDED starttime (or a group whose recorded leader
  # is gone) must still answer alive/unknown, never "dead by assumption".
  local rc="" saved_path="$PATH"
  PATH="$stubdir:$PATH"
  unset SCOPE_UNIT
  # Recorded group, unrecorded leader starttime: fail closed (alive).
  WORKER_SID="12345"
  WORKER_FALLBACK_PGID="12345"
  _watchdog_worker_alive
  rc=$?
  PATH="$saved_path"
  assert_eq "$rc" "0" "plain unrecorded-starttime group should return alive (fail closed)"

  PATH="$stubdir:$PATH"
  SCOPE_UNIT="scope-unit.service"
  WORKER_RP="12345"
  WORKER_FALLBACK_PGID="12345"
  unset WORKER_SID
  _watchdog_worker_alive
  rc=$?
  PATH="$saved_path"
  unset SCOPE_UNIT WORKER_RP
  assert_eq "$rc" "0" "SCOPE_UNIT unrecorded-starttime leader should return alive (fail closed)"

  local holder="" zfile="$TEST_TMP/r6-zombie.pid"
  : > "$zfile"
  # The child exits only after the holder has exec'd sleep (comm=sleep): a bash holder
  # reaps a child that exits before the exec, and the zombie would never exist.
  bash -c 'setsid bash -c '"'"'c=; until [ "$c" = sleep ]; do read -r c < /proc/$PPID/comm 2>/dev/null || exit 0; done; exit 0'"'"' & echo $! > "'"$zfile"'"; exec sleep 30' &
  holder=$!
  local n=0 zpid="" st=""
  while [ "$n" -lt 50 ]; do
    zpid="$(tr -d '[:space:]' < "$zfile" 2>/dev/null || true)"
    if [ -n "$zpid" ]; then
      st="$(ps -o state= -p "$zpid" 2>/dev/null | tr -d '[:space:]')"
      case "$st" in
        Z*) break ;;
      esac
    fi
    sleep 0.05
    n=$((n + 1))
  done
  case "$st" in
    Z*) ;;
    *) reap_pid "$holder"
       fail "assert_r6_alive_check_fails_open_to_firing: pid ${zpid:-unset} never became zombie (state='${st:-gone}')"; return ;;
  esac
  unset SCOPE_UNIT WORKER_RP
  # psfix round 3: the zombie was the forked leader; record (pid, starttime)
  # while its stat is readable. The recorded identity is a zombie -> dead.
  local zstart
  zstart="$(_watchdog_proc_starttime "$zpid" 2>/dev/null || true)"
  WORKER_RP="$zpid"
  WORKER_RP_START="$zstart"
  WORKER_SID="$zpid"
  WORKER_FALLBACK_PGID="$zpid"
  _watchdog_worker_alive
  rc=$?
  reap_pid "$holder"
  assert_eq "$rc" "1" "zombie-only recorded leader should still be dead"
}

assert_r6_alive_check_fails_open_to_firing

# RED at 77c371cc:
# FAIL [dispatch-hetero-watchdog-followups] SCOPE_UNIT unknown state with no fallback pgid should return alive: expected '0', got '1'
# FAIL [dispatch-hetero-watchdog-followups] 17 passed, 1 failed
#       - SCOPE_UNIT unknown state with no fallback pgid should return alive: expected '0', got '1'
# EXIT:1
assert_r7_scope_unknown_state_no_fallback_fires() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  eval "$(sed -n '/^_watchdog_proc_stat_rest() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_starttime() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_leader_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_group_has_live_member() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"

  local stubdir="$TEST_TMP/r7-ps-stub"
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  chmod +x "$stubdir/ps"

  # psfix round 3: identity model, not ps. An unrecorded leader starttime fails
  # closed (alive) regardless of the ps stub.
  local rc="" saved_path="$PATH"
  PATH="$stubdir:$PATH"
  SCOPE_UNIT="scope-unit.service"
  WORKER_RP="12345"
  unset WORKER_FALLBACK_PGID WORKER_SID
  _watchdog_worker_alive
  rc=$?
  PATH="$saved_path"
  unset SCOPE_UNIT WORKER_RP
  assert_eq "$rc" "0" "SCOPE_UNIT unrecorded-starttime leader with no fallback pgid should return alive (fail closed)"

  local holder="" zfile="$TEST_TMP/r7-zombie.pid"
  : > "$zfile"
  # The child exits only after the holder has exec'd sleep (comm=sleep): a bash holder
  # reaps a child that exits before the exec, and the zombie would never exist.
  bash -c 'setsid bash -c '"'"'c=; until [ "$c" = sleep ]; do read -r c < /proc/$PPID/comm 2>/dev/null || exit 0; done; exit 0'"'"' & echo $! > "'"$zfile"'"; exec sleep 30' &
  holder=$!
  local n=0 zpid="" st=""
  while [ "$n" -lt 50 ]; do
    zpid="$(tr -d '[:space:]' < "$zfile" 2>/dev/null || true)"
    if [ -n "$zpid" ]; then
      st="$(ps -o state= -p "$zpid" 2>/dev/null | tr -d '[:space:]')"
      case "$st" in
        Z*) break ;;
      esac
    fi
    sleep 0.05
    n=$((n + 1))
  done
  case "$st" in
    Z*) ;;
    *) reap_pid "$holder"
       fail "assert_r7_scope_unknown_state_no_fallback_fires: pid ${zpid:-unset} never became zombie (state='${st:-gone}')"; return ;;
  esac
  SCOPE_UNIT="scope-unit.service"
  # psfix round 3: the zombie was the forked leader; record (pid, starttime)
  # while its stat is readable. Zombie -> dead, even as the only identifier.
  local zstart
  zstart="$(_watchdog_proc_starttime "$zpid" 2>/dev/null || true)"
  WORKER_RP="$zpid"
  WORKER_RP_START="$zstart"
  unset WORKER_SID
  WORKER_FALLBACK_PGID="$zpid"
  _watchdog_worker_alive
  rc=$?
  reap_pid "$holder"
  unset SCOPE_UNIT WORKER_FALLBACK_PGID
  assert_eq "$rc" "1" "SCOPE_UNIT zombie-only recorded leader should still be dead"
}

assert_r7_scope_unknown_state_no_fallback_fires

# RED at e8c13c6bdffca6941d73b487138e54c0b7d0cbfe:
# FAIL [dispatch-hetero-watchdog-followups] ps unusable plain-neither: expected '0', got '1'
# FAIL [dispatch-hetero-watchdog-followups] ps unusable scope-neither: expected '0', got '1'
# FAIL [dispatch-hetero-watchdog-followups] 26 passed, 2 failed
#       - ps unusable plain-neither: expected '0', got '1'
#       - ps unusable scope-neither: expected '0', got '1'
# EXIT:1
assert_r8_alive_check_matrix() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  eval "$(sed -n '/^_watchdog_proc_stat_rest() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_proc_starttime() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_leader_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_group_has_live_member() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"

  local stubdir="$TEST_TMP/r8-ps-stub"
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  chmod +x "$stubdir/ps"

  # psfix round 3: the identity model reads /proc/<pid>/stat, not ps, so the
  # failing ps stub no longer drives the matrix. Every row below names a pid but
  # records NO starttime: the unrecorded identity fails CLOSED (alive) — that is
  # the contract the matrix now pins.
  local rc="" saved_path="$PATH" label="" sid="" fpg="" rp="" scope=""
  PATH="$stubdir:$PATH"
  while IFS='|' read -r label sid fpg rp scope; do
    [ -n "$label" ] || continue
    unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
    [ -n "$sid" ] && WORKER_SID="$sid"
    [ -n "$fpg" ] && WORKER_FALLBACK_PGID="$fpg"
    [ -n "$rp" ] && WORKER_RP="$rp"
    [ -n "$scope" ] && SCOPE_UNIT="$scope"
    _watchdog_worker_alive
    rc=$?
    assert_eq "$rc" "0" "unrecorded identity $label"
  done <<'ROWS'
plain-sid|12345|||
plain-fallback||12345||
plain-neither||||
scope-rp-only|||12345|scope-unit.service
scope-fallback-only||12345||scope-unit.service
scope-both||12345|12345|scope-unit.service
scope-neither||||scope-unit.service
ROWS
  PATH="$saved_path"
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START

  local live="" live_pg="" live_start=""
  setsid /bin/sleep 30 &
  live=$!
  live_pg="$(ps -o pgid= -p "$live" 2>/dev/null || true)"
  live_pg="${live_pg#"${live_pg%%[![:space:]]*}"}"
  live_pg="${live_pg%"${live_pg##*[![:space:]]}"}"
  [ -n "$live_pg" ] || { reap_pid "$live"; fail "assert_r8_alive_check_matrix: live pgid empty"; return; }
  # psfix round 3: the setsid child is the forked leader (pid == pgid == rp).
  live_start="$(_watchdog_proc_starttime "$live" 2>/dev/null || true)"
  WORKER_RP="$live"
  WORKER_RP_START="$live_start"
  WORKER_SID="$live_pg"
  _watchdog_worker_alive
  rc=$?
  reap_pid "$live"
  unset WORKER_SID WORKER_RP WORKER_RP_START
  assert_eq "$rc" "0" "live recorded process in target group"

  local holder="" zfile="$TEST_TMP/r8-zombie.pid"
  : > "$zfile"
  # The child exits only after the holder has exec'd sleep (comm=sleep): a bash holder
  # reaps a child that exits before the exec, and the zombie would never exist.
  bash -c 'setsid bash -c '"'"'c=; until [ "$c" = sleep ]; do read -r c < /proc/$PPID/comm 2>/dev/null || exit 0; done; exit 0'"'"' & echo $! > "'"$zfile"'"; exec sleep 30' &
  holder=$!
  local n=0 zpid="" st=""
  while [ "$n" -lt 50 ]; do
    zpid="$(cat "$zfile" 2>/dev/null || true)"
    zpid="${zpid#"${zpid%%[![:space:]]*}"}"
    zpid="${zpid%"${zpid##*[![:space:]]}"}"
    if [ -n "$zpid" ]; then
      st="$(ps -o state= -p "$zpid" 2>/dev/null || true)"
      st="${st#"${st%%[![:space:]]*}"}"
      st="${st%"${st##*[![:space:]]}"}"
      case "$st" in
        Z*) break ;;
      esac
    fi
    sleep 0.05
    n=$((n + 1))
  done
  case "$st" in
    Z*) ;;
    *) reap_pid "$holder"
       fail "assert_r8_alive_check_matrix: pid ${zpid:-unset} never became zombie (state='${st:-gone}')"; return ;;
  esac
  unset SCOPE_UNIT WORKER_RP WORKER_FALLBACK_PGID
  # psfix round 3: the zombie was the forked leader; record (pid, starttime)
  # while its stat is readable. Zombie -> dead.
  local zstart
  zstart="$(_watchdog_proc_starttime "$zpid" 2>/dev/null || true)"
  WORKER_RP="$zpid"
  WORKER_RP_START="$zstart"
  WORKER_SID="$zpid"
  _watchdog_worker_alive
  rc=$?
  reap_pid "$holder"
  unset WORKER_SID WORKER_RP WORKER_RP_START
  assert_eq "$rc" "1" "zombie-only recorded leader"

  # A recorded leader whose pid is GONE is proven dead (no pid-1 walk, no
  # stranger signal): the starttime record cannot rescue a vanished pid.
  unset SCOPE_UNIT WORKER_SID WORKER_FALLBACK_PGID
  WORKER_RP="999999999"
  WORKER_RP_START="$zstart"
  _watchdog_worker_alive
  rc=$?
  unset WORKER_RP WORKER_RP_START
  assert_eq "$rc" "1" "gone recorded leader with empty group"
}

assert_r8_alive_check_matrix

# BL-0099 item 2: no-setsid watchdog sleeper carries the argv0 tag, so cancel can reap it
# even when the watchdog subshell is already gone (WATCHDOG_PID empty).
assert_r11_nosetsid_sleeper_tagged_and_cancel_reaps() {
  set +e
  eval "$(sed -n '/^_watchdog_sleeppid_cmdline_has_tag() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_cancel_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_worker_alive() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^worker_group_signal_target() {/,/^}$/p' "$REPO_ROOT/scripts/lib/worker-containment.sh")"
  eval "$(sed -n '/^_watchdog_signal_worker() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_watchdog_fire() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_arm_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START
  WATCHDOG_TOKEN_FILE=""; WATCHDOG_PID=""
  HETERO_TEST_NO_SETSID=1 _arm_worker_watchdog 120
  local wd="$WATCHDOG_PID" tok="$WATCHDOG_TOKEN_FILE" sp="" cmd=""
  poll_until 5 test -s "${tok}.sleeppid"
  sp="$(cat "${tok}.sleeppid" 2>/dev/null)"
  cmd="$(tr '\0' ' ' < "/proc/$sp/cmdline" 2>/dev/null)"
  case "$cmd" in
    *"hetero-wall-watchdog-${tok##*/}"*) ;;
    *) fail "assert_r11: no-setsid sleeper cmdline lacks tag: '$cmd'" ;;
  esac
  WATCHDOG_PID=""   # simulate a lost watchdog subshell: cancel must reap the sleeper itself
  _cancel_worker_watchdog
  if ! wait_pid_dead "$sp" 3; then
    fail "assert_r11: no-setsid sleeper $sp survived cancel"
    reap_pid "$sp"
  fi
  reap_pid "$wd"
}

# BL-0099 item 3: the watchdog subshell clears sp once the sleeper is reaped so the TERM
# trap cannot signal a recycled pid. Pid recycling cannot be reproduced deterministically,
# so this pins the statement order in the function body.
assert_r11_watchdog_clears_sp_after_wait() {
  local body
  body="$(sed -n '/^_arm_worker_watchdog() {/,/^}$/p' "$SCRIPT")"
  if ! printf '%s\n' "$body" | grep -A1 'wait "\$sp"' | grep -q 'sp=""'; then
    fail "assert_r11: sp is not cleared right after wait \"\$sp\""
  fi
}

# BL-0099 item 4: a transient systemctl kill failure is retried (bounded), not given up on.
assert_r11_systemctl_kill_retries_transient_failure() {
  set +e
  eval "$(sed -n '/^_self_pgid() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^worker_group_signal_target() {/,/^}$/p' "$REPO_ROOT/scripts/lib/worker-containment.sh")"
  eval "$(sed -n '/^_watchdog_signal_worker() {/,/^}$/p' "$SCRIPT")"
  local bin="$TEST_TMP/r11-sysctl-bin" cnt="$TEST_TMP/r11-sysctl.cnt" rc
  mkdir -p "$bin"
  cat > "$bin/systemctl" <<STUB
#!/usr/bin/env bash
n=\$(cat "$cnt" 2>/dev/null || echo 0); n=\$((n+1)); echo \$n > "$cnt"
[ "\$n" -ge "\${R11_OK_AT:-2}" ] && exit 0
exit 1
STUB
  chmod +x "$bin/systemctl"
  SCOPE_UNIT="r11.scope"; unset WORKER_FALLBACK_PGID WORKER_SID
  echo 0 > "$cnt"
  PATH="$bin:$PATH" R11_OK_AT=2 _watchdog_signal_worker TERM
  rc=$?
  assert_eq "$rc" "0" "transient failure then success returns 0"
  assert_eq "$(cat "$cnt")" "2" "systemctl called twice"
  echo 0 > "$cnt"
  PATH="$bin:$PATH" R11_OK_AT=99 _watchdog_signal_worker TERM
  rc=$?
  assert_eq "$rc" "1" "persistent failure still returns 1"
  assert_eq "$(cat "$cnt")" "2" "retry is bounded to one extra attempt"
  unset SCOPE_UNIT
}

# BL-0099 item 6: HETERO_TEST_* knobs are inert without AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1.
assert_r11_test_knobs_inert_without_switch() {
  local hide="$TEST_TMP/hide-cgroup-r11sw"
  hide_cgroup_dir "$hide"
  local stub="$TEST_TMP/grok-r11sw" runs="$TEST_TMP/runs-r11sw"
  mkdir -p "$runs"
  install_sleep_stub "$stub"
  local out json
  out="$(cd "$SBX" && env -u AUTOPILOT_TEST_ALLOW_HETERO_SEAMS PATH="$hide:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    HETERO_TEST_NO_SETSID=1 HETERO_TEST_NO_JOBCONTROL=1 HETERO_TEST_SLEEP=0 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --model grok-4.5 --effort high --grok-bin "$stub" \
    --branch feat/wdog-r11sw --prompt-file "$PROMPT" --timeout 3s 2>&1)" || true
  json="$(last_json "$out")"
  [ -n "$json" ] || { fail "assert_r11 switch: missing JSON: $out"; return; }
  assert_eq "$(json_get "$json" timeout_enforced)" "true" "knobs ignored without switch: timeout_enforced stays true"
}

# runner tree teardown (Fleet-Task 01MAAETYPNVC9Z66KGXJHH78Y5):
# one timeout-bounded session query on Linux, no procfs -> empty/0, and unknown
# (timeout / signal / error message) -> rc 2 so the wait side retries until cap.
rt_now_ms() { date +%s%3N; }

rt_load_functions() {
  set +e
  unset SCOPE_UNIT WORKER_FALLBACK_PGID WORKER_SID WORKER_RP WORKER_RP_START HETERO_TEST_PROC_ROOT
  eval "$(sed -n '/^_runner_tree_live_pids() {/,/^}$/p' "$SCRIPT")"
  eval "$(sed -n '/^_wait_runner_tree_empty() {/,/^}$/p' "$SCRIPT")"
}

# Overflow shim: an external directory (outside TEST_TMP) is forwarded to the
# real node command unchanged; no mkdir/chmod runs on it. Negative control: an
# unconditional chmod 700 changes the external dir's 0777 to 0700, so the
# before/after mode assertion fails. A private dir under TEST_TMP is still
# created and tightened to 0700 by the shim.
assert_overflow_shim_external_dir_mode_unchanged() {
  local bin="$TEST_TMP/overflow-perm-bin" ext ext_before ext_after
  local priv priv_mode
  mkdir -p "$bin"
  write_overflow_shim "$bin/node"
  ext="$(mktemp -d "$(dirname "$TEST_TMP")/overflow-ext-XXXXXX")" || {
    fail "overflow shim: cannot create external dir"
    return
  }
  chmod 777 "$ext"
  ext_before="$(stat -c '%a' "$ext" 2>/dev/null || stat -f '%Lp' "$ext")"
  PATH="$bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$ext" \
    node "$REPO_ROOT/scripts/lib/runtime-paths.js" runs-dir --ensure >/dev/null 2>&1 || true
  PATH="$bin:$PATH" TMPDIR="$ext" \
    node "$REPO_ROOT/scripts/lib/runtime-paths.js" tmpdir --ensure >/dev/null 2>&1 || true
  ext_after="$(stat -c '%a' "$ext" 2>/dev/null || stat -f '%Lp' "$ext")"
  assert_eq "$ext_after" "$ext_before" "overflow shim: external dir permissions unchanged"
  rm -rf "$ext"
  priv="$TEST_TMP/overflow-perm-private/nested"
  PATH="$bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$priv" \
    node "$REPO_ROOT/scripts/lib/runtime-paths.js" runs-dir --ensure >/dev/null 2>&1 || true
  if [ ! -d "$priv" ]; then
    fail "overflow shim: private dir under TEST_TMP was not created"
    return
  fi
  priv_mode="$(stat -c '%a' "$priv" 2>/dev/null || stat -f '%Lp' "$priv")"
  assert_eq "$priv_mode" "700" "overflow shim: private dir under TEST_TMP mode 0700"
}

# Live child: stays up until the test creates its release file (25s escape cap),
# so a slow ps on a busy host cannot miss it; session filter excludes another
# session. Liveness is captured the moment the wait returns, before the release
# file and child exit are awaited, so an early return with the child still alive
# fails even when a slow query pushed elapsed past 1s. Negative control: an
# implementation that treats non-empty as empty returns in well under 1s (elapsed
# lower bound fails), dropping the session filter lists the outsider (not-listed
# assertion fails), and an early return after one slow query fails the recorded
# liveness assertion.
assert_runner_tree_waits_for_live_child() {
  rt_load_functions
  local childfile="$TEST_TMP/rt-child.pid" otherfile="$TEST_TMP/rt-other.pid"
  local releasefile="$TEST_TMP/rt-child.release"
  rm -f "$releasefile"
  : > "$childfile"; : > "$otherfile"
  setsid bash -c '
    release="$1"; pidfile="$2"
    echo $$ > "$pidfile"
    deadline=$((SECONDS + 25))
    while [ ! -e "$release" ] && [ "$SECONDS" -lt "$deadline" ]; do sleep 0.1; done
  ' bash "$releasefile" "$childfile" &
  local l1=$!
  setsid bash -c 'sleep 30 & echo $! > "$1"' bash "$otherfile" &
  local l2=$!
  if ! poll_until 5 test -s "$childfile"; then reap_pid "$l1"; reap_pid "$l2"; fail "runner tree: child pidfile empty"; return; fi
  if ! poll_until 5 test -s "$otherfile"; then reap_pid "$l1"; reap_pid "$l2"; fail "runner tree: outsider pidfile empty"; return; fi
  wait "$l2" 2>/dev/null || true
  local child outsider sid other_sid live rc start elapsed
  child="$(tr -d '[:space:]' < "$childfile")"
  outsider="$(tr -d '[:space:]' < "$otherfile")"
  [ -n "$child" ] && [ -n "$outsider" ] || { fail "runner tree: empty pid"; return; }
  sid="$(ps -o sid= -p "$child" 2>/dev/null | tr -d '[:space:]')"
  other_sid="$(ps -o sid= -p "$outsider" 2>/dev/null | tr -d '[:space:]')"
  if [ -z "$sid" ] || [ -z "$other_sid" ] || [ "$sid" = "$other_sid" ]; then
    reap_pid "$child"; reap_pid "$outsider"
    fail "runner tree: fixture sids not distinct (child='$sid' other='$other_sid')"
    return
  fi
  WORKER_SID="$sid"
  live="$(_runner_tree_live_pids)"; rc=$?
  assert_eq "$rc" "0" "runner tree live: query rc"
  if ! printf '%s\n' "$live" | grep -qx "$child"; then
    fail "runner tree live: same-session background child $child not listed (live='$live')"
  fi
  if printf '%s\n' "$live" | grep -qx "$outsider"; then
    fail "runner tree live: other-session pid $outsider listed (live='$live')"
  fi
  ( sleep 1.5; : > "$releasefile" ) &
  local releaser=$!
  start="$(rt_now_ms)"
  _wait_runner_tree_empty
  elapsed=$(( $(rt_now_ms) - start ))
  local child_stat child_alive_at_return
  child_stat="$(ps -o stat= -p "$child" 2>/dev/null | tr -d '[:space:]')"
  case "$child_stat" in
    ''|Z*) child_alive_at_return=0 ;;
    *) child_alive_at_return=1 ;;
  esac
  wait "$releaser" 2>/dev/null || true
  if [ "$elapsed" -lt 1000 ]; then
    fail "runner tree live: wait returned in ${elapsed}ms before live child exited"
  fi
  if [ "$elapsed" -gt 10000 ]; then
    fail "runner tree live: wait took ${elapsed}ms for a 1.5s release"
  fi
  wait "$l1" 2>/dev/null || true
  live="$(_runner_tree_live_pids)"
  if printf '%s\n' "$live" | grep -qx "$child"; then
    fail "runner tree live: child $child still listed after wait (live='$live')"
  fi
  if [ "$child_alive_at_return" != 0 ]; then
    fail "runner tree live: child $child was alive when wait returned (stat='$child_stat', elapsed=${elapsed}ms)"
  fi
  reap_pid "$child"
  reap_pid "$outsider"
  unset WORKER_SID
}

# No processes: query and wait return immediately (<=2s).
# Negative control: the same parser returns a line when ps rc0 prints a live
# pid, so an always-empty implementation cannot pass this case.
assert_runner_tree_no_processes_fast() {
  rt_load_functions
  local outfile="$TEST_TMP/rt-empty.out" out rc start elapsed
  : > "$outfile"
  WORKER_SID="999999999"
  start="$(rt_now_ms)"
  _runner_tree_live_pids > "$outfile"; rc=$?
  elapsed=$(( $(rt_now_ms) - start ))
  out="$(cat "$outfile")"
  assert_eq "$rc" "0" "runner tree empty: query rc"
  assert_eq "$out" "" "runner tree empty: query lists nothing"
  if [ "$elapsed" -ge 2000 ]; then
    fail "runner tree empty: query took ${elapsed}ms"
  fi
  start="$(rt_now_ms)"
  _wait_runner_tree_empty
  elapsed=$(( $(rt_now_ms) - start ))
  if [ "$elapsed" -ge 2000 ]; then
    fail "runner tree empty: wait took ${elapsed}ms"
  fi
  local stubdir="$TEST_TMP/rt-ps-live" saved="$PATH"
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<'EOF'
#!/usr/bin/env bash
printf '424244 S\n'
exit 0
EOF
  chmod +x "$stubdir/ps"
  PATH="$stubdir:$PATH"
  out="$(_runner_tree_live_pids)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "0" "runner tree empty negative control: rc"
  assert_contains "$out" "424244" "runner tree empty negative control: parser returns live pid"
  unset WORKER_SID
}

# Hanging ps: each query is timeout-bounded, unknown is retried, total <= ~30s.
# Negative control: treating unknown as empty exits after one query (~5s, one
# call), so both the elapsed lower bound and the retry count turn red.
assert_runner_tree_hanging_ps_retries_until_cap() {
  rt_load_functions
  local stubdir="$TEST_TMP/rt-ps-hang" countfile="$TEST_TMP/rt-ps-hang.calls"
  mkdir -p "$stubdir"; : > "$countfile"
  cat > "$stubdir/ps" <<STUB
#!/usr/bin/env bash
printf 'call\n' >> "$countfile"
exec sleep 60
STUB
  chmod +x "$stubdir/ps"
  WORKER_SID="12345"
  local saved="$PATH" out rc start elapsed calls dl
  PATH="$stubdir:$PATH"
  dl=$((SECONDS + 1))
  out="$(_runner_tree_live_pids "$dl" 2>/dev/null)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "2" "runner tree hang: timeout is unknown (rc 2)"
  assert_eq "$out" "" "runner tree hang: timeout emits no pids"
  : > "$countfile"
  start="$(rt_now_ms)"
  PATH="$stubdir:$PATH" _wait_runner_tree_empty
  elapsed=$(( $(rt_now_ms) - start ))
  PATH="$saved"
  calls="$(wc -l < "$countfile" | tr -d '[:space:]')"
  if [ "$elapsed" -lt 25000 ]; then
    fail "runner tree hang: wait returned after ${elapsed}ms (unknown treated as empty?)"
  fi
  if [ "$elapsed" -gt 35000 ]; then
    fail "runner tree hang: wait exceeded cap (${elapsed}ms)"
  fi
  if [ "$calls" -lt 2 ]; then
    fail "runner tree hang: ps was not retried (calls=$calls)"
  fi
  unset WORKER_SID
}

# ps that ignores TERM is hard-killed at the deadline, still unknown (rc 2)
# within 4s. Negative control: without -s KILL the outer 4s wrapper times it
# out (rc 124/137 and elapsed >= 4s), so both checks turn red.
assert_runner_tree_ps_term_ignored_hard_killed() {
  rt_load_functions
  local stubdir="$TEST_TMP/rt-ps-term" pidfile="$TEST_TMP/rt-ps-term.pid"
  mkdir -p "$stubdir"; : > "$pidfile"
  cat > "$stubdir/ps" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$\$" > "$pidfile"
trap '' TERM
exec sleep 60
STUB
  chmod +x "$stubdir/ps"
  WORKER_SID="12345"
  local saved="$PATH" out rc start elapsed pp
  export -f _runner_tree_live_pids
  PATH="$stubdir:$PATH"
  start="$(rt_now_ms)"
  out="$(WORKER_SID="$WORKER_SID" timeout -k 1s 4s bash -c '_runner_tree_live_pids $((SECONDS + 2))' 2>/dev/null)"; rc=$?
  elapsed=$(( $(rt_now_ms) - start ))
  PATH="$saved"
  export -n _runner_tree_live_pids 2>/dev/null || true
  pp="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
  [ -n "$pp" ] && kill -9 "$pp" 2>/dev/null || true
  assert_eq "$rc" "2" "runner tree TERM-ignoring ps: hard-killed timeout is unknown (rc 2)"
  assert_eq "$out" "" "runner tree TERM-ignoring ps: emits no pids"
  if [ "$elapsed" -ge 4000 ]; then
    fail "runner tree TERM-ignoring ps: returned after ${elapsed}ms (deadline 2s, bound 4s)"
  fi
  unset WORKER_SID
}

# ps error message is unknown (rc 2), not empty; silent rc 1 is empty (rc 0).
# Negative control: the silent-empty case returns 0, so rc 2 really comes from
# the error message; and the wait side staying alive >0.6s proves it does not
# turn rc 2 into an immediate empty return.
assert_runner_tree_ps_error_is_unknown() {
  rt_load_functions
  local errdir="$TEST_TMP/rt-ps-err" okdir="$TEST_TMP/rt-ps-silent" sigdir="$TEST_TMP/rt-ps-sig"
  mkdir -p "$errdir" "$okdir" "$sigdir"
  cat > "$errdir/ps" <<'EOF'
#!/usr/bin/env bash
echo "ps: simulated failure" >&2
exit 1
EOF
  cat > "$okdir/ps" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
  cat > "$sigdir/ps" <<'EOF'
#!/usr/bin/env bash
kill -TERM $$
EOF
  chmod +x "$errdir/ps" "$okdir/ps" "$sigdir/ps"
  WORKER_SID="12345"
  local saved="$PATH" out rc wp
  PATH="$errdir:$PATH"
  out="$(_runner_tree_live_pids 2>/dev/null)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "2" "runner tree ps error: treated as unknown"
  assert_eq "$out" "" "runner tree ps error: emits no pids"
  PATH="$okdir:$PATH"
  out="$(_runner_tree_live_pids 2>/dev/null)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "0" "runner tree silent ps rc1: empty"
  assert_eq "$out" "" "runner tree silent ps rc1: emits no pids"
  PATH="$sigdir:$PATH"
  out="$(_runner_tree_live_pids 2>/dev/null)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "2" "runner tree ps signal: treated as unknown"
  assert_eq "$out" "" "runner tree ps signal: emits no pids"
  ( PATH="$errdir:$PATH" _wait_runner_tree_empty ) >/dev/null 2>&1 &
  wp=$!
  sleep 0.6
  if ! kill -0 "$wp" 2>/dev/null; then
    fail "runner tree ps error: wait treated unknown as empty"
  fi
  kill -TERM "$wp" 2>/dev/null || true
  wait "$wp" 2>/dev/null || true
  unset WORKER_SID
}

# No proc filesystem (simulated by seam): directory existence decides, not OS
# name; query and wait return empty immediately without calling ps.
# Negative control: pointing the seam at an existing dir invokes ps and lists
# its pid, so an always-skip implementation fails.
assert_runner_tree_no_procfs_seam_empty() {
  rt_load_functions
  local stubdir="$TEST_TMP/rt-ps-proc" countfile="$TEST_TMP/rt-ps-proc.calls"
  mkdir -p "$stubdir"; : > "$countfile"
  cat > "$stubdir/ps" <<STUB
#!/usr/bin/env bash
printf 'call\n' >> "$countfile"
printf '424244 S\n'
exit 0
STUB
  chmod +x "$stubdir/ps"
  local missing="$TEST_TMP/rt-proc-missing" existing="$TEST_TMP/rt-proc-existing"
  rm -rf "$missing"; mkdir -p "$existing"
  WORKER_SID="12345"
  HETERO_TEST_PROC_ROOT="$missing"
  local saved="$PATH" out rc start elapsed
  start="$(rt_now_ms)"
  PATH="$stubdir:$PATH"
  out="$(_runner_tree_live_pids)"; rc=$?
  PATH="$saved"
  elapsed=$(( $(rt_now_ms) - start ))
  assert_eq "$rc" "0" "runner tree no-procfs: query rc"
  assert_eq "$out" "" "runner tree no-procfs: query empty"
  if [ -s "$countfile" ]; then fail "runner tree no-procfs: ps was called"; fi
  if [ "$elapsed" -ge 2000 ]; then fail "runner tree no-procfs: query took ${elapsed}ms"; fi
  start="$(rt_now_ms)"
  PATH="$stubdir:$PATH" _wait_runner_tree_empty
  elapsed=$(( $(rt_now_ms) - start ))
  PATH="$saved"
  if [ -s "$countfile" ]; then fail "runner tree no-procfs: wait called ps"; fi
  if [ "$elapsed" -ge 2000 ]; then fail "runner tree no-procfs: wait took ${elapsed}ms"; fi
  HETERO_TEST_PROC_ROOT="$existing"
  PATH="$stubdir:$PATH"
  out="$(_runner_tree_live_pids)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "0" "runner tree proc-exists negative control: rc"
  assert_contains "$out" "424244" "runner tree proc-exists negative control: lists ps pid"
  if [ ! -s "$countfile" ]; then fail "runner tree proc-exists negative control: ps not called"; fi
  unset HETERO_TEST_PROC_ROOT WORKER_SID
}

# Self and zombies are not counted; live non-zombie pids in the same output are.
# Negative control: live pids are present, so the filter is not empty-by-default;
# dropping the self/zombie filters prints them and turns the exact checks red.
assert_runner_tree_ignores_self_and_zombies() {
  rt_load_functions
  local stubdir="$TEST_TMP/rt-ps-selfz" self_pid="$$"
  local live1=$((self_pid + 100001)) live2=$((self_pid + 100002))
  local zombie1=$((self_pid + 100003)) zombie2=$((self_pid + 100004))
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<STUB
#!/usr/bin/env bash
printf '%s S\n' "$self_pid"
printf '%s Z\n' "$zombie1"
printf '%s Z+\n' "$zombie2"
printf '%s S\n' "$live1"
printf '%s D\n' "$live2"
exit 0
STUB
  chmod +x "$stubdir/ps"
  WORKER_SID="12345"
  local saved="$PATH" out rc
  PATH="$stubdir:$PATH"
  out="$(_runner_tree_live_pids)"; rc=$?
  PATH="$saved"
  assert_eq "$rc" "0" "runner tree self/zombie: rc"
  if printf '%s\n' "$out" | grep -qx "$self_pid"; then fail "runner tree self/zombie: self $self_pid listed (out='$out')"; fi
  if printf '%s\n' "$out" | grep -qx "$zombie1" || printf '%s\n' "$out" | grep -qx "$zombie2"; then
    fail "runner tree self/zombie: zombie listed (out='$out')"
  fi
  if ! printf '%s\n' "$out" | grep -qx "$live1" || ! printf '%s\n' "$out" | grep -qx "$live2"; then
    fail "runner tree self/zombie: live pids missing (out='$out')"
  fi
  unset WORKER_SID
}

# ps is called a fixed number of times regardless of how many processes share
# the session (one -s query per call, never one per pid).
assert_runner_tree_ps_call_count_fixed() {
  rt_load_functions
  local real_ps
  real_ps="$(command -v ps)"
  case "$real_ps" in /*) ;; *) real_ps="/usr/bin/ps" ;; esac
  local stubdir="$TEST_TMP/rt-ps-count" countfile="$TEST_TMP/rt-ps-count.log"
  mkdir -p "$stubdir"
  cat > "$stubdir/ps" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$countfile"
exec "$real_ps" "\$@"
STUB
  chmod +x "$stubdir/ps"
  : > "$countfile"
  local onefile="$TEST_TMP/rt-one.pids" manyfile="$TEST_TMP/rt-many.pids"
  : > "$onefile"; : > "$manyfile"
  setsid bash -c 'sleep 30 & echo $! > "$1"; wait' bash "$onefile" &
  local lone=$!
  setsid bash -c 'i=0; while [ "$i" -lt 12 ]; do sleep 30 & echo $! >> "$1"; i=$((i + 1)); done; wait' bash "$manyfile" &
  local lmany=$!
  if ! poll_until 5 test -s "$onefile"; then reap_pid "$lone"; reap_pid "$lmany"; fail "runner tree count: one pidfile empty"; return; fi
  if ! poll_until 10 bash -c '[ "$(wc -l < "$1")" -ge 12 ]' bash "$manyfile"; then
    reap_pid "$lone"; reap_pid "$lmany"; fail "runner tree count: many pidfile short"; return
  fi
  local one_child many_child one_sid many_sid
  one_child="$(tr -d '[:space:]' < "$onefile")"
  IFS= read -r many_child < "$manyfile"
  one_sid="$("$real_ps" -o sid= -p "$one_child" 2>/dev/null | tr -d '[:space:]')"
  many_sid="$("$real_ps" -o sid= -p "$many_child" 2>/dev/null | tr -d '[:space:]')"
  local saved="$PATH" out1 out2 rc1 rc2 n1 n2 p
  : > "$countfile"
  WORKER_SID="$one_sid"
  PATH="$stubdir:$PATH"
  out1="$(_runner_tree_live_pids)"; rc1=$?
  n1="$(wc -l < "$countfile" | tr -d '[:space:]')"
  : > "$countfile"
  WORKER_SID="$many_sid"
  out2="$(_runner_tree_live_pids)"; rc2=$?
  n2="$(wc -l < "$countfile" | tr -d '[:space:]')"
  PATH="$saved"
  for p in $(cat "$onefile" "$manyfile"); do reap_pid "$p"; done
  reap_pid "$lone"
  reap_pid "$lmany"
  assert_eq "$rc1" "0" "runner tree count: one-process query rc"
  assert_eq "$rc2" "0" "runner tree count: many-process query rc"
  assert_eq "$n1" "1" "runner tree count: one-process call is one ps query"
  assert_eq "$n2" "1" "runner tree count: many-process call is one ps query"
  if ! printf '%s\n' "$out1" | grep -qx "$one_child"; then
    fail "runner tree count: one-process child $one_child missing (out='$out1')"
  fi
  if ! printf '%s\n' "$out2" | grep -qx "$many_child"; then
    fail "runner tree count: many-process child $many_child missing (out='$out2')"
  fi
  unset WORKER_SID
}

assert_runner_tree_waits_for_live_child
assert_overflow_shim_external_dir_mode_unchanged
assert_runner_tree_no_processes_fast
assert_runner_tree_hanging_ps_retries_until_cap
assert_runner_tree_ps_term_ignored_hard_killed
assert_runner_tree_ps_error_is_unknown
assert_runner_tree_no_procfs_seam_empty
assert_runner_tree_ignores_self_and_zombies
assert_runner_tree_ps_call_count_fixed

assert_r11_nosetsid_sleeper_tagged_and_cancel_reaps
assert_r11_watchdog_clears_sp_after_wait
assert_r11_systemctl_kill_retries_transient_failure
assert_r11_test_knobs_inert_without_switch

finalize_test
