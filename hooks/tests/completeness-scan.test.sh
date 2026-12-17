#!/usr/bin/env bash
# hooks/tests/completeness-scan.test.sh — BL-0119: mktemp templates (six or more X in a
# row) are not markers; --files with a joined single arg must not scan 0 files.
# COMPLETENESS_SCAN overrides the script under test (negative control: point it at a
# broken copy and this test must go red).
# Fixtures are assembled with printf so this file never carries a literal marker word.

. "$(dirname "$0")/lib.sh"

SCAN="${COMPLETENESS_SCAN:-$REPO_ROOT/scripts/completeness-scan.sh}"
W="$TEST_TMP/work"; mkdir -p "$W"; cd "$W"

xs() { local i s=""; for ((i = 0; i < $1; i++)); do s+="X"; done; printf '%s' "$s"; }
X3="$(xs 3)"; X4="$(xs 4)"; X5="$(xs 5)"; X6="$(xs 6)"; X8="$(xs 8)"
X="X"

printf 't=$(mktemp -d /tmp/foo.%s)\nu=$(mktemp /tmp/bar.%s)\n' "$X6" "$X8" > tmpl.sh
printf 'x=1\n# %s fix later\n' "$X3" > real.sh
printf '# TO%s a\n' DO > a.sh
printf '# FIX%s b\n' ME > b.sh
printf '%s later\n' "$X3" > bol.sh
printf '# TO%s spaced\n' DO > "my file.sh"
# 01M9KCTVCN0FCE0EF1EFTXF9NP: the T-E-M-P word was split out of PAT_MARKER — it counts only in a
# comment context. SQL/shell code containing it (tt1-tt3) is not a marker; a comment opener before
# it (tt4-tt5) is. The T-E-M-P literals stay assembled via printf/variables, per this file's header
# convention: both fixture lines assemble the word through a split literal, so neither fixture
# line can become a finding of the very gate that checks this file.
printf 'CREATE TEMP TRIGGER x\n' > tt1.sql
printf 'CREATE TEMP TABLE t\n' > tt2.sql
printf 'TEMP="%s"\n' "$X" > tt3.sh
printf '// %s hack\n' 'TE''MP' > tt4.sh
printf '# %s fix later\n' 'TE''MP' > tt5.sh

count() { printf '%s' "$1" | sed -n 's/.*"total": \([0-9]*\).*/\1/p'; }
scanned() { printf '%s' "$1" | sed -n 's/.*"scannedFiles": \([0-9]*\).*/\1/p'; }

# (1) mktemp templates are not markers
out="$(bash "$SCAN" --files tmpl.sh 2>/dev/null)"
assert_eq "$(count "$out")" "0" "mktemp templates not reported as markers"
# (1b) a real triple-X marker is still caught
out="$(bash "$SCAN" --files real.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "real triple-X marker still caught"
# (1c) template and real marker in the same file: only the marker counts
cat tmpl.sh real.sh > mixed.sh
out="$(bash "$SCAN" --files mixed.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "mixed file: only the real marker counted"
# (1d) marker at line start (mutation control: a rule of [^X]+marker misses this)
out="$(bash "$SCAN" --files bol.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "line-start marker caught"

