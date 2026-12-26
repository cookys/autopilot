#!/usr/bin/env bash
# Exercise sparse checkout through the real dispatcher using a disposable agy runner.
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/.tmp/dispatch-sparse-test-tmp"
export TMPDIR="$ROOT/.tmp/dispatch-sparse-test-tmp"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL 2>/dev/null || true
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 DISPATCH_QUIET=1 AUTOPILOT_GROK_EFFORT_PROBE=0
export AUTOPILOT_FAST_ROOT="$TEST_TMP/fast" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" ENGINE_CAPABILITY_DIR="$TEST_TMP/capability" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
mkdir -p "$AUTOPILOT_FAST_ROOT" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR"
chmod 700 "$AUTOPILOT_DISPATCH_RUNS_DIR"
# This fixture lives below /fast, whose owner differs from the test user in the
# sandbox. Stub only the runs-dir admission: manifest writing itself stays real.
REAL_NODE="$(command -v node)"; export REAL_NODE
mkdir -p "$TEST_TMP/node-wrapper"
cat > "$TEST_TMP/node-wrapper/node" <<'WRAPPER'
#!/usr/bin/env bash
if [[ "${1:-}" == */runtime-paths.js && "${2:-}" == runs-dir && "${3:-}" == --ensure ]]; then
  printf '%s\n' "$AUTOPILOT_DISPATCH_RUNS_DIR"
  exit 0
fi
WRAPPER
printf 'exec %q "$@"\n' "$REAL_NODE" >> "$TEST_TMP/node-wrapper/node"
chmod +x "$TEST_TMP/node-wrapper/node"
export PATH="$TEST_TMP/node-wrapper:$PATH"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
STUB="$TEST_TMP/agy"
cat > "$STUB" <<'STUBEOF'
#!/usr/bin/env bash
printf '%s' "$2" > prompt-copy.txt
# Simulate an index without skip-worktree flags (the state a scratch index has) so the
# intake path must preserve the excluded file's skip-worktree bit or git add -A records it
# as a deletion.
if git ls-files -v -- data/tracked.txt 2>/dev/null | grep -q '^S '; then
  git update-index --no-skip-worktree -- data/tracked.txt 2>/dev/null || true
