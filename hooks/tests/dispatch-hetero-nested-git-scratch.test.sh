# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Engine scratch (.scratch/) at the worktree root is never a nested-repo boundary: a committed
# result must survive residue repos under it (the rail removes .scratch/ before the scan — restoring
# user perms when the scratch dir is read-only, and refusing the check when removal fails — and the
# scan excludes it), while a nested .git anywhere else in the worktree is still refused. The repo
# path itself carries glob metacharacters: the scan must match literal paths, never fnmatch patterns.
export TMPDIR="${TMPDIR:-/tmp}"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_ALLOW_PROTOCOL
export AUTOPILOT_TEST_CN_GATE_OFF=1
CF_FLEET="$TEST_TMP/fleet-open"
cat > "$CF_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
chmod +x "$CF_FLEET"
export FLEET_BIN="$CF_FLEET" AUTOPILOT_FLEET_TASK=01MA0G102VV51F1DJ7234K4GNC
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks"
export DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 AUTOPILOT_DISPATCH_END_SWEEP=0
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
# Bracketed worktree path on purpose: a scan that interpolates the worktree path into find -path
# patterns reinterprets [ ] as fnmatch classes and false-rejects the worktree's own gitfile. The
# main checkout itself stays plain so its boundary fingerprint walk prunes its own .git.
SBX="$TEST_TMP/repo"
WT_PARENT="$TEST_TMP/wt-[x]"
mkdir -p "$SBX/scripts" "$WT_PARENT"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.name test
git -C "$SBX" config user.email test@example.com
printf 'old\n' > "$SBX/scripts/example"
git -C "$SBX" add -A
git -C "$SBX" commit -q -m base
STUB="$TEST_TMP/agy"
cat > "$STUB" <<'STUB'
#!/usr/bin/env bash
# Fake implementer: commits the real edit, then leaves a leftover temp repo shaped by the prompt:
# engine scratch (.scratch/, must not reject), tracked space (src/y, must still reject), a read-only
# .scratch/ (perms restored, residue removed, must not reject) or a read-only worktree root (removal
# impossible -> the check must refuse, not prune blind).
echo new > scripts/example
git add scripts/example
git -c user.email=t@t -c user.name=t commit -q -m 'test: implementation' -m 'Fleet-Task: 01MA0G102VV51F1DJ7234K4GNC'
case "$2" in
  *"read-only scratch"*)  mkdir -p .scratch/evil && git -C .scratch/evil init -q && chmod 555 .scratch ;;
  *"locked worktree"*)    mkdir -p .scratch/evil && git -C .scratch/evil init -q && chmod 555 . ;;
  *"scratch residue"*)    mkdir -p .scratch .scratch/x/repo && git -C .scratch/x/repo init -q ;;
  *)                      mkdir -p src/y && git -C src/y init -q ;;
