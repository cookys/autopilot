#!/usr/bin/env bash
# scripts/skill-prune-local.sh — find skills never invoked in given transcripts
# and (with --apply) disable them locally in .claude/settings.local.json.
#
# Usage:
#   scripts/skill-prune-local.sh [--apply] [--settings PATH] [--skills-dir DIR] FILE.jsonl [...]
# Single files only (no globs/dirs). Default: dry-run, print counts + candidates.
# --apply merges `autopilot:<name>` for never-invoked skills into
# disabledSkills, preserving other keys/entries. Reversible by deleting entries.
# Never touches the real ~/.claude.
set -uo pipefail

APPLY=0; SETTINGS=".claude/settings.local.json"; SKILLS_DIR="skills"; RESOLVED_SETTINGS=""
FILES=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) APPLY=1; shift;;
    --settings) [[ $# -ge 2 ]] || { echo "skill-prune: --settings needs a path" >&2; exit 2; }; SETTINGS="$2"; shift 2;;
    --skills-dir) [[ $# -ge 2 ]] || { echo "skill-prune: --skills-dir needs a path" >&2; exit 2; }; SKILLS_DIR="$2"; shift 2;;
    --) shift; while [[ $# -gt 0 ]]; do FILES+=("$1"); shift; done;;
    -*) echo "skill-prune: unknown option $1" >&2; exit 2;;
    *) FILES+=("$1"); shift;;
  esac
done
[[ ${#FILES[@]} -ge 1 ]] || { echo "usage: skill-prune-local.sh [--apply] [--settings PATH] [--skills-dir DIR] FILE.jsonl [...]" >&2; exit 2; }
for f in "${FILES[@]}"; do
  [[ -f "$f" ]] || { echo "skill-prune: not a single file: $f" >&2; exit 2; }
done
command -v node >/dev/null || { echo "skill-prune: node required" >&2; exit 1; }
[[ -d "$SKILLS_DIR" ]] || { echo "skill-prune: skills dir not found: $SKILLS_DIR" >&2; exit 2; }
# --apply must never write under the real $HOME/.claude, even via a symlinked
# --settings path. Resolve with realpath -m (follows symlinks, tolerates a
# not-yet-existing target) and refuse if it lands in $HOME/.claude or is it.
# Fail closed: if realpath is unavailable, does not support -m, or either
# resolution fails, refuse --apply instead of proceeding unchecked.
if [[ "$APPLY" == "1" ]]; then
  if [[ -z "${HOME:-}" ]] || ! command -v realpath >/dev/null; then
    echo "skill-prune: refusing --apply: cannot verify path is outside \$HOME/.claude (HOME/realpath unavailable)" >&2
    exit 1
  fi
  resolved="$(realpath -m -- "$SETTINGS" 2>/dev/null)" || resolved=""
  home_claude="$(realpath -m -- "$HOME/.claude" 2>/dev/null)" || home_claude=""
  if [[ -z "$resolved" || -z "$home_claude" ]]; then
    echo "skill-prune: refusing --apply: realpath -m resolution failed for $SETTINGS" >&2
    exit 1
  fi
  if [[ "$resolved" == "$home_claude" || "$resolved" == "$home_claude"/* ]]; then
    echo "skill-prune: refusing --apply: $SETTINGS resolves to $resolved, under \$HOME/.claude" >&2
    exit 1
  fi
  RESOLVED_SETTINGS="$resolved"
fi

APPLY="$APPLY" RESOLVED_SETTINGS="$RESOLVED_SETTINGS" SETTINGS="$SETTINGS" SKILLS_DIR="$SKILLS_DIR" FILES_NL="$(printf '%s\n' "${FILES[@]}")" \
node -e '
const fs = require("fs"), path = require("path");
const files = process.env.FILES_NL.split("\n").filter(Boolean);
const counts = new Map();
const norm = (s) => {
  const v = String(s);
  if (!v.includes(":")) return v || null;
  // Only autopilot-prefixed names count for autopilot skills; any other
  // namespace (e.g. other:dev-flow) is a different skill, not an invocation.
  if (v.startsWith("autopilot:")) {
    const bare = v.slice("autopilot:".length);
    if (bare && !bare.includes(":")) return bare;
  }
  return null;
};
for (const f of files) {
  for (const line of fs.readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); }
    catch (e) { console.error(`skill-prune: invalid JSON in ${f}: ${e.message}`); process.exit(1); }
    if (!line.includes("\"Skill\"")) continue;
    const blocks = rec?.message?.content || rec?.content || [];
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (b && b.type === "tool_use" && b.name === "Skill" && b.input?.skill) {
        const k = norm(b.input.skill);
        if (k) counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
  }
}
const all = fs.readdirSync(process.env.SKILLS_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && fs.existsSync(path.join(process.env.SKILLS_DIR, e.name, "SKILL.md")))
  .map((e) => e.name).sort();
console.log("invoked:");
for (const k of [...counts.keys()].sort()) console.log(`  ${k}: ${counts.get(k)}`);
const never = all.filter((n) => !counts.has(n));
console.log("never_invoked:");
for (const n of never) console.log(`  ${n}`);
console.log(`candidates=${never.length}`);
if (process.env.APPLY !== "1") process.exit(0);
const settings = process.env.SETTINGS;
// Write through symlinks: resolve to the real target so the temp+rename
// lands in the target directory and replaces the target, preserving the
// symlink itself. The home-claude guard already checked this resolved
// path (bash passes it via RESOLVED_SETTINGS); fall back to fs.realpathSync
// for a directly-invoked apply.
let target = process.env.RESOLVED_SETTINGS || "";
if (!target) {
  try { target = fs.realpathSync(settings); } catch (_) { target = settings; }
}
let data = {};
let existingMode = null;
if (fs.existsSync(target)) {
  try { data = JSON.parse(fs.readFileSync(target, "utf8")); }
  catch (e) { console.error(`skill-prune: invalid JSON in ${target}: ${e.message}`); process.exit(1); }
  existingMode = fs.statSync(target).mode & 0o7777;
}
const existing = Array.isArray(data.disabledSkills) ? data.disabledSkills : [];
data.disabledSkills = [...new Set([...existing, ...never.map((n) => "autopilot:" + n)])].sort();
const dir = path.dirname(target) || ".";
fs.mkdirSync(dir, { recursive: true });
// Atomic replace: write a temp file in the same directory and rename it over
// the target, so an existing hard link to the target (e.g. a protected file)
// keeps its inode and content unchanged.
const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
try {
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  // Preserve the existing file permissions (new files keep default mode).
  if (existingMode !== null) fs.chmodSync(tmp, existingMode);
  fs.renameSync(tmp, target);
} catch (e) {
  try { fs.unlinkSync(tmp); } catch (_) {}
  throw e;
}
console.log(`applied: ${settings} disabledSkills=${data.disabledSkills.length}`);
'
