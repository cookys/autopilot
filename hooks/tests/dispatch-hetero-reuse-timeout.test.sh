#!/usr/bin/env bash
# dispatch-hetero-reuse-timeout.test.sh — timeout re-dispatch (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR):
#   (1) inherited-gates: a --reuse-branch attach inherits the killed attempt's commits as the
#       per-attempt DIFF_BASE, but the TARGET pre-commit must still validate the COMPLETE
#       unverified range (the caller's base up to the tip), never the per-attempt delta.
#   (2) retained-worktree: the timed-out attempt's rail-retained worktree holds the branch, so
#       a bare `git worktree add <wt> <branch>` is refused; the attach must release the owned
#       checkout (detach the holder — never delete it) before attaching.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
# The global config carries the operator's lab pre-commit hook (and this host's git identity may
# be global-only): scrub the inherited config namespaces so the fixture repo is hermetic.
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capability"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
# This host's /fast chain has uid-65534 ancestors (runtime-paths.js refuses every private
# directory under them, so a TEST_TMP TMPDIR dies as precondition_failed before the dispatch
# starts): scratch under the worktree's .t/ like the ticket-lock suite, and pin the per-user
# dirs it pins — the orphan-state dir, the XDG_RUNTIME_DIR the tmpdir fallback walks, and the
# ticket-lock dir (the rail derives it from the uid alone, never TMPDIR — the default
# /tmp/autopilot-ticket-locks-<uid> stays untouched on the host; this suite shares one private
# dir instead).
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-reuse-timeout.$$"
mkdir -p "$T_ROOT"
trap 'rm -rf "$T_ROOT"' EXIT
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$T_ROOT/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_LIVE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN=t

# The wrapper commit takes its identity from the SOURCE repo config (global-only on this
# host): pin a fixture identity for the rail's own commit.
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
# bwrap is unavailable on some hosts (unprivileged user namespaces denied); the deny
# sandbox would then die before any worktree. Same override the sibling hetero suites use.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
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

# No-op worker for case (g): exits cleanly having written nothing, so HEAD stays at the
# reuse tip and compute_artifacts' wrapper commit never fires.
cat > "$BINDIR/grok-noop" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "--list-models" ]; then
  printf 'Available models\n\ncursor-grok-4.6-high - Grok 4.6 (high)\n'
  exit 0
fi
if [ "${1:-}" = "--version" ]; then echo stub; exit 0; fi
cat >/dev/null
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$BINDIR/grok-noop"
json_field() {
  node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); let v=o; for(const k of process.argv[1].split("."))v=v==null?undefined:v[k]; process.stdout.write(v===undefined?"<absent>":JSON.stringify(v));' "$1"
}
last_json() { printf '%s\n' "$1" | sed -n '/^{/h; ${x;p;}' ; }
BRANCH=""   # run_case sets BRANCH per case (arg 2 is the pre-created case branch)
new_target() {
  TARGET="$TEST_TMP/target-$1"
  mkdir -p "$TARGET"
  git -C "$TARGET" init -q -b develop
  git -C "$TARGET" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
}
# Fork-style branch name for the pre-created case branch (run_case takes it as arg 2).
case_branch() { printf 'feat/rt-%s-%s\n' "$1" "$RANDOM"; }
run_case() { # <case-name> <pre-created-branch> [extra dispatch flags...]
  local name="$1"; shift
  local branch="$1"; shift
  local out rc=0
  # Extra flags (e.g. --reuse-branch) ride AFTER the script path: env and timeout parse
  # dash-prefixed args as their own options, so they must never sit between the env
  # assignments and the command.
  # Per-case lock dir: lib.sh pins one task id for the whole suite, so cases would share
  # one lock file; the rail's flock descriptor is inherited across the detach boundary and
  # its setsid end-sweep grandchild can still hold the flock when the next case starts
  # (lane_busy). One lock dir per case keeps the isolation real.
  export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
    AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" STUB_CONTENT="${CONTENT:-clean edit}" \
    timeout 30 "${CASE_SCRIPT:-$SCRIPT}" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 15s "$@" 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}
check_result() {
  assert_eq "$(printf '%s' "$JSON" | json_field status)" "\"$1\"" "$3 status"
  assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.status)" "\"$2\"" "$3 target_precommit.status"
}

