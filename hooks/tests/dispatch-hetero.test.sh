#!/usr/bin/env bash
# suite-timeout-secs: 1500
# (601 s measured alone at load ~48, ~560 s on a quieter host: at the 600 s global ceiling, so it timed out in full runs)
# Split: cases 9 onward live in dispatch-hetero-part2..4.test.sh (parallel; shared fixtures lib/dispatch-hetero-prelude.sh).
. "$(dirname "$0")/lib/dispatch-hetero-prelude.sh"
# 1. --help exits 0 and mentions the worktree rail
HELP_OUT="$("$SCRIPT" --no-verify-tip --help 2>&1)"; HELP_EXIT=$?
assert_eq "0" "$HELP_EXIT" "--help exit code"
assert_contains "$HELP_OUT" "worktree" "--help mentions worktree"
assert_contains "$HELP_OUT" "--fleet-task" "--help documents --fleet-task"

# 1b. --fleet-task is a real flag (26-char ULID). A bad value fails in the parser.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --fleet-task NOT-A-ULID --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --fleet-task exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "bad --fleet-task status"
assert_contains "$OUT" "--fleet-task requires a 26-character ULID" "bad --fleet-task names the ULID rule"
assert_not_contains "$OUT" "unknown argument: --fleet-task" "bad --fleet-task is not an unknown argument"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --fleet-task 01M8W5372WK7A5Y2MA2RV5CVKW 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "accepted --fleet-task still requires --branch and --prompt-file"
assert_contains "$OUT" "--branch is required" "accepted --fleet-task reaches the branch precondition"
assert_not_contains "$OUT" "unknown argument" "accepted --fleet-task is not an unknown argument"

# 1c. T5 preflight: merged task and umbrella task refuse before a worktree exists.
# Sandbox HOME comes from lib.sh. A fake `fleet` is prepended on PATH. No mailbox literals.
PF_MERGED="01M8W5372WK7A5Y2MA2RV5CVKW"
PF_UMBRELLA="01M9BD3C4R8MSM7APD6ZWPYW6W"
PF_OPEN="01M9DF3QS69B64GQE0WWXFEM33"
PF_CHILD="01M8YECCBY1D3TY3K26JRCZN6H"
PF_BIN="$TEST_TMP/pf-fleet-bin"
mkdir -p "$PF_BIN"
cat > "$PF_BIN/fleet" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "tasks" ] && [ "${2:-}" = "--all" ] && [ "${3:-}" = "--json" ]; then
  case "${FLEET_STUB_MODE:-clear}" in
    umbrella) printf '%s\n' "[{\"task_id\":\"${FLEET_STUB_CHILD}\",\"parent_task_id\":\"${FLEET_STUB_PARENT}\"}]"; exit 0 ;;
    bad) printf '%s\n' 'not-json'; exit 0 ;;
    hang) sleep 30; exit 0 ;;
    *) printf '%s\n' '[]'; exit 0 ;;
  esac