# (2) multi-file --files
out="$(bash "$SCAN" --files a.sh b.sh 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "--files a b scans 2 files"
assert_eq "$(count "$out")" "2" "--files a b finds 2 markers"
# (2b) one whitespace-joined argument must not silently scan 0
out="$(bash "$SCAN" --files "a.sh b.sh" 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "single joined arg scans 2 files"
assert_eq "$(count "$out")" "2" "single joined arg finds 2 markers"
# (2c) a missing file is reported on stderr, not silent
err="$(bash "$SCAN" --files nope.sh a.sh 2>&1 >/dev/null)"
assert_contains "$err" "nope.sh" "missing file named on stderr"
# (2d) newline-separated single argument: every line is a file
out="$(bash "$SCAN" --files "$(printf 'a.sh\nb.sh')" 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "newline-joined arg scans 2 files"
assert_eq "$(count "$out")" "2" "newline-joined arg finds 2 markers"
# (2e) newline list containing a name with a space: split on newlines only
out="$(bash "$SCAN" --files "$(printf 'a.sh\nmy file.sh\nb.sh')" 2>/dev/null)"
assert_eq "$(scanned "$out")" "3" "newline list with 'my file.sh' scans 3 files"
assert_eq "$(count "$out")" "3" "newline list with 'my file.sh' finds 3 markers"
# (2f) a real file whose name has a space, passed as one argument (mutation control:
# dropping the -f guard splits it and scans 0)
out="$(bash "$SCAN" --files "my file.sh" 2>/dev/null)"
assert_eq "$(scanned "$out")" "1" "real 'my file.sh' as one arg scans 1 file"
# (2g) CRLF line endings in a newline list
out="$(bash "$SCAN" --files "$(printf 'a.sh\r\nb.sh\r')" 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "CRLF newline list scans 2 files"
# (2h) a missing piece warns exactly once, naming the original argument
err="$(bash "$SCAN" --files "a.sh nope.sh" 2>&1 >/dev/null)"
assert_contains "$err" "argument 'a.sh nope.sh' was split" "split warning quotes the original argument"
assert_contains "$err" "piece 'nope.sh'" "split warning names the missing piece"
assert_eq "$(printf '%s\n' "$err" | grep -c 'nope.sh')" "1" "missing piece warned once"
# (2i) a directory argument is not warned about
mkdir adir
err="$(bash "$SCAN" --files adir a.sh 2>&1 >/dev/null)"
assert_eq "$err" "" "directory argument gives no warning"
ln -s adir dlink
err="$(bash "$SCAN" --files dlink a.sh 2>&1 >/dev/null)"
assert_eq "$err" "" "symlink-to-directory argument gives no warning"
# (2j) tab-separated joined argument
out="$(bash "$SCAN" --files $'a.sh\tb.sh' 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "tab-joined arg scans 2 files"
# (2k) a symlink to a regular file is scanned, not skipped as binary
ln -s real.sh rlink.sh
out="$(bash "$SCAN" --files rlink.sh 2>/dev/null)"
assert_eq "$(scanned "$out")" "1" "symlink to a regular file is scanned"
assert_eq "$(count "$out")" "1" "symlink to a regular file reports its marker"

# (3) marker length: 4 and 5 X are markers, 6+ is a mktemp template
printf 'a=1 # %s\n' "$X4" > x4.sh
printf 'a=1 # %s\n' "$X5" > x5.sh
printf 'a=mktemp /tmp/q.%s\n' "$X6" > x6.sh
for n in 4 5; do
  out="$(bash "$SCAN" --files "x$n.sh" 2>/dev/null)"
  assert_eq "$(count "$out")" "1" "$n X still a marker"
done
out="$(bash "$SCAN" --files x6.sh 2>/dev/null)"
assert_eq "$(count "$out")" "0" "6 X is a template, not a marker"