# Negative control: the same fixture with the gate bypassed commits the FORBIDDEN content and
# passes — proving the hook fixture detects exactly the violation these checks must block.
new_target negative
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null && exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
# Pre-created branch: the killed attempt's FORBIDDEN commit is already on it. The attach must
# validate the COMPLETE unverified range (caller's base up to the tip), never the per-attempt
# delta — the bypassed run must still commit it through.
BRANCH_holder="$(case_branch negative)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'FORBIDDEN inherited\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: FORBIDDEN"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" AUTOPILOT_TARGET_PRECOMMIT_TEST_SKIP=1 run_case negative "$BRANCH_holder" --reuse-branch
assert_eq '"skipped"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "negative control bypass is visible"
echo "NEGATIVE CONTROL RED: bypassed target hook; FORBIDDEN commit status=$(printf '%s' "$JSON" | json_field status)"

# (a) inherited-gates: the retry adopts the killed attempt's commit as DIFF_BASE_SHA, so a
# per-attempt target range would exclude it. The complete unverified range (caller's base up
# to the tip) must still fail on it: status target_precommit_failed, rc 1.
new_target inherited
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null && exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
BRANCH_holder="$(case_branch inherited)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'FORBIDDEN inherited\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: FORBIDDEN"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" run_case inherited "$BRANCH_holder" --reuse-branch
check_result target_precommit_failed fail inherited
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.rc)" '1' "inherited FORBIDDEN rc"
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/$BRANCH_holder" && echo true || echo false)" 'true' "inherited branch commit remains"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "inherited main checkout clean"

# (b) retained-worktree: the rail-retained worktree holds the branch; a bare
# `git worktree add <wt> <branch>` is refused by git. The attach releases the owned checkout
# (detach, never delete) and the run commits. Without the holder-release the dispatch dies
# precondition_failed before the worker ever runs.
new_target retained
BRANCH_holder="$(case_branch retained)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
git -C "$TARGET" worktree add -q "$TEST_TMP/holder retained" "$BRANCH_holder"
# Give this fixture the identity a retained dispatch would have published.
export AUTOPILOT_LOOP_ID=retained-test-loop
cat > "$TEST_TMP/holder retained/.autopilot-worktree" <<MARKER
created_at=1
branch=$BRANCH_holder
base_sha=$(git -C "$TARGET" rev-parse HEAD)
run_id=retained-test-run
root_run_id=retained-test-root
loop_id=$AUTOPILOT_LOOP_ID
schema=2
MARKER
retained_tip="$(git -C "$TEST_TMP/holder retained" rev-parse HEAD)"
BRANCH="$BRANCH_holder" run_case retained "$BRANCH_holder" --reuse-branch
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"committed"' "retained status"
git -C "$TARGET" worktree list --porcelain -z > "$TEST_TMP/worktrees-z"
assert_eq "$(node -e 'const f=require("fs").readFileSync(process.argv[1]).toString().split("\0");process.stdout.write(String(f.includes("worktree "+process.argv[2])))' "$TEST_TMP/worktrees-z" "$TEST_TMP/holder retained")" 'true' "NUL porcelain preserves full holder path"
# The retained holder was detached, not deleted: the dir still holds the preserved candidate.
assert_eq "$(git -C "$TARGET" worktree list --porcelain | grep -c "worktree $TEST_TMP/holder retained" || true)" '1' "retained holder dir still registered"
assert_eq "$(git -C "$TEST_TMP/holder retained" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" 'detached' "retained holder is detached, branch released"
assert_eq "$(git -C "$TEST_TMP/holder retained" rev-parse HEAD 2>/dev/null)" "$retained_tip" "retained holder still holds the branch tip commit"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "retained main checkout clean"

# Foreign main and linked checkouts must never be detached by branch reuse.
for kind in main linked; do
  new_target "foreign-$kind"
  BRANCH_holder="$(case_branch foreign)"
  if [ "$kind" = main ]; then
    git -C "$TARGET" checkout -q -b "$BRANCH_holder"
    holder="$TARGET"
  else
    git -C "$TARGET" branch "$BRANCH_holder"
    holder="$TEST_TMP/foreign-holder"
    git -C "$TARGET" worktree add -q "$holder" "$BRANCH_holder"
    cat > "$holder/.autopilot-worktree" <<MARKER
created_at=1
branch=$BRANCH_holder
base_sha=$(git -C "$holder" rev-parse HEAD)
run_id=other-run
root_run_id=other-root
loop_id=other-loop
schema=2
MARKER
  fi
  run_case "foreign-$kind" "$BRANCH_holder" --reuse-branch
  assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "$kind foreign holder refused"
  assert_contains "$OUT" 'holder is not owned by this dispatch' "$kind foreign holder error"
  assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --short HEAD)" "$kind foreign holder stays attached"
