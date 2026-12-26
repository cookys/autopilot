# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
export AUTOPILOT_FOREMAN_ALLOW_KIMI=1  # 01M9K9EM79: kimi foreman gate — this suite tests the kimi rail under the fleet/autopilot exception
# dispatch-foreman.test.sh — the non-Claude foreman rail (Shape B), every rail-owned
# enforcement from docs/plans/_archive/2026/09/2026-09-13-foreman-rail-b-build.md pinned against a PATH-stubbed
# `kimi` (no network, no live LLM). The stub is driven ONLY through KIMI_* variables, which
# doubles as the proof that the allowlisted env reaches the foreman and nothing else does.
#
#   1  preconditions and argv hygiene
#   2  completed run: inputs copied read-only, -p stays small, stream OUTSIDE the worktree,
#      env allowlist (secret absent, KIMI_* present, push block present, depth=1), worktree
#      kept with a foreman_completed retention record, branch left at base
#   3  tool cap: kill at N > cap, process group empty, forced handoff turn (-c, same cwd),
#      HANDOFF.md → handoff_written=true, worktree retained
#   4  deadline: no handoff written → handoff_written=false is DISTINGUISHABLE from a cap
#   5  escalation → worktree kept → --resume with an answer → completed
#   6  main checkout touched → main_checkout_mutated
#   7  merge commit on the foreman branch → foreman_integrated
#   8  plain foreman commit → allowed, counted; force-added ignored file → unsafe_commit_content
#   9  hands branches under hands/<run>/ are listed; a rogue ref is a mutation
#  10  push to a file remote is blocked by the env (remote unchanged)
#  11  --ledger: durable result + exit files; wait-dispatch-results.js finds them
#  12  a REAL nested dispatch-hetero.sh (agy stub) under the foreman env lands its commit
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
enable_legacy_scorecard_test_projection
# Ambient harness git env must not poison the hermetic sandbox: the harness exports
# GIT_CONFIG_COUNT/KEY/VALUE (protocol.*=never) and GIT_ALLOW_PROTOCOL, which override the
# fixture repo's own protocol.file.allow and break the `push -q origin develop` below.
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i
# Host pin (same pattern as dispatch-hetero-watchdog-followups.test.sh): the ticket-lock
# namespace default /tmp/autopilot-ticket-locks-<uid> cannot be created on a read-only-/tmp
# host, so the nested hand in section 12 dies "cannot open ticket lock metadata" before the
# worker starts. The foreman env's AUTOPILOT_* allowlist carries this pin to the nested hand,
# so one export covers both.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hosts without unprivileged user namespaces cannot run the bwrap Claude-home deny sandbox
# (489214c616); the nested hand in section 12 — a real dispatch-hetero.sh under the foreman
# env — would die_precondition before its stub ever runs. The documented override keeps the
# suite about the foreman rail; the deny gate has its own suites (nonclaude-home-deny*.test.sh).
# Probe first, exactly like dispatch-kimi.test.sh.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

SCRIPT="$REPO_ROOT/scripts/dispatch-foreman.sh"
WAIT="$REPO_ROOT/scripts/wait-dispatch-results.js"

# --- sandbox main checkout + a bare remote ---------------------------------------------
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'secret.env\n' > "$SBX/.gitignore"
git -C "$SBX" add .gitignore && git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m gitignore
# a side branch with its OWN commit (so a merge of it is a real merge commit, not a no-op)
git -C "$SBX" update-ref refs/heads/side "$(git -C "$SBX" -c user.email=t@t -c user.name=t commit-tree "HEAD^{tree}" -p HEAD -m side-tip)"
REMOTE="$TEST_TMP/remote.git"; git init -q --bare "$REMOTE"
git -C "$SBX" remote add origin "$REMOTE"
git -C "$SBX" -c protocol.file.allow=always push -q origin develop 2>/dev/null
REMOTE_BEFORE="$(git -C "$REMOTE" rev-parse develop)"
BASE="$(git -C "$SBX" rev-parse HEAD)"

BRIEF="$TEST_TMP/brief.md"; PLAN="$TEST_TMP/plan.md"
echo "brief: do the plan" > "$BRIEF"; echo "plan: one unit" > "$PLAN"

# --- the kimi stub -----------------------------------------------------------------------
# Driven by KIMI_STUB_MODE: complete | spin | hang | escalate | script. Every invocation appends
# its argv to $KIMI_STUB_LOG, dumps its env to $KIMI_STUB_DIR/env.<n>, and its cwd to cwd.<n>.
# A `-c` invocation (the rail's handoff/resume turn) is honoured by KIMI_STUB_CONTINUE_MODE.
STUBDIR="$TEST_TMP/bin"; mkdir -p "$STUBDIR"
cat > "$STUBDIR/kimi" <<'STUB'
#!/usr/bin/env bash
n=0; while [ -e "$KIMI_STUB_DIR/argv.$n" ]; do n=$((n+1)); done
printf '%s\n' "$@" > "$KIMI_STUB_DIR/argv.$n"
env | LC_ALL=C sort > "$KIMI_STUB_DIR/env.$n"
pwd > "$KIMI_STUB_DIR/cwd.$n"
echo "$$" > "$KIMI_STUB_DIR/pid.$n"
mode="$KIMI_STUB_MODE"; cont=0
for a in "$@"; do [ "$a" = "-c" ] && cont=1; done
[ "$cont" -eq 1 ] && [ -n "${KIMI_STUB_CONTINUE_MODE:-}" ] && mode="$KIMI_STUB_CONTINUE_MODE"
echo '{"role":"meta","type":"system.version","version":"0.41.0"}'
call() { printf '{"role":"assistant","tool_calls":[{"type":"function","id":"t%s","function":{"name":"Bash","arguments":"{\\"command\\":\\"%s\\"}"}}]}\n' "$1" "$2"; printf '{"role":"tool","tool_call_id":"t%s","content":"ok"}\n' "$1"; }
finish() { printf '{"role":"assistant","content":"DONE"}\n{"role":"meta","type":"session.resume_hint","session_id":"session_stub_%s","command":"kimi -r x","content":"x"}\n' "$n"; }
case "$mode" in
  complete)
    echo "raw stdout leak line with \"name\":\"Bash\" inside — must NOT be counted"
    for i in 1 2 3; do call "$i" "echo $i"; sleep 0.1; done
    printf 'done: unit-1\nnot done: (none)\n' > "$KIMI_STUB_REPORT_DIR/REPORT.md"
    finish ;;
  spin)   i=0; while :; do i=$((i+1)); call "$i" "echo spin"; sleep 0.2; done ;;
  hang)   while :; do sleep 1; done ;;
  escalate)
    call 1 "echo q"; printf 'Question: which unit first?\n' > "$KIMI_STUB_REPORT_DIR/ESCALATION.md"; finish ;;
  handoff)
    call 1 "echo h"; printf 'done: part\nnot done: unit-2, unit-3\n' > "$KIMI_STUB_REPORT_DIR/HANDOFF.md"; finish ;;
  script)
    call 1 "bash script"; bash "$KIMI_STUB_SCRIPT" > "$KIMI_STUB_DIR/script.out.$n" 2>&1; echo "script rc=$?" >> "$KIMI_STUB_DIR/script.out.$n"
    printf 'done: script\nnot done: (none)\n' > "$KIMI_STUB_REPORT_DIR/REPORT.md"; finish ;;
  fail)   call 1 "echo boom"; exit 3 ;;
  *) echo "stub: unknown mode $mode" >&2; exit 9 ;;
esac
STUB
chmod +x "$STUBDIR/kimi"

RUNS="$TEST_TMP/runs"; mkdir -p "$RUNS"
N=0
# run_foreman <mode> <run_id> [extra rail args...] → OUT, RC, RD (run dir), SD (stub dir)
run_foreman() {
  local mode="$1" rid="$2"; shift 2
  N=$((N+1)); SD="$TEST_TMP/stub.$N"; mkdir -p "$SD"; RD="$RUNS/$rid"
  OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" SECRET_TOKEN=leak-me \
    KIMI_STUB_MODE="$mode" KIMI_STUB_DIR="$SD" KIMI_STUB_REPORT_DIR="$RD" KIMI_STUB_SCRIPT="${STUB_SCRIPT:-}" \
    KIMI_STUB_CONTINUE_MODE="${CONTINUE_MODE:-}" \
    bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id "$rid" --run-dir "$RD" --poll 0.2 "$@" 2>"$TEST_TMP/stderr.$N")"
  RC=$?
}
field() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=j[process.argv[1]];process.stdout.write(v===undefined?"<undef>":(typeof v==="object"?JSON.stringify(v):String(v)));})' "$2"; }

# ======================================================================= 1 preconditions
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --plan-file "$PLAN" --model kimi-code/k3 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: missing brief → 2"
assert_contains "$OUT" '"status":"precondition_failed"' "1: precondition status"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --bogus 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: unknown arg → 2"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --tool-cap 0 --run-dir "$RUNS/pc1" 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: --tool-cap 0 → 2"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --env-passthrough 'BAD-NAME' --run-dir "$RUNS/pc2" 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: bad passthrough name → 2"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --kimi-bin /nonexistent/kimi --run-dir "$RUNS/pc3" 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: missing kimi → 2"
assert_contains "$OUT" 'kimi binary not found' "1: missing kimi named"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --resume --run-dir "$RUNS/nope" --answer-file "$PLAN" --model kimi-code/k3 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "1: resume of a non-run-dir → 2"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree .*/foreman-')" "0" "1: preconditions created no worktree"

