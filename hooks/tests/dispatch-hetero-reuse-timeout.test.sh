#!/usr/bin/env bash
# dispatch-hetero-reuse-timeout.test.sh — timeout re-dispatch (Fleet-Task 01M9SR04N8KPJG6QNF0NPXWRNR,
# continuation rework Fleet-Task 01M9VTP56C1W06SD5QWAFJ3KES — D0H4S3 race rules):
# The D0H4S3 review found two shapes of one class — parallel journeys racing for the same
# continuation branch or path, and the cleanup deleting someone else's ref/worktree. No
# ownership proof was added; the class is eliminated with two rules, each with a case and
# a negative control below:
#   RULE 1 — per-call unique names: the continuation branch name carries a per-call random
#       nonce (mktemp's random suffix) — `<branch>-c<nonce>` — and the worktree
#       path already ends in mktemp's random suffix; both are confirmed absent right
#       before creation, so no other journey can pre-register the same name.
#   (cont-two) two re-dispatches onto the SAME held branch produce DIFFERENT continuation
#       branch names, and both commit on top of the branch's tip. (cont-two-mut) negative
#       control: the nonce reverted to the deterministic `-c1` — the second re-dispatch
#       collides on the first one's name and dies precondition_failed (that death is the
#       red without RULE 1).
#   RULE 2 — delete nothing: the continuation section deletes no branch, force-removes no
#       worktree and deletes no file. A failed `git worktree add` prints git's reason and
#       dies non-zero; whatever the failed add left behind (the ref git creates BEFORE the
#       dir) stays for scripts/reap-dispatch-worktrees.sh to reap later.
#   (cont-addfail) the fake git leaks the continuation ref (real git's own order) then
#       refuses the add: the dispatch dies precondition_failed, the reason is printed,
#       and NOTHING is deleted — the held branch (its tip sha EQUALS BASE_SHA, the sha a
#       sha-equality rule could not tell apart), a pre-existing -c1 ref at the same sha,
#       the holder's working-tree file, AND the leaked continuation ref itself all survive.
#       (cont-addfail-mut) negative control: the mutant deletes the new branch on a failed
#       add — the leaked ref is gone (asserting the deletion is the red without RULE 2;
#       cont-addfail's survival assertion is what goes red when the fix is reverted).
#   (cont-addfail-lock) negative control for the print-after-release rule: the failure
#       line is the rail's only post-git write to the caller's stderr PIPE — while it was
#       still printed under REUSE_BRANCH_LOCK_FD, a full pipe (no reader) blocked the
#       writer and every re-dispatch of the branch convoyed on the held lock. The case
#       makes the block real: the dispatch's stderr is a FIFO nobody reads, the fake
#       git itself tops the pipe buffer full (O_NONBLOCK writes until EAGAIN) before
#       it marks and exits, and a second process acquires the SAME common-dir branch
#       lock within 30 s. Unfixed, the
#       blocked writer still holds the lock and the acquire times out (the red); fixed,
#       the lock is closed before the write and the acquire succeeds while the dispatch
#       is still alive at the blocked print.
#   (1) inherited-gates: a --reuse-branch attach inherits the killed attempt's commits as the
#       per-attempt DIFF_BASE, but the TARGET pre-commit must still validate the COMPLETE
#       unverified range (the caller's base up to the tip), never the per-attempt delta.
#   (2) branch-held: the killed attempt's rail-retained worktree holds the branch, so
#       `git worktree add <wt> <branch>` is refused by git. The rail NEVER reads, locks or
#       detaches that checkout: it continues on `<branch>-c<nonce>` created at the branch's
#       current tip, the holder's HEAD / working-tree files / marker bytes stay untouched,
#       and one stderr line names the holder, the new branch and the merge-back command
#       (the shell-quoted FULL ref `refs/heads/<cont>` — the bare short name is ambiguous
#       for a same-named tag, and a name with metacharacters like `+` must never be
#       embedded in a pattern).
#   (2j) merge-ref-quoting: a single quote in the branch name (`fix/o'brien`, a legal git
#       branch) is escaped as '\'' before the full ref is wrapped in single quotes in the
#       printed merge-back command, so the command stays executable and shell-parses back
#       to the created ref.
#   (2d) occupancy-locale: occupancy is decided ONLY by `git worktree list --porcelain`;
#       with a fake git that refuses the plain attach with a NON-English (French) message,
#       the held branch is still detected and the continuation runs (detection reads no
#       git message at all). (2d-n) negative control: break the porcelain match in a copy —
#       the dispatch must then die on the fake git's refusal.
#   (2n) negative control: disable the continuation branch in a copy — the held-branch
#       dispatch must refuse cleanly instead of silently continuing, and never touch the
#       holder.
#   (4) branch-free: the branch exists but no worktree holds it; behavior is unchanged —
#       the attach stays on the original branch and no continuation branch is created.
#   (5) env-activation: ticket-run's re-dispatch (AUTOPILOT_HETERO_REUSE_BRANCH=1) attaches at
#       the tip and measures the round's OWN delta from the resolved reuse tip. (5n) negative
#       control: revert the DIFF_BASE selection to --base only (the edit-only retry goes
#       dirty).
#   (e) inherited-content-gates: an INHERITED commit must not escape the content gates.
#   (f) wrapper-committed retry: an inherited secret is caught even when the wrapper commit
#       captures the retry. (g) HEAD-never-moved retry: the content-range gate is the only
#       scan that sees an inherited secret when the worker never commits.
#   (h) strict dual-range scope: a strict-contract retry that REVERTS an out-of-scope file
#       is caught by the per-attempt range even though the cumulative diff hides it.
#   (cont-hookbg) the continuation's worktree add is never captured in $( ) and its output
#       never rides the caller's stderr pipe (the old `1>&2`): the dispatch is run through
#       python3 subprocess.run(capture_output=True) — stdout AND stderr are real pipes, so
#       a post-checkout hook whose background sleeper inherits the stderr pipe stalls the
#       caller until the sleeper dies (the case goes red without the fix; a file-redirected
#       fixture hid exactly that). The dispatch completes while the hook's `sleep 30 &` is
#       STILL RUNNING (the sleeper being alive at the end is the fixture truth that proves
#       the rail did not wait on the hook's children; finishing inside the 30 s lifetime is
#       the host-independent bound, not a host-speed wall clock).
#   (cont-hookwrite) (b) the orphan writer keeps the add's output file alive: a
#       post-checkout hook leaves a background process that KEEPS WRITING to the
#       inherited stdout (the rail's temp output file) while the caller's stderr pipe
#       is never read during the run. The rail does NOT replay the file to stderr at
#       all (the replay is cut wholesale — every replay shape found a lock-holding
#       stall), so nothing waits on the file: the dispatch exits in finite time
#       (timeout 30) while the orphan is still writing.
#   (cont-addfail) (a) on a FAILED continuation add the rail prints ONE stderr line —
#       `git worktree add 失敗（rc=<code>），完整輸出：<path>` — and RETAINS the file:
#       git's output is never replayed to stderr, the path exists, and the file
#       carries the output (a human cats it).
#   (cont-replay-mut) THE red without the fix: the mutant restores the replay on both
#       branches — the failure report is gone (raw git output on stderr) and the
#       orphan-writer dispatch stalls past its timeout.
#   (cont-longname) the nonce is only mktemp's random suffix: a 235-byte held segment
#       keeps the continuation's last segment ≤255 bytes and the continuation succeeds
#       (the old `hetero-reuse-` prefix pushed it to 265 — git refuses, the dispatch dies).
#   (cont-remote-taken) the restored remote-name exclusion: with a configured `origin`
#       remote carrying `refs/remotes/origin/<branch>-c1` (deterministic -c1 in a mutant),
#       the dispatch refuses BEFORE creating the local branch. (cont-remote-taken-mut)
#       negative control: the exclusion disabled (`if false`) — the conflicting local
#       branch IS created; its absence in cont-remote-taken is the red without the fix.
#   (cont-scanfail) fail closed on a failed exclusion inventory: a fake git whose
#       `for-each-ref refs/remotes` dies non-zero (interrupted before emitting the
#       occupied candidate — the old process substitution read that partial list as
#       "not taken" and created the conflicting branch) — the dispatch must REFUSE the
#       continuation with a one-line reason and create NO local branch.

