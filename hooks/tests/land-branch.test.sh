# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# scripts/land-branch.js — one command merges a reviewed branch and prints one JSON line.
# Each case is a throwaway clone of a local bare remote. No real remote is contacted.
. "$(dirname "$0")/lib.sh"
# This sandbox exports an empty GIT_ALLOW_PROTOCOL plus protocol.allow=never. Fixture
# remotes are local bare repos; drop that lockdown so the fixture can fetch and push.
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0

SCRIPT="$REPO_ROOT/scripts/land-branch.js"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/land-branch.js does not exist" >&2
  exit 1
fi

FLEET_ID="01M7HT6Y73KP3QADS18HYCRMEK"
BODY="$TEST_TMP/body.txt"
printf '%s\n' 'land the reviewed branch' '' 'Second paragraph stays in the message.' > "$BODY"
OK_SUITE="$TEST_TMP/ok-suite.sh"
FAIL_SUITE="$TEST_TMP/fail-suite.sh"
OK_CHECK="$TEST_TMP/ok-check.sh"
FAIL_CHECK="$TEST_TMP/fail-check.sh"
printf '%s\n' '#!/bin/bash' 'printf "rc=0 ok.test.sh\n"' 'exit 0' > "$OK_SUITE"
printf '%s\n' '#!/bin/bash' 'printf "rc=1 x.test.sh\n"' 'exit 1' > "$FAIL_SUITE"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$OK_CHECK"
printf '%s\n' '#!/bin/bash' 'echo check-boom >&2' 'exit 1' > "$FAIL_CHECK"
chmod +x "$OK_SUITE" "$FAIL_SUITE" "$OK_CHECK" "$FAIL_CHECK"

argv_json() { node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"; }
checks_json() { node -e 'process.stdout.write(JSON.stringify([process.argv.slice(1)]))' "$@"; }
OK_SUITES_JSON="$(argv_json "$OK_SUITE")"
FAIL_SUITES_JSON="$(argv_json "$FAIL_SUITE")"
OK_CHECKS_JSON="$(checks_json "$OK_CHECK")"
FAIL_CHECKS_JSON="$(checks_json "$FAIL_CHECK")"

reset_env() { unset LAND_SUITES_CMD LAND_CHECK_CMDS LAND_NO_SUITES PIN_BRANCH; }
LAND_LOG_DIRS=()
# write_review <path> <verdict> [head_sha]. The receipt pins the tip of the branch being
# merged (PIN_BRANCH, default feat/land — read live, so a branch the caller has since moved
# is pinned at its NEW tip): the review-receipt head pin is fail closed (Fleet-Task
# 01MA4CK8DK2PTVWADQ2H1QCV9A round 2), so a SHIP-AS-IS case that must REACH the merge has
# to carry a usable head_sha equal to that branch's tip. Cases that must never reach the
# pin (review_not_ship, usage) may pass an empty sha. Set PIN_BRANCH=<ref> before the call
# when the merge branch is not feat/land (renamed, or develop itself).
write_review() { # $1 path $2 verdict [$3 head_sha]
  local pin="${PIN_BRANCH:-feat/land}"
  local sha="${3-$(git -C "$WORK" rev-parse "${pin}^{commit}" 2>/dev/null || true)}"
  node -e 'const fs=require("fs"); const j={verdict:process.argv[2], model:"grok-4.7", runner:"test-runner"}; if(process.argv[3]) j.head_sha=process.argv[3]; fs.writeFileSync(process.argv[1], JSON.stringify(j));' "$1" "$2" "$sha"
}

# make_repo <label> — bare remote + clone, develop pushed, feat/land one commit ahead, clone left on develop.
make_repo() {
  local label="$1"
  BARE="$TEST_TMP/$label.git"
  WORK="$TEST_TMP/$label"
  git init -q --bare "$BARE"
  git clone -q "$BARE" "$WORK" 2>/dev/null
  git -C "$WORK" checkout -q -b develop
  printf 'base\n' > "$WORK/a.txt"
  git -C "$WORK" add a.txt
  git -C "$WORK" commit -qm base
  git -C "$WORK" push -q -u origin develop
  git -C "$WORK" checkout -q -b feat/land
  printf 'feature\n' > "$WORK/b.txt"
  git -C "$WORK" add b.txt
  git -C "$WORK" commit -qm feature
  FEAT_SHA="$(git -C "$WORK" rev-parse HEAD)"
  git -C "$WORK" checkout -q develop
  BASE_SHA="$(git -C "$WORK" rev-parse HEAD)"
}

run_land() {
  local work="$1"
  shift
  local out="$TEST_TMP/land.out" err="$TEST_TMP/land.err"
  (
    cd "$work" || exit 99
    # LAND_SUITES_CMD (may be empty) is the suites argv; set-but-empty means no suites
    # command. LAND_NO_SUITES=1 drops any suites command. Unset falls back to the default.
    if [ -n "${LAND_NO_SUITES+x}" ]; then
      unset LAND_BRANCH_SUITES_CMD
    elif [ -n "${LAND_SUITES_CMD+x}" ]; then
      export LAND_BRANCH_SUITES_CMD="$LAND_SUITES_CMD"
    else
      unset LAND_BRANCH_SUITES_CMD
    fi
    if [ -n "${LAND_CHECK_CMDS+x}" ]; then export LAND_BRANCH_CHECK_CMDS="$LAND_CHECK_CMDS"; else unset LAND_BRANCH_CHECK_CMDS; fi
    env -u AUTOPILOT_SESSION_ID TMPDIR="$TEST_TMP" node "$SCRIPT" "$@"
  ) >"$out" 2>"$err"
  LAND_RC=$?
  LAND_OUT="$(cat "$out")"
  LAND_ERR="$(cat "$err")"
  # Record this run's own land-branch-XXXXXX log dir (land-branch.js mkdtemps
  # it under TMPDIR); the end-of-test sweep removes exactly these paths.
  case "$LAND_OUT" in
    '{'*)
      __lb_log="$(jfield log)"
      if [ -n "$__lb_log" ]; then
        LAND_LOG_DIRS+=("$(dirname "$__lb_log")")
      fi
      ;;
  esac
}

jfield() { node -e 'const j=JSON.parse(process.argv[1]); const v=j[process.argv[2]]; process.stdout.write(v==null?"":(typeof v==="string"?v:JSON.stringify(v)))' "$LAND_OUT" "$1"; }

assert_one_json_line() {
  local n line
  n="$(printf '%s\n' "$LAND_OUT" | grep -c .)"
  assert_eq "$n" "1" "$1: exactly one stdout line"
  node -e 'JSON.parse(process.argv[1])' "$LAND_OUT" >/dev/null || fail "$1: stdout is not JSON"
  if [ -n "$LAND_ERR" ]; then
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      case "$line" in
        reap:*) ;;
        stage-event:*) ;;
        # designed skip (scripts/check-phase-review-receipt.js not present), not a reap/stage event
        mechanism_gate:*) ;;
        *) fail "$1: unexpected stderr: $line" ;;
      esac
    done <<< "$LAND_ERR"
  fi
}

# has_branch <repo> <name> -> 0 when refs/heads/<name> exists
has_branch() { git -C "$1" show-ref --verify --quiet "refs/heads/$2"; }
# worktree_listed <repo> <path> -> 0 when git worktree list contains that path
worktree_listed() { git -C "$1" worktree list --porcelain | grep -qx "worktree $2"; }

assert_log() {
  local log
  log="$(jfield log)"
  assert_contains "$log" "$TEST_TMP/land-branch-" "$1: log path under the test temp directory with the land-branch prefix"
  assert_file_exists "$log" "$1: log file exists"
  if [ -s "$log" ]; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  else
    fail "$1: log is empty"
  fi
}

common_args() { # review file is $REVIEW
  printf '%s\n' --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1
}

# --- SHIP + green stubs + --push → landed, two parents, four trailers ---
reset_env
make_repo ship
REVIEW="$TEST_TMP/review-ship.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 2 --push
assert_one_json_line "ship"
assert_eq "$LAND_RC" "0" "ship exits 0"
assert_eq "$(jfield status)" "landed" "ship status landed"
assert_eq "$(jfield new_red)" "[]" "ship new_red empty"
assert_eq "$(jfield sha)" "$(git -C "$BARE" rev-parse develop)" "ship sha is remote develop"
assert_log "ship"
read -r _tip ship_p1 ship_p2 _extra <<<"$(git -C "$BARE" rev-list --parents -n 1 develop)"
assert_eq "${ship_p1:-}" "$BASE_SHA" "ship first parent is the pre-land develop"
assert_eq "${ship_p2:-}" "$FEAT_SHA" "ship second parent is the feature tip"
assert_eq "${_extra:-}" "" "ship merge commit has exactly two parents"
SUBJECT="$(git -C "$BARE" log -1 --format=%s develop)"
assert_eq "$SUBJECT" "Merge feat/land: land the reviewed branch" "ship subject"
BODY_MSG="$(git -C "$BARE" log -1 --format=%B develop)"
assert_contains "$BODY_MSG" "Second paragraph stays in the message." "ship keeps the body"
PARSED="$(printf '%s\n' "$BODY_MSG" | git interpret-trailers --parse)"
# The identity guard rejects a real address written in a test. Read the trailer
# the script stores; do not copy the address into this file.
COAUTHOR_LINE="$(grep -m 1 -o 'Co-Authored-By: [^"'"'"'`]*' "$SCRIPT")"
assert_neq "$COAUTHOR_LINE" "" "co-author trailer read from the script"
assert_eq "$PARSED" "$(printf '%s\n' "QC-Verdict: PASS (reviewer test-runner grok-4.7, $(date -u +%Y-%m-%d))" "Review-Generation: 2" "Fleet-Task: $FLEET_ID" "$COAUTHOR_LINE")" "ship four trailers parse (QC-Verdict: PASS is the value the pre-push qc-gate accepts)"