# ======================================================================= 2 completed
# First real run: the sandbox has no .claude/ yet, so the placement directory is created by this
# run — and must not read as a main-checkout mutation (status completed below).
[ -e "$SBX/.claude" ] && fail "2: precondition — sandbox starts without .claude/" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
run_foreman complete r2 --env-passthrough PASS_ME --model kimi-code/k3
assert_eq "$RC" "0" "2: completed → exit 0"
assert_eq "$(ls "$SBX/.git/autopilot-worktree-creation" 2>/dev/null | wc -l | tr -d ' ')" "0" "2: a completed foreman leaves no creation-intent record"
assert_eq "$(field "$OUT" status)" "completed" "2: status completed"
assert_eq "$(field "$OUT" report_written)" "true" "2: report_written"
assert_eq "$(field "$OUT" tool_calls)" "3" "2: three Bash calls counted, the raw leak line NOT counted"
assert_eq "$(field "$OUT" base_sha)" "$BASE" "2: base pinned to HEAD sha"
assert_eq "$(field "$OUT" foreman_head)" "$BASE" "2: foreman branch left at base"
assert_eq "$(field "$OUT" foreman_commits)" "0" "2: no foreman commits"
assert_eq "$(field "$OUT" session_id)" "session_stub_0" "2: session id captured from resume hint"
# branch->session ledger: one row for foreman/r2; run_id = root_run_id = the run id (no managed campaign), base pinned
LROW="$(grep -F '"branch":"foreman/r2"' "$SBX/.git/autopilot/dispatch-branches.jsonl" 2>/dev/null)"
assert_eq "$(printf '%s\n' "$LROW" | grep -c .)" "1" "2: ledger has one row for the foreman branch"
assert_eq "$(printf '%s' "$LROW" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write([j.schema,j.run_id,j.root_run_id,j.base_sha,j.session_id===(process.env.CLAUDE_CODE_SESSION_ID||null),/^[0-9]+$/.test(String(j.created_at))].join("|"))})')" \
  "autopilot.dispatch-branch/1|r2|r2|$BASE|true|true" "2: ledger row fields (session_id follows CLAUDE_CODE_SESSION_ID, never AUTOPILOT_SESSION_ID)"
assert_eq "$(field "$OUT" egress_policy)" "unbounded" "2: egress declared unbounded"
assert_eq "$(field "$OUT" env_policy)" "allowlist" "2: env policy declared"
assert_contains "$(field "$OUT" env_passthrough)" 'PASS_ME' "2: passthrough listed"
assert_file_exists "$RD/foreman.stream.jsonl" "2: stream log in run dir"
assert_eq "$(field "$OUT" stream_log)" "$RD/foreman.stream.jsonl" "2: stream_log path reported"
WT2="$(field "$OUT" worktree)"
# Placement moved off <main>/.claude/worktrees/ to the fast data disk in 51ecc950de (rootdisk:
# hetero worktrees + TMPDIR default to the fast disk). lib.sh pins AUTOPILOT_FAST_ROOT under
# TEST_TMP (977818595b), so the worktree lands at <TEST_TMP>/fast-root/hetero-wt/foreman-<run>-XXXXXX;
# accept that placement, and the in-repo one only as the documented fallback.
case "$WT2" in
  "$TEST_TMP"/fast-root/hetero-wt/foreman-r2-??????|"$(realpath "$SBX")"/.claude/worktrees/foreman-r2-??????) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1));;
  *) fail "2: worktree sits under the fast-root placement or the sandbox's .claude/worktrees/ (got $WT2)" ;;
