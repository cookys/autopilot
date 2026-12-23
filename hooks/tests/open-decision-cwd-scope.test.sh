# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Marker repo wins over the process cwd: `open` with no --cwd, a live session marker for a different repo -> the card is written
# into the marker's repo_root (stderr: "card routed to marker repo X（cwd 是 Y）"). A marker with no repo_root refuses (exit 17, nothing
# written). An explicit --cwd, the same repo (subdir or linked worktree), no session, or a dead marker is not rerouted.
# close/done/show look in the marker repo first, then in the cwd repo, so a card stranded there can still be closed.
# Negative controls: restoring the old write-to-cwd behavior makes the routing and refusal assertions red (mutants at the end).
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_ROOT_RUN_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID CLAUDE_SESSION_ID CODEX_THREAD_ID AUTOPILOT_PARENT_SESSION_ID
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/modes"
# Decision recall would read the real fleet card list and print its warnings; not this suite's subject.
export AUTOPILOT_DECISION_RECALL=off
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
OD="$REPO_ROOT/scripts/open-decision.js"
REAL_OD="$OD"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
ERRF="$TEST_TMP/err"
SID="bl0337"

init_repo() {
  mkdir -p "$1"
  $GIT -C "$1" init -q
  $GIT -C "$1" commit -q --allow-empty -m base
}

MARK="$TEST_TMP/mark"
OTHER="$TEST_TMP/other"
init_repo "$MARK"
init_repo "$OTHER"
mkdir -p "$MARK/sub"

write_marker() {
  # $1 repo_root (empty = omit), $2 expires offset seconds (positive = future), $3 repo_identity (empty = omit)
  node -e '
    const fs = require("fs");
    const [dir, sid, repo, offset, identity] = process.argv.slice(1);
    const now = Date.now();
    const m = {
      session_id: sid,
      level: null,
      started_at: new Date(now - 1000).toISOString(),
      expires_at: new Date(now + Number(offset) * 1000).toISOString(),
      root_run_id: "job-marker",
    };
    if (repo) m.repo_root = repo;
    if (identity) m.repo_identity = identity;
    fs.writeFileSync(dir + "/" + sid + ".json", JSON.stringify(m));
  ' "$AUTOPILOT_SESSION_MODE_DIR" "$SID" "$1" "$2" "$3"
}

IDENT="$(node -e 'const {scopeFromCwd}=require(process.argv[1]); process.stdout.write(scopeFromCwd(process.argv[2]).repo_identity)' "$REPO_ROOT/src/status/project-key.js" "$MARK")"
write_marker "$MARK" 3600 "$IDENT"

# open_at <process-cwd> [extra args...]: sets OUT RC ERR. No --cwd unless the caller passes it.
open_at() {
  local dir="$1"; shift
  OUT="$(cd "$dir" && AUTOPILOT_SESSION_ID="$SID" node "$OD" open --category goal --executor ns/cc/exec--claude --title '要改嗎' --question "Where does card ${RANDOM}${RANDOM} go?" --option "A::a" --option "B::b" --recommendation A --not-authorized irreversible "$@" 2>"$ERRF")"
  RC=$?
  ERR="$(cat "$ERRF")"
}
open_nosess() {
  local dir="$1"; shift
  OUT="$(cd "$dir" && env -u AUTOPILOT_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u CLAUDE_SESSION_ID -u CODEX_THREAD_ID node "$OD" open --category goal --executor ns/cc/exec--claude --title '要改嗎' --question "Where does card ${RANDOM}${RANDOM} go?" --option "A::a" --option "B::b" --recommendation A --not-authorized irreversible "$@" 2>"$ERRF")"
  RC=$?
  ERR="$(cat "$ERRF")"
}
njson() { find "$1/.git/autopilot/decisions" -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }

# 1. The bug: bound root (marker root_run_id), other repo, no --cwd. The card is routed to the MARK repo, exit 0.
open_at "$OTHER"
assert_eq "$RC" 0 "mismatch: exit 0"
grep -Eq '^d-[0-9a-f]{8}$' <<<"$OUT"
assert_eq "$?" 0 "mismatch: stdout is only the card id"
MIS="$OUT"
assert_contains "$ERR" "card routed to marker repo" "mismatch: routing line"
assert_contains "$ERR" "$MARK" "mismatch: names the marker repo"
assert_contains "$ERR" "$OTHER" "mismatch: names the cwd repo"
assert_eq "$(njson "$MARK")" 1 "mismatch: the card file is in the marker repo"
assert_eq "$(njson "$OTHER")" 0 "mismatch: the cwd repo has no card file"
SHOW_M="$(node "$OD" show --cwd "$MARK" 2>/dev/null)"
assert_contains "$SHOW_M" "$MIS" "mismatch: the marker repo's show lists the card"

