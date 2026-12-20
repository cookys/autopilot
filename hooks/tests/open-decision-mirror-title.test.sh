#!/usr/bin/env bash
# open-decision-mirror-title.test.sh — the decision-store mirror must never lose a card over its title (single 01MA9G5YCCEKAPSA59W4KSA9H1).
#
# The mirror (scripts/open-decision.js mirrorCard/mirrorRuling) writes one hippo record per card through scripts/lib/hippo.js.
# Before the fix it passed the raw first line of the question (and of the ruling) as the store title, and the store's own
# rule (crates/hippo-core/src/fields.rs valid_title: 1..=200 code points, no \r or \n, not entirely whitespace) refused the
# record (`invalid value for \`title\``), dropping the card out of the store while the local queue kept it.
#
# This suite does NOT need the real hippo binary: it installs a shim on PATH (a sh script that appends one JSON record per
# invocation — the full argv plus the body read from stdin — to a log under TEST_TMP) and exports HIPPO_BIN at it, the
# explicit choice hippo.js bin() honors first. The assertions read the shim log: the --title argv of each mirrored
# `new decision` must be the capped first sentence of the question (200 code points for the long fixtures, the question
# mark kept for the short one), the body argv (via --body-file -) keeps the full text, and an explicit --title is passed
# verbatim. SKIP is printed only when the shim itself cannot be installed; the suite runs anywhere, on a sandbox HOME, and
# never touches a real store or the live decision queue.
# Negative control (red before green): a mutant of open-decision.js whose mirror title is the raw first line again (the
# pre-fix behavior) makes the shim hand back a store refusal (exit 3, invalid title) for the 300-code-point case — the
# mirror failure the fix removes — while the fixed script on the same input never fails.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/hippo-sandbox.sh"
hs_setup
PLUGIN="${AP_PLUGIN_ROOT:-$REPO_ROOT}"
OD="$PLUGIN/scripts/open-decision.js"

# ---- the fake hippo: a shim on PATH recording every invocation; the only SKIP path is its own installation failing ----
HIPPO_SHIM="$HS_ROOT/hippo-shim.sh"
HIPPO_LOG="$TEST_TMP/hippo-argv.log"
# The refusal check counts code points through node (a portable count); every other call is pure shell.
cat > "$HS_ROOT/hippo-node-probe" <<'NP'
#!/usr/bin/env node
let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => {
  const n = Array.from(s).length;
  process.stdout.write(n > 200 || /[\r\n]/.test(s) ? "yes" : "no");
});
NP
chmod +x "$HS_ROOT/hippo-node-probe" || { echo "SKIP [open-decision-mirror-title] cannot install the fake hippo shim (probe)"; exit 0; }
cat > "$HIPPO_SHIM" <<'SH'
#!/bin/sh
# fake hippo. Every invocation appends one JSON record ({"argv":[...],"body":"..."}) to $FAKE_HIPPO_LOG — one line per
# call, robust to any argv content (newlines included) — then answers like the real store: `--version` any text;
# `check` a hippo/1 document; `list` an empty record set; `new` one ULID id; anything else exits 0. With
# FAKE_HIPPO_REFUSE_BAD_TITLE=1 a `new` whose --title is over 200 code points or carries \r or \n gets the store's real
# refusal (exit 3, invalid value for `title`) — the negative control's enforcing store.
title=""
is_new=0
prev=""
for a do
  # hippo.js run() prepends `--json -C <repo>`, so the subcommand is not argv[0]; scan every token.
  [ "$a" = new ] && is_new=1
  if [ "$prev" = --title ]; then title=$a; fi
  prev=$a
done
body=""
case " $* " in
  *" --body-file "*) if [ ! -t 0 ]; then body=$(cat); fi;;
