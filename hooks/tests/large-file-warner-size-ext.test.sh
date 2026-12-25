#!/usr/bin/env bash
# large-file-warner-size-ext.test.sh — the guard-stats row gains two content-free columns when the
# warner blocks or warns (單 01MAMBYYHVJHKS97K6BDK39DBR): size (bytes) and ext (lowercase, only
# [a-z0-9]{1,8} kept, anything else 'other', no extension 'none'). No path, filename or content in
# the row. Cases, in the work order's numbering:
#   5. large_file_block_logs_size_ext — a 3 MB .png is blocked, the row has size + ext=png and no
#      path or filename anywhere.
#   6. large_file_warn_logs_size_ext — same for a 600 KB .md warning.
#   7. strange extensions (non-ASCII, longer than 8 chars) are recorded as 'other'.
# Negative control (evidence-discipline §58): a run below both thresholds must stay 'allow' with NO
# size/ext columns — a check that fires everywhere is shown red before the green rows.
. "$(dirname "$0")/lib.sh"

HOOK="$HOOKS_DIR/large-file-warner.js"
STATS="$TEST_TMP/guard-stats.jsonl"
export AUTOPILOT_GUARD_STATS="$STATS"
export AUTOPILOT_HOOK_LARGE_FILE_WARNER=1
export AUTOPILOT_HOOK_LOG=off
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"

run_warner() { # run_warner <file> — feed a Read payload for <file> to the real hook
  printf '{"session_id":"lfs-sess","tool_name":"Read","tool_input":{"file_path":"%s"}}' "$1" \
    | HOME="$HOME" AUTOPILOT_GUARD_STATS="$STATS" AUTOPILOT_HOOK_LARGE_FILE_WARNER=1 AUTOPILOT_HOOK_LOG=off \
      node "$HOOK"
}

last_row() { tail -n 1 "$STATS"; }
rows() { [ -f "$STATS" ] && wc -l <"$STATS" || printf '0'; }

# row_lacks <row> <needle> <msg> — inverted assert_contains for the content-free claim.
row_lacks() { # <haystack> <needle> <msg>
  case "$1" in *"$2"*) fail "$3: found '$2' in the record" ;; *) assert_eq 0 0 "$3" ;; esac
}

# ── 5. large_file_block_logs_size_ext ────────────────────────────────────────
BIG="$TEST_TMP/big.png"; truncate -s 3145728 "$BIG"
OUT="$(run_warner "$BIG" 2>&1)"; RC_BLOCK=$?
assert_eq "$RC_BLOCK" 2 "block: exit 2"
assert_contains "$OUT" "BLOCKED:" "block: stderr still has the block notice"
assert_eq "$(rows)" 1 "block: exactly one stats row"
ROW="$(last_row)"
assert_contains "$ROW" '"result":"block"' "block: row is the block decision"
assert_contains "$ROW" '"size":3145728' "block: row carries the byte size"
assert_contains "$ROW" '"ext":"png"' "block: row carries ext=png"
row_lacks "$ROW" "big.png" "block: no filename in the record"
row_lacks "$ROW" "$TEST_TMP" "block: no path in the record"

# ── 6. large_file_warn_logs_size_ext ─────────────────────────────────────────
MD="$TEST_TMP/notes.md"; truncate -s 614400 "$MD"
OUT="$(run_warner "$MD" 2>&1)"; RC_WARN=$?
assert_eq "$RC_WARN" 0 "warn: exit 0"
assert_contains "$OUT" "WARNING:" "warn: stderr still has the advisory"
assert_eq "$(rows)" 2 "warn: a second stats row"
ROW="$(last_row)"
assert_contains "$ROW" '"result":"warn"' "warn: row is the warn decision"
assert_contains "$ROW" '"size":614400' "warn: row carries the byte size"
assert_contains "$ROW" '"ext":"md"' "warn: row carries ext=md"
row_lacks "$ROW" "notes.md" "warn: no filename in the record"
row_lacks "$ROW" "$TEST_TMP" "warn: no path in the record"

# ── 7. strange extensions -> other ───────────────────────────────────────────
CN="$TEST_TMP/報告.中文擴展名"; truncate -s 614400 "$CN"
run_warner "$CN" >/dev/null 2>&1
assert_contains "$(last_row)" '"ext":"other"' "non-ASCII extension is recorded as other"

LONG="$TEST_TMP/file.abcdefghi"; truncate -s 614400 "$LONG"
run_warner "$LONG" >/dev/null 2>&1
assert_contains "$(last_row)" '"ext":"other"' "extension longer than 8 chars is recorded as other"

# Boundary companions of the same rule: 8 alnum chars are kept; none is recorded as none.
OK8="$TEST_TMP/doc.12345678"; truncate -s 614400 "$OK8"
run_warner "$OK8" >/dev/null 2>&1
assert_contains "$(last_row)" '"ext":"12345678"' "8 alnum chars are kept verbatim"

NONE="$TEST_TMP/Makefile"; truncate -s 614400 "$NONE"
run_warner "$NONE" >/dev/null 2>&1
assert_contains "$(last_row)" '"ext":"none"' "no extension is recorded as none"

# ── negative control: an allow run must NOT gain size/ext ────────────────────
SMALL="$TEST_TMP/small.txt"; echo hi >"$SMALL"
run_warner "$SMALL" >/dev/null 2>&1
ROW="$(last_row)"
case "$ROW" in
  *"size"*|*"ext"*) fail "negative control: an allow row carries size/ext (red on broken)" ;;
  *) assert_eq 0 0 "negative control: an allow row has no size/ext columns" ;;
esac
assert_contains "$ROW" '"result":"allow"' "negative control: the small run is an allow row"

finalize_test
