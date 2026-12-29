# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Closeout contract (fleet 01MA5P31X7ZBGZS5WVABSE8FGR):
#  (a) a committed tip keeps its worktree, result JSON carries "kept": true + "path"
#  (b) no_commit (no_op) keeps the worktree (record-only closeout), result JSON "kept": true
#  (c) lane-end keeps the committed worktree even with build junk left behind: closeout is
#      record-only, so worktree.kept is true, the directory stays, and git still lists it
#  (d) build junk (target/ .scratch/ node_modules/ .target-local/) never enters the commit
#  (e) negative control: restoring a real `git worktree remove --force` at the
#      closeout_record_only site in a mutant COPY of dispatch-residue.js deletes the worktree
#      (run outside the repo; nothing mutated is committed)
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): this suite
# must not create the shipped per-uid default under a shared /tmp — on a read-only-/tmp host the
# default fails the 0700/owner check and every dispatch dies precondition_failed. Same pin the
# sibling suites (dispatch-hetero-ticket-lock, -fail-line) use.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task open-state probe (fleet-task-ref.js) reads $FLEET_BIN, and
# on a host with a real fleet binary the fixture task ids below answer not_found — every dispatch
# would die precondition_failed before any closeout case runs. Same stub the sibling end-to-end
# suites use (dispatch-hetero-effort-rejected, -mirror-sync, -fail-line).
FLEET_STUB="$TEST_TMP/fleet-open"
cat > "$FLEET_STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "whoami" ]; then
  printf '%s\n' '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
printf '%s\n' '{"status":"open"}'
exit 0
EOF
chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# The deny sandbox (non-Claude worker isolation via bwrap) cannot nest inside this suite's own
# sandbox; the closeout contract is not the subject of that gate (same pin the sibling dispatch
# suites use where bwrap cannot nest).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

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
  (cd "$SBX" && env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID "$SCRIPT" --fleet-task "$3" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
      --grok-bin "$1" --branch "$2" --prompt-file "$PROMPT" --worktree-parent "$WTP" --context-window off 2>&1)
}
run_grok_root() { # stub branch task root
  (cd "$SBX" && AUTOPILOT_WORKTREE_ROOT_RUN_ID="$4" env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID "$SCRIPT" --fleet-task "$3" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
      --grok-bin "$1" --branch "$2" --prompt-file "$PROMPT" --worktree-parent "$WTP" --context-window off 2>&1)
}
last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }

STUB_C="$(mkstub grok-commit 'echo feature > feature.txt; mkdir -p target .scratch node_modules/p .target-local .tmp/x; echo cache > .tmp/x/y; echo o > target/x.o; echo s > .scratch/y; echo m > node_modules/p/i.js; echo t > .target-local/z')"
OUT="$(run_grok "$STUB_C" feat/keep-a 01MA5P31X7ZBGZS5WVABSE8FA1)"; J="$(last_json "$OUT")"
assert_eq "$(jget "$J" status)" committed "(a) status committed"
KPATH="$(jget "$J" path)"
assert_eq "$(jget "$J" kept)" true "(a) result JSON kept:true"
[ -n "$KPATH" ] && [ -d "$KPATH" ] || fail "(a) result path is a live worktree dir ($KPATH)"
git -C "$SBX" worktree list --porcelain | grep -qxF "worktree $KPATH" || fail "(a) git still lists the kept worktree"
# (d) junk never committed (status committed above also proves the wrapper judged the tree clean)
FILES="$(git -C "$SBX" show --name-only --format= "feat/keep-a")"
assert_contains "$FILES" feature.txt "(d) real file committed"
for junk in target/ .scratch/ node_modules/ .target-local/ .tmp/; do
  assert_not_contains "$FILES" "$junk" "(d) $junk not in commit"
done

# (b) no_commit: worktree kept (record-only closeout)
STUB_N="$(mkstub grok-noop ':')"
OUT="$(run_grok "$STUB_N" feat/keep-b 01MA5P31X7ZBGZS5WVABSE8FA2)"; J="$(last_json "$OUT")"
assert_eq "$(jget "$J" status)" no_op "(b) status no_op"
BPATH="$(jget "$J" path)"
[ -n "$BPATH" ] && [ -d "$BPATH" ] || fail "(b) result path is not a live worktree dir ($BPATH)"
NB="$(git -C "$SBX" worktree list --porcelain | grep -cxF "worktree $BPATH" || true)"
assert_eq "$NB" 1 "(b) no_op worktree kept (exactly one in git worktree list)"
assert_eq "$(jget "$J" kept)" true "(b) kept:true on no_op"

