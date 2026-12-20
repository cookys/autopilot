# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# suite-timeout-secs: 300
# hetero-review-loop collect folds a merged-in upstream (develop) out of the generation >= 2 diff:
# the diff base becomes git merge-tree <reviewed_head> <M^2>; range.json records folded_upstream and
# check-phase-review-receipt.js re-derives it. Negative controls: a mutant with the fold dropped fails.
. "$(dirname "$0")/lib/hetero-review-loop-prelude.sh"
CHK="$REPO_ROOT/scripts/check-phase-review-receipt.js"
export STUB_SEAT_RESPONSE='{"status": "reviewed", "verdict": "SHIP-AS-IS", "findings": "", "no_finding_proof": "checked=all; evidence=clean diff; conclusion=safe"}'

fu_repo() { # <dir> <conflict:0|1>: base, work g1 commit, develop upstream commit
  local d="$1" conflict="$2"
  mkdir -p "$d/scripts"; cp "$SCRATCH_REPO/scripts/"* "$d/scripts/"
  (
    cd "$d"; git init -q -b main; git config user.email t@example.com; git config user.name T
    echo base > a.txt; git add -A; git commit -q -m base
    git checkout -q -b develop; echo upstream > up.txt; [ "$conflict" = 1 ] && echo develop-side >> a.txt
    git add -A; git commit -q -m upstream
    git checkout -q -b work main; echo own1 > own1.txt; [ "$conflict" = 1 ] && echo work-side >> a.txt
    git add -A; git commit -q -m own1
  )
}
fu_g1() { # <dir> <ledger> <phase>
  local base; base=$(git -C "$1" rev-parse main)
  node "$SCRIPT" collect --implementer-engine claude-sonnet-5 --repo-root "$1" --ledger "$2" --phase "$3" --generation 1 --branch work --phase-base "$base" --seats "gpt-m1/low@codex" >/dev/null 2>&1
  echo "{ \"schema_version\": 1, \"phase\": \"$3\", \"generation\": 1, \"findings\": [] }" > "$TEST_TMP/fu_disp.json"
  node "$SCRIPT" finalize --repo-root "$1" --ledger "$2" --phase "$3" --generation 1 --branch work --dispositions "$TEST_TMP/fu_disp.json" >/dev/null 2>&1
}
fu_g2() { # <script> <dir> <ledger> <phase> [flags...]
  local s="$1" d="$2" l="$3" p="$4"; shift 4
  node "$s" collect --implementer-engine claude-sonnet-5 --repo-root "$d" --ledger "$l" --phase "$p" --generation 2 --branch work --seats "gpt-m1/low@codex" "$@" 2>&1
}

FU="$TEST_TMP/fu_repo"; fu_repo "$FU" 0
FU_L="$TEST_TMP/fu_ledger"; FU_ML="$TEST_TMP/fu_ledger_m"; FU_DL="$TEST_TMP/fu_ledger_d"
for x in "$FU_L pf" "$FU_ML pfm" "$FU_DL pfd"; do set -- $x; fu_g1 "$FU" "$1" "$2"; done
(
  cd "$FU"; git merge -q --no-ff develop -m "merge develop"
  echo own2 > own2.txt; git add -A; git commit -q -m own2
)
git -C "$FU" update-ref refs/remotes/origin/develop develop # the fold anchors its merge target on origin/develop
FU_BASE=$(git -C "$FU" rev-parse main)
FU_OUT=$(fu_g2 "$SCRIPT" "$FU" "$FU_L" pf --merge-target develop); FU_RC=$?
assert_exit_code "$FU_RC" "0" "fold: gen-2 collect after an upstream merge exits 0"
FU_DIFF=$(cat "$FU_L/review-pf/g2/diff.txt")
assert_contains "$FU_DIFF" "own2.txt" "fold: gen-2 diff holds the branch's own change"
assert_not_contains "$FU_DIFF" "up.txt" "fold: gen-2 diff excludes the upstream file brought in by the merge"
assert_eq "$(node -e 'const r=require(process.argv[1]).folded_upstream; console.log(r.upstream.length, r.merges.length, r.base_tree.length)' "$FU_L/review-pf/g2/range.json")" "1 1 40" "fold: range.json records folded_upstream (upstream, merge, base tree)"

