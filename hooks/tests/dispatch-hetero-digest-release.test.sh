#!/usr/bin/env bash
# suite-timeout-secs: 120
# dispatch-hetero-digest-release.test.sh — the lane releases the digest:<ticket> lock it took on
# EVERY terminal state (Fleet-Task 01MA5XM79KR11CJB124T9DBJCM). The real fleet CLI's `acquired:`
# line carries no `holder=` token (12-19 fkv/fp8/fla: lock stayed 24h after ticket-run escalated,
# same-ticket fix rounds all got lane_busy), so the old release ("holder recorded at acquire must
# match") never released. This drives _digest_lock_release, extracted from the script, inside a
# subshell whose EXIT trap mirrors cleanup(), against a fake fleet that logs acquire/release and
# answers like the real hub (mine:true/false, holder = seat name, member = per session).
# Negative control: the pre-fix function body (git HEAD~ copy kept inline below) leaks the lock.
. "$(dirname "$0")/lib.sh"
T="$REPO_ROOT/.t/digest-release.$$"; mkdir -p "$T"; trap 'rm -rf "$T"' EXIT
export FAKE_DIR="$T/fake"; mkdir -p "$FAKE_DIR"
cat > "$FAKE_DIR/fleet" <<'FLEET'
#!/usr/bin/env bash
echo "$1 $2 $3" >> "$FAKE_DIR/calls"
case "$1 $2" in
  'lock acquire') printf '%s\n' "$3" > "$FAKE_DIR/held"; printf 'acquired: %s ttl=86400s\n' "$3" ;;  # real shape: no holder=
  'lock release') if [ "${FAKE_FOREIGN:-0}" = 1 ]; then printf 'denied\n'; else rm -f "$FAKE_DIR/held"; printf 'released: %s\n' "$3"; fi ;;
  'lock list') [ -f "$FAKE_DIR/held" ] && printf '{"name":"%s","holder":"seat-x","member":"ns/seat-x/s","state":"ACTIVE","mine":%s}\n' "$(cat "$FAKE_DIR/held")" "${FAKE_MINE:-true}" ;;
esac
exit 0
FLEET
chmod +x "$FAKE_DIR/fleet"
extract() { # <script> -> function text (_digest_lock_note + _digest_lock_release: the
             # release's loud-record path lives in the note helper, so both must cross)
  awk '
    /^_digest_lock_note\(\) \{/    { p = 1 }
    /^_digest_lock_release\(\) \{/ { p = 1 }
    p { print }
    p && /^}/ { p = 0 }
  ' "$1"
}
# The release reads the hub through _fleet_run_nolock (it closes this process's
# lifecycle-lock fds before exec). The extracted functions carry no such fds and the
# helper itself lives outside the extraction — without a passthrough here the list
# query inside run_state answers "command not found" and every case leaks for the
# wrong reason (pre-existing: the committed extraction never defined it either).
_fleet_run_nolock() { "$@"; }
extract "$REPO_ROOT/scripts/dispatch-hetero.sh" > "$T/new.fn"
[ -s "$T/new.fn" ] || { echo 'FAIL cannot extract _digest_lock_release' >&2; exit 1; }
# Pre-fix body: require the recorded holder (parsed from acquire output) to equal the hub holder.
node -e '
  const fs=require("fs"); let t=fs.readFileSync(process.argv[1],"utf8");
  const cur="  if [ \"$holder\" != \"mine:\" ] && { [ -z \"$DIGEST_LOCK_HOLDER\" ] || [ \"$holder\" != \"holder:$DIGEST_LOCK_HOLDER\" ]; }; then";
  const old="  if [ -z \"$DIGEST_LOCK_HOLDER\" ] || [ \"$holder\" != \"$DIGEST_LOCK_HOLDER\" ]; then";
  if (!t.includes(cur)) process.exit(1);
  fs.writeFileSync(process.argv[2], t.split(cur).join(old));
' "$T/new.fn" "$T/old.fn" || { echo 'FAIL cannot build pre-fix control' >&2; exit 1; }

run_state() { # <fn-file> <terminal state> -> 0 if lock gone at end
  local fn="$1" state="$2"
  rm -f "$FAKE_DIR/held" "$FAKE_DIR/calls"
  ( export AUTOPILOT_FLEET_BIN="$FAKE_DIR/fleet"
    . "$fn"
    DIGEST_LOCK_NAME=""; DIGEST_LOCK_HOLDER=""
    out="$("$AUTOPILOT_FLEET_BIN" lock acquire digest:TASK1 --ttl 86400)"
    DIGEST_LOCK_NAME="digest:TASK1"
    DIGEST_LOCK_HOLDER="${out#*holder=}"; [ "$DIGEST_LOCK_HOLDER" != "$out" ] || DIGEST_LOCK_HOLDER=""
    [ -z "${FORCE_HOLDER:-}" ] || DIGEST_LOCK_HOLDER="$FORCE_HOLDER"
    cleanup() { _digest_lock_release; }
    trap cleanup EXIT
    case "$state" in
      escalated) exit 3 ;; needs_fix) exit 4 ;; red) exit 1 ;; precondition_failed) exit 2 ;;
      ok) exit 0 ;;
    esac ) 2>/dev/null || true
  [ ! -f "$FAKE_DIR/held" ]
}
for st in ok escalated needs_fix red precondition_failed; do
  run_state "$T/new.fn" "$st" || { echo "FAIL $st: lock leaked with the fix" >&2; exit 1; }
  grep -q '^lock release digest:TASK1' "$FAKE_DIR/calls" || { echo "FAIL $st: no release call" >&2; exit 1; }
  echo "PASS $st: digest lock released"