# (c) lane-end keeps the committed worktree even with build junk left behind: closeout is
# record-only (closeout_record_only), so the junk-carrying tree stays on disk and in
# `git worktree list` with worktree.kept true, whatever the cleanliness check would say.
LWT="$TEST_TMP/junk-wt"; git -C "$SBX" worktree add -q -b feat/junk-c "$LWT"
echo j > "$LWT/j.txt"; git -C "$LWT" add j.txt; git -C "$LWT" commit -q -m j
mkdir -p "$LWT/target" "$LWT/.scratch" "$LWT/node_modules/p" "$LWT/.target-local"
echo o > "$LWT/target/x.o"; echo s > "$LWT/.scratch/y"; echo m > "$LWT/node_modules/p/i.js"; echo t > "$LWT/.target-local/z"
JGD="$(git -C "$LWT" rev-parse --absolute-git-dir)"
printf 'target/\n.target-local/\n.scratch/\nnode_modules/\n' > "$JGD/autopilot-build-junk-exclude"
CTIP="$(git -C "$LWT" rev-parse HEAD)"
COUT="$(node "$REPO_ROOT/scripts/lib/dispatch-residue.js" closeout --repo "$SBX" --run junk-c \
  --branch feat/junk-c --tip "$CTIP" --worktree "$LWT" --outcome committed \
  --phase lane-end --integration-ref develop 2>/dev/null)"
assert_eq "$(jget "$COUT" worktree.kept)" true "(c) lane-end kept the junk-carrying worktree"
[ -d "$LWT" ] || fail "(c) lane-end removed the worktree from disk"
git -C "$SBX" worktree list --porcelain | grep -qxF "worktree $LWT" \
  || fail "(c) git no longer lists the kept worktree"

