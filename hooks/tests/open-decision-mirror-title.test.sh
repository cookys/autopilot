#!/usr/bin/env bash
# open-decision-mirror-title.test.sh — the decision-store mirror must never lose a card over its title (single 01MA9G5YCCEKAPSA59W4KSA9H1).
#
# The store rule (hippo crates/hippo-core/src/fields.rs valid_title, read from the store source and re-run against the
# built binary): 1..=200 code points, no \r or \n, not entirely whitespace; `hippo new` refuses the whole record with
# `invalid value for \`title\`` (exit 3) otherwise. Before the fix the mirror passed the raw first line of the question
# (and of the ruling), so one long question dropped the card out of the store while the local queue kept it.
#
# Cases: a 300-code-point question whose first sentence runs past the cap opens (exit 0, no mirror failure) and the
# store record carries a valid non-empty title (the sentence, capped at 200 code points, no newline); an explicit
# valid --title is kept verbatim; a short question keeps its question mark (。．.？?! are legal inside a store title);
# a long ruling answer mirrors with a valid receipt title; a question carrying a control character still mirrors (the
# control characters become spaces).
# Negative control (shown red before green): a mutated copy whose mirror title is the raw first line again (the
# pre-fix behavior) FAILS the store write for the long question — the store refuses the record, exactly the ticket.
# The suite runs on a sandbox HOME and temp hippo stores; it never touches the live decision store.
. "$(dirname "$0")/lib.sh"
require_hippo_or_skip open-decision-mirror-title
. "$(dirname "$0")/lib/hippo-sandbox.sh"
hs_setup
PLUGIN="${AP_PLUGIN_ROOT:-$REPO_ROOT}"
OD="$PLUGIN/scripts/open-decision.js"
# The library entry (openDecision) skips the decide-card shape checks; the CLI open needs a well-formed card.
OPEN() { # OPEN <repo> <question> [extra open-decision args...]
  local repo="$1" question="$2"; shift 2
  node "$OD" open --category goal --executor ns/cc/exec--claude --cwd "$repo" --question "$question" --option A::a --option B::b --recommendation A "$@"
}
rec() { # rec <repo> <tag> -> JSON of the first record carrying <tag> ("" when none)
  "$HIPPO_BIN" --json -C "$1" list --tag "$2" --history 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (x) => s += x).on("end", () => {
      process.stdout.write(JSON.stringify((JSON.parse(s).data.records || [])[0] || null));
    });'
}
# ---- fixtures, built in node so the shell never carries them ----
# LONGQ: 299 CJK chars + ？ = 300 code points, exactly one question mark (the decide-card shape allows one). The
# first sentence has no stopper before char 300, so the mirror cuts at the ？ (kept) and caps it at 200.
# NOQ: 300 code points, no stopper at all — the sentence cap alone must bring it to 200.
# SHORTQ: 短問題嗎？ — the ？ is legal inside a store title, so it must survive the derivation.
eval "$(node -e '
  const j = (s) => JSON.stringify(s);
  console.log(`LONGQ=${j("測".repeat(299) + "？")}\nLONGTITLE=${j("測".repeat(200))}\nNOQ=${j("問".repeat(300))}\n`
    + `NOQTITLE=${j("問".repeat(200))}\nSHORTQ=${j("短問題嗎？")}\nSHORTTITLE=${j("短問題嗎？")}\nTITLED=${j("要改嗎？")}\n`
    + `LONGANSWER=${j("裁".repeat(299) + "。後續。")}\nANSWERTITLE=${j("裁".repeat(200))}\n`);')"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(process.argv[1]).length))' "$LONGQ")" 300 "fixture: the long question is 300 code points"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(process.argv[1]).length))' "$NOQ")" 300 "fixture: the stopper-free question is 300 code points"

# ---- 1. the store's own rule, exercised directly: a raw 300-code-point title is refused (the pre-fix behavior) ----
# The refusal goes to stdout as JSON with exit 3 (the binary's --json contract), never on stderr.
R_RAW="$(hs_mkrepo raw store)"
"$HIPPO_BIN" --json -C "$R_RAW" new decision --title "$LONGQ" --status open >"$TEST_TMP/raw.out" 2>"$TEST_TMP/raw.err"
assert_eq "$?" 3 "the store refuses a 300-code-point title (exit 3, the rule the mirror used to hit)"
assert_contains "$(cat "$TEST_TMP/raw.out")" 'invalid value for `title`' "the refusal names the title rule"
assert_eq "$(cat "$TEST_TMP/raw.err")" "" "the refusal is not on stderr"

