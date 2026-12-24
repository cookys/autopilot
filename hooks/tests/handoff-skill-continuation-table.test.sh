#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SKILL_FILE="$REPO_ROOT/skills/handoff/SKILL.md"
REF_FILE="$REPO_ROOT/skills/handoff/references/continuation-table.md"

if [[ ! -f "$SKILL_FILE" ]]; then
  echo "FAIL: $SKILL_FILE not found" >&2
  exit 1
fi

if [[ ! -f "$REF_FILE" ]]; then
  echo "FAIL: $REF_FILE not found" >&2
  exit 1
fi

if grep -qi "auto-compact restores" "$SKILL_FILE"; then
  echo "FAIL: $SKILL_FILE still contains 'auto-compact restores'" >&2
  exit 1
fi

if ! grep -q "## 接續表" "$SKILL_FILE"; then
  echo "FAIL: $SKILL_FILE missing '## 接續表'" >&2
  exit 1
fi

if ! grep -q "references/continuation-table.md" "$SKILL_FILE"; then
  echo "FAIL: $SKILL_FILE missing pointer to references/continuation-table.md" >&2
  exit 1
fi

for key in operator_thread artifacts pending_rulings subagent_outputs card_notes executor; do
  if ! grep -q "$key" "$REF_FILE"; then
    echo "FAIL: $REF_FILE missing key '$key'" >&2
    exit 1
  fi
done

echo "PASS: handoff skill continuation table and no auto-compact restores"
