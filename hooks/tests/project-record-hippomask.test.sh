#!/usr/bin/env bash
# hooks/tests/project-record-hippomask.test.sh - project-record.js masks host names ONCE, at the hippoMode
# entry, when the target store is autopilot's own (.hippo/repo.toml id = "autopilot"), so the store write and
# the BACKLOG.md row come from the same masked input and `check-backlog-entries.js --hippo --reconcile`
# agrees. Without a real hippo binary on this host the suite runs against a fake hippo (lib/fake-hippo.js)
# that models only the JSON surface the writer uses; it never touches the real ~/.autopilot or a real store.
# Fake names only: fakehost-t1 / fakehost-t2 (strong entries in a per-suite AUTOPILOT_LEAK_GUARD_HOSTS file).
# Red-checks: the negative control at the end copies the plugin tree to a temp dir, drops the masking step
# (or masks only the store) and requires the masked-write assertions to go red for a leak / reconcile reason.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/hippo-sandbox.sh"
hs_setup

PR="$REPO_ROOT/scripts/project-record.js"
CHECK="$REPO_ROOT/scripts/check-backlog-entries.js"
SW="$REPO_ROOT/scripts/check-backlog-single-writer.js"
FAKE="$REPO_ROOT/hooks/tests/lib/fake-hippo.js"
FIX="$REPO_ROOT/hooks/tests/fixtures/record-files/base"
export PROJECT_RECORD_NOW="2026-11-09T12:00:00.000Z"
export HIPPO_BIN="$FAKE"
H() { node "$FAKE" --json -C "$1" "${@:2}"; }
jf() { node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); const v=eval(process.argv[1]); console.log(typeof v==="object"?JSON.stringify(v):v)' "$1"; }
eq() { assert_eq "$2" "$1" "$3"; } # eq <expected> <actual> <msg>
spool_dir() { echo "$(git -C "$1" rev-parse --path-format=absolute --git-common-dir)/autopilot/hippo-spool"; }
spool_count() { find "$(spool_dir "$1")" -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }

# pr <args...>: runs project-record.js from the temp root; sets RC, OUT, ERR.
pr() {
  OUT="$(cd "$TEST_TMP" && node "$PR" "$@" 2>"$TEST_TMP/pr.err")"; RC=$?
  ERR="$(cat "$TEST_TMP/pr.err")"
}
# pru <args...>: pr with HIPPO_ACTOR unset, so the writer-role entry-point default applies.
pru() {
  OUT="$(cd "$TEST_TMP" && env -u HIPPO_ACTOR node "$PR" "$@" 2>"$TEST_TMP/pr.err")"; RC=$?
  ERR="$(cat "$TEST_TMP/pr.err")"
}
# mk_repo <name> <id>: temp git repo with a clean empty backlog view and a store with the given id.
# The fixture's prefilled rows would read as unimported drift, so the view starts at BL-0001.
mk_repo() {
  local repo
  repo="$(hs_mkrepo "$1")"
  mkdir -p "$repo/docs"
  printf '# Backlog\n\n<!-- next-id: BL-0001 -->\n' > "$repo/docs/BACKLOG.md"
  cp -r "$FIX/dot-claude" "$repo/.claude"
  git -C "$repo" add -A -f >/dev/null
  git -C "$repo" commit -q -m fixture || fail "mk_repo commit $1"
  H "$repo" init --id "$2" >/dev/null || fail "mk_repo init $1"
  git -C "$repo" add -A -f >/dev/null
  git -C "$repo" commit -q -m store || fail "mk_repo store commit $1"
  printf '%s' "$repo"
}
GUARD="$HS_ROOT/hosts.json"
printf '%s\n' '{"strong":["fakehost-t1","fakehost-t2","fakehost-a1","fakehost-a2"],"contextual":[]}' > "$GUARD"
export AUTOPILOT_LEAK_GUARD_HOSTS="$GUARD"
BL_FLAGS=(--trigger "when it is asked" --trigger-type ready --effort S --origin self --source "self 2026-11-09" --problem "A problem." --impact "Some impact.")