esac
# argv one per line (the fixtures carry no spaces; $(cat) strips trailing newlines from a body, which the mirror never has)
argv_json=$(for a do printf '%s\n' "$a"; done | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s.split("\n").filter((x,i,arr)=>i<arr.length-1||x!==""))))')
body_json=$(printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s)))')
printf '{"argv":%s,"body":%s}\n' "$argv_json" "$body_json" >> "$FAKE_HIPPO_LOG"
bad_title=no
if [ "$FAKE_HIPPO_REFUSE_BAD_TITLE" = 1 ] && [ "$is_new" = 1 ] && [ -n "$title" ]; then
  bad_title=$(printf '%s' "$title" | "$HIPPO_NODE_PROBE")
fi
case " $* " in
  *" --version "*) printf 'fake-hippo 0.0.0-shim\n'; exit 0;;
  *check*) printf '{"schema":"hippo/1","ok":true,"data":{},"warnings":[]}\n'; exit 0;;
  *list*) printf '{"schema":"hippo/1","ok":true,"data":{"records":[],"warnings":[]},"exit":0}\n'; exit 0;;
  *show*) printf '{"schema":"hippo/1","ok":true,"data":{"record":{"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","status":"open","body":""},"warnings":[]},"exit":0}\n'; exit 0;;
  *new*)
    if [ "$bad_title" = yes ]; then
      printf '{"schema":"hippo/1","ok":false,"data":null,"warnings":[],"exit":3,"error":{"code":"validation","rule":"valid_title","message":"invalid value for `title`","file":null,"hint":null}}\n'
      exit 3
    fi
    printf '{"schema":"hippo/1","ok":true,"data":{"ids":["01ARZ3NDEKTSV4RRFFQ69G5FAV"],"warnings":[]},"exit":0}\n'; exit 0;;
  # the close path edits the card body (a body arrives on stdin) and then closes it; both answer ok
  *edit*) printf '{"schema":"hippo/1","ok":true,"data":{"warnings":[]},"exit":0}\n'; exit 0;;
  *close*) printf '{"schema":"hippo/1","ok":true,"data":{"warnings":[]},"exit":0}\n'; exit 0;;
esac
exit 0
SH
chmod +x "$HIPPO_SHIM" || { echo "SKIP [open-decision-mirror-title] cannot install the fake hippo shim (no writable temp dir)"; exit 0; }
export HIPPO_NODE_PROBE="$HS_ROOT/hippo-node-probe"
export HIPPO_BIN="$HIPPO_SHIM" FAKE_HIPPO_LOG="$HIPPO_LOG"
export PATH="$HS_ROOT:$PATH"   # bin() prefers HIPPO_BIN; this keeps a stray PATH `hippo` from mattering either way
rm -f "$HIPPO_LOG"   # one log per suite run; the shim appends with >>