done
unset AUTOPILOT_LOOP_ID

# (c) a clean inherited commit passes: the complete-range gate does not break the happy path.
new_target clean-inherit
BRANCH_holder="$(case_branch clean-inherit)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'clean inherited\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "killed attempt: clean"
git -C "$TARGET" checkout -q develop
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null; then exit 1; fi
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
BRANCH="$BRANCH_holder" run_case clean-inherit "$BRANCH_holder" --reuse-branch
check_result committed pass clean-inherit

# (d) env-activation: ticket-run re-dispatches through AUTOPILOT_HETERO_REUSE_BRANCH=1
# (the env path, no --reuse-branch flag). A timed-out worker may have committed before
# the kill; the retry attaches at that tip and must measure the round's OWN delta from
# the resolved reuse tip. An edit-only retry (writes, never commits) then gets its
# wrapper commit: HEAD != --base (it sits on the inherited tip) must NOT skip capture —
# pre-fix the base check read only the CLI variable REUSE_BRANCH, so the env path kept
# DIFF_BASE_SHA at --base and the edits were left dirty.
new_target env-activate
BRANCH_holder="$(case_branch env-activate)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'killed attempt edit\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "killed attempt: inherited"
git -C "$TARGET" checkout -q develop
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null; then exit 1; fi
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
# Edit-only worker: writes result.txt, never commits (the timed-out-attempt shape the
# wrapper commit exists for).
cat > "$BINDIR/grok-editonly" <<'STUB'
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
chmod +x "$BINDIR/grok-editonly"
run_case_env() { # <case-name> <pre-created-branch> <script> [extra dispatch flags...]
  local name="$1"; shift
  local branch="$1"; shift
  local script="$1"; shift
  local out rc=0
  export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
    AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" AUTOPILOT_HETERO_REUSE_BRANCH=1 \
    STUB_CONTENT="${CONTENT:-clean edit}" \
    timeout 30 "$script" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-editonly" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 15s "$@" 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}
BRANCH="$BRANCH_holder" run_case_env env-activate "$BRANCH_holder" "$SCRIPT"
# The env activation lifts the refusal and attaches at the tip; the edit-only retry's
# delta is measured from the resolved reuse tip, so the wrapper commit captures it.
check_result committed pass env-activate
# Pre-fix the base stayed at --base: HEAD (on the inherited tip) != base skipped the
# wrapper commit, and the uncommitted edit scored dirty with the worktree kept. The
# post-fix committed result must NOT carry either shape.
assert_neq '"dirty"' "$(printf '%s' "$JSON" | json_field status)" "env-activate is not dirty (the edit was captured)"
# files_changed is the ROUND's own delta (DIFF_BASE_SHA..HEAD): the wrapper-captured
# edit only — the inherited commit is excluded, exactly as on the --reuse-branch path.
assert_eq '1' "$(printf '%s' "$JSON" | json_field files_changed)" "env-activate counts only the round's own wrapper-captured edit"
assert_eq '1' "$(printf '%s' "$JSON" | json_field insertions)" "env-activate insertions count only the captured edit"
# The edit really landed on the branch (the inherited commit plus the wrapper commit).
assert_eq 'killed attempt edit' "$(git -C "$TARGET" show "$BRANCH_holder:inherited.txt" 2>/dev/null)" "env-activate inherited commit survived"
assert_eq 'clean edit' "$(git -C "$TARGET" show "$BRANCH_holder:result.txt" 2>/dev/null)" "env-activate wrapper commit captured the edit-only worker's file"
assert_eq '2' "$(git -C "$TARGET" rev-list --count develop.."$BRANCH_holder" 2>/dev/null)" "env-activate branch carries both commits"

