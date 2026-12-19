#!/usr/bin/env bash
# sandbox-outbox.test.sh — the sandbox readback outbox (plan 2026-12-19-sandbox-outbox.md P1,
# Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT). No bwrap: the argv assertions extract sandbox_setup +
# the outbox helpers from scripts/dispatch-hetero.sh (same contract as
# dispatch-hetero-cursor-sandbox-bind.test.sh) and inspect SANDBOX_ARGV; the collector cases run
# scripts/outbox-collect.sh against fixture leaves under TEST_TMP with a stub fleet.
#   A. ticket set    -> leaf <runs>/outbox/<ticket>/<rid> (0700) exists; SANDBOX_ARGV carries
#                       `--bind <leaf> <leaf>` and `--setenv AUTOPILOT_OUTBOX <leaf>`; the leaf's
#                       creation does not leak umask 077 into the dispatch process (grok g1 f1)
#   B. no ticket     -> no leaf, no bind, no AUTOPILOT_OUTBOX (negative control)
#   C. bad rid / non-ULID ticket -> no leaf, setup still succeeds (degrade, never block)
#   D. leaf survives reap_sandbox_config_dir with its files; scratch dir gone
#   E. sandbox_json  -> additive `outbox` member; `writable` stays exactly two entries
#   F. end line      -> `outbox=<path>` when set, silent when not
#   G. collect positive: regular file copied, sha256-compared, source deleted after match;
#      comments.jsonl posted through the stub fleet, NOT copied, leaf removed
#   H. negatives (source preserved whole, exit 3): symlink / DIRECTORY SYMLINK (grok g1 f2:
#      `-L` before `-d`, the whole leaf rejects) / nested .git / over file cap / over byte cap /
#      hardlink / private-key block in a report (grok g1 f7) / token assignment in a comment
#      (grok g1 f7) — each rejected whole, nothing posted for a comment-secret leaf
#   I. comments dedupe: re-run posts nothing more (posted.tsv keys dispatch-id + seq); a failed
#      post keeps comments.jsonl for retry and exits 5; a bad JSON line or a CR/LF/TAB
#      dispatch_id keeps the file and exits 5 with no line text on stderr (grok g1 f3, f4);
#      a multi-byte comment is clipped at 3900 BYTES, not characters (grok g1 f5); a text
#      newline passes as ONE argv (grok g1 f4)
#   J. no outbox for the ticket -> audit line with note, exit 0; default dest lands UNDER the
#      state root (<state root>/collected/<ticket>, grok g1 f6)
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
COLLECT="$REPO_ROOT/scripts/outbox-collect.sh"
T1=01MA7EBAFSQSQH32QBSQSS1MKT
RID=hetero-test-1-2-ab

# ── extraction: the functions under test, verbatim from the script ──
FNS="$TEST_TMP/fns.sh"
: > "$FNS"
for f in sandbox_outbox_setup sandbox_outbox_end_line current_runner_name sandbox_setup sandbox_json reap_sandbox_config_dir; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
# One-liner definitions (no closing `}` line) do not match the awk extractor: take them by grep
# (plain grep: `grep -n` would prefix the line number and break the function definition).
grep '^_flat_json_escape() {' "$SCRIPT" >> "$FNS"
for f in sandbox_outbox_setup sandbox_outbox_end_line current_runner_name sandbox_setup sandbox_json reap_sandbox_config_dir _flat_json_escape; do
  grep -q "^$f() {" "$FNS" || fail "could not extract $f from $SCRIPT"
done

# sandbox_json depends on the repo's shared json_escape (scripts/lib/json-emit.sh).
. "$REPO_ROOT/scripts/lib/json-emit.sh"

