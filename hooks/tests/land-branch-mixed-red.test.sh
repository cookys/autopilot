#!/usr/bin/env bash
# scripts/land-branch.js — a non-zero suites exit with a complete --attribute triple
# splits preexisting reds out of new_red (base_red) while still blocking on the new
# ones; incomplete attribution keeps every red in new_red.
. "$(dirname "$0")/lib.sh"
unset GIT_ALLOW_PROTOCOL
export GIT_CONFIG_COUNT=0

SCRIPT="$REPO_ROOT/scripts/land-branch.js"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [$TEST_NAME] scripts/land-branch.js does not exist" >&2
  exit 1
fi

FLEET_ID="01M7HT6Y73KP3QADS18HYCRMEK"
BODY="$TEST_TMP/body.txt"
printf '%s\n' 'land the reviewed branch' > "$BODY"
OK_CHECK="$TEST_TMP/ok-check.sh"
printf '%s\n' '#!/bin/bash' 'exit 0' > "$OK_CHECK"
chmod +x "$OK_CHECK"

argv_json() { node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' "$@"; }
checks_json() { node -e 'process.stdout.write(JSON.stringify([process.argv.slice(1)]))' "$@"; }
OK_CHECKS_JSON="$(checks_json "$OK_CHECK")"

make_suite() { # $1 path $2 exit code; stdout lines on stdin
  local path="$1" code="$2"
  {
    printf '#!/bin/bash\n'
    cat
    printf 'exit %s\n' "$code"
  } > "$path"
  chmod +x "$path"
}

reset_env() { unset LAND_SUITES_CMD LAND_CHECK_CMDS; }

write_review() {
  local sha
  sha="$(git -C "$WORK" rev-parse "feat/land^{commit}" 2>/dev/null || true)"
  node -e 'const fs=require("fs"); const j={verdict:process.argv[2], model:"grok-4.7", runner:"test-runner"}; if(process.argv[3]) j.head_sha=process.argv[3]; fs.writeFileSync(process.argv[1], JSON.stringify(j));' "$1" "$2" "$sha"
}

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
  git -C "$WORK" checkout -q develop
}

run_land() {
  local work="$1"
  shift
  local script="${LAND_BRANCH_SCRIPT:-$SCRIPT}"
  local out="$TEST_TMP/land.out" err="$TEST_TMP/land.err"
  (
    cd "$work" || exit 99
    if [ -n "${LAND_SUITES_CMD+x}" ]; then export LAND_BRANCH_SUITES_CMD="$LAND_SUITES_CMD"; else unset LAND_BRANCH_SUITES_CMD; fi
    if [ -n "${LAND_CHECK_CMDS+x}" ]; then export LAND_BRANCH_CHECK_CMDS="$LAND_CHECK_CMDS"; else unset LAND_BRANCH_CHECK_CMDS; fi
    env -u AUTOPILOT_SESSION_ID node "$script" "$@"
  ) >"$out" 2>"$err"
  LAND_RC=$?
  LAND_OUT="$(cat "$out")"
  LAND_ERR="$(cat "$err")"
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
        *) fail "$1: unexpected stderr: $line" ;;
      esac
    done <<< "$LAND_ERR"
  fi
}

setup_case() { # $1 label $2 suite path
  local label="$1" suite="$2"
  reset_env
  make_repo "$label"
  REVIEW="$TEST_TMP/review-$label.json"
  write_review "$REVIEW" SHIP-AS-IS
  LAND_SUITES_CMD="$(argv_json "$suite")"
  LAND_CHECK_CMDS="$OK_CHECKS_JSON"
  BEFORE="$(git -C "$BARE" rev-parse develop)"
}

land_pushed() {
  run_land "$WORK" --branch feat/land --review-json "$REVIEW" --fleet-task "$FLEET_ID" --body-file "$BODY" --review-generation 1 --push
}

assert_first_case_result() { # uses the globals of the last land_pushed
  local tag="$1"
  assert_one_json_line "$tag"
  assert_eq "$LAND_RC" "1" "$tag: exits 1"
  assert_eq "$(jfield status)" "new_red" "$tag: status new_red"
  assert_eq "$(jfield new_red)" '["c.test.sh"]' "$tag: new_red only c.test.sh"
  assert_eq "$(jfield base_red)" '["a.test.sh","b.test.sh"]' "$tag: base_red is the two preexisting"
  assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "$tag: develop not pushed"
}

# --- exit 1, two preexisting + one new: split and still block on c.test.sh ---
MIXED_SUITE="$TEST_TMP/suite-mixed.sh"
make_suite "$MIXED_SUITE" 1 <<'EOF'
cat <<'OUT'
rc=1 a.test.sh
rc=1 b.test.sh
rc=1 c.test.sh
summary: 3 run, 3 failed
attribution: preexisting 2: a.test.sh b.test.sh
attribution: new 1: c.test.sh
attribution: unattributed 0
OUT
EOF
setup_case mixed_red "$MIXED_SUITE"
land_pushed
assert_first_case_result "mixed-red"

