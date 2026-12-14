#!/usr/bin/env bash
# install-opencode-version.test.sh — tests the opencode version-floor gate in
# scripts/install-opencode.sh (Fleet-Task 01M9SDA4ZBP44JXDAYYZY8FG9E).
#
# Two layers, both driven by the REAL gate, never a re-implementation:
#   1. Gate matrix: runs install-opencode.sh end-to-end (with the test-only
#      AUTOPILOT_OPENCODE_CHECK_ONLY=1 escape hatch, so nothing after the version
#      check executes) against fake `opencode`/`node` binaries in a temp dir
#      prepended to PATH and a sandbox HOME. The floor is read from
#      platforms/opencode/plugin/package.json by the installer's own line; this
#      test derives the floor the SAME way and builds every case from it —
#      nothing is hardcoded, a bumped pin shifts every case with it.
#      Never runs npm (CHECK_ONLY exits before the install lines, and a fake
#      npm tripwire fails loudly if that ever stops being true); the sandbox
#      HOME keeps the run away from the real ~/.claude.
#   2. Negative control (evidence-discipline §58): the installer is copied into
#      a throwaway repo, its gate condition reverted to raw string equality —
#      the pre-fix bug — and the equal-to-floor case MUST go red there. If the
#      revert ever ships again, this control fails first.
#
# Exit 0 = all cases agree with expectations; 1 = at least one mismatch.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
INSTALLER="$REPO_ROOT/scripts/install-opencode.sh"
PACKAGE_JSON="$REPO_ROOT/platforms/opencode/plugin/package.json"

TMPDIR_TEST="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_TEST"' EXIT

# --- Derive the floor exactly like the installer does --------------------------
FLOOR_RAW="$(node -p "require('$PACKAGE_JSON').dependencies['@opencode-ai/plugin']")"
FLOOR="${FLOOR_RAW#^}"
FLOOR="${FLOOR#~}"
IFS=. read -r FMajor FMinor _ <<<"$FLOOR"

# Test-case versions derived from the floor (never hardcoded):
#   equal to the floor -> pass; floor's minor+2 -> pass
#   floor's major-1 (0.99.0, a different major) -> block; major+1 -> block
#   empty string -> block
CASE_FLOOR="$FLOOR"
CASE_MINOR_PLUS2="$FMajor.$((FMinor + 2)).0"
CASE_MAJOR_MINUS="0.99.0"
CASE_MAJOR_PLUS="$((FMajor + 1)).0.0"

# --- Fake binaries + sandboxed environment --------------------------------------
# Fakes live in a temp dir; the test prepends that dir to PATH (env -i keeps the
# child from inheriting the real one), so the installer's `command -v opencode`
# and `opencode --version` resolve to the fake, never the real binary.
#   - fake opencode: prints the version this test wants the installer to see
#     (${VAR-default} without the colon: an explicitly empty version stays empty).
#   - fake node: supports the installer's `node -p "require('<path>')..."` call —
#     takes the FIRST single-quoted run out of the argument (the package.json
#     path; the trailing .dependencies['...'] uses double quotes) and reads the
#     dependency range out of that file. The installer still runs its real
#     floor-reading line; only the interpreter is fake (env -i strips the host
#     PATH the real node lives on).
#   - fake npm: tripwire — the gate must exit (CHECK_ONLY) or block BEFORE any
#     install step runs, so a passing version reaching `npm install` fails here
#     instead of silently installing something.
FAKE_BIN="$TMPDIR_TEST/bin"
mkdir -p "$FAKE_BIN" "$TMPDIR_TEST/home"
cat >"$FAKE_BIN/opencode" <<'EOF'
#!/usr/bin/env bash
echo "${FAKE_OPENCODE_VERSION-0.0.0}"
EOF
cat >"$FAKE_BIN/node" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "-p" ]]; then
  arg="${2:-}"
  q="${arg#*\'}"
  pkg="${q%%\'*}"
  grep -o "\"@opencode-ai/plugin\": *\"[^\"]*\"" "$pkg" | sed 's/.*: *"//; s/"$//'
else
  echo "FAIL: fake node called with unexpected args: $*" >&2
  exit 97
fi
EOF
cat >"$FAKE_BIN/npm" <<'EOF'
#!/usr/bin/env bash
echo "FAIL: fake npm was invoked — the version gate let a passing install through" >&2
exit 97
EOF
chmod +x "$FAKE_BIN/opencode" "$FAKE_BIN/node" "$FAKE_BIN/npm"

SANDBOX_PATH="$FAKE_BIN:/usr/bin:/bin"

# run_installer SCRIPT VERSION — execute an installer copy up to its version
# check. Prints combined output; sets rc_gate (exit code) and GATE_OUT.
run_installer() {
  local script="$1" version="$2" rc=0 out
  set +e
  out="$(env -i \
    PATH="$SANDBOX_PATH" \
    HOME="$TMPDIR_TEST/home" \
    FAKE_OPENCODE_VERSION="$version" \
    AUTOPILOT_OPENCODE_CHECK_ONLY=1 \
    bash "$script" 2>&1)"
  rc=$?
  set -e
  GATE_OUT="$out"
  rc_gate=$rc
}