# argv_for <case-name> <wt-suffix> <env...>: fresh state root per case (a case must never observe
# another case's leaves), sandbox_setup run in a subshell with the given state exported, and
# SANDBOX_ARGV printed one word per line (paste -sd' ' to join).
argv_for() {
  local cname="$1" wt="$2"; shift 2
  local runs="$TEST_TMP/runs-$cname"
  rm -rf "$runs"; mkdir -p "$runs"
  mkdir -p "$wt"
  (
    export WT="$wt" RUNNER_RESOLVED=1 HOME="$TEST_TMP/home-none"
    env "$@" "CASE_RUNS=$runs" bash -c '
      . "'"$FNS"'"
      [ -n "${MANIFEST_DIR_PATH:-}" ] || MANIFEST_DIR_PATH="$CASE_RUNS"
      umask 0022   # pinned so the A-case umask-leak assertion has a known baseline
      sandbox_setup || { echo SETUP_FAILED; exit 0; }
      printf "%s\n" "${SANDBOX_ARGV[@]}"
      printf "OUTBOX=%s\n" "${SANDBOX_OUTBOX:-}"
      printf "UMASK=%s\n" "$(umask)"
    '
  )
}

# ── A. ticket set: leaf created, bound writable, advertised ──
RUNS_A="$TEST_TMP/runs-a"
OUT_A="$(argv_for a "$TEST_TMP/wt-a" "HETERO_FLEET_TASK_ID=$T1" "DISPATCH_RUN_ID=$RID" | paste -sd' ')"
assert_not_contains "$OUT_A" "SETUP_FAILED" "A: sandbox_setup succeeded with a ticket"
LEAF_A="$RUNS_A/outbox/$T1/$RID"
assert_file_exists "$LEAF_A" "A: outbox leaf $LEAF_A created"
MODE_A="$(stat -c '%a' "$LEAF_A" 2>/dev/null)"
assert_eq "700" "$MODE_A" "A: outbox leaf is mode 0700"
assert_contains "$OUT_A" "--bind $LEAF_A $LEAF_A" "A: argv binds the outbox leaf writable"
assert_contains "$OUT_A" "--setenv AUTOPILOT_OUTBOX $LEAF_A" "A: argv advertises AUTOPILOT_OUTBOX"
assert_not_contains "$OUT_A" "--ro-bind $LEAF_A" "A: outbox leaf never bound read-only"
assert_contains "$(argv_for a "$TEST_TMP/wt-a" "HETERO_FLEET_TASK_ID=$T1" "DISPATCH_RUN_ID=$RID" | paste -sd' ')" "OUTBOX=$LEAF_A" "A: SANDBOX_OUTBOX names the leaf"
# grok g1 finding 1: the 077 umask for the leaf mkdir runs in a SUBSHELL — the dispatch process
# keeps its own umask, so later manifests/result JSON/git files are not mode 0600/0700.
assert_contains "$OUT_A" "UMASK=0022" "A: sandbox_outbox_setup leaves the caller umask untouched (022, not 077)"

# ── B. negative control: no ticket -> create nothing, advertise nothing ──
RUNS_B="$TEST_TMP/runs-b"
OUT_B="$(argv_for b "$TEST_TMP/wt-b" "DISPATCH_RUN_ID=$RID" | paste -sd' ')"
assert_not_contains "$OUT_B" "SETUP_FAILED" "B: sandbox_setup succeeded without a ticket"
assert_file_absent "$RUNS_B/outbox" "B: no outbox tree created without a ticket"
assert_not_contains "$OUT_B" "--bind $RUNS_B/outbox" "B: argv has no outbox bind"
assert_not_contains "$OUT_B" "AUTOPILOT_OUTBOX" "B: argv has no AUTOPILOT_OUTBOX"

# ── C. negative controls: unusable rid / non-ULID ticket -> degrade, never block ──
OUT_C="$(argv_for c "$TEST_TMP/wt-c" "HETERO_FLEET_TASK_ID=$T1" "DISPATCH_RUN_ID=../evil" | paste -sd' ')"
assert_not_contains "$OUT_C" "SETUP_FAILED" "C: bad rid degrades, setup still succeeds"
assert_file_absent "$TEST_TMP/runs-c/outbox/$T1" "C: no leaf created for an unusable rid"
OUT_C2="$(argv_for c2 "$TEST_TMP/wt-c2" "HETERO_FLEET_TASK_ID=not-a-ulid" "DISPATCH_RUN_ID=$RID" | paste -sd' ')"
assert_not_contains "$OUT_C2" "SETUP_FAILED" "C: non-ULID ticket degrades, setup still succeeds"
assert_not_contains "$OUT_C2" "AUTOPILOT_OUTBOX" "C: non-ULID ticket advertises no outbox"