. "$(dirname "$0")/lib.sh"
pin_fake_build_host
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
# dirs it pins — the orphan-state dir, the XDG_RUNTIME_DIR the tmpdir fallback walks, and
# the ticket-lock dir (the rail derives it from the uid alone, never TMPDIR — the default
# /tmp/autopilot-ticket-locks-<uid> stays untouched on the host; this suite shares one private
# dir instead).
T_ROOT="$REPO_ROOT/.t/dispatch-hetero-reuse-timeout.$$"
mkdir -p "$T_ROOT"
# This trap overrides lib.sh's `trap cleanup_test_tmp EXIT`, so it must call
# cleanup_test_tmp itself: otherwise TEST_TMP (the lib-allocated sandbox, the
# ~MBs under the autopilot-tests-<uid> root) survives the run. No dispatch is
# launched until the cont-addfail-lock section, so kill_dispatch is not needed here yet.
trap 'rm -rf "$T_ROOT"; cleanup_test_tmp' EXIT
export TMPDIR="$T_ROOT/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_ORPHAN_STATE_DIR="$T_ROOT/orphans"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"; chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
export XDG_RUNTIME_DIR="$T_ROOT/runtime"; mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_LIVE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN=t
# The rail's background end-sweep (repo-residue-sweep.js reap --auto) reaps CLEAN,
# lease-expired worktrees — including this suite's fixture holders (their marker says
# created_at=1), racing the NEXT case's dispatch against its occupancy scan: a holder
# reaped between the two re-dispatches of one case reads as FREE, and the second
# re-dispatch attaches to the original branch instead of continuing (host-speed
# dependent: the reap won here, lost elsewhere). The suite never asserts reaper
# behavior, so keep the sweep out of the test window.
export AUTOPILOT_DISPATCH_END_SWEEP=0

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
    timeout 30 "${CASE_SCRIPT:-$SCRIPT}" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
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
    timeout 30 "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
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

# --- (2) branch-held: the retained worktree holds the branch; continue on a nonced branch --
# The rail must NOT read, lock or detach the holder: its HEAD, working-tree files and marker
# bytes stay exactly as they were, and the continuation lands on `<branch>-c<nonce>` (the
# per-call RULE-1 name) at the branch's current tip. One stderr line names the holder, the
# new branch and the merge-back command (the shell-quoted FULL ref).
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
# The continuation name carries the per-call nonce (RULE 1): the prefix plus a random
# suffix, never the old deterministic -cN.
CONT="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
case "$CONT" in
  "${BRANCH_holder}-c"??????*) : ;;
  *) fail "branch-held: the continuation name '$CONT' lacks the per-call nonce suffix (want ${BRANCH_holder}-c + nonce)" ;;
esac
# The continuation branch exists, was created at the branch's tip, and carries the wrapper
# commit on top; the original branch still points at its tip and its holder still owns it.
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/$CONT" && echo true || echo false)" "continuation branch $CONT created"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "original branch tip unchanged"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$CONT~1")" "continuation started at the original branch tip"
assert_eq 'clean edit' "$(git -C "$TARGET" show "$CONT:result.txt" 2>/dev/null)" "wrapper commit landed on the continuation branch"
assert_eq "$CONT" "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "result JSON names the continuation branch"
# The stderr line: holder path, new branch, sha12 origin, merge-back command.
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "reuse-branch: $BRANCH_holder 被 $holder 簽出" "stderr names the holder path"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "改在 $CONT 續派" "stderr names the continuation branch"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "起點 $(printf '%s' "$holder_head" | cut -c1-12)" "stderr names the sha12 origin"
assert_contains "$(cat "$TEST_TMP/branch-held.err")" "合回：git merge --ff-only 'refs/heads/$CONT'" "stderr gives the shell-quoted full-ref merge-back command"
# The holder is untouched: HEAD, working-tree files, marker bytes.
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "holder stays attached to the branch (never detached)"
assert_eq "$holder_head" "$(git -C "$holder" rev-parse HEAD)" "holder HEAD unchanged"
assert_eq "$holder_marker_sha" "$(sha256sum "$holder/.autopilot-worktree" | awk '{print $1}')" "holder marker bytes unchanged"
assert_eq 'held edit' "$(cat "$holder/untouched.txt")" "holder working-tree file bytes unchanged"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "main checkout clean"

# --- (stale-holder) holder dir gone: prune + attach the SAME branch (01M9SR04N8KPJG6QNF0NPXWRNR #4)
# A registration whose directory vanished must not force a -c<nonce> fork: the rail prunes
# it and attaches the existing branch. NEGATIVE CONTROL is case (2) above: a live holder
# (dir present) still yields a -c<nonce> continuation and an untouched holder.
new_target stale-holder
BRANCH_holder="$(case_branch stale-holder)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder stale-holder "$BRANCH_holder")"
holder_head="$(git -C "$holder" rev-parse HEAD)"
rm -rf "$holder"
assert_contains "$(git -C "$TARGET" worktree list --porcelain)" "branch refs/heads/$BRANCH_holder" "stale registration still lists the branch before dispatch"
BRANCH="$BRANCH_holder" run_case stale-holder "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "stale-holder status"
assert_eq "$BRANCH_holder" "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "stale-holder: same branch reused, no -c fork"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$BRANCH_holder~1")" "stale-holder: wrapper commit sits on the original tip"
case "$(cat "$TEST_TMP/stale-holder.err")" in
  *續派*) fail "stale-holder: rail forked a continuation branch for a gone holder" ;;
esac

# --- (cont-two) RULE 1: two re-dispatches onto the same held branch → DIFFERENT names ------
# The old rail continued on `<branch>-c1`, then `-c2`, …: two parallel re-dispatches onto
# the same held branch computed the SAME name and raced on it. With the per-call nonce each
# journey computes a name no other journey can know: the second re-dispatch lands on a
# DIFFERENT branch, both commits land, and the first continuation's ref is untouched.
new_target cont-two
BRANCH_holder="$(case_branch cont-two)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-two "$BRANCH_holder")"
holder_head="$(git -C "$holder" rev-parse HEAD)"
BRANCH="$BRANCH_holder" run_case cont-two-a "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-two: first re-dispatch committed"
CONT_A="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
BRANCH="$BRANCH_holder" run_case cont-two-b "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-two: second re-dispatch committed"
CONT_B="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
assert_neq "$CONT_A" "$CONT_B" "cont-two: the two re-dispatches produced DIFFERENT continuation names (RULE 1 — a deterministic name would collide here and kill the second re-dispatch)"
# Both continuations start at the branch's tip and carry the wrapper commit; the held
# branch and its holder are untouched by either.
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "cont-two: the held branch tip is unchanged by both re-dispatches"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$CONT_A~1")" "cont-two: the first continuation started at the branch tip"
assert_eq "$holder_head" "$(git -C "$TARGET" rev-parse "$CONT_B~1")" "cont-two: the second continuation started at the branch tip"
assert_eq 'clean edit' "$(git -C "$TARGET" show "$CONT_A:result.txt" 2>/dev/null)" "cont-two: the first continuation carries the wrapper commit"
assert_eq 'clean edit' "$(git -C "$TARGET" show "$CONT_B:result.txt" 2>/dev/null)" "cont-two: the second continuation carries the wrapper commit"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/$CONT_A" && echo true || echo false)" "cont-two: the first continuation's ref survives the second re-dispatch"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-two: the holder stays attached"

# --- (cont-two-mut) negative control: the deterministic -c1 name collides --------------------
# THE red without RULE 1: the mutant reverts the nonce to the old deterministic `-c1`. The
# first re-dispatch creates `<branch>-c1`; the second re-dispatch computes the SAME name,
# the before-creation absence check finds it taken, and the dispatch dies precondition_failed
# (deleting nothing). Without the per-call nonce, two re-dispatches onto the same held
# branch cannot both succeed.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-two-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^    _rb_new="\${BRANCH}-c\${_rb_nonce}"$#    _rb_new="${BRANCH}-c1"#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-two-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-two-mutant
BRANCH_holder="$(case_branch cont-two-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-two-mutant "$BRANCH_holder" >/dev/null
BRANCH="$BRANCH_holder" run_case_mut cont-two-mut-a "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-two-mutant: the first re-dispatch commits on the deterministic -c1"
assert_eq "$(printf '%s' "$JSON" | json_field branch | tr -d '"')" "${BRANCH_holder}-c1" "cont-two-mutant: the deterministic name is <branch>-c1"
# THE red: the second re-dispatch computes the SAME -c1, finds it registered, and dies
# instead of continuing on a fresh name (cont-two's two-different-names result is what
# goes red without RULE 1).
BRANCH="$BRANCH_holder" run_case_mut cont-two-mut-b "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-two-mutant: the second re-dispatch dies on the colliding deterministic name (cont-two's two different names are the red without RULE 1)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-two-mutant: the colliding ref is retained (the refusal deletes nothing)"
rm -rf "$MUT_ROOT"

