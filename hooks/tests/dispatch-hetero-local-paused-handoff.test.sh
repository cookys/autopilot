#!/usr/bin/env bash
# Fleet-Task 01MB4T41B4TRKXWNM1XTPJQZ3R — a named local engine that stops mid-run after it has
# produced work hands the SAME worktree to the next local engine: the second engine continues,
# the result covers both engines against the base the round started from (even when the base
# ref moved in between), and any other --reuse-worktree with a moved HEAD is still refused.
# Stub claude behind the fake sealed bwrap only. No live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib/sealed-fixture.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
TEST_NAME="dispatch-hetero-local-paused-handoff"
SCRIPT="${DISPATCH_HETERO_SCRIPT:-$REPO_ROOT/scripts/dispatch-hetero.sh}"
sealed_fixture_install "$TEST_TMP/bin" || fail "sealed fixture install failed"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_LOCAL_SLOT_RR_FILE="$TEST_TMP/local-slot-rr.json"
export AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_GROK_PROBE=off AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1 XDG_RUNTIME_DIR=""
for _ep in QWEN4_35B_LOCAL LLMGW; do
  export "AUTOPILOT_ENDPOINT_${_ep}_URL=http://127.0.0.1:9" "AUTOPILOT_ENDPOINT_${_ep}_TOKEN=x"
done
SLOTS='{"endpoints":[{"id":"qwen4-35b-a3b","state":"up","models":{"qwen4-a3b":{}},"free_for_caller":4},{"id":"glimmer-1.5","state":"up","models":{"glimmer-1.5":{}},"free_for_caller":8}]}'
export AUTOPILOT_LOCAL_SLOTS_CMD="printf %s '$SLOTS'"

G=(git -c user.email=t@t -c user.name=t -c commit.gpgsign=false)
ORIGIN="$TEST_TMP/origin.git"; SBX="$TEST_TMP/repo"
git init -q --bare -b develop "$ORIGIN"
git init -q -b develop "$SBX"
git -C "$SBX" config user.email t@t; git -C "$SBX" config user.name t
"${G[@]}" -C "$SBX" commit -q --allow-empty -m base
git -C "$SBX" remote add origin "$ORIGIN"
git -C "$SBX" push -q origin develop
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nadd first.txt and second.txt\n' > "$PROMPT"

# Stub claude: call 1 writes first.txt, moves the base ref inside the origin repo (workers
# cannot push) and dies unreachable;
# call 2 writes second.txt and succeeds. Paths are baked: the worker env is env -i'd.
reap_q="$(printf '%q' "$TEST_TMP/bin/sealed-fixture-reap-own-bridge")"
pids_q="$(printf '%q' "$TEST_TMP/bin/.sealed-fixture-bridge-pids")"
cat > "$TEST_TMP/bin/claude" <<STUB
#!/usr/bin/env bash
trap '$reap_q $pids_q' EXIT
cat >/dev/null
printf 'call\n' >> "$TEST_TMP/claude-calls"
if [ "\$(wc -l < "$TEST_TMP/claude-calls")" -eq 1 ]; then
  printf 'from the first engine\n' > first.txt
  moved="\$(git --git-dir="$ORIGIN" -c user.email=t@t -c user.name=t commit-tree -p develop -m moved 'develop^{tree}')"
  git --git-dir="$ORIGIN" update-ref refs/heads/develop "\$moved"
  printf '%s' '{"type":"result","is_error":true,"terminal_reason":"api_error","result":"API Error: Connection error."}'
  exit 1
fi
printf 'from the second engine\n' > second.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$TEST_TMP/bin/claude"

run() { # <tag> <extra args...>
  local tag="$1"; shift
  RC=0
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" "$SCRIPT" \
    --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off \
    --runner local --model qwen4-a3b --endpoint qwen4_35b_local --pin-reason "test fixture" \
    --branch "feat/handoff-$tag" --prompt-file "$PROMPT" --base develop "$@") \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || RC=$?
  JSON="$(grep '^{' "$TEST_TMP/$tag.out" | tail -n 1)"
}
jget() { node -e 'let o={};try{o=JSON.parse(process.argv[1])}catch{};const v=o[process.argv[2]];process.stdout.write(v===null||v===undefined?"":String(v))' "$JSON" "$1"; }
diag() { printf '%s\n--- stderr tail ---\n%s\n' "$JSON" "$(tail -n 25 "$TEST_TMP/$1.err")" >&2; }

# (1) handoff succeeds and covers both engines against the original base.
BASE0="$(git -C "$SBX" rev-parse develop)"
run hop
[ "$(jget status)" = committed ] || diag hop
assert_contains "$(cat "$TEST_TMP/hop.err")" "local-paused-next:" "hop: the paused switch ran"
assert_eq "committed" "$(jget status)" "hop: the second engine takes over and commits"
assert_neq "$BASE0" "$(git -C "$ORIGIN" rev-parse develop)" "hop: the base ref did move mid-round"
TIP="$(jget commit)"
assert_eq "first.txt second.txt" "$(git -C "$SBX" diff --name-only "$BASE0" "${TIP:-$BASE0}" 2>/dev/null | tr '\n' ' ' | sed 's/ $//')" "hop: the final diff holds both engines' changes"
assert_eq "$BASE0" "$(git -C "$SBX" merge-base "${TIP:-$BASE0}" "$BASE0" 2>/dev/null)" "hop: the branch sits on the original base"
assert_eq "2" "$(jget files_changed)" "hop: the result counts both engines' files"

