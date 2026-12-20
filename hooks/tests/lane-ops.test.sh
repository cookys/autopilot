# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# lane-ops.test.sh — unit tests for scripts/lane-ops.sh
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/lane-ops.sh"

# 1. --help and usage errors
bash "$SCRIPT" --help >/dev/null 2>&1
assert_eq "0" "$?" "--help exits 0"

bash "$SCRIPT" >/dev/null 2>&1
assert_eq "2" "$?" "no args exits 2"

bash "$SCRIPT" bogus >/dev/null 2>&1
assert_eq "2" "$?" "unknown subcommand exits 2"

# 2. land pass-through to land-branch.js
ERR="$(bash "$SCRIPT" land 2>&1 >/dev/null)" || true
bash "$SCRIPT" land >/dev/null 2>&1
assert_eq "2" "$?" "land with no args exits 2"
assert_contains "$ERR" "scripts/lane-ops.sh land --branch <ref> --review-json <file> --fleet-task <id> --body-file <file> --review-generation <n> [...]" "land usage line"

HELP="$(bash "$SCRIPT" --help 2>&1)"
assert_contains "$HELP" "scripts/lane-ops.sh land --branch <ref> --review-json <file> --fleet-task <id> --body-file <file> --review-generation <n> [...]" "help shows land usage"

STUB_LAND="$TEST_TMP/stub-land.js"
cat > "$STUB_LAND" <<'EOF'
const args = process.argv.slice(2);
const exitIdx = args.indexOf('--exit');
let code = 0;
if (exitIdx >= 0) {
  code = Number(args[exitIdx + 1]);
  args.splice(exitIdx, 2);
}
process.stdout.write(args.map((a) => JSON.stringify(a)).join('\n') + '\n');
process.exit(code);
EOF

OUT="$(LANE_OPS_LAND_SCRIPT="$STUB_LAND" bash "$SCRIPT" land --branch "my ref" --review-json /tmp/r.json 2>&1)"
assert_eq "0" "$?" "land delegates to LANE_OPS_LAND_SCRIPT"
assert_contains "$OUT" '"--branch"' "land passes --branch unchanged"
assert_contains "$OUT" '"my ref"' "land passes arg containing a space unchanged"
assert_contains "$OUT" '"--review-json"' "land passes --review-json unchanged"
assert_contains "$OUT" '"/tmp/r.json"' "land passes review-json path unchanged"

LANE_OPS_LAND_SCRIPT="$STUB_LAND" bash "$SCRIPT" land --exit 7 --branch "my ref" >/dev/null 2>&1
assert_eq "7" "$?" "land propagates exit code"

OUT="$(bash "$SCRIPT" land --branch x 2>/dev/null)" || true
bash "$SCRIPT" land --branch x >/dev/null 2>&1
assert_eq "2" "$?" "land --branch x reaches land-branch.js and exits 2"
assert_contains "$OUT" "usage" "land-branch.js stdout JSON contains usage"

# 3. dispatch argument validation and delegation
bash "$SCRIPT" dispatch r e m >/dev/null 2>&1
assert_eq "2" "$?" "dispatch with missing args exits 2"

bash "$SCRIPT" dispatch r "" m b base brief 10 >/dev/null 2>&1
assert_eq "2" "$?" "dispatch with empty arg exits 2"

STUB_DISPATCH="$TEST_TMP/stub-dispatch.sh"
cat > "$STUB_DISPATCH" <<'EOF'
#!/usr/bin/env bash
printf 'DISPATCH:%s\n' "$*"
EOF
chmod +x "$STUB_DISPATCH"

LOG_DIR="$TEST_TMP/logs"
mkdir -p "$LOG_DIR"
LANE_OPS_USE_SG=0 LANE_OPS_DISPATCH_BIN="$STUB_DISPATCH" LANE_OPS_LOG_DIR="$LOG_DIR" \
  bash "$SCRIPT" dispatch codex ep1 gpt-6.1 feat/x develop /tmp/brief.md 15
assert_eq "0" "$?" "dispatch delegates to dispatch-hetero"
LOG_FILE="$LOG_DIR/lane-ops-dispatch-feat_x.log"
assert_eq "1" "$([[ -f "$LOG_FILE" ]] && echo 1 || echo 0)" "dispatch writes log file"
LOG_CONTENT="$(cat "$LOG_FILE")"
assert_contains "$LOG_CONTENT" "--runner codex" "dispatch passes --runner"
assert_contains "$LOG_CONTENT" "--branch feat/x" "dispatch passes --branch"
assert_contains "$LOG_CONTENT" "--timeout-min 15" "dispatch passes --timeout-min"

# 4. wait argument validation, fake fleet watch, and bounded fallback
bash "$SCRIPT" wait >/dev/null 2>&1
assert_eq "2" "$?" "wait with no args exits 2"

FAKE_FLEET="$TEST_TMP/fake-fleet"
cat > "$FAKE_FLEET" <<'EOF'
#!/usr/bin/env bash
printf 'FLEET:%s\n' "$*"
EOF
chmod +x "$FAKE_FLEET"

OUT="$(FLEET_BIN="$FAKE_FLEET" LANE_OPS_FORCE_FLEET=1 bash "$SCRIPT" wait "$LOG_FILE" "DONE" 2>&1)"
assert_eq "0" "$?" "wait uses fleet watch when session active"
assert_contains "$OUT" "FLEET:watch --file $LOG_FILE --pattern DONE" "wait invokes fleet watch with file and pattern"

LANE_OPS_WAIT_SECONDS=0 bash "$SCRIPT" wait "$LOG_FILE" "DISPATCH:" >/dev/null 2>&1
assert_eq "0" "$?" "wait bounded fallback finds matching pattern"

# 5. audit subcommand with stubbed test path
STUB_AUDIT_DIR="$TEST_TMP/audits"
mkdir -p "$STUB_AUDIT_DIR"
for t in check-claude-md-inventory.test.sh test-suite-finalize-gate.test.sh check-config-docs.test.sh; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$STUB_AUDIT_DIR/$t"
  chmod +x "$STUB_AUDIT_DIR/$t"
done

OUT="$(LANE_OPS_AUDIT_DIR="$STUB_AUDIT_DIR" bash "$SCRIPT" audit 2>&1)"
assert_eq "0" "$?" "audit exits 0 when all 3 pass"
assert_contains "$OUT" "PASS check-claude-md-inventory.test.sh" "audit prints PASS for inventory"
assert_contains "$OUT" "PASS test-suite-finalize-gate.test.sh" "audit prints PASS for finalize-gate"
assert_contains "$OUT" "PASS check-config-docs.test.sh" "audit prints PASS for config-docs"

printf '#!/usr/bin/env bash\nexit 1\n' > "$STUB_AUDIT_DIR/check-config-docs.test.sh"
OUT="$(LANE_OPS_AUDIT_DIR="$STUB_AUDIT_DIR" bash "$SCRIPT" audit 2>&1)"
assert_eq "1" "$?" "audit exits 1 when one fails"
assert_contains "$OUT" "FAIL check-config-docs.test.sh" "audit prints FAIL for failing test"

finalize_test
