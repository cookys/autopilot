# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# diff_sha256 (hash of --diff-file) and optional caller-declared --head-sha.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"

SCHEMA="$REPO_ROOT/schemas/review-result.schema.json"
if command -v sha256sum >/dev/null 2>&1; then
  DIFF_SHA="$(sha256sum -- "$DIFF" | awk 'NR==1 { print $1 }')"
else
  DIFF_SHA="$(shasum -a 256 -- "$DIFF" | awk 'NR==1 { print $1 }')"
fi
# --head-sha must name a readable commit (an unreadable one is refused before any reviewer starts)
# no global/system git config or hooks: the temporary commit must not run anything outside TEST_TMP
tgit() { GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -c core.hooksPath=/dev/null "$@"; }
tgit init -q --template= "$TEST_TMP/headrepo"
tgit -C "$TEST_TMP/headrepo" -c user.name=t -c user.email=t@t commit -q --allow-empty -m head
HEAD40="$(tgit -C "$TEST_TMP/headrepo" rev-parse HEAD)"
cd "$TEST_TMP/headrepo" || exit 1
HEAD64="$(node -e 'process.stdout.write("cd".repeat(32))')"

# reviewed: diff_sha256 matches the diff bytes; head_sha absent unless passed
OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_VERDICT" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "reviewed exit 0"
assert_contains "$OUT" "\"diff_sha256\": \"$DIFF_SHA\"" "reviewed diff_sha256 is sha256 of the diff"
assert_not_contains "$OUT" '"head_sha"' "reviewed omits head_sha by default"
printf '%s\n' "$OUT" | grep '^{' | tail -n 1 > "$TEST_TMP/reviewed-subject.json"
node "$REPO_ROOT/scripts/validate-json-schema.js" --schema "$SCHEMA" --document "$TEST_TMP/reviewed-subject.json"
assert_eq "0" "$?" "reviewed subject validates against schema"

OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_VERDICT" --head-sha "$HEAD40" 2>&1)"; EXIT=$?
assert_eq "0" "$EXIT" "--head-sha 40 reviewed exit 0"
assert_contains "$OUT" "\"head_sha\": \"$HEAD40\"" "reviewed echoes --head-sha"
assert_contains "$OUT" "\"diff_sha256\": \"$DIFF_SHA\"" "reviewed with head_sha still has diff_sha256"

# an unreadable head (nothing resolves it) is refused without starting a reviewer
STUB_MARK="$TEST_TMP/stub-marked"
printf '#!/bin/sh\n: > "%s"\nexec "%s" "$@"\n' "$TEST_TMP/reviewer-started" "$STUB_VERDICT" > "$STUB_MARK"
chmod +x "$STUB_MARK"
# positive control: the marker stub does leave its mark when the reviewer is started
"$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_MARK" --head-sha "$HEAD40" >/dev/null 2>&1
assert_eq "yes" "$([ -e "$TEST_TMP/reviewer-started" ] && echo yes || echo no)" "marker stub records a started reviewer"
mv "$TEST_TMP/reviewer-started" "$TEST_TMP/reviewer-started.control"
OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_MARK" --head-sha "$HEAD64" 2>&1)"; EXIT=$?
assert_eq "no" "$([ -e "$TEST_TMP/reviewer-started" ] && echo yes || echo no)" "unreadable head-sha starts no reviewer"
assert_eq "1" "$EXIT" "unreadable head-sha exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "unreadable head-sha is no_verdict"

# a readable 64-hex (SHA-256 repository) head is preserved whole in the no-verdict result
tgit init -q --template= --object-format=sha256 "$TEST_TMP/headrepo256"
tgit -C "$TEST_TMP/headrepo256" -c user.name=t -c user.email=t@t commit -q --allow-empty -m head
HEAD256="$(tgit -C "$TEST_TMP/headrepo256" rev-parse HEAD)"
assert_eq "64" "${#HEAD256}" "sha256 repository head is 64 hex"
printf '#!/bin/sh\n: > "%s"\nexec "%s" "$@"\n' "$TEST_TMP/reviewer-started-256" "$STUB_EMPTY" > "$TEST_TMP/stub-marked-256"
chmod +x "$TEST_TMP/stub-marked-256"
OUT="$(cd "$TEST_TMP/headrepo256" && "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$TEST_TMP/stub-marked-256" --head-sha "$HEAD256" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "sha256 no_verdict exit 1"
assert_contains "$OUT" "\"head_sha\": \"$HEAD256\"" "no_verdict carries the whole 64-hex head_sha"
assert_eq "yes" "$([ -e "$TEST_TMP/reviewer-started-256" ] && echo yes || echo no)" "a readable 64-hex head reaches the reviewer"
printf '%s\n' "$OUT" | grep '^{' | tail -n 1 > "$TEST_TMP/no-verdict-256.json"
node "$REPO_ROOT/scripts/validate-json-schema.js" --schema "$SCHEMA" --document "$TEST_TMP/no-verdict-256.json"
assert_eq "0" "$?" "sha256 no_verdict subject validates against schema"