# --- 1. own store: backlog new with fake host names in every free-text field
R="$(mk_repo mask-own autopilot)"
pr --target "$R" --json backlog new --title "Row from fakehost-t1" --trigger "when fakehost-t1 asks" --trigger-type ready --effort S --origin self --source "seen on fakehost-t2" --problem "A problem on fakehost-t1." --impact "Some impact on fakehost-t2." --pointer none --context "context of fakehost-t1"
eq 0 "$RC" "mask new: exit 0"
ID="$(printf '%s' "$OUT" | jf d.id)"
[[ "$ID" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] && eq 1 1 "mask new: returns a 26-char ULID" || fail "mask new: id is not a ULID: $ID"
STORE_JSON="$(H "$R" show "$ID")"
assert_not_contains "$STORE_JSON" "fakehost-t1" "mask new: store record drops fakehost-t1"
assert_not_contains "$STORE_JSON" "fakehost-t2" "mask new: store record drops fakehost-t2"
assert_contains "$(printf '%s' "$STORE_JSON" | jf 'd.data.record.body')" "<host>" "mask new: store body carries <host>"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t1" "mask new: BACKLOG.md drops fakehost-t1"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t2" "mask new: BACKLOG.md drops fakehost-t2"
assert_contains "$(cat "$R/docs/BACKLOG.md")" "<host>" "mask new: BACKLOG.md carries <host>"
assert_contains "$(cat "$R/docs/BACKLOG.md")" "Row from <host>" "mask new: row title masked"
node "$CHECK" --hippo --reconcile --target "$R" >/dev/null 2>&1; eq 0 "$?" "mask new: reconcile exit 0"
git -C "$R" add -A >/dev/null
node "$SW" --staged --target "$R" >/dev/null 2>&1; eq 0 "$?" "mask new: single-writer --staged exit 0"

# --- 2. own store: backlog reply / close carry masked values into both sides
# A reply replaces the Reply bullet, which only a peer row carries, so reply on a peer row.
pr --target "$R" --json backlog new --title "Peer from fakehost-t2" --origin peer --reporter cuda --report "2026-11-09 fleet" --reply none --trigger "asked" --trigger-type peer --effort S --source "PEER-REPORTED cuda 2026-11-09" --problem "A peer problem on fakehost-t1." --impact "Some impact."
PID="$(printf '%s' "$OUT" | jf d.id)"
eq 0 "$RC" "mask peer new: exit 0"
pr --target "$R" backlog reply "$PID" --reply "2026-11-09 fakehost-t1"; eq 0 "$RC" "mask reply: exit 0"
assert_not_contains "$(H "$R" show "$PID")" "fakehost-t1" "mask reply: store body drops the host"
assert_contains "$(H "$R" show "$PID")" "- **Reply**: 2026-11-09 <host>" "mask reply: store Reply masked"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t1" "mask reply: BACKLOG.md drops the host"
assert_contains "$(cat "$R/docs/BACKLOG.md")" "- **Reply**: 2026-11-09 <host>" "mask reply: row Reply masked"
node "$CHECK" --hippo --reconcile --target "$R" >/dev/null 2>&1; eq 0 "$?" "mask reply: reconcile exit 0"
pr --target "$R" backlog close "$PID" done --by "fakehost-t1"; eq 0 "$RC" "mask close: exit 0"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t1" "mask close: BACKLOG.md drops the host"
assert_not_contains "$(H "$R" show "$PID")" "fakehost-t1" "mask close: store drops the host"
assert_contains "$(H "$R" show "$PID" | jf d.data.record.status)" "done" "mask close: record closed"

# --- 3. own store, hippo unavailable: the spooled plan carries no host name
R_S="$(mk_repo mask-spool autopilot)"
HIPPO_BIN=/nonexistent/hippo pr --target "$R_S" backlog new --title "Spooled from fakehost-t1" --trigger "when fakehost-t1 asks" --trigger-type ready --effort S --origin self --source "seen on fakehost-t2" --problem "A problem on fakehost-t1." --impact "Some impact on fakehost-t2."
eq 0 "$RC" "mask spool: exit 0 (spooled)"
eq 1 "$(spool_count "$R_S")" "mask spool: one spool file"
assert_not_contains "$(cat "$(spool_dir "$R_S")"/*.json)" "fakehost-t1" "mask spool: spool plan drops fakehost-t1"
assert_not_contains "$(cat "$(spool_dir "$R_S")"/*.json)" "fakehost-t2" "mask spool: spool plan drops fakehost-t2"
assert_contains "$(cat "$(spool_dir "$R_S")"/*.json)" "<host>" "mask spool: spool plan carries <host>"

# --- 4. non-own store: behaviour unchanged, host names pass through verbatim
R_O="$(mk_repo mask-other otherstore)"
pr --target "$R_O" --json backlog new --title "Row from fakehost-t1" --trigger "when it is asked" --trigger-type ready --effort S --origin self --source "seen on fakehost-t2" --problem "A problem on fakehost-t1." --impact "Some impact."
eq 0 "$RC" "other store: exit 0"
OID="$(printf '%s' "$OUT" | jf d.id)"
assert_contains "$(H "$R_O" show "$OID")" "fakehost-t1" "other store: store keeps fakehost-t1 verbatim"
assert_contains "$(H "$R_O" show "$OID")" "fakehost-t2" "other store: store keeps fakehost-t2 verbatim"
assert_contains "$(cat "$R_O/docs/BACKLOG.md")" "fakehost-t1" "other store: BACKLOG.md keeps fakehost-t1 verbatim"

# --- 5. malformed host list: fail closed, nothing written on either side
R_B="$(mk_repo mask-bad autopilot)"
printf '{not json' > "$HS_ROOT/hosts-bad.json"
export AUTOPILOT_LEAK_GUARD_HOSTS="$HS_ROOT/hosts-bad.json"
pr --target "$R_B" --json backlog new --title "Row from fakehost-t1" "${BL_FLAGS[@]}"
assert_neq "$RC" 0 "bad host list: write fails"
assert_contains "$ERR" "mask" "bad host list: error names the masking load"
eq 0 "$(H "$R_B" list --history | jf 'd.data.records.length')" "bad host list: store has no new record"
assert_not_contains "$(cat "$R_B/docs/BACKLOG.md")" "Row from fakehost-t1" "bad host list: BACKLOG.md unchanged"
eq 0 "$(spool_count "$R_B")" "bad host list: nothing spooled"
export AUTOPILOT_LEAK_GUARD_HOSTS="$GUARD"

# --- 6. pointer is free text: it lands in the BACKLOG.md row, so it is masked like any prose
# A pointer must resolve under a pointer root after masking, so the masked target is pre-created.
mkdir -p "$R/docs/backlog" && printf 'x\n' > "$R/docs/backlog/<host>.md"
pr --target "$R" --json backlog new --title "Pointer row" "${BL_FLAGS[@]}" --pointer "docs/backlog/fakehost-t1.md"
eq 0 "$RC" "mask pointer: exit 0"
PID6="$(printf '%s' "$OUT" | jf d.id)"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t1" "mask pointer: BACKLOG.md drops fakehost-t1"
assert_contains "$(cat "$R/docs/BACKLOG.md")" "docs/backlog/<host>.md" "mask pointer: BACKLOG.md carries the masked pointer"
assert_not_contains "$(H "$R" show "$PID6")" "fakehost-t1" "mask pointer: store drops fakehost-t1"
assert_contains "$(H "$R" show "$PID6")" "docs/backlog/<host>.md" "mask pointer: store carries the masked pointer"
assert_contains "$ERR" "masked host names in field(s)" "mask pointer: stderr reports masked fields"
assert_contains "$ERR" "pointer" "mask pointer: stderr names the pointer field"
assert_not_contains "$ERR" "fakehost-t1" "mask pointer: stderr never prints the masked name"
node "$CHECK" --hippo --reconcile --target "$R" >/dev/null 2>&1; eq 0 "$?" "mask pointer: reconcile exit 0"

# --- 7. format-gated skips: a well-formed commit passes the mask gate, a malformed one is masked
# --commit must name a real commit in the repo, so the hex case uses HEAD; the fake hippo accepts the
# git:<sha> link target and the close runs to the end (see the parity section), so the assertion is
# that masking did not fire at all. The malformed case is masked before validate, so it never reaches sha40.
HEAD_SHA="$(git -C "$R" rev-parse HEAD)"
pr --target "$R" --json backlog new --title "Commit hex row" "${BL_FLAGS[@]}"
C_HEX="$(printf '%s' "$OUT" | jf d.id)"
pr --target "$R" backlog close "$C_HEX" done --commit "$HEAD_SHA"
assert_not_contains "$ERR" "masked host names in field(s)" "mask commit hex: well-formed SHA is not masked"
pr --target "$R" --json backlog new --title "Commit text row" "${BL_FLAGS[@]}"
C_BAD="$(printf '%s' "$OUT" | jf d.id)"
pr --target "$R" backlog close "$C_BAD" done --commit fakehost-t1 --by none
assert_neq "$RC" 0 "mask commit text: non-hex commit is refused after masking"
assert_not_contains "$(cat "$R/docs/BACKLOG.md")" "fakehost-t1" "mask commit text: BACKLOG.md drops the non-hex commit"
assert_not_contains "$(H "$R" show "$C_BAD")" "fakehost-t1" "mask commit text: store drops the non-hex commit"
assert_contains "$ERR" "masked host names in field(s)" "mask commit text: stderr reports masked fields"
assert_contains "$ERR" "commit" "mask commit text: stderr names the commit field"

# --- 8. nothing masked: no stderr line
pr --target "$R" --json backlog new --title "Clean row" "${BL_FLAGS[@]}"
eq 0 "$RC" "no mask: exit 0"
assert_not_contains "$ERR" "masked host names in field(s)" "no mask: stderr has no masked-fields line"

# --- 9. negative control: pointer back on the skip list AND the row sweep removed -> red on a leak
# The mutant models the pre-fix writer: pointer unmasked and no namedFields sweep in ensureRow, so the
# named pointer reaches BACKLOG.md. The red reason must be the leaked name in the file, not a missing file.
NEG_P="$TEST_TMP/neg-pointer"
mkdir -p "$NEG_P"
cp -r "$REPO_ROOT/scripts" "$NEG_P/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG_P/hooks"
cp -r "$REPO_ROOT/references" "$NEG_P/references" 2>/dev/null || true
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.replace(/const MASK_SKIP_KEYS = new Set\(\[/, "const MASK_SKIP_KEYS = new Set([\"pointer\", ");
  if (bad === s) { console.error("negative control pointer: MASK_SKIP_KEYS line not found"); process.exit(1); }
  const bad2 = bad.split("typeof obj[k] === \x27string\x27 && hippo.redactHostText(obj[k]) !== obj[k]").join("false");
  if (bad2 === bad) { console.error("negative control pointer: namedFields sweep not found"); process.exit(1); }
  fs.writeFileSync(p, bad2);
' "$NEG_P/scripts/project-record.js" || fail "negative control pointer: could not build the pointer-skip mutant"
R_NP="$(mk_repo mask-neg-pointer autopilot)"
mkdir -p "$R_NP/docs/backlog" && printf 'x\n' > "$R_NP/docs/backlog/fakehost-t1.md"
node "$NEG_P/scripts/project-record.js" --target "$R_NP" --json backlog new --title "Pointer row" "${BL_FLAGS[@]}" --pointer "docs/backlog/fakehost-t1.md" >/dev/null 2>&1
assert_contains "$(cat "$R_NP/docs/BACKLOG.md")" "fakehost-t1" "negative control pointer: pointer-skip mutant leaks the host into BACKLOG.md"

# --- 10. negative control: mask removed from hippoMode -> red for a leak, not a missing file
NEG="$TEST_TMP/neg"
mkdir -p "$NEG"
cp -r "$REPO_ROOT/scripts" "$NEG/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG/hooks"
cp -r "$REPO_ROOT/references" "$NEG/references" 2>/dev/null || true
# The unmasked mutant: skip the masking step entirely. Anchored on hippoMode (own-store checks also
# exist in ensureRow and planUpsert; this mutant must remove the hippoMode mask, not those). The
# namedFields row sweep is removed too, so the named row input reaches BACKLOG.md as before the fix.
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.replace(/let p = p0;\n  if \(hippo\.isOwnStore\(repo\)\) \{[\s\S]*?\n  \}/, "let p = p0;\n  /* mask removed (negative control) */");
  if (bad === s) { console.error("negative control: masking block not found"); process.exit(1); }
  const bad2 = bad.split("typeof obj[k] === \x27string\x27 && hippo.redactHostText(obj[k]) !== obj[k]").join("false");
  if (bad2 === bad) { console.error("negative control: namedFields sweep not found"); process.exit(1); }
  fs.writeFileSync(p, bad2);
' "$NEG/scripts/project-record.js" || fail "negative control: could not build the unmasked mutant"
NEG_PR="$NEG/scripts/project-record.js"
R_N="$(mk_repo mask-neg autopilot)"
# The host name sits in Impact; with the sweep removed the row is written and the unmasked value can
# reach BACKLOG.md.
NEG_OUT="$(cd "$TEST_TMP" && node "$NEG_PR" --target "$R_N" --json backlog new --title "Unmasked neg row" --trigger "when it is asked" --trigger-type ready --effort S --origin self --source "self 2026-11-09" --problem "A problem." --impact "Some impact on fakehost-t1." --pointer none 2>/dev/null)"; NEG_RC=$?
if [ "$NEG_RC" = 0 ] && grep -q 'fakehost-t1' "$R_N/docs/BACKLOG.md"; then
  eq 1 1 "negative control: unmasked mutant leaks the host into BACKLOG.md"
else
  fail "negative control: unmasked mutant did not leak into BACKLOG.md (rc=$NEG_RC, file missing or clean)"
fi
# The store-only mutant: the store is masked (execute still redacts steps) but the row is not.
NEG2="$TEST_TMP/neg2"
mkdir -p "$NEG2"
cp -r "$REPO_ROOT/scripts" "$NEG2/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG2/hooks"
cp -r "$REPO_ROOT/references" "$NEG2/references" 2>/dev/null || true
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  // Make the mask a no-op for the `after` view but keep execute() redacting the store:
  // the simplest faithful store-only state is the pre-fix one, i.e. masking removed.
  // The namedFields row sweep goes too, so the row write is not refused either.
  const bad = s.replace(/let p = p0;\n  if \(hippo\.isOwnStore\(repo\)\) \{[\s\S]*?\n  \}/, "let p = p0;\n  /* mask removed (negative control) */");
  if (bad === s) { console.error("negative control 2: masking block not found"); process.exit(1); }
  const bad2 = bad.split("typeof obj[k] === \x27string\x27 && hippo.redactHostText(obj[k]) !== obj[k]").join("false");
  if (bad2 === bad) { console.error("negative control 2: namedFields sweep not found"); process.exit(1); }
  fs.writeFileSync(p, bad2);
' "$NEG2/scripts/project-record.js" || fail "negative control 2: could not build the store-only mutant"
R_N2="$(mk_repo mask-neg2 autopilot)"
node "$NEG2/scripts/project-record.js" --target "$R_N2" --json backlog new --title "Store-only neg row" --trigger "when it is asked" --trigger-type ready --effort S --origin self --source "self 2026-11-09" --problem "A problem." --impact "Some impact on fakehost-t1." --pointer none >/dev/null 2>&1
assert_contains "$(cat "$R_N2/docs/BACKLOG.md")" "fakehost-t1" "negative control 2: store-only masking leaves the host in BACKLOG.md"
assert_not_contains "$(H "$R_N2" list --history)" "fakehost-t1" "negative control 2: the store stays masked by execute()"

# --- 11. dedup key: hashed from the RAW input, so two decisions differing only by a host name stay two records
R_K="$(mk_repo key-raw autopilot)"
RAT1="$TEST_TMP/rat1"; printf 'rationale for drain one on fakehost-a1\n' > "$RAT1"
RAT2="$TEST_TMP/rat2"; printf 'rationale for drain two on fakehost-a2\n' > "$RAT2"
pr --target "$R_K" --json decision new --title "Drain one" --rationale-file "$RAT1" --ledger-row "drain fakehost-a1"; eq 0 "$RC" "key raw: first decision exits 0"
K1="$(printf '%s' "$OUT" | jf d.id)"
pr --target "$R_K" --json decision new --title "Drain two" --rationale-file "$RAT2" --ledger-row "drain fakehost-a2"; eq 0 "$RC" "key raw: second decision exits 0"
K2="$(printf '%s' "$OUT" | jf d.id)"
assert_neq "$K1" "$K2" "key raw: the two decisions get two ids"
eq 2 "$(H "$R_K" list --history | jf 'd.data.records.length')" "key raw: both decisions written"
assert_not_contains "$(H "$R_K" list --history)" "fakehost-a" "key raw: store drops the host names"
pr --target "$R_K" decision new --title "Drain one" --rationale-file "$RAT1" --ledger-row "drain fakehost-a1"
eq 0 "$RC" "key raw: rewrite exits 0"
assert_contains "$OUT" "already recorded" "key raw: rewrite of the same decision is deduped"
eq 2 "$(H "$R_K" list --history | jf 'd.data.records.length')" "key raw: rewrite adds no record"
# mutation: key computed after masking -> the two decisions collapse into one record (red)
NEG_K="$TEST_TMP/neg-key"; mkdir -p "$NEG_K"
cp -r "$REPO_ROOT/scripts" "$NEG_K/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_K/hooks"; cp -r "$REPO_ROOT/references" "$NEG_K/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("const key = rawKey;").join("const key = g.key || (handler.key && handler.key(p)) || crypto.randomBytes(8).toString(\x27hex\x27);");
  if (bad === s) { console.error("key mutant: rawKey line not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_K/scripts/project-record.js" || fail "key mutant: could not build the post-mask-key mutant"
R_KM="$(mk_repo key-raw-mut autopilot)"
node "$NEG_K/scripts/project-record.js" --target "$R_KM" --json decision new --title "Drain one" --rationale-file "$RAT1" --ledger-row "drain fakehost-a1" >/dev/null 2>&1
node "$NEG_K/scripts/project-record.js" --target "$R_KM" --json decision new --title "Drain two" --rationale-file "$RAT2" --ledger-row "drain fakehost-a2" >/dev/null 2>&1
eq 1 "$(H "$R_KM" list --history | jf 'd.data.records.length')" "key mutant: post-mask key collapses the two decisions into one record (red)"

# --- 12. duplicate-title check: stored titles are masked the same way before compare
R_T="$(mk_repo title-dup autopilot)"
printf '%s\n' '# Backlog' '' '<!-- next-id: BL-0002 -->' '' '### Row from fakehost-a1' '- **Id**: BL-0001' '- **Status**: open' '- **Since**: 2026-11-01' '- **Origin**: self' '- **Problem**: old problem.' '- **Impact**: old impact.' '- **Trigger**: when old' '- **Trigger-Type**: ready' '- **Effort**: S' '- **Source**: old source' '- **Pointer**: none' '' > "$R_T/docs/BACKLOG.md"
pr --target "$R_T" --json backlog new --title "Row from fakehost-a1" --trigger "when it is asked" --trigger-type ready --effort S --origin self --source "self 2026-11-09" --problem "A problem." --impact "Some impact." --pointer none
assert_neq "$RC" 0 "title dup: rewrite of an unmasked row is refused"
assert_contains "$ERR" "duplicate_title" "title dup: refusal names the duplicate-title rule"
eq 1 "$(grep -c '^### ' "$R_T/docs/BACKLOG.md")" "title dup: no second row added"
# mutation: compare against raw stored titles -> the rewrite is accepted and adds a row (red)
NEG_T2="$TEST_TMP/neg-title"; mkdir -p "$NEG_T2"
cp -r "$REPO_ROOT/scripts" "$NEG_T2/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_T2/hooks"; cp -r "$REPO_ROOT/references" "$NEG_T2/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("if (view && hippo.isOwnStore(repo)) titles = titles.map((t) => hippo.redactHostText(t));").join("");
  if (bad === s) { console.error("title mutant: existingTitles masking line not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_T2/scripts/project-record.js" || fail "title mutant: could not build the raw-titles mutant"
R_TM="$(mk_repo title-dup-mut autopilot)"
printf '%s\n' '# Backlog' '' '<!-- next-id: BL-0002 -->' '' '### Row from fakehost-a1' '- **Id**: BL-0001' '- **Status**: open' '- **Since**: 2026-11-01' '- **Origin**: self' '- **Problem**: old problem.' '- **Impact**: old impact.' '- **Trigger**: when old' '- **Trigger-Type**: ready' '- **Effort**: S' '- **Source**: old source' '- **Pointer**: none' '' > "$R_TM/docs/BACKLOG.md"
node "$NEG_T2/scripts/project-record.js" --target "$R_TM" --json backlog new --title "Row from fakehost-a1" --trigger "when it is asked" --trigger-type ready --effort S --origin self --source "self 2026-11-09" --problem "A problem." --impact "Some impact." --pointer none >/dev/null 2>&1
eq 2 "$(grep -c '^### ' "$R_TM/docs/BACKLOG.md")" "title mutant: raw comparison adds a second row for the same title (red)"

# --- 13. plan upsert: owner/milestone/free-text frozen-sha masked, path with a host name refused
R_P="$(mk_repo plan-mask autopilot)"
pr --target "$R_P" --json plan upsert --path docs/plan-a.md --status active --owner "team on fakehost-a1" --milestone "fakehost-a2 sprint" --frozen-sha "deadbee fakehost-a1"
eq 0 "$RC" "plan mask: upsert exits 0"
PID13="$(printf '%s' "$OUT" | jf d.id)"
STORE13="$(H "$R_P" show "$PID13")"
assert_not_contains "$STORE13" "fakehost-a" "plan mask: store record drops the host names"
assert_contains "$STORE13" "- **Owner**: team on <host>" "plan mask: Owner bullet masked"
assert_contains "$STORE13" "- **Frozen SHA**: deadbee <host>" "plan mask: non-hex frozen-sha masked as text"
assert_contains "$(printf '%s' "$STORE13" | jf 'd.data.record.milestone')" "<host> sprint" "plan mask: milestone masked"
pr --target "$R_P" plan upsert --path docs/plan-fakehost-a1.md --status active
assert_neq "$RC" 0 "plan mask: path carrying a host name is refused"
assert_contains "$ERR" "path" "plan mask: refusal names the path field"
assert_not_contains "$ERR" "fakehost-a1" "plan mask: refusal never prints the host name"
eq 1 "$(H "$R_P" list --history | jf 'd.data.records.length')" "plan mask: refused path wrote nothing"
# mutation: mask block removed -> the owner leaks and the path is accepted (red)
NEG_P2="$TEST_TMP/neg-plan"; mkdir -p "$NEG_P2"
cp -r "$REPO_ROOT/scripts" "$NEG_P2/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_P2/hooks"; cp -r "$REPO_ROOT/references" "$NEG_P2/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const mark = "  // Own store: mask the free-text fields";
  const start2 = s.indexOf(mark);
  void mark;
  const tail = "    if (changed.length) err(`own store: masked host names in field(s): ${changed.join(\x27, \x27)}`);\n  }\n";
  const end = s.indexOf(tail, start2);
  if (start2 < 0 || end < 0) { console.error("plan mutant: own-store mask block not found"); process.exit(1); }
  fs.writeFileSync(p, s.slice(0, start2) + s.slice(end + tail.length));
' "$NEG_P2/scripts/project-record.js" || fail "plan mutant: could not build the unmasked-plan mutant"
R_PM="$(mk_repo plan-mask-mut autopilot)"
node "$NEG_P2/scripts/project-record.js" --target "$R_PM" --json plan upsert --path docs/plan-a.md --status active --owner "team on fakehost-a1" --milestone "fakehost-a2 sprint" --frozen-sha "deadbee fakehost-a1" >/dev/null 2>&1
assert_contains "$(H "$R_PM" list --history)" "fakehost-a1" "plan mutant: without the mask block the owner leaks into the store (red)"
node "$NEG_P2/scripts/project-record.js" --target "$R_PM" plan upsert --path docs/plan-fakehost-a1.md --status active >/dev/null 2>"$TEST_TMP/pm.err"; PM_RC=$?
eq 0 "$PM_RC" "plan mutant: without the mask block a host-named path is accepted (red)"

# --- 14. backlog sync: a stored record still carrying host names refuses the row, naming fields only
R_S2="$(mk_repo sync-mask autopilot)"
BODY14="$TEST_TMP/body14.txt"
printf '%s\n' '- **Since**: 2026-11-01' '- **Origin**: self' '- **Problem**: old problem on fakehost-a1.' '- **Impact**: old impact.' '- **Trigger**: when old' '- **Trigger-Type**: ready' '- **Effort**: S' '- **Source**: old source fakehost-a2' '- **Pointer**: none' > "$BODY14"
BID="$(H "$R_S2" new decision --title "Sync row from fakehost-a1" --tag origin:self --tag trigger:date-2026-11-01 --tag effort:s --body-file - < "$BODY14" | jf 'd.data.ids[0]')"
pr --target "$R_S2" backlog sync "$BID"
assert_neq "$RC" 0 "sync mask: regenerating a row from a named record is refused"
assert_contains "$ERR" "Problem" "sync mask: refusal names the Problem field"
assert_contains "$ERR" "Source" "sync mask: refusal names the Source field"
assert_not_contains "$ERR" "fakehost-a" "sync mask: refusal never prints the host names"
assert_not_contains "$(cat "$R_S2/docs/BACKLOG.md")" "fakehost-a" "sync mask: BACKLOG.md unchanged by the refusal"
CLEAN14="$TEST_TMP/clean14.txt"; sed 's/fakehost-a1/nowhere/g; s/fakehost-a2/nowhere/g; s/Sync row/Clean row/' "$BODY14" > "$CLEAN14"
CID="$(H "$R_S2" new decision --title "Clean sync row" --tag origin:self --tag trigger:date-2026-11-01 --tag effort:s --body-file - < "$CLEAN14" | jf 'd.data.ids[0]')"
pr --target "$R_S2" backlog sync "$CID"
eq 0 "$RC" "sync mask: a clean record still syncs"
assert_contains "$(cat "$R_S2/docs/BACKLOG.md")" "Clean sync row" "sync mask: clean record writes its row"
# mutation: the row sweep removed (namedFields always empty -> the ensureRow refusal and the
# existing-row Context check are both gone) -> the named row is written (red, leak in the file)
NEG_S="$TEST_TMP/neg-sync"; mkdir -p "$NEG_S"
cp -r "$REPO_ROOT/scripts" "$NEG_S/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_S/hooks"; cp -r "$REPO_ROOT/references" "$NEG_S/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("typeof obj[k] === \x27string\x27 && hippo.redactHostText(obj[k]) !== obj[k]").join("false");
  if (bad === s) { console.error("sync mutant: namedFields sweep not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_S/scripts/project-record.js" || fail "sync mutant: could not build the unchecked-row mutant"
R_SM="$(mk_repo sync-mask-mut autopilot)"
SMID="$(H "$R_SM" new decision --title "Sync row from fakehost-a1" --tag origin:self --tag trigger:date-2026-11-01 --tag effort:s --body-file - < "$BODY14" | jf 'd.data.ids[0]')"
node "$NEG_S/scripts/project-record.js" --target "$R_SM" backlog sync "$SMID" >/dev/null 2>"$TEST_TMP/sm.err"
assert_contains "$(cat "$R_SM/docs/BACKLOG.md")" "fakehost-a1" "sync mutant: without the field check the row is written with host names (red)"

# --- 15. spawn timeout: a hung hippo fails loudly (exit 1, timed out), never spool, never hangs
slow_on() { # slow_on <phase>: wrapper around the fake hippo that sleeps 8s in that phase
  local w="$TEST_TMP/slow-$1.sh"
  printf '#!/bin/bash\ncase " $* " in *" %s "*) sleep 8;; esac\nexec node "%s" "$@"\n' "$1" "$FAKE" > "$w"
  chmod +x "$w"; printf '%s' "$w"
}
R_H="$(mk_repo hippo-timeout autopilot)"
export HIPPO_SPAWN_TIMEOUT_MS=600
W="$(slow_on check)"
timeout 30 env HIPPO_BIN="$W" node "$REPO_ROOT/scripts/lib/hippo.js" detect --target "$R_H" --json 2>"$TEST_TMP/to.err"; T_RC=$?
eq 1 "$T_RC" "spawn timeout: detect exits 1 (not 0, not 5) when check hangs"
assert_contains "$(cat "$TEST_TMP/to.err")" "timed out" "spawn timeout: stderr says timed out"
assert_not_contains "$(cat "$TEST_TMP/to.err")" "spool" "spawn timeout: detect does not report spool"
W="$(slow_on --version)"
timeout 30 env HIPPO_BIN="$W" node "$REPO_ROOT/scripts/lib/hippo.js" detect --target "$R_H" --json 2>"$TEST_TMP/tv.err"; T_RC2=$?
eq 1 "$T_RC2" "spawn timeout: detect exits 1 when --version hangs"
assert_contains "$(cat "$TEST_TMP/tv.err")" "timed out" "spawn timeout: version-phase stderr says timed out"
HIPPO_BIN="$(slow_on check)" pr --target "$R_H" --json backlog new --title "Timeout row" "${BL_FLAGS[@]}"
eq 1 "$RC" "spawn timeout: the writer reports the timeout instead of spooling"
assert_contains "$ERR" "timed out" "spawn timeout: writer stderr says timed out"
# mutation: timeouts removed -> detect waits out the fake, succeeds, reports no timeout (red)
NEG_T3="$TEST_TMP/neg-timeout"; mkdir -p "$NEG_T3"
cp -r "$REPO_ROOT/scripts" "$NEG_T3/scripts"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  let bad = s.split("    timeout: SPAWN_TIMEOUT_MS, killSignal: \x27SIGKILL\x27,\n").join("");
  bad = bad.split(", timeout: SPAWN_TIMEOUT_MS, killSignal: \x27SIGKILL\x27").join("");
  if (bad === s) { console.error("timeout mutant: spawn timeout options not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_T3/scripts/lib/hippo.js" || fail "timeout mutant: could not build the no-timeout mutant"
W="$(slow_on check)"
timeout 30 env HIPPO_BIN="$W" node "$NEG_T3/scripts/lib/hippo.js" detect --target "$R_H" --json >"$TEST_TMP/nt.out" 2>&1; M_RC=$?
eq 0 "$M_RC" "timeout mutant: without the cap detect succeeds after the fake unblocks (red)"
assert_not_contains "$(cat "$TEST_TMP/nt.out")" "timed out" "timeout mutant: no timeout is reported (red)"
unset HIPPO_SPAWN_TIMEOUT_MS

# --- 16. arrays: handoff decision/lesson files (string arrays) are masked like any prose
R_A="$(mk_repo arr-mask autopilot)"
mkdir -p "$R_A/docs/projects/project" # the handoff view lands here; a missing project dir would skip the file write
HB="$TEST_TMP/hb.md"
printf '%s\n' '## 目標' '' 'hand the drain over.' '' '## 現況' '' 'pending on the store.' '' '## 下一步' '' 'drain it.' '' '## 驗證方式' '' 'read the store back.' '' '## Read-order' '' 'store first.' '' > "$HB"
DEC="$TEST_TMP/dec.md"; printf 'we drain fakehost-a1 first\n' > "$DEC"
LES="$TEST_TMP/les.md"; printf 'on fakehost-a2 we learned to drain\n' > "$LES"
pr --target "$R_A" --json handoff new --title "Handoff from fakehost-a1" --area project --body-file "$HB" --decision-file "$DEC" --lesson-file "$LES"
eq 0 "$RC" "array mask: handoff new exits 0"
STORE_A="$(H "$R_A" list --history)"
assert_not_contains "$STORE_A" "fakehost-a" "array mask: store drops the host names from array fields"
assert_contains "$STORE_A" "we drain <host> first" "array mask: decision-file text masked"
assert_contains "$STORE_A" "on <host> we learned" "array mask: lesson-file text masked"
assert_contains "$(cat "$R_A/docs/projects/project/HANDOFF.md")" "we drain <host> first" "array mask: handoff view file carries masked decisions"
assert_not_contains "$(cat "$R_A/docs/projects/project/HANDOFF.md")" "fakehost-a" "array mask: handoff view file drops the host names"
# mutation: array recursion removed -> the decision/lesson bodies leak (red)
NEG_AR="$TEST_TMP/neg-arr"; mkdir -p "$NEG_AR"
cp -r "$REPO_ROOT/scripts" "$NEG_AR/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_AR/hooks"; cp -r "$REPO_ROOT/references" "$NEG_AR/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("if (Array.isArray(v)) return v.map((x) => walk(x, key));").join("if (Array.isArray(v)) return v;");
  if (bad === s) { console.error("array mutant: array recursion line not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_AR/scripts/project-record.js" || fail "array mutant: could not build the no-array-walk mutant"
R_AM="$(mk_repo arr-mask-mut autopilot)"
mkdir -p "$R_AM/docs/projects/project"
node "$NEG_AR/scripts/project-record.js" --target "$R_AM" --json handoff new --title "Handoff from fakehost-a1" --area project --body-file "$HB" --decision-file "$DEC" --lesson-file "$LES" >/dev/null 2>&1
assert_contains "$(cat "$R_AM/docs/projects/project/HANDOFF.md")" "fakehost-a1" "array mutant: without array recursion the handoff view leaks the host (red)"

# --- 17. masking failure must fail closed: swallowing the catch loses the masking-load error
NEG_W="$TEST_TMP/neg-swallow"; mkdir -p "$NEG_W"
cp -r "$REPO_ROOT/scripts" "$NEG_W/scripts"; cp -r "$REPO_ROOT/hooks" "$NEG_W/hooks"; cp -r "$REPO_ROOT/references" "$NEG_W/references"
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("catch (e) { throw new HippoError(`cannot mask host names for the own store: ${e.message}`, 5, \x27environment\x27); }").join("catch (e) { /* swallow negative control */ }");
  if (bad === s) { console.error("swallow mutant: masking catch not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_W/scripts/project-record.js" || fail "swallow mutant: could not build the swallowing mutant"
R_W="$(mk_repo swallow autopilot)"
printf '{not json' > "$TEST_TMP/hosts-bad2.json"
export AUTOPILOT_LEAK_GUARD_HOSTS="$TEST_TMP/hosts-bad2.json"
node "$NEG_W/scripts/project-record.js" --target "$R_W" --json backlog new --title "Swallowed row" "${BL_FLAGS[@]}" >/dev/null 2>"$TEST_TMP/sw.err"; W_RC=$?
export AUTOPILOT_LEAK_GUARD_HOSTS="$GUARD"
assert_neq "$W_RC" 0 "swallow mutant: the write still fails closed"
assert_not_contains "$(cat "$TEST_TMP/sw.err")" "cannot mask host names" "swallow mutant: the masking-load error is gone, so the bad-list assertion would be red"

# --- 18. fake hippo parity: new --key is idempotent; link accepts git:/fleet: targets like the real hippo
R_F="$(mk_repo fake-parity autopilot)"
F1="$(H "$R_F" new decision --title "parity one" --key 0123456789abcdef | jf 'd.data.ids[0]')"
F2="$(H "$R_F" new decision --title "parity one again" --key 0123456789abcdef | jf 'd.data.ids[0]')"
eq "$F1" "$F2" "fake hippo: new --key on an existing key returns the existing record"
eq 1 "$(H "$R_F" list --history | jf 'd.data.records.length')" "fake hippo: same key does not create a second record"
H "$R_F" link "$F1" implemented_by "git:0123456789abcdef0123456789abcdef"; eq 0 "$?" "fake hippo: link accepts git:<sha>"
H "$R_F" link "$F1" reported_by "fleet:ns/role/op#2026-11-09 report"; eq 0 "$?" "fake hippo: link accepts fleet: target"
assert_contains "$(H "$R_F" related "$F1" --rel implemented_by --depth 1)" "git:0123456789abcdef0123456789abcdef" "fake hippo: git: edge is stored"
pr --target "$R_F" --json backlog new --title "Close commit row" "${BL_FLAGS[@]}"
C18="$(printf '%s' "$OUT" | jf d.id)"
SHA18="$(git -C "$R_F" rev-parse HEAD)"
pr --target "$R_F" backlog close "$C18" done --commit "$SHA18"; eq 0 "$RC" "fake hippo: close --commit writes the git:<sha> link end to end"

# --- 19. backlog sync: every row bullet is swept field by field before the row is written, so a stored
# record carrying a name in the Impact, Trigger, Context, Reply, Report or Pointer field is refused,
# with the message naming only the field
R_S3="$(mk_repo sync-fields autopilot)"
SYNC_BASE='- **Since**: 2026-11-01\n- **Origin**: self\n- **Problem**: old problem.\n- **Impact**: old impact.\n- **Trigger**: when old\n- **Trigger-Type**: ready\n- **Effort**: S\n- **Source**: old source\n- **Pointer**: none\n- **Context**: none\n- **Report**: none\n- **Reply**: none\n'
sync_named_case() { # sync_named_case <Field> <clean-bullet> <bullet-line-carrying-fakehost>
  local body="$TEST_TMP/nb-$1.txt"
  local base
  base="$(printf '%b' "$SYNC_BASE")"
  printf '%s\n' "${base//"$2"/$3}" > "$body"
  local id
  id="$(H "$R_S3" new decision --title "Sync field row $1" --tag origin:self --tag trigger:date-2026-11-01 --tag effort:s --body-file - < "$body" | jf 'd.data.ids[0]')"
  pr --target "$R_S3" backlog sync "$id"
  assert_neq "$RC" 0 "sync fields $1: the sync is refused"
  assert_contains "$ERR" "$1" "sync fields $1: refusal names the field"
  assert_not_contains "$ERR" "fakehost" "sync fields $1: refusal never prints the host name"
  assert_not_contains "$(cat "$R_S3/docs/BACKLOG.md")" "fakehost" "sync fields $1: BACKLOG.md unchanged"
  eq 0 "$(grep -c '^### ' "$R_S3/docs/BACKLOG.md")" "sync fields $1: no row was added"
}
sync_named_case Impact '- **Impact**: old impact.' '- **Impact**: old impact on fakehost-a1.'
sync_named_case Trigger '- **Trigger**: when old' '- **Trigger**: when fakehost-a1 pings'
sync_named_case Context '- **Context**: none' '- **Context**: relates to fakehost-a2'
sync_named_case Reply '- **Reply**: none' '- **Reply**: 2026-11-09 fakehost-a1'
sync_named_case Report '- **Report**: none' '- **Report**: 2026-11-09 fleet fakehost-a1'
sync_named_case Pointer '- **Pointer**: none' '- **Pointer**: docs/backlog/fakehost-a2.md'

# existing row: the row's Context already reads <host> while the store still carries the name; the
# Context update must refuse, not write the stored name back into the public row
R_S4="$(mk_repo sync-ctx autopilot)"
CTX_CLEAN="$TEST_TMP/ctx-clean.txt"
printf '%s\n' '- **Since**: 2026-11-01' '- **Origin**: self' '- **Problem**: old problem.' '- **Impact**: old impact.' '- **Trigger**: when old' '- **Trigger-Type**: ready' '- **Effort**: S' '- **Source**: old source' '- **Pointer**: none' '- **Context**: clean context.' > "$CTX_CLEAN"
CID2="$(H "$R_S4" new decision --title "Sync ctx row" --tag origin:self --tag trigger:date-2026-11-01 --tag effort:s --body-file - < "$CTX_CLEAN" | jf 'd.data.ids[0]')"
pr --target "$R_S4" backlog sync "$CID2"; eq 0 "$RC" "sync ctx: the first sync writes the row"
assert_contains "$(cat "$R_S4/docs/BACKLOG.md")" "clean context." "sync ctx: the row Context is in place"
sed 's/clean context\./stored context fakehost-a1./' "$CTX_CLEAN" > "$TEST_TMP/ctx-named.txt"
H "$R_S4" edit "$CID2" --body-file - < "$TEST_TMP/ctx-named.txt" >/dev/null
pr --target "$R_S4" backlog sync "$CID2"
assert_neq "$RC" 0 "sync ctx: the Context update from a named store record is refused"
assert_contains "$ERR" "Context" "sync ctx: refusal names the Context field"
assert_not_contains "$ERR" "fakehost" "sync ctx: refusal never prints the host name"
assert_contains "$(cat "$R_S4/docs/BACKLOG.md")" "clean context." "sync ctx: the row keeps its masked Context"
assert_not_contains "$(cat "$R_S4/docs/BACKLOG.md")" "fakehost" "sync ctx: BACKLOG.md never sees the host name"

# --- 20. plan upsert: masked fields are reported on stderr, one line, field names only
R_P3="$(mk_repo plan-report autopilot)"
pr --target "$R_P3" --json plan upsert --path docs/plan-a.md --status active --owner "team on fakehost-a1" --milestone "fakehost-a2 sprint" --frozen-sha "deadbee fakehost-a1"
eq 0 "$RC" "plan report: upsert exits 0"
assert_contains "$ERR" "own store: masked host names in field(s): owner, frozen-sha, milestone" "plan report: stderr reports the masked fields in one line"
assert_not_contains "$ERR" "fakehost" "plan report: stderr never prints the host names"
pr --target "$R_P3" --json plan upsert --path docs/plan-b.md --status active --owner "team"
eq 0 "$RC" "plan report: clean upsert exits 0"
assert_not_contains "$ERR" "masked host names in field(s)" "plan report: nothing masked, no line"

# 第 21 節已移除：不驗文件文字

# --- 22. writer role: with HIPPO_ACTOR unset the entry point writes as seat/project-record, never as
# the git user.name (which carries the host name on some seats); an explicit HIPPO_ACTOR still wins.
R_A1="$(mk_repo actor-role autopilot)"
git -C "$R_A1" config user.name 'fakehost-a1-dev'
pru --target "$R_A1" --json backlog new --title "Actor row" "${BL_FLAGS[@]}"
eq 0 "$RC" "actor role: backlog new exits 0"
AID="$(printf '%s' "$OUT" | jf d.id)"
eq "seat/project-record" "$(H "$R_A1" show "$AID" | jf 'd.data.record.actor')" "actor role: the writer is the role, not the git user name"
assert_not_contains "$(H "$R_A1" show "$AID")" "fakehost-a1" "actor role: the store record carries no host name"
# explicit HIPPO_ACTOR wins over the role default
R_A2="$(mk_repo actor-explicit autopilot)"
git -C "$R_A2" config user.name 'fakehost-a1-dev'
HIPPO_ACTOR=test/explicit pr --target "$R_A2" --json backlog new --title "Explicit actor row" "${BL_FLAGS[@]}"
eq 0 "$RC" "actor explicit: backlog new exits 0"
AID2="$(printf '%s' "$OUT" | jf d.id)"
eq "test/explicit" "$(H "$R_A2" show "$AID2" | jf 'd.data.record.actor')" "actor explicit: an explicit HIPPO_ACTOR wins"
# flush: the replayed write goes through the same entry point, so the spooled plan lands as the role too
R_A3="$(mk_repo actor-flush autopilot)"
git -C "$R_A3" config user.name 'fakehost-a1-dev'
HIPPO_BIN=/nonexistent/hippo pru --target "$R_A3" backlog new --title "Flush actor row" "${BL_FLAGS[@]}"
eq 0 "$RC" "actor flush: the spooled write exits 0"
eq 1 "$(spool_count "$R_A3")" "actor flush: one spool file"
pru --target "$R_A3" flush
eq 0 "$RC" "actor flush: flush exits 0"
eq 0 "$(spool_count "$R_A3")" "actor flush: the spool is drained"
FLID="$(H "$R_A3" list --history | jf 'd.data.records[0].id')"
eq "seat/project-record" "$(H "$R_A3" show "$FLID" | jf 'd.data.record.actor')" "actor flush: the replayed writer is the role"
assert_not_contains "$(H "$R_A3" show "$FLID")" "fakehost-a1" "actor flush: the replayed record carries no host name"
# negative control: the entry-point default removed -> the git user name (with the host) becomes the writer
NEG_A="$TEST_TMP/neg-actor"; mkdir -p "$NEG_A"
cp -r "$REPO_ROOT/scripts" "$NEG_A/scripts"
cp -r "$REPO_ROOT/hooks" "$NEG_A/hooks"
cp -r "$REPO_ROOT/references" "$NEG_A/references" 2>/dev/null || true
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const s = fs.readFileSync(p, "utf8");
  const bad = s.split("  useRoleActor();").join("  /* actor default removed (negative control) */");
  if (bad === s) { console.error("actor mutant: useRoleActor call not found"); process.exit(1); }
  fs.writeFileSync(p, bad);
' "$NEG_A/scripts/project-record.js" || fail "actor mutant: could not build the no-role-actor mutant"
R_AM="$(mk_repo actor-role-mut autopilot)"
git -C "$R_AM" config user.name 'fakehost-a1-dev'
NEG_A_OUT="$(cd "$TEST_TMP" && env -u HIPPO_ACTOR node "$NEG_A/scripts/project-record.js" --target "$R_AM" --json backlog new --title "Actor neg row" "${BL_FLAGS[@]}" 2>/dev/null)"; NEG_A_RC=$?
if [ "$NEG_A_RC" = 0 ]; then
  NEG_A_ID="$(printf '%s' "$NEG_A_OUT" | jf d.id)"
  eq "fakehost-a1-dev" "$(H "$R_AM" show "$NEG_A_ID" | jf 'd.data.record.actor')" "actor mutant: without the default the git user name carrying the host becomes the writer (red)"
else
  fail "actor mutant: the write itself failed (rc=$NEG_A_RC), so the red is not the leaked writer"
fi

unset AUTOPILOT_LEAK_GUARD_HOSTS
hs_exit_check
finalize_test
