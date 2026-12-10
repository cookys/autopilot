#!/usr/bin/env bash
# pre-push runs layout-lint only when the pushed range adds or renames a file.
# A modify-only range skips it. An undetermined range still runs it.
. "$(dirname "$0")/lib.sh"

GIT="git -c user.email=t@t -c user.name=t -c commit.gpgsign=false"
SBX="$TEST_TMP/sbx"
mkdir -p "$SBX/.githooks" "$SBX/scripts"
cp "$REPO_ROOT/.githooks/pre-push" "$SBX/.githooks/pre-push"
chmod +x "$SBX/.githooks/pre-push"
MARK="$TEST_TMP/lint-ran"
cat > "$SBX/scripts/layout-lint.js" << 'EOF'
const fs = require('fs');
fs.writeFileSync(process.env.LL_MARK, 'ran\n');
process.exit(1);
EOF
export LL_MARK="$MARK"

$GIT -C "$SBX" init -q
$GIT -C "$SBX" config autopilot.testIdentityGate off
printf 'a\n' > "$SBX/keep.txt"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$SBX/scripts/validate.sh"
$GIT -C "$SBX" add keep.txt scripts/validate.sh
$GIT -C "$SBX" commit -q -m base
BASE="$($GIT -C "$SBX" rev-parse HEAD)"

printf 'b\n' > "$SBX/keep.txt"
$GIT -C "$SBX" add keep.txt
$GIT -C "$SBX" commit -q -m modify
MOD="$($GIT -C "$SBX" rev-parse HEAD)"

push_line() { # <local> <remote>
  rm -f "$MARK"
  PUSH_OUT="$(cd "$SBX" && printf '%s\n' "$1" | bash .githooks/pre-push origin 2>&1)"
  PUSH_RC=$?
}

# Direction 1: modify only — lint must not run, push continues.
push_line "refs/heads/develop $MOD refs/heads/develop $BASE"
assert_eq "$PUSH_RC" "0" "modify-only range does not block"
assert_file_absent "$MARK" "modify-only range does not run layout-lint"

# Direction 2: an added file runs lint and the failing lint blocks.
printf 'n\n' > "$SBX/new.txt"
$GIT -C "$SBX" add new.txt
$GIT -C "$SBX" commit -q -m add
ADD="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/develop $ADD refs/heads/develop $MOD"
assert_eq "$PUSH_RC" "1" "added file runs layout-lint and blocks"
assert_file_exists "$MARK" "added file invoked layout-lint"
assert_contains "$PUSH_OUT" "layout-lint: push blocked" "added file names the gate"

# A rename is the other half of --diff-filter=AR.
$GIT -C "$SBX" mv new.txt renamed.txt
$GIT -C "$SBX" commit -q -m rename
REN="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/develop $REN refs/heads/develop $ADD"
assert_eq "$PUSH_RC" "1" "rename runs layout-lint and blocks"
assert_file_exists "$MARK" "rename invoked layout-lint"

# Range cannot be determined (remote sha missing): still run it.
GHOST=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
push_line "refs/heads/develop $REN refs/heads/develop $GHOST"
assert_eq "$PUSH_RC" "1" "undetermined range runs layout-lint"
assert_file_exists "$MARK" "undetermined range invoked layout-lint"

# A new branch with no origin/HEAD cannot name a base: run it.
push_line "refs/heads/feature $REN refs/heads/feature 0000000000000000000000000000000000000000"
assert_eq "$PUSH_RC" "1" "new branch without origin/HEAD runs layout-lint"

# The same new branch with origin/HEAD at the tip has an empty add/rename diff: skip.
$GIT -C "$SBX" update-ref refs/remotes/origin/HEAD "$REN"
push_line "refs/heads/feature $REN refs/heads/feature 0000000000000000000000000000000000000000"
assert_eq "$PUSH_RC" "0" "new branch whose origin/HEAD range adds nothing does not block"
assert_file_absent "$MARK" "empty AR range does not run layout-lint"

# Archive tags are historical snapshots: layout-lint is skipped for a remote ref under
# refs/tags/archive/, even when the range is undetermined (no origin/HEAD). Other tags still lint.
$GIT -C "$SBX" update-ref -d refs/remotes/origin/HEAD
ZERO40=0000000000000000000000000000000000000000
push_line "refs/tags/archive/fix/x $REN refs/tags/archive/fix/x $ZERO40"
assert_eq "$PUSH_RC" "0" "archive tag push does not run layout-lint"
assert_file_absent "$MARK" "archive tag push leaves the lint marker absent"
push_line "refs/tags/v1 $REN refs/tags/v1 $ZERO40"
assert_eq "$PUSH_RC" "1" "a normal tag still runs layout-lint and blocks"
assert_file_exists "$MARK" "normal tag invoked layout-lint"

finalize_test
