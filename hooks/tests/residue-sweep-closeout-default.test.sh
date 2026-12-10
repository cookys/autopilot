#!/usr/bin/env bash
# P5: close-session deletes merged local branches by default, lists every keep with a why,
# prints kept=<N>, and exits non-zero when N>0. finish-flow says the same thing.
. "$(dirname "$0")/lib.sh"

SCRIPT="$REPO_ROOT/scripts/repo-residue-sweep.js"
SKILL="$REPO_ROOT/skills/finish-flow/SKILL.md"
CODEX="$REPO_ROOT/platforms/codex/plugin/skills/finish-flow/SKILL.md"
SBX="$TEST_TMP/repo"
NOW=$(date +%s)

G() { git -C "$SBX" -c user.email=t@t -c user.name=t "$@"; }

mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
mkdir -p "$SBX/.git/autopilot"
# residue.delete_branches is on. close-session must ignore it.
mkdir -p "$HOME/.autopilot"
printf '%s\n' '{"residue":{"delete_branches":true}}' > "$HOME/.autopilot/config.json"
export AUTOPILOT_RESIDUE_DELETE_BRANCHES=1

G branch hands/merged "$BASE"
C="$(G commit-tree "$(G rev-parse "$BASE^{tree}")" -p "$BASE" -m ahead)"
G update-ref refs/heads/hands/open "$C"
G branch release/kept "$BASE"
G branch side "$BASE"
G branch hands/upstreamed "$BASE"
G branch --set-upstream-to=side hands/upstreamed

ledger() {
  node -e 'process.stdout.write(JSON.stringify({schema:"autopilot.dispatch-branch/1",branch:process.argv[1],session_id:process.argv[2],run_id:process.argv[3],root_run_id:process.argv[3],created_at:Number(process.argv[4]),base_sha:process.argv[5]})+"\n")' \
    "$1" "$2" "$3" "$NOW" "$BASE" >> "$SBX/.git/autopilot/dispatch-branches.jsonl"
}
ledger hands/merged S1 r1
ledger hands/open S1 r2
ledger release/kept S1 r3
ledger hands/upstreamed S1 r4

ERR="$TEST_TMP/close.err"
OUT="$(node "$SCRIPT" close-session --repo "$SBX" --session S1 --integration-ref develop --yes 2>"$ERR")"
RC=$?
assert_eq "$RC" "1" "kept items => exit 1 without --delete-branches"
assert_eq "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.deleted.map(d=>d.branch).sort().join(","))' "$OUT")" "hands/merged" "default deletes the merged local branch"
G rev-parse --verify -q refs/heads/hands/merged >/dev/null && fail "hands/merged must be gone" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
G rev-parse --verify -q refs/heads/hands/open >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "unmerged hands/open must stay"
G rev-parse --verify -q refs/heads/release/kept >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "release/* must stay"
G rev-parse --verify -q refs/heads/hands/upstreamed >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "upstream other than integration must stay"
ERRTXT="$(cat "$ERR")"
assert_contains "$ERRTXT" "kept hands/open unintegrated" "unmerged keep names its why"
assert_contains "$ERRTXT" "kept hands/upstreamed upstream_other" "other upstream names its why"
assert_contains "$ERRTXT" "kept release/kept protected" "protected name names its why"
assert_contains "$ERRTXT" "kept=3" "stderr prints kept=<N>"
assert_not_contains "$OUT" "delete_branches_off" "default path does not use the opt-in why"
# the switch being on did not delete the unmerged branch
assert_contains "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.kept.map(k=>k.branch+":"+(k.why||k.skipped)).sort().join(","))' "$OUT")" "hands/open:unintegrated" "JSON lists the unmerged why"

# nothing kept => exit 0, kept=0
SBX2="$TEST_TMP/repo2"
SBX="$SBX2"
mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
mkdir -p "$SBX/.git/autopilot"
G branch hands/only "$BASE"
NOW=$(date +%s)
ledger hands/only S2 r9
ERR2="$TEST_TMP/close2.err"
OUT2="$(node "$SCRIPT" close-session --repo "$SBX" --session S2 --integration-ref develop --yes 2>"$ERR2")"
assert_eq "$?" "0" "no kept items => exit 0"
assert_contains "$(cat "$ERR2")" "kept=0" "zero keeps still print kept=0"
G rev-parse --verify -q refs/heads/hands/only >/dev/null && fail "merged-only branch deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
assert_contains "$OUT2" '"integrated":true' "deleted entry is the integrated branch"

# docs: both finish-flow copies state the same default
PHRASE='does not read `residue.delete_branches`'
assert_contains "$(cat "$SKILL")" "$PHRASE" "finish-flow says close-session does not read residue.delete_branches"
assert_contains "$(cat "$CODEX")" "$PHRASE" "codex finish-flow says the same"
assert_contains "$(cat "$SKILL")" 'kept=<N>' "finish-flow names kept=<N>"
assert_contains "$(cat "$SKILL")" 'git branch -d' "finish-flow names git branch -d"
# the close-out sentence is the same in both copies
canon="$(grep -n 'does not read \`residue.delete_branches\`' "$SKILL")"
mirror="$(grep -n 'does not read \`residue.delete_branches\`' "$CODEX")"
assert_eq "${canon#*:}" "${mirror#*:}" "canonical and codex close-out sentences match"
canon2="$(grep -n 'counted in \`kept=<N>\`' "$SKILL")"
mirror2="$(grep -n 'counted in \`kept=<N>\`' "$CODEX")"
assert_eq "${canon2#*:}" "${mirror2#*:}" "canonical and codex session-end sentences match"
assert_contains "$(sed -n '/^function runCloseSession/,/^function main/p' "$SCRIPT")" 'optInUnintegrated' "close-session default is the integrated plan, not residue.delete_branches"
assert_not_contains "$(sed -n '/^function runCloseSession/,/^function main/p' "$SCRIPT")" 'branchDeleteOn' "runCloseSession does not read residue.delete_branches"

finalize_test