fi
if [ -e data/tracked.txt ]; then echo present > observed.txt; else echo absent > observed.txt; fi
if [ -f "$(dirname "$0")/round2.flag" ]; then printf 'round2\n' > reuse-round2.txt; fi
if [ -f make-excluded ] || [ -f make-selfcommit ]; then mkdir -p data; echo new > data/new.txt; fi
if [ -f make-subedit ]; then mkdir -p sub; echo edited > sub/deep.txt; echo toplevel > newtop.txt; fi
if [ -f make-subadd ]; then mkdir -p sub; echo added > sub/new.txt; git add sub/new.txt && git add -A && git -c user.email=sparse-test -c user.name=t commit -qm "test: sub add"; fi
if [ -f make-selfcommit ]; then git add --sparse data/new.txt && git -c user.email=sparse-test -c user.name=t commit -qm "test: excluded file"; fi
if [ -f make-gitlink ]; then git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),data/gl" && git -c user.email=sparse-test -c user.name=t commit -qm "test: excluded gitlink"; fi
node -e 'process.stdout.write(JSON.stringify({conversation_id:"sparse-fixture",duration_seconds:1,num_turns:1,response:"done",status:"SUCCESS",usage:{input_tokens:10,output_tokens:5,total_tokens:15}}))'
STUBEOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"
PROMPT="$TEST_TMP/brief"
printf 'edit the tree\n' > "$PROMPT"
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",x=>s+=x);process.stdin.on("end",()=>{try{const x=JSON.parse(s)[process.argv[1]];process.stdout.write(x==null?"":typeof x==="object"?JSON.stringify(x):String(x))}catch{}})' "$2"; }
new_repo() {
  SBX="$TEST_TMP/$1"; mkdir -p "$SBX/data" "$SBX/.claude"
  git -C "$SBX" init -q -b develop
  git -C "$SBX" config user.name Test
  git -C "$SBX" config user.email sparse-test
  printf 'large data\n' > "$SBX/data/tracked.txt"
  if [ "$2" = yes ]; then printf 'sparse_exclude_dirs: ["data"]\n' > "$SBX/.claude/dispatch-config.md"; fi
  if [ "${3:-}" = mutate ]; then touch "$SBX/make-excluded"; fi
  if [ "${3:-}" = selfcommit ]; then touch "$SBX/make-selfcommit"; fi
  if [ "${3:-}" = gitlink ]; then
    printf '[submodule "gl"]\n\tpath = data/gl\n\turl = ./nowhere\n\tignore = all\n' > "$SBX/.gitmodules"
    touch "$SBX/make-gitlink"
  fi
  git -C "$SBX" add -A
  git -C "$SBX" commit -qm base
}
# A source repo whose MAIN checkout itself is sparse (top level only; sub/ excluded from
# the checkout but tracked in HEAD). An optional 3rd arg names a stub flag file that is
# committed BEFORE the sparse state is applied, so the worktree inherits it via HEAD.
new_repo_subsparse() {
  new_repo "$1" no "${3:-}"
  if [ -n "${3:-}" ]; then touch "$SBX/$3"; git -C "$SBX" add -A && git -C "$SBX" commit -qm "flag $3"; fi
  git -C "$SBX" config core.sparseCheckout true
  printf '/*\n!/sub/\n' > "$SBX/.git/info/sparse-checkout"
  git -C "$SBX" read-tree -mu HEAD
}
run_case_script() {
  local script="$1"; shift
  local rc=0
  OUT="$(cd "$SBX" && "$script" --branch fix/sparse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output "$@" 2>&1)" || rc=$?
  EXIT="$rc"; J="$(last_json "$OUT")"
}
run_case() { run_case_script "$SCRIPT" "$@"; }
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
new_repo excluded yes
git -C "$SBX" config --local core.sparseCheckout false
before="$(git -C "$SBX" config --local --get core.sparseCheckout || :)"
run_case
assert_eq "$EXIT" 0 "excluded dispatch succeeds: $OUT"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" absent "configured data is absent during dispatch"
assert_eq "$(git -C "$SBX" diff --name-only --diff-filter=D develop "$commit")" "" "receipt commit has no deletions"
assert_eq "$(git -C "$SBX" config --local --get core.sparseCheckout || :)" "$before" "main repo sparse config unchanged"
assert_eq "$(jget "$J" sparse_excluded_dirs)" '["data"]' "result records excluded directory"
manifest="$AUTOPILOT_DISPATCH_RUNS_DIR/$(jget "$J" run_id).manifest.json"
assert_eq "$(jget "$(cat "$manifest" 2>/dev/null)" sparse_excluded_dirs)" '["data"]' "manifest records excluded directory"
assert_contains "$(git -C "$SBX" show "$commit:prompt-copy.txt" 2>/dev/null)" "data" "worker prompt identifies excluded data"
# Negative control: run a real dispatch from a copy of dispatch-hetero.sh in the same
# scripts dir with the item-5 sparse intake protection disabled, plus a copy of
# lib/sparse-worktree.sh with the populate/reset step disabled (the script copy is
# redirected to source the lib copy). Same fixture/case; its commit must carry the false
# deletion — the red the intake protections exist to prevent.
NEG_SCRIPT="$ROOT/scripts/.dispatch-hetero-neg-$$.sh"
NEG_LIB="$ROOT/scripts/lib/.sparse-worktree-neg-$$.sh"
sed -e '/^_sparse_restore_skip_worktree$/d' \
    -e '/^  _sparse_bad_del=/d' \
    -e '/^  if \[ -n "${_sparse_bad_del:-}" \]; then SPARSE_VIOLATION=/d' \
    -e "s@^source \"\$SELF_DIR/lib/sparse-worktree.sh\"@source \"\$SELF_DIR/lib/$(basename "$NEG_LIB")\"@" \
    "$SCRIPT" > "$NEG_SCRIPT"
