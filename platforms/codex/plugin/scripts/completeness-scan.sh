#!/usr/bin/env bash
# completeness-scan.sh — anti-stub regex scan for quality-pipeline's
# completeness gate. Emits JSON matching the schema in
# skills/quality-pipeline/references/completeness-gate.md.
#
# Usage:
#   scripts/completeness-scan.sh                 # scan staged diff (default)
#   scripts/completeness-scan.sh --all           # scan all tracked files
#   scripts/completeness-scan.sh --range A..B    # scan files changed in commit range
#   scripts/completeness-scan.sh --files f1 f2   # explicit file list
#     A single joined argument is split automatically; if it holds a newline it
#     splits on newlines only (names with spaces survive), CRLF loses the \r;
#     warnings go to stderr; directories give no warning.
#
# Exit codes:
#   0  clean (no new findings; pre-existing findings still allowed)
#   1  has new findings — gate fails. "New" = uncommitted (staged/working-tree)
#      OR, in --range mode, committed WITHIN the range (introduced after the base).
#   2  usage / internal error (incl. --files naming no existing regular file)
#
# Output: JSON to stdout. Use `jq` to consume.

set -euo pipefail

MODE="staged"
FILES=()
declare -A SPLIT_FROM=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --all)    MODE="all"; shift ;;
    --range)  MODE="range"; RANGE="$2"; shift 2 ;;
    --files)  MODE="files"; shift
              while [[ $# -gt 0 && "$1" != --* ]]; do
                # One argument holding a joined list ("f1 f2", or one file per line) is
                # not a file; split it instead of silently scanning 0 files (clean:true).
                # A newline-bearing argument splits on newlines only, so names with
                # spaces survive; otherwise it splits on whitespace.
                if [[ ! -f "$1" && "$1" =~ [[:space:]] ]]; then
                  if [[ "$1" == *$'\n'* ]]; then
                    IFS=$'\n' read -r -d '' -a _split <<< "$1" || true
                  else
                    read -r -d '' -a _split <<< "$1" || true
                  fi
                  for _p in "${_split[@]}"; do
                    _p="${_p%$'\r'}"
                    # Trim blanks around the piece unless the untrimmed name is a real file.
                    if [[ ! -e "$_p" ]]; then
                      _p="${_p#"${_p%%[![:space:]]*}"}"
                      _p="${_p%"${_p##*[![:space:]]}"}"
                    fi
                    [[ -n "$_p" ]] || continue
                    SPLIT_FROM["$_p"]="$1"
                    FILES+=("$_p")
                  done
                else
                  FILES+=("$1")
                fi
                shift
              done ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

case "$MODE" in
  staged)
    mapfile -t FILES < <(git diff --cached --name-only --diff-filter=ACMR 2>/dev/null || true) ;;
  range)
    mapfile -t FILES < <(git diff --name-only --diff-filter=ACMR "$RANGE" 2>/dev/null || true) ;;
  all)
    mapfile -t FILES < <(git ls-files) ;;
  files) : ;;
esac

# In range mode, resolve the range BASE so classify_new can tell a stub that was
# COMMITTED within the range (new — must fail the gate) from one that already
# existed at the base (pre-existing — allowed). Without this, a committed stub
# blames to a real SHA (not the 0000 working-tree sha) and was silently passed.
RANGE_BASE=""
if [[ "$MODE" == "range" ]]; then
  if [[ "$RANGE" == *...* ]]; then
    a="${RANGE%%...*}"; b="${RANGE##*...}"
    RANGE_BASE="$(git merge-base "${a:-HEAD}" "${b:-HEAD}" 2>/dev/null || printf '%s' "${a:-HEAD}")"
  elif [[ "$RANGE" == *..* ]]; then
    RANGE_BASE="${RANGE%%..*}"
  fi
fi

