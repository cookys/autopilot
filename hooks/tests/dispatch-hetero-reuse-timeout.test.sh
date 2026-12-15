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
#   (2a) continuation-names: the local ref `<branch>-c1/topic` exists (a D/F child with the
#        `-c1` branch itself absent): git refuses the child-less ref, so the continuation
#        skips it and lands on `-c2`; the child ref survives.
#   (2b) continuation-names: `refs/remotes/origin/<branch>-c1` exists: the continuation
#        skips `-c1` (a remote already carries that name) and lands on `-c2`; the
#        remote-tracking ref survives untouched.
#   (2b2) continuation-names: a multi-segment remote name (`team/eu`) carries
#        `refs/remotes/team/eu/<branch>-c1`: the prefix strip takes the LONGEST matching
#        remote name, so `-c1` is still recognized as remote-taken and the continuation
#        lands on `-c2`.
#   (2b3) continuation-names: the remote-tracking name list exceeds the pipe buffer
#        (>128 KB) and the taken name `<branch>-c1` sorts FIRST: the exclusion
#        comparison must not be a pipeline. Under pipefail an early `grep -q` match
#        ends the read side while the writer still has hundreds of KB to go — the writer
#        dies of SIGPIPE (rc 141), the pipeline fails, and the TAKEN -c1 reads as
#        free. The here-string comparison (`grep -Fxq -- "$cand" <<<"$list"`) has no
#        pipeline, so the continuation still lands on -c2.
#   (2a2) continuation-names: a regex metacharacter in the branch name (`feat/a+b`): the old
#        grep-based scanner embedded the name in regex patterns, where `+` is a quantifier —
#        the metacharacter case must still pick -c2 when `<branch>-c1/topic` occupies -c1.
#        (The rail no longer compares names with regex at all: each candidate is offered
#        straight to `git branch`.)
#   (2c) cleanup-ownership: the continuation `worktree add` fails (fake git) with the
#        held branch sitting exactly at BASE_SHA — its tip sha equals the sha-equality
#        heuristic's target, so an unguarded cleanup could not tell it apart from a ref this
#        call created. The dispatch dies precondition_failed and NO pre-existing ref (the
#        held branch, a `-cN` at the same sha) is deleted: cleanup deletes only the ref this
#        call recorded as its own, never by sha equality.
#   (2e) ambiguous-merge-back: a TAG named exactly the continuation branch the rail creates:
#        the bare short name in the printed merge-back command is ambiguous, so the command
#        must use the shell-quoted full ref `refs/heads/<cont>` (the full-ref assertion is
#        the red without the fix).
#   (2f) continuation-ref-cleanup: before the failed continuation `worktree add`, another
#        process (the fake git) advances the just-created continuation ref with a commit:
#        cleanup deletes with the expected old value (the creation tip), so the advanced
#        ref survives the failed add (its survival assertion is the red without the fix).
#   (2g) continuation-ref-cleanup: NO repository-wide `git worktree prune` — an UNRELATED
#        worktree whose directory just vanished (disconnected storage) keeps its
#        administrative metadata; the cleanup touches only this call's own worktree (the
#        entry-survival assertion is the red without the fix).
#   (2h) continuation-ref-cleanup: when the cleanup's `git worktree list` inventory
#        FAILS, the ref is retained and one hint line is printed — the old process
#        substitution swallowed the exit code, so an empty-via-failure listing read as
#        "nothing registered, nothing checked out" and the delete ran (the ref-survival
#        assertion is the red without the fix).
#   (2i) continuation-ref-cleanup: the forced removal of $WT is ownership-verified — a
#        worktree another process registered at the same path (foreign branch, uncommitted
#        changes) is never deleted; only a registration that names this call's ref is
#        removed (the uncommitted-file survival assertion is the red without the fix).
#   (2j) merge-ref-quoting: a single quote in the branch name (`fix/o'brien`, a legal git
#        branch) is escaped as '\'' before the full ref is wrapped in single quotes in the
#        printed merge-back command, so the command stays executable and shell-parses back
#        to the created ref (the escaped-token assertion is the red without the fix).
#   (2d) occupancy-locale: occupancy is decided ONLY by `git worktree list --porcelain`;
#        with a fake git that refuses the plain attach with a NON-English (French) message,
#        the held branch is still detected and the continuation runs. (LC_ALL=fr_FR.UTF-8
#        is the brief's other shape; this host has no fr locale installed, so the fake-git
#        wrapper shape stands in — the detection code reads no git message at all.)
#   (4) branch-free: the branch exists but no worktree holds it; behavior is unchanged —
#       the attach stays on the original branch.
#   (5) env-activation: ticket-run's re-dispatch (AUTOPILOT_HETERO_REUSE_BRANCH=1) attaches at
#       the tip and measures the round's OWN delta from the resolved reuse tip.
# Negative controls: one mutant per shape, each disabling the reviewed behavior in a copy
# (the suite itself goes red — anchor drift or a failed assertion — when the fix is reverted):
# a mutant disables the continuation branch (the held-branch dispatch must then refuse
# cleanly instead of silently continuing, and must never touch the holder); a mutant makes
# the -cN offer a regex scan over ref names instead of a `git branch` offer — with the name
# RAW in the pattern, where `+` is a quantifier, so the metacharacter case (2a2) mis-picks
# -c1 and the candidate is never offered to git (case (2a2-n)'s death is the red); a mutant
# disables the remote-tracking name exclusion (case (2b-n)'s mutant picks -c1 over the
# origin-occupied name — case (2b)'s -c2 assertions are the red) and a second mutant
# flips the longest-match prefix guard (case (2b2-n)'s mutant mis-strips `team/eu/` —
# case (2b2)'s -c2 assertions are the red); a third mutant reverts the exclusion to the
# `printf | grep` pipeline (case (2b3-n)'s mutant SIGPIPEs on the >128 KB list whose
# taken name sorts first — case (2b3)'s -c2 assertions are the red); a mutant
# drops the ownership guard so the failed-attempt cleanup deletes the held branch at
# sha-equality (case (2c-n) asserts that deletion, i.e. case (2c)'s survival assertion is
# the red); a mutant breaks the porcelain occupancy match (case (2d-n) must then die on the
# fake git's French refusal); a second mutant reverts the DIFF_BASE selection to --base
# only (case 5's edit-only retry must go dirty).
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
    timeout 30 "${CASE_SCRIPT:-$SCRIPT}" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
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
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "合回：git merge --ff-only 'refs/heads/${BRANCH_holder}-c1'" "stderr gives the shell-quoted full-ref merge-back command"
# The holder is untouched: HEAD, working-tree files, marker bytes.
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "holder stays attached to the branch (never detached)"
assert_eq "$holder_head" "$(git -C "$holder" rev-parse HEAD)" "holder HEAD unchanged"
assert_eq "$holder_marker_sha" "$(sha256sum "$holder/.autopilot-worktree" | awk '{print $1}')" "holder marker bytes unchanged"
assert_eq 'held edit' "$(cat "$holder/untouched.txt")" "holder working-tree file bytes unchanged"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "main checkout clean"

