#!/usr/bin/env bash
# autopilot-do-review.test.sh — the thin `autopilot do` / `autopilot review` wrappers
# (scripts/lib/cli-do-review.js, Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN).
#
# Fake rails only (AUTOPILOT_DO_RAIL / AUTOPILOT_REVIEW_RAIL point at stubs that
# record argv and print a canned result JSON); a throwaway git repo stands in for the
# reviewed branch. No engine, no network, no real dispatch. Negative controls: the
# verify_failed / no-JSON / empty-verdict / empty-diff / no-base cases are red against
# a wrapper that returned 0 unconditionally.
#
# Run: bash hooks/tests/autopilot-do-review.test.sh
set -u
. "$(dirname "$0")/lib.sh"

CLI="$REPO_ROOT/bin/autopilot.js"
DO_RAIL="$TEST_TMP/fake-do-rail.sh"
REVIEW_RAIL="$TEST_TMP/fake-review-rail.sh"
ARGS_DO="$TEST_TMP/do-args.txt"
ARGS_REVIEW="$TEST_TMP/review-args.txt"

# The do rail: record argv one arg per line (args with spaces stay whole), print the
# canned stdout, exit the canned rc.
cat > "$DO_RAIL" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$RAIL_ARGS_FILE"
[ -n "${FAKE_DO_STDOUT:-}" ] && printf '%s\n' "$FAKE_DO_STDOUT"
exit "${FAKE_DO_RC:-0}"
EOF
chmod +x "$DO_RAIL"

# The review rail: same recording; also proves the diff file reached it.
cat > "$REVIEW_RAIL" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$RAIL_REVIEW_ARGS_FILE"
if [ -n "${DIFF_OBS:-}" ]; then
  diff_file=""
  prev=""
  for a in "$@"; do
    [ "$prev" = "--diff-file" ] && diff_file="$a"
    prev="$a"
  done
  cat "$diff_file" > "$DIFF_OBS"
fi
[ -n "${FAKE_REVIEW_STDOUT:-}" ] && printf '%s\n' "$FAKE_REVIEW_STDOUT"
exit "${FAKE_REVIEW_RC:-0}"
EOF
chmod +x "$REVIEW_RAIL"

export AUTOPILOT_DO_RAIL="$DO_RAIL"
export AUTOPILOT_REVIEW_RAIL="$REVIEW_RAIL"
export RAIL_ARGS_FILE="$ARGS_DO"
export RAIL_REVIEW_ARGS_FILE="$ARGS_REVIEW"

run_do() { # run_do <args...> — sets OUT, ERR, RC
  OUT="$(node "$CLI" do "$@" 2>"$TEST_TMP/err.txt")"
  RC=$?
  ERR="$(cat "$TEST_TMP/err.txt")"
}
run_review_in() { # run_review_in <dir> <args...>
  local dir="$1"; shift
  OUT="$(cd "$dir" && node "$CLI" review "$@" 2>"$TEST_TMP/err.txt")"
  RC=$?
  ERR="$(cat "$TEST_TMP/err.txt")"
}

# ── the fake repo the review cases run against ─────────────────────────────────
REPO="$TEST_TMP/repo"
mkdir -p "$REPO"
git -C "$REPO" init -q -b main
git -C "$REPO" config user.email test@example.test
git -C "$REPO" config user.name test
printf 'base\n' > "$REPO/base.txt"
git -C "$REPO" add base.txt
git -C "$REPO" commit -q -m base
git -C "$REPO" switch -q -c feat/change
printf 'change\n' > "$REPO/changed.txt"
git -C "$REPO" add changed.txt
git -C "$REPO" commit -q -m change

# A repo with only one branch: none of the base fallback refs exist.
REPO_LONELY="$TEST_TMP/lonely"
mkdir -p "$REPO_LONELY"
git -C "$REPO_LONELY" init -q -b lonely
git -C "$REPO_LONELY" config user.email test@example.test
git -C "$REPO_LONELY" config user.name test
printf 'x\n' > "$REPO_LONELY/x.txt"
git -C "$REPO_LONELY" add x.txt
git -C "$REPO_LONELY" commit -q -m lonely

