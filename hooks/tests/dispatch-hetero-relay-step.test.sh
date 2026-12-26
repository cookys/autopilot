# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# suite-timeout-secs: 420
# dispatch-hetero-relay-step.test.sh — the FLEET_RELAY_STEP seam (relay plan § Autopilot;
# Fleet-Task 01MA7HJ529XH7T30KWVQ6XN7A5; review r1 fix round). When the caller exports
# FLEET_RELAY_STEP AND a 26-char ticket id resolved, the dispatcher SPAWNS
# "$FLEET_RELAY_STEP" <26-char ticket id> detached (setsid, own session, stdin /dev/null,
# stdout+stderr to one log, inherited fds closed) exactly once per dispatch — every terminal
# outcome AND every early refusal — AFTER the ticket and digest locks are released, never
# waited on. No new blocking: no seam and/or no ticket id means the dispatch runs exactly as
# before. The relay never inherits a seat/session identity.
#   (a) no task id AND no seam -> dispatch proceeds unchanged, no relay call, no block
#   (b) committed terminal -> relay spawned ONCE with the ticket id, AND the ticket lock is
#       NOT held at the spawn (the stub's flock -n probe on the same lock file must SUCCEED)
#   (c) early refusal (lane_busy, ticket lock held by a contender) -> relay spawned ONCE
#   (d) relay exits 1 / relay sleeps long -> dispatch result and exit code unchanged, and the
#       dispatch does NOT wait for the relay (a 20 s sleep stub returns in well under that)
#   (e) stub's env carries no FLEET_SEAT (seat/session vars stripped before the spawn)
#   (f) digest lane_busy (the fleet's digest:<ticket> lock held by another member) -> the relay
#       is spawned ONCE and the TICKET lock is already acquirable at the spawn (the stub's
#       flock -n probe on the ticket lock file MUST succeed). The refusal branch no longer
#       calls fleet_relay_step inline: at that point the parent still holds _ticket_lock_fd
#       and the EXIT trap has not run, so an inline spawn observes the lock held AND its
#       FLEET_RELAY_DONE makes cleanup skip the relay for good (review r2). cleanup() — the
#       only call site — spawns AFTER _digest_lock_release and after the ticket fds close.
# Negative control (evidence-discipline §58): the PRE-FIX shape — the relay spawned from
# cleanup() while the ticket-lock fd is still held — must fail the (b) lock probe: a mutant
# copy that moves the spawn before the fd close is shown red here, proving the lock-free
# assertion is what makes the shipped placement green. The mutant lives in scripts/ itself
# (the dispatcher resolves lib/*.sh from its own directory) and is deleted by an EXIT trap.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID \
  AUTOPILOT_FLEET_TASK AUTOPILOT_TASK_FAIL_WRITE 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_USAGE=off AUTOPILOT_CODEFORGE_COLLECT=off
export AUTOPILOT_GROK_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): this suite
# must not create the shipped per-uid default under a shared /tmp. Same pin the sibling hetero
# suites (dispatch-hetero-closeout-contract, -fail-line) use.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task open-state probe (fleet-task-ref.js) reads $FLEET_BIN;
# on a host with a real fleet binary the fixture ids answer not_found and every dispatch would
# die precondition_failed before any case runs. Same stub the sibling end-to-end suites use.
FLEET_STUB="$TEST_TMP/fleet-open"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
[ -r "$SCRIPT" ] || { echo "FAIL [$TEST_NAME] script not readable: $SCRIPT" >&2; exit 1; }
SBX="$TEST_TMP/repo"; WTP="$TEST_TMP/wts"
mkdir -p "$SBX" "$WTP"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t; git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; printf 'add a file\n' > "$PROMPT"
TASK="01MA7HJ529XH7T30KWVQ6XN7A5"