# (2) not a handoff: the environment alone does not relax the HEAD check.
rm -f "$TEST_TMP/claude-calls"
export AUTOPILOT_LOCAL_SLOTS_CMD="printf %s '${SLOTS/\"free_for_caller\":8/\"free_for_caller\":0}'"
run kept --keep-worktree --retain-owner t --retain-reason test --retain-until "$(( $(date +%s) + 3600 ))"
assert_eq "engine_unavailable" "$(jget status)" "kept: no other engine, the result stands"
KEPT_WT="$(git -C "$SBX" worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} /^branch refs\/heads\/feat\/handoff-kept$/{print w}')"
[ -n "$KEPT_WT" ] || { diag kept; fail "kept: no retained worktree to reuse"; }
INST="$(node -e 'const c=require("crypto"),fs=require("fs"),p=require("path").resolve(process.argv[1]),s=fs.statSync(p,{bigint:true});process.stdout.write(c.createHash("sha256").update(JSON.stringify({birthtime_ns:s.birthtimeNs.toString(),device:s.dev.toString(),inode:s.ino.toString(),schema:1,worktree:p})).digest("hex"))' "$KEPT_WT")"
PRED="$(sed -n 's/^run_id=//p' "$KEPT_WT/.autopilot-worktree")"
BASE1="$(git -C "$SBX" rev-parse origin/develop)"
export AUTOPILOT_WORKTREE_ROOT_RUN_ID="$(sed -n 's/^root_run_id=//p' "$KEPT_WT/.autopilot-worktree")"
assert_neq "$BASE1" "$(git -C "$KEPT_WT" rev-parse HEAD)" "kept: the retained tree is past its base"
export LOCAL_BUSY_REDISPATCH=1 AUTOPILOT_LOCAL_PAUSED_FROM_RUN="${PRED:-none}"
run kept --base "$BASE1" --reuse-worktree "$KEPT_WT" --expected-worktree-instance "$INST"
unset LOCAL_BUSY_REDISPATCH AUTOPILOT_LOCAL_PAUSED_FROM_RUN
assert_eq "precondition_failed" "$(jget status)" "forged: reuse with a moved HEAD is refused"
assert_contains "$JSON$(cat "$TEST_TMP/kept.err")" "HEAD does not match --base" "forged: refused at the HEAD check"
assert_eq "1" "$(wc -l < "$TEST_TMP/claude-calls" | tr -d ' ')" "forged: no engine started"

# (3) a record that fits the tree but was written by another process (a dispatch killed between
# writing it and re-exec) serves nobody — also when the pid was handed out again.
REC_DIR="$(git -C "$KEPT_WT" rev-parse --path-format=absolute --git-common-dir)/autopilot/residue"
mkdir -p "$REC_DIR"
REC="$REC_DIR/$PRED.paused-handoff"
TAIL="$(printf 'predecessor_run_id=%s\nworktree=%s\nworktree_instance=%s\nbranch=%s\nbase_sha=%s\nhead_sha=%s\nstatus_sha256=%s' \
  "$PRED" "$(realpath "$KEPT_WT")" "$INST" feat/handoff-kept "$BASE1" "$(git -C "$KEPT_WT" rev-parse HEAD)" \
  "$(printf '%s' "$(git -C "$KEPT_WT" status --porcelain --ignore-submodules=dirty)" | sha256sum | awk '{ print $1 }')")"
# The owner stub writes the record and then execs the dispatcher, so the dispatcher runs with
# the stub's pid and start time — the only way a test can name them in advance.
REAL_SCRIPT="$SCRIPT"
cat > "$TEST_TMP/as-owner" <<'OWNER'
#!/usr/bin/env bash
start="$(sed 's/^.*) //' "/proc/$$/stat" | awk '{ print $20 }')"
[ "$OWNER_PID" != self ] || OWNER_PID=$$
[ "$OWNER_START" != self ] || OWNER_START="$start"
printf 'schema=1\nowner_pid=%s\nowner_start=%s\n%s\n' "$OWNER_PID" "$OWNER_START" "$OWNER_TAIL" > "$OWNER_REC"
exec "$OWNER_EXEC" "$@"
OWNER
chmod +x "$TEST_TMP/as-owner"
SCRIPT="$TEST_TMP/as-owner"
export OWNER_REC="$REC" OWNER_TAIL="$TAIL" OWNER_EXEC="$REAL_SCRIPT"
export LOCAL_BUSY_REDISPATCH=1 AUTOPILOT_LOCAL_PAUSED_FROM_RUN="$PRED"
reuse_as() { # <owner pid|self> <owner start|self>
  export OWNER_PID="$1" OWNER_START="$2"
  run kept --base "$BASE1" --reuse-worktree "$KEPT_WT" --expected-worktree-instance "$INST"
}
for case_owner in "1 self other-pid" "self 1 reused-pid"; do
  read -r o_pid o_start o_name <<< "$case_owner"
  reuse_as "$o_pid" "$o_start"
  assert_eq "precondition_failed" "$(jget status)" "$o_name: the record is refused"
  assert_contains "$JSON$(cat "$TEST_TMP/kept.err")" "HEAD does not match --base" "$o_name: refused at the HEAD check"
  assert_eq "1" "$(wc -l < "$TEST_TMP/claude-calls" | tr -d ' ')" "$o_name: no engine started"
done
# Control: the same record with both owner fields right is accepted, so only they refused it.
reuse_as self self
[ "$(jget status)" = committed ] || diag kept
assert_eq "committed" "$(jget status)" "control: the owner's own record is accepted"
unset LOCAL_BUSY_REDISPATCH AUTOPILOT_LOCAL_PAUSED_FROM_RUN
SCRIPT="$REAL_SCRIPT"

finalize_test