# ── do: committed → 0 ──────────────────────────────────────────────────────────
PROMPT="$TEST_TMP/spaced dir/brief-1226.md"
mkdir -p "$TEST_TMP/spaced dir"
printf 'task brief\n' > "$PROMPT"
export FAKE_DO_STDOUT='{"status":"committed","branch":"lane/brief-1226","commit":"abc123def4567890","files_changed":3,"error":null}'
export FAKE_DO_RC=0
run_do "$PROMPT" --task 01MAQ031YN7KN6CV80WHQQY7DN --base abcdef123456 --write-only "exam scores its own output" -- --effort xhigh
assert_exit_code "$RC" 0 "do: committed with rail rc 0 exits 0"
assert_contains "$OUT" "status: committed" "do: committed prints status"
assert_contains "$OUT" "branch: lane/brief-1226" "do: committed prints the result branch"
assert_contains "$OUT" "commit: abc123def4567890" "do: committed prints the commit"
assert_contains "$OUT" "files: 3" "do: committed prints the file count"
assert_contains "$OUT" "error: -" "do: null error prints a dash"
assert_contains "$OUT" "next: autopilot review lane/brief-1226" "do: committed next hint names the review command"

# Args forwarded to the rail: spaced path, --task → --fleet-task, --write-only mapping,
# default branch from the file name, and the verbatim -- passthrough.
assert_file_exists "$ARGS_DO" "do: the fake rail ran and recorded argv"
assert_contains "$(cat "$ARGS_DO")" "--prompt-file" "do: rail gets --prompt-file"
assert_contains "$(cat "$ARGS_DO")" "$TEST_TMP/spaced dir/brief-1226.md" "do: rail gets the prompt path with spaces (one arg)"
assert_contains "$(cat "$ARGS_DO")" "--fleet-task" "do: --task is forwarded as --fleet-task"
assert_contains "$(cat "$ARGS_DO")" "01MAQ031YN7KN6CV80WHQQY7DN" "do: the task id is forwarded"
assert_contains "$(cat "$ARGS_DO")" "--no-verify-tip" "do: --write-only adds --no-verify-tip"
assert_contains "$(cat "$ARGS_DO")" "--no-verify-reason" "do: --write-only adds --no-verify-reason"
assert_contains "$(cat "$ARGS_DO")" "exam scores its own output" "do: the write-only reason is forwarded"
assert_contains "$(cat "$ARGS_DO")" "--effort" "do: args after -- are forwarded"
assert_contains "$(cat "$ARGS_DO")" "xhigh" "do: passthrough value is forwarded"
assert_contains "$(cat "$ARGS_DO")" "lane/brief-1226" "do: default branch is lane/<basename without extension>"
assert_not_contains "$(cat "$ARGS_DO")" "--runner" "do: no --runner is sent when none given"
assert_not_contains "$(cat "$ARGS_DO")" "--model" "do: no --model is sent when none given"

# do: --runner/--model forwarded only when given.
run_do "$PROMPT" --branch feat/x --runner grok --model grok-4.7
assert_exit_code "$RC" 0 "do: explicit runner/model committed exits 0"
assert_contains "$(cat "$ARGS_DO")" "feat/x" "do: explicit --branch wins over the default"
assert_contains "$(cat "$ARGS_DO")" "grok-4.7" "do: --model is forwarded when given"

# do: lane_busy → 75 (by the result JSON status, with the rail's own rc 0 or 75).
export FAKE_DO_STDOUT='{"status":"lane_busy","branch":"feat/x","commit":null,"error":"lane_busy: lock held"}'
export FAKE_DO_RC=75
run_do "$PROMPT"
assert_exit_code "$RC" 75 "do: lane_busy exits 75"
assert_contains "$OUT" "status: lane_busy" "do: lane_busy prints its status"
assert_contains "$OUT" "already has a dispatch running" "do: lane_busy next hint says to wait"