# The fake relay: per call appends one line per observation to $RELAY_LOG (set by the runner):
#   "arg=<argv1> argc=<n>"       — the arguments it received
#   "seat=<FLEET_SEAT or ->"     — the seat identity it inherited (must be "none" after stripping)
#   "lock=<free|held|nocheck>"   — the result of a NON-BLOCKING flock -n probe on $LOCK_PROBE
#                                  (the ticket lock file): free = the dispatcher had released it.
#                                  The probe opens the file on its OWN fd 9 (the dispatcher
#                                  closes every inherited fd before the spawn, so fd 9 is free).
# $RELAY_SLEEP makes it sleep that long BEFORE writing (the dispatch must not wait for it);
# $RELAY_RC is its exit code.
RELAY="$TEST_TMP/fake-relay"
cat > "$RELAY" <<'SH'
#!/usr/bin/env bash
log="${RELAY_LOG:-/dev/null}"
sleep_n="${RELAY_SLEEP:-0}"
case "$sleep_n" in ''|*[!0-9]*) sleep_n=0 ;; esac
[ "$sleep_n" -gt 0 ] && sleep "$sleep_n"
probe="${LOCK_PROBE:-}"
{
  printf 'arg=%s\n' "${1:-}"
  printf 'argc=%s\n' "$#"
  printf 'seat=%s\n' "${FLEET_SEAT:-none}"
  if [ -z "$probe" ]; then
    printf 'lock=nocheck\n'
  elif (
    flock -n 9 2>/dev/null
  ) 9>>"$probe"; then
    printf 'lock=free\n'
  else
    printf 'lock=held\n'
  fi
} >> "$log" 2>/dev/null
exit "${RELAY_RC:-0}"
SH
chmod +x "$RELAY"
# The lock file the stub probes with flock -n: the SAME path the dispatcher locks.
LOCK_FILE="$AUTOPILOT_TICKET_LOCK_DIR/autopilot-ticket-$TASK.lock"

# A grok stub that commits one file (terminal outcome: committed).
STUB_COMMIT="$TEST_TMP/grok-commit"
printf '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\necho feature > feature.txt\nnode -e '"'"'process.stdout.write(JSON.stringify({text:"done",stopReason:"EndTurn"})+"\\n")'"'"'\nexit 0\n' > "$STUB_COMMIT"
chmod +x "$STUB_COMMIT"

run_dispatch() { # <branch> <script> [no-seam] [extra env assignments...] — sets RUN_RC/RUN_OUT/RUN_ERR
  # env-channel extras and dispatcher flags are SEPARATE channels: on this host /usr/bin/env is
  # uutils coreutils 0.10, which parses its argv strictly left-to-right — an option AFTER an
  # assignment (or a dispatcher flag like --fleet-task mixed in) is taken as the command to run
  # and dies rc 127, and `--` after an assignment is rejected outright. So case-specific extras
  # (e.g. RELAY_RC=1) ride in the assignment block, and the seam itself is omitted entirely for
  # --no-seam (an env `-u` cannot beat a later assignment, so there is no env-level unset).
  # Case (a) passes a sentinel branch to drop --fleet-task (the no-task-id case must not carry
  # the flag).
  local branch="$1" script="$2" no_seam=""
  [ "$#" -ge 3 ] && { no_seam="$3"; shift 3; } || shift 2
  local tag; tag="$(printf '%s' "$branch" | tr '/' '-')"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag" rc=0
  local task_flag=()
  [ "$branch" = feat/relay-a ] || task_flag=(--fleet-task "$TASK")
  local extras=("$@")
  if [ "$no_seam" != "--no-seam" ]; then extras=(FLEET_RELAY_STEP="$RELAY" "$@"); fi
  set +e
  (cd "$SBX" && env \
    HOME="$TEST_TMP/home" \
    AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    DISPATCH_QUIET=1 FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB" \
    AUTOPILOT_TICKET_LOCK_DIR="$AUTOPILOT_TICKET_LOCK_DIR" \
    RELAY_LOG="$TEST_TMP/relay.log" LOCK_PROBE="$LOCK_FILE" \
    FLEET_SEAT="test-seat-should-be-stripped" \
    "${extras[@]}" \
    timeout -k 10 300 "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" \
      "${task_flag[@]}" \
      --model grok-4.7 --effort low --grok-bin "$STUB_COMMIT" \
      --branch "$branch" --prompt-file "$PROMPT" --worktree-parent "$WTP" --context-window off \
    ) > "$out" 2> "$err"
  rc=$?
  set +e
  RUN_RC="$rc"
  RUN_OUT="$(cat "$out")"
  RUN_ERR="$(cat "$err")"
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jstatus() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);console.log(o.status||"")}catch{console.log("")}})'; }
relay_rows() { if [ -f "$TEST_TMP/relay.log" ]; then grep -c '^arg=' "$TEST_TMP/relay.log" || true; else echo 0; fi; }
relay_field() { # <field> — value of the LAST "field=..." line in the relay log
  if [ -f "$TEST_TMP/relay.log" ]; then sed -n "s/^$1=//p" "$TEST_TMP/relay.log" | tail -n 1; else echo ""; fi
}
wait_relay() { # <expected-rows> — bounded wait for the detached relay to land its rows
  local want="$1" i=0
  while [ "$i" -lt 100 ]; do
    [ "$(relay_rows)" -ge "$want" ] && return 0
    sleep 0.1
    i=$((i + 1))
  done
  return 1
}