# ---- harness around the shim log: one JSON record per line ----
mkstore() { # mkstore <name>: a temp git repo with a .hippo store marker, so mirrorCard/mirrorRuling fire
  local repo="$HS_ROOT/$1"
  git init -q --template= "$repo" || fail "mkstore: git init $1"
  git -C "$repo" commit -q --allow-empty -m init || fail "mkstore: commit $1"
  mkdir -p "$repo/.hippo"
  printf 'id = "hs-%s"\nvisibility = "internal"\n' "$1" > "$repo/.hippo/repo.toml"
  printf '%s' "$repo"
}
shim_log_records() { # shim_log_records -> the shim log records as a JSON array on stdout ("" log -> [])
  node -e '
    const fs = require("fs");
    const log = process.argv[1];
    const recs = [];
    if (fs.existsSync(log)) {
      for (const line of fs.readFileSync(log, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try { recs.push(JSON.parse(line)); } catch { /* a torn line is not an assertion */ }
      }
    }
    process.stdout.write(JSON.stringify(recs));
  ' "$HIPPO_LOG"
}
new_invocations() { # new_invocations -> JSON array of the `new` invocations (argv + body), in call order
  # hippo.js run() prepends `--json -C <repo>`, so the subcommand is not argv[0]; find it.
  node -e '
    const recs = JSON.parse(process.argv[1]);
    const sub = (r) => { const i = r.argv.indexOf("-C"); return i >= 0 ? r.argv[i + 2] : r.argv[0]; };
    process.stdout.write(JSON.stringify(recs.filter((r) => sub(r) === "new")));
  ' "$(shim_log_records)"
}
new_titles() { # new_titles -> one title per `new` invocation, NUL-separated, in call order
  node -e '
    const invs = JSON.parse(process.argv[1]);
    const titles = [];
    for (const r of invs) {
      const i = r.argv.indexOf("--title");
      if (i >= 0) titles.push(r.argv[i + 1]);
    }
    process.stdout.write(titles.join("\0"));
  ' "$(new_invocations)"
}
last_new_field() { # last_new_field <field>: the last `new` invocation's value for --<field>, "" when none
  node -e '
    const invs = JSON.parse(process.argv[1]);
    const want = "--" + process.argv[2];
    let last = "";
    for (const r of invs) { const i = r.argv.indexOf(want); if (i >= 0 && i + 1 < r.argv.length) last = r.argv[i + 1]; }
    process.stdout.write(last);
  ' "$(new_invocations)" "$1"
}
last_new_body() { # last_new_body -> the body of the last `new` invocation ("" when none)
  node -e '
    const invs = JSON.parse(process.argv[1]);
    process.stdout.write(invs.length ? (invs[invs.length - 1].body || "") : "");
  ' "$(new_invocations)"
}
cp_len() { node -e 'process.stdout.write(String(Array.from(process.argv[1]).length))' "$1"; } # code points, never bytes

# ---- fixtures, built in node so the shell never carries them ----
# LONGQ: 299 CJK chars + ？ = 300 code points, exactly one question mark (the decide-card shape allows one). The first
# sentence has no stopper before char 300, so the mirror cuts at the ？ (kept) and caps it at 200.
# NOQ: 300 code points, no stopper at all — the cap alone must bring it to 200.
# SHORTQ: 短問題嗎？ — the ？ is legal inside a store title, so it must survive the derivation.
eval "$(node -e '
  const j = (s) => JSON.stringify(s);
  console.log(`LONGQ=${j("測".repeat(299) + "？")}\nLONGTITLE=${j("測".repeat(200))}\nNOQ=${j("問".repeat(300))}\n`
    + `NOQTITLE=${j("問".repeat(200))}\nSHORTQ=${j("短問題嗎？")}\nSHORTTITLE=${j("短問題嗎？")}\nTITLED=${j("要改嗎？")}\n`
    + `LONGANSWER=${j("裁".repeat(299) + "。後續。")}\nANSWERTITLE=${j("裁".repeat(200))}\n`);')"
assert_eq "$(cp_len "$LONGQ")" 300 "fixture: the long question is 300 code points"
assert_eq "$(cp_len "$NOQ")" 300 "fixture: the stopper-free question is 300 code points"

# The CLI open needs a well-formed card; the library entry (openDecision) skips the decide-card shape checks.
OPEN() { # OPEN <repo> <question> [extra open-decision args...]
  local repo="$1" question="$2"; shift 2
  node "$OD" open --category goal --executor ns/cc/exec--claude --cwd "$repo" --question "$question" --option A::a --option B::b --recommendation A "$@"
}
LIBOPEN() { # LIBOPEN <repo> <question> -> id or ERR:<message>
  node -e '
    const { openDecision } = require(process.argv[1]);
    const r = openDecision({ cwd: process.argv[2], question: process.argv[3], executor: "ns/cc/exec--claude" });
    process.stdout.write(r.status === "ok" ? r.id : "ERR:" + r.message);
  ' "$OD" "$1" "$2"
}
no_mirror_failure() { # no_mirror_failure <stderr file> <msg>: the mirror never fell back to a local-only card
  assert_not_contains "$(cat "$1" 2>/dev/null)" 'mirror failed' "$2"
}

# ---- 1. a long question with no --title: the mirrored title is the capped first sentence, the body keeps the full text ----
R="$(mkstore long)"; rm -f "$HIPPO_LOG"
OUT="$(OPEN "$R" "$LONGQ" --not-authorized irreversible 2>"$TEST_TMP/open.err")"
assert_eq "$?" 0 "a 300-code-point question opens (exit 0, no refusal)"
assert_contains "$OUT" 'd-' "an id is printed"
no_mirror_failure "$TEST_TMP/open.err" "no mirror failure for the long question"
T1="$(new_titles)"
assert_eq "$(cp_len "$T1")" 200 "the mirrored title is the capped first sentence, 200 code points"
assert_eq "$T1" "$LONGTITLE" "the mirrored title equals the capped sentence of the question (stopper included)"
assert_eq "$(last_new_field tag)" "source:open-decision" "the card record carries the source tag"
assert_eq "$(last_new_body)" "$LONGQ" "the mirrored body keeps the full 300-code-point question"

# ---- 2. the same for a question with no stopper at all: the cap alone must hold ----
R_NOQ="$(mkstore noq)"; rm -f "$HIPPO_LOG"
OUT_NOQ="$(LIBOPEN "$R_NOQ" "$NOQ" 2>"$TEST_TMP/noq.err")"
case "$OUT_NOQ" in d-*) ;; *) fail "stopper-free library open failed: $OUT_NOQ" ;; esac
no_mirror_failure "$TEST_TMP/noq.err" "no mirror failure for the stopper-free question"
assert_eq "$(cp_len "$(new_titles)")" 200 "the cap alone brings the stopper-free title to 200 code points"
assert_eq "$(new_titles)" "$NOQTITLE" "the stopper-free title is the first 200 code points"