# ── D. reap must not delete the outbox ──
# A second call of case `a` re-creates the same leaf path (argv_for rm -rf's its state root),
# which is exactly the production shape: leaf reused across attempts, reap never touching it.
argv_for a "$TEST_TMP/wt-a" "HETERO_FLEET_TASK_ID=$T1" "DISPATCH_RUN_ID=$RID" >/dev/null
printf 'readback\n' > "$LEAF_A/survivor.txt"
(
  . "$FNS"
  SANDBOX_TMP="$TEST_TMP/reap-scratch"
  mkdir -p "$SANDBOX_TMP"
  SANDBOX_TMP_LOCAL="$SANDBOX_TMP/local-scratch"
  mkdir -p "$SANDBOX_TMP_LOCAL"
  SANDBOX_OUTBOX="$LEAF_A"
  SANDBOX_OUTBOX_PATH="$LEAF_A"
  reap_sandbox_config_dir
  printf 'scratch-gone:%s\n' "$([ -e "$SANDBOX_TMP" ] && echo no || echo yes)"
) > "$TEST_TMP/reap-out" 2>/dev/null
assert_contains "$(cat "$TEST_TMP/reap-out")" "scratch-gone:yes" "D: reap removed the scratch dir"
assert_file_exists "$LEAF_A/survivor.txt" "D: outbox leaf survives reap with its file"

# ── E. sandbox_json: additive `outbox` member; writable stays exactly two entries ──
# json-emit sourced INSIDE each subshell: sandbox_json's _flat_json_escape depends on it, and a
# missing helper must fail the assertion with a visible name, not an empty expansion.
J_OUTBOX="$(
  . "$REPO_ROOT/scripts/lib/json-emit.sh"
  . "$FNS"
  SANDBOX_WT_PATH="$TEST_TMP/wt-e"; SANDBOX_TMP_PATH="$TEST_TMP/scratch-e"; SANDBOX_OUTBOX_PATH="$LEAF_A"; SANDBOX_OUTBOX="$LEAF_A"
  sandbox_json
)"
assert_contains "$J_OUTBOX" "\"outbox\":\"$LEAF_A\"" "E: sandbox_json carries the outbox path"
case "$J_OUTBOX" in
  *'"writable":["'"$TEST_TMP/wt-e"'","'"$TEST_TMP/scratch-e"'"]'*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "E: writable is not exactly the two bound paths: $J_OUTBOX" ;;
esac
J_NULL="$(
  . "$REPO_ROOT/scripts/lib/json-emit.sh"
  . "$FNS"
  SANDBOX_WT_PATH="$TEST_TMP/wt-e2"; SANDBOX_TMP_PATH="$TEST_TMP/scratch-e2"
  sandbox_json
)"
assert_contains "$J_NULL" '"outbox":null' "E: sandbox_json outbox is null without an outbox"

# ── F. lane end line member ──
(
  . "$REPO_ROOT/scripts/lib/json-emit.sh"
  . "$FNS"
  SANDBOX_OUTBOX_PATH="$LEAF_A"
  printf '%s\n' "$(sandbox_outbox_end_line)"
  SANDBOX_OUTBOX_PATH=""; SANDBOX_OUTBOX=""
  printf '%s\n' "$(sandbox_outbox_end_line)"
) > "$TEST_TMP/f-out"
assert_contains "$(sed -n 1p "$TEST_TMP/f-out")" "outbox=$LEAF_A" "F: end line carries outbox=<path>"
assert_eq "" "$(sed -n 2p "$TEST_TMP/f-out")" "F: end line silent without an outbox"