# no_verdict carries both once the diff precondition has passed
OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$STUB_EMPTY" --head-sha "$HEAD40" 2>&1)"; EXIT=$?
assert_eq "1" "$EXIT" "no_verdict exit 1"
assert_contains "$OUT" '"status": "no_verdict"' "no_verdict status"
assert_contains "$OUT" "\"diff_sha256\": \"$DIFF_SHA\"" "no_verdict carries diff_sha256"
assert_contains "$OUT" "\"head_sha\": \"$HEAD40\"" "no_verdict carries head_sha"
printf '%s\n' "$OUT" | grep '^{' | tail -n 1 > "$TEST_TMP/no-verdict-subject.json"
node "$REPO_ROOT/scripts/validate-json-schema.js" --schema "$SCHEMA" --document "$TEST_TMP/no-verdict-subject.json"
assert_eq "0" "$?" "no_verdict subject validates against schema"

# malformed or missing --head-sha is an argument error (exit 2, stderr), like --role-kit
OUT="$("$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --head-sha DEADBEEF 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "uppercase --head-sha exits 2"
assert_contains "$OUT" "--head-sha requires 40 or 64 lowercase hex" "bad --head-sha message"
OUT="$("$SCRIPT" --runner codex --model x --diff-file "$DIFF" --head-sha 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing --head-sha value exits 2"
assert_contains "$OUT" "--head-sha requires 40 or 64 lowercase hex" "missing --head-sha message"
OUT="$("$SCRIPT" --runner codex --model x --diff-file "$DIFF" --head-sha abc 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "short --head-sha exits 2"

# a later precondition still carries the hash; a failure before the diff check does not
OUT="$("$SCRIPT" --runner codex --model x --diff-file "$DIFF" --spec-file /nonexistent-spec 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "bad spec after diff exits 2"
assert_contains "$OUT" "\"diff_sha256\": \"$DIFF_SHA\"" "precondition_failed after diff carries diff_sha256"
assert_not_contains "$OUT" '"head_sha"' "precondition_failed without --head-sha omits head_sha"
OUT="$("$SCRIPT" --runner codex --model x --diff-file /nonexistent-diff --head-sha "$HEAD40" 2>&1)"; EXIT=$?
assert_eq "2" "$EXIT" "missing diff exits 2"
assert_not_contains "$OUT" '"diff_sha256"' "diff_sha256 absent before the diff precondition"
assert_contains "$OUT" "\"head_sha\": \"$HEAD40\"" "head_sha still echoed on an earlier precondition"

node -e '
const { parseReviewOutput } = require(process.argv[1]);
const hex64 = "a".repeat(64);
const hex40 = "b".repeat(40);
const base = {
  runner: "codex", model: "m", status: "reviewed", verdict: "FIX-THEN-SHIP",
  findings: "f", no_finding_proof: null, raw_log: "/tmp/r", error: null, usage: null,
  frame_closed_by: "end-marker",
  diff_sha256: hex64, head_sha: hex40
};
const ok = parseReviewOutput(JSON.stringify(base));
if (ok.diff_sha256 !== hex64 || ok.head_sha !== hex40) {
  console.error("admitted fields mismatch");
  process.exit(1);
}
const hex64b = "c".repeat(64);
const ok64 = parseReviewOutput(JSON.stringify({ ...base, head_sha: hex64b }));
if (ok64.head_sha !== hex64b) {
  console.error("64-hex head_sha rejected");
  process.exit(1);
}
for (const bad of ["A".repeat(64), "abc", "", "a".repeat(63)]) {
  let threw = false;
  try { parseReviewOutput(JSON.stringify({ ...base, diff_sha256: bad })); }
  catch (e) {
    threw = true;
    if (!String(e.message).includes("review output JSON diff_sha256 must be 64 lowercase hex")) {
      console.error(e.message);
      process.exit(1);
    }
  }
  if (!threw) { console.error("expected reject diff_sha256"); process.exit(1); }
}
for (const bad of ["C".repeat(40), "ab", "a".repeat(41), "a".repeat(63)]) {
  let threw = false;
  try { parseReviewOutput(JSON.stringify({ ...base, head_sha: bad })); }
  catch (e) {
    threw = true;
    if (!String(e.message).includes("review output JSON head_sha must be 40 or 64 lowercase hex")) {
      console.error(e.message);
      process.exit(1);
    }
  }
  if (!threw) { console.error("expected reject head_sha"); process.exit(1); }
}
' "$REPO_ROOT/src/runners/review.js"
assert_eq "0" "$?" "parseReviewOutput admits both and rejects malformed values"

finalize_test