# --- (2a) continuation-names: a D/F child `<branch>-c1/topic` skips -c1 -----------------------
# `refs/heads/<branch>-c1/topic` exists while `-c1` itself does not: git refuses to create
# the child-less ref (D/F), so the candidate offer fails and the loop must move to -c2;
# the child ref survives untouched.
new_target cont-child
BRANCH_holder="$(case_branch cont-child)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-child "$BRANCH_holder")"
# The D/F child: create the topic ref under <branch>-c1 with update-ref (the -c1 BRANCH ref
# itself stays absent — `git branch` would refuse while a parent exists).
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1/topic" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case cont-child "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-child status"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-child: -c1 branch never created (its name is occupied by the child)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-child: continuation landed on -c2 (git's D/F refusal skipped -c1)"
assert_eq "$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1/topic")" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "cont-child: the pre-existing child ref is untouched"
assert_contains "$(cat "$TEST_TMP/cont-child.err")" "改在 ${BRANCH_holder}-c2 續派" "cont-child: stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-child: holder stays attached"

# --- (2b) continuation-names: a remote-tracking `origin/<branch>-c1` skips -c1 ------------------
# `refs/remotes/origin/<branch>-c1` exists WITH `origin` configured (the rail's prefix
# strip walks `git remote`'s list — a bare ref with no remote behind it is not a
# remote-tracking name the strip can own): git never collides a local branch with a
# remote-tracking ref (different namespaces), so the rail excludes remote-tracking names
# BEFORE the offer loop — the continuation skips -c1 and lands on -c2; the remote-tracking
# ref survives untouched.
new_target cont-remote
BRANCH_holder="$(case_branch cont-remote)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-remote "$BRANCH_holder")"
git -C "$TARGET" remote add origin https://example.invalid/origin.git
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case cont-remote "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-remote status"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-remote: -c1 branch never created (a remote already carries that name)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote: continuation landed on -c2 (the remote-name exclusion skipped -c1)"
assert_eq "$(git -C "$TARGET" rev-parse "refs/remotes/origin/${BRANCH_holder}-c1")" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "cont-remote: the pre-existing remote-tracking ref is untouched"
assert_contains "$(cat "$TEST_TMP/cont-remote.err")" "改在 ${BRANCH_holder}-c2 續派" "cont-remote: stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-remote: holder stays attached"