# (3b) 01M9AP11S8: a mktemp/mkdtemp template with 3-5 X is not a marker; a comment marker on such a line still is
printf 'run=$(mktemp -d "/tmp/mm-$s-%s")\n' "$X4" > mt4.sh
printf "const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cs.%s'));\n" "$X5" > mt5.js
printf 'f=$(mktemp /tmp/a%s)\n' "$X3" > mt3.sh
for f in mt4.sh mt5.js mt3.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "short mktemp template in $f is not a marker"
done
printf 'run=$(mktemp -d "/tmp/mm-%s") # %s fix later\n' "$X4" "$X3" > mtc.sh
out="$(bash "$SCAN" --files mtc.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "comment marker on a mktemp line is still a marker"
printf "f=\$(mktemp '%s')\n" "$X3" > mtq.sh
out="$(bash "$SCAN" --files mtq.sh 2>/dev/null)"
assert_eq "$(count "$out")" "0" "quoted bare mktemp template is not a marker"
printf "const d = fs.mkdtempSync('tmp.%s'); //%s fix later\n" "$X3" "$X3" > mtj.js
out="$(bash "$SCAN" --files mtj.js 2>/dev/null)"
assert_eq "$(count "$out")" "1" "line comment after a mkdtemp call keeps its marker"
# (3c) g2: comments, quoted ;, several calls, any predecessor, multi-line calls
printf '# mktemp %s fix later\n' "$X3" > c1.sh
printf "a=\$(mktemp '/tmp/a;b%s')\n" "$X3" > c2.sh
printf 'mktemp /tmp/a%s; mktemp /tmp/b%s\n' "$X3" "$X3" > c3.sh
printf 'mktemp "${prefix}%s"\n' "$X3" > c4.sh
printf "const d = fs.mkdtempSync(\n  'tmp.%s');\nconst e = 1; // %s fix later\n" "$X3" "$X3" > c5.js
for f in c2.sh c3.sh c4.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "template in $f is not a marker"
done
out="$(bash "$SCAN" --files c1.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "mktemp mentioned inside a comment does not hide its marker"
out="$(bash "$SCAN" --files c5.js 2>/dev/null)"
assert_eq "$(count "$out")" "1" "multi-line mkdtemp operand is not a marker; the later comment marker is"
assert_contains "$out" '"line":3' "the remaining finding keeps its original line number"
# (3d) g3: quoted substitution, continuation, comment boundaries, call position, masking, odd file names
printf 'tmp="$(mktemp /tmp/run.%s)"\n' "$X3" > d1.sh
printf 'd=$(mktemp -d \\\n  /tmp/run.%s)\n' "$X3" > d2.sh
printf 'mktemp /tmp//run.%s\n' "$X3" > d3.sh
printf 'mktemp /tmp/TO%s%s\n' DO "$X3" > d4.sh
for f in d1.sh d2.sh d3.sh d4.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "template in $f is not a marker"
done
printf "fs.mkdtempSync(/* %s fix later */ 'tmp.%s');\n" "$X3" "$X3" > d5.js
printf 'const mktempLabel = "%s";\n' "$X3" > d6.js
printf 'fs.mkdtemp(prefix, () => log("%s"));\n' "$X3" > d7.js
printf '# %s fix later\n' "$X3" > 'a=b.sh'
for f in d5.js d6.js d7.js a=b.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "1" "marker in $f is still reported"
done
# (3e) g4: comments keep markers, bare operands after options, multi-line with blank and comment lines
printf 'mktemp /tmp/a%s # fix-%s\n' "$X3" "$X3" > e1.sh
printf '# mktemp /tmp/a%s\n' "$X3" > e2.sh
for f in e1.sh e2.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "1" "comment marker in $f is still reported"
done
printf 'mktemp %s\n' "$X3" > e3.sh
printf "mktemp -d '%s'\n" "$X3" > e4.sh
printf "const d = fs.mkdtempSync(\n\n  // pick a prefix\n  'tmp.%s');\n" "$X3" > e5.js
for f in e3.sh e4.sh e5.js; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "template in $f is not a marker"
done
printf "const d = fs.mkdtempSync(\n  // %s pick a prefix\n  'tmp.%s');\n" "$X3" "$X3" > e6.js
out="$(bash "$SCAN" --files e6.js 2>/dev/null)"
assert_eq "$(count "$out")" "1" "comment line inside a multi-line call keeps its marker"
assert_contains "$out" '"line":2' "that marker keeps its original line number"
# (3f) g5: only the first operand is masked; any X run in it; quotes and comments around it
printf 'fs.mkdtemp(prefix, () => log("fix-%s"));\n' "$X3" > f1.js
printf "/*\n fs.mkdtemp('tmp.%s') %s later\n*/\n" "$X3" "$X3" > f2.js
for f in f1.js f2.js; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "1" "marker outside the template operand in $f is still reported"
done
printf "mktemp '/tmp/run+%s'\n" "$X3" > f3.sh
printf 'mktemp -d \\\n  %s\n' "$X3" > f4.sh
printf "mktemp '/tmp/a # b.%s'\n" "$X3" > f5.sh
printf "fs.mkdtempSync(/* prefix */ 'tmp.%s');\n" "$X3" > f6.js
for f in f3.sh f4.sh f5.sh f6.js; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "template operand in $f is not a marker"
done
printf '# %s fix later\n' "$X3" > cm.sh
out="$(bash "$SCAN" --files cm.sh 2>/dev/null)"
assert_eq "$(count "$out")" "1" "plain comment marker is still a marker"

