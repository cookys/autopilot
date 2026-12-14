#!/usr/bin/env bash
# sync-model-routing.sh — regenerate the in-skill model-routing.md copies from the
# canonical references/model-routing.md (surface-area-reduction B3, 2026-07-04).
#
# WHY copies at all: four skills link `references/model-routing.md` relative to their
# own directory; keeping real files at those paths means ZERO link breakage across
# every consumer (Claude Code, codex payload rsync, OpenCode, agy export — symlinks
# were ruled out because rsync -L / archive exports divorce them). The copies are
# GENERATED ARTIFACTS: the single maintenance truth is the canonical. Hand-edits to a
# copy are rejected by the pre-commit gate (check-canonical-invariants.sh mirror mode).
#
# USAGE:
#   scripts/sync-model-routing.sh           # overwrite the 4 copies from canonical
#   scripts/sync-model-routing.sh --check   # read-only byte-parity check (exit 1 on drift)
#
# Ritual: edit references/model-routing.md → run this script → commit canonical + copies
# together. The relative-link lint runs before any write: a canonical with relative
# links is refused (each copy resolves them at a different depth — repo-root-stable
# paths only).
#
# EXIT: 0 = in sync (or synced); 1 = drift found (--check) / lint refused; 2 = usage/env.

set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

CANONICAL="references/model-routing.md"
COPIES=(
  "skills/dev-flow/references/model-routing.md"
  "skills/quality-pipeline/references/model-routing.md"
  "skills/survey/references/model-routing.md"
  "skills/think-tank/references/model-routing.md"
)

MODE="sync"
case "${1:-}" in
  --check) MODE="check" ;;
  --help|-h) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  "") ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

[ -f "$CANONICAL" ] || { echo "✗ canonical missing: $CANONICAL" >&2; exit 2; }

# Generate/check the Default Routing Table from scripts/lib/routing-table.json:
#   1. the role table (roles: Role | Model | Mode | Rationale) — the rows
#      check-routing-table-drift.js compares against resolve-dispatch;
#   2. the CP table (cp_types: Type | Default | Escalation | Downgrade | Evidence).
# Rationales are preserved from the existing generated block (hand-written prose).
TABLE_RESULT=$(node -e '
const fs = require("fs");
const tablePath = "scripts/lib/routing-table.json";
const mdPath = process.argv[1];
const mode = process.argv[2];
const doc = JSON.parse(fs.readFileSync(tablePath, "utf8"));
const roles = doc.roles || {};
const cp = doc.cp_types;
if (Object.keys(roles).length === 0) {
  console.error("✗ roles missing in " + tablePath);
  process.exit(2);
}
if (!Array.isArray(cp) || cp.length === 0) {
  console.error("✗ cp_types missing in " + tablePath);
  process.exit(2);
}
const md = fs.readFileSync(mdPath, "utf8");
const BEGIN = "<!-- BEGIN GENERATED DEFAULT ROUTING TABLE -->";
const END = "<!-- END GENERATED DEFAULT ROUTING TABLE -->";
const bi = md.indexOf(BEGIN);
const ei = md.indexOf(END);
if (bi < 0 || ei < 0 || ei <= bi) {
  console.error("✗ missing generated table markers in " + mdPath);
  process.exit(2);
}
const existingBlock = md.slice(bi + BEGIN.length, ei).trim();
const rationales = {};
for (const line of existingBlock.split("\n")) {
  const m = /^\|\s*\*\*([^*]+)\*\*\s*\|\s*[^|]*\|\s*[^|]*\|\s*(.*?)\s*\|$/.exec(line);
  if (m) rationales[m[1].trim()] = m[2].trim();
}
const cell = (value) => String(value || "").replace(/\|/g, "/");
const lines = [
  "| Role | Model | Mode | Rationale |",
  "|------|-------|------|-----------|",
];
for (const [role, cfg] of Object.entries(roles)) {
  const rat = rationales[role] || "";
  lines.push(`| **${role}** | ${cfg.model} | ${cfg.mode} | ${rat} |`);
}
lines.push("", "### CP dispatch defaults", "");
lines.push("| Type | Default | Escalation signal -> engine | Downgrade | Evidence |",
  "|------|---------|------------------------------|-----------|----------|");
for (const row of cp) {
  lines.push("| " + [row.type, row.default, row.escalation, row.downgrade, row.evidence].map(cell).join(" | ") + " |");
}
const generated = lines.join("\n");
if (mode === "check") {
  if (existingBlock !== generated) {
    console.error("✗ Default Routing Table in " + mdPath + " drifted from " + tablePath);
    process.exit(1);
  }
  console.log("  ✓ Default Routing Table in sync with " + tablePath);
} else {
  const updated = md.slice(0, bi + BEGIN.length) + "\n" + generated + "\n" + md.slice(ei);
  fs.writeFileSync(mdPath, updated, "utf8");
  console.log("  regenerated Default Routing Table in " + mdPath);
}
' "$CANONICAL" "$MODE") || exit $?
[ -n "$TABLE_RESULT" ] && echo "$TABLE_RESULT"

# Lint: no relative markdown links in the canonical (copies live at other depths).
REL_HITS=$(grep -nE '\]\((\.\./|\./)' -- "$CANONICAL" || true)
if [ -n "$REL_HITS" ]; then
  echo "✗ $CANONICAL contains relative markdown links — refuse to propagate:" >&2
  echo "$REL_HITS" | sed 's/^/    /' >&2
  echo "  Use repo-root-stable paths or absolute URLs in the canonical." >&2
  exit 1
fi

DRIFT=0
for copy in "${COPIES[@]}"; do
  if [ "$MODE" = "check" ]; then
    if [ -L "$copy" ]; then
      echo "✗ $copy is a symlink (must be a real generated file)" >&2; DRIFT=1
    elif ! cmp -s -- "$CANONICAL" "$copy"; then
      echo "✗ out of sync: $copy" >&2; DRIFT=1
    else
      echo "  ✓ $copy"
    fi
  else
    if [ -L "$copy" ]; then rm -- "$copy"; fi
    mkdir -p "$(dirname "$copy")"
    cp -- "$CANONICAL" "$copy"
    echo "  synced $copy"
  fi
done

if [ "$MODE" = "check" ]; then
  if [ "$DRIFT" = "1" ]; then
    echo "✗ model-routing copies drifted — run scripts/sync-model-routing.sh" >&2
    exit 1
  fi
  echo "✓ all ${#COPIES[@]} copies byte-equal to $CANONICAL"
else
  echo "✓ ${#COPIES[@]} copies regenerated from $CANONICAL"
fi
