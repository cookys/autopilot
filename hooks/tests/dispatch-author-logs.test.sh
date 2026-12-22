#!/usr/bin/env bash
# dispatch-author author logs: placed under <runs dir>/author-logs/, bounded to the newest 200
# own-named files (dispatch-author-log-XXXXXX) only when residue.tmp_prune is on (default off),
# never touching other files in that directory, and never adding temp files under /tmp.
. "$(dirname "$0")/lib.sh"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
# The login-copy expiry gate refuses a credential file without expiresAt; keep the fixture valid.
node -e 'const fs=require("fs"),p=process.argv[1],c=JSON.parse(fs.readFileSync(p,"utf8")); c.claudeAiOauth.expiresAt=Date.now()+7*24*3600*1000; fs.writeFileSync(p,JSON.stringify(c));' "$CLAUDE_CONFIG_DIR/.credentials.json"

SCRIPT="$REPO_ROOT/scripts/dispatch-author.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s\n' 'Return a short answer.' > "$PROMPT"
FAKE="$TEST_TMP/fake-engine"
cat > "$FAKE" <<'EOF'
#!/usr/bin/env bash
prompt=$(cat || true)
begin=$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')
end=$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')
if [ -n "$begin" ] && [ -n "$end" ]; then printf '%s\n%s\n%s\n' "$begin" "ok" "$end"; else printf 'ok\n'; fi
EOF
chmod +x "$FAKE"

RUNS="$TEST_TMP/runs"
LOGS="$RUNS/author-logs"
mkdir -p "$RUNS"
TMP_BEFORE="$(find /tmp -maxdepth 1 -printf '%f\n' 2>/dev/null | LC_ALL=C sort)"

# Seed 205 own-format logs with distinct old mtimes plus decoy files that must survive.
node - "$LOGS" <<'NODE'
const fs = require('fs'), path = require('path');
const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
const base = 1600000000;
for (let i = 1; i <= 205; i++) {
  const name = `dispatch-author-log-${String(i).padStart(6, '0')}`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, `old ${i}\n`);
  fs.utimesSync(p, base + i, base + i);
}
fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'other file\n');
fs.writeFileSync(path.join(dir, 'dispatch-author-log-abc'), 'short suffix\n');
fs.writeFileSync(path.join(dir, 'dispatch-author-log-ABCDEFG'), 'seven chars\n');
fs.mkdirSync(path.join(dir, 'dispatch-author-log-ABCDEF'), { recursive: true });
NODE

run_author() {
  # residue gate is per-phase explicit: never inherit the host's switch.
  local tmp_prune="${1:-}"
  env -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u AUTOPILOT_RESIDUE_TMP_PRUNE \
    ${tmp_prune:+AUTOPILOT_RESIDUE_TMP_PRUNE="$tmp_prune"} \
    WORKER_MOUNT_FORCE_MODE=no_root AUTOPILOT_DISPATCH_MANIFEST=0 \
    AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=10 \
    AUTOPILOT_AUTHOR_SAMPLE_S=1 \
    "$SCRIPT" --runner claude-native --model claude-fable-5 \
    --prompt-file "$PROMPT" --bin "$FAKE" --timeout 10s 2>/dev/null
}

# The decoys must survive every run, including the tmp_prune-on runs that
# actually delete own-format logs. Relaxing prune_author_logs' name rule to
# a mere prefix match would turn this red (it would delete the wrong-length
# files and/or the same-named directory).
assert_decoys_kept() {
  local when="$1"
  assert_file_exists "$LOGS/keep-me.txt" "$when: unrelated file in author-logs kept"
  assert_file_exists "$LOGS/dispatch-author-log-abc" "$when: short own-prefix name kept (not own format)"
  assert_file_exists "$LOGS/dispatch-author-log-ABCDEFG" "$when: over-long own-prefix name kept (not own format)"
  assert_file_exists "$LOGS/dispatch-author-log-ABCDEF" "$when: own-prefix directory kept"
}

# Default off (no residue config in the fake HOME, no env switch): 205 old + 1 new all kept.
OUT="$(run_author)"; EXIT=$?
assert_eq "0" "$EXIT" "fake author dispatch exits 0"
assert_contains "$OUT" '"status": "authored"' "fake author dispatch is authored"
RAW="$(printf '%s' "$OUT" | sed -n 's/.*"raw_log": "\([^"]*\)".*/\1/p' | head -n1)"
assert_file_exists "$RAW" "reported raw_log exists"
case "$RAW" in
  "$LOGS"/dispatch-author-log-??????) ;;
  *) fail "raw_log is not under the runs dir author-logs/ with the own naming format: $RAW" ;;
