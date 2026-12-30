#!/usr/bin/env bash
# agents/*.md omit the user/project/local CLAUDE.md (omitClaudeMd: true) and carry the
# hard-boundary ("## 硬邊界") section inline in the body, because omitting CLAUDE.md means
# those boundaries must live in the definition itself. Every agents/*.md WITH frontmatter
# must carry both, with an exact `omitClaudeMd: true` line and at least five `- ` bullets
# under the hard-boundary heading. Only AGENTS.md, CLAUDE.md and README.md may lack
# frontmatter and be skipped; any other agents/*.md without frontmatter fails.
#
# Negative controls (a deliberately broken case that must be blocked, shown red before
# green): a fabricated definition missing omitClaudeMd, one missing the 硬邊界
# section, one with a commented-out omitClaudeMd, one with an empty 硬邊界 section
# followed by a `###` subheading with five bullets, one with an empty 硬邊界
# section followed by a bare `##` line with five bullets, and one missing the opening `---`,
# must all be rejected; a complete definition, and one whose 硬邊界 section
# holds a seven-`#` line before five bullets, must be accepted.
. "$(dirname "$0")/lib.sh"

# check_agent_file <path>
#   exit 0 = frontmatter carries an exact `omitClaudeMd: true` line AND the body has
#           an exact `## 硬邊界` heading with at least five `- ` bullets before the
#           next heading of any level (one to six `#` followed by whitespace
#           or end of line)
#   exit 1 = rejected (reason on stderr) — or the file is missing / unclosed frontmatter,
#           or a non-allowlisted file has no frontmatter
#   exit 2 = skipped (AGENTS.md / CLAUDE.md / README.md with no frontmatter)
check_agent_file() {
  local f="$1" line1 closer fm body base hard_count
  [ -f "$f" ] || { echo "not a file: $f" >&2; return 1; }
  base="$(basename "$f")"
  line1="$(sed -n '1p' "$f")"
  if [ "$line1" != "---" ]; then
    case "$base" in
      AGENTS.md|CLAUDE.md|README.md) return 2 ;;   # allowlisted: no frontmatter, skipped
      *) echo "$f: definition lacks frontmatter (opening '---')" >&2; return 1 ;;
    esac
  fi
  closer="$(awk 'NR>1 && /^---$/{print NR; exit}' "$f")"
  if [ -z "$closer" ]; then
    echo "$f: frontmatter opened but never closed" >&2; return 1
  fi
  fm="$(sed -n "2,$((closer - 1))p" "$f")"
  if ! printf '%s\n' "$fm" | grep -qx 'omitClaudeMd: true'; then
    echo "$f: frontmatter lacks an exact 'omitClaudeMd: true' line" >&2; return 1
  fi
  body="$(sed -n "$((closer + 1)),\$p" "$f")"
  hard_count="$(printf '%s\n' "$body" | awk '
    in_section && /^(#|##|###|####|#####|######)([ \t]|$)/ { exit }
    $0 == "## 硬邊界" { in_section = 1; next }
    in_section && /^- / { count++ }
    END { print count + 0 }')"
  if [ "$hard_count" -lt 5 ]; then
    echo "$f: '## 硬邊界' section has $hard_count '- ' bullet(s), need at least 5" >&2; return 1
  fi
  return 0
}

