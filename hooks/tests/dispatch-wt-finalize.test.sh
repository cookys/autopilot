#!/usr/bin/env bash
# dispatch-wt-finalize.test.sh — contract-shape skeleton for the H09 finalizer / H01 registry
# fixtures (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B).
#
# Scope of THIS round: verify the shape of the FAKE CLIs themselves (hooks/tests/fixtures/
# fake-wt-finalize.sh, fake-wt-registry.sh) against the H01/H09 contract — version/capability
# probe, --mode defaulting to dry-run, unknown resource-id -> 64, --force refused -> 64, the
# argv trace landing in $FAKE_WT_LOG, and the registry's 0/64 codes.
#
# The real A01/A02 rail exits are NOT tested here: the hangar CLIs are not merged yet, so those
# cases are listed as SKIP (never fake-green) and will turn into real assertions once H01/H09
# land and dispatch-hetero.sh is wired. No real rail is invoked in this suite.
. "$(dirname "$0")/lib.sh"

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"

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

# --- H01 registry: version + a managed op + refusal codes --------------------------
gout="$(bash "$REG" version)"; grc=$?
assert_eq "$grc" "0" "registry version rc"
assert_eq "$(jget "$gout" registry_schema)" "1" "registry schema is 1"

fout="$(bash "$REG" finish --run r1)"; frc=$?
assert_eq "$frc" "0" "registry managed op rc"
assert_contains "$fout" '"ok":true' "registry op reports ok"

bash "$REG" frobnicate >/dev/null 2>&1
assert_eq "$?" "64" "registry unknown subcommand exits 64"
bash "$REG" >/dev/null 2>&1
assert_eq "$?" "64" "registry no-args exits 64"

# registry argv trace too
assert_contains "$(cat "$FAKE_WT_LOG")" "fake-wt-registry" "trace tagged with registry"

# --- A01 / A02 real rail exits: SKIP until H01/H09 merge ---------------------------
# These are the exit cases the brief names; each becomes a real assertion once
# dispatch-hetero.sh calls the (merged) hangar CLIs. Listed as SKIP, not fake-green.
skip_case() {
  printf 'SKIP [dispatch-wt-finalize] A01/A02 %s — waiting for H01/H09 merge (wt-registry.sh / wt-finalize.sh not yet in hangar)\n' "$1"
}
skip_case "A01 default parent: create/activate on <main>/.claude/worktrees"
skip_case "A01 custom parent: create/activate under --worktree-parent"
skip_case "A01 seat parent: create/activate on the per-user local-runner parent"
skip_case "A01 /tmp parent: create/activate on the bwrap XDG_RUNTIME_DIR/TMPDIR fallback"
skip_case "A01 detached child: parent pre-exit transfer, child keeps using the worktree"
skip_case "A02 verify_timeout exit: original rc 0 kept, worktree retained"
skip_case "A02 dirty exit: retained, no archive / no remove"
skip_case "A02 no-op exit: retained, no commit"
skip_case "A02 boundary (main_checkout_mutated): retained"
skip_case "A02 explicit keep lease: retain-until honored, not shortened"
skip_case "A02 detach forced keep: child reaps, parent does not"
skip_case "A02 TERM/INT/HUP signal: retained, original signal preserved"
skip_case "A02 repeated closeout: idempotent, no double remove / reset TTL"
skip_case "A02 version incompatibility: 64 disables caller apply, original resource kept"

finalize_test