fi
exit 0
EOF
chmod +x "$PF_BIN/fleet"
PF_STUB="$TEST_TMP/agy-pf"
cat > "$PF_STUB" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
ae="$(git log -1 --format=%ae)"
an="$(git log -1 --format=%an)"
git -c user.email="$ae" -c user.name="$an" commit -q -m "test: smoke" || true
printf '%s\n' '{"status":"SUCCESS","response":"done"}'
exit 0
EOF
chmod +x "$PF_STUB"
make_agy_stub_versioned "$PF_STUB"
PF_AE="$(git -C "$SBX" log -1 --format='%ae')"
PF_AN="$(git -C "$SBX" log -1 --format='%an')"
git -C "$SBX" -c user.email="$PF_AE" -c user.name="$PF_AN" commit -q --allow-empty -m "$(printf 'landed\n\nFleet-Task: %s\n' "$PF_MERGED")"
git -C "$SBX" update-ref refs/remotes/origin/develop HEAD
PF_MERGED_SHA="$(git -C "$SBX" rev-parse --short HEAD)"
PF_SE_LOG="$TEST_TMP/pf-stage-events.log"
PF_SE_STUB="$TEST_TMP/pf-stage-event-stub.js"
printf '%s\n' "require('fs').appendFileSync(${PF_SE_LOG@Q}, JSON.stringify(process.argv.slice(2)) + '\\n');" > "$PF_SE_STUB"
pf_branches() { git -C "$SBX" branch --list "$1" | wc -l | tr -d ' '; }
pf_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
pf_drop_wt() {
  local wt
  wt="$(printf '%s' "$1" | grep -o '"worktree": "[^"]*"' | head -1 | cut -d'"' -f4)"
  [ -n "$wt" ] && [ -d "$wt" ] && git -C "$SBX" worktree remove --force "$wt" >/dev/null 2>&1 || true
  git -C "$SBX" branch -D "$2" >/dev/null 2>&1 || true
}

assert_contains "$HELP_OUT" "--allow-merged" "--help documents --allow-merged"
assert_contains "$HELP_OUT" "--allow-umbrella" "--help documents --allow-umbrella"
OUT="$(cd "$SBX" && PATH="$PF_BIN:$PATH" AUTOPILOT_FLEET_BIN="$PF_BIN/fleet" FLEET_STUB_MODE=clear "$SCRIPT" --no-verify-tip \
  --fleet-task "$PF_MERGED" --branch feat/pf-merged --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "3" "merged fleet task is refused"
assert_contains "$(pf_json "$OUT")" '"status":"refused"' "merged refusal status"
assert_contains "$(pf_json "$OUT")" '"reason":"already_merged"' "merged refusal reason"
assert_contains "$(pf_json "$OUT")" "\"fleet_task\":\"$PF_MERGED\"" "merged refusal names the task"
assert_contains "$(pf_json "$OUT")" "\"merged_commit\":\"$PF_MERGED_SHA\"" "merged refusal names the commit"
assert_contains "$(pf_json "$OUT")" "已合併／已上線，請讀回；同單後續修正請加 --allow-merged" "merged refusal hint"
assert_eq "$(pf_branches feat/pf-merged)" "0" "merged refusal creates no branch"

OUT="$(cd "$SBX" && PATH="$PF_BIN:$PATH" AUTOPILOT_FLEET_BIN="$PF_BIN/fleet" FLEET_STUB_MODE=clear AUTOPILOT_NONCLAUDE_HOME_DENY=0 "$SCRIPT" --no-verify-tip --allow-merged \
  --fleet-task "$PF_MERGED" --branch feat/pf-allow-merged --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "--allow-merged dispatches a merged task"
assert_contains "$(pf_json "$OUT")" '"allow_merged": true' "--allow-merged records allow_merged"
assert_contains "$(pf_json "$OUT")" '"status": "committed"' "--allow-merged reaches a normal result"
assert_eq "$(pf_branches feat/pf-allow-merged)" "1" "--allow-merged creates the branch"
pf_drop_wt "$OUT" feat/pf-allow-merged

OUT="$(cd "$SBX" && PATH="$PF_BIN:$PATH" AUTOPILOT_FLEET_BIN="$PF_BIN/fleet" FLEET_STUB_MODE=umbrella FLEET_STUB_PARENT="$PF_UMBRELLA" FLEET_STUB_CHILD="$PF_CHILD" \
  AUTOPILOT_STAGE_EVENT_JS="$PF_SE_STUB" "$SCRIPT" --no-verify-tip --fleet-task "$PF_UMBRELLA" --branch feat/pf-umbrella --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "3" "umbrella fleet task is refused"
assert_eq "$(cat "$PF_SE_LOG" 2>/dev/null | grep -c '"fail"')" "0" "umbrella refusal writes no [fail:實作] line (PM 01M9PG7V95)"
OUT2="$(cd "$SBX" && PATH="$PF_BIN:$PATH" AUTOPILOT_FLEET_BIN="$PF_BIN/fleet" FLEET_STUB_MODE=umbrella FLEET_STUB_PARENT="$PF_UMBRELLA" FLEET_STUB_CHILD="$PF_CHILD" \
  AUTOPILOT_STAGE_EVENT_JS="$PF_SE_STUB" "$SCRIPT" --no-verify-tip --fleet-readonly --sandbox bwrap --fleet-task "$PF_UMBRELLA" --branch feat/pf-ro-umbrella --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"
assert_not_contains "$OUT2" 'umbrella_task' "--fleet-readonly is never refused as umbrella (PM 01M9PG7V95)"
pf_drop_wt "$OUT2" feat/pf-ro-umbrella
assert_contains "$(pf_json "$OUT")" '"reason":"umbrella_task"' "umbrella refusal reason"
assert_contains "$(pf_json "$OUT")" "傘形單不開新分支，請派到子單" "umbrella refusal hint"
assert_eq "$(pf_branches feat/pf-umbrella)" "0" "umbrella refusal creates no branch"

OUT="$(cd "$SBX" && PATH="$PF_BIN:$PATH" AUTOPILOT_FLEET_BIN="$PF_BIN/fleet" FLEET_STUB_MODE=umbrella FLEET_STUB_PARENT="$PF_UMBRELLA" FLEET_STUB_CHILD="$PF_CHILD" \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 "$SCRIPT" --no-verify-tip --allow-umbrella --fleet-task "$PF_UMBRELLA" --branch feat/pf-allow-umbrella \
  --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "--allow-umbrella dispatches an umbrella task"
assert_contains "$(pf_json "$OUT")" '"status": "committed"' "--allow-umbrella reaches a normal result"
assert_eq "$(pf_branches feat/pf-allow-umbrella)" "1" "--allow-umbrella creates the branch"
pf_drop_wt "$OUT" feat/pf-allow-umbrella

PF_KEEP="$TEST_TMP/pf-keep"
mkdir -p "$PF_KEEP"
ln -s "$(command -v node)" "$PF_KEEP/node"
ln -s "$(command -v git)" "$PF_KEEP/git"
PF_NOFLEET="$PF_KEEP"
while IFS= read -r d; do
  [ -n "$d" ] || continue
  [ -x "$d/fleet" ] && continue
  PF_NOFLEET="${PF_NOFLEET}:$d"
done <<EOF
$(printf '%s\n' "$PATH" | tr ':' '\n')
EOF
OUT="$(cd "$SBX" && unset AUTOPILOT_FLEET_BIN FLEET_BIN && PATH="$PF_NOFLEET" FLEET_STUB_MODE=clear AUTOPILOT_NONCLAUDE_HOME_DENY=0 "$SCRIPT" --no-verify-tip \
  --fleet-task "$PF_OPEN" --branch feat/pf-nofleet --prompt-file "$PROMPT" --agy-bin "$PF_STUB" 2>&1)"; EXIT=$?
assert_eq "$EXIT" "0" "missing fleet fails open"
assert_contains "$(pf_json "$OUT")" '"preflight_warning":' "missing fleet records preflight_warning"
assert_contains "$(pf_json "$OUT")" "fleet 不在 PATH" "missing fleet warning names the skip"
assert_eq "$(pf_branches feat/pf-nofleet)" "1" "missing fleet still creates the branch"
pf_drop_wt "$OUT" feat/pf-nofleet
# The merged fixture points origin/develop at a commit that carries PF_MERGED, the same id later
# wrapper cases pass as --fleet-task. Drop it so those cases are not refused as already_merged.
git -C "$SBX" update-ref -d refs/remotes/origin/develop

# 2. missing --branch → precondition_failed, exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --prompt-file "$PROMPT" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing --branch exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "missing --branch status"

# 3. missing agy binary → precondition_failed, exit 2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --agy-bin /nonexistent-agy 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing binary exit code"
assert_contains "$OUT" "not found" "missing binary error text"

# A valid receipt with a foreign D2 partition must reject before branch,
# worktree, manifest, or runner effects.
rm -f "$FOREIGN_D2_MARKER"
OUT="$(cd "$SBX" && AUTOPILOT_PLATFORM_CAPABILITY_RECEIPT="$FOREIGN_D2_RECEIPT" \
  "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/foreign-d2 --prompt-file "$PROMPT" --agy-bin "$STUB_FOREIGN_D2" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "foreign D2 implementer receipt exits as precondition failure"
assert_contains "$OUT" '"status": "precondition_failed"' "foreign D2 implementer receipt fails closed"
assert_contains "$OUT" 'D2 capability claim validation failed' "foreign D2 implementer receipt names claim authority"
assert_contains "$OUT" '"usage": null' "foreign D2 implementer receipt has no usage"
assert_file_absent "$FOREIGN_D2_MARKER" "foreign D2 implementer receipt spawns no runner"
assert_eq "0" "$(git -C "$SBX" branch --list feat/foreign-d2 | wc -l | tr -d ' ')" \
  "foreign D2 implementer receipt creates no branch"
FOREIGN_D2_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
[ -z "$FOREIGN_D2_WT" ] || git -C "$SBX" worktree remove --force "$FOREIGN_D2_WT" >/dev/null 2>&1 || true
git -C "$SBX" branch -D feat/foreign-d2 >/dev/null 2>&1 || true

# 3a. bad --runner / --effort → precondition_failed, exit 2 (arg validation, no LLM)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --runner bogus --pin-reason "test fixture" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --runner exit code"
assert_contains "$OUT" "runner must be one of" "bad --runner error text"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" --effort turbo --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad --effort exit code"
assert_contains "$OUT" "effort must be one of" "bad --effort error text"

# 3a-lineage. Pins the LINEAGE ENV CONTRACT, which is easy to get backwards:
#
#   AUTOPILOT_ROOT_RUN_ID alone   → does NOT set the lineage root (no parent means
#                                   no lineage to join, so this dispatch becomes its
#                                   own root) — but it IS a SUPPORTED call: the
#                                   continuation/rehydration resolver still reads it
#                                   (`_cont_root`), which is how a run re-attaches to
#                                   an existing root after compaction.
#   PARENT + ROOT together        → sets the lineage root to that id.
#
# ⛔ Do NOT "fail closed" on root-without-parent. That reflex was tried on
# 2026-07-31 (it looked like a silently-ignored misconfiguration) and broke 8
# assertions in codex-compaction-rehydration.test.sh, which dispatches with ROOT
# and no PARENT in three separate places. The confusing symptom that motivated the
# guard — `caller root_run_id disagrees with campaign mission_runtime` on the
# sealed-campaign rail — is a DOC problem, not a missing guard: only that rail
# needs both ids. See references/hetero-dispatch.md § Trace lineage contract.
lineage_root_of() { # <dispatch stdout> → manifest root_run_id (or a marker string)
  local mf
  mf="$(printf '%s\n' "$1" | sed -n 's/.*manifest=\([^ ]*\).*/\1/p' | head -1)"
  if [ -z "$mf" ] || [ ! -f "$mf" ]; then printf 'NO_MANIFEST'; return; fi
  node -e '
    const fs = require("fs");
    process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).root_run_id));
  ' "$mf"
}

OUT_ROOT_ONLY="$(cd "$SBX" && AUTOPILOT_ROOT_RUN_ID=lineage-probe-root \
  "$SCRIPT" --no-verify-tip --branch t-lineage-root-only --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"
assert_contains "$OUT_ROOT_ONLY" '"status": "committed"' \
  "root-without-parent is supported and must not fail closed"
assert_neq "$(lineage_root_of "$OUT_ROOT_ONLY")" "lineage-probe-root" \
  "ROOT alone does not set the lineage root"

OUT_BOTH="$(cd "$SBX" && AUTOPILOT_PARENT_RUN_ID=lineage-probe-root \
  AUTOPILOT_ROOT_RUN_ID=lineage-probe-root \
  "$SCRIPT" --no-verify-tip --branch t-lineage-both --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"
assert_contains "$OUT_BOTH" '"status": "committed"' "parent+root dispatches"
assert_eq "$(lineage_root_of "$OUT_BOTH")" "lineage-probe-root" \
  "PARENT+ROOT sets the lineage root"

# Hermetic PATH for the "binary absent" cases: system dirs plus a dir holding only node (node may live outside
# /usr/bin:/bin, e.g. ~/.local/bin, where the codex sentinel/binary must stay invisible).
NODE_ONLY_BIN="$TEST_TMP/node-only-bin"; mkdir -p "$NODE_ONLY_BIN"
ln -sf "$(command -v node)" "$NODE_ONLY_BIN/node"

