#!/usr/bin/env bash
# dispatch-hetero-reuse-timeout.test.sh — timeout re-dispatch (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR,
# continuation rework Fleet-Task 01M9VTP56C1W06SD5QWAFJ3KES):
#   (1) inherited-gates: a --reuse-branch attach inherits the killed attempt's commits as the
#       per-attempt DIFF_BASE, but the TARGET pre-commit must still validate the COMPLETE
#       unverified range (the caller's base up to the tip), never the per-attempt delta.
#   (2) branch-held: the killed attempt's rail-retained worktree holds the branch, so
#       `git worktree add <wt> <branch>` is refused by git. The rail NEVER reads, locks or
#       detaches that checkout: it continues on `<branch>-c1` created at the branch's current
#       tip, the holder's HEAD / working-tree files / marker bytes stay untouched, and one
#       stderr line names the holder, the new branch and the merge-back command.
#   (3) branch-held-c2: `-c1` is already taken; the continuation must land on `-c2`.
#   (4) branch-free: the branch exists but no worktree holds it; behavior is unchanged —
#       the attach stays on the original branch.
#   (5) env-activation: ticket-run's re-dispatch (AUTOPILOT_HETERO_REUSE_BRANCH=1) attaches at
#       the tip and measures the round's OWN delta from the resolved reuse tip.
# Negative controls: a mutant disables the continuation branch (the held-branch dispatch
# must then refuse cleanly instead of silently continuing, and must never touch the holder);
# a second mutant reverts the DIFF_BASE selection to --base only (case 5's edit-only retry
# must go dirty).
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
# A worktree that HOLDS $2 checked out, with the marker bytes a retained dispatch would have
# published. Returns the holder path on stdout. The rail must never touch this checkout.
make_holder() { # <name> <branch> → holder path
  local holder="$TEST_TMP/holder $1"
  git -C "$TARGET" worktree add -q "$holder" "$2"
  cat > "$holder/.autopilot-worktree" <<MARKER
created_at=1
branch=$2
base_sha=$(git -C "$holder" rev-parse HEAD)
run_id=other-run
root_run_id=other-root
loop_id=other-loop
schema=2
MARKER
  printf '%s' "$holder"
}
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
    timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 15s "$@" 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}
run_case_mut() { # <case-name> <pre-created-branch> <script> [extra dispatch flags...]
  local name="$1"; shift
  local branch="$1"; shift
  local script="$1"; shift
  local out rc=0
  # Same isolation as run_case (per-case lock dir, env, flags), but against a mutant
  # copy of the rail so a negative control never touches the real script.
  export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-$name"
  mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
  out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
    AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" STUB_CONTENT="${CONTENT:-clean edit}" \
    timeout 30 "$script" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 15s "$@" 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}

check_result() {
  assert_eq "$(printf '%s' "$JSON" | json_field status)" "\"$1\"" "$3 status"
  assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.status)" "\"$2\"" "$3 target_precommit.status"
}

# --- (1) negative control: the bypassed target hook is visible -----------------------------
# Pre-created branch: the killed attempt's FORBIDDEN commit is already on it. The attach must
# validate the COMPLETE unverified range (caller's base up to the tip), never the per-attempt
# delta — the bypassed run must still commit it through.
new_target negative
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null && exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
BRANCH_holder="$(case_branch negative)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'FORBIDDEN inherited\n' > "$TARGET/inherited.txt"
git -C "$TARGET" add inherited.txt
git -C "$TARGET" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t commit -qm "killed attempt: FORBIDDEN"
git -C "$TARGET" checkout -q develop
BRANCH="$BRANCH_holder" AUTOPILOT_TARGET_PRECOMMIT_TEST_SKIP=1 run_case negative "$BRANCH_holder" --reuse-branch
assert_eq '"skipped"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "negative control bypass is visible"
echo "NEGATIVE CONTROL RED: bypassed target hook; FORBIDDEN commit status=$(printf '%s' "$JSON" | json_field status)"

# --- (1b) inherited-gates: the complete unverified range still fails on the inherited ------
# FORBIDDEN commit: status target_precommit_failed, rc 1. The per-attempt base does NOT
# exclude the inherited commit from the target range.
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