done
echo 'PASS release on ok/escalated/needs_fix/red/precondition_failed'
# Only our own lock: a row that says mine:false with no recorded holder must stay untouched.
FAKE_MINE=false run_state "$T/new.fn" escalated && { echo 'FAIL released a lock that is not ours' >&2; exit 1; }
grep -q '^lock release' "$FAKE_DIR/calls" && { echo 'FAIL release called for a foreign lock' >&2; exit 1; }
echo 'PASS foreign lock untouched'
# mine:false must win even when the hub holder equals our own seat (or the literal "mine").
FORCE_HOLDER=seat-x FAKE_MINE=false run_state "$T/new.fn" escalated && { echo 'FAIL released mine:false lock with matching holder' >&2; exit 1; }
grep -q '^lock release' "$FAKE_DIR/calls" && { echo 'FAIL release called for mine:false same-holder lock' >&2; exit 1; }
echo 'PASS mine:false with holder == own seat: not released'
# Negative control: pre-fix body leaks the lock in the real-shaped hub.
if run_state "$T/old.fn" escalated; then echo 'FAIL control: pre-fix body did not leak' >&2; exit 1; fi
echo 'control red: pre-fix release leaves the digest lock held'

# A digit *string* is not a time. Both lists carry expires_at "1750000000"
# (JSON string). Every other takeover condition holds: mine, this seat's
# member, and a dead manifest whose window covers take = epoch - 86400.
# The lane must not take the lock over and must not release it. The same
# row with a JSON number 1750000000 is still a time, and the takeover runs.
pin_fake_build_host
install_cli_sentinels
unset FLEET_SEAT FLEET_MEMBER FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_DISPATCH_DEPTH
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1
export AUTOPILOT_GROK_EFFORT_PROBE=0 WORKER_MOUNT_FORCE_MODE=no_root
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_USAGE=off DISPATCH_QUIET=1
EPOCH_SBX="$TEST_TMP/epoch-repo"
mkdir -p "$EPOCH_SBX"
git -C "$EPOCH_SBX" init -q -b develop
git -C "$EPOCH_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
printf 'make change\n' > "$TEST_TMP/epoch-prompt"
EPOCH_TASK=01MAK98NXTQAW988P73JN3EA7G
EPOCH_FAKE="$TEST_TMP/epoch-fleet"
mkdir -p "$EPOCH_FAKE"
cat > "$EPOCH_FAKE/fleet" <<'FLEET'
#!/usr/bin/env bash
state="$EPOCH_FAKE/locks"
me="ns/box/lane"
printf '%s %s\n' "$1" "${2:-}" >> "$EPOCH_FAKE/calls"
case "$1" in
  whoami) printf '{"address":"%s","member":"%s","courier":"box"}\n' "$me" "$me"; exit 0 ;;
esac
case "$1 $2" in
  'lock acquire')
    name="$3"
    if [ -s "$state" ] && awk -v n="$name" '$1 == n { found=1 } END { exit !found }' "$state"; then
      printf 'fleet lock: %s is held\n' "$name" >&2
      exit 1
    fi
    exp=$(( $(date +%s) + 86400 ))
    printf '%s %s %s %s\n' "$name" "$me" "$me" "$exp" >> "$state"
    printf 'acquired: %s ttl=86400s\n' "$name"
    ;;
  'lock release')
    name="$3"
    grep -v "^$name " "$state" > "$state.t" 2>/dev/null || true
    mv "$state.t" "$state"
    printf 'released: %s\n' "$name"
    ;;
  'lock list')
    [ -s "$state" ] || exit 0
    while read -r n h m e; do
      [ -n "$n" ] || continue
      [ -n "$m" ] || m="$h"
      if [ "${EPOCH_FORCE_STRING:-0}" = 1 ]; then
        printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":true,"expires_at":"%s"}\n' "$n" "$h" "$m" "$e"
      else
        case "$e" in
          *[!0-9]*) printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":true,"expires_at":"%s"}\n' "$n" "$h" "$m" "$e" ;;
          *) printf '{"name":"%s","holder":"%s","member":"%s","state":"ACTIVE","mine":true,"expires_at":%s}\n' "$n" "$h" "$m" "$e" ;;
        esac
      fi
    done < "$state"
    ;;
  *) exit 1 ;;
