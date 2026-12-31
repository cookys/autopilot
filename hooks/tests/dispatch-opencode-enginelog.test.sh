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
  term|kill) # outermost dispatcher ancestor, signalled while this engine runs
    p=$$; t=""
    while [ "$p" -gt 1 ]; do
      tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | grep -q 'dispatch-hetero\.sh' && t=$p
      p="$(awk '/^PPid:/{print $2}' /proc/$p/status)"
    done
    sleep 3 # let the dispatcher reach its supervise loop: the signal must land mid-run
    echo "$t" > "$STUB_DIR/sent-$mode"; : > "$STUB_DIR/slow"
    if [ "$mode" = kill ]; then kill -KILL "$t"; else kill -TERM "$t"; fi
    sleep 20; : > "$STUB_DIR/finished-$mode" ;;
  dterm) # detached child: nearest ancestor outside the worker's own session
    sid="$(ps -o sid= -p $$ | tr -d ' ')"; p=$PPID
    while [ "$p" -gt 1 ] && [ "$(ps -o sid= -p "$p" | tr -d ' ')" = "$sid" ]; do p="$(awk '/^PPid:/{print $2}' /proc/$p/status)"; done
    # The walk ends at the user's systemd when the dispatcher is already gone: never signal that.
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q 'dispatch-hetero\.sh' || { echo "no-dispatcher" > "$STUB_DIR/sent-$mode"; exit 9; }
    echo "$p" > "$STUB_DIR/sent-$mode"; kill -TERM "$p"
    sleep 20; : > "$STUB_DIR/finished-$mode" ;;
esac
__EOF
chmod +x "$STUB"
sed -i "2i STUB_DIR='$TEST_TMP'" "$STUB"

# Commands that turn slow once a signal has been sent: the interrupt handler then outlives the
# dispatcher's timed reads, which is what made bash 5.3 abandon it.
mkdir -p "$TEST_TMP/bin"
for c in git ps; do
  printf '#!/usr/bin/env bash\n[ -e "%s/slow" ] && sleep 0.4\nexec %s "$@"\n' "$TEST_TMP" "$(command -v $c)" > "$TEST_TMP/bin/$c"
  chmod +x "$TEST_TMP/bin/$c"
done
export PATH="$TEST_TMP/bin:$PATH"

MODES="fail timeout term dterm kill"
# The signal modes look for an ancestor to signal. They run only where this account's systemd is
# out of sight (isolated-run.sh: own pid namespace), so a wrong ancestor can never be the account.
if pgrep -x -u "$(id -u)" systemd >/dev/null 2>&1; then
  MODES="fail timeout"; echo "SKIP: term dterm kill need scripts/isolated-run.sh (this account's systemd is visible)"
fi
for mode in $MODES; do
  echo "$mode" > "$TEST_TMP/mode"; rm -f "$TEST_TMP/slow"
  extra=(); [ "$mode" != timeout ] || extra=(--timeout 3s)
  [ "$mode" != dterm ] || extra=(--ledger "$TEST_TMP/ledger.jsonl" --run-id enginelog-dterm --stage impl)
  # fd 37 is held by the dispatcher and all it starts: cat returns once they are all gone.
  { cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/x --branch "feat/oc-log-$mode" --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off "${extra[@]}" 37>&1 >"$TEST_TMP/out-$mode" 2>&1; echo $? > "$TEST_TMP/rc-$mode"; } | timeout 90 cat >/dev/null
  BODY="$(cat "$TEST_TMP"/tmp/hetero-feat-oc-log-"$mode"-log-* 2>/dev/null)"
  case "$mode" in term|dterm|kill)
    assert_file_exists "$TEST_TMP/sent-$mode" "$mode: the signal was sent while the engine ran"
    [ ! -e "$TEST_TMP/finished-$mode" ] && assert_eq ok ok "$mode: the engine was stopped" || fail "$mode: the engine ran to its end" ;;
  esac
  [ "$mode" != term ] || assert_not_contains "$(cat "$TEST_TMP/out-$mode")" "longjmp" "term: the dispatcher did not crash"
  assert_contains "$BODY" "last-engine-stdout-$mode" "$mode: engine stdout is in the dispatch log"
  assert_contains "$BODY" "last-engine-log-$mode" "$mode: opencode's own log tail is in the dispatch log"
  assert_not_contains "$BODY" "$FAKE_KEY" "$mode: the login value is masked"
  assert_eq "0" "$(find "$TEST_TMP/tmp" -maxdepth 1 -name 'dispatch-hetero-opencode-plan-*' | wc -l | tr -d ' ')" "$mode: per-run data dir removed"
  assert_eq "0" "$(find "$TEST_TMP/tmp" -name auth.json | wc -l | tr -d ' ')" "$mode: no login copy left"
