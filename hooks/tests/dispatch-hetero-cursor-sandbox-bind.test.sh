#!/usr/bin/env bash
# dispatch-hetero-cursor-sandbox-bind.test.sh — HOME masking for the four remote engines
# (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K): sandbox_setup puts a tmpfs over $HOME for
# codex|grok|agy|cursor, and each engine's login dir re-enters as a COPY under
# $SANDBOX_TMP/home bound writable at its real path — the real login dir is never bound
# (and never created): cursor (.config/cursor) and agy (.gemini) copy with cp -a, codex
# needs nothing (its managed home already lives under $SANDBOX_TMP), grok copies only the
# three named files. cc-shim keeps the old unmasked behavior (negative control, case 5).
# Extracts current_runner_name + sandbox_setup from the script and inspects SANDBOX_ARGV;
# no bwrap, no cursor CLI. HOME is a mktemp fake.
#   1. cursor + dir exists  -> --tmpfs $HOME; `--bind <scratch>/home/.config/cursor <real>`
#      (the COPY bound writable; the real dir never bound, the copy carries the contents)
#   2. codex  + dir exists  -> --tmpfs $HOME; no .config/cursor bind, no copy tree created
#   3. cursor + dir missing -> empty copy dir bound at the real path; setup still succeeds;
#      the real $HOME/.config is NOT created
#   4. agy: .gemini copy bind, never .config/cursor
#   5. cc-shim (negative control): no --tmpfs $HOME, no $SANDBOX_TMP/home copy tree
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

SCRIPT="$(cd "$(dirname "$0")/../.." && pwd)/scripts/dispatch-hetero.sh"
FNS="$TEST_TMP/fns.sh"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

# argv_for <runner-flag-var> <home>: prints SANDBOX_ARGV one word per line, and records the
# scratch dir sandbox_setup created (the copy binds source from under it) into
# $TEST_TMP/sandbox-tmp.txt. Read it with ST right after the call — every case here asserts
# setup succeeded first, so the record is always present when ST is read.
argv_for() {
  local flag="$1" home="$2" wt="$TEST_TMP/wt"
  mkdir -p "$wt"
  rm -f "$TEST_TMP/sandbox-tmp.txt"
  (
    export HOME="$home" WT="$wt" RUNNER_RESOLVED=1
    [ -n "$flag" ] && export "$flag=1"
    . "$FNS"
    sandbox_setup || { echo "SETUP_FAILED"; exit 0; }
    printf '%s\n' "$SANDBOX_TMP" > "$TEST_TMP/sandbox-tmp.txt"
    printf '%s\n' "${SANDBOX_ARGV[@]}"
  )
}
ST() { cat "$TEST_TMP/sandbox-tmp.txt" 2>/dev/null; }

H1="$TEST_TMP/home-present"; mkdir -p "$H1/.config/cursor" "$H1/.gemini"
printf 'cursor-probe\n' > "$H1/.config/cursor/probe.txt"
printf 'gemini-probe\n' > "$H1/.gemini/probe.txt"
H2="$TEST_TMP/home-missing"; mkdir -p "$H2"
# The mask tmpfs mounts the RESOLVED home; resolve the fakes the same way so the assertions
# compare against the exact argv strings.
H1="$(readlink -m -- "$H1")"; H2="$(readlink -m -- "$H2")"
CUR1="$H1/.config/cursor"

# ── 1. cursor + dir exists: masked home, the COPY bound writable at the real path ──
OUT="$(argv_for IS_CURSOR "$H1" | paste -sd' ')"
ST1="$(ST)"
assert_not_contains "$OUT" "SETUP_FAILED" "cursor: setup succeeded"
assert_contains "$OUT" "--tmpfs $H1" "cursor: \$HOME masked with a tmpfs"
assert_contains "$OUT" "--bind $ST1/home/.config/cursor $CUR1" "cursor: login dir re-enters as a COPY bound writable at the real path"
assert_not_contains "$OUT" "--bind $CUR1 $CUR1" "cursor: the REAL dir is never bound (that would undo the mask)"
assert_not_contains "$OUT" "--ro-bind $CUR1" "cursor: not bound read-only"
assert_not_contains "$OUT" ".gemini" "cursor: no .gemini bind"
assert_file_exists "$ST1/home/.config/cursor/probe.txt" "cursor: the copy carries the login dir contents"
assert_file_exists "$CUR1/probe.txt" "cursor: the real dir is untouched (copy, not move)"

# ── 2. codex + dir exists: masked home, nothing re-bound ──
OUT="$(argv_for IS_CODEX "$H1" | paste -sd' ')"
ST2="$(ST)"
assert_not_contains "$OUT" "SETUP_FAILED" "codex: setup succeeded"
assert_contains "$OUT" "--tmpfs $H1" "codex: \$HOME masked with a tmpfs"
assert_not_contains "$OUT" "$CUR1" "codex: .config/cursor not bound (real or copy)"
assert_file_absent "$ST2/home/.config" "codex: no login copy tree created (managed home lives under the scratch dir)"

# ── 3. cursor + dir missing: empty copy bound, real home never created ──
OUT="$(argv_for IS_CURSOR "$H2" | paste -sd' ')"
ST3="$(ST)"
assert_not_contains "$OUT" "SETUP_FAILED" "cursor, dir missing: setup still succeeds"
assert_contains "$OUT" "--tmpfs $H2" "cursor, dir missing: \$HOME still masked"
assert_contains "$OUT" "--bind $ST3/home/.config/cursor $H2/.config/cursor" "cursor, dir missing: empty copy dir bound at the real path"
assert_file_exists "$ST3/home/.config/cursor" "cursor, dir missing: the empty copy dir exists"
[ ! -e "$H2/.config" ] && ok=1 || ok=0
assert_eq "1" "$ok" "cursor, dir missing: setup did not create it under the real \$HOME"

# ── 4. agy: .gemini copy bind, never the cursor dir ──
OUT="$(argv_for "" "$H1" | paste -sd' ')"
ST4="$(ST)"
assert_not_contains "$OUT" "SETUP_FAILED" "agy: setup succeeded"
assert_contains "$OUT" "--tmpfs $H1" "agy: \$HOME masked with a tmpfs"
assert_contains "$OUT" "--bind $ST4/home/.gemini $H1/.gemini" "agy: .gemini re-enters as a COPY bound writable"
assert_file_exists "$ST4/home/.gemini/probe.txt" "agy: the copy carries the login dir contents"
assert_not_contains "$OUT" ".config/cursor" "agy: no cursor bind"

# ── 5. cc-shim negative control: the mask never fires ──
OUT="$(argv_for IS_CCSHIM "$H1" | paste -sd' ')"
ST5="$(ST)"
assert_not_contains "$OUT" "SETUP_FAILED" "cc-shim: setup succeeded (old behavior intact)"
assert_not_contains "$OUT" "--tmpfs $H1" "cc-shim: \$HOME NOT masked"
assert_file_absent "$ST5/home" "cc-shim: no copy tree under the scratch dir"

finalize_test