# --- (cont-addfail) RULE 2: a failed continuation worktree add deletes NOTHING --------------
# The fake git (per-case bin dir, FIRST on PATH) simulates real git's own order for the
# continuation's `worktree add -b <cont> <wt> <tip>`: it LEAKS the new branch ref (real git
# creates the ref BEFORE the directory), then refuses the add (exit 128). The held branch B
# sits exactly at BASE_SHA — its tip sha EQUALS the sha a sha-equality cleanup would compare
# against — and a pre-existing -c1 ref at the same sha sits alongside. The rail prints git's
# reason, dies precondition_failed, and deletes NOTHING: B, the pre-existing -c1, the
# holder's working-tree file AND the leaked continuation ref itself all survive — the
# residue is left for scripts/reap-dispatch-worktrees.sh.
new_target cont-addfail
BRANCH_holder="$(case_branch cont-addfail)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"   # B at develop's tip: B == BASE_SHA on purpose
git -C "$TARGET" checkout -q develop
holder="$(make_holder cont-addfail "$BRANCH_holder")"
holder_marker_sha="$(sha256sum "$holder/.autopilot-worktree" | awk '{print $1}')"
printf 'held edit\n' > "$holder/untouched.txt"
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
BASE_SHA="$(git -C "$TARGET" rev-parse develop)"
assert_eq "$TIP_SHA" "$BASE_SHA" "cont-addfail fixture: the held branch tip equals BASE_SHA (the sha-equality ambiguity)"
# A pre-existing -cN ref at the same sha: not created by this call, must survive.
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1" "$TIP_SHA"
C1_SHA_BEFORE="$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1")"
# Ref inventory BEFORE the dispatch: the diff against the after-inventory isolates the
# leak (a bare `B-c*` glob would also match the pre-existing -c1 above).
_REFS_BEFORE="$(git -C "$TARGET" for-each-ref --format='%(refname)' | sort)"
FAKE_BIN="$TEST_TMP/bin-cont-addfail"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Refuse ONLY the continuation's `worktree add -b <cont> <wt> <tip>` (WITH -b — the
# continuation add carries the per-call name; the plain attach has no -b), AFTER leaking
# the new branch ref the way real git does (the ref is created BEFORE the directory, so a
# failed add leaves it behind). The rail must then delete NOTHING.
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ]; then
  _has_b=0; _newb=""; _args=()
  for a in "$@"; do
    if [ "$_has_b" = "1" ]; then _newb="$a"; _has_b=0; continue; fi
    case "$a" in
      -b) _has_b=1 ;;
      -*) ;;
      *) _args+=("$a") ;;
    esac
  done
  if [ -n "$_newb" ]; then
    # $@ = worktree add --quiet -b <newb> <path> <tip>: the positional args are
    # (worktree, add, path, tip) — the start-point is _args[3].
    /usr/bin/git branch --no-track -- "$_newb" "${_args[3]:-HEAD}" >/dev/null 2>&1 || true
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
  timeout 30 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-addfail.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-addfail: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-addfail.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-addfail status"
# (a) the failed add is reported as ONE stderr line — `git worktree add 失敗（rc=<code>），
# 完整輸出：<path>` — carrying the exit code and the retained output path; git's own
# output is NOT replayed to stderr, it stays in the retained file for a human to cat.
_a_err="$(cat "$TEST_TMP/cont-addfail.err")"
_a_fail_line="$(printf '%s\n' "$_a_err" | grep '^git worktree add 失敗（rc=' || true)"
_a_fail_count="$(printf '%s\n' "$_a_fail_line" | grep -c . || true)"
assert_eq '1' "$_a_fail_count" "cont-addfail (a): stderr carries exactly one failure line"
assert_contains "$_a_fail_line" 'rc=128' "cont-addfail (a): the failure line carries the exit code"
_a_path="${_a_fail_line#*完整輸出：}"
[ -f "$_a_path" ] || fail "cont-addfail (a): the retained output path is missing: $_a_path"
assert_contains "$(cat "$_a_path")" 'fatal: simulated worktree-add failure' "cont-addfail (a): the retained file carries git's output"
assert_not_contains "$_a_err" 'fatal: simulated worktree-add failure' "cont-addfail (a): git's output is NOT replayed to stderr"
assert_eq '1' "$(grep -c '完整輸出：' "$TEST_TMP/cont-addfail.err" || true)" "cont-addfail (a): the output path appears on exactly the one failure line"
# RULE 2b: the pre-existing files and branches are untouched. B's tip sha EQUALS BASE_SHA
# (and the continuation's start sha) — a sha-equality rule could not tell it apart from a
# ref this call created. It survives, sha-for-sha.
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/$BRANCH_holder" 2>/dev/null || echo gone)" "cont-addfail: the held branch (pre-existing, sha == base) is never deleted"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-addfail: the pre-existing -c1 ref survives (not this call's)"
assert_eq "$C1_SHA_BEFORE" "$(git -C "$TARGET" rev-parse "refs/heads/${BRANCH_holder}-c1" 2>/dev/null || echo gone)" "cont-addfail: the pre-existing -c1 sha is unchanged"
assert_eq 'held edit' "$(cat "$holder/untouched.txt" 2>/dev/null || echo gone)" "cont-addfail: the holder's working-tree file bytes survive"
assert_eq "$holder_marker_sha" "$(sha256sum "$holder/.autopilot-worktree" 2>/dev/null | awk '{print $1}')" "cont-addfail: the holder's marker bytes survive"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-addfail: the holder stays attached"
# RULE 2c: the leaked continuation ref (created by the fake git, as real git would) is NOT
# reaped by the rail — it stays for scripts/reap-dispatch-worktrees.sh. The before/after ref
# diff isolates it: exactly one NEW ref appears (at the creation tip), and no worktree
# registers it.
_LEAKS="$(comm -13 <(printf '%s\n' "$_REFS_BEFORE") <(git -C "$TARGET" for-each-ref --format='%(refname)' | sort))"
assert_eq '1' "$(printf '%s' "$_LEAKS" | grep -c . || true)" "cont-addfail: exactly one NEW ref exists after the failed add (the leak is retained for the reaper)"
_LEAK="${_LEAKS%%$'\n'*}"
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse "$_LEAK" 2>/dev/null || echo gone)" "cont-addfail: the leaked ref still points at the creation tip"
assert_eq '0' "$(git -C "$TARGET" worktree list --porcelain | grep -c "^branch refs/heads/$_LEAK$" || true)" "cont-addfail: no worktree registers the leaked ref (the add created no checkout)"

# --- (cont-addfail-mut) negative control: delete the new branch on a failed add --------------
# THE red without RULE 2: the mutant deletes the continuation branch (`git branch -D`) when
# the add fails. The leaked ref (the one real git's failed add would leave behind) is gone —
# the destruction RULE 2 exists to prevent. cont-addfail's leak-survival assertion is exactly
# what goes red when the deletion is present.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-addfail-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^      _wt_lock_fail "git worktree add failed (reuse-branch continuation: \$_rb_new)"$#      git branch -D "$_rb_new" >/dev/null 2>&1 || true; _wt_lock_fail "git worktree add failed (reuse-branch continuation: $_rb_new)"#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-addfail-mutant: mutated script is not valid bash (sed anchor drifted)"
new_target cont-addfail-mutant
BRANCH_holder="$(case_branch cont-addfail-mutant)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"   # B at develop's tip: B == BASE_SHA
git -C "$TARGET" checkout -q develop
make_holder cont-addfail-mutant "$BRANCH_holder" >/dev/null
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" update-ref "refs/heads/${BRANCH_holder}-c1" "$TIP_SHA"
_REFS_BEFORE_MUT="$(git -C "$TARGET" for-each-ref --format='%(refname)' | sort)"
FAKE_BIN_MUT="$TEST_TMP/bin-cont-addfail-mutant"; mkdir -p "$FAKE_BIN_MUT"
cp "$FAKE_BIN/git" "$FAKE_BIN_MUT/git"
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN_MUT:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-addfail-mutant" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-addfail-mutant" \
  timeout 30 "$MUT_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-addfail-mutant.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-addfail-mutant: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-addfail-mutant.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-addfail-mutant status"