# --- (2) branch-held: the retained worktree holds the branch; continue on <branch>-c1 ------
# The rail must NOT read, lock or detach the holder: its HEAD, working-tree files and marker
# bytes stay exactly as they were, and the continuation lands on `<branch>-c1` at the
# branch's current tip. One stderr line names the holder, the new branch and the merge-back.
new_target branch-held
BRANCH_holder="$(case_branch branch-held)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder branch-held "$BRANCH_holder")"
holder_head="$(git -C "$holder" rev-parse HEAD)"
holder_marker_sha="$(sha256sum "$holder/.autopilot-worktree" | awk '{print $1}')"
printf 'held edit\n' > "$holder/untouched.txt"
assert_eq 'held edit' "$(cat "$holder/untouched.txt")" "holder fixture has a working-tree file"
BRANCH="$BRANCH_holder" run_case branch-held "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "branch-held status"
# The continuation branch exists, was created at the branch's tip, and carries the wrapper
# commit on top; the original branch still points at its tip and its holder still owns it.
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" 'true' "continuation branch <branch>-c1 created"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "original branch tip unchanged"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "${BRANCH_holder}-c1~1")" "continuation started at the original branch tip"
assert_eq 'clean edit' "$(git -C "$TARGET" show "${BRANCH_holder}-c1:result.txt" 2>/dev/null)" "wrapper commit landed on the continuation branch"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "result JSON names the continuation branch"
# The stderr line: holder path, new branch, sha12 origin, merge-back command.
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "reuse-branch: $BRANCH_holder 被 $holder 簽出" "stderr names the holder path"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "改在 ${BRANCH_holder}-c1 續派" "stderr names the continuation branch"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "起點 $(printf '%s' "$holder_head" | cut -c1-12)" "stderr names the sha12 origin"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "合回：git merge --ff-only ${BRANCH_holder}-c1" "stderr gives the merge-back command"
# The holder is untouched: HEAD, working-tree files, marker bytes.
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "holder stays attached to the branch (never detached)"
assert_eq "$holder_head" "$(git -C "$holder" rev-parse HEAD)" "holder HEAD unchanged"
assert_eq "$holder_marker_sha" "$(sha256sum "$holder/.autopilot-worktree" | awk '{print $1}')" "holder marker bytes unchanged"
assert_eq 'held edit' "$(cat "$holder/untouched.txt")" "holder working-tree file bytes unchanged"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "main checkout clean"

# --- (2n) negative control: disable the continuation branch in a copy -------------------------
# The mutant breaks the "held branch" detection (`elif false`), so the held-branch attach
# falls through to the generic error path: the dispatch must die precondition_failed, never
# silently succeed, and never touch the holder (the old detach code path is gone with the
# block — a mutant that DETACHED the holder here would be the pre-fix red).
MUT_ROOT="$(mktemp -d "$TEST_TMP/branch-held-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^  elif printf .*is already used by worktree.*; then#  elif false; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "branch-held-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target branch-held-mutant
BRANCH_holder="$(case_branch branch-held-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder_mut="$(make_holder branch-held-mutant "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case_mut branch-held-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "mutant refuses the held branch (no continuation, no detach)"
assert_eq "$BRANCH_holder" "$(git -C "$holder_mut" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "mutant never detaches the holder"
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" 'false' "mutant creates no continuation branch"
rm -rf "$MUT_ROOT"

# --- (3) branch-held-c2: -c1 is already taken; continue on -c2 ------------------------------
new_target branch-held-c2
BRANCH_holder="$(case_branch branch-held-c2)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder branch-held-c2 "$BRANCH_holder")"
# Occupy <branch>-c1 first (a plain ref is enough: the free-name scan refuses taken names).
git -C "$TARGET" branch "${BRANCH_holder}-c1" "$BRANCH_holder"
BRANCH="$BRANCH_holder" run_case branch-held-c2 "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "branch-held-c2 status"
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" 'true' "occupied -c1 still exists"
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" 'true' "continuation landed on -c2"
assert_eq 'clean edit' "$(git -C "$TARGET" show "${BRANCH_holder}-c2:result.txt" 2>/dev/null)" "wrapper commit landed on -c2"
assert_contains "$(cat "$TEST_TMP/branch-held-c2.err")" "改在 ${BRANCH_holder}-c2 續派" "stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "holder stays attached"

# --- (4) branch-free: the branch exists, no worktree holds it; behavior unchanged -----------
new_target branch-free
BRANCH_holder="$(case_branch branch-free)"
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
BRANCH="$BRANCH_holder" run_case branch-free "$BRANCH_holder" --reuse-branch
check_result committed pass branch-free
# The attach stayed on the ORIGINAL branch (no continuation branch was created).
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" 'false' "no continuation branch when the branch is free"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "$BRANCH_holder" "result JSON names the original branch"
assert_eq 'clean edit' "$(git -C "$TARGET" show "$BRANCH_holder:result.txt" 2>/dev/null)" "wrapper commit landed on the original branch"
assert_not_contains "$(cat "$TEST_TMP/branch-free.err")" "reuse-branch:" "no continuation stderr line on the free path"

# --- (5) env-activation: ticket-run re-dispatches through AUTOPILOT_HETERO_REUSE_BRANCH=1 ----
# (the env path, no --reuse-branch flag). A timed-out worker may have committed before the
# kill; the retry attaches at that tip and must measure the round's OWN delta from the
# resolved reuse tip. An edit-only retry (writes, never commits) then gets its wrapper
# commit: HEAD != --base (it sits on the inherited tip) must NOT skip capture — pre-fix the
# base check read only the CLI variable REUSE_BRANCH, so the env path kept DIFF_BASE_SHA at
# --base and the edits were left dirty.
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

# --- (5n) negative control: revert the DIFF_BASE fix in a copy -------------------------------
# The mutant makes the base selection read only the CLI variable again, so the env path
# keeps DIFF_BASE_SHA at --base and the edit-only retry goes dirty with its edit
# uncommitted — proving the case-(5) assertions above are red without the fix.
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

finalize_test