esac
exit 0
FLEET
chmod +x "$EPOCH_FAKE/fleet"
cat > "$TEST_TMP/epoch-runner.body" <<BODY
#!/usr/bin/env bash
sleep 1
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: commit"
node -e 'process.stdout.write(JSON.stringify({conversation_id:"f",duration_seconds:1,num_turns:1,response:"DONE",status:"SUCCESS",usage:{cache_read_tokens:0,input_tokens:1,output_tokens:1,thinking_tokens:0,total_tokens:2}}))'
BODY
chmod +x "$TEST_TMP/epoch-runner.body"
cat > "$TEST_TMP/epoch-runner" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--version" ]; then printf '1.1.10\n'; exit 0; fi
if [ "\${1:-}" = "models" ]; then printf 'gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n'; exit 0; fi
exec node "$REPO_ROOT/hooks/tests/lib/agy-stdin-adapter.js" "\${0}.body" "\$@"
STUB
chmod +x "$TEST_TMP/epoch-runner"
write_epoch_manifest() {
  local runs="$1"
  node -e '
    const fs = require("fs");
    const exp = 1750000000;
    const start = exp - 86400;
    fs.writeFileSync(process.argv[1], JSON.stringify({
      schema: 1, run_id: "dead-run", fleet_task: process.argv[2], pid: 2147483646,
      started_epoch: start, ended_epoch: start + 30,
      started_at: new Date(start * 1000).toISOString(),
      ended_at: new Date((start + 30) * 1000).toISOString(),
      final_status: "committed"
    }));
  ' "$runs/dead.manifest.json" "$EPOCH_TASK"
}
run_epoch_case() { # <string|number>
  local kind="$1"
  local runs="$TEST_TMP/runs-$kind"
  mkdir -p "$runs" "$TEST_TMP/locks-$kind"
  chmod 700 "$TEST_TMP/locks-$kind"
  printf '%s %s %s %s\n' "digest:$EPOCH_TASK" "ns/box/lane" "ns/box/lane" 1750000000 > "$EPOCH_FAKE/locks"
  : > "$EPOCH_FAKE/calls"
  write_epoch_manifest "$runs"
  if [ "$kind" = string ]; then export EPOCH_FORCE_STRING=1; else unset EPOCH_FORCE_STRING; fi
  ( cd "$EPOCH_SBX" && \
      AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks-$kind" \
      AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
      AUTOPILOT_FLEET_TASK="$EPOCH_TASK" \
      AUTOPILOT_FLEET_BIN="$EPOCH_FAKE/fleet" \
      EPOCH_FAKE="$EPOCH_FAKE" \
      EPOCH_FORCE_STRING="${EPOCH_FORCE_STRING:-}" \
      bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --branch "feat/epoch-$kind" \
        --prompt-file "$TEST_TMP/epoch-prompt" --runner agy --pin-reason test --agy-bin "$TEST_TMP/epoch-runner" \
        --ledger "$TEST_TMP/ledger-$kind.jsonl" --run-id "rk-$kind" --stage implement --timeout 60s )
}
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$TEST_TMP/ledger-string.jsonl" >/dev/null
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$TEST_TMP/ledger-number.jsonl" >/dev/null
run_epoch_case string >"$TEST_TMP/string.out" 2>"$TEST_TMP/string.err"
string_rc=$?
if [ "$string_rc" -eq 75 ] \
  && grep -q "^digest:$EPOCH_TASK " "$EPOCH_FAKE/locks" \
  && ! grep -q '^lock release' "$EPOCH_FAKE/calls"; then
  echo 'PASS digit-string expires_at: not taken over, lock not released'
else
  echo "FAIL digit-string expires_at: rc=$string_rc lock=$(cat "$EPOCH_FAKE/locks" 2>/dev/null) calls=$(cat "$EPOCH_FAKE/calls" 2>/dev/null)" >&2
  echo '--- stdout ---' >&2; cat "$TEST_TMP/string.out" >&2
  echo '--- stderr ---' >&2; cat "$TEST_TMP/string.err" >&2
  exit 1
fi
run_epoch_case number >"$TEST_TMP/number.out" 2>"$TEST_TMP/number.err"
number_rc=$?
if [ "$number_rc" -eq 0 ] \
  && ! grep -q "^digest:$EPOCH_TASK " "$EPOCH_FAKE/locks" \
  && grep -q '^lock release' "$EPOCH_FAKE/calls"; then
  echo 'PASS numeric expires_at: takeover unchanged'
else
  echo "FAIL numeric expires_at: rc=$number_rc lock=$(cat "$EPOCH_FAKE/locks" 2>/dev/null) calls=$(cat "$EPOCH_FAKE/calls" 2>/dev/null)" >&2
  echo '--- stdout ---' >&2; cat "$TEST_TMP/number.out" >&2
  echo '--- stderr ---' >&2; cat "$TEST_TMP/number.err" >&2
  exit 1
fi
finalize_test