# --- the landing merge carries review evidence the pre-push qc-gate accepts (gap 2, 01M9YRR4CV) ---
# The real 12-16 landing wrote `QC-Verdict: SHIP-AS-IS (<model>)`; the shared decision lib
# (.githooks/pre-push -> scripts/lib/qc-evidence.sh:qc_has_evidence) accepts only a
# `QC-Verdict: PASS…` trailer, so the push was refused as "no review evidence"
# (push_failed). This case lands a SHIP review and runs the SAME lib function the hook
# runs over the pushed range: the merge commit's range must carry evidence, and the
# trailer's value must start with PASS.
reset_env
make_repo qc_evidence
REVIEW="$TEST_TMP/review-qc.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "qc-evidence"
assert_eq "$LAND_RC" "0" "qc-evidence: ship lands"
QC_MERGE_SHA="$(jfield sha)"
assert_neq "" "$QC_MERGE_SHA" "qc-evidence: merge sha present"
# The shared decision lib, driven the way the hook drives it: protected paths + evidence.
# PROTECTED names a path the fixture actually changed (b.txt on feat/land), so the gate
# would fire on this range if the trailer were not accepted.
(
  cd "$WORK" || exit 99  # the lib runs bare git; drive it from the fixture clone, not the repo
  PROTECTED=("b.txt")
  EVIDENCE=trailer
  . "$REPO_ROOT/scripts/lib/qc-evidence.sh"
  qc_touches_protected "$BASE_SHA..$QC_MERGE_SHA" || { echo "qc-evidence: range does not touch the protected path"; exit 1; }
  qc_has_evidence "$BASE_SHA..$QC_MERGE_SHA" || { echo "qc-evidence: NO evidence on the landing range"; exit 1; }
  [ "$QC_EVIDENCE_KIND" = trailer ] || { echo "qc-evidence: evidence kind is $QC_EVIDENCE_KIND, want trailer"; exit 1; }
) >"$TEST_TMP/qc-evidence.out" 2>&1
assert_eq "$?" "0" "qc-evidence: the landing range satisfies the pre-push qc-gate lib (evidence=trailer)"
QC_TRAILER_VALUE="$(git -C "$WORK" log -1 --format=%B "$QC_MERGE_SHA" | git interpret-trailers --parse | grep '^QC-Verdict' | sed 's/^QC-Verdict:[[:space:]]*//')"
assert_contains "$QC_TRAILER_VALUE" "PASS" "qc-evidence: the trailer value starts with PASS (the only value the gate accepts)"
assert_contains "$QC_TRAILER_VALUE" "reviewer" "qc-evidence: the trailer names the reviewer seat"
assert_contains "$QC_TRAILER_VALUE" "grok-4.7" "qc-evidence: the trailer carries the review model"

# --- NEEDS-WORK → review_not_ship, nothing merged ---
reset_env
make_repo needs
REVIEW="$TEST_TMP/review-needs.json"
write_review "$REVIEW" NEEDS-WORK
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "needs"
assert_neq "$LAND_RC" "0" "needs exits non-zero"
assert_eq "$(jfield status)" "review_not_ship" "needs status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "needs remote unchanged"
assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$BEFORE" "needs local HEAD unchanged"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "needs work tree clean"

# --- conflict → conflict, work tree clean afterwards ---
reset_env
make_repo conflict
git -C "$WORK" checkout -q feat/land
printf 'branch-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'branch edit'
git -C "$WORK" checkout -q develop
printf 'develop-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'develop edit'
git -C "$WORK" push -q origin develop
REVIEW="$TEST_TMP/review-conflict.json"
# The branch moved after make_repo: the receipt must pin feat/land's NEW tip (read live)
# for the run to reach the merge (and then conflict on the develop-side edit).
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "conflict"
assert_neq "$LAND_RC" "0" "conflict exits non-zero"
assert_eq "$(jfield status)" "conflict" "conflict status"
assert_eq "$(jfield conflicted)" '["a.txt"]' "conflict names a.txt"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "conflict work tree clean"
MERGE_HEAD="$(git -C "$WORK" rev-parse -q --verify MERGE_HEAD 2>/dev/null || true)"
assert_eq "$MERGE_HEAD" "" "conflict merge aborted"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "conflict remote unchanged"
assert_eq "$(cat "$WORK/a.txt")" "develop-side" "conflict restored develop side"

# --- failing suite → new_red; known-red listing it passes ---
reset_env
make_repo redsuite
REVIEW="$TEST_TMP/review-red.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$FAIL_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "new-red"
assert_neq "$LAND_RC" "0" "new-red exits non-zero"
assert_eq "$(jfield status)" "new_red" "new-red status"
assert_eq "$(jfield new_red)" '["x.test.sh"]' "new-red lists x.test.sh"
assert_eq "$(jfield checks)" '{}' "new-red stops before checks"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "new-red does not push"

reset_env
make_repo known
REVIEW="$TEST_TMP/review-known.json"
write_review "$REVIEW" SHIP-AS-IS
KNOWN="$TEST_TMP/known-red.txt"
printf '%s\n' 'x.test.sh' > "$KNOWN"
LAND_SUITES_CMD="$FAIL_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --known-red "$KNOWN" --push
assert_one_json_line "known-red"
assert_eq "$LAND_RC" "0" "known-red exits 0"
assert_eq "$(jfield status)" "landed" "known-red still lands"
assert_eq "$(jfield new_red)" "[]" "known-red is not new"
assert_eq "$(git -C "$BARE" rev-list --count --merges develop)" "1" "known-red pushed the merge"

# --- check stub exits 1 → check_failed, no push ---
reset_env
make_repo chk
REVIEW="$TEST_TMP/review-chk.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$FAIL_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "check"
assert_neq "$LAND_RC" "0" "check exits non-zero"
assert_eq "$(jfield status)" "check_failed" "check status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "check does not push"
assert_contains "$(jfield checks)" ':1' "check records rc 1"

# --- remote develop advanced after the merge → base_moved, no push of the merge ---
reset_env
make_repo moved
SIDE="$TEST_TMP/side-moved"
git clone -q "$BARE" "$SIDE"
git -C "$SIDE" checkout -q develop
ADVANCE="$TEST_TMP/advance.sh"
cat > "$ADVANCE" <<EOF
#!/bin/bash
git -C "$SIDE" commit --allow-empty -qm advance
git -C "$SIDE" push -q origin develop
EOF
chmod +x "$ADVANCE"
REVIEW="$TEST_TMP/review-moved.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$ADVANCE")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "moved"
assert_neq "$LAND_RC" "0" "moved exits non-zero"
assert_eq "$(jfield status)" "base_moved" "moved status"
assert_eq "$(git -C "$BARE" log -1 --format=%s develop)" "advance" "moved remote tip is the other commit"
assert_eq "$(git -C "$BARE" rev-list --parents -n 1 develop | wc -w | tr -d ' ')" "2" "moved remote tip is not a merge"
assert_neq "$(git -C "$BARE" rev-parse develop)" "$(jfield sha)" "moved did not push the merge sha"

# --- without --push → merged_not_pushed, remote unchanged ---
reset_env
make_repo npush
REVIEW="$TEST_TMP/review-npush.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1
assert_one_json_line "no-push"
assert_eq "$LAND_RC" "0" "no-push exits 0"
assert_eq "$(jfield status)" "merged_not_pushed" "no-push status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "no-push remote unchanged"
assert_eq "$(git -C "$WORK" rev-list --parents -n 1 HEAD | wc -w | tr -d ' ')" "3" "no-push local HEAD is a merge"

# --- dirty work tree is refused before any merge ---
reset_env
make_repo dirty
printf 'dirty\n' >> "$WORK/a.txt"
REVIEW="$TEST_TMP/review-dirty.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "dirty"
assert_neq "$LAND_RC" "0" "dirty exits non-zero"
assert_eq "$(jfield status)" "dirty_worktree" "dirty status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "dirty remote unchanged"
assert_contains "$(git -C "$WORK" status --porcelain)" "a.txt" "dirty change still present"

# --- a clean merge that touches the hippo cache restores the base blob ---
reset_env
BARE="$TEST_TMP/hippo.git"
WORK="$TEST_TMP/hippo"
git init -q --bare "$BARE"
git clone -q "$BARE" "$WORK" 2>/dev/null
git -C "$WORK" checkout -q -b develop
printf 'base\n' > "$WORK/a.txt"
mkdir -p "$WORK/.hippo/.cache"
printf 'base-db' > "$WORK/.hippo/.cache/index.sqlite"
git -C "$WORK" add a.txt .hippo
git -C "$WORK" commit -qm base
git -C "$WORK" push -q -u origin develop
git -C "$WORK" checkout -q -b feat/land
printf 'branch-db' > "$WORK/.hippo/.cache/index.sqlite"
printf 'feature\n' > "$WORK/b.txt"
git -C "$WORK" add -A
git -C "$WORK" commit -qm feature
git -C "$WORK" checkout -q develop
REVIEW="$TEST_TMP/review-hippo.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "hippo"
assert_eq "$LAND_RC" "0" "hippo exits 0"
assert_eq "$(jfield status)" "landed" "hippo landed"
assert_eq "$(git -C "$BARE" show develop:.hippo/.cache/index.sqlite)" "base-db" "hippo cache restored from base"
assert_eq "$(git -C "$BARE" show develop:b.txt)" "feature" "hippo keeps the other feature file"

# --- both sides change the hippo cache with different binary bytes; nothing else conflicts ---
# The cache conflict is restored from the base ref and the land continues.
reset_env
BARE="$TEST_TMP/hippo-both.git"
WORK="$TEST_TMP/hippo-both"
git init -q --bare "$BARE"
git clone -q "$BARE" "$WORK" 2>/dev/null
git -C "$WORK" checkout -q -b develop
printf 'base\n' > "$WORK/a.txt"
mkdir -p "$WORK/.hippo/.cache"
printf 'anc\0v1' > "$WORK/.hippo/.cache/index.sqlite"
git -C "$WORK" add a.txt .hippo
git -C "$WORK" commit -qm base
git -C "$WORK" push -q -u origin develop
git -C "$WORK" checkout -q -b feat/land
printf 'branch\0v2' > "$WORK/.hippo/.cache/index.sqlite"
printf 'feature\n' > "$WORK/b.txt"
git -C "$WORK" add -A
git -C "$WORK" commit -qm feature
git -C "$WORK" checkout -q develop
printf 'base\0v3' > "$WORK/.hippo/.cache/index.sqlite"
git -C "$WORK" add -A
git -C "$WORK" commit -qm 'develop cache'
git -C "$WORK" push -q origin develop
BASE_BLOB="$(git -C "$WORK" rev-parse 'HEAD:.hippo/.cache/index.sqlite')"
BRANCH_BLOB="$(git -C "$WORK" rev-parse 'feat/land:.hippo/.cache/index.sqlite')"
assert_neq "$BRANCH_BLOB" "$BASE_BLOB" "hippo-both fixture blobs differ"
REVIEW="$TEST_TMP/review-hippo-both.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "hippo-both"
assert_eq "$LAND_RC" "0" "hippo-both exits 0"
assert_eq "$(jfield status)" "landed" "hippo-both landed"
assert_eq "$(git -C "$BARE" rev-parse 'develop:.hippo/.cache/index.sqlite')" "$BASE_BLOB" "hippo-both cache equals the base ref"
assert_eq "$(git -C "$BARE" show develop:b.txt)" "feature" "hippo-both keeps the feature file"

