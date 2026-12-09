#!/usr/bin/env bash
# Finding-id generation in collect (scripts/hetero-review-loop.js): two findings
# from the same seat that share class and class_sites must not collide on one id.
# Same class/sites with different text -> distinct ids; fully identical findings
# -> a -2 suffix by order of appearance; a self-provided id is kept as-is.
# Fixture-driven only: stub dispatch, scratch repo, sandboxed HOME/ledger.
. "$(dirname "$0")/lib.sh"

LOOP="$REPO_ROOT/scripts/hetero-review-loop.js"
LEDGER="$TEST_TMP/ledger"
mkdir -p "$LEDGER"

# the Fleet-Task open check asks the fleet; point it at a stub so the suite never reaches the real fleet
FLEET_STUB="$TEST_TMP/fleet-open"; printf '#!/bin/sh\necho "{\\"status\\":\\"open\\"}"\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"

REPO="$TEST_TMP/repo"
mkdir -p "$REPO/scripts"
(
  cd "$REPO"
  git init -q
  git config user.email "test@example.com"
  git config user.name "Test User"
  echo "initial" > file.txt
  git add file.txt
  git commit -q -m "c1"
  echo "second" > file.txt
  git add file.txt
  git commit -q -m "c2"
  git checkout -q -b work
)
BASE=$(git -C "$REPO" rev-parse HEAD~1)

STUB="$TEST_TMP/dispatch-stub.sh"
cat > "$STUB" << 'EOF'
#!/usr/bin/env bash
printf '%s\n' "$STUB_SEAT_RESPONSE"
EOF
chmod +x "$STUB"

# gen 1 with --phase-base: no previous findings, so the class_scan gate (gen > 1) stays out of the way.
run_collect() {
  local phase="$1" response="$2"
  env -i "PATH=$PATH" "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "AUTOPILOT_TEST_CN_GATE_OFF=1" \
    "AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59" "FLEET_BIN=$FLEET_STUB" \
    "AUTOPILOT_DISPATCH_REVIEW_SCRIPT=$STUB" "STUB_SEAT_RESPONSE=$response" \
    node "$LOOP" collect --implementer-engine claude-sonnet-5 --repo-root "$REPO" \
      --ledger "$LEDGER" --phase "$phase" --generation 1 --branch work --phase-base "$BASE" \
      --seats "gpt-m1/low@codex" < /dev/null 2>&1
}

findings_ids() {
  node -e 'const f = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).findings; console.log(f.map((x) => x.id).join("\n"));' "$1" 2>&1
}

# Case 1: same class and class_sites, different text -> distinct ids without suffixes
RESP1='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"{\"findings\":[{\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"first distinct finding body\"},{\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"second different finding body\"}]}"}'
R1=$(run_collect ids-text "$RESP1")
assert_exit_code "$?" "0" "case 1: collect exits 0"
F1="$LEDGER/review-ids-text/g1/findings.json"
assert_file_exists "$F1" "case 1: findings.json written"
IDS1=$(findings_ids "$F1")
ID1A=$(printf '%s\n' "$IDS1" | sed -n 1p)
ID1B=$(printf '%s\n' "$IDS1" | sed -n 2p)
assert_eq "$(printf '%s\n' "$IDS1" | grep -c .)" "2" "case 1: two findings collected"
[ -n "$ID1A" ] && [ -n "$ID1B" ] && [ "$ID1A" != "$ID1B" ]
assert_exit_code "$?" "0" "case 1: same class/sites, different text -> distinct ids"
case "$ID1A$ID1B" in *-2|*-3) fail "case 1: distinct text alone should differentiate ids, got $ID1A / $ID1B" ;; *) : ;; esac

# Case 2: fully identical findings (class, sites and text) -> the second id gets a -2 suffix
RESP2='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"{\"findings\":[{\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"exact same body\"},{\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"exact same body\"}]}"}'
R2=$(run_collect ids-identical "$RESP2")
assert_exit_code "$?" "0" "case 2: collect exits 0"
F2="$LEDGER/review-ids-identical/g1/findings.json"
assert_file_exists "$F2" "case 2: findings.json written"
IDS2=$(findings_ids "$F2")
ID2A=$(printf '%s\n' "$IDS2" | sed -n 1p)
ID2B=$(printf '%s\n' "$IDS2" | sed -n 2p)
assert_eq "$ID2B" "${ID2A}-2" "case 2: duplicate finding id suffixed -2 by order of appearance"
assert_not_contains "$IDS2" "-3" "case 2: no stray -3 suffix"

# Case 3: a finding that carries its own id keeps it unchanged
RESP3='{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"{\"findings\":[{\"id\":\"my-custom-id\",\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"custom id body\"}]}"}'
R3=$(run_collect ids-self "$RESP3")
assert_exit_code "$?" "0" "case 3: collect exits 0"
F3="$LEDGER/review-ids-self/g1/findings.json"
assert_file_exists "$F3" "case 3: findings.json written"
IDS3=$(findings_ids "$F3")
assert_eq "$IDS3" "my-custom-id" "case 3: self-provided id is preserved verbatim"

finalize_test
