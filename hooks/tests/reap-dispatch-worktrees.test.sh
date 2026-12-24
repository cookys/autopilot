# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
. "$(dirname "$0")/lib.sh"
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send the reaper's records into the live runtime log. Point it at the
# test's own temp dir (same pattern as advisory-relay.test.sh).
export XDG_RUNTIME_DIR="$TEST_TMP/xdg-runtime"
mkdir -p "$XDG_RUNTIME_DIR"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0
export GIT_CONFIG_GLOBAL="$TEST_TMP/gitconfig"
git config --global protocol.file.allow always
git config --global user.name wlb
git config --global user.email wlb@test

CONTROLLER="$REPO_ROOT/scripts/reap-dispatch-worktrees.sh"
PROC_BENIGN="$TEST_TMP/proc-benign"
mkdir -p "$PROC_BENIGN/1"
printf 'node\0benign\0' > "$PROC_BENIGN/1/cmdline"
ln -s / "$PROC_BENIGN/1/cwd"
# A real /proc/<pid>/mountinfo always exists and is world-readable; the
# safe-delete mount checks read <procRoot>/self/mountinfo (this process's
# own mount view) and stay unknown — keep everything — when it is missing.
# The fake proc root therefore carries the same benign one-row root mount
# scripts/lib/safe-delete.test.js uses: mount point `/`, never at or under
# a test target.
write_self_mountinfo() { # <proc-root>
  mkdir -p "$1/self"
  printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n' > "$1/self/mountinfo"
}
write_self_mountinfo "$PROC_BENIGN"
REPO="$TEST_TMP/repo"
ROOT_ID="wlb-p2-root"

add_origin_merged() { # <repo>: local bare origin with develop pushed
  local r="$1"
  local bare="${r}.origin.git"
  git init -q --bare "$bare"
  git -C "$bare" symbolic-ref HEAD refs/heads/develop
  git -C "$r" remote add origin "$bare"
  git -C "$r" -c protocol.file.allow=always push -q -u origin develop
}

mkdir -p "$REPO"
git -C "$REPO" init -q -b develop
git -C "$REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "fixture base"
BASE="$(git -C "$REPO" rev-parse HEAD)"
add_origin_merged "$REPO"
COMMON="$(git -C "$REPO" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" >> "$COMMON/info/exclude"

add_worktree() {
  local label="$1" branch="$2"
  WT="$TEST_TMP/$label"
  git -C "$REPO" worktree add -q -b "$branch" "$WT" develop
}

write_marker() {
  local path="$1" branch="$2" run_id="$3"
  {
    printf 'created_at=%s\n' "$(date +%s)"
    printf 'branch=%s\n' "$branch"
    printf 'base_sha=%s\n' "$BASE"
    printf 'run_id=%s\n' "$run_id"
    printf 'root_run_id=%s\n' "$ROOT_ID"
    printf 'loop_id=%s\n' "p2-loop"
    printf 'schema=2\n'
  } > "$path/.autopilot-worktree"
  : > "$path/.autopilot-worktree.lock"
}

add_worktree clean "hetero/p2-custom-clean"
CLEAN_WT="$WT"
write_marker "$CLEAN_WT" "hetero/p2-custom-clean" "p2-clean"
CLEAN_TIP="$(git -C "$CLEAN_WT" rev-parse HEAD)"

add_worktree race "wlb/p2-race"
RACE_WT="$WT"
write_marker "$RACE_WT" "wlb/p2-race" "p2-race"

add_worktree marker-race "wlb/p2-marker-race"
MARKER_RACE_WT="$WT"
write_marker "$MARKER_RACE_WT" "wlb/p2-marker-race" "p2-marker-race"

add_worktree lock-race "wlb/p2-lock-race"
LOCK_RACE_WT="$WT"
write_marker "$LOCK_RACE_WT" "wlb/p2-lock-race" "p2-lock-race"

add_worktree dirty "wlb/p2-dirty"
DIRTY_WT="$WT"
write_marker "$DIRTY_WT" "wlb/p2-dirty" "p2-dirty"
printf '%s\n' "preserve" > "$DIRTY_WT/dirty.txt"

add_worktree live "wlb/p2-live"
LIVE_WT="$WT"
write_marker "$LIVE_WT" "wlb/p2-live" "p2-live"
exec {live_fd}>>"$LIVE_WT/.autopilot-worktree.lock"
flock -x "$live_fd"

