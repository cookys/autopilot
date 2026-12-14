#!/usr/bin/env bash
# hooks/tests/secret-scan-diff.test.sh

. "$(dirname "$0")/lib.sh"

git init -q "$TEST_TMP/repo"
cd "$TEST_TMP/repo"
git config user.email "test@example.com"
git config user.name "Test"

echo "initial" > file.txt
git add file.txt
git commit -q -m "initial"

# Runtime concatenation: no complete key-shaped token in this suite file.
SK="sk-ant-""1234567890123456789012345"
AK="AKIA""IOSFODNN7EXAMPLE"

# Add secret
echo "$SK" >> file.txt
git add file.txt

OUT="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged)"
EXIT=$?

assert_eq "1" "$EXIT" "exit 1 on finding"
assert_contains "$OUT" "anthropic" "pattern name is anthropic"
assert_contains "$OUT" "sk-a…" "snippet is redacted (first 4 chars + …)"
assert_not_contains "$OUT" "$SK" "full secret is not in output"

git reset --hard -q
echo "no secret here" >> file.txt
git add file.txt
OUT2="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged)"
EXIT2=$?

assert_eq "0" "$EXIT2" "exit 0 when clean"

OUT3="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --range invalid..range 2>&1)"
EXIT3=$?
assert_eq "2" "$EXIT3" "exit 2 on git diff error (e.g. invalid range)"
# RED at dec4a01b423e9749a1f9a84a4a4f8c316f2e56b6: exit 2,
# git diff failed with status 128: fatal: ambiguous argument 'invalid..range'...

# --- per-file streaming: 3 MiB clean add must not ENOBUFS ---
git init -q "$TEST_TMP/bigrepo"
cd "$TEST_TMP/bigrepo"
git config user.email "test@example.com"
git config user.name "Test"
echo "initial" > file.txt
git add file.txt
git commit -q -m "initial"
BASE_RANGE=$(git rev-parse HEAD)

head -c 3145728 /dev/zero | tr '\0' 'a' | fold -w 100 > big.txt
echo "$AK" > small-secret.txt
git add big.txt small-secret.txt
git commit -q -m "add mixed"

OUT_MIXED="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --range "${BASE_RANGE}..HEAD" 2>&1)"
EXIT_MIXED=$?
# RED at dec4a01b423e9749a1f9a84a4a4f8c316f2e56b6: exit 2, git diff error: spawnSync git ENOBUFS
assert_eq "1" "$EXIT_MIXED" "exit 1 on planted key beside 3 MiB clean file"
assert_contains "$OUT_MIXED" "small-secret.txt" "finding names the small secret file"

git rm -q small-secret.txt
git commit -q -m "drop secret"
OUT_CLEAN="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --range "${BASE_RANGE}..HEAD" 2>&1)"
EXIT_CLEAN=$?
# RED at dec4a01b423e9749a1f9a84a4a4f8c316f2e56b6: exit 2, git diff error: spawnSync git ENOBUFS
assert_eq "0" "$EXIT_CLEAN" "exit 0 when 3 MiB range has no secret"
assert_contains "$OUT_CLEAN" '"findings": []' "findings: [] when clean"

# Restore mixed commit for --files restriction (HEAD~1 is mixed)
OUT_FILES="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --range "${BASE_RANGE}..HEAD~1" --files big.txt 2>&1)"
EXIT_FILES=$?
# RED at dec4a01b423e9749a1f9a84a4a4f8c316f2e56b6: exit 0 + findings [] because
# --files overwrote mode (dropped the range) and scanned a clean worktree, not
# because the range was filtered to big.txt.
assert_eq "0" "$EXIT_FILES" "--files restricting to the clean 3 MiB file exits 0"

# --- runner env secret-class names (default on; --no-env-names / AUTOPILOT_DIFF_SCAN_ENV_NAMES=0 off) ---
git init -q "$TEST_TMP/envrepo"
cd "$TEST_TMP/envrepo"
git config user.email "test@example.com"
git config user.name "Test"
echo "initial" > app.js
git add app.js
git commit -q -m "initial"

# Fake value assembled at runtime so this suite file itself stays clean under the scanners.
# The fixture name is built the same way: no complete env-var-shaped literal here, so the
# scanner-over-this-suite-file case below cannot trip on it.
ENVNAME="FAKE_SERVICE_""API_KEY"
EV="abcdefgh""12345678"
export "$ENVNAME"="$EV"