# --- (2b-n) negative control: disable the remote-name exclusion in a copy ------------------------
# The mutant makes the exclusion test `if false`, so the remote-taken -c1 is offered to git:
# git CREATES the local branch (its namespace never collides with refs/remotes), and the
# continuation lands on -c1 instead of -c2. Case (2b)'s `-c2` assertions are the red: the
# mutant's result JSON names -c1 and no -c2 branch exists.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-remote-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      if \[ -n "\$_rb_taken" \] \&\& grep -Fxq -- "\$_rb_new" <<<"\$_rb_taken"; then$#      if false; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-remote-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-remote-mutant
BRANCH_holder="$(case_branch cont-remote-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-remote-mutant "$BRANCH_holder" >/dev/null
git -C "$TARGET" remote add origin https://example.invalid/origin.git
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case_mut cont-remote-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
# THE red: without the exclusion the mutant picks the remote-occupied -c1 (git allows it in
# the local namespace) — case (2b)'s -c2 pick never happens.
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-remote-mutant: the mutant lands on the remote-occupied -c1 (case 2b's -c2 assertions are the red without the fix)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote-mutant: no -c2 continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2b2) continuation-names: a multi-segment remote (`team/eu`) carrying `-c1` -----------------
# Remote names may contain `/`: with `refs/remotes/team/eu/<branch>-c1` present, the prefix
# strip must take the LONGEST matching remote name (`team/eu`, not `team`), so the stripped
# name still equals the candidate `<branch>-c1` and the continuation lands on -c2.
new_target cont-remote-slash
BRANCH_holder="$(case_branch cont-remote-slash)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-remote-slash "$BRANCH_holder")"
git -C "$TARGET" remote add team/eu https://example.invalid/team-eu.git
git -C "$TARGET" update-ref "refs/remotes/team/eu/${BRANCH_holder}-c1" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case cont-remote-slash "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-remote-slash status"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c2" "cont-remote-slash: result JSON names -c2"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-remote-slash: -c1 branch never created (team/eu already carries that name)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote-slash: continuation landed on -c2 (the longest remote prefix was stripped)"
assert_eq "$(git -C "$TARGET" rev-parse "refs/remotes/team/eu/${BRANCH_holder}-c1")" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "cont-remote-slash: the pre-existing remote-tracking ref is untouched"
assert_contains "$(cat "$TEST_TMP/cont-remote-slash.err")" "改在 ${BRANCH_holder}-c2 續派" "cont-remote-slash: stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-remote-slash: holder stays attached"

# --- (2b2-n) negative control: disable the longest-match guard in a copy --------------------------
# The mutant flips the longest-match guard (`-gt` → `-lt`), so the collect loop never
# SETS `_rb_best` (length-vs-empty is false under `-lt`): no remote-tracking name is
# ever stripped or excluded. On the `team/eu` fixture the taken name `<branch>-c1` is
# invisible to the offer loop, so -c1 is offered and git creates it (local namespace).
# Case (2b2)'s `-c2` assertions are the red. (`\#` escapes the `#` inside `${#var}` so
# the s### delimiter count stays at 3; one sed command. Git forbids `team` alongside
# `team/eu`, so the fixture carries only the multi-segment remote.)
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-remote-slash-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#-gt "\${\#_rb_best}"#-lt "\${\#_rb_best}"#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-remote-slash-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-remote-slash-mutant
BRANCH_holder="$(case_branch cont-remote-slash-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-remote-slash-mutant "$BRANCH_holder" >/dev/null
git -C "$TARGET" remote add team/eu https://example.invalid/team-eu.git
git -C "$TARGET" update-ref "refs/remotes/team/eu/${BRANCH_holder}-c1" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case_mut cont-remote-slash-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
# THE red: with the guard flipped nothing is excluded, so the mutant lands on the
# remote-occupied -c1 — case (2b2)'s -c2 pick never happens.
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-remote-slash-mutant: the guard flip excludes nothing (lands on -c1 — case 2b2's -c2 assertions are the red without the fix)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote-slash-mutant: no -c2 continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2b3) continuation-names: >128 KB remote-name list with the taken name FIRST ----------------
# `refs/remotes/origin/<branch>-c1` carries the candidate name AND the flat ref list is
# larger than the pipe buffer (>128 KB): the exclusion must not be a pipeline. Under
# pipefail, `grep -q` matching the FIRST line exits while the writer still has
# hundreds of KB queued — the writer dies of SIGPIPE (rc 141), the pipeline's exit status
# is the writer's failure, and the TAKEN -c1 reads as free (the loop offers it to
# git, which happily creates the local-namespace branch). The here-string
# comparison has no pipeline, so -c1 is skipped and the continuation lands on -c2.
new_target cont-remote-big
BRANCH_holder="$(case_branch cont-remote-big)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-remote-big "$BRANCH_holder")"
git -C "$TARGET" remote add origin https://example.invalid/origin.git
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
# The taken name sorts FIRST among ~3000 filler refs, so the exclusion matches on the
# first line read: with a pipeline the writer is still ~230 KB deep when grep exits.
# The filler NAMES are long (48 a's + %07d = 55 chars) so the STRIPPED list
# the rail builds (prefix removed) also stays far past the 64 KB pipe buffer. The
# count is measured, not guessed: at this exact shape (3000 x 55 chars, ~231 KB
# stripped) the pipeline SIGPIPEs 20/20 (rc 141) on the FIRST-LINE match — the
# mutant's probe is `-c1`, which IS the taken name and sorts first, so the red
# shape is the deterministic one. (A ~68 KB stripped list was the flaky shape.)
# Cost: the build is ~10 s per fixture and the rail's own per-entry scan stays
# inside the case's `timeout 30` — a 6000-entry list doubles both and the two
# cont-remote-big cases die rc=124 (measured), which is why the count is 3000.
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$TIP_SHA"
_i=0
while [ "$_i" -lt 3000 ]; do
  git -C "$TARGET" update-ref "refs/remotes/origin/zzfiller/$(printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%07d' "$_i")" "$TIP_SHA"
  _i=$((_i + 1))
done
_big_list="$(git -C "$TARGET" for-each-ref --format='%(refname)' refs/remotes)"
_big_bytes="$(printf '%s' "$_big_list" | wc -c)"
assert_eq 'true' "$([ "$_big_bytes" -gt 131072 ] && echo true || echo false)" "cont-remote-big: the remote-name list exceeds 128 KB (${_big_bytes} bytes)"
assert_eq "${BRANCH_holder}-c1" "$(head -n 1 <<<"$_big_list" | sed 's#^refs/remotes/origin/##')" "cont-remote-big: the taken name sorts first in the flat list"
BRANCH="$BRANCH_holder" run_case cont-remote-big "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-remote-big status"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-remote-big: -c1 branch never created (a remote already carries that name — the SIGPIPE pipeline would have read it as free)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote-big: continuation landed on -c2 (the here-string exclusion survived the >128 KB list)"
assert_eq "$(git -C "$TARGET" rev-parse "refs/remotes/origin/${BRANCH_holder}-c1")" "$TIP_SHA" "cont-remote-big: the pre-existing remote-tracking ref is untouched"
assert_contains "$(cat "$TEST_TMP/cont-remote-big.err")" "改在 ${BRANCH_holder}-c2 續派" "cont-remote-big: stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-remote-big: holder stays attached"

# --- (2b3-n) negative control: revert the exclusion to the printf|grep pipeline ------------------
# THE red the brief asks for ("撤掉修正時這條要紅"): the mutant puts the taken-name
# comparison back as `printf '%s\n' "$_rb_taken" | grep -Fxq -- "$_rb_new"` — a
# pipeline under `set -uo pipefail`. On this fixture the taken name matches the FIRST
# line of a >128 KB list: grep -q exits at once, printf is still ~200 KB deep when its
# write fails with SIGPIPE (rc 141), pipefail propagates the failure, the `&&`-chain
# reads "not taken", and -c1 is offered to git — which creates it (the local
# namespace never collides with refs/remotes). The continuation lands on -c1 instead
# of -c2; case (2b3)'s -c2 assertions are exactly what goes red without the fix.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-remote-big-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      if \[ -n "\$_rb_taken" \] \&\& grep -Fxq -- "\$_rb_new" <<<"\$_rb_taken"; then$#      if [ -n "$_rb_taken" ] \&\& printf "%s\\n" "$_rb_taken" | grep -Fxq -- "$_rb_new"; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-remote-big-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-remote-big-mutant
BRANCH_holder="$(case_branch cont-remote-big-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-remote-big-mutant "$BRANCH_holder" >/dev/null
git -C "$TARGET" remote add origin https://example.invalid/origin.git
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$TIP_SHA"
_i=0
while [ "$_i" -lt 3000 ]; do
  git -C "$TARGET" update-ref "refs/remotes/origin/zzfiller/$(printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa%07d' "$_i")" "$TIP_SHA"
  _i=$((_i + 1))
done
BRANCH="$BRANCH_holder" run_case_mut cont-remote-big-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
# THE red: the pipeline's SIGPIPE failure reads the taken -c1 as free; the mutant lands
# on -c1 and no -c2 exists — case (2b3)'s -c2 assertions are the red without the fix.
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-remote-big-mutant: the printf|grep pipeline SIGPIPEs on the >128 KB list and picks the remote-occupied -c1 (case 2b3's -c2 assertions are the red without the fix)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-remote-big-mutant: no -c2 continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2a-n) negative control: disable the git-offer axis in a copy -------------------------------
# The mutant makes the git-offer line itself `if false`, so every candidate reads as taken and
# the loop exhausts: the held-branch dispatch dies precondition_failed instead of continuing on
# -c2. Case (2a)'s `-c2` pick (and case (3)'s) must go red without the git-offer method — the
# suite's red for "the candidate is never offered to git" is this death.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-child-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      if git branch --no-track -- "\$_rb_new" "\$REUSE_BRANCH_PRE_TIP" >/dev/null 2>&1; then$#      if false; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-child-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-child-mutant
BRANCH_holder="$(case_branch cont-child-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-child-mutant "$BRANCH_holder" >/dev/null
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1/topic" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case_mut cont-child-mutant "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-child-mutant: the mutant cannot skip the D/F-occupied -c1 (dies instead of picking -c2)"
rm -rf "$MUT_ROOT"

# --- (2a2) continuation-names: a regex metacharacter (`+`) in the branch name ------------------
# `feat/a+b` holds a regex metacharacter. The OLD scanner embedded the candidate name in grep
# patterns, where `+` is a quantifier: the prefix-child pattern never matched the literal
# `feat/a+b-c1/topic` and the pick could land on -c1 (which git then refuses) or mis-skip.
# The rail no longer compares names with regex at all — git itself refuses the D/F-occupied
# -c1 — so the continuation must land on -c2; the child ref survives untouched.
new_target cont-plus
BRANCH_holder="feat/a+b"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-plus "$BRANCH_holder")"
# The D/F child under the metacharacter name: `feat/a+b-c1/topic` exists, `feat/a+b-c1` does not.
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1/topic" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case cont-plus "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-plus status"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c2" "cont-plus: result JSON names -c2"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-plus: -c1 branch never created (its name is occupied by the child)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-plus: continuation landed on -c2 despite the metacharacter"
assert_eq "$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1/topic")" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "cont-plus: the pre-existing child ref is untouched"
assert_contains "$(cat "$TEST_TMP/cont-plus.err")" "改在 ${BRANCH_holder}-c2 續派" "cont-plus: stderr names -c2"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-plus: holder stays attached"

# --- (2a2-n) negative control: the OLD regex-based scanner mis-handles `+` ----------------------
# THE red the brief asks for ("撤掉修正時 a+b 那條要紅"): the mutant reverts the git-offer to
# the OLD regex-based scan — for each candidate it greps refs/heads with an exact-match axis
# (fixed string) and a prefix-child axis that embeds the candidate name RAW in an ERE pattern,
# the way the old scanner did before it grew the escaping recipe. In ERE `+` is a quantifier,
# so `^refs/heads/feat/a+b-c1/` never matches the literal `refs/heads/feat/a+b-c1/topic` — the
# prefix-child axis says -c1 is free, the original then-body runs WITHOUT `git branch` ever
# creating the ref, REUSE_BRANCH_CREATING_REF records -c1 as created, and the continuation's
# plain `git worktree add` dies on the nonexistent -c1. The mutant dies precondition_failed
# instead of landing on -c2; case (2a2)'s -c2 assertions are exactly what goes red without
# the fix. (The escaping recipe itself is sed-awkward inside a one-command mutation — its
# `&` expands to the matched text — so the mutant keeps the old scanner's FAILURE MODE
# (raw metacharacter in the pattern) with the minimal bytes that reproduce it.)
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-plus-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
# Mutate the git-offer condition into the old scan: take the candidate when the exact axis and
# the RAW-name ERE prefix-child axis both say free, skipping `git branch` entirely.
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      if git branch --no-track -- "\$_rb_new" "\$REUSE_BRANCH_PRE_TIP" >/dev/null 2>&1; then$#      _rb_mut_list="$(git for-each-ref --format="%(refname)" refs/heads 2>/dev/null)"; if ! printf "%s\\n" "$_rb_mut_list" | grep -qxF "refs/heads/${_rb_new}" \&\& ! printf "%s\\n" "$_rb_mut_list" | grep -qE "^refs/heads/${_rb_new}/"; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-plus-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-plus-mutant
BRANCH_holder_mut="feat/a+b-mut"
git -C "$TARGET" checkout -q -b "$BRANCH_holder_mut"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-plus-mutant "$BRANCH_holder_mut" >/dev/null
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder_mut}-c1/topic" "$(git -C "$TARGET" rev-parse "$BRANCH_holder_mut")"
BRANCH="$BRANCH_holder_mut" run_case_mut cont-plus-mutant "$BRANCH_holder_mut" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
# THE red: with the old regex-based pick the metacharacter case cannot skip the D/F-occupied
# -c1 — the mutant dies instead of landing on -c2 (case 2a2's -c2 pick is the red).
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-plus-mutant: the old regex-based scanner mis-handles + (dies instead of picking -c2 — case 2a2's -c2 assertions are the red without the fix)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder_mut}-c2" && echo true || echo false)" "cont-plus-mutant: no -c2 continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2c) cleanup-ownership: a failed continuation worktree add deletes nothing pre-existing -----
# The fake git (per-case bin dir, FIRST on PATH) refuses the continuation's plain
# `worktree add <wt> <branch>` (exit 128 before creating anything). The held branch B sits
# exactly at BASE_SHA — so its tip sha EQUALS BASE_SHA (and the sha a sha-equality cleanup
# would compare against): an unguarded cleanup ("delete refs/heads/$BRANCH when its sha ==
# BASE_SHA") CANNOT tell B apart from a ref this call created, and would delete B. A
# pre-existing -cN ref (B-c1, same sha) sits alongside: the rail offers -c1, git refuses
# (taken), creates -c2 and records it as this call's own (REUSE_BRANCH_CREATING_REF); the
# fake git then refuses the plain worktree add. The ownership rule reaps EXACTLY B-c2 —
# this call's own ref — and NOTHING pre-existing: B, B-c1 and the holder all survive, and
# the dispatch dies precondition_failed. The red (2c-n): the mutant drops the
# REUSE_BRANCH_TIP_RESOLVED guard, so the cleanup deletes B at sha-equality.
new_target cont-addfail
BRANCH_holder="$(case_branch cont-addfail)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"   # B at develop's tip: B == BASE_SHA on purpose
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-addfail "$BRANCH_holder")"
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BASE_SHA="$(git -C "$TARGET" rev-parse develop)"
assert_eq "$TIP_SHA" "$BASE_SHA" "cont-addfail fixture: the held branch tip equals BASE_SHA (the sha-equality ambiguity)"
# A pre-existing -cN ref at the same sha: not created by this call, must survive.
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1" "$TIP_SHA"
C1_SHA_BEFORE="$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1")"
FAKE_BIN="$TEST_TMP/bin-cont-addfail"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Fail ONLY the continuation's plain worktree add (path + branch, NO -b — the continuation
# branch already exists by then), before creating anything. The rail must then delete
# NOTHING pre-existing (only this call's own -cN ref, which git branch created) and die.
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ]; then
  has_b=0
  for a in "$@"; do [ "$a" = "-b" ] && has_b=1; done
  if [ "$has_b" -eq 0 ]; then
    printf 'fatal: simulated worktree-add failure\n' >&2
    exit 128
  fi
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-addfail" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-addfail" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-addfail.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-addfail: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-addfail.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-addfail status"
# THE ownership contract: the failed add created nothing, so nothing is deleted. B's tip sha
# equals BASE_SHA (and the continuation's start sha) — a sha-equality rule could not tell it
# apart from this call's own creation and would delete it. It survives.
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/$BRANCH_holder" 2>/dev/null || echo gone)" "cont-addfail: the held branch (pre-existing, sha == base) is never deleted by the failed add"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-addfail: pre-existing -c1 ref survives (not this call's)"
assert_eq "$C1_SHA_BEFORE" "$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1" 2>/dev/null || echo gone)" "cont-addfail: pre-existing -c1 sha unchanged"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c2" && echo true || echo false)" "cont-addfail: the failed continuation left no -c2 ref behind (the rail offered -c1, git branch failed on the fake git, nothing was created)"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-addfail: holder stays attached"