# 3b. codex routing: a non-gpt-5.5 codex model still routes to codex (the old bug routed
# only *gpt-5.5* to codex, so gpt-5.3-codex-spark silently fell through to the agy branch).
# Route to codex and make codex absent (PATH without ~/.local/bin, keeping system tools);
# the codex precondition must fire — proving routing did NOT fall through to agy.
OUT="$(cd "$SBX" && PATH="$NODE_ONLY_BIN:/usr/bin:/bin" \
  AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" \
  --runner auto --pin-reason "test fixture" --model gpt-5.3-codex-spark 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "auto-detect routes gpt-5.3-codex-spark to codex (not agy)"
assert_contains "$OUT" "codex binary not found" "codex routing does not fall through to agy"

# 3c. auto Qwen routing: --runner auto with a Qwen model is refused
# (names --runner cc-shim --endpoint <name>). auto never selects qoderclicn.
# The Chinese-model gate would refuse these Qwen dispatches first (no Size/Role/Scope), so the seam is set: the runner messages are what is under test.
OUT="$(cd "$SBX" && PATH="$NODE_ONLY_BIN:/usr/bin:/bin" AUTOPILOT_TEST_CN_GATE_OFF=1 \
  AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR" \
  "$SCRIPT" --no-verify-tip --branch t1 --prompt-file "$PROMPT" \
  --runner auto --pin-reason "test fixture" --model Qwen3.8-Max-Preview 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "auto-detect refuses Qwen3.8-Max-Preview (auto never selects qoderclicn)"
assert_contains "$OUT" "--runner cc-shim --endpoint" "auto-detect Qwen refusal names cc-shim --endpoint"

# 3d. negative: explicit --runner qoderclicn is known; a missing binary is precondition_failed.
OUT="$(cd "$SBX" && AUTOPILOT_TEST_CN_GATE_OFF=1 "$SCRIPT" --no-verify-tip --branch feat/qoder-missing --prompt-file "$PROMPT" --runner qoderclicn --pin-reason "test fixture" --qoder-bin "$TEST_TMP/no-such-qoderclicn" --model Qwen3.8-Max-Preview 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing qoderclicn binary exits 2"
assert_contains "$OUT" '"status": "precondition_failed"' "missing qoderclicn binary -> precondition_failed"
assert_contains "$OUT" "qoder binary not found" "missing qoderclicn binary names the precondition"
assert_not_contains "$OUT" "must be one of" "known qoderclicn runner is not rejected as unknown"

# 4. committed path: stub commits → exit 0, JSON committed, branch survives, worktree removed
# First run that places a worktree, in a fresh sandbox (earlier cases already placed some in $SBX):
# the run creates .claude/worktrees itself, which must not read as a main-checkout mutation.
FIRST_SBX="$TEST_TMP/repo-first"
mkdir -p "$FIRST_SBX"
git -C "$FIRST_SBX" init -q -b develop
git -C "$FIRST_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
[ -e "$FIRST_SBX/.claude" ] && fail "4: precondition — fresh sandbox starts without .claude/" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
OUT="$(cd "$FIRST_SBX" && "$SCRIPT" --no-verify-tip --branch feat/first --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "4: first placement in a sandbox without .claude/ exits 0"
assert_contains "$OUT" '"status": "committed"' "4: first placement is committed, not main_checkout_mutated"
assert_eq "" "$(git -C "$FIRST_SBX" status --porcelain)" "4: first placement leaves the sandbox porcelain clean"
DIRECT_AUTHORITY_BEFORE="$(
  git -C "$SBX" for-each-ref --format='%(refname)' refs/autopilot/lifecycle-roots/ \
    | wc -l
)"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/smoke --prompt-file "$PROMPT" --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "committed path exit code"
assert_contains "$OUT" '"status": "committed"' "committed status"
assert_contains "$OUT" '"files_changed": 1' "committed diff stat"
assert_contains "$OUT" '"worktree": null' "worktree auto-removed on success"
assert_contains "$OUT" '"containment":' "output carries containment provenance"
assert_contains "$OUT" '"contained": true' "worker container reaped + verified empty"
assert_contains "$OUT" '"usage": {"total_tokens":142,"input_tokens":101,"output_tokens":23,"cache_read_tokens":7,"source":"agy-json"}' \
  "committed agy result exposes only normalized native-envelope usage"
assert_not_contains "$OUT" '999999' "worker-authored fake usage is not promoted to result telemetry"
BRANCH_EXISTS="$(git -C "$SBX" rev-parse --verify --quiet refs/heads/feat/smoke >/dev/null && echo yes || echo no)"
assert_eq "yes" "$BRANCH_EXISTS" "branch survives for review/merge"
SMOKE_CONTENT="$(git -C "$SBX" show feat/smoke:ok.txt)"
assert_eq "ok" "$SMOKE_CONTENT" "artifact verifiable from branch"
# branch->session ledger: the rail appended exactly one row for the branch it created (close-session ownership)
LEDGER_ROWS="$(grep -F '"branch":"feat/smoke"' "$(git -C "$SBX" rev-parse --path-format=absolute --git-common-dir)/autopilot/dispatch-branches.jsonl" 2>/dev/null)"
assert_eq "1" "$(printf '%s\n' "$LEDGER_ROWS" | grep -c .)" "ledger: one row appended for the created branch"
assert_eq "autopilot.dispatch-branch/1:ok" \
  "$(printf '%s' "$LEDGER_ROWS" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const ok=/^[0-9a-f]{40,64}$/.test(j.base_sha)&&/^[0-9]+$/.test(String(j.created_at))&&j.run_id&&j.root_run_id&&(j.session_id===null||typeof j.session_id==="string")&&j.session_id===(process.env.CLAUDE_CODE_SESSION_ID||null);process.stdout.write(j.schema+":"+(ok?"ok":"BAD "+s));})')" \
  "ledger: row carries schema, run ids, base sha and the session id (null when unset)"
assert_eq "$(
  git -C "$SBX" for-each-ref --format='%(refname)' refs/autopilot/lifecycle-roots/ \
    | wc -l
)" "$DIRECT_AUTHORITY_BEFORE" \
  "direct one-shot cleanup does not create managed lifecycle authority"

# 4b. managed committed path journals exact custom branch before auto-removal
MANAGED_ROOT="campaign-v1-$(printf 'a%.0s' {1..64})"
MANAGED_RETAINED="$TEST_TMP/managed-retained"
MANAGED_BASE="$(git -C "$SBX" rev-parse develop)"
git -C "$SBX" worktree add -q -b hetero/managed-retained \
  "$MANAGED_RETAINED" "$MANAGED_BASE"
{
  printf 'created_at=1\n'
  printf 'branch=hetero/managed-retained\n'
  printf 'base_sha=%s\n' "$MANAGED_BASE"
  printf 'run_id=managed-retained\n'
  printf 'root_run_id=%s\n' "$MANAGED_ROOT"
  printf 'loop_id=managed-retained-loop\n'
  printf 'retention=inspect\n'
  printf 'schema=2\n'
} > "$MANAGED_RETAINED/.autopilot-worktree"
: > "$MANAGED_RETAINED/.autopilot-worktree.lock"
OUT="$(cd "$SBX" && env AUTOPILOT_PARENT_RUN_ID=foreman-managed \
  AUTOPILOT_ROOT_RUN_ID=foreman-managed \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID="$MANAGED_ROOT" AUTOPILOT_DISPATCH_DEPTH=1 \
  "$SCRIPT" --no-verify-tip --branch hetero/managed-smoke --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "managed committed path exit code"
assert_contains "$OUT" '"worktree": null' \
  "managed committed worktree is controller-reaped"
assert_file_exists "$MANAGED_RETAINED/.git" \
  "managed success cleanup preserves another retained leaf for inspection"
MANAGED_SCAN="$(
  "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan \
    --repo "$SBX" --root-run-id "$MANAGED_ROOT"
)"
assert_contains "$MANAGED_SCAN" '"branch":"hetero/managed-smoke"' \
  "managed auto-removal leaves exact custom branch inventory"
assert_eq "yes" "$(
  git -C "$SBX" rev-parse --verify --quiet refs/heads/hetero/managed-smoke \
    >/dev/null && echo yes || echo no
)" "managed custom branch survives for exact disposition"
git -C "$SBX" worktree remove --force "$MANAGED_RETAINED"
git -C "$SBX" branch -D hetero/managed-retained >/dev/null

