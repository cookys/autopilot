# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# BL-0149: dispatch-author stamps the run manifest role from the caller (AUTOPILOT_DISPATCH_ROLE);
# plan review's seats are "plan-review", never "author". Unset or malformed falls back to "author".
. "$(dirname "$0")/lib.sh"

SCRIPT="${DISPATCH_AUTHOR_SCRIPT_OVERRIDE:-$REPO_ROOT/scripts/dispatch-author.sh}"
PROMPT="$TEST_TMP/prompt.txt"
printf '%s\n' 'Return a small JSON object.' > "$PROMPT"
FAKE="$TEST_TMP/fake"
printf '%s\n' '#!/usr/bin/env bash' 'cat >/dev/null 2>&1 || true' 'echo ok' 'exit 0' > "$FAKE"
chmod +x "$FAKE"

# manifest_role <run-id> [role env value; "-" = unset]
manifest_role() {
  local dir="$TEST_TMP/runs-$1"; mkdir -p "$dir"
  if [ "${2:--}" = "-" ]; then
    env -u AUTOPILOT_DISPATCH_ROLE AUTOPILOT_DISPATCH_RUNS_DIR="$dir" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=10 "$SCRIPT" --runner claude-native --model claude-fable-5 --prompt-file "$PROMPT" --bin "$FAKE" --timeout 10s --run-id "$1" >/dev/null 2>&1
  else
    AUTOPILOT_DISPATCH_ROLE="$2" AUTOPILOT_DISPATCH_RUNS_DIR="$dir" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=10 "$SCRIPT" --runner claude-native --model claude-fable-5 --prompt-file "$PROMPT" --bin "$FAKE" --timeout 10s --run-id "$1" >/dev/null 2>&1
  fi
  grep -o '"role": "[^"]*"' "$dir/$1.manifest.json" 2>/dev/null | head -1
}

assert_eq "$(manifest_role r1 plan-review)" '"role": "plan-review"' "caller role is stamped"
assert_eq "$(manifest_role r2 -)" '"role": "author"' "unset role defaults to author"
assert_eq "$(manifest_role r3 'bad"role')" '"role": "author"' "malformed role falls back to author"

# plan review stamps its seats (source pin, so the caller cannot silently lose the env)
assert_contains "$(cat "$REPO_ROOT/scripts/dispatch-plan-review.js")" "AUTOPILOT_DISPATCH_ROLE: 'plan-review'" "dispatch-plan-review passes the role"

# Freeze dispatch time and run the stub immediately to cover same-second finalization.
FIXED_BIN="$TEST_TMP/fixed-bin"
mkdir -p "$FIXED_BIN"
cat > "$FIXED_BIN/date" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  '-u +%Y-%m-%dT%H:%M:%SZ') printf '2026-11-21T00:00:00Z\n' ;;
  '+%s') printf '1795219200\n' ;;
  *) exec /usr/bin/date "$@" ;;
esac
EOF
chmod +x "$FIXED_BIN/date"
ZERO_DIR="$TEST_TMP/runs-zero-delay"
mkdir -p "$ZERO_DIR"
env -u AUTOPILOT_DISPATCH_ROLE PATH="$FIXED_BIN:$PATH" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$ZERO_DIR" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  "$SCRIPT" --runner claude-native --model claude-fable-5 --prompt-file "$PROMPT" \
  --bin "$FAKE" --timeout 10s --run-id author-zero-delay >/dev/null 2>&1
node - "$ZERO_DIR/author-zero-delay.manifest.json" <<'NODE'
const fs = require('fs');
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (!(Date.parse(m.ended_at) > Date.parse(m.started_at))) {
  throw new Error(`started_at ${m.started_at} must precede ended_at ${m.ended_at}`);
}
NODE
assert_eq "0" "$?" "zero-delay author manifest ends after it starts"