# --- the same binary cache conflict plus a real text conflict lists only the text file ---
reset_env
BARE="$TEST_TMP/hippo-text.git"
WORK="$TEST_TMP/hippo-text"
git init -q --bare "$BARE"
git clone -q "$BARE" "$WORK" 2>/dev/null
git -C "$WORK" checkout -q -b develop
printf 'base\n' > "$WORK/a.txt"
mkdir -p "$WORK/.hippo/.cache"
printf 'anc\0v1' > "$WORK/.hippo/.cache/index.sqlite"
git -C "$WORK" add a.txt .hippo
git -C "$WORK" commit -qm base
git -C "$WORK" push -q -u origin develop
git -C "$WORK" checkout -q -b feat/land
printf 'branch-side\n' > "$WORK/a.txt"
printf 'branch\0v2' > "$WORK/.hippo/.cache/index.sqlite"
printf 'feature\n' > "$WORK/b.txt"
git -C "$WORK" add -A
git -C "$WORK" commit -qm feature
git -C "$WORK" checkout -q develop
printf 'develop-side\n' > "$WORK/a.txt"
printf 'base\0v3' > "$WORK/.hippo/.cache/index.sqlite"
git -C "$WORK" add -A
git -C "$WORK" commit -qm 'develop both'
git -C "$WORK" push -q origin develop
REVIEW="$TEST_TMP/review-hippo-text.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "hippo-text"
assert_neq "$LAND_RC" "0" "hippo-text exits non-zero"
assert_eq "$(jfield status)" "conflict" "hippo-text status"
assert_eq "$(jfield conflicted)" '["a.txt"]' "hippo-text lists only a.txt"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "hippo-text work tree clean"
MERGE_HEAD="$(git -C "$WORK" rev-parse -q --verify MERGE_HEAD 2>/dev/null || true)"
assert_eq "$MERGE_HEAD" "" "hippo-text merge aborted"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "hippo-text remote unchanged"
assert_eq "$(cat "$WORK/a.txt")" "develop-side" "hippo-text restored the develop text"

# --- verdict null or missing → review_not_ship, exit 1, nothing merged ---
# Unparseable JSON and a non-object stay usage.
reset_env
make_repo nullverdict
BEFORE="$(git -C "$BARE" rev-parse develop)"
REVIEW="$TEST_TMP/review-null.json"
printf '%s\n' '{"verdict":null}' > "$REVIEW"
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "null-verdict"
assert_eq "$LAND_RC" "1" "null-verdict exits 1"
assert_eq "$(jfield status)" "review_not_ship" "null-verdict status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "null-verdict remote unchanged"
assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$BEFORE" "null-verdict local HEAD unchanged"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "null-verdict work tree clean"

REVIEW="$TEST_TMP/review-empty.json"
printf '%s\n' '{}' > "$REVIEW"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "empty-verdict"
assert_eq "$LAND_RC" "1" "empty-verdict exits 1"
assert_eq "$(jfield status)" "review_not_ship" "empty-verdict status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "empty-verdict remote unchanged"
assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$BEFORE" "empty-verdict local HEAD unchanged"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "empty-verdict work tree clean"

REVIEW="$TEST_TMP/review-bad.json"
printf '%s\n' '{not json' > "$REVIEW"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "bad-json"
assert_eq "$LAND_RC" "2" "bad-json exits 2"
assert_eq "$(jfield status)" "usage" "bad-json status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "bad-json remote unchanged"

REVIEW="$TEST_TMP/review-array.json"
printf '%s\n' '[]' > "$REVIEW"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "non-object"
assert_eq "$LAND_RC" "2" "non-object exits 2"
assert_eq "$(jfield status)" "usage" "non-object status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "non-object remote unchanged"

# --- --review-generation is required and must be a positive integer, before any git command ---
reset_env
make_repo genuse
REVIEW="$TEST_TMP/review-gen.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
HEAD_BEFORE="$(git -C "$WORK" rev-parse HEAD)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --push
assert_one_json_line "no-gen"
assert_eq "$LAND_RC" "2" "no-gen exits 2"
assert_eq "$(jfield status)" "usage" "no-gen status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "no-gen nothing merged"
assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$HEAD_BEFORE" "no-gen local HEAD unchanged"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "no-gen work tree clean"
GEN_LOG="$(jfield log)"
assert_file_exists "$GEN_LOG" "no-gen log exists"
assert_not_contains "$(cat "$GEN_LOG")" "git " "no-gen runs no git command"
for bad in 0 -1 abc; do
  run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation "$bad" --push
  assert_one_json_line "gen-$bad"
  assert_eq "$LAND_RC" "2" "gen-$bad exits 2"
  assert_eq "$(jfield status)" "usage" "gen-$bad status"
  assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "gen-$bad nothing merged"
  assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$HEAD_BEFORE" "gen-$bad local HEAD unchanged"
  GEN_LOG="$(jfield log)"
  assert_not_contains "$(cat "$GEN_LOG")" "git " "gen-$bad runs no git command"
done

# --- reap after a successful land: local branch and its worktree are gone ---
reset_env
make_repo reap_ok
WT_OK="$TEST_TMP/wt-reap-ok"
git -C "$WORK" worktree add -q "$WT_OK" feat/land
REVIEW="$TEST_TMP/review-reap-ok.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-ok"
assert_eq "$LAND_RC" "0" "reap-ok exits 0"
assert_eq "$(jfield status)" "landed" "reap-ok landed"
if has_branch "$WORK" feat/land; then fail "reap-ok local branch still present"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi
if worktree_listed "$WORK" "$WT_OK"; then fail "reap-ok worktree still listed"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi
assert_contains "$LAND_ERR" "reap:" "reap-ok prints a reap line"

# --- extra commit after the push, no worktree on the branch: -d keeps it ---
reset_env
make_repo reap_unmerged_branch
REAL_GIT="$(command -v git)"
GIT_WRAP="$TEST_TMP/git-wrap-unmerged"
mkdir -p "$GIT_WRAP"
cat > "$GIT_WRAP/git" << EOF
#!/bin/bash
real="$REAL_GIT"
if [ "\$1" = "push" ]; then
  "\$real" "\$@"
  rc=\$?
  if [ \$rc -eq 0 ]; then
    tree=\$("\$real" rev-parse 'feat/land^{tree}')
    parent=\$("\$real" rev-parse refs/heads/feat/land)
    new=\$(GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com "\$real" commit-tree "\$tree" -p "\$parent" -m 'post-land extra')
    "\$real" update-ref refs/heads/feat/land "\$new"
  fi
  exit \$rc
fi
exec "\$real" "\$@"
EOF
chmod +x "$GIT_WRAP/git"
git -C "$WORK" config advice.forceDeleteBranch false
REVIEW="$TEST_TMP/review-reap-unmerged-branch.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
PATH="$GIT_WRAP:$PATH" run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-unmerged-branch"
assert_eq "$LAND_RC" "0" "reap-unmerged-branch exits 0"
assert_eq "$(jfield status)" "landed" "reap-unmerged-branch landed"
if has_branch "$WORK" feat/land; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-unmerged-branch branch removed"; fi
if git -C "$WORK" worktree list --porcelain | grep -qx 'branch refs/heads/feat/land'; then fail "reap-unmerged-branch worktree has the branch"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi
assert_contains "$LAND_ERR" "reap: warning:" "reap-unmerged-branch warning line"

# --- feat/land-2 worktree must not match a feat/land prefix ---
reset_env
make_repo reap_prefix
git -C "$WORK" branch feat/land-2 feat/land
WT_PREFIX="$TEST_TMP/wt-reap-prefix"
git -C "$WORK" worktree add -q "$WT_PREFIX" feat/land-2
REVIEW="$TEST_TMP/review-reap-prefix.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-prefix"
assert_eq "$LAND_RC" "0" "reap-prefix exits 0"
assert_eq "$(jfield status)" "landed" "reap-prefix landed"
if has_branch "$WORK" feat/land-2; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-prefix feat/land-2 branch removed"; fi
if worktree_listed "$WORK" "$WT_PREFIX"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-prefix feat/land-2 worktree removed"; fi
if has_branch "$WORK" feat/land; then fail "reap-prefix feat/land still present"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); fi

# --- failed merge leaves the branch and its worktree ---
reset_env
make_repo reap_conflict
WT_CONFLICT="$TEST_TMP/wt-reap-conflict"
git -C "$WORK" worktree add -q "$WT_CONFLICT" feat/land
printf 'branch-side\n' > "$WT_CONFLICT/a.txt"
git -C "$WT_CONFLICT" commit -qam 'branch edit'
printf 'develop-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'develop edit'
git -C "$WORK" push -q origin develop
REVIEW="$TEST_TMP/review-reap-conflict.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-conflict"
assert_eq "$(jfield status)" "conflict" "reap-conflict status"
if has_branch "$WORK" feat/land; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-conflict branch removed"; fi
if worktree_listed "$WORK" "$WT_CONFLICT"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-conflict worktree removed"; fi
assert_eq "$LAND_ERR" "" "reap-conflict no reap stderr"

# --- push rejected leaves the branch and its worktree ---
reset_env
make_repo reap_push
WT_PUSH="$TEST_TMP/wt-reap-push"
git -C "$WORK" worktree add -q "$WT_PUSH" feat/land
printf '%s\n' '#!/bin/bash' 'exit 1' > "$BARE/hooks/pre-receive"
chmod +x "$BARE/hooks/pre-receive"
REVIEW="$TEST_TMP/review-reap-push.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-push"
assert_eq "$(jfield status)" "push_failed" "reap-push status"
if has_branch "$WORK" feat/land; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-push branch removed"; fi
if worktree_listed "$WORK" "$WT_PUSH"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-push worktree removed"; fi
# stderr must still be empty apart from the designed mechanism_gate skip line.
assert_eq "$(printf '%s\n' "$LAND_ERR" | grep -v '^mechanism_gate:')" "" "reap-push no reap stderr"

# --- dirty linked worktree is preserved; landing still exits 0 ---
reset_env
make_repo reap_dirty
WT_DIRTY="$TEST_TMP/wt-reap-dirty"
git -C "$WORK" worktree add -q "$WT_DIRTY" feat/land
printf 'uncommitted\n' >> "$WT_DIRTY/a.txt"
REVIEW="$TEST_TMP/review-reap-dirty.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-dirty"
assert_eq "$LAND_RC" "0" "reap-dirty exits 0"
assert_eq "$(jfield status)" "landed" "reap-dirty landed"
if worktree_listed "$WORK" "$WT_DIRTY"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-dirty worktree removed"; fi
if has_branch "$WORK" feat/land; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-dirty branch removed"; fi
assert_contains "$(cat "$WT_DIRTY/a.txt")" "uncommitted" "reap-dirty file preserved"
assert_contains "$LAND_ERR" "warning" "reap-dirty warning line"

# --- --keep-branch removes nothing ---
reset_env
make_repo reap_keep
WT_KEEP="$TEST_TMP/wt-reap-keep"
git -C "$WORK" worktree add -q "$WT_KEEP" feat/land
REVIEW="$TEST_TMP/review-reap-keep.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push --keep-branch
assert_one_json_line "reap-keep"
assert_eq "$LAND_RC" "0" "reap-keep exits 0"
if has_branch "$WORK" feat/land; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-keep branch removed"; fi
if worktree_listed "$WORK" "$WT_KEEP"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-keep worktree removed"; fi

