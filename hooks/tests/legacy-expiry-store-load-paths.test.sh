#!/usr/bin/env bash
# BL-0342 — an unmigrated scorecard store must never read as "no qualified seat" without a cause.
#
# A store written before qualification lost its expiry (2026-10-26) is refused by every
# engine-scorecard.js reader until `node scripts/engine-scorecard.js strip-expiry` has run once,
# and the reader's error names that migration. Two load paths used to drop the message:
#   - dispatch-contract.js replaced it with the generic NO-GO reason "engine: failed to read
#     scorecard state", so every seat read as unqualified with no stated cause;
#   - resolve-dispatch-topology.js returned "no seats" and wrote a topology file with every
#     ladder empty, exit 0, stderr empty.
# Both now carry the reader's own refusal line. Admission semantics are untouched: the verdict
# is still NO-GO, and nothing is derived or written from a refused store.
#
# Negative controls (both shown red before the fix, kept as controls here):
#   - a read failure that is NOT the migration refusal keeps the generic reason / the
#     fail-closed empty result with no message;
#   - a migrated copy of the same store reads normally.
. "$(dirname "$0")/lib.sh"

ESC="$REPO_ROOT/scripts/engine-scorecard.js"
DC="$REPO_ROOT/scripts/dispatch-contract.js"
RDT="$REPO_ROOT/scripts/resolve-dispatch-topology.js"
LEG_FIX="$REPO_ROOT/hooks/tests/fixtures/legacy-expiry-store"
REMEDIATION="run once: node scripts/engine-scorecard.js strip-expiry"

# node is not in /usr/bin on every host and dispatch-contract.js spawns `node` from PATH.
export PATH="$(dirname "$(command -v node)"):$PATH"
export HOME="$HOOK_HOME"
export AUTOPILOT_KIMI_BROKER_SOCK="$TEST_TMP/no-kimi.sock" AUTOPILOT_CURSOR_BROKER_SOCK="$TEST_TMP/no-cursor.sock"

plant_legacy() { # <dir>
  mkdir -p "$1/sc" "$1/cap"
  cp "$LEG_FIX/scorecard.jsonl" "$1/sc/"
  cp "$LEG_FIX/qualification-evidence.jsonl" "$LEG_FIX/pins.jsonl" "$LEG_FIX/strikes.jsonl" "$1/cap/"
}

# ── mini repo + contract for dispatch-contract.js (shape copied from dispatch-contract.test.sh) ──
MINI_REPO="$TEST_TMP/mini_repo"
mkdir -p "$MINI_REPO/specs/feat" "$MINI_REPO/src" "$MINI_REPO/tools" "$MINI_REPO/.claude"
(
  cd "$MINI_REPO" || exit 1
  git init -q
  echo A > initial.txt
  git add -A
  git commit -qm "Commit A"
)
DEP_SHA="$(git -C "$MINI_REPO" rev-parse HEAD)"
printf '## Overview\ncore\n\n## API\n- funcA()\n' > "$MINI_REPO/specs/feat/core.md"
printf 'package main\n' > "$MINI_REPO/src/main.go"
printf 'package main\n' > "$MINI_REPO/src/util.go"
printf '#!/bin/sh\nexit 1\n' > "$MINI_REPO/tools/red.sh"
printf '#!/bin/sh\nexit 0\n' > "$MINI_REPO/tools/runner.sh"
chmod +x "$MINI_REPO/tools/red.sh" "$MINI_REPO/tools/runner.sh"
printf '# Review Loop Config\n- implementer_effort: high\n- implementer_engine: gpt-5.3-codex-spark\n- implementer_runner: codex\n- plan_review: off\n- hetero_review: off\n- consult_dispatch: off\n- discuss_dispatch: off\n' > "$MINI_REPO/.claude/review-loop-config.md"
(
  cd "$MINI_REPO" || exit 1
  git add -A
  git commit -qm "Commit B"
)
BASE_SHA="$(git -C "$MINI_REPO" rev-parse HEAD)"

CONTRACT="$TEST_TMP/contract.json"
cat > "$CONTRACT" <<EOF
{
  "schema": 1,
  "unit_id": "feat-core-impl",
  "role": "implementer",
  "goal": "Implement core API",
  "spec": {"path": "specs/feat/core.md", "section": "API"},
  "base_sha": "$BASE_SHA",
  "depends_on": ["$DEP_SHA"],
  "scope": {"allow_paths": ["src/"], "deny_paths": ["vendor/"], "max_files": 10, "max_diff_lines": 100},
  "go": {"required_paths": ["src/main.go", "src/util.go"], "required_engine_role": "implementer", "required_red_command": ["tools/red.sh"]},
  "no_go": {"on_missing_spec": "stop", "on_dirty_base": "stop", "on_unknown_engine": "stop", "on_quota_unavailable": "stop", "on_scope_violation": "stop", "on_budget_exceeded": "stop", "on_clarification_needed": "stop", "forbidden_actions": ["push", "merge", "network", "dependency-change"]},
  "output": {"kind": "diff", "paths": ["src/"]},
  "acceptance": [{"argv": ["tools/runner.sh"], "exit": 0}],
  "budget": {"wall_seconds": 60, "max_attempts": 1, "max_context_files": 5}
}
EOF