# BL-0486: the clamp branch derives ended_at from the clamped epoch via node
# (fixed YYYY-MM-DDTHH:mm:ssZ), never via `date -d`. The date stub pins the same
# second for start and end (forcing the clamp) and refuses -d outright.
FIXED_BIN_STRICT="$TEST_TMP/fixed-bin-strict"
mkdir -p "$FIXED_BIN_STRICT"
cat > "$FIXED_BIN_STRICT/date" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  '-u +%Y-%m-%dT%H:%M:%SZ') printf '2026-11-21T00:00:00Z\n' ;;
  '+%s') printf '1795219200\n' ;;
  *)
    # BL-0486 review: exact per-argument -d match, not " -d " inside "$*" —
    # `date -d "@$epoch" ...` puts -d first, where the old space-glob let it
    # fall through to /usr/bin/date and succeed on GNU.
    for a in "$@"; do
      if [ "$a" = "-d" ]; then
        echo "date: -d refused (BL-0486)" >&2
        exit 1
      fi
    done
    exec /usr/bin/date "$@"
    ;;
esac
EOF
chmod +x "$FIXED_BIN_STRICT/date"
ZERO_STRICT_DIR="$TEST_TMP/runs-zero-delay-strict"
mkdir -p "$ZERO_STRICT_DIR"
env -u AUTOPILOT_DISPATCH_ROLE PATH="$FIXED_BIN_STRICT:$PATH" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$ZERO_STRICT_DIR" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  "$SCRIPT" --runner claude-native --model claude-fable-5 --prompt-file "$PROMPT" \
  --bin "$FAKE" --timeout 10s --run-id author-zero-delay-strict >/dev/null 2>&1
node - "$ZERO_STRICT_DIR/author-zero-delay-strict.manifest.json" <<'NODE'
const fs = require('fs');
const m = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (m.ended_epoch !== m.started_epoch + 1) {
  throw new Error(`ended_epoch ${m.ended_epoch} must equal started_epoch ${m.started_epoch} + 1`);
}
if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(m.ended_at)) {
  throw new Error(`ended_at ${JSON.stringify(m.ended_at)} must match YYYY-MM-DDTHH:mm:ssZ`);
}
const expect = new Date((m.started_epoch + 1) * 1000).toISOString().replace(/\.000Z$/, 'Z');
if (m.ended_at !== expect) {
  throw new Error(`ended_at ${JSON.stringify(m.ended_at)} must be the UTC string of the clamped second (${expect})`);
}
NODE
assert_eq "0" "$?" "zero-delay strict: clamped ended_at derived by node, date -d refused"

# BL-0486 review (fixed-clock-mismatch): each frozen stub's UTC literal and epoch literal
# must represent the SAME instant (midnight UTC 2026-11-21). Two disagreeing clocks let
# the suite pass on inconsistent started_at / started_epoch fixture values.
for __stub_bin in "$FIXED_BIN" "$FIXED_BIN_STRICT"; do
  STUB_UTC="$("$__stub_bin/date" -u +%Y-%m-%dT%H:%M:%SZ)"
  STUB_EPOCH="$("$__stub_bin/date" +%s)"
  node - "$STUB_UTC" "$STUB_EPOCH" <<'NODE'
const [utc, epoch] = process.argv.slice(2);
if (Date.parse(utc) !== Number(epoch) * 1000) {
  throw new Error(`stub clock mismatch: ${utc} != epoch ${epoch}`);
}
NODE
  assert_eq "0" "$?" "stub $__stub_bin: UTC literal and epoch literal are the same instant"
done

# BL-0486 review (date-option-bypass negative control): an exact -d argument must be
# refused in ANY position — including first, where the old " -d " space-glob let
# `date -d "@$epoch" ...` fall through to /usr/bin/date and succeed on GNU.
"$FIXED_BIN_STRICT/date" -d "@1795219200" -u '+%Y-%m-%dT%H:%M:%SZ' >/dev/null 2>&1
assert_eq "1" "$?" "strict stub refuses -d as first argument (negative control)"
"$FIXED_BIN_STRICT/date" -u -d "@1795219200" '+%Y-%m-%dT%H:%M:%SZ' >/dev/null 2>&1
assert_eq "1" "$?" "strict stub refuses -d mid-arguments (negative control)"

finalize_test
