#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
# fast-gate: full-only (end-to-end dispatch runs)
# suite-timeout-secs: 420
# dispatch-hetero-seal-reap.test.sh — the exam-seal temp dirs
# (dispatch-hetero-examseal-*, -examseal-state-*, -examseal-sock-* and the
# ocseal equivalents) and the key-proxy process are gone however the dispatch
# ends: success, engine failure, TERM on an inline run, TERM on the detached
# child, TERM on the parent while the child still runs, and a re-exec onto a
# new engine. The state/sock root and TMPDIR are pinned under TEST_TMP so the
# assertion inspects only this run's seal residue.
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: a real host binary would answer not_found for the fixture ids.
FLEET_STUB="$TEST_TMP/fleet-open"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"open"}\\n'"'"'\nexit 0\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.local/share/opencode" "$TEST_TMP/runs" "$TEST_TMP/bin"
SENTINEL="SENTINEL-REAL-not-a-real-key-test"
printf '%s\n' "{\"opencode-go\":{\"key\":\"$SENTINEL\"}}" > "$HOME/.local/share/opencode/auth.json"
unset OPENCODE_API_KEY XDG_DATA_HOME
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"

# Local upstream for the key proxy; the stub never calls it, the proxy just
# needs a reachable target to start.
HOSTPORT_FILE="$TEST_TMP/host.port"; : > "$HOSTPORT_FILE"
node - "$HOSTPORT_FILE" <<'NODE' &
const http = require('http');
const fs = require('fs');
const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); }); });
server.listen(0, '127.0.0.1', () => fs.writeFileSync(process.argv[2], String(server.address().port)));
NODE
UP_PID=$!
for _i in $(seq 1 50); do [ -s "$HOSTPORT_FILE" ] && break; sleep 0.1; done
HOST_PORT="$(cat "$HOSTPORT_FILE")"
trap 'kill "$UP_PID" 2>/dev/null || true; wait "$UP_PID" 2>/dev/null || true; cleanup_test_tmp' EXIT

# Test-only can-run probe (independent of the shipped one). No startable bwrap
# means the sealed route cannot run here at all: SKIP loudly, never a pass.
SEAL_PROBE_ERR="$TEST_TMP/bwrap-seal-probe.err"
if ! bwrap --die-with-parent --unshare-net --unshare-pid \
     --ro-bind /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin \
     --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 --ro-bind-try /etc /etc \
     --proc /proc --dev /dev --tmpfs /tmp --clearenv --setenv PATH /usr/bin:/bin -- true >/dev/null 2>"$SEAL_PROBE_ERR"; then
  echo "SKIP [dispatch-hetero-seal-reap] bwrap --unshare-net cannot start: $(tr '\n' ' ' <"$SEAL_PROBE_ERR" | head -c 300)"
  finalize_test
fi

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"
PROMPT="$TEST_TMP/prompt.txt"; printf 'edit\n' > "$PROMPT"

