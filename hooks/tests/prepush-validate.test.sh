#!/usr/bin/env bash
# pre-push runs scripts/validate.sh on the tip pushed to develop or main.
# A feature ref skips it. AUTOPILOT_PREPUSH_VALIDATE=warn does not block.
. "$(dirname "$0")/lib.sh"

GIT="git -c user.email=t@t -c user.name=t -c commit.gpgsign=false"
SBX="$TEST_TMP/sbx"
mkdir -p "$SBX/.githooks" "$SBX/scripts/lib" "$SBX/hooks"
cp "$REPO_ROOT/.githooks/pre-push" "$SBX/.githooks/pre-push"
chmod +x "$SBX/.githooks/pre-push"
cp "$REPO_ROOT/scripts/check-claude-spawn-sites.js" "$SBX/scripts/check-claude-spawn-sites.js"
printf '%s\n' '{"schema_version":1,"sites":[{"file":"scripts/check-claude-spawn-sites.js","status":"out_of_scope","reason":"the gate itself contains the spawn strings it scans"}],"reviewed_non_spawns":[]}' > "$SBX/scripts/lib/claude-spawn-sites.json"
cat > "$SBX/scripts/validate.sh" << 'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ -n "${PREPUSH_VALIDATE_MARK:-}" ]; then printf 'ran\n' >> "$PREPUSH_VALIDATE_MARK"; fi
# A real validate step may read stdin; the stub drains it so the hook must not pass its own.
cat >/dev/null || true
cd "$(dirname "$0")/.."
node scripts/check-claude-spawn-sites.js
EOF
chmod +x "$SBX/scripts/validate.sh"
MARK="$TEST_TMP/validate-ran"
export PREPUSH_VALIDATE_MARK="$MARK"

$GIT -C "$SBX" init -q
$GIT -C "$SBX" config autopilot.testIdentityGate off
printf 'ok\n' > "$SBX/keep.txt"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m clean
CLEAN="$($GIT -C "$SBX" rev-parse HEAD)"

printf '%s\n' "spawn('claude', [])" > "$SBX/hooks/unregistered-spawn.js"
$GIT -C "$SBX" add -A
$GIT -C "$SBX" commit -q -m red
RED="$($GIT -C "$SBX" rev-parse HEAD)"

push_line() { # <stdin line>
  rm -f "$MARK"
  PUSH_OUT="$(cd "$SBX" && printf '%s\n' "$1" | bash .githooks/pre-push origin 2>&1)"
  PUSH_RC=$?
}

push_line "refs/heads/develop $RED refs/heads/develop $CLEAN"
assert_eq "$PUSH_RC" "1" "unregistered spawn on develop is blocked"
assert_contains "$PUSH_OUT" "claude-spawn-sites" "block names claude-spawn-sites"
assert_file_exists "$MARK" "develop tip ran validate"

push_line "refs/heads/main $RED refs/heads/main $CLEAN"
assert_eq "$PUSH_RC" "1" "unregistered spawn on main is blocked"
assert_contains "$PUSH_OUT" "claude-spawn-sites" "main block names claude-spawn-sites"

# Dirty worktree must not be scanned: the clean tip has no spawn file.
printf '%s\n' "spawn('claude', [])" > "$SBX/hooks/worktree-only.js"
push_line "refs/heads/develop $CLEAN refs/heads/develop 0000000000000000000000000000000000000000"
assert_eq "$PUSH_RC" "0" "clean tip pushes to develop"
assert_file_exists "$MARK" "clean tip ran validate"
rm -f "$SBX/hooks/worktree-only.js"

push_line "refs/heads/feature $RED refs/heads/feature $CLEAN"
assert_eq "$PUSH_RC" "0" "a non develop/main ref skips validate"
assert_file_absent "$MARK" "feature push does not run validate"
assert_not_contains "$PUSH_OUT" "claude-spawn-sites" "feature push does not print the spawn gate"

push_line "refs/tags/v1 $CLEAN refs/tags/v1 $CLEAN"
assert_eq "$PUSH_RC" "0" "a tag push skips validate"
assert_file_absent "$MARK" "tag push does not run validate"

push_line "refs/heads/develop 0000000000000000000000000000000000000000 refs/heads/develop $CLEAN"
assert_eq "$PUSH_RC" "0" "a delete push to develop skips validate"
assert_file_absent "$MARK" "delete push does not run validate"

rm -f "$MARK"
PUSH_OUT="$(cd "$SBX" && printf '%s\n' "refs/heads/develop $RED refs/heads/develop $CLEAN" | AUTOPILOT_PREPUSH_VALIDATE=off bash .githooks/pre-push origin 2>&1)"
PUSH_RC=$?
assert_eq "$PUSH_RC" "1" "off mode still blocks a red tip"

# Two refs in one push, the clean one first: validate must not eat the rest of the
# hook's stdin, so the second (red) ref is still checked.
push_line "refs/heads/develop $CLEAN refs/heads/develop $RED
refs/heads/main $RED refs/heads/main $CLEAN"
assert_eq "$PUSH_RC" "1" "two-ref push: the red second ref is still blocked"
assert_contains "$PUSH_OUT" "claude-spawn-sites" "two-ref push names claude-spawn-sites"

push_warn() {
  rm -f "$MARK"
  PUSH_OUT="$(cd "$SBX" && printf '%s\n' "$1" | AUTOPILOT_PREPUSH_VALIDATE=warn bash .githooks/pre-push origin 2>&1)"
  PUSH_RC=$?
}
push_warn "refs/heads/develop $RED refs/heads/develop $CLEAN"
assert_eq "$PUSH_RC" "0" "warn mode allows the red tip"
assert_contains "$PUSH_OUT" "claude-spawn-sites" "warn mode still prints the spawn gate"
assert_contains "$PUSH_OUT" "AUTOPILOT_PREPUSH_VALIDATE=warn" "warn mode names the override"

$GIT -C "$SBX" rm -q scripts/validate.sh
$GIT -C "$SBX" commit -q -m "drop validate"
MISS="$($GIT -C "$SBX" rev-parse HEAD)"
push_line "refs/heads/develop $MISS refs/heads/develop $RED"
assert_eq "$PUSH_RC" "1" "a tip missing scripts/validate.sh is blocked"
assert_contains "$PUSH_OUT" "scripts/validate.sh missing" "missing script is named"
assert_contains "$PUSH_OUT" "push blocked" "block mode names push blocked"

push_warn "refs/heads/develop $MISS refs/heads/develop $RED"
assert_eq "$PUSH_RC" "0" "warn mode allows a tip missing validate.sh"
assert_contains "$PUSH_OUT" "validate failed (warn mode)" "warn mode names the failure"
assert_contains "$PUSH_OUT" "AUTOPILOT_PREPUSH_VALIDATE=warn — allowing the push" "warn mode allow line follows"
assert_not_contains "$PUSH_OUT" "push blocked" "warn mode does not say push blocked"

finalize_test
