#!/usr/bin/env bash
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
# Scoped worktree removal (Fleet-Task 01MAVHAE01V2YA1SP9XVHX5YJ9):
# dispatch teardown must deregister ONLY the worktree it created. A global
# `git worktree prune` drops registrations whose directory is merely invisible
# (masked by a sandbox tmpfs, or renamed aside by this suite) — someone else's
# live worktree loses its registration. Each case below keeps a second
# worktree ("others") under $TEST_TMP/<case>/others/wt, hides its parent
# directory while the script under test runs, and asserts after the run — with
# the environment visible again — that the others registration survives.
#
#   A. dispatch-review.sh --head-sha pin teardown (clean + dirty pin worktree).
#   B. dispatch-hetero.sh target pre-commit disposable worktree (clean + dirty).
#   C. dispatch-hetero.sh --reuse-branch stale holder: really gone (C1),
#      holder's parent hidden (C2), holder gone but locked (C3).
#
# Scripts under test come from $SUT (SCOPED_RM_SCRIPTS_DIR) so this suite can
# be pointed at an older tree to show the others-registration assertions red.
# Fake engines only; no network. `run_hidden` hides a directory with bwrap
# when a namespace can start, else by renaming it aside for the run.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_FLEET_TASK
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

SUT="${SCOPED_RM_SCRIPTS_DIR:-$REPO_ROOT/scripts}"
REVIEW_SCRIPT="$SUT/dispatch-review.sh"
HETERO_SCRIPT="$SUT/dispatch-hetero.sh"
[ -x "$REVIEW_SCRIPT" ] || fail "review script not executable: $REVIEW_SCRIPT"
[ -x "$HETERO_SCRIPT" ] || fail "hetero script not executable: $HETERO_SCRIPT"

unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_REVIEW_LANE=autopilot
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_DISPATCH_END_SWEEP=0
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capability"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export TMPDIR="$TEST_TMP/tmp"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_LIVE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TMPDIR"
chmod 700 "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN=t
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

PROMPT="$TEST_TMP/prompt.txt"
printf 'make a small edit\n' > "$PROMPT"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
cat > "$BINDIR/grok" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  printf 'Available models\n\ncursor-grok-4.6-high - Grok 4.6 (high)\n'
  exit 0
fi
if [ "${1:-}" = "--version" ]; then echo stub; exit 0; fi
cat >/dev/null
printf '%s\n' "${STUB_CONTENT:-clean edit}" > result.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$BINDIR/grok"

json_field() {
  node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); let v=o; for(const k of process.argv[1].split("."))v=v==null?undefined:v[k]; process.stdout.write(v===undefined?"<absent>":JSON.stringify(v));' "$1"
}
last_json() { printf '%s\n' "$1" | sed -n '/^{/h; ${x;p;}' ; }
wt_count() { git -C "$1" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true; }
wt_list() { git -C "$1" worktree list --porcelain 2>/dev/null; }

# run_hidden <dir> <command...>: make <dir> invisible to the command, restore
# it afterwards, and pass the command's exit code through. bwrap when a
# namespace starts (probe first); otherwise rename aside and back.
if bwrap --die-with-parent --ro-bind / / --dev /dev --proc /proc -- true >/dev/null 2>&1; then
  HIDE_MODE="bwrap"
else
  HIDE_MODE="rename"
fi
echo "run_hidden: using $HIDE_MODE"
run_hidden() {
  local hide="$1"; shift
  if [ "$HIDE_MODE" = "bwrap" ]; then
    # bwrap execs a program, not a shell function: carry the run_* functions and
    # the variables they read into a child bash.
    local _state
    _state="$(declare -f run_a run_b run_c; declare -p REVIEW_SCRIPT HETERO_SCRIPT TEST_TMP BINDIR PROMPT TARGET A_REPO A_NEW A_DIFF 2>/dev/null)"
    local _hide_args=(--tmpfs "$hide")
    if [ -n "${HIDE_SRC:-}" ]; then _hide_args=(--bind "$HIDE_SRC" "$hide"); fi
    bwrap --die-with-parent --ro-bind / / --dev /dev --proc /proc \
      --bind "$TEST_TMP" "$TEST_TMP" "${_hide_args[@]}" -- \
      bash -c 'eval "$1"; shift; "$@"' bwrap-child "$_state" "$@"
    return $?
  fi
  local _hidden="${hide}.hidden-$$"
  mv "$hide" "$_hidden" || return 1
  "$@"; local rc=$?
  mv "$_hidden" "$hide" || fail "run_hidden: restore failed for $hide"
  return $rc
}

