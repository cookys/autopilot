# fast-gate: full-only (re-invokes dispatch-review.sh / dispatch-author.sh; over 10s)
#!/usr/bin/env bash
# dispatch-claude-md-isolation.test.sh — the review/author Claude CLI sub-seats must NOT
# load CLAUDE.md / .claude/CLAUDE.md from above their working directory (fleet task
# 01MAHB15Z5J0B876MW1Z67MVT2, root-cause fix R): every launch site that passes
# --setting-sources also sets CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 in the child env.
#
# The fake CLI simulates the real CLI's documented behavior: with CLAUDE_CODE_DISABLE_
# CLAUDE_MDS=1 the CLAUDE.md hierarchy is not loaded; without it, a seat one level above
# the child cwd IS loaded (a planted CLAUDE.md, resp. .claude/CLAUDE.md — both positions).
# A loaded hierarchy writes a LOADED marker into the recorded state, so removing the env
# var (mutant) turns every planted-position case red. Verifying that the REAL CLI honors
# the variable is spike work, deliberately NOT part of this suite.
#
# Covered behaviorally: review cc-shim, review claude-native (legacy seeded-credentials
# path), author cc-shim, author claude-native (legacy path). The account-registry launch
# variant of claude-native (claude-account.js run) needs a seeded registry to fake; per the
# task's escape hatch it is covered by a read-the-line assertion instead (both scripts).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_STABLE_POLLS=1
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
. "$(dirname "$0")/lib.sh"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; seed_fake_claude_credentials "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/no-accounts"   # no registry -> the legacy claude-native path
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session_isolation"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_EMPTY_GRACE_MS=2500 AUTOPILOT_STABLE_POLLS=2
# NOTE: no explicit AUTOPILOT_DISPATCH_RUNS_DIR here — the RAM-backed default resolves for
# both rails; a TEST_TMP path under /fast fails the author's private-dir ownership walk on
# hosts whose fast-disk root is not user-owned all the way up.

DR="$REPO_ROOT/scripts/dispatch-review.sh"
AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"

DIFF="$TEST_TMP/d.diff"
cat > "$DIFF" <<'DIFF_EOF'
diff --git a/x.js b/x.js
--- a/x.js
+++ b/x.js
@@ -1 +1 @@
-const a = 1
+const a = 2
DIFF_EOF
PROMPT="$TEST_TMP/prompt.txt"
printf '%s\n' 'Return a small JSON object.' > "$PROMPT"

# Fake claude CLI: records the received CLAUDE_CODE_DISABLE_CLAUDE_MDS value and its cwd,
# simulates the hierarchy load (env unset -> one level above the cwd is checked), then
# answers a valid wrapped review verdict or an authoring body.
FAKEBIN="$TEST_TMP/fakebin"; mkdir -p "$FAKEBIN"
ISO_ENV_FILE="$TEST_TMP/iso.env"; ISO_CWD_FILE="$TEST_TMP/iso.cwd"; ISO_LOAD_FILE="$TEST_TMP/iso.loaded"
cat > "$FAKEBIN/claude" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\${CLAUDE_CODE_DISABLE_CLAUDE_MDS-@UNSET@}" > "$ISO_ENV_FILE"
pwd > "$ISO_CWD_FILE"
: > "$ISO_LOAD_FILE"
if [ "\${CLAUDE_CODE_DISABLE_CLAUDE_MDS:-}" != "1" ]; then
  parent="\$(cd .. && pwd)"
  for p in "CLAUDE.md" ".claude/CLAUDE.md"; do
    [ -f "\$parent/\$p" ] && printf 'LOADED:%s\n' "\$p" >> "$ISO_LOAD_FILE"
  done
