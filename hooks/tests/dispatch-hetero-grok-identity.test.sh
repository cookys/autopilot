# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# Regression + negative-control test for detached grok wrapper-commit git authorship.
# Verifies that detached dispatch-hetero.sh (--runner grok with --ledger/--run-id/--stage)
# commits with the worktree/repo's git config user.name/user.email under a temp HOME
# (never placeholder-id) and passes .githooks/lib/test-identity-gate.sh push checks.
#
# Negative control: removing IDENTITY_SNAP_NAME and IDENTITY_SNAP_EMAIL from
# dispatch_detached_run()'s state serialization turns the detached grok commit RED
# (wrapper commit fails closed with no commit instead of committing with repo identity).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

TEST_NAME="dispatch-hetero-grok-identity"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"

# Drop any inherited push/protocol boundary env vars (e.g. when run inside a dispatch-hetero worker)
# so the test's own local fixture repo can push to its temp bare origin.
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

export AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_DISPATCH_USAGE=off
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-store"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
export AUTOPILOT_SETTLE_MS=0
export DISPATCH_QUIET=1
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR"

# Outer userns sandboxes cannot nest bwrap; only disable nonclaude-home-deny when bwrap cannot start.
if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

# Dedicated empty temp HOME (never touches the operator's real HOME or gitconfig).
TEMP_HOME="$(mktemp -d "$TEST_TMP/temp-home-XXXXXX")"

# Bare origin + clone so refs/remotes/origin/develop exists for test-identity-gate push checks.
ORIGIN="$TEST_TMP/origin.git"
SBX="$TEST_TMP/repo"
git init --bare -q -b develop "$ORIGIN"
git clone -q "$ORIGIN" "$SBX" 2>/dev/null
git -C "$SBX" checkout -q -b develop 2>/dev/null || true
git -C "$SBX" config user.name "Grok Repo Author"
git -C "$SBX" config user.email "u76fe0940@users.noreply.github.com"
git -C "$SBX" config commit.gpgsign false
git -C "$SBX" commit -q --allow-empty -m "base"
git -C "$SBX" push -q -u origin develop
BASE_SHA="$(git -C "$SBX" rev-parse HEAD)"

# Linked worktree off $SBX to verify worktree-launched detached grok dispatches as well.
WT_CALLER="$TEST_TMP/caller-wt"
git -C "$SBX" worktree add -q -b chore/caller-wt "$WT_CALLER" develop

STUB_GROK="$TEST_TMP/stub-grok"
cat > "$STUB_GROK" <<'EOF'
#!/usr/bin/env bash
case " $* " in
  *" __autopilot_probe__ "*)
    echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: xhigh, high, medium, low" >&2
    exit 2 ;;
esac
if [ "${1:-}" = "--version" ]; then echo "grok-cli 0.2.111 (test stub)"; exit 0; fi
printf 'grok detached edit\n' >> grok-identity-fixture.txt
EOF
chmod +x "$STUB_GROK"

PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01M9DF3QS69B64GQE0WWXFEM33\nEdit grok-identity-fixture.txt\n' > "$PROMPT"

json_get() {
  node -e '
    const lines = String(process.argv[1] || "").split(/\r?\n/).reverse();
    const raw = lines.find((l) => l.trim().startsWith("{"));
    if (!raw) { process.stdout.write("<no-json>"); process.exit(0); }
    const o = JSON.parse(raw); const k = process.argv[2];
    if (!(k in o)) process.stdout.write("<absent>");
    else process.stdout.write(o[k] === null ? "<null>" : String(o[k]));
  ' "$1" "$2"
}

check_push_identity_gate() {
  local repo="$1" ref="$2" sha="$3"
  (
    cd "$repo"
    # shellcheck disable=SC1091
    . "$REPO_ROOT/scripts/lib/test-identity.sh"
    __tig_lib_ok=1
    # Source only the push-range helper from .githooks/lib/test-identity-gate.sh
    # (pointing __tig_top at $REPO_ROOT so the repo lib is always found).
    eval "$(sed 's|__tig_top=.*|__tig_top="'"$REPO_ROOT"'"|' "$REPO_ROOT/.githooks/lib/test-identity-gate.sh")"
    printf '%s %s refs/heads/develop %s\n' "$ref" "$sha" "$BASE_SHA" | test_identity_refuse_push_range origin
  )
}

