#!/usr/bin/env bash
export TMPDIR=/tmp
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
# Edit-only worker: leaves the edits uncommitted so the rail's wrapper commit captures them
# (the capture path is exactly where a separate 'chore: codex 鏡像同步' commit on HEAD used to
# fail check-hands-commit --expect-wrapper-subject).
if [[ "$2" == *"mirror case: committed"* || "$2" == *"mirror case: failed"* ]]; then echo new > scripts/example
elif [[ "$2" == *"mirror case: nzexit"* ]]; then
  # The 2026-12-27 incident shape: the deliverable edit is left uncommitted, but the
  # worker exits non-zero (timeout/crash). The rail's wrapper commit still fires —
  # the mirror must be synced before it.
  echo new > scripts/example
  exit 1
elif [[ "$2" == *"mirror case: execbit"* ]]; then
  # A new suite the worker forgot to chmod +x: the wrapper commit must land it 100755.
  echo new > other
  mkdir -p hooks/tests
  printf '#!/bin/sh\nexit 0\n' > hooks/tests/znew.test.sh
  chmod 644 hooks/tests/znew.test.sh
elif [[ "$2" == *"mirror case: topup"* ]]; then
  # Self-committed worker that left a tracked edit behind (the WIP top-up path):
  # its own commit carries the scripts/example change WITHOUT the mirror.
  echo new > scripts/example
  git add scripts/example
  git -c user.name=test -c user.email=test@example.com commit -qm 'worker commit'
  echo newer > scripts/example
else echo new > other; fi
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
    # The mirror files must fold into the SINGLE wrapper commit — no separate
    # 'chore: codex 鏡像同步' commit on HEAD (that broke --expect-wrapper-subject).
    assert_eq "$count" 1 'mirror files fold into one commit'
    assert_eq "$(git -C "$SBX" log -1 --format=%s "test-$kind")" "dispatch-hetero(agy): edits on test-$kind" 'wrapper subject'
    assert_eq "$(git -C "$SBX" show --name-only --format= "test-$kind" | grep -c '^platforms/codex/plugin/scripts/example$')" 1 'commit carries the mirror file'
    assert_eq "$(git -C "$SBX" show "test-$kind:platforms/codex/plugin/scripts/example")" new 'mirror content'
    assert_eq "$(git -C "$SBX" log -1 --format=%B "test-$kind" | sed -n '/^Fleet-Task: /p' | tail -n 1)" 'Fleet-Task: 01MA054DXPWQR10NEMJYZN7Q29' 'wrapper trailer'
    hrc=0
    hout="$(cd "$REPO_ROOT" && node scripts/check-hands-commit.js --repo "$SBX" --base develop --head "test-$kind" --expect-wrapper-subject)" || hrc=$?
    assert_eq "$hrc" 0 'check-hands-commit --expect-wrapper-subject ok'
    assert_contains "$hout" '"ok":true' 'check-hands-commit reports ok'
  elif [ "$kind" = clean ]; then
    assert_eq "$count" 1 'clean adds no commit'
  else
    assert_eq "$count" 1 'failed sync adds no commit'
    assert_eq "$(git -C "$SBX" log -1 --format=%s "test-$kind")" "dispatch-hetero(agy): edits on test-$kind" 'wrapper subject survives failed sync'
    assert_contains "$out" 'Codex mirror sync failed' 'failed sync warns on stderr'
    assert_eq "$(git -C "$SBX" show "test-$kind:platforms/codex/plugin/scripts/example")" old 'failed sync leaves branch content untouched'
    assert_eq "$(git -C "$SBX" show "test-$kind:scripts/example")" new "worker edit survives the sync rollback"
  fi
done
# Negative control for the pre-sync baseline (r2 MUST-FIX): a failing
# `git -c core.quotePath=false status --porcelain` used to leave pre empty via
# `|| true`; when the sync then failed, the post-minus-pre rollback treated
# every pre-existing dirty line as sync-created and wiped the worker's own
# uncommitted edits. With the guard, no baseline means no sync and no rollback:
# the worker file survives into the wrapper commit and the manifest says failed.
REAL_GIT="$(command -v git)"
GITFAKE="$TEST_TMP/fakegit"
mkdir -p "$GITFAKE"
cat > "$GITFAKE/git" <<FAKEGIT
#!/bin/sh
# Fail ONLY the pre-sync baseline call: \`git ... -c core.quotePath=false status --porcelain\`.
# Every other git invocation passes through to the real git.
qp=0; st=0; pp=0
for a in "\$@"; do
  case "\$a" in
    core.quotePath=false) qp=1 ;;
    status) st=1 ;;
    --porcelain) pp=1 ;;
  esac