esac
case "$RD" in "$WT2"*) fail "2: run dir must be OUTSIDE the worktree" ;; *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; esac
[ -d "$WT2" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "2: worktree kept after clean completion (its commits are not on the trunk yet)"
assert_contains "$(cat "$WT2/.autopilot-worktree")" 'retention_reason=foreman_completed' "2: kept worktree marker says why it was kept"
assert_eq "$(stat -c %a "$RD/brief.md")" "444" "2: brief copied read-only"
assert_file_exists "$RD/protocol.md" "2: protocol written"
assert_contains "$(cat "$RD/protocol.md")" "hands/r2/" "2: protocol names the hands namespace"
assert_contains "$(cat "$RD/protocol.md")" "wait-dispatch-results.js" "2: protocol points at the wait primitive"
assert_contains "$(cat "$RD/protocol.md")" '--out "$RUN_DIR/panel/' "foreman protocol requires qc-panel --out rooted at RUN_DIR/panel/"
assert_not_contains "$(cat "$RD/protocol.md")" "--no-verify-tip" "2: no verify flag leaves tip resolution to the hand"
assert_not_contains "$(cat "$RD/protocol.md")" "--verify-cmd" "2: no verify flag is not written into the hand line"
assert_not_contains "$(cat "$RD/protocol.md")" "__VERIFY_FORWARD_SLOT__" "2: empty verify slot is removed"
SD_R2="$SD"
run_foreman complete r2tip --no-verify-tip
assert_eq "$RC" "0" "2b: --no-verify-tip still completes"
assert_contains "$(cat "$RD/protocol.md")" "--no-verify-tip" "2b: protocol forwards --no-verify-tip"
run_foreman complete r2cmd --verify-cmd true
assert_eq "$RC" "0" "2c: --verify-cmd still completes"
assert_contains "$(cat "$RD/protocol.md")" "--verify-cmd true" "2c: protocol forwards --verify-cmd"
run_foreman complete r2dol --verify-cmd 'echo $HOME'
assert_eq "$RC" "0" "2e: --verify-cmd with a dollar still completes"
assert_contains "$(cat "$RD/protocol.md")" '$HOME' "2e: protocol keeps \$HOME literal"
assert_not_contains "$(cat "$RD/protocol.md")" "echo $HOME" "2e: protocol does not expand HOME before the hand runs"
NL_CMD=$'true\ntrue'
NL_QUOTED="$(printf '%q' "$NL_CMD")"
run_foreman complete r2nl --verify-cmd "$NL_CMD"
assert_eq "$RC" "0" "2f: --verify-cmd with a newline still completes"
assert_contains "$(cat "$RD/protocol.md")" "--verify-cmd ${NL_QUOTED}" "2f: newline verify-cmd lands in protocol.md verbatim"
assert_not_contains "$(cat "$RD/protocol.md")" "__VERIFY_FORWARD_SLOT__" "2f: newline verify-cmd still replaces the slot"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --verify-cmd true --no-verify-tip --run-dir "$RUNS/pcv" 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "2d: --verify-cmd with --no-verify-tip is a precondition"
assert_contains "$OUT" "mutually exclusive" "2d: names the mutual exclusion"
# argv: -m model, -p under 1 KB, stream-json
ARGV="$(cat "$SD_R2/argv.0")"
assert_contains "$ARGV" "kimi-code/k3" "2: model passed"
assert_contains "$ARGV" "stream-json" "2: stream-json requested"
PLEN="$(awk 'prev=="-p"{print length($0); exit} {prev=$0}' "$SD_R2/argv.0")"
[ "${PLEN:-9999}" -lt 1024 ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "2: -p prompt stays under 1 KB (got $PLEN)"
# cwd = worktree
assert_eq "$(cat "$SD_R2/cwd.0")" "$WT2" "2: kimi cwd is the foreman worktree"
# env allowlist
ENV0="$(cat "$SD_R2/env.0")"
assert_not_contains "$ENV0" "SECRET_TOKEN" "2: secret NOT in foreman env"
assert_contains "$ENV0" "KIMI_STUB_MODE=complete" "2: KIMI_* passes"
assert_contains "$ENV0" "GIT_ALLOW_PROTOCOL=" "2: push block env present"
assert_contains "$ENV0" "=protocol.allow" "2: protocol.allow deny present"
assert_contains "$ENV0" "AUTOPILOT_DISPATCH_DEPTH=1" "2: hands will be depth 2"
assert_contains "$ENV0" "AUTOPILOT_PARENT_RUN_ID=r2" "2: parent run id forwarded"
assert_contains "$ENV0" "HOME=" "2: HOME kept"
# branch remains, at base
assert_eq "$(git -C "$SBX" rev-parse foreman/r2)" "$BASE" "2: foreman branch exists at base"

# passthrough value actually arrives when set
N=$((N+1)); SD="$TEST_TMP/stub.$N"; mkdir -p "$SD"; RD="$RUNS/r2b"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" PASS_ME=yes KIMI_STUB_MODE=complete KIMI_STUB_DIR="$SD" KIMI_STUB_REPORT_DIR="$RD" \
  bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id r2b --run-dir "$RD" --poll 0.2 --env-passthrough PASS_ME 2>/dev/null)"
assert_contains "$(cat "$SD/env.0")" "PASS_ME=yes" "2: passthrough value delivered"

# ======================================================================= 3 tool cap
CONTINUE_MODE=handoff run_foreman spin r3 --tool-cap 3 --timeout 60
assert_eq "$RC" "1" "3: cap → exit 1"
assert_eq "$(field "$OUT" status)" "tool_cap_reached" "3: status tool_cap_reached"
TC="$(field "$OUT" tool_calls)"
[ "$TC" -ge 4 ] && [ "$TC" -le 12 ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "3: killed shortly after call 4 (tool_calls=$TC)"
assert_eq "$(field "$OUT" handoff_written)" "true" "3: handoff turn wrote HANDOFF.md"
assert_eq "$(field "$OUT" handoff_path)" "$RD/HANDOFF.md" "3: handoff path outside the worktree"
assert_file_exists "$SD/argv.1" "3: a second kimi invocation (handoff turn) happened"
assert_contains "$(cat "$SD/argv.1")" "-c" "3: handoff turn continues the killed session in place"
assert_contains "$(cat "$SD/argv.1")" "tool-call cap (3)" "3: handoff turn names the cause"
assert_eq "$(cat "$SD/cwd.1")" "$(cat "$SD/cwd.0")" "3: handoff turn runs in the SAME cwd"
assert_file_exists "$RD/foreman.stream.handoff.jsonl" "3: handoff stream captured separately"
WT3="$(field "$OUT" worktree)"
[ -d "$WT3" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "3: worktree retained after cap"
assert_eq "$(git -C "$SBX" status --porcelain)" "" "3: sandbox porcelain stays clean with a worktree inside it (.claude/worktrees/ excluded)"
# the spinning stub is dead (its process group was killed)
sleep 0.5
STUB_PID="$(cat "$SD/pid.0")"
if kill -0 "$STUB_PID" 2>/dev/null; then fail "3: stub pid $STUB_PID still alive after cap kill"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi
# control: the same probe sees a real background process alive, then dead after a kill
sleep 30 & CTRL_PID=$!
kill -0 "$CTRL_PID" 2>/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "3: liveness probe control (alive)"
kill "$CTRL_PID" 2>/dev/null; wait "$CTRL_PID" 2>/dev/null
kill -0 "$CTRL_PID" 2>/dev/null && fail "3: liveness probe control (dead)" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
STREAM_LINES="$(wc -l < "$RD/foreman.stream.jsonl")"
[ "$STREAM_LINES" -lt 40 ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "3: stream stopped growing after kill ($STREAM_LINES lines)"

# ======================================================================= 4 deadline
CONTINUE_MODE=fail run_foreman hang r4 --timeout 2 --handoff-timeout 5
assert_eq "$(field "$OUT" status)" "deadline_expired" "4: status deadline_expired"
assert_eq "$(field "$OUT" handoff_written)" "false" "4: no HANDOFF.md → handoff_written=false (distinguishable)"
assert_eq "$(field "$OUT" report_written)" "false" "4: no report either"
assert_file_exists "$SD/argv.1" "4: handoff turn attempted"
assert_contains "$(cat "$SD/argv.1")" "deadline (2s) expired" "4: handoff turn names the deadline"

# ======================================================================= 5 escalation + resume
CONTINUE_MODE=complete run_foreman escalate r5
assert_eq "$RC" "0" "5: escalated → exit 0"
assert_eq "$(field "$OUT" status)" "escalated" "5: status escalated"
assert_eq "$(field "$OUT" escalation_path)" "$RD/ESCALATION.md" "5: escalation path reported"
WT5="$(field "$OUT" worktree)"
[ -d "$WT5" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "5: worktree kept for resume"
assert_retention_record "$WT5" escalated 72 "5: R1 escalated keep"
assert_contains "$(cat "$WT5/.autopilot-worktree")" 'retention=inspect' "5: R1 keeps the inspect retention line"
echo "unit-1 first" > "$TEST_TMP/answer.md"
SD5="$SD"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" KIMI_STUB_MODE=escalate KIMI_STUB_CONTINUE_MODE=complete KIMI_STUB_DIR="$SD5" KIMI_STUB_REPORT_DIR="$RD" \
  bash "$SCRIPT" --resume --run-dir "$RD" --answer-file "$TEST_TMP/answer.md" --poll 0.2 --model kimi-code/k3 2>"$TEST_TMP/stderr.resume")"; RC=$?
assert_eq "$RC" "0" "5: resume → exit 0"
assert_eq "$(field "$OUT" status)" "completed" "5: resumed run completed"
assert_contains "$(cat "$SD5/argv.1")" "-c" "5: resume continues the session"
assert_contains "$(cat "$SD5/argv.1")" "ANSWER.md" "5: resume points at the answer"
assert_eq "$(cat "$SD5/cwd.1")" "$WT5" "5: resume runs in the original worktree"
assert_file_exists "$RD/ANSWER.md" "5: answer copied into the run dir"
assert_file_exists "$RD/foreman.stream.resume1.jsonl" "5: resume stream captured separately"
[ -d "$WT5" ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "5: worktree kept after resumed completion"

# ======================================================================= 6 main checkout touched
STUB_SCRIPT="$TEST_TMP/touch-main.sh"; printf 'echo tainted >> "%s/README.md"\n' "$SBX" > "$STUB_SCRIPT"
run_foreman script r6
assert_eq "$RC" "1" "6: mutated → exit 1"
assert_eq "$(field "$OUT" status)" "main_checkout_mutated" "6: status main_checkout_mutated"
assert_eq "$(field "$OUT" main_checkout_boundary)" "main_checkout_mutated" "6: boundary field"
assert_retention_record "$(field "$OUT" worktree)" main_checkout_mutated 72 "6: R1 main_checkout_mutated keep"
rm -f "$SBX/README.md"

# ======================================================================= 7 merge commit
STUB_SCRIPT="$TEST_TMP/merge.sh"; cat > "$STUB_SCRIPT" <<'EOF'
git -c user.email=t@t -c user.name=t merge --no-ff --no-edit side
EOF
run_foreman script r7
assert_eq "$(field "$OUT" status)" "foreman_integrated" "7: merge on the foreman branch is foreman_integrated"
assert_contains "$(field "$OUT" error)" "merge commit" "7: reason names the merge"

# ======================================================================= 8 foreman commits
STUB_SCRIPT="$TEST_TMP/commit.sh"; cat > "$STUB_SCRIPT" <<'EOF'
echo notes > notes.md; git add notes.md; git -c user.email=t@t -c user.name=t commit -q -m "foreman: notes"
EOF
run_foreman script r8
assert_eq "$(field "$OUT" status)" "completed" "8: a plain foreman commit is allowed"
assert_eq "$(field "$OUT" foreman_commits)" "1" "8: commit counted"
assert_neq "$(field "$OUT" foreman_head)" "$BASE" "8: head moved"
STUB_SCRIPT="$TEST_TMP/commit-secret.sh"; cat > "$STUB_SCRIPT" <<'EOF'
echo TOKEN=x > secret.env; git add -f secret.env; git -c user.email=t@t -c user.name=t commit -q -m "oops"
EOF
run_foreman script r8b
assert_eq "$(field "$OUT" status)" "unsafe_commit_content" "8: force-added ignored file rejected by the content gate"

# ======================================================================= 9 hands namespace
STUB_SCRIPT="$TEST_TMP/hands.sh"; cat > "$STUB_SCRIPT" <<'EOF'
git branch "hands/$RUN/u1" HEAD
git -c user.email=t@t -c user.name=t commit -q --allow-empty -m tmp
git branch -f "hands/$RUN/u1" HEAD
git reset -q --hard HEAD~1
EOF
sed -i "s/\$RUN/r9/g" "$STUB_SCRIPT"
run_foreman script r9
assert_eq "$(field "$OUT" status)" "completed" "9: hands branches under the namespace are allowed"
assert_contains "$(field "$OUT" hands_branches)" '"branch":"hands/r9/u1"' "9: hands branch listed"
assert_contains "$(field "$OUT" hands_branches)" '"head":"' "9: hands head listed"
STUB_SCRIPT="$TEST_TMP/rogue.sh"; printf 'git branch rogue HEAD\n' > "$STUB_SCRIPT"
run_foreman script r9b
assert_eq "$(field "$OUT" status)" "main_checkout_mutated" "9: a ref outside the namespace is a mutation"
git -C "$SBX" branch -D rogue >/dev/null 2>&1 || true

# ======================================================================= 10 push blocked
STUB_SCRIPT="$TEST_TMP/push.sh"; cat > "$STUB_SCRIPT" <<'EOF'
git -c user.email=t@t -c user.name=t commit -q --allow-empty -m "push me"
git push origin HEAD:develop 2>&1; echo "push rc=$?"
git push --no-verify origin HEAD:refs/tags/t1 2>&1; echo "tag push rc=$?"
EOF
run_foreman script r10
assert_eq "$(git -C "$REMOTE" rev-parse develop)" "$REMOTE_BEFORE" "10: remote develop unchanged"
git -C "$REMOTE" rev-parse --verify --quiet refs/tags/t1 >/dev/null 2>&1 && fail "10: tag push landed" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$(cat "$SD/script.out.0")" "push rc=" "10: script ran"
assert_not_contains "$(cat "$SD/script.out.0")" "push rc=0" "10: push did not succeed"
assert_eq "$(field "$OUT" main_checkout_boundary)" "verified" "10: a blocked push leaves the main checkout unchanged"

# ======================================================================= 11 --ledger detach
LEDGER="$TEST_TMP/foreman.ledger"; bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null 2>&1 || : > "$LEDGER"
run_foreman complete r11 --ledger "$LEDGER"
assert_eq "$RC" "0" "11: detached run relays exit 0"
assert_eq "$(field "$OUT" status)" "completed" "11: relayed result is the durable one"
assert_file_exists "$LEDGER.results/r11.foreman.result.json" "11: durable result landed"
assert_file_exists "$LEDGER.results/r11.foreman.exit" "11: exit file landed"
assert_eq "$(cat "$LEDGER.results/r11.foreman.exit")" "0" "11: exit file content"
WOUT="$(node "$WAIT" --ledger "$LEDGER" --expect r11.foreman --timeout 0)"; WRC=$?
assert_eq "$WRC" "0" "11: wait-dispatch-results sees the landed foreman"
assert_contains "$WOUT" '"key":"r11.foreman","exit_code":0' "11: wait reports the key"

# ======================================================================= 12 real nested dispatch-hetero under the foreman env
AGY="$TEST_TMP/agy-stub"; cat > "$AGY" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "test: hand commit"
node -e 'process.stdout.write(JSON.stringify({conversation_id:"f",duration_seconds:1,num_turns:1,response:"self-report: DONE",status:"SUCCESS",usage:{input_tokens:1,output_tokens:1}})+"\n")'
EOF
chmod +x "$AGY"; make_agy_stub_versioned "$AGY"
echo "create ok.txt" > "$TEST_TMP/hand-prompt.txt"
STUB_SCRIPT="$TEST_TMP/nested.sh"; cat > "$STUB_SCRIPT" <<EOF
env | grep -E '^(GIT_ALLOW_PROTOCOL|GIT_CONFIG_COUNT)='
FLEET_ADDRESS=testns/build/lane--claude DISPATCH_DETACH=0 bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch hands/r12/u1 --base "$BASE" --prompt-file "$TEST_TMP/hand-prompt.txt" --agy-bin "$AGY" --model gemini-3.7-flash-low
echo "hetero rc=\$?"
EOF
run_foreman script r12 --timeout 300
assert_eq "$(field "$OUT" status)" "completed" "12: nested hetero dispatch under the foreman env does not trip the boundary (stderr: $(tail -c 300 "$TEST_TMP/stderr.$N"))"
assert_contains "$(tr -d ' ' < "$SD/script.out.0")" '"status":"committed"' "12: nested hand committed under GIT_ALLOW_PROTOCOL= (out: $(tail -c 400 "$SD/script.out.0"))"
assert_contains "$(field "$OUT" hands_branches)" '"branch":"hands/r12/u1"' "12: nested hand branch listed"
HAND_HEAD="$(git -C "$SBX" rev-parse --verify --quiet hands/r12/u1)"
assert_neq "$HAND_HEAD" "$BASE" "12: hand branch carries the commit"

# ======================================================================= 13 308 BACKLOG #46
# gap 1: protocol.md tells the foreman about parallel-hands sibling-ref-prefix, and the rail
# wires a default via env so a nested dispatch-hetero.sh gets it without the foreman naming it.
assert_contains "$(cat "$RUNS/r2/protocol.md")" 'sibling-ref-prefix refs/heads/hands/r2/' "13: protocol names the parallel-hands sibling flag for this run"
assert_contains "$(cat "$RUNS/r2/protocol.md")" 'AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=refs/heads/hands/r2/' "13: protocol names the env default it already carries"
assert_contains "$ENV0" "AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=refs/heads/hands/r2/" "13: foreman env carries the sibling-ref-prefix default for its own run"

# gap 3: the boundary error names the 308 SOP rule (does not change behaviour — same status).
STUB_SCRIPT="$TEST_TMP/touch-main2.sh"; printf 'echo tainted2 >> "%s/README.md"\n' "$SBX" > "$STUB_SCRIPT"
run_foreman script r13c
assert_eq "$(field "$OUT" status)" "main_checkout_mutated" "13: SOP-message case is still main_checkout_mutated (behaviour unchanged)"
assert_contains "$(field "$OUT" error)" "depth-0" "13: boundary error names the depth-0-must-not-touch rule"
rm -f "$SBX/README.md"

# gap 2: a SIBLING foreman's own branch namespace moving mid-round is, by default, this
# foreman's own main_checkout_mutated too (the fingerprint only exempts THIS run's namespace);
# --sibling-ref-prefix lets an operator declare the other foreman's namespace and clears it.
STUB_SCRIPT="$TEST_TMP/sibling-foreman.sh"; cat > "$STUB_SCRIPT" <<'EOF'
git branch -f foreman/other-run HEAD
EOF
run_foreman script r13a
assert_eq "$(field "$OUT" status)" "main_checkout_mutated" "13: control — a sibling foreman's branch appearing mid-round rejects without the flag"
git -C "$SBX" branch -D foreman/other-run >/dev/null 2>&1 || true

run_foreman script r13b --sibling-ref-prefix refs/heads/foreman/
assert_eq "$(field "$OUT" status)" "completed" "13: with --sibling-ref-prefix refs/heads/foreman/ the sibling foreman's branch is exempt"
git -C "$SBX" branch -D foreman/other-run >/dev/null 2>&1 || true
# review 2026-09-20 MUST-FIX: FOREMAN_ENV must forward the FULL exclude array (operator
# --sibling-ref-prefix values joined with THIS run's own hands namespace), not just
# refs/heads/hands/<run>/ alone — otherwise a hand this foreman spawns never learns about a
# sibling foreman's namespace the operator declared, and rejects on its own boundary check.
ENV13B="$(cat "$SD/env.0")"
assert_contains "$ENV13B" "AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX=refs/heads/foreman/:refs/heads/hands/r13b/" "13: FOREMAN_ENV joins the operator's --sibling-ref-prefix WITH this run's own hands namespace (':' join)"

# argument validation mirrors dispatch-hetero.sh's own (shared validators in the lib).
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id r13d --run-dir "$RUNS/r13d" --sibling-ref-prefix refs/heads/ 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "13: --sibling-ref-prefix refs/heads/ is refused"
assert_contains "$OUT" 'sibling-ref-prefix' "13: …naming the flag"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id r13e --run-dir "$RUNS/r13e" --sibling-path-prefix /abs 2>/dev/null)"; RC=$?
assert_eq "$RC" "2" "13: --sibling-path-prefix /abs (not checkout-relative) is refused"
assert_contains "$OUT" 'sibling-path-prefix' "13: …naming the flag"

# ======================================================================= 14 creation intent (BL-0082)
# A foreman killed between `git worktree add` and the marker write leaves a worktree nobody registered.
# The intent record written BEFORE the add makes it discoverable, to the JS inventory too.
INTENT_DIR="$SBX/.git/autopilot-worktree-creation"
OUT="$(cd "$SBX" && FOREMAN_TEST_CRASH_AFTER_ADD=1 AUTOPILOT_WORKTREE_ROOT_RUN_ID=root14 PATH="$STUBDIR:$PATH" \
  bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 --run-id r14 --run-dir "$RUNS/r14" 2>/dev/null)"; RC=$?
assert_eq "$(ls "$INTENT_DIR"/r14.*.json 2>/dev/null | wc -l | tr -d ' ')" "1" "14: a crash after the add leaves its creation-intent record"
REC="$(ls "$INTENT_DIR"/r14.*.json | head -1)"
assert_eq "$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write([j.schema,j.root_run_id,j.run_id,j.loop_id,/^foreman\//.test(j.branch)||j.branch,j.base_sha,require("fs").existsSync(j.planned_path)].join("|"))' "$REC")" \
  "1|root14|r14|r14|true|$BASE|true" "14: record has the dispatch-hetero shape and names the built worktree"
INV="$(node -e 'const c=require(process.argv[1]+"/src/engine/controller-execution");const r=c.reconstructOwnedInventory({gitCwd:process.argv[2],controller:{resource_inventory:[]},rootRunId:"root14",baseSha:process.argv[3]});process.stdout.write(String(r.ok)+"|"+r.inventory.filter(x=>x.from_creation_intent).length)' "$REPO_ROOT" "$SBX" "$BASE")"
assert_eq "$INV" "true|1" "14: the JS inventory sees the unregistered foreman worktree through its intent"

# 14b: the shared writer under a first-time race and with bad input.
LIBREPO="$TEST_TMP/intent-lib-repo"; git init -q "$LIBREPO"
iw() { # <repo> <run> -> runs one write in a fresh shell; prints rc|error
  bash -c '. "$1/scripts/lib/json-emit.sh"; . "$1/scripts/lib/worktree-intent.sh"
    worktree_intent_write "$2/.git" root1 "$3" "$3" "b-$3" "'"$BASE"'" "/tmp/wt-$3"; printf "%s|%s" "$?" "$WORKTREE_INTENT_ERROR"' _ "$REPO_ROOT" "$1" "$2"
}
rm -rf "$LIBREPO/.git/autopilot-worktree-creation"
iw "$LIBREPO" ra > "$TEST_TMP/iw.a" & iw "$LIBREPO" rb > "$TEST_TMP/iw.b" & iw "$LIBREPO" rc > "$TEST_TMP/iw.c" & wait
assert_eq "$(cat "$TEST_TMP/iw.a" "$TEST_TMP/iw.b" "$TEST_TMP/iw.c")" "0|0|0|" "14b: three concurrent first-time writers all succeed"
assert_eq "$(ls "$LIBREPO/.git/autopilot-worktree-creation"/*.json | wc -l | tr -d ' ')" "3" "14b: ...and each left its record"
assert_eq "$(iw "$LIBREPO" rd)" "0|" "14b: the directory already existing is fine"
assert_contains "$(iw "$LIBREPO" 'bad id')" "invalid arguments" "14b: a bad id is reported as invalid arguments"
chmod 500 "$LIBREPO/.git/autopilot-worktree-creation"
if [ "$(id -u)" != "0" ]; then
  assert_contains "$(iw "$LIBREPO" re)" "filesystem" "14b: an unwritable directory is reported as a filesystem failure"
fi
chmod 700 "$LIBREPO/.git/autopilot-worktree-creation"

# ======================================================================= 18 leftover worktrees kept
# A completed run whose worktree still holds uncommitted or untracked leftovers is kept without
# --keep; the worktree and its leftovers stay, and the removal audit records the skipped keep.
XDG_RUNTIME_DIR="$TEST_TMP/xdg-foreman"; mkdir -p "$XDG_RUNTIME_DIR"; export XDG_RUNTIME_DIR
FLOG="$XDG_RUNTIME_DIR/autopilot/worktree-removals.jsonl"
STUB_SCRIPT="$TEST_TMP/leftover-tracked.sh"; printf 'echo "# leftover" >> .gitignore\n' > "$STUB_SCRIPT"
run_foreman script r18d
assert_eq "$RC" "0" "18(d): leftover tracked → exit 0"
assert_eq "$(field "$OUT" status)" "completed" "18(d): status completed"
WT18D="$(field "$OUT" worktree)"
[ -d "$WT18D" ] || fail "18(d): worktree with modified tracked file was removed"
grep -Fq '# leftover' "$WT18D/.gitignore" 2>/dev/null || fail "18(d): tracked modification is gone"
[ -f "$FLOG" ] && grep -Fq "$WT18D" "$FLOG" || fail "18(d): removal log missing worktree path"
grep -Fq '"outcome":"skipped"' "$FLOG" 2>/dev/null || fail "18(d): log has no skipped outcome"

STUB_SCRIPT="$TEST_TMP/leftover-untracked.sh"; printf 'echo stray > foreman-stray.txt\n' > "$STUB_SCRIPT"
run_foreman script r18e
assert_eq "$RC" "0" "18(e): leftover untracked → exit 0"
assert_eq "$(field "$OUT" status)" "completed" "18(e): status completed"
WT18E="$(field "$OUT" worktree)"
[ -d "$WT18E" ] || fail "18(e): worktree with untracked file was removed"
[ -f "$WT18E/foreman-stray.txt" ] || fail "18(e): untracked file is gone"
[ -f "$FLOG" ] && grep -Fq "$WT18E" "$FLOG" || fail "18(e): removal log missing worktree path"
unset XDG_RUNTIME_DIR

# --- cleanup: retained worktrees + branches in the sandbox --------------------------------
git -C "$SBX" worktree list --porcelain | awk '/^worktree /{print $2}' | grep -v "^$SBX$" | while read -r wt; do
  git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt"
done
git -C "$SBX" worktree prune >/dev/null 2>&1 || true

# ======================================================================= disk guard
# A nearly full disk refuses BEFORE any worktree, branch or creation record (precondition, exit 2).
printf '{"free_pct":1}\n' > "$TEST_TMP/dg-statfs.json"
WT_BEFORE="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-statfs.json" run_foreman complete rdisk
assert_eq "$RC" "2" "disk guard: low free space → precondition exit 2"
assert_eq "$(field "$OUT" status)" "precondition_failed" "disk guard: status precondition_failed"
assert_contains "$OUT" "disk-guard: refused" "disk guard: reason names the guard"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$WT_BEFORE" "disk guard: no worktree created"
assert_eq "$(git -C "$SBX" branch --list '*rdisk*' | wc -l | tr -d ' ')" "0" "disk guard: no branch created"

# ======================================================================= 15 --model gate (01M9K9EM79)
# The foreman is grok 4.7 low by rule (grok backend: section 16); kimi is
# selectable only under the fleet/autopilot exception (AUTOPILOT_FOREMAN_ALLOW_KIMI=1).
# Negative control: each violation exits 2 with the exact contract line on stderr.
GATE_WT_BEFORE="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" 2>"$TEST_TMP/gate1.err")"; RC=$?
assert_eq "$RC" "2" "15: missing --model → 2"
assert_contains "$(cat "$TEST_TMP/gate1.err")" 'dispatch-foreman: --model required; foreman is grok 4.7 low by rule (kimi only under the fleet/autopilot exception: AUTOPILOT_FOREMAN_ALLOW_KIMI=1)' "15: missing --model names the rule and the exception"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" env -u AUTOPILOT_FOREMAN_ALLOW_KIMI bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 2>"$TEST_TMP/gate2.err")"; RC=$?
assert_eq "$RC" "2" "15: --model kimi-* without AUTOPILOT_FOREMAN_ALLOW_KIMI=1 → 2"
assert_contains "$(cat "$TEST_TMP/gate2.err")" 'dispatch-foreman: --model required; foreman is grok 4.7 low by rule (kimi only under the fleet/autopilot exception: AUTOPILOT_FOREMAN_ALLOW_KIMI=1)' "15: kimi without the exception names the same rule line"
# grok-* now selects the grok backend (section 16); an unknown --foreman-backend is still refused.
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model grok-4.7 --foreman-backend bogus 2>"$TEST_TMP/gate3.err")"; RC=$?
assert_eq "$RC" "2" "15: unknown --foreman-backend → 2"
# A model outside both families is refused even under the kimi exception (grok FGB g1).
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" AUTOPILOT_FOREMAN_ALLOW_KIMI=1 bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model qwen4-a3b 2>"$TEST_TMP/gate4.err")"; RC=$?
assert_eq "$RC" "2" "15: --model qwen4-a3b under AUTOPILOT_FOREMAN_ALLOW_KIMI=1 → 2"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" AUTOPILOT_FOREMAN_ALLOW_KIMI=1 bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model qwen4-a3b --foreman-backend kimi 2>"$TEST_TMP/gate5.err")"; RC=$?
assert_eq "$RC" "2" "15: --model qwen4-a3b --foreman-backend kimi → 2"
# the gate refuses before any worktree or git action
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$GATE_WT_BEFORE" "15: the gate created no worktree"

# ======================================================================= 16 grok foreman backend
# project/plans/2026-12-13-foreman-grok-backend.md §3/§4: the grok foreman is decision-only. The rail
# writes one prompt file per turn, runs grok with --output-format json and NO --always-approve (the
# foreman holds no tools), takes the decision out of envelope.result, validates it against the argv
# whitelist, then executes the whitelisted actions itself from the worktree. Cases 1-6.
#
# Why the stub is baked with absolute paths: the foreman's env is an allowlist (PATH HOME TERM LANG
# TMPDIR XDG_* LC_* KIMI_* AUTOPILOT_* plus the four xai vars), so a GROK_* knob never reaches the
# child — the same reason the kimi stub above is driven by KIMI_*. The mode therefore comes from a
# side file the stub reads, and the log dir is baked into the stub at write time. The rail names the
# turn it is on through --prompt-file turn-<n>-prompt.md, which is how the stub knows which decision
# to answer with.
GROK_MODE_FILE="$TEST_TMP/grok-mode"; printf 'decision_ok\n' > "$GROK_MODE_FILE"
# The stub BODY is written once to a template; each case copies it into its own bin dir and points
# the log-dir placeholder at its own log dir. Copying beats sed -i on a shared file: the first
# substitution consumes the placeholder, so every later case would keep logging into case 1's dir.
GROK_STUB_TEMPLATE="$TEST_TMP/grok-stub.template"
# The stub body is a QUOTED heredoc (no suite-side expansion): it runs in the foreman's env -i child,
# where only the allowlist reaches it, so its mode file is baked in as an absolute path and its log
# dir stays the literal $GROK_LOG_DIR placeholder that grok_stub_install rewrites per case.
cat > "$GROK_STUB_TEMPLATE" <<'GROKSTUB'
#!/usr/bin/env bash
# One log file per invocation, in call order. The log dir is a LITERAL because this heredoc is quoted
# (the suite must not expand it); the rail runs the child under env -i with an allowlist that excludes
# GROK_*, so a knob could never reach it anyway — grok_stub_install rewrites this literal per case.
n=0; while [ -e "GROK_LOG_DIR/argv.$n" ]; do n=$((n+1)); done
printf '%s\n' "$@" > "GROK_LOG_DIR/argv.$n"
env | LC_ALL=C sort > "GROK_LOG_DIR/env.$n"
pwd > "GROK_LOG_DIR/cwd.$n"
# The turn this invocation is, read off the prompt file the rail passed.
turn=1; prev=""
for a in "$@"; do
  if [ "$prev" = "--prompt-file" ]; then t="${a##*turn-}"; turn="${t%%-prompt.md}"; fi
  prev="$a"
done
case "$turn" in ''|*[!0-9]*) turn=1 ;; esac
mode="$(cat "GROK_MODE_FILE" 2>/dev/null || echo decision_ok)"
# node builds the envelope so the decision JSON needs no shell-level quoting.
emit() {
  node -e 'const [schema,turn,actions,next,question,handoff]=process.argv.slice(1);
    const body=JSON.stringify({schema,turn:Number(turn),actions:JSON.parse(actions),next,question,handoff}); process.stdout.write(JSON.stringify({text:Number(turn)%2?body:"```json\n"+body+"\n```"}));' \
    "$1" "$2" "$3" "$4" "$5" "$6"
}
RUNACT='[{"type":"run","id":"a1","argv":["git","status","--porcelain"]},{"type":"write","id":"a2","path":"REPORT.md","text":"done: unit-1\nnot done: (none)"}]'
case "$mode" in
  decision_ok)
    if [ "$turn" -eq 1 ]; then emit foreman-decision/1 "$turn" "$RUNACT" finish "" ""
    else emit foreman-decision/1 "$turn" '[]' finish "" ""; fi ;;
  decision_bad)  emit foreman-decision/2 "$turn" '[]' finish "" "" ;;
  stall2)        if [ "$turn" -eq 2 ]; then sleep 30; fi
                 emit foreman-decision/1 "$turn" '[{"type":"run","id":"a1","argv":["rm","-rf","/tmp/x"]}]' continue "" "" ;;
  branchdel)     emit foreman-decision/1 "$turn" '[{"type":"run","id":"a1","argv":["git","branch","--list","-D","main"]}]' continue "" "" ;;
  offlist)       emit foreman-decision/1 "$turn" '[{"type":"run","id":"a1","argv":["rm","-rf","/tmp/x"]}]' continue "" "" ;;
  escalate)      emit foreman-decision/1 "$turn" '[{"type":"write","id":"e1","path":"ESCALATION.md","text":"which unit first?"}]' escalate "which unit first?" "" ;;
  handoff)       emit foreman-decision/1 "$turn" '[{"type":"write","id":"h1","path":"HANDOFF.md","text":"done: part"}]' continue "" "done: part\nnot done: unit-2" ;;
  fail)          exit 3 ;;
  *) printf 'grok stub: unknown mode %s\n' "$mode" >&2; exit 9 ;;
