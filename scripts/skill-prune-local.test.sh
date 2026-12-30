#!/usr/bin/env bash
# scripts/skill-prune-local.test.sh — fixture transcripts + fixture settings only.
set -uo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PRUNE="$REPO_ROOT/scripts/skill-prune-local.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok - $1"; else echo "FAIL - $1 (want [$3] got [$2])"; fail=1; fi; }

mkdir -p "$TMP/skills/used" "$TMP/skills/unused-a" "$TMP/skills/unused-b"
for s in used unused-a unused-b; do printf '# %s\n' "$s" > "$TMP/skills/$s/SKILL.md"; done
printf '%s\n' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"autopilot:used"}}]}}' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"used"}}]}}' \
  > "$TMP/t.jsonl"

out="$("$PRUNE" --skills-dir "$TMP/skills" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "dry-run exit 0" "$rc" "0"
check "counts used=2" "$(printf '%s\n' "$out" | grep -c '^  used: 2$')" "1"
check "dry-run lists unused-a" "$(printf '%s\n' "$out" | grep -c '^  unused-a$')" "1"
check "dry-run lists unused-b" "$(printf '%s\n' "$out" | grep -c '^  unused-b$')" "1"

# Apply: creates file, preserves existing keys/entries, prefixes autopilot:.
mkdir -p "$TMP/.claude"
printf '{"model":"test","disabledSkills":["autopilot:keep"]}\n' > "$TMP/.claude/settings.local.json"
out="$("$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/.claude/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "apply exit 0" "$rc" "0"
check "apply preserves model" "$(grep -c '"model": "test"' "$TMP/.claude/settings.local.json")" "1"
check "apply keeps existing entry" "$(grep -c 'autopilot:keep' "$TMP/.claude/settings.local.json")" "1"
check "apply disables unused-a" "$(grep -c 'autopilot:unused-a' "$TMP/.claude/settings.local.json")" "1"
check "apply does not disable used" "$(grep -c 'autopilot:used' "$TMP/.claude/settings.local.json")" "0"

# Apply creates absent file.
out="$("$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/new/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "apply-create exit 0" "$rc" "0"
check "apply-create writes file" "$([[ -f "$TMP/new/settings.local.json" ]] && echo yes || echo no)" "yes"

# Directory arg rejected.
"$PRUNE" --skills-dir "$TMP/skills" "$TMP" >/dev/null 2>&1; check "dir arg rejected" "$?" "2"

# --apply must refuse a --settings resolving (via symlink) under $HOME/.claude,
# writing nothing. Fake HOME only; never the real home.
FAKEHOME="$TMP/fakehome"; mkdir -p "$FAKEHOME/.claude/real"
printf '{"model":"orig"}\n' > "$FAKEHOME/.claude/real/settings.local.json"
ln -s "$FAKEHOME/.claude/real" "$TMP/linkdir"
out="$(HOME="$FAKEHOME" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/linkdir/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "apply via symlink into HOME/.claude refused" "$([[ $rc -ne 0 ]] && echo yes || echo no)" "yes"
check "refused apply leaves target unchanged" "$(grep -c '"model":"orig"' "$FAKEHOME/.claude/real/settings.local.json")" "1"
check "refused apply adds no disabledSkills" "$(grep -c disabledSkills "$FAKEHOME/.claude/real/settings.local.json" || true)" "0"
# Direct file symlink into $HOME/.claude itself is refused too.
ln -s "$FAKEHOME/.claude/real/settings.local.json" "$TMP/linkfile.json"
HOME="$FAKEHOME" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/linkfile.json" "$TMP/t.jsonl" >/dev/null 2>&1; check "apply via file symlink into HOME/.claude refused" "$([[ $? -ne 0 ]] && echo yes || echo no)" "yes"
# Same settings path outside $HOME/.claude (normal apply) still works.
out="$(HOME="$FAKEHOME" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/outside/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "apply outside HOME/.claude still works" "$rc" "0"
# Fix6-1: --apply fails closed when realpath is unusable (stub exiting 1).
mkdir -p "$TMP/nobin"
printf '#!/bin/sh\nexit 1\n' > "$TMP/nobin/realpath"; chmod +x "$TMP/nobin/realpath"
mkdir -p "$TMP/guard"; printf '{"model":"orig"}\n' > "$TMP/guard/settings.local.json"
PATH="$TMP/nobin:$PATH" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/guard/settings.local.json" "$TMP/t.jsonl" >/dev/null 2>&1
check "apply with failing realpath refused" "$([[ $? -ne 0 ]] && echo yes || echo no)" "yes"
check "failing realpath leaves settings unchanged" "$(grep -c '"model"' "$TMP/guard/settings.local.json")" "1"
check "failing realpath adds no disabledSkills" "$(grep -c disabledSkills "$TMP/guard/settings.local.json" || true)" "0"
# Fix6-1b: --apply fails closed when realpath is absent from PATH entirely.
mkdir -p "$TMP/restricted"
for b in bash node; do ln -sf "$(command -v "$b")" "$TMP/restricted/$b"; done
PATH="$TMP/restricted" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/guard2/settings.local.json" "$TMP/t.jsonl" >/dev/null 2>&1
check "apply without realpath refused" "$([[ $? -ne 0 ]] && echo yes || echo no)" "yes"
check "no-realpath refusal writes nothing" "$([[ -e "$TMP/guard2/settings.local.json" ]] && echo yes || echo no)" "no"

