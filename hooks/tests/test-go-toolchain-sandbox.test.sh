# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# test-go-toolchain-sandbox.test.sh — negative control: a suite that runs go under the sandbox HOME must
# not download a GOTOOLCHAIN into it (read-only module cache => rm -rf fails => ~240 MB leaks per run).
. "$(dirname "$0")/lib.sh"

command -v go >/dev/null 2>&1 || { echo "  SKIP no go toolchain on this machine"; finalize_test; exit 0; }

OUTER="$TEST_TMP/outer"; mkdir -p "$OUTER"
# Fresh env for the inner run so it applies its own lib.sh defaults (the outer already exports GOTOOLCHAIN=local).
env -u GOTOOLCHAIN -u GOFLAGS TMPDIR="$OUTER" timeout 280 bash "$REPO_ROOT/hooks/tests/check-test-integrity-l1.test.sh" >"$TEST_TMP/inner.log" 2>&1 || true

leftover="$(find "$OUTER" -mindepth 1 -maxdepth 1 -name 'autopilot-test-*' 2>/dev/null | head -1)"
toolchain="$(find "$OUTER" -type d -path '*pkg/mod/golang.org/toolchain@*' -prune 2>/dev/null | head -1)"
assert_eq "$toolchain" "" "no GOTOOLCHAIN download inside the sandbox HOME"
assert_eq "$leftover" "" "inner suite temp dir is gone after the run"

assert_eq "$GOTOOLCHAIN" "local" "lib.sh pins GOTOOLCHAIN=local"
assert_contains "${GOFLAGS:-}" "-modcacherw" "lib.sh makes the module cache writable"

chmod -R u+w "$OUTER" 2>/dev/null || true
finalize_test
