#!/usr/bin/env bash
# tmp-root-clean.test.sh — the temp-writing suites leave no residue in the temp roots.
#
# Three suites used to create fixtures straight in the /tmp root
# (/tmp/archive-clash-out.$$, /tmp/ap-tpl-*, /tmp/local-default-xdg.*): a failed
# run leaked them and a shared /tmp collected the litter. Each now builds under its
# own trap-cleaned sandbox ($TEST_TMP / ${TMPDIR:-/tmp} with a chained EXIT trap).
# This suite runs each of them under a fresh TMPDIR root and asserts that neither
# that root (no new entries at all) nor the /tmp root (no entry matching the four
# leak patterns) gains anything — red-first: the negative control below plants an
# uncleaned ap-tpl dir and must be caught by the same assertion.
#
# The child suites' own pass/fail is asserted by their own files, not here: this
# file pins the residue contract, so it is green even where a child SKIPs (hippo
# without HIPPO_BIN) or where its environment cannot run (bwrap-restricted hosts —
# dispatch-hetero-local-default is skipped there, see the run block).
#
# Runs its children serially and is self-contained (private TMP_ROOT, leak-pattern
# filtered /tmp assertion), so it is safe beside the parallel pool and needs no
# serial-suites.txt entry. Slow (~2 min): it runs two full suites in-process.

TEST_NAME="tmp-root-clean"
. "$(dirname "$0")/lib.sh"

LEAK_RE='^(archive-clash-out\.|archive-malformed-out\.|ap-tpl-|local-default-xdg\.)'

# residue_new <before-list-file> <dir> — entries of <dir> missing from the before-list.
# LC_ALL=C pins one collation across sort/comm (a locale sort order makes comm
# report "not in sorted order" and diff wrong).
residue_new() {
  local now
  now="$(LC_ALL=C ls -A1 "$2" 2>/dev/null | LC_ALL=C sort -u)" || now=""
  LC_ALL=C comm -13 <(LC_ALL=C sort -u "$1") <(printf '%s\n' "$now" | LC_ALL=C sort -u)
}
snapshot_root() { LC_ALL=C ls -A1 "$1" 2>/dev/null | LC_ALL=C sort -u; }

# Fresh TMPDIR root the child suites will populate + a time sentinel recording when
# the run started (the sentinel is part of the before-snapshot: after the run the
# root must hold exactly it and nothing else).
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/tmp-root-clean.XXXXXX")"
printf '%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$TMP_ROOT/.tmp-root-clean-sentinel"
TMP_ROOT_BEFORE="$TEST_TMP/tmp-root.before"
snapshot_root "$TMP_ROOT" > "$TMP_ROOT_BEFORE"

# /tmp root: record which of the four leak patterns exist BEFORE the run —
# pre-existing litter from older runs on this host must not fail the assertion.
TMP_LEAKS_BEFORE="$TEST_TMP/tmp-leaks.before"
snapshot_root /tmp | grep -E "$LEAK_RE" > "$TMP_LEAKS_BEFORE" || true

run_suite() { # run_suite <file> — each child gets the fresh TMPDIR root
  ( TMPDIR="$TMP_ROOT" bash "$REPO_ROOT/hooks/tests/$1" > "$TEST_TMP/$1.log" 2>&1 )
}

run_suite check-plan-graduation.test.sh
run_suite hippo-lib.test.sh
# dispatch-hetero-local-default exercises the XDG_RUNTIME_DIR branch (its case c)
# only when its bwrap sandbox can start. Where bwrap is unavailable (restricted
# sandboxes with user namespaces blocked) every dispatch in it dies on that
# precondition long before case c, so the run is skipped there — task-sanctioned —
# and its /tmp-root residue contract is still covered by the pattern assertion
# below (the old leak location) plus the chained-trap cleanup pinned by the suite.
if command -v bwrap >/dev/null 2>&1 && bwrap --ro-bind / / --dev-bind /dev /dev true >/dev/null 2>&1; then
  run_suite dispatch-hetero-local-default.test.sh
else
  printf '%s\n' "skipped: bwrap unavailable" > "$TEST_TMP/dispatch-hetero-local-default.test.sh.skipped"
fi

TMP_ROOT_AFTER="$TEST_TMP/tmp-root.after"
snapshot_root "$TMP_ROOT" > "$TMP_ROOT_AFTER"
assert_eq "$(residue_new "$TMP_ROOT_BEFORE" "$TMP_ROOT" | tr '\n' ' ')" "" \
  "fresh TMPDIR root gains no entries: every child suite cleans its own sandbox on exit"
assert_file_exists "$TMP_ROOT/.tmp-root-clean-sentinel" \
  "the sentinel survived untouched (nothing wipes the temp root)"

assert_eq "$(residue_new "$TMP_LEAKS_BEFORE" /tmp | grep -E "$LEAK_RE" | tr '\n' ' ')" "" \
  "the /tmp root gains no archive-clash-out.*/archive-malformed-out.*/ap-tpl-*/local-default-xdg.* entries"

# --- 反向 negative control (red before green): an uncleaned mktemp in the temp root
# must be caught by the same residue assertion. The leak is created in a subshell
# that does not clean up after itself; it is removed right after so the check
# returns green — proving the assertion detects presence AND absence.
B_TMP="$TEST_TMP/ctl-tmp.before"; snapshot_root /tmp > "$B_TMP"
B_TDIR="$TEST_TMP/ctl-tdir.before"; snapshot_root "${TMPDIR:-/tmp}" > "$B_TDIR"
VIOLATE="$( mktemp -d /tmp/ap-tpl-XXXXXX 2>/dev/null || mktemp -d "${TMPDIR:-/tmp}/ap-tpl-XXXXXX" )"
if [ -z "$VIOLATE" ] || [ "$VIOLATE" = "$(dirname "$VIOLATE")" ]; then
  fail "negative control: could not create the violation dir"
else
  CTL_ROOT="$(dirname "$VIOLATE")"
  case "$CTL_ROOT" in /tmp) B_CTL="$B_TMP" ;; *) B_CTL="$B_TDIR" ;; esac
  __caught="$(residue_new "$B_CTL" "$CTL_ROOT" | grep -E "$LEAK_RE" || true)"
  assert_contains "$__caught" "ap-tpl-" \
    "negative control: an uncleaned ap-tpl dir in the temp root turns the residue assertion red"
  rm -rf "$VIOLATE"
  assert_eq "$(residue_new "$B_CTL" "$CTL_ROOT" | grep -E "$LEAK_RE" | tr '\n' ' ')" "" \
    "negative control: removing the leaked dir restores the assertion to green"
fi

finalize_test
