#!/usr/bin/env bash
# A failed / timed-out / interrupted opencode dispatch drops its per-run data dir only after the
# engine's last output is in the dispatch log, masked (Fleet-Task 01MABH0WT8971NYHZPV4TY36HK).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; printf 'update repo file\n' > "$PROMPT"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" DISPATCH_QUIET=1
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TEST_TMP/home/.local/share/opencode" "$TEST_TMP/tmp"
FAKE_KEY="fakelogin-$$-value"
printf '{"opencode-go":{"type":"api","key":"%s"}}\n' "$FAKE_KEY" > "$TEST_TMP/home/.local/share/opencode/auth.json"
export HOME="$TEST_TMP/home" TMPDIR="$TEST_TMP/tmp"
unset XDG_DATA_HOME

# Stub: one line on stdout, one in opencode's own log (carrying the login value), then fail,
# hang, or TERM the dispatcher while still running.
STUB="$TEST_TMP/opencode-stub"
cat > "$STUB" <<'__EOF'
#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo 1.19.2; exit 0; }
cat >/dev/null
mode="$(cat "$STUB_DIR/mode")"
mkdir -p "$XDG_DATA_HOME/opencode/log"
printf 'ERROR last-engine-log-%s used %s\n' "$mode" "$(sed -n 's/.*"key":"\([^"]*\)".*/\1/p' "$XDG_DATA_HOME/opencode/auth.json")" >> "$XDG_DATA_HOME/opencode/log/run.log"
echo "last-engine-stdout-$mode"
case "$mode" in
  fail) exit 1 ;;
  timeout) sleep 60 ;;
  term) # outermost dispatcher ancestor
    p=$$; t=""
    while [ "$p" -gt 1 ]; do
      tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q 'dispatch-hetero\.sh' && t=$p
      p="$(awk '/^PPid:/{print $2}' /proc/$p/status)"
    done
    echo "$t" > "$STUB_DIR/termed"; kill -TERM "$t"; sleep 30 ;;
  dterm) # detached child: nearest ancestor outside the worker's own session
    sid="$(ps -o sid= -p $$ | tr -d ' ')"; p=$PPID
    while [ "$p" -gt 1 ] && [ "$(ps -o sid= -p "$p" | tr -d ' ')" = "$sid" ]; do p="$(awk '/^PPid:/{print $2}' /proc/$p/status)"; done
    echo "$p" > "$STUB_DIR/dtermed"; kill -TERM "$p"; sleep 30 ;;
esac
__EOF
chmod +x "$STUB"
sed -i "2i STUB_DIR='$TEST_TMP'" "$STUB"

for mode in fail timeout term dterm; do
  echo "$mode" > "$TEST_TMP/mode"
  extra=(); [ "$mode" = timeout ] && extra=(--timeout 3s)
  [ "$mode" != dterm ] || extra=(--ledger "$TEST_TMP/ledger.jsonl" --run-id enginelog-dterm --stage impl)
  OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/x --branch "feat/oc-log-$mode" --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off "${extra[@]}" 2>&1)"
  LOGF="$(ls "$TEST_TMP"/tmp/hetero-feat-oc-log-"$mode"-log-* 2>/dev/null | head -1)"
  BODY="$(cat "$LOGF" 2>/dev/null)"
  [ "$mode" != term ] || assert_file_exists "$TEST_TMP/termed" "term: TERM was sent while the engine ran"
  [ "$mode" != dterm ] || assert_file_exists "$TEST_TMP/dtermed" "dterm: TERM was sent to the detached child while the engine ran"
  assert_contains "$BODY" "last-engine-stdout-$mode" "$mode: engine stdout is in the dispatch log"
  assert_contains "$BODY" "last-engine-log-$mode" "$mode: opencode's own log tail is in the dispatch log"
  assert_not_contains "$BODY" "$FAKE_KEY" "$mode: the login value is masked"
  assert_eq "0" "$(find "$TEST_TMP/tmp" -maxdepth 1 -name 'dispatch-hetero-opencode-plan-*' | wc -l | tr -d ' ')" "$mode: per-run data dir removed"
done
# v2: a failed auth import keeps its masked stderr in the dispatch log, not in the user error
STUB2="$TEST_TMP/opencode-v2"
cat > "$STUB2" <<'__EOF2'
#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo v2.0.32; exit 0; }
[ "$2" = export ] && { printf '{"credential":"FAKE-V2-CRED-%s"}' abcdefgh; exit 0; }
[ "$2" = import ] && { echo "import-broke-marker near $(sed -n 's/.*"credential":"\([^"]*\)".*/\1/p' "$4")" >&2; exit 7; }
exit 0
__EOF2
chmod +x "$STUB2"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner opencode --model opencode-go/x --branch feat/oc-log-v2 --prompt-file "$PROMPT" --opencode-bin "$STUB2" --context-window off 2>&1)"
LOGF="$(ls "$TEST_TMP"/tmp/hetero-feat-oc-log-v2-log-* 2>/dev/null | head -1)"
BODY="$(cat "$LOGF" 2>/dev/null)"
assert_contains "$BODY" "import-broke-marker" "v2: the engine's import stderr is in the dispatch log"
assert_not_contains "$BODY" "FAKE-V2-CRED-abcdefgh" "v2: the login value is masked in the log"
assert_not_contains "$OUT" "import-broke-marker" "v2: the user-facing output carries no engine text"
assert_eq "0" "$(find "$TEST_TMP/tmp" -maxdepth 1 -name 'dispatch-hetero-opencode-plan-*' | wc -l | tr -d ' ')" "v2: per-run data dir removed"
finalize_test
