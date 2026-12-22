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
export DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
# Bracketed path on purpose: a scan that interpolates the worktree path into find -path patterns
# reinterprets [ ] as fnmatch classes and false-rejects the worktree's own gitfile.
SBX="$TEST_TMP/repo-[x]"
mkdir -p "$SBX/scripts"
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
  out="$(cd "$SBX" && bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch "test-$kind" --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd 'true' 2>&1)" || rc=$?
  result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
  status="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write(o.status+":"+(o.boundary_code||""))})')"
  if [ "$kind" = committed ]; then
    assert_eq "$rc" 0 "committed dispatch"
    assert_eq "$status" "$want" "committed status (scratch residue must not reject)"
    assert_eq "$(git -C "$SBX" rev-list --count "develop..test-committed")" 1 'scratch-residue commit landed'
    assert_eq "$(git -C "$SBX" show "test-committed:scripts/example")" new 'committed content'
  elif [ "$kind" = readonly-scratch ]; then
    assert_eq "$rc" 0 "read-only-scratch dispatch"
    assert_eq "$status" "$want" "read-only .scratch residue must not reject (perms restored before removal)"
    residue="$(find "$SBX" -name .scratch -type d -print -quit)"
    assert_eq "$residue" "" 'read-only scratch residue was removed from the worktree'
  elif [ "$kind" = locked-worktree ]; then
    # The worktree root itself is read-only: .scratch cannot be unlinked from it, so the check must
    # refuse rather than prune a subtree it could not remove. Restore perms afterwards so the suite
    # cleanup can delete the tree.
    assert_eq "$rc" 1 'locked-worktree dispatch refuses (removal of .scratch impossible)'
    assert_eq "$status" "$want" 'removal failure fails closed as nested_git, never a blind prune'
    chmod -R u+w "$SBX" 2>/dev/null || true
  else
    assert_eq "$rc" 1 "rejected dispatch exits non-zero"
    assert_eq "$status" "$want" "tracked-space nested .git still refused"
  fi
done
finalize_test