# --- (2c-n) negative control: unguarded sha-equality cleanup in a copy ----------------------------
# The mutant drops the REUSE_BRANCH_TIP_RESOLVED guard from _wt_lock_fail's ref cleanup
# (`elif [ ... -ne 1 ]` → `elif true`), so EVERY failed reuse attach deletes
# `refs/heads/$BRANCH` at sha-equality against BASE_SHA. On case (2c)'s fixture the held
# branch's tip IS BASE_SHA, so the mutant deletes it (and detaches the holder) — the
# sha-equality cleanup the ownership rule exists to prevent. Case (2c)'s "held branch is
# never deleted" assertion is the red.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-addfail-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^    elif \[ "${REUSE_BRANCH_TIP_RESOLVED:-0}" -ne 1 \]; then$#    elif true; then#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-addfail-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-addfail-mutant
BRANCH_holder="$(case_branch cont-addfail-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"   # B at develop's tip: B == BASE_SHA
git -C "$TARGET" checkout -q develop
holder_mut="$(make_holder cont-addfail-mutant "$BRANCH_holder")"
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1" "$TIP_SHA"
FAKE_BIN_MUT="$TEST_TMP/bin-cont-addfail-mutant"; mkdir -p "$FAKE_BIN_MUT"
cp "$FAKE_BIN/git" "$FAKE_BIN_MUT/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN_MUT:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-addfail-mutant" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-addfail-mutant" \
  timeout 30 "$MUT_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-addfail-mutant.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-addfail-mutant: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-addfail-mutant.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-addfail-mutant status"