done
[ "\$qp" = 1 ] && [ "\$st" = 1 ] && [ "\$pp" = 1 ] && exit 1
exec "$REAL_GIT" "\$@"
FAKEGIT
chmod +x "$GITFAKE/git"
printf 'mirror case: statusfail\n' > "$TEST_TMP/prompt"
rc=0
out="$(cd "$SBX" && PATH="$GITFAKE:$PATH" bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch test-statusfail --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd true 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || printf "%s\n" "$out" >&2
assert_eq "$rc" 0 'statusfail dispatch'
result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).run_id))')"
state="$(node -e 'process.stdout.write(require(process.argv[1]).mirror_sync)' "$AUTOPILOT_DISPATCH_RUNS_DIR/$id.manifest.json")"
assert_eq "$state" failed 'statusfail manifest'
assert_contains "$out" 'Codex mirror sync failed' 'statusfail warns on stderr'
assert_eq "$(git -C "$SBX" show test-statusfail:other)" new 'worker uncommitted file survives missing pre baseline'
assert_eq "$(git -C "$SBX" rev-list --count develop..test-statusfail)" 1 'statusfail adds only the wrapper commit'
# RED before the fix (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C, 2026-12-27 incident):
# mirror_sync() returned `skipped` on a non-zero worker exit, but the wrapper commit
# fires regardless of AGENT_EXIT — the captured deliverable shipped WITHOUT the
# platforms/codex/plugin mirror and the target pre-commit red-lined it
# (status=target_precommit_failed, manifest mirror_sync=skipped).
printf 'mirror case: nzexit\n' > "$TEST_TMP/prompt"
rc=0
out="$(cd "$SBX" && bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch test-nzexit --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd true 2>&1)" || rc=$?
[ "$rc" -eq 1 ] || printf "%s\n" "$out" >&2
assert_eq "$rc" 1 'nzexit dispatch: non-zero worker exit still scores failure (KR1)'
result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).run_id))')"
state="$(node -e 'process.stdout.write(require(process.argv[1]).mirror_sync)' "$AUTOPILOT_DISPATCH_RUNS_DIR/$id.manifest.json")"
assert_eq "$state" committed 'nzexit manifest: mirror synced despite non-zero exit'
assert_eq "$(git -C "$SBX" rev-list --count "develop..test-nzexit")" 1 'nzexit one wrapper commit'
assert_eq "$(git -C "$SBX" show --name-only --format= "test-nzexit" | grep -c '^platforms/codex/plugin/scripts/example$')" 1 'nzexit commit carries the mirror file'
assert_eq "$(git -C "$SBX" show "test-nzexit:platforms/codex/plugin/scripts/example")" new 'nzexit mirror content'
assert_eq "$(git -C "$SBX" show "test-nzexit:scripts/example")" new 'nzexit worker edit'
assert_eq "$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).status))')" failure 'nzexit result stays failure'
# Same site, second duty: a new hooks/tests/*.test.sh the worker left without the
# executable bit would be staged 100644 by the wrapper commit and fail the target
# pre-commit's check-test-exec-bits. The rail restores the bit before the commit.
printf 'mirror case: execbit\n' > "$TEST_TMP/prompt"
rc=0
out="$(cd "$SBX" && bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch test-execbit --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd true 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || printf "%s\n" "$out" >&2
assert_eq "$rc" 0 'execbit dispatch'
result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).run_id))')"
state="$(node -e 'process.stdout.write(require(process.argv[1]).mirror_sync)' "$AUTOPILOT_DISPATCH_RUNS_DIR/$id.manifest.json")"
assert_eq "$state" clean 'execbit manifest'
assert_eq "$(git -C "$SBX" rev-list --count develop..test-execbit)" 1 'execbit one commit'
assert_eq "$(git -C "$SBX" ls-tree "test-execbit" -- hooks/tests/znew.test.sh | awk '{print $1}')" 100755 'execbit: new test suite lands executable'
assert_eq "$(git -C "$SBX" show "test-execbit:other")" new 'execbit worker edit'
# The WIP top-up path: the worker committed and left tracked edits behind. The
# worker's own commit carries mirror drift; the rail's top-up commit must carry
# the sync delta so the delivered range passes the mirror check.
printf 'mirror case: topup\n' > "$TEST_TMP/prompt"
rc=0
out="$(cd "$SBX" && bash "$REPO_ROOT/scripts/dispatch-hetero.sh" --branch test-topup --prompt-file "$TEST_TMP/prompt" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd true 2>&1)" || rc=$?
[ "$rc" -eq 0 ] || printf "%s\n" "$out" >&2
assert_eq "$rc" 0 'topup dispatch'
result="$(printf '%s\n' "$out" | grep '^{' | tail -n 1)"
id="$(printf '%s' "$result" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).run_id))')"
state="$(node -e 'process.stdout.write(require(process.argv[1]).mirror_sync)' "$AUTOPILOT_DISPATCH_RUNS_DIR/$id.manifest.json")"
assert_eq "$state" committed 'topup manifest: mirror synced over the worker tip'
assert_eq "$(git -C "$SBX" rev-list --count develop..test-topup)" 2 'topup: worker commit + WIP top-up'
assert_eq "$(git -C "$SBX" log -1 --format=%s "test-topup")" 'WIP(dispatch-hetero/agy): uncommitted tracked edits on test-topup' 'topup subject'
assert_eq "$(git -C "$SBX" show "test-topup~1:platforms/codex/plugin/scripts/example")" old 'worker commit carried the drift'
assert_eq "$(git -C "$SBX" show "test-topup:platforms/codex/plugin/scripts/example")" newer 'topup mirror reaches the tip'
assert_eq "$(git -C "$SBX" show "test-topup:scripts/example")" newer 'topup worker edit reaches the tip'
finalize_test