# 2. Same repo, a subdirectory: no warning, card in the marker repo.
open_at "$MARK/sub"
assert_eq "$RC" 0 "subdir: exit 0"
assert_eq "$ERR" "" "subdir: no stderr"
assert_contains "$(node "$OD" show --cwd "$MARK" 2>/dev/null)" "$OUT" "subdir: the marker repo lists the card"

# 3. Linked worktree of the marker repo shares git-common-dir: no warning.
WT="$TEST_TMP/mark-wt"
$GIT -C "$MARK" worktree add -q "$WT" HEAD
open_at "$WT"
assert_eq "$RC" 0 "worktree: exit 0"
assert_eq "$ERR" "" "worktree: same repo identity, no warning"
assert_contains "$(node "$OD" show --cwd "$MARK" 2>/dev/null)" "$OUT" "worktree: the card is visible from the marker repo"

# 4. Explicit --cwd to the other repo is the caller naming the destination (Pointer option 1): no warning, exit 0.
open_at "$MARK" --cwd "$OTHER"
assert_eq "$RC" 0 "explicit --cwd: exit 0"
assert_eq "$ERR" "" "explicit --cwd to a different repo: no warning"
assert_contains "$(node "$OD" show --cwd "$OTHER" 2>/dev/null)" "$OUT" "explicit --cwd: the card is in the named repo"

# 5. No session id: nothing to compare, only the existing unbound note.
open_nosess "$OTHER"
assert_eq "$RC" 0 "no session: exit 0"
assert_not_contains "$ERR" "WARNING: card" "no session: no repo warning"
assert_contains "$ERR" "UNBOUND scope" "no session: the unbound note still fires"
assert_not_contains "$ERR" "$MARK" "no session: the marker repo is not named"

# 6. Expired marker, no live turn file: not this session, no repo warning.
write_marker "$MARK" -3600 "$IDENT"
open_at "$OTHER"
assert_eq "$RC" 0 "expired marker: exit 0"
assert_not_contains "$ERR" "WARNING: card" "expired marker: no repo warning"
assert_contains "$ERR" "UNBOUND scope" "expired marker: unbound note still fires"
assert_not_contains "$ERR" "$MARK" "expired marker: the dead marker repo is not named"

# 7. Marker with repo_root only (no stored repo_identity) routes the same way.
rm -f "$AUTOPILOT_SESSION_MODE_DIR/$SID.json"
write_marker "$MARK" 3600 ""
open_at "$OTHER"
assert_eq "$RC" 0 "repo_root only: exit 0"
assert_contains "$ERR" "card routed to marker repo $MARK" "repo_root only: routed to the marker repo"
assert_contains "$(node "$OD" show --cwd "$MARK" 2>/dev/null)" "$OUT" "repo_root only: card is in the marker repo"

# 8. Marker names a repo (identity) but has no repo_root: refuse, write nothing in either repo.
write_marker "" 3600 "$IDENT"
BEFORE_M="$(njson "$MARK")"; BEFORE_O="$(njson "$OTHER")"
open_at "$OTHER"
assert_eq "$RC" 17 "no repo_root: refused with exit 17"
assert_contains "$ERR" "has no repo_root" "no repo_root: says why"
assert_eq "$(njson "$MARK")" "$BEFORE_M" "no repo_root: marker repo untouched"
assert_eq "$(njson "$OTHER")" "$BEFORE_O" "no repo_root: cwd repo untouched"