# THE red: the mutant's unguarded sha-equality cleanup DELETED the held branch (tip == BASE_SHA).
# Asserting the deletion is the negative control: case (2c)'s "held branch survives" assertion
# is exactly what goes red when the ownership guard is reverted.
assert_eq 'gone' "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/$BRANCH_holder" 2>/dev/null || echo gone)" "cont-addfail-mutant: the unguarded cleanup deleted the held branch (case 2c's survival assertion is the red without the fix)"
rm -rf "$MUT_ROOT"

# --- (2e) ambiguous-merge-back: a same-named tag must not leak into the printed command -----
# A TAG named exactly the continuation branch the rail is about to create: the tag lives in a
# different namespace, so the candidate offer still creates `<branch>-c1` as a branch — but the
# BARE name in the printed merge-back command is then ambiguous (a same-named tag exists): the
# printed command must use the shell-quoted FULL ref `refs/heads/<cont>`. The red without the
# fix: the old line prints the bare short name, so the full-ref assertion below goes red.
new_target cont-tag
BRANCH_holder="$(case_branch cont-tag)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-tag "$BRANCH_holder")"
# A tag carrying the EXACT name the candidate loop will pick for the continuation (-c1).
TAG_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" tag "${BRANCH_holder}-c1" "$TAG_SHA"
BRANCH="$BRANCH_holder" run_case cont-tag "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-tag status"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-tag: continuation landed on -c1 (the same-named tag does not occupy the branch namespace)"
assert_eq "$TAG_SHA" "$(git -C "$TARGET" rev-parse --verify --quiet "refs/tags/${BRANCH_holder}-c1" 2>/dev/null || echo gone)" "cont-tag: the same-named tag survives untouched"
assert_contains "$(cat "$TEST_TMP/cont-tag.err")" "改在 ${BRANCH_holder}-c1 續派" "cont-tag: stderr names -c1"
assert_contains "$(cat "$TEST_TMP/cont-tag.err")" "合回：git merge --ff-only 'refs/heads/${BRANCH_holder}-c1'" "cont-tag: the merge-back command is the shell-quoted full ref (red without the fix: the bare short name was printed and the same-named tag made it ambiguous)"

# --- (2f) continuation-ref-cleanup: an advanced continuation ref is never reaped ------------
# The (2c) fake-git shape with one twist: BEFORE refusing the continuation's plain
# `worktree add`, the fake git advances the just-created continuation branch with another
# commit (another process committed on it between the rail's ref creation and the cleanup).
# The old by-name `update-ref -d <ref>` would have deleted a ref another journey already
# advanced. The ordered cleanup deletes with the expected old value — the tip THIS call
# created the ref at — so the advanced ref is left for its owner, the dispatch still dies
# precondition_failed, and nothing pre-existing is touched. The red without the fix: the
# by-name delete reaps the advanced ref and its survival assertion goes red.
new_target cont-advanced
BRANCH_holder="$(case_branch cont-advanced)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"   # B at develop's tip: B == BASE_SHA
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-advanced "$BRANCH_holder")"
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
# Occupy -c1 with a pre-existing ref (not created by this call; must survive).
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1" "$TIP_SHA"
FAKE_BIN="$TEST_TMP/bin-cont-advanced"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Intercept ONLY the continuation's plain `worktree add <wt> <branch>` (NO -b): first
# advance FAKE_ADVANCE_REF with a new commit (the other process that committed on the
# continuation after the rail created the ref), then refuse the add. Everything else
# passes through to the real git.
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ] && [ -n "${FAKE_ADVANCE_REF:-}" ]; then
  has_b=0
  for a in "$@"; do [ "$a" = "-b" ] && has_b=1; done
  if [ "$has_b" -eq 0 ]; then
    _old=$(/usr/bin/git rev-parse --verify --quiet "$FAKE_ADVANCE_REF" 2>/dev/null || true)
    if [ -n "$_old" ]; then
      _tree=$(/usr/bin/git rev-parse --verify --quiet "$_old^{tree}" 2>/dev/null || true)
      if [ -n "$_tree" ]; then
        _new=$(/usr/bin/git commit-tree "$_tree" -p "$_old" -m "another process advanced the continuation" 2>/dev/null || true)
        [ -n "$_new" ] && /usr/bin/git update-ref "$FAKE_ADVANCE_REF" "$_new" "$_old" || true
      fi
    fi
    printf 'fatal: simulated worktree-add failure\n' >&2
    exit 128
  fi
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-advanced" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-advanced" FAKE_ADVANCE_REF="refs/heads/${BRANCH_holder}-c2" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-advanced.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-advanced: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-advanced.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-advanced status"
# THE cleanup contract: the ref was advanced past this call's creation tip, so the
# expected-oldvalue delete fails and the ref survives AT the advanced sha — never reaped
# by name.
assert_neq 'gone' "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/${BRANCH_holder}-c2" 2>/dev/null || echo gone)" "cont-advanced: the advanced continuation ref survives the failed add (red without the fix: the by-name delete reaped it)"
assert_eq "another process advanced the continuation" "$(git -C "$TARGET" log -1 --format=%s "${BRANCH_holder}-c2" 2>/dev/null || echo none)" "cont-advanced: the ref still points at another process's commit"
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/$BRANCH_holder" 2>/dev/null || echo gone)" "cont-advanced: the held branch (pre-existing, sha == base) is never deleted"
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1" 2>/dev/null || echo gone)" "cont-advanced: pre-existing -c1 sha unchanged"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-advanced: holder stays attached"