fi
prompt="\$(cat)"
case "\$prompt" in
  *AUTOPILOT-AUTHOR-*)
    abegin="\$(printf '%s\\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-AUTHOR-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
    aend="\$(printf '%s\\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
    printf '%s\\n%s\\n%s\\n' "\$abegin" '{"verdict":"READY","findings":[]}' "\$aend"
    ;;
  *)
    begin="\$(printf '%s\\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-REVIEW-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
    end="\$(printf '%s\\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
    printf '%s\\nVERDICT: SHIP-AS-IS\\nFINDINGS: none\\nNO-FINDING-PROOF: checked=isolation fixture seat; evidence=the recorded env file contents; conclusion=no blocking discrepancy observed\\n%s\\n' "\$begin" "\$end"
    ;;
esac
EOF
chmod +x "$FAKEBIN/claude"

# plant_md <seat-root> <CLAUDE.md | .claude/CLAUDE.md>: the file the child would find one
# level above its scratch cwd (the scripts mktemp the cwd under $TMPDIR).
plant_md() {
  local root="$1" what="$2"
  mkdir -p "$root"
  case "$what" in
    CLAUDE.md) printf 'planted hierarchy marker\n' > "$root/CLAUDE.md" ;;
    *) mkdir -p "$root/.claude"; printf 'planted hierarchy marker\n' > "$root/.claude/CLAUDE.md" ;;
  esac
}

# The hermetic author repo of dispatch-author-claude-native.test.sh is not reproduced here:
# this sandbox forbids the file transport for `git clone`, and the author seat runs in a
# scratch cwd with its runs dir redirected, so $REPO_ROOT itself is only read.

# The author rail strictly validates the TMPDIR ownership chain (scripts/lib/runtime-paths.js:
# every parent user- or root-owned); on this suite both rails plant under TEST_TMP, whose
# ancestors are user- or root-owned on every host lib.sh accepts a TEST_TMP on. Each seat
# root is a fresh `mktemp -d` dir under TEST_TMP, so the EXIT trap (cleanup_test_tmp) removes
# them all — no PID-derived path and no manual rm here.
AUTHOR_SEAT_BASE="$(mktemp -d "$TEST_TMP/seatroot-author-XXXXXX")"

# iso_case <tag> <script> <runner> <plant> — runs one seat and asserts the isolation env.
iso_case() {
  local tag="$1" script="$2" runner="$3" plant="$4"
  local base="$TEST_TMP"
  case "$script" in *dispatch-author.sh*) base="$AUTHOR_SEAT_BASE" ;; esac
  local seat_root
  seat_root="$(mktemp -d "$base/seatroot-$tag-XXXXXX")"
  plant_md "$seat_root" "$plant"
  local payload="--diff-file $DIFF"
  case "$script" in *dispatch-author.sh*) payload="--prompt-file $PROMPT" ;; esac
  case "$runner" in
    cc-shim)
      TMPDIR="$seat_root" ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN=tok-iso \
        bash "$script" --runner cc-shim --model mini $payload \
        --bin "$FAKEBIN/claude" --timeout 30s > "$TEST_TMP/out-$tag.json" 2> "$TEST_TMP/err-$tag.txt" ;;
    claude-native)
      TMPDIR="$seat_root" bash "$script" --runner claude-native --model claude-fable-5 $payload \
        --bin "$FAKEBIN/claude" --timeout 30s > "$TEST_TMP/out-$tag.json" 2> "$TEST_TMP/err-$tag.txt" ;;
  esac
  local rc=$?
  assert_eq "0" "$rc" "$tag: seat reviewed/authored (rc=$rc; stderr: $(head -c 200 "$TEST_TMP/err-$tag.txt"))"
  assert_eq "1" "$(cat "$ISO_ENV_FILE")" "$tag: the child env carries CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"
  assert_eq "" "$(cat "$ISO_LOAD_FILE")" "$tag: planted $plant was NOT loaded (env var set)"
  # The child cwd sits directly under the planted root (its parent holds the planted file).
  # dirname (lexical) because the seat script deletes the child cwd on its exit path.
  local parent
  parent="$(dirname "$(cat "$ISO_CWD_FILE")")"
  assert_eq "$seat_root" "$parent" "$tag: child cwd is the scratch dir under TMPDIR (plant is one level up)"
}