echo '{ "schema_version": 1, "phase": "pf", "generation": 2, "findings": [] }' > "$TEST_TMP/fu_disp2.json"
node "$SCRIPT" finalize --repo-root "$FU" --ledger "$FU_L" --phase pf --generation 2 --branch work --dispositions "$TEST_TMP/fu_disp2.json" >/dev/null 2>&1
FU_OUT=$(node "$CHK" --repo-root "$FU" --ledger "$FU_L" --phase pf --branch work --phase-base "$FU_BASE" 2>&1); FU_RC=$?
assert_exit_code "$FU_RC" "0" "fold checker: re-derives the folded range and passes the honest ledger ($FU_OUT)"

# Negative control: the same collect with the fold dropped leaks upstream into the diff (red).
FU_M=$(pk_mutant nofold hetero-review-loop.js "if (foldedUpstream) diffBase = foldedUpstream.base_tree;" "") || fail "mutation setup failed (fold)"
fu_g2 "$FU_M/scripts/hetero-review-loop.js" "$FU" "$FU_ML" pfm --merge-target develop >/dev/null
assert_contains "$(cat "$FU_ML/review-pfm/g2/diff.txt" 2>/dev/null)" "up.txt" "fold (mutation): without the fold the gen-2 diff carries the upstream file"

# Default target: origin/develop is used when --merge-target is absent
FU_OUT=$(fu_g2 "$SCRIPT" "$FU" "$FU_DL" pfd); FU_RC=$?
assert_not_contains "$(cat "$FU_DL/review-pfd/g2/diff.txt")" "up.txt" "fold: default merge target origin/develop folds too"

# Checker re-derivation: a forged base tree, and a dropped record, are both refused
FU_T="$TEST_TMP/fu_ledger_t"; cp -r "$FU_L" "$FU_T"
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f));r.folded_upstream.base_tree="4b825dc642cb6eb9a060e54bf8d69288fbee4904";fs.writeFileSync(f,JSON.stringify(r))' "$FU_T/review-pf/g2/range.json"
FU_OUT=$(node "$CHK" --repo-root "$FU" --ledger "$FU_T" --phase pf --branch work --phase-base "$FU_BASE" 2>&1); FU_RC=$?
assert_exit_code "$FU_RC" "1" "fold checker: a forged folded base tree is refused"
assert_contains "$FU_OUT" "folded base tree mismatch" "fold checker: the refusal names the mismatch"
FU_T2="$TEST_TMP/fu_ledger_t2"; cp -r "$FU_L" "$FU_T2"
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f));delete r.folded_upstream;fs.writeFileSync(f,JSON.stringify(r))' "$FU_T2/review-pf/g2/range.json"
FU_OUT=$(node "$CHK" --repo-root "$FU" --ledger "$FU_T2" --phase pf --branch work --phase-base "$FU_BASE" 2>&1); FU_RC=$?
assert_exit_code "$FU_RC" "1" "fold checker: dropping the folded_upstream record (diff hash no longer matches) is refused"

# Anchor: a recorded merge target off the mainline (here the branch head itself, which trivially
# contains the merge's second parent) is refused; before the anchor it passed and could hide own work.
FU_T3="$TEST_TMP/fu_ledger_t3"; cp -r "$FU_L" "$FU_T3"
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f));r.folded_upstream.merge_target=process.argv[2];fs.writeFileSync(f,JSON.stringify(r))' "$FU_T3/review-pf/g2/range.json" "$(git -C "$FU" rev-parse work)"
FU_OUT=$(node "$CHK" --repo-root "$FU" --ledger "$FU_T3" --phase pf --branch work --phase-base "$FU_BASE" 2>&1); FU_RC=$?
assert_exit_code "$FU_RC" "1" "fold anchor: a recorded merge target off origin/develop (the head) is refused"
assert_contains "$FU_OUT" "not reachable from refs/remotes/origin/develop" "fold anchor: the refusal names the mainline anchor"
FU_AM=$(pk_mutant noanchor lib/fold-upstream.js "  if (ap) return ap;" "") || fail "mutation setup failed (anchor)"
FU_OUT=$(node "$FU_AM/scripts/check-phase-review-receipt.js" --repo-root "$FU" --ledger "$FU_T3" --phase pf --branch work --phase-base "$FU_BASE" 2>&1); FU_RC=$?
assert_exit_code "$FU_RC" "0" "fold anchor (mutation): without the anchor the forged target passes ($FU_OUT)"
FU_T4="$TEST_TMP/fu_ledger_t4"; cp -r "$FU_L" "$FU_T4"
node -e 'const f=process.argv[1],fs=require("fs"),r=JSON.parse(fs.readFileSync(f));r.folded_upstream.merge_target="1111111111111111111111111111111111111111";fs.writeFileSync(f,JSON.stringify(r))' "$FU_T4/review-pf/g2/range.json"
FU_OUT=$(node "$CHK" --repo-root "$FU" --ledger "$FU_T4" --phase pf --branch work --phase-base "$FU_BASE" 2>&1)
assert_contains "$FU_OUT" "does not resolve to a commit" "fold anchor: an unresolvable recorded target is named as such"
# Collect side: a side branch merged into work cannot be named as --merge-target
(cd "$FU"; git checkout -q -b side work~0; echo hidden > hidden.txt; git add -A; git commit -q -m hidden; git checkout -q work; git merge -q --no-ff side -m "merge side")
FU_SL="$TEST_TMP/fu_ledger_s"; fu_g1 "$FU" "$FU_SL" pfs; (cd "$FU"; echo own3 > own3.txt; git add -A; git commit -q -m own3)
FU_OUT=$(fu_g2 "$SCRIPT" "$FU" "$FU_SL" pfs --merge-target side); FU_RC=$?
assert_exit_code "$FU_RC" "1" "fold anchor: collect refuses a --merge-target off origin/develop"
assert_contains "$FU_OUT" "not reachable from refs/remotes/origin" "fold anchor: collect names the anchor ($FU_OUT)"

