#!/usr/bin/env bash
# Closeout contract (fleet 01MA5P31X7ZBGZS5WVABSE8FGR):
#  (a) a committed tip keeps its worktree, result JSON carries "kept": true + "path"
#  (b) no_commit (no_op) still removes the worktree
#  (d) build junk (target/ .scratch/ node_modules/ .target-local/) never enters the commit
#  (e) negative control: with the keep condition removed, (a) goes red (run on a mutant COPY
#      of dispatch-residue.js outside the repo; nothing mutated is committed)
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"; WTP="$TEST_TMP/wts"
mkdir -p "$SBX" "$WTP"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t; git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; printf 'add a file\n' > "$PROMPT"

mkstub() { # name body
  local f="$TEST_TMP/$1"
  printf '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n%s\nnode -e '"'"'process.stdout.write(JSON.stringify({text:"done",stopReason:"EndTurn"})+"\\n")'"'"'\nexit 0\n' "$2" > "$f"
  chmod +x "$f"; printf '%s' "$f"
}
run_grok() { # stub branch task
  (cd "$SBX" && env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID "$SCRIPT" --fleet-task "$3" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
      --grok-bin "$1" --branch "$2" --prompt-file "$PROMPT" --worktree-parent "$WTP" --context-window off 2>&1)
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }

STUB_C="$(mkstub grok-commit 'echo feature > feature.txt; mkdir -p target .scratch node_modules/p .target-local; echo o > target/x.o; echo s > .scratch/y; echo m > node_modules/p/i.js; echo t > .target-local/z')"
OUT="$(run_grok "$STUB_C" feat/keep-a 01MA5P31X7ZBGZS5WVABSE8FA1)"; J="$(last_json "$OUT")"
assert_eq "$(jget "$J" status)" committed "(a) status committed"
KPATH="$(jget "$J" path)"
assert_eq "$(jget "$J" kept)" true "(a) result JSON kept:true"
[ -n "$KPATH" ] && [ -d "$KPATH" ] || fail "(a) result path is a live worktree dir ($KPATH)"
git -C "$SBX" worktree list --porcelain | grep -qxF "worktree $KPATH" || fail "(a) git still lists the kept worktree"
# (d) junk never committed (status committed above also proves the wrapper judged the tree clean)
FILES="$(git -C "$SBX" show --name-only --format= "feat/keep-a")"
assert_contains "$FILES" feature.txt "(d) real file committed"
for junk in target/ .scratch/ node_modules/ .target-local/; do
  assert_not_contains "$FILES" "$junk" "(d) $junk not in commit"
done

# (b) no_commit: worktree gone
STUB_N="$(mkstub grok-noop ':')"
OUT="$(run_grok "$STUB_N" feat/keep-b 01MA5P31X7ZBGZS5WVABSE8FA2)"; J="$(last_json "$OUT")"
assert_eq "$(jget "$J" status)" no_op "(b) status no_op"
NB="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree .*/keep-b' || true)"
assert_eq "$NB" 0 "(b) no_op worktree removed"
assert_eq "$(jget "$J" kept)" "" "(b) no kept field on no_op"

# (e) negative control on a mutant copy: no committed_tip keep => closeout removes the worktree
MUT="$TEST_TMP/mut-lib"; mkdir -p "$MUT"; cp "$REPO_ROOT"/scripts/lib/*.js "$MUT"/ 2>/dev/null
sed -i "s/if (outcome === 'committed' && input.phase !== 'post-merge' \&\& input.phase !== 'lane-end') {/if (false) {/" "$MUT/dispatch-residue.js"
grep -q "if (false) {" "$MUT/dispatch-residue.js" || fail "(e) mutant was not produced"
land="$TEST_TMP/neg"; mkdir -p "$land"; git -C "$land" init -q -b develop
git -C "$land" config user.email t@t; git -C "$land" config user.name t
git -C "$land" commit -q --allow-empty -m base
nwt="$TEST_TMP/neg-wt"; git -C "$land" worktree add -q -b fix/neg "$nwt"
echo x > "$nwt/x.txt"; git -C "$nwt" add x.txt; git -C "$nwt" commit -q -m x
tip="$(git -C "$nwt" rev-parse HEAD)"
node "$MUT/dispatch-residue.js" closeout --repo "$land" --run neg-1 --branch fix/neg --tip "$tip" \
  --worktree "$nwt" --outcome committed --integration-ref develop >"$TEST_TMP/neg.json" 2>/dev/null
[ ! -d "$nwt" ] && echo "NEG-CONTROL: mutant removed the committed worktree (red as expected)" \
  || fail "(e) mutant still kept the worktree: control is not discriminating"
node "$REPO_ROOT/scripts/lib/dispatch-residue.js" closeout --repo "$land" --run neg-2 --branch fix/neg --tip "$tip" \
  --worktree "$nwt" --outcome committed --integration-ref develop >/dev/null 2>&1
finalize_test