# THE red: the mutant's delete-on-failure removed the leaked continuation ref — the
# before/after ref diff is EMPTY (the pre-existing -c1 fixture ref was never the delete
# target and survives). (The held branch survives too — the mutant's blind delete targets
# only the new name.)
assert_eq '' "$(comm -13 <(printf '%s\n' "$_REFS_BEFORE_MUT") <(git -C "$TARGET" for-each-ref --format='%(refname)' | sort))" "cont-addfail-mutant: the delete-on-failure removed the leaked continuation ref (cont-addfail's leak-survival assertion is the red without RULE 2)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-addfail-mutant: the pre-existing -c1 fixture ref is untouched (the blind delete only hit the new name)"
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse --verify --quiet "refs/heads/$BRANCH_holder" 2>/dev/null || echo gone)" "cont-addfail-mutant: the held branch still survives (the blind delete only hit the new name)"
rm -rf "$MUT_ROOT"

# --- (cont-addfail-lock) release the branch lock before the failure print ---------------
# Fill an unread stderr FIFO so the failure print blocks, then acquire the same lock.
# timeout owns the dispatch process group; normal cleanup and EXIT share kill_dispatch.
# Assert the group is alive before cleanup and has no live members afterward, so the
# wedged dispatch cannot outlive this case.
new_target cont-addfail-lock
BRANCH_holder="$(case_branch cont-addfail-lock)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
make_holder cont-addfail-lock "$BRANCH_holder" >/dev/null
_LOCK_FILE="$TARGET/.git/autopilot-reuse-branch.lock"
_LOCK_FIFO="$TEST_TMP/cont-addfail-lock.fifo"
_LOCK_MARKER="$TEST_TMP/cont-addfail-lock.marker"
rm -f "$_LOCK_FIFO" "$_LOCK_MARKER" "$_LOCK_FILE"
mkfifo "$_LOCK_FIFO"
# Open the FIFO read-write (a writer's open then never blocks) but NEVER read it: the
# undrained pipe is the stall the writer must not hold the lock across.
exec {_LOCK_FIFO_RD}<> "$_LOCK_FIFO"
FAKE_BIN="$TEST_TMP/bin-cont-addfail-lock"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Refuse ONLY the continuation's `worktree add -b <cont> <wt> <tip>` (WITH -b), AFTER
# leaking the new branch ref the way real git does. At that moment the rail holds the
# branch lock, so top the caller's stderr FIFO full and mark just before exiting —
# SYNCHRONOUSLY, in the fake git itself: O_NONBLOCK writes until EAGAIN, topped off
# single byte by single byte until EAGAIN, so the pipe is provably full whatever the
# host load (no background filler, no settle delay). The test acquires the lock after
# the fake git exits; the rail's failure-line write then BLOCKS on the full, undrained
# pipe. If the fill fails, the marker is never touched and the case fails loudly.
if [ "${1:-}" = "worktree" ] && [ "${2:-}" = "add" ]; then
  _has_b=0; _newb=""; _args=()
  for a in "$@"; do
    if [ "$_has_b" = "1" ]; then _newb="$a"; _has_b=0; continue; fi
    case "$a" in
      -b) _has_b=1 ;;
      -*) ;;
      *) _args+=("$a") ;;
    esac
  done
  if [ -n "$_newb" ]; then
    /usr/bin/git branch --no-track -- "$_newb" "${_args[3]:-HEAD}" >/dev/null 2>&1 || true
    # Drop every inherited fd above 0/1/2 — the rail's reuse-branch lock fd among
    # them — BEFORE the fill: the fill child would otherwise run holding a copy of
    # the lock fd, and one inherited copy of the lock fd keeps the flock held after
    # the rail's release-then-print (a flock only clears when the LAST copy of its
    # open file description closes), so the case's lock-acquire assertion could
    # never pass. The fill is synchronous — the child exits before the fake git
    # does — but it starts with a clean descriptor table regardless. Closing the
    # fake git's own copies never touches the rail's descriptors.
    for _fd in $(cd /proc/self/fd && ls); do
      case $_fd in 0|1|2) continue ;; esac
      eval "exec $_fd>&-" 2>/dev/null || true
    done
    # Fill the FIFO synchronously and prove it full before marking: bulk O_NONBLOCK
    # writes until nothing fits (EAGAIN), then single bytes until EAGAIN. Nobody
    # reads this FIFO, so once full it stays full — no filler process, no settle
    # delay, no host-speed dependence. Any fill failure exits without the marker,
    # so the case fails loudly instead of passing by timing luck.
    python3 - <<'PYFILL' || exit 1
import os
fd = os.open(os.environ["FAKE_GIT_FILL_FIFO"], os.O_WRONLY | os.O_NONBLOCK)
try:
    while True:
        try:
            os.write(fd, b"\0" * 65536)
        except BlockingIOError:
            break
    while True:
        try:
            os.write(fd, b"\0")
        except BlockingIOError:
            break
finally:
    os.close(fd)
PYFILL
    printf 'fatal: simulated worktree-add failure\n' >&2
    : > "$FAKE_GIT_LOCK_MARKER"
    exit 128
  fi
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
# The ONE cleanup for the wedged dispatch, shared by the normal path AND the EXIT trap
# It uses ONLY the
# $! taken at launch, which stays this shell's child and is never reaped or reused before
# the wait. TERM the timeout wrapper first (it forwards to its child), give the tree at
# most 2 s, then KILL the whole GROUP (GNU timeout is its own group leader: pgid == pid)
# and the pid itself, and only then wait — never a signal after the wait, because once
# reaped the number may already belong to someone else. The variable is cleared on entry,
# so the EXIT trap after a normal-path cleanup (and any second call) is a no-op.
kill_dispatch() {
  [ -n "${DISPATCH_PID:-}" ] || return 0
  local pid="$DISPATCH_PID" _i
  DISPATCH_PID=""
  kill -TERM "$pid" 2>/dev/null || true
  for _i in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  kill -KILL -- -"$pid" "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
}
dispatch_group_state() { # <pgid> → alive|dead; ignore zombies
  python3 - "$1" <<'PYPROC'
import glob, sys
pgid = int(sys.argv[1])
for path in glob.iglob('/proc/[0-9]*/stat'):
    try:
        with open(path) as f:
            fields = f.read().rsplit(')', 1)[1].split()
        if int(fields[2]) == pgid and fields[0] != 'Z':
            print('alive')
            break
    except (OSError, ValueError, IndexError):
        continue
else:
    print('dead')
PYPROC
}
# launch_wedged_dispatch <name> <fake-bin> <fifo> <marker> — start the dispatch that ends
# wedged on the full FIFO, as `timeout -k 2 60 <dispatch> &`: the background process IS
# GNU timeout, which puts ITSELF in a new process group (pgid == its pid == $!), so the
# whole tree — rail, fake git, the fake git's fill child — stays in ONE group, and the timeout's own
# expiry (60 s, KILL 2 s later) is the hard upper bound even if every cleanup failed. The
# inner bash only cd's and exec's (bash→env→rail, one pid); the rail's stderr is the FIFO.
launch_wedged_dispatch() {
  local name="$1" fakebin="$2" fifo="$3" marker="$4"
  timeout -k 2 60 bash -c '
    cd "$1" || exit 1
    exec env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      PATH="$2:$3:$PATH" \
      AUTOPILOT_DISPATCH_RUNS_DIR="$4" AUTOPILOT_WORKTREE_ROOT="$5" \
      FAKE_GIT_LOCK_MARKER="$6" FAKE_GIT_FILL_FIFO="$7" \
      "$8" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" \
      --model cursor-grok-4.6 --grok-bin "$3/grok" \
      --branch "$9" --prompt-file "${10}" --timeout 15s --reuse-branch \
      2>"$7" >"${11}"
  ' _ "$TARGET" "$fakebin" "$BINDIR" "$TEST_TMP/runs-$name" \
    "$TEST_TMP/wts-$name" "$marker" "$fifo" "$SCRIPT" \
    "$BRANCH_holder" "$PROMPT" "$TEST_TMP/$name.out" &
  DISPATCH_PID=$!
}
# ONE cleanup for every exit path: the trap runs the same kill_dispatch as the normal
# path (its cleared variable makes a second call a no-op), drops T_ROOT, and hands
# TEST_TMP back to lib.sh's cleanup_test_tmp — this trap overrides lib's own
# `trap cleanup_test_tmp EXIT`, so without the call here the lib sandbox survives the
# run. The BASHPID guard keeps the handler a no-op should a subshell ever rerun the
# inherited EXIT trap (the TEST_TMP cascade lib.sh guards against). INT routes through
# `exit` so it dies through this same handler. TERM has no custom trap on purpose: bash
# defers a TERM trap until the foreground dispatch finishes, and the test runner KILLs
# 3-5 s later, so cleanup never runs and both temp dirs survive. Without a TERM trap bash
# immediately runs this EXIT trap and exits; a foreground dispatch still running at the
# moment of interruption finishes on its own timeout and may leave an empty directory.
test_cleanup_all() {
  [ "$BASHPID" = "$__TEST_TOP_BASHPID" ] || return 0
  kill_dispatch
  rm -rf "$T_ROOT"
  cleanup_test_tmp
}
trap test_cleanup_all EXIT
trap 'exit 130' INT
launch_wedged_dispatch cont-addfail-lock "$FAKE_BIN" "$_LOCK_FIFO" "$_LOCK_MARKER"
# Wait until fake git is about to exit; acquiring the lock below confirms it has exited.
for _i in $(seq 1 300); do [ -e "$_LOCK_MARKER" ] && break; sleep 0.1; done
[ -e "$_LOCK_MARKER" ] || { kill_dispatch; fail "cont-addfail-lock: the dispatch never reached the continuation add (no marker in 30 s)"; }
# Acquire the SAME common-dir branch lock the rail holds/released, within 30 s.
flock -x -w 30 "$_LOCK_FILE" -c 'true'; _LOCK_ACQ_RC=$?
assert_eq '0' "$_LOCK_ACQ_RC" "cont-addfail-lock: the branch lock is acquirable while the failure line is in flight (the line must be printed AFTER the lock is released)"
# The lifecycle assertions bracket the cleanup, keyed on the pgid saved BEFORE it (the
# cleanup clears the variable; the number itself is only stable up to the wait).
_STUCK_PGID="$DISPATCH_PID"
assert_eq 'alive' "$(dispatch_group_state "$_STUCK_PGID")" "cont-addfail-lock: the wedged dispatch's process group has live members BEFORE the cleanup (empty or gone = broken fixture, never green)"
kill_dispatch
# Killed members linger as unreaped zombies for a moment — give the reaper up to 2 s.
for _i in $(seq 1 20); do
  [ "$(dispatch_group_state "$_STUCK_PGID")" = "dead" ] && break
  sleep 0.1