# A managed campaign owns a controller Work Order under the same root that the
# child runner uses for its lifecycle.  That controller record is not an
# implementer continuation and must not force a reconcile receipt before the
# first runner effect (regression for the campaign root admission bug).
CONTROLLER_FILTER_ROOT="controller-filter-root"
node - "$SBX" "$CONTROLLER_FILTER_ROOT" "$REPO_ROOT" <<'NODE'
const path = require('path');
const [repo, root, source] = process.argv.slice(2);
const workOrder = require(path.join(source, 'src/engine/work-order'));
const commonDir = workOrder.resolveGitCommonDir(repo);
const owner = workOrder.captureProcessIdentity(process.pid);
const record = workOrder.buildWorkOrder({
  root_run_id: root,
  graph_node: 'controller',
  attempt: 1,
  role: 'controller',
  owner,
  next_action: 'dispatch',
});
workOrder.writeAtomicJson(
  workOrder.workOrderPath(commonDir, root, 'controller', 1),
  record,
);
NODE
OUT="$(cd "$SBX" && DISPATCH_DETACH=0 \
  AUTOPILOT_PARENT_RUN_ID=controller-parent \
  AUTOPILOT_ROOT_RUN_ID="$CONTROLLER_FILTER_ROOT" \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID="$CONTROLLER_FILTER_ROOT" \
  "$SCRIPT" --no-verify-tip --branch hetero/controller-filter --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "controller Work Order does not block child runner admission"
assert_contains "$OUT" '"status": "committed"' \
  "controller Work Order is excluded from implementer continuation scan"

# A malformed native envelope is TELEMETRY LOSS, not a verdict (v2.35.13): usage stays
# null, the status comes from git artifacts like every other rail, and the raw envelope
# body is kept in the log so the defect can be reproduced. A nonzero exit still discards
# valid-looking usage (next case).
STUB_BAD_ENVELOPE="$TEST_TMP/agy-bad-envelope"
cat > "$STUB_BAD_ENVELOPE" <<'EOF'
#!/usr/bin/env bash
echo bad > bad-envelope.txt
git add bad-envelope.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: bad envelope"
printf '%s' '{"response":"partial-envelope-marker-7f3a"'
EOF
chmod +x "$STUB_BAD_ENVELOPE"
make_agy_stub_versioned "$STUB_BAD_ENVELOPE"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/bad-envelope --prompt-file "$PROMPT" --agy-bin "$STUB_BAD_ENVELOPE" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "malformed agy envelope with a clean commit exits 0 (status from artifacts)"
assert_contains "$OUT" '"status": "committed"' "malformed agy envelope no longer converts a landed commit into failure"
assert_contains "$OUT" '"usage": null' "malformed agy envelope still cannot expose usage"
assert_contains "$OUT" 'agy native JSON envelope invalid' "malformed envelope is announced on stderr"
BAD_ENVELOPE_LOG="$(printf '%s' "$OUT" | grep -o '"agent_log": "[^"]*"' | cut -d'"' -f4)"
assert_contains "$(cat "$BAD_ENVELOPE_LOG")" 'partial-envelope-marker-7f3a' "raw envelope body is retained in the log for reproduction"
assert_contains "$(cat "$BAD_ENVELOPE_LOG")" 'status decided from git artifacts' "log names the telemetry-loss posture"
# ...and with NO edits the same malformed envelope is an ordinary no_op, not a failure
STUB_BAD_ENVELOPE_NOEDIT="$TEST_TMP/agy-bad-envelope-noedit"
printf '#!/usr/bin/env bash\nprintf %%s "{\"response\":"\n' > "$STUB_BAD_ENVELOPE_NOEDIT"
chmod +x "$STUB_BAD_ENVELOPE_NOEDIT"
make_agy_stub_versioned "$STUB_BAD_ENVELOPE_NOEDIT"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/bad-envelope-noedit --prompt-file "$PROMPT" --agy-bin "$STUB_BAD_ENVELOPE_NOEDIT" 2>&1)"
assert_contains "$OUT" '"status": "no_op"' "malformed envelope + no edits → no_op (artifact truth), not failure"

STUB_NONZERO_ENVELOPE="$TEST_TMP/agy-nonzero-envelope"
cat > "$STUB_NONZERO_ENVELOPE" <<'EOF'
#!/usr/bin/env bash
echo nonzero > nonzero-envelope.txt
git add nonzero-envelope.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: nonzero envelope"
"$AGY_FIXTURE_HELPER" "valid-looking response"
exit 77
EOF
chmod +x "$STUB_NONZERO_ENVELOPE"
make_agy_stub_versioned "$STUB_NONZERO_ENVELOPE"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --runner agy --pin-reason "test fixture" --model "Gemini 3.5 Flash (High)" \
  --branch feat/nonzero-envelope --prompt-file "$PROMPT" --agy-bin "$STUB_NONZERO_ENVELOPE" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "nonzero agy exit after valid-looking envelope fails closed"
assert_contains "$OUT" '"status": "failure"' "nonzero agy exit is never committed success"
assert_contains "$OUT" '"usage": null' "nonzero agy exit discards valid-looking usage"
NONZERO_ENVELOPE_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
git -C "$SBX" worktree remove --force "$NONZERO_ENVELOPE_WT" >/dev/null 2>&1 || true

# 4c. Explicit managed identity is exact input, never lossy-sanitized.
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID='bad/root' \
  "$SCRIPT" --no-verify-tip --branch hetero/invalid-managed-root --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "invalid explicit managed root fails before dispatch"
assert_contains "$OUT" "AUTOPILOT_WORKTREE_ROOT_RUN_ID must match" \
  "invalid managed root failure names the exact contract"
assert_eq "no" "$(
  git -C "$SBX" rev-parse --verify --quiet \
    refs/heads/hetero/invalid-managed-root >/dev/null && echo yes || echo no
)" "invalid managed root cannot create a branch"

# 5. duplicate branch is a read-only precondition: it must fail before the
# durable tuple claim or any runner/manifest/worktree effect.
DUP_LEDGER="$TEST_TMP/duplicate-branch-ledger.jsonl"
DUP_RUNS="$TEST_TMP/duplicate-branch-runs"
DUP_RUNNER_MARK="$TEST_TMP/duplicate-branch-runner-invoked"
DUP_STUB="$TEST_TMP/agy-duplicate-branch"
cat > "$DUP_STUB" <<EOF
#!/usr/bin/env bash
touch "$DUP_RUNNER_MARK"
exit 99
EOF
chmod +x "$DUP_STUB"
make_agy_stub_versioned "$DUP_STUB"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$DUP_LEDGER" >/dev/null
DUP_LEDGER_LINES_BEFORE="$(wc -l < "$DUP_LEDGER" | tr -d ' ')"
DUP_WORKTREES_BEFORE="$(
  git -C "$SBX" worktree list --porcelain \
    | awk '/^worktree / { count += 1 } END { print count + 0 }'
)"
OUT="$(cd "$SBX" && env AUTOPILOT_DISPATCH_RUNS_DIR="$DUP_RUNS" \
  "$SCRIPT" --no-verify-tip --branch feat/smoke --prompt-file "$PROMPT" --agy-bin "$DUP_STUB" \
  --ledger "$DUP_LEDGER" --run-id duplicate-branch --stage implementation \
  2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "duplicate branch exit code"
assert_contains "$OUT" '"status": "precondition_failed"' "duplicate branch status"
assert_contains "$OUT" "branch already exists" "duplicate branch error"
assert_eq "$DUP_LEDGER_LINES_BEFORE" \
  "$(wc -l < "$DUP_LEDGER" | tr -d ' ')" \
  "duplicate branch creates zero durable lease rows"
assert_file_absent "$DUP_RUNNER_MARK" "duplicate branch invokes zero runners"
assert_eq "0" "$(
  if [ -d "$DUP_RUNS" ]; then
    find "$DUP_RUNS" -maxdepth 1 -type f -name '*.manifest.json' | wc -l | tr -d ' '
  else
    printf '0'
  fi
)" "duplicate branch creates zero manifests"
assert_eq "$DUP_WORKTREES_BEFORE" "$(
  git -C "$SBX" worktree list --porcelain \
    | awk '/^worktree / { count += 1 } END { print count + 0 }'
)" "duplicate branch creates zero worktrees"