# do: rail rc 0 but verify_failed → non-zero.
export FAKE_DO_STDOUT='{"status":"verify_failed","branch":"feat/x","commit":"abc","files_changed":1,"error":"tip verify failed"}'
export FAKE_DO_RC=0
run_do "$PROMPT"
assert_exit_code "$RC" 1 "do: rail rc 0 with verify_failed is not success"

# do: rail rc 3 (verify_failed rail exit) passes the rail's rc through.
export FAKE_DO_RC=3
run_do "$PROMPT"
assert_exit_code "$RC" 3 "do: a non-zero rail rc is used as-is"

# do: no JSON in the rail stdout → non-zero, status: no_result.
export FAKE_DO_STDOUT='progress: 50%
no json at all here'
export FAKE_DO_RC=0
run_do "$PROMPT"
assert_exit_code "$RC" 1 "do: no result JSON exits non-zero"
assert_contains "$OUT" "status: no_result" "do: missing JSON prints status: no_result"

# do: junk lines before the JSON do not hide the result.
export FAKE_DO_STDOUT='loading...
still loading...
{"status":"committed","branch":"b","commit":"c1","files_changed":1,"error":null}'
export FAKE_DO_RC=0
run_do "$PROMPT"
assert_exit_code "$RC" 0 "do: the result JSON is found after junk lines"
assert_contains "$OUT" "status: committed" "do: junk-prefixed stdout still parses"

# do: unknown option → 2, named.
run_do "$PROMPT" --bogus 1
assert_exit_code "$RC" 2 "do: an unknown option is a usage error"
assert_contains "$ERR" "--bogus" "do: the usage error names the option"

# do: --json prints exactly one line of valid JSON.
export FAKE_DO_STDOUT='noise
{"status":"committed","branch":"b","commit":"c1","files_changed":1,"error":null}'
export FAKE_DO_RC=0
run_do "$PROMPT" --json
assert_exit_code "$RC" 0 "do --json: committed exits 0"
assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "do --json: exactly one stdout line"
printf '%s' "$OUT" | node -e 'JSON.parse(require("fs").readFileSync(0,"utf8"));' \
  || fail "do --json: stdout is not valid JSON"

# ── review ─────────────────────────────────────────────────────────────────────
DIFF_OBS="$TEST_TMP/diff-observed.txt"
export DIFF_OBS

ship_json='{"runner":"grok","model":"grok-4.7","status":"reviewed","verdict":"SHIP-AS-IS","findings":"clean work","error":null}'
fix_json='{"runner":"codex","model":"gpt-6.1-terra","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"MUST-FIX: rename the variable\nMUST-FIX: add a test\nminor: style","error":null}'

export FAKE_REVIEW_STDOUT="$ship_json"
export FAKE_REVIEW_RC=0
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 0 "review: SHIP-AS-IS exits 0"
assert_contains "$OUT" "status: reviewed" "review: prints the rail status"
assert_contains "$OUT" "verdict: SHIP-AS-IS" "review: prints the verdict"
assert_contains "$OUT" "reviewer: grok/grok-4.7" "review: prints runner/model"
assert_contains "$OUT" "range: " "review: prints the range"
assert_contains "$OUT" "must-fix: 0" "review: no MUST-FIX lines, count 0"
assert_contains "$(cat "$DIFF_OBS")" "changed.txt" "review: the diff file reached the rail with the real diff"

# The range uses 12-char shas.
range_line="$(printf '%s\n' "$OUT" | grep '^range:')"
base12="$(cd "$REPO" && git merge-base feat/change main | cut -c1-12)"
head12="$(cd "$REPO" && git rev-parse feat/change | cut -c1-12)"
assert_eq "$range_line" "range: ${base12}..${head12}" "review: range prints 12-char shas"

export FAKE_REVIEW_STDOUT="$fix_json"
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 3 "review: FIX-THEN-SHIP exits 3"
assert_contains "$OUT" "must-fix: 2" "review: MUST-FIX lines are counted"
assert_contains "$OUT" "MUST-FIX: rename the variable" "review: the first must-fix line is printed verbatim"
assert_contains "$OUT" "MUST-FIX: add a test" "review: the second must-fix line is printed verbatim"

