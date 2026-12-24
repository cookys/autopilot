# fast-gate: full-only (three end-to-end detached dispatches; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-detach-functions.test.sh — the detached child's serialized state carries every
# function run_agent's codex arm calls (Fleet-Task 01MAKQK7M6B8X0KF897WM3HM6Q).
#
# The detached child is a fresh shell that only gets what dispatch_detached_run serializes
# into the state file (declare -f / declare -p). run_agent's codex arm ends with
# `codex_notes_copyback || AGENT_EXIT=1`; when that function does not cross the setsid
# boundary, the child turns every clean background commit into status failure.
#
#   (a) codex stub + background dispatch + a clean commit → status committed, exit 0
#   (b) stub exits 3 → still failure (the copyback must not mask real failures)
#   (c) negative control: a mutated copy of the script with codex_notes_copyback removed
#       from the declare -f list turns (a) back into failure with agent exit 1
#
# Sandbox everything: throwaway HOME, throwaway repo, stub codex, no network, no live LLM.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH CODEX_HOME 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
# Hosts without non-privileged user namespaces cannot run the codex home-deny bwrap
# sandbox; the rail itself offers this override. With the deny off the private notes
# path never engages, so the copyback call returns 0 early on a fixed child and rc 127
# on a broken one — exactly the regression this test pins.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export HOME="$TEST_TMP/home"
mkdir -p "$HOME/.codex"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- sandbox git repo (never touch the real repo) ---
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email "t@t"
git -C "$SBX" config user.name "t"
git -C "$SBX" commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
printf 'create ok.txt\n' > "$PROMPT"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }

# --- codex stub: answers the CLI probes, eats stdin, optionally commits, exits N ---
mk_stub() { # <path> <exit-code> <commit|nocommit>
  cat > "$1" <<EOS
#!/usr/bin/env bash
case "\$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
cat >/dev/null
EOS
  if [ "$3" = "commit" ]; then
    cat >> "$1" <<'EOS'
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub: detached codex commit"
EOS
  fi
  echo "exit $2" >> "$1"
  chmod +x "$1"
}

# run_dispatch <script> <run-id> <stub> — background dispatch (detach engages with ledger
# coords); stdout/rc land in files so the wrapper's relay is readable after the wait.
run_dispatch() { # <script> <run-id> <stub>
  local script="$1" run_id="$2" stub="$3"
  LEDGER="$TEST_TMP/$run_id/ledger.jsonl"
  mkdir -p "$TEST_TMP/$run_id"
  bash "$LEDGER_SH" init --ledger "$LEDGER" >/dev/null
  (
    cd "$SBX" && DISPATCH_HEARTBEAT_SECS=1 bash "$script" \
      --no-verify-tip --branch "feat/$run_id" --prompt-file "$PROMPT" \
      --runner codex --model gpt-5.3-codex-spark --codex-bin "$stub" \
      --ledger "$LEDGER" --run-id "$run_id" --stage implement \
      > "$TEST_TMP/$run_id.out" 2> "$TEST_TMP/$run_id.err"
  )
}

# keep-worktree reaping: detach keeps the worktree on both success and failure.
LEAKED_WTS=()
reap_wt() { # <json> → extract "worktree" and remove it
  local wt
  wt="$(printf '%s' "$1" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
  [ -n "$wt" ] && [ "$wt" != "null" ] && LEAKED_WTS+=("$wt")
  return 0
}

# =========================================================================================
# (a) codex stub, background dispatch, clean commit → committed, agent exit 0
# =========================================================================================
STUB_OK="$TEST_TMP/codex-ok"
mk_stub "$STUB_OK" 0 commit
run_dispatch "$SCRIPT" detach-func-a "$STUB_OK"
RC_A=$?
OUT_A="$(cat "$TEST_TMP/detach-func-a.out" 2>/dev/null)"
JSON_A="$(last_json "$OUT_A")"
[ -n "$OUT_A" ] || printf 'detach-func-a diagnostic (stderr): %s\n' "$(cat "$TEST_TMP/detach-func-a.err" 2>/dev/null)" >&2
reap_wt "$JSON_A"
assert_eq "0" "$RC_A" "codex background dispatch with a clean commit relays exit 0"
assert_eq "committed" "$(printf '%s' "$JSON_A" | jq -r '.status' 2>/dev/null)" "codex background dispatch: clean commit is status committed (agent exit 0)"
assert_file_exists "${LEDGER}.results/detach-func-a.implement.result.json" "codex background dispatch: durable result landed"
RESULT_A="$(cat "${LEDGER}.results/detach-func-a.implement.result.json" 2>/dev/null)"
reap_wt "$RESULT_A"
assert_eq "committed" "$(printf '%s' "$RESULT_A" | jq -r '.status' 2>/dev/null)" "codex background dispatch: durable result is committed"

