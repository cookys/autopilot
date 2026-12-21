#!/usr/bin/env bash
# fallback-deepseek-skip.test.sh — a non-allowlisted repo skips deepseek-flash and
# continues the implementer fallback chain; an allowlisted repo may select it.
. "$(dirname "$0")/../../hooks/tests/lib.sh"

make_repo() {
  mkdir -p "$1"
  git -C "$1" init -q -b develop
  git -C "$1" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
  git -C "$1" config remote.origin.url "$2"
}

OK="$TEST_TMP/ok"
BAD="$TEST_TMP/bad"
make_repo "$OK" "https://github.com/cookys/fleet.git"
make_repo "$BAD" "https://github.com/other/x.git"

# Data-file order puts deepseek-flash first so a skip is observable.
CHAIN="$TEST_TMP/chain.json"
printf '%s\n' '{"chains":{"implementer":["deepseek-flash","agy","grok","glm"]}}' > "$CHAIN"

keys_for() {
  AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" timeout 20 node "$REPO_ROOT/scripts/lib/fallback-chain.js" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);process.stdout.write((j.chains.implementer||[]).join(" "));});'
}

assert_eq "deepseek-flash agy grok glm" "$(keys_for)" "data file order is what fallback-chain prints"

plan_keys() { # cwd
  (cd "$1" && AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" timeout 20 node "$REPO_ROOT/scripts/lib/seat-fallback.js" implementer --all) \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);const keys=(Array.isArray(j)?j:j.chain||[]).map(r=>r.key);process.stdout.write(keys.join(" "));});'
}

OK_KEYS="$(plan_keys "$OK")"
BAD_KEYS="$(plan_keys "$BAD")"
assert_contains "$OK_KEYS" "deepseek-flash" "allowlisted repo keeps deepseek-flash on the implementer chain ($OK_KEYS)"
assert_not_contains "$BAD_KEYS" "deepseek-flash" "non-allowlisted repo skips deepseek-flash ($BAD_KEYS)"
assert_contains "$BAD_KEYS" "agy" "non-allowlisted repo continues to the next chain seat ($BAD_KEYS)"

# Negative: drop deepseek from the family list and the allowlisted repo also skips.
LIST="$TEST_TMP/families.json"
printf '%s\n' '{"repo_allowlist_families":["moonshot","minimax"]}' > "$LIST"
NEG="$(cd "$OK" && AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE="$LIST" timeout 20 node "$REPO_ROOT/scripts/lib/seat-fallback.js" implementer --all)"
NEG_KEYS="$(printf '%s' "$NEG" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);const keys=(Array.isArray(j)?j:j.chain||[]).map(r=>r.key);process.stdout.write(keys.join(" "));});')"
assert_not_contains "$NEG_KEYS" "deepseek-flash" "without deepseek on the family list the allowlisted repo skips it ($NEG_KEYS)"

finalize_test