add_worktree unsupported "wlb/p2-unsupported"
UNSUPPORTED_WT="$WT"
write_marker "$UNSUPPORTED_WT" "wlb/p2-unsupported" "p2-unsupported"
LOCK_TARGET="$TEST_TMP/unsupported-target"
: > "$LOCK_TARGET"
rm -f "$UNSUPPORTED_WT/.autopilot-worktree.lock"
ln -s "$LOCK_TARGET" "$UNSUPPORTED_WT/.autopilot-worktree.lock"

add_worktree mismatch "wlb/p2-mismatch"
MISMATCH_WT="$WT"
write_marker "$MISMATCH_WT" "wlb/not-checked-out" "p2-mismatch"

add_worktree legacy "wlb/p2-legacy"
LEGACY_WT="$WT"
printf 'created_at=%s\nbranch=%s\nschema=1\n' \
  "$(date +%s)" "wlb/p2-legacy" > "$LEGACY_WT/.autopilot-worktree"
: > "$LEGACY_WT/.autopilot-worktree.lock"

add_worktree marker-symlink "wlb/p2-marker-symlink"
MARKER_SYMLINK_WT="$WT"
MARKER_TARGET="$TEST_TMP/marker-target"
printf 'created_at=%s\nbranch=%s\nschema=1\n' \
  "$(date +%s)" "wlb/p2-marker-symlink" > "$MARKER_TARGET"
ln -s "$MARKER_TARGET" "$MARKER_SYMLINK_WT/.autopilot-worktree"
: > "$MARKER_SYMLINK_WT/.autopilot-worktree.lock"

PENDING_DIR="$COMMON/autopilot-worktree-creation"
mkdir -p "$PENDING_DIR"
PENDING_RECORD="$PENDING_DIR/p2-pending.json"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"p2-pending","loop_id":"p2-loop","branch":"wlb/p2-pending","base_sha":"%s","planned_path":"%s"}\n' \
  "$ROOT_ID" "$BASE" "$TEST_TMP/pending-path" > "$PENDING_RECORD"
printf '%s\n' '{"schema":' > "$PENDING_DIR/malformed.json"

SCAN_OUT="$TEST_TMP/scan.json"
"$CONTROLLER" scan --repo "$REPO" --root-run-id "$ROOT_ID" > "$SCAN_OUT"
SCAN_RC=$?
assert_exit_code "$SCAN_RC" "0" "scan succeeds"
node - "$SCAN_OUT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.command !== "scan") process.exit(1);
if (value.owned_worktree_count !== 8) process.exit(2);
if (value.clean_dead.length !== 4) process.exit(3);
if (value.dirty.length !== 1) process.exit(4);
if (value.live.length !== 1) process.exit(5);
if (value.lock_unsupported.length !== 1) process.exit(6);
if (!value.malformed.some(x => x.reason === "ownership_identity_mismatch")) process.exit(7);
if (!value.malformed.some(x => x.reason === "invalid_pending_record")) process.exit(10);
if (!value.malformed.some(x => x.path.endsWith("/marker-symlink"))) process.exit(11);
if (value.legacy.length !== 1) process.exit(8);
if (value.pending_creation.length !== 1) process.exit(9);
NODE
assert_exit_code "$?" "0" "scan reports every owned and preserved state exactly"

CHECK_OUT="$TEST_TMP/check.json"
"$CONTROLLER" check --repo "$REPO" --root-run-id "$ROOT_ID" > "$CHECK_OUT"
CHECK_RC=$?
assert_exit_code "$CHECK_RC" "1" "check fails while exact owned worktrees remain"

"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$REPO" --root-run-id "$ROOT_ID" > /dev/null 2>&1
assert_exit_code "$?" "2" "reap requires explicit --yes"

REAP_OUT="$TEST_TMP/reap.json"
AUTOPILOT_TEST_WORKTREE_REAP_RACE_PATH="$RACE_WT" \
AUTOPILOT_TEST_WORKTREE_REAP_LOCK_RACE_PATH="$LOCK_RACE_WT" \
AUTOPILOT_TEST_WORKTREE_REAP_MARKER_RACE_PATH="$MARKER_RACE_WT" \
AUTOPILOT_TEST_MODE=1 \
  "$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$REPO" --root-run-id "$ROOT_ID" --yes > "$REAP_OUT"