# ---- 3. a short question is mirrored with its question mark too (no truncation of the stopper) ----
# The store's title rule allows 。．.？?! inside a title, so the derived title keeps the ？ verbatim: the pre-fix cut
# dropped it (`短問題嗎？` became `短問題嗎`), losing the one character that makes it a question.
R_SHORT="$(mkstore short)"; rm -f "$HIPPO_LOG"
OUT_S="$(OPEN "$R_SHORT" '短問題嗎？' --not-authorized irreversible 2>"$TEST_TMP/short.err")"
assert_eq "$?" 0 "a short question opens"
no_mirror_failure "$TEST_TMP/short.err" "no mirror failure for the short question"
assert_eq "$(new_titles)" "$SHORTTITLE" "a short question keeps its question mark, verbatim"

# ---- 4. an explicit valid --title is mirrored verbatim ----
R_T="$(mkstore titled)"; rm -f "$HIPPO_LOG"
OUT_T="$(OPEN "$R_T" "$LONGQ" --title "$TITLED" --not-authorized irreversible 2>"$TEST_TMP/titled.err")"
assert_eq "$?" 0 "a long question with a valid --title opens"
no_mirror_failure "$TEST_TMP/titled.err" "no mirror failure with an explicit title"
assert_eq "$(new_titles)" "$TITLED" "the explicit title is mirrored verbatim"

