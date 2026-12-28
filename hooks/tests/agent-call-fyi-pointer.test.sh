#!/usr/bin/env bash
# BL-0361: skills/agent-call/SKILL.md must point ordinary send/reply at the
# "Mark no-reply messages FYI" section of references/peer-addressing.md.
# Red on base b1033f8: SKILL.md links the reference only in the Addressing
# section and only asks for it to be read before an @channel send, so a plain
# send or reply never reaches the FYI rule and no-reply messages wake idle
# sessions.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SKILL_FILE="$REPO_ROOT/skills/agent-call/SKILL.md"
REF_FILE="$REPO_ROOT/references/peer-addressing.md"

if [[ ! -f "$SKILL_FILE" ]]; then
  echo "FAIL: $SKILL_FILE not found" >&2
  exit 1
fi

if [[ ! -f "$REF_FILE" ]]; then
  echo "FAIL: $REF_FILE not found" >&2
  exit 1
fi

# The pointer must land on a section that really exists in the reference (drift guard).
if ! grep -q '^## Mark no-reply messages FYI$' "$REF_FILE"; then
  echo "FAIL: $REF_FILE missing the 'Mark no-reply messages FYI' section" >&2
  exit 1
fi

# The skill must still link the reference at all.
if ! grep -q 'references/peer-addressing.md' "$SKILL_FILE"; then
  echo "FAIL: $SKILL_FILE lost its references/peer-addressing.md link" >&2
  exit 1
fi

# The red case on base: the skill never points at the FYI rule.
if ! grep -q 'FYI' "$SKILL_FILE"; then
  echo "FAIL: $SKILL_FILE never points at the FYI rule; ordinary send/reply stay unmarked" >&2
  exit 1
fi

# The pointer must name the section and cover ordinary send/reply, not only @channel.
FYI_LINES="$(grep -F 'FYI' "$SKILL_FILE" || true)"
if ! grep -q 'Mark no-reply messages FYI' <<<"$FYI_LINES"; then
  echo "FAIL: the FYI pointer in $SKILL_FILE does not name the reference section" >&2
  exit 1
fi
if ! grep -q 'send' <<<"$FYI_LINES" || ! grep -q 'reply' <<<"$FYI_LINES"; then
  echo "FAIL: the FYI pointer must reach send and reply, not only @channel sends" >&2
  exit 1
fi

echo "PASS: agent-call SKILL.md points ordinary send/reply at the FYI rule"