REAP_RC=$?
assert_exit_code "$REAP_RC" "0" "reap completes with preserve-first result"
node - "$REAP_OUT" "$CLEAN_WT" "$RACE_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.command !== "reap") process.exit(1);
if (value.reaped.length !== 1 || value.reaped[0].path !== process.argv[3]) process.exit(2);
if (value.raced.length !== 3) process.exit(3);
if (!value.raced.some(x => x.path === process.argv[4] && x.reason === "cleanliness_changed")) process.exit(4);
if (!value.raced.some(x => x.reason === "lifetime_lock_changed")) process.exit(5);
if (!value.raced.some(x => x.reason === "marker_changed")) process.exit(8);
if (value.owned_worktree_count !== 7) process.exit(6);
if (value.branch_inventory.length !== 1
    || value.branch_inventory[0].branch !== "hetero/p2-custom-clean") process.exit(7);
if (value.branch_inventory_records.length !== 1
    || value.branch_inventory_records[0].branch !== "hetero/p2-custom-clean") process.exit(9);
const record = JSON.parse(fs.readFileSync(value.branch_inventory_records[0].record, "utf8"));
if (record.tip !== value.branch_inventory[0].tip
    || record.branch !== "hetero/p2-custom-clean") process.exit(10);
NODE
assert_exit_code "$?" "0" "reap durably journals exact branch inventory before removal"

assert_file_absent "$CLEAN_WT/.git" "dead clean exact worktree is removed"
assert_eq "$(
  git -C "$REPO" rev-parse --verify --quiet refs/heads/hetero/p2-custom-clean
)" "$CLEAN_TIP" "reap preserves the exact custom branch tip"
assert_file_exists "$RACE_WT/.git" "compare/remove race preserves worktree"
assert_file_exists "$MARKER_RACE_WT/.git" "marker-byte race preserves worktree"
assert_file_exists "$LOCK_RACE_WT/.git" "lifetime-lock inode race preserves worktree"
assert_file_exists "$DIRTY_WT/.git" "dirty worktree survives"
assert_file_exists "$LIVE_WT/.git" "live worktree survives"
assert_file_exists "$UNSUPPORTED_WT/.git" "lock-unsupported worktree survives"
assert_file_exists "$MISMATCH_WT/.git" "identity-mismatched worktree survives"
assert_file_exists "$LEGACY_WT/.git" "legacy worktree survives"
assert_file_exists "$MARKER_SYMLINK_WT/.git" "symlink marker worktree survives"

PENDING_ONLY_REPO="$TEST_TMP/pending-only-repo"
mkdir -p "$PENDING_ONLY_REPO"
git -C "$PENDING_ONLY_REPO" init -q -b develop
git -C "$PENDING_ONLY_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "pending-only fixture"
PENDING_ONLY_COMMON="$(
  git -C "$PENDING_ONLY_REPO" rev-parse --path-format=absolute --git-common-dir
)"
mkdir -p "$PENDING_ONLY_COMMON/autopilot-worktree-creation"
printf \
  '{"schema":1,"root_run_id":"%s","run_id":"pending-only","loop_id":"p2-loop","branch":"wlb/pending-only","base_sha":"%s","planned_path":"%s"}\n' \
  "$ROOT_ID" "$(git -C "$PENDING_ONLY_REPO" rev-parse HEAD)" "$TEST_TMP/pending-only-path" \
  > "$PENDING_ONLY_COMMON/autopilot-worktree-creation/pending-only.json"
"$CONTROLLER" check --repo "$PENDING_ONLY_REPO" --root-run-id "$ROOT_ID" \
  > "$TEST_TMP/pending-only-check.json"
assert_exit_code "$?" "1" "check fails while exact same-root pending creation remains"
node - "$TEST_TMP/pending-only-check.json" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.owned_worktree_count !== 0 || value.unresolved_pending_count !== 1) process.exit(1);
NODE
assert_exit_code "$?" "0" "pending-only failure reports its blocker count explicitly"