run_detached_grok() {
  local rail="$1" cwd="$2" branch="$3" run_id="$4"
  local ledger_dir="$TEST_TMP/ledger-$run_id"
  local runs_dir="$TEST_TMP/runs-$run_id"
  mkdir -p "$ledger_dir" "$runs_dir"
  local ledger="$ledger_dir/ledger.jsonl"
  bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$ledger" >/dev/null
  OUT="$(
    cd "$cwd" && env \
      -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL \
      -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL \
      -u XDG_CONFIG_HOME -u EMAIL \
      HOME="$TEMP_HOME" \
      GIT_CONFIG_GLOBAL=/dev/null \
      GIT_CONFIG_NOSYSTEM=1 \
      DISPATCH_DETACH=1 \
      AUTOPILOT_DISPATCH_RUNS_DIR="$runs_dir" \
      "$rail" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --context-window off \
        --runner grok --pin-reason "test fixture" --grok-bin "$STUB_GROK" \
        --ledger "$ledger" --run-id "$run_id" --stage implement \
        --branch "$branch" --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/$run_id.err"
  )"
  EXIT=$?
  ERR="$(cat "$TEST_TMP/$run_id.err" 2>/dev/null || true)"
}

# 1. Detached grok dispatch from repo commits with repo user.name/user.email under temp HOME.
run_detached_grok "$SCRIPT" "$SBX" "feat/grok-detached-repo" "grok-id-repo"
[ "$EXIT" -eq 0 ] || printf 'grok-id-repo diagnostic: %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "detached grok from repo exits 0"
assert_eq "committed" "$(json_get "$OUT" status)" "detached grok from repo status is committed"
SHA_1="$(git -C "$SBX" rev-parse feat/grok-detached-repo)"
assert_neq "$BASE_SHA" "$SHA_1" "detached grok created a new commit"
assert_eq "Grok Repo Author" "$(git -C "$SBX" log -1 --pretty=%an "$SHA_1")" "detached grok commit author name matches repo config"
assert_eq "u76fe0940@users.noreply.github.com" "$(git -C "$SBX" log -1 --pretty=%ae "$SHA_1")" "detached grok commit author email matches repo config"
assert_eq "u76fe0940@users.noreply.github.com" "$(git -C "$SBX" log -1 --pretty=%ce "$SHA_1")" "detached grok commit committer email matches repo config"
assert_not_contains "$(git -C "$SBX" log -1 --pretty='%an %ae %cn %ce' "$SHA_1")" "placeholder-id" "detached grok commit never uses placeholder-id"
GATE_OUT="$(check_push_identity_gate "$SBX" "refs/heads/feat/grok-detached-repo" "$SHA_1" 2>&1)"; GATE_RC=$?
assert_eq "0" "$GATE_RC" "test-identity-gate allows pushing detached grok commit ($GATE_OUT)"
KEPT_WT_1="$(json_get "$OUT" worktree)"
[ -n "$KEPT_WT_1" ] && [ -d "$KEPT_WT_1" ] && git -C "$SBX" worktree remove --force "$KEPT_WT_1" >/dev/null 2>&1 || true

# 2. Detached grok dispatch from a linked worktree uses the worktree's git config user.email.
WT_EMAIL="$(git -C "$WT_CALLER" config user.email)"
run_detached_grok "$SCRIPT" "$WT_CALLER" "feat/grok-detached-wt" "grok-id-wt"
[ "$EXIT" -eq 0 ] || printf 'grok-id-wt diagnostic: %s\n%s\n' "$OUT" "$ERR" >&2
assert_eq "0" "$EXIT" "detached grok from linked worktree exits 0"
assert_eq "committed" "$(json_get "$OUT" status)" "detached grok from linked worktree status is committed"
SHA_2="$(git -C "$SBX" rev-parse feat/grok-detached-wt)"
assert_eq "$WT_EMAIL" "$(git -C "$SBX" log -1 --pretty=%ae "$SHA_2")" "detached grok commit author email equals worktree git config user.email"
assert_eq "$WT_EMAIL" "$(git -C "$SBX" log -1 --pretty=%ce "$SHA_2")" "detached grok commit committer email equals worktree git config user.email"
GATE_OUT_2="$(check_push_identity_gate "$SBX" "refs/heads/feat/grok-detached-wt" "$SHA_2" 2>&1)"; GATE_RC_2=$?
assert_eq "0" "$GATE_RC_2" "test-identity-gate allows pushing worktree-launched detached grok commit ($GATE_OUT_2)"
KEPT_WT_2="$(json_get "$OUT" worktree)"
[ -n "$KEPT_WT_2" ] && [ -d "$KEPT_WT_2" ] && git -C "$SBX" worktree remove --force "$KEPT_WT_2" >/dev/null 2>&1 || true