# Filter: skip binaries, lockfiles, build artefacts, the scan itself, doc-only paths
is_scannable() {
  local f="$1"
  [[ -f "$f" ]] || return 1
  # binary check via git attributes / file(1) where available
  case "$f" in
    *.png|*.jpg|*.jpeg|*.gif|*.ico|*.pdf|*.zip|*.tar*|*.gz|*.so|*.dylib|*.dll|*.exe|*.bin|*.wasm) return 1 ;;
    *.lock|*lockb|package-lock.json|yarn.lock|Cargo.lock|go.sum|Pipfile.lock|poetry.lock) return 1 ;;
    */references/completeness-gate.md) return 1 ;;  # documents the markers literally
    */node_modules/*|*/dist/*|*/build/*|*/.git/*|*/vendor/*|*/target/*) return 1 ;;
  esac
  # heuristic: if file(1) says binary, skip
  if command -v file >/dev/null 2>&1; then
    case "$(file -L -b --mime-encoding "$f" 2>/dev/null)" in
      binary) return 1 ;;
    esac
  fi
  return 0
}

# Pattern definitions (POSIX ERE)
# Three to five X in a row is a marker; six or more is a mktemp template, not a marker.
# Built from pieces so this definition line never matches its own scan.
PAT_MARKER='(TO''DO|FIX''ME|HA''CK)\b|(^|[^X])X{3,5}\b'
# 01M9KCTVCN0FCE0EF1EFTXF9NP: the T-E-M-P word counts as a marker only right after a comment
# opener (see PAT_TEMP_MARKER below). Code such as SQL CREATE TEMP TRIGGER / CREATE TEMP TABLE
# or a shell TEMP="$X" is not a leftover marker. Same grep path as PAT_MARKER, so both share
# the line-level output and counting; the literal is split into pieces so this definition never
# matches its own scan (not even this comment line).
PAT_TEMP_MARKER='(//|#|--|/\*)[[:space:]]*(TE''MP)\b'
# 01M9AP11S8: a temp-file template is not a marker. strip_templates prints the file line for line
# with X runs (three or more) masked to lowercase inside the FIRST OPERAND of a temp-file call, and
# nowhere else (masking, not deleting, so no word boundary is invented). A small state machine over
# the whole file: it tracks quotes and comments (JS/TS family: // and /* */ across lines; other
# files: # at line start or after a blank), recognises a call in code position (mktemp / mkdtemp /
# mkstemp, optional Sync, then a blank, a paren or end of line, also inside "$( )" and backticks),
# skips blanks, the opening paren, options (-d), block comments, continuation backslashes, and blank
# or comment-only lines, then treats the next token as the operand up to its end (an unquoted blank,
# ; | & , or the closing paren at its own depth). Comment text is copied unchanged, so a comment keeps
# every marker.
# Known limits (PM ruling 01M9AQ41X7, 01M9AP11S8): this is a line-level heuristic, not a shell or JS
# parser. Contrived forms can still be marked or missed: `;#` comments, `//` comments in C-family
# files, `mktemp --` / `mktemp -p DIR`, escaped blanks or `base + '...'` concatenation in the operand,
# `echo mktemp ...`, unquoted or nested backticks, and `/*` inside a JS string. None occurs in the repo
# or fleet; the cost is at most one extra or missing advisory marker.
strip_templates() {
  local lang=sh
  case "$1" in *.js|*.mjs|*.cjs|*.ts|*.tsx|*.jsx) lang=js ;; esac
  awk -v lang="$lang" '
  function iskw(s, i,   pre, r) {
    pre = i > 1 ? substr(s, i - 1, 1) : ""
    if (pre ~ /[A-Za-z0-9_$.]/ && pre != ".") return 0
    r = substr(s, i)
    if (!match(r, /^mk(s|d)?temp(Sync)?/)) return 0
    nx = substr(r, RLENGTH + 1, 1)
    return (nx == "" || nx == " " || nx == "\t" || nx == "(") ? RLENGTH : 0
  }
  {
    line = $0; n = length(line); out = ""; i = 1; code_seen = 0
    while (i <= n) {
      c = substr(line, i, 1); c2 = substr(line, i, 2)
      if (inblock) {
        if (c2 == "*/") { out = out c2; i += 2; inblock = 0; continue }
        out = out c; i++; continue
      }
      inquote = (mode == 2) ? (opq != "") : (q != "" && q != "\"")
      if (!inquote && !(mode == 2 && opq != "")) {
        if (lang == "js" && c2 == "/*") { inblock = 1; out = out c2; i += 2; continue }
        if (lang == "js" && c2 == "//" && q == "") { out = out substr(line, i); break }
        if (lang != "js" && c == "#" && q == "" && (i == 1 || substr(line, i - 1, 1) ~ /[ \t]/)) { out = out substr(line, i); break }
      }
      if (c != " " && c != "\t") code_seen = 1
      if (mode == 0) {
        if (q != "") {
          if (c == "\\" ) { out = out substr(line, i, 2); i += 2; continue }
          if (c == q) { q = ""; out = out c; i++; continue }
          if (q == "\"" && (c2 == "$(" || c == "`")) { k = (c == "`") ? 1 : 2; out = out substr(line, i, k); i += k
            while (substr(line, i, 1) == " ") { out = out " "; i++ }
            if ((L = iskw(line, i))) { out = out substr(line, i, L); i += L; mode = 1; pdepth = 0 }
            continue }
          out = out c; i++; continue
        }
        if (c == "\047" || c == "\"" || c == "`") { q = c; out = out c; i++; continue }
        if ((L = iskw(line, i))) { out = out substr(line, i, L); i += L; mode = 1; pdepth = 0; continue }
        out = out c; i++; continue
      }
      if (mode == 1) {
        if (c == " " || c == "\t" || c == "\\") { out = out c; i++; continue }
        if (c == "(" && pdepth == 0) { pdepth = 1; out = out c; i++; continue }
        if (c == "-" && match(substr(line, i), /^-[A-Za-z]+[ \t]/)) { out = out substr(line, i, RLENGTH); i += RLENGTH; continue }
        mode = 2; opq = ""; opdepth = 0
      }
      # mode 2: inside the first operand
      if (opq != "") {
        if (c == "\\") { out = out substr(line, i, 2); i += 2; continue }
        if (c == opq) { opq = ""; out = out c; i++; continue }
      } else {
        if (c == "\047" || c == "\"" || c == "`") { opq = c; out = out c; i++; continue }
        if (c == "(") { opdepth++; out = out c; i++; continue }
        if (opdepth > 0 && c == ")") { opdepth--; out = out c; i++; continue }
        if (opdepth == 0 && (c == ")" || c == "," || c == ";" || c == "|" || c == "&" || c == " " || c == "\t")) { mode = 0; continue }
      }
      if (c == "X" && match(substr(line, i), /^X+/) && RLENGTH >= 3) { m = substr(line, i, RLENGTH); gsub(/X/, "x", m); out = out m; i += RLENGTH; continue }
      out = out c; i++
    }
    # End of line: an awaited operand survives a continuation backslash, an open call paren, or a
    # line with no code (blank or comment only); an operand survives an open quote or paren.
    if (mode == 1 && code_seen && !(pdepth > 0 || line ~ /\\[ \t]*$/)) mode = 0
    if (mode == 2 && opq == "" && opdepth == 0 && line !~ /\\[ \t]*$/) mode = 0
    if (lang != "js" && mode == 0) q = ""
    print out
  }' < "$1"
}