sed -e 's@^  git -C "$_wt" reset --hard --quiet HEAD || {$@  : "MUTANT: sparse populate/reset removed" || {@' \
    "$ROOT/scripts/lib/sparse-worktree.sh" > "$NEG_LIB"
chmod +x "$NEG_SCRIPT"
new_repo negative yes
run_case_script "$NEG_SCRIPT"
neg_exit="$EXIT"; neg_json="$J"
rm -f "$NEG_SCRIPT" "$NEG_LIB"
assert_eq "$neg_exit" 0 "negative control dispatch completes: $neg_json/$OUT"
neg_commit="$(jget "$neg_json" commit)"
neg_deleted="$(git -C "$SBX" diff --name-only --diff-filter=D develop "$neg_commit" 2>/dev/null)"
assert_contains "$neg_deleted" 'data/tracked.txt' "negative control without sparse intake protection records a false deletion"
new_repo needed yes
run_case --need-dir data
assert_eq "$EXIT" 0 "need-dir dispatch succeeds: $OUT"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "need-dir materializes data"
printf "edit the tree\nneed_dir: data\n" > "$PROMPT"
new_repo brief-repo yes
run_case
assert_eq "$EXIT" 0 "brief need_dir dispatch succeeds"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "brief need_dir materializes data"
printf "edit the tree\n" > "$PROMPT"
new_repo trailing-brief yes
printf "edit the tree\nneed_dir: data/\n" > "$PROMPT"
run_case
assert_eq "$EXIT" 0 "brief need_dir with trailing slash succeeds: $OUT"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "brief need_dir trailing slash materializes data"
printf "edit the tree\n" > "$PROMPT"
new_repo trailing-cli yes
run_case --need-dir data/
assert_eq "$EXIT" 0 "cli need_dir with trailing slash succeeds: $OUT"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "cli need_dir trailing slash materializes data"
new_repo default no
run_case
assert_eq "$EXIT" 0 "unconfigured dispatch succeeds: $J"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "unconfigured repository is fully checked out"
printf "edit the tree\nneed_dir: missing-dir-not-in-head\n" > "$PROMPT"
new_repo unconfigured-brief no
run_case
assert_eq "$EXIT" 0 "unconfigured repo ignores invalid brief need_dir: $OUT"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "unconfigured invalid brief need_dir still fully checked out"
printf "edit the tree\n" > "$PROMPT"
# Inherited sparse checkout: when the source repo's MAIN checkout is sparse and the round
# excludes nothing, the new dispatch worktree must be restored to a full checkout — the
# worker edits a subdirectory file plus a top-level file without committing, and the proxy
# commit must capture BOTH while the source's sparse setting, pattern list and checkout
# stay byte-identical.
new_repo_subsparse subsparse-main no make-subedit
SS_MAIN_CFG="$(git -C "$SBX" config --get core.sparseCheckout || :)"
SS_MAIN_PATTERNS="$(cat "$SBX/.git/info/sparse-checkout")"
run_case
assert_eq "$EXIT" 0 "inherited-sparse dispatch succeeds: $OUT"
assert_eq "$(jget "$J" status)" committed "inherited-sparse round is committed, not dirty"
SS_COMMIT="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$SS_COMMIT:sub/deep.txt" 2>/dev/null)" edited "proxy commit includes the subdirectory edit"
assert_eq "$(git -C "$SBX" show "$SS_COMMIT:newtop.txt" 2>/dev/null)" toplevel "proxy commit includes the top-level file"
assert_eq "$(git -C "$SBX" config --get core.sparseCheckout || :)" "$SS_MAIN_CFG" "inherited-sparse main repo sparse config unchanged"
assert_eq "$(cat "$SBX/.git/info/sparse-checkout")" "$SS_MAIN_PATTERNS" "inherited-sparse main repo pattern list unchanged"
assert_eq "$(git -C "$SBX" status --porcelain)" "" "inherited-sparse main checkout gains no files"
assert_eq "$([ -e "$SBX/sub/deep.txt" ] && echo present || echo absent)" absent "inherited-sparse main checkout stays sparse on disk"
# Same source: a worker that commits its own subdirectory file must succeed (its plain
# `git add` is refused while the worktree still inherits the sparse state).
new_repo_subsparse subsparse-selfadd no make-subadd
run_case
assert_eq "$EXIT" 0 "worker self-add in an inherited-sparse worktree succeeds: $OUT"
assert_eq "$(jget "$J" status)" committed "worker self-add round is committed"
assert_eq "$(git -C "$SBX" show "$(jget "$J" commit):sub/new.txt" 2>/dev/null)" added "worker commit carries the subdirectory file"
# Negative control: with the inherited-sparse disable removed, the worktree stays sparse and
# the proxy commit silently loses the subdirectory edit (skip-worktree hides it from git add)
# — the case above must go red.
NEG_SCRIPT="$ROOT/scripts/.dispatch-hetero-neg-sparse-$$.sh"
cp "$SCRIPT" "$NEG_SCRIPT"
chmod +x "$NEG_SCRIPT"
sed -e 's@^  sparse_worktree_disable_inherited .*@  :  # MUTANT: inherited-sparse disable removed@' \
    "$SCRIPT" > "$NEG_SCRIPT"
