#!/usr/bin/env bash
# Tests for scripts/hetero-panel.sh

. "$(dirname "$0")/../hooks/tests/lib.sh"

SCRIPT="$REPO_ROOT/scripts/hetero-panel.sh"
BIN_DIR="$TEST_TMP/bin"
mkdir -p "$BIN_DIR"
unset CLAUDECODE

# Fake fleet CLI: handles `directory` (for dispatch-panel.js) and `upload` (for --upload)
cat > "$BIN_DIR/fleet" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  directory)
    echo '{"members":[{"namespace":"ns","courier":"courier-zulu-7","member":"lane-omega--seat99","host":"gpu-node-44"}]}'
    exit 0
    ;;
  upload)
    echo "blob://fake-sha256-$(basename "${2:-file}")"
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
EOF
chmod +x "$BIN_DIR/fleet"

# Fake author-cmd: emits distinct deterministic answers with 🔴 markers
cat > "$BIN_DIR/fake-author.sh" <<'EOF'
#!/usr/bin/env bash
MODEL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    *) shift ;;
  esac
done
cat <<OUT
Verdict: NEEDS-WORK
🔴 Critical: finding one from $MODEL
🔴 Critical: finding two from $MODEL
🟡 Minor: minor note
OUT
EOF
chmod +x "$BIN_DIR/fake-author.sh"

export PATH="$BIN_DIR:$PATH"
export AUTOPILOT_FLEET_BIN="$BIN_DIR/fleet"

# 1. Two fake seats (--astra) produce two receipts with correct sha16 and Critical counts
PROMPT_OK="$TEST_TMP/prompt-ok.md"
cat > "$PROMPT_OK" <<'EOF'
Please review this design for correctness and edge cases.
EOF

OUT_1="$TEST_TMP/out1"
OUT_STDOUT="$("$SCRIPT" "$PROMPT_OK" --astra --out-dir "$OUT_1" --run-id "run1" --author-cmd "$BIN_DIR/fake-author.sh")"
RC_1=$?
assert_eq "$RC_1" "0" "two-seat run exits 0"
assert_contains "$OUT_STDOUT" "critical=2" "summary line reports 2 critical findings"
assert_contains "$OUT_STDOUT" "$OUT_1/receipts/run1/" "receipt path printed"

RECEIPT_COUNT="$(find "$OUT_1/receipts/run1" -maxdepth 1 -name '*.md' | wc -l | tr -d ' ')"
assert_eq "$RECEIPT_COUNT" "2" "two receipt markdown files created"

