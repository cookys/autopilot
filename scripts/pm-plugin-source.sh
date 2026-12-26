#!/usr/bin/env bash
# pm-plugin-source.sh — export a PM-seat plugin source whose hooks module is mods/register-pm.ts.
#
# usage: bash scripts/pm-plugin-source.sh <output-dir>
#
# From the current checkout, export a tree (git archive of HEAD when the tree is clean
# and already contains mods/register-pm.ts; otherwise a working-tree copy),
# rewrite the export's hooks/hooks.json modules to ["../mods/register-pm.ts"], move the
# repo-root pm-skills/* (PM-edition fleet docs; canonical in the fleet repo, fingerprints
# in scripts/lib/fleet-skill-source.json) into the export's skills/ so the PM seat loads
# them as regular skills, drop pm-skills/ from the export, and if `claude` is on PATH,
# run `claude plugin validate` on the export. Idempotent for the same
# sha: a rerun replaces the output directory with the same content. Prints one audit line:
# sha and output dir. The repo's own hooks/hooks.json is never rewritten.
#
# Staging prefers TMPDIR, then /tmp, then <checkout>/.t (gitignored suite sandbox).
# Never stage under <checkout>/.scratch: the hetero rail deletes that directory.
# Validate runs with an isolated HOME so it cannot write the caller's config.
#
# Exit: 0 ok; 2 usage or refused output dir; 1 export / rewrite / validate failure.
# The output directory must resolve outside this checkout: not /, not the checkout,
# not a parent of the checkout, and not a path under the checkout.
set -euo pipefail

if [ "${1:-}" = "" ] || [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  echo "usage: bash scripts/pm-plugin-source.sh <output-dir>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$ROOT")"
OUT="$(node -e 'process.stdout.write(require("path").resolve(process.argv[1]))' "$1")"

refuse_out() {
  echo "pm-plugin-source: refusing output dir $OUT" >&2
  exit 2
}

if [ "$OUT" = "/" ] || [ "$OUT" = "$ROOT" ]; then
  refuse_out
fi
case "$ROOT" in
  "$OUT"|"$OUT"/*) refuse_out ;;
esac
case "$OUT" in
  "$ROOT"/*) refuse_out ;;
esac

sha="$(git -C "$ROOT" rev-parse HEAD)"

pick_stage_root() {
  local d
  for d in "${TMPDIR:-}" /tmp "${ROOT}/.t"; do
    [ -n "$d" ] || continue
    case "$d" in
      "${ROOT}/.scratch"|"${ROOT}/.scratch"/*) continue ;;
    esac
    mkdir -p "$d" 2>/dev/null || true
    if [ -d "$d" ] && [ -w "$d" ]; then
      printf '%s\n' "$d"
      return 0
    fi
  done
  return 1
}
stage_root="$(pick_stage_root)" || {
  echo "pm-plugin-source: no writable stage dir (TMPDIR, /tmp, or ${ROOT}/.t)" >&2
  exit 1
}
STAGE="$(mktemp -d "$stage_root/pm-plugin-source.XXXXXX")"
vhome=""
cleanup() {
  rm -rf "$STAGE"
  if [ -n "$vhome" ]; then
    rm -rf "$vhome"
  fi
}
trap cleanup EXIT

exported=0
dirty="$(git -C "$ROOT" status --porcelain --untracked-files=normal)"
if [ -z "$dirty" ] && git -C "$ROOT" cat-file -e HEAD:mods/register-pm.ts 2>/dev/null; then
  if git -C "$ROOT" archive --format=tar HEAD | tar -C "$STAGE" -xf -; then
    exported=1
  fi
fi
if [ "$exported" -eq 0 ]; then
  rsync -a --exclude .git --exclude .scratch --exclude .t --exclude .tmp --exclude node_modules \
    --exclude .target-local --exclude target --exclude '.pm-validate-home.*' \
    "$ROOT"/ "$STAGE"/
fi

node -e '
const fs = require("fs");
const p = process.argv[1];
const doc = JSON.parse(fs.readFileSync(p, "utf8"));
doc.modules = ["../mods/register-pm.ts"];
fs.writeFileSync(p, JSON.stringify(doc, null, 2) + "\n");
' "$STAGE/hooks/hooks.json"

repo_modules="$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(d.modules && d.modules[0] || ""))' "$ROOT/hooks/hooks.json")"
if [ "$repo_modules" != "../mods/register.ts" ]; then
  echo "pm-plugin-source: repo hooks/hooks.json modules drifted: $repo_modules" >&2
  exit 1
fi

# The PM-seat package carries the PM edition of the fleet docs as a regular skill: move the
# repo-root pm-skills/* into the export's skills/ and drop pm-skills/ from the package.
# Both export paths (git archive, working-tree copy) carry pm-skills/ at the export root,
# so both converge on the same package shape here.
pm_src="$ROOT/pm-skills"
if [ ! -d "$pm_src" ]; then
  echo "pm-plugin-source: pm-skills/ missing at repo root" >&2
  exit 1
fi
mkdir -p "$STAGE/skills"
cp -R "$pm_src"/. "$STAGE/skills/"
rm -rf "$STAGE/pm-skills"

if command -v claude >/dev/null 2>&1; then
  vhome="$(mktemp -d "$stage_root/pm-validate-home.XXXXXX")"
  mkdir -p "$vhome/config" "$vhome/tmp"
  env -i PATH="$PATH" HOME="$vhome" CLAUDE_CONFIG_DIR="$vhome/config" TMPDIR="$vhome/tmp" \
    claude plugin validate "$STAGE/.claude-plugin/plugin.json"
  rm -rf "$vhome"
fi

if [ ! -f "$STAGE/hooks/hooks.json" ] || [ ! -f "$STAGE/mods/register-pm.ts" ]; then
  echo "pm-plugin-source: export missing hooks.json or mods/register-pm.ts" >&2
  exit 1
fi
for pm_skill_dir in "$pm_src"/*/; do
  [ -d "$pm_skill_dir" ] || continue
  if [ ! -f "$STAGE/skills/$(basename "$pm_skill_dir")/SKILL.md" ]; then
    echo "pm-plugin-source: export missing skills/$(basename "$pm_skill_dir")/SKILL.md (pm-skills move failed)" >&2
    exit 1
  fi
done

rm -rf "$OUT"
mkdir -p "$OUT"
rsync -a "$STAGE"/ "$OUT"/

printf 'pm-plugin-source sha=%s out=%s\n' "$sha" "$OUT"
printf 'pm-plugin-source: set both plugins/known_marketplaces.json and settings.json extraKnownMarketplaces.autopilot.source to this output dir %s\n' "$OUT" >&2
