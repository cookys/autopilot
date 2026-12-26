#!/usr/bin/env bash
# P2: refuse a dispatch before the worktree when the selected runner mode lacks a needed capability.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
export AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_DISPATCH_USAGE=off
export AUTOPILOT_CODEFORGE_COLLECT=off
export DISPATCH_QUIET=1
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_FLEET_TASK 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL FORCE_COLOR NO_COLOR
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
# A missing fleet binary fail-opens and writes a note on stderr before the capability line.
FLEET_STUB="$TEST_TMP/fleet-stub"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB"
export AUTOPILOT_HUB_BREAKER=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

write_agy() {
  local dest="$1"
  cat > "$dest" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: smoke"
node -e 'process.stdout.write(JSON.stringify({conversation_id:"fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{cache_read_tokens:0,input_tokens:1,output_tokens:1,thinking_tokens:0,total_tokens:2}}))'
EOF
  chmod +x "$dest"
  make_agy_stub_versioned "$dest"
}

write_codex() {
  local dest="$1"
  cat > "$dest" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
if [ -n "${CODEX_ISOLATION_LOG:-}" ]; then
  [ -n "${CODEX_HOME:-}" ] || exit 91
  [ "${CODEX_HOME:-}" != "${CONTROLLER_CODEX_HOME:-}" ] || exit 91
  printf 'isolated\n' >> "$CODEX_ISOLATION_LOG"
fi
touch codex_uncommitted.txt
EOF
  chmod +x "$dest"
}

wt_count() { git -C "$SBX" worktree list | wc -l | tr -d ' '; }

run_dispatch() {
  local err="$1"; shift
  (
    cd "$SBX" || exit 99
    bash "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
      --fleet-task 01M9BD3C4R8MSM7APD6ZWPYW6W "$@"
  ) >"$TEST_TMP/out.json" 2>"$err"
}

AGY="$TEST_TMP/agy"
write_agy "$AGY"
CODEX="$TEST_TMP/codex-stub"
write_codex "$CODEX"
CTRL="$TEST_TMP/controller-codex-home"
mkdir -p "$CTRL/plugins"
# The codex cases below run through dispatch-hetero's pre-start login-copy gate
# (scripts/lib/login-copy.js), which reads the expiry from the access_token JWT
# `exp` (Unix seconds) and refuses an unreadable one. Built at runtime (three
# segments, middle = base64url-encoded exp a few days out); never a hardcoded token.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$CTRL/auth.json"
printf 'model = "controller-only"\n' > "$CTRL/config.toml"

# 1. agy --agy-edit-only + shell → exit 6, names shell, no worktree
BEFORE="$(wt_count)"
PROMPT="$TEST_TMP/p1.txt"
printf 'Engine: agy\nRole: implementer\nLane: p2\nSize: S\nUsed-by: e2e\nedit a file\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e1" --runner agy --pin-reason "test fixture" --agy-edit-only --needs shell \
  --agy-bin "$AGY" --branch feat/cap-agy-edit --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 6 "agy edit-only + shell exits 6"
assert_contains "$(head -1 "$TEST_TMP/e1")" "capability_missing: shell" "stderr names shell"
assert_contains "$(head -1 "$TEST_TMP/e1")" "row agy-edit-only" "stderr names the row"
assert_contains "$(cat "$TEST_TMP/out.json")" '"status": "capability_refused"' "json status is capability_refused"
assert_eq "$BEFORE" "$(wt_count)" "agy edit-only refusal creates no worktree"
assert_eq "0" "$(git -C "$SBX" branch --list feat/cap-agy-edit | wc -l | tr -d ' ')" "agy edit-only refusal creates no branch"

# 2. agy default + shell dispatches
PROMPT="$TEST_TMP/p2.txt"
printf 'create ok.txt\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e2" --runner agy --pin-reason "test fixture" --needs shell \
  --agy-bin "$AGY" --branch feat/cap-agy-shell --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 0 "agy default + shell dispatches ($TEST_TMP/e2)"
assert_contains "$(cat "$TEST_TMP/out.json")" '"status": "committed"' "agy default commits"
WT="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.worktree||"")' "$TEST_TMP/out.json")"
[ -z "$WT" ] || git -C "$SBX" worktree remove --force "$WT" >/dev/null 2>&1 || true

# 3. codex + git_remote → exit 6
BEFORE="$(wt_count)"
PROMPT="$TEST_TMP/p3.txt"
printf 'status\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e3" --runner codex --pin-reason "test fixture" --model gpt-6.1-terra --needs git_remote \
  --codex-bin "$CODEX" --branch feat/cap-codex-remote --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 6 "codex + git_remote exits 6"
assert_contains "$(head -1 "$TEST_TMP/e3")" "capability_missing: git_remote" "stderr names git_remote"
assert_eq "$BEFORE" "$(wt_count)" "codex remote refusal creates no worktree"
assert_eq "0" "$(git -C "$SBX" branch --list feat/cap-codex-remote | wc -l | tr -d ' ')" "codex remote refusal creates no branch"