# Negative control: revert the fix in a copy (base selection reads only the CLI
# variable again) and re-run the SAME fixture. The edit-only retry must go dirty with
# its edit uncommitted — proving the case-(d) assertions above are red without the fix.
# The mutant lives in a symlink tree of the repo root (the rail sources lib/*.sh and
# reads src/, hooks/, references/ relative to its own dir, so the whole root must be
# reachable). scripts/ is a symlink farm EXCEPT dispatch-hetero.sh, which is a real
# mutated copy: sed_mutant writes through a symlink onto the REAL file (cp refuses,
# same file), so the mutant must be a real file in the farm, never a symlink.
MUT_ROOT="$(mktemp -d "$TEST_TMP/env-activate-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's/ -o \\( "$BRANCH_REUSE" -eq 1 \\)//' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "env-activate-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target env-activate-mutant
BRANCH_holder="$(case_branch env-activate-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'killed attempt edit\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "killed attempt: inherited"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" run_case_env env-activate-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh"
# Pre-fix shape: the env path keeps DIFF_BASE_SHA at --base, HEAD sits on the inherited
# tip, the wrapper-commit guard (HEAD == base && dirty) never fires, and the edits stay
# dirty with the worktree kept (dirty keeps). The status and rc assertions ARE the red.
assert_eq "$RC" '1' "env-activate-mutant exit code is dirty (1)"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"dirty"' "env-activate-mutant status dirty (fix reverted)"
assert_eq "$(git -C "$TARGET" rev-list --count develop.."$BRANCH_holder" 2>/dev/null)" '1' "env-activate-mutant branch carries only the inherited commit (the edit was never committed)"
MUT_WT="$(printf '%s' "$JSON" | json_field worktree | tr -d '"')"
if [ -n "$MUT_WT" ] && [ -d "$MUT_WT" ]; then
  assert_file_exists "$MUT_WT/result.txt" "env-activate-mutant worktree kept with the uncommitted edit"
  assert_contains "$(git -C "$MUT_WT" status --porcelain --ignore-submodules=dirty)" 'result.txt' "env-activate-mutant edit is left dirty (negative control red)"
else
  fail "env-activate-mutant: result JSON has no worktree path"
fi
rm -rf "$MUT_ROOT"

# (e) inherited-content-gates: a --reuse-branch retry must not let an INHERITED commit escape
# the content gates. The killed attempt committed a symlink named for an ignored directory
# (the 308-db shape) before any content validation ran; the retry attaches at that tip
# (--reuse-branch moves the per-attempt DIFF_BASE past the inherited commit) and changes only
# an unrelated clean file. The complete UNVERIFIED range (caller's base up to the tip) must
# still see the inherited symlink: status boundary_rejected, boundary_code
# unsafe_commit_content. Without the fix the content gates read the per-attempt base, the
# symlink sits below it, and the unsafe content ships.
new_target inherited-symlink
BRANCH_holder="$(case_branch inherited-symlink)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf '.venv/\n' > "$TARGET/.gitignore"
git -C "$TARGET" add .gitignore
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "ignore .venv/"
ln -s /tmp/elsewhere "$TARGET/.venv"
git -C "$TARGET" add -A
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: symlink named for an ignored dir"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" run_case inherited-symlink "$BRANCH_holder" --reuse-branch
assert_eq "$RC" '1' "inherited-symlink exit code is 1"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"boundary_rejected"' "inherited-symlink status"
assert_eq "$(printf '%s' "$JSON" | json_field boundary_code)" '"unsafe_commit_content"' "inherited-symlink boundary_code"
assert_contains "$OUT" '.venv' "inherited-symlink names the offending path"
assert_eq '120000' "$(git -C "$TARGET" ls-tree "$BRANCH_holder" .venv | awk '{print $1}')" "fixture: the inherited commit really carries the symlink"
# The wrapper commit lands on top of the inherited tip; the killed attempt's two commits
# (.gitignore + symlink) stay in the branch history beneath it. The retry's own delta is
# measured from the tip, but the branch carries all three over develop.
assert_eq "$(git -C "$TARGET" rev-list --count develop.."$BRANCH_holder" 2>/dev/null)" '3' "fixture: branch carries the killed attempt's two commits plus the wrapper commit"

# Negative control: revert the fix in a copy (the content gates read the per-attempt
# DIFF_BASE_SHA again) and re-run the SAME fixture. The retry attaches at the symlink tip,
# its round delta is clean, and the inherited symlink escapes the content scan: status
# committed, no boundary_code — the red that proves case (e) above is red without the fix.
MUT_ROOT="$(mktemp -d "$TEST_TMP/inherited-symlink-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's/--base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}"/--base "$DIFF_BASE_SHA"/' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "inherited-symlink-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target inherited-symlink-mutant
BRANCH_holder="$(case_branch inherited-symlink-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf '.venv/\n' > "$TARGET/.gitignore"
git -C "$TARGET" add .gitignore
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "ignore .venv/"
ln -s /tmp/elsewhere "$TARGET/.venv"
git -C "$TARGET" add -A
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: symlink named for an ignored dir"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" CASE_SCRIPT="$MUT_ROOT/scripts/dispatch-hetero.sh" run_case inherited-symlink-mutant "$BRANCH_holder" --reuse-branch
unset CASE_SCRIPT
# The per-attempt base is the symlink tip: the content gate's range is empty, the retry's own
# clean delta passes, and the inherited symlink ships with the branch.
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"committed"' "inherited-symlink-mutant status committed (fix reverted: content escaped the scan)"
assert_eq '<absent>' "$(printf '%s' "$JSON" | json_field boundary_code)" "inherited-symlink-mutant has no boundary_code (nothing rejected)"
assert_eq '120000' "$(git -C "$TARGET" ls-tree "$BRANCH_holder" .venv | awk '{print $1}')" "inherited-symlink-mutant: the symlink is still on the branch (never scanned)"
rm -rf "$MUT_ROOT"

