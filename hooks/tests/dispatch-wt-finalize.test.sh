#!/usr/bin/env bash
# dispatch-wt-finalize.test.sh — A01/A02 worktree-registry wiring tests (Fleet-Task
# 01M9WEXAGS9AX4Q7F35MHZ5E3B, plan project/plans/2026-12-18-wt-registry-a01-a02.md).
#
# Two layers:
#   1. fixture contract — the FAKE CLIs (hooks/tests/fixtures/fake-wt-finalize.sh,
#      fake-wt-registry.sh) against the H01/H09 observable contract: version probe, state
#      machine, CAS refusals, unknown flag -> 64, isolated WT_REGISTRY_STATE, argv trace.
#   2. wiring end-to-end — real dispatch-hetero.sh runs (agy stub) with the registry seam
#      (AUTOPILOT_WT_REGISTRY_CLI) pointed at the fixture and an isolated state root, for the
#      four brief-named exit cases: create failure, add success, owner disappearance, CLI
#      recovery (scripts/lib/wt-registry-closeout.js recover).
#
# The H09 finalizer is still contract-shape only (the hangar CLIs are not merged): the
# finalizer-facing exit rows stay SKIP below (never fake-green); the registry rail IS wired
# and IS asserted here.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the finalize/teardown records into the live runtime log. Clear it
# so the documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
# lib.sh exports a fleet-task sentinel, so dispatch takes the ticket-lock path; keep the lock
# dir inside TEST_TMP (repo pattern: cursor-broker-runner.test.sh, dispatch-hetero-disk-guard)
# so the suite never depends on the host's /tmp being writable.
# bwrap is unavailable on some hosts (unprivileged user namespaces denied); the Claude-home deny
# sandbox would then die before any worktree, and every Layer-2 case would report the bwrap
# refusal instead of the registry behaviour under test. Same override the sibling hetero suites
# use (_keep-tmp.test.sh). The deny sandbox is not the subject of this suite.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

FIX="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/fixtures"
FIN="$FIX/fake-wt-finalize.sh"
REG="$FIX/fake-wt-registry.sh"
assert_file_exists "$FIN" "fake-wt-finalize.sh fixture present"
assert_file_exists "$REG" "fake-wt-registry.sh fixture present"

# argv trace target (contract: fixtures record argv to $FAKE_WT_LOG for later tests).
export FAKE_WT_LOG="$TEST_TMP/fake-wt.log"
: > "$FAKE_WT_LOG"
# Managed resource-ids the fake finalizer accepts; anything else is "unknown" -> 64.
export FAKE_WT_KNOWN_IDS="wt-abc123"

# jget <json> <dotted-key> — print a scalar value, or the compact JSON of an object/array.
jget() {
  printf '%s' "$1" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      const key = process.argv[1];
      let o; try { o = JSON.parse(s); } catch (e) { return; }
      for (const p of key.split(".")) { if (o == null) return; o = o[p]; }
      if (o === undefined || o === null) return;
      process.stdout.write(typeof o === "object" ? JSON.stringify(o) : String(o));
    });
  ' "$2"
}

# --- H09 finalizer: --version --json -----------------------------------------------
vout="$(bash "$FIN" --version --json)"; vrc=$?
assert_eq "$vrc" "0" "finalize --version --json rc"
assert_eq "$(jget "$vout" api_major)" "1" "finalize api_major is 1"
vcaps="$(jget "$vout" capabilities)"
assert_contains "$vcaps" "owner-handoff" "capability owner-handoff present"
assert_contains "$vcaps" "landed-archive" "capability landed-archive present"
assert_contains "$vcaps" "conditional-ref-delete" "capability conditional-ref-delete present"

# --- H09 finalizer: --mode defaults to dry-run -------------------------------------
dout="$(bash "$FIN" --api-version 1 --resource-id wt-abc123 --owner-generation 3 --json)"; drc=$?
assert_eq "$drc" "0" "finalize default (no --mode) rc"
assert_eq "$(jget "$dout" mode)" "dry-run" "--mode defaults to dry-run"
assert_eq "$(jget "$dout" action)" "planned" "dry-run action is planned"
assert_eq "$(jget "$dout" worktree_removed)" "false" "dry-run removes nothing"
assert_eq "$(jget "$dout" rc)" "0" "dry-run result rc is 0"

# --- H09 finalizer: unknown resource-id -> 64 --------------------------------------
bash "$FIN" --api-version 1 --resource-id NOT-REGISTERED --owner-generation 3 --json >/dev/null 2>&1
assert_eq "$?" "64" "unknown resource-id exits 64"

# --- H09 finalizer: --force is refused -> 64 ---------------------------------------
bash "$FIN" --api-version 1 --resource-id wt-abc123 --owner-generation 3 --force >/dev/null 2>&1
assert_eq "$?" "64" "--force is refused (64)"

# --- H09 finalizer: an apply + retained outcome maps to rc 10 (fixture shape) ------
FAKE_WT_FINALIZE_FORCE_RC=10 rout="$(FAKE_WT_FINALIZE_FORCE_RC=10 bash "$FIN" --api-version 1 \
  --resource-id wt-abc123 --owner-generation 3 --mode apply --outcome retained \
  --retain-reason dirty --json)"; rrc=$?
assert_eq "$rrc" "10" "forced retain outcome exits 10"
assert_eq "$(jget "$rout" action)" "retained" "retained action"
assert_eq "$(jget "$rout" worktree_removed)" "false" "retained removes nothing"

# --- argv trace landed in $FAKE_WT_LOG ---------------------------------------------
assert_file_exists "$FAKE_WT_LOG" "FAKE_WT_LOG written"
logtext="$(cat "$FAKE_WT_LOG")"
assert_contains "$logtext" "fake-wt-finalize" "trace tagged with finalizer"
assert_contains "$logtext" "wt-abc123" "trace captured the resource-id"
assert_contains "$logtext" "--owner-generation" "trace captured the owner-generation flag"

# --- H01 registry: version + refusal codes -------------------------------------------
gout="$(bash "$REG" version)"; grc=$?
assert_eq "$grc" "0" "registry version rc"
assert_eq "$(jget "$gout" registry_schema)" "1" "registry schema is 1"

# A write without an isolated state root is refused: the fixture must never fall back to the
# real per-host registry path (plan: 隔離測試 state root).
WT_REGISTRY_STATE= bash "$REG" create --id r-nostate --path "$TEST_TMP/x" >/dev/null 2>&1
assert_eq "$?" "64" "registry create without WT_REGISTRY_STATE exits 64"

# The legal finish call (plan: 修正既有非 skip 呼叫含 :92 的 finish --run r1 為真合法旗標).
# `finish --run r1` was the OLD fake-CLI shape: --run is not a finish flag, and the old fake
# ignored everything. The real contract: --id/--expect-revision/--expect-generation/--exit-code/
# --reason, against a record that exists in an isolated state root.
export WT_REGISTRY_STATE="$TEST_TMP/wt-reg-state"
mkdir -p "$WT_REGISTRY_STATE"
bout="$(bash "$REG" create --id wt-fin-1 --path "$TEST_TMP/wt-fin-1" --source test --resource-type worktree \
  --owner-seat seat-a --run-id run-fin-1 --session-id sess-1 --branch-ref refs/heads/feat/fin-1 --integration-ref develop)"
brc=$?
assert_eq "$brc" "0" "registry create rc"
assert_contains "$bout" '"ok":true' "registry create reports ok"
fout="$(bash "$REG" finish --id wt-fin-1 --expect-revision 1 --expect-generation 1 --exit-code 0 --reason closeout:test)"; frc=$?
assert_eq "$frc" "0" "registry finish (legal flags) rc"
assert_contains "$fout" '"ok":true' "registry finish reports ok"
# CAS conflict: a stale revision is refused 22, never applied.
bash "$REG" finish --id wt-fin-1 --expect-revision 99 --expect-generation 1 --exit-code 0 --reason stale >/dev/null 2>&1
assert_eq "$?" "22" "registry finish with stale --expect-revision exits 22"
# Unknown flag on a real subcommand -> 64 (the old `finish --run r1` shape must not pass).
bash "$REG" finish --run r1 >/dev/null 2>&1
assert_eq "$?" "64" "registry finish --run (not a finish flag) exits 64"

bash "$REG" frobnicate >/dev/null 2>&1
assert_eq "$?" "64" "registry unknown subcommand exits 64"
bash "$REG" >/dev/null 2>&1
assert_eq "$?" "64" "registry no-args exits 64"

# registry argv trace too
assert_contains "$(cat "$FAKE_WT_LOG")" "fake-wt-registry" "trace tagged with registry"

