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

# 行為真的變了（共用刪除規則）：刪除前由共用規則對「遠端主線」判已合併 —— 每個
# repo 都要有一個推了 develop 的 bare origin，否則一律 merge_unknown 保留。
export GIT_CONFIG_GLOBAL="$REPO_ROOT/scripts/lib/test-gitconfig"
export GIT_ALLOW_PROTOCOL=file
origin_for() { # <name>: bare origin for $SBX, develop pushed
  git init -q --bare "$TEST_TMP/origin-$1.git" -b develop
  G remote add origin "$TEST_TMP/origin-$1.git"
  G push -q origin develop
}

mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
origin_for repo1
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
origin_for repo2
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
# the close-out sentence is the same in both copies.
# grep -F: a backslash-backtick in a basic pattern is a start-of-line anchor in GNU grep
# and matches nothing, so an empty==empty compare would pass while the copies diverge.
canon="$(grep -Fn 'does not read `residue.delete_branches`' "$SKILL")"
mirror="$(grep -Fn 'does not read `residue.delete_branches`' "$CODEX")"
assert_neq "$canon" "" "canonical close-out sentence is found"
assert_neq "$mirror" "" "codex close-out sentence is found"
assert_eq "${canon#*:}" "${mirror#*:}" "canonical and codex close-out sentences match"
canon2="$(grep -Fn 'counted in `kept=<N>`' "$SKILL")"
mirror2="$(grep -Fn 'counted in `kept=<N>`' "$CODEX")"
assert_neq "$canon2" "" "canonical session-end sentence is found"
assert_neq "$mirror2" "" "codex session-end sentence is found"
assert_eq "${canon2#*:}" "${mirror2#*:}" "canonical and codex session-end sentences match"

# upstream equal to the integration branch is deleted (not kept as upstream_other).
# origin/HEAD's branch is protected even when it is not main/develop/master.
SBX3="$TEST_TMP/repo3"
SBX="$SBX3"
mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
origin_for repo3
mkdir -p "$SBX/.git/autopilot"
G branch hands/on-develop "$BASE"
G branch --set-upstream-to=develop hands/on-develop
G branch hands/origin-head "$BASE"
G update-ref refs/remotes/origin/hands/origin-head "$BASE"
G symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/hands/origin-head
NOW=$(date +%s)
ledger hands/on-develop S3 r31
ledger hands/origin-head S3 r32
ERR3="$TEST_TMP/close3.err"
OUT3="$(node "$SCRIPT" close-session --repo "$SBX" --session S3 --integration-ref develop --yes 2>"$ERR3")"
assert_eq "$?" "1" "origin/HEAD keep => exit 1"
assert_contains "$OUT3" "hands/on-develop" "upstream==integration is deleted"
G rev-parse --verify -q refs/heads/hands/on-develop >/dev/null && fail "hands/on-develop tracking develop must be deleted" || __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
G rev-parse --verify -q refs/heads/hands/origin-head >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "origin/HEAD branch must stay"
assert_contains "$(cat "$ERR3")" "kept hands/origin-head protected" "origin/HEAD keep names protected"
assert_not_contains "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.kept.map(k=>k.branch).join(","))' "$OUT3")" "hands/on-develop" "upstream==integration is not kept"

# dry-run applies the same keep filters and does not delete.
SBX4="$TEST_TMP/repo4"
SBX="$SBX4"
mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
mkdir -p "$SBX/.git/autopilot"
G branch hands/merged "$BASE"
C="$(G commit-tree "$(G rev-parse "$BASE^{tree}")" -p "$BASE" -m ahead)"
G update-ref refs/heads/hands/open "$C"
G branch release/kept "$BASE"
G branch side "$BASE"
G branch hands/upstreamed "$BASE"
G branch --set-upstream-to=side hands/upstreamed
NOW=$(date +%s)
ledger hands/merged S4 r41
ledger hands/open S4 r42
ledger release/kept S4 r43
ledger hands/upstreamed S4 r44
ERR4="$TEST_TMP/close4.err"
OUT4="$(node "$SCRIPT" close-session --repo "$SBX" --session S4 --integration-ref develop 2>"$ERR4")"
assert_eq "$?" "0" "dry-run exits 0"
assert_eq "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.deleted.map(d=>d.branch).sort().join(","))' "$OUT4")" "hands/merged" "dry-run deleted list is only the merged branch"
assert_contains "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.kept.map(k=>k.branch+":"+(k.why||k.skipped)).sort().join(","))' "$OUT4")" "release/kept:protected" "dry-run keeps release/*"
assert_contains "$(node -e 'const j=JSON.parse(process.argv[1]); process.stdout.write(j.kept.map(k=>k.branch+":"+(k.why||k.skipped)).sort().join(","))' "$OUT4")" "hands/upstreamed:upstream_other" "dry-run keeps upstream_other"
assert_contains "$(cat "$ERR4")" "kept=3" "dry-run kept count excludes filtered branches"
G rev-parse --verify -q refs/heads/hands/merged >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "dry-run must not delete hands/merged"