# 5a. branch continuation (AUTOPILOT_HETERO_REUSE_BRANCH=1, gap 1): a parent rail
#     re-dispatching onto a branch an EARLIER round already created lifts ONLY the
#     branch-exists refusal (case 5 above is the flag-less negative control). The worktree
#     is still NEW, attached at the branch's CURRENT tip (no -b); the delivered delta is
#     measured from the resolved reuse tip (the per-attempt base), never from --base.
CONT_BASE="$TEST_TMP/repo-cont-base"
mkdir -p "$CONT_BASE"
git -C "$CONT_BASE" init -q -b develop
git -C "$CONT_BASE" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
CONT_BASE_SHA="$(git -C "$CONT_BASE" rev-parse develop)"
# Round 1 creates the branch and lands a first commit on it (a normal dispatch, no flag).
STUB_ROUND1="$TEST_TMP/agy-cont-round1"
cat > "$STUB_ROUND1" <<'EOF'
#!/usr/bin/env bash
echo round1 > round1.txt
git add round1.txt
git -c user.email=t@t -c user.name=t commit -q -m "round1"
"$AGY_FIXTURE_HELPER" "round1"
EOF
chmod +x "$STUB_ROUND1"; make_agy_stub_versioned "$STUB_ROUND1"
OUT="$(cd "$CONT_BASE" && "$SCRIPT" --no-verify-tip --branch feat/cont --prompt-file "$PROMPT" --agy-bin "$STUB_ROUND1" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "5a: round 1 (creates feat/cont) exits 0"
assert_contains "$OUT" '"status": "committed"' "5a: round 1 committed"
CONT_TIP1="$(git -C "$CONT_BASE" rev-parse feat/cont)"
assert_neq "$CONT_BASE_SHA" "$CONT_TIP1" "5a: round 1 moved the branch off base"
# Round 2: the SAME branch, now pre-existing, re-dispatched with the reuse flag. The rail
# must attach a NEW worktree at the current tip and commit the round-2 edit on top.
STUB_ROUND2="$TEST_TMP/agy-cont-round2"
cat > "$STUB_ROUND2" <<'EOF'
#!/usr/bin/env bash
echo round2 > round2.txt
git add round2.txt
git -c user.email=t@t -c user.name=t commit -q -m "round2"
"$AGY_FIXTURE_HELPER" "round2"
EOF
chmod +x "$STUB_ROUND2"; make_agy_stub_versioned "$STUB_ROUND2"
CONT_WT_COUNT_BEFORE="$(git -C "$CONT_BASE" worktree list --porcelain | awk '/^worktree / { c += 1 } END { print c + 0 }')"
OUT="$(cd "$CONT_BASE" && env AUTOPILOT_HETERO_REUSE_BRANCH=1 "$SCRIPT" --no-verify-tip --branch feat/cont --prompt-file "$PROMPT" --agy-bin "$STUB_ROUND2" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "5a: continuation onto an existing branch exits 0 (refusal lifted)"
assert_contains "$OUT" '"status": "committed"' "5a: continuation committed"
assert_not_contains "$OUT" "branch already exists" "5a: continuation does NOT hit the branch-exists refusal"
CONT_TIP2="$(git -C "$CONT_BASE" rev-parse feat/cont)"
assert_neq "$CONT_TIP1" "$CONT_TIP2" "5a: round 2 advanced the branch tip (attached at current tip, not reset)"
assert_eq "round2" "$(git -C "$CONT_BASE" show "feat/cont:round2.txt" 2>/dev/null)" "5a: round-2 edit is on the branch"
assert_eq "round1" "$(git -C "$CONT_BASE" show "feat/cont:round1.txt" 2>/dev/null)" "5a: round-1 edit survived (attached, not recreated)"
# The delivered delta is measured from the resolved reuse tip (the per-attempt base),
# not from --base: round 2 attaches at the tip round 1 left, so files_changed counts
# ONLY round 2's file (round2.txt). The env activation path (AUTOPILOT_HETERO_REUSE_BRANCH=1)
# now selects the attempt base from the reuse tip like --reuse-branch does.
CONT_FILES="$(printf '%s' "$OUT" | grep -o '"files_changed": [0-9]*' | grep -o '[0-9]*')"
assert_eq "1" "$CONT_FILES" "5a: delta measured from the resolved reuse tip (round 2's file only), not from --base"
CONT_WT_COUNT_AFTER="$(git -C "$CONT_BASE" worktree list --porcelain | awk '/^worktree / { c += 1 } END { print c + 0 }')"
assert_eq "$CONT_WT_COUNT_BEFORE" "$CONT_WT_COUNT_AFTER" "5a: continuation left no stray worktree (auto-removed on success)"
# Negative control: the SAME pre-existing branch WITHOUT the flag still refuses (case 5's
# rule is unchanged — the lift is flag-only). Re-run case 5's exact refusal on feat/cont.
OUT="$(cd "$CONT_BASE" && "$SCRIPT" --no-verify-tip --branch feat/cont --prompt-file "$PROMPT" --agy-bin "$STUB_ROUND2" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "5a negative control: flag-less call on the existing branch still refuses"
assert_contains "$OUT" "branch already exists" "5a negative control: refusal names the branch-exists rule"

# 5b. dirty path: stub commits then leaves an unstaged file → exit 1, status dirty, worktree kept
STUB_DIRTY="$TEST_TMP/agy-dirty"
cat > "$STUB_DIRTY" <<'EOF'
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: partial"
echo leftover > unstaged.txt
"$AGY_FIXTURE_HELPER" "dirty fixture"
EOF
chmod +x "$STUB_DIRTY"
make_agy_stub_versioned "$STUB_DIRTY"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/dirty --prompt-file "$PROMPT" --agy-bin "$STUB_DIRTY" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "dirty path exit code"
assert_contains "$OUT" '"status": "dirty"' "dirty status"
DIRTY_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_file_exists "$DIRTY_WT/unstaged.txt" "dirty worktree kept with unstaged file"
case "$DIRTY_WT" in "$(realpath "$SBX")/.claude/worktrees/hetero-feat-dirty-"??????) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; *) fail "dirty worktree sits under the sandbox's .claude/worktrees/ (got $DIRTY_WT)" ;; esac
assert_eq "" "$(git -C "$SBX" status --porcelain)" "sandbox porcelain stays clean with a worktree inside it (.claude/worktrees/ excluded)"
git -C "$SBX" worktree remove --force "$DIRTY_WT" >/dev/null 2>&1 || true

# 5c. --keep-worktree is a bounded lease, never an ownerless boolean.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/bare-keep --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bare keep-worktree rejects before runner spend"
assert_contains "$OUT" '"status": "precondition_failed"' \
  "bare keep-worktree is a precondition failure"
assert_contains "$OUT" 'requires --retain-owner' \
  "bare keep-worktree names missing lease owner"
assert_contains "$OUT" 'requires --retain-reason' \
  "bare keep-worktree names missing lease reason in the same error"
assert_contains "$OUT" 'requires --retain-until' \
  "bare keep-worktree names missing lease until in the same error"
BARE_KEEP_ERR="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.parse(s).error||"")})')"
assert_eq "$(printf '%s' "$BARE_KEEP_ERR" | awk -F'; ' '{print NF-1}')" "2" \
  "bare keep-worktree joins every missing lease field with '; '"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/keep-past --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-until 1 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "past retain-until with missing owner and reason rejects"
PAST_KEEP_ERR="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1 | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{process.stdout.write(JSON.parse(s).error||"")})')"
assert_contains "$PAST_KEEP_ERR" 'requires --retain-owner' "past retain-until still names missing owner"
assert_contains "$PAST_KEEP_ERR" 'requires --retain-reason' "past retain-until still names missing reason"
assert_contains "$PAST_KEEP_ERR" '--retain-until must be in the future' "past retain-until names the future rule"
assert_eq "2" "$(printf '%s' "$PAST_KEEP_ERR" | awk -F'; ' '{print NF-1}')" \
  "past retain-until reports owner, reason, and future in one message"
assert_eq "0" "$(git -C "$SBX" branch --list feat/bare-keep | wc -l | tr -d ' ')" \
  "bare keep-worktree creates no branch"

# A partial lease must still emit parseable JSON on the precondition path.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/partial-lease --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-owner test-campaign \
  --retain-reason integration-test 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "partial keep lease rejects before runner spend"