done
assert_eq 'dead' "$(dispatch_group_state "$_STUCK_PGID")" "cont-addfail-lock: NO live process is left in the dispatch's process group after the cleanup (the red without kill_dispatch)"
echo "PROBE cont-addfail-lock pgid=$_STUCK_PGID wedged tree reaped by kill_dispatch" >&2
exec {_LOCK_FIFO_RD}>&-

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
CONT="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
case "$CONT" in
  "${BRANCH_holder}-c"*) : ;;
  *) fail "cont-quote: the continuation name '$CONT' does not start with ${BRANCH_holder}-c" ;;
esac
Q="'"
assert_contains "$(cat "$TEST_TMP/cont-quote.err")" "改在 ${CONT} 續派" "cont-quote: stderr names the continuation branch"
# The printed ref must escape the embedded single quote as '\'' and wrap the FULL ref.
# The replacement is the rail's own expression (a raw ' becomes the 4-char token '\'' ).
_FULL="refs/heads/$CONT"
_ESC="${_FULL//"'"/"'\''"}"
assert_contains "$(cat "$TEST_TMP/cont-quote.err")" "合回：git merge --ff-only ${Q}${_ESC}${Q}" "cont-quote: the printed ref escapes the embedded single quote as '\\'' (red without the fix: the quote was left raw and the command broke)"
# The token the rail actually printed must shell-parse back to the created ref.
_actual_token="$(grep -o "git merge --ff-only .*" "$TEST_TMP/cont-quote.err" | tail -n1 | sed 's/^git merge --ff-only //')"
assert_eq "$_FULL" "$(eval "printf '%s' $_actual_token" 2>/dev/null || echo parse-error)" "cont-quote: the printed command resolves to the intended branch"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-quote: holder stays attached"

# --- (2d) occupancy-locale: a non-English refusal never hides the held branch -------------------
# The brief offers LC_ALL=fr_FR.UTF-8 or a fake git emitting non-English messages; this host
# has no fr locale installed, so the fake-git shape stands in: with fr_FR.UTF-8 (falling
# back to C — unset on this host) AND a fake git that refuses the plain `worktree add <wt>
# <branch>` with a FRENCH fatal, the rail must still detect occupancy — it reads only
# `git worktree list --porcelain` (machine-readable, locale-free) and continues. Detection
# never looks at a git message, so the French text changes nothing.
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
# out elsewhere. Everything else passes through. The continuation's add carries -b (the
# per-call name), so it succeeds: that is exactly the behavior under test. If the rail
# ever reads an error message to decide occupancy, this refusal is where it shows up.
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
  timeout 30 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-locale.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-locale: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-locale.err")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-locale status"
CONT="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
case "$CONT" in
  "${BRANCH_holder}-c"*) : ;;
  *) fail "cont-locale: the continuation name '$CONT' does not start with ${BRANCH_holder}-c" ;;
esac
assert_eq "$(git -C "$TARGET" rev-parse "$BRANCH_holder")" "$(git -C "$TARGET" rev-parse "$CONT~1")" "cont-locale: the French refusal did not hide the held branch — continued at the branch tip"
assert_eq "$BRANCH_holder" "$(git -C "$holder" symbolic-ref --quiet --short HEAD 2>/dev/null || echo detached)" "cont-locale: holder stays attached"

# --- (2d-n) negative control: break the porcelain occupancy match in a copy ----------------------
# The mutant makes the porcelain case pattern unmatchable (`branch refs/heads/$BRANCH` →
# `branch refs/heads/__never__`), so the held branch reads as FREE: the plain attach takes
# the fake git's French refusal and the dispatch dies precondition_failed. Case (2d)'s
# committed result is the red without the porcelain-only fix.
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
  timeout 30 "$MUT_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-locale-mutant.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-locale-mutant: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-locale-mutant.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-locale-mutant: without the porcelain match the French refusal kills the dispatch (the fix's detection is what keeps (2d) green)"
assert_eq '' "$(git -C "$TARGET" for-each-ref --format='%(refname)' "refs/heads/${BRANCH_holder}-c*")" "cont-locale-mutant: no continuation branch created"
rm -rf "$MUT_ROOT"

# --- (2n) negative control: disable the continuation branch in a copy -------------------------
# The mutant breaks the "held branch" detection (`if [ -z "$_rb_holder" ]` → `if true`), so the
# held-branch attach takes the FREE path instead: `git worktree add <wt> <branch>` on a held
# branch fails, the dispatch must die precondition_failed, never silently succeed, and never
# touch the holder (the old detach code path is gone).
MUT_ROOT="$(mktemp -d "$TEST_TMP/branch-held-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^  if \[ -z "\$_rb_holder" \] && \[ "\$_rb_behind" -eq 0 \]; then#  if true; then#' || exit 1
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
assert_eq '' "$(git -C "$TARGET" for-each-ref --format='%(refname)' "refs/heads/${BRANCH_holder}-c*")" "mutant creates no continuation branch"
rm -rf "$MUT_ROOT"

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
# The attach stayed on the ORIGINAL branch: no continuation branch of any shape was
# created (the old -cN names and the new -c<nonce> names all start <branch>-c).
assert_eq '' "$(git -C "$TARGET" for-each-ref --format='%(refname)' "refs/heads/${BRANCH_holder}-c*")" "no continuation branch when the branch is free"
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
    timeout 30 "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-editonly" \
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
# The mutant reverts the base lift — DIFF_BASE_SHA stays the caller's --base instead of
# the resolved reuse tip — so the env path keeps DIFF_BASE_SHA at --base and the
# edit-only retry goes dirty with its edit uncommitted — proving the case-(5) assertions
# above are red without the fix.
MUT_ROOT="$(mktemp -d "$TEST_TMP/env-activate-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's/^  DIFF_BASE_SHA="\$REUSE_BRANCH_PRE_TIP"$/  DIFF_BASE_SHA="$BASE_SHA"/' || exit 1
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
  timeout 30 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-secret-clean" \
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
  timeout 30 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok-noop" \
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
    timeout 60 "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output --strict-contract --contract-file "$STRICT_CONTRACT_FILE" \
    --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin "$BINDIR/codex-revert" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 30s --reuse-branch 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/$name.err")"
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