# review: findings as an array (one finding per element).
export FAKE_REVIEW_STDOUT='{"runner":"codex","model":"m","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":["MUST-FIX: one","MUST-FIX: two"],"error":null}'
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 3 "review: array findings still reach the FIX exit"
assert_contains "$OUT" "must-fix: 2" "review: array findings are counted"
assert_contains "$OUT" "MUST-FIX: one" "review: array element printed verbatim"
assert_contains "$OUT" "MUST-FIX: two" "review: second array element printed verbatim"

# review: no verdict → non-zero with an explicit verdict: none.
export FAKE_REVIEW_STDOUT='{"runner":"codex","model":"m","status":"no_verdict","verdict":null,"findings":"","error":"seat died"}'
export FAKE_REVIEW_RC=1
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 1 "review: no_verdict with rail rc 1 exits 1"
assert_contains "$OUT" "verdict: none" "review: a missing verdict is explicit"

# review: rail rc 0 with an empty verdict → 1 (still not zero).
export FAKE_REVIEW_RC=0
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 1 "review: an empty verdict on rc 0 is not a pass"

# review: an empty diff → 2.
git -C "$REPO" switch -q main
run_review_in "$REPO" main
assert_exit_code "$RC" 2 "review: an empty diff is a usage-class refusal (nothing to review)"
git -C "$REPO" switch -q feat/change

# review: no base ref available → 2 with the pass --base hint.
run_review_in "$REPO_LONELY" lonely
assert_exit_code "$RC" 2 "review: no base ref anywhere exits 2"
assert_contains "$ERR" "pass --base" "review: the no-base error says to pass --base"

# review: unknown option → 2.
export FAKE_REVIEW_RC=0
run_review_in "$REPO" feat/change --wat
assert_exit_code "$RC" 2 "review: an unknown option is a usage error"
assert_contains "$ERR" "--wat" "review: the usage error names the option"

# review: --json prints exactly one line of valid JSON, exit rules unchanged.
export FAKE_REVIEW_STDOUT="$ship_json"
run_review_in "$REPO" feat/change --json
assert_exit_code "$RC" 0 "review --json: SHIP exits 0"
assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "review --json: exactly one stdout line"
printf '%s' "$OUT" | node -e 'JSON.parse(require("fs").readFileSync(0,"utf8"));' \
  || fail "review --json: stdout is not valid JSON"
run_review_in "$REPO" feat/change --json --base main
assert_exit_code "$RC" 0 "review: --base is accepted"
assert_contains "$(cat "$ARGS_REVIEW")" "--diff-file" "review: with --base the rail still runs with the diff"

# ── help �──────────────────────────────────────────────────────────────────────
# ── fixes (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN, round two) ─────────────────

# 1) The review staging dir never survives the run, and the tmp-residue gate reads
#    scripts/lib/cli-do-review.js clean (allocation first in try, finally removes it).
mkdir -p "$TEST_TMP/tmpdir"
export TMPDIR="$TEST_TMP/tmpdir"
export FAKE_REVIEW_STDOUT="$ship_json"
export FAKE_REVIEW_RC=0
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 0 "tmp: SHIP-AS-IS review still exits 0"
[ -z "$(find "$TEST_TMP/tmpdir" -maxdepth 1 -name 'autopilot-review-*' -print -quit)" ] \
  || fail "tmp: an autopilot-review-* staging dir survived the run"
(cd "$REPO_ROOT" && node scripts/check-tmp-residue-registry.js --files scripts/lib/cli-do-review.js >/dev/null 2>&1) \
  || fail "tmp: check-tmp-residue-registry flags scripts/lib/cli-do-review.js"

# 2) A ~2 MB diff reaches the rail: the 1 MB default spawnSync maxBuffer would fail.
git -C "$REPO" switch -q -c feat/big-diff
awk 'BEGIN{for(i=1;i<=20000;i++) printf "line %d: %s\n", i, "0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789"}' > "$REPO/big.txt"
git -C "$REPO" add big.txt
git -C "$REPO" commit -q -m big
run_review_in "$REPO" feat/big-diff
assert_exit_code "$RC" 0 "maxBuffer: a ~2 MB diff still reviews"
big_size="$(wc -c < "$DIFF_OBS")"
[ "$big_size" -ge 1500000 ] || fail "maxBuffer: observed diff is only $big_size bytes; the case must exceed the old 1 MB default"
git -C "$REPO" switch -q feat/change