mk_stub() { # <path> <ok|fail|hang|slow>
  cat > "$1" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo 1.19.6; exit 0; fi
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
cat >/dev/null
echo feature > "\${dir:-.}/feature.txt"
case "$2" in hang) sleep 60 ;; slow) sleep 20 ;; esac
[ "$2" != fail ]
STUB
  chmod +x "$1"
}
setup_repo() {
  mkdir -p "$1"
  git -C "$1" init -q -b develop
  git -C "$1" config user.email t@t; git -C "$1" config user.name t
  echo base > "$1/base.txt"
  git -C "$1" add -A
  git -C "$1" commit -q -m base
}
# launch <case> <engine-mode> <inline|detached> — background dispatch in its own
# session, so a signal to DPID reaches the dispatcher alone.
launch() {
  C="$TEST_TMP/$1"; mkdir -p "$C/runs" "$C/wts" "$C/tmp"; mkdir -m 0700 -p "$C/sealroot"; setup_repo "$C/repo"
  mk_stub "$C/opencode" "$2"
  local -a extra=()
  local detach=0
  if [ "$3" = detached ]; then
    detach=1
    bash "$LEDGER_SH" init --ledger "$C/ledger.jsonl" >/dev/null
    extra=(--ledger "$C/ledger.jsonl" --run-id "seal-$1" --stage implement)
  fi
  (cd "$C/repo" && exec env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    TMPDIR="$C/tmp" OPENCODE_SEAL_TMP_ROOT="$C/sealroot" AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 \
    EXAM_KEY_PROXY_UPSTREAM="http://127.0.0.1:$HOST_PORT" \
    DISPATCH_DETACH="$detach" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$C/runs" \
    setsid "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode \
    --model opencode-go/muse-spark-1.3-contributor --opencode-bin "$C/opencode" \
    --prompt-file "$PROMPT" --context-window off --branch "feat/$1" --sandbox bwrap \
    --worktree-parent "$C/wts" ${extra[@]+"${extra[@]}"} >"$C/out" 2>"$C/err") &
  DPID=$!
}
wait_for() { # <seconds> <command...>
  local n=$(($1 * 10)); shift
  while [ "$n" -gt 0 ]; do "$@" && return 0; sleep 0.1; n=$((n - 1)); done
  return 1
}
# No *seal* dir under this case's TMPDIR or seal root, and no key-proxy process
# bound to this case's seal root.
seal_residue_empty() {
  [ -z "$(find "$C/tmp" "$C/sealroot" -mindepth 1 -name '*seal*' -print -quit 2>/dev/null)" ] \
    && [ -z "$(pgrep -f -- "exam-key-proxy.js serve .*$C/sealroot/" 2>/dev/null || true)" ]
}
seal_residue_present() { ! seal_residue_empty; }
# The sealed engine can only write inside its worktree, so that file is the
# "engine is running" signal; the detached child is the dispatcher's own child.
engine_started() { [ -n "$(find "$C/wts" -name feature.txt -print -quit 2>/dev/null)" ]; }
detached_child() { pgrep -P "$DPID" -f detached_main 2>/dev/null | head -1; }
assert_no_seal_residue() { # <label>
  if wait_for 20 seal_residue_empty; then assert_eq 0 0 "$1: no *seal* dir and no key proxy left"
  else fail "$1: seal residue left: $(find "$C/tmp" "$C/sealroot" -mindepth 1 -name '*seal*' -print 2>/dev/null | tr '\n' ' ') proxies: $(pgrep -f -- "exam-key-proxy.js serve .*$C/sealroot/" 2>/dev/null | tr '\n' ' '); err: $(tail -c 300 "$C/err")"; fi
}
assert_work_kept() { # <label>
  if [ -n "$(find "$C/wts" -name feature.txt -print 2>/dev/null)" ]; then assert_eq 0 0 "$1: worktree with uncommitted work kept"
  else fail "$1: uncommitted work in the worktree was removed"; fi
}

launch ok ok inline; wait "$DPID" || fail "success: dispatch exited non-zero ($(tail -c 300 "$C/err"))"; assert_no_seal_residue "success"
launch failure fail inline; wait "$DPID" || true; assert_no_seal_residue "engine failure"

launch term hang inline
wait_for 90 engine_started || fail "TERM inline: engine never started ($(tail -c 400 "$C/err"))"
kill -TERM -- "-$DPID" 2>/dev/null; wait "$DPID" || true
assert_no_seal_residue "TERM (inline)"; assert_work_kept "TERM (inline)"

launch dterm hang detached
wait_for 90 engine_started || fail "TERM detached: engine never started ($(tail -c 400 "$C/err"))"
CHILD="$(detached_child)"
[ -n "$CHILD" ] || fail "TERM detached: detached child not found"
[ -z "$CHILD" ] || kill -TERM "$CHILD" 2>/dev/null; wait "$DPID" || true
assert_no_seal_residue "TERM (detached child)"; assert_work_kept "TERM (detached child)"

