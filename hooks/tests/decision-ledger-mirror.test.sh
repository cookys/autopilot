#!/usr/bin/env bash
export TMPDIR=/tmp
. "$(dirname "$0")/lib.sh"
# hippo resolution: a real binary when this host has one, else the shared fake (lib/fake-hippo.js,
# wired like project-record-hippomask.test.sh). The suite runs either way — no SKIP — and the final
# PASS line names which one ran (real vs fake).
FAKE="$REPO_ROOT/hooks/tests/lib/fake-hippo.js"
if [ -n "${HIPPO_BIN:-}" ]; then
  _c="$(command -v "$HIPPO_BIN" 2>/dev/null || true)"
  if [ -z "$_c" ]; then
    echo "FAIL [decision-ledger-mirror] HIPPO_BIN is set but not executable: $HIPPO_BIN" >&2
    exit 1
  fi
  export HIPPO_BIN="$_c"
else
  _c="$(command -v hippo 2>/dev/null || true)"
  _h="${AUTOPILOT_TEST_REAL_HOME:-$HOME}"
  if [ -z "$_c" ] && [ -f "$_h/.local/bin/hippo" ] && [ -x "$_h/.local/bin/hippo" ]; then _c="$_h/.local/bin/hippo"; fi
  if [ -n "$_c" ]; then export HIPPO_BIN="$_c"; else export HIPPO_BIN="$FAKE"; fi
fi
case "$HIPPO_BIN" in
  "$FAKE") TEST_NAME="decision-ledger-mirror(fake hippo)" ;;
  *)       TEST_NAME="decision-ledger-mirror(real hippo)" ;;
esac
. "$(dirname "$0")/lib/hippo-sandbox.sh"
hs_setup
LEDGER="${AP_PLUGIN_ROOT:-$REPO_ROOT}/scripts/decision-ledger.js"
R="$(hs_mkrepo mirror store)"
row='{"decision_id":"example","rationale":"because"}'
run_ledger() { (cd "$R" && node "$LEDGER" "$@") 2>"$TEST_TMP/err"; }
H() { "$HIPPO_BIN" --json -C "$R" "$@"; }
get() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(eval(process.argv[1]))' "$@"; }
OUT="$(run_ledger append --kind decision --json "$row" --dedupe)"; RC=$?
assert_eq 0 "$RC" 'append succeeds'
assert_eq '' "$(cat "$TEST_TMP/err")" 'mirror has no error'
ID="$(H list --tag key:ledger:example --history | get 'd.data.records[0]?.id || ""')"
[ -n "$ID" ] || fail 'decision mirror missing by key ledger:example'
SHOW="$(H show "$ID")"
assert_eq true "$(printf '%s' "$SHOW" | get 'd.data.record.tags.includes("source:decision-ledger")')" 'decision tag'
assert_eq "$OUT" "$(printf '%s' "$SHOW" | get 'd.data.record.body.trimEnd()')" 'decision body matches row'
run_ledger append --kind decision --json "$row" --dedupe >/dev/null
assert_eq 1 "$(H list --tag key:ledger:example --history | get 'd.data.records.length')" 'dedupe leaves one record'
VETO="$(run_ledger veto --id example)"; RC=$?
assert_eq 0 "$RC" 'veto succeeds'
COUNT="$(H list --tag source:decision-ledger --history | get 'd.data.records.length')"
assert_eq 2 "$COUNT" 'veto mirrored'
VID="$(H list --tag source:decision-ledger --history | get 'd.data.records.find(r=>r.id!==process.argv[2]).id' "$ID")"
assert_eq "$VETO" "$(H show "$VID" | get 'd.data.record.body.trimEnd()')" 'veto body matches row'
run_ledger append --kind decision --json '{"decision_id":"Invalid ID","rationale":"hash key"}' >/dev/null
HASH="$(printf 'Invalid ID' | sha256sum | cut -c1-8)"
assert_eq 1 "$(H list --tag "key:ledger:$HASH" --history | get 'd.data.records.length')" 'invalid key uses sha256 prefix'
R="$(hs_mkrepo broken store)"
printf '#!/bin/sh\nexit 1\n' > "$TEST_TMP/broken"
chmod +x "$TEST_TMP/broken"
OUT="$(HIPPO_BIN="$TEST_TMP/broken" run_ledger append --kind decision --json "$row")"; RC=$?
assert_eq 0 "$RC" 'broken store append succeeds'
assert_contains "$(cat "$TEST_TMP/err")" 'decision-ledger:' 'broken store prints hint'
assert_eq "$OUT" "$(cat "$R/.git/autopilot/ledger/decisions.jsonl")" 'broken store keeps file row'
R="$(hs_mkrepo files)"
OUT="$(HIPPO_BIN="$TEST_TMP/broken" run_ledger append --kind decision --json "$row")"; RC=$?
assert_eq 0 "$RC" 'files append succeeds'
assert_eq '' "$(cat "$TEST_TMP/err")" 'files mode silent'
assert_eq "$OUT" "$(cat "$R/.git/autopilot/ledger/decisions.jsonl")" 'files output equals row'

