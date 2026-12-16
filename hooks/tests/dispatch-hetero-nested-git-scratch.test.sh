#!/usr/bin/env bash
# Engine scratch (.scratch/) at the worktree root is never a nested-repo boundary: a committed
# result must survive residue repos under it (the rail removes .scratch/ before the scan and the
# scan excludes it), while a nested .git anywhere else in the worktree is still refused.
export TMPDIR=/tmp
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_ALLOW_PROTOCOL
export AUTOPILOT_TEST_CN_GATE_OFF=1
CF_FLEET="$TEST_TMP/fleet-open"
printf '#!/bin/sh\necho "{\\"status\\":\\"open\\"}"\n' > "$CF_FLEET"; chmod +x "$CF_FLEET"
export FLEET_BIN="$CF_FLEET" AUTOPILOT_FLEET_TASK=01MA0G102VV51F1DJ7234K4GNC
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks"
export DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
SBX="$TEST_TMP/repo"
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
# Fake implementer: commits the real edit, then leaves a leftover temp repo either in engine
# scratch (.scratch/, must not reject) or in tracked space (src/y, must still reject).
echo new > scripts/example
git add scripts/example
git -c user.email=t@t -c user.name=t commit -q -m 'test: implementation' -m 'Fleet-Task: 01MA0G102VV51F1DJ7234K4GNC'
if [[ "$2" == *"scratch residue"* ]]; then
  mkdir -p .scratch/x/repo && git -C .scratch/x/repo init -q
else
  mkdir -p src/y && git -C src/y init -q
fi
printf '%s\n' '{"conversation_id":"fixture","response":"done","status":"SUCCESS","usage":{"input_tokens":1,"output_tokens":1}}'
STUB
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
for kind in committed rejected; do
  case "$kind" in
    committed) prompt="scratch residue case: .scratch/x/repo"; want="committed:" ;;
    rejected) prompt="nested repo in tracked space: src/y"; want="boundary_rejected:nested_git" ;;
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
  else
    assert_eq "$rc" 1 "rejected dispatch exits non-zero"
    assert_eq "$status" "$want" "tracked-space nested .git still refused"
  fi
done
finalize_test