echo "const k = process.env.${ENVNAME};" >> app.js
git add app.js
OUT_ENV_NAME="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged --env-names 2>"$TEST_TMP/env-stderr.txt")"
EXIT_ENV_NAME=$?
assert_eq "1" "$EXIT_ENV_NAME" "env-name: exit 1 on staged added line naming a runner env secret"
assert_contains "$OUT_ENV_NAME" "runner_env_name" "env-name: finding rule is runner_env_name"
assert_contains "$OUT_ENV_NAME" "app.js" "env-name: finding names the file"
assert_not_contains "$OUT_ENV_NAME" "$EV" "env-name: value never in stdout"
assert_not_contains "$(cat "$TEST_TMP/env-stderr.txt")" "$EV" "env-name: value never in stderr"

git reset --hard -q
printf 'const k = "%s";\n' "$EV" >> app.js
git add app.js
OUT_ENV_VALUE="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged --env-names 2>"$TEST_TMP/env-stderr2.txt")"
EXIT_ENV_VALUE=$?
assert_eq "1" "$EXIT_ENV_VALUE" "env-value: exit 1 on staged added line carrying the value"
assert_contains "$OUT_ENV_VALUE" "runner_env_value" "env-value: finding rule is runner_env_value"
assert_not_contains "$OUT_ENV_VALUE" "$EV" "env-value: value never in stdout"
assert_not_contains "$(cat "$TEST_TMP/env-stderr2.txt")" "$EV" "env-value: value never in stderr"

git reset --hard -q
echo "const nothing = 42;" >> app.js
git add app.js
OUT_ENV_CLEAN="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged --env-names 2>&1)"
EXIT_ENV_CLEAN=$?
assert_eq "0" "$EXIT_ENV_CLEAN" "env negative control: exit 0 when the added line mentions neither name nor value"

git reset --hard -q
echo "const k = process.env.${ENVNAME};" >> app.js
git add app.js
OUT_ENV_DEFAULT="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged 2>&1)"
EXIT_ENV_DEFAULT=$?
assert_eq "0" "$EXIT_ENV_DEFAULT" "env default off: exit 0 on the name case without --env-names (range/merge scans unaffected)"
OUT_ENV_OFF="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged --env-names --no-env-names 2>&1)"
EXIT_ENV_OFF=$?
assert_eq "0" "$EXIT_ENV_OFF" "env --no-env-names after --env-names: exit 0 on the name case"
OUT_ENV_ENV_ON="$(AUTOPILOT_DIFF_SCAN_ENV_NAMES=1 node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged 2>&1)"
EXIT_ENV_ENV_ON=$?
assert_eq "1" "$EXIT_ENV_ENV_ON" "env AUTOPILOT_DIFF_SCAN_ENV_NAMES=1: exit 1 on the name case"
git reset --hard -q
unset "$ENVNAME"

# --- quoted-paths: non-ASCII filename must not be C-quoted and skipped ---
git init -q "$TEST_TMP/quoterepo"
cd "$TEST_TMP/quoterepo"
git config user.email "test@example.com"
git config user.name "Test"
git config core.quotePath true
echo "initial" > file.txt
git add file.txt
git commit -q -m "initial"
printf '%s\n' "$SK" > $'\321\201onfig.txt'
git add -- $'\321\201onfig.txt'
OUT_QUOTE="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --staged 2>&1)"
EXIT_QUOTE=$?
assert_eq "1" "$EXIT_QUOTE" "exit 1 on secret in C-quotable non-ASCII path"
assert_contains "$OUT_QUOTE" "anthropic" "quoted-path finding is not silently skipped"

# --- bare --files: unstaged worktree edits (not --cached) ---
git init -q "$TEST_TMP/filesrepo"
cd "$TEST_TMP/filesrepo"
git config user.email "test@example.com"
git config user.name "Test"
echo "clean" > unstaged.txt
git add unstaged.txt
git commit -q -m "initial"
echo "$SK" >> unstaged.txt
OUT_UNSTAGED="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --files unstaged.txt 2>&1)"
EXIT_UNSTAGED=$?
assert_eq "1" "$EXIT_UNSTAGED" "bare --files scans unstaged worktree edits"
assert_contains "$OUT_UNSTAGED" "unstaged.txt" "bare --files finding names the unstaged file"

# RED at 15ae809f898104212d14dfb4cce1869c0dc17ed1: a release-range scan of this
# suite named the test file because it planted complete key-shaped literals.
cd "$REPO_ROOT"
SUITE_OUT="$(node "$REPO_ROOT/scripts/secret-scan-diff.js" --files hooks/tests/secret-scan-diff.test.sh 2>&1)"
SUITE_EXIT=$?
assert_eq "0" "$SUITE_EXIT" "scanner over the suite file reports nothing"
assert_contains "$SUITE_OUT" '"findings": []' "suite file has no complete key-shaped token"

finalize_test