# --- own store: writer role and host-free key tags (fake host names only: fakehost-a1; list from the
# per-suite AUTOPILOT_LEAK_GUARD_HOSTS file, like project-record-hippomask.test.sh)
GUARD="$HS_ROOT/hosts.json"
printf '%s\n' '{"strong":["fakehost-a1","fakehost-a2"],"contextual":[]}' > "$GUARD"
export AUTOPILOT_LEAK_GUARD_HOSTS="$GUARD"
# mk_own_repo <name> <git-user-name>: temp git repo whose store is autopilot's own (id "autopilot",
# isOwnStore true) with a host-bearing repo-local git identity as the no-HIPPO_ACTOR fallback writer.
mk_own_repo() {
  local repo
  repo="$(hs_mkrepo "$1")"
  "$HIPPO_BIN" --json -C "$repo" init --visibility internal --id autopilot >/dev/null || fail "mk_own_repo: hippo init $1"
  git -C "$repo" config user.name "$2" || fail "mk_own_repo: git user.name $1"
  printf '%s' "$repo"
}
# no_actor <args...>: run_ledger with HIPPO_ACTOR unset, so the mirror's role default applies.
no_actor() { (cd "$R" && env -u HIPPO_ACTOR node "$LEDGER" "$@") 2>"$TEST_TMP/err"; }

# 1. own store, no HIPPO_ACTOR: the writer is the seat/decision-ledger role, never the git user.name
R="$(mk_own_repo own-actor fakehost-a1-dev)"
OUT="$(no_actor append --kind decision --json '{"decision_id":"actor-default","rationale":"because"}' --dedupe)"; RC=$?
assert_eq 0 "$RC" 'role default: append succeeds'
assert_eq '' "$(cat "$TEST_TMP/err")" 'role default: mirror has no error'
ID="$(H list --tag key:ledger:actor-default --history | get 'd.data.records[0]?.id || ""')"
[ -n "$ID" ] || fail 'role default: decision mirrored'
SHOW="$(H show "$ID")"
assert_eq 'seat/decision-ledger' "$(printf '%s' "$SHOW" | get 'd.data.record.actor')" 'role default: writer is seat/decision-ledger'
assert_not_contains "$SHOW" 'fakehost-a1' 'role default: record carries no host name'

# 2. an explicit HIPPO_ACTOR still wins
R="$(mk_own_repo own-explicit fakehost-a1-dev)"
OUT="$(HIPPO_ACTOR=test/explicit run_ledger append --kind decision --json '{"decision_id":"explicit-actor","rationale":"because"}' --dedupe)"; RC=$?
assert_eq 0 "$RC" 'explicit actor: append succeeds'
ID="$(H list --tag key:ledger:explicit-actor --history | get 'd.data.records[0]?.id || ""')"
[ -n "$ID" ] || fail 'explicit actor: decision mirrored'
assert_eq 'test/explicit' "$(H show "$ID" | get 'd.data.record.actor')" 'explicit actor: writer is test/explicit'

# 3. own store, decision_id bearing a host name: the key tag is the sha256 form, the raw id never becomes a tag
R="$(mk_own_repo own-hostkey fakehost-a1-dev)"
DEC='dec-fakehost-a1-01'
OUT="$(no_actor append --kind decision --json "{\"decision_id\":\"$DEC\",\"rationale\":\"leak guard\"}" --dedupe)"; RC=$?
assert_eq 0 "$RC" 'host key: append succeeds'
assert_eq '' "$(cat "$TEST_TMP/err")" 'host key: mirror has no error'
HASH="$(printf '%s' "$DEC" | sha256sum | cut -c1-8)"
assert_eq 1 "$(H list --tag "key:ledger:$HASH" --history | get 'd.data.records.length')" 'host key: tag is the sha256 form'
assert_eq 0 "$(H list --tag "key:ledger:$DEC" --history | get 'd.data.records.length')" 'host key: raw decision_id is not a tag'
ID="$(H list --tag "key:ledger:$HASH" --history | get 'd.data.records[0]?.id || ""')"
assert_not_contains "$(H show "$ID")" 'fakehost-a1' 'host key: record carries no host name'
run_ledger append --kind decision --json "{\"decision_id\":\"$DEC\",\"rationale\":\"leak guard\"}" --dedupe >/dev/null
assert_eq 1 "$(H list --tag "key:ledger:$HASH" --history | get 'd.data.records.length')" 'host key: dedupe leaves one record'

