#!/usr/bin/env bash
# agents/*.md omit the user/project/local CLAUDE.md (omitClaudeMd: true) and carry the
# hard-boundary ("## 硬邊界") section inline in the body, because omitting CLAUDE.md means
# those boundaries must live in the definition itself. Every agents/*.md WITH frontmatter
# must carry both; files without frontmatter (e.g. an agents/CLAUDE.md or AGENTS.md) are
# skipped, not failed.
#
# Negative controls (a deliberately broken case that must be blocked, shown red before
# green): a fabricated definition missing omitClaudeMd, and one missing the 硬邊界
# section, must both be rejected; a complete definition must be accepted.
. "$(dirname "$0")/lib.sh"

# check_agent_file <path>
#   exit 0 = frontmatter carries `omitClaudeMd: true` AND the body has `## 硬邊界`
#   exit 1 = rejected (reason on stderr) — or the file is missing / unclosed frontmatter
#   exit 2 = skipped (no frontmatter)
check_agent_file() {
  local f="$1" line1 closer fm body
  [ -f "$f" ] || { echo "not a file: $f" >&2; return 1; }
  line1="$(sed -n '1p' "$f")"
  [ "$line1" = "---" ] || return 2                   # no frontmatter: skipped
  closer="$(awk 'NR>1 && /^---$/{print NR; exit}' "$f")"
  if [ -z "$closer" ]; then
    echo "$f: frontmatter opened but never closed" >&2; return 1
  fi
  fm="$(sed -n "2,$((closer - 1))p" "$f")"
  case "$fm" in
    *"omitClaudeMd: true"*) ;;
    *) echo "$f: frontmatter lacks 'omitClaudeMd: true'" >&2; return 1 ;;
  esac
  body="$(sed -n "$((closer + 1)),\$p" "$f")"
  case "$body" in
    *"## 硬邊界"*) ;;
    *) echo "$f: body lacks the '## 硬邊界' section" >&2; return 1 ;;
  esac
  return 0
}

checked=0
skipped=0
for f in "$REPO_ROOT"/agents/*.md; do
  [ -f "$f" ] || continue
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

# A file with no frontmatter is skipped, not failed.
printf '# No Frontmatter\n\nJust a doc.\n' > "$TEST_TMP/fake-doc.md"
check_agent_file "$TEST_TMP/fake-doc.md" >/dev/null 2>&1
assert_eq "$?" 2 "no-frontmatter file is skipped (exit 2), not failed"

echo "agent-slim: $checked checked, $skipped skipped (no-frontmatter)"
finalize_test
