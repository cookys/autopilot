#!/usr/bin/env bash
# suite-timeout-secs: 180
# The dispatch entry hands the rail a private status file. The rail writes a bounded verify mark there
# while a tip verify runs, clears it afterwards, keeps the variable from the engine and the verify
# command, and puts it back when it re-execs itself (Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
mkdir -p "$TEST_TMP/engine-capability" "$TEST_TMP/session-mode-empty"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE AUTOPILOT_DISPATCH_TIP_VERIFY DISPATCH_QUIET

SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

STUB="$TEST_TMP/agy-state"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'; exit 0; fi
case " $* " in
  *" --input-format "*)
    cat >/dev/null
    if [ -z "${AUTOPILOT_ENTRY_STATE_FILE+x}" ]; then echo unseen > @ENGINE@; else echo seen > @ENGINE@; fi
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"event":"result","result":{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"done","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}}'
    exit 0 ;;
esac
exit 1
EOF
sed -i "s#@ENGINE@#'$TEST_TMP/engine-saw'#g" "$STUB"
chmod +x "$STUB"
printf 'edit the tree\n' > "$TEST_TMP/prompt.txt"
STATE="$TEST_TMP/entry.state"; DURING="$TEST_TMP/during"; SAW="$TEST_TMP/verify-saw"

rc=0; before="$(date +%s)"
OUT="$(cd "$SBX" && AUTOPILOT_ENTRY_STATE_FILE="$STATE" "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch entry-state --prompt-file "$TEST_TMP/prompt.txt" \
  --agy-bin "$STUB" --runner agy --pin-reason 'test fixture' \
  --verify-cmd "cat '$STATE' > '$DURING'; if [ -z \"\${AUTOPILOT_ENTRY_STATE_FILE+x}\" ]; then echo unseen > '$SAW'; else echo seen > '$SAW'; fi" 2>&1)" || rc=$?
assert_eq "$rc" "0" "the run commits ($(printf '%s' "$OUT" | tail -n 3))"
during="$(cat "$DURING" 2>/dev/null || true)"
mf="$(printf '%s\n' "$OUT" | sed -n 's/.* manifest=\([^ ]*\) .*/\1/p' | tail -n 1)"
[ -n "$mf" ] || fail 'fixture: no manifest path on stderr'
assert_contains "$during" "manifest=$mf" "the file names this run's manifest"
mark="$(printf '%s\n' "$during" | grep '^verify_until=' || true)"
assert_contains "$mark" 'verify_until=' "marked while the verify runs"
[ "${mark#verify_until=}" -gt "$((before + 60))" ] 2>/dev/null || fail "the mark does not reach past the verify limit: $mark"
assert_eq "$(cat "$STATE" 2>/dev/null || echo missing)" "manifest=$mf" "the mark is cleared after the verify, the manifest stays"
assert_eq "$(cat "$SAW" 2>/dev/null)" "unseen" "the verify command does not see the variable"
assert_eq "$(cat "$TEST_TMP/engine-saw" 2>/dev/null)" "unseen" "the engine does not see the variable"

# a re-exec of the rail (busy engine, fallback) gets the variable back
{
  printf '#!/usr/bin/env bash\n'
  printf 'if [ "${1:-}" = again ]; then printf "%%s" "${AUTOPILOT_ENTRY_STATE_FILE:-lost}"; exit 0; fi\n'
  awk '/^_reexec_self_after_lock_release\(\) \{/ { p = 1 } p { print } p && /^}/ { exit }' "$REPO_ROOT/scripts/dispatch-hetero.sh"
  printf '_ENTRY_STATE_FILE=/somewhere/state\n_reexec_self_after_lock_release again\n'
} > "$TEST_TMP/reexec.sh"
chmod +x "$TEST_TMP/reexec.sh"
assert_eq "$("$TEST_TMP/reexec.sh" 2>/dev/null)" "/somewhere/state" "a re-exec keeps the status file"

finalize_test