# make_others <repo> <case>: a second, unrelated worktree on its own branch,
# under $TEST_TMP/<case>/others/wt. Sets OTHERS_WT / OTHERS_BRANCH.
make_others() {
  local repo="$1" case="$2"
  OTHERS_WT="$TEST_TMP/$case/others/wt"
  OTHERS_BRANCH="others/$case"
  git -C "$repo" checkout -q -b "$OTHERS_BRANCH"
  printf 'other worktree\n' > "$repo/other.txt"
  git -C "$repo" add other.txt
  git -C "$repo" -c user.email=t@t -c user.name=t commit -qm "others base"
  git -C "$repo" checkout -q develop
  git -C "$repo" worktree add -q "$OTHERS_WT" "$OTHERS_BRANCH"
}
assert_others_present() { # <repo> <label>
  assert_contains "$(wt_list "$1")" "worktree $OTHERS_WT" "$2: others registration survives"
}

# ---------------------------------------------------------------- A. review pin
# Clean fake reviewer: framed SHIP verdict, reads the pinned commit.
A_STUB_CLEAN="$TEST_TMP/a-stub-clean"
cat > "$A_STUB_CLEAN" <<'EOF'
#!/usr/bin/env bash
prompt="$(cat)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | head -n1)"
[ -n "$begin" ] && [ -n "$end" ] || exit 0
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=subject.txt; evidence=file seen in cwd; conclusion=no blocking failure\n%s\n' "$begin" "$end"
EOF
chmod +x "$A_STUB_CLEAN"
# Dirty fake reviewer: leaves an untracked file in its own (pin) cwd.
A_STUB_DIRTY="$TEST_TMP/a-stub-dirty"
cat > "$A_STUB_DIRTY" <<'EOF'
#!/usr/bin/env bash
printf 'uncommitted\n' > headlock-dirty.txt
exec "$A_STUB_CLEAN"
EOF
chmod +x "$A_STUB_DIRTY"
export A_STUB_CLEAN

make_a_repo() { # <case> → A_REPO, A_OLD, A_NEW, A_DIFF
  A_REPO="$TEST_TMP/$1/repo"
  mkdir -p "$A_REPO"
  git -C "$A_REPO" init -q -b develop
  git -C "$A_REPO" config user.email t@t; git -C "$A_REPO" config user.name t
  git -C "$A_REPO" config core.hooksPath /dev/null
  printf 'old\n' > "$A_REPO/subject.txt"
  git -C "$A_REPO" add -A; git -C "$A_REPO" commit -qm one
  A_OLD="$(git -C "$A_REPO" rev-parse HEAD)"
  printf 'new\n' > "$A_REPO/subject.txt"
  git -C "$A_REPO" add -A; git -C "$A_REPO" commit -qm two
  A_NEW="$(git -C "$A_REPO" rev-parse HEAD)"
  git -C "$A_REPO" switch -q --detach "$A_OLD"
  A_DIFF="$TEST_TMP/$1/pinned.diff"
  printf 'diff --git a/subject.txt b/subject.txt\n' > "$A_DIFF"
}
run_a() { # <stub> <run-id> <errfile>
  ( cd "$A_REPO" && "$REVIEW_SCRIPT" --runner codex --model gpt-5.5 \
      --diff-file "$A_DIFF" --bin "$1" --head-sha "$A_NEW" --run-id "$2" ) 2>"$3"
}

# A-clean: pin worktree is removed and deregistered; others (hidden) survives.
make_a_repo a-clean
make_others "$A_REPO" a-clean
git -C "$A_REPO" switch -q --detach "$A_OLD"  # make_others moved the caller onto develop
A_ERR="$TEST_TMP/a-clean.err"
OUT="$(run_hidden "$TEST_TMP/a-clean/others" run_a "$A_STUB_CLEAN" a-clean "$A_ERR")" || RC=$?
assert_eq "0" "${RC:-0}" "A-clean: pinned review exits 0"
RC=""
assert_contains "$OUT" '"status": "reviewed"' "A-clean: review is reviewed"
assert_eq "2" "$(wt_count "$A_REPO")" "A-clean: only main + others remain registered"
assert_others_present "$A_REPO" "A-clean"
assert_eq "0" "$(find "$TMPDIR" -maxdepth 2 -type d -name 'dispatch-review-headlock-*' 2>/dev/null | wc -l | tr -d ' ')" "A-clean: no headlock temp dir left under TMPDIR"
assert_eq "$A_OLD" "$(git -C "$A_REPO" rev-parse HEAD)" "A-clean: caller HEAD unchanged"

