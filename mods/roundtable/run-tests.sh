#!/usr/bin/env bash
# mods/roundtable/run-tests.sh — model.test.js and lint.test.js under node --test, then roundtable.test.ts through the engine.
# Throwaway plugin named autopilot; hooks module is the PM composed mods/register-pm.ts. Copies mods/roundtable, mods/live, mods/viewer and mods/tux (ui.ts loads ../tux).
# usage: bash mods/roundtable/run-tests.sh [extra args for claude plugin test]
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

node --test "$here/model.test.js" "$here/lint.test.js"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/.claude-plugin" "$tmp/hooks" "$tmp/mods"
printf '%s\n' '{"name":"autopilot","version":"0.0.0","description":"throwaway wrapper for the roundtable mod tests"}' > "$tmp/.claude-plugin/plugin.json"
printf '%s\n' '{"modules":["../mods/register-pm.ts"]}' > "$tmp/hooks/hooks.json"
cp -r "$here" "$tmp/mods/roundtable"
cp -r "$here/../core" "$tmp/mods/core"
cp -r "$here/../live" "$tmp/mods/live"
cp -r "$here/../tux" "$tmp/mods/tux"
rm -f "$tmp/mods/tux/"*.test.js
cp -r "$here/../viewer" "$tmp/mods/viewer"
cp "$here/../register-pm.ts" "$tmp/mods/register-pm.ts"
rm -f "$tmp/mods/roundtable/run-tests.sh" "$tmp/mods/live/run-tests.sh" "$tmp/mods/viewer/run-tests.sh" "$tmp/mods/core/run-tests.sh"
rm -f "$tmp/mods/core/"*.test.ts "$tmp/mods/core/"*.test.js
rm -f "$tmp/mods/live/"*.test.ts "$tmp/mods/live/"*.test.js
rm -f "$tmp/mods/viewer/"*.test.ts "$tmp/mods/viewer/"*.test.js

. "$here/../lib/real-claude-env.sh"
mods_run_plugin_test "$tmp" "$@"