esac
assert_eq "$(find "$LOGS" -maxdepth 1 -type f -name 'dispatch-author-log-??????' | wc -l | tr -d ' ')" "206" "default off: 205 old logs + 1 new all kept"
for i in 000001 000002 000003 000004 000005 000006 000007 000205; do
  assert_file_exists "$LOGS/dispatch-author-log-$i" "default off keeps log $i"
done
assert_decoys_kept "default off"

# With residue.tmp_prune on: newest 200 kept, oldest own-format files deleted.
OUT2="$(run_author 1)"; EXIT2=$?
assert_eq "0" "$EXIT2" "second fake author dispatch exits 0"
assert_eq "$(find "$LOGS" -maxdepth 1 -type f -name 'dispatch-author-log-??????' | wc -l | tr -d ' ')" "200" "tmp_prune on: newest 200 kept"
for i in 000001 000002 000003 000004 000005 000006 000007; do
  assert_file_absent "$LOGS/dispatch-author-log-$i" "tmp_prune on deletes oldest log $i"
done
for i in 000008 000205; do
  assert_file_exists "$LOGS/dispatch-author-log-$i" "newer old log $i kept"
done
assert_decoys_kept "after first run_author 1"

# A third dispatch with tmp_prune on still keeps the count at 200 and deletes only the oldest own-format file.
OUT3="$(run_author 1)"; EXIT3=$?
assert_eq "0" "$EXIT3" "third fake author dispatch exits 0"
assert_eq "$(find "$LOGS" -maxdepth 1 -type f -name 'dispatch-author-log-??????' | wc -l | tr -d ' ')" "200" "count stays at 200 after another run"
assert_file_absent "$LOGS/dispatch-author-log-000008" "next oldest own-format log deleted on third run"
assert_decoys_kept "after second run_author 1"

TMP_AFTER="$(find /tmp -maxdepth 1 -printf '%f\n' 2>/dev/null | LC_ALL=C sort)"
NEW_TMP="$(comm -13 <(printf '%s\n' "$TMP_BEFORE") <(printf '%s\n' "$TMP_AFTER") | grep -E '^(dispatch-author|author-logs)' || true)"
assert_eq "" "$NEW_TMP" "no dispatch-author temp/log entries added under /tmp"

# Unset TMPDIR: lib/fast-tmp.sh points TMPDIR at <AUTOPILOT_FAST_ROOT>/tmp before the first mktemp,
# so the runs dir and RAW_LOG land on the fast scratch disk, never the root filesystem /tmp.
FAST_HOME="$TEST_TMP/fast-home"
FAST_ROOT="$TEST_TMP/fast-root-own"
mkdir -p "$FAST_HOME" "$FAST_ROOT"; chmod 700 "$FAST_HOME" "$FAST_ROOT"
OUT_FAST="$(env -u TMPDIR -u XDG_RUNTIME_DIR -u AUTOPILOT_DISPATCH_RUNS_DIR \
  -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u AUTOPILOT_RESIDUE_TMP_PRUNE \
  HOME="$FAST_HOME" AUTOPILOT_FAST_ROOT="$FAST_ROOT" \
  WORKER_MOUNT_FORCE_MODE=no_root AUTOPILOT_DISPATCH_MANIFEST=0 DISPATCH_QUIET=1 \
  AUTOPILOT_SETTLE_MS=10 AUTOPILOT_AUTHOR_SAMPLE_S=1 \
  "$SCRIPT" --runner claude-native --model claude-fable-5 \
  --prompt-file "$PROMPT" --bin "$FAKE" --timeout 10s 2>/dev/null)"; EXIT_FAST=$?
assert_eq "0" "$EXIT_FAST" "unset TMPDIR author dispatch exits 0"
assert_contains "$OUT_FAST" '"status": "authored"' "unset TMPDIR author dispatch is authored"
RAW_FAST="$(printf '%s' "$OUT_FAST" | sed -n 's/.*"raw_log": "\([^"]*\)".*/\1/p' | head -n1)"
assert_file_exists "$RAW_FAST" "unset TMPDIR raw_log exists"
case "$RAW_FAST" in
  "$FAST_ROOT"/tmp/*) ;;
  *) fail "raw_log is not under <AUTOPILOT_FAST_ROOT>/tmp when TMPDIR is unset: $RAW_FAST" ;;
esac

finalize_test