checked=0
skipped=0
for f in "$REPO_ROOT"/agents/*.md; do
  [ -f "$f" ] || continue
  # fleet-release only: foreman-slim runs under the repo CLAUDE.md on purpose (it follows its
  # test/commit rules), so the omitClaudeMd shape does not apply to it.
  [ "$(basename "$f")" = "foreman-slim.md" ] && continue
  err="$(check_agent_file "$f" 2>&1)"
  rc=$?
  case "$rc" in
    0) checked=$((checked + 1)) ;;
    2) skipped=$((skipped + 1)) ;;
    *) fail "agent-slim: $err" ;;
  esac
done
assert_neq "$checked" 0 "at least one frontmattered agents/*.md was checked"

# Positive control: a complete definition (omitClaudeMd + 硬邊界) is accepted.
cat > "$TEST_TMP/fake-good.md" <<'EOF'
---
name: fake-good
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake Good

## 硬邊界
- 不讀、不印、不寫憑證。
- 不做不可復原的刪除或覆蓋。
- 不 force-push、不改寫共用分支歷史。
- 測試不碰正式環境。
- 只改交代清楚的地方。

Body.
EOF
check_agent_file "$TEST_TMP/fake-good.md" >/dev/null 2>&1
assert_eq "$?" 0 "positive control: a complete definition is accepted"

# Negative control 1: frontmatter present but omitClaudeMd missing -> must be rejected.
cat > "$TEST_TMP/fake-no-omit.md" <<'EOF'
---
name: fake-no-omit
description: control agent
tools: Read
---

# Fake No Omit

## 硬邊界
- 不讀、不印、不寫憑證。
EOF
check_agent_file "$TEST_TMP/fake-no-omit.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: a definition missing omitClaudeMd: true is rejected (check goes red)"

# Negative control 2: omitClaudeMd present but the 硬邊界 section missing -> must be rejected.
cat > "$TEST_TMP/fake-no-hard.md" <<'EOF'
---
name: fake-no-hard
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake No Hard

Body without the hard-boundary section.
EOF
check_agent_file "$TEST_TMP/fake-no-hard.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: a definition missing the 硬邊界 section is rejected (check goes red)"

# Negative control 3: omitClaudeMd only present as a comment -> must be rejected.
cat > "$TEST_TMP/fake-commented-omit.md" <<'EOF'
---
name: fake-commented-omit
description: control agent
tools: Read
# omitClaudeMd: true
---

# Fake Commented Omit

## 硬邊界
- 不讀、不印、不寫憑證。
- 不做不可復原的刪除或覆蓋。
- 不 force-push、不改寫共用分支歷史。
- 測試不碰正式環境。
- 只改交代清楚的地方。
EOF
check_agent_file "$TEST_TMP/fake-commented-omit.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: a commented-out omitClaudeMd is rejected (check goes red)"

# Negative control 4: 硬邊界 heading present but with fewer than five `- ` bullets
# before the next heading -> must be rejected.
cat > "$TEST_TMP/fake-empty-hard.md" <<'EOF'
---
name: fake-empty-hard
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake Empty Hard

## 硬邊界

## Next

- 不在硬邊界段落內的條列不算數。
EOF
check_agent_file "$TEST_TMP/fake-empty-hard.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: an empty 硬邊界 section is rejected (check goes red)"

# Negative control 6: an empty 硬邊界 section followed by a `###` subheading
# with five `- ` bullets -> must be rejected; a `###` heading also ends the
# section, so the bullets under it do not count.
cat > "$TEST_TMP/fake-empty-hard-subheading.md" <<'EOF'
---
name: fake-empty-hard-subheading
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake Empty Hard Subheading

## 硬邊界

### Other

- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
EOF
check_agent_file "$TEST_TMP/fake-empty-hard-subheading.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: an empty 硬邊界 section before a '###' subheading with five bullets is rejected (check goes red)"

# Negative control 7: an empty 硬邊界 section followed by a lone `##` line
# (no text after the hashes) with five `- ` bullets -> must be rejected; a
# bare `##` is still a heading and ends the section.
cat > "$TEST_TMP/fake-empty-hard-bare-heading.md" <<'EOF'
---
name: fake-empty-hard-bare-heading
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake Empty Hard Bare Heading

## 硬邊界

##

- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
- 不在硬邊界段落內的條列不算數。
EOF
check_agent_file "$TEST_TMP/fake-empty-hard-bare-heading.md" >/dev/null 2>&1
assert_neq "$?" 0 "negative control: an empty 硬邊界 section before a bare '##' heading with five bullets is rejected (check goes red)"

# Positive control: a line starting with seven `#` is not a Markdown
# heading (headings are one to six `#`), so it does not end the 硬邊界
# section; the five `- ` bullets after it still count.
cat > "$TEST_TMP/fake-seven-hash.md" <<'EOF'
---
name: fake-seven-hash
description: control agent
tools: Read
omitClaudeMd: true
---

# Fake Seven Hash

## 硬邊界

####### 七個井字號不是標題

- 不讀、不印、不寫憑證。
- 不做不可復原的刪除或覆蓋。
- 不 force-push、不改寫共用分支歷史。
- 測試不碰正式環境。
- 只改交代清楚的地方。
EOF
check_agent_file "$TEST_TMP/fake-seven-hash.md" >/dev/null 2>&1
assert_eq "$?" 0 "positive control: a seven-# line inside 硬邊界 does not end the section; five bullets after it are accepted"

# Negative control 5: a definition file missing the opening `---` -> must be
# rejected, not skipped as frontmatter-less.
cat > "$TEST_TMP/fake-no-open.md" <<'EOF'
name: fake-no-open
description: control agent
tools: Read
omitClaudeMd: true

# Fake No Open

## 硬邊界
- 不讀、不印、不寫憑證。
- 不做不可復原的刪除或覆蓋。
- 不 force-push、不改寫共用分支歷史。
- 測試不碰正式環境。
- 只改交代清楚的地方。
EOF
check_agent_file "$TEST_TMP/fake-no-open.md" >/dev/null 2>&1
assert_eq "$?" 1 "negative control: a definition missing the opening '---' is rejected, not skipped"

# An allowlisted doc with no frontmatter is skipped, not failed.
printf '# No Frontmatter\n\nJust a doc.\n' > "$TEST_TMP/AGENTS.md"
check_agent_file "$TEST_TMP/AGENTS.md" >/dev/null 2>&1
assert_eq "$?" 2 "allowlisted no-frontmatter file is skipped (exit 2), not failed"

echo "agent-slim: $checked checked, $skipped skipped (no-frontmatter)"
finalize_test