# --- exit 1, one preexisting + one unattributed: new_red is the unattributed one ---
UNATTR_SUITE="$TEST_TMP/suite-unattr.sh"
make_suite "$UNATTR_SUITE" 1 <<'EOF'
cat <<'OUT'
rc=1 a.test.sh
rc=1 b.test.sh
summary: 2 run, 2 failed
attribution: preexisting 1: a.test.sh
attribution: new 0
attribution: unattributed 1: b.test.sh
OUT
EOF
setup_case unattr_red "$UNATTR_SUITE"
land_pushed
assert_one_json_line "unattributed-red"
assert_eq "$LAND_RC" "1" "unattributed-red: exits 1"
assert_eq "$(jfield status)" "new_red" "unattributed-red: status new_red"
assert_eq "$(jfield new_red)" '["b.test.sh"]' "unattributed-red: new_red only b.test.sh"
assert_eq "$(jfield base_red)" '["a.test.sh"]' "unattributed-red: base_red only a.test.sh"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "unattributed-red: develop not pushed"

# --- exit 1, no attribution lines: every red stays in new_red and blocks ---
NOATTR_SUITE="$TEST_TMP/suite-noattr.sh"
make_suite "$NOATTR_SUITE" 1 <<'EOF'
cat <<'OUT'
rc=1 a.test.sh
rc=1 b.test.sh
summary: 2 run, 2 failed
OUT
EOF
setup_case no_attribution "$NOATTR_SUITE"
land_pushed
assert_one_json_line "no-attribution"
assert_eq "$LAND_RC" "1" "no-attribution: exits 1"
assert_eq "$(jfield status)" "new_red" "no-attribution: status new_red"
assert_eq "$(jfield new_red)" '["a.test.sh","b.test.sh"]' "no-attribution: all reds in new_red"
assert_eq "$(jfield base_red)" "" "no-attribution: no base_red"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "no-attribution: develop not pushed"

# --- exit 1, attribution all preexisting: old rule still blocks all reds ---
ALLPRE_SUITE="$TEST_TMP/suite-allpre.sh"
make_suite "$ALLPRE_SUITE" 1 <<'EOF'
cat <<'OUT'
rc=1 a.test.sh
rc=1 b.test.sh
summary: 2 run, 2 failed
attribution: preexisting 2: a.test.sh b.test.sh
attribution: new 0
attribution: unattributed 0
OUT
EOF
setup_case all_preexisting "$ALLPRE_SUITE"
land_pushed
assert_one_json_line "all-preexisting"
assert_eq "$LAND_RC" "1" "all-preexisting: exits 1"
assert_eq "$(jfield status)" "new_red" "all-preexisting: still blocks"
assert_eq "$(jfield new_red)" '["a.test.sh","b.test.sh"]' "all-preexisting: all reds in new_red"
assert_eq "$(jfield base_red)" "" "all-preexisting: no base_red"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "all-preexisting: develop not pushed"

# --- exit 1, attribution omits one red: coverage fails, all reds stay in new_red ---
MISSING_SUITE="$TEST_TMP/suite-missing.sh"
make_suite "$MISSING_SUITE" 1 <<'EOF'
cat <<'OUT'
rc=1 a.test.sh
rc=1 b.test.sh
rc=1 c.test.sh
summary: 3 run, 3 failed
attribution: preexisting 1: a.test.sh
attribution: new 1: b.test.sh
attribution: unattributed 0
OUT
EOF
setup_case missing_red "$MISSING_SUITE"
land_pushed
assert_one_json_line "missing-red"
assert_eq "$LAND_RC" "1" "missing-red: exits 1"
assert_eq "$(jfield status)" "new_red" "missing-red: still blocks"
assert_eq "$(jfield new_red)" '["a.test.sh","b.test.sh","c.test.sh"]' "missing-red: all reds in new_red"
assert_eq "$(jfield base_red)" "" "missing-red: no base_red"
assert_eq "$(git -C "$BARE" rev-parse develop)" "$BEFORE" "missing-red: develop not pushed"

# --- negative control: removing the non-zero split makes the first case red ---
MUTANT="$TEST_TMP/land-branch-mutant.js"
sed_mutant "$SCRIPT" "$MUTANT" 's/if (!covered)/if (!covered || true)/'
assert_contains "$(cat "$MUTANT")" 'if (!covered || true)' "negative control: mutation applied"
assert_neq "$(cmp -s "$SCRIPT" "$MUTANT"; echo $?)" "0" "negative control: mutant differs from the script"
setup_case mutant_first "$MIXED_SUITE"
LAND_BRANCH_SCRIPT="$MUTANT" land_pushed
assert_one_json_line "mutant-first"
assert_eq "$(jfield status)" "new_red" "mutant-first: still blocks"
assert_eq "$(jfield new_red)" '["a.test.sh","b.test.sh","c.test.sh"]' "mutant-first: old rule lists all reds"
assert_eq "$(jfield base_red)" "" "mutant-first: no base_red under the mutant"
( assert_first_case_result "mutant-first"; [ "${#__TEST_FAIL_MSGS[@]}" -eq 0 ]; ) >/dev/null 2>&1
assert_eq "$?" "1" "negative control: first-case assertions go red on the mutant"

finalize_test