PARTIAL_JSON="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
assert_eq "null" "$(node -e \
  'process.stdout.write(String(JSON.parse(process.argv[1]).retention_lease))' \
  "$PARTIAL_JSON")" "partial keep lease emits parseable null retention metadata"

# 5d. a valid keep lease keeps the worktree and reports its path.
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/keep --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" --keep-worktree --retain-owner test-campaign \
  --retain-reason integration-test --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "keep-worktree exit code"
assert_contains "$OUT" '"status": "committed"' "keep-worktree committed status"
assert_contains "$OUT" '"retention_lease": {"owner":"test-campaign"' \
  "keep-worktree result exposes its bounded lease owner"
KEEP_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_file_exists "$KEEP_WT/ok.txt" "kept worktree present on success"
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention=lease' \
  "kept worktree marker records lease retention"
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention_owner=test-campaign' \
  "kept worktree marker records its owner"
# R1: an explicit lease keeps its own expiry; the default 72 h record never overrides it.
assert_contains "$(cat "$KEEP_WT/.autopilot-worktree")" "retention_expires_at=$RETAIN_UNTIL" \
  "R1: explicit lease keeps its own retention_expires_at"
assert_not_contains "$(cat "$KEEP_WT/.autopilot-worktree")" 'retention_reason=' \
  "R1: explicit lease gets no default retention_reason"
git -C "$SBX" worktree remove --force "$KEEP_WT" >/dev/null 2>&1 || true

# 5e. Grok repair lineage reuses the exact retained worktree, branch, and
# provider session. A dirty retained checkout must fail before runner spend.
STUB_GROK_REUSE="$TEST_TMP/grok-reuse"
GROK_REUSE_CAPTURE="$TEST_TMP/grok-reuse-capture.txt"
cat > "$STUB_GROK_REUSE" <<'EOF'
#!/usr/bin/env bash
# Real grok answers the per-model effort probe (lib/grok-effort.sh) by printing its enum and exiting
# before any session/model request — mirror that, and never record it as a dispatch.
case " $* " in *" __autopilot_probe__ "*)
  echo "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: high, medium, low" >&2
  exit 1 ;;
esac
mode=initial
session=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --session-id) session="$2"; shift 2 ;;
    --resume) mode=repair; session="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s:%s\n' "$mode" "$session" >> "$GROK_REUSE_CAPTURE"
printf '%s\n' "$mode" >> grok-lineage.txt
EOF
chmod +x "$STUB_GROK_REUSE"
GROK_ROOT="campaign-v1-grok-reuse"
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --prompt-file "$PROMPT" --keep-worktree \
  --retain-owner "$GROK_ROOT" --retain-reason repair-lineage \
  --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "initial Grok retained-lineage exit code"
assert_contains "$OUT" '"status": "committed"' "initial Grok retained-lineage commits"
GROK_REUSE_JSON="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
GROK_REUSE_WT="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).worktree))
')"
GROK_REUSE_SESSION="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).provider_session_id))
')"
GROK_REUSE_COMMIT="$(printf '%s' "$GROK_REUSE_JSON" | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).commit))
')"
GROK_REUSE_INSTANCE="$(node - "$GROK_REUSE_WT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
)"
assert_file_exists "$GROK_REUSE_WT/grok-lineage.txt" \
  "initial Grok retained worktree remains present"
assert_contains "$OUT" '"provider_session_reused": false' \
  "initial Grok dispatch creates a provider session"
assert_contains "$OUT" '"worktree_reused": false' \
  "initial Grok dispatch creates one worktree"

# Another same-root leaf must count an unexpired retained lease as occupied and
# must not reclaim the campaign checkout after its lifetime lock is released.
OUT_LEASE_PROBE="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  "$SCRIPT" --no-verify-tip --branch feat/grok-lease-budget-probe --prompt-file "$PROMPT" \
  --agy-bin "$STUB_OK" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "same-root admission with one retained lease stays within budget"
assert_file_exists "$GROK_REUSE_WT/grok-lineage.txt" \
  "same-root budget reconciliation preserves the unexpired retained lease"

OUT_REPAIR="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$GROK_REUSE_COMMIT" --prompt-file "$PROMPT" \
  --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "Grok repair reuse exit code"
assert_contains "$OUT_REPAIR" '"status": "committed"' "Grok repair reuse commits"
assert_contains "$OUT_REPAIR" "\"worktree\": \"$GROK_REUSE_WT\"" \
  "Grok repair returns the same retained worktree"
assert_contains "$OUT_REPAIR" "\"provider_session_id\": \"$GROK_REUSE_SESSION\"" \
  "Grok repair returns the same provider session"
assert_contains "$OUT_REPAIR" '"provider_session_reused": true' \
  "Grok repair reports provider session reuse"
assert_contains "$OUT_REPAIR" '"worktree_reused": true' \
  "Grok repair reports worktree reuse"
assert_eq "2" "$(wc -l < "$GROK_REUSE_WT/grok-lineage.txt" | tr -d ' ')" \
  "Grok repair advances content in the same checkout"
assert_eq "1" "$(git -C "$SBX" branch --list feat/grok-reuse | wc -l | tr -d ' ')" \
  "Grok repair lineage keeps one branch"
assert_eq "initial:$GROK_REUSE_SESSION
repair:$GROK_REUSE_SESSION" "$(cat "$GROK_REUSE_CAPTURE")" \
  "Grok CLI receives one session id then resumes that exact id"

# A path-compatible replacement must be rejected under the lifetime lock before
# the runner can mutate it.
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
OUT_INSTANCE_MISMATCH="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$(git -C "$GROK_REUSE_WT" rev-parse HEAD)" \
  --prompt-file "$PROMPT" --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$(printf '0%.0s' {1..64})" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "mismatched retained worktree instance rejects reuse"
assert_contains "$OUT_INSTANCE_MISMATCH" 'retained worktree filesystem instance changed' \
  "reuse verifies exact filesystem instance under the lifetime lock"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "mismatched retained instance spends zero Grok calls"

# Reuse validation must happen while holding the lifetime lock. Advance HEAD
# while a candidate reuse is blocked on that lock; it must revalidate and stop
# before runner spend after the lock is released.
LOCKED_BASE="$(git -C "$GROK_REUSE_WT" rev-parse HEAD)"
LOCK_RACE_OUT="$TEST_TMP/grok-reuse-lock-race.out"
exec {TEST_REUSE_LOCK_FD}> "$GROK_REUSE_WT/.autopilot-worktree.lock"
flock -x "$TEST_REUSE_LOCK_FD"
(
  exec {TEST_REUSE_LOCK_FD}>&-
  cd "$SBX"
  env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
    GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
    --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
    --branch feat/grok-reuse --base "$LOCKED_BASE" --prompt-file "$PROMPT" \
    --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
    --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
    --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
    --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL"
) >"$LOCK_RACE_OUT" 2>&1 &
LOCK_RACE_PID=$!
sleep 0.2
printf 'external advance\n' > "$GROK_REUSE_WT/lock-race.txt"
git -C "$GROK_REUSE_WT" add lock-race.txt
git -C "$GROK_REUSE_WT" -c user.email=t@t -c user.name=t \
  commit -q -m "test: advance while reuse waits"
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
exec {TEST_REUSE_LOCK_FD}>&-
wait "$LOCK_RACE_PID"; LOCK_RACE_EXIT=$?
OUT_LOCK_RACE="$(cat "$LOCK_RACE_OUT")"
assert_eq "2" "$LOCK_RACE_EXIT" "reuse revalidates HEAD after acquiring its lifetime lock"
assert_contains "$OUT_LOCK_RACE" 'retained worktree HEAD does not match --base' \
  "reuse lock closes the validation-to-marker TOCTOU window"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "stale concurrent reuse spends zero Grok calls"

touch "$GROK_REUSE_WT/uncommitted-user-data.txt"
GROK_CAPTURE_LINES_BEFORE="$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')"
OUT_DIRTY_REUSE="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$GROK_ROOT" \
  GROK_REUSE_CAPTURE="$GROK_REUSE_CAPTURE" "$SCRIPT" --no-verify-tip \
  --runner grok --pin-reason "test fixture" --model grok-4.5 --grok-bin "$STUB_GROK_REUSE" \
  --branch feat/grok-reuse --base "$(git -C "$GROK_REUSE_WT" rev-parse HEAD)" \
  --prompt-file "$PROMPT" --keep-worktree --reuse-worktree "$GROK_REUSE_WT" \
  --expected-worktree-instance "$GROK_REUSE_INSTANCE" \
  --resume-session "$GROK_REUSE_SESSION" --retain-owner "$GROK_ROOT" \
  --retain-reason repair-lineage --retain-until "$RETAIN_UNTIL" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "dirty retained Grok worktree rejects reuse"