# --- (cont-hookbg) the continuation's worktree add is not captured in $( ) ---------------
# A post-checkout hook that leaves a BACKGROUND process (sleep 30) holding the inherited
# stdout/stderr must not stall the continuation: the old code captured the add's output in
# a command substitution, whose pipe stays open until the background sleep exits 30 s
# later — the lock and the worker stall with it. The rail must finish the WHOLE dispatch
# while the hook's sleeper is STILL ALIVE — finishing inside the sleeper's 30 s lifetime
# is the host-independent stall proof (a host-bound wall-clock cap is not: a slow host
# takes well over 10 s for an ordinary dispatch).
new_target cont-hookbg
BRANCH_holder="$(case_branch cont-hookbg)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-hookbg "$BRANCH_holder" >/dev/null
# Fires on the continuation's `git worktree add`: spawn a background sleeper (holding the
# inherited descriptors), record its pid, exit at once.
SLEEPPIDS="$TEST_TMP/cont-hookbg-sleeppids"
: > "$SLEEPPIDS"
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/post-checkout" <<HOOK
#!/usr/bin/env bash
sleep 30 &
_sl="\$!"
printf '%s\n' "\$!" >> $SLEEPPIDS
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/post-checkout"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-cont-hookbg"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
rc=0
t0=$SECONDS
# The caller is python3 subprocess.run(capture_output=True): the dispatch's stdout AND
# stderr are REAL PIPES. With the old `1>&2` the hook's sleeper inherited the stderr pipe
# and the caller's read blocked until the sleeper died at 30 s (this case goes red without
# the fix). Python's own stderr still lands in the err file — but only AFTER it has
# drained the dispatch's pipe.
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-hookbg" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-hookbg" \
  SCRIPT_PATH="$SCRIPT" G_ROK="$BINDIR/grok" P_FILE="$PROMPT" \
  python3 -c '
import os, subprocess, sys
cmd = [os.environ["SCRIPT_PATH"], "--no-verify-tip", "--no-verify-reason", "test fixture", "--runner", "grok",
       "--pin-reason", "test fixture", "--model", "cursor-grok-4.6",
       "--grok-bin", os.environ["G_ROK"],
       "--branch", sys.argv[1], "--prompt-file", os.environ["P_FILE"],
       "--timeout", "15s", "--reuse-branch"]
try:
    p = subprocess.run(cmd, capture_output=True, timeout=60)
except subprocess.TimeoutExpired:
    sys.stderr.write("cont-hookbg caller: timed out at 10s with the dispatch still holding the stderr pipe\n")
    sys.exit(124)
sys.stdout.write(p.stdout.decode("utf-8", "replace"))
sys.stderr.write(p.stderr.decode("utf-8", "replace"))
' "$BRANCH_holder" 2>"$TEST_TMP/cont-hookbg.err")" || rc=$?
_elapsed=$((SECONDS - t0))
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-hookbg: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-hookbg.err")"
echo "PROBE wall_secs=$(printf '%s' "$JSON" | json_field wall_secs) caller_elapsed=$_elapsed rc=$rc" >&2
[ "$_elapsed" -lt 30 ] || fail "cont-hookbg: the continuation took ${_elapsed}s — the hook's background sleep 30 must not stall it (want <30s: the dispatch must finish INSIDE the sleeper's lifetime; the liveness check below is the proof)"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-hookbg status"
# The hook really fired and its sleeper is STILL running (the dispatch ended well before
# 30 s): the rail provably did not wait on the hook's background process.
_sleeppid="$(head -n 1 "$SLEEPPIDS")"
[ -n "$_sleeppid" ] || fail "cont-hookbg: the post-checkout hook never ran (fixture broken)"
kill -0 "$_sleeppid" 2>/dev/null || fail "cont-hookbg: the background sleep already exited (the rail waited on the hook's children)"
while IFS= read -r _p; do kill "$_p" 2>/dev/null || true; done < "$SLEEPPIDS"

# --- (cont-hookwrite) (b) the orphan keeps writing; the caller never reads stderr --------
# A post-checkout hook that leaves a background process which KEEPS WRITING to the
# inherited stdout (= the rail's temp output file) must not stall the continuation:
# the rail does NOT replay the file to stderr at all — the replay is cut wholesale
# (every replay shape found a lock-holding stall) — so nothing waits on the file or
# the orphan, and the dispatch exits in finite time (timeout 30) while the writer is
# still running. THE red without the fix is cont-replay-mut below (replay restored:
# the dispatch stalls and the wrapper's timeout fires).
new_target cont-hookwrite
BRANCH_holder="$(case_branch cont-hookwrite)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-hookwrite "$BRANCH_holder" >/dev/null
# Fires on the continuation's `git worktree add`: spawn a bounded background WRITER that
# keeps appending to the inherited stdout (= the rail's temp output file), record its pid,
# exit at once. ~10 KB/s (1KB per 100ms, 200KB total) out-grows the 64KB stderr pipe
# buffer within a few seconds — enough to stall any replay that drains the file into the
# undrained pipe.
ORPHIDS="$TEST_TMP/cont-hookwrite-orphids"
: > "$ORPHIDS"
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/post-checkout" <<HOOK
#!/usr/bin/env bash
( for _i in \$(seq 1 200); do head -c 1024 /dev/zero; sleep 0.1; done ) &
printf '%s\n' "\$!" >> $ORPHIDS
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/post-checkout"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-cont-hookwrite"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
STDOUT_FILE="$TEST_TMP/cont-hookwrite.out"
: > "$STDOUT_FILE"
rc=0
t0=$SECONDS
# The caller's stderr is a PIPE that python deliberately NEVER reads during the run (it
# only reads it after the process has exited). With any restored replay, the orphan's
# growing file pushes past the 64KB pipe buffer and the replay blocks on the write — the
# dispatch never exits and the timeouts fire (that stall is what cont-replay-mut proves
# red). The rail reads the file never: the dispatch exits in a few seconds.
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-hookwrite" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-hookwrite" \
  SCRIPT_PATH="${CASE_SCRIPT:-$SCRIPT}" G_ROK="$BINDIR/grok" P_FILE="$PROMPT" STDOUT_FILE="$STDOUT_FILE" \
  timeout 30 python3 -c '
import os, signal, subprocess, sys
cmd = [os.environ["SCRIPT_PATH"], "--no-verify-tip", "--no-verify-reason", "test fixture", "--runner", "grok",
       "--pin-reason", "test fixture", "--model", "cursor-grok-4.6",
       "--grok-bin", os.environ["G_ROK"],
       "--branch", sys.argv[1], "--prompt-file", os.environ["P_FILE"],
       "--timeout", "15s", "--reuse-branch"]
with open(os.environ["STDOUT_FILE"], "wb") as so:
    p = subprocess.Popen(cmd, stdout=so, stderr=subprocess.PIPE, start_new_session=True)
    try:
        rc = p.wait(timeout=28)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        sys.stderr.write("cont-hookwrite: dispatch still blocked at 28s (something waits on the orphan writer)\n")
        sys.exit(124)
    p.stderr.read()
