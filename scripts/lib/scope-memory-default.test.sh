#!/usr/bin/env bash
# scope_memory_default_gb unit tests (Fleet-Task 01MB5T3JKXD0ECQ6XB0R6RP4X1).
#
# Exercises scripts/lib/scope-memory.sh:scope_memory_default_gb in isolation with
# MemTotal fixtures (clamping to [4,32] GiB, unreadable/missing input, default
# /proc/meminfo path).
#
# Run: bash scripts/lib/scope-memory-default.test.sh
set -u

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scope-memory.sh
. "$LIB_DIR/scope-memory.sh"

# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$LIB_DIR/fast-tmp.sh" ] && . "$LIB_DIR/fast-tmp.sh" && autopilot_fast_tmp_default || true

TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-scope-memory-default-XXXXXX")" || exit 2
trap 'rm -rf "$TEST_TMP"' EXIT

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'not ok %s\n' "$1"; }
assert_eq() {
  if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected [$1] got [$2])"; fi
}

fixture() {
  local name="$1" content="$2"
  printf '%s\n' "$content" >"$TEST_TMP/$name"
  printf '%s' "$TEST_TMP/$name"
}

check_kb() {
  local kb="$1" expected="$2" label="$3" f out
  f="$(fixture "meminfo-$kb" "MemTotal:       ${kb} kB
MemFree:         123456 kB")"
  out="$(scope_memory_default_gb "$f")"
  assert_eq "$expected" "$out" "$label"
}

check_kb 8388608 4 "8 GiB MemTotal (8388608 kB) -> 4 (clamped to floor)"
check_kb 67108864 16 "64 GiB MemTotal (67108864 kB) -> 16"
check_kb 268435456 32 "256 GiB MemTotal (268435456 kB) -> 32 (clamped to ceiling)"
check_kb 33554432 8 "32 GiB MemTotal (33554432 kB) -> 8"

out="$(scope_memory_default_gb "$TEST_TMP/does-not-exist")"
assert_eq "" "$out" "missing meminfo file prints nothing"

f="$(fixture "no-memtotal" "MemFree:         123456 kB
Buffers:             0 kB")"
out="$(scope_memory_default_gb "$f")"
assert_eq "" "$out" "missing MemTotal line prints nothing"

f="$(fixture "nonnumeric-memtotal" "MemTotal:       not-a-number kB")"
out="$(scope_memory_default_gb "$f")"
assert_eq "" "$out" "non-numeric MemTotal prints nothing"

if [ -r /proc/meminfo ]; then
  out="$(scope_memory_default_gb)"
  case "$out" in
    ''|*[!0-9]*)
      fail "default /proc/meminfo -> integer in 4..32 (got [$out])"
      ;;
    *)
      if [ "$out" -ge 4 ] && [ "$out" -le 32 ]; then
        pass "default /proc/meminfo -> integer in 4..32 (got $out)"
      else
        fail "default /proc/meminfo -> integer in 4..32 (got $out)"
      fi
      ;;
  esac
else
  printf 'ok default /proc/meminfo skipped (unreadable on this host)\n'
fi

printf '# pass=%d fail=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