done
rm -f "$TEST_TMP/slow"

# A cgroup kill takes the janitor with the dispatcher: the next dispatch removes what stayed.
# Dirs that may still belong to someone are left alone.
plant() { # <suffix> <owner-pid> <start>
  local d="$TEST_TMP/tmp/dispatch-hetero-opencode-plan-$1"
  mkdir -p "$d/data/opencode/log"
  echo '{}' > "$d/data/opencode/auth.json"
  echo "ERROR left-behind-$1" > "$d/data/opencode/log/run.log"
  [ -z "$2" ] || printf '{"pid":%s,"start":"%s","ns":"%s","log":"%s"}' \
    "$2" "$3" "$(readlink /proc/self/ns/pid)" "$TEST_TMP/old-$1.log" > "$d/owner"
  : > "$TEST_TMP/old-$1.log"
}
MYSTART="$(awk '{sub(/^.*\) /,""); print $20}' /proc/$$/stat)"
sleep 0 & DEAD=$!; wait "$DEAD"
plant dead "$DEAD" 1
plant reused "$$" 1
plant live "$$" "$MYSTART"
plant noowner "" ""
plant target "$DEAD" 1
mv "$TEST_TMP/tmp/dispatch-hetero-opencode-plan-target" "$TEST_TMP/target"
ln -s "$TEST_TMP/target" "$TEST_TMP/tmp/dispatch-hetero-opencode-plan-link"
echo fail > "$TEST_TMP/mode"
(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/x --branch feat/oc-log-stale --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off >/dev/null 2>&1)
for s in dead reused; do
  [ ! -e "$TEST_TMP/tmp/dispatch-hetero-opencode-plan-$s" ] && assert_eq ok ok "stale($s): removed by the next dispatch" || fail "stale($s): still there"
  assert_contains "$(cat "$TEST_TMP/old-$s.log")" "left-behind-$s" "stale($s): kept in that dispatch's log first"
done
assert_file_exists "$TEST_TMP/tmp/dispatch-hetero-opencode-plan-live/data/opencode/auth.json" "a live dispatcher's dir is left alone"
assert_file_exists "$TEST_TMP/tmp/dispatch-hetero-opencode-plan-noowner/data/opencode/auth.json" "a dir with no owner record is left alone"
assert_file_exists "$TEST_TMP/target/data/opencode/auth.json" "a symlink is not followed"
rm -rf -- "$TEST_TMP"/tmp/dispatch-hetero-opencode-plan-{dead,reused,live,noowner,link} "$TEST_TMP/target"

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
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/x --branch feat/oc-log-v2 --prompt-file "$PROMPT" --opencode-bin "$STUB2" --context-window off 2>&1)"
LOGF="$(ls "$TEST_TMP"/tmp/hetero-feat-oc-log-v2-log-* 2>/dev/null | head -1)"
BODY="$(cat "$LOGF" 2>/dev/null)"
assert_contains "$BODY" "import-broke-marker" "v2: the engine's import stderr is in the dispatch log"
assert_not_contains "$BODY" "FAKE-V2-CRED-abcdefgh" "v2: the login value is masked in the log"
assert_not_contains "$OUT" "import-broke-marker" "v2: the user-facing output carries no engine text"
assert_eq "0" "$(find "$TEST_TMP/tmp" -maxdepth 1 -name 'dispatch-hetero-opencode-plan-*' | wc -l | tr -d ' ')" "v2: per-run data dir removed"
finalize_test