# ---- 2. a long question with no --title: the card opens and the store gets a valid derived title ----
R="$(hs_mkrepo long store)"
OUT="$(OPEN "$R" "$LONGQ" --not-authorized irreversible 2>"$TEST_TMP/open.err")"
assert_eq "$?" 0 "a 300-code-point question opens (exit 0, no refusal)"
assert_contains "$OUT" 'd-' "an id is printed"
assert_not_contains "$(cat "$TEST_TMP/open.err")" 'mirror failed' "no mirror failure for the long question"
OPENREC="$(rec "$R" source:open-decision)"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(JSON.parse(process.argv[1]).title).length))' "$OPENREC")" 200 "the store title is the capped first sentence, 200 code points"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$OPENREC")" "$LONGTITLE" "the store title equals the capped sentence of the question"
BODYREC="$(rec "$R" source:open-decision)"
BODY="$("$HIPPO_BIN" --json -C "$R" show "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).id)' "$BODYREC")" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>process.stdout.write(JSON.parse(s).data.record.body))')"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(process.argv[1]).length))' "$BODY")" 300 "the store body keeps the full 300-code-point question"

# ---- 2b. the same for a question with no stopper at all: the cap alone must hold ----
# The decide-card shape needs exactly one ？, so this fixture goes through the library entry (as case 6 does).
R_NOQ="$(hs_mkrepo noq store)"
OUT_NOQ="$(node -e '
  const { openDecision } = require(process.argv[1]);
  const r = openDecision({ cwd: process.argv[2], question: process.argv[3], executor: "ns/cc/exec--claude" });
  process.stdout.write(r.status === "ok" ? r.id : "ERR:" + r.message);
' "$OD" "$R_NOQ" "$NOQ" 2>"$TEST_TMP/noq.err")"
case "$OUT_NOQ" in d-*) ;; *) fail "stopper-free library open failed: $OUT_NOQ" ;; esac
assert_not_contains "$(cat "$TEST_TMP/noq.err")" 'mirror failed' "no mirror failure for the stopper-free question"
NOQREC="$(rec "$R_NOQ" source:open-decision)"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(JSON.parse(process.argv[1]).title).length))' "$NOQREC")" 200 "the cap alone brings the stopper-free title to 200 code points"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$NOQREC")" "$NOQTITLE" "the stopper-free title is the first 200 code points"

# ---- 3. a short question is stored as its question mark too (no truncation of the stopper) ----
# The decide-card shape needs exactly one ？; 短問題嗎？ is that question. The store's title rule allows 。．.？?! inside a
# title (it only refuses \r, \n, >200 code points and all-whitespace), so the derived title keeps the ？ verbatim: the
# pre-fix cut dropped it (`短問題嗎？` became `短問題嗎`), losing the one character that makes it a question.
R_SHORT="$(hs_mkrepo short store)"
OUT_S="$(OPEN "$R_SHORT" '短問題嗎？' --not-authorized irreversible 2>"$TEST_TMP/short.err")"
assert_eq "$?" 0 "a short question opens"
assert_not_contains "$(cat "$TEST_TMP/short.err")" 'mirror failed' "no mirror failure for the short question"
SHORTREC="$(rec "$R_SHORT" source:open-decision)"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$SHORTREC")" "$SHORTTITLE" "a short question keeps its question mark, verbatim"

# ---- 4. an explicit valid --title is kept verbatim ----
R_T="$(hs_mkrepo titled store)"
OUT_T="$(OPEN "$R_T" "$LONGQ" --title "$TITLED" --not-authorized irreversible 2>"$TEST_TMP/titled.err")"
assert_eq "$?" 0 "a long question with a valid --title opens"
assert_not_contains "$(cat "$TEST_TMP/titled.err")" 'mirror failed' "no mirror failure with an explicit title"
TREC="$(rec "$R_T" source:open-decision)"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$TREC")" "$TITLED" "the explicit title is stored verbatim"

