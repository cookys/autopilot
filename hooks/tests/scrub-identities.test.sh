#!/usr/bin/env bash
# scrub-identities.test.sh — scripts/scrub-tracked.js --identities (forward-fix mode), with a negative control.
# Personal-looking literals are assembled at run time, so this file itself carries none.
. "$(dirname "$0")/lib.sh"

SCRUB="$REPO_ROOT/scripts/scrub-tracked.js"
H="/ho""me"
REALU="zq""real"
OTHERU="zq""other"
PERSONAL="$H/$REALU/proj"
OTHERP="$H/$OTHERU/proj"
FLAT="-ho""me-$REALU-proj"
MAIL="who@""zqcorp.test"
OTHERMAIL="who@""other.test"
export GIT_AUTHOR_NAME=sc GIT_AUTHOR_EMAIL=sc@example.com GIT_COMMITTER_NAME=sc GIT_COMMITTER_EMAIL=sc@example.com

printf '{"strong":["testhost-a"],"contextual":[]}\n' > "$TEST_TMP/hosts.json"
export AUTOPILOT_LEAK_GUARD_HOSTS="$TEST_TMP/hosts.json"
printf '{"home_users":["%s"],"emails":[],"email_domains":["zqcorp.test"]}\n' "$REALU" > "$TEST_TMP/ids.json"

R="$TEST_TMP/repo"
git init -q "$R"
git -C "$R" config core.hooksPath /dev/null
git -C "$R" config commit.gpgsign false
SEG="$(printf 'ab%.0s' $(seq 1 32))"
mkdir -p "$R/src" "$R/evidence" "$R/project/backlog" "$R/evals/skill-onoff/prereg" "$R/fx/$SEG" "$R/scripts" "$R/legacy/_archive"
printf 'cwd %s\nflat %s\nmail %s\nkeep %s\nother %s\n' "$PERSONAL" "$FLAT" "$MAIL" "$H/$REALU/x" "$OTHERMAIL" > "$R/src/code.js"
printf '#!/bin/bash\ncd %s\nmail %s\nflat %s\n' "$PERSONAL" "$MAIL" "$FLAT" > "$R/src/run.sh"
printf 'foreign %s and %s\n' "$OTHERP" "$OTHERMAIL" > "$R/src/foreign.txt"
printf 'a %s\n' "$PERSONAL" > "$R/legacy/_archive/old.md"
printf 'e %s\n' "$PERSONAL" > "$R/evidence/e.txt"
printf 'b %s\n' "$PERSONAL" > "$R/project/backlog/b.md"
printf 'f %s\n' "$PERSONAL" > "$R/evals/skill-onoff/prereg/FROZEN.json"
printf 'p %s\n' "$PERSONAL" > "$R/fx/$SEG/bundle.json"
printf 'pinned %s\n' "$PERSONAL" > "$R/src/pinned.json"
printf 'reg %s\n' "$PERSONAL" > "$R/src/reg.txt"
PINSHA="$(sha256sum "$R/src/pinned.json" | awk '{print $1}')"
printf 'pin %s\n' "$PINSHA" > "$R/src/pins.txt"
printf '{"version":1,"entries":[{"path":"src/reg.txt","category":"home_path","reason":"fixture exemption for the identity scrub test"}]}\n' > "$R/scripts/leak-guard-registry.json"
git -C "$R" add -A
git -C "$R" commit -q -m base
KEEP_FILES="src/foreign.txt src/pinned.json src/reg.txt fx/$SEG/bundle.json project/backlog/b.md evals/skill-onoff/prereg/FROZEN.json"
for f in $KEEP_FILES; do
  cp -a "$R/$f" "$TEST_TMP/before.$(echo "$f" | tr / _)"
done

run_scrub() { (cd "$R" && node "$SCRUB" --identities "$TEST_TMP/ids.json" "$@" >"$TEST_TMP/scrub.out" 2>"$TEST_TMP/scrub.err"); }

run_scrub --json --report "$TEST_TMP/report.json"
assert_eq "$?" "0" "dry-run exits 0"
assert_eq "$(git -C "$R" status --porcelain)" "" "dry-run writes nothing"
COMBINED="$(cat "$TEST_TMP/scrub.out" "$TEST_TMP/scrub.err" "$TEST_TMP/report.json")"
for planted in "$REALU" "zqcorp"; do
  assert_not_contains "$COMBINED" "$planted" "dry-run output and report carry no planted value"