LINKED_REPO="$TEST_TMP/linked-repo"
mkdir -p "$LINKED_REPO"
git -C "$LINKED_REPO" init -q -b develop
git -C "$LINKED_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "linked fixture"
add_origin_merged "$LINKED_REPO"
mkdir -p "$LINKED_REPO/.git/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$LINKED_REPO/.git/info/exclude"
LINKED_WT="$TEST_TMP/"$'linked\nowned'
git -C "$LINKED_REPO" worktree add -q -b "wlb/p2-linked-owned" "$LINKED_WT" develop
LINKED_BASE="$(git -C "$LINKED_WT" rev-parse HEAD)"
{
  printf 'created_at=%s\n' "$(date +%s)"
  printf 'branch=%s\n' "wlb/p2-linked-owned"
  printf 'base_sha=%s\n' "$LINKED_BASE"
  printf 'run_id=%s\n' "p2-linked-owned"
  printf 'root_run_id=%s\n' "$ROOT_ID"
  printf 'loop_id=%s\n' "p2-loop"
  printf 'schema=2\n'
} > "$LINKED_WT/.autopilot-worktree"
: > "$LINKED_WT/.autopilot-worktree.lock"
"$CONTROLLER" check --repo "$LINKED_WT" --root-run-id "$ROOT_ID" \
  > "$TEST_TMP/linked-root-check.json"
assert_exit_code "$?" "1" "linked-worktree repo input cannot hide its own owned entry"
node - "$TEST_TMP/linked-root-check.json" "$LINKED_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.owned_worktree_count !== 1 || value.owned[0].path !== process.argv[3]) process.exit(1);
NODE
assert_exit_code "$?" "0" "NUL porcelain preserves an exact control-character path"
"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$LINKED_REPO" --root-run-id "$ROOT_ID" --yes \
  > "$TEST_TMP/linked-root-reap.json"
assert_exit_code "$?" "0" "newline worktree path is journaled and reaped"
node - "$TEST_TMP/linked-root-reap.json" "$LINKED_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.reaped[0].path !== process.argv[3]
    || value.journal_branch_inventory[0].branch !== "wlb/p2-linked-owned") process.exit(1);
NODE
assert_exit_code "$?" "0" "newline path journal remains valid canonical JSON"

EMPTY_REPO="$TEST_TMP/empty-repo"
mkdir -p "$EMPTY_REPO"
git -C "$EMPTY_REPO" init -q -b develop
git -C "$EMPTY_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "empty fixture"
"$CONTROLLER" check --repo "$EMPTY_REPO" --root-run-id "$ROOT_ID" \
  > "$TEST_TMP/empty-check.json"
assert_exit_code "$?" "0" "check succeeds when exact owned worktree count is zero"

TORN_REPO="$TEST_TMP/torn-registry-repo"
TORN_WT="$TEST_TMP/torn-registry-worktree"
TORN_ROOT="wlb-p2-torn-root"
mkdir -p "$TORN_REPO"
git -C "$TORN_REPO" init -q -b develop
git -C "$TORN_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "torn fixture"
add_origin_merged "$TORN_REPO"
TORN_BASE="$(git -C "$TORN_REPO" rev-parse HEAD)"
TORN_COMMON="$(git -C "$TORN_REPO" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$TORN_COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$TORN_COMMON/info/exclude"
git -C "$TORN_REPO" worktree add -q -b hetero/p2-torn "$TORN_WT" develop
{
  printf 'created_at=1\n'
  printf 'branch=hetero/p2-torn\n'
  printf 'base_sha=%s\n' "$TORN_BASE"
  printf 'run_id=p2-torn\n'
  printf 'root_run_id=%s\n' "$TORN_ROOT"
  printf 'loop_id=p2-torn-loop\n'
  printf 'schema=2\n'
} > "$TORN_WT/.autopilot-worktree"
: > "$TORN_WT/.autopilot-worktree.lock"
TORN_KEY="$(
  printf '%s\0%s\0%s\0%s\0' \
    "$TORN_ROOT" "$TORN_WT" "hetero/p2-torn" "$TORN_BASE" \
    | sha256sum | awk '{print $1}'
)"
AUTOPILOT_TEST_MODE=1 \
AUTOPILOT_TEST_LIFECYCLE_KILL_AFTER_AUTHORITY="$TORN_KEY" \
  "$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$TORN_REPO" --root-run-id "$TORN_ROOT" --yes \
  > "$TEST_TMP/torn-first-reap.json"
assert_exit_code "$?" "0" "anchor-first kill is reported preserve-first"
assert_file_exists "$TORN_WT/.git" \
  "torn commitment never removes the worktree before registry convergence"
"$CONTROLLER" scan --repo "$TORN_REPO" --root-run-id "$TORN_ROOT" \
  > "$TEST_TMP/torn-recovery-scan.json"