# 9. close/show find a card stranded in the cwd repo while the marker names another repo.
write_marker "$MARK" 3600 "$IDENT"
STRAY="$(cd "$OTHER" && node "$OD" open --cwd "$OTHER" --category goal --executor ns/cc/exec--claude --title '要改嗎' --question "Stray card ${RANDOM}${RANDOM} here?" --option "A::a" --option "B::b" --recommendation A --not-authorized goal-change:t 2>/dev/null)"
grep -Eq '^d-[0-9a-f]{8}$' <<<"$STRAY"
assert_eq "$?" 0 "stray: a card exists in the cwd repo"
SHOWS="$(cd "$OTHER" && AUTOPILOT_SESSION_ID="$SID" node "$OD" show --id "$STRAY" 2>/dev/null)"
assert_contains "$SHOWS" "$STRAY" "stray: show --id finds it from the cwd repo"
(cd "$OTHER" && AUTOPILOT_SESSION_ID="$SID" node "$OD" close --id "$STRAY" --withdraw "test" --by tester >/dev/null 2>&1)
assert_eq "$?" 0 "stray: close finds and closes it with the marker on another repo"
CLOSED="$(node "$OD" show --id "$STRAY" --cwd "$OTHER" 2>/dev/null)"
assert_contains "$CLOSED" "closed" "stray: the stray card is now closed"
(cd "$OTHER" && AUTOPILOT_SESSION_ID="$SID" node "$OD" show --id d-00000000 >/dev/null 2>&1)
assert_eq "$?" 1 "stray: an id found in neither repo is still not found (exit 1)"

# 10. show --json names the repos the read actually walked, the marker repo first (the panel printer's
# 讀的卡庫 line prints this field): the cwd repo the marker rerouted from is read second, never dropped.
REPOS_JSON="$(cd "$OTHER" && AUTOPILOT_SESSION_ID="$SID" node "$OD" show --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const o=JSON.parse(s);process.stdout.write("repos_read="+(o.repos_read||[]).join("|")+"\ndecisions="+(o.decisions||[]).length+"\n")})')"
assert_contains "$REPOS_JSON" "repos_read=$MARK" "show --json: repos_read names the marker repo first"
assert_contains "$REPOS_JSON" "repos_read=$MARK|$OTHER" "show --json: repos_read then names the cwd repo it was rerouted from"
assert_not_contains "$REPOS_JSON" "decisions=0" "show --json: the earlier repos' cards are still listed"

# Negative controls: (a) the old behavior (no routing) writes into the cwd repo again; (b) no stray fallback cannot find the old card.
MUT="$TEST_TMP/mut"
mk_mut() {
  rm -rf "$MUT"; mkdir -p "$MUT/scripts"
  ln -s "$REPO_ROOT/src" "$MUT/src"; ln -s "$REPO_ROOT/hooks" "$MUT/hooks"
  for f in "$REPO_ROOT"/scripts/*; do
    [ "$(basename "$f")" = open-decision.js ] && continue
    ln -s "$f" "$MUT/scripts/$(basename "$f")"
  done
}
mk_mut
sed_mutant "$REAL_OD" "$MUT/scripts/open-decision.js" "s/\['open', 'close', 'done', 'show', 'list', 'redeliver'].includes(cmd)/false/" || fail "mutation (a) did not apply"
OD="$MUT/scripts/open-decision.js"
write_marker "$MARK" 3600 "$IDENT"
open_at "$OTHER"
assert_eq "$(njson "$OTHER")" 2 "mutant a: without routing the card lands in the cwd repo again (real assertion 1 would be red)"
mk_mut
sed_mutant "$REAL_OD" "$MUT/scripts/open-decision.js" "s/if (!hits.length \&\& strayFallbackCwd) hits = hitsIn(strayFallbackCwd);//" || fail "mutation (b) did not apply"
OD="$MUT/scripts/open-decision.js"
STRAY2="$(cd "$OTHER" && node "$REAL_OD" open --cwd "$OTHER" --category goal --executor ns/cc/exec--claude --title '要改嗎' --question "Stray two ${RANDOM}${RANDOM} here?" --option "A::a" --option "B::b" --recommendation A --not-authorized goal-change:t 2>/dev/null)"
(cd "$OTHER" && AUTOPILOT_SESSION_ID="$SID" node "$OD" close --id "$STRAY2" --withdraw "test" --by tester >/dev/null 2>&1)
assert_not_contains "$(node "$REAL_OD" show --id "$STRAY2" --cwd "$OTHER" 2>/dev/null)" "closed" "mutant b: without the fallback the stray card stays open (real close assertion would be red)"
finalize_test