mkdir -p "$TEST_TMP/home"

# ---- (a) no task id AND no seam: the dispatch proceeds unchanged, no relay call, no block ------
# No --fleet-task, no env task, a brief with no Fleet-Task line. The Fleet-Task precondition
# (pm-check) gate was REMOVED on PM ruling 2026-12-19 (01MA7Q5280E081C83MCY7SBA7E;
# dispatch-hetero.sh "Fleet-Task precondition gate: REMOVED", fleet-task-ref.js header), so the
# base behavior this case pins is now a COMPLETED dispatch — the rail explicitly proceeds with
# no id (dispatch-hetero.sh 沒綁單…照常派工) — and the relay seam adds NO blocking condition of
# its own: with no id to hand over the relay is never called. The worktree count pins that the
# proceeding run created exactly its own worker worktree and nothing else.
rm -f "$TEST_TMP/relay.log"
run_dispatch feat/relay-a "$SCRIPT" --no-seam
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "(a) no task id -> dispatch proceeds unchanged (pm-check gate removed, PM ruling 2026-12-19)"
assert_eq "$(relay_rows)" 0 "(a) no relay call without a ticket id"
WT_COUNT="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ' || true)"
assert_eq "$WT_COUNT" 2 "(a) the proceeding dispatch created exactly its own worker worktree"

# ---- (b) committed terminal: relay spawned ONCE with the ticket id, lock NOT held -------------
rm -f "$TEST_TMP/relay.log"
run_dispatch feat/relay-b "$SCRIPT"
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "(b) status committed"
assert_eq "$RUN_RC" 0 "(b) exit code unchanged"
wait_relay 1 || true
assert_eq "$(relay_rows)" 1 "(b) relay spawned exactly once"
assert_eq "$(relay_field arg)" "$TASK" "(b) relay argument is the 26-char ticket id"
assert_eq "$(relay_field lock)" free "(b) ticket lock already released at the spawn (flock -n succeeded)"
assert_contains "$RUN_ERR" relay_step_log "(b) one stderr line names the relay log"

# ---- (c) early refusal (lane_busy): relay spawned ONCE ------------------------------------------
# Hold this suite's ticket lock from a contender, then dispatch the same ticket: the rail
# refuses with lane_busy (exit 75) BEFORE any worker starts; the relay still gets one call.
rm -f "$TEST_TMP/relay.log"
(
  flock -x 9
  run_dispatch feat/relay-c "$SCRIPT"
  printf '%s\n%s\n' "$RUN_RC" "$RUN_OUT" > "$TEST_TMP/relay-c.result"
) 9> "$LOCK_FILE"
RC_C="$(sed -n 1p "$TEST_TMP/relay-c.result")"; OUT_C="$(sed -n 2p "$TEST_TMP/relay-c.result")"
assert_eq "$RC_C" 75 "(c) lane_busy exits 75"
assert_contains "$OUT_C" '"status":"lane_busy"' "(c) lane_busy refusal printed"
wait_relay 1 || true
assert_eq "$(relay_rows)" 1 "(c) early refusal spawns the relay once"
assert_eq "$(relay_field arg)" "$TASK" "(c) relay argument is the ticket id"

# ---- (d) relay fails / relay is slow: the dispatch result is unchanged and NOT waited on -------
rm -f "$TEST_TMP/relay.log"
run_dispatch feat/relay-d "$SCRIPT" "" RELAY_RC=1
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "(d) committed despite the relay failing"
assert_eq "$RUN_RC" 0 "(d) exit code unchanged (relay rc is never observed)"
# The stub's output (arg=/argc=/seat=/lock= lines) must never ride into the result stream;
# branch names contain "relay", so filter them out before the noise check.
RELAY_NOISE="$(printf '%s\n' "$RUN_OUT" | grep -E '^(arg=|argc=|seat=|lock=)' || true)"
assert_eq "$RELAY_NOISE" "" "(d) no relay noise in the dispatch result stream"
# A 20 s relay sleep must not delay the dispatch: the run above returned in seconds; this one
# proves the wall directly — measure the dispatch with the slow stub.
rm -f "$TEST_TMP/relay.log"
_t0="$(date +%s)"
run_dispatch feat/relay-d2 "$SCRIPT" "" RELAY_SLEEP=20
_t1="$(date +%s)"
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "(d) committed with a slow relay"
assert_eq "$RUN_RC" 0 "(d) exit code unchanged with a slow relay"
_elapsed=$(( _t1 - _t0 ))
[ "$_elapsed" -lt 15 ] || fail "(d) dispatch waited $_elapsed s for the 20 s relay sleep (must not wait)"