sys.exit(rc)
' "$BRANCH_holder" 2>"$TEST_TMP/cont-hookwrite.err")" || rc=$?
_elapsed=$((SECONDS - t0))
OUT="$(cat "$STDOUT_FILE")"; JSON="$(last_json "$OUT")"
[ "$rc" -eq 0 ] || fail "cont-hookwrite: the continuation did not exit in finite time (rc=$rc, elapsed=${_elapsed}s, stderr=$(cat "$TEST_TMP/cont-hookwrite.err") — something still waits on the orphan's file)"
[ -n "$JSON" ] || fail "cont-hookwrite: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-hookwrite.err")"
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-hookwrite status"
echo "PROBE cont-hookwrite rc=$rc elapsed=${_elapsed}s" >&2
# The writer really ran and is STILL writing (the dispatch ended well before its 20s):
# the rail provably did not wait on the hook's background process.
_orphid="$(head -n 1 "$ORPHIDS")"
[ -n "$_orphid" ] || fail "cont-hookwrite: the post-checkout hook never ran (fixture broken)"
kill -0 "$_orphid" 2>/dev/null || fail "cont-hookwrite: the background writer already exited (the rail waited on the hook's children)"
while IFS= read -r _p; do kill "$_p" 2>/dev/null || true; pkill -P "$_p" 2>/dev/null || true; done < "$ORPHIDS"

# --- (cont-replay-mut) THE red without the fix: the replay restored on both branches ----
# The mutant puts the pre-fix replay back: the failure branch `cat`s the output file to
# stderr instead of printing the one line, and the success branch replays the file before
# unlinking it. Against the SAME fixtures both new assertions go red — asserted here as
# the broken shapes:
#   (a) the fake-git failure: stderr carries git's raw output and NO one-line report —
#       the report this fix adds is absent.
#   (b) the orphan writer: the success-path replay drains the growing file into the
#       undrained stderr pipe — the dispatch stalls and the wrapper's timeout fires
#       (rc 124; a fast finish would mean the control is not red).
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-replay-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  "s#^      printf '%s.*_rb_fail_line.*\$#      cat \"\$_rb_gout\" >\\&2#" || exit 1
sed_mutate "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  "s#^      rm -f \"\$_rb_gout\"\$#      cat \"\$_rb_gout\" >\&2; rm -f \"\$_rb_gout\"#" || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-replay-mut: mutated script is not valid bash (sed anchor drifted)"
# (a) the fake git leaks the continuation ref, then refuses the add (exit 128; its own
# reason lands in the rail's temp output file).
new_target cont-replay-mut
BRANCH_holder="$(case_branch cont-replay-mut)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
git -C "$TARGET" checkout -q develop
make_holder cont-replay-mut "$BRANCH_holder" >/dev/null
FAKE_BIN_MUT="$TEST_TMP/bin-cont-replay-mutant"; mkdir -p "$FAKE_BIN_MUT"
# This case needs the addfail stub (refuses the continuation's `-b` add, leaking the ref
# first) — NOT the ambient $FAKE_BIN (the locale stub, which never refuses a `-b` add).
cp "$TEST_TMP/bin-cont-addfail/git" "$FAKE_BIN_MUT/git"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-cont-replay-mut"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
rc=0
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN_MUT:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-replay-mut" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-replay-mut" \
  timeout 30 "$MUT_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-replay-mut-a.err")" || rc=$?
[ "$rc" -ne 0 ] || fail "cont-replay-mut (a): the failed add did not die non-zero (rc=0)"
_a_err="$(cat "$TEST_TMP/cont-replay-mut-a.err")"
assert_contains "$_a_err" 'fatal: simulated worktree-add failure' "cont-replay-mut (a): the restored replay put git's raw output on stderr (the broken shape the fix removes)"
assert_eq '0' "$(grep -c '^git worktree add 失敗（rc=' "$TEST_TMP/cont-replay-mut-a.err" || true)" "cont-replay-mut (a): the one-line failure report is absent (the fix's report — red without it)"
# (b) the orphan writer keeps appending to the add's output file; the mutant's
# success-path replay drains it into the undrained stderr pipe — the dispatch stalls
# and the wrapper's 12 s wait fires (rc 124 is the red).
BRANCH_w="$(case_branch cont-replay-mut-w)"
git -C "$TARGET" checkout -q -b "$BRANCH_w"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-replay-mut-w "$BRANCH_w" >/dev/null
ORPHIDS_W="$TEST_TMP/cont-replay-mut-w-orphids"
DISPIDS_W="$TEST_TMP/cont-replay-mut-w-dispids"
: > "$ORPHIDS_W"
mkdir -p "$TARGET/.git/hooks"
# The hook itself writes the first 1 MB SYNCHRONOUSLY — git waits for the hook, so
# the output file ALREADY exceeds the 64 KB stderr pipe buffer when the mutant's
# success-path replay runs (right after the add), whatever the host load. Only the
# rest of the drip is backgrounded (the orphan), so the file keeps growing after
# the add returns: the replay's cat fills the pipe and blocks — the pipe drains
# only when the caller reads it at exit, so the stall is self-sustaining whatever
# the orphan does afterwards.
cat > "$TARGET/.git/hooks/post-checkout" <<HOOK
#!/usr/bin/env bash
head -c 1048576 /dev/zero
( for _i in \$(seq 1 30); do head -c 1048576 /dev/zero; sleep 0.1; done ) &
printf '%s\n' "\$!" >> $ORPHIDS_W
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/post-checkout"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-cont-replay-mut-w"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
STDOUT_FILE_W="$TEST_TMP/cont-replay-mut-w.out"
: > "$STDOUT_FILE_W"
rc=0
t0=$SECONDS
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-replay-mut-w" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-replay-mut-w" \
  SCRIPT_PATH="$MUT_ROOT/scripts/dispatch-hetero.sh" G_ROK="$BINDIR/grok" P_FILE="$PROMPT" STDOUT_FILE="$STDOUT_FILE_W" DISPIDS_W="$DISPIDS_W" \
  timeout 20 python3 -c '
import os, signal, subprocess, sys
cmd = [os.environ["SCRIPT_PATH"], "--no-verify-tip", "--no-verify-reason", "test fixture", "--runner", "grok",
       "--pin-reason", "test fixture", "--model", "cursor-grok-4.6",
       "--grok-bin", os.environ["G_ROK"],
       "--branch", sys.argv[1], "--prompt-file", os.environ["P_FILE"],
       "--timeout", "15s", "--reuse-branch"]
with open(os.environ["STDOUT_FILE"], "wb") as so:
    p = subprocess.Popen(cmd, stdout=so, stderr=subprocess.PIPE, start_new_session=True)
    # start_new_session makes the dispatch its own session AND group leader
    # (pgid == p.pid): the identity the post-kill ownership check matches against.
    with open(os.environ["DISPIDS_W"], "w") as df:
        df.write(str(p.pid))
    try:
        rc = p.wait(timeout=12)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        sys.stderr.write("cont-replay-mut-w: dispatch still blocked at 12s (restored replay waits on the orphan)\n")
        sys.exit(124)
    p.stderr.read()
sys.exit(rc)
' "$BRANCH_w" 2>"$TEST_TMP/cont-replay-mut-w.err")" || rc=$?
_elapsed=$((SECONDS - t0))
[ "$rc" -eq 124 ] || fail "cont-replay-mut-w: the restored replay did NOT stall the dispatch (rc=$rc, want 124 from the wrapper timeout) — the negative control is not red"
echo "PROBE cont-replay-mut-w rc=$rc elapsed=${_elapsed}s (stall confirmed: removing the replay is what keeps (b) green)" >&2
# The orphan drip ends after ~3 s (30 × 1 MB + 0.1 s), but this kill only runs after
# the wrapper's 12 s wait — by then the recorded number may be reaped and REUSED by
# an unrelated process on the host. Signal a pid only if it is still a live member of
# the dispatch's own process group (pgid == the wrapper child's pid, recorded in
# DISPIDS_W); gone, or the number now belonging to someone else, gets nothing.
while IFS= read -r _p; do
  _pgid="$(sed 's/.*) //' "/proc/$_p/stat" 2>/dev/null | awk '{print $3}')"
  [ -n "$_pgid" ] && [ "$_pgid" = "$(cat "$DISPIDS_W" 2>/dev/null)" ] || continue
  kill "$_p" 2>/dev/null || true; pkill -P "$_p" 2>/dev/null || true
done < "$ORPHIDS_W"
rm -rf "$MUT_ROOT"