# --- --prune-remote deletes the remote branch; without the flag it stays ---
reset_env
make_repo reap_remote
git -C "$WORK" push -q origin feat/land
REVIEW="$TEST_TMP/review-reap-remote.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push --prune-remote
assert_one_json_line "reap-remote"
assert_eq "$LAND_RC" "0" "reap-remote exits 0"
REMOTE_LEFT="$(git -C "$WORK" ls-remote --heads origin feat/land)"
assert_eq "$REMOTE_LEFT" "" "reap-remote remote branch gone"

reset_env
make_repo reap_noremote
git -C "$WORK" push -q origin feat/land
REVIEW="$TEST_TMP/review-reap-noremote.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-noremote"
assert_eq "$LAND_RC" "0" "reap-noremote exits 0"
assert_contains "$(git -C "$WORK" ls-remote --heads origin feat/land)" "refs/heads/feat/land" "reap-noremote remote branch stays"

# --- protected names and the merge target are not reaped ---
for protected in main master; do
  reset_env
  make_repo "reap_protect_${protected}"
  git -C "$WORK" branch -m feat/land "$protected"
  REVIEW="$TEST_TMP/review-reap-protect-${protected}.json"
  # The merge branch was renamed feat/land -> $protected: the receipt pins its tip.
  PIN_BRANCH="$protected" write_review "$REVIEW" SHIP-AS-IS
  LAND_SUITES_CMD="$OK_SUITES_JSON"
  LAND_CHECK_CMDS="$OK_CHECKS_JSON"
  run_land "$WORK" --branch "$protected" --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
  assert_one_json_line "reap-protect-$protected"
  assert_eq "$LAND_RC" "0" "reap-protect-$protected exits 0"
  assert_eq "$(jfield status)" "landed" "reap-protect-$protected landed"
  if has_branch "$WORK" "$protected"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-protect-$protected branch removed"; fi
  assert_contains "$LAND_ERR" "reap: warning:" "reap-protect-$protected warning line"
done

reset_env
make_repo reap_protect_develop
printf 'extra\n' >> "$WORK/a.txt"
git -C "$WORK" add a.txt
git -C "$WORK" commit -qm 'develop extra'
REVIEW="$TEST_TMP/review-reap-protect-develop.json"
# The merge branch IS develop here (with its own extra commit): the receipt pins develop's tip.
PIN_BRANCH=develop write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch develop --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-protect-develop"
assert_eq "$LAND_RC" "0" "reap-protect-develop exits 0"
assert_eq "$(jfield status)" "landed" "reap-protect-develop landed"
if has_branch "$WORK" develop; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-protect-develop branch removed"; fi
assert_contains "$LAND_ERR" "reap: warning:" "reap-protect-develop warning line"

reset_env
make_repo reap_protect_target
git -C "$WORK" branch -m feat/land release
git -C "$WORK" push -q origin develop:release
REVIEW="$TEST_TMP/review-reap-protect-target.json"
# The merge branch was renamed feat/land -> release: the receipt pins the release tip.
PIN_BRANCH=release write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch release --base-ref origin/release --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "reap-protect-target"
assert_eq "$LAND_RC" "0" "reap-protect-target exits 0"
assert_eq "$(jfield status)" "landed" "reap-protect-target landed"
if has_branch "$WORK" release; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); else fail "reap-protect-target branch removed"; fi
assert_contains "$LAND_ERR" "reap: warning:" "reap-protect-target warning line"

# --- commit hook sees the real formatted merge message in MERGE_MSG (incl. Plan: trailer) ---
# git merge --no-commit + git commit -F fires pre-commit (not pre-merge-commit); before the fix,
# MERGE_MSG still held git's default "Merge branch ..." text without the body's Plan: line.
reset_env
make_repo merge_hook_msg
HOOK_SEEN="$TEST_TMP/hook-seen-msg.txt"
PLAN_BODY="$TEST_TMP/body-with-plan.txt"
PLAN_LINE="Plan: autopilot:project/plans/2026-12-10-demo.md@0123456789abcdef0123456789abcdef01234567#demo"
printf '%s\n' 'land with m6 plan trailer' '' "$PLAN_LINE" > "$PLAN_BODY"
mkdir -p "$WORK/.git/hooks"
cat > "$WORK/.git/hooks/pre-commit" <<EOF
#!/usr/bin/env bash
MSG_FILE="\${AUTOPILOT_MERGE_MESSAGE_FILE:-\$(git rev-parse --git-path MERGE_MSG)}"
if [ -f "\$MSG_FILE" ]; then
  cat "\$MSG_FILE" > "$HOOK_SEEN"
fi
exit 0
EOF
chmod +x "$WORK/.git/hooks/pre-commit"
git -C "$WORK" config core.hooksPath "$WORK/.git/hooks"
REVIEW="$TEST_TMP/review-hook-msg.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$PLAN_BODY" --review-generation 1 --push
assert_one_json_line "merge-hook-msg"
assert_eq "$LAND_RC" "0" "merge-hook-msg exits 0"
assert_eq "$(jfield status)" "landed" "merge-hook-msg landed"
assert_file_exists "$HOOK_SEEN" "merge-hook-msg hook recorded the message"
assert_contains "$(cat "$HOOK_SEEN")" "$PLAN_LINE" "merge-hook-msg commit hook sees Plan trailer"

# --- negative control: a commit hook requiring Plan: blocks when body lacks Plan: ---
reset_env
make_repo merge_hook_block
mkdir -p "$WORK/.git/hooks"
cat > "$WORK/.git/hooks/pre-commit" <<'EOF'
#!/usr/bin/env bash
MSG_FILE="${AUTOPILOT_MERGE_MESSAGE_FILE:-$(git rev-parse --git-path MERGE_MSG)}"
if [ ! -f "$MSG_FILE" ] || ! grep -q '^Plan:' "$MSG_FILE"; then
  echo "no_plan" >&2
  exit 1
fi
exit 0
EOF
chmod +x "$WORK/.git/hooks/pre-commit"
git -C "$WORK" config core.hooksPath "$WORK/.git/hooks"
REVIEW="$TEST_TMP/review-hook-block.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "merge-hook-block"
assert_neq "$LAND_RC" "0" "merge-hook-block exits non-zero when Plan: is absent"
assert_eq "$(jfield status)" "commit_failed" "merge-hook-block status commit_failed"
assert_contains "$(jfield detail)" "no_plan" "merge-hook-block reports no_plan"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "merge-hook-block remote unchanged"

# --- --result-file: tip_verify pass at the branch tip is adopted, suites not re-run ---
reset_env
make_repo adopt_ok
RESULT_OK="$TEST_TMP/result-adopt-ok.json"
node -e 'const fs=require("fs"); const tip=process.argv[1]; fs.writeFileSync(process.argv[2], JSON.stringify({status:"committed", branch:"feat/land", commit:tip, tip_verify:{status:"pass", commit:tip, source:"flag", commands:[{cmd:"true", rc:0, duration_s:0, tail:"ok"}]}}))' "$FEAT_SHA" "$RESULT_OK"
REVIEW="$TEST_TMP/review-adopt-ok.json"
write_review "$REVIEW" SHIP-AS-IS
# No suites command: the adopted tip_verify is the green; the affected-suites step is skipped.
# A failing command proves the adopted tip skips the live suite.
LAND_SUITES_CMD="$FAIL_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_OK" --push
assert_one_json_line "adopt-ok"
assert_eq "$LAND_RC" "0" "adopt-ok exits 0"
assert_eq "$(jfield status)" "landed" "adopt-ok landed"
assert_eq "$(jfield new_red)" "[]" "adopt-ok new_red empty"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$(git -C "$WORK" rev-parse HEAD)" "adopt-ok pushed the merge"

# --- negative control: tip_verify fail at the tip is verify_not_green, nothing merged ---
reset_env
make_repo adopt_fail
RESULT_FAIL="$TEST_TMP/result-adopt-fail.json"
node -e 'const fs=require("fs"); const tip=process.argv[1]; fs.writeFileSync(process.argv[2], JSON.stringify({status:"verify_failed", branch:"feat/land", commit:tip, tip_verify:{status:"fail", commit:tip, source:"flag", commands:[{cmd:"false", rc:1, duration_s:0, tail:"boom"}]}}))' "$FEAT_SHA" "$RESULT_FAIL"
REVIEW="$TEST_TMP/review-adopt-fail.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
HEAD_BEFORE="$(git -C "$WORK" rev-parse HEAD)"
SYMBOL_BEFORE="$(git -C "$WORK" symbolic-ref HEAD)"
CONTENT_BEFORE="$(cat "$WORK/a.txt")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_FAIL" --push
assert_one_json_line "adopt-fail"
assert_neq "$LAND_RC" "0" "adopt-fail exits non-zero"
assert_eq "$(jfield status)" "verify_not_green" "adopt-fail status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "adopt-fail remote unchanged"
assert_eq "$(git -C "$WORK" rev-parse HEAD)" "$HEAD_BEFORE" "adopt-fail local HEAD unchanged"
assert_eq "$(git -C "$WORK" symbolic-ref HEAD)" "$SYMBOL_BEFORE" "adopt-fail symbolic HEAD unchanged"
assert_eq "$(cat "$WORK/a.txt")" "$CONTENT_BEFORE" "adopt-fail contents unchanged"
assert_file_absent "$WORK/b.txt" "adopt-fail feature content absent"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "adopt-fail work tree clean"

# Malformed JSON status must be rejected without throwing.
reset_env
make_repo adopt_malformed
RESULT_MALFORMED="$TEST_TMP/result-malformed.json"
printf '%s\n' '{"tip_verify":{"toString":null}}' > "$RESULT_MALFORMED"
REVIEW="$TEST_TMP/review-malformed.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_MALFORMED" --push
assert_neq "$LAND_RC" "0" "adopt-malformed exits non-zero"
assert_eq "$(jfield status)" "verify_not_green" "adopt-malformed status"

# --- negative control: tip_verify pass at a stale commit (branch moved) is not green ---
reset_env
make_repo adopt_stale
git -C "$WORK" checkout -q feat/land
printf 'late\n' > "$WORK/c.txt"
git -C "$WORK" add c.txt
git -C "$WORK" commit -qm late
git -C "$WORK" checkout -q develop
RESULT_STALE="$TEST_TMP/result-adopt-stale.json"
node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify({status:"committed", branch:"feat/land", commit:process.argv[2], tip_verify:{status:"pass", commit:process.argv[2], source:"flag", commands:[]}}))' "$RESULT_STALE" "$FEAT_SHA"
REVIEW="$TEST_TMP/review-adopt-stale.json"
# The receipt pins feat/land's tip (which moved past FEAT_SHA, read live): the run must
# reach the tip-verify adoption, which then refuses the stale result.
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_STALE" --push
assert_one_json_line "adopt-stale"
assert_neq "$LAND_RC" "0" "adopt-stale exits non-zero"
assert_eq "$(jfield status)" "verify_not_green" "adopt-stale status"
assert_contains "$(jfield detail)" "stale" "adopt-stale names the stale result"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "adopt-stale remote unchanged"