# ── positive: all four paths get the env var and load nothing ──
iso_case review-ccshim   "$DR"     cc-shim       "CLAUDE.md"
iso_case review-cnative  "$DR"     claude-native ".claude/CLAUDE.md"
iso_case author-ccshim   "$AUTHOR" cc-shim       "CLAUDE.md"
iso_case author-cnative  "$AUTHOR" claude-native ".claude/CLAUDE.md"

# ── negative control: mutants without the env var LOAD the planted hierarchy ──
ISO_MUT="$TEST_TMP/iso-mutant"
cp -a "$REPO_ROOT/scripts" "$ISO_MUT"
sed_mutate "$ISO_MUT/dispatch-review.sh" 's/CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 //g'
sed_mutate "$ISO_MUT/dispatch-author.sh" 's/CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 //g'
mut_case() { # <tag> <script> <runner> <plant>
  local tag="$1" script="$2" runner="$3" plant="$4"
  local base="$TEST_TMP"
  case "$script" in *dispatch-author.sh*) base="$AUTHOR_SEAT_BASE" ;; esac
  local seat_root
  seat_root="$(mktemp -d "$base/seatroot-$tag-XXXXXX")"
  plant_md "$seat_root" "$plant"
  local payload="--diff-file $DIFF"
  case "$script" in *dispatch-author.sh*) payload="--prompt-file $PROMPT" ;; esac
  TMPDIR="$seat_root" ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN=tok-iso \
    bash "$script" --runner cc-shim --model mini $payload \
    --bin "$FAKEBIN/claude" --timeout 30s > /dev/null 2>&1
  assert_contains "$(cat "$ISO_LOAD_FILE")" "LOADED:$plant" \
    "$tag negative control: without the env var the planted $plant IS loaded (positive case is red)"
}
mut_case review-ccshim "$ISO_MUT/dispatch-review.sh" cc-shim "CLAUDE.md"
# The author negative uses the same mutant via cc-shim; the planted position is the other one.
mut_case author-ccshim "$ISO_MUT/dispatch-author.sh" cc-shim ".claude/CLAUDE.md"

# ── account-registry launch sites (claude-account.js run): read-the-line assertion ──
# The behavioral test above fakes the legacy seeded-credentials path; faking the account
# registry here would duplicate dispatch-review-account-rail.test.sh machinery. Both env
# lines feeding the `--pin-default` account launch must carry the isolation variable.
acc_site_ok() {
  awk -v want="CLAUDE_CODE_DISABLE_CLAUDE_MDS=1" '
    /--pin-default/ { if (prev !~ want) bad = 1 }
    { prev = $0 }
    END { exit bad ? 1 : 0 }
  ' "$1"
}
acc_site_ok "$DR" || fail "review: the claude-account.js launch env line lost CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
acc_site_ok "$AUTHOR" || fail "author: the claude-account.js launch env line lost CLAUDE_CODE_DISABLE_CLAUDE_MDS=1"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Exact isolation-site counts per script (non-comment lines carrying the var):
# review = 4 (cc-shim has two launch branches — lane-gateway subshell and direct
# launch — plus the two claude-native launches); author = 3 (its cc-shim launch
# is one shared function reused on retry, plus the two claude-native launches).
# Header doc lines mentioning the variable do not count. Exact counts, not a
# floor: a launch site added or dropped without the var must go red here.
site_count() { grep 'CLAUDE_CODE_DISABLE_CLAUDE_MDS=1' "$1" | grep -cv '^[[:space:]]*#'; }
assert_eq "4" "$(site_count "$DR")" "review: four isolated launch sites"
assert_eq "3" "$(site_count "$AUTHOR")" "author: three isolated launch sites"

finalize_test