# --- (cont-longname) the nonce is only mktemp's random suffix: a 235-byte held segment -----
# must not push the continuation's last segment past 255 bytes. The old nonce carried the
# spelled-out `hetero-reuse-` prefix (28 bytes): a 235-byte held segment produced a
# 265-byte segment that git refuses, and the dispatch died. The 6 random chars keep the
# segment at 243: git-creatable, and ≤255.
new_target cont-longname
LONG_SEG="$(printf 'a%.0s' $(seq 1 235))"
assert_eq '235' "${#LONG_SEG}" "cont-longname fixture: the held segment is 235 bytes"
BRANCH_holder="$LONG_SEG"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-longname "$BRANCH_holder" >/dev/null
BRANCH="$BRANCH_holder" run_case cont-longname "$BRANCH_holder" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-longname status (the continuation succeeded at the 235-byte held segment)"
CONT="$(printf '%s' "$JSON" | json_field branch | tr -d '"')"
CONT_LAST="${CONT##*/}"
[ "${#CONT_LAST}" -le 255 ] || fail "cont-longname: the continuation segment is ${#CONT_LAST} bytes (want ≤255): $CONT"

# --- (cont-remote-taken) the remote-name exclusion is restored: origin/<candidate> is ---
# checked BEFORE the branch is created. The nonce is per-call random, so the case pins the
# name to the deterministic -c1 in a mutant (the exclusion itself is untouched by that
# sed): with `refs/remotes/origin/<branch>-c1` present, the dispatch refuses and creates
# NO local branch.
MUT_ROOT="$(mktemp -d "$TEST_TMP/cont-remote-mutant-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT_ROOT/$_mut_top"; done
mkdir -p "$MUT_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_ROOT/scripts/dispatch-hetero.sh" \
  's#^    _rb_new="\${BRANCH}-c\${_rb_nonce}"$#    _rb_new="${BRANCH}-c1"#' || exit 1
bash -n "$MUT_ROOT/scripts/dispatch-hetero.sh" || fail "cont-remote-taken: mutated script is not valid bash (sed anchor drifted)"
new_target cont-remote-taken
# A REAL remote: the exclusion strips each remote-tracking ref's `refs/remotes/<remote>/`
# prefix via `git remote`, so `origin` must be configured for the ref to be seen at all.
git init -q --bare "$TEST_TMP/origin-cont-remote.git"
git -C "$TARGET" remote add origin "$TEST_TMP/origin-cont-remote.git"
BRANCH_holder="$(case_branch cont-remote-taken)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-remote-taken "$BRANCH_holder" >/dev/null
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$TIP_SHA"
BRANCH="$BRANCH_holder" run_case_mut cont-remote-taken "$BRANCH_holder" "$MUT_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-remote-taken: the remote-occupied candidate name is refused before creation"
assert_contains "$(printf '%s' "$JSON" | json_field error)" "remote-name exclusion" "cont-remote-taken: the refusal names the remote-name exclusion"
assert_eq 'false' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-remote-taken: no conflicting local branch was created"
assert_eq "$TIP_SHA" "$(git -C "$TARGET" rev-parse "refs/remotes/origin/${BRANCH_holder}-c1")" "cont-remote-taken: the pre-existing remote-tracking ref is untouched"
rm -rf "$MUT_ROOT"

# Negative control: the exclusion disabled (`if false`) — the deterministic -c1 lands
# on the remote-occupied name and the conflicting local branch IS created; its absence
# in cont-remote-taken is the red without the exclusion.
MUT2_ROOT="$(mktemp -d "$TEST_TMP/cont-remote-mutant2-XXXXXX")"
for _mut_top in src hooks references docs; do ln -s "$REPO_ROOT/$_mut_top" "$MUT2_ROOT/$_mut_top"; done
mkdir -p "$MUT2_ROOT/scripts"
for _mut_f in "$REPO_ROOT"/scripts/*; do ln -s "$_mut_f" "$MUT2_ROOT/scripts/$(basename "$_mut_f")"; done
rm -f "$MUT2_ROOT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT2_ROOT/scripts/dispatch-hetero.sh" \
  's#^    _rb_new="\${BRANCH}-c\${_rb_nonce}"$#    _rb_new="${BRANCH}-c1"#' || exit 1
sed_mutate "$MUT2_ROOT/scripts/dispatch-hetero.sh" \
  's#^    if \[ -n "\$_rb_taken" \] \&\& grep -Fxq -- "\$_rb_new" <<<"\$_rb_taken"; then$#    if false; then#' || exit 1
bash -n "$MUT2_ROOT/scripts/dispatch-hetero.sh" || fail "cont-remote-taken-mut: mutated script is not valid bash (sed anchor drifted)"
new_target cont-remote-taken-mut
git init -q --bare "$TEST_TMP/origin-cont-remote-mut.git"
git -C "$TARGET" remote add origin "$TEST_TMP/origin-cont-remote-mut.git"
BRANCH_holder="$(case_branch cont-remote-taken-mut)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-remote-taken-mut "$BRANCH_holder" >/dev/null
TIP_SHA="$(git -C "$TARGET" rev-parse "$BRANCH_holder")"
git -C "$TARGET" update-ref "refs/remotes/origin/${BRANCH_holder}-c1" "$TIP_SHA"
BRANCH="$BRANCH_holder" run_case_mut cont-remote-taken-mut "$BRANCH_holder" "$MUT2_ROOT/scripts/dispatch-hetero.sh" --reuse-branch
assert_eq '"committed"' "$(printf '%s' "$JSON" | json_field status)" "cont-remote-taken-mut status (exclusion disabled: the dispatch proceeds)"
assert_eq 'true' "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/${BRANCH_holder}-c1" && echo true || echo false)" "cont-remote-taken-mut: the conflicting local branch was created (the red without the exclusion)"
rm -rf "$MUT2_ROOT"

# --- (cont-scanfail) fail closed on a failed exclusion inventory -------------------------
# A fake git whose `for-each-ref refs/remotes` dies non-zero simulates the inventory
# being interrupted BEFORE it emits the occupied candidate: the old process
# substitution fed the read side that partial list, read the missing line as "not
# taken", and the dispatch created the conflicting local branch (fail-open). The rail
# must capture both inventory commands once, check each exit code, and REFUSE the
# continuation with a one-line reason — creating nothing.
new_target cont-scanfail
BRANCH_holder="$(case_branch cont-scanfail)"
git -C "$TARGET" checkout -q -b "$BRANCH_holder"
printf 'retained base\n' > "$TARGET/retained.txt"
git -C "$TARGET" add retained.txt
git -C "$TARGET" -c user.email=t@t -c user.name=t commit -qm "retained base"
git -C "$TARGET" checkout -q develop
make_holder cont-scanfail "$BRANCH_holder" >/dev/null
FAKE_BIN="$TEST_TMP/bin-cont-scanfail"; mkdir -p "$FAKE_BIN"
cat > "$FAKE_BIN/git" <<'STUB'
#!/usr/bin/env bash
# Simulate the interruption: `for-each-ref ... refs/remotes` (the exclusion-scan
# inventory, the ONLY for-each-ref the rail runs in the continuation) dies non-zero.
if [ "${1:-}" = "for-each-ref" ] && [ "${@: -1}" = "refs/remotes" ]; then
  printf 'fatal: simulated for-each-ref interruption\n' >&2
  exit 128
fi
exec /usr/bin/git "$@"
STUB
chmod +x "$FAKE_BIN/git"
export AUTOPILOT_TICKET_LOCK_DIR="$T_ROOT/locks-cont-scanfail"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
rc=0
out="$(cd "$TARGET" && env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  PATH="$FAKE_BIN:$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-cont-scanfail" \
  AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-cont-scanfail" \
  timeout 30 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
  --branch "$BRANCH_holder" --prompt-file "$PROMPT" --timeout 15s --reuse-branch 2>"$TEST_TMP/cont-scanfail.err")" || rc=$?
OUT="$out"; JSON="$(last_json "$OUT")"
[ -n "$JSON" ] || fail "cont-scanfail: missing result JSON (rc=$rc) stderr=$(cat "$TEST_TMP/cont-scanfail.err")"
assert_eq '"precondition_failed"' "$(printf '%s' "$JSON" | json_field status)" "cont-scanfail: the failed inventory refuses the continuation (fail closed, not fail open)"
assert_contains "$(printf '%s' "$JSON" | json_field error)" "exclusion scan failed" "cont-scanfail: the refusal names the failed exclusion scan"
assert_eq '' "$(git -C "$TARGET" for-each-ref --format='%(refname)' "refs/heads/${BRANCH_holder}-c*")" "cont-scanfail: no continuation branch was created on the failed scan"

finalize_test