new_repo_subsparse subsparse-neg no make-subedit
run_case_script "$NEG_SCRIPT"
rm -f "$NEG_SCRIPT"
NEG_COMMIT="$(jget "$J" commit)"
# The mutant's red is the production bug itself: the sparse worktree makes the proxy
# commit lose the subdirectory edit, so the round either reports dirty (exit != 0) or
# commits without sub/deep.txt — either way the case above fails without the disable.
if [ "$EXIT" -eq 0 ] && [ "$(git -C "$SBX" show "$NEG_COMMIT:sub/deep.txt" 2>/dev/null)" = "edited" ]; then
  fail "negative control: without the disable the subdirectory edit must be lost (dirty round or missing from the proxy commit)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
new_repo bad-config yes
printf 'sparse_exclude_dirs: ["../escape"]\n' > "$SBX/.claude/dispatch-config.md"
git -C "$SBX" add -A && git -C "$SBX" commit -qm "bad config"
run_case
assert_eq "$EXIT" 0 "invalid sparse_exclude_dirs warns without blocking: $OUT"
assert_contains "$OUT" "warning: invalid sparse_exclude_dirs" "invalid config prints one warning"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "invalid config falls back to full checkout"
new_repo bad-brief yes
printf "edit the tree\nneed_dir: ../escape\n" > "$PROMPT"
run_case
assert_eq "$EXIT" 0 "invalid brief need_dir warns without blocking: $OUT"
assert_contains "$OUT" "warning: invalid need_dir in brief" "invalid brief need_dir prints one warning"
commit="$(jget "$J" commit)"
assert_eq "$(git -C "$SBX" show "$commit:observed.txt" 2>/dev/null)" present "invalid brief need_dir falls back to full checkout"
printf "edit the tree\n" > "$PROMPT"
# tip_verify baseline comparison copy applies the same exclusions: a red command whose
# TAP id depends on data/tracked.txt existing must yield the same id at tip and base.
new_repo tipverify yes
git -C "$SBX" config --local core.sparseCheckout false
tv_rc=0
OUT="$(cd "$SBX" && "$SCRIPT" --branch fix/sparse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --verify-cmd 'if [ -e data/tracked.txt ]; then echo "not ok 1 - base-has-data"; else echo "not ok 1 - base-excludes-data"; fi; exit 1' 2>&1)" || tv_rc=$?
assert_eq "$tv_rc" 0 "tip verify baseline copy applies sparse exclusions: $OUT"
assert_contains "$OUT" '"status": "committed"' "tip verify baseline accepted matching excluded state"
assert_eq "$(git -C "$SBX" config --local --get core.sparseCheckout || :)" "false" "tip verify baseline leaves main repo sparse config unchanged"
# --reuse-worktree keeps the retained worktree's existing sparse state: round 1 excludes
# data and retains the worktree; round 2 reuses it, reads back the excluded dir for the
# manifest/prompt, and commits with no deletions.
new_repo reuse yes
REUSE_ROOT="sparse-reuse-root"
REUSE_UNTIL="$(( $(date +%s) + 7200 ))"
reuse_rc=0
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$REUSE_ROOT" "$SCRIPT" --branch fix/sparse-test --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree --retain-owner "$REUSE_ROOT" --retain-reason sparse-reuse --retain-until "$REUSE_UNTIL" 2>&1)" || reuse_rc=$?
J1="$(last_json "$OUT")"
assert_eq "$reuse_rc" 0 "reuse round1 succeeds: $OUT"
REUSE_WT="$(jget "$J1" worktree)"
REUSE_COMMIT="$(jget "$J1" commit)"
assert_neq "$REUSE_WT" "" "reuse round1 reports worktree"
assert_neq "$REUSE_COMMIT" "" "reuse round1 reports commit"
assert_eq "$(git -C "$SBX" show "$REUSE_COMMIT:observed.txt" 2>/dev/null)" absent "reuse round1 omits excluded data"
assert_eq "$([ -e "$REUSE_WT/data/tracked.txt" ] && echo present || echo absent)" absent "reuse round1 worktree omits data"
REUSE_INSTANCE="$(wt_instance_sha "$REUSE_WT")"
touch "$TEST_TMP/round2.flag"
reuse_rc=0
OUT="$(cd "$SBX" && env AUTOPILOT_WORKTREE_ROOT_RUN_ID="$REUSE_ROOT" "$SCRIPT" --branch fix/sparse-test --base "$REUSE_COMMIT" --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason fixture --no-verify-tip --no-verify-reason test-stub-scores-own-output --keep-worktree --reuse-worktree "$REUSE_WT" --expected-worktree-instance "$REUSE_INSTANCE" --retain-owner "$REUSE_ROOT" --retain-reason sparse-reuse --retain-until "$REUSE_UNTIL" 2>&1)" || reuse_rc=$?
J2="$(last_json "$OUT")"
assert_eq "$reuse_rc" 0 "reuse round2 succeeds: $OUT"
REUSE_COMMIT2="$(jget "$J2" commit)"
assert_neq "$REUSE_COMMIT2" "" "reuse round2 reports a new commit"
assert_neq "$REUSE_COMMIT2" "$REUSE_COMMIT" "reuse round2 advances HEAD"
assert_eq "$(git -C "$SBX" diff --name-only --diff-filter=D "$REUSE_COMMIT" "$REUSE_COMMIT2")" "" "reuse round2 commit has no deletions"
assert_eq "$(jget "$J2" sparse_excluded_dirs)" '["data"]' "reuse result records derived excluded directory"
assert_contains "$(git -C "$SBX" show "$REUSE_COMMIT2:prompt-copy.txt" 2>/dev/null)" "data" "reuse worker prompt identifies excluded data"
assert_eq "$(git -C "$SBX" show "$REUSE_COMMIT2:reuse-round2.txt" 2>/dev/null)" "round2" "reuse round2 work is committed"
assert_eq "$([ -e "$REUSE_WT/data/tracked.txt" ] && echo present || echo absent)" absent "reuse keeps data excluded in the worktree"
rm -f "$TEST_TMP/round2.flag"
new_repo changed yes mutate
run_case
if [ "$EXIT" -ne 0 ]; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "writing an excluded directory must be rejected (out: $J)"; fi
new_repo selfcommit yes selfcommit
run_case
if [ "$EXIT" -ne 0 ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  commit="$(jget "$J" commit)"
  assert_eq "$(git -C "$SBX" show "$commit:data/new.txt" 2>/dev/null)" new "self-committed excluded file is retained"
fi
new_repo gitlink-ignore yes gitlink
run_case
if [ "$EXIT" -ne 0 ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "committing a gitlink under an ignore=all excluded path must be rejected (out: $J)"
fi
assert_contains "$(jget "$J" error)" "excluded sparse directory: data" "gitlink ignore=all rejection names the excluded directory: $J"
finalize_test