# 3) Object findings render from their fields, never as [object Object]; an object
#    counts as must-fix when its severity reads critical/major (🔴/🟠 included),
#    and one finding is never counted twice even when its line says MUST-FIX.
export FAKE_REVIEW_STDOUT='{"runner":"codex","model":"m","status":"reviewed","verdict":"FIX-THEN-SHIP","findings":[{"severity":"Critical","file":"src/a.js","line":3,"summary":"boom"},{"severity":"🟠 Major","file":"src/b.js","summary":"MUST-FIX: dup"},"MUST-FIX: plain string",{"severity":"minor","summary":"nit"},{"note":"no renderable fields"}]}'
export FAKE_REVIEW_RC=0
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 3 "findings: object findings keep the FIX exit"
assert_contains "$OUT" "must-fix: 3" "findings: critical/major objects + MUST-FIX string count 3, no double count"
assert_contains "$OUT" "Critical src/a.js:3 boom" "findings: an object prints severity, file:line, summary"
assert_contains "$OUT" "🟠 Major src/b.js MUST-FIX: dup" "findings: the 🟠 major object prints on one line"
assert_not_contains "$OUT" "object Object" "findings: nothing prints as [object Object]"
assert_contains "$OUT" '{"note":"no renderable fields"}' "findings: an object with no renderable fields prints as JSON"

# 4) SHIP-AS-IS on top of a failing rail: the rail's non-zero code wins and the
#    next: hint flags the disagreement instead of reading as a pass.
export FAKE_REVIEW_STDOUT="$ship_json"
export FAKE_REVIEW_RC=5
run_review_in "$REPO" feat/change
assert_exit_code "$RC" 5 "verdict: SHIP-AS-IS with rail rc 5 exits 5"
assert_contains "$OUT" "verdict: SHIP-AS-IS" "verdict: the verdict still prints"
assert_contains "$OUT" "disagree" "verdict: the next hint flags the verdict/exit-code disagreement"
assert_contains "$OUT" "stderr" "verdict: the next hint points at stderr"

# 5) A second positional is a usage error that names it, for both wrappers.
run_do "$PROMPT" "$TEST_TMP/extra-brief.md"
assert_exit_code "$RC" 2 "positional: do rejects a second positional"
assert_contains "$ERR" "extra-brief.md" "positional: do names the extra argument"
run_review_in "$REPO" feat/change second-branch
assert_exit_code "$RC" 2 "positional: review rejects a second positional"
assert_contains "$ERR" "second-branch" "positional: review names the extra argument"

do_help_lines="$(node "$CLI" do --help | wc -l)"
review_help_lines="$(node "$CLI" review --help | wc -l)"
[ "$do_help_lines" -le 25 ] || fail "do --help must stay within 25 lines (got $do_help_lines)"
[ "$review_help_lines" -le 25 ] || fail "review --help must stay within 25 lines (got $review_help_lines)"
assert_contains "$(node "$CLI" do --help)" "scripts/dispatch-hetero.sh" "do --help names the wrapped rail"
assert_contains "$(node "$CLI" review --help)" "scripts/dispatch-review.sh" "review --help names the wrapped rail"

# ── review record (Fleet-Task 01MAQ031YN7KN6CV80WHQQY7DN) ─────────────────────
# A review that reached a verdict leaves one result file per round plus one record per
# reviewed commit under the git directory every worktree of the repo shares.

json_field() { # json_field <file> <key> — the field as text ("" for null/undefined)
  node -e '
    const obj = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const value = obj[process.argv[2]];
    process.stdout.write(value === undefined || value === null ? "" : String(value));
  ' "$1" "$2"
}
json_keys() { # json_keys <file> — the field names in order, comma separated
  node -e '
    const obj = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write(Object.keys(obj).join(","));
  ' "$1"
}