# (4) BL-0159(1): a --files list with no existing regular file is a usage error, not a pass
bash "$SCAN" --files nope1.sh nope2.sh >/dev/null 2>&1; rc=$?
assert_eq "$rc" "2" "all --files pieces missing exits 2"
bash "$SCAN" --files "nope1.sh nope2.sh" >/dev/null 2>&1; rc=$?
assert_eq "$rc" "2" "all pieces of a joined arg missing exits 2"
bash "$SCAN" --files nope1.sh tmpl.sh >/dev/null 2>&1; rc=$?
assert_eq "$rc" "0" "one existing piece among missing ones still scans (exit 0)"
# (5) BL-0159(2): the scanner's own pattern lines and the gate doc's marker table are not findings
REAL_SCAN="$REPO_ROOT/scripts/completeness-scan.sh"
GATE_DOC="$REPO_ROOT/skills/quality-pipeline/references/completeness-gate.md"
out="$(bash "$SCAN" --files "$REAL_SCAN" 2>/dev/null)"
assert_eq "$(count "$out")" "0" "scanner script does not report its own pattern definitions"
out="$(bash "$SCAN" --files "$GATE_DOC" 2>/dev/null)"
assert_eq "$(count "$out")" "0" "gate doc marker table is not scanned as findings"
# (6) BL-0159(3): leading/trailing blanks in newline-list pieces are trimmed
out="$(bash "$SCAN" --files "$(printf '  a.sh\n\tb.sh  \n')" 2>/dev/null)"
assert_eq "$(scanned "$out")" "2" "padded newline-list pieces are trimmed and scanned"
err="$(bash "$SCAN" --files "$(printf '  a.sh\n  nope.sh')" 2>&1 >/dev/null)"
assert_contains "$err" "piece 'nope.sh'" "trimmed missing piece is reported without padding"

# (7) TEMP marker split (01M9KCTVCN0FCE0EF1EFTXF9NP): TEMP only counts in a comment
# context; SQL/shell code that merely contains TEMP is not a marker.
for f in tt1.sql tt2.sql tt3.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "0" "TEMP in code ($f) is not a marker"
done
for f in tt4.sh tt5.sh; do
  out="$(bash "$SCAN" --files "$f" 2>/dev/null)"
  assert_eq "$(count "$out")" "1" "comment TEMP in $f is a marker"
done

# (proto) an empty message is a finding unless the line above documents it as a no-argument request
printf 'syntax = "proto3";\nmessage Bare {}\n' > bare.proto
printf 'syntax = "proto3";\n// No fields: the read takes no arguments.\nmessage NoArgs {}\n' > noargs.proto
printf 'syntax = "proto3";\n// completeness: no-args\nmessage Marked {}\n' > marked.proto
printf 'syntax = "proto3";\n// No fields\n\nmessage Gap {}\n' > gap.proto
out="$(bash "$SCAN" --files bare.proto 2>/dev/null)"; assert_eq "$(count "$out")" "1" "bare empty message is proto_empty"
out="$(bash "$SCAN" --files noargs.proto 2>/dev/null)"; assert_eq "$(count "$out")" "0" "'No fields' comment directly above exempts"
out="$(bash "$SCAN" --files marked.proto 2>/dev/null)"; assert_eq "$(count "$out")" "0" "completeness: no-args marker exempts"
out="$(bash "$SCAN" --files gap.proto 2>/dev/null)"; assert_eq "$(count "$out")" "1" "comment not on the line directly above does not exempt"