# --- (2g) continuation-ref-cleanup: no repository-wide prune — an unrelated stale ---------
# worktree (its storage just "disconnected": directory gone, registration remains) keeps its
# administrative metadata. The failed-continuation cleanup may only touch the worktree THIS
# call registered; the old cleanup ran a repository-wide `git worktree prune`, which strips
# exactly that unrelated entry — the entry-survival assertion is the red without the fix.
new_target cont-prune
BRANCH_holder="$(case_branch cont-prune)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-prune "$BRANCH_holder")"
# The UNRELATED worktree: registered, then its directory disappears (disconnected storage) —
# `git worktree prune` would strip its registration, a targeted removal of $WT would not.
UNRELATED_WT="$TEST_TMP/unrelated cont-prune"
git -C "$TARGET" worktree add -q -b cont-prune-unrelated "$UNRELATED_WT"
rm -rf -- "$UNRELATED_WT"
FAKE_BIN="$TEST_TMP/bin-cont-prune"; mkdir -p "$FAKE_BIN"
cp "$TEST_TMP/bin-cont-addfail/git" "$FAKE_BIN/git"   # the (2c) add-refusing stub
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-prune" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-prune" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-prune.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-prune: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-prune.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-prune status"
# THE red: a repository-wide `git worktree prune` in the cleanup strips the unrelated
# worktree's stale registration. The cleanup may only touch this call's own worktree.
assert_eq 'true' "$(git -C "$TARGET" worktree list --porcelain | grep -qx "worktree $UNRELATED_WT" && echo true || echo false)" "cont-prune: the unrelated (dir-gone) worktree keeps its registration — no repository-wide prune (red without the fix: the prune stripped it)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-prune: this call's own -c1 ref is still reaped"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-prune: holder stays attached"