assert_contains "$OUT_DIRTY_REUSE" '"status": "precondition_failed"' \
  "dirty retained Grok worktree fails as a precondition"
assert_contains "$OUT_DIRTY_REUSE" 'retained worktree is dirty' \
  "dirty retained Grok worktree names the blocker"
assert_eq "$GROK_CAPTURE_LINES_BEFORE" \
  "$(wc -l < "$GROK_REUSE_CAPTURE" | tr -d ' ')" \
  "dirty retained worktree spends zero Grok calls"
rm -f "$GROK_REUSE_WT/uncommitted-user-data.txt"
git -C "$SBX" worktree remove "$GROK_REUSE_WT" >/dev/null 2>&1 || true
git -C "$SBX" branch -D feat/grok-reuse >/dev/null 2>&1 || true

# 5f. codex wrapper-commit path (legacy bug): codex may leave edits uncommitted while
# HEAD unchanged; wrapper-commit must still run and produce committed outcome.
CODEX_CONTROLLER_HOME="$TEST_TMP/controller-codex-home"
CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation.log"
mkdir -p "$CODEX_CONTROLLER_HOME/plugins"
printf '{}\n' > "$CODEX_CONTROLLER_HOME/auth.json"
printf 'model = "controller-only"\n' > "$CODEX_CONTROLLER_HOME/config.toml"
OUT="$( (
  cd "$SBX"
  CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$CODEX_ISOLATION_LOG" CODEX_THREAD_ID=controller-thread \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --branch feat/codex-no-commit --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "codex wrapper-commit exit code"
assert_contains "$OUT" '"status": "committed"' "codex wrapper-commit status"
assert_contains "$OUT" '"files_changed": 1' "codex wrapper-commit diff stat"
assert_contains "$OUT" '"runner": "codex"' "codex wrapper-commit runner reported"
assert_eq "dispatch-hetero(codex): edits on feat/codex-no-commit" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-no-commit)" "codex wrapper-commit message"

# 5f2. wrapper commit keeps the subject and appends the resolved Fleet-Task as its own paragraph.
FT_CLI="01M8W5372WK7A5Y2MA2RV5CVKW"
OUT="$( (
  cd "$SBX"
  CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-ft.log" CODEX_THREAD_ID=controller-thread \
    AUTOPILOT_FLEET_TASK=01ARZ3NDEKTSV4RRFFQ69G5FAV \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --fleet-task "$FT_CLI" \
    --codex-bin "$STUB_CODEX_NOTES" \
    --branch feat/codex-fleet-task --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "wrapper Fleet-Task commit exit code"
assert_eq "dispatch-hetero(codex): edits on feat/codex-fleet-task" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-fleet-task)" "wrapper Fleet-Task commit keeps the subject"
assert_eq "$FT_CLI" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' feat/codex-fleet-task)" "wrapper commit trailer is the --fleet-task id"
assert_contains "$(git -C "$SBX" log -1 --pretty=%B feat/codex-fleet-task)" "evidence paragraph" "wrapper commit with notes keeps the evidence paragraph"
OUT="$( (
  cd "$SBX"
  env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID=wrapper-no-task \
    CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
    CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-notask.log" CODEX_THREAD_ID=controller-thread \
    PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip \
    --branch feat/codex-no-fleet-task --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "wrapper commit with no Fleet-Task id exits 0"
assert_eq "" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' feat/codex-no-fleet-task)" "wrapper commit with no id has no Fleet-Task trailer"
assert_eq "1" "$(git -C "$SBX" show feat/codex-no-commit:codex_uncommitted.txt | grep -c '^isolated$')" \
  "managed Codex implementer runs exactly once through an isolated child CODEX_HOME"

# 5f3. --fill-file: no explicit task anywhere -> the oldest listed, unclaimed task becomes the Fleet-Task; a second
# dispatch takes the next one (negative control: no --fill-file leaves the trailer empty, see 5f2 above).
FILL_F1="01M8YECCBY1D3TY3K26JRCZN6H"
FILL_F2="01M8Y8GKCFXJHMBFXR7V7QAZR3"
printf 'wake\n[fill] seat=autopilot--claude startable=2 pool_reading=ok five_hour_pct=10\nfill: %s one\nfill: %s two\n' "$FILL_F1" "$FILL_F2" > "$TEST_TMP/fill-brief.txt"
for pair in "feat/codex-fill-a:$FILL_F1" "feat/codex-fill-b:$FILL_F2"; do
  FILL_BR="${pair%%:*}"; FILL_WANT="${pair##*:}"
  OUT="$( (
    cd "$SBX"
    env -u AUTOPILOT_FLEET_TASK -u AUTOPILOT_UPSTREAM_TASK_ID AUTOPILOT_PARENT_RUN_ID="wrapper-fill-$FILL_WANT" \
      CODEX_HOME="$CODEX_CONTROLLER_HOME" CONTROLLER_CODEX_HOME="$CODEX_CONTROLLER_HOME" \
      CODEX_ISOLATION_LOG="$TEST_TMP/codex-isolation-fill.log" CODEX_THREAD_ID=controller-thread \
      PATH="$TEST_TMP:$PATH" "$SCRIPT" --no-verify-tip --fill-file "$TEST_TMP/fill-brief.txt" \
      --codex-bin "$STUB_CODEX_NOTES" \
      --branch "$FILL_BR" --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
  ) 2>&1 )"; EXIT=$?
  assert_eq "0" "$EXIT" "fill-file dispatch $FILL_BR exit code"
  assert_eq "$FILL_WANT" "$(git -C "$SBX" log -1 --pretty='%(trailers:key=Fleet-Task,valueonly)' "$FILL_BR")" "fill-file dispatch $FILL_BR takes the next listed task"
done

# 5g. wrapper-commit identity fallback covers author-only environments too.
# `git commit` needs both author and committer identity; an author env alone is
# not enough when HOME has no git config.
AUTHOR_ONLY_HOME="$TEST_TMP/git-home-author-only"
mkdir -p "$AUTHOR_ONLY_HOME"
OUT="$( (
  cd "$SBX"
  env HOME="$AUTHOR_ONLY_HOME" GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t PATH="$TEST_TMP:$PATH" \
    "$SCRIPT" --no-verify-tip --branch feat/codex-author-only --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "codex wrapper-commit with author-only env exit code"
assert_contains "$OUT" '"status": "committed"' "codex author-only wrapper-commit status"
assert_eq "dispatch-hetero(codex): edits on feat/codex-author-only" "$(git -C "$SBX" log -1 --pretty=%s feat/codex-author-only)" "codex author-only wrapper-commit message"

# 5g2. wrapper commit NEVER uses a placeholder identity (fail closed when the source repo has none).
NOID_HOME="$TEST_TMP/git-home-noid"; mkdir -p "$NOID_HOME"
NOID_SBX="$TEST_TMP/repo-noid"; mkdir -p "$NOID_SBX"
git -C "$NOID_SBX" init -q -b develop
git -C "$NOID_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
OUT="$( (
  cd "$NOID_SBX"
  env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL -u XDG_CONFIG_HOME -u EMAIL \
    HOME="$NOID_HOME" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 PATH="$TEST_TMP:$PATH" \
    "$SCRIPT" --no-verify-tip --branch feat/codex-noid --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark
) 2>&1 )"
assert_not_contains "$(git -C "$NOID_SBX" log --all --format='%ae %an' 2>/dev/null)" "placeholder-id" "5g2: no wrapper commit carries the placeholder identity"
assert_not_contains "$(git -C "$NOID_SBX" log --all --format='%an' 2>/dev/null)" "Autopilot" "5g2: no wrapper commit carries the Autopilot placeholder name"
assert_contains "$OUT" "fail closed" "5g2: missing source identity is reported loudly"
# 5g3. source repo identity is what the commit carries.
SRCID_SBX="$TEST_TMP/repo-srcid"; mkdir -p "$SRCID_SBX"
git -C "$SRCID_SBX" init -q -b develop
git -C "$SRCID_SBX" config user.name "Real Person"; git -C "$SRCID_SBX" config user.email real@example.org
git -C "$SRCID_SBX" commit -q --allow-empty -m base
( cd "$SRCID_SBX" && env HOME="$NOID_HOME" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 PATH="$TEST_TMP:$PATH" \
    "$SCRIPT" --no-verify-tip --branch feat/codex-srcid --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark ) >/dev/null 2>&1