# (f) wrapper-committed retry: a --reuse-branch attach whose killed attempt committed a secret
# BEFORE any content validation ran, and whose own retry is captured by the wrapper commit
# (edit-only runner). Pre-fix the delivery secret scan fired only when HEAD moved AND
# WRAPPER_COMMITTED was false, so this shape skipped it entirely and the inherited secret
# shipped. The gate now keys on HEAD != the CONTENT base: the full unverified range is
# scanned even though the wrapper committed. status secret_in_diff, rc 1, secret_files names
# the inherited file (only filenames, never values).
# The token is assembled at RUNTIME (concatenation): the fixture must not contain the literal
# pattern or the repo's own scanners flag this test file. The worker env is a strict
# env -i allowlist (STUB_CONTENT never reaches the worker), so the stub hardcodes the fixture.
new_target wrapper-committed-secret
BRANCH_holder="$(case_branch wrapper-committed-secret)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
CANARY="sk-ant-""1234567890123456789012345"
printf 'inherited key %s\n' "$CANARY" > "$TARGET/leak.txt"
git -C "$TARGET" add leak.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: unverified secret"
git -C "$TARGET" checkout -q develop
cat > "$BINDIR/grok-secret-clean" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--list-models" ]; then
  printf 'Available models\\n\\ncursor-grok-4.6-high - Grok 4.6 (high)\\n'
  exit 0
fi
if [ "\${1:-}" = "--version" ]; then echo stub; exit 0; fi
cat >/dev/null
printf '%s\\n' 'clean edit' > result.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$BINDIR/grok-secret-clean"
RC=0
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-wrapper-committed-secret" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-wrapper-committed-secret" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-wrapper-committed-secret" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-secret-clean" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/wrapper-committed-secret.err")" || RC=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "wrapper-committed-secret: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/wrapper-committed-secret.err")"
assert_eq "$RC" '1' "wrapper-committed-secret exit code is 1"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"secret_in_diff"' "wrapper-committed-secret status (inherited secret caught despite the wrapper commit)"
assert_eq '1' "$(printf '%s' "$JSON" | json_field secret_files | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const a=JSON.parse(d);process.stdout.write(String(a.length))})')" "secret_files names exactly one file"
assert_contains "$OUT" 'leak.txt' "secret_files names the inherited file"
# The wrapper commit DID fire (that is the premise: WRAPPER_COMMITTED=1, HEAD moved past
# DIFF_BASE): the branch carries the killed attempt's commit plus the wrapper commit, and
# the worktree is clean. The inherited secret is still caught because the delivery scan
# covers the CONTENT range, not the per-attempt delta.
assert_eq '2' "$(git -C "$TARGET" rev-list --count develop.."$BRANCH_holder" 2>/dev/null)" "wrapper-committed-secret branch carries the inherited commit plus the wrapper commit"
WT_path="$(printf '%s' "$JSON" | json_field worktree | tr -d '"')"
if [ -n "$WT_path" ] && [ -d "$WT_path" ]; then
  assert_eq "$(git -C "$WT_path" status --porcelain)" '' "wrapper-committed-secret worktree clean (the wrapper commit captured the edit)"
else
  fail "wrapper-committed-secret: result JSON has no worktree path"
fi

# (g) HEAD-never-moved retry: same inherited secret, but the retry's worker leaves HEAD at the
# tip and writes nothing (the timeout shape that never reaches compute_artifacts' wrapper
# commit). Pre-fix BOTH old conditions failed (HEAD == DIFF_BASE_SHA; the staged scan never
# ran because there was nothing staged), so nothing ever scanned the inherited content. The
# content-range gate is the only scan that ever sees it: status secret_in_diff, rc 1.
new_target head-unmoved-secret
BRANCH_holder="$(case_branch head-unmoved-secret)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'inherited key %s\n' "$CANARY" > "$TARGET/leak.txt"
git -C "$TARGET" add leak.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: unverified secret"
git -C "$TARGET" checkout -q develop
RC=0
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-head-unmoved-secret" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-head-unmoved-secret" \
  AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-head-unmoved-secret" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-noop" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/head-unmoved-secret.err")" || RC=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "head-unmoved-secret: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/head-unmoved-secret.err")"