# A-dirty: uncommitted content in the pin worktree keeps the directory,
# its registration, and the file; the retained path is named with 保留.
make_a_repo a-dirty
make_others "$A_REPO" a-dirty
git -C "$A_REPO" switch -q --detach "$A_OLD"  # make_others moved the caller onto develop
A_ERR="$TEST_TMP/a-dirty.err"
OUT="$(run_hidden "$TEST_TMP/a-dirty/others" run_a "$A_STUB_DIRTY" a-dirty "$A_ERR")" || RC=$?
assert_eq "0" "${RC:-0}" "A-dirty: pinned review exits 0"
RC=""
PIN_WT="$(git -C "$A_REPO" worktree list --porcelain | sed -n 's/^worktree \(.*dispatch-review-headlock-.*\/wt\)$/\1/p' | head -n1)"
[ -n "$PIN_WT" ] || fail "A-dirty: pin worktree registration missing after dirty run"
[ -d "$PIN_WT" ] || fail "A-dirty: dirty pin worktree directory retained"
assert_file_exists "$PIN_WT/headlock-dirty.txt" "A-dirty: uncommitted file retained"
assert_contains "$(cat "$A_ERR")" "$PIN_WT" "A-dirty: stderr names the retained pin worktree"
assert_contains "$(cat "$A_ERR")" "保留" "A-dirty: stderr says the pin worktree is retained"
assert_others_present "$A_REPO" "A-dirty"

# ------------------------------------------------- B. target pre-commit check
new_target() {
  TARGET="$TEST_TMP/target-$1"
  mkdir -p "$TARGET"
  git -C "$TARGET" init -q -b develop
  git -C "$TARGET" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
}
run_b() { # <name> <branch> <errfile>
  local name="$1" branch="$2" errfile="$3"
  export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  ( cd "$TARGET" && timeout 150 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
      AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" STUB_CONTENT="${CONTENT:-clean edit}" \
      "$HETERO_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
      --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 \
      --grok-bin "$BINDIR/grok" --branch "$branch" --prompt-file "$PROMPT" \
      --timeout 15s ) 2>"$errfile"
}

# B-clean: disposable pre-commit worktree is removed; others (hidden) survives.
new_target b-clean
make_others "$TARGET" b-clean
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TARGET/.git/hooks/pre-commit"; chmod +x "$TARGET/.git/hooks/pre-commit"
B_ERR="$TEST_TMP/b-clean.err"
OUT="$(run_hidden "$TEST_TMP/b-clean/others" run_b b-clean "feat/b-clean-$RANDOM" "$B_ERR")" || RC=$?
assert_eq "0" "${RC:-0}" "B-clean: dispatch exits 0"
RC=""
JSON="$(last_json "$OUT")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "B-clean: committed"
assert_eq "0" "$(wt_list "$TARGET" | grep -c 'autopilot-target-precommit-')" "B-clean: pre-commit worktree registration is gone"
assert_others_present "$TARGET" "B-clean"
assert_eq "0" "$(find "$TMPDIR" -maxdepth 1 -name 'autopilot-target-precommit-*' 2>/dev/null | wc -l | tr -d ' ')" "B-clean: no target-precommit temp left under TMPDIR"

# B-dirty: the hook writes a new file in the disposable worktree; that
# directory, its registration and the file are kept, path + 保留 reported.
new_target b-dirty
make_others "$TARGET" b-dirty
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\nprintf "hook artifact\\n" > hook-artifact.txt\nexit 0\n' > "$TARGET/.git/hooks/pre-commit"
chmod +x "$TARGET/.git/hooks/pre-commit"
B_ERR="$TEST_TMP/b-dirty.err"
OUT="$(run_hidden "$TEST_TMP/b-dirty/others" run_b b-dirty "feat/b-dirty-$RANDOM" "$B_ERR")" || RC=$?
assert_eq "0" "${RC:-0}" "B-dirty: dispatch exits 0"
RC=""
JSON="$(last_json "$OUT")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "B-dirty: committed"
PRE_WT="$(git -C "$TARGET" worktree list --porcelain | sed -n 's/^worktree \(.*autopilot-target-precommit-.*\)$/\1/p' | head -n1)"
[ -n "$PRE_WT" ] || fail "B-dirty: disposable pre-commit worktree registration missing after dirty hook"
[ -d "$PRE_WT" ] || fail "B-dirty: dirty pre-commit worktree directory retained"
assert_file_exists "$PRE_WT/hook-artifact.txt" "B-dirty: hook-written file retained"
_B_COMBINED="$(cat "$B_ERR" 2>/dev/null; grep -R -h . "$TEST_TMP/runs-b-dirty" 2>/dev/null || true)"
assert_contains "$_B_COMBINED" "$PRE_WT" "B-dirty: stderr/log names the retained pre-commit worktree"
assert_contains "$_B_COMBINED" "保留" "B-dirty: stderr/log says the pre-commit worktree is retained"
assert_others_present "$TARGET" "B-dirty"