# A repo of its own so the round numbers start at 1: three branches off main, two of them
# with a slash in the name.
REC_REPO="$TEST_TMP/rec-repo"
mkdir -p "$REC_REPO"
git -C "$REC_REPO" init -q -b main
git -C "$REC_REPO" config user.email test@example.test
git -C "$REC_REPO" config user.name test
printf 'base\n' > "$REC_REPO/base.txt"
git -C "$REC_REPO" add base.txt
git -C "$REC_REPO" commit -q -m base
git -C "$REC_REPO" switch -q -c feat/rec
printf 'one\n' > "$REC_REPO/one.txt"
git -C "$REC_REPO" add one.txt
git -C "$REC_REPO" commit -q -m one
git -C "$REC_REPO" switch -q -c other/rec
printf 'two\n' > "$REC_REPO/two.txt"
git -C "$REC_REPO" add two.txt
git -C "$REC_REPO" commit -q -m two
git -C "$REC_REPO" switch -q -c blk/rec
printf 'three\n' > "$REC_REPO/three.txt"
git -C "$REC_REPO" add three.txt
git -C "$REC_REPO" commit -q -m three
git -C "$REC_REPO" switch -q feat/rec

REC_COMMON="$(git -C "$REC_REPO" rev-parse --path-format=absolute --git-common-dir)"
REC_DIR="$REC_COMMON/autopilot/reviews/feat%2Frec"
OTHER_DIR="$REC_COMMON/autopilot/reviews/other%2Frec"
BLK_DIR="$REC_COMMON/autopilot/reviews/blk%2Frec"
REC_HEAD1="$(git -C "$REC_REPO" rev-parse feat/rec)"
REC_BASE1="$(git -C "$REC_REPO" merge-base feat/rec main)"

# 1) One review: both files, every field, generation 1, and the result file holds exactly
#    what the rail printed.
export FAKE_REVIEW_STDOUT="$ship_json"
export FAKE_REVIEW_RC=0
run_review_in "$REC_REPO" feat/rec
assert_exit_code "$RC" 0 "record: a SHIP-AS-IS review exits 0"
assert_file_exists "$REC_DIR/$REC_HEAD1-r1.result.json" "record: the round 1 result file is written"
assert_file_exists "$REC_DIR/$REC_HEAD1.json" "record: the record file is written"
assert_eq "$(json_keys "$REC_DIR/$REC_HEAD1.json")" \
  "schema,branch,head_sha,base_sha,verdict,reviewer,generation,result_file,rail_rc,reviewed_at" \
  "record: the record's fields are fixed"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" schema)" "autopilot-review-record/1" "record: schema"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" branch)" "feat/rec" "record: branch is the short name"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" head_sha)" "$REC_HEAD1" "record: head_sha is the reviewed commit"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" base_sha)" "$REC_BASE1" "record: base_sha is the merge-base"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" verdict)" "SHIP-AS-IS" "record: verdict"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" reviewer)" "grok/grok-4.7" "record: reviewer is <runner>/<model>"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" generation)" "1" "record: the first round is generation 1"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" result_file)" "$REC_DIR/$REC_HEAD1-r1.result.json" \
  "record: result_file is the absolute path of this round's result file"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" rail_rc)" "0" "record: rail_rc"
rec_at="$(json_field "$REC_DIR/$REC_HEAD1.json" reviewed_at)"
case "$rec_at" in
  [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].*Z) : ;;
  *) fail "record: reviewed_at is not a UTC ISO timestamp: $rec_at" ;;
esac
assert_eq "$(cat "$REC_DIR/$REC_HEAD1-r1.result.json")" "$ship_json" \
  "record: the result file holds the rail's JSON verbatim"
assert_eq "$(stat -c '%a' "$REC_DIR/$REC_HEAD1.json")" "600" "record: the record file is 0600"
assert_eq "$(stat -c '%a' "$REC_DIR/$REC_HEAD1-r1.result.json")" "600" "record: the result file is 0600"
assert_eq "$(stat -c '%a' "$REC_DIR")" "700" "record: the branch directory is 0700"
assert_eq "$(find "$REC_DIR" -maxdepth 1 -name '.*.tmp' | wc -l | tr -d ' ')" "0" \
  "record: the same-directory temp files are renamed away"