# ============================================================================
# Layer 2 — the four brief-named end-to-end wiring cases, driving real
# dispatch-hetero.sh with the registry seam (AUTOPILOT_WT_REGISTRY_CLI) pointed
# at the fixture and an isolated state root. Each case asserts the registry
# record's state, the worktree's fate, and the dispatch rc.
# ============================================================================
DISPATCH="$REPO_ROOT/scripts/dispatch-hetero.sh"
CLOSEOUT_JS="$REPO_ROOT/scripts/lib/wt-registry-closeout.js"
assert_file_exists "$CLOSEOUT_JS" "wt-registry-closeout.js present"
REG_STATE="$TEST_TMP/wt-reg-e2e-state"; mkdir -p "$REG_STATE"
export WT_REGISTRY_STATE="$REG_STATE"
REG_SEAT="seat-wtf"
# The end-sweep (repo-residue-sweep.js reap) forks off every dispatch exit and can hold the
# suite for minutes; the registry rail under test does not need it. Off for every case.
export AUTOPILOT_DISPATCH_END_SWEEP=0
# Every dispatch here must pass the startup orphan-state check (a 0700 dir owned by this
# user). Give each suite run its own so a host-wide default can never sink the cases.
export AUTOPILOT_ORPHAN_STATE_DIR="$TEST_TMP/wtf-orphan-state"; mkdir -p "$AUTOPILOT_ORPHAN_STATE_DIR"
chmod 700 "$AUTOPILOT_ORPHAN_STATE_DIR"
# Worktree placement goes through resolve-repo-placement.js, which prefers the host fast disk
# (AUTOPILOT_FAST_ROOT, else ~/.config/autopilot/fast-root, else /fast/<user> when writable) over
# the <main>/.claude/worktrees placement. On a host WITH a usable fast disk the fixture worktree —
# and the registry record's `path` case2 asserts on — would land OUTSIDE the fixture repo
# (e.g. <fast>/hetero-wt/hetero-<slug>-XXXXXX) and the "record path under the fixture repo"
# assertion would fail for a placement reason, not a registry one. This suite never tests
# placement itself: switch the fast-root candidate off (same pattern as
# resolve-repo-placement.test.sh) so every case's worktree stays under its fixture repo on ANY
# host, with or without a host fast disk.
export AUTOPILOT_FAST_ROOT=off

# agy stub machinery (same canonical envelope the lifecycle suite uses).
PROMPT="$TEST_TMP/wtf-prompt.txt"
printf '%s\n' "create the fixture artifact" > "$PROMPT"
AGY_FIXTURE_HELPER="$TEST_TMP/wtf-emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
response="${1:-self-report: DONE}"
RESPONSE="$response" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: { cache_read_tokens: 0, input_tokens: 1, output_tokens: 1, thinking_tokens: 0, total_tokens: 2 },
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"
export AGY_FIXTURE_HELPER
STUB_AGY="$TEST_TMP/wtf-agy-commit"
cat > "$STUB_AGY" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "fixture" > wtf-leaf.txt
git add wtf-leaf.txt
git -c user.email=wtf@test -c user.name=wtf commit -q -m "test: wtf leaf"
"$AGY_FIXTURE_HELPER"
STUB
chmod +x "$STUB_AGY"
make_agy_stub_versioned "$STUB_AGY"

init_wtf_repo() {
  local repo="$1" common
  mkdir -p "$repo"
  git -C "$repo" init -q -b develop
  git -C "$repo" -c user.email=wtf@test -c user.name=wtf commit -q --allow-empty -m "fixture base"
  common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)"
  mkdir -p "$common/info"
  printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" >> "$common/info/exclude"
}

# dispatch_wtf <repo> <run-id> <branch> [KEY=VAL env assignments...] [-- dispatch args...]
# Env assignments before the `--` marker go to `env`; the words after it go to dispatch.
dispatch_wtf() {
  local repo="$1" run="$2" branch="$3" parent="$4"; shift 4
  local -a envs=() dispatch_args=() seen_marker=0
  for a in "$@"; do
    if [ "$a" = "--" ]; then seen_marker=1; continue; fi
    if [ "$seen_marker" -eq 1 ]; then dispatch_args+=("$a"); else envs+=("$a"); fi
  done
  # --worktree-parent pins the planned worktree OUTSIDE any repo, so a test can pre-create the
  # planned path and make `git worktree add` itself fail (the add-failure case below).
  local -a wt_parent=()
  [ -n "$parent" ] && wt_parent=(--worktree-parent "$parent")
  (
    cd "$repo" || exit 98
    env HOME="$HOOK_HOME" \
      AUTOPILOT_DISPATCH_MANIFEST=0 \
      AUTOPILOT_PARENT_RUN_ID="wtf-parent-p0" \
      AUTOPILOT_ROOT_RUN_ID="wtf-root-$run" \
      AUTOPILOT_WORKTREE_ROOT_RUN_ID="wtf-root-$run" \
      AUTOPILOT_DISPATCH_DEPTH=1 \
      "${envs[@]}" \
      "$DISPATCH" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
        --branch "$branch" \
        --prompt-file "$PROMPT" \
        --runner agy \
        --agy-bin "$STUB_AGY" \
        --context-window off \
        --run-id "$run" \
        ${wt_parent[@]+"${wt_parent[@]}"} \
        ${dispatch_args[@]+"${dispatch_args[@]}"}
  )
}

reg_get_state() { # <state-root> <id> -> state string, or "" when absent
  local root="$1" id="$2"
  WT_REGISTRY_STATE="$root" bash "$REG" get --id "$id" --json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).state||"")}catch{}})'
}

# --- case 1: create failure — the registry refuses to persist, and the intent is NOT
# writable either: add is forbidden (plan item 3), the dispatch dies precondition_failed
# non-zero, and NO registry record ever exists (create refused 22; the 22-readback get is
# refused too). Nothing for the closeout to fail — the closeout stays a noop.
CR_REPO="$TEST_TMP/wtf-cr-repo"; init_wtf_repo "$CR_REPO"
CR_OUT="$TEST_TMP/wtf-cr.out"
CR_STATE_ROOT="$TEST_TMP/wtf-cr-state"; mkdir -p "$CR_STATE_ROOT"
# The intent dir is pre-created READ-ONLY so the durable intent write fails on top of the
# registry failure — the add-forbidden branch needs both to fail.
CR_INTENT_DIR="$CR_REPO/.git/autopilot-worktree-creation"; mkdir -p "$CR_INTENT_DIR"
chmod 555 "$CR_INTENT_DIR"
dispatch_wtf "$CR_REPO" "wtf-cr-1" "hetero/wtf-cr-1" "" \
  AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  FAKE_WT_REGISTRY_FORCE_RC=22 \
  WT_REGISTRY_STATE="$CR_STATE_ROOT" > "$CR_OUT" 2>&1
CR_RC=$?
chmod 755 "$CR_INTENT_DIR"
if [ "$CR_RC" = 0 ]; then echo "--- case1 dispatch output unexpectedly ok (first 20 lines) ---" >&2; head -20 "$CR_OUT" >&2; fi
assert_neq "$CR_RC" "0" "case1 create-failure dispatch exits non-zero (add forbidden: no durable creation trace)"
assert_contains "$(cat "$CR_OUT")" "precondition_failed" "case1 create-failure is a precondition failure"
CR_REG_STATE="$(reg_get_state "$CR_STATE_ROOT" "wtf-cr-1")"
assert_eq "$CR_REG_STATE" "" "case1 no registry record ever persisted (create refused 22, readback refused)"
CR_INTENTS="$(find "$CR_INTENT_DIR" -name '*.json' 2>/dev/null | wc -l)"
assert_eq "$CR_INTENTS" "0" "case1 intent write never landed (the dir was unwritable)"
# The add-failure variant (item 1, "add failure"): the BRANCH is free but the planned parent
# is read-only, so `git worktree add` itself fails (the random mktemp suffix can never collide
# with a pre-created path — the parent must fail the add directly). The record must not be
# faked active; the precondition failure exits non-zero. The intent (written before the add)
# stays for the recovery path — the add never completed, so there is nothing for the exit
# closeout to fail.
AF_REPO="$TEST_TMP/wtf-af-repo"; init_wtf_repo "$AF_REPO"
AF_PARENT="$TEST_TMP/wtf-af-parent"; mkdir -p "$AF_PARENT"
AF_STATE_ROOT="$TEST_TMP/wtf-af-state"; mkdir -p "$AF_STATE_ROOT"
AF_BRANCH="hetero/wtf-af-1"
chmod 555 "$AF_PARENT"   # the planned parent is read-only: git worktree add cannot create under it
AF_OUT="$TEST_TMP/wtf-af.out"
dispatch_wtf "$AF_REPO" "wtf-af-1" "$AF_BRANCH" "$AF_PARENT" \
  AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  WT_REGISTRY_STATE="$AF_STATE_ROOT" > "$AF_OUT" 2>&1
AF_RC=$?
chmod 755 "$AF_PARENT"
if [ "$AF_RC" = 0 ]; then echo "--- case1b dispatch output unexpectedly ok (first 20 lines) ---" >&2; head -20 "$AF_OUT" >&2; fi
assert_neq "$AF_RC" "0" "case1b add-failure dispatch exits non-zero"
assert_contains "$(cat "$AF_OUT")" "precondition_failed" "case1b add-failure is a precondition failure"
AF_REG_STATE="$(reg_get_state "$AF_STATE_ROOT" "wtf-af-1")"
assert_eq "$AF_REG_STATE" "creating" "case1b add-failure record stays creating (never fake-active)"
AF_INTENT_DIR="$AF_REPO/.git/autopilot-worktree-creation"
AF_INTENTS="$(find "$AF_INTENT_DIR" -name 'wtf-af-1.*.json' 2>/dev/null | wc -l)"
assert_neq "$AF_INTENTS" "0" "case1b intent record persists for recovery after the add failure"
# CLI recovery on the dead-owner add failure: fails the stuck record with the trace.
AF_REC_OUT="$(WT_REGISTRY_STATE="$AF_STATE_ROOT" AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  node "$CLOSEOUT_JS" recover --repo "$AF_REPO" --run "wtf-af-1" \
  --registry-cli "$REG" --seat "$REG_SEAT" 2>/dev/null)"
assert_eq "$(jget "$AF_REC_OUT" action)" "failed_recorded" "case1b recover fails the add-failure record"
assert_eq "$(reg_get_state "$AF_STATE_ROOT" "wtf-af-1")" "failed" "case1b record failed after recover"