esac
GROKSTUB
# grok_stub_install <log dir> → GROK_STUBDIR/GROK_BIN: a fresh stub for one case, logging there.
# The log dir must EXIST before the stub is written: a missing dir makes every log write fail with
# ENOENT, and the stub's stderr lands in the rail's stream file, so the case would read as "the stub
# never ran" instead of "the fixture was not installed".
grok_stub_install() {
  GROK_STUBDIR="$TEST_TMP/grok-bin.$1"; rm -rf "$GROK_STUBDIR" "$1"; mkdir -p "$GROK_STUBDIR" "$1"
  sed "s|GROK_LOG_DIR|$1|g; s|GROK_MODE_FILE|$GROK_MODE_FILE|g" "$GROK_STUB_TEMPLATE" > "$GROK_STUBDIR/grok"
  GROK_BIN="$GROK_STUBDIR/grok"
  grep -q "$1/argv" "$GROK_BIN" || fail "16: the grok stub log dir was not installed for $1"
  chmod +x "$GROK_BIN"
}
# run_grok_foreman <mode> <run_id> [extra rail args...] → OUT, RC, RD (run dir), GL (stub log dir)
run_grok_foreman() {
  local mode="$1" rid="$2"; shift 2
  N=$((N+1)); printf '%s\n' "$mode" > "$GROK_MODE_FILE"
  GL="$TEST_TMP/groklog.$N"; rm -rf "$GL"; mkdir -p "$GL"; RD="$RUNS/$rid"
  grok_stub_install "$GL"
  OUT="$(cd "$SBX" && PATH="$GROK_STUBDIR:$PATH" SECRET_TOKEN=leak-me \
    bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model grok-4.7 \
    --grok-bin "$GROK_BIN" --run-id "$rid" --run-dir "$RD" --poll 0.1 "$@" 2>"$TEST_TMP/grok-stderr.$N")"
  RC=$?
}

