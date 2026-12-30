#!/usr/bin/env bash
# dispatch-hetero-worktree-wait.test.sh — static assertions for Fleet-Task
# 01MB2027D4XTGG62VAS8WZ1RAM (fix4):
#   Major 2: once an ACTIVE digest holder has been confirmed, a failed
#     `fleet lock list` query must NOT degrade to "continuing without the
#     digest lock"; it retries until _digest_deadline and exits 75 naming
#     _digest_last_holder with reason:"digest_lock_held". Only a first
#     acquire failure with no confirmed holder may degrade.
#   Major 3: a `git worktree add -b` "already exists" failure re-judges via
#     the shared _wt_rejudge_existing_branch on first probe AND after the
#     AUTOPILOT_WORKTREE_WAIT wait; a free ref attaches without -b.
# These are static (the live paths need a racing fleet/git peer); the
# behaviour suites are dispatch-hetero-digest-lock.test.sh and the
# reuse-branch suites.
. "$(dirname "$0")/lib.sh"
SRC="$REPO_ROOT/scripts/dispatch-hetero.sh"
MIRROR="$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"

bash -n "$SRC" || fail "scripts/dispatch-hetero.sh: bash -n failed"
bash -n "$MIRROR" || fail "platforms/codex/plugin/scripts/dispatch-hetero.sh: bash -n failed"
cmp -s "$SRC" "$MIRROR" || fail "mirrored dispatch-hetero.sh copies differ"

node - "$SRC" <<'NODE' || fail "static assertions for Major 2 / Major 3 failed"
const fs = require("fs");
const src = fs.readFileSync(process.argv[2], "utf8");
const fail = (m) => { console.error("FAIL: " + m); process.exit(1); };
const count = (re) => (src.match(re) || []).length;

// ---- Major 2 ---------------------------------------------------------------
if (!src.includes("_digest_confirmed=0")) fail("Major 2: _digest_confirmed state missing");
if (!src.includes("_digest_deadline=")) fail("Major 2: _digest_deadline missing");
if (!src.includes("_digest_last_holder=")) fail("Major 2: _digest_last_holder missing");
if (!src.includes('"reason":"digest_lock_held"')) fail("Major 2: digest_lock_held reason missing");
// The degrade line must be guarded by the unconfirmed check: the confirmed
// branch falls through to the deadline wait instead of breaking out.
const degrade = 'echo "digest-lock: fleet lock answer unusable; continuing without the digest lock" >&2';
const di = src.indexOf(degrade);
if (di < 0) fail("Major 2: degrade line missing");
const guard = src.lastIndexOf('elif [ "$_digest_confirmed" -ne 1 ]; then', di);
if (guard < 0 || di - guard > 400) fail("Major 2: degrade line is not inside the _digest_confirmed guard");
// After the degrade guard, the confirmed path must wait on the deadline.
const after = src.slice(di, di + 900);
if (!after.includes("_digest_deadline") || !after.includes("exit 75")) fail("Major 2: confirmed path does not wait to deadline then exit 75");
if (!after.includes("_digest_last_holder")) fail("Major 2: timeout exit does not name _digest_last_holder");

// ---- Major 3 ---------------------------------------------------------------
if (!src.includes("_wt_rejudge_existing_branch()")) fail("Major 3: shared re-judge helper missing");
const helper = src.slice(src.indexOf("_wt_rejudge_existing_branch()"), src.indexOf("_wt_lock_fail()"));
if (!helper.includes("git show-ref --verify --quiet")) fail("Major 3: helper does not check ref existence");
if (!helper.includes("git worktree list --porcelain")) fail("Major 3: helper does not list worktrees");
if (!helper.includes("branch refs/heads/$1")) fail("Major 3: helper does not match the branch line");
if (count(/_wt_rejudge_existing_branch "\$BRANCH"/g) < 2) fail("Major 3: re-judge not shared between first probe and post-wait re-probe");
if (!src.includes("AUTOPILOT_WORKTREE_WAIT")) fail("Major 3: AUTOPILOT_WORKTREE_WAIT wait missing");
if (!src.includes('_wt_add_existing_branch()')) fail("Major 3: no-b attach helper missing");
const attach = src.slice(src.indexOf("_wt_add_existing_branch()"), src.indexOf("_wt_lock_fail()"));
if (!/worktree add --quiet "\$\{SPARSE_ADD_ARGS\[@\]\}" "\$WT" "\$1"/.test(attach)) fail("Major 3: attach helper does not add without -b");
if (attach.includes(" -b ")) fail("Major 3: attach helper must not use -b");
console.log("static assertions for Major 2 / Major 3 ok");
NODE

printf 'PASS dispatch-hetero-worktree-wait\n'
finalize_test