# ── collector fixtures: stub fleet at an absolute path (never the real courier) ──
FLEET_STUB="$TEST_TMP/fleet-stub"
FLEET_LOG="$TEST_TMP/fleet-calls.log"
: > "$FLEET_LOG"
printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "$FLEET_LOG"\n' > "$FLEET_STUB"
chmod +x "$FLEET_STUB"
export FLEET_LOG AUTOPILOT_FLEET_BIN="$FLEET_STUB"

RUNS="$TEST_TMP/runs-collect"   # collector fixture state root (recreated per case by leaf_setup)

leaf_setup() {   # leaf_setup <dispatch-id>: fresh runs dir + one dispatch leaf under $T1
  rm -rf "$RUNS"
  mkdir -p "$RUNS/outbox/$T1/$1"
}

# ── G. collect positive: file copied + source deleted after sha match; comments posted ──
leaf_setup "$RID"
printf 'alpha readback\n' > "$RUNS/outbox/$T1/$RID/report.txt"
printf '{"dispatch_id":"hetero-x","seq":7,"text":"first comment"}\n' > "$RUNS/outbox/$T1/$RID/comments.jsonl"
DEST_G="$TEST_TMP/collected-g"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$DEST_G" > "$TEST_TMP/g-out" 2> "$TEST_TMP/g-err"
RC_G=$?
assert_eq "0" "$RC_G" "G: collect exit 0"
assert_eq "" "$(cat "$TEST_TMP/g-err")" "G: collect stderr is empty"
assert_contains "$(cat "$TEST_TMP/g-out")" '"collected":1' "G: audit line counts one collected file"
assert_contains "$(cat "$TEST_TMP/g-out")" '"comments_posted":1' "G: audit line counts one posted comment"
assert_file_exists "$DEST_G/$RID/report.txt" "G: report.txt copied to dest"
assert_eq "alpha readback" "$(cat "$DEST_G/$RID/report.txt" 2>/dev/null)" "G: copied content intact"
assert_file_absent "$RUNS/outbox/$T1/$RID/report.txt" "G: source deleted after sha match"
assert_file_absent "$RUNS/outbox/$T1/$RID" "G: empty leaf removed"
assert_contains "$(cat "$FLEET_LOG" 2>/dev/null)" "task comment $T1 [sandbox outbox hetero-x seq=7] first comment" "G: stub fleet received the comment"