esac
printf '%s\n' '{"conversation_id":"fixture","response":"done","status":"SUCCESS","usage":{"input_tokens":1,"output_tokens":1}}'
STUB
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
for kind in committed rejected readonly-scratch locked-worktree; do
  case "$kind" in
    committed)        prompt="scratch residue case: .scratch/x/repo"; want="committed:" ;;
    rejected)         prompt="nested repo in tracked space: src/y"; want="boundary_rejected:nested_git" ;;
    readonly-scratch) prompt="read-only scratch case: chmod 555 .scratch over a residue repo"; want="committed:" ;;
    locked-worktree)  prompt="locked worktree case: chmod 555 the worktree root over a residue repo"; want="boundary_rejected:nested_git" ;;
  esac
  printf '%s\n' "$prompt" > "$TEST_TMP/prompt"
  rc=0
  out="$(cd "$SBX" && bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch "test-$kind" --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd 'true' --worktree-parent "$WT_PARENT" 2>&1)" || rc=$?
  result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
  status="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(o.status+":"+(o.boundary_code||""))})')"
  if [ "$kind" = committed ]; then
    assert_eq "$rc" 0 "committed dispatch"
    assert_eq "$status" "$want" "committed status (scratch residue must not reject)"
    assert_eq "$(git -C "$SBX" rev-list --count "develop..test-committed")" 1 'scratch-residue commit landed'
    assert_eq "$(git -C "$SBX" show "test-committed:scripts/example")" new 'committed content'
    residue="$(find "$WT_PARENT" -name .scratch -print -quit)"
    assert_eq "$residue" "" 'engine-ended dispatch still removes .scratch and keeps the commit'
  elif [ "$kind" = readonly-scratch ]; then
    assert_eq "$rc" 0 "read-only-scratch dispatch"
    assert_eq "$status" "$want" "read-only .scratch residue must not reject (perms restored before removal)"
    residue="$(find "$WT_PARENT" -name .scratch -type d -print -quit)"
    assert_eq "$residue" "" 'read-only scratch residue was removed from the worktree'
  elif [ "$kind" = locked-worktree ]; then
    # The worktree root itself is read-only: .scratch cannot be unlinked from it, so the check must
    # refuse rather than prune a subtree it could not remove. Restore perms afterwards so the suite
    # cleanup can delete the tree.
    assert_eq "$rc" 1 'locked-worktree dispatch refuses (removal of .scratch impossible)'
    assert_eq "$status" "$want" 'removal failure fails closed as nested_git, never a blind prune'
    chmod -R u+w "$WT_PARENT" 2>/dev/null || true
  else
    assert_eq "$rc" 1 "rejected dispatch exits non-zero"
    assert_eq "$status" "$want" "tracked-space nested .git still refused"
  fi
done

# --- waiting-loop supervision: the engine is still alive while wt_gitfile_check runs. ---
# The check-only mode must leave .scratch/ intact across at least two wait-loop checks; the commit
# still has to be judged clean (git status excludes .scratch/) and the loop ends normal-quiet.
ALIVE_PIDFILE="$TEST_TMP/alive.pid"
ALIVE_FIFO="$TEST_TMP/alive.fifo"
ALIVE_MARKER="$TEST_TMP/alive.scratch"
STUB_ALIVE="$TEST_TMP/grok-alive"
{
  printf '#!/usr/bin/env bash\n'
  printf 'ALIVE_PIDFILE=%q\nALIVE_FIFO=%q\nALIVE_MARKER=%q\n' "$ALIVE_PIDFILE" "$ALIVE_FIFO" "$ALIVE_MARKER"
  cat <<'STUB_ALIVE_BODY'
if [ "${1:-}" = "--list-models" ]; then
  printf 'grok-4.5 - Grok 4.5\n'
  exit 0
fi
case " $* " in *" __autopilot_probe__ "*)
  echo 'Error: unknown effort level' >&2
  exit 1 ;;
esac
echo "$$" > "$ALIVE_PIDFILE"
echo new > scripts/example
git add scripts/example
git -c user.email=t@t -c user.name=t commit -q -m 'test: implementation' -m 'Fleet-Task: 01MA0G102VV51F1DJ7234K4GNC'
mkdir -p .scratch
echo keep > .scratch/keep.txt
read -t 2.8 _ <> "$ALIVE_FIFO"
if [ -f .scratch/keep.txt ]; then printf 'present\n' > "$ALIVE_MARKER"; else printf 'missing\n' > "$ALIVE_MARKER"; fi
printf '%s\n' '{"conversation_id":"fixture","response":"done","status":"SUCCESS","usage":{"input_tokens":1,"output_tokens":1}}'
read -t 120 _ <> "$ALIVE_FIFO"
STUB_ALIVE_BODY
} > "$STUB_ALIVE"
chmod +x "$STUB_ALIVE"
rm -f "$ALIVE_FIFO"; mkfifo "$ALIVE_FIFO"

stop_fake_engine() { # pidfile: signal only the recorded child pid; never empty, 0 or 1
  local pid=""
  [ -f "$1" ] && pid="$(cat "$1" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 0 ;; esac
  [ "$pid" -gt 1 ] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  kill -TERM "$pid" 2>/dev/null || true
  return 0
}