# ------------------------------------------------------- C. --reuse-branch
case_branch() { printf 'feat/c-%s-%s\n' "$1" "$RANDOM"; }
make_holder() { # <holder-path> <branch> — worktree holding <branch>, marker set
  local holder="$1" branch="$2"
  mkdir -p "$(dirname "$holder")"
  git -C "$TARGET" worktree add -q "$holder" "$branch"
  cat > "$holder/.autopilot-worktree" <<MARKER
created_at=1
branch=$branch
base_sha=$(git -C "$holder" rev-parse HEAD)
run_id=other-run
root_run_id=other-root
loop_id=other-loop
schema=2
MARKER
  printf '%s' "$holder"
}
run_c() { # <name> <branch> <errfile> [extra flags]
  local name="$1" branch="$2" errfile="$3"; shift 3
  export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  ( cd "$TARGET" && timeout 150 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
      AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" STUB_CONTENT="${CONTENT:-clean edit}" \
      AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/orphans-$name" \
      "$HETERO_SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
      --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 \
      --grok-bin "$BINDIR/grok" --branch "$branch" --prompt-file "$PROMPT" \
      --timeout 15s "$@" ) 2>"$errfile"
}
seed_holder_branch() { # <branch> — branch one commit ahead of develop
  git -C "$TARGET" checkout -q -b "$1"
  printf 'retained base\n' > "$TARGET/retained.txt"
  git -C "$TARGET" add retained.txt
  git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
  git -C "$TARGET" checkout -q develop
}

# C1: holder really rm -rf'd (parent still present): same branch is re-attached,
# others (hidden) registration survives.
new_target c1
make_others "$TARGET" c1
HB="$(case_branch c1)"; seed_holder_branch "$HB"
HOLDER="$TEST_TMP/c1/holders/holder"
make_holder "$HOLDER" "$HB" >/dev/null
HOLDER_HEAD="$(git -C "$HOLDER" rev-parse HEAD)"
rm -rf "$HOLDER"
assert_contains "$(wt_list "$TARGET")" "branch refs/heads/$HB" "C1 fixture: stale holder registration present before dispatch"
C_ERR="$TEST_TMP/c1.err"
OUT="$(run_hidden "$TEST_TMP/c1/others" run_c c1 "$HB" "$C_ERR" --reuse-branch)" || RC=$?
assert_eq "0" "${RC:-0}" "C1: dispatch exits 0"
RC=""
JSON="$(last_json "$OUT")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "C1: committed"
assert_eq "$HB" "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "C1: same branch reused, no -c fork"
assert_eq "$HOLDER_HEAD" "$(git -C "$TARGET" rev-parse "$HB~1")" "C1: wrapper commit sits on the original tip"
assert_eq "0" "$(wt_list "$TARGET" | grep -c -F -x "worktree $HOLDER")" "C1: the gone holder's registration is removed"
assert_others_present "$TARGET" "C1"

