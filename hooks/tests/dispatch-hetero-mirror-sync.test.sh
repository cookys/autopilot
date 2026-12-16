#!/usr/bin/env bash
export TMPDIR=/tmp
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_ALLOW_PROTOCOL
export AUTOPILOT_TEST_CN_GATE_OFF=1
CF_FLEET="$TEST_TMP/fleet-open"
printf '#!/bin/sh\necho "{\\"status\\":\\"open\\"}"\n' > "$CF_FLEET"; chmod +x "$CF_FLEET"
export FLEET_BIN="$CF_FLEET" AUTOPILOT_FLEET_TASK=01MA054DXPWQR10NEMJYZN7Q29
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/locks"
export DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX/scripts" "$SBX/platforms/codex/plugin/scripts"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.name test
git -C "$SBX" config user.email test@example.com
printf 'old\n' > "$SBX/scripts/example"
cp "$SBX/scripts/example" "$SBX/platforms/codex/plugin/scripts/example"
cat > "$SBX/scripts/sync-codex-plugin-skills.sh" <<'SYNC'
#!/usr/bin/env bash
cp scripts/example platforms/codex/plugin/scripts/example
if [ "${MIRROR_SYNC_TEST_FAIL:-0}" = 1 ]; then
  echo partial > sync-partial-untracked
  exit 1
fi
SYNC
git -C "$SBX" add -A
git -C "$SBX" commit -q -m base
STUB="$TEST_TMP/agy"
cat > "$STUB" <<'STUB'
#!/usr/bin/env bash
if [[ "$2" == *"mirror case: committed"* || "$2" == *"mirror case: failed"* ]]; then echo new > scripts/example; else echo new > other; fi
git add -A
git commit -q -m 'test: implementation' -m 'Fleet-Task: 01MA054DXPWQR10NEMJYZN7Q29'
printf '%s\n' '{"conversation_id":"fixture","response":"done","status":"SUCCESS","usage":{"input_tokens":1,"output_tokens":1}}'
STUB
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
for kind in committed clean failed; do
  printf 'mirror case: %s\n' "$kind" > "$TEST_TMP/prompt"
  vcmd='true'; sync_fail=0
  if [ "$kind" = failed ]; then
    # Negative control for the rollback: the sync script dirties the tree, then fails.
    # Without a rollback the probe sees a dirty tree at tip-verify time (dispatch exits 3).
    vcmd='test -z "$(git status --porcelain)"'
    sync_fail=1
  fi
  rc=0
  out="$(cd "$SBX" && MIRROR_SYNC_TEST_FAIL="$sync_fail" bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch "test-$kind" --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd "$vcmd" 2>&1)" || rc=$?
  [ "$rc" -eq 0 ] || printf "%s\n" "$out" >&2
  assert_eq "$rc" 0 "$kind dispatch"
  result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
  id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).run_id))')"
  state="$(node -e 'process.stdout.write(require(process.argv[1]).mirror_sync)' "$AUTOPILOT_DISPATCH_RUNS_DIR/$id.manifest.json")"
  assert_eq "$state" "$kind" "$kind manifest"
  count="$(git -C "$SBX" rev-list --count "develop..test-$kind")"
  if [ "$kind" = committed ]; then
    assert_eq "$count" 2 'sync commit added'
    assert_eq "$(git -C "$SBX" log -1 --format=%s "test-$kind")" 'chore: codex 鏡像同步' 'sync subject'
    assert_eq "$(git -C "$SBX" log -1 --format=%B "test-$kind" | sed -n '/^Fleet-Task: /p' | tail -n 1)" 'Fleet-Task: 01MA054DXPWQR10NEMJYZN7Q29' 'sync trailer'
    assert_eq "$(git -C "$SBX" show "test-$kind:platforms/codex/plugin/scripts/example")" new 'mirror content'
  elif [ "$kind" = clean ]; then
    assert_eq "$count" 1 'clean adds no commit'
  else
    assert_eq "$count" 1 'failed sync adds no commit'
    assert_contains "$out" 'Codex mirror sync failed' 'failed sync warns on stderr'
    assert_eq "$(git -C "$SBX" show "test-$kind:platforms/codex/plugin/scripts/example")" old 'failed sync leaves branch content untouched'
  fi
done
finalize_test