run_wait_loop_case() { # script branch -> WL_RC WL_OUT WL_STATUS WL_NOTE WL_MARKER
  local script="$1" branch="$2" result
  : > "$ALIVE_PIDFILE"; rm -f "$ALIVE_MARKER"
  printf 'wait loop alive engine\n' > "$TEST_TMP/prompt-wait"
  WL_RC=0
  WL_OUT="$(cd "$SBX" && HETERO_COMMIT_QUIET_POLL=1 timeout 90 bash "$script" --branch "$branch" \
    --prompt-file "$TEST_TMP/prompt-wait" --grok-bin "$STUB_ALIVE" --runner grok --model grok-4.5 --effort high --pin-reason fixture \
    --verify-cmd 'true' --commit-quiet-secs 4 --timeout 60s --worktree-parent "$WT_PARENT" 2>&1)" || WL_RC=$?
  stop_fake_engine "$ALIVE_PIDFILE"
  WL_MARKER="$(cat "$ALIVE_MARKER" 2>/dev/null || true)"
  result="$(printf '%s\n' "$WL_OUT" | grep '^{' | tail -n 1)"
  WL_STATUS="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);process.stdout.write(o.status+":"+(o.boundary_code||""))}catch{process.stdout.write("")}})')"
  WL_NOTE="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const o=JSON.parse(s);process.stdout.write(o.note||"")}catch{process.stdout.write("")}})')"
}

# a: engine committed and still alive; after >=2 poll ticks (poll=1s, marker at 2.8s) .scratch survives
# and the quiet loop still ends the run as committed/quiet. b: after the engine ends, the ordinary
# check removes .scratch and the commit is accepted.
run_wait_loop_case "$REPO_ROOT/scripts/dispatch-hetero.sh" "test-wait-loop"
assert_eq "$WL_RC" 0 "wait-loop dispatch exits 0"
assert_eq "$WL_STATUS" "committed:" "wait-loop committed status"
assert_eq "$WL_NOTE" "ended_after_commit_quiet" "wait-loop ended after commit quiet"
assert_eq "$WL_MARKER" "present" ".scratch survived at least two wait-loop checks while the engine was alive"
assert_eq "$(git -C "$SBX" rev-list --count "develop..test-wait-loop")" 1 'wait-loop commit landed'
assert_eq "$(git -C "$SBX" show "test-wait-loop:scripts/example")" new 'wait-loop committed content'
residue="$(find "$WT_PARENT" -path '*/.scratch/keep.txt' -print -quit)"
assert_eq "$residue" "" 'engine-ended wait-loop run removed .scratch after the commit was accepted'