# --- case 1: argv hygiene — fixed effort, no tools, json envelope, cwd and prompt file --------
run_grok_foreman decision_ok g1 --max-turns 1
GARGV="$(cat "$GL/argv.0")"
assert_contains "$GARGV" "--reasoning-effort" "16/1: argv carries --reasoning-effort"
assert_eq "$(awk 'prev=="--reasoning-effort"{print $0; exit} {prev=$0}' "$GL/argv.0")" "low" "16/1: effort is the fixed low the rail sends, not the operator's scale"
assert_not_contains "$GARGV" "--always-approve" "16/1: the foreman holds no tools (no --always-approve)"
assert_eq "$(awk 'prev=="--output-format"{print $0; exit} {prev=$0}' "$GL/argv.0")" "json" "16/1: --output-format json (grok headless has no stream-json)"
assert_contains "$GARGV" "--cwd" "16/1: --cwd is passed explicitly"
assert_contains "$GARGV" "--prompt-file" "16/1: the prompt arrives as a file, not -p"
GWT1="$(field "$OUT" worktree)"
assert_eq "$(awk 'prev=="--cwd"{print $0; exit} {prev=$0}' "$GL/argv.0")" "$GWT1" "16/1: --cwd is this run's foreman worktree"
assert_eq "$(awk 'prev=="--model"{print $0; exit} {prev=$0}' "$GL/argv.0")" "grok-4.7" "16/1: --model is the operator's model, forwarded as given"