# --- (2h) continuation-ref-cleanup: a FAILED worktree inventory retains the ref -------------
# The (2c) fake-git shape with one twist: the plain `worktree add` refusal leaves a marker
# so that every LATER `git worktree list` (the cleanup's inventory) fails too — e.g. the
# common dir is briefly unavailable. The old cleanup read the listing through a process
# substitution, which swallowed the exit code: the empty-via-failure listing read as
# "nothing is registered, nothing is checked out" and the delete ran. The cleanup must
# require a SUCCESSFUL COMPLETE inventory, retain the ref on inventory failure and print
# one hint line — the ref-survival assertion is the red without the fix.
new_target cont-inventory
BRANCH_holder="$(case_branch cont-inventory)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-inventory "$BRANCH_holder")"
FAKE_BIN="$TEST_TMP/bin-cont-inventory"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Skip a leading -C <dir>. Refuse the continuation's plain `worktree add` (NO -b),
# leaving a marker file so that every LATER `worktree list` (the cleanup's inventory)
# fails. Everything else passes through to the real git.
_a1="${1:-}"; _a2="${2:-}"
if [ "${_a1}" = "-C" ]; then _a1="${3:-}"; _a2="${4:-}"; fi
if [ "${_a1}" = "worktree" ] && [ "${_a2}" = "add" ]; then
  has_b=0
  for a in "$@"; do [ "$a" = "-b" ] && has_b=1; done
  if [ "$has_b" -eq 0 ]; then
    touch "$FAKE_INV_MARKER"
    printf 'fatal: simulated worktree-add failure\n' >&2
    exit 128
  fi
fi
if [ "${_a1}" = "worktree" ] && [ "${_a2}" = "list" ] && [ -e "${FAKE_INV_MARKER:-/nonexistent}" ]; then
  printf 'fatal: simulated worktree-list failure\n' >&2
  exit 1
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
FAKE_INV_MARKER="$TEST_TMP/inv-fail-marker-cont-inventory"; rm -f -- "$FAKE_INV_MARKER"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-inventory" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-inventory" FAKE_INV_MARKER="$FAKE_INV_MARKER" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-inventory.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-inventory: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-inventory.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-inventory status"
# THE red: the old process-substitution inventory swallowed the list failure and the
# delete reaped the ref. A successful-complete inventory is required before any delete.
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-inventory: the continuation ref is retained when the inventory fails (red without the fix: the swallowed failure read as an empty listing and the delete ran)"
assert_contains "$(cat "$TEST_TMP/cont-inventory.err")" "continuation-ref-cleanup: worktree inventory failed; retaining refs/heads/${BRANCH_holder}-c1" "cont-inventory: one hint line names the retained ref"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-inventory: holder stays attached"

# --- (2i) continuation-ref-cleanup: the forced removal of $WT is ownership-verified ---------
# Before the continuation `worktree add` fails, another process (the fake git) registers an
# UNRELATED worktree at exactly the planned path — a foreign branch, with uncommitted
# changes — then the add fails as if the race were lost. The old cleanup force-removed $WT
# blindly, destroying that process's checkout. The removal now runs only when the
# registration at $WT names THIS call's ref (git's own registry is the ownership marker);
# a foreign registration is preserved — the uncommitted-file survival assertion is the red
# without the fix.
new_target cont-foreign
BRANCH_holder="$(case_branch cont-foreign)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-foreign "$BRANCH_holder")"
FOREIGN_BRANCH="cont-foreign-wt"
git -C "$TARGET" branch "$FOREIGN_BRANCH" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
FAKE_BIN="$TEST_TMP/bin-cont-foreign"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# On the continuation's plain `worktree add <wt> <branch>` (NO -b): first register an
# UNRELATED worktree (another process, the FAKE_FOREIGN_BRANCH branch) at exactly the
# planned path, with an uncommitted file, then refuse the add (the race lost).
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ]; then
  has_b=0
  for a in "$@"; do [ "$a" = "-b" ] && has_b=1; done
  if [ "$has_b" -eq 0 ]; then
    # The planned path is the first non-flag arg AFTER the `add` subcommand
    # (the command is `worktree add --quiet <path> <branch>`); skipping only
    # leading flags would grab the `worktree` subcommand instead.
    _wt_path=""
    _seen_add=0
    for a in "$@"; do
      if [ "$a" = "add" ]; then _seen_add=1; continue; fi
      [ "$_seen_add" = "1" ] || continue
      case "$a" in -*) ;; *) _wt_path="$a"; break ;; esac
    done
    if [ -n "$_wt_path" ]; then
      /usr/bin/git worktree add -q "$_wt_path" "$FAKE_FOREIGN_BRANCH" >/dev/null 2>&1 || true
      [ -d "$_wt_path" ] && printf 'foreign work\n' > "$_wt_path/foreign-uncommitted.txt"
    fi
    printf 'fatal: simulated worktree-add failure\n' >&2
    exit 128
  fi
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-foreign" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-foreign" FAKE_FOREIGN_BRANCH="$FOREIGN_BRANCH" \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-foreign.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-foreign: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-foreign.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-foreign status"
# THE red: the old blind `git worktree remove --force $WT` destroyed the foreign checkout.
# The ownership-verified removal must leave it, uncommitted file included.
FOREIGN_WT="$(git -C "$TARGET" worktree list --porcelain | awk -v b="refs/heads/$FOREIGN_BRANCH" '/^worktree /{p=substr($0,10)} $0=="branch "b{print p}')"
[ -n "$FOREIGN_WT" ] || fail "cont-foreign: the foreign worktree registration is missing from the listing (stderr=$(cat "$TEST_TMP/cont-foreign.err"))"
assert_eq "$(cat "$FOREIGN_WT/foreign-uncommitted.txt" 2>/dev/null || echo missing)" 'foreign work' "cont-foreign: the foreign checkout (uncommitted file included) survives the failed add (red without the fix: the blind force-remove deleted it)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-foreign: this call's own -c1 ref is still reaped"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-foreign: holder stays attached"