# A hexadecimal tag must not impersonate the recorded commit, and abbreviations fail closed.
reset_env
make_repo adopt_hex_tag
git -C "$WORK" tag deadbeef "$FEAT_SHA"
REVIEW="$TEST_TMP/review-hex.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
for RECORDED in deadbeef "${FEAT_SHA:0:12}"; do
  RESULT_HEX="$TEST_TMP/result-hex.json"
  node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({tip_verify:{status:"pass",commit:process.argv[2]}}))' "$RESULT_HEX" "$RECORDED"
  run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_HEX" --push
  assert_eq "$(jfield status)" "verify_not_green" "hex tag and abbreviated SHA rejected"
done

# --- negative control: a result file without tip_verify is verify_not_green ---
reset_env
make_repo adopt_missing
RESULT_MISSING="$TEST_TMP/result-adopt-missing.json"
printf '%s\n' '{"status":"committed","branch":"feat/land","commit":"x"}' > "$RESULT_MISSING"
REVIEW="$TEST_TMP/review-adopt-missing.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --result-file "$RESULT_MISSING" --push
assert_one_json_line "adopt-missing"
assert_neq "$LAND_RC" "0" "adopt-missing exits non-zero"
assert_eq "$(jfield status)" "verify_not_green" "adopt-missing status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "adopt-missing remote unchanged"

# --- --suites-result: recorded green suites replace the affected-suites run ---
reset_env
make_repo suites_ok
SUITES_GREEN="$TEST_TMP/suites-green.txt"
printf '%s\n' 'rc=0 a.test.sh' 'rc=0 b.test.sh' 'summary: 2 run, 0 failed' > "$SUITES_GREEN"
REVIEW="$TEST_TMP/review-suites-ok.json"
write_review "$REVIEW" SHIP-AS-IS
# No suites command at all: the recorded result is the suites outcome.
# A failing command proves recorded suites skip the live suite.
LAND_SUITES_CMD="$FAIL_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --suites-result "$SUITES_GREEN" --push
assert_one_json_line "suites-ok"
assert_eq "$LAND_RC" "0" "suites-ok exits 0"
assert_eq "$(jfield status)" "landed" "suites-ok landed"

# --- negative control: a recorded red suite is new_red even though the file says green elsewhere ---
reset_env
make_repo suites_red
SUITES_RED="$TEST_TMP/suites-red.txt"
printf '%s\n' 'rc=1 x.test.sh' 'rc=0 y.test.sh' 'summary: 2 run, 1 failed' > "$SUITES_RED"
REVIEW="$TEST_TMP/review-suites-red.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --suites-result "$SUITES_RED" --push
assert_one_json_line "suites-red"
assert_neq "$LAND_RC" "0" "suites-red exits non-zero"
assert_eq "$(jfield status)" "new_red" "suites-red status"
assert_eq "$(jfield new_red)" '["x.test.sh"]' "suites-red lists x.test.sh"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "suites-red does not push"

# Incomplete and empty evidence cannot establish a green suite run.
# Incomplete recorded evidence must never pass, including when failures are known red.
for evidence in missing empty; do
  reset_env
  make_repo "suites_$evidence"
  INCOMPLETE="$TEST_TMP/suites-$evidence.txt"
  if [ "$evidence" = missing ]; then printf '%s\n' 'summary: 1 run, 1 failed' > "$INCOMPLETE"; else : > "$INCOMPLETE"; fi
  REVIEW="$TEST_TMP/review-$evidence.json"
  write_review "$REVIEW" SHIP-AS-IS
  LAND_CHECK_CMDS="$OK_CHECKS_JSON"
  run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --suites-result "$INCOMPLETE" --push
  assert_neq "$LAND_RC" "0" "suites-$evidence rejected"
  assert_eq "$(jfield status)" "usage" "suites-$evidence status"
done

# --- --suites-result is usage together with --suites none ---
reset_env
make_repo suites_none_conflict
REVIEW="$TEST_TMP/review-suites-none.json"
write_review "$REVIEW" SHIP-AS-IS
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --suites none --suites-result "$SUITES_GREEN" --push
assert_one_json_line "suites-none-conflict"
assert_eq "$LAND_RC" "2" "suites-none-conflict exits 2"
assert_eq "$(jfield status)" "usage" "suites-none-conflict status"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "suites-none-conflict nothing merged"

# --- --merge-base-move: a base that moved after the review is absorbed, not a dead end ---
reset_env
make_repo absorb
SIDE="$TEST_TMP/side-absorb"
git clone -q "$BARE" "$SIDE"
git -C "$SIDE" checkout -q develop
printf 'absorbed\n' > "$SIDE/c.txt"
git -C "$SIDE" add c.txt
git -C "$SIDE" commit -qm 'absorb me'
MOVE_CHECK="$TEST_TMP/move-check.sh"
printf '%s\n' '#!/bin/bash' "git -C '$SIDE' push -q origin develop" > "$MOVE_CHECK"
chmod +x "$MOVE_CHECK"
REVIEW="$TEST_TMP/review-absorb.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$MOVE_CHECK")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --merge-base-move --push
assert_one_json_line "absorb"
assert_eq "$LAND_RC" "0" "absorb exits 0"
assert_eq "$(jfield status)" "landed" "absorb landed"
REMOTE_TIP="$(git -C "$BARE" rev-parse develop)"
assert_eq "$REMOTE_TIP" "$(git -C "$WORK" rev-parse HEAD)" "absorb remote tip is the pushed merge"
assert_eq "$(git -C "$BARE" show develop:c.txt)" "absorbed" "absorb keeps the absorbed change"
assert_eq "$(git -C "$BARE" show develop:b.txt)" "feature" "absorb keeps the feature file"
assert_eq "$(git -C "$BARE" log -1 --format=%B develop | git interpret-trailers --parse)" "$(printf '%s\n' "QC-Verdict: PASS (reviewer test-runner grok-4.7, $(date -u +%Y-%m-%d))" "Review-Generation: 1" "Fleet-Task: $FLEET_ID" "$COAUTHOR_LINE")" "absorb remote tip trailers (the absorb commit carries the same PASS paragraph)"

# Without the opt-in, the same late base movement must stop the push.
reset_env
make_repo absorb_unflagged
SIDE4="$TEST_TMP/side-absorb-unflagged"
git clone -q "$BARE" "$SIDE4"
git -C "$SIDE4" checkout -q develop
printf 'late\n' > "$SIDE4/c.txt"
git -C "$SIDE4" add c.txt
git -C "$SIDE4" commit -qm late
MOVE_CHECK4="$TEST_TMP/move-check-unflagged.sh"
printf '%s\n' '#!/bin/bash' "git -C '$SIDE4' push -q origin develop" > "$MOVE_CHECK4"
chmod +x "$MOVE_CHECK4"
REVIEW="$TEST_TMP/review-unflagged.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$MOVE_CHECK4")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_eq "$(jfield status)" "base_moved" "unflagged late movement rejected"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$(git -C "$SIDE4" rev-parse HEAD)" "unflagged merge not pushed"

# The check passes on the first merge and fails only when the competing tree is absorbed.
reset_env
make_repo absorb_combined_static
SIDE3="$TEST_TMP/side-absorb-combined-static"
git clone -q "$BARE" "$SIDE3"
git -C "$SIDE3" checkout -q develop
printf 'combined\n' > "$SIDE3/c.txt"
git -C "$SIDE3" add c.txt
git -C "$SIDE3" commit -qm combined
COMBINED_CHECK="$TEST_TMP/combined-check.sh"
printf '%s\n' '#!/bin/bash' "git -C '$SIDE3' push -q origin develop" '[ ! -f b.txt ] || [ ! -f c.txt ]' > "$COMBINED_CHECK"
chmod +x "$COMBINED_CHECK"
REVIEW="$TEST_TMP/review-combined.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$COMBINED_CHECK")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --merge-base-move --push
assert_eq "$(jfield status)" "check_failed" "absorb combined tree rejected"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$(git -C "$SIDE3" rev-parse HEAD)" "absorb combined tree not pushed"

# A check fails only after both the feature and newly advanced base are present.
reset_env
make_repo absorb_combined
SIDE="$TEST_TMP/side-absorb-combined"
git clone -q "$BARE" "$SIDE"
git -C "$SIDE" checkout -q develop
ADVANCE_COMBINED="$TEST_TMP/advance-combined.sh"
cat > "$ADVANCE_COMBINED" <<EOF
#!/bin/bash
if [ ! -e "$TEST_TMP/advanced-once" ]; then
  touch "$TEST_TMP/advanced-once"
  echo combined > "$SIDE/c.txt"
  git -C "$SIDE" add c.txt
  git -C "$SIDE" commit -qm advance
  git -C "$SIDE" push -q origin develop
fi
if [ -f b.txt ] && [ -f c.txt ]; then exit 1; fi
exit 0
EOF
chmod +x "$ADVANCE_COMBINED"
REVIEW="$TEST_TMP/review-absorb-combined.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$ADVANCE_COMBINED")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --merge-base-move --push
assert_neq "$LAND_RC" "0" "absorb-combined rejected"
assert_eq "$(jfield status)" "check_failed" "absorb-combined check failed"
assert_eq "$(git -C "$BARE" log -1 --format=%s develop)" "advance" "absorb-combined not pushed"

# Recorded evidence cannot cover the combined tree after the base advances.
for EVIDENCE_KIND in result suites; do
  reset_env
  make_repo "absorb_evidence_$EVIDENCE_KIND"
  SIDE="$TEST_TMP/side-evidence-$EVIDENCE_KIND"
  git clone -q "$BARE" "$SIDE"
  git -C "$SIDE" checkout -q develop
  ADVANCE="$TEST_TMP/advance-evidence-$EVIDENCE_KIND.sh"
  cat > "$ADVANCE" <<EOF
#!/bin/bash
if [ ! -e "$TEST_TMP/advanced-$EVIDENCE_KIND" ]; then
  touch "$TEST_TMP/advanced-$EVIDENCE_KIND"
  echo advanced > "$SIDE/c.txt"
  git -C "$SIDE" add c.txt
  git -C "$SIDE" commit -qm advance
  git -C "$SIDE" push -q origin develop
fi
EOF
  chmod +x "$ADVANCE"
  COMBINED_SUITE="$TEST_TMP/combined-suite-$EVIDENCE_KIND.sh"
  printf '%s\n' '#!/bin/bash' 'if [ -f b.txt ] && [ -f c.txt ]; then echo "rc=1 combined.test.sh"; exit 1; fi' 'echo "rc=0 combined.test.sh"' > "$COMBINED_SUITE"
  chmod +x "$COMBINED_SUITE"
  REVIEW="$TEST_TMP/review-evidence-$EVIDENCE_KIND.json"
  write_review "$REVIEW" SHIP-AS-IS
  LAND_SUITES_CMD="$(argv_json "$COMBINED_SUITE")"
  LAND_CHECK_CMDS="$(checks_json "$ADVANCE")"
  if [ "$EVIDENCE_KIND" = result ]; then
    EVIDENCE="$TEST_TMP/result-evidence.json"
    node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({tip_verify:{status:"pass",commit:process.argv[2]}}))' "$EVIDENCE" "$FEAT_SHA"
    EVIDENCE_FLAG=--result-file
  else
    EVIDENCE="$TEST_TMP/suites-evidence.txt"
    printf 'rc=0 combined.test.sh\nsummary: 1 run, 0 failed\n' > "$EVIDENCE"
    EVIDENCE_FLAG=--suites-result
  fi
  run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 "$EVIDENCE_FLAG" "$EVIDENCE" --merge-base-move --push
  assert_eq "$(jfield status)" "new_red" "absorbed $EVIDENCE_KIND reruns suites"
  assert_eq "$(git -C "$BARE" log -1 --format=%s develop)" "advance" "absorbed $EVIDENCE_KIND does not push"