# Conflict: develop and work changed a.txt differently -> collect refuses, names merge + path, consumes no generation
FC="$TEST_TMP/fu_repo_c"; fu_repo "$FC" 1
FC_L="$TEST_TMP/fu_ledger_c"; fu_g1 "$FC" "$FC_L" pc
(
  cd "$FC"; git merge --no-ff develop -m "merge develop" >/dev/null 2>&1 || true
  printf 'base\nresolved\n' > a.txt; git add -A; git commit -q -m "merge develop"
)
git -C "$FC" update-ref refs/remotes/origin/develop develop
FC_OUT=$(fu_g2 "$SCRIPT" "$FC" "$FC_L" pc --merge-target develop); FC_RC=$?
assert_exit_code "$FC_RC" "1" "fold conflict: collect refuses when the upstream fold conflicts"
assert_contains "$FC_OUT" "conflicts in: a.txt" "fold conflict: the error names the conflicting path"
assert_contains "$FC_OUT" "second parent of merge" "fold conflict: the error names the merge"
assert_file_absent "$FC_L/review-pc/g2" "fold conflict: no generation directory is consumed"

# Main-only repo (only refs/remotes/origin/main, no origin/develop): default fold and checker anchor both resolve origin/main
FM="$TEST_TMP/fu_repo_main"; mkdir -p "$FM/scripts"; cp "$SCRATCH_REPO/scripts/"* "$FM/scripts/"
(
  cd "$FM"; git init -q -b main; git config user.email t@example.com; git config user.name T
  echo base > a.txt; git add -A; git commit -q -m base
  git checkout -q -b work main; echo own1 > own1.txt; git add -A; git commit -q -m own1
)
FM_BASE=$(git -C "$FM" rev-parse main)
FM_L="$TEST_TMP/fu_ledger_main"
fu_g1 "$FM" "$FM_L" pm
(
  cd "$FM"; git checkout -q main; echo up > up-main.txt; git add -A; git commit -q -m upstream-main
  git update-ref refs/remotes/origin/main main
  git checkout -q work; git merge -q --no-ff main -m "merge main"
  echo own2 > own2.txt; git add -A; git commit -q -m own2
)
FM_OUT=$(fu_g2 "$SCRIPT" "$FM" "$FM_L" pm); FM_RC=$?
assert_exit_code "$FM_RC" "0" "fold main-only: gen-2 collect with default target (origin/main) exits 0 ($FM_OUT)"
assert_not_contains "$(cat "$FM_L/review-pm/g2/diff.txt")" "up-main.txt" "fold main-only: default target folds origin/main out of diff"
echo '{ "schema_version": 1, "phase": "pm", "generation": 2, "findings": [] }' > "$TEST_TMP/fm_disp2.json"
node "$SCRIPT" finalize --repo-root "$FM" --ledger "$FM_L" --phase pm --generation 2 --branch work --dispositions "$TEST_TMP/fm_disp2.json" >/dev/null 2>&1
FM_CHK=$(node "$CHK" --repo-root "$FM" --ledger "$FM_L" --phase pm --branch work --phase-base "$FM_BASE" 2>&1); FM_CHK_RC=$?
assert_exit_code "$FM_CHK_RC" "0" "fold main-only: check-phase-review-receipt verifies folded_upstream on origin/main-only repo ($FM_CHK)"
finalize_test