# --- (2j) merge-ref-quoting: a single quote in the branch name keeps the command runnable ---
# `fix/o'brien` is a legal git branch name. The printed merge-back command wraps the FULL
# ref in single quotes; the embedded single quote must first be escaped as '\'' or the
# command leaves the shell quotation unterminated. The escaped-token assertion — and
# shell-parsing the printed token back to the created ref — is the red without the fix.
new_target cont-quote
BRANCH_holder="fix/o'brien"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-quote "$BRANCH_holder")"
BRANCH="$BRANCH_holder" run_case cont-quote "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-quote status"
assert_eq "fix/o'brien-c1" "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "cont-quote: continuation landed on -c1"
Q="'"
assert_contains "$(cat "$TEST_TMP/cont-quote.err")" "合回：git merge --ff-only ${Q}refs/heads/fix/o${Q}\\${Q}${Q}brien-c1${Q}" "cont-quote: the printed ref escapes the embedded single quote as '\'' (red without the fix: the quote was left raw and the command broke)"
# The token the rail actually printed must shell-parse back to the created ref.
_actual_token="$(grep -o "git merge --ff-only .*" "$TEST_TMP/cont-quote.err" | tail -n1 | sed 's/^git merge --ff-only //')"
assert_eq "refs/heads/fix/o'brien-c1" "$(eval "printf '%s' $_actual_token" 2>/dev/null || echo parse-error)" "cont-quote: the printed command resolves to the intended branch"

# --- (2d) occupancy-locale: a non-English refusal never hides the held branch -------------------
# The brief offers LC_ALL=fr_FR.UTF-8 or a fake git emitting non-English messages; this host
# has no fr locale installed, so the fake-git shape stands in: with fr_FR.UTF-8 (falling
# back to C — unset on this host) AND a fake git that refuses the plain `worktree add <wt>
# <branch>` with a FRENCH fatal, the rail must still detect occupancy — it reads only
# `git worktree list --porcelain` (machine-readable, locale-free) and continues on -c1.
# Detection never looks at a git message, so the French text changes nothing.
new_target cont-locale
BRANCH_holder="$(case_branch cont-locale)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-locale "$BRANCH_holder")"
FAKE_BIN="$TEST_TMP/bin-cont-locale"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Refuse ONLY the plain attach of the HELD branch (`worktree add <path> <held-branch>`,
# no -b) with a French fatal — the shape a localized git emits when a branch is checked
# out elsewhere. Everything else passes through. The continuation's plain add names the
# NEW `-c1` branch (the held branch is never re-added), so it succeeds: that is exactly
# the behavior under test. If the rail ever reads an error message to decide occupancy,
# this refusal is where it shows up.
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ]; then
  has_b=0
  for a in "$@"; do [ "$a" = "-b" ] && has_b=1; done
  if [ "$has_b" -eq 0 ] && [ "${4:-}" = "$FAKE_GIT_HELD_BRANCH" ]; then
    printf "fatal: '%s' est déjà utilisé par un worktree %s\n" "${4:-}" "${3:-}" >&2
    exit 128
  fi
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  FAKE_GIT_HELD_BRANCH="$BRANCH_holder" \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-locale" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-locale" \
  LC_ALL=fr_FR.UTF-8 LANG=fr_FR.UTF-8 \
  timeout 30 "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-locale.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-locale: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-locale.err")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-locale status"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-locale: the French refusal did not hide the held branch — continued on -c1"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-locale: holder stays attached"

# --- (2d-n) negative control: break the porcelain occupancy match in a copy ----------------------
# The mutant makes the porcelain case pattern unmatchable (`branch refs/heads/$BRANCH` →
# `branch refs/heads/__never__`), so the held branch reads as FREE: the plain attach takes
# the fake git's French refusal and the dispatch dies precondition_failed. Case (2d)'s
# committed-on-c1 result is the red without the porcelain-only fix.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-locale-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      "branch refs/heads/$BRANCH")#      "branch refs/heads/__never_match__")#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-locale-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-locale-mutant
BRANCH_holder="$(case_branch cont-locale-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-locale-mutant "$BRANCH_holder" >/dev/null
FAKE_BIN_MUT="$TEST_TMP/bin-cont-locale-mutant"; mkdir -p "$FAKE_BIN_MUT"
cp "$FAKE_BIN/git" "$FAKE_BIN_MUT/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  FAKE_GIT_HELD_BRANCH="$BRANCH_holder" \
  PATH="$FAKE_BIN_MUT:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-locale-mutant" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-locale-mutant" \
  LC_ALL=fr_FR.UTF-8 LANG=fr_FR.UTF-8 \
  timeout 30 "$MUT_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-locale-mutant.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-locale-mutant: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-locale-mutant.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-locale-mutant: without the porcelain match the French refusal kills the dispatch (the fix's detection is what keeps (2d) green)"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-locale-mutant: no continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2n) negative control: disable the continuation branch in a copy -------------------------
# The mutant breaks the "held branch" detection (`if [ -z "$_rb_holder" ]` → `if true`), so the
# held-branch attach takes the FREE path instead: `git worktree add <wt> <branch>` on a held
# branch fails, the dispatch must die precondition_failed, never silently succeed, and never
# touch the holder (the old detach code path is gone with the block — a mutant that DETACHED
# the holder here would be the pre-fix red).
MUT_ROOT="$(mktemp -d "$TEST_TMP/branch-held-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^  if \[ -z "\$_rb_holder" \]; then#  if true; then#' || exit 1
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