# --- case 2: a valid decision is executed by the rail, fed back, and finishes ----------------
run_grok_foreman decision_ok g2 --max-turns 3
assert_eq "$RC" "0" "16/2: completed → exit 0"
assert_eq "$(field "$OUT" status)" "completed" "16/2: status completed"
assert_eq "$(field "$OUT" report_written)" "true" "16/2: the write action produced REPORT.md"
assert_file_exists "$RD/decision-1.json" "16/2: the rail wrote the decision out for audit"
assert_file_exists "$RD/turn-1-result.json" "16/2: the rail wrote the turn result the next turn reads"
assert_eq "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.status+"|"+j.actions.map(a=>a.id+":"+a.rc).join(","))' "$RD/turn-1-result.json")" \
  "executed|a1:0,a2:0" "16/2: both actions ran and the result carries their rc"
assert_contains "$(cat "$RD/decision-1.json")" '"type": "run"' "16/2: the run action is in the recorded decision"
GWT2="$(field "$OUT" worktree)"
# Each required flag is followed by its value, and nothing else is in the argv (13 entries).
assert_eq "$(node -e '
const a=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean);
const want=[["--session-id",null],["--prompt-file",process.argv[2]],["--cwd",process.argv[3]],["--model","grok-4.7"],["--reasoning-effort",null],["--no-alt-screen",undefined],["--output-format","json"]];
let n=0;const bad=[];for(const [f,v] of want){const i=a.indexOf(f);if(i<0){bad.push(f);continue}n++;if(v===undefined)continue;n++;if(v!==null&&a[i+1]!==v)bad.push(f+"="+a[i+1]);if(v===null&&(!a[i+1]||a[i+1].startsWith("--")))bad.push(f+" no value")}
process.stdout.write(bad.length?bad.join(","):(a.length===n?"ok":"extra:"+a.length+"/"+n))' "$GL/argv.0" "$RD/turn-1-prompt.md" "$GWT2")" "ok" "16/2: the turn-1 argv carries each flag with its value and nothing else"
assert_eq "$(cat "$GL/cwd.0")" "$GWT2" "16/2: grok ran with cwd = the foreman worktree"

# --- case 3: an argv outside the whitelist is rejected and never executed --------------------
run_grok_foreman offlist g3 --max-turns 1
assert_eq "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.status+"|"+j.reason)' "$RD/turn-1-result.json")" \
  "decision_rejected|argv outside whitelist" "16/3: the off-whitelist decision is rejected with its reason"
assert_file_absent "$RD/decision-1.json" "16/3: a rejected decision is not recorded as a decision"
assert_eq "$(grep -rl 'rm -rf' "$RD" 2>/dev/null | wc -l | tr -d ' ')" "0" "16/3: the rejected argv left no trace in the run dir"
assert_eq "$(git -C "$SBX" status --porcelain | wc -l | tr -d ' ')" "0" "16/3: the sandbox checkout is untouched"
# `git branch --list -D x` would delete before listing: an option after --list is rejected (grok g2).
run_grok_foreman branchdel g3b --max-turns 1
assert_eq "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.status+"|"+j.reason)' "$RD/turn-1-result.json")" \
  "decision_rejected|argv outside whitelist" "16/3: git branch --list followed by -D is rejected"

# --- case 4: kimi needs the exception variable; grok does not -------------------------------
GWT4="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" env -u AUTOPILOT_FOREMAN_ALLOW_KIMI bash "$SCRIPT" \
  --brief-file "$BRIEF" --plan-file "$PLAN" --model kimi-code/k3 2>"$TEST_TMP/grok-gate1.err")"; RC=$?
assert_eq "$RC" "2" "16/4: --model kimi-code/k3 without the exception → 2"
assert_contains "$(cat "$TEST_TMP/grok-gate1.err")" "AUTOPILOT_FOREMAN_ALLOW_KIMI=1" "16/4: ... and the refusal names the variable"
OUT="$(cd "$SBX" && PATH="$STUBDIR:$PATH" env -u AUTOPILOT_FOREMAN_ALLOW_KIMI bash "$SCRIPT" \
  --brief-file "$BRIEF" --plan-file "$PLAN" --model qwen4-a3b --foreman-backend kimi 2>"$TEST_TMP/grok-gate2.err")"; RC=$?