assert_exit_code "$?" "0" "fresh scan repairs registry forward from monotonic anchor"
assert_contains "$(cat "$TEST_TMP/torn-recovery-scan.json")" '"branch":"hetero/p2-torn"' \
  "recovered scan retains exact branch evidence"
"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$TORN_REPO" --root-run-id "$TORN_ROOT" --yes \
  > "$TEST_TMP/torn-final-reap.json"
assert_exit_code "$?" "0" "reap converges after torn commitment repair"
assert_file_absent "$TORN_WT/.git" "recovered transaction eventually removes worktree"

MIRROR_REPO="$TEST_TMP/mirror-intent-repo"
MIRROR_WT="$TEST_TMP/mirror-intent-worktree"
MIRROR_ROOT="wlb-p2-mirror-intent"
mkdir -p "$MIRROR_REPO"
git -C "$MIRROR_REPO" init -q -b develop
git -C "$MIRROR_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "mirror intent fixture"
add_origin_merged "$MIRROR_REPO"
MIRROR_BASE="$(git -C "$MIRROR_REPO" rev-parse HEAD)"
MIRROR_COMMON="$(
  git -C "$MIRROR_REPO" rev-parse --path-format=absolute --git-common-dir
)"
mkdir -p "$MIRROR_COMMON/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" \
  >> "$MIRROR_COMMON/info/exclude"
git -C "$MIRROR_REPO" worktree add -q -b hetero/p2-mirror-intent \
  "$MIRROR_WT" develop
{
  printf 'created_at=1\n'
  printf 'branch=hetero/p2-mirror-intent\n'
  printf 'base_sha=%s\n' "$MIRROR_BASE"
  printf 'run_id=p2-mirror-intent\n'
  printf 'root_run_id=%s\n' "$MIRROR_ROOT"
  printf 'loop_id=p2-mirror-intent-loop\n'
  printf 'schema=2\n'
} > "$MIRROR_WT/.autopilot-worktree"
: > "$MIRROR_WT/.autopilot-worktree.lock"
AUTOPILOT_TEST_MODE=1 AUTOPILOT_TEST_LIFECYCLE_KILL_AFTER_MIRROR=1 \
  "$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$MIRROR_REPO" \
    --root-run-id "$MIRROR_ROOT" --yes >/dev/null 2>&1
assert_exit_code "$?" "137" \
  "real kill after mirror publication leaves a write-ahead intent"
assert_file_exists "$MIRROR_WT/.git" \
  "pre-authority mirror crash cannot remove the managed worktree"
"$CONTROLLER" scan --repo "$MIRROR_REPO" --root-run-id "$MIRROR_ROOT" \
  >/dev/null
assert_exit_code "$?" "0" \
  "scan rolls back only the intent-bound uncommitted mirror"
"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$MIRROR_REPO" --root-run-id "$MIRROR_ROOT" --yes \
  >/dev/null
assert_exit_code "$?" "0" "mirror crash recovery remains reappable"
assert_file_absent "$MIRROR_WT/.git" \
  "recovered mirror transaction eventually removes its worktree"

# RED at a5299a4ccf3e8c1b1f50287b6dc36508b544cd51: reap hard-coded
# $repo/.autopilot/run-ledger.jsonl so .lease_gc.scanned stayed 0 even with a
# fixture at git-common-dir/autopilot/implementation-campaign.jsonl.
GC_REPO="$TEST_TMP/lease-gc-path-repo"
mkdir -p "$GC_REPO"
git -C "$GC_REPO" init -q -b develop
git -C "$GC_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "lease-gc path fixture"
GC_COMMON="$(git -C "$GC_REPO" rev-parse --path-format=absolute --git-common-dir)"
mkdir -p "$GC_COMMON/autopilot"
GC_LEDGER="$GC_COMMON/autopilot/implementation-campaign.jsonl"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$GC_LEDGER" >/dev/null
bash "$REPO_ROOT/scripts/run-ledger.sh" stage-acquire --ledger "$GC_LEDGER" \
  --run-id "reap-gc-scan" --stage implement --pid $$ >/dev/null
"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$GC_REPO" --root-run-id "lease-gc-path-root" --yes \
  > "$TEST_TMP/lease-gc-path-reap.json"
assert_exit_code "$?" "0" "reap with sandbox campaign ledger succeeds"
assert_eq "$(jq -r '.lease_gc.scanned' < "$TEST_TMP/lease-gc-path-reap.json")" "1" \
  "lease_gc.scanned reflects the git-common-dir campaign ledger"