assert_eq "real@example.org" "$(git -C "$SRCID_SBX" log -1 --pretty=%ae feat/codex-srcid 2>/dev/null)" "5g3: wrapper commit author is the source repo user.email"

# 5g4. identity DRIFT: the worker rewrites the shared git config mid-run; the wrapper commit must carry
# the identity recorded BEFORE the runner (and the post-run restore still fires).
DRIFT_STUB="$TEST_TMP/codex-drift"
cat > "$DRIFT_STUB" <<'DEOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*)   echo "codex-cli 9.9.9 (test stub)"; exit 0 ;;
esac
git config user.email placeholder-id; git config user.name Autopilot
touch codex_drift.txt
DEOF
chmod +x "$DRIFT_STUB"
DRIFT_SBX="$TEST_TMP/repo-drift"; mkdir -p "$DRIFT_SBX"
git -C "$DRIFT_SBX" init -q -b develop
git -C "$DRIFT_SBX" config user.name "Real Person"; git -C "$DRIFT_SBX" config user.email real@example.org
git -C "$DRIFT_SBX" commit -q --allow-empty -m base
# The default non-Claude sandbox mounts .git read-only, so the worker could not drift; switch it (and the
# bwrap sandbox) off so the stub really rewrites the shared config (negative control: red on the pre-fix script).
( cd "$DRIFT_SBX" && env AUTOPILOT_NONCLAUDE_HOME_DENY=0 HOME="$NOID_HOME" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 PATH="$TEST_TMP:$PATH" \
    "$SCRIPT" --no-verify-tip --sandbox off --fleet-task 01M9DF3QS69B64GQE0WWXFEM33 --branch feat/codex-drift --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin "$DRIFT_STUB" ) >/dev/null 2>&1
assert_eq "real@example.org" "$(git -C "$DRIFT_SBX" log -1 --pretty=%ae feat/codex-drift 2>/dev/null)" "5g4: drifted git config does not leak into the wrapper commit author"
assert_eq "real@example.org" "$(git -C "$DRIFT_SBX" config user.email)" "5g4: source identity restored after drift"

# 5h. feature-detect: a STALE codex (its `exec --help` lacks --dangerously-bypass-hook-trust,
# e.g. an old npm-global codex earlier in PATH) must FAIL LOUD as precondition_failed —
# NOT dispatch to it and get misclassified as question_suspected (root cause fixed 2026-07-02).
STUB_CODEX_OLD="$TEST_TMP/codex-old"
cat > "$STUB_CODEX_OLD" <<'OLDEOF'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) echo "--dangerously-bypass-approvals-and-sandbox"; exit 0 ;;  # NO hook-trust flag
  *"--version"*)   echo "codex-cli 0.130.0"; exit 0 ;;
esac
touch should_not_run.txt
OLDEOF
chmod +x "$STUB_CODEX_OLD"
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/codex-old --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin "$STUB_CODEX_OLD" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "stale codex → precondition_failed exit 2 (not question_suspected)"
assert_contains "$OUT" '"status": "precondition_failed"' "stale codex status precondition_failed"
assert_contains "$OUT" 'does not support --dangerously-bypass-hook-trust' "stale codex error names the missing flag"
assert_file_absent "$SBX/should_not_run.txt" "stale codex never actually dispatched"

# 5i. RELATIVE --codex-bin: feature-detect (caller cwd) and worker exec (inside $WT) must
# resolve the SAME binary — a relative path is absolutized, not resolved twice (gpt-5.5 review).
# Run from $TEST_TMP where the flag-supporting stub lives as ./codex; before the fix the
# worker's post-`cd $WT` exec would miss it.
OUT="$( (
  cd "$SBX"
  "$SCRIPT" --no-verify-tip --branch feat/codex-relbin --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin ../codex
) 2>&1 )"; EXIT=$?
assert_eq "0" "$EXIT" "relative --codex-bin absolutized → committed exit 0"
assert_contains "$OUT" '"status": "committed"' "relative --codex-bin wrapper-commit status"

# 5j. unresolvable path-form --codex-bin must fail closed (NOT silently become /<basename>) — R2
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/codex-badbin --prompt-file "$PROMPT" --runner codex --pin-reason "test fixture" --model gpt-5.3-codex-spark --codex-bin nonexistent-dir/codex 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "unresolvable --codex-bin dir → precondition exit 2"
assert_contains "$OUT" 'not resolvable' "unresolvable --codex-bin names the path"

# 6 (case c). no_op path: stub exits 0 with no commit → exit 1, status no_op, worktree KEPT
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/empty --prompt-file "$PROMPT" --agy-bin "$STUB_NOOP" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "no_op exit code"
assert_contains "$OUT" '"status": "no_op"' "no_op status (exit 0, no commit)"
KEPT_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_neq "" "$KEPT_WT" "no_op keeps worktree path in JSON"
assert_file_exists "$KEPT_WT/.git" "kept worktree exists on disk"
assert_retention_record "$KEPT_WT" no_op 72 "R1 no_op keep"
git -C "$SBX" worktree remove --force "$KEPT_WT" >/dev/null 2>&1 || true

# 7 (case d). question_suspected: stub exits non-zero (proxy for timeout/stall) with no commit
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/question --prompt-file "$PROMPT" --agy-bin "$STUB_QUESTION" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "question_suspected exit code"
assert_contains "$OUT" '"status": "question_suspected"' "question_suspected status (non-zero exit, no commit)"
assert_contains "$OUT" "clarifying question" "question_suspected error hints at the cause"
assert_not_contains "$OUT" '"status": "no_op"' "abnormal-exit no-commit is NOT collapsed into no_op"
Q_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$Q_WT" question_suspected 72 "R1 question_suspected keep"
git -C "$SBX" worktree remove --force "$Q_WT" >/dev/null 2>&1 || true

# 8 (case b). failure: stub commits cleanly but exits non-zero → NOT scored success (KR1)
OUT="$(cd "$SBX" && "$SCRIPT" --no-verify-tip --branch feat/failcommit --prompt-file "$PROMPT" --agy-bin "$STUB_FAIL_COMMIT" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "failure (clean commit + non-zero exit) exit code"
assert_contains "$OUT" '"status": "failure"' "failure status"
assert_not_contains "$OUT" '"status": "committed"' "non-zero exit with clean commit is NEVER committed/success"
F_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$F_WT" failure 72 "R1 failure keep"
# R1: the stamped marker is still an exact schema-2 leaf for the lifecycle scan (not malformed).
R1_SCAN="$(cd "$SBX" && "$REPO_ROOT/scripts/reap-dispatch-worktrees.sh" scan --repo "$SBX" --root-run-id "$(sed -n 's/^root_run_id=//p' "$F_WT/.autopilot-worktree")" 2>&1)"
assert_not_contains "$R1_SCAN" 'invalid_schema_2_marker' "R1 scan: stamped marker is not classed malformed"
assert_contains "$R1_SCAN" "$F_WT" "R1 scan: stamped leaf is still seen"
# residue.lease_hours is honoured (env tier of the shared resolver)
OUT="$(cd "$SBX" && AUTOPILOT_RESIDUE_LEASE_HOURS=5 "$SCRIPT" --no-verify-tip --branch feat/failcommit5 --prompt-file "$PROMPT" --agy-bin "$STUB_FAIL_COMMIT" 2>&1)"; EXIT=$?
F5_WT="$(printf '%s' "$OUT" | grep -o '"worktree": "[^"]*"' | cut -d'"' -f4)"
assert_retention_record "$F5_WT" failure 5 "R1 residue.lease_hours=5 honoured"
git -C "$SBX" worktree remove --force "$F5_WT" >/dev/null 2>&1 || true
git -C "$SBX" worktree remove --force "$F_WT" >/dev/null 2>&1 || true

assert_real_strike_store_untouched
finalize_test