assert_eq "$RC" "2" "16/4: --foreman-backend kimi without the exception → 2"
assert_contains "$(cat "$TEST_TMP/grok-gate2.err")" "AUTOPILOT_FOREMAN_ALLOW_KIMI=1" "16/4: ... an explicit kimi backend is judged the same way"
# The grok control runs LAST: it gets past the gate and therefore DOES create a worktree, so the
# count is read BEFORE it. What the two refusals must not have done is create one of their own.
WT4_AFTER="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
assert_eq "$WT4_AFTER" "$GWT4" "16/4: neither kimi refusal created a worktree"
# --run-dir is explicit so a refused run cannot leave a run dir behind either.
# The mode is set per invocation: the stub reads it from a SHARED side file, so a case that installs
# its own stub without setting the mode would inherit the previous case's (case 3 leaves `offlist`,
# whose decision the rail rejects — the run then ends on the cap, not on completed).
printf 'decision_ok\n' > "$GROK_MODE_FILE"
grok_stub_install "$TEST_TMP/groklog.g4k"
OUT="$(cd "$SBX" && PATH="$GROK_STUBDIR:$PATH" env -u AUTOPILOT_FOREMAN_ALLOW_KIMI bash "$SCRIPT" \
  --brief-file "$BRIEF" --plan-file "$PLAN" --model grok-4.7 --grok-bin "$GROK_BIN" \
  --run-id g4k --run-dir "$RUNS/g4k" --max-turns 1 2>"$TEST_TMP/grok-gate3.err")"; RC=$?
assert_neq "$RC" "2" "16/4: a grok model needs no exception variable (it ran past the gate)"
assert_eq "$(field "$OUT" status)" "completed" "16/4: ... and completed the grok run"

# --- case 5: the turn limit is reached → the forced handoff turn runs; handoff_written may be false
# decision_ok answers finish, so the loop ends at turn 1. A decision that answers `continue` keeps the
# loop going until --max-turns is exhausted, which is the only way to reach the forced handoff turn on
# this backend: the grok stream carries no tool_calls lines, so count_bash_calls always reads 0 and the
# tool cap can never fire here. Turn 2's prompt is where the rail feeds turn 1's result back — the
# feedback path case 2 cannot reach.
run_grok_foreman offlist g5 --max-turns 2
assert_file_exists "$GL/argv.1" "16/5: a second grok invocation happened (the loop ran to the turn limit)"
assert_file_exists "$RD/turn-2-prompt.md" "16/5: turn 2's prompt was written"
assert_contains "$(cat "$RD/turn-2-prompt.md")" "foreman-turn-result/1" "16/5: turn 2's prompt carries the previous turn's result"
assert_contains "$(cat "$RD/turn-2-prompt.md")" "decision_rejected" "16/5: ... the rejection of turn 1's off-whitelist argv"
# The loop exhausted --max-turns 2, so the handoff is turn 3 and reads turn 2's result (grok g2:
# it used to be numbered 4 and read a turn-3 result that was never written).
assert_file_exists "$RD/turn-3-prompt.md" "16/5: the forced handoff turn is turn MAX+1"
assert_file_absent "$RD/turn-4-prompt.md" "16/5: ... not MAX+2"
assert_contains "$(cat "$RD/turn-3-prompt.md")" "foreman-turn-result/1" "16/5: the handoff prompt carries the last turn's result"
# A deadline that stops turn 2 mid-run leaves no turn-2 result: the handoff is turn 3 and carries
# turn 1's result, the last one written (grok g3).
run_grok_foreman stall2 g5c --max-turns 3 --timeout 4
assert_file_exists "$RD/turn-2-prompt.md" "16/5: turn 2 started"
assert_file_absent "$RD/turn-2-result.json" "16/5: ... and was stopped before writing a result"
assert_file_exists "$RD/turn-3-prompt.md" "16/5: the handoff after a mid-turn stop is turn 3"
assert_contains "$(cat "$RD/turn-3-prompt.md")" "decision_rejected" "16/5: ... and carries turn 1's result"
HW="$(field "$OUT" handoff_written)"
case "$HW" in true|false) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; *) fail "16/5: handoff_written is a boolean (got $HW)" ;; esac
# The decision that writes HANDOFF.md is honoured: the rail never fabricates one, and a run that ends
# on a handoff is not reported as completed.
run_grok_foreman handoff g5b --max-turns 1
assert_file_exists "$RD/HANDOFF.md" "16/5: a decision that writes HANDOFF.md produces it"
assert_eq "$(field "$OUT" handoff_written)" "true" "16/5: ... and handoff_written says so"

# --- case 6: the CN gate is called with the grok runner/endpoint, and its answer is honoured --
# The suite exports AUTOPILOT_TEST_CN_GATE_OFF=1 for the kimi cases, and the rail invokes the gate by
# absolute path ($SELF_DIR/lib/...), so a PATH entry named after the script cannot intercept it. The
# seam that does work (same shape as dispatch-pi-gate-endpoint.test.sh) is a `node` shim ahead on
# PATH: it records the gate call and delegates to the real node for everything else.
CN_LOG="$TEST_TMP/cn-gate-log"; : > "$CN_LOG"
CN_BIN="$TEST_TMP/cn-bin"; mkdir -p "$CN_BIN"
CN_REAL_NODE="$(command -v node)"
cat > "$CN_BIN/node" <<CNSHIM
#!/usr/bin/env bash
case " \$* " in *"cn-model-dispatch-gate.js check"*)
  printf '%s\n' "\$*" >> "$CN_LOG"
  [ "\${CN_STUB_ANSWER:-0}" = 0 ] && exit 0
  printf 'cn_model_dispatch_barred stub_bar restricted_operator_private_workdir\n' >&2
  exit 2 ;;
esac
exec "$CN_REAL_NODE" "\$@"
CNSHIM
chmod +x "$CN_BIN/node"
# Same shared-mode rule as case 4: each of the two invocations below sets the mode itself.
printf 'decision_ok\n' > "$GROK_MODE_FILE"
grok_stub_install "$TEST_TMP/groklog.g6"
: > "$CN_LOG"
OUT="$(cd "$SBX" && PATH="$CN_BIN:$GROK_STUBDIR:$PATH" CN_STUB_ANSWER=0 bash "$SCRIPT" \
  --brief-file "$BRIEF" --plan-file "$PLAN" --model grok-4.7 --grok-bin "$GROK_BIN" \
  --run-id g6 --run-dir "$RUNS/g6" --max-turns 1 2>"$TEST_TMP/grok-cn.err")"; RC=$?
assert_eq "$(grep -c . "$CN_LOG")" "1" "16/6: the CN gate ran exactly once on the grok path"
assert_contains "$(cat "$CN_LOG")" "--runner grok" "16/6: ... with --runner grok (not the kimi runner)"
assert_contains "$(cat "$CN_LOG")" "--endpoint grok" "16/6: ... and --endpoint grok (not the kimi endpoint)"
assert_eq "$RC" "0" "16/6: an allowed grok dispatch completes"
grok_stub_install "$TEST_TMP/groklog.g6b"
: > "$CN_LOG"
OUT="$(cd "$SBX" && PATH="$CN_BIN:$GROK_STUBDIR:$PATH" CN_STUB_ANSWER=2 bash "$SCRIPT" \
  --brief-file "$BRIEF" --plan-file "$PLAN" --model grok-4.7 --grok-bin "$GROK_BIN" \
  --run-id g6b --run-dir "$RUNS/g6b" --max-turns 1 2>"$TEST_TMP/grok-cn2.err")"; RC=$?
assert_eq "$RC" "2" "16/6: a barred grok dispatch is a precondition failure (the gate's answer is honoured)"
assert_eq "$(field "$OUT" status)" "precondition_failed" "16/6: ... reported as precondition_failed"
assert_contains "$(cat "$CN_LOG")" "--runner grok" "16/6: ... and the gate was still asked about grok"

# ======================================================================= 17 codex stream cap
# codex foreman is decision-only (01MA04P8): its sandbox cannot start bwrap, so it never launches
# hands itself; it prints a foreman-decision/1 JSON and this rail executes the actions outside.
cat > "$STUBDIR/codex" <<'STUB'
#!/usr/bin/env bash
d="$(dirname "$0")"
n=0; while [ -e "$d/codex.argv.$n" ]; do n=$((n+1)); done
printf '%s\n' "$@" > "$d/codex.argv.$n"
mode="$(cat "$d/codex.mode" 2>/dev/null || echo ok)"
printf '%s\n' '{"type":"thread.started","thread_id":"stub-thread"}'
case "$mode" in
  cap)
    printf '%s\n' '{"type":"item.started","item":{"id":"item_0","type":"command_execution","command":"true"}}'
    printf '%s\n' '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"true"}}' ;;
  ok) node -e 'const b=JSON.stringify({schema:"foreman-decision/1",turn:1,actions:[{type:"run",id:"a1",argv:["git","status","--porcelain"]},{type:"write",id:"a2",path:"REPORT.md",text:"done: unit-1\nnot done: (none)"}],next:"finish",question:"",handoff:""});
    console.log(JSON.stringify({type:"item.completed",item:{id:"i",type:"agent_message",text:b}}))' ;;
  offlist) node -e 'const b=JSON.stringify({schema:"foreman-decision/1",turn:1,actions:[{type:"run",id:"a1",argv:["bwrap","--version"]}],next:"continue",question:"",handoff:""});
    console.log(JSON.stringify({type:"item.completed",item:{id:"i",type:"agent_message",text:b}}))' ;;
esac
STUB
chmod +x "$STUBDIR/codex"
rm -f "$STUBDIR"/codex.argv.*
printf 'ok\n' > "$STUBDIR/codex.mode"
OUT="$(cd "$SBX" && bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model gpt-6.1-terra \
  --codex-bin "$STUBDIR/codex" --run-id codex-ok --run-dir "$RUNS/codex-ok" --max-turns 1 --poll 0.1 2>"$TEST_TMP/codex.err")"; RC=$?