# ---- (e) the stub's env carries no FLEET_SEAT (seat/session identity stripped) -----------------
# The runner exports FLEET_SEAT=test-seat-should-be-stripped for every dispatch; the stub
# records what it inherited. seat=none proves the strip; the sentinel proves the test.
# Dedicated fast dispatch: the log left by (d2) is unreadable here — that stub sleeps 20 s
# BEFORE writing, and (e) must not wait for it either — so this case runs its own no-sleep
# dispatch and waits within wait_relay's budget. The strip is a real test, not an empty-env
# accident: the dispatch env DOES carry the sentinel (the runner passes
# FLEET_SEAT=test-seat-should-be-stripped on every dispatch), so seat=none can only come from
# the dispatcher's strip — and a stray seat value would prove the opposite.
rm -f "$TEST_TMP/relay.log"
run_dispatch feat/relay-e "$SCRIPT"
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "(e) dedicated dispatch still committed"
wait_relay 1 || true
assert_eq "$(relay_field seat)" "none" "(e) relay env has no FLEET_SEAT (stripped before the spawn)"

# ---- (f) digest lane_busy: the relay spawns ONCE and the TICKET lock is acquirable at the spawn ----
# The fleet's digest:<ticket> lock is held by ANOTHER member: this dispatch passes the local
# ticket flock (the contender holds only the fleet-side name), takes the digest-refusal branch
# (lane_busy, exit 75) — and the relay must observe NO lock of this lane at its spawn. The
# stub's flock -n probe runs on the TICKET lock file, the very fd the pre-fix inline call
# spawned under: pre-fix lock=held (the parent's _ticket_lock_fd is still open and locked —
# the EXIT trap runs only AFTER the inline call, and the child closing its fd copy cannot
# release the parent's lock), post-fix lock=free (cleanup is the only call site and it spawns
# after _digest_lock_release and after both ticket fds close).
rm -f "$TEST_TMP/relay.log"
DIGEST_FLEET_STUB="$TEST_TMP/fleet-digest-held"
cat > "$DIGEST_FLEET_STUB" <<'SH'
#!/usr/bin/env bash
# lock acquire -> HELD refusal: a name held by ANOTHER member is never answered acquired
#               (the hub contract — cf. the lib.sh sentinel's "fleet lock: <name> is held by
#               <holder>"); the rail's pre-list only refuses self-held rows, so this held
#               answer is what sends the rail to the list that fires the lane_busy refusal.
# lock list  -> the digest name held by ANOTHER member (the refusal trigger). Everything else
#               exits 1: the open-state probe stays on its fail-open path, exactly like the
#               (a)-(e) open-state stub the runner exports.
case "$1 ${2:-}" in
  'whoami '|'whoami --json') printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}' ;;
  'lock acquire') printf 'fleet lock: %s is held by other-seat\n' "${3:-}" >&2; exit 1 ;;
  'lock list')
    printf '{"name":"digest:%s","holder":"other-seat","state":"ACTIVE","mine":false}\n' "${DIGEST_HELD_TASK:-}"
    ;;
  *) exit 1 ;;
esac
exit 0
SH
chmod +x "$DIGEST_FLEET_STUB"
run_dispatch feat/relay-f "$SCRIPT" "" DIGEST_FLEET_STUB="$DIGEST_FLEET_STUB" \
  AUTOPILOT_FLEET_BIN="$DIGEST_FLEET_STUB" FLEET_BIN="$DIGEST_FLEET_STUB" \
  DIGEST_HELD_TASK="$TASK"
assert_eq "$RUN_RC" 75 "(f) digest lane_busy exits 75"
assert_contains "$RUN_OUT" '"status":"lane_busy"' "(f) digest lane_busy refusal printed"
assert_contains "$RUN_ERR" "held by other-seat" "(f) the refusal names the fleet-side holder"
wait_relay 1 || true
assert_eq "$(relay_rows)" 1 "(f) digest refusal spawns the relay exactly once (cleanup, after the locks close)"
assert_eq "$(relay_field arg)" "$TASK" "(f) relay argument is the 26-char ticket id"
assert_eq "$(relay_field lock)" free "(f) ticket lock already acquirable at the digest-refusal spawn (flock -n succeeded)"