# (e) negative control on a mutant copy: restore a real `git worktree remove --force` at the
# closeout_record_only site (in the mutant copy only) => closeout deletes the worktree, so
# (c)'s kept:true / dir-exists / still-listed assertions would go red on deleting code.
# Mirror the repo layout (scripts/lib + src/status): worktree-removal-log.js requires
# ../../src/status/git-env, which a flat lib copy cannot resolve (fail-open, kept).
MUT="$TEST_TMP/mut-tree/scripts/lib"; mkdir -p "$MUT" "$TEST_TMP/mut-tree/src/status"
cp "$REPO_ROOT"/scripts/lib/*.js "$MUT"/ 2>/dev/null
cp "$REPO_ROOT/src/status/git-env.js" "$TEST_TMP/mut-tree/src/status/" 2>/dev/null
# Portable rewrite (node, not GNU-only sed -i): replace the record-only branch with a real
# removal. If the target shape is gone the mutant is not produced and the control fails.
node -e '
const fs = require("fs");
const f = process.argv[1];
const src = fs.readFileSync(f, "utf8");
const target = "        } else {\n          worktreeKept = true;\n          reasons.push(\x27closeout_record_only\x27);\n        }";
if (!src.includes(target)) { console.error("mutant target not found"); process.exit(1); }
const repl = [
  "        } else {",
  "          const _mutRemoved = git(repo, [\x27worktree\x27, \x27remove\x27, \x27--force\x27, \x27--\x27, worktree]);",
  "          if (_mutRemoved.status === 0 && !fs.existsSync(worktree)) {",
  "            worktreeKept = false;",
  "            reasons.push(\x27mutant_worktree_remove\x27);",
  "          } else {",
  "            worktreeKept = true;",
  "            reasons.push(\x27mutant_remove_failed\x27);",
  "          }",
  "        }",
].join("\n");
const out = src.replace(target, repl);
if (out === src || out.includes("closeout_record_only")) { console.error("mutant was not produced"); process.exit(1); }
fs.writeFileSync(f, out);
' "$MUT/dispatch-residue.js" || fail "(e) mutant was not produced"
grep -q "worktree.*remove.*--force" "$MUT/dispatch-residue.js" || fail "(e) mutant was not produced"
grep -q "closeout_record_only" "$MUT/dispatch-residue.js" && fail "(e) mutant still has closeout_record_only" || true
land="$TEST_TMP/neg"; mkdir -p "$land"; git -C "$land" init -q -b develop
git -C "$land" config user.email t@t; git -C "$land" config user.name t
git -C "$land" commit -q --allow-empty -m base
nwt="$TEST_TMP/neg-wt"; git -C "$land" worktree add -q -b fix/neg "$nwt"
echo x > "$nwt/x.txt"; git -C "$nwt" add x.txt; git -C "$nwt" commit -q -m x
tip="$(git -C "$nwt" rev-parse HEAD)"
node "$MUT/dispatch-residue.js" closeout --repo "$land" --run neg-1 --branch fix/neg --tip "$tip" \
  --worktree "$nwt" --outcome committed --phase lane-end --integration-ref develop >"$TEST_TMP/neg.json" 2>/dev/null
[ ! -d "$nwt" ] && echo "NEG-CONTROL: mutant restoring worktree remove deleted the worktree (red as expected)" \
  || fail "(e) mutant restoring worktree remove still kept the worktree: control is not discriminating"
# (f) five no-commit dispatches under one root all succeed: closeout-kept
# trees (record-only) no longer occupy the per-root budget.
F_PATHS=""
for i in 1 2 3 4 5; do
  OUT="$(run_grok_root "$STUB_N" "feat/keep-f$i" "01MAEJYZDRT45WT106MRXJZZ${i}X" keep-f)"
  J="$(last_json "$OUT")"
  assert_eq "$(jget "$J" status)" no_op "(f) dispatch $i under shared root is no_op, not resource_budget_exceeded"
  P="$(jget "$J" path)"
  [ -n "$P" ] && [ -d "$P" ] || fail "(f) dispatch $i kept worktree missing: $P"
  F_PATHS="$F_PATHS $P"
done
# (g) negative control: with the closeout records removed, four kept trees
# occupy the budget again and the fifth dispatch is refused.
for i in 1 2 3 4; do
  OUT="$(run_grok_root "$STUB_N" "feat/keep-g$i" "01MAEJYZDRT45WT106MRXJZZ${i}Y" keep-g)"
  assert_eq "$(jget "$(last_json "$OUT")" status)" no_op "(g) setup dispatch $i is no_op"
done
G_COMMON="$(git -C "$SBX" rev-parse --path-format=absolute --git-common-dir)"
rm -f "$G_COMMON"/autopilot/residue/*.json
OUT="$(run_grok_root "$STUB_N" feat/keep-g5 01MAEJYZDRT45WT106MRXJZZ6X keep-g)"
assert_contains "$OUT" '"resource_budget"' "(g) fifth dispatch blocked once closeout records are gone"
assert_contains "$OUT" '"status": "precondition_failed"' "(g) blocked dispatch is precondition_failed"

# (h) re-dispatch the same (empty) branch after the mainline advanced: a
# -c<nonce> branch starts at the new base; old tree and branch are untouched.
H_OUT="$(run_grok_root "$STUB_N" feat/reuse-h 01MAEJYZDRT45WT106MRXJZZ7X keep-h)"
H_J="$(last_json "$H_OUT")"
assert_eq "$(jget "$H_J" status)" no_op "(h) first empty dispatch is no_op"
H_PATH="$(jget "$H_J" path)"
H_OLD_TIP="$(git -C "$SBX" rev-parse refs/heads/feat/reuse-h)"
git -C "$SBX" commit -q --allow-empty -m advance
NEW_BASE="$(git -C "$SBX" rev-parse HEAD)"
H2_OUT="$(cd "$SBX" && AUTOPILOT_WORKTREE_ROOT_RUN_ID=keep-h env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID "$SCRIPT" --fleet-task 01MAEJYZDRT45WT106MRXJZZ8X --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
  --grok-bin "$STUB_N" --branch feat/reuse-h --base "$NEW_BASE" --reuse-branch --prompt-file "$PROMPT" --worktree-parent "$WTP" --context-window off 2>&1)"
H2_J="$(last_json "$H2_OUT")"
assert_eq "$(jget "$H2_J" status)" no_op "(h) re-dispatch of stale empty branch succeeds"
H2_PATH="$(jget "$H2_J" path)"
case "$(git -C "$H2_PATH" symbolic-ref --short HEAD)" in feat/reuse-h-c*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;; *) fail "(h) new branch is not feat/reuse-h-c*: $(git -C "$H2_PATH" symbolic-ref --short HEAD)" ;; esac
assert_eq "$(git -C "$H2_PATH" rev-parse HEAD)" "$NEW_BASE" "(h) continuation starts at the new base"
[ -d "$H_PATH" ] || fail "(h) old worktree was removed"
assert_eq "$(git -C "$SBX" rev-parse refs/heads/feat/reuse-h)" "$H_OLD_TIP" "(h) old branch tip unchanged"
# (i) lifecycle blockers (the same worktreeBlockers/branchBlockers issue and
# check both use): a closeout-kept owned worktree and its no-own-commit
# branch are not blockers while the closeout record exists; removing the
# record makes both blockers reappear.
I_WT="$TEST_TMP/i-wt"; git -C "$SBX" worktree add -q -b hetero/keep-i "$I_WT" develop
I_BASE="$(git -C "$SBX" rev-parse develop)"; I_TIP="$(git -C "$I_WT" rev-parse HEAD)"
{
  printf 'created_at=%s\n' "$(date +%s)"
  printf 'branch=%s\n' "hetero/keep-i"
  printf 'base_sha=%s\n' "$I_BASE"
  printf 'run_id=%s\n' "keep-i"
  printf 'root_run_id=%s\n' "keep-i"
  printf 'loop_id=%s\n' "keep-i-loop"
  printf 'schema=2\n'
} > "$I_WT/.autopilot-worktree"
: > "$I_WT/.autopilot-worktree.lock"
printf '%s\n' dirty > "$I_WT/dirty.txt"
node "$REPO_ROOT/scripts/lib/dispatch-residue.js" closeout --repo "$SBX" --run keep-i \
  --branch hetero/keep-i --tip "$I_TIP" --worktree "$I_WT" --outcome no_op \
  --phase dispatch --integration-ref develop --base-sha "$I_BASE" >/dev/null 2>&1
node - "$REPO_ROOT" "$SBX" "$I_WT" "$I_TIP" <<'NODE'
const path = require("path");
const L = require(path.join(process.argv[2], "scripts", "lifecycle-residue-receipt"));
const ctx = L.repoContext(process.argv[3]);
const scan = { owned: [{ path: process.argv[4], state: "dirty", reason: "worktree_not_clean" }] };
const branches = [{ name: "hetero/keep-i", tip: process.argv[5], disposition: "preserved", bundle: null, acknowledged: false }];
if (L.worktreeBlockers(ctx, scan).length !== 0) process.exit(1);
if (L.branchBlockers(ctx, branches).length !== 0) process.exit(2);
NODE
assert_exit_code "$?" "0" "(i) closeout-kept worktree and branch are not blockers"
node -e 'const fs=require("fs"),path=require("path");const d=path.join(process.argv[1],".git","autopilot","residue");for(const n of fs.readdirSync(d)){try{const v=JSON.parse(fs.readFileSync(path.join(d,n),"utf8"));if(v.worktree===process.argv[2])fs.unlinkSync(path.join(d,n))}catch{}}' "$SBX" "$I_WT"
node - "$REPO_ROOT" "$SBX" "$I_WT" "$I_TIP" <<'NODE'
const path = require("path");
const L = require(path.join(process.argv[2], "scripts", "lifecycle-residue-receipt"));
const ctx = L.repoContext(process.argv[3]);
const scan = { owned: [{ path: process.argv[4], state: "dirty", reason: "worktree_not_clean" }] };
const branches = [{ name: "hetero/keep-i", tip: process.argv[5], disposition: "preserved", bundle: null, acknowledged: false }];
if (!L.worktreeBlockers(ctx, scan).some((b) => b.kind === "dirty_worktree")) process.exit(1);
if (!L.branchBlockers(ctx, branches).some((b) => b.kind === "branch_disposition_pending")) process.exit(2);
NODE
assert_exit_code "$?" "0" "(i) removing the record restores worktree and branch blockers"
node "$REPO_ROOT/scripts/lib/dispatch-residue.js" closeout --repo "$land" --run neg-2 --branch fix/neg --tip "$tip" \
  --worktree "$nwt" --outcome committed --integration-ref develop >/dev/null 2>&1
finalize_test
