# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# BL-0416 plus fleet 01M788GD: the round fingerprint watches the main checkout's HEAD (sha and
# symbolic target), the branch that checkout is on, this round's --base when it names a ref, and
# the working tree / index / hooks, and config except every branch.<name>.* tracking key and the
# worktree keys git writes into the shared config (extensions.worktreeConfig,
# extensions.relativeworktrees, worktree.*). This round's own --branch is exempt (the round
# creates and moves it). Another refs/heads/* being created, moved or deleted, and another
# worktree being added, is not a mutation, including when git writes or deletes that other
# branch's tracking keys — even when that branch is this round's --base or the checkout branch
# (parallel rails share the config; fleet 01M9CTAVMQ5). A rejection still names the refs that
# did move. Two-level branch.<var> and every other config section still reject.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# Default /tmp/autopilot-ticket-locks-<uid> is shared with every other suite on this
# host that dispatches the default ticket; pin a private dir so a concurrent holder
# cannot turn these cases into lane_busy.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
mkdir -p "$ENGINE_CAPABILITY_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/fp-runs"
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
BASE_FULL="$(git -C "$SBX" rev-parse HEAD)"
# origin/develop is a remote-tracking ref, so branch.autoSetupMerge (default true) writes
# branch.<name>.remote / branch.<name>.merge when a branch is created from it, and deletes
# those keys when that branch is deleted.
git init -q --bare -b develop "$TEST_TMP/origin.git"
git -C "$SBX" remote add origin "$TEST_TMP/origin.git"
git -C "$SBX" update-ref refs/remotes/origin/develop "$BASE_FULL"
printf 'node_modules/\ncl/\n' >> "$SBX/.git/info/exclude"; mkdir -p "$SBX/node_modules"; echo x > "$SBX/node_modules/keep.txt"
PROMPT="$TEST_TMP/prompt.txt"
echo "create ok.txt" > "$PROMPT"

AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOS'
#!/usr/bin/env bash
RESPONSE="${1:-self-report: DONE}" node -e '
  process.stdout.write(JSON.stringify({conversation_id:"fixture",duration_seconds:1,num_turns:1,
    response:process.env.RESPONSE,status:"SUCCESS",
    usage:{cache_read_tokens:7,input_tokens:101,output_tokens:23,thinking_tokens:11,total_tokens:142}}));'
EOS
chmod +x "$AGY_FIXTURE_HELPER"; export AGY_FIXTURE_HELPER

# The stub commits on the dispatch branch; MUTATE selects what else it touches in the main checkout.
STUB="$TEST_TMP/agy-fp"
cat > "$STUB" <<'EOS'
#!/usr/bin/env bash
echo ok > ok.txt; git add ok.txt; git -c user.email=t@t -c user.name=t commit -q -m "hands"
case "${MUTATE:-none}" in
  develop) git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "main moved" ;;
  mergefile)
    parent="$(git -C "$MAIN_SBX" rev-parse refs/heads/develop)"
    idx="$MAIN_SBX/.git/fp-merge-index"
    rm -f "$idx"
    GIT_INDEX_FILE="$idx" git -C "$MAIN_SBX" read-tree "$parent"
    blob="$(printf 'foreign\n' | git -C "$MAIN_SBX" hash-object -w --stdin)"
    GIT_INDEX_FILE="$idx" git -C "$MAIN_SBX" update-index --add --cacheinfo "100644,$blob,foreign-merge.txt"
    tree="$(GIT_INDEX_FILE="$idx" git -C "$MAIN_SBX" write-tree)"
    new="$(git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t commit-tree "$tree" -p "$parent" -m "foreign file")"
    rm -f "$idx"
    git -C "$MAIN_SBX" merge -q --ff-only "$new" ;;
  fetch) git -C "$MAIN_SBX" update-ref refs/remotes/origin/fetched "$(git -C "$MAIN_SBX" rev-parse HEAD)" ;;
  notes) git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t notes add -f -m "foreign note" HEAD ;;
  mergerun) git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t merge -q --no-edit "$(git rev-parse HEAD)" ;;
  editfile) echo tampered >> "$MAIN_SBX/README-fp.txt" ;;
  develop_untracked)
    git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "main moved"
    echo leak > "$MAIN_SBX/zzz-untracked-leak.txt" ;;
  symlink) mkdir -p cl; ln -s "$MAIN_SBX/node_modules" cl/node_modules
           mkdir -p cl/node_modules/.vite-temp; echo cfg > cl/node_modules/.vite-temp/vitest.config.js ;;
  insidelink) mkdir -p cl/node_modules; ln -s ../ok.txt cl/inside-link ;;
  other) git -C "$MAIN_SBX" branch unrelated-branch "$(git rev-parse HEAD)"
         git -C "$MAIN_SBX" branch -f pre-existing "$(git -C "$MAIN_SBX" commit-tree "HEAD^{tree}" -m move)"
         git -C "$MAIN_SBX" branch -D doomed ;;
  track) git -C "$MAIN_SBX" branch -f other origin/develop ;;
  deltrack) git -C "$MAIN_SBX" branch -D tracked ;;
  corecfg) git -C "$MAIN_SBX" config core.something fixture ;;
  archive) git -C "$MAIN_SBX" update-ref refs/archive/dispatch/sibling-run-1 "$(git -C "$MAIN_SBX" rev-parse HEAD)" ;;
  archivebase) git -C "$MAIN_SBX" update-ref refs/archive/dispatch/base-run-1 "$(git -C "$MAIN_SBX" -c user.email=t@t -c user.name=t commit-tree "HEAD^{tree}" -m move)" ;;
  identitycfg) git -C "$MAIN_SBX" config user.name sibling; git -C "$MAIN_SBX" config autopilot.testidentitygate 1 ;;
  worktree) git -C "$MAIN_SBX" worktree add -q -b other-wt-branch "$OTHER_WT" HEAD ;;
  switch) git -C "$MAIN_SBX" checkout -q side-branch ;;