# ── H. negatives: each rejected WHOLE, every source entry preserved, exit 3 ──
neg_case() {   # neg_case <name> <fixture-fn>
  local name="$1" fix="$2" leaf="neg-$1" dest="$TEST_TMP/collected-$1" rc before after
  leaf_setup "$leaf"
  "$fix" "$RUNS/outbox/$T1/$leaf"
  before="$(find "$RUNS/outbox/$T1/$leaf" | sort)"
  env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
    bash "$COLLECT" "$T1" --dest "$dest" > "$TEST_TMP/h-out-$1" 2> "$TEST_TMP/h-err-$1"
  rc=$?
  after="$(find "$RUNS/outbox/$T1/$leaf" | sort)"
  assert_eq "3" "$rc" "H($name): exit 3 (leaf rejected)"
  assert_eq "$before" "$after" "H($name): every source entry preserved"
  assert_file_absent "$dest/$leaf" "H($name): nothing copied for the rejected leaf"
  assert_contains "$(cat "$TEST_TMP/h-err-$1")" "rejected" "H($name): stderr names the rejection"
}
fix_symlink() { ln -s /etc/hostname "$1/evil-link"; }
# grok g1 finding 2: a DIRECTORY symlink used to slip past `[ -d "$f" ] && continue` (which
# follows links) while its regular sibling was copied and the source deleted. `-L` is tested
# first now: the whole leaf rejects, report.txt stays.
fix_dir_symlink() { mkdir -p "$TEST_TMP/outside-dir-$1"; printf 'outside\n' > "$TEST_TMP/outside-dir-$1/secret.txt"; ln -s "$TEST_TMP/outside-dir-$1" "$1/linkdir"; printf 'inside\n' > "$1/report.txt"; }
fix_git() { mkdir -p "$1/.git"; printf 'x\n' > "$1/.git/config"; }
fix_files() { local i; for i in $(seq 1 201); do printf 'x\n' > "$1/f$i"; done; }   # > MAX_FILES 200
fix_hardlink() { printf 'shared\n' > "$1/real.txt"; ln "$1/real.txt" "$1/twin.txt"; }
# grok g1 finding 7: secret shapes in the leaf's bytes reject the whole leaf. The literals are
# built by runtime concatenation only — the complete token must never appear in this diff.
fix_secret_file() {
  local d
  d="-"
  printf 'report line\n%s%s%s%s%s%s\nkey material here\n' \
    "$d$d$d$d$d" "BEGIN " "PRIV" "ATE " "KEY" "$d$d$d$d$d" > "$1/leaky.txt"
}
neg_case symlink fix_symlink
neg_case dir-symlink fix_dir_symlink
neg_case git fix_git
neg_case files fix_files
neg_case hardlink fix_hardlink
neg_case secret-file fix_secret_file
# Byte cap lowered through the documented env knob (the header contract).
leaf_setup neg-bytes
head -c 1048577 /dev/zero > "$RUNS/outbox/$T1/neg-bytes/big.bin"   # 1 MiB + 1 > cap 1 MiB
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" AUTOPILOT_OUTBOX_COLLECT_MAX_BYTES=1048576 \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-bytes" > "$TEST_TMP/h-out-bytes" 2> "$TEST_TMP/h-err-bytes"
RC_HB=$?
assert_eq "3" "$RC_HB" "H(bytes): exit 3 (leaf rejected)"
assert_file_exists "$RUNS/outbox/$T1/neg-bytes/big.bin" "H(bytes): source preserved"
assert_contains "$(cat "$TEST_TMP/h-err-bytes")" "rejected" "H(bytes): stderr names the rejection"
# grok g1 finding 7, second half: a token inside comment TEXT is caught before the post. The
# fixture secret is built by runtime concatenation (the complete literal never appears here).
leaf_setup neg-secret-comment
: > "$FLEET_LOG"
_tk="ghp_"; _rest="ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcd"
printf '{"dispatch_id":"sec-d","seq":1,"text":"use %s%s as the api credential"}\n' "$_tk" "$_rest" > "$RUNS/outbox/$T1/neg-secret-comment/comments.jsonl"
unset _tk _rest
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-secret-comment" > "$TEST_TMP/h-out-sc" 2> "$TEST_TMP/h-err-sc"
RC_HSC=$?
assert_eq "3" "$RC_HSC" "H(secret-comment): exit 3 (leaf rejected on a comment secret)"
assert_eq "" "$(cat "$FLEET_LOG" 2>/dev/null)" "H(secret-comment): nothing posted for the rejected leaf"
assert_file_exists "$RUNS/outbox/$T1/neg-secret-comment/comments.jsonl" "H(secret-comment): source kept"
assert_contains "$(cat "$TEST_TMP/h-err-sc")" "rejected" "H(secret-comment): stderr names the rejection"