# Safe-delete gate: a clean dead owned worktree that is NOT merged to remote origin develop/main
# used to be removed; now it stays and is listed in safe_delete_kept with its reasons.
UNMERGED_REPO="$TEST_TMP/unmerged-rule-repo"
UNMERGED_WT="$TEST_TMP/unmerged-rule-wt"
UNMERGED_ROOT="wlb-p2-unmerged-root"
mkdir -p "$UNMERGED_REPO"
git -C "$UNMERGED_REPO" init -q -b develop
git -C "$UNMERGED_REPO" -c user.email=wlb@test -c user.name=wlb \
  commit -q --allow-empty -m "unmerged rule fixture"
add_origin_merged "$UNMERGED_REPO"
UNMERGED_BASE="$(git -C "$UNMERGED_REPO" rev-parse HEAD)"
mkdir -p "$UNMERGED_REPO/.git/info"
printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" >> "$UNMERGED_REPO/.git/info/exclude"
git -C "$UNMERGED_REPO" worktree add -q -b hetero/unmerged-rule "$UNMERGED_WT" develop
echo local >"$UNMERGED_WT/local.txt"
git -C "$UNMERGED_WT" add local.txt
git -C "$UNMERGED_WT" commit -qm "unmerged work"
UNMERGED_TIP="$(git -C "$UNMERGED_WT" rev-parse HEAD)"
{
  printf 'created_at=1\n'
  printf 'branch=hetero/unmerged-rule\n'
  printf 'base_sha=%s\n' "$UNMERGED_BASE"
  printf 'run_id=unmerged-rule\n'
  printf 'root_run_id=%s\n' "$UNMERGED_ROOT"
  printf 'loop_id=unmerged-loop\n'
  printf 'schema=2\n'
} > "$UNMERGED_WT/.autopilot-worktree"
: > "$UNMERGED_WT/.autopilot-worktree.lock"
"$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$UNMERGED_REPO" --root-run-id "$UNMERGED_ROOT" --yes \
  > "$TEST_TMP/unmerged-rule-reap.json"
assert_exit_code "$?" "0" "safe-delete gate reap exits 0"
node - "$TEST_TMP/unmerged-rule-reap.json" "$UNMERGED_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (value.reaped.length !== 0) process.exit(1);
if (!value.safe_delete_kept.some(x => x.path === process.argv[3]
    && Array.isArray(x.reasons) && x.reasons.includes("not_merged"))) process.exit(2);
NODE
assert_exit_code "$?" "0" "safe-delete gate lists not_merged reason"
assert_file_exists "$UNMERGED_WT/.git" "unmerged clean dead worktree is kept"
assert_eq "$(git -C "$UNMERGED_REPO" rev-parse --verify refs/heads/hetero/unmerged-rule)" "$UNMERGED_TIP" \
  "unmerged branch tip is untouched"

# partial_removal: a removal that already deleted tracked files but had to
# leave the directory behind (a read-only subdir) is reported through the
# delete-failure path — raced/remove_failed, audit failed, with the leftover
# path — never as an untouched keep. RED at 8a94bfd12: the deletable=false
# branch recorded state kept, reason safe_delete_blocked, audit skipped.
# Read-only permissions do not stop a removal run as root, so the whole
# block is SKIP there.
if [ "$(id -u)" = "0" ]; then
  echo "SKIP [reap-dispatch-worktrees] running as root: read-only permissions do not block the removal, the partial-removal assertions cannot run" >&2