esac
"$AGY_FIXTURE_HELPER" "self-report: DONE"
EOS
chmod +x "$STUB"; make_agy_stub_versioned "$STUB"

run() {
  # (env DISPATCH_QUIET is inherited) # branch mutate [base] [extra args]
  # A third positional not starting with '-' is the --base value (default: BASE_FULL short);
  # every existing caller passes only '-' extra args here, so this never swallows one.
  local br="$1" mu="$2"; shift 2
  local base="${BASE_FULL:0:9}"
  if [ $# -gt 0 ] && [[ "$1" != -* ]]; then base="$1"; shift; fi
  (cd "$SBX" && env MAIN_SBX="$SBX" MUTATE="$mu" OTHER_WT="$TEST_TMP/other-wt" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --base "$base" --branch "$br" --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)
}

git -C "$SBX" branch pre-existing
git -C "$SBX" branch doomed
git -C "$SBX" branch side-branch
git -C "$SBX" branch tracked origin/develop >/dev/null
echo base > "$SBX/README-fp.txt"
git -C "$SBX" add README-fp.txt
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m "fp readme"
BASE_FULL="$(git -C "$SBX" rev-parse HEAD)"
git -C "$SBX" update-ref refs/remotes/origin/develop "$BASE_FULL"

mf_field() { # dispatch-out field
  local id field="$2" from_out=""
  from_out="$(printf '%s\n' "$1" | node -e '
    let d=""; process.stdin.on("data",c=>d+=c).on("end",()=>{
      const lines=d.split(/\n/).filter(l=>l.trim().startsWith("{"));
      const k=process.argv[1];
      for (let i=lines.length-1;i>=0;i--) {
        try {
          const m=JSON.parse(lines[i]);
          if (Object.prototype.hasOwnProperty.call(m,k)) {
            const v=m[k];
            process.stdout.write(v===undefined?"":(typeof v==="string"?v:JSON.stringify(v)));
            return;
          }
        } catch (e) {}
      }
    });
  ' "$field")"
  if [ -n "$from_out" ]; then printf '%s' "$from_out"; return 0; fi
  id="$(printf '%s\n' "$1" | sed -n 's/.*"run_id": "\([^"]*\)".*/\1/p' | tail -n 1)"
  [ -n "$id" ] || { printf ''; return 0; }
  node -e 'const fs=require("fs");const p=process.argv[1],k=process.argv[2];try{const m=JSON.parse(fs.readFileSync(p,"utf8"));const v=m[k];process.stdout.write(v===undefined?"":(typeof v==="string"?v:JSON.stringify(v)));}catch(e){process.stdout.write("")}' \
    "$AUTOPILOT_DISPATCH_RUNS_DIR/${id}.manifest.json" "$field"
}

OUT="$(run hetero/day-look/c none)"
assert_contains "$OUT" '"status": "committed"' "own --branch ref moving alone is not a main-checkout mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "…no boundary_code"

PRE_EXISTING_BEFORE="$(git -C "$SBX" rev-parse refs/heads/pre-existing)"
OUT="$(run hetero/day-look/d other)"
assert_contains "$OUT" '"status": "committed"' "(1) another branch created, moved and deleted during the round is not a mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "(1) …no boundary_code"
assert_eq "0" "$(git -C "$SBX" rev-parse --verify --quiet refs/heads/unrelated-branch >/dev/null; echo $?)" "(1) fixture: the other branch was created"
assert_neq "$PRE_EXISTING_BEFORE" "$(git -C "$SBX" rev-parse refs/heads/pre-existing)" "(1) fixture: the other branch was force-moved"
assert_eq "1" "$(git -C "$SBX" rev-parse --verify --quiet refs/heads/doomed >/dev/null; echo $?)" "(1) fixture: the other branch was deleted"

OUT="$(run hetero/day-look/t track)"
assert_contains "$OUT" '"status": "committed"' "(5) git branch -f other origin/develop is not a mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "(5) …no boundary_code"
assert_eq "origin" "$(git -C "$SBX" config --get branch.other.remote)" "(5) fixture: branch.other.remote was written"
assert_eq "refs/heads/develop" "$(git -C "$SBX" config --get branch.other.merge)" "(5) fixture: branch.other.merge was written"

OUT="$(run hetero/day-look/u deltrack)"
assert_contains "$OUT" '"status": "committed"' "(6) deleting a tracked branch is not a mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "(6) …no boundary_code"
assert_eq "1" "$(git -C "$SBX" rev-parse --verify --quiet refs/heads/tracked >/dev/null; echo $?)" "(6) fixture: the tracked branch was deleted"
assert_eq "1" "$(git -C "$SBX" config --get branch.tracked.remote >/dev/null 2>&1; echo $?)" "(6) fixture: branch.tracked.remote was removed"

OUT="$(run hetero/day-look/k corecfg)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "(7) an unrelated config key is still a mutation"
assert_contains "$OUT" 'component cfg changed' "(7) …and the delta names cfg"
git -C "$SBX" config --unset core.something

OUT="$(run hetero/day-look/arch archive)"
assert_contains "$OUT" '"status": "committed"' "sibling dispatch archive ref is bookkeeping, not a main-checkout mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "archive …no boundary_code"
assert_eq "0" "$(git -C "$SBX" rev-parse --verify --quiet refs/archive/dispatch/sibling-run-1 >/dev/null; echo $?)" "archive fixture: the sibling archive ref really exists"
git -C "$SBX" update-ref -d refs/archive/dispatch/sibling-run-1

git -C "$SBX" update-ref refs/archive/dispatch/base-run-1 "$BASE_FULL"
ARCH_BEFORE="$(git -C "$SBX" rev-parse refs/archive/dispatch/base-run-1)"
OUT="$(run hetero/day-look/ab archivebase refs/archive/dispatch/base-run-1)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "archive --base ref moving is a mutation, not bookkeeping"
assert_contains "$OUT" '"status": "boundary_rejected"' "archivebase …status boundary_rejected"
assert_neq "$ARCH_BEFORE" "$(git -C "$SBX" rev-parse refs/archive/dispatch/base-run-1)" "archivebase fixture: the --base archive ref really moved"
git -C "$SBX" update-ref -d refs/archive/dispatch/base-run-1

OUT="$(run hetero/day-look/ident identitycfg)"
assert_contains "$OUT" '"status": "committed"' "sibling identity config is bookkeeping, not a main-checkout mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "identitycfg …no boundary_code"
assert_eq "sibling" "$(git -C "$SBX" config --get user.name)" "identitycfg fixture: user.name really changed"
assert_eq "1" "$(git -C "$SBX" config --get autopilot.testidentitygate)" "identitycfg fixture: autopilot.testidentitygate really changed"
git -C "$SBX" config --unset user.name
git -C "$SBX" config --unset autopilot.testidentitygate

OUT="$(run hetero/day-look/w worktree)"
assert_contains "$OUT" '"status": "committed"' "(2) another worktree added during the round is not a mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "(2) …no boundary_code"
assert_file_exists "$TEST_TMP/other-wt" "(2) fixture: the other worktree exists"
git -C "$SBX" worktree remove --force "$TEST_TMP/other-wt" 2>/dev/null || true
git -C "$SBX" branch -D other-wt-branch >/dev/null 2>&1 || true

DEV_BEFORE="$(git -C "$SBX" rev-parse refs/heads/develop)"
OUT="$(run hetero/day-look/e develop)"
DEV_AFTER="$(git -C "$SBX" rev-parse refs/heads/develop)"
assert_contains "$OUT" '"status": "committed"' "(3) an unrelated commit on the main checkout's develop is not a mutation"
assert_not_contains "$OUT" 'main_checkout_mutated' "(3) …no boundary_code"
assert_neq "$DEV_BEFORE" "$DEV_AFTER" "(3) fixture: develop really advanced"
assert_eq "$(mf_field "$OUT" boundary_ref_advance_ignored)" "true" "(3) manifest records boundary_ref_advance_ignored"
assert_contains "$(mf_field "$OUT" boundary_ref_advance_ignored_refs)" "refs/heads/develop" "(3) …and names refs/heads/develop"

OUT="$(run hetero/day-look/s switch)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "(4) switching the main checkout's HEAD is still a mutation"
assert_contains "$OUT" 'HEAD-symref' "(4) …and the delta names the symbolic HEAD target"
git -C "$SBX" checkout -q develop

# BL-0416 (<repo>): a worktree symlink into the main checkout's node_modules; the runner (vitest/vite)
# writes node_modules/.vite-temp through it. The stat walk covers ignored files, so this is a mutation.
OUT="$(run hetero/day-look/g symlink)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "symlink write into main node_modules/.vite-temp is still a mutation"
assert_contains "$OUT" 'component walk changed' "…and the delta names the stat walk (an ignored/untracked file), no ref moved"
assert_contains "$OUT" 'Likely cause: the worktree holds symlink(s) into the main checkout (cl/node_modules -> ' "…and the message names the worktree symlink that points into the main checkout"
assert_file_exists "$SBX/node_modules/.vite-temp/vitest.config.js" "…the write really landed in the main checkout (not excused, not reverted)"
rm -f "$SBX/node_modules/.vite-temp/vitest.config.js"

OUT="$(run hetero/day-look/h insidelink)"
assert_contains "$OUT" '"status": "committed"' "neg control (c): a symlink that stays inside the worktree is no mutation and no leak"

OUT="$(run hetero/day-look/i develop)"
assert_not_contains "$OUT" 'Likely cause: the worktree holds symlink' "neg control (d): a plain develop move with no symlink gets no symlink attribution"

LEDGER="$TEST_TMP/ledger/ledger.jsonl"; mkdir -p "$TEST_TMP/ledger"
bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDGER" >/dev/null
OUT="$(DISPATCH_QUIET=1 run hetero/day-look/f none --ledger "$LEDGER" --run-id fp1 --stage implement)"
assert_contains "$OUT" 'committed' "detached run: own ref alone is fine too"
assert_not_contains "$OUT" 'main_checkout_mutated' "…detached, no mutation"
# BL-0416 explainer, direct unit cases for main_checkout_wt_symlink_leaks: path normalisation.
LIBSRC="$REPO_ROOT/scripts/lib/main-checkout-boundary.sh"
leaks() { # <lib> <main> <worktree arg>
  ( MAIN_CHECKOUT="$2"; . "$1" >/dev/null 2>&1; main_checkout_wt_symlink_leaks "$3" ) 2>&1
}
LK="$TEST_TMP/leaks"; mkdir -p "$LK/repo/node_modules" "$LK/repo-sibling/node_modules" "$LK/repo/wt/inner"
ln -s "$LK/repo-sibling/node_modules" "$LK/repo/wt/sib-link"
ln -s "$LK/repo/wt/inner" "$LK/repo/wt/self-link"
ln -s "$LK/repo/node_modules" "$LK/repo/wt/main-link"
OUT="$(leaks "$LIBSRC" "$LK/repo" "$LK/repo/wt")"
assert_not_contains "$OUT" 'sib-link' "sibling dir X/repo-sibling is not inside main checkout X/repo"
assert_contains "$OUT" 'main-link -> ' "…while a symlink into the real main checkout is still listed"
sed_mutant "$LIBSRC" "$TEST_TMP/mut-sibling.sh" 's|"$main"/\*|"$main"*|'
OUT="$(leaks "$TEST_TMP/mut-sibling.sh" "$LK/repo" "$LK/repo/wt")"
assert_contains "$OUT" 'sib-link' "neg control (sibling): prefix match without the slash lists the sibling"

OUT="$(leaks "$LIBSRC" "$LK/repo" "$LK/repo/wt/")"
assert_not_contains "$OUT" 'self-link' "trailing slash on the worktree arg: a symlink inside the worktree is no leak"
assert_contains "$OUT" 'main-link -> ' "…and a symlink into main is still listed"
sed_mutant "$LIBSRC" "$TEST_TMP/mut-slash.sh" '/^  wt="\$(readlink -m/d'
OUT="$(leaks "$TEST_TMP/mut-slash.sh" "$LK/repo" "$LK/repo/wt/")"
assert_contains "$OUT" 'self-link' "neg control (trailing slash): without normalisation the in-worktree symlink is wrongly listed"

# fleet 01M788GD negative control. The real round-scope digest ignores another branch and
# another worktree. sed 's/ = round/ = allrefs/g' restores the all-refs fingerprint (own
# branch still exempt). Those same two actions then change the digest, and that inequality
# is what the rail reports as main_checkout_mutated.
fp_digest() { fp_digest_base "$1" "${BASE_FULL:0:9}"; }
fp_digest_base() {
  (
    MAIN_CHECKOUT="$SBX"
    BRANCH="hetero/day-look/neg"
    BASE="$2"
    MAIN_CHECKOUT_FP_REF_SCOPE=round
    # shellcheck disable=SC1090
    . "$1"
    main_checkout_fingerprint
  )
}
D0="$(fp_digest "$LIBSRC")"
assert_eq "64" "${#D0}" "round-scope digest is a sha256"
git -C "$SBX" branch neg-other "$(git -C "$SBX" rev-parse HEAD)"
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: creating another branch does not change the digest"
git -C "$SBX" branch -D neg-other >/dev/null
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" worktree add -q -b neg-wt "$TEST_TMP/neg-wt" HEAD
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: adding another worktree does not change the digest"
git -C "$SBX" worktree remove --force "$TEST_TMP/neg-wt"
git -C "$SBX" branch -D neg-wt >/dev/null
# --base that names a ref is part of the round fingerprint; a third heads ref is not.
SIDE_BEFORE="$(git -C "$SBX" rev-parse refs/heads/side-branch)"
D0="$(fp_digest_base "$LIBSRC" side-branch)"
assert_eq "64" "${#D0}" "round-scope digest is a sha256 when --base names a ref"
git -C "$SBX" branch neg-unrelated "$(git -C "$SBX" rev-parse HEAD)"
D1="$(fp_digest_base "$LIBSRC" side-branch)"
assert_eq "$D0" "$D1" "round scope: an unrelated branch is not measured when --base names a different ref"
git -C "$SBX" branch -D neg-unrelated >/dev/null
git -C "$SBX" branch -f side-branch "$(git -C "$SBX" rev-parse refs/heads/develop)"
D1="$(fp_digest_base "$LIBSRC" side-branch)"
assert_neq "$D0" "$D1" "round scope: moving the --base ref changes the digest"
git -C "$SBX" branch -f side-branch "$SIDE_BEFORE"
sed_mutant "$LIBSRC" "$TEST_TMP/mut-allrefs.sh" 's/ = round/ = allrefs/g'
D0="$(fp_digest "$TEST_TMP/mut-allrefs.sh")"
assert_eq "64" "${#D0}" "all-refs mutant digest is a sha256"
git -C "$SBX" branch neg-other "$(git -C "$SBX" rev-parse HEAD)"
D1="$(fp_digest "$TEST_TMP/mut-allrefs.sh")"
assert_neq "$D0" "$D1" "neg control (all-refs): creating another branch changes the digest (would be main_checkout_mutated)"
git -C "$SBX" branch -D neg-other >/dev/null
D0="$(fp_digest "$TEST_TMP/mut-allrefs.sh")"
git -C "$SBX" worktree add -q -b neg-wt "$TEST_TMP/neg-wt" HEAD
D1="$(fp_digest "$TEST_TMP/mut-allrefs.sh")"
assert_neq "$D0" "$D1" "neg control (all-refs): adding another worktree changes the digest (would be main_checkout_mutated)"
git -C "$SBX" worktree remove --force "$TEST_TMP/neg-wt"
git -C "$SBX" branch -D neg-wt >/dev/null

# Per-branch tracking keys are not part of the round-scope config hash, whatever branch they
# name: parallel rails share the config, and a sibling's --branch can be this round's --base or
# the checkout branch (fleet 01M9CTAVMQ5). Two-level branch.<var> and every other section are.
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" branch -f neg-track origin/develop >/dev/null
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: git branch -f from origin/develop does not change the digest"
git -C "$SBX" branch -D neg-track >/dev/null
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" worktree add -q -b neg-wt-track "$TEST_TMP/neg-wt-track" origin/develop
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: worktree add -b from origin/develop does not change the digest"
git -C "$SBX" worktree remove --force "$TEST_TMP/neg-wt-track"
git -C "$SBX" branch -D neg-wt-track >/dev/null
git -C "$SBX" branch neg-del origin/develop >/dev/null
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" branch -D neg-del >/dev/null
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: deleting a tracked branch does not change the digest"
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" config core.fingerprintprobe 1
D1="$(fp_digest "$LIBSRC")"
assert_neq "$D0" "$D1" "round scope: an unrelated config section still changes the digest"
git -C "$SBX" config --unset core.fingerprintprobe
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" config branch.autosetupmerge false
D1="$(fp_digest "$LIBSRC")"
assert_neq "$D0" "$D1" "round scope: a two-level branch.<var> setting still changes the digest"
git -C "$SBX" config --unset branch.autosetupmerge
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" config branch.develop.description keep
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: the checkout branch's branch.<name>.* is omitted too (fleet 01M9CTAVMQ5)"
git -C "$SBX" config --unset branch.develop.description
D0="$(fp_digest "$LIBSRC")"
D0b="$(fp_digest_base "$LIBSRC" side-branch)"
git -C "$SBX" config branch.side-branch.description side
D1="$(fp_digest "$LIBSRC")"
D1b="$(fp_digest_base "$LIBSRC" side-branch)"
assert_eq "$D0" "$D1" "round scope: branch.<other>.* is omitted when that branch is neither HEAD nor --base"
assert_eq "$D0b" "$D1b" "round scope: branch.<base>.* is omitted too — a sibling rail's --branch may be this round's --base"
git -C "$SBX" config --unset branch.side-branch.description

# Negative control for the config filter. sed 's/cfgfilter=round/cfgfilter=fullcfg/'
# restores the full config hash and leaves ref scope round. The origin/develop case
# above is then a digest change, which the rail reports as main_checkout_mutated.
sed_mutant "$LIBSRC" "$TEST_TMP/mut-fullcfg.sh" 's/cfgfilter=round/cfgfilter=fullcfg/'
D0="$(fp_digest "$TEST_TMP/mut-fullcfg.sh")"
assert_eq "64" "${#D0}" "full-config mutant digest is a sha256"
git -C "$SBX" branch -f neg-full origin/develop >/dev/null
D1="$(fp_digest "$TEST_TMP/mut-fullcfg.sh")"
assert_neq "$D0" "$D1" "neg control (full config): git branch -f from origin/develop changes the digest (would be main_checkout_mutated)"
git -C "$SBX" branch -D neg-full >/dev/null

# fleet 01M9CTAVMQ5 (parallel rails): a sibling creates its own branch and worktree while this
# round runs. Its branch.<sibling>.* tracking keys (branch.autoSetupMerge, remote-tracking start
# point) and the worktree keys git writes into the shared config (extensions.worktreeConfig;
# extensions.relativeworktrees for --relative-paths rails; a sibling's own per-worktree keys
# live under .git/worktrees/<id>/ and never reach this checkout's config list) must not move the
# round digest. core.hooksPath and remote.origin.url still must.
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" worktree add -q -b sibling-cfg "$TEST_TMP/sibling-cfg-wt" origin/develop
git -C "$SBX" config extensions.worktreeConfig true
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: a sibling rail's branch keys and worktree keys do not change the digest"
git -C "$SBX" worktree remove --force "$TEST_TMP/sibling-cfg-wt"
git -C "$SBX" branch -D sibling-cfg >/dev/null
git -C "$SBX" config --unset-all extensions.worktreeConfig

D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" config core.hooksPath "$TEST_TMP/probe-hooks"
D1="$(fp_digest "$LIBSRC")"
assert_neq "$D0" "$D1" "round scope: core.hooksPath still changes the digest"
git -C "$SBX" config --unset core.hooksPath

D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" config remote.origin.url "$TEST_TMP/other-origin.git"
D1="$(fp_digest "$LIBSRC")"
assert_neq "$D0" "$D1" "round scope: remote.origin.url still changes the digest"
git -C "$SBX" config remote.origin.url "$TEST_TMP/origin.git"

# Fleet 01M9J96TG5: dispatch_residue_closeout's end sweep removes ANOTHER round's merged worktree
# (git worktree remove + git branch -D) after this round's fingerprint was taken. Round scope does
# not measure it, so the digest must not move — otherwise every sweep would report
# main_checkout_mutated against the round that just finished.
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" worktree add -q -b other-round-merged "$TEST_TMP/other-round-wt" HEAD
git -C "$TEST_TMP/other-round-wt" commit -q --allow-empty -m "merged by another round" >/dev/null 2>&1
git -C "$SBX" worktree remove --force "$TEST_TMP/other-round-wt"
git -C "$SBX" branch -D other-round-merged >/dev/null
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "round scope: another round's merged worktree and branch removal do not change the digest"

# Negative control: the pair above is only meaningful if a mid-round mutation of the SAME kind does
# move the digest. Add another round's worktree, take the fingerprint with it present, then remove
# it — under round scope the digest is unchanged by the add and unchanged by the removal, so the
# control has to compare against a mutation round scope DOES measure: the checkout's own branch.
git -C "$SBX" worktree add -q -b other-round-merged "$TEST_TMP/other-round-wt" HEAD
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" branch -D other-round-merged >/dev/null 2>&1
git -C "$SBX" worktree remove --force "$TEST_TMP/other-round-wt" >/dev/null 2>&1
D1="$(fp_digest "$LIBSRC")"
assert_eq "$D0" "$D1" "neg control: the same add-then-remove pair, fingerprinted mid-flight, is also no mutation"
git -C "$SBX" branch -D other-round-merged >/dev/null 2>&1
git -C "$SBX" worktree remove --force "$TEST_TMP/other-round-wt" >/dev/null 2>&1
# …and the control that proves the digest is not simply frozen: moving the checkout's own branch
# between the two readings changes it.
D0="$(fp_digest "$LIBSRC")"
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "own branch moved" >/dev/null
D1="$(fp_digest "$LIBSRC")"
assert_neq "$D0" "$D1" "neg control: the digest is not frozen — moving the checkout's own branch changes it"
git -C "$SBX" reset -q --hard HEAD~1 >/dev/null

# PM 01MABBGECX: unrelated ref advances during a round are ignored; this run's
# commits landing on a main-checkout ref, a HEAD switch, and a working-tree edit
# still reject. Each positive case has a mutant that drops the ignore rule.
OUT="$(run hetero/day-look/mf mergefile)"
assert_contains "$OUT" '"status": "committed"' "positive: unrelated file merge into develop stays committed"
assert_not_contains "$OUT" 'main_checkout_mutated' "positive: mergefile no boundary_code"
assert_eq "$(mf_field "$OUT" boundary_ref_advance_ignored)" "true" "positive: mergefile manifest records ignored advance"
assert_file_exists "$SBX/foreign-merge.txt" "positive: mergefile fixture landed the foreign file"

OUT="$(run hetero/day-look/ft fetch)"
assert_contains "$OUT" '"status": "committed"' "positive: fetch updating a remote ref stays committed"
assert_not_contains "$OUT" 'main_checkout_mutated' "positive: fetch no boundary_code"

OUT="$(run hetero/day-look/nt notes)"
assert_contains "$OUT" '"status": "committed"' "positive: unrelated notes ref advance stays committed"
assert_not_contains "$OUT" 'main_checkout_mutated' "positive: notes no boundary_code"
assert_eq "$(mf_field "$OUT" boundary_ref_advance_ignored)" "true" "positive: notes manifest records ignored advance"
assert_contains "$(mf_field "$OUT" boundary_ref_advance_ignored_refs)" "refs/notes/" "positive: notes list names the notes ref"

OUT="$(run hetero/day-look/mr mergerun)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "reverse: merging this run's commit into develop still rejects"
assert_contains "$OUT" '"status": "boundary_rejected"' "reverse: mergerun status boundary_rejected"
git -C "$SBX" reset -q --hard "$DEV_AFTER" >/dev/null 2>&1 || git -C "$SBX" reset -q --hard HEAD~1 >/dev/null

OUT="$(run hetero/day-look/sw2 switch)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "reverse: switching the main checkout HEAD still rejects"
git -C "$SBX" checkout -q develop

OUT="$(run hetero/day-look/ed editfile)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "reverse: editing a main-checkout working-tree file still rejects"
git -C "$SBX" checkout -q -- README-fp.txt

# Negative control: drop the ignore call. The unrelated-develop positive case
# must turn red (boundary_rejected) when the fix is absent.
MUT_ROOT="$TEST_TMP/mut-rail"
mkdir -p "$MUT_ROOT"
cp -a "$REPO_ROOT/scripts" "$MUT_ROOT/scripts"
# dispatch-hetero.sh sources siblings by SELF_DIR; keep the rest of the repo reachable.
# docs/ is required: D2 reads platform-capabilities.json relative to SELF_DIR/..
for _d in hooks skills references platforms mods docs src; do
  [ -e "$REPO_ROOT/$_d" ] && ln -s "$REPO_ROOT/$_d" "$MUT_ROOT/$_d"
done
sed_mutate "$MUT_ROOT/scripts/dispatch-hetero.sh" 's/ignored_refs="\$(main_checkout_ref_advance_ignorable/ignored_refs="$(false \&\& main_checkout_ref_advance_ignorable/'
SCRIPT_SAVE="$SCRIPT"
SCRIPT="$MUT_ROOT/scripts/dispatch-hetero.sh"
OUT="$(run hetero/day-look/neg develop)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "neg control: without the ignore rule an unrelated develop advance rejects"
assert_contains "$OUT" '"status": "boundary_rejected"' "neg control: …status boundary_rejected"
git -C "$SBX" reset -q --hard HEAD~1 >/dev/null 2>&1 || true

OUT="$(run hetero/day-look/negmf mergefile)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "neg control: without the ignore rule an unrelated file merge rejects"
assert_contains "$OUT" '"status": "boundary_rejected"' "neg control: mergefile …status boundary_rejected"
git -C "$SBX" reset -q --hard HEAD~1 >/dev/null 2>&1 || true
rm -f "$SBX/foreign-merge.txt"

OUT="$(run hetero/day-look/negnt notes)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "neg control: without the ignore rule an unrelated notes advance rejects"
assert_contains "$OUT" '"status": "boundary_rejected"' "neg control: notes …status boundary_rejected"

OUT="$(run hetero/day-look/negft fetch)"
assert_contains "$OUT" '"status": "committed"' "neg control: fetch of a remote ref stays committed even without the ignore rule (remotes are outside the fingerprint)"
SCRIPT="$SCRIPT_SAVE"

# Tracked `git ls-files` past MAX_ARG_STRLEN (128KiB per argv). Passing it via
# awk -v never execs awk, the untracked walk is empty on both sides of a HEAD
# fast-forward, and an untracked edit is fail-open. The list is a temp file.
BIG="$TEST_TMP/big-arg-repo"
mkdir -p "$BIG"
git -C "$BIG" init -q -b develop
BIG_N="$BIG" python3 - <<'PY'
import os
root = os.path.join(os.environ["BIG_N"], "bulk")
os.makedirs(root, exist_ok=True)
for i in range(2500):
    with open(os.path.join(root, f"{i:04d}-" + "n" * 80), "w", encoding="ascii") as fh:
        fh.write("x\n")
PY
git -C "$BIG" add -A
git -C "$BIG" -c user.email=t@t -c user.name=t commit -q -m "bulk tracked"
printf 'node_modules/\n' >> "$BIG/.git/info/exclude"
SBX_SAVE="$SBX"
BASE_SAVE="$BASE_FULL"
SBX="$BIG"
BASE_FULL="$(git -C "$BIG" rev-parse HEAD)"
OUT="$(run hetero/day-look/bigarg develop_untracked)"
assert_contains "$OUT" '"boundary_code": "main_checkout_mutated"' "arg-max: an untracked edit beside an ignorable HEAD advance still rejects"
assert_contains "$OUT" '"status": "boundary_rejected"' "arg-max: …status boundary_rejected"
assert_not_contains "$OUT" 'Argument list too long' "arg-max: awk is started; the tracked list is not an argv"
assert_file_exists "$BIG/zzz-untracked-leak.txt" "arg-max: fixture wrote the untracked file"
git -C "$BIG" reset -q --hard HEAD~1
rm -f "$BIG/zzz-untracked-leak.txt"

# Negative control: put the awk -v form back. The same fixture must fail open
# and the shell must report that awk could not be executed.
MUT_ARG="$TEST_TMP/mut-arg"
mkdir -p "$MUT_ARG"
cp -a "$REPO_ROOT/scripts" "$MUT_ARG/scripts"
for _d in hooks skills references platforms mods docs src; do
  [ -e "$REPO_ROOT/$_d" ] && ln -s "$REPO_ROOT/$_d" "$MUT_ARG/$_d"
done
python3 - "$MUT_ARG/scripts/lib/main-checkout-boundary.sh" <<'PY'
import pathlib, sys
p = pathlib.Path(sys.argv[1])
text = p.read_text()
start = text.index("_fp_walk_untracked() {")
end = text.index("_fp_idx_flags() {")
old = r'''_fp_walk_untracked() {
  local repo="$1"
  local tracked
  tracked="$(git -C "$repo" ls-files 2>/dev/null | LC_ALL=C sort)"
  find "$repo" -xdev \( -path "$repo/.git" -prune -o -path "$repo/.claude/worktrees" -prune \) -o -printf '%P\t%y\t%m\t%s\t%T@\t%l\n' 2>/dev/null \
    | awk -F '\t' -v tracked="$tracked" '
        BEGIN {
          n = split(tracked, t, "\n")
          for (i = 1; i <= n; i++) if (t[i] != "") T[t[i]] = 1
        }
        $1 == "" { next }
        $2 == "d" { next }
        $1 in T { next }
        { print }
      ' | LC_ALL=C sort
}

'''
p.write_text(text[:start] + old + text[end:])
PY
SCRIPT="$MUT_ARG/scripts/dispatch-hetero.sh"
OUT="$(run hetero/day-look/bigargneg develop_untracked)"
assert_contains "$OUT" 'Argument list too long' "neg control: awk -v of the tracked list does not exec"
assert_contains "$OUT" '"status": "committed"' "neg control: the untracked edit is fail-open when the walk is empty"
assert_not_contains "$OUT" 'main_checkout_mutated' "neg control: …no boundary_code"
SCRIPT="$SCRIPT_SAVE"
SBX="$SBX_SAVE"
BASE_FULL="$BASE_SAVE"

finalize_test