# ── I. comments dedupe: second run posts nothing; failed post keeps the file for retry ──
leaf_setup dedupe-rid
printf '{"dispatch_id":"dedupe-d","seq":2,"text":"dedupe me"}\n' > "$RUNS/outbox/$T1/dedupe-rid/comments.jsonl"
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i" >/dev/null 2>&1
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i" >/dev/null 2>&1
assert_eq "1" "$(wc -l < "$FLEET_LOG" | tr -d ' ')" "I: the comment posted exactly once across two runs"
assert_file_exists "$TEST_TMP/collected-i/posted.tsv" "I: posted.tsv recorded under dest"
assert_contains "$(cat "$TEST_TMP/collected-i/posted.tsv")" "dedupe-d	2	" "I: posted key is dispatch-id + seq"
# A failing fleet keeps comments.jsonl in place (retry next run) and exits 5.
leaf_setup fail-rid
printf '{"dispatch_id":"fail-d","seq":1,"text":"will fail"}\n' > "$RUNS/outbox/$T1/fail-rid/comments.jsonl"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" AUTOPILOT_FLEET_BIN=/nonexistent-fleet-stub \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i2" > "$TEST_TMP/i2-out" 2> "$TEST_TMP/i2-err"
RC_I2=$?
assert_eq "5" "$RC_I2" "I: failed comment exits 5"
assert_file_exists "$RUNS/outbox/$T1/fail-rid/comments.jsonl" "I: failed line keeps comments.jsonl for retry"
export AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# grok g1 finding 3: a hardlinked comments.jsonl is rejected WITHOUT reading its lines — the
# raw text must never reach stderr, and nothing is posted.
leaf_setup hardlink-cj
printf 'secret line text\n' > "$TEST_TMP/hl-outside.txt"
ln "$TEST_TMP/hl-outside.txt" "$RUNS/outbox/$T1/hardlink-cj/comments.jsonl"
printf 'report\n' > "$RUNS/outbox/$T1/hardlink-cj/report.txt"
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i3" > "$TEST_TMP/i3-out" 2> "$TEST_TMP/i3-err"
RC_I3=$?
assert_eq "3" "$RC_I3" "I(hardlink-cj): exit 3 (leaf rejected)"
assert_eq "" "$(cat "$FLEET_LOG" 2>/dev/null)" "I(hardlink-cj): nothing posted from the rejected leaf"
assert_not_contains "$(cat "$TEST_TMP/i3-err")" "secret line text" "I(hardlink-cj): no line text leaked to stderr"
assert_file_exists "$RUNS/outbox/$T1/hardlink-cj/comments.jsonl" "I(hardlink-cj): source kept"
assert_file_exists "$RUNS/outbox/$T1/hardlink-cj/report.txt" "I(hardlink-cj): sibling report kept (whole leaf)"
# grok g1 finding 4: a bad JSON line keeps comments.jsonl for retry (comments_failed_leaf) and
# exits 5 — the old code skipped the line and deleted the file. The line text never reaches
# stderr (finding 3). The line is plain text: read -r splits it, and the unusable-line message
# is generic (it must not contain the word the fixture line is made of, or the leak assertion
# below would false-positive on the message itself).
leaf_setup badline-rid
printf 'totally unreadable gibberish\n' > "$RUNS/outbox/$T1/badline-rid/comments.jsonl"
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i4" > "$TEST_TMP/i4-out" 2> "$TEST_TMP/i4-err"
RC_I4=$?
assert_eq "5" "$RC_I4" "I(badline): exit 5 (unusable line, file kept)"
assert_file_exists "$RUNS/outbox/$T1/badline-rid/comments.jsonl" "I(badline): comments.jsonl kept for retry"
assert_not_contains "$(cat "$TEST_TMP/i4-err")" "gibberish" "I(badline): no line text leaked to stderr"
# grok g1 finding 4: a CR/LF inside dispatch_id is rejected (it would corrupt the posted.tsv
# dedupe key). JSON \r \n are ESCAPE sequences (a raw CR/LF inside a JSON string is invalid
# JSON and would test the wrong path); the node parser rejects the id and exits 3.
leaf_setup crlf-rid
printf '{"dispatch_id":"bad\\r\\nid","seq":1,"text":"x"}\n' > "$RUNS/outbox/$T1/crlf-rid/comments.jsonl"
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i5" > "$TEST_TMP/i5-out" 2> "$TEST_TMP/i5-err"
RC_I5=$?
assert_eq "5" "$RC_I5" "I(crlf-id): exit 5 (CR/LF dispatch_id rejected)"
assert_file_exists "$RUNS/outbox/$T1/crlf-rid/comments.jsonl" "I(crlf-id): comments.jsonl kept"
assert_eq "" "$(cat "$FLEET_LOG" 2>/dev/null)" "I(crlf-id): nothing posted"
assert_not_contains "$(cat "$TEST_TMP/i5-err")" "bad\\r" "I(crlf-id): no line text leaked to stderr"
# grok g1 finding 4, second half: a text newline goes to fleet as ONE argv, not two comments.
# The JSON string carries the ESCAPED \n (a literal newline inside a JSON string is invalid
# JSON and would parse as a bad line, testing the wrong thing).
leaf_setup newline-rid
printf '{"dispatch_id":"nl-d","seq":3,"text":"line one\\nline two"}\n' > "$RUNS/outbox/$T1/newline-rid/comments.jsonl"
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i6" > "$TEST_TMP/i6-out" 2> "$TEST_TMP/i6-err"
RC_I6=$?
assert_eq "0" "$RC_I6" "I(newline): exit 0"
# The stub logs "$*" per call; the text's own newline inflates the raw line count, so count
# the call MARKER ("task comment") instead: exactly one call carried both halves of the text.
assert_eq "1" "$(grep -c 'task comment' "$FLEET_LOG" | tr -d ' ')" "I(newline): exactly one fleet call for a two-line text"
assert_contains "$(cat "$FLEET_LOG")" "line one" "I(newline): first line arrived"
assert_contains "$(cat "$FLEET_LOG")" "line two" "I(newline): second line arrived in the same argv"
# grok g1 finding 5: the clip is BYTES, not characters — a multibyte body over 3900 bytes is
# sliced at 3900 bytes so fleet (4,000-byte limit) accepts it.
leaf_setup clip-rid
_mb=$(printf '密%.0s' $(seq 1 2000))   # 2000 three-byte chars = 6000 bytes
printf '{"dispatch_id":"clip-d","seq":9,"text":"%s"}\n' "$_mb" > "$RUNS/outbox/$T1/clip-rid/comments.jsonl"
unset _mb
: > "$FLEET_LOG"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-i7" > "$TEST_TMP/i7-out" 2> "$TEST_TMP/i7-err"
RC_I7=$?
assert_eq "0" "$RC_I7" "I(clip): exit 0"
# The stub logs the whole argv ("task comment <ticket> <body>"), so the LOG line is the key
# prefix + the clipped body + the printf newline; the BODY is the first 3900 bytes of it.
_body="$(cat "$FLEET_LOG")"
assert_eq "3900" "$(printf '%s' "$_body" | head -c 3900 | wc -c | tr -d ' ')" "I(clip): posted body fits 3900 BYTES (multi-byte safe)"
assert_eq "3900" "$(printf '%s' "$_body" | head -c 3900 | tail -c 3900 | wc -c | tr -d ' ')" "I(clip): the log line is at least 3900 bytes (the clip actually bit)"