# c: check-only mode preserves a real .scratch dir but still refuses nested .git elsewhere, and refuses
# a .scratch symlink without deleting it.
CHECK_HARNESS="$TEST_TMP/check-only-harness.sh"
CHECK_MUTANT_HARNESS="$TEST_TMP/check-only-harness-no-scratch-prune.sh"
HARNESS_NODE_RC=0
node - "$REPO_ROOT/scripts/dispatch-hetero.sh" "$CHECK_HARNESS" "$CHECK_MUTANT_HARNESS" <<'NODE' || HARNESS_NODE_RC=$?
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const resolve = src.match(/wt_gitfile_resolve\(\) \{[\s\S]*?\nNODE\n\}/)?.[0] || '';
const fn = src.match(/wt_gitfile_check\(\) \{[\s\S]*?\n\}/)[0];
const writeHarness = (dest, body) => fs.writeFileSync(dest, `set -uo pipefail\n${resolve}\n${body}\nWT="$1"\nWT_GITFILE_ERROR=""\nWT_GITFILE_EXPECTED="$WT/gitdir"\nif wt_gitfile_check keep_scratch; then printf 'ok'; else printf '%s' "$WT_GITFILE_ERROR"; fi\n`);
writeHarness(process.argv[3], fn);
const mutated = fn.replace("      -path './.scratch' -prune \\\n      -o -path './.git' -prune \\\n", "      -path './.git' -prune \\\n");
if (mutated === fn) throw new Error('mutation anchor missed: .scratch prune clause not found in wt_gitfile_check');
writeHarness(process.argv[4], mutated);
NODE
assert_eq "$HARNESS_NODE_RC" 0 'check-only harness generation succeeds (the .scratch prune mutation anchor matched)'
assert_file_exists "$CHECK_MUTANT_HARNESS" 'reverse-validation harness was written'
assert_neq "$(cat "$CHECK_MUTANT_HARNESS")" "$(cat "$CHECK_HARNESS")" 'reverse-validation harness content changed after removing the ./.scratch prune clause'
check_only() { timeout 30 bash "$CHECK_HARNESS" "$1"; }
CWT="$TEST_TMP/check-only-[x]"
mkdir -p "$CWT/nested" "$CWT/.scratch/evil/.git" "$CWT/gitdir"
printf 'gitdir: %s\n' "$CWT/gitdir" > "$CWT/.git"
printf 'keep\n' > "$CWT/.scratch/keep.txt"
printf 'residue\n' > "$CWT/.scratch/evil/.git/marker.txt"
assert_eq "$(check_only "$CWT")" "ok" 'check-only accepts a real .scratch dir with a nested .git under it'
assert_eq "$(cat "$CWT/.scratch/keep.txt" 2>/dev/null || true)" "keep" 'check-only leaves .scratch contents untouched'
assert_eq "$([ -d "$CWT/.scratch/evil/.git" ] && echo yes || echo no)" "yes" 'check-only leaves the nested .git directory under .scratch in place'
assert_file_exists "$CWT/.scratch/evil/.git/marker.txt" 'check-only leaves the small file inside the nested .git under .scratch in place'
assert_contains "$(timeout 30 bash "$CHECK_MUTANT_HARNESS" "$CWT")" "nested_git" 'reverse validation: removing the ./.scratch prune clause makes the same nested .git under .scratch return nested_git'
mkdir -p "$CWT/nested/.git"
assert_contains "$(check_only "$CWT")" "nested_git" 'check-only still rejects nested .git outside .scratch'
assert_eq "$(cat "$CWT/.scratch/keep.txt" 2>/dev/null || true)" "keep" 'check-only nested rejection leaves .scratch untouched'
CWL="$TEST_TMP/check-only-link-[x]"
mkdir -p "$CWL/gitdir" "$TEST_TMP/scratch-target"
printf 'gitdir: %s\n' "$CWL/gitdir" > "$CWL/.git"
printf 'keep\n' > "$TEST_TMP/scratch-target/keep.txt"
ln -s "$TEST_TMP/scratch-target" "$CWL/.scratch"
assert_contains "$(check_only "$CWL")" "symlink" 'check-only refuses a .scratch symlink with a reason'
assert_eq "$([ -L "$CWL/.scratch" ] && echo yes || echo no)" "yes" 'check-only leaves the .scratch symlink in place'
assert_eq "$(cat "$TEST_TMP/scratch-target/keep.txt" 2>/dev/null || true)" "keep" 'check-only symlink refusal leaves its target untouched'

# d: reverse validation — reverting the wait-loop call to deleting mode makes the a-case assertion red
# (the marker at 2.8s reads missing because the first check removed .scratch while the engine lived).
MUT="$TEST_TMP/mut-wait-loop"
mkdir -p "$MUT/scripts"
for entry in "$REPO_ROOT"/scripts/*; do ln -s "$entry" "$MUT/scripts/"; done
rm -f "$MUT/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT/scripts/dispatch-hetero.sh" \
  's/^    wt_gitfile_check keep_scratch || { _cq_diag "wt_gitfile_check failed"; since=-1; continue; }$/    wt_gitfile_check || { _cq_diag "wt_gitfile_check failed"; since=-1; continue; }/'
chmod +x "$MUT/scripts/dispatch-hetero.sh"
for d in hooks src schemas profiles references project-config-template docs; do ln -s "$REPO_ROOT/$d" "$MUT/$d"; done
run_wait_loop_case "$MUT/scripts/dispatch-hetero.sh" "test-wait-loop-mutant"
assert_eq "$WL_MARKER" "missing" 'd: reverting the wait-loop call makes the .scratch-survives assertion red'

finalize_test