done

# A known-red rc cannot account for another failure reported by the live summary.
reset_env
make_repo absorb_incomplete_live
SIDE="$TEST_TMP/side-incomplete-live"
git clone -q "$BARE" "$SIDE"
git -C "$SIDE" checkout -q develop
ADVANCE="$TEST_TMP/advance-incomplete-live.sh"
cat > "$ADVANCE" <<EOF
#!/bin/bash
if [ ! -e "$TEST_TMP/advanced-incomplete-live" ]; then
  touch "$TEST_TMP/advanced-incomplete-live"
  echo advanced > "$SIDE/c.txt"
  git -C "$SIDE" add c.txt
  git -C "$SIDE" commit -qm advance
  git -C "$SIDE" push -q origin develop
fi
EOF
chmod +x "$ADVANCE"
COMBINED_SUITE="$TEST_TMP/incomplete-live-suite.sh"
printf '%s\n' '#!/bin/bash' 'if [ -f c.txt ]; then printf "rc=1 known.test.sh\nsummary: 2 run, 2 failed\n"; exit 1; fi' 'printf "rc=0 known.test.sh\nsummary: 1 run, 0 failed\n"' > "$COMBINED_SUITE"
chmod +x "$COMBINED_SUITE"
KNOWN="$TEST_TMP/known-incomplete-live.txt"
printf '%s\n' 'known.test.sh' > "$KNOWN"
REVIEW="$TEST_TMP/review-incomplete-live.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$(argv_json "$COMBINED_SUITE")"
LAND_CHECK_CMDS="$(checks_json "$ADVANCE")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --known-red "$KNOWN" --merge-base-move --push
assert_neq "$LAND_RC" "0" "incomplete live evidence rejected"
assert_eq "$(jfield status)" "new_red" "incomplete live evidence is red"
assert_contains "$(jfield new_red)" "incomplete" "incomplete live evidence identified"
assert_eq "$(git -C "$BARE" log -1 --format=%s develop)" "advance" "incomplete live evidence not pushed"

# The bypass case: a LATER summary line reports the unaccounted failure. Reading only the
# first summary let this through (first: 1 run/0 failed hides the second: 2 run/2 failed).
reset_env
make_repo absorb_masked_summary
SIDE="$TEST_TMP/side-incomplete-masked"
git clone -q "$BARE" "$SIDE"
git -C "$SIDE" checkout -q develop
ADVANCE="$TEST_TMP/advance-incomplete-masked.sh"
cat > "$ADVANCE" <<EOF
#!/bin/bash
if [ ! -e "$TEST_TMP/advanced-incomplete-masked" ]; then
  touch "$TEST_TMP/advanced-incomplete-masked"
  echo advanced > "$SIDE/c.txt"
  git -C "$SIDE" add c.txt
  git -C "$SIDE" commit -qm advance
  git -C "$SIDE" push -q origin develop
fi
EOF
chmod +x "$ADVANCE"
MASKED_SUITE="$TEST_TMP/masked-summary-suite.sh"
printf '%s\n' '#!/bin/bash' 'if [ -f c.txt ]; then printf "summary: 1 run, 0 failed\nrc=1 known.test.sh\nsummary: 2 run, 2 failed\n"; exit 1; fi' 'printf "rc=0 known.test.sh\nsummary: 1 run, 0 failed\n"' > "$MASKED_SUITE"
chmod +x "$MASKED_SUITE"
MASKED_KNOWN="$TEST_TMP/known-incomplete-masked.txt"
printf '%s\n' 'known.test.sh' > "$MASKED_KNOWN"
REVIEW="$TEST_TMP/review-incomplete-masked.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$(argv_json "$MASKED_SUITE")"
LAND_CHECK_CMDS="$(checks_json "$ADVANCE")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --known-red "$MASKED_KNOWN" --merge-base-move --push
assert_neq "$LAND_RC" "0" "masked later summary rejected"
assert_eq "$(jfield status)" "new_red" "masked later summary is red"
assert_contains "$(jfield new_red)" "incomplete" "masked later summary identified"
assert_eq "$(git -C "$BARE" log -1 --format=%s develop)" "advance" "masked later summary not pushed"

# Same bypass shape on the pre-absorb live run: one rc line, then a first summary that
# looks green and a second that reports more failures than the rc lines name.
reset_env
make_repo masked_summary_live
MASKED_LIVE_SUITE="$TEST_TMP/masked-summary-live-suite.sh"
printf '%s\n' '#!/bin/bash' 'printf "summary: 1 run, 0 failed\nrc=1 known.test.sh\nsummary: 2 run, 2 failed\n"; exit 1' > "$MASKED_LIVE_SUITE"
chmod +x "$MASKED_LIVE_SUITE"
MASKED_LIVE_KNOWN="$TEST_TMP/known-masked-live.txt"
printf '%s\n' 'known.test.sh' > "$MASKED_LIVE_KNOWN"
REVIEW="$TEST_TMP/review-masked-live.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$(argv_json "$MASKED_LIVE_SUITE")"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --known-red "$MASKED_LIVE_KNOWN" --push
assert_neq "$LAND_RC" "0" "masked live summary rejected"
assert_eq "$(jfield status)" "new_red" "masked live summary is red"
assert_contains "$(jfield new_red)" "incomplete" "masked live summary identified"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "masked live summary not pushed"

# --- negative control: --merge-base-move with a conflicting base is conflict, not a silent merge ---
reset_env
make_repo absorb_conflict
SIDE2="$TEST_TMP/side-absorb-conflict"
git clone -q "$BARE" "$SIDE2"
git -C "$SIDE2" checkout -q develop
printf 'other\n' > "$SIDE2/a.txt"
git -C "$SIDE2" commit -qam 'other side'
MOVE_CHECK2="$TEST_TMP/move-check-conflict.sh"
printf '%s\n' '#!/bin/bash' "git -C '$SIDE2' push -q origin develop" > "$MOVE_CHECK2"
chmod +x "$MOVE_CHECK2"
git -C "$WORK" checkout -q feat/land
printf 'branch-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'branch edit'
git -C "$WORK" checkout -q develop
REVIEW="$TEST_TMP/review-absorb-conflict.json"
# The branch moved after make_repo: the receipt must pin feat/land's NEW tip (read live)
# for the run to reach the merge (and then conflict when the moved base is absorbed).
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(checks_json "$MOVE_CHECK2")"
BEFORE="$(git -C "$SIDE2" rev-parse HEAD)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --merge-base-move --push
assert_one_json_line "absorb-conflict"
assert_neq "$LAND_RC" "0" "absorb-conflict exits non-zero"
assert_eq "$(jfield status)" "conflict" "absorb-conflict status"
assert_eq "$(git -C "$WORK" status --porcelain)" "" "absorb-conflict work tree clean"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "absorb-conflict remote unchanged"

# --- fail line: stage-event CLI (fake recorder). Sandbox HOME is already TEST_TMP/home. ---
FAIL_FAKE="$TEST_TMP/stage-event-fake.js"
cat > "$FAIL_FAKE" << 'EOF'
const fs = require('fs');
const out = process.env.FAIL_LINE_LOG;
if (out) fs.appendFileSync(out, JSON.stringify(process.argv.slice(2)) + '\n');
process.stdout.write('{"ok":true,"line":"recorded"}\n');
EOF
fail_args() { node -e 'const fs=require("fs"); const t=fs.readFileSync(process.argv[1],"utf8").trim(); if(!t){process.exit(2)} const rows=t.split("\n").map(JSON.parse); process.stdout.write(JSON.stringify(rows));' "$1"; }

# conflict is counted and names the path. Red until land-branch spawns the recorder.
reset_env
make_repo fail_conflict
git -C "$WORK" checkout -q feat/land
printf 'branch-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'branch edit'
git -C "$WORK" checkout -q develop
printf 'develop-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'develop edit'
git -C "$WORK" push -q origin develop
REVIEW="$TEST_TMP/review-fail-conflict.json"
# The branch moved after make_repo: the receipt must pin feat/land's NEW tip (read live)
# for the run to reach the merge (and then conflict on the develop-side edit).
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
FAIL_LOG="$TEST_TMP/fail-conflict.log"
rm -f "$FAIL_LOG"
export AUTOPILOT_STAGE_EVENT_JS="$FAIL_FAKE" FAIL_LINE_LOG="$FAIL_LOG"
unset AUTOPILOT_TASK_FAIL_WRITE
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "fail-conflict"
assert_neq "$LAND_RC" "0" "fail-conflict exits non-zero"
assert_eq "$(jfield status)" "conflict" "fail-conflict status"
assert_eq "$(jfield conflicted)" '["a.txt"]' "fail-conflict stdout conflicted unchanged"
assert_file_exists "$FAIL_LOG" "fail-conflict recorder was invoked"
FAIL_ROWS="$(fail_args "$FAIL_LOG")"
assert_eq "$(node -e 'const r=JSON.parse(process.argv[1]); process.stdout.write(String(r.length))' "$FAIL_ROWS")" "1" "fail-conflict one call"
assert_eq "$(node -e 'const a=JSON.parse(process.argv[1])[0]; process.stdout.write([a[0],a[1],a[2],a[3],a[4],a[5],a[6],a[7],a[8],a[9],a[11],a[12],a[13]].join(" "))' "$FAIL_ROWS")" "fail --task $FLEET_ID --phase 合併 --kind conflict --engine grok-4.7 --event --counted --detail a.txt" "fail-conflict argv"
node -e 'const a=JSON.parse(process.argv[1])[0]; if(!/^[0-9a-f]+-[0-9]+$/.test(a[10])) process.exit(1)' "$FAIL_ROWS" || fail "fail-conflict event is tip short sha plus timestamp"