# The supervising parent is TERMed while the child keeps working: the seal dirs
# belong to the child now and must survive until the child reaps them itself.
launch dparent slow detached
wait_for 90 engine_started || fail "parent TERM: engine never started ($(tail -c 400 "$C/err"))"
CHILD="$(detached_child)"
[ -n "$CHILD" ] || fail "parent TERM: detached child not found"
kill -TERM "$DPID" 2>/dev/null; wait "$DPID" || true
if seal_residue_present; then assert_eq 0 0 "parent TERM: seal dirs stay while the child is working"
else fail "parent TERM: seal dirs removed under the running child"; fi
child_gone() { ! kill -0 "$CHILD" 2>/dev/null; }
[ -z "$CHILD" ] || wait_for 180 child_gone || fail "parent TERM: detached child still running after 180s"
assert_no_seal_residue "parent TERM, child finished"

# Engine-swap re-exec: _reexec_self_after_lock_release must reap before exec,
# because exec skips the EXIT cleanup. Exercise the shipped functions directly
# against fake seal dirs + a live proxy stand-in pid.
REEXEC_FNS="$TEST_TMP/reexec-fns.sh"
sed -n '/^_reexec_self_after_lock_release() {/,/^}/p' "$SCRIPT" > "$REEXEC_FNS"
sed -n '/^reap_sandbox_config_dir() {/,/^}/p' "$SCRIPT" >> "$REEXEC_FNS"
[ -s "$REEXEC_FNS" ] && grep -q '^_reexec_self_after_lock_release()' "$REEXEC_FNS" \
  && grep -q '^reap_sandbox_config_dir()' "$REEXEC_FNS" \
  || fail "re-exec function extraction is stale"
REEXEC_DRIVER="$TEST_TMP/reexec-driver.sh"
cat > "$REEXEC_DRIVER" <<DRIVER
#!/usr/bin/env bash
if [ -f "\$DRIVER_FLAG" ]; then
  if [ ! -e "\$SEAL_TMP" ] && [ ! -e "\$SEAL_STATE" ] && [ ! -e "\$SEAL_SOCK" ] && ! kill -0 "\$PROXY_PID" 2>/dev/null; then
    echo REEXEC_REAPED_OK; exit 0
  fi
  echo REEXEC_LEAK; exit 1
fi
: > "\$DRIVER_FLAG"
mkdir -p "\$SEAL_TMP" "\$SEAL_STATE" "\$SEAL_SOCK"
sleep 60 & PROXY_PID=\$!
export SEAL_TMP SEAL_STATE SEAL_SOCK PROXY_PID
SANDBOX_TMP="\$SEAL_TMP"; EXAM_KEY_PROXY_PID="\$PROXY_PID"; EXAM_KEY_PROXY_DIR="\$SEAL_STATE"; EXAM_KEY_PROXY_SOCK_DIR="\$SEAL_SOCK"
_digest_lock_release() { :; }
_ticket_lock_release() { :; }
grok_boundary_drop() { :; }
opencode_seal_proxy_alive() { kill -0 "\$1" 2>/dev/null; }
. "\$REEXEC_FNS"
_reexec_self_after_lock_release "\$0"
echo REEXEC_NOT_REACHED; exit 1
DRIVER
chmod +x "$REEXEC_DRIVER"
REEXEC_OUT="$(DRIVER_FLAG="$TEST_TMP/reexec-flag" SEAL_TMP="$TEST_TMP/reexec-tmp" \
  SEAL_STATE="$TEST_TMP/reexec-state" SEAL_SOCK="$TEST_TMP/reexec-sock" \
  REEXEC_FNS="$REEXEC_FNS" bash "$REEXEC_DRIVER" 2>&1)"
assert_contains "$REEXEC_OUT" "REEXEC_REAPED_OK" "engine-swap re-exec reaps seal dirs and proxy before exec (out: $REEXEC_OUT)"

kill "$UP_PID" 2>/dev/null || true; wait "$UP_PID" 2>/dev/null || true
finalize_test