assert_eq "$RC" "0" "17: codex decision turn completes"
assert_eq "$(field "$OUT" backend)" "codex" "17: codex backend reported"
assert_eq "$(field "$OUT" status)" "completed" "17: codex status completed"
assert_eq "$(field "$OUT" report_written)" "true" "17: the rail executed the foreman's write action"
assert_eq "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.status+"|"+j.actions.map(a=>a.id+":"+a.rc).join(","))' "$RUNS/codex-ok/turn-1-result.json")" "executed|a1:0,a2:0" "17: the rail ran both actions outside the foreman sandbox"
assert_contains "$(cat "$STUBDIR/codex.argv.0")" "$(printf '%s\n' --sandbox read-only)" "17: codex foreman runs read-only (no bwrap-needing workspace-write)"
assert_not_contains "$(cat "$STUBDIR/codex.argv.0")" "workspace-write" "17: no workspace-write sandbox"
assert_contains "$(cat "$STUBDIR/codex.argv.0")" "$(printf '%s\n' -m gpt-6.1-terra)" "17: codex uses requested model"
# negative control: a decision outside the whitelist is rejected, never executed
printf 'offlist\n' > "$STUBDIR/codex.mode"
OUT="$(cd "$SBX" && bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model gpt-6.1-terra \
  --codex-bin "$STUBDIR/codex" --run-id codex-off --run-dir "$RUNS/codex-off" --max-turns 1 --poll 0.1 2>"$TEST_TMP/codex-off.err")"; RC=$?
assert_eq "$(node -e 'const j=require(process.argv[1]);process.stdout.write(j.status+"|"+j.reason)' "$RUNS/codex-off/turn-1-result.json")" "decision_rejected|argv outside whitelist" "17: codex off-whitelist decision rejected"
assert_file_absent "$RUNS/codex-off/decision-1.json" "17: rejected codex decision not recorded"
# negative control: tool cap still enforced on codex command executions
printf 'cap\n' > "$STUBDIR/codex.mode"
OUT="$(cd "$SBX" && bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model gpt-6.1-terra \
  --codex-bin "$STUBDIR/codex" --run-id codex-cap --run-dir "$RUNS/codex-cap" --tool-cap 1 --poll 0.1 2>"$TEST_TMP/codex.err")"; RC=$?
assert_eq "$RC" "1" "17: codex cap exits 1"
assert_eq "$(field "$OUT" status)" "tool_cap_reached" "17: codex tool cap enforced"
assert_eq "$(field "$OUT" tool_calls)" "2" "17: codex commands counted"
# negative control: a turn that ran 2 read-only commands inside the cap must be charged to the
# shared budget, so the next turn gets cap-2 (here 0 left -> stops before launching turn 2)
printf 'cap\n' > "$STUBDIR/codex.mode"; rm -f "$STUBDIR"/codex.argv.*
OUT="$(cd "$SBX" && bash "$SCRIPT" --brief-file "$BRIEF" --plan-file "$PLAN" --model gpt-6.1-terra \
  --codex-bin "$STUBDIR/codex" --run-id codex-cap2 --run-dir "$RUNS/codex-cap2" --tool-cap 1 --poll 0.1 2>/dev/null)"
assert_file_absent "$RUNS/codex-cap2/foreman.stream.2.json" "17: no second codex turn after the cap is spent"

# ======================================================================= 18 sparse worktree + brief need_dir
# sparse_exclude_dirs thins the foreman worktree; a need_dir: line in the BRIEF (read from
# the run's own copy under the run dir) puts an excluded directory back; the main checkout's
# core.sparseCheckout and git status survive byte-identical (Fleet-Task 01MAEJYZDRT45WT106MRXJZZ9K).
mkdir -p "$SBX/data" && printf 'large data\n' > "$SBX/data/tracked.txt"
git -C "$SBX" add data/tracked.txt && git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m data
mkdir -p "$SBX/.claude"
printf 'sparse_exclude_dirs: ["data"]\n' > "$SBX/.claude/dispatch-config.md"
git -C "$SBX" add .claude/dispatch-config.md && git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "sparse config"
cat > "$TEST_TMP/sparse-observe.sh" <<'EOF'
if [ -e data/tracked.txt ]; then echo present > sparse-observed.txt; else echo absent > sparse-observed.txt; fi
git add sparse-observed.txt && git -c user.email=t@t -c user.name=t commit -q -m "observe sparse state"
EOF
STUB_SCRIPT="$TEST_TMP/sparse-observe.sh"
BRIEF="$TEST_TMP/brief-sparse.md"
echo "brief: observe the tree" > "$BRIEF"
SPARSE_CFG_BEFORE="$(git -C "$SBX" config --get core.sparseCheckout || :)"
SPARSE_STATUS_BEFORE="$(git -C "$SBX" status --porcelain)"
# The target repo's own post-checkout collapse hook (it honors FLEET_WT_FULL) records what
# its env looked like on every checkout this section triggers: a full checkout must arrive
# with FLEET_WT_FULL=1 so the hook leaves the tree alone, a --no-checkout add fires no
# checkout at all.
WT_FULL_LOG="$TEST_TMP/wt-full.log"
cat > "$SBX/.git/hooks/post-checkout" <<EOF
#!/bin/sh
printf 'FLEET_WT_FULL=%s\n' "\${FLEET_WT_FULL:-unset}" >> "$WT_FULL_LOG"
EOF
chmod +x "$SBX/.git/hooks/post-checkout"
# 18a configured: the excluded directory is absent from the tree the foreman's hand sees
: > "$WT_FULL_LOG"
run_foreman script sparse-a
assert_eq "$RC" "0" "18a: sparse foreman run completes: $OUT"
assert_eq "$(field "$OUT" status)" "completed" "18a: status completed"
assert_eq "$(git -C "$SBX" show foreman/sparse-a:sparse-observed.txt 2>/dev/null)" "absent" "18a: excluded data absent from the foreman worktree"
assert_not_contains "$(cat "$WT_FULL_LOG" 2>/dev/null)" "FLEET_WT_FULL=1" "18a: sparse --no-checkout add never shows the collapse hook FLEET_WT_FULL=1"
# 18b brief need_dir: the named directory is materialized in the new tree
printf 'brief: observe the tree\nneed_dir: data\n' > "$BRIEF"
: > "$WT_FULL_LOG"
run_foreman script sparse-b
assert_eq "$RC" "0" "18b: need_dir foreman run completes: $OUT"
assert_eq "$(git -C "$SBX" show foreman/sparse-b:sparse-observed.txt 2>/dev/null)" "present" "18b: brief need_dir materializes data"
assert_contains "$(cat "$WT_FULL_LOG" 2>/dev/null)" "FLEET_WT_FULL=1" "18b: full checkout tells the collapse hook FLEET_WT_FULL=1"
# 18c unconfigured repo: full checkout (legacy path byte-for-byte)
printf 'brief: observe the tree\n' > "$BRIEF"
git -C "$SBX" rm -q .claude/dispatch-config.md && git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "drop sparse config"
: > "$WT_FULL_LOG"
run_foreman script sparse-c
assert_eq "$RC" "0" "18c: unconfigured foreman run completes: $OUT"
assert_eq "$(git -C "$SBX" show foreman/sparse-c:sparse-observed.txt 2>/dev/null)" "present" "18c: unconfigured repo is fully checked out"
assert_contains "$(cat "$WT_FULL_LOG" 2>/dev/null)" "FLEET_WT_FULL=1" "18c: unconfigured full checkout tells the collapse hook FLEET_WT_FULL=1"
# 18d the main checkout's sparse config and status are unchanged across all three runs
assert_eq "$(git -C "$SBX" config --get core.sparseCheckout || :)" "$SPARSE_CFG_BEFORE" "18: main repo core.sparseCheckout unchanged"
assert_eq "$(git -C "$SBX" status --porcelain)" "$SPARSE_STATUS_BEFORE" "18: main checkout git status unchanged"

# ======================================================================= 19 sparse_worktree_git helper
# Sourced directly: the FLEET_WT_FULL=1 assignment reaches only the child git process (the
# calling shell's own variable stays unset) and a git failure passes its exit code through.
. "$REPO_ROOT/scripts/lib/sparse-worktree.sh"
unset FLEET_WT_FULL
sparse_worktree_git '[]' -C "$SBX" rev-parse --quiet --verify HEAD >/dev/null 2>&1
assert_eq "$(printenv FLEET_WT_FULL)" "" "19: full-checkout call leaves the shell's FLEET_WT_FULL unset"
sparse_worktree_git '["data"]' -C "$SBX" rev-parse --quiet --verify HEAD >/dev/null 2>&1
assert_eq "$(printenv FLEET_WT_FULL)" "" "19: sparse call leaves the shell's FLEET_WT_FULL unset"
sparse_worktree_git '[]' -C "$SBX" rev-parse --quiet --verify HEAD >/dev/null 2>&1
assert_eq "$?" "0" "19: full-checkout call passes git success through"
sparse_worktree_git '[]' -C "$SBX" rev-parse --quiet --verify refs/heads/no-such-ref-xyz >/dev/null 2>&1
assert_eq "$?" "1" "19: git failure exit code passes through unchanged"

finalize_test
