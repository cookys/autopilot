# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# claude-native-model-preflight.test.sh — BL-0364 names that the claude CLI rejects a bare family
# (`claude-opus` -> unrecognized_model). The dispatch rails note that and continue.
# Covers dispatch-review.sh, dispatch-author.sh (also the path of dispatch-consult / dispatch-plan-review),
# dispatch-hetero.sh, and the resolver reviewer_engine path from a template copy.
# Negative control: dispatch-review.sh with its check forced to `opus` starts claude and prints no NOTE.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.claude"
REAL="$TEST_TMP/real-claude-config"; mkdir -p "$REAL"
# expiresAt: epoch ms a few days out (the dispatch login-copy gate refuses a
# file without a readable expiry), computed at run time — never hardcoded.
printf '{"claudeAiOauth":{"accessToken":"stub","expiresAt":%s}}\n' "$(( $(date +%s) * 1000 + 3 * 86400000 ))" > "$REAL/.credentials.json"
export CLAUDE_CONFIG_DIR="$REAL" TMPDIR="$TEST_TMP/tmproot"; mkdir -p "$TMPDIR"
export AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID

STUB="$TEST_TMP/claude-stub"
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
cat >/dev/null
printf '%s\n' "$*" >> "$STUB_REC"
echo '{"verdict":"READY","findings":[]}'
STUBEOF
chmod +x "$STUB"; export STUB_REC="$TEST_TMP/rec"
printf 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n' > "$TEST_TMP/d.diff"
printf 'Return a small JSON object.\n' > "$TEST_TMP/p.txt"

review() { # <scripts-dir> <model>
  rm -f "$STUB_REC"
  "$1/dispatch-review.sh" --runner claude-native --model "$2" --diff-file "$TEST_TMP/d.diff" --bin "$STUB" --timeout 20s 2>"$TEST_TMP/rail.err" < /dev/null
}
author() { # <model>
  rm -f "$STUB_REC"
  "$REPO_ROOT/scripts/dispatch-author.sh" --runner claude-native --model "$1" --prompt-file "$TEST_TMP/p.txt" --bin "$STUB" --timeout 20s 2>"$TEST_TMP/rail.err" < /dev/null
}
called() { [ -f "$STUB_REC" ] && echo called || echo not-called; }

# ─── dispatch-review.sh ───
OUT=$(review "$REPO_ROOT/scripts" claude-opus); RC=$?
assert_not_contains "$OUT" "precondition_failed" "review: bare claude-opus is not a precondition failure (rc $RC)"
assert_contains "$(cat "$TEST_TMP/rail.err")" "NOTE — claude-native model check" "review: bare claude-opus prints a NOTE"
assert_eq "$(called)" "called" "review: claude is still started"
assert_contains "$(cat "$STUB_REC")" "--model claude-opus" "review: the bare name reaches the CLI"
OUT=$(review "$REPO_ROOT/scripts" claude-opus-5-5); RC=$?
assert_not_contains "$OUT" "precondition_failed" "review: full id is not refused"
assert_contains "$(cat "$STUB_REC")" "--model claude-opus-5-5" "review: full id reaches the CLI"
OUT=$(review "$REPO_ROOT/scripts" opus); RC=$?
assert_not_contains "$OUT" "precondition_failed" "review: opus alias is not refused"
assert_contains "$(cat "$STUB_REC")" "--model opus" "review: alias reaches the CLI"

# ─── dispatch-author.sh (consult and plan-review both go through it) ───
OUT=$(author claude-opus); RC=$?
assert_not_contains "$OUT" "precondition_failed" "author: bare claude-opus is not a precondition failure (rc $RC)"
assert_contains "$(cat "$TEST_TMP/rail.err")" "NOTE — claude-native model check" "author: bare claude-opus prints a NOTE"
assert_eq "$(called)" "called" "author: claude is still started"
OUT=$(author claude-opus-5-5); RC=$?
assert_not_contains "$OUT" "precondition_failed" "author: full id is not refused"
assert_eq "$(called)" "called" "author: full id starts claude"

