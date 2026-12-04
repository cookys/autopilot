#!/usr/bin/env bash
# suite-timeout-secs: 120
# Negative control: kimi broker snapshot from a linked worktree must not commit
# on the caller. Fails if the copied .git gitdir pointer (or GIT_DIR) is reused.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_KIMI_LOCAL_ALLOW AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH
export HOME="$TEST_TMP/home"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
export AUTOPILOT_KIMI_BROKER_WORK_ROOT="$TEST_TMP/shared"
export AUTOPILOT_KIMI_BROKER_SOCK="${TEST_SHORT_TMP:-$TEST_TMP}/broker.sock"
export AUTOPILOT_TEST_CN_GATE_OFF=1
export AUTOPILOT_PARENT_RUN_ID="snapshot-isolation-$$"
export DISPATCH_DETACH=0
mkdir -p "$HOME" "$AUTOPILOT_SESSION_MODE_DIR" "$AUTOPILOT_KIMI_BROKER_WORK_ROOT" "$TEST_TMP/bin"
printf '#!/usr/bin/env bash\necho invoked >> "$HOME/local-kimi"\nexit 99\n' > "$TEST_TMP/bin/kimi"
chmod +x "$TEST_TMP/bin/kimi"
export PATH="$TEST_TMP/bin:$PATH"

MAIN="$TEST_TMP/main"
WT="$TEST_TMP/linked"
mkdir -p "$MAIN"
git -C "$MAIN" init -q -b develop
git -C "$MAIN" -c user.name=test -c user.email=t@t commit -q --allow-empty -m base
printf 'keep\n' > "$MAIN/keep.txt"
git -C "$MAIN" add keep.txt
git -C "$MAIN" -c user.name=test -c user.email=t@t commit -q -m keep
git -C "$MAIN" worktree add -q -b linked "$WT" develop
printf 'Create from-broker.txt only.\n' > "$TEST_TMP/prompt"

cat > "$TEST_TMP/server.js" <<'NODE'
const fs = require('fs'), net = require('net');
const diff = 'diff --git a/from-broker.txt b/from-broker.txt\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/from-broker.txt\n@@ -0,0 +1 @@\n+hello\n';
const server = net.createServer(socket => {
  let text = '';
  socket.on('data', chunk => {
    text += chunk;
    if (!text.includes('\n')) return;
    socket.end(JSON.stringify({
      ok: true, verdict: 'done', reason: 'fixture', rc: 0, diff,
      log: 'fixture broker log\n', redactions: 1, run_id: 'broker-fixture-done'
    }) + '\n');
  });
});
server.listen(process.env.AUTOPILOT_KIMI_BROKER_SOCK, () => fs.writeFileSync(process.argv[2], 'ready'));
NODE
node "$TEST_TMP/server.js" "$TEST_TMP/ready" > "$TEST_TMP/server.log" 2>&1 &
BROKER_PID=$!
trap 'kill "$BROKER_PID" 2>/dev/null || true; wait "$BROKER_PID" 2>/dev/null || true; cleanup_test_tmp' EXIT
for ((i=0; i<100; i++)); do [ -f "$TEST_TMP/ready" ] && break; sleep 0.02; done
assert_file_exists "$TEST_TMP/ready" 'stub broker listening'

HEAD_BEFORE="$(git -C "$WT" rev-parse HEAD)"
LOG_BEFORE="$(git -C "$WT" log --format=%H%s)"
MAIN_HEAD_BEFORE="$(git -C "$MAIN" rev-parse HEAD)"
GITDIR_BEFORE="$(git -C "$WT" rev-parse --git-dir)"
# Point inherited git env at the caller. The snapshot must ignore it.
export GIT_DIR="$GITDIR_BEFORE"
export GIT_WORK_TREE="$WT"
export GIT_COMMON_DIR="$(git -C "$WT" rev-parse --git-common-dir)"
export GIT_INDEX_FILE="$GIT_DIR/index"

(
  cd "$WT" && timeout 90 bash "$REPO_ROOT/scripts/dispatch-author.sh" \
    --runner kimi --model kimi-code/kimi-for-coding \
    --prompt-file "$TEST_TMP/prompt" --timeout 60s --hard-timeout 90s \
    --repo-root "$WT"
) > "$TEST_TMP/out.json" 2> "$TEST_TMP/err.txt" || true

HEAD_AFTER="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR git -C "$WT" rev-parse HEAD)"
LOG_AFTER="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR git -C "$WT" log --format=%H%s)"
MAIN_HEAD_AFTER="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR git -C "$MAIN" rev-parse HEAD)"
assert_eq "$HEAD_AFTER" "$HEAD_BEFORE" 'caller worktree HEAD unchanged'
assert_eq "$LOG_AFTER" "$LOG_BEFORE" 'caller worktree git log unchanged'
assert_eq "$MAIN_HEAD_AFTER" "$MAIN_HEAD_BEFORE" 'main repo HEAD unchanged'
assert_not_contains "$LOG_AFTER" 'sandbox snapshot' 'no sandbox snapshot commit on the caller'
# .git stays the linked-worktree gitdir file; the snapshot must not replace it.
assert_file_exists "$WT/.git" 'worktree .git still present'
[ -f "$WT/.git" ] && [ ! -d "$WT/.git" ]
assert_eq "$?" 0 'worktree .git is still a gitdir file, not a copied directory'
assert_file_exists "$WT/from-broker.txt" 'copy-back still delivers the broker file'
assert_eq "$(cat "$WT/from-broker.txt")" "hello" 'copied file contents'
assert_file_absent "$HOME/local-kimi" 'stub broker path never calls a local kimi binary'
finalize_test
