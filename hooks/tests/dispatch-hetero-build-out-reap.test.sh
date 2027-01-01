#!/usr/bin/env bash
# fast-gate: full-only (end-to-end dispatch runs)
# suite-timeout-secs: 420
# dispatch-hetero-build-out-reap.test.sh — the per-dispatch build-output leaf
# (autopilot-build-<run-id>, multi-GB of cargo output) is gone however the dispatch
# ends: success, engine failure, TERM on an inline run, TERM on the detached child.
# The worktree with uncommitted work and a caller-specified AUTOPILOT_BUILD_OUT_DIR
# are kept (Fleet-Task 01MB2KGMFGYM697YT6RDBG1SCQ).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): the
# suite must not create the shipped per-uid default under a shared /tmp.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task probe reads $FLEET_BIN; a real host binary would
# answer not_found for the fixture ids and every dispatch would die precondition_failed.
FLEET_STUB="$TEST_TMP/fleet-open"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"open"}\\n'"'"'\nexit 0\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# The deny sandbox cannot nest inside this suite's own sandbox (same pin as the sibling
# dispatch suites); worker isolation is not the subject of this test.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"
# The leaf parent is pinned to the sandbox TMPDIR, never a host fast root.
export AUTOPILOT_FAST_ROOT=off AUTOPILOT_BUILD_OUT_MIN_FREE_GB=0
unset CARGO_TARGET_DIR AUTOPILOT_BUILD_OUT_DIR 2>/dev/null || true
PROMPT="$TEST_TMP/prompt.txt"; printf 'add a file\n' > "$PROMPT"

# The fake engine records where CARGO_TARGET_DIR pointed and builds into it; with
# `hang` it then leaves uncommitted work in the worktree and waits to be interrupted.
mk_stub() { # <path> <note-file> <ok|fail|hang|slow>
  cat > "$1" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi
[ -n "\${CARGO_TARGET_DIR:-}" ] || { echo probe; exit 0; }   # a preflight call carries no build dir
echo built > "\$CARGO_TARGET_DIR/obj"
echo feature > feature.txt
printf '%s\n' "\$CARGO_TARGET_DIR" > "$2.tmp"
p=\$\$
while [ "\$p" -gt 1 ]; do
  if tr '\0' ' ' < /proc/\$p/cmdline | grep -q 'detached_main'; then echo "\$p" > "$2.child"; break; fi
  p=\$(awk '/^PPid:/{print \$2}' /proc/\$p/status)
done
mv "$2.tmp" "$2"
case "$3" in hang) sleep 60 ;; slow) sleep 6 ;; esac
node -e 'process.stdout.write(JSON.stringify({text:"done",stopReason:"EndTurn"})+"\\\\n")'
[ "$3" != fail ]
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
# launch <case> <engine-mode> <inline|detached> — background dispatch in its own session,
# so a signal to DPID reaches the dispatcher alone.
launch() {
  C="$TEST_TMP/$1"; mkdir -p "$C/runs" "$C/wts" "$C/tmp"; setup_repo "$C/repo"
  mk_stub "$C/grok" "$C/note" "$2"
  local -a extra=()
  local detach=0
  if [ "$3" = detached ]; then
    detach=1
    bash "$LEDGER_SH" init --ledger "$C/ledger.jsonl" >/dev/null
    extra=(--ledger "$C/ledger.jsonl" --run-id "bor-$1" --stage implement)
  fi
  (cd "$C/repo" && exec env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    TMPDIR="$C/tmp" DISPATCH_DETACH="$detach" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$C/runs" \
    setsid "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok \
    --pin-reason "test fixture" --model grok-4.7 --effort low --grok-bin "$C/grok" \
    --worktree-parent "$C/wts" --context-window off --branch "feat/$1" --prompt-file "$PROMPT" \
    ${extra[@]+"${extra[@]}"} >"$C/out" 2>"$C/err") &
  DPID=$!
}
wait_for() { # <seconds> <command...>
  local n=$(($1 * 10)); shift
  while [ "$n" -gt 0 ]; do "$@" && return 0; sleep 0.1; n=$((n - 1)); done
  return 1
}
leaf_of() { local t; t="$(cat "$1" 2>/dev/null)"; printf '%s' "${t%/cargo}"; }
assert_leaf_gone() { # <label>
  local leaf; leaf="$(leaf_of "$C/note")"
  case "$leaf" in
    /tmp/autopilot-build-*) ;;
    *) fail "$1: the engine saw no per-dispatch leaf ('$leaf'; $(tail -c 400 "$C/err"))"; return ;;
  esac
  if wait_for 15 test ! -e "$leaf"; then assert_eq 0 0 "$1: build output leaf removed"
  else fail "$1: build output leaf survived: $leaf"; fi
}
assert_work_kept() { # <label> — uncommitted engine output is still in the worktree
  if [ -n "$(find "$C/wts" -name feature.txt -print 2>/dev/null)" ]; then assert_eq 0 0 "$1: worktree with uncommitted work kept"
  else fail "$1: uncommitted work in the worktree was removed"; fi
}

launch ok ok inline; wait "$DPID"; assert_leaf_gone "success"
launch failure fail inline; wait "$DPID" || true; assert_leaf_gone "engine failure"

launch term hang inline
wait_for 90 test -f "$C/note" || fail "TERM inline: engine never started ($(tail -c 400 "$C/err"))"
kill -TERM -- "-$DPID" 2>/dev/null; wait "$DPID" || true
assert_leaf_gone "TERM (inline)"; assert_work_kept "TERM (inline)"

launch dterm hang detached
wait_for 90 test -f "$C/note" || fail "TERM detached: engine never started ($(tail -c 400 "$C/err"))"
CHILD="$(cat "$C/note.child" 2>/dev/null)"
[ -n "$CHILD" ] || fail "TERM detached: detached child not found"
[ -z "$CHILD" ] || kill -TERM "$CHILD" 2>/dev/null; wait "$DPID" || true
assert_leaf_gone "TERM (detached child)"; assert_work_kept "TERM (detached child)"

# The supervising parent is TERMed while the child keeps working: the child still owns the
# leaf and removes it at its own end.
launch dparent slow detached
wait_for 90 test -f "$C/note" || fail "parent TERM: engine never started ($(tail -c 400 "$C/err"))"
kill -TERM "$DPID" 2>/dev/null; wait "$DPID" || true
if [ -f "$(leaf_of "$C/note")/cargo/obj" ]; then assert_eq 0 0 "parent TERM: leaf stays while the child is working"
else fail "parent TERM: leaf removed under the running child"; fi
assert_leaf_gone "parent TERM, child finished"

mkdir -p "$TEST_TMP/own"
export AUTOPILOT_BUILD_OUT_DIR="$TEST_TMP/own"
launch own ok inline; wait "$DPID"
unset AUTOPILOT_BUILD_OUT_DIR
assert_eq "$(cat "$TEST_TMP/own/obj" 2>/dev/null)" built "AUTOPILOT_BUILD_OUT_DIR and its contents are kept"

finalize_test
