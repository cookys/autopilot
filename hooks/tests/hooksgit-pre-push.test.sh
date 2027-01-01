#!/usr/bin/env bash
# hooks/git/pre-push bridges a core.hooksPath=hooks/git clone to the repo .githooks/pre-push
# gate: such a clone only runs hooks from hooks/git, so without the bridge the .githooks
# pre-push guards never fire. The wrapper must pass stdin, arguments and the exit code
# through unchanged (it must not read stdin itself).
. "$(dirname "$0")/lib.sh"

GIT="git -c user.email=t@t -c user.name=t -c commit.gpgsign=false"
SBX="$TEST_TMP/sbx"
BARE="$TEST_TMP/bare.git"
mkdir -p "$SBX/hooks/git" "$SBX/.githooks"
cp "$REPO_ROOT/hooks/git/pre-push" "$SBX/hooks/git/pre-push"
chmod 755 "$SBX/hooks/git/pre-push"
assert_file_exists "$SBX/hooks/git/pre-push" "hooks/git/pre-push ships in the repo"

ARGS="$TEST_TMP/stub-args"
STDIN_REC="$TEST_TMP/stub-stdin"
# Stub gate: records its arguments and its stdin, then exits with the code the test chose.
cat > "$SBX/.githooks/pre-push" <<EOF
#!/bin/sh
printf '%s\n' "\$@" > "$ARGS"
cat > "$STDIN_REC"
exit "\${STUB_RC:-0}"
EOF
chmod +x "$SBX/.githooks/pre-push"

$GIT -C "$SBX" init -q
$GIT -C "$SBX" symbolic-ref HEAD refs/heads/main
$GIT -C "$SBX" config core.hooksPath hooks/git
printf 'ok\n' > "$SBX/keep.txt"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m one
SHA1="$($GIT -C "$SBX" rev-parse HEAD)"
$GIT init -q --bare "$BARE"
$GIT -C "$SBX" remote add origin "$BARE"

ZERO=0000000000000000000000000000000000000000

# Zero-exit stub: a real push through core.hooksPath=hooks/git must reach the stub with
# the (remote name, URL) arguments and the four-field ref line on stdin.
rm -f "$ARGS" "$STDIN_REC"
PUSH_OUT="$(cd "$SBX" && $GIT push origin refs/heads/main:refs/heads/main 2>&1)"
PUSH_RC=$?
assert_eq "$PUSH_RC" "0" "a zero-exit stub lets the push through"
assert_file_exists "$ARGS" "the stub .githooks/pre-push ran"
assert_eq "$(sed -n 1p "$ARGS" 2>/dev/null)" "origin" "first argument is the remote name"
assert_eq "$(sed -n 2p "$ARGS" 2>/dev/null)" "$BARE" "second argument is the remote URL"
assert_eq "$(wc -l < "$ARGS" 2>/dev/null | tr -d ' ')" "2" "the stub got exactly two arguments"
EXPECTED="$TEST_TMP/expected-stdin"
printf '%s\n' "refs/heads/main $SHA1 refs/heads/main $ZERO" > "$EXPECTED"
assert_eq "$(cmp -s "$EXPECTED" "$STDIN_REC" && echo same || echo diff)" "same" "stdin is the four-field ref line"

# Non-zero stub: the push must be blocked (the remote must not advance).
printf 'two\n' > "$SBX/keep.txt"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m two
SHA2="$($GIT -C "$SBX" rev-parse HEAD)"
rm -f "$ARGS" "$STDIN_REC"
PUSH_OUT="$(cd "$SBX" && STUB_RC=1 $GIT push origin refs/heads/main:refs/heads/main 2>&1)"
PUSH_RC=$?
assert_neq "$PUSH_RC" "0" "a non-zero stub exit blocks the push"
assert_file_exists "$ARGS" "the stub ran before blocking"
assert_eq "$($GIT -C "$BARE" rev-parse --verify refs/heads/main)" "$SHA1" "the blocked push did not advance the remote"

# Direct feed: two ref lines handed to the wrapper must reach the stub byte for byte.
rm -f "$ARGS" "$STDIN_REC"
TWO="$TEST_TMP/two-refs"
printf '%s\n' "refs/heads/a $SHA1 refs/heads/a $ZERO" "refs/heads/b $SHA2 refs/heads/b $ZERO" > "$TWO"
OUT="$(cd "$SBX" && sh hooks/git/pre-push origin "$BARE" < "$TWO")"
OUT_RC=$?
assert_eq "$OUT_RC" "0" "the wrapper exits with the stub's exit code"
assert_eq "$(cmp -s "$TWO" "$STDIN_REC" && echo same || echo diff)" "same" "two ref lines arrive byte for byte"

finalize_test
