# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Closeout contract (fleet 01MA5P31X7ZBGZS5WVABSE8FGR):
#  (a) a committed tip keeps its worktree, result JSON carries "kept": true + "path"
#  (b) no_commit (no_op) still removes the worktree
#  (c) lane-end removes the kept committed worktree even with build junk left behind: the
#      residue cleanliness check passes the rail's per-worktree core.excludesFile
#      (<gitdir>/autopilot-build-junk-exclude), or target/ etc. read dirty and removal is
#      refused (exclude-file-closeout-mismatch fix)
#  (d) build junk (target/ .scratch/ node_modules/ .target-local/) never enters the commit
#  (e) negative control: with the keep condition removed, (a) goes red (run on a mutant COPY
#      of dispatch-residue.js outside the repo; nothing mutated is committed)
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

# (c) lane-end removes the kept committed worktree even with build junk left behind. The rail
# leaves its per-worktree exclude file (<gitdir>/autopilot-build-junk-exclude) in the worktree
# gitdir; the residue closeout must pass -c core.excludesFile=<that file> on its cleanliness
# check and its worktree remove, or target/ etc. read dirty and removal is refused
# (exclude-file-closeout-mismatch fix, fleet 01MA5P31X7ZBGZS5WVABSE8FGR).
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
assert_eq "$(jget "$COUT" worktree.kept)" false "(c) lane-end removed the junk-carrying worktree"
[ ! -d "$LWT" ] || fail "(c) lane-end left the worktree on disk"
git -C "$SBX" worktree list --porcelain | grep -qxF "worktree $LWT" \
  && fail "(c) git still lists the removed worktree" || true

# (e) negative control on a mutant copy: no committed_tip keep => closeout removes the worktree
MUT="$TEST_TMP/mut-lib"; mkdir -p "$MUT"; cp "$REPO_ROOT"/scripts/lib/*.js "$MUT"/ 2>/dev/null
# Portable rewrite (node, not GNU-only sed -i): disable the tip guard. Target the CURRENT shape
# (`if (tipGuard) {`); the old pattern (`if (outcome === 'committed' && ...)`) no longer exists
# in dispatch-residue.js and a stale target makes this control fail unconditionally.
node -e '
const fs = require("fs");
const f = process.argv[1];
const src = fs.readFileSync(f, "utf8");
const out = src.replace("if (tipGuard) {", "if (false) {");
if (out === src) { console.error("mutant target not found"); process.exit(1); }
fs.writeFileSync(f, out);
' "$MUT/dispatch-residue.js" || fail "(e) mutant was not produced"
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