# ---- 5. a long ruling answer mirrors with a capped receipt title ----
# close --answer WITHOUT an executor closes the card and mirrors the ruling as a receipt record (source:pm-ruling).
R_A="$(mkstore answer)"; rm -f "$HIPPO_LOG"
OUT_A="$(OPEN "$R_A" '裁決問題嗎？' --not-authorized irreversible 2>/dev/null)"
assert_contains "$OUT_A" 'd-' "the answer-test card opens"
rm -f "$HIPPO_LOG"   # the close mirrors only the receipt; ignore the card's own record
IDA="$(node -e 'process.stdout.write((process.argv[1].match(/d-[0-9a-f]{8}/) || [""])[0])' "$OUT_A")"
node "$OD" close --cwd "$R_A" --id "$IDA" --answer "$LONGANSWER" >/dev/null 2>"$TEST_TMP/answer.err"
assert_eq "$?" 0 "closing with a 300-code-point answer succeeds"
no_mirror_failure "$TEST_TMP/answer.err" "no mirror failure for the long answer"
# close mirrors TWO records: the closed card (edit + close steps on the card key) and the receipt (source:pm-ruling).
# Assert on the receipt: the record whose argv carries the pm-ruling tag.
RECEIPT_TITLE=$(node -e '
  const recs = JSON.parse(process.argv[1]);
  const sub = (r) => { const i = r.argv.indexOf("-C"); return i >= 0 ? r.argv[i + 2] : r.argv[0]; };
  const r = recs.find((x) => sub(x) === "new" && x.argv.includes("--tag") && x.argv[x.argv.indexOf("--tag") + 1] === "source:pm-ruling");
  if (!r) { process.stdout.write(""); process.exit(0); }
  process.stdout.write(r.argv[r.argv.indexOf("--title") + 1]);
' "$(shim_log_records)" )
assert_eq "$(cp_len "$RECEIPT_TITLE")" 200 "the receipt title is the capped first sentence, 200 code points"
assert_eq "$RECEIPT_TITLE" "$ANSWERTITLE" "the receipt title equals the capped sentence of the ruling"

# ---- 6. a hand-written entry whose question carries a newline still mirrors (library entry) ----
# The fixture is built with Bash ANSI-C quoting ($'…\n…'): the only stopper is the real newline, so the derived title
# must be the text before it, with no newline of its own (the store refuses one).
R_C="$(mkstore control)"; rm -f "$HIPPO_LOG"
CTLQ=$'第一行問題\n第二行'
assert_eq "$(node -e 'process.stdout.write(process.argv[1].includes(String.fromCharCode(10)) ? "yes" : "no")' "$CTLQ")" "yes" "fixture: the question really carries a newline"
OUTC="$(LIBOPEN "$R_C" "$CTLQ" 2>"$TEST_TMP/ctl.err")"
case "$OUTC" in d-*) ;; *) fail "library open failed: $OUTC" ;; esac
no_mirror_failure "$TEST_TMP/ctl.err" "a newline in the question no longer fails the mirror"
assert_eq "$(new_titles)" '第一行問題' "the newline ends the first sentence; the title stops there"

# ---- 7. negative control: the pre-fix raw-title behavior is red against a store that enforces the rule ----
# The shim gains a refusal mode (FAKE_HIPPO_REFUSE_BAD_TITLE=1): a `new` whose --title is longer than 200 code points
# or carries a newline gets the store's real refusal (exit 3, invalid value for `title`). A mutant of open-decision.js
# whose mirror title is the raw first line again must then fail the mirror for the long question — the red case the fix
# removes — while the fixed script on the SAME input never fails. The mutant tree symlinks the sibling src/ and hooks/
# trees the script requires (the open-decision-title.test.sh pattern).
MUT="$TEST_TMP/mut"
rm -rf "$MUT"; mkdir -p "$MUT/scripts"
ln -s "$REPO_ROOT/src" "$MUT/src"; ln -s "$REPO_ROOT/hooks" "$MUT/hooks"
for f in "$PLUGIN/scripts"/*; do ln -s "$f" "$MUT/scripts/$(basename "$f")"; done
rm "$MUT/scripts/open-decision.js"
sed_mutant "$OD" "$MUT/scripts/open-decision.js" "s/'--title', title,/'--title', entry.question.split(\/\\\\r?\\\\n\/)[0],/"
R_MUT="$(mkstore mutant)"
export FAKE_HIPPO_REFUSE_BAD_TITLE=1
rm -f "$HIPPO_LOG"
OUT_M="$(node "$MUT/scripts/open-decision.js" open --category goal --executor ns/cc/exec--claude --cwd "$R_MUT" --question "$LONGQ" --option A::a --option B::b --recommendation A --not-authorized irreversible 2>"$TEST_TMP/mut.err")"
assert_contains "$OUT_M" 'd-' "the mutant still opens the card locally (the card is authoritative)"
assert_contains "$(cat "$TEST_TMP/mut.err")" 'mirror failed' "the mutant's raw title is refused by the store (this is the red case)"
assert_contains "$(cat "$TEST_TMP/mut.err")" 'title' "the mutant failure names the title"
unset FAKE_HIPPO_REFUSE_BAD_TITLE
# and the fixed script on the SAME input did not fail: the red above is due to the mutation alone
assert_not_contains "$(cat "$TEST_TMP/open.err")" 'mirror failed' "control: the fixed script had no mirror failure on the same input"

hs_exit_check
finalize_test