# C2: holder's parent directory is hidden with others. The rail cannot confirm
# the holder is gone: it must stop (non-zero or not committed), say 無法確認,
# and keep the holder's registration.
new_target c2
make_others "$TARGET" c2
HB="$(case_branch c2)"; seed_holder_branch "$HB"
# Holder lives under the same "others" parent so one hide masks both.
HOLDER="$TEST_TMP/c2/others/holder"
make_holder "$HOLDER" "$HB" >/dev/null
C_ERR="$TEST_TMP/c2.err"
OUT="$(run_hidden "$TEST_TMP/c2/others" run_c c2 "$HB" "$C_ERR" --reuse-branch)" || RC=$?
_RC="${RC:-0}"; RC=""
JSON="$(last_json "$OUT")"
_STATUS="$(printf '%s' "$JSON" | json_field status)"
if [ "$_RC" != "0" ] || [ "$_STATUS" != '"committed"' ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "C2: dispatch did not stop (rc=$_RC status=$_STATUS)"
fi
_C_COMBINED="$(printf '%s\n' "$OUT"; cat "$C_ERR" 2>/dev/null || true)"
assert_contains "$_C_COMBINED" "無法確認" "C2: output says the holder cannot be confirmed"
assert_contains "$(wt_list "$TARGET")" "worktree $HOLDER" "C2: holder registration survives"
assert_others_present "$TARGET" "C2"

# C3: holder really gone but its registration is locked: registration stays,
# rail continues on a -c branch and reports 保留.
new_target c3
make_others "$TARGET" c3
HB="$(case_branch c3)"; seed_holder_branch "$HB"
HOLDER="$TEST_TMP/c3/holders/holder"
make_holder "$HOLDER" "$HB" >/dev/null
git -C "$TARGET" worktree lock "$HOLDER"
rm -rf "$HOLDER"
C_ERR="$TEST_TMP/c3.err"
OUT="$(run_hidden "$TEST_TMP/c3/others" run_c c3 "$HB" "$C_ERR" --reuse-branch)" || RC=$?
assert_eq "0" "${RC:-0}" "C3: dispatch exits 0"
RC=""
JSON="$(last_json "$OUT")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "C3: committed"
CONT="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
case "$CONT" in
  "${HB}-c"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "C3: locked holder must fork a -c branch, got $CONT" ;;
esac
assert_contains "$(wt_list "$TARGET")" "worktree $HOLDER" "C3: locked holder registration survives"
assert_contains "$(cat "$C_ERR")" "保留" "C3: stderr says the locked holder is retained"
assert_others_present "$TARGET" "C3"

# C4: the holder's parent exists, but an ancestor of it is bind-mounted with a
# decoy. The direct parent looks normal (no mountpoint, real fstype), so only
# the ancestor mount-point comparison can confirm the holder is unverifiable.
if [ "$HIDE_MODE" = "bwrap" ]; then
  new_target c4
  HB="$(case_branch c4)"; seed_holder_branch "$HB"
  HOLDER="$TEST_TMP/c4/anc/holders/holder"
  make_holder "$HOLDER" "$HB" >/dev/null
  mkdir -p "$TEST_TMP/c4/decoy/holders"
  C_ERR="$TEST_TMP/c4.err"
  HIDE_SRC="$TEST_TMP/c4/decoy"
  OUT="$(run_hidden "$TEST_TMP/c4/anc" run_c c4 "$HB" "$C_ERR" --reuse-branch)" || RC=$?
  HIDE_SRC=""
  _RC="${RC:-0}"; RC=""
  JSON="$(last_json "$OUT")"
  _STATUS="$(printf '%s' "$JSON" | json_field status)"
  if [ "$_RC" != "0" ] || [ "$_STATUS" != '"committed"' ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "C4: dispatch did not stop (rc=$_RC status=$_STATUS)"
  fi
  _C_COMBINED="$(printf '%s\n' "$OUT"; cat "$C_ERR" 2>/dev/null || true)"
  assert_contains "$_C_COMBINED" "無法確認" "C4: output says the holder cannot be confirmed"
  assert_contains "$(wt_list "$TARGET")" "worktree $HOLDER" "C4: holder registration survives"
else
  echo "C4 skipped: needs bwrap"
fi

# C5: `mountpoint` exists but cannot work (exits 1 even for /). That must read
# as unconfirmable, never as "not a mount point".
new_target c5
HB="$(case_branch c5)"; seed_holder_branch "$HB"
HOLDER="$TEST_TMP/c5/holders/holder"
make_holder "$HOLDER" "$HB" >/dev/null
rm -rf "$HOLDER"
mkdir -p "$TEST_TMP/c5/bin"
printf '#!/usr/bin/env bash\nexit 1\n' > "$TEST_TMP/c5/bin/mountpoint"; chmod +x "$TEST_TMP/c5/bin/mountpoint"
C_ERR="$TEST_TMP/c5.err"
OUT="$(PATH="$TEST_TMP/c5/bin:$PATH" run_c c5 "$HB" "$C_ERR" --reuse-branch)" || RC=$?
RC=""
_C_COMBINED="$(printf '%s\n' "$OUT"; cat "$C_ERR" 2>/dev/null || true)"
assert_contains "$_C_COMBINED" "無法確認" "C5: a broken mountpoint command stops the dispatch"
assert_contains "$(wt_list "$TARGET")" "worktree $HOLDER" "C5: holder registration survives"

finalize_test