# =========================================================================================
# (b) stub commits, then exits 3 → still failure (the copyback must not mask real
#     failures, and the fix must not turn a real nonzero agent exit into success)
# =========================================================================================
STUB_3="$TEST_TMP/codex-3"
mk_stub "$STUB_3" 3 commit
run_dispatch "$SCRIPT" detach-func-b "$STUB_3"
RC_B=$?
OUT_B="$(cat "$TEST_TMP/detach-func-b.out" 2>/dev/null)"
JSON_B="$(last_json "$OUT_B")"
reap_wt "$JSON_B"
assert_neq "0" "$RC_B" "codex background dispatch with stub exit 3 relays a nonzero exit"
assert_eq "failure" "$(printf '%s' "$JSON_B" | jq -r '.status' 2>/dev/null)" "codex background dispatch: stub exit 3 is status failure"
printf '%s' "$JSON_B" | grep -q "agent exit 3" || fail "codex background dispatch: failure error records the stub's agent exit 3"

# =========================================================================================
# (c) negative control: a mutated copy without codex_notes_copyback in the detach
#     declare -f list turns (a) back into failure (agent exit 1).
#     A lone copy cannot source scripts/lib and would die early (vacuous red), so the
#     mutant lives in a symlinked tree with scripts/dispatch-hetero.sh as the only real
#     file (same pattern as dispatch-hetero-target-release.test.sh).
# =========================================================================================
MUTANT="$TEST_TMP/mutant"
mkdir -p "$MUTANT/scripts"
for e in "$REPO_ROOT"/*; do [ "${e##*/}" = scripts ] || ln -s "$e" "$MUTANT/${e##*/}"; done
for e in "$REPO_ROOT"/scripts/*; do
  [ "${e##*/}" = dispatch-hetero.sh ] || ln -s "$e" "$MUTANT/scripts/${e##*/}"
done
cp "$SCRIPT" "$MUTANT/scripts/dispatch-hetero.sh"
MUTANT_SCRIPT="$MUTANT/scripts/dispatch-hetero.sh"
grep -q 'declare -f codex_notes_copyback ' "$MUTANT_SCRIPT" || fail "negative control setup: mutated copy does not carry codex_notes_copyback on the declare -f list"
sed -i 's/declare -f codex_notes_copyback /declare -f /' "$MUTANT_SCRIPT"
grep -q 'declare -f codex_notes_copyback ' "$MUTANT_SCRIPT" && fail "negative control setup: sed did not remove codex_notes_copyback from the declare -f list"

STUB_C="$TEST_TMP/codex-mutant"
mk_stub "$STUB_C" 0 commit
run_dispatch "$MUTANT_SCRIPT" detach-func-c "$STUB_C"
RC_C=$?
OUT_C="$(cat "$TEST_TMP/detach-func-c.out" 2>/dev/null)"
JSON_C="$(last_json "$OUT_C")"
reap_wt "$JSON_C"
assert_neq "0" "$RC_C" "negative control: without codex_notes_copyback the relayed exit is nonzero"
assert_eq "failure" "$(printf '%s' "$JSON_C" | jq -r '.status' 2>/dev/null)" "negative control: without codex_notes_copyback the clean commit degrades to failure"
printf '%s' "$JSON_C" | grep -q "agent exit 1" || fail "negative control: failure is the copyback's command-not-found (agent exit 1), not an unrelated break"

# --- reap the worktrees the detached runs kept ---
for wt in "${LEAKED_WTS[@]}"; do
  [ -n "$wt" ] || continue
  git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || rm -rf "$wt" 2>/dev/null || true
done

echo "CASES_OK 3/3"
finalize_test