# ---- 5. a long ruling answer mirrors with a valid receipt title ----
# close --answer WITHOUT an executor closes the card and mirrors the ruling as a receipt record (source:pm-ruling).
R_A="$(hs_mkrepo answer store)"
OUT_A="$(OPEN "$R_A" '裁決問題嗎？' --not-authorized irreversible 2>/dev/null)"
assert_contains "$OUT_A" 'd-' "the answer-test card opens"
IDA="$(node -e 'process.stdout.write((process.argv[1].match(/d-[0-9a-f]{8}/) || [""])[0])' "$OUT_A")"
node "$OD" close --cwd "$R_A" --id "$IDA" --answer "$LONGANSWER" >/dev/null 2>"$TEST_TMP/answer.err"
assert_eq "$?" 0 "closing with a 300-code-point answer succeeds"
assert_not_contains "$(cat "$TEST_TMP/answer.err")" 'mirror failed' "no mirror failure for the long answer"
AREC="$(rec "$R_A" source:pm-ruling)"
assert_eq "$(node -e 'process.stdout.write(String(Array.from(JSON.parse(process.argv[1]).title).length))' "$AREC")" 200 "the receipt title is the capped first sentence, 200 code points"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$AREC")" "$ANSWERTITLE" "the receipt title equals the capped sentence of the ruling"

# ---- 6. a hand-written entry whose question carries a newline still mirrors (library entry) ----
# The fixture is built with Bash ANSI-C quoting ($'…\n…'), NOT node's JSON.stringify: the stringify form emits the two
# characters backslash+n, which eval's double quotes keep as those same two characters, so the question never carried a
# real newline — and its leading ？ cut the sentence first anyway, hiding both facts. Here the only stopper is the real
# newline, so the derived title must be the text before it, with no newline of its own (the store refuses one).
R_C="$(hs_mkrepo control store)"
CTLQ=$'第一行問題\n第二行'
CTLTITLE='第一行問題'
assert_eq "$(node -e 'process.stdout.write(process.argv[1].includes(String.fromCharCode(10)) ? "yes" : "no")' "$CTLQ")" "yes" "fixture: the question really carries a newline"
OUTC="$(node -e '
  const { openDecision } = require(process.argv[1]);
  const r = openDecision({ cwd: process.argv[2], question: process.argv[3], executor: "ns/cc/exec--claude" });
  process.stdout.write(r.status === "ok" ? r.id : "ERR:" + r.message);
' "$OD" "$R_C" "$CTLQ" 2>"$TEST_TMP/ctl.err")"
case "$OUTC" in d-*) ;; *) fail "library open failed: $OUTC" ;; esac
assert_not_contains "$(cat "$TEST_TMP/ctl.err")" 'mirror failed' "a newline in the question no longer fails the mirror"
CREC="$(rec "$R_C" source:open-decision)"
assert_eq "$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).title)' "$CREC")" "$CTLTITLE" "the newline ends the first sentence; the title stops there"

# ---- 7. negative control: the pre-fix raw-title behavior is red on the same store ----
# A copy of open-decision.js whose mirror title is the raw first line again must fail the store write for the long
# question: the card is kept locally but the store refuses the record (the red case the fix removes). The mutant
# tree symlinks the sibling src/ and hooks/ trees the script requires (the open-decision-title.test.sh pattern).
MUT="$TEST_TMP/mut"
rm -rf "$MUT"; mkdir -p "$MUT/scripts"
ln -s "$REPO_ROOT/src" "$MUT/src"; ln -s "$REPO_ROOT/hooks" "$MUT/hooks"
for f in "$PLUGIN/scripts"/*; do ln -s "$f" "$MUT/scripts/$(basename "$f")"; done
rm "$MUT/scripts/open-decision.js"
sed_mutant "$OD" "$MUT/scripts/open-decision.js" "s/'--title', title,/'--title', entry.question.split(\/\\\\r?\\\\n\/)[0],/"
R_MUT="$(hs_mkrepo mutant store)"
OUT_M="$(node "$MUT/scripts/open-decision.js" open --category goal --executor ns/cc/exec--claude --cwd "$R_MUT" --question "$LONGQ" --option A::a --option B::b --recommendation A --not-authorized irreversible 2>"$TEST_TMP/mut.err")"
assert_contains "$OUT_M" 'd-' "the mutant still opens the card locally (the card is authoritative)"
assert_contains "$(cat "$TEST_TMP/mut.err")" 'mirror failed' "the mutant's raw title fails the store write (this is the red case)"
assert_contains "$(cat "$TEST_TMP/mut.err")" 'title' "the mutant failure names the title"
# and the fixed script on the SAME input did not fail: the red above is due to the mutation alone
assert_not_contains "$(cat "$TEST_TMP/open.err")" 'mirror failed' "control: the fixed script had no mirror failure on the same input"

hs_exit_check
finalize_test