# 3. Negative control for test-identity-gate: a placeholder-id commit IS blocked by the gate.
git -C "$SBX" checkout -q -b feat/placeholder-neg develop
git -C "$SBX" -c user.name="Autopilot" -c user.email="placeholder-id" commit -q --allow-empty -m "bad placeholder"
BAD_SHA="$(git -C "$SBX" rev-parse HEAD)"
git -C "$SBX" checkout -q develop
GATE_BAD_OUT="$(check_push_identity_gate "$SBX" "refs/heads/feat/placeholder-neg" "$BAD_SHA" 2>&1)"; GATE_BAD_RC=$?
assert_neq "0" "$GATE_BAD_RC" "negative control: test-identity-gate blocks placeholder-id commit"
assert_contains "$GATE_BAD_OUT" "test-identity-gate:" "negative control: gate prints diagnostic for placeholder-id"

# 4. Negative control for dispatch_detached_run() serialization:
#    strip IDENTITY_SNAP_NAME and IDENTITY_SNAP_EMAIL from dispatch_detached_run() in a symlinked farm copy.
#    Without serialization, detached grok under temp HOME fails closed and cannot commit.
FARM_ROOT="$TEST_TMP/farm-pre-fix"
FARM_SCRIPTS="$FARM_ROOT/scripts"
mkdir -p "$FARM_SCRIPTS"
for _entry in "$REPO_ROOT"/* "$REPO_ROOT"/.[!.]*; do
  [ -e "$_entry" ] || continue
  _base="$(basename "$_entry")"
  [ "$_base" = "scripts" ] || [ "$_base" = ".git" ] && continue
  ln -s "$_entry" "$FARM_ROOT/$_base"
done
for _entry in "$REPO_ROOT/scripts"/*; do
  [ -e "$_entry" ] || continue
  _base="$(basename "$_entry")"
  [ "$_base" = "dispatch-hetero.sh" ] && continue
  ln -s "$_entry" "$FARM_SCRIPTS/$_base"
done
PRE_FIX_RAIL="$FARM_SCRIPTS/dispatch-hetero.sh"
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  const needle = "IDENTITY_PRE_NAME IDENTITY_PRE_EMAIL IDENTITY_SNAP_NAME IDENTITY_SNAP_EMAIL IDENTITY_REPO_ROOT";
  if (!src.includes(needle)) {
    process.stderr.write("negative control anchor missing in dispatch-hetero.sh\n");
    process.exit(3);
  }
  const mutated = src.replace(needle, "IDENTITY_PRE_NAME IDENTITY_PRE_EMAIL IDENTITY_REPO_ROOT");
  fs.writeFileSync(process.argv[2], mutated, { mode: 0o755 });
' "$SCRIPT" "$PRE_FIX_RAIL" || fail "negative control: failed to build pre-fix dispatch-hetero.sh mutant"

run_detached_grok "$PRE_FIX_RAIL" "$SBX" "feat/grok-detached-neg" "grok-id-neg"
assert_neq "0" "$EXIT" "negative control: without IDENTITY_SNAP serialization detached grok fails (does not exit 0)"
assert_neq "committed" "$(json_get "$OUT" status)" "negative control: without IDENTITY_SNAP serialization detached grok does not commit"
assert_eq "$BASE_SHA" "$(git -C "$SBX" rev-parse feat/grok-detached-neg 2>/dev/null || echo "$BASE_SHA")" "negative control: no commit landed without IDENTITY_SNAP serialization"
KEPT_WT_NEG="$(json_get "$OUT" worktree)"
[ -n "$KEPT_WT_NEG" ] && [ -d "$KEPT_WT_NEG" ] && git -C "$SBX" worktree remove --force "$KEPT_WT_NEG" >/dev/null 2>&1 || true

git -C "$SBX" worktree remove --force "$WT_CALLER" >/dev/null 2>&1 || true
finalize_test