assert_eq "$RC" '1' "head-unmoved-secret exit code is 1"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"secret_in_diff"' "head-unmoved-secret status (HEAD unmoved, inherited secret still scanned)"
assert_eq "$(printf '%s' "$JSON" | json_field secret_files | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const a=JSON.parse(d);process.stdout.write(String(a.length))})')" '1' "secret_files names exactly one file"
assert_contains "$OUT" 'leak.txt' "head-unmoved-secret names the inherited file"
assert_eq '1' "$(git -C "$TARGET" rev-list --count develop.."$BRANCH_holder" 2>/dev/null)" "head-unmoved-secret branch carries only the inherited commit (nothing new was made)"

# (h) strict dual-range scope: a --reuse-branch retry under a strict contract whose killed
# attempt committed an out-of-scope change (app.txt), and whose retry REVERTS app.txt back to
# the caller-base value. The cumulative diff (caller base..tip) no longer names app.txt (the
# revert restored the base content), so a cumulative-only check would miss it — the old
# per-attempt gate checked it. Both ranges must be validated and both path sets must count:
# boundary_rejected / scope_violation naming app.txt.
new_target strict-revert
BRANCH_holder="$(case_branch strict-revert)"
# Strict fixture FIRST on develop: contract spec + review-loop config (the checker resolves
# the implementer seat from the config). The branch forks AFTER these land, so they are NOT
# deletions in the cumulative diff — otherwise the disjointness check trips on the fixture's
# own spec file and the case proves nothing.
mkdir -p "$TARGET/docs/plans" "$TARGET/.claude"
printf '## Unit spec\nStable body\n' > "$TARGET/docs/plans/spec.md"
printf '# Review Loop Config\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_engine: gpt-5.3-codex-spark\n- implementer_runner: codex\n- implementer_effort: high\n' > "$TARGET/.claude/review-loop-config.md"
git -C "$TARGET" add docs/plans/spec.md .claude/review-loop-config.md
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "strict fixture: spec + review-loop config"
# app.txt at the CALLER-BASE value ('original'), also on develop before the fork.
printf 'original\n' > "$TARGET/app.txt"
git -C "$TARGET" add app.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "app base"
STRICT_BASE="$(git -C "$TARGET" rev-parse develop)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'killed change\n' > "$TARGET/app.txt"
git -C "$TARGET" add app.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: out-of-scope edit"
STRICT_KILLED_TIP="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"   # per-attempt DIFF_BASE: tip the killed attempt left
git -C "$TARGET" checkout -q develop
# A codex stub that self-commits result.txt AND reverts app.txt to the caller-base value, and
# a contract whose allow/output paths exclude app.txt.
STRICT_CONTRACT_FILE="$TEST_TMP/contract-strict-revert.json"
# Stub worker: reverts app.txt to the CALLER-BASE value ('original'), writes result.txt,
# self-commits everything. The revert restores the base content, so app.txt vanishes from the
# cumulative diff — a cumulative-only gate would miss it.
cat > "$BINDIR/codex-revert" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
printf 'original\n' > app.txt
printf 'result\n' > result.txt
git add -A
git -c user.email=t@t -c user.name=t commit -q -m "stub: revert app.txt to base + result.txt"
echo "RAN_MARKER"
exit 0
STUB
chmod +x "$BINDIR/codex-revert"
cat > "$STRICT_CONTRACT_FILE" <<EOF_CONTRACT
{
  "schema": 1,
  "unit_id": "reuse-strict-revert-fixture",
  "role": "implementer",
  "goal": "fixture",
  "spec": {"path": "docs/plans/spec.md", "section": "Unit spec"},
  "base_sha": "$STRICT_BASE",
  "depends_on": [],
  "scope": {"allow_paths": ["result.txt"], "deny_paths": [], "max_files": 5, "max_diff_lines": 50},
  "go": {"required_paths": ["docs/plans/spec.md"], "required_engine_role": "implementer", "required_red_command": ["bash", "-n", "docs/plans/spec.md"]},
  "no_go": {"on_missing_spec": "stop", "on_dirty_base": "stop", "on_unknown_engine": "stop", "on_quota_unavailable": "stop", "on_scope_violation": "stop", "on_budget_exceeded": "stop", "on_clarification_needed": "stop", "forbidden_actions": ["push", "merge", "network", "dependency-change"]},
  "output": {"kind": "commit", "paths": ["result.txt"]},
  "acceptance": [{"argv": ["true"], "exit": 0}],
  "budget": {"wall_seconds": 120, "max_attempts": 1, "max_context_files": 4}
}
EOF_CONTRACT
# Qualification rows for the checker: a qualified scorecard row + a fresh capability event.
STRICT_SCORES="$TEST_TMP/strict-scores"; STRICT_CAPS="$TEST_TMP/strict-caps"
mkdir -p "$STRICT_SCORES" "$STRICT_CAPS"
printf '%s\n' '{"engine":"gpt-5.3-codex-spark","runner":"codex","family":"openai","role":"implementer","model_version":"v1","version_source":"manual","corpus_version":"c@1","harness_version":"h@1","runner_version":"rv1","prompt_config_hash":"sha256:x","date":"2026-06-30","quality":{"corpus_pass":"10/10","false_pass_critical":0,"specificity":"3/3"},"capability_score":0.9,"cost":{"source":"manual","usd_per_mtok_input":0,"usd_per_mtok_output":0,"sample_tokens":0},"latency":{"sample_wall_time_s":0},"status":"qualified","qualified_at":"2026-06-30"}' > "$TEST_TMP/strict-engine-row.json"
STRICT_NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s\n' "{\"schema_version\":1,\"observed_at\":\"$STRICT_NOW\",\"runner\":\"codex\",\"model\":\"gpt-5.3-codex-spark\",\"role\":\"implementer\",\"effort\":\"high\",\"endpoint\":null,\"runner_version\":\"v1.0.0\",\"capability\":{\"quota\":{\"status\":\"available\",\"confidence\":\"high\",\"ttl_seconds\":3600,\"reset_at\":null,\"evidence\":\"test\"}}}" > "$TEST_TMP/strict-engine-event.json"
ENGINE_SCORECARD_DIR="$STRICT_SCORES" node "$REPO_ROOT/scripts/engine-scorecard.js" record --file "$TEST_TMP/strict-engine-row.json" >/dev/null || fail "Infrastructure error: strict scorecard seeding failed"
ENGINE_CAPABILITY_DIR="$STRICT_CAPS" node "$REPO_ROOT/scripts/engine-capability-state.js" record --file "$TEST_TMP/strict-engine-event.json" >/dev/null || fail "Infrastructure error: strict capability seeding failed"
# Checker pre-check: the fixture must be a real GO, else the case proves nothing.
CHECKER_OUT="$(ENGINE_SCORECARD_DIR="$STRICT_SCORES" ENGINE_CAPABILITY_DIR="$STRICT_CAPS" node "$REPO_ROOT/scripts/dispatch-contract.js" check --contract "$STRICT_CONTRACT_FILE" --repo "$TARGET" --json 2>&1)"
assert_contains "$CHECKER_OUT" '"verdict":"GO"' "strict-revert fixture checker verdict is GO (got: $CHECKER_OUT)"
strict_run_case() { # <case-name> <script> <branch>
  local name="$1"; shift
  local script="$1"; shift
  local branch="$1"; shift
  local out rc=0
  export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
    AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" \
    ENGINE_SCORECARD_DIR="$STRICT_SCORES" ENGINE_CAPABILITY_DIR="$STRICT_CAPS" \
    AUTOPILOT_DISPATCH_MANIFEST=0 DISPATCH_QUIET=1 AUTOPILOT_TEST_CN_GATE_OFF=1 \
    timeout 60 "$script" --no-verify-tip --strict-contract --contract-file "$STRICT_CONTRACT_FILE" \
    --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin "$BINDIR/codex-revert" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 30s --reuse-branch 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}
BRANCH="$BRANCH_holder" strict_run_case strict-revert "$SCRIPT" "$BRANCH_holder"
STRICT_REPO="$TARGET"   # new_target repoints $TARGET for the mutant block; pin this case's repo now
assert_eq "$RC" '1' "strict-revert exit code is 1"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"boundary_rejected"' "strict-revert status (per-attempt range sees the revert)"
assert_eq "$(printf '%s' "$JSON" | json_field boundary_code)" '"scope_violation"' "strict-revert boundary_code"
assert_contains "$OUT" 'app.txt' "strict-revert names the reverted path"
# Fixture truth: the cumulative diff really hides app.txt (the revert restored the base
# content), so only the per-attempt range can catch it.
assert_eq "$(git -C "$STRICT_REPO" diff --name-only develop.."$BRANCH_holder" | grep -c '^app.txt$' || true)" '0' "strict-revert fixture: app.txt absent from the cumulative diff"
assert_eq "$(git -C "$STRICT_REPO" diff --name-only "$STRICT_KILLED_TIP".."$BRANCH_holder" | grep -c '^app.txt$' || true)" '1' "strict-revert fixture: app.txt present in the per-attempt diff"

# Negative control: revert the dual-range fix in a copy (attempt_base := content_base, so the
# per-attempt range collapses to the cumulative one in both the disjointness loop and the
# changed-path collection) and re-run the SAME fixture. The cumulative diff hides app.txt,
# nothing rejects the out-of-scope revert: status committed, no boundary_code — the red that
# proves case (h) above is red without the fix.
MUT_ROOT="$(mktemp -d "$TEST_TMP/strict-revert-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's/local attempt_base="\$DIFF_BASE_SHA"/local attempt_base="\$content_base"/' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "strict-revert-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target strict-revert-mutant
BRANCH_holder="$(case_branch strict-revert-mutant)"
# Same fixture as case (h): strict files on develop FIRST, then app.txt, then the fork — so
# the cumulative diff carries no fixture-file deletions and the only out-of-scope path is
# app.txt, seen ONLY by the per-attempt range (the revert restores the base content).
mkdir -p "$TARGET/docs/plans" "$TARGET/.claude"
printf '## Unit spec\nStable body\n' > "$TARGET/docs/plans/spec.md"
printf '# Review Loop Config\n- override: implementer | until 2099-01-01 | test fixture seat\n- implementer_engine: gpt-5.3-codex-spark\n- implementer_runner: codex\n- implementer_effort: high\n' > "$TARGET/.claude/review-loop-config.md"
git -C "$TARGET" add docs/plans/spec.md .claude/review-loop-config.md
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "strict fixture: spec + review-loop config"
printf 'original\n' > "$TARGET/app.txt"
git -C "$TARGET" add app.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "app base"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'killed change\n' > "$TARGET/app.txt"
git -C "$TARGET" add app.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: out-of-scope edit"
git -C "$TARGET" checkout -q develop
STRICT_BASE="$(git -C "$TARGET" rev-parse develop)"
# The mutant repo is a DIFFERENT repo with a different base sha: the contract must be
# regenerated against THIS repo's base, or the checker preflight dies on base agreement.
STRICT_CONTRACT_FILE="$TEST_TMP/contract-strict-revert-mutant.json"
cat > "$STRICT_CONTRACT_FILE" <<EOF_CONTRACT_MUT
{
  "schema": 1,
  "unit_id": "reuse-strict-revert-fixture",
  "role": "implementer",
  "goal": "fixture",
  "spec": {"path": "docs/plans/spec.md", "section": "Unit spec"},
  "base_sha": "$STRICT_BASE",
  "depends_on": [],
  "scope": {"allow_paths": ["result.txt"], "deny_paths": [], "max_files": 5, "max_diff_lines": 50},
  "go": {"required_paths": ["docs/plans/spec.md"], "required_engine_role": "implementer", "required_red_command": ["bash", "-n", "docs/plans/spec.md"]},
  "no_go": {"on_missing_spec": "stop", "on_dirty_base": "stop", "on_unknown_engine": "stop", "on_quota_unavailable": "stop", "on_scope_violation": "stop", "on_budget_exceeded": "stop", "on_clarification_needed": "stop", "forbidden_actions": ["push", "merge", "network", "dependency-change"]},
  "output": {"kind": "commit", "paths": ["result.txt"]},
  "acceptance": [{"argv": ["true"], "exit": 0}],
  "budget": {"wall_seconds": 120, "max_attempts": 1, "max_context_files": 4}
}
EOF_CONTRACT_MUT
BRANCH="$BRANCH_holder" strict_run_case strict-revert-mutant "$MUT_ROOT/scripts/dispatch-hetero.sh" "$BRANCH_holder"
STRICT_REPO="$TARGET"
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"committed"' "strict-revert-mutant status committed (fix reverted: cumulative-only range missed the revert)"
assert_eq '<absent>' "$(printf '%s' "$JSON" | json_field boundary_code)" "strict-revert-mutant has no boundary_code (nothing rejected)"
assert_eq 'original' "$(git -C "$STRICT_REPO" show "$BRANCH_holder:app.txt" 2>/dev/null)" "strict-revert-mutant: app.txt shipped reverted with no gate seeing it"
rm -rf "$MUT_ROOT"

finalize_test