assert_contains "$OUT" "record: $REC_DIR/$REC_HEAD1.json" "record: the short output names the record"
rec_ln="$(printf '%s\n' "$OUT" | grep -n '^record: ' | head -1 | cut -d: -f1)"
mf_ln="$(printf '%s\n' "$OUT" | grep -n '^must-fix: ' | head -1 | cut -d: -f1)"
[ -n "$rec_ln" ] && [ -n "$mf_ln" ] && [ "$rec_ln" -lt "$mf_ln" ] \
  || fail "record: the record: line must come before must-fix: (record=$rec_ln must-fix=$mf_ln)"
last_line="$(printf '%s\n' "$OUT" | tail -n 1)"
case "$last_line" in
  next:*) : ;;
  *) fail "record: next: must be the last line (got: $last_line)" ;;
esac
assert_not_contains "$OUT" "autopilot land" "record: a passing review must not name a command that does not exist"

# 2) A second commit on the same branch is generation 2; re-reviewing the same commit adds
#    one more round and still leaves exactly one record for it.
git -C "$REC_REPO" switch -q feat/rec
printf 'more\n' > "$REC_REPO/more.txt"
git -C "$REC_REPO" add more.txt
git -C "$REC_REPO" commit -q -m more
REC_HEAD2="$(git -C "$REC_REPO" rev-parse feat/rec)"
run_review_in "$REC_REPO" feat/rec
assert_exit_code "$RC" 0 "record: the second commit reviews fine"
assert_file_exists "$REC_DIR/$REC_HEAD2-r2.result.json" "record: the second commit's round is 2"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "2" "record: a second commit on the same branch is generation 2"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" head_sha)" "$REC_HEAD2" "record: the new record names the new commit"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD1.json" generation)" "1" "record: the earlier commit's record is untouched"

run_review_in "$REC_REPO" feat/rec
assert_exit_code "$RC" 0 "record: re-reviewing the same commit exits 0"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "3" "record: re-reviewing the same commit bumps the generation"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" result_file)" "$REC_DIR/$REC_HEAD2-r3.result.json" \
  "record: the record points at the newest round"
assert_file_exists "$REC_DIR/$REC_HEAD2-r3.result.json" "record: the third round keeps its own result file"
assert_eq "$(find "$REC_DIR" -maxdepth 1 -name "$REC_HEAD2.json" | wc -l | tr -d ' ')" "1" \
  "record: re-reviewing the same commit leaves exactly one record"

# 3) A review from another worktree lands in the same shared git directory.
REC_WT="$TEST_TMP/rec-wt"
git -C "$REC_REPO" worktree add -q --detach "$REC_WT" "$REC_HEAD2"
assert_eq "$(git -C "$REC_WT" rev-parse --path-format=absolute --git-common-dir)" "$REC_COMMON" \
  "record: the linked worktree shares the main git directory"
run_review_in "$REC_WT" feat/rec
assert_exit_code "$RC" 0 "record: a review from a linked worktree exits 0"
assert_file_exists "$REC_DIR/$REC_HEAD2-r4.result.json" "record: the worktree review lands in the shared git directory"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "4" \
  "record: the worktree review continues the same branch generation"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" result_file)" "$REC_DIR/$REC_HEAD2-r4.result.json" \
  "record: the worktree review's result file is in the shared git directory"

# refs/heads/<branch> and <branch> share one directory.
run_review_in "$REC_REPO" refs/heads/feat/rec
assert_exit_code "$RC" 0 "record: a refs/heads/<branch> input reviews fine"
assert_file_exists "$REC_DIR/$REC_HEAD2-r5.result.json" "record: refs/heads/x and x land in the same directory"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "5" "record: the refs/heads input continues the same generation"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" branch)" "feat/rec" "record: the record keeps the short branch name"