else
  make_partial_fixture() { # <repo> <wt> — merged worktree with a read-only tracked subdir
    local repo="$1" wt="$2" base common
    mkdir -p "$repo"
    git -C "$repo" init -q -b develop
    git -C "$repo" -c user.email=wlb@test -c user.name=wlb commit -q --allow-empty -m "partial fixture base"
    mkdir -p "$repo/ro-keep"
    printf 'x\n' > "$repo/ro-keep/file.txt"
    git -C "$repo" add ro-keep
    git -C "$repo" -c user.email=wlb@test -c user.name=wlb commit -qm "tracked read-only dir"
    add_origin_merged "$repo"
    base="$(git -C "$repo" rev-parse HEAD)"
    common="$(git -C "$repo" rev-parse --path-format=absolute --git-common-dir)"
    mkdir -p "$common/info"
    printf '%s\n' ".autopilot-worktree" ".autopilot-worktree.lock" >> "$common/info/exclude"
    git -C "$repo" worktree add -q -b hetero/partial-rm "$wt" develop
    {
      printf 'created_at=1\n'
      printf 'branch=hetero/partial-rm\n'
      printf 'base_sha=%s\n' "$base"
      printf 'run_id=partial-rm\n'
      printf 'root_run_id=%s\n' "wlb-p2-partial-root"
      printf 'loop_id=%s\n' "p2-partial-loop"
      printf 'schema=2\n'
    } > "$wt/.autopilot-worktree"
    : > "$wt/.autopilot-worktree.lock"
    chmod 555 "$wt/ro-keep"
  }

  PARTIAL_REPO="$TEST_TMP/partial-repo"
  PARTIAL_WT="$TEST_TMP/partial-wt"
  make_partial_fixture "$PARTIAL_REPO" "$PARTIAL_WT"
  "$CONTROLLER" reap --test-proc-root "$PROC_BENIGN" --repo "$PARTIAL_REPO" --root-run-id "wlb-p2-partial-root" --yes \
    > "$TEST_TMP/partial-reap.json"
  assert_exit_code "$?" "0" "partial-removal reap exits 0"
  node - "$TEST_TMP/partial-reap.json" "$PARTIAL_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const wt = process.argv[3];
if (value.raced.length !== 1) process.exit(1);
const item = value.raced[0];
if (item.path !== wt || item.state !== "raced" || item.reason !== "remove_failed") process.exit(2);
if (item.partialPath !== wt) process.exit(3);
if (!item.error) process.exit(4);
NODE
  assert_exit_code "$?" "0" "partial removal is raced/remove_failed with the leftover path"
  assert_file_exists "$PARTIAL_WT" "partially removed worktree directory remains"
  assert_file_exists "$PARTIAL_WT/ro-keep/file.txt" "read-only subdir content survives the failed removal"

  PARTIAL_LOG="${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl"
  PARTIAL_ROW="$(grep -F "\"path\":\"$PARTIAL_WT\"" "$PARTIAL_LOG" | tail -1)"
  assert_contains "$PARTIAL_ROW" '"outcome":"failed"' "audit records the partial removal as failed"
  assert_contains "$PARTIAL_ROW" 'remove_failed:partial_removal' "audit reason carries the partial_removal marker and leftover path"

  # Negative control: with the partial_removal branch removed, the same
  # scenario is recorded as an untouched keep (state kept, reason
  # safe_delete_blocked, audit skipped) — every new assertion above is red.
  PARTIAL2_REPO="$TEST_TMP/partial2-repo"
  PARTIAL2_WT="$TEST_TMP/partial2-wt"
  make_partial_fixture "$PARTIAL2_REPO" "$PARTIAL2_WT"
  # The controller resolves its lib/ siblings from $0's directory, so the
  # mutant lives in a scratch scripts dir with lib/ symlinked across.
  MUTANT_DIR="$TEST_TMP/reap-partial-mutant-scripts"
  mkdir -p "$MUTANT_DIR"
  sed 's/index("partial_removal")/index("__no_partial_removal__")/' "$CONTROLLER" > "$MUTANT_DIR/reap-partial-mutant.sh"
  chmod +x "$MUTANT_DIR/reap-partial-mutant.sh"
  ln -s "$REPO_ROOT/scripts/lib" "$MUTANT_DIR/lib"
  ln -s "$REPO_ROOT/scripts/run-ledger.sh" "$MUTANT_DIR/run-ledger.sh"
  "$MUTANT_DIR/reap-partial-mutant.sh" reap --test-proc-root "$PROC_BENIGN" --repo "$PARTIAL2_REPO" --root-run-id "wlb-p2-partial-root" --yes \
    > "$TEST_TMP/partial2-reap.json"
  assert_exit_code "$?" "0" "mutant reap exits 0"
  node - "$TEST_TMP/partial2-reap.json" "$PARTIAL2_WT" <<'NODE'
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const wt = process.argv[3];
if (value.raced.length !== 0) process.exit(1);
if (!value.safe_delete_kept.some(x => x.path === wt && x.reason === "safe_delete_blocked")) process.exit(2);
NODE
  assert_exit_code "$?" "0" "mutant records the partial removal as an untouched keep"

  # Restore permissions so the TEST_TMP cleanup can remove the fixtures.
  chmod -R u+rw "$PARTIAL_WT" "$PARTIAL2_WT" 2>/dev/null || true
fi

finalize_test