# --- case 2: add success — the whole lifecycle through a retained closeout.
# --keep-worktree makes the worktree the fixture's to keep: the closeout must retain
# (never release) and the original rc stays 0.
OK_REPO="$TEST_TMP/wtf-ok-repo"; init_wtf_repo "$OK_REPO"
OK_STATE_ROOT="$TEST_TMP/wtf-ok-state"; mkdir -p "$OK_STATE_ROOT"
OK_OUT="$TEST_TMP/wtf-ok.out"
dispatch_wtf "$OK_REPO" "wtf-ok-1" "hetero/wtf-ok-1" "" \
  AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  WT_REGISTRY_STATE="$OK_STATE_ROOT" \
  -- --keep-worktree --retain-owner "wtf-root-wtf-ok-1" --retain-reason wtf-test \
     --retain-until "$(( $(date +%s) + 3600 ))" > "$OK_OUT" 2>&1
OK_RC=$?
assert_eq "$OK_RC" "0" "case2 add-success dispatch rc 0"
assert_contains "$(cat "$OK_OUT")" '"status": "committed"' "case2 add-success committed"
OK_WT="$(sed -n 's/.*"worktree": "\([^"]*\)".*/\1/p' "$OK_OUT" | tail -n 1)"
assert_neq "$OK_WT" "" "case2 worktree path reported"
OK_REG_STATE="$(reg_get_state "$OK_STATE_ROOT" "wtf-ok-1")"
assert_eq "$OK_REG_STATE" "retained" "case2 keep-lease record retained at closeout"
OK_REC="$(WT_REGISTRY_STATE="$OK_STATE_ROOT" bash "$REG" get --id wtf-ok-1 --json)"
assert_eq "$(jget "$OK_REC" resource_type)" "worktree" "case2 record resource_type worktree"
assert_eq "$(jget "$OK_REC" source)" "dispatch-hetero" "case2 record source dispatch-hetero"
assert_contains "$(jget "$OK_REC" path)" "wtf-ok-repo" "case2 record path under the fixture repo"
assert_neq "$(jget "$OK_REC" retain_until)" "" "case2 record carry retain_until"
assert_contains "$(cat "$OK_OUT")" '"ok":true' "case2 residue closeout ran"
assert_file_exists "$OK_WT/.autopilot-worktree.lock" "case2 kept worktree holds its lifetime lock"

# --- case 3: owner disappearance — crash after the add, before the marker. The activate
# call (9294) runs BEFORE the after-add checkpoint (9352), so the record is already `active`
# at crash time; the intent record persists; the reaper-side recovery (recover) then fails it
# with the create_or_activate_failed trace. Owner-alive is refused.
OD_REPO="$TEST_TMP/wtf-od-repo"; init_wtf_repo "$OD_REPO"
OD_STATE_ROOT="$TEST_TMP/wtf-od-state"; mkdir -p "$OD_STATE_ROOT"
OD_OUT="$TEST_TMP/wtf-od.out"
dispatch_wtf "$OD_REPO" "wtf-od-1" "hetero/wtf-od-1" "" \
  AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  WT_REGISTRY_STATE="$OD_STATE_ROOT" \
  AUTOPILOT_TEST_WORKTREE_CRASH_AT="after-add" > "$OD_OUT" 2>&1
OD_RC=$?
assert_neq "$OD_RC" "0" "case3 crash-after-add dispatch exits non-zero"
OD_REG_STATE="$(reg_get_state "$OD_STATE_ROOT" "wtf-od-1")"
assert_eq "$OD_REG_STATE" "active" "case3 crashed run leaves the record active (activate precedes the after-add checkpoint)"
OD_INTENT_DIR="$OD_REPO/.git/autopilot-worktree-creation"
OD_INTENTS="$(find "$OD_INTENT_DIR" -name 'wtf-od-1.*.json' 2>/dev/null | wc -l)"
assert_neq "$OD_INTENTS" "0" "case3 intent record persists for recovery"
# CLI recovery on a DEAD owner: re-drives the closeout with the failed trace.
OD_REC_OUT="$(WT_REGISTRY_STATE="$OD_STATE_ROOT" AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  node "$CLOSEOUT_JS" recover --repo "$OD_REPO" --run "wtf-od-1" \
  --registry-cli "$REG" --seat "$REG_SEAT" 2>/dev/null)"
assert_eq "$(jget "$OD_REC_OUT" action)" "failed_recorded" "case3 recover fails the stuck record"
assert_eq "$(reg_get_state "$OD_STATE_ROOT" "wtf-od-1")" "failed" "case3 record failed after recover"
# CLI recovery on a LIVE owner is refused (the recovery must never race a live owner).
LV_REPO="$TEST_TMP/wtf-lv-repo"; init_wtf_repo "$LV_REPO"
LV_STATE_ROOT="$TEST_TMP/wtf-lv-state"; mkdir -p "$LV_STATE_ROOT"
WT_REGISTRY_STATE="$LV_STATE_ROOT" bash "$REG" create \
  --id "wtf-lv-1" --path "$TEST_TMP/wtf-lv-wt" --source test --resource-type worktree \
  --owner-seat "$REG_SEAT" --run-id "wtf-lv-1" --branch-ref "hetero/wtf-lv-1" \
  --integration-ref develop >/dev/null
# Record a live owner: this shell's own pid (alive, boot/ticks match) via activate.
LV_WT="$TEST_TMP/wtf-lv-wt"; mkdir -p "$LV_WT"
git -C "$LV_REPO" init -q 2>/dev/null || true
WT_REGISTRY_STATE="$LV_STATE_ROOT" bash "$REG" activate \
  --id "wtf-lv-1" --expect-revision 1 --expect-generation 1 \
  --path "$LV_WT" --repo "$LV_REPO" --git-common-dir "$LV_REPO/.git" --git-dir "$LV_REPO/.git" \
  --device 1 --inode 1 --branch-ref "hetero/wtf-lv-1" --integration-ref develop \
  --owner-seat "$REG_SEAT" --run-id "wtf-lv-1" --pid "$$" >/dev/null
# recover reads intent records FIRST (a run with no intent is a noop, owner check never runs):
# publish a well-formed intent for the run so the owner-alive refusal is reached.
LV_INTENT_DIR="$LV_REPO/.git/autopilot-worktree-creation"; mkdir -p "$LV_INTENT_DIR"
printf '{"schema":1,"root_run_id":"wtf-root-wtf-lv-1","run_id":"wtf-lv-1","loop_id":"wtf-lv-1","branch":"hetero/wtf-lv-1","base_sha":"%s","planned_path":"%s"}\n' \
  "$(git -C "$LV_REPO" rev-parse HEAD)" "$LV_WT" > "$LV_INTENT_DIR/wtf-lv-1.aaaaaa.json"
LV_REC_OUT="$(WT_REGISTRY_STATE="$LV_STATE_ROOT" AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  node "$CLOSEOUT_JS" recover --repo "$LV_REPO" --run "wtf-lv-1" \
  --registry-cli "$REG" --seat "$REG_SEAT" 2>/dev/null)"
assert_eq "$(jget "$LV_REC_OUT" why)" "owner_alive" "case3 recover refuses a live owner"
assert_eq "$(reg_get_state "$LV_STATE_ROOT" "wtf-lv-1")" "active" "case3 live-owner record untouched by refusal"

# --- case 4: CLI recovery inventory — the operator-facing listing of registry resources.
INV_OUT="$(WT_REGISTRY_STATE="$OK_STATE_ROOT" node "$CLOSEOUT_JS" inventory --registry-cli "$REG" 2>/dev/null)"
assert_eq "$(jget "$INV_OUT" action)" "listed" "case4 inventory lists resources"
assert_neq "$(jget "$INV_OUT" count)" "0" "case4 inventory count nonzero"
INV_NOSEAM="$(node "$CLOSEOUT_JS" inventory 2>/dev/null)"
assert_eq "$(jget "$INV_NOSEAM" action)" "skipped" "case4 inventory without a seam is skipped (fail-open)"

# ============================================================================
# case 5 — negative control (plan line 60): a test-only injection removes the
# registry closeout call from dispatch-hetero.sh; BOTH a normal-exit and a
# signal-exit closeout assertion must turn RED with the mutant, then the real
# script must turn them GREEN. The injection is `sed_mutant` (lib.sh): one sed
# command, refuses a missed anchor (.mutation-miss -> finalize_test fails), so
# the red can never be a test-init failure masquerading as a mutation result.
# ============================================================================
MUT="$TEST_TMP/mut-negctl"; mkdir -p "$MUT/scripts"
ln -s "$REPO_ROOT/src" "$MUT/src"
for d in agents bin config docs evals evidence hooks mods platforms profiles project project-config-template references schemas skills tests tools website; do
  [ -e "$MUT/$d" ] || ln -s "$REPO_ROOT/$d" "$MUT/$d"
done
for f in "$REPO_ROOT"/scripts/*; do ln -s "$f" "$MUT/scripts/$(basename "$f")"; done
rm -f "$MUT/scripts/dispatch-hetero.sh"
sed_mutant "$DISPATCH" "$MUT/scripts/dispatch-hetero.sh" \
  's@    _wt_reg_closeout || true@    true  # MUTANT: registry closeout removed@'
MUT_DISPATCH="$MUT/scripts/dispatch-hetero.sh"
# The mutant must differ from the real script at the closeout call site only.
assert_neq "$(grep -c 'MUTANT: registry closeout removed' "$MUT_DISPATCH")" "0" "negctl mutant carries the injected marker"
assert_eq "$(grep -c '_wt_reg_closeout || true' "$MUT_DISPATCH")" "0" "negctl mutant removed the closeout call"

# dispatch_with <dispatch-script> <repo> <run-id> <branch> <state-root> [agy-bin] [dispatch args...]
#   env  <pidfile-path>   write this launcher's pid to <pidfile-path> inside the subshell that
#                         runs dispatch. bash exec-optimizes the trailing `env` command, so this
#                         launcher pid IS the dispatch shell pid — a signal helper that TERMs it
#                         reaches a live dispatch. (Writing the pidfile from a separate transient
#                         subshell kills an already-dead pid and the signal never lands.)
dispatch_with() { # $1=dispatch script, $2=repo, $3=run, $4=branch, $5=state-root, $6=agy-bin, rest=dispatch args
  local script="$1" repo="$2" run="$3" branch="$4" state_root="$5" agy_bin="$6"; shift 6
  local pidfile=""
  if [ "${1:-}" = "--env" ]; then pidfile="$2"; shift 2; fi
  (
    cd "$repo" || exit 98
    [ -n "$pidfile" ] && echo "$BASHPID" > "$pidfile" || true
    env HOME="$HOOK_HOME" \
      AUTOPILOT_DISPATCH_MANIFEST=0 \
      AUTOPILOT_PARENT_RUN_ID="wtf-parent-p0" \
      AUTOPILOT_ROOT_RUN_ID="wtf-root-$run" \
      AUTOPILOT_WORKTREE_ROOT_RUN_ID="wtf-root-$run" \
      AUTOPILOT_DISPATCH_DEPTH=1 \
      AUTOPILOT_WT_REGISTRY_CLI="$REG" \
      WT_REGISTRY_STATE="$state_root" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
        --branch "$branch" \
        --prompt-file "$PROMPT" \
        --runner agy \
        --agy-bin "$agy_bin" \
        --context-window off \
        --run-id "$run" \
        "$@"
  )
}

# --- 5a. normal exit: keep-worktree closeout (the case-2 observable) -------------
# With the REAL script the keep-lease record ends `retained` (case 2 already asserts this).
# With the MUTANT the closeout never runs: the record must stay `active` — the red side.
NK_REPO="$TEST_TMP/wtf-nk-repo"; init_wtf_repo "$NK_REPO"
git -C "$NK_REPO" config user.email wtf@test; git -C "$NK_REPO" config user.name wtf
NK_STATE_ROOT="$TEST_TMP/wtf-nk-state"; mkdir -p "$NK_STATE_ROOT"
NK_OUT="$TEST_TMP/wtf-nk.out"
dispatch_with "$MUT_DISPATCH" "$NK_REPO" "wtf-nk-1" "hetero/wtf-nk-1" "$NK_STATE_ROOT" "$STUB_AGY" \
  --keep-worktree --retain-owner "wtf-root-wtf-nk-1" --retain-reason wtf-negctl \
  --retain-until "$(( $(date +%s) + 3600 ))" > "$NK_OUT" 2>&1
NK_RC=$?
NK_MUT_STATE="$(reg_get_state "$NK_STATE_ROOT" "wtf-nk-1")"
assert_eq "$NK_MUT_STATE" "active" "negctl normal-exit RED: mutant leaves the record active (closeout never ran)"
# The real script on the same shape retains (case 2's observable, re-asserted here as the green side).
NK_OK_REPO="$TEST_TMP/wtf-nk-ok-repo"; init_wtf_repo "$NK_OK_REPO"
git -C "$NK_OK_REPO" config user.email wtf@test; git -C "$NK_OK_REPO" config user.name wtf
NK_OK_STATE_ROOT="$TEST_TMP/wtf-nk-ok-state"; mkdir -p "$NK_OK_STATE_ROOT"
NK_OK_OUT="$TEST_TMP/wtf-nk-ok.out"
dispatch_with "$DISPATCH" "$NK_OK_REPO" "wtf-nk-2" "hetero/wtf-nk-2" "$NK_OK_STATE_ROOT" "$STUB_AGY" \
  --keep-worktree --retain-owner "wtf-root-wtf-nk-2" --retain-reason wtf-negctl \
  --retain-until "$(( $(date +%s) + 3600 ))" > "$NK_OK_OUT" 2>&1
NK_OK_RC=$?
assert_eq "$NK_OK_RC" "0" "negctl keep dispatch under real script rc 0"
assert_eq "$(reg_get_state "$NK_OK_STATE_ROOT" "wtf-nk-2")" "retained" "negctl normal-exit GREEN: real script retains at closeout"

# --- 5b. signal exit: TERM after the worktree is armed --------------------------
# The signal rides the allowlisted AGY_FIXTURE_HELPER (the only env channel that survives
# `env -i` into the worker): the stub commits, the helper TERMs the dispatch shell, then
# answers. abort_dispatch -> exit 2 -> EXIT trap -> cleanup -> _wt_reg_closeout, outcome
# "interrupted" (retainable) -> record `retained`. Under the MUTANT the record stays `active`.
SIG_REPO="$TEST_TMP/wtf-sig-repo"; init_wtf_repo "$SIG_REPO"
git -C "$SIG_REPO" config user.email wtf@test; git -C "$SIG_REPO" config user.name wtf
SIG_STATE_ROOT="$TEST_TMP/wtf-sig-state"; mkdir -p "$SIG_STATE_ROOT"
SIG_PIDFILE="$TEST_TMP/wtf-sig-pid"
rm -f "$SIG_PIDFILE"
SIG_HELPER="$TEST_TMP/wtf-sig-helper"
cat > "$SIG_HELPER" <<EOF
#!/usr/bin/env bash
if [ -r "$SIG_PIDFILE" ]; then kill -TERM "\$(cat "$SIG_PIDFILE")" 2>/dev/null || true; fi
"$AGY_FIXTURE_HELPER"
EOF
chmod +x "$SIG_HELPER"
SIG_STUB="$TEST_TMP/wtf-sig-agy"
cat > "$SIG_STUB" <<'SIGSTUB'
#!/usr/bin/env bash
git -c user.email=wtf@test -c user.name=wtf commit -q --allow-empty -m "test: wtf leaf"
"$AGY_FIXTURE_HELPER"
SIGSTUB
chmod +x "$SIG_STUB"
make_agy_stub_versioned "$SIG_STUB"
# The helper must be the AGY_FIXTURE_HELPER the worker sees: dispatch's env -i allowlist carries
# AGY_FIXTURE_HELPER only, so point the suite-level variable at the signalling helper for this case.
SAVED_HELPER="$AGY_FIXTURE_HELPER"; export AGY_FIXTURE_HELPER="$SIG_HELPER"
SIG_OUT="$TEST_TMP/wtf-sig.out"
# The pidfile is written by dispatch_with's OWN launcher subshell (--env), so the pid the
# helper TERMs is the dispatch shell pid (bash exec-optimizes the trailing env command).
dispatch_with "$MUT_DISPATCH" "$SIG_REPO" "wtf-sig-1" "hetero/wtf-sig-1" "$SIG_STATE_ROOT" "$SIG_STUB" \
  --env "$SIG_PIDFILE" > "$SIG_OUT" 2>&1
SIG_RC=$?
export AGY_FIXTURE_HELPER="$SAVED_HELPER"
assert_contains "$(cat "$SIG_OUT")" "signal=TERM" "negctl signal case: dispatch received TERM"
assert_neq "$SIG_RC" "0" "negctl signal-exit dispatch exits non-zero (interrupted)"
SIG_MUT_STATE="$(reg_get_state "$SIG_STATE_ROOT" "wtf-sig-1")"
assert_eq "$SIG_MUT_STATE" "active" "negctl signal-exit RED: mutant leaves the record active (closeout never ran)"
# The real script on the same signal shape retains with the interrupted reason (green side).
SIG_OK_REPO="$TEST_TMP/wtf-sig-ok-repo"; init_wtf_repo "$SIG_OK_REPO"
git -C "$SIG_OK_REPO" config user.email wtf@test; git -C "$SIG_OK_REPO" config user.name wtf
SIG_OK_STATE_ROOT="$TEST_TMP/wtf-sig-ok-state"; mkdir -p "$SIG_OK_STATE_ROOT"
SIG_OK_PIDFILE="$TEST_TMP/wtf-sig-ok-pid"
rm -f "$SIG_OK_PIDFILE"
SIG_OK_HELPER="$TEST_TMP/wtf-sig-ok-helper"
cat > "$SIG_OK_HELPER" <<EOF
#!/usr/bin/env bash
if [ -r "$SIG_OK_PIDFILE" ]; then kill -TERM "\$(cat "$SIG_OK_PIDFILE")" 2>/dev/null || true; fi
"$AGY_FIXTURE_HELPER"
EOF
chmod +x "$SIG_OK_HELPER"
SIG_OK_STUB="$TEST_TMP/wtf-sig-ok-agy"
cat > "$SIG_OK_STUB" <<'SIGOKSTUB'
#!/usr/bin/env bash
git -c user.email=wtf@test -c user.name=wtf commit -q --allow-empty -m "test: wtf leaf"
"$AGY_FIXTURE_HELPER"
SIGOKSTUB
chmod +x "$SIG_OK_STUB"
make_agy_stub_versioned "$SIG_OK_STUB"
SAVED_HELPER="$AGY_FIXTURE_HELPER"; export AGY_FIXTURE_HELPER="$SIG_OK_HELPER"
SIG_OK_OUT="$TEST_TMP/wtf-sig-ok.out"
# Same shape as 5b: dispatch_with's launcher subshell writes the pidfile, so the TERM lands
# on the real dispatch shell, not a dead transient subshell.
dispatch_with "$DISPATCH" "$SIG_OK_REPO" "wtf-sig-2" "hetero/wtf-sig-2" "$SIG_OK_STATE_ROOT" "$SIG_OK_STUB" \
  --env "$SIG_OK_PIDFILE" > "$SIG_OK_OUT" 2>&1
SIG_OK_RC=$?
export AGY_FIXTURE_HELPER="$SAVED_HELPER"
assert_contains "$(cat "$SIG_OK_OUT")" "signal=TERM" "negctl signal-ok case: dispatch received TERM"
assert_neq "$SIG_OK_RC" "0" "negctl signal-ok dispatch exits non-zero (interrupted)"
SIG_OK_REC="$(WT_REGISTRY_STATE="$SIG_OK_STATE_ROOT" bash "$REG" get --id wtf-sig-2 --json)"
assert_eq "$(jget "$SIG_OK_REC" state)" "retained" "negctl signal-exit GREEN: real script retains the interrupted record"
assert_eq "$(jget "$SIG_OK_REC" retain_reason)" "interrupted" "negctl signal-exit GREEN: retain reason is interrupted"

# Round-2 section replacement for hooks/tests/dispatch-wt-finalize.test.sh
# (lines 542-874 of the current file are the flawed draft; replace with this.)
# Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B — grok MUST-FIX 1-4, each with a
# negative control that turns RED when the fix is removed. No fake ps, no PATH
# shim, no signal to a process this suite did not start. pid 99999999 below is
# only ever READ through /proc (never signalled) and is above pid_max, so it can
# never name a real process.

# ============================================================================
# Round-2 shared machinery
# ============================================================================

# reg_all_states <state-root> — "<resource_id>:<state>" per line, sorted.
reg_all_states() {
  local root="$1"
  WT_REGISTRY_STATE="$root" bash "$REG" list --json 2>/dev/null | node -e '
    let s=""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
      let rows; try { rows = JSON.parse(s); } catch { rows = []; }
      const out = (Array.isArray(rows) ? rows : []).map((r) => String(r.resource_id) + ":" + String(r.state)).sort();
      process.stdout.write(out.join("\n"));
    });
  '
}

# wt_instance_sha <worktree-dir> — the --expected-worktree-instance attestation,
# the same shape the reuse rail itself hashes (schema/birthtime/device/inode/path).
wt_instance_sha() {
  node - "$1" <<'NODE'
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
}

# MUT tree for mutant dispatch scripts. dispatch-hetero.sh resolves its libs and every helper
# from $SELF_DIR (its own scripts/ dir), so a mutant placed in <mut-root>/scripts must find the
# real siblings there: case-5's tree shape (top-level dir symlinks + one symlink per scripts/*
# entry, lib/ among them) with ONLY dispatch-hetero.sh replaced by the mutant copy.
MUT2_ROOT="$TEST_TMP/wtf-r2-mut"
mkdir -p "$MUT2_ROOT/scripts"
ln -s "$REPO_ROOT/src" "$MUT2_ROOT/src"
for d in agents bin config docs evals evidence hooks mods platforms profiles project project-config-template references schemas skills tests tools website; do
  [ -e "$MUT2_ROOT/$d" ] || ln -s "$REPO_ROOT/$d" "$MUT2_ROOT/$d"
done
for f in "$REPO_ROOT"/scripts/*; do ln -sfn "$f" "$MUT2_ROOT/scripts/$(basename "$f")"; done
rm -f "$MUT2_ROOT/scripts/dispatch-hetero.sh"

# dispatch_r2 <script> <repo> <run> <branch> <state-root> <agy-bin> <root-run-id>
#   [KEY=VAL env assignments...] [-- dispatch args...]
# dispatch_wtf with the script and the marker root identity as parameters: a red
# side runs the MUTANT script, and a reuse dispatch must present the FIRST
# dispatch's root id (the marker root-identity precondition compares against
# AUTOPILOT_WORKTREE_ROOT_RUN_ID). Env assignments before the `--` marker go to
# `env` (later assignments win); words after it go to dispatch.
dispatch_r2() {
  local script="$1" repo="$2" run="$3" branch="$4" state_root="$5" agy_bin="$6" root="$7"; shift 7
  local -a envs=() dispatch_args=() seen_marker=0
  for a in "$@"; do
    if [ "$a" = "--" ]; then seen_marker=1; continue; fi
    if [ "$seen_marker" -eq 1 ]; then dispatch_args+=("$a"); else envs+=("$a"); fi
  done
  (
    cd "$repo" || exit 98
    env HOME="$HOOK_HOME" \
      AUTOPILOT_DISPATCH_MANIFEST=0 \
      AUTOPILOT_PARENT_RUN_ID="wtf-parent-p0" \
      AUTOPILOT_ROOT_RUN_ID="wtf-root-$run" \
      AUTOPILOT_WORKTREE_ROOT_RUN_ID="$root" \
      AUTOPILOT_DISPATCH_DEPTH=1 \
      AUTOPILOT_WT_REGISTRY_CLI="$REG" \
      WT_REGISTRY_STATE="$state_root" \
      "${envs[@]}" \
      "$script" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
        --branch "$branch" \
        --prompt-file "$PROMPT" \
        --runner agy \
        --agy-bin "$agy_bin" \
        --context-window off \
        --run-id "$run" \
        ${dispatch_args[@]+"${dispatch_args[@]}"}
  )
}

# ============================================================================
# case 6 — pending-record-undone (MUST-FIX 1). The intent dir is pre-created READ-ONLY
# (case 1's proven fixture shape) while the registry create PERSISTS: mktemp cannot
# allocate inside the unwritable dir, the write returns 1 with nothing published, and the
# dispatch continues (rc 0, the registry carries the recovery trace). The pre-existing
# crash-recovery record inside that dir is NEVER deleted (the reconcile's foreign-record
# rm fails on the same EACCES — an unchecked rc, the same shape case 1 relies on), and
# WT_PENDING_RECORD stays empty — the post-marker cleanup
# ([ -n "$WT_PENDING_RECORD" ] && rm -f -- ...) must have nothing to consume.
# ============================================================================
PR6_REPO="$TEST_TMP/wtf-p6-repo"; init_wtf_repo "$PR6_REPO"
git -C "$PR6_REPO" config user.email wtf@test; git -C "$PR6_REPO" config user.name wtf
PR6_STATE="$TEST_TMP/wtf-p6-state"; mkdir -p "$PR6_STATE"
PR6_INTENT="$PR6_REPO/.git/autopilot-worktree-creation"; mkdir -p "$PR6_INTENT"
# A crash-recovery record that predates this dispatch: crash recovery's file, not
# ours. The rail must leave it alone.
PR6_SEED="$PR6_INTENT/wtf-p6-seed.abc123.json"
printf '%s\n' '{"schema":1,"root_run_id":"wtf-root-wtf-p6-seed","run_id":"wtf-p6-seed","loop_id":"wtf-p6-seed","branch":"hetero/wtf-p6-seed","base_sha":"0000000000000000000000000000000000000000","planned_path":"/nonexistent"}' > "$PR6_SEED"
# The write's mktemp cannot allocate inside a read-only dir: the write returns 1 with
# nothing published, and the registry seam (a working fake) persists create.
chmod 555 "$PR6_INTENT"
PR6_OUT="$TEST_TMP/wtf-p6.out"
dispatch_wtf "$PR6_REPO" "wtf-p6-1" "hetero/wtf-p6-1" "" \
  AUTOPILOT_WT_REGISTRY_CLI="$REG" \
  WT_REGISTRY_STATE="$PR6_STATE" > "$PR6_OUT" 2>&1
PR6_RC=$?
chmod 755 "$PR6_INTENT"
if [ "$PR6_RC" != 0 ]; then echo "--- case6 dispatch output unexpectedly failed (first 20 lines) ---" >&2; head -20 "$PR6_OUT" >&2; fi
assert_eq "$PR6_RC" "0" "case6 intent-write failure with persisted create continues (rc 0)"
assert_contains "$(cat "$PR6_OUT")" "intent record not writable" "case6 warned the intent record was not published"
assert_contains "$(cat "$PR6_OUT")" '"status": "committed"' "case6 dispatch committed without the intent record"
# The orphan-add HEAD is a root commit, never an ancestor of develop, so the
# release class cannot prove reclaimability: the closeout retains at the floor.
assert_eq "$(reg_get_state "$PR6_STATE" "wtf-p6-1")" "retained" "case6 registry record closed out at the retained floor"
assert_file_exists "$PR6_SEED" "case6 the pre-existing recovery record was NOT deleted"
PR6_PUBLISHED="$(find "$PR6_INTENT" -name 'wtf-p6-1.*' 2>/dev/null | wc -l)"
assert_eq "$PR6_PUBLISHED" "0" "case6 the failed write published no phantom record (dir held only the seed)"
PR6_REC="$(WT_REGISTRY_STATE="$PR6_STATE" bash "$REG" get --id wtf-p6-1 --json)"
assert_eq "$(jget "$PR6_REC" source)" "dispatch-hetero" "case6 registry create persisted (source dispatch-hetero)"

# case 6 negative control: remove the pending binding (the fix line). The write-FAILS
# fixture cannot show the removal (the lib clears WORKTREE_INTENT_RECORD on every
# failure, so the mutant and the fix agree there). The binding's load-bearing pair is a
# PUBLISHED file: green twin = the real script on a writable intent dir — the write
# publishes and the post-marker cleanup CONSUMES the record (nothing of this run remains
# in the dir); red side = the mutant (binding removed) on the same shape — the published
# record is NEVER consumed and LEAKS in the intent dir. The mutant runs WITH the registry
# seam (same as the green twin, so the two sides differ only in the mutated line): the
# mutant's intent write fails the same way the real script's does, the warning branch
# keeps going, and the mutant — missing the binding — leaves WT_PENDING_RECORD carrying
# whatever an earlier step set. sed_mutant refuses a missed anchor, so a silent no-op
# mutation can never masquerade as a red.
PR6_MUT="$MUT2_ROOT/scripts/dispatch-mut6.sh"
sed_mutant "$DISPATCH" "$PR6_MUT" \
  's@^  WT_PENDING_RECORD="$WORKTREE_INTENT_RECORD"$@  true  # MUTANT: pending binding removed@'
assert_neq "$(grep -c 'MUTANT: pending binding removed' "$PR6_MUT")" "0" "case6 negctl mutant carries the injected marker"
assert_eq "$(grep -c 'WT_PENDING_RECORD="$WORKTREE_INTENT_RECORD"' "$PR6_MUT")" "0" "case6 negctl the real binding line is gone from the mutant"
PR6_OK_REPO="$TEST_TMP/wtf-p6-ok-repo"; init_wtf_repo "$PR6_OK_REPO"
git -C "$PR6_OK_REPO" config user.email wtf@test; git -C "$PR6_OK_REPO" config user.name wtf
PR6_OK_STATE="$TEST_TMP/wtf-p6-ok-state"; mkdir -p "$PR6_OK_STATE"
PR6_OK_INTENT="$PR6_OK_REPO/.git/autopilot-worktree-creation"; mkdir -p "$PR6_OK_INTENT"
PR6_OK_OUT="$TEST_TMP/wtf-p6-ok.out"
dispatch_r2 "$DISPATCH" "$PR6_OK_REPO" "wtf-p6-3" "hetero/wtf-p6-3" "$PR6_OK_STATE" "$STUB_AGY" "wtf-root-wtf-p6-3" \
  > "$PR6_OK_OUT" 2>&1
PR6_OK_RC=$?
if [ "$PR6_OK_RC" != 0 ]; then echo "--- case6 negctl green-twin output (first 20 lines) ---" >&2; head -20 "$PR6_OK_OUT" >&2; fi
assert_eq "$PR6_OK_RC" "0" "case6 negctl green twin (real script) rc 0"
PR6_OK_LEFT="$(find "$PR6_OK_INTENT" -name 'wtf-p6-3.*' 2>/dev/null | wc -l)"
assert_eq "$PR6_OK_LEFT" "0" "case6 negctl GREEN: the real script consumed the published record at the post-marker cleanup"
PR6_MUT_REPO="$TEST_TMP/wtf-p6-mut-repo"; init_wtf_repo "$PR6_MUT_REPO"
git -C "$PR6_MUT_REPO" config user.email wtf@test; git -C "$PR6_MUT_REPO" config user.name wtf
PR6_MUT_STATE="$TEST_TMP/wtf-p6-mut-state"; mkdir -p "$PR6_MUT_STATE"
PR6_MUT_OUT="$TEST_TMP/wtf-p6-mut.out"
dispatch_r2 "$PR6_MUT" "$PR6_MUT_REPO" "wtf-p6-4" "hetero/wtf-p6-4" "$PR6_MUT_STATE" "$STUB_AGY" "wtf-root-wtf-p6-4" \
  > "$PR6_MUT_OUT" 2>&1
PR6_MUT_RC=$?
if [ "$PR6_MUT_RC" != 0 ]; then echo "--- case6 negctl output (first 20 lines) ---" >&2; head -20 "$PR6_MUT_OUT" >&2; fi
assert_eq "$PR6_MUT_RC" "0" "case6 negctl mutant run also continues (the binding removal must not break the dispatch)"
PR6_MUT_LEFT="$(find "$PR6_MUT_REPO/.git/autopilot-worktree-creation" -name 'wtf-p6-4.*' 2>/dev/null | wc -l)"
assert_neq "$PR6_MUT_LEFT" "0" "case6 negctl RED: without the binding the published intent record LEAKS (the post-marker cleanup never consumed it)"

# ============================================================================
# case 7 — recover-path-sentinel (MUST-FIX 2). recover() must read rec.planned_path
# from the {file, rec} wrapper and pass it as closeout's worktree, so a record
# whose registry path differs from the intent's planned path fails closed with
# path_sentinel_mismatch and NEVER mutates the record.
# ============================================================================
RS_REPO="$TEST_TMP/wtf-p7-repo"; init_wtf_repo "$RS_REPO"
git -C "$RS_REPO" config user.email wtf@test; git -C "$RS_REPO" config user.name wtf
RS_STATE="$TEST_TMP/wtf-p7-state"; mkdir -p "$RS_STATE"
RS_INTENT="$RS_REPO/.git/autopilot-worktree-creation"; mkdir -p "$RS_INTENT"
RS_WT="$TEST_TMP/wtf-p7-wt"; mkdir -p "$RS_WT"
RS_OTHER="$TEST_TMP/wtf-p7-elsewhere"   # the registry record's path, deliberately different
# A dead-owner record (pid 99999999 never exists; /proc read only) whose registry
# path differs from the intent's planned_path.
WT_REGISTRY_STATE="$RS_STATE" bash "$REG" create \
  --id "wtf-p7-1" --path "$RS_OTHER" --source test --resource-type worktree \
  --owner-seat "$REG_SEAT" --run-id "wtf-p7-1" --branch-ref "hetero/wtf-p7-1" \
  --integration-ref develop >/dev/null
WT_REGISTRY_STATE="$RS_STATE" bash "$REG" activate \
  --id "wtf-p7-1" --expect-revision 1 --expect-generation 1 \
  --path "$RS_OTHER" --repo "$RS_REPO" --git-common-dir "$RS_REPO/.git" --git-dir "$RS_REPO/.git" \
  --device 1 --inode 1 --branch-ref "hetero/wtf-p7-1" --integration-ref develop \
  --owner-seat "$REG_SEAT" --run-id "wtf-p7-1" --pid 99999999 >/dev/null
printf '{"schema":1,"root_run_id":"wtf-root-wtf-p7-1","run_id":"wtf-p7-1","loop_id":"wtf-p7-1","branch":"hetero/wtf-p7-1","base_sha":"%s","planned_path":"%s"}\n' \
  "$(git -C "$RS_REPO" rev-parse HEAD)" "$RS_WT" > "$RS_INTENT/wtf-p7-1.aaaaaa.json"
RS_REV_BEFORE="$(WT_REGISTRY_STATE="$RS_STATE" bash "$REG" get --id wtf-p7-1 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).revision)))')"
RS_OUT="$(WT_REGISTRY_STATE="$RS_STATE" node "$CLOSEOUT_JS" recover \
  --repo "$RS_REPO" --run "wtf-p7-1" --registry-cli "$REG" --seat "$REG_SEAT" 2>/dev/null)"
assert_eq "$(jget "$RS_OUT" why)" "path_sentinel_mismatch" "case7 recover binds rec.planned_path and the sentinel refuses the mismatch"
assert_eq "$(reg_get_state "$RS_STATE" "wtf-p7-1")" "active" "case7 the mismatched record was NOT mutated by recover"
RS_REV_AFTER="$(WT_REGISTRY_STATE="$RS_STATE" bash "$REG" get --id wtf-p7-1 --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).revision)))')"
assert_eq "$RS_REV_AFTER" "$RS_REV_BEFORE" "case7 the record revision did not move (no mutation at all)"

# case 7 negative control: read planned_path from the WRAPPER again (the old
# shape). planned is then always empty, closeout runs with NO worktree, both
# path-sentinel comparisons are skipped, and the fail class mutates the record —
# the case-7 assertions turn RED.
RS_MUT_JS="$TEST_TMP/wtf-p7-mut-closeout.js"
sed_mutant "$CLOSEOUT_JS" "$RS_MUT_JS" \
  's@^  const planned = .*@  const planned = (intents.find((i) => i.file) || {}).planned_path || "";// MUTANT: wrapper read@'
assert_neq "$(grep -c 'MUTANT: wrapper read' "$RS_MUT_JS")" "0" "case7 negctl mutant carries the injected marker"
# The mutant run mutates the record; give it its OWN copy of the fixture so the
# green side's record stays pristine for any later reader.
RS_MUT_REPO="$TEST_TMP/wtf-p7-mut-repo"; init_wtf_repo "$RS_MUT_REPO"
git -C "$RS_MUT_REPO" config user.email wtf@test; git -C "$RS_MUT_REPO" config user.name wtf
RS_MUT_STATE="$TEST_TMP/wtf-p7-mut-state"; mkdir -p "$RS_MUT_STATE"
RS_MUT_INTENT="$RS_MUT_REPO/.git/autopilot-worktree-creation"; mkdir -p "$RS_MUT_INTENT"
WT_REGISTRY_STATE="$RS_MUT_STATE" bash "$REG" create \
  --id "wtf-p7-2" --path "$RS_OTHER" --source test --resource-type worktree \
  --owner-seat "$REG_SEAT" --run-id "wtf-p7-2" --branch-ref "hetero/wtf-p7-2" \
  --integration-ref develop >/dev/null
WT_REGISTRY_STATE="$RS_MUT_STATE" bash "$REG" activate \
  --id "wtf-p7-2" --expect-revision 1 --expect-generation 1 \
  --path "$RS_OTHER" --repo "$RS_MUT_REPO" --git-common-dir "$RS_MUT_REPO/.git" --git-dir "$RS_MUT_REPO/.git" \
  --device 1 --inode 1 --branch-ref "hetero/wtf-p7-2" --integration-ref develop \
  --owner-seat "$REG_SEAT" --run-id "wtf-p7-2" --pid 99999999 >/dev/null
printf '{"schema":1,"root_run_id":"wtf-root-wtf-p7-2","run_id":"wtf-p7-2","loop_id":"wtf-p7-2","branch":"hetero/wtf-p7-2","base_sha":"%s","planned_path":"%s"}\n' \
  "$(git -C "$RS_MUT_REPO" rev-parse HEAD)" "$RS_WT" > "$RS_MUT_INTENT/wtf-p7-2.aaaaaa.json"
RS_MUT_OUT="$(WT_REGISTRY_STATE="$RS_MUT_STATE" node "$RS_MUT_JS" recover \
  --repo "$RS_MUT_REPO" --run "wtf-p7-2" --registry-cli "$REG" --seat "$REG_SEAT" 2>/dev/null)"
assert_neq "$(jget "$RS_MUT_OUT" why)" "path_sentinel_mismatch" "case7 negctl RED: the wrapper read loses the sentinel (the mutant does not refuse)"
assert_neq "$(reg_get_state "$RS_MUT_STATE" "wtf-p7-2")" "active" "case7 negctl RED: the mutant mutated the record the real lib refuses to touch"

# ============================================================================
# case 8 — release-owner-pid (MUST-FIX 3). activate stored the DISPATCH SHELL pid
# ($$) as the registry owner; the registry release refuses (22) a presented pid
# that differs from the stored owner. The exit closeout must present that pid
# (--owner-pid from _wt_reg_closeout, carried across the setsid detach), never
# its own node child pid. 8a: end-to-end dispatch. 8c: the closeout lib directly.
# ============================================================================
# case 8a — end-to-end pid identity (the observable the fixture CAN see). The fixture's
# argv trace only records CLI invocations (rail → node lib never passes through it), and a
# committed dispatch never reaches `release` (the record's HEAD is not an ancestor of
# develop → integration_unproven → retain), so the release presentation itself is proven
# at the lib level in 8c. What 8a proves: activate stored the DISPATCH SHELL pid as the
# registry owner (the closeout's --owner-pid source), and the record still reached its
# terminal retained state through the real closeout path.
RO8_REPO="$TEST_TMP/wtf-p8-repo"; init_wtf_repo "$RO8_REPO"
git -C "$RO8_REPO" config user.email wtf@test; git -C "$RO8_REPO" config user.name wtf
RO8_STATE="$TEST_TMP/wtf-p8-state"; mkdir -p "$RO8_STATE"
RO8_PIDFILE="$TEST_TMP/wtf-p8-pid"
rm -f "$RO8_PIDFILE"
RO8_OUT="$TEST_TMP/wtf-p8.out"
# dispatch_with's launcher subshell writes $BASHPID to the pidfile and then
# exec-optimizes the trailing `env` command, so the pidfile value IS the dispatch
# shell pid — the same $$ activate records as the registry owner.
dispatch_with "$DISPATCH" "$RO8_REPO" "wtf-p8-1" "hetero/wtf-p8-1" "$RO8_STATE" "$STUB_AGY" \
  --env "$RO8_PIDFILE" --keep-worktree --retain-owner "wtf-root-wtf-p8-1" \
  --retain-reason wtf-p8 --retain-until "$(( $(date +%s) + 3600 ))" > "$RO8_OUT" 2>&1
RO8_RC=$?
assert_eq "$RO8_RC" "0" "case8a dispatch rc 0"
RO8_PID="$(cat "$RO8_PIDFILE" 2>/dev/null || true)"
assert_neq "$RO8_PID" "" "case8a launcher pidfile carries the dispatch shell pid"
RO8_REC="$(WT_REGISTRY_STATE="$RO8_STATE" bash "$REG" get --id wtf-p8-1 --json)"
RO8_REG_PID="$(jget "$RO8_REC" pid)"
assert_eq "$RO8_REG_PID" "$RO8_PID" "case8a the registry record's owner pid IS the dispatch shell pid (activate stored $$)"
assert_neq "$RO8_REG_PID" "$$" "case8a the stored owner pid is not this test shell's pid (the closeout child could not have been it either)"
assert_eq "$(jget "$RO8_REC" state)" "retained" "case8a keep-lease record retained at closeout"
# The retained record must have gone THROUGH finish+retain (a terminal state reached by the
# real closeout, not a fail-open warning): the fake records every legal transition.
RO8_REC_JSON="$(WT_REGISTRY_STATE="$RO8_STATE" bash "$REG" get --id wtf-p8-1 --json)"
assert_eq "$(jget "$RO8_REC_JSON" reason)" "retained" "case8a the record's terminal transition ran (reason retained — the closeout did not fail open)"

# --- 8c: the closeout lib directly. A proven-reclaimable record (HEAD is an
# ancestor of develop, no live pid in the worktree, dead recorded owner) with
# --owner-pid = the stored owner releases; the mutant (pre-fix default
# process.pid) presents the node child pid and the registry refuses 22.
RL_REPO="$TEST_TMP/wtf-p8c-repo"; init_wtf_repo "$RL_REPO"
git -C "$RL_REPO" config user.email wtf@test; git -C "$RL_REPO" config user.name wtf
RL_WT="$TEST_TMP/wtf-p8c-wt"
git -C "$RL_REPO" worktree add -q -b hetero/wtf-p8c-1 "$RL_WT" develop
RL_STATE="$TEST_TMP/wtf-p8c-state"; mkdir -p "$RL_STATE"
rl_prepare() { # <state-root> <id> — create+activate+finish, recorded owner = $$
  local root="$1" id="$2"
  WT_REGISTRY_STATE="$root" bash "$REG" create \
    --id "$id" --path "$RL_WT" --source dispatch-hetero --resource-type worktree \
    --owner-seat "$REG_SEAT" --run-id "$id" --branch-ref "hetero/wtf-p8c-1" \
    --integration-ref develop >/dev/null
  WT_REGISTRY_STATE="$root" bash "$REG" activate \
    --id "$id" --expect-revision 1 --expect-generation 1 \
    --path "$RL_WT" --repo "$RL_REPO" --git-common-dir "$RL_REPO/.git" --git-dir "$RL_REPO/.git" \
    --device 1 --inode 1 --branch-ref "hetero/wtf-p8c-1" --integration-ref develop \
    --owner-seat "$REG_SEAT" --run-id "$id" --pid "$$" >/dev/null
  WT_REGISTRY_STATE="$root" bash "$REG" finish \
    --id "$id" --expect-revision 2 --expect-generation 1 --exit-code 0 --reason "closeout:committed" >/dev/null
}
rl_prepare "$RL_STATE" "wtf-p8c-1"
RL_OUT="$(WT_REGISTRY_STATE="$RL_STATE" node "$CLOSEOUT_JS" closeout \
  --repo "$RL_REPO" --run "wtf-p8c-1" --worktree "$RL_WT" --outcome committed \
  --exit-code 0 --integration-ref develop --registry-cli "$REG" --seat "$REG_SEAT" --owner-pid "$$" 2>/dev/null)"
assert_eq "$(jget "$RL_OUT" action)" "released" "case8c the real lib presents the recorded owner pid and releases"
assert_eq "$(reg_get_state "$RL_STATE" "wtf-p8c-1")" "released" "case8c record released"
# Negative control: the pre-fix ownerPid default (process.pid). Same record shape,
# a second record in the same state root.
RL_MUT_JS="$TEST_TMP/wtf-p8c-mut-closeout.js"
sed_mutant "$CLOSEOUT_JS" "$RL_MUT_JS" \
  's@^  const ownerPid = Number.isInteger(input.ownerPid) \&\& input.ownerPid > 0 ? input.ownerPid : process.pid;$@  const ownerPid = process.pid;  // MUTANT: pre-fix ownerPid default@'
assert_neq "$(grep -c 'MUTANT: pre-fix ownerPid default' "$RL_MUT_JS")" "0" "case8c negctl mutant carries the injected marker"
rl_prepare "$RL_STATE" "wtf-p8c-2"
RL_MUT_OUT="$(WT_REGISTRY_STATE="$RL_STATE" node "$RL_MUT_JS" closeout \
  --repo "$RL_REPO" --run "wtf-p8c-2" --worktree "$RL_WT" --outcome committed \
  --exit-code 0 --integration-ref develop --registry-cli "$REG" --seat "$REG_SEAT" --owner-pid "$$" 2>/dev/null)"
assert_eq "$(jget "$RL_MUT_OUT" why)" "release_failed: rc=22" "case8c negctl RED: presenting the child pid makes release refuse (22)"
assert_neq "$(reg_get_state "$RL_STATE" "wtf-p8c-2")" "released" "case8c negctl RED: the refused release did not release the record"

# ============================================================================
# case 9 — reuse-creating-orphan (MUST-FIX 4). A --reuse-worktree whose run id has
# NO registry record must NOT insert a `creating` row: _wt_reg_record_existing is
# get-only, prints ONE stderr line, and writes nothing when no row exists. The
# worktree stays; the dispatch stays green.
# ============================================================================
RU_REPO="$TEST_TMP/wtf-p9-repo"; init_wtf_repo "$RU_REPO"
git -C "$RU_REPO" config user.email wtf@test; git -C "$RU_REPO" config user.name wtf
RU_STATE="$TEST_TMP/wtf-p9-state"; mkdir -p "$RU_STATE"
# The retention lease must be BYTE-IDENTICAL across the two dispatches (the reuse
# preconditions compare owner/reason-sha/expiry by string equality).
RU_UNTIL="$(( $(date +%s) + 7200 ))"
RU_OUT1="$TEST_TMP/wtf-p9-1.out"
dispatch_r2 "$DISPATCH" "$RU_REPO" "wtf-p9-1" "hetero/wtf-p9-1" "$RU_STATE" "$STUB_AGY" "wtf-root-wtf-p9-1" \
  -- --keep-worktree --retain-owner "wtf-root-wtf-p9-1" --retain-reason wtf-p9 \
     --retain-until "$RU_UNTIL" > "$RU_OUT1" 2>&1
RU_RC1=$?
if [ "$RU_RC1" != 0 ]; then echo "--- case9 first dispatch output (first 25 lines) ---" >&2; head -25 "$RU_OUT1" >&2; fi
assert_eq "$RU_RC1" "0" "case9 first dispatch (prepare) rc 0"
RU_JSON1="$(grep '^{' "$RU_OUT1" | tail -n 1)"
RU_WT="$(jget "$RU_JSON1" worktree)"
RU_COMMIT="$(jget "$RU_JSON1" commit)"
assert_neq "$RU_WT" "" "case9 first dispatch worktree path reported"
assert_neq "$RU_COMMIT" "" "case9 first dispatch commit reported"
assert_eq "$(reg_get_state "$RU_STATE" "wtf-p9-1")" "retained" "case9 prepare record retained"
RU_INSTANCE="$(wt_instance_sha "$RU_WT")"
assert_neq "$RU_INSTANCE" "" "case9 instance attestation computed"
# The reuse dispatch: NEW run id (no registry record for it), the FIRST dispatch's
# root identity, --base = the commit the first dispatch reported (the reuse
# precondition compares worktree HEAD against --base), the SAME retention lease.
# A committing stub for the reuse dispatch: a NEW file so HEAD moves past RU_COMMIT
# (STUB_AGY's wtf-leaf.txt already exists with identical content — re-running it would
# leave nothing to commit and the outcome would be no_op, exit 1).
RU_STUB="$TEST_TMP/wtf-p9-agy"
cat > "$RU_STUB" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "fixture p9" > wtf-p9-leaf2.txt
git add wtf-p9-leaf2.txt
git -c user.email=wtf@test -c user.name=wtf commit -q -m "test: wtf p9 reuse leaf"
"$AGY_FIXTURE_HELPER"
STUB
chmod +x "$RU_STUB"
make_agy_stub_versioned "$RU_STUB"
RU_OUT2="$TEST_TMP/wtf-p9-2.out"
# --base goes AFTER the `--` marker: a dispatch arg, not an `env` assignment (words
# before the marker land in the env array and env tries to exec them → rc 127).
dispatch_r2 "$DISPATCH" "$RU_REPO" "wtf-p9-2" "hetero/wtf-p9-1" "$RU_STATE" "$RU_STUB" "wtf-root-wtf-p9-1" \
  -- --base "$RU_COMMIT" \
     --keep-worktree --reuse-worktree "$RU_WT" \
     --expected-worktree-instance "$RU_INSTANCE" \
     --retain-owner "wtf-root-wtf-p9-1" --retain-reason wtf-p9 \
     --retain-until "$RU_UNTIL" > "$RU_OUT2" 2>&1
RU_RC2=$?
if [ "$RU_RC2" != 0 ]; then echo "--- case9 reuse output (first 25 lines) ---" >&2; head -25 "$RU_OUT2" >&2; fi
assert_eq "$RU_RC2" "0" "case9 reuse dispatch rc 0"
assert_contains "$(cat "$RU_OUT2")" '"worktree_reused": true' "case9 the worktree was reused"
assert_contains "$(cat "$RU_OUT2")" "existing-resource record skipped" "case9 the skip printed exactly one stderr line"
RU_ORPH="$(reg_get_state "$RU_STATE" "wtf-p9-2")"
assert_eq "$RU_ORPH" "" "case9 NO creating row for the new run id (the registry write was skipped)"
RU_ALL="$(reg_all_states "$RU_STATE")"
assert_eq "$RU_ALL" "wtf-p9-1:retained" "case9 the state root carries exactly one record: the prepared run, retained"

# case 9 negative control: restore the create-for-new-id shape (the pre-fix behaviour: a
# `create` for the new run id whose rc-0 branch inserted a `creating` row). The sed command
# must be ONE line (lib.sh __sed_one_command rejects literal newlines in the expression):
# a single `s` command anchored on the skip printf replaces it with the pre-fix create
# block, using & to re-embed the matched line. The mutant's reuse inserts a `creating`
# orphan row nothing will ever activate or fail (_wt_reg_closeout returns immediately when
# WORKTREE_REUSED=1): the RED side.
RU_MUT="$MUT2_ROOT/scripts/dispatch-mut9.sh"
sed_mutant "$DISPATCH" "$RU_MUT" \
  's@^  printf .*existing-resource record skipped.*$@  out="$("$WT_REG_CLI" create --id "$WT_RUN_ID" --path "$WT" --source dispatch-hetero --resource-type worktree --owner-seat "${AUTOPILOT_WT_REGISTRY_SEAT:-}" --run-id "$WT_RUN_ID" --session-id "${CHILD_SESSION_ID:-}" --branch-ref "$BRANCH" --integration-ref "${BASE:-develop}" 2>\&1)" || rc=$?\n  if [ "$rc" -eq 0 ]; then\n    WT_REG_CREATE_OK=1\n    WT_REG_REV=1\n    WT_REG_GEN=1\n    return 0\n  fi\n&@'
assert_neq "$(grep -c 'WT_REG_CREATE_OK=1' "$RU_MUT")" "0" "case9 negctl mutant carries the injected create (marker line present)"
assert_eq "$(grep -c '"\$WT_REG_CLI" create --id' "$RU_MUT")" "1" "case9 negctl the mutant carries exactly one single-line create (the injected record_existing shape; the normal _wt_reg_create call is multi-line and does not match)"
RU_MUT_REPO="$TEST_TMP/wtf-p9-mut-repo"; init_wtf_repo "$RU_MUT_REPO"
git -C "$RU_MUT_REPO" config user.email wtf@test; git -C "$RU_MUT_REPO" config user.name wtf
RU_MUT_STATE="$TEST_TMP/wtf-p9-mut-state"; mkdir -p "$RU_MUT_STATE"
RU_MUT_OUT1="$TEST_TMP/wtf-p9-mut-1.out"
dispatch_r2 "$RU_MUT" "$RU_MUT_REPO" "wtf-p9-m1" "hetero/wtf-p9-m1" "$RU_MUT_STATE" "$STUB_AGY" "wtf-root-wtf-p9-m1" \
  -- --keep-worktree --retain-owner "wtf-root-wtf-p9-m1" --retain-reason wtf-p9-m \
     --retain-until "$RU_UNTIL" > "$RU_MUT_OUT1" 2>&1
RU_MUT_RC1=$?
if [ "$RU_MUT_RC1" != 0 ]; then echo "--- case9 negctl prepare output (first 25 lines) ---" >&2; head -25 "$RU_MUT_OUT1" >&2; fi
assert_eq "$RU_MUT_RC1" "0" "case9 negctl prepare dispatch rc 0"
RU_MUT_JSON1="$(grep '^{' "$RU_MUT_OUT1" | tail -n 1)"
RU_MUT_WT="$(jget "$RU_MUT_JSON1" worktree)"
RU_MUT_COMMIT="$(jget "$RU_MUT_JSON1" commit)"
assert_neq "$RU_MUT_WT" "" "case9 negctl prepare worktree reported"
RU_MUT_INSTANCE="$(wt_instance_sha "$RU_MUT_WT")"
RU_MUT_OUT2="$TEST_TMP/wtf-p9-mut-2.out"
# Same shape as the green side: --base is a dispatch arg (after the `--` marker).
dispatch_r2 "$RU_MUT" "$RU_MUT_REPO" "wtf-p9-m2" "hetero/wtf-p9-m1" "$RU_MUT_STATE" "$RU_STUB" "wtf-root-wtf-p9-m1" \
  -- --base "$RU_MUT_COMMIT" \
     --keep-worktree --reuse-worktree "$RU_MUT_WT" \
     --expected-worktree-instance "$RU_MUT_INSTANCE" \
     --retain-owner "wtf-root-wtf-p9-m1" --retain-reason wtf-p9-m \
     --retain-until "$RU_UNTIL" > "$RU_MUT_OUT2" 2>&1
RU_MUT_RC2=$?
if [ "$RU_MUT_RC2" != 0 ]; then echo "--- case9 negctl reuse output (first 25 lines) ---" >&2; head -25 "$RU_MUT_OUT2" >&2; fi
assert_eq "$RU_MUT_RC2" "0" "case9 negctl reuse dispatch rc 0 (the orphan insert must not break the run)"
RU_MUT_ORPH="$(reg_get_state "$RU_MUT_STATE" "wtf-p9-m2")"
assert_eq "$RU_MUT_ORPH" "creating" "case9 negctl RED: the mutant inserts a creating orphan row nothing will ever close"

finalize_test