# ─── dispatch-hetero.sh ───
SBX="$TEST_TMP/hsbx"; mkdir -p "$SBX"
(cd "$SBX" && git init -q && git config user.email t@example.com && git config user.name T && git commit -q --allow-empty -m x)
mkdir -p "$TEST_TMP/bin"
ln -sf "$STUB" "$TEST_TMP/bin/claude"
OUT=$(cd "$SBX" && PATH="$TEST_TMP/bin:$PATH" "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner claude-native --pin-reason "test fixture" --model claude-opus --branch b1 --prompt-file "$TEST_TMP/p.txt" 2>&1 < /dev/null); RC=$?
assert_contains "$OUT" "NOTE — claude-native model check" "hetero: bare claude-opus prints a NOTE"
assert_not_contains "$OUT" "claude-native refused: model" "hetero: bare claude-opus is not refused"

# ─── resolver reviewer_engine path: template copy with reviewer_engine: claude-opus ───
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/no-config.json" AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"
# The roster is the only place seats live: the repo file keeps a dated reviewer override.
cat > "$TEST_TMP/tpl.md" <<'SEAT'
- override: reviewer | until 2099-01-01 | test fixture seat
- reviewer_engine: claude-opus
- reviewer_runner: claude-native
- reviewer_effort: high
SEAT
# Pin the consult/discuss switches explicitly so the fixture never rides a changed default (the
# consult-discuss-switch suite's Population B rule). Appended last; a later key line wins.
cat >> "$TEST_TMP/tpl.md" <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
R_ENGINE=$(cd "$TEST_TMP" && REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/tpl.md" "$REPO_ROOT/scripts/resolve-review-loop.sh" --field reviewer_engine 2>/dev/null)
R_RUNNER=$(cd "$TEST_TMP" && REVIEW_LOOP_CONFIG_OVERRIDE="$TEST_TMP/tpl.md" "$REPO_ROOT/scripts/resolve-review-loop.sh" --field reviewer_runner 2>/dev/null)
assert_eq "$R_ENGINE/$R_RUNNER" "claude-opus/claude-native" "resolver passes the configured reviewer_engine through unchanged"
# The missing config files are only for the resolver lookup. Left set, they fail supplier-preflight before the model check.
unset AUTOPILOT_CONFIG_FILE AUTOPILOT_TOPOLOGY_FILE
OUT=$(review "$REPO_ROOT/scripts" "$R_ENGINE"); RC=$?
assert_contains "$(cat "$TEST_TMP/rail.err")" "NOTE — claude-native model check" "resolver -> dispatch-review: the resolved bare name is noted"
assert_eq "$(called)" "called" "resolver -> dispatch-review: claude is still started"

# ─── negative control: dispatch-review.sh without its check starts claude with the bad model ───
MUT="$TEST_TMP/mut"; mkdir -p "$MUT"; cp -r "$REPO_ROOT/scripts" "$MUT/scripts"; ln -s "$REPO_ROOT/src" "$MUT/src"
node -e '
  const fs = require("fs"); const f = process.argv[1];
  const o = "seat-model-id.js\" check \"$MODEL\" 2>&1)\"";
  const s = fs.readFileSync(f, "utf8"); if (s.split(o).length !== 2) { console.error("MUTATION TARGET NOT UNIQUE"); process.exit(3); }
  fs.writeFileSync(f, s.replace(o, () => "seat-model-id.js\" check opus 2>&1)\""));' "$MUT/scripts/dispatch-review.sh" || fail "mutation setup failed"
OUT=$(review "$MUT/scripts" claude-opus); RC=$?
assert_eq "$(called)" "called" "negative control: a forced-passing check still starts claude"
assert_not_contains "$(cat "$TEST_TMP/rail.err")" "NOTE — claude-native model check" "negative control: a passing check prints no NOTE"
assert_contains "$(cat "$STUB_REC" 2>/dev/null)" "--model claude-opus" "negative control: the bad model reaches the CLI argv"

finalize_test
