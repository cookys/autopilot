#!/usr/bin/env bash
# fallback-deepseek-skip.test.sh — a non-allowlisted repo skips deepseek-flash and
# continues the implementer fallback chain; an allowlisted repo may select it.
# After zdr_until (UTC), the same seat is skipped even on an allowlisted repo.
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

plan_keys() { # cwd [now]
  local now="${2:-2026-12-21}"
  (cd "$1" && AUTOPILOT_NOW="$now" AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" timeout 20 node "$REPO_ROOT/scripts/lib/seat-fallback.js" implementer --all) \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);const keys=(Array.isArray(j)?j:j.chain||[]).map(r=>r.key);process.stdout.write(keys.join(" "));});'
}

first_key() { # cwd now [seat-fallback.js]
  local bin="${3:-$REPO_ROOT/scripts/lib/seat-fallback.js}"
  (cd "$1" && AUTOPILOT_NOW="$2" AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" timeout 20 node "$bin" implementer) \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);process.stdout.write(j && j.key ? j.key : "");});'
}

OK_KEYS="$(plan_keys "$OK")"
BAD_KEYS="$(plan_keys "$BAD")"
assert_contains "$OK_KEYS" "deepseek-flash" "allowlisted repo keeps deepseek-flash on the implementer chain ($OK_KEYS)"
assert_not_contains "$BAD_KEYS" "deepseek-flash" "non-allowlisted repo skips deepseek-flash ($BAD_KEYS)"
assert_contains "$BAD_KEYS" "agy" "non-allowlisted repo continues to the next chain seat ($BAD_KEYS)"

# Negative: drop deepseek from the family list and the allowlisted repo also skips.
LIST="$TEST_TMP/families.json"
printf '%s\n' '{"repo_allowlist_families":["moonshot","minimax"]}' > "$LIST"
NEG="$(cd "$OK" && AUTOPILOT_NOW=2026-12-21 AUTOPILOT_FALLBACK_CHAIN_FILE="$CHAIN" AUTOPILOT_CN_REPO_ALLOWLIST_FAMILIES_FILE="$LIST" timeout 20 node "$REPO_ROOT/scripts/lib/seat-fallback.js" implementer --all)"
NEG_KEYS="$(printf '%s' "$NEG" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const j=JSON.parse(s);const keys=(Array.isArray(j)?j:j.chain||[]).map(r=>r.key);process.stdout.write(keys.join(" "));});')"
assert_not_contains "$NEG_KEYS" "deepseek-flash" "without deepseek on the family list the allowlisted repo skips it ($NEG_KEYS)"

# zdr_until: date not yet past keeps deepseek; 2027-01-01 skips it and takes the next seat.
BEFORE_FIRST="$(first_key "$OK" "2026-12-21")"
assert_eq "deepseek-flash" "$BEFORE_FIRST" "UTC date on or before zdr_until still selects deepseek-flash ($BEFORE_FIRST)"
AFTER_KEYS="$(plan_keys "$OK" "2027-01-01")"
AFTER_FIRST="$(first_key "$OK" "2027-01-01")"
assert_not_contains "$AFTER_KEYS" "deepseek-flash" "UTC date after zdr_until skips deepseek-flash ($AFTER_KEYS)"
assert_eq "agy" "$AFTER_FIRST" "UTC date after zdr_until selects the next chain seat ($AFTER_FIRST)"

# Negative control: strip the date judgment; the expired case must turn red
# (deepseek-flash stays selected on 2027-01-01).
MUT_ROOT="$TEST_TMP/mut"
mkdir -p "$MUT_ROOT"
cp -a "$REPO_ROOT/scripts" "$MUT_ROOT/scripts"
MUT_CHAIN="$MUT_ROOT/scripts/lib/fallback-chain.js"
MUT_SEAT="$MUT_ROOT/scripts/lib/seat-fallback.js"
timeout 10 node -e '
  const fs = require("fs");
  const file = process.argv[1];
  const src = fs.readFileSync(file, "utf8");
  const next = src.replace(/function chainKeyZdrExpired\(key, opts = \{\}\) \{[\s\S]*?\n\}/, "function chainKeyZdrExpired(key, opts = {}) {\n  return false;\n}");
  if (next === src) process.exit(2);
  fs.writeFileSync(file, next);
' "$MUT_CHAIN" || fail "negative control: date-judgment mutant rewrite missed"
MUT_FIRST="$(first_key "$OK" "2027-01-01" "$MUT_SEAT")"
assert_eq "deepseek-flash" "$MUT_FIRST" "negative control: without the date judgment, 2027-01-01 still selects deepseek-flash ($MUT_FIRST)"
if [ "$MUT_FIRST" = "$AFTER_FIRST" ]; then
  fail "negative control: expired-date assertion stayed green after removing the date judgment"
fi

finalize_test
