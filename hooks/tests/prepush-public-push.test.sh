#!/usr/bin/env bash
# pre-push runs scripts/check-public-push.sh per pushed ref: a head carrying a
# private-only guard commit (renamed onto any branch name, or guard file
# changed in the diff) is blocked; a clean doc head passes. All fixture content
# is fake: no private commit content is copied into this test.
. "$(dirname "$0")/lib.sh"

GIT="git -c user.email=t@t -c user.name=t -c commit.gpgsign=false"
SBX="$TEST_TMP/sbx"
mkdir -p "$SBX/.githooks" "$SBX/scripts" "$SBX/hooks/lib"
cp "$REPO_ROOT/.githooks/pre-push" "$SBX/.githooks/pre-push"
chmod +x "$SBX/.githooks/pre-push"
cp "$REPO_ROOT/scripts/check-public-push.sh" "$SBX/scripts/check-public-push.sh"

$GIT -C "$SBX" init -q
$GIT -C "$SBX" config autopilot.testIdentityGate off
printf 'fake guard hook v1\n' > "$SBX/hooks/claude-home-read-guard.js"
printf '{"tools":["read"]}\n' > "$SBX/hooks/lib/seat-tool-allowlist.json"
printf '# public readme\n' > "$SBX/readme.md"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m base
$GIT -C "$SBX" update-ref refs/remotes/origin/develop HEAD
BASE="$($GIT -C "$SBX" rev-parse HEAD)"

push_line() { # <local> <remote>
  PUSH_OUT="$(cd "$SBX" && printf '%s\n' "$1" | bash .githooks/pre-push origin 2>&1)"
  PUSH_RC=$?
}

# Clean doc head on a feature branch: passes.
printf '# public readme v2\n' > "$SBX/readme.md"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m pubdoc
CLEAN="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/feature $CLEAN refs/heads/feature $BASE"
assert_eq "$PUSH_RC" "0" "clean doc head passes public-push gate"

# Guard file changed in the diff (no local fleet-release in this clone, so the
# head itself is the private ref): blocked.
printf 'fake guard hook v2\n' > "$SBX/hooks/claude-home-read-guard.js"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m guard-edit
GUARDY="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/feature $GUARDY refs/heads/feature $CLEAN"
assert_eq "$PUSH_RC" "1" "head changing a guard file is blocked"
assert_contains "$PUSH_OUT" "public-push" "block names the public-push gate"

# Guard commit reverted before the tip: the tree is clean but the commit is
# still an ancestor, so the ancestry check blocks it.
printf 'fake guard hook v1\n' > "$SBX/hooks/claude-home-read-guard.js"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m revert-guard
REVERTED="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/feature $REVERTED refs/heads/feature $CLEAN"
assert_eq "$PUSH_RC" "1" "reverted guard commit still blocks via ancestry"

# Missing checker: fail closed, never silently skip the gate.
mv "$SBX/scripts/check-public-push.sh" "$SBX/scripts/check-public-push.sh.bak"
push_line "refs/heads/feature $CLEAN refs/heads/feature $BASE"
assert_eq "$PUSH_RC" "1" "missing checker blocks instead of skipping"

# Deletion-only push (zero local sha) needs no checker: passes even while the
# checker is absent.
ZERO=0000000000000000000000000000000000000000
push_line "refs/heads/feature $ZERO refs/heads/feature $CLEAN"
assert_eq "$PUSH_RC" "0" "deletion-only push passes without checker"
mv "$SBX/scripts/check-public-push.sh.bak" "$SBX/scripts/check-public-push.sh"

finalize_test
