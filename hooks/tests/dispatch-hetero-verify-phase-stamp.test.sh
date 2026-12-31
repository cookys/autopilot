#!/usr/bin/env bash
# suite-timeout-secs: 180
# The manifest says a tip verify is running while it runs, and no longer afterwards. The dispatch
# entry reads it so a long verify is not stopped as "no change" (Fleet-Task 01MB575KFNR1GPFP6HVDW5PNJT).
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

STUB="$TEST_TMP/agy-stamp"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'; exit 0; fi
case " $* " in
  *" --input-format "*)
    cat >/dev/null
    echo ok > ok.txt
    git add ok.txt
    git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
    printf '%s\n' '{"event":"result","result":{"conversation_id":"fixture","duration_seconds":1,"num_turns":1,"response":"done","status":"SUCCESS","usage":{"cache_read_tokens":0,"input_tokens":1,"output_tokens":1,"thinking_tokens":0,"total_tokens":2}}}'
    exit 0 ;;
esac
exit 1
EOF
chmod +x "$STUB"
printf 'edit the tree\n' > "$TEST_TMP/prompt.txt"
DURING="$TEST_TMP/during.json"

rc=0
OUT="$(cd "$SBX" && "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch verify-stamp --prompt-file "$TEST_TMP/prompt.txt" \
  --agy-bin "$STUB" --runner agy --pin-reason 'test fixture' \
  --verify-cmd "find '$TEST_TMP' -name '*.manifest.json' -exec cat {} + > '$DURING'" 2>&1)" || rc=$?
assert_eq "$rc" "0" "the run commits ($(printf '%s' "$OUT" | tail -n 3))"
assert_contains "$(cat "$DURING" 2>/dev/null || true)" '"verify_started_epoch":' "stamped while the verify runs"
mf="$(printf '%s\n' "$OUT" | sed -n 's/.* manifest=\([^ ]*\) .*/\1/p' | tail -n 1)"
[ -f "$mf" ] || fail 'fixture: no manifest path on stderr'
case "$(cat "$mf" 2>/dev/null)" in *verify_started_epoch*) fail 'the stamp outlived the verify' ;; esac

finalize_test