# --delete-branches still refuses release/* and origin/HEAD.
SBX5="$TEST_TMP/repo5"
SBX="$SBX5"
mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
mkdir -p "$SBX/.git/autopilot"
G branch release/flagged "$BASE"
G branch hands/origin-flag "$BASE"
G update-ref refs/remotes/origin/hands/origin-flag "$BASE"
G symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/hands/origin-flag
NOW=$(date +%s)
ledger release/flagged S5 r51
ledger hands/origin-flag S5 r52
ERR5="$TEST_TMP/close5.err"
OUT5="$(node "$SCRIPT" close-session --repo "$SBX" --session S5 --integration-ref develop --delete-branches --yes 2>"$ERR5")"
assert_eq "$?" "0" "protected keeps on the flag path are not failures"
G rev-parse --verify -q refs/heads/release/flagged >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "release/* stays under --delete-branches"
G rev-parse --verify -q refs/heads/hands/origin-flag >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "origin/HEAD stays under --delete-branches"
assert_contains "$(cat "$ERR5")" "kept release/flagged protected" "flag path names release/* protected"
assert_contains "$(cat "$ERR5")" "kept hands/origin-flag protected" "flag path names origin/HEAD protected"
assert_contains "$OUT5" '"deleted":[]' "flag path deleted list is empty"

# patch-id-only match: git branch -d refuses with a multi-line hint; stderr stays one line per keep.
SBX6="$TEST_TMP/repo6"
SBX="$SBX6"
mkdir -p "$SBX"
G init -q -b develop
G config core.logAllRefUpdates true
echo a > "$SBX/a.txt"
G add a.txt
G commit -q -m base
BASE="$(G rev-parse HEAD)"
echo hello > "$SBX/a.txt"
G add a.txt
G commit -q -m develop-change
origin_for repo6
mkdir -p "$SBX/.git/autopilot"
G checkout -q -b hands/patch "$BASE"
echo hello > "$SBX/a.txt"
G add a.txt
G commit -q -m same-patch
G checkout -q develop
NOW=$(date +%s)
ledger hands/patch S6 r61
ERR6="$TEST_TMP/close6.err"
OUT6="$(node "$SCRIPT" close-session --repo "$SBX" --session S6 --integration-ref develop --yes 2>"$ERR6")"
assert_eq "$?" "1" "git branch -d refusal is a keep, exit 1"
G rev-parse --verify -q refs/heads/hands/patch >/dev/null && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) || fail "patch-id branch must stay when branch -d refuses"
# one physical line: the refusal hint's second sentence stays on the kept line
python3 - "$ERR6" <<'PY'
import sys
err = open(sys.argv[1], encoding="utf-8").read().splitlines()
hit = [ln for ln in err if ln.startswith("kept hands/patch ")]
if len(hit) != 1:
    sys.stderr.write("expected one kept line for hands/patch, got %r\n" % hit)
    sys.exit(1)
if "not_merged" not in hit[0]:
    sys.stderr.write("kept why is not a single collapsed line: %r\n" % hit[0])
    sys.exit(1)
sys.exit(0)
PY
assert_eq "$?" "0" "patch-id refusal is one stderr line"
assert_contains "$(sed -n '/^function runCloseSession/,/^function main/p' "$SCRIPT")" 'optInUnintegrated' "close-session default is the integrated plan, not residue.delete_branches"
assert_not_contains "$(sed -n '/^function runCloseSession/,/^function main/p' "$SCRIPT")" 'branchDeleteOn' "runCloseSession does not read residue.delete_branches"

finalize_test