# run_contract <store_dir> -> JSON at $TEST_TMP/dc.out, stderr: stderr, exit code in $RC.
# Node must run in THIS shell, not inside $( ): an RC assigned inside a command
# substitution dies with the forked subshell (bash 5.3.9 verified), so the JSON
# goes to a file the caller reads back (same shape as run_topology below).
run_contract() {
  local store="$1"
  RC=0
  env ENGINE_SCORECARD_DIR="$store/sc" ENGINE_CAPABILITY_DIR="$store/cap" \
    node "$DC" check --contract "$CONTRACT" --repo "$MINI_REPO" --json \
    >"$TEST_TMP/dc.out" 2>"$TEST_TMP/dc.err" || RC=$?
}

reasons_of() { # <json>
  printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.reasons||[]).join(" | "))})'
}

# run_topology <store_dir> <out_file> -> exit code in $RC; stderr in $TEST_TMP/rdt.err
run_topology() {
  local store="$1" out="$2"
  RC=0
  env ENGINE_SCORECARD_DIR="$store/sc" ENGINE_CAPABILITY_DIR="$store/cap" \
    node "$RDT" --out "$out" >"$TEST_TMP/rdt.out" 2>"$TEST_TMP/rdt.err" || RC=$?
}

# ── 0. the reader itself: the refusal names the migration (the signal both load paths carry) ──
LEG="$TEST_TMP/legacy"
plant_legacy "$LEG"
RC=0
env ENGINE_SCORECARD_DIR="$LEG/sc" ENGINE_CAPABILITY_DIR="$LEG/cap" \
  node "$ESC" current --role reviewer >"$TEST_TMP/esc.out" 2>"$TEST_TMP/esc.err" || RC=$?
assert_neq "$RC" "0" "reader: an unmigrated store is refused (non-zero exit)"
assert_contains "$(cat "$TEST_TMP/esc.err")" "$REMEDIATION" "reader: the refusal names the one-line migration"

# ── 1. dispatch-contract.js: the NO-GO reason carries the refusal (was: generic reason only) ──
run_contract "$LEG"
OUT="$(cat "$TEST_TMP/dc.out")"
assert_exit_code "$RC" "3" "contract: an unmigrated store still NO-GOs (exit 3)"
assert_contains "$OUT" '"verdict":"NO-GO"' "contract: verdict unchanged (NO-GO)"
assert_contains "$(reasons_of "$OUT")" "$REMEDIATION" "contract: the NO-GO reason names the strip-expiry migration"

# ── 2. control: a read failure that is NOT the migration refusal keeps the generic reason ──
BROKEN="$TEST_TMP/broken"
mkdir -p "$BROKEN/sc/scorecard.jsonl" "$BROKEN/cap"
run_contract "$BROKEN"
OUT="$(cat "$TEST_TMP/dc.out")"
assert_exit_code "$RC" "3" "contract control: a non-migration read failure still NO-GOs (exit 3)"
assert_eq "$(reasons_of "$OUT")" "engine: failed to read scorecard state" \
  "contract control: a non-migration read failure keeps the generic reason, unquoted"
assert_not_contains "$OUT" "strip-expiry" "contract control: no migration is named for an unrelated failure"

# ── 3. control: the migrated store reads normally ──
MIG="$TEST_TMP/migrated"
plant_legacy "$MIG"
env ENGINE_SCORECARD_DIR="$MIG/sc" ENGINE_CAPABILITY_DIR="$MIG/cap" \
  node "$ESC" strip-expiry >"$TEST_TMP/mig.out" 2>&1
assert_eq "$?" "0" "migrate: strip-expiry succeeds on the fixture copy"
run_contract "$MIG"
OUT="$(cat "$TEST_TMP/dc.out")"
assert_not_contains "$OUT" "failed to read scorecard state" "contract control: the migrated store is read"
assert_not_contains "$OUT" "strip-expiry" "contract control: the migrated store names no migration"

# ── 4. resolve-dispatch-topology.js: refuses instead of writing empty ladders (was: exit 0, stderr empty) ──
PRIOR="$TEST_TMP/topology.json"
printf '{"implementer_ladder":[],"generated_at":"prior"}\n' > "$PRIOR"
PRIOR_SHA="$(sha256sum "$PRIOR" | awk '{print $1}')"
run_topology "$LEG" "$PRIOR"
assert_exit_code "$RC" "1" "topology: an unmigrated store is refused (exit 1, was 0)"
assert_contains "$(cat "$TEST_TMP/rdt.err")" "$REMEDIATION" "topology: the refusal names the strip-expiry migration"
assert_eq "$(sha256sum "$PRIOR" | awk '{print $1}')" "$PRIOR_SHA" \
  "topology: the existing topology file is left byte-identical"
assert_eq "$(wc -c < "$TEST_TMP/rdt.out" | tr -d ' ')" "0" "topology: nothing is printed as a derived topology"

# ── 5. control: a non-migration read failure keeps the fail-closed empty result, no message ──
BROKEN_TOPO="$TEST_TMP/broken-topology.json"
run_topology "$BROKEN" "$BROKEN_TOPO"
assert_exit_code "$RC" "0" "topology control: a non-migration read failure still exits 0"
assert_eq "$(wc -c < "$TEST_TMP/rdt.err" | tr -d ' ')" "0" "topology control: a non-migration read failure prints nothing"
assert_file_exists "$BROKEN_TOPO" "topology control: a non-migration read failure still writes the file"

# ── 6. control: the migrated store derives normally ──
MIG_TOPO="$TEST_TMP/migrated-topology.json"
run_topology "$MIG" "$MIG_TOPO"
assert_exit_code "$RC" "0" "topology control: the migrated store derives (exit 0)"
assert_eq "$(wc -c < "$TEST_TMP/rdt.err" | tr -d ' ')" "0" "topology control: the migrated store prints no refusal"
assert_file_exists "$MIG_TOPO" "topology control: the migrated store writes the file"

finalize_test