# ---- negative control: the PRE-FIX shape spawns under a held ticket lock -----------------------
# The review r1 finding (item B): spawned from cleanup() while the ticket-lock fds are still
# held, the relay races the lock — its flock -n probe fails. The mutant reverts BOTH halves of
# the fix: (1) the call moves ABOVE the _ticket_lock_release call in cleanup() (pre-fix
# ordering: the spawn happens while the parent still holds the fds), and (2) the spawn becomes
# synchronous — the subshell runs in the foreground, so the parent's fds are still open when
# the stub probes. Both are deterministic (the async form would race the parent's fd close:
# sometimes held, sometimes free — not evidence). The mutant must show lock=held where the
# shipped script shows lock=free; that red is the evidence the shipped placement is what
# makes (b) green. The copy lives in scripts/ (the dispatcher resolves lib/*.sh from its own
# directory) and is deleted by an EXIT trap. Newline-anchored: the 2-space cleanup call must
# not substring-match the 6/10-space lane_busy calls.
MUT="$REPO_ROOT/scripts/dispatch-hetero-relaylock.$$.sh"
trap 'rm -f "$MUT"' EXIT
python3 - "$SCRIPT" "$MUT" <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
text = open(src).read()
# Index-based anchors (a literal multi-line block is fragile against comment edits). All are
# newline-anchored at 2-space indent so the 6/10-space lane_busy calls cannot match. The
# cleanup release is a single helper call now (_ticket_lock_release, whose body holds the
# two fd closes); the helper is called from several sites, so take the last one BEFORE the
# cleanup relay call, not the first occurrence.
release = '\n  _ticket_lock_release\n'
call = '\n  fleet_relay_step || true\n'
for name, a in (("call", call),):
    assert text.count(a) == 1, f"anchor {name} not unique ({text.count(a)})"
i = text.rindex(release, 0, text.index(call))
j = text.index(call, i)
assert i < j, "expected the release before the call in the shipped script"
# The shipped block must read: release, [comments], lane_after_run_hook, [comments], call.
# Everything between the release and the call is comments except the single hook line, so
# the swap stays local: the call (with its comment block) moves above the release, and the
# hook line plus its comment block keep their shipped order after the release.
after_release = text[i + len(release):j]
seg_lines = after_release.split('\n')
# The call anchor's leading '\n' is consumed by the call anchor itself, so seg_lines
# holds exactly the lines between the release line and the call line, no trailing ''.
non_comment = [ln for ln in seg_lines if ln.strip() and not ln.lstrip().startswith('#')]
assert non_comment == ['  lane_after_run_hook || true'], \
    f"unexpected statements between the release and the call: {non_comment}"
hook_at = seg_lines.index('  lane_after_run_hook || true')
call_comments = '\n'.join(seg_lines[hook_at + 1:]) + '\n' if hook_at + 1 < len(seg_lines) else ''
hook_block = '\n'.join(seg_lines[:hook_at + 1]) + '\n'
head = text[:i]                            # everything up to the release line's leading '\n'
tail_after_call = text[j + len(call):]
# Mutant 1: pre-fix ordering — the call (with its comment block) moves ABOVE the release
# (spawns under a held lock). The hook block stays with the release, after it.
mutant = head + '\n' + call_comments + call.lstrip('\n') + release + hook_block + tail_after_call
assert mutant.count(call) == 1 and mutant.count(release) == text.count(release), "mutant lost an anchor"
assert mutant.index(call, len(head)) < mutant.index(release, len(head)), "mutant call is not above the release"
# Mutant 2: synchronous spawn — the subshell runs in the foreground, so the parent process
# still holds its fds while the stub probes (deterministic lock=held).
async_tail = '\n  ) &\n  disown 2>/dev/null || true\n'
assert mutant.count(async_tail) == 1, f"async spawn tail anchor not unique ({mutant.count(async_tail)})"
mutant = mutant.replace(async_tail, '\n  )\n', 1)
open(dst, "w").write(mutant)
PY
[ -s "$MUT" ] || { fail "mutant copy is empty"; finalize_test; }
chmod +x "$MUT"   # the dispatcher is exec'd via timeout; a non-executable copy dies rc 126
rm -f "$TEST_TMP/relay.log"
run_dispatch feat/relay-neg "$MUT"
assert_eq "$(jstatus "$(last_json "$RUN_OUT")")" committed "negative control: mutant still dispatches committed"
wait_relay 1 || true
assert_eq "$(relay_field lock)" held "negative control: pre-fix placement spawns under a HELD ticket lock (red)"

finalize_test