# develop already ends in a merge commit. A pre-commit conflict must not reuse that SHA.
reset_env
make_repo fail_stale_head
git -C "$WORK" checkout -q develop
git -C "$WORK" checkout -q -b side
printf 'side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'side edit'
git -C "$WORK" checkout -q develop
git -C "$WORK" merge -q --no-ff side -m 'prior land'
git -C "$WORK" push -q origin develop
PRIOR_MERGE="$(git -C "$WORK" rev-parse --short HEAD)"
git -C "$WORK" checkout -q feat/land
printf 'branch-side\n' > "$WORK/a.txt"
git -C "$WORK" commit -qam 'branch edit'
STALE_TIP="$(git -C "$WORK" rev-parse --short HEAD)"
git -C "$WORK" checkout -q develop
REVIEW="$TEST_TMP/review-fail-stale.json"
# The branch moved after make_repo: the receipt must pin feat/land's NEW tip (read live)
# for the run to reach the merge (and then conflict against the prior merge commit on develop).
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
FAIL_LOG="$TEST_TMP/fail-stale.log"
rm -f "$FAIL_LOG"
export AUTOPILOT_STAGE_EVENT_JS="$FAIL_FAKE" FAIL_LINE_LOG="$FAIL_LOG"
unset AUTOPILOT_TASK_FAIL_WRITE
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "fail-stale-head"
assert_eq "$(jfield status)" "conflict" "fail-stale-head status"
assert_file_exists "$FAIL_LOG" "fail-stale-head recorder was invoked"
FAIL_ROWS="$(fail_args "$FAIL_LOG")"
STALE_EVENT="$(node -e 'const a=JSON.parse(process.argv[1])[0]; process.stdout.write(a[10])' "$FAIL_ROWS")"
assert_neq "$STALE_EVENT" "$PRIOR_MERGE" "fail-stale-head event is not the previous merge sha"
node -e 'const ev=process.argv[1]; const tip=process.argv[2]; if(!new RegExp("^"+tip+"-[0-9]+$").test(ev)) process.exit(1)' "$STALE_EVENT" "$STALE_TIP" || fail "fail-stale-head event is branch tip plus timestamp"

# merged_not_pushed is uncounted and still exits 0.
reset_env
make_repo fail_unpushed
REVIEW="$TEST_TMP/review-fail-unpushed.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
FAIL_LOG="$TEST_TMP/fail-unpushed.log"
rm -f "$FAIL_LOG"
export AUTOPILOT_STAGE_EVENT_JS="$FAIL_FAKE" FAIL_LINE_LOG="$FAIL_LOG"
unset AUTOPILOT_TASK_FAIL_WRITE
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1
assert_one_json_line "fail-unpushed"
assert_eq "$LAND_RC" "0" "fail-unpushed exits 0"
assert_eq "$(jfield status)" "merged_not_pushed" "fail-unpushed status"
SHORT="$(git -C "$WORK" rev-parse --short HEAD)"
assert_file_exists "$FAIL_LOG" "fail-unpushed recorder was invoked"
FAIL_ROWS="$(fail_args "$FAIL_LOG")"
assert_eq "$(node -e 'const a=JSON.parse(process.argv[1])[0]; process.stdout.write([a[0],a[3],a[4],a[5],a[6],a[9],a[10],a[11]].join(" "))' "$FAIL_ROWS")" "fail --phase 合併 --kind merged_not_pushed --event $SHORT --uncounted" "fail-unpushed argv"

# landed does not call.
reset_env
make_repo fail_landed
REVIEW="$TEST_TMP/review-fail-landed.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
FAIL_LOG="$TEST_TMP/fail-landed.log"
rm -f "$FAIL_LOG"
export AUTOPILOT_STAGE_EVENT_JS="$FAIL_FAKE" FAIL_LINE_LOG="$FAIL_LOG"
unset AUTOPILOT_TASK_FAIL_WRITE
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "fail-landed"
assert_eq "$LAND_RC" "0" "fail-landed exits 0"
assert_eq "$(jfield status)" "landed" "fail-landed status"
assert_file_absent "$FAIL_LOG" "fail-landed does not call stage-event"

# missing recorder does not change the exit code.
reset_env
make_repo fail_missing
REVIEW="$TEST_TMP/review-fail-missing.json"
write_review "$REVIEW" NEEDS-WORK
export AUTOPILOT_STAGE_EVENT_JS="$TEST_TMP/no-such-stage-event.js"
unset AUTOPILOT_TASK_FAIL_WRITE FAIL_LINE_LOG
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1
assert_one_json_line "fail-missing"
assert_eq "$LAND_RC" "1" "fail-missing exit stays 1"
assert_eq "$(jfield status)" "review_not_ship" "fail-missing status"
assert_contains "$LAND_ERR" "stage-event:" "fail-missing stderr notes the miss"

# AUTOPILOT_TASK_FAIL_WRITE=0 skips the call.
reset_env
make_repo fail_off
REVIEW="$TEST_TMP/review-fail-off.json"
write_review "$REVIEW" NEEDS-WORK
FAIL_LOG="$TEST_TMP/fail-off.log"
rm -f "$FAIL_LOG"
export AUTOPILOT_STAGE_EVENT_JS="$FAIL_FAKE" FAIL_LINE_LOG="$FAIL_LOG" AUTOPILOT_TASK_FAIL_WRITE=0
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1
assert_one_json_line "fail-off"
assert_eq "$LAND_RC" "1" "fail-off exits 1"
assert_eq "$(jfield status)" "review_not_ship" "fail-off status"
assert_file_absent "$FAIL_LOG" "fail-off does not call stage-event"
unset AUTOPILOT_STAGE_EVENT_JS FAIL_LINE_LOG AUTOPILOT_TASK_FAIL_WRITE

# --- default suites argv carries --fast (the 5-minute fast gate, same as ticket-run's tests step) ---
# Fleet-Task 01M9YNFBPRSPXK223V0R138HF2 deliverable 2. With LAND_BRANCH_SUITES_CMD unset the
# default argv is `node scripts/affected-suites.js --base <baseRef> --fast --run`. The fixture
# clone carries a recording stub at that relative path (spawnSync has no cwd option, so the
# argv runs with the process cwd = the clone): every argv line lands in the stub's log, and
# the land log records the same command. A bare --run would select the full suite set instead
# of the fast gate. The stub is committed on feat/land (land-branch refuses a dirty tree), and
# the merge is checked out of develop, which has no scripts/ dir, so the stub is never executed
# by the merge itself — only the default-argv suites call runs it.
reset_env
make_repo fastargv
SUITES_ARGV_LOG="$TEST_TMP/fastargv-suites-args.txt"
export SUITES_ARGV_LOG
rm -f "$SUITES_ARGV_LOG"
git -C "$WORK" checkout -q feat/land
mkdir -p "$WORK/scripts"
# The stub reads its log path from the environment (exported around each run below), so the
# committed file carries no per-run path.
cat > "$WORK/scripts/affected-suites.js" <<'EOF'
const fs = require('fs');
const log = process.env.SUITES_ARGV_LOG;
if (log) fs.appendFileSync(log, process.argv.slice(2).join(' ') + '\n');
process.stdout.write('rc=0 ok.test.sh\n');
process.stdout.write('summary: 1 run, 0 failed\n');
EOF
git -C "$WORK" add scripts/affected-suites.js
git -C "$WORK" commit -qm 'recording affected-suites stub'
git -C "$WORK" checkout -q develop
REVIEW="$TEST_TMP/review-fastargv.json"
# The stub commit moved feat/land after make_repo: the receipt must pin feat/land's NEW tip.
write_review "$REVIEW" SHIP-AS-IS
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "fastargv"
assert_eq "$LAND_RC" "0" "fastargv exits 0"
assert_eq "$(jfield status)" "landed" "fastargv lands (the stub's green summary is the suites evidence)"
assert_contains "$(cat "$SUITES_ARGV_LOG" 2>/dev/null)" "--fast" \
  "fastargv: the default affected-suites call carries --fast"
assert_contains "$(cat "$SUITES_ARGV_LOG" 2>/dev/null)" "--base origin/develop" \
  "fastargv: the default call carries --base <base-ref>"
assert_contains "$(cat "$SUITES_ARGV_LOG" 2>/dev/null)" "--run" \
  "fastargv: the default call carries --run"
assert_file_exists "$(jfield log)" "fastargv: land log exists"
assert_contains "$(cat "$(jfield log)" 2>/dev/null)" "affected-suites.js --base origin/develop --fast --run" \
  "fastargv: the land log records the exact default argv"

# Negative control (RED before the fix): strip '--fast' from the default argv in a copy of
# the script and the same case must show the argv WITHOUT --fast. If the mutation does not
# apply, this control proves nothing (sed_mutant refuses an identical result). The mutant run
# uses a fresh clone so the real script's landed merge (already pushed) cannot interfere.
FASTARGV_MUT_DIR="$TEST_TMP/mutant-scripts-fastargv"; mkdir -p "$FASTARGV_MUT_DIR"
sed_mutant "$SCRIPT" "$FASTARGV_MUT_DIR/land-branch.js" "s/'--fast', //"
ln -sfn "$REPO_ROOT/scripts/lib" "$FASTARGV_MUT_DIR/lib"
make_repo fastargv_mut
git -C "$WORK" checkout -q feat/land
mkdir -p "$WORK/scripts"
cp "$TEST_TMP/fastargv/scripts/affected-suites.js" "$WORK/scripts/affected-suites.js"
git -C "$WORK" add scripts/affected-suites.js
git -C "$WORK" commit -qm 'recording affected-suites stub'
git -C "$WORK" checkout -q develop
rm -f "$SUITES_ARGV_LOG"
# The stub commit moved feat/land after make_repo: the receipt must pin feat/land's NEW tip.
write_review "$REVIEW" SHIP-AS-IS
(
  cd "$WORK" || exit 99
  unset LAND_BRANCH_SUITES_CMD
  export LAND_BRANCH_CHECK_CMDS="$OK_CHECKS_JSON"
  env -u AUTOPILOT_SESSION_ID node "$FASTARGV_MUT_DIR/land-branch.js" \
    --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
) >"$TEST_TMP/land-fastargv-mut.out" 2>"$TEST_TMP/land-fastargv-mut.err"
FASTARGV_MUT_RC=$?
# The control is only meaningful when the mutant RAN: it must exit 0 (the merge landed)
# and its recording stub must have been called at all (--run and --base prove the suites
# step executed and the argv reached the stub). Only THEN does the absence of --fast
# mean something — a missing or empty log, a crashed mutant or a setup error would
# otherwise pass vacuously (the review fix: 2>/dev/null + ignored rc made that possible).
assert_eq "$FASTARGV_MUT_RC" "0" "fastargv negative control: the mutant run exits 0 (it landed)"
assert_file_exists "$SUITES_ARGV_LOG" "fastargv negative control: the mutant's suites stub was called at all"
FASTARGV_MUT_ARGS="$(cat "$SUITES_ARGV_LOG" 2>/dev/null)"
assert_contains "$FASTARGV_MUT_ARGS" "--run" "fastargv negative control: the mutant argv carries --run (the suites step really ran)"
assert_contains "$FASTARGV_MUT_ARGS" "--base origin/develop" "fastargv negative control: the mutant argv carries --base origin/develop"
assert_not_contains "$FASTARGV_MUT_ARGS" "--fast" \
  "fastargv negative control: RED (intended) — without the flag in the argv the call runs bare"
