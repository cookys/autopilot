#!/usr/bin/env bash
# pre-push passes --only with exactly the added/renamed files of the pushed
# range, so a pre-existing un-allowlisted file does not block a push that did
# not add it. The stub lint exits 1 only when handed badroot.txt.
. "$(dirname "$0")/lib.sh"

GIT="git -c user.email=t@t -c user.name=t -c commit.gpgsign=false"
SBX="$TEST_TMP/sbx"
mkdir -p "$SBX/.githooks" "$SBX/scripts"
cp "$REPO_ROOT/.githooks/pre-push" "$SBX/.githooks/pre-push"
chmod +x "$SBX/.githooks/pre-push"
ARGS="$TEST_TMP/lint-args"
cat > "$SBX/scripts/layout-lint.js" << 'EOF'
const fs = require('fs');
fs.writeFileSync(process.env.LL_ARGS, JSON.stringify(process.argv.slice(2)) + '\n');
process.exit(process.argv.slice(2).includes('blocked.txt') ? 1 : 0);
EOF
export LL_ARGS="$ARGS"

$GIT -C "$SBX" init -q
$GIT -C "$SBX" config autopilot.testIdentityGate off
printf 'a\n' > "$SBX/keep.txt"
printf 'bad\n' > "$SBX/badroot.txt"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$SBX/scripts/validate.sh"
$GIT -C "$SBX" add keep.txt badroot.txt scripts/validate.sh
$GIT -C "$SBX" commit -q -m base
BASE="$($GIT -C "$SBX" rev-parse HEAD)"

push_line() { # <local> <remote>
  rm -f "$ARGS"
  PUSH_OUT="$(cd "$SBX" && printf '%s\n' "$1" | bash .githooks/pre-push origin 2>&1)"
  PUSH_RC=$?
}

# Adding a good file: lint runs with --only and only that file; push continues
# even though badroot.txt is un-allowlisted in the tree.
printf 'n\n' > "$SBX/good.txt"
$GIT -C "$SBX" add good.txt
$GIT -C "$SBX" commit -q -m add-good
ADD="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/develop $ADD refs/heads/develop $BASE"
assert_eq "$PUSH_RC" "0" "push adding a good file continues"
assert_contains "$(cat "$ARGS" 2>/dev/null)" '"--only","good.txt"' "lint got --only with only the added file"
assert_not_contains "$(cat "$ARGS" 2>/dev/null)" "badroot.txt" "pre-existing file is not passed to lint"

# Adding the bad root file itself: lint is handed it and blocks.
printf 'b\n' > "$SBX/badroot.txt"
$GIT -C "$SBX" add badroot.txt
$GIT -C "$SBX" commit -q -m modify-bad
MOD="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/develop $MOD refs/heads/develop $ADD"
assert_eq "$PUSH_RC" "0" "modify-only range does not run lint"

# Adding a bad root file itself: lint is handed it and blocks.
printf 'x\n' > "$SBX/blocked.txt"
$GIT -C "$SBX" add blocked.txt
$GIT -C "$SBX" commit -q -m add-blocked
push_line "refs/heads/develop $(git -C "$SBX" rev-parse HEAD) refs/heads/develop $MOD"
assert_eq "$PUSH_RC" "1" "push adding blocked.txt is blocked"
assert_contains "$(cat "$ARGS" 2>/dev/null)" '"--only","blocked.txt"' "lint got --only blocked.txt"

# A filename containing a newline stays one --only argument (NUL dedup):
# JSON shows it escaped inside one string, never split into two arguments.
NL_NAME="$(printf 'bad\nroot.txt')"
printf 'n\n' > "$SBX/$NL_NAME"
$GIT -C "$SBX" add -- "$SBX/$NL_NAME"
$GIT -C "$SBX" commit -q -m add-newline-name
push_line "refs/heads/develop $(git -C "$SBX" rev-parse HEAD) refs/heads/develop $(git -C "$SBX" rev-parse HEAD~1)"
assert_eq "$PUSH_RC" "0" "push adding newline-named file continues (stub allows it)"
assert_contains "$(cat "$ARGS" 2>/dev/null)" '"--only","bad' "newline filename arrives as one argument"
assert_not_contains "$(cat "$ARGS" 2>/dev/null)" '"bad","root.txt"' "newline filename was not split into two arguments"

finalize_test