done
node -e '
  const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const eq = (g, w, m) => { if (g !== w) { process.stderr.write(m + " got " + g + "\n"); process.exit(1); } };
  eq(r.rewritable.files, 4, "files");
  eq(r.rewritable.by_category.home_path.files, 4, "home files");
  eq(r.rewritable.by_category.email.files, 2, "email files");
  eq(r.rewritable.by_bucket.archive.files, 1, "archive files");
  eq(r.rewritable.by_bucket.evidence.files, 1, "evidence rewritten");
  const ex = Object.fromEntries(r.excluded.map((x) => [x.file, x.reason]));
  eq(Object.keys(ex).length, 4, "excluded count");
  eq(ex["project/backlog/b.md"], "protected: own writer", "backlog");
  eq(ex["evals/skill-onoff/prereg/FROZEN.json"], "frozen: sha256-pinned prereg", "frozen");
  eq(ex["src/pinned.json"].startsWith("sha256 pinned by 1"), true, "pinned by sha");
  eq(Object.values(ex).includes("path carries a sha256 segment"), true, "sha path segment");
' "$TEST_TMP/report.json"
assert_eq "$?" "0" "dry-run counts and excluded list match the planted tree"

run_scrub --apply
assert_eq "$?" "0" "apply exits 0"
CODE="$(cat "$R/src/code.js")"
assert_contains "$CODE" "$H/<user>/proj" "code file gets the role path"
assert_contains "$CODE" "-ho""me-<user>-proj" "flat form gets the role form"
assert_contains "$CODE" "$H/<user>/x" "second path in the same file is rewritten"
assert_contains "$CODE" "other $OTHERMAIL" "a non-identity e-mail is untouched"
assert_not_contains "$CODE" "$REALU" "no identity left in the code file"
assert_not_contains "$CODE" "zqcorp" "no identity e-mail left"
assert_contains "$CODE" "@example.com" "e-mail becomes an example.com fake"
SH="$(cat "$R/src/run.sh")"
assert_contains "$SH" 'cd $HOME/proj' "shell file gets HOME"
assert_contains "$SH" '-ho''me-$USER-proj' "shell file flat form gets USER"
assert_contains "$(cat "$R/legacy/_archive/old.md")" "$H/<user>/proj" "archive record rewritten"
for f in $KEEP_FILES; do
  cmp -s "$R/$f" "$TEST_TMP/before.$(echo "$f" | tr / _)"
  assert_eq "$?" "0" "left byte-identical: $f"
done
run_scrub --json
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(r.rewritable.files===0&&r.rewritable.lines===0?0:1)' "$TEST_TMP/scrub.out"
assert_eq "$?" "0" "second run finds nothing (idempotent)"

printf '{"home_users":"x"}\n' > "$TEST_TMP/bad.json"
(cd "$R" && node "$SCRUB" --identities "$TEST_TMP/bad.json" >/dev/null 2>&1)
assert_eq "$?" "2" "a malformed identities file is exit 2"
(cd "$R" && node "$SCRUB" --identities "$TEST_TMP/missing.json" >/dev/null 2>&1)
assert_eq "$?" "2" "a missing identities file is exit 2"

# negative control: with REPLACE_ON forced off, --apply leaves the identity in place
verdict() { # verdict <script> -> GREEN or RED
  local script="$1" mini="$TEST_TMP/mini-$$-$RANDOM"
  mkdir -p "$mini/repo/src" "$mini/repo/scripts"
  printf '{"version":1,"entries":[]}\n' > "$mini/repo/scripts/leak-guard-registry.json"
  git init -q "$mini/repo"
  git -C "$mini/repo" config core.hooksPath /dev/null
  git -C "$mini/repo" config commit.gpgsign false
  printf 'p %s\n' "$PERSONAL" > "$mini/repo/src/p.js"
  git -C "$mini/repo" add -A
  git -C "$mini/repo" commit -q -m base
  (cd "$mini/repo" && node "$script" --apply --identities "$TEST_TMP/ids.json" >/dev/null 2>&1) || true
  if grep -q -F "$REALU" "$mini/repo/src/p.js"; then printf 'RED'; else printf 'GREEN'; fi
}
assert_eq "$(verdict "$SCRUB")" "GREEN" "negative control twin: real script rewrites"
MUT="$TEST_TMP/mut"
mkdir -p "$MUT/scripts/lib" "$MUT/hooks/_shared"
sed_mutant "$SCRUB" "$MUT/scripts/scrub-tracked.js" 's/const REPLACE_ON = true/const REPLACE_ON = false/'
cp "$REPO_ROOT/scripts/leak-guard.js" "$MUT/scripts/leak-guard.js"
cp "$REPO_ROOT/scripts/lib/personal-data-patterns.js" "$MUT/scripts/lib/personal-data-patterns.js"
cp "$REPO_ROOT/hooks/_shared/secret-patterns.js" "$MUT/hooks/_shared/secret-patterns.js"
assert_eq "$(verdict "$MUT/scripts/scrub-tracked.js")" "RED" "negative control: replace gate off stays RED"

finalize_test