rm -rf "$FASTARGV_MUT_DIR"
unset SUITES_ARGV_LOG

# --- round 2 (fail closed): a receipt with NO usable head_sha refuses BEFORE any merge
# write (Fleet-Task 01MA4CK8DK2PTVWADQ2H1QCV9A). The merge point is land-branch.js itself:
# the fail-closed check lowercases the echoed head_sha and refuses with status
# review_head_moved (exit 1) when it is absent, blank, or not 40/64 hex — there is no
# branch-name / verifiedTip fallback. (a) blank/absent head_sha refuses; (b) an uppercase
# FULL 40-hex sha case-folds to valid and still merges (the fold is what makes upper-case
# legal, per the round-1 contract); (c) an uppercase SHORT / malformed sha refuses;
# (d) negative control: with the fail-closed check removed the SAME blank fixture merges
# by branch name — the pre-round-2 fail-open shape.
#
# (a) blank head_sha: the receipt echoes none -> review_head_moved, exit 1, remote unmoved.
reset_env
make_repo nohead_blank
REVIEW="$TEST_TMP/review-nohead-blank.json"
write_review "$REVIEW" SHIP-AS-IS ""   # explicit empty head_sha
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "nohead-blank"
assert_neq "$LAND_RC" "0" "nohead-blank exits non-zero — the branch-name fallback is gone"
assert_eq "$(jfield status)" "review_head_moved" "nohead-blank status review_head_moved"
assert_contains "$(jfield detail)" "no usable head_sha" "nohead-blank names the refusal"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "nohead-blank remote unchanged"

# (b) case-fold positive: an UPPERCASE full 40-hex tip is folded to lowercase, which IS
# 40-hex, so the run merges. The receipt pins the tip (FEAT_SHA) upper-cased.
reset_env
make_repo nohead_upper_full
REVIEW="$TEST_TMP/review-nohead-upperfull.json"
write_review "$REVIEW" SHIP-AS-IS "$(printf '%s' "$FEAT_SHA" | tr 'a-f' 'A-F')"
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "nohead-upperfull"
assert_eq "$LAND_RC" "0" "nohead-upperfull exits 0 — the case-fold makes an upper-case full sha legal"
assert_eq "$(jfield status)" "landed" "nohead-upperfull landed"

# (c) malformed head_sha: an upper-case SHORT code (not 40/64 hex after folding) refuses.
reset_env
make_repo nohead_malformed
REVIEW="$TEST_TMP/review-nohead-malformed.json"
write_review "$REVIEW" SHIP-AS-IS "DEADBEEF"   # 8 chars, upper-case: short + not full hex
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "nohead-malformed"
assert_neq "$LAND_RC" "0" "nohead-malformed exits non-zero"
assert_eq "$(jfield status)" "review_head_moved" "nohead-malformed status review_head_moved"
assert_contains "$(jfield detail)" "not 40/64 lowercase hex" "nohead-malformed names the refusal"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "nohead-malformed remote unchanged"

# (d) negative control: strip the fail-closed refusal from a copy of land-branch.js and
# re-run the blank fixture. WITHOUT the check the mutant falls back to the branch name
# (the pre-round-2 fail-open shape): it merges. Two seds (sed_mutant for the first,
# sed_mutate on the result for the rest — the case-20/22 shape): the guard is neutered,
# and the receipt rev-parse falls back to the branch tip so a blank head_sha still
# resolves. `@` is the delimiter (the guard's regex has `|` and `$`); the guard pattern
# matches on its unique `.test(receiptHead)) {` tail.
NOHEAD_LB_DIR="$TEST_TMP/mutant-land-branch-nohead"; mkdir -p "$NOHEAD_LB_DIR"
sed_mutant "$SCRIPT" "$NOHEAD_LB_DIR/land-branch.js" 's@if (!/.*\.test(receiptHead)) {@if (false) { // MUTANT: the fail-closed head_sha refusal is gone@'
sed_mutate "$NOHEAD_LB_DIR/land-branch.js" 's@`\${receiptHead}\^{commit}`@`\${receiptHead || branchLabel(opts.branch)}^{commit}`@'
ln -sfn "$REPO_ROOT/scripts/lib" "$NOHEAD_LB_DIR/lib"
make_repo nohead_lb_mut
REVIEW="$TEST_TMP/review-nohead-lbmut.json"
write_review "$REVIEW" SHIP-AS-IS ""   # blank head_sha again
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
(
  cd "$WORK" || exit 99
  if [ -n "${LAND_SUITES_CMD+x}" ]; then export LAND_BRANCH_SUITES_CMD="$LAND_SUITES_CMD"; fi
  if [ -n "${LAND_CHECK_CMDS+x}" ]; then export LAND_BRANCH_CHECK_CMDS="$LAND_CHECK_CMDS"; fi
  env -u AUTOPILOT_SESSION_ID node "$NOHEAD_LB_DIR/land-branch.js" \
    --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
) >"$TEST_TMP/land-nohead-lbmut.out" 2>"$TEST_TMP/land-nohead-lbmut.err"
NOHEAD_LB_RC=$?
NOHEAD_LB_OUT="$(cat "$TEST_TMP/land-nohead-lbmut.out")"
assert_neq "$NOHEAD_LB_RC" "1" "case44 negative control: RED (intended) — without the fail-closed check the mutant does NOT refuse with review_head_moved"
assert_eq "$(printf '%s' "$NOHEAD_LB_OUT" | node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.status??""))' "$NOHEAD_LB_OUT" 2>/dev/null)" "landed" \
  "case44 negative control: the mutant merges by branch name — the fail-closed check is what refused"
rm -rf "$NOHEAD_LB_DIR"

# --- slim2: content-tree pin + mechanical auto-fix (Fleet-Task 01MAANX255190E89CXY4WH6MY6)
# (a) a follow-up commit that only flips a file mode is NOT review_head_moved
# (b) a follow-up commit that changes one content line IS review_head_moved
# (c) a new hooks/tests/*.test.sh missing +x is auto-fixed and lands
# (d) after the auto-fix the original checks still red → check_failed, no push

# (a) mode-only follow-up after the reviewed head
reset_env
make_repo mode_only
REVIEW="$TEST_TMP/review-mode-only.json"
write_review "$REVIEW" SHIP-AS-IS "$FEAT_SHA"
git -C "$WORK" checkout -q feat/land
chmod +x "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm 'mode only: +x on b.txt'
MODE_TIP="$(git -C "$WORK" rev-parse HEAD)"
git -C "$WORK" checkout -q develop
assert_neq "$MODE_TIP" "$FEAT_SHA" "mode-only: follow-up commit moved the tip"
assert_eq "$(git -C "$WORK" rev-parse "$FEAT_SHA:b.txt")" "$(git -C "$WORK" rev-parse "$MODE_TIP:b.txt")" "mode-only: blob content unchanged"
assert_eq "$(git -C "$WORK" ls-tree "$MODE_TIP" b.txt | awk '{print $1}')" "100755" "mode-only: follow-up only flipped the mode"
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "mode-only"
assert_eq "$LAND_RC" "0" "mode-only exits 0 — content tree matches the reviewed head"
assert_eq "$(jfield status)" "landed" "mode-only landed (not review_head_moved)"

# (b) one content line changed after the reviewed head
reset_env
make_repo content_moved
REVIEW="$TEST_TMP/review-content-moved.json"
write_review "$REVIEW" SHIP-AS-IS "$FEAT_SHA"
git -C "$WORK" checkout -q feat/land
printf 'feature changed\n' > "$WORK/b.txt"
git -C "$WORK" add b.txt
git -C "$WORK" commit -qm 'content: one line changed'
git -C "$WORK" checkout -q develop
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$OK_CHECKS_JSON"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "content-moved"
assert_neq "$LAND_RC" "0" "content-moved exits non-zero"
assert_eq "$(jfield status)" "review_head_moved" "content-moved status review_head_moved"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "content-moved remote unchanged"

# (c) new test file missing +x → land auto-fixes and merges
reset_env
make_repo autofix_exec
git -C "$WORK" checkout -q feat/land
mkdir -p "$WORK/hooks/tests"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$WORK/hooks/tests/new-suite.test.sh"
git -C "$WORK" add hooks/tests/new-suite.test.sh
git -C "$WORK" update-index --chmod=-x hooks/tests/new-suite.test.sh
git -C "$WORK" commit -qm 'add test without +x'
FEAT_SHA="$(git -C "$WORK" rev-parse HEAD)"
git -C "$WORK" checkout -q develop
assert_eq "$(git -C "$WORK" ls-tree feat/land hooks/tests/new-suite.test.sh | awk '{print $1}')" "100644" \
  "autofix-exec: fixture starts without +x"
REVIEW="$TEST_TMP/review-autofix-exec.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(node -e 'process.stdout.write(JSON.stringify([["node", process.argv[1], "--root", process.argv[2]]]))' "$REPO_ROOT/scripts/check-test-exec-bits.js" "$WORK")"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "autofix-exec"
assert_eq "$LAND_RC" "0" "autofix-exec exits 0 — land chmod +x and merged"
assert_eq "$(jfield status)" "landed" "autofix-exec landed"
assert_eq "$(git -C "$BARE" ls-tree develop hooks/tests/new-suite.test.sh | awk '{print $1}')" "100755" \
  "autofix-exec: landed tree has +x on the new test"

# (d) auto-fix cannot clear a remaining red check → still check_failed, no push
reset_env
make_repo autofix_still_red
git -C "$WORK" checkout -q feat/land
mkdir -p "$WORK/hooks/tests"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$WORK/hooks/tests/new-suite.test.sh"
git -C "$WORK" add hooks/tests/new-suite.test.sh
git -C "$WORK" update-index --chmod=-x hooks/tests/new-suite.test.sh
git -C "$WORK" commit -qm 'add test without +x'
FEAT_SHA="$(git -C "$WORK" rev-parse HEAD)"
git -C "$WORK" checkout -q develop
REVIEW="$TEST_TMP/review-autofix-still-red.json"
write_review "$REVIEW" SHIP-AS-IS
LAND_SUITES_CMD="$OK_SUITES_JSON"
LAND_CHECK_CMDS="$(node -e 'process.stdout.write(JSON.stringify([["node", process.argv[1], "--root", process.argv[2]], [process.argv[3]]]))' "$REPO_ROOT/scripts/check-test-exec-bits.js" "$WORK" "$FAIL_CHECK")"
BEFORE="$(git -C "$BARE" rev-parse develop)"
run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
assert_one_json_line "autofix-still-red"
assert_neq "$LAND_RC" "0" "autofix-still-red exits non-zero"
assert_eq "$(jfield status)" "check_failed" "autofix-still-red still check_failed after auto-fix"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "autofix-still-red remote unchanged"

# End-of-test sweep: remove only the land-branch-XXXXXX dirs this test's own
# runs mkdtemp'd (recorded from each run's JSON log path), never a glob.
# The shared test fixture removes TEST_TMP, including these recorded log dirs.

finalize_test