# Fix6-2: malformed JSON lines rejected in dry-run and --apply, no write.
printf '%s\n' '{"type":"assistant","message":{"content":[]}}' '{not valid json' > "$TMP/bad.jsonl"
"$PRUNE" --skills-dir "$TMP/skills" "$TMP/bad.jsonl" >/dev/null 2>&1; check "dry-run bad JSON rejected" "$([[ $? -ne 0 ]] && echo yes || echo no)" "yes"
mkdir -p "$TMP/badguard"; printf '{"model":"orig"}\n' > "$TMP/badguard/settings.local.json"
"$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/badguard/settings.local.json" "$TMP/bad.jsonl" >/dev/null 2>&1
check "apply bad JSON rejected" "$([[ $? -ne 0 ]] && echo yes || echo no)" "yes"
check "bad JSON apply leaves settings unchanged" "$(grep -c '"model"' "$TMP/badguard/settings.local.json")" "1"
check "bad JSON apply adds no disabledSkills" "$(grep -c disabledSkills "$TMP/badguard/settings.local.json" || true)" "0"
# Namespace gate: only unqualified or autopilot: invocations count for
# autopilot skills; other:dev-flow must NOT suppress pruning dev-flow.
mkdir -p "$TMP/ns-skills/dev-flow"; printf '# dev-flow\n' > "$TMP/ns-skills/dev-flow/SKILL.md"
printf '%s\n' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"other:dev-flow"}}]}}' \
  > "$TMP/other.jsonl"
printf '%s\n' \
  '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"autopilot:dev-flow"}}]}}' \
  > "$TMP/autopilot.jsonl"
out="$("$PRUNE" --skills-dir "$TMP/ns-skills" "$TMP/other.jsonl" 2>&1)"; rc=$?
check "other: namespace dry-run exit 0" "$rc" "0"
check "other:dev-flow still never invoked" "$(printf '%s\n' "$out" | grep -c '^  dev-flow$')" "1"
check "other:dev-flow not counted as invoked" "$(printf '%s\n' "$out" | grep -c '^  dev-flow: 1$')" "0"
out="$("$PRUNE" --skills-dir "$TMP/ns-skills" "$TMP/autopilot.jsonl" 2>&1)"; rc=$?
check "autopilot: namespace dry-run exit 0" "$rc" "0"
check "autopilot:dev-flow counts as invoked" "$(printf '%s\n' "$out" | grep -c '^  dev-flow: 1$')" "1"
check "autopilot:dev-flow excluded from never invoked" "$(printf '%s\n' "$out" | grep -c '^  dev-flow$')" "0"

# Atomic write: --apply on a hard-linked target must replace the target's
# inode, leaving the other link (sentinel) byte-identical.
mkdir -p "$TMP/hardlink"
printf '{"model":"sentinel"}\n' > "$TMP/hardlink/sentinel.json"
ln "$TMP/hardlink/sentinel.json" "$TMP/hardlink/settings.local.json"
sentinel_before="$(cat "$TMP/hardlink/sentinel.json")"
sentinel_inode="$(stat -c %i "$TMP/hardlink/sentinel.json")"
out="$("$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/hardlink/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "hard-link apply exit 0" "$rc" "0"
check "hard-link apply updates target" "$(grep -c 'autopilot:unused-a' "$TMP/hardlink/settings.local.json")" "1"
check "hard-link sentinel content unchanged" "$(cat "$TMP/hardlink/sentinel.json")" "$sentinel_before"
check "hard-link sentinel inode unchanged" "$(stat -c %i "$TMP/hardlink/sentinel.json")" "$sentinel_inode"
check "hard-link target inode differs from sentinel" "$([[ "$(stat -c %i "$TMP/hardlink/settings.local.json")" != "$sentinel_inode" ]] && echo yes || echo no)" "yes"

# Preserve permissions: existing 0600 settings keeps mode after --apply.
mkdir -p "$TMP/mode"; printf '{"model":"mode"}\n' > "$TMP/mode/settings.local.json"; chmod 600 "$TMP/mode/settings.local.json"
out="$("$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/mode/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "0600 apply exit 0" "$rc" "0"
check "0600 mode preserved" "$(stat -c %a "$TMP/mode/settings.local.json")" "600"
check "0600 content updated" "$(grep -c 'autopilot:unused-a' "$TMP/mode/settings.local.json")" "1"

# Symlink handling: write through to resolved target, preserving the symlink.
mkdir -p "$TMP/shared" "$TMP/linkhome"
printf '{"model":"shared"}\n' > "$TMP/shared/real-settings.json"; chmod 640 "$TMP/shared/real-settings.json"
ln -s "$TMP/shared/real-settings.json" "$TMP/linkhome/settings.local.json"
target_before="$(readlink "$TMP/linkhome/settings.local.json")"
out="$(HOME="$TMP/linkhome" "$PRUNE" --apply --skills-dir "$TMP/skills" --settings "$TMP/linkhome/settings.local.json" "$TMP/t.jsonl" 2>&1)"; rc=$?
check "symlink apply exit 0" "$rc" "0"
check "symlink still exists" "$([[ -L "$TMP/linkhome/settings.local.json" ]] && echo yes || echo no)" "yes"
check "symlink target unchanged" "$(readlink "$TMP/linkhome/settings.local.json")" "$target_before"
check "symlink target receives disabled skills" "$(grep -c 'autopilot:unused-a' "$TMP/shared/real-settings.json")" "1"
check "symlink target mode preserved" "$(stat -c %a "$TMP/shared/real-settings.json")" "640"

exit "$fail"