# 4. codex + git_local dispatches
PROMPT="$TEST_TMP/p4.txt"
printf 'touch a file\n' > "$PROMPT"
ISO="$TEST_TMP/codex-iso.log"
(
  cd "$SBX" || exit 99
  CODEX_HOME="$CTRL" CONTROLLER_CODEX_HOME="$CTRL" CODEX_ISOLATION_LOG="$ISO" CODEX_THREAD_ID=controller-thread \
    bash "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --timeout 60s \
    --fleet-task 01M9BD3C4R8MSM7APD6ZWPYW6W \
    --runner codex --pin-reason "test fixture" --model gpt-6.1-terra --needs git_local \
    --codex-bin "$CODEX" --branch feat/cap-codex-local --prompt-file "$PROMPT"
) >"$TEST_TMP/out.json" 2>"$TEST_TMP/e4"
RC=$?
assert_eq "$RC" 0 "codex + git_local dispatches"
assert_contains "$(cat "$TEST_TMP/out.json")" '"status": "committed"' "codex local git commits"
WT="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.worktree||"")' "$TEST_TMP/out.json")"
[ -z "$WT" ] || git -C "$SBX" worktree remove --force "$WT" >/dev/null 2>&1 || true

# 5. --needs cannot lower a brief Needs: line
BEFORE="$(wt_count)"
PROMPT="$TEST_TMP/p5.txt"
printf 'Engine: codex\nRole: implementer\nLane: p2\nSize: S\nUsed-by: e2e\nNeeds: shell\nedit\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e5" --runner codex --pin-reason "test fixture" --model gpt-6.1-terra --needs -shell \
  --codex-bin "$CODEX" --branch feat/cap-lower --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 6 "lowering brief Needs is refused"
assert_eq "$BEFORE" "$(wt_count)" "lowered needs creates no worktree"
assert_not_contains "$(head -1 "$TEST_TMP/e5")" "capability_missing: shell" "reduction is not reported as a missing shell"

# 6. brief-only Needs: git_remote on codex is refused (no --needs flag)
BEFORE="$(wt_count)"
PROMPT="$TEST_TMP/p6.txt"
printf 'Engine: codex\nRole: implementer\nLane: p2\nSize: S\nUsed-by: e2e\nNeeds: git_remote\nedit\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e6" --runner codex --pin-reason "test fixture" --model gpt-6.1-terra \
  --codex-bin "$CODEX" --branch feat/cap-brief-remote --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 6 "brief-only Needs: git_remote on codex exits 6"
assert_contains "$(head -1 "$TEST_TMP/e6")" "capability_missing: git_remote" "brief Needs names git_remote"
assert_eq "$BEFORE" "$(wt_count)" "brief-only refusal creates no worktree"

# 7. --prefetch-ref fetches from origin into the source repo before the worktree
ORIGIN="$TEST_TMP/origin.git"
git init -q --bare "$ORIGIN"
git -C "$SBX" remote add origin "$ORIGIN"
git -C "$SBX" push -q origin develop:feat/pf-ref
PROMPT="$TEST_TMP/p7.txt"
printf 'create ok.txt\n' > "$PROMPT"
run_dispatch "$TEST_TMP/e7" --runner agy --pin-reason "test fixture" --prefetch-ref feat/pf-ref \
  --agy-bin "$AGY" --branch feat/cap-prefetch-ok --prompt-file "$PROMPT"
RC=$?
assert_eq "$RC" 0 "--prefetch-ref success dispatches ($TEST_TMP/e7)"
assert_eq "$(git -C "$SBX" rev-parse develop)" "$(git -C "$SBX" rev-parse --verify refs/remotes/origin/feat/pf-ref)" "prefetched ref landed in the source repo"
WT="$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.worktree||"")' "$TEST_TMP/out.json")"
[ -z "$WT" ] || git -C "$SBX" worktree remove --force "$WT" >/dev/null 2>&1 || true

# 8. --prefetch-ref failure and a leading-dash ref are refused before any worktree
for pf in feat/no-such-ref "--upload-pack=touch $TEST_TMP/evil-marker"; do
  BEFORE="$(wt_count)"
  run_dispatch "$TEST_TMP/e8" --runner agy --pin-reason "test fixture" --prefetch-ref "$pf" \
    --agy-bin "$AGY" --branch feat/cap-prefetch-bad --prompt-file "$PROMPT"
  RC=$?
  assert_eq "$RC" 6 "--prefetch-ref $pf exits 6"
  assert_contains "$(cat "$TEST_TMP/out.json")" '"status": "capability_refused"' "prefetch failure status ($pf)"
  assert_contains "$(cat "$TEST_TMP/e8")" "prefetch_failed" "stderr names prefetch_failed ($pf)"
  assert_eq "$BEFORE" "$(wt_count)" "prefetch refusal creates no worktree ($pf)"
done
assert_eq "no" "$([ -e "$TEST_TMP/evil-marker" ] && echo yes || echo no)" "leading-dash ref is not run as an option"
assert_eq "0" "$(git -C "$SBX" branch --list feat/cap-prefetch-bad | wc -l | tr -d ' ')" "prefetch refusal creates no branch"

finalize_test