for md in "$OUT_1/receipts/run1"/*.md; do
  sha_file="${md}.sha256"
  assert_file_exists "$sha_file" "sha256 file exists for $md"
  expected_sha16="$(sha256sum "$md" | awk '{print substr($1, 1, 16)}')"
  actual_sha16="$(tr -d '[:space:]' < "$sha_file")"
  assert_eq "$actual_sha16" "$expected_sha16" "sha16 matches receipt content"
done

# 2. Leak-guard hit exits 4 and writes no receipts
PROMPT_LEAK="$TEST_TMP/prompt-leak.md"
cat > "$PROMPT_LEAK" <<'EOF'
Please check courier-zulu-7 on gpu-node-44.
EOF

OUT_2="$TEST_TMP/out2"
set +e
"$SCRIPT" "$PROMPT_LEAK" --out-dir "$OUT_2" --run-id "run2" --author-cmd "$BIN_DIR/fake-author.sh" >/dev/null 2>&1
RC_2=$?
set -e
assert_eq "$RC_2" "4" "leak-guard hit propagates exit 4"
assert_file_absent "$OUT_2/receipts/run2" "no receipts written on exit 4"

# 3. --upload with fake fleet prints blob refs
OUT_3="$TEST_TMP/out3"
OUT_UPLOAD="$("$SCRIPT" "$PROMPT_OK" --astra --upload --out-dir "$OUT_3" --run-id "run3" --author-cmd "$BIN_DIR/fake-author.sh")"
RC_3=$?
assert_eq "$RC_3" "0" "--upload run exits 0"
assert_contains "$OUT_UPLOAD" "blob://fake-sha256-" "blob ref printed on --upload"

# 4. --trio and --astra together is a usage error
set +e
"$SCRIPT" "$PROMPT_OK" --trio --astra --out-dir "$TEST_TMP/out-trio-astra" --author-cmd "$BIN_DIR/fake-author.sh" >/dev/null 2>&1
RC_TRIO_ASTRA=$?
set -e
assert_eq "$RC_TRIO_ASTRA" "2" "--trio with --astra exits 2"

# 5. trio seat names ignore HOME and reviewer routing overrides
RESOLVE="$REPO_ROOT/scripts/resolve-dispatch.sh"
trio_seat_names() {
  HOME="$1" MODEL_ROUTING_CONFIG_OVERRIDE="$2" AUTOPILOT_ROUTING_TABLE_PATH="${3:-}" \
    bash "$RESOLVE" --role trio | awk '{print $1}'
}
HOME_EMPTY="$TEST_TMP/home-empty"
HOME_OVR="$TEST_TMP/home-override"
CFG_EMPTY="$TEST_TMP/routing-empty.md"
CFG_OVR="$TEST_TMP/routing-override.md"
mkdir -p "$HOME_EMPTY" "$HOME_OVR/.claude"
: > "$CFG_EMPTY"
printf '| reviewer | some-other-model | plan |\n' > "$CFG_OVR"
NAMES_EMPTY="$(trio_seat_names "$HOME_EMPTY" "$CFG_EMPTY")"
NAMES_OVR="$(trio_seat_names "$HOME_OVR" "$CFG_OVR")"
assert_eq "$NAMES_EMPTY" "$NAMES_OVR" "trio seat names byte-identical across HOME and reviewer override"
assert_eq "$NAMES_EMPTY" "$(printf '%s\n' claude-native:claude-fable-5-2 codex:gpt-6.3-astra agy:gemini-4-neon-high)" "trio seat names are fable, astra, neon"

# Negative control: drop one seat in a temp table; the same assert_eq goes red.
BROKEN_TABLE="$TEST_TMP/routing-table-broken.json"
node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
j.trio.pop();
fs.writeFileSync(process.argv[2], JSON.stringify(j));
' "$REPO_ROOT/scripts/lib/routing-table.json" "$BROKEN_TABLE"
NAMES_BROKEN="$(trio_seat_names "$HOME_EMPTY" "$CFG_EMPTY" "$BROKEN_TABLE" 2>/dev/null || true)"
assert_eq "$NAMES_BROKEN" "" "a broken trio table prints no seats at all (no partial panel)"
(
  assert_eq "$NAMES_BROKEN" "$NAMES_EMPTY" "trio seat names byte-identical across HOME and reviewer override"
  [[ ${#__TEST_FAIL_MSGS[@]} -gt 0 ]]
) >/dev/null 2>&1
assert_eq "$?" "0" "negative control: same assertion goes red on a broken trio table"

# 6. Missing codex and agy still prints all three seats
NO_ENGINE_BIN="$TEST_TMP/path-no-engines"
mkdir -p "$NO_ENGINE_BIN"
if [[ -x /usr/bin/node ]]; then
  ln -s /usr/bin/node "$NO_ENGINE_BIN/node"
else
  ln -s "$(command -v node)" "$NO_ENGINE_BIN/node"
fi
TRIO_NO_BIN="$(PATH="$NO_ENGINE_BIN:/usr/bin:/bin" bash "$RESOLVE" --role trio)"
TRIO_NO_BIN_NAMES="$(printf '%s\n' "$TRIO_NO_BIN" | awk '{print $1}')"
assert_eq "$TRIO_NO_BIN_NAMES" "$NAMES_EMPTY" "missing codex and agy still prints three seats"
FALSE_COUNT="$(printf '%s\n' "$TRIO_NO_BIN" | grep -c 'available:false' || true)"
assert_eq "$FALSE_COUNT" "2" "codex and agy seats marked available:false"

# 7. When all engines fail, keep each engine's stderr tail (max 200 lines) and rc in OUT_DIR,
#    and print final stderr notice; TMP_WORK is still cleaned up.
cat > "$BIN_DIR/fake-author-fail.sh" <<'EOF'
#!/usr/bin/env bash
RUNNER=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runner) RUNNER="$2"; shift 2 ;;
    *) shift ;;
  esac
done
case "$RUNNER" in
  claude-native)
    for i in $(seq 1 250); do
      printf 'claude-err-line-%d\n' "$i" >&2
    done
    exit 11
    ;;
  codex)
    printf 'codex-err-1\ncodex-err-fatal\n' >&2
    exit 23
    ;;
  agy)
    printf 'agy-err-1\nagy-err-quota\n' >&2
    exit 37
    ;;
  *)
    printf 'unknown-runner-err\n' >&2
    exit 99
    ;;
esac
EOF
chmod +x "$BIN_DIR/fake-author-fail.sh"

OUT_FAIL="$TEST_TMP/out-all-fail"
TMP_FAIL="$TEST_TMP/tmp-all-fail"
ERR_FAIL="$TEST_TMP/all-fail.stderr"
mkdir -p "$TMP_FAIL"
set +e
XDG_RUNTIME_DIR="" TMPDIR="$TMP_FAIL" "$SCRIPT" "$PROMPT_OK" --trio --out-dir "$OUT_FAIL" --run-id "run-fail" --author-cmd "$BIN_DIR/fake-author-fail.sh" >/dev/null 2>"$ERR_FAIL"
RC_FAIL=$?
set -e
assert_eq "$RC_FAIL" "0" "all-failed run still exits 0 after panel.json"
ERR_FAIL_LAST="$(tail -n 1 "$ERR_FAIL")"
assert_eq "$ERR_FAIL_LAST" "hetero-panel: all engines failed; stderr kept in $OUT_FAIL" "all-failed stderr last line reports kept OUT_DIR"

CLAUDE_ENG="claude-native_claude-fable-5-2"
CODEX_ENG="codex_gpt-6.3-astra"
AGY_ENG="agy_gemini-4-neon-high"

assert_file_exists "$OUT_FAIL/${CLAUDE_ENG}.rc" "claude rc file kept in OUT_DIR"
assert_file_exists "$OUT_FAIL/${CODEX_ENG}.rc" "codex rc file kept in OUT_DIR"
assert_file_exists "$OUT_FAIL/${AGY_ENG}.rc" "agy rc file kept in OUT_DIR"
assert_eq "$(tr -d '[:space:]' < "$OUT_FAIL/${CLAUDE_ENG}.rc" 2>/dev/null || true)" "11" "claude rc is 11"
assert_eq "$(tr -d '[:space:]' < "$OUT_FAIL/${CODEX_ENG}.rc" 2>/dev/null || true)" "23" "codex rc is 23"
assert_eq "$(tr -d '[:space:]' < "$OUT_FAIL/${AGY_ENG}.rc" 2>/dev/null || true)" "37" "agy rc is 37"

assert_file_exists "$OUT_FAIL/${CLAUDE_ENG}.stderr.txt" "claude stderr file kept in OUT_DIR"
assert_file_exists "$OUT_FAIL/${CODEX_ENG}.stderr.txt" "codex stderr file kept in OUT_DIR"
assert_file_exists "$OUT_FAIL/${AGY_ENG}.stderr.txt" "agy stderr file kept in OUT_DIR"

CLAUDE_STDERR_LINES="$(wc -l < "$OUT_FAIL/${CLAUDE_ENG}.stderr.txt" 2>/dev/null | tr -d ' ' || true)"
assert_eq "$CLAUDE_STDERR_LINES" "200" "claude stderr truncated to tail 200 lines"
CLAUDE_STDERR_BODY="$(cat "$OUT_FAIL/${CLAUDE_ENG}.stderr.txt" 2>/dev/null || true)"
assert_contains "$CLAUDE_STDERR_BODY" "claude-err-line-51" "claude stderr tail starts at line 51"
assert_contains "$CLAUDE_STDERR_BODY" "claude-err-line-250" "claude stderr tail includes line 250"
assert_not_contains "$CLAUDE_STDERR_BODY" "claude-err-line-50" "claude stderr tail omits line 50"
assert_contains "$(cat "$OUT_FAIL/${CODEX_ENG}.stderr.txt" 2>/dev/null || true)" "codex-err-fatal" "codex stderr content preserved"
assert_contains "$(cat "$OUT_FAIL/${AGY_ENG}.stderr.txt" 2>/dev/null || true)" "agy-err-quota" "agy stderr content preserved"

LEFTOVER_TMP_FAIL="$(find "$TMP_FAIL" -maxdepth 1 -name 'hetero-panel.*' | wc -l | tr -d ' ')"
assert_eq "$LEFTOVER_TMP_FAIL" "0" "TMP_WORK cleaned up after all-failed run"

# 8. When at least one engine succeeds, behavior is unchanged and TMP_WORK is cleaned up
cat > "$BIN_DIR/fake-author-partial.sh" <<'EOF'
#!/usr/bin/env bash
RUNNER=""
MODEL=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --runner) RUNNER="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [[ "$RUNNER" == "codex" ]]; then
  printf 'codex-partial-err\n' >&2
  exit 19
fi
cat <<OUT
Verdict: PASS
🟡 Minor: ok from $MODEL
OUT
EOF
chmod +x "$BIN_DIR/fake-author-partial.sh"

OUT_PARTIAL="$TEST_TMP/out-partial"
TMP_PARTIAL="$TEST_TMP/tmp-partial"
ERR_PARTIAL="$TEST_TMP/partial.stderr"
mkdir -p "$TMP_PARTIAL"
OUT_PARTIAL_STDOUT="$(XDG_RUNTIME_DIR="" TMPDIR="$TMP_PARTIAL" "$SCRIPT" "$PROMPT_OK" --trio --out-dir "$OUT_PARTIAL" --run-id "run-partial" --author-cmd "$BIN_DIR/fake-author-partial.sh" 2>"$ERR_PARTIAL")"
RC_PARTIAL=$?
assert_eq "$RC_PARTIAL" "0" "partial-success run exits 0"
assert_contains "$OUT_PARTIAL_STDOUT" "$OUT_PARTIAL/receipts/run-partial/${CLAUDE_ENG}.md" "succeeded claude receipt printed"
assert_contains "$OUT_PARTIAL_STDOUT" "$OUT_PARTIAL/receipts/run-partial/${AGY_ENG}.md" "succeeded agy receipt printed"
assert_not_contains "$(cat "$ERR_PARTIAL")" "all engines failed" "partial success does not print all-engines-failed notice"
PARTIAL_EXTRA_FILES="$(find "$OUT_PARTIAL" -maxdepth 1 \( -name '*.stderr.txt' -o -name '*.rc' \) | wc -l | tr -d ' ')"
assert_eq "$PARTIAL_EXTRA_FILES" "0" "partial success leaves no stderr.txt or rc files in OUT_DIR"
LEFTOVER_TMP_PARTIAL="$(find "$TMP_PARTIAL" -maxdepth 1 -name 'hetero-panel.*' | wc -l | tr -d ' ')"
assert_eq "$LEFTOVER_TMP_PARTIAL" "0" "TMP_WORK cleaned up after partial-success run"

# Helper: octal mode of a path without following symlinks
file_mode_octal() {
  node -e 'console.log((require("fs").lstatSync(process.argv[1]).mode & 0o777).toString(8))' "$1"
}

# Helper: stub dispatch-panel.js harness running the real scripts/hetero-panel.sh via symlink
STUB_SCRIPTS="$TEST_TMP/stub-scripts"
mkdir -p "$STUB_SCRIPTS"
ln -s "$REPO_ROOT/scripts/hetero-panel.sh" "$STUB_SCRIPTS/hetero-panel.sh"
ln -s "$REPO_ROOT/scripts/resolve-dispatch.sh" "$STUB_SCRIPTS/resolve-dispatch.sh"
ln -s "$REPO_ROOT/scripts/lib" "$STUB_SCRIPTS/lib"
cat > "$STUB_SCRIPTS/dispatch-panel.js" <<'EOF'
#!/usr/bin/env node
'use strict';
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const idx = argv.indexOf('--out-dir');
if (idx < 0 || !argv[idx + 1]) process.exit(2);
const outDir = argv[idx + 1];
fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
fs.copyFileSync(process.env.STUB_PANEL_JSON_SRC, path.join(outDir, 'panel.json'));
EOF
chmod +x "$STUB_SCRIPTS/dispatch-panel.js"

# 9. [diagnostic-overwrite] Reusing OUT_DIR must not follow symlinks or keep permissive modes
OUT_REUSE="$TEST_TMP/out-reuse"
mkdir -p "$OUT_REUSE"
VICTIM_RC="$TEST_TMP/victim-rc.txt"
VICTIM_STDERR="$TEST_TMP/victim-stderr.txt"
printf 'victim-rc-intact\n' > "$VICTIM_RC"
printf 'victim-stderr-intact\n' > "$VICTIM_STDERR"
chmod 0644 "$VICTIM_RC" "$VICTIM_STDERR"
ln -s "$VICTIM_RC" "$OUT_REUSE/${AGY_ENG}.rc"
ln -s "$VICTIM_STDERR" "$OUT_REUSE/${AGY_ENG}.stderr.txt"
printf 'stale-rc\n' > "$OUT_REUSE/${CODEX_ENG}.rc"
printf 'stale-stderr\n' > "$OUT_REUSE/${CODEX_ENG}.stderr.txt"
chmod 0644 "$OUT_REUSE/${CODEX_ENG}.rc" "$OUT_REUSE/${CODEX_ENG}.stderr.txt"

set +e
"$SCRIPT" "$PROMPT_OK" --trio --out-dir "$OUT_REUSE" --run-id "run-reuse" --author-cmd "$BIN_DIR/fake-author-fail.sh" >/dev/null 2>"$TEST_TMP/reuse.stderr"
RC_REUSE=$?
set -e
assert_eq "$RC_REUSE" "0" "reused OUT_DIR all-failed run exits 0"
assert_eq "$(cat "$VICTIM_RC")" "victim-rc-intact" "symlink target for .rc is not overwritten"
assert_eq "$(cat "$VICTIM_STDERR")" "victim-stderr-intact" "symlink target for .stderr.txt is not overwritten"
if [[ -L "$OUT_REUSE/${AGY_ENG}.rc" ]]; then AGY_RC_LINK=1; else AGY_RC_LINK=0; fi
if [[ -L "$OUT_REUSE/${AGY_ENG}.stderr.txt" ]]; then AGY_ERR_LINK=1; else AGY_ERR_LINK=0; fi
assert_eq "$AGY_RC_LINK" "0" ".rc symlink replaced with regular file"
assert_eq "$AGY_ERR_LINK" "0" ".stderr.txt symlink replaced with regular file"
assert_eq "$(file_mode_octal "$OUT_REUSE/${AGY_ENG}.rc")" "600" "replaced .rc has mode 0600"
assert_eq "$(file_mode_octal "$OUT_REUSE/${AGY_ENG}.stderr.txt")" "600" "replaced .stderr.txt has mode 0600"
assert_eq "$(file_mode_octal "$OUT_REUSE/${CODEX_ENG}.rc")" "600" "pre-existing 0644 .rc replaced with mode 0600"
assert_eq "$(file_mode_octal "$OUT_REUSE/${CODEX_ENG}.stderr.txt")" "600" "pre-existing 0644 .stderr.txt replaced with mode 0600"
assert_eq "$(tr -d '[:space:]' < "$OUT_REUSE/${AGY_ENG}.rc")" "37" "replaced agy .rc has value 37"
assert_contains "$(cat "$OUT_REUSE/${CODEX_ENG}.stderr.txt")" "codex-err-fatal" "replaced codex .stderr.txt has new stderr"

# 10. [nonnumeric-rc] Timeout (rc: null) and launch failure (missing rc) write numeric dispatcher codes,
#     while numeric rc (including 0) is preserved.
cat > "$BIN_DIR/fake-author-hang.sh" <<'EOF'
#!/usr/bin/env bash
printf 'hanging-seat-stderr\n' >&2
sleep 10
EOF
chmod +x "$BIN_DIR/fake-author-hang.sh"

OUT_TIMEOUT="$TEST_TMP/out-timeout"
set +e
"$SCRIPT" "$PROMPT_OK" --trio --timeout 1s --out-dir "$OUT_TIMEOUT" --run-id "run-timeout" --author-cmd "$BIN_DIR/fake-author-hang.sh" >/dev/null 2>"$TEST_TMP/timeout.stderr"
RC_TIMEOUT=$?
set -e
assert_eq "$RC_TIMEOUT" "0" "all-timeout run exits 0"
assert_eq "$(tr -d '[:space:]' < "$OUT_TIMEOUT/${CLAUDE_ENG}.rc")" "124" "timed-out claude seat writes numeric rc 124"
assert_eq "$(tr -d '[:space:]' < "$OUT_TIMEOUT/${CODEX_ENG}.rc")" "124" "timed-out codex seat writes numeric rc 124"
assert_eq "$(tr -d '[:space:]' < "$OUT_TIMEOUT/${AGY_ENG}.rc")" "124" "timed-out agy seat writes numeric rc 124"

PANEL_NONNUMERIC="$TEST_TMP/panel-nonnumeric.json"
cat > "$PANEL_NONNUMERIC" <<EOF
{
  "schema": "autopilot.panel/1",
  "complete": false,
  "seats": [
    { "seat": "claude-native:claude-fable-5-2", "status": "timeout", "rc": null, "out_path": null, "bytes": 0 },
    { "seat": "codex:gpt-6.3-astra", "status": "launch_failed", "out_path": null, "bytes": 0 },
    { "seat": "agy:gemini-4-neon-high", "status": "failed", "rc": 0, "out_path": null, "bytes": 0 }
  ]
}
EOF
OUT_NONNUMERIC="$TEST_TMP/out-nonnumeric"
set +e
STUB_PANEL_JSON_SRC="$PANEL_NONNUMERIC" "$STUB_SCRIPTS/hetero-panel.sh" "$PROMPT_OK" --trio --out-dir "$OUT_NONNUMERIC" --run-id "run-nonnumeric" >/dev/null 2>"$TEST_TMP/nonnumeric.stderr"
RC_NONNUMERIC=$?
set -e
assert_eq "$RC_NONNUMERIC" "0" "stub nonnumeric-rc panel exits 0"
assert_eq "$(tr -d '[:space:]' < "$OUT_NONNUMERIC/${CLAUDE_ENG}.rc")" "124" "stub timeout rc:null maps to numeric 124"
assert_eq "$(tr -d '[:space:]' < "$OUT_NONNUMERIC/${CODEX_ENG}.rc")" "125" "stub launch_failed missing rc maps to numeric 125"
assert_eq "$(tr -d '[:space:]' < "$OUT_NONNUMERIC/${AGY_ENG}.rc")" "0" "stub numeric rc 0 is preserved"

# 11. [stderr-fidelity] Genuinely empty stderr stays empty (no s.error fallback), and unreadable/missing
#     recorded stderr_path surfaces a read failure before claiming diagnostics were kept.
PANEL_EMPTY_STDERR="$TEST_TMP/panel-empty-stderr.json"
cat > "$PANEL_EMPTY_STDERR" <<EOF
{
  "schema": "autopilot.panel/1",
  "complete": true,
  "seats": [
    { "seat": "claude-native:claude-fable-5-2", "status": "failed", "rc": 11, "error": "panel-summary-must-not-become-stderr", "out_path": null, "bytes": 0 },
    { "seat": "codex:gpt-6.3-astra", "status": "failed", "rc": 23, "stderr_path": null, "error": "another-panel-summary", "out_path": null, "bytes": 0 }
  ]
}
EOF
OUT_EMPTY_STDERR="$TEST_TMP/out-empty-stderr"
ERR_EMPTY_STDERR="$TEST_TMP/empty-stderr.stderr"
set +e
STUB_PANEL_JSON_SRC="$PANEL_EMPTY_STDERR" "$STUB_SCRIPTS/hetero-panel.sh" "$PROMPT_OK" --trio --out-dir "$OUT_EMPTY_STDERR" --run-id "run-empty-stderr" >/dev/null 2>"$ERR_EMPTY_STDERR"
RC_EMPTY_STDERR=$?
set -e
assert_eq "$RC_EMPTY_STDERR" "0" "genuinely empty stderr run exits 0"
assert_eq "$(wc -c < "$OUT_EMPTY_STDERR/${CLAUDE_ENG}.stderr.txt" | tr -d ' ')" "0" "seat without stderr_path writes empty stderr artifact instead of s.error"
assert_eq "$(wc -c < "$OUT_EMPTY_STDERR/${CODEX_ENG}.stderr.txt" | tr -d ' ')" "0" "seat with null stderr_path writes empty stderr artifact instead of s.error"

UNREADABLE_STDERR="$TEST_TMP/unreadable-dir.stderr"
READABLE_STDERR="$TEST_TMP/readable.stderr"
MISSING_STDERR="$TEST_TMP/missing.stderr"
mkdir -p "$UNREADABLE_STDERR"
printf 'readable-agy-err\n' > "$READABLE_STDERR"
chmod 0600 "$READABLE_STDERR"

PANEL_UNREADABLE="$TEST_TMP/panel-unreadable.json"
cat > "$PANEL_UNREADABLE" <<EOF
{
  "schema": "autopilot.panel/1",
  "complete": true,
  "seats": [
    { "seat": "claude-native:claude-fable-5-2", "status": "failed", "rc": 11, "stderr_path": "$UNREADABLE_STDERR", "out_path": null, "bytes": 0 },
    { "seat": "codex:gpt-6.3-astra", "status": "failed", "rc": 23, "stderr_path": "$MISSING_STDERR", "out_path": null, "bytes": 0 },
    { "seat": "agy:gemini-4-neon-high", "status": "failed", "rc": 37, "stderr_path": "$READABLE_STDERR", "out_path": null, "bytes": 0 }
  ]
}
EOF
OUT_UNREADABLE="$TEST_TMP/out-unreadable"
ERR_UNREADABLE="$TEST_TMP/unreadable-run.stderr"
set +e
STUB_PANEL_JSON_SRC="$PANEL_UNREADABLE" "$STUB_SCRIPTS/hetero-panel.sh" "$PROMPT_OK" --trio --out-dir "$OUT_UNREADABLE" --run-id "run-unreadable" >/dev/null 2>"$ERR_UNREADABLE"
RC_UNREADABLE=$?
set -e
ERR_UNREADABLE_BODY="$(cat "$ERR_UNREADABLE")"
assert_neq "$RC_UNREADABLE" "0" "directory recorded stderr_path causes non-zero exit"
assert_contains "$ERR_UNREADABLE_BODY" "failed to read stderr" "directory recorded stderr_path reports read failure on stderr"
assert_not_contains "$ERR_UNREADABLE_BODY" "stderr kept in" "does not claim stderr kept when a recorded stderr path is a directory"
assert_file_absent "$OUT_UNREADABLE/${CLAUDE_ENG}.stderr.txt" "directory stderr_path does not silently create empty artifact"
assert_file_absent "$OUT_UNREADABLE/${CODEX_ENG}.stderr.txt" "missing stderr_path does not silently create empty artifact"
assert_contains "$(cat "$OUT_UNREADABLE/${AGY_ENG}.stderr.txt" 2>/dev/null || true)" "readable-agy-err" "other readable seat stderr is still kept"

# 12. [stderr-fifo-hang] A recorded stderr_path pointing at a writerless FIFO must fail fast
#     without blocking and still save later seats' diagnostics.
FIFO_STDERR="$TEST_TMP/writerless.fifo"
FIFO_LATER_STDERR="$TEST_TMP/fifo-later-seat.stderr"
mkfifo "$FIFO_STDERR"
printf 'later-seat-stderr-after-fifo\n' > "$FIFO_LATER_STDERR"
chmod 0600 "$FIFO_LATER_STDERR"

PANEL_FIFO="$TEST_TMP/panel-fifo.json"
cat > "$PANEL_FIFO" <<EOF
{
  "schema": "autopilot.panel/1",
  "complete": true,
  "seats": [
    { "seat": "claude-native:claude-fable-5-2", "status": "failed", "rc": 11, "stderr_path": "$FIFO_STDERR", "out_path": null, "bytes": 0 },
    { "seat": "agy:gemini-4-neon-high", "status": "failed", "rc": 37, "stderr_path": "$FIFO_LATER_STDERR", "out_path": null, "bytes": 0 }
  ]
}
EOF
OUT_FIFO="$TEST_TMP/out-fifo"
ERR_FIFO="$TEST_TMP/fifo-run.stderr"
set +e
STUB_PANEL_JSON_SRC="$PANEL_FIFO" timeout 5 "$STUB_SCRIPTS/hetero-panel.sh" "$PROMPT_OK" --trio --out-dir "$OUT_FIFO" --run-id "run-fifo" >/dev/null 2>"$ERR_FIFO"
RC_FIFO=$?
set -e
ERR_FIFO_BODY="$(cat "$ERR_FIFO")"
assert_eq "$RC_FIFO" "1" "FIFO stderr_path fails immediately with exit 1 instead of hanging (timeout=124)"
assert_contains "$ERR_FIFO_BODY" "failed to read stderr" "FIFO stderr_path reports read failure on stderr"
assert_contains "$ERR_FIFO_BODY" "not a regular file" "FIFO stderr_path is rejected as not a regular file"
assert_not_contains "$ERR_FIFO_BODY" "stderr kept in" "FIFO read failure does not claim stderr kept"
assert_file_absent "$OUT_FIFO/${CLAUDE_ENG}.stderr.txt" "FIFO stderr_path does not create a stderr artifact"
assert_contains "$(cat "$OUT_FIFO/${AGY_ENG}.stderr.txt" 2>/dev/null || true)" "later-seat-stderr-after-fifo" "later seat stderr is still saved after FIFO rejection"

# 13. [unowned-temp-unlink] If exclusive temp-file creation hits EEXIST, a pre-existing
#     entry owned by another actor must NOT be unlinked by the cleanup catch block.
PRELOAD_EEXIST="$TEST_TMP/collide-temp-preload.cjs"
cat > "$PRELOAD_EEXIST" <<'EOF'
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const outDir = process.env.TEST_COLLIDE_OUT_DIR;
const targetName = process.env.TEST_COLLIDE_BASENAME;
const recordFile = process.env.TEST_COLLIDE_RECORD;
const fixedHex = 'a1b2c3d4e5f6';
const origRandomBytes = crypto.randomBytes.bind(crypto);
crypto.randomBytes = function collideRandomBytes(size, cb) {
  if (size === 6 && !cb && outDir && targetName) {
    const colliding = path.join(outDir, `.${targetName}.tmp-${process.pid}-${fixedHex}`);
    if (!fs.existsSync(colliding)) {
      fs.writeFileSync(colliding, 'foreign-owner-sentinel\n', { mode: 0o600 });
      if (recordFile) fs.writeFileSync(recordFile, colliding, 'utf8');
    }
    return Buffer.from(fixedHex, 'hex');
  }
  return origRandomBytes(size, cb);
};
EOF

PANEL_EEXIST="$TEST_TMP/panel-eexist.json"
cat > "$PANEL_EEXIST" <<EOF
{
  "schema": "autopilot.panel/1",
  "complete": true,
  "seats": [
    { "seat": "claude-native:claude-fable-5-2", "status": "failed", "rc": 11, "out_path": null, "bytes": 0 }
  ]
}
EOF
OUT_EEXIST="$TEST_TMP/out-eexist"
ERR_EEXIST="$TEST_TMP/eexist-run.stderr"
COLLIDE_RECORD="$TEST_TMP/eexist-colliding-path.txt"
mkdir -p "$OUT_EEXIST"
set +e
STUB_PANEL_JSON_SRC="$PANEL_EEXIST" \
  TEST_COLLIDE_OUT_DIR="$OUT_EEXIST" \
  TEST_COLLIDE_BASENAME="${CLAUDE_ENG}.rc" \
  TEST_COLLIDE_RECORD="$COLLIDE_RECORD" \
  NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$PRELOAD_EEXIST" \
  "$STUB_SCRIPTS/hetero-panel.sh" "$PROMPT_OK" --trio --out-dir "$OUT_EEXIST" --run-id "run-eexist" >/dev/null 2>"$ERR_EEXIST"
RC_EEXIST=$?
set -e
COLLIDING_TMP="$(cat "$COLLIDE_RECORD" 2>/dev/null || true)"
assert_neq "$RC_EEXIST" "0" "EEXIST on exclusive temp create causes non-zero exit"
assert_neq "$COLLIDING_TMP" "" "preload recorded the pre-existing colliding temp path"
assert_contains "$(cat "$ERR_EEXIST")" "EEXIST" "EEXIST error is surfaced on stderr"
assert_file_exists "$COLLIDING_TMP" "pre-existing colliding temp file is NOT unlinked on EEXIST"
assert_eq "$(cat "$COLLIDING_TMP" 2>/dev/null || true)" "foreign-owner-sentinel" "pre-existing colliding temp file content remains intact"

# 01MAANREBRQW3A2VC299F3RWKS: Claude chair dry-run names the in-session route.
# Negative control: without --dry-run / in-session routing, this output has no route line.
OUT_DRY_CLAUDE="$TEST_TMP/out-dry-claude"
DRY_CLAUDE_STDOUT="$(CLAUDECODE=1 "$SCRIPT" "$PROMPT_OK" --dry-run --trio --out-dir "$OUT_DRY_CLAUDE" --run-id "run-dry-claude" --author-cmd "$BIN_DIR/fake-author.sh")"
RC_DRY_CLAUDE=$?
assert_eq "$RC_DRY_CLAUDE" "0" "claude chair --dry-run --trio exits 0"
assert_contains "$DRY_CLAUDE_STDOUT" "route=in-session-agent" "claude chair --dry-run --trio prints in-session route"

# Non-claude chair keeps the external runner (no in-session route line).
OUT_CLI_TRIO="$TEST_TMP/out-cli-trio"
CLI_TRIO_STDOUT="$("$SCRIPT" "$PROMPT_OK" --trio --out-dir "$OUT_CLI_TRIO" --run-id "run-cli-trio" --author-cmd "$BIN_DIR/fake-author.sh")"
RC_CLI_TRIO=$?
assert_eq "$RC_CLI_TRIO" "0" "non-claude chair --trio exits 0"
assert_not_contains "$CLI_TRIO_STDOUT" "route=in-session-agent" "non-claude chair does not print in-session route"
CLI_RECEIPT_COUNT="$(find "$OUT_CLI_TRIO/receipts/run-cli-trio" -maxdepth 1 -name '*.md' | wc -l | tr -d ' ')"
assert_eq "$CLI_RECEIPT_COUNT" "3" "non-claude chair --trio still writes three receipts via the external runner"

finalize_test