# --json keeps stdout to the one result object and still writes the record.
run_review_in "$REC_REPO" feat/rec --json
assert_exit_code "$RC" 0 "record --json: SHIP exits 0"
assert_eq "$(printf '%s\n' "$OUT" | wc -l | tr -d ' ')" "1" "record --json: stdout is still exactly one line"
printf '%s' "$OUT" | node -e 'JSON.parse(require("fs").readFileSync(0,"utf8"));' \
  || fail "record --json: stdout is not valid JSON"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "6" "record --json: the record is still written"

# A commit id names no branch: no record, one stderr line, exit code unchanged.
run_review_in "$REC_REPO" "$REC_HEAD2"
assert_exit_code "$RC" 0 "record: a commit id still reviews and exits 0"
assert_contains "$ERR" "no review record written" "record: a commit id says why no record was written"
assert_contains "$OUT" "record: none" "record: a commit id prints record: none"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "6" "record: a commit id leaves the branch record alone"

# 4) No verdict: nothing is written at all.
files_before="$(find "$REC_DIR" -maxdepth 1 -type f | sort | wc -l | tr -d ' ')"
export FAKE_REVIEW_STDOUT='{"runner":"codex","model":"m","status":"no_verdict","verdict":null,"findings":"","error":"seat died"}'
export FAKE_REVIEW_RC=1
run_review_in "$REC_REPO" feat/rec
assert_exit_code "$RC" 1 "record: a verdict-less review still exits 1"
assert_eq "$(find "$REC_DIR" -maxdepth 1 -type f | sort | wc -l | tr -d ' ')" "$files_before" \
  "record: a verdict-less review writes no file"
assert_contains "$OUT" "record: none" "record: a verdict-less review prints record: none"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "6" "record: a verdict-less review leaves the record alone"

# 5) Two branches with a slash in the name: each has its own directory and its own count.
export FAKE_REVIEW_STDOUT="$ship_json"
export FAKE_REVIEW_RC=0
run_review_in "$REC_REPO" other/rec
assert_exit_code "$RC" 0 "record: a second branch with a slash reviews fine"
OTHER_HEAD="$(git -C "$REC_REPO" rev-parse other/rec)"
assert_file_exists "$OTHER_DIR/$OTHER_HEAD-r1.result.json" "record: a branch name with a slash gets its own directory"
assert_eq "$(json_field "$OTHER_DIR/$OTHER_HEAD.json" generation)" "1" "record: the second branch starts at generation 1"
assert_eq "$(json_field "$OTHER_DIR/$OTHER_HEAD.json" branch)" "other/rec" "record: the second branch's record names it"
assert_eq "$(json_field "$REC_DIR/$REC_HEAD2.json" generation)" "6" "record: the first branch's generation is untouched"
assert_file_absent "$OTHER_DIR/$REC_HEAD2.json" "record: the two branches do not share records"

# 6) The directory cannot be created (a regular file of the same name is in the way): the
#    exit code is what it was, stderr says why, and the verdict still prints.
run_review_in "$REC_REPO" blk/rec
blk_rc_before="$RC"
BLK_HEAD="$(git -C "$REC_REPO" rev-parse blk/rec)"
assert_eq "$(json_field "$BLK_DIR/$BLK_HEAD.json" generation)" "1" "record: the third branch has a record before the block"
rm -rf "$BLK_DIR"
mkdir -p "$REC_COMMON/autopilot/reviews"
printf 'not a directory\n' > "$BLK_DIR"
run_review_in "$REC_REPO" blk/rec
assert_exit_code "$RC" "$blk_rc_before" "record: a blocked directory leaves the exit code as it was"
assert_contains "$ERR" "no review record written" "record: a blocked directory explains itself on stderr"
assert_contains "$OUT" "verdict: SHIP-AS-IS" "record: a blocked directory does not eat the verdict"
assert_contains "$OUT" "record: none" "record: a blocked directory prints record: none"
[ -f "$BLK_DIR" ] || fail "record: the blocking file must still be a regular file"
last_line="$(printf '%s\n' "$OUT" | tail -n 1)"
case "$last_line" in
  next:*) : ;;
  *) fail "record: next: must stay the last line when no record could be written (got: $last_line)" ;;
esac

finalize_test