# 4. no host in the id, or not the own store: the key tag stays the raw verbatim form (old records keep deduping)
R="$(mk_own_repo own-plain fakehost-a1-dev)"
run_ledger append --kind decision --json '{"decision_id":"plain-id","rationale":"because"}' --dedupe >/dev/null
assert_eq 1 "$(H list --tag key:ledger:plain-id --history | get 'd.data.records.length')" 'no host in id: raw key tag on the own store'
R="$(hs_mkrepo notown store)"
run_ledger append --kind decision --json '{"decision_id":"dec-fakehost-a1-02","rationale":"because"}' --dedupe >/dev/null
assert_eq 1 "$(H list --tag key:ledger:dec-fakehost-a1-02 --history | get 'd.data.records.length')" 'not own store: raw key tag keeps the id verbatim'

# --- 5. negative controls: a deliberately broken copy of decision-ledger.js must make the assertions
# above red for a leak reason (fakehost-a1 read back), not for a missing file.
# (a) the seat/decision-ledger role default dropped -> the host-bearing git user.name becomes the writer
NEG="$TEST_TMP/neg-actor"
mkdir -p "$NEG"
cp -r "$REPO_ROOT/scripts" "$NEG/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG/hooks" 2>/dev/null || true
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("if (!process.env.HIPPO_ACTOR) process.env.HIPPO_ACTOR = \x27seat/decision-ledger\x27;").join("/* role default removed (negative control) */");
  if (bad === s) { console.error("negative control (a): role-default line not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG/scripts/decision-ledger.js" || fail "negative control (a): could not build the role-default mutant"
R="$(mk_own_repo neg-actor fakehost-a1-dev)"
(cd "$R" && env -u HIPPO_ACTOR node "$NEG/scripts/decision-ledger.js" append --kind decision --json '{"decision_id":"actor-default","rationale":"because"}' >/dev/null 2>"$TEST_TMP/neg-a.err"); NEG_RC=$?
ID="$(H list --tag key:ledger:actor-default --history | get 'd.data.records[0]?.id || ""')"
[ -n "$ID" ] || fail "negative control (a): mutant did not mirror the decision ($(cat "$TEST_TMP/neg-a.err"))"
ACTOR="$(H show "$ID" | get 'd.data.record.actor')"
if [ "$NEG_RC" = 0 ] && printf '%s' "$ACTOR" | grep -q 'fakehost-a1'; then
  assert_eq 1 1 "negative control (a): without the role default the writer reads fakehost-a1 ($ACTOR)"
else
  fail "negative control (a): expected the host-bearing git user.name as writer (rc=$NEG_RC, actor=$ACTOR, err=$(cat "$TEST_TMP/neg-a.err"))"
fi
# (b) the own-host key branch dropped -> the raw host-bearing decision_id becomes the key tag
NEG2="$TEST_TMP/neg-hash"
mkdir -p "$NEG2"
cp -r "$REPO_ROOT/scripts" "$NEG2/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG2/hooks" 2>/dev/null || true
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("hippo.redactHostText(token) !== token").join("false");
  if (bad === s) { console.error("negative control (b): own-host key branch not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG2/scripts/decision-ledger.js" || fail "negative control (b): could not build the raw-key mutant"
R="$(mk_own_repo neg-hash fakehost-a1-dev)"
(cd "$R" && env -u HIPPO_ACTOR node "$NEG2/scripts/decision-ledger.js" append --kind decision --json '{"decision_id":"dec-fakehost-a1-03","rationale":"leak guard"}' >/dev/null 2>"$TEST_TMP/neg-b.err"); NEG_RC=$?
ID="$(H list --tag key:ledger:dec-fakehost-a1-03 --history | get 'd.data.records[0]?.id || ""')"
[ -n "$ID" ] || fail "negative control (b): mutant did not mirror the decision ($(cat "$TEST_TMP/neg-b.err"))"
SHOW="$(H show "$ID")"
if [ "$NEG_RC" = 0 ] && printf '%s' "$SHOW" | grep -q 'key:ledger:dec-fakehost-a1-03'; then
  assert_eq 1 1 'negative control (b): without the own-host branch the raw id puts fakehost-a1 into the tag'
else
  fail "negative control (b): expected the raw host-bearing id in the tags (rc=$NEG_RC, err=$(cat "$TEST_TMP/neg-b.err"))"
fi
finalize_test