# 01MA0WRCX1SY0B3JQAT3CN0P64: a `return 0;` that merely closes a block which already did real
# work is a normal exit, not a stub (fleet 01MA0WNSRZ: hub/src/cli.ts shapes were flagged). Exempt
# when the ENCLOSING BLOCK holds any preceding statement — const, if/throw, a loop, a call, or a
# real `return <token>;` (never the stubs `return 0;` / `return {};`) — so a try block of
# `const…; if(…) throw…; for(…){…} console.log(…); return 0;` with a `catch { return 1; }` is
# exempt regardless of what the line right above ends with. A function body whose only statement
# is `return 0;` (or `return {};`, which PAT_EMPTY_IMPL also matches but this path never exempts)
# is still reported. Statement presence is tracked per brace depth, not as one scalar: entering
# `{` zeroes the new block's flag, and a closing `}` carries the closed block's flag into its
# parent (a block that held statements is itself a statement; an empty one carries nothing out)
# and discards the closed depth — so a statement in an outer scope or a prior sibling block
# cannot leak in: a second method of a class, a nested callback after outer work, or a
# `catch { return 0; }` after a non-empty `try` are each judged by their own block. A bare
# closing brace (`}`/`};`) and a line that ends by closing an inline empty block
# (`if (ok) { }`) are not statements. The exemption needs depth > 0, so a statement at brace
# depth 0 (script top level) is not exemption context. Braces are counted only in code:
# comment-only lines, blanks, and // or # trailing comments are ignored; braces inside
# strings/regex could shift the count (line-level heuristic, none occurs in the repo or fleet).
# The file is read via stdin redirection, not as a positional awk operand: a name holding `=`
# would otherwise be parsed as an awk variable assignment (draining the grep pipe to EOF and
# exiting 0), and a leading `-` as an option. A bare `END { exit 1 }` cannot be used — awk runs
# END even after a main-body `exit 0`, which would flip a legitimate exemption back to
# non-exempt — so a found-flag makes EOF fail closed (report) without touching the verdict once
# the target line was reached.
is_exempt_empty_return() {
  local file="$1" ln="$2"
  awk -v target="$ln" '
    function trim(s) { gsub(/^[[:space:]]+/, "", s); gsub(/[[:space:]]+$/, "", s); return s }
    BEGIN { depth = 0; found = 0 }
    {
      line = $0
      if (line ~ /^[[:space:]]*(\/\/|\/\*|\*|#|--)/) next   # comment-only
      if (line ~ /^[[:space:]]*$/) next                     # blank
      # strip a trailing // or # comment, then take the code part only
      code = line
      sub(/\/\/.*$/, "", code)
      sub(/#.*$/, "", code)
      if (code ~ /^[[:space:]]*$/) next                     # blank after comment strip
      stripped = trim(code)
      if (NR == target) {
        found = 1
        # The exemption is specified only for a literal `return 0;`; PAT_EMPTY_IMPL also matches
        # `return {};`, which must never be exempted by this path.
        if (stripped !~ /^return[[:space:]]+0[[:space:]]*;$/) exit 1
        # Same-block rule: a preceding statement in THIS block (the flag of the current
        # depth) exempts; a statement in an outer or a sibling block does not reach it.
        exit (has_stmt[depth] && depth > 0) ? 0 : 1
      }
      n = split(code, ch, "")
      for (i = 1; i <= n; i++) {
        if (ch[i] == "{") { depth++; has_stmt[depth] = 0 }
        else if (ch[i] == "}") {
          if (depth >= 1) {
            # A closed block that held statements is itself a statement for its parent; one that
            # closed empty carries nothing out. The closed flag is discarded, so a statement in
            # an outer or a prior sibling block never leaks into a later block.
            if (depth > 1 && has_stmt[depth]) has_stmt[depth - 1] = 1
            has_stmt[depth] = 0
            depth--
          }
        }
      }
      # Mark this block when the line holds real work in it. A real non-stub `return <token>;`
      # (never `return 0;` or `return {};`) marks its own block, so a nested real return still
      # exempts a trailing `return 0;` in the parent. Any other statement that is not a return,
      # not a block header, and not a line that opens a block (`{` last) or one that ends by
      # closing a block (a bare `}`/`};`, or an inline block such as `if (ok) { }` whose empty
      # body did no work) marks it. Function/class header lines are not statements: the opening
      # brace of `function f(): number {` lands on the header line, and a `def f():` header
      # opens its block on the next line.
      mark = 0
      if (stripped ~ /^return[[:space:]]+[^;{}]+;[[:space:]]*$/ &&
          stripped !~ /^return[[:space:]]+0[[:space:]]*;/ &&
          stripped !~ /^return[[:space:]]+\{\}[[:space:]]*;/) mark = 1
      if (mark == 0 &&
          stripped !~ /^return([[:space:]]|\(|;)/ &&
          stripped !~ /\}[[:space:]]*;?$/ &&
          stripped !~ /^(export[[:space:]]+)?(default[[:space:]]+)?(async[[:space:]]+)?(function|class|interface|type|enum|namespace|module|declare)([[:space:]]|$)/ &&
          stripped !~ /\{$/) mark = 1
      if (mark == 1 && depth > 0) has_stmt[depth] = 1
    }
    END { if (!found) exit 1 }
  ' < "$file"
}

PAT_EMPTY_IMPL='^[[:space:]]*return[[:space:]]+(\{\}|0)[[:space:]]*;[[:space:]]*$'
PAT_DISABLED_TEST='(\bDISABLED_[A-Za-z0-9_]+|GTEST_SKIP\(\)|^[[:space:]]*//[[:space:]]*TEST[[:space:]]*\()'
PAT_PLACEHOLDER_ASSERT='EXPECT_TRUE\([[:space:]]*true[[:space:]]*\)|assert\([[:space:]]*True[[:space:]]*\)'
PAT_PROTO_EMPTY='message[[:space:]]+[A-Za-z0-9_]+[[:space:]]*\{[[:space:]]*\}'

# classify_new(file, line) → "true" | "false"
# A finding is "new" if HEAD's git blame for that line doesn't exist OR points
# at a not-yet-committed change (uncommitted = blame returns the "0000…" sha
# OR the line is outside HEAD's file extent).
classify_new() {
  local file="$1" line="$2"
  # If the file isn't tracked at HEAD, every line is new.
  if ! git cat-file -e "HEAD:$file" 2>/dev/null; then
    echo "true"; return
  fi
  # Use git blame with --porcelain on the working-tree file (no -- HEAD) so
  # uncommitted lines come back as "0000000000000000000000000000000000000000".
  local sha
  sha="$(git blame --porcelain -L "${line},${line}" -- "$file" 2>/dev/null | head -1 | awk '{print $1}' || true)"
  if [[ -z "$sha" || "$sha" =~ ^0+$ ]]; then echo "true"; return; fi
  # Range mode: a committed line is "new" if it was introduced WITHIN the range —
  # i.e. its blamed commit is NOT an ancestor of the range base. (is-ancestor exit:
  # 0 = ancestor → pre-existing; non-0/error → introduced-in-range or unresolvable →
  # treat as new, fail-closed toward flagging.)
  if [[ -n "$RANGE_BASE" ]]; then
    if git merge-base --is-ancestor "$sha" "$RANGE_BASE" 2>/dev/null; then
      echo "false"
    else
      echo "true"
    fi
    return
  fi
  echo "false"
}

emit_finding() {
  # $1 file, $2 line, $3 type, $4 text
  local file="$1" line="$2" type="$3" text="$4" is_new
  is_new="$(classify_new "$file" "$line")"
  # JSON-escape text (basic: backslash + double-quote + control chars)
  local esc
  esc="$(printf '%s' "$text" \
    | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g' -e 's/\r//g' \
    | awk 'NR>1{printf "\\n"} {printf "%s", $0}')"
  printf '    {"file":"%s","line":%s,"type":"%s","text":"%s","isNew":%s}\n' \
    "$file" "$line" "$type" "$esc" "$is_new"
}

# Scan one file; print one JSON line per finding (the caller wraps them in an array).
scan_file() {
  local file="$1"
  # marker
  # Matched on the template-stripped copy; the finding carries the original line.
  local -a orig=()
  mapfile -t orig < "$file" 2>/dev/null || true
  strip_templates "$file" 2>/dev/null | grep -nE "$PAT_MARKER" 2>/dev/null | while IFS=: read -r ln _; do
    rest="${orig[ln - 1]}"
    emit_finding "$file" "$ln" "marker" "${rest#"${rest%%[![:space:]]*}"}"
  done
  # comment-context TEMP (PAT_TEMP_MARKER): same template-stripped copy, same output shape
  # and counting as the marker rule above — two grep paths, one finding type.
  strip_templates "$file" 2>/dev/null | grep -nE "$PAT_TEMP_MARKER" 2>/dev/null | while IFS=: read -r ln _; do
    rest="${orig[ln - 1]}"
    emit_finding "$file" "$ln" "marker" "${rest#"${rest%%[![:space:]]*}"}"
  done
  # empty_impl
  grep -nE "$PAT_EMPTY_IMPL" -- "$file" 2>/dev/null | while IFS=: read -r ln rest; do
    # 01MA0WRCX1SY0B3JQAT3CN0P64: a `return 0;` that merely closes a block with real content
    # is a normal exit, not a stub — skip it (is_exempt_empty_return defines the shape).
    if is_exempt_empty_return "$file" "$ln"; then continue; fi
    emit_finding "$file" "$ln" "empty_impl" "${rest#"${rest%%[![:space:]]*}"}"
  done
  # disabled_test
  grep -nE "$PAT_DISABLED_TEST" -- "$file" 2>/dev/null | while IFS=: read -r ln rest; do
    emit_finding "$file" "$ln" "disabled_test" "${rest#"${rest%%[![:space:]]*}"}"
  done
  # placeholder_assert
  grep -nE "$PAT_PLACEHOLDER_ASSERT" -- "$file" 2>/dev/null | while IFS=: read -r ln rest; do
    emit_finding "$file" "$ln" "placeholder_assert" "${rest#"${rest%%[![:space:]]*}"}"
  done
  # proto_empty_message (only .proto files)
  case "$file" in
    *.proto)
      grep -nE "$PAT_PROTO_EMPTY" -- "$file" 2>/dev/null | while IFS=: read -r ln rest; do
        # A no-argument request message is empty by design. It is exempt only when the line right
        # above is a comment saying so: "No fields" or the marker "completeness: no-args".
        if [ "$ln" -gt 1 ] && sed -n "$((ln - 1))p" -- "$file" | grep -qE '^[[:space:]]*//.*(No fields|completeness: no-args)'; then
          continue
        fi
        emit_finding "$file" "$ln" "proto_empty" "${rest#"${rest%%[![:space:]]*}"}"
      done
      ;;
  esac
}

# Walk files, accumulate findings to a tmp file, then assemble JSON.
TMPF="$(mktemp -t completeness-scan.XXXXXX)"
trap 'rm -f "$TMPF"' EXIT

scanned=0
existing=0
for f in "${FILES[@]:-}"; do
  [[ -n "$f" ]] || continue
  if [[ ! -e "$f" || ( ! -d "$f" && ! -f "$f" ) ]]; then
    if [[ -n "${SPLIT_FROM[$f]:-}" ]]; then
      echo "completeness-scan: argument '${SPLIT_FROM[$f]}' was split; piece '$f' is not a regular file" >&2
    else
      echo "completeness-scan: skipping '$f' (not a regular file)" >&2
    fi
  fi
  [[ -f "$f" ]] && existing=$((existing + 1))
  if ! is_scannable "$f"; then continue; fi
  scanned=$((scanned + 1))
  scan_file "$f" >> "$TMPF" || true
done

# An explicit --files list with no existing regular file is a usage error (a typo must
# not pass the gate as clean with zero files scanned).
if [[ "$MODE" == "files" && "$existing" -eq 0 ]]; then
  echo "completeness-scan: --files named no existing regular file; nothing to scan" >&2
  exit 2
fi

# Build JSON
total="$(wc -l < "$TMPF" | tr -d ' ')"
total="${total:-0}"

new_count=0
pre_count=0
declare -A by_type

if [[ "$total" -gt 0 ]]; then
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    # crude key extraction
    is_new="$(echo "$line" | sed -n 's/.*"isNew":\(true\|false\).*/\1/p')"
    typ="$(echo "$line" | sed -n 's/.*"type":"\([^"]*\)".*/\1/p')"
    [[ "$is_new" == "true" ]] && new_count=$((new_count+1)) || pre_count=$((pre_count+1))
    by_type["$typ"]=$(( ${by_type["$typ"]:-0} + 1 ))
  done < "$TMPF"
fi

clean="true"
[[ "$new_count" -gt 0 ]] && clean="false"

# Assemble by_type JSON
by_type_json="{"
first=1
for k in "${!by_type[@]}"; do
  [[ $first -eq 1 ]] && first=0 || by_type_json+=","
  by_type_json+="\"$k\":${by_type[$k]}"
done
by_type_json+="}"

# Assemble findings array (strip trailing comma after last item)
findings_block=""
if [[ "$total" -gt 0 ]]; then
  findings_block="$(awk 'NR>1{print prev","} {prev=$0} END{if(NR>0)print prev}' "$TMPF")"
fi

printf '{\n'
printf '  "clean": %s,\n' "$clean"
printf '  "scannedFiles": %d,\n' "$scanned"
printf '  "findings": [\n'
[[ -n "$findings_block" ]] && printf '%s\n' "$findings_block"
printf '  ],\n'
printf '  "summary": { "total": %d, "new": %d, "preExisting": %d, "byType": %s }\n' \
  "$total" "$new_count" "$pre_count" "$by_type_json"
printf '}\n'

# Exit code reflects gate verdict
[[ "$new_count" -gt 0 ]] && exit 1 || exit 0