# (empty_impl) 01MA0WRCX1SY0B3JQAT3CN0P64: a `return 0;` that merely closes a block with real
# content is a normal exit, not a stub. Positive: the fleet repro shape (try/finally then
# return 0;) is not reported. Negative: a function whose body is a single `return 0;` is still
# reported. Negative control: COMPLETENESS_SCAN pointed at a copy with the exemption removed
# must go red on the positive case (run separately in the lane, not in this suite).
printf 'switch (cmd) {\n  case "sync": {\n    try {\n      db.query(sql);\n    } catch {\n      return 1;\n    } finally {\n      db.close();\n    }\n    return 0;\n  }\n}\n' > ei_pos.ts
out="$(bash "$SCAN" --files ei_pos.ts 2>/dev/null)"
assert_eq "$(count "$out")" "0" "try/finally block with return 0; is not empty_impl"
printf 'function lone(): number {\n  return 0;\n}\n' > ei_neg.ts
out="$(bash "$SCAN" --files ei_neg.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "lone return 0; in function body is still empty_impl"
printf 'function empty(): {} {\n  return {};\n}\n' > ei_brace.ts
out="$(bash "$SCAN" --files ei_brace.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "return {} in function body is still empty_impl"
# A nested real return inside the block counts as content; the trailing return 0; is exempt.
printf 'function nested(): number {\n  if (ok) {\n    return 42;\n  }\n  return 0;\n}\n' > ei_nested.ts
out="$(bash "$SCAN" --files ei_nested.ts 2>/dev/null)"
assert_eq "$(count "$out")" "0" "nested real return makes trailing return 0; exempt"
# The exemption is specified only for a literal `return 0;`: a `return {};` that merely follows a
# block boundary with a prior real return in scope is still reported (it is not the exempt shape).
printf 'function brace(): number {\n  if (ok) {\n    return 1;\n  }\n  return {};\n}\n' > ei_brace_nested.ts
out="$(bash "$SCAN" --files ei_brace_nested.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "return {}; after a nested real return is still empty_impl (exemption is return 0; only)"
# Same-block rule (01MA0WRCX1SY0B3JQAT3CN0P64 round 2): a try block whose body holds real work
# (const, if/throw, a loop, a call) before the trailing `return 0;` is exempt even though the
# line above the return is not a block boundary. Negative: a function body whose only statement
# is `return 0;` is still reported.
printf 'function runJob(): number {\n  try {\n    const db = openDb();\n    if (!db) throw new Error("no db");\n    for (const row of rows) {\n      process(row);\n    }\n    console.log("done");\n    return 0;\n  } catch {\n    return 1;\n  }\n}\n' > ei_trywork.ts
out="$(bash "$SCAN" --files ei_trywork.ts 2>/dev/null)"
assert_eq "$(count "$out")" "0" "try block with real work before return 0; is not empty_impl"
printf 'function lone(): number {\n  return 0;\n}\n' > ei_lone2.ts
out="$(bash "$SCAN" --files ei_lone2.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "function body of only return 0; is still empty_impl"
# 01MA0WRCX1SY0B3JQAT3CN0P64 round 3: statement presence is per block, not one scalar for the
# file — a preceding statement in an outer or sibling block must not exempt a nested lone
# `return 0;`, and a bare closing brace (an empty block) is not a statement.
printf 'class C {\n  first() {\n    db.query(sql);\n  }\n  second() {\n    return 0;\n  }\n}\n' > ei_sibling.ts
out="$(bash "$SCAN" --files ei_sibling.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "work in a sibling method does not exempt a later lone return 0; (per-depth flags)"
printf 'function eblk(): number {\n  if (ok) { }\n  return 0;\n}\n' > ei_emptyblock.ts
out="$(bash "$SCAN" --files ei_emptyblock.ts 2>/dev/null)"
assert_eq "$(count "$out")" "1" "an empty inline block before return 0; is not a preceding statement"

finalize_test