PASS=0
FAIL=0

# expect_gate NAME VERSION EXPECTED — expected: pass | block
expect_gate() {
  local name="$1" version="$2" want="$3"
  run_installer "$INSTALLER" "$version"
  if [[ "$want" == pass ]]; then
    if [[ $rc_gate -ne 0 ]] || grep -q "version mismatch" <<<"$GATE_OUT"; then
      echo "FAIL (gate): '$name' opencode $version vs floor $FLOOR_RAW expected pass, got rc=$rc_gate out=[$GATE_OUT]" >&2
      FAIL=$((FAIL + 1))
    else
      PASS=$((PASS + 1))
    fi
  else
    if [[ $rc_gate -eq 0 ]] || ! grep -q "version mismatch" <<<"$GATE_OUT"; then
      echo "FAIL (gate): '$name' opencode $version vs floor $FLOOR_RAW expected block, got rc=$rc_gate out=[$GATE_OUT]" >&2
      FAIL=$((FAIL + 1))
    else
      PASS=$((PASS + 1))
    fi
  fi
}

echo "== layer 1: real gate in install-opencode.sh (floor $FLOOR_RAW) =="
expect_gate "exact pin $CASE_FLOOR" "$CASE_FLOOR" pass
expect_gate "minor+2 $CASE_MINOR_PLUS2" "$CASE_MINOR_PLUS2" pass
expect_gate "major-1 $CASE_MAJOR_MINUS" "$CASE_MAJOR_MINUS" block
expect_gate "major+1 $CASE_MAJOR_PLUS" "$CASE_MAJOR_PLUS" block
expect_gate "empty string" "" block

# --- Negative control ----------------------------------------------------------
# Revert the gate condition to string equality in a throwaway COPY of the repo
# (never the working tree), then re-run the equal-to-floor case against the
# mutated installer: it must go red — a matching version would be rejected as a
# mismatch, which is exactly the pre-fix bug. The mutation replaces the WHOLE
# condition (trailing "; then" included) so the copy stays syntactically valid;
# the grep guard below fails loudly if the source line ever drifts.
echo "== layer 2: negative control (gate reverted to string equality in a temp copy) =="
MUT_ROOT="$TMPDIR_TEST/mutated-repo"
mkdir -p "$MUT_ROOT/scripts" "$MUT_ROOT/platforms/opencode/plugin"
cp "$PACKAGE_JSON" "$MUT_ROOT/platforms/opencode/plugin/package.json"
# Literal replacement (single quotes are the point — $ACTUAL/$EXPECTED must not expand).
# shellcheck disable=SC2016
sed 's/if ! opencode_semver_ge "\$ACTUAL" "\$EXPECTED"/if [[ "\$ACTUAL" != "\$EXPECTED_RAW" ]]/' \
  "$INSTALLER" >"$MUT_ROOT/scripts/install-opencode.sh"
# shellcheck disable=SC2016
if ! grep -qF 'if [[ "$ACTUAL" != "$EXPECTED_RAW" ]]' "$MUT_ROOT/scripts/install-opencode.sh"; then
  echo "FAIL (negative control): could not revert the gate condition in the temp copy; control did not run" >&2
  FAIL=$((FAIL + 1))
elif ! bash -n "$MUT_ROOT/scripts/install-opencode.sh"; then
  echo "FAIL (negative control): mutated copy does not parse; control did not exercise the reverted gate" >&2
  FAIL=$((FAIL + 1))
else
  # The reverted gate compares ACTUAL against the RAW range ("^1.17.15"), so even
  # the exact pin mismatches: rc=1 with "version mismatch" printed. A syntax
  # error (rc=2) or a silent accept (rc=0) would mean the control is broken,
  # not that it caught anything.
  run_installer "$MUT_ROOT/scripts/install-opencode.sh" "$CASE_FLOOR"
  if [[ $rc_gate -eq 2 ]]; then
    echo "FAIL (negative control): mutated copy failed with a syntax error (rc=2) — control invalid: [$GATE_OUT]" >&2
    FAIL=$((FAIL + 1))
  elif [[ $rc_gate -eq 0 ]]; then
    echo "FAIL (negative control): equal-to-floor '$CASE_FLOOR' is GREEN under the reverted string-equality gate — the fix appears reverted" >&2
    FAIL=$((FAIL + 1))
  elif ! grep -q "version mismatch" <<<"$GATE_OUT"; then
    echo "FAIL (negative control): mutated gate failed without printing a mismatch (rc=$rc_gate) — control invalid: [$GATE_OUT]" >&2
    FAIL=$((FAIL + 1))
  else
    echo "NOTE (negative control): equal-to-floor '$CASE_FLOOR' vs '$FLOOR_RAW' is red under the reverted string-equality gate (rc=$rc_gate, mismatch printed) — the test catches the revert"
    PASS=$((PASS + 1))
  fi
fi

echo "install-opencode-version: PASS=$PASS FAIL=$FAIL"
[[ $FAIL -eq 0 ]]