# ── J. no outbox for the ticket: audit line, exit 0; default dest under the state root ──
rm -rf "$RUNS/outbox"
env AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  bash "$COLLECT" "$T1" --dest "$TEST_TMP/collected-j" > "$TEST_TMP/j-out" 2>/dev/null
RC_J=$?
assert_eq "0" "$RC_J" "J: exit 0 with nothing to collect"
assert_contains "$(cat "$TEST_TMP/j-out")" '"note":"no outbox for this ticket"' "J: audit line says no outbox"
# grok g1 finding 6: with no --dest and no env override, collected files land UNDER the state
# root (<state root>/collected/<ticket>), not in the runs dir's sibling.
leaf_setup defdest-rid
printf 'default dest report\n' > "$RUNS/outbox/$T1/defdest-rid/report.txt"
(
  cd "$TEST_TMP"   # relative cwd must not matter: the default is state-root-derived
  env -u AUTOPILOT_OUTBOX_COLLECT_DEST AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
    bash "$COLLECT" "$T1" > "$TEST_TMP/j2-out" 2> "$TEST_TMP/j2-err"
)
RC_J2=$?
assert_eq "0" "$RC_J2" "J(default-dest): exit 0"
assert_file_exists "$RUNS/collected/$T1/defdest-rid/report.txt" "J(default-dest): report under <state root>/collected/<ticket>"
assert_contains "$(cat "$TEST_TMP/j2-out")" "\"dest\":\"$RUNS/collected/$T1\"" "J(default-dest): audit names the state-root dest"

finalize_test