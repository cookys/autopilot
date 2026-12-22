#!/usr/bin/env bash
# mods/core/run-tests.sh — run the core mod's suites through the engine (`claude plugin test`).
#
# Same wrapper idea as mods/viewer/run-tests.sh: a throwaway plugin named `autopilot` in a temp dir, hooks module ../mods/core/register.ts,
# holding a COPY of mods/core. Core imports nothing from mods/live. Nothing is written into the repo. Run solo.
#
# usage: bash mods/core/run-tests.sh [extra args for `claude plugin test`]      exit code = the test run's
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/.claude-plugin" "$tmp/hooks" "$tmp/mods"
printf '%s\n' '{"name":"autopilot","version":"0.0.0","description":"throwaway wrapper for the core mod tests"}' > "$tmp/.claude-plugin/plugin.json"
printf '%s\n' '{"modules":["../mods/core/register.ts"]}' > "$tmp/hooks/hooks.json"
cp -r "$here" "$tmp/mods/core"
rm -f "$tmp/mods/core/run-tests.sh" "$tmp/mods/core/entry-worker.test.ts" "$tmp/mods/core/entry-pm.test.ts" "$tmp/mods/core/entry-load.test.js" "$tmp/mods/core/status-tps.test.ts"

. "$here/../lib/real-claude-env.sh"
mods_run_plugin_test "$tmp" "$@"

# P3 load-list and PM plugin source (node; no engine). Negative control lives in entry-load.test.js.
node --test --test-concurrency=1 "$here/entry-load.test.js" "$here/../../scripts/pm-plugin-source.test.js"

# Worker composed entry: mods/register.ts (core + viewer). UI module count 0; seat.tps still publishes.
wtmp="$(mktemp -d)"
mkdir -p "$wtmp/.claude-plugin" "$wtmp/hooks" "$wtmp/mods"
printf '%s\n' '{"name":"autopilot","version":"0.0.0","description":"throwaway wrapper for the worker entry tests"}' > "$wtmp/.claude-plugin/plugin.json"
printf '%s\n' '{"modules":["../mods/register.ts"]}' > "$wtmp/hooks/hooks.json"
cp -r "$here" "$wtmp/mods/core"
cp -r "$here/../viewer" "$wtmp/mods/viewer"
cp -r "$here/../tux" "$wtmp/mods/tux"
cp "$here/../register.ts" "$wtmp/mods/register.ts"
rm -f "$wtmp/mods/core/run-tests.sh" "$wtmp/mods/core/core.test.ts" "$wtmp/mods/core/show-look.test.ts" "$wtmp/mods/core/entry-pm.test.ts" "$wtmp/mods/core/"*.test.js
rm -f "$wtmp/mods/viewer/"*.test.ts "$wtmp/mods/viewer/"*.test.js "$wtmp/mods/viewer/run-tests.sh"
rm -f "$wtmp/mods/tux/"*.test.js
wrc=0
mods_run_plugin_test "$wtmp" "$@" || wrc=$?
rm -rf "$wtmp"
[ "$wrc" -eq 0 ] || exit "$wrc"

# PM composed entry: mods/register-pm.ts (core + viewer + live). Band registered.
ptmp="$(mktemp -d)"
mkdir -p "$ptmp/.claude-plugin" "$ptmp/hooks" "$ptmp/mods" "$ptmp/scripts"
printf '%s\n' '{"name":"autopilot","version":"0.0.0","description":"throwaway wrapper for the PM entry tests","types":"./mods/live/types/index.d.ts"}' > "$ptmp/.claude-plugin/plugin.json"
printf '%s\n' '{"modules":["../mods/register-pm.ts"]}' > "$ptmp/hooks/hooks.json"
cp -r "$here" "$ptmp/mods/core"
cp -r "$here/../viewer" "$ptmp/mods/viewer"
cp -r "$here/../live" "$ptmp/mods/live"
cp -r "$here/../tux" "$ptmp/mods/tux"
cp -r "$here/../roundtable" "$ptmp/mods/roundtable"
cp "$here/../register-pm.ts" "$ptmp/mods/register-pm.ts"
cp "$here/../../scripts/publish-fleet-file.js" "$ptmp/scripts/"
rm -f "$ptmp/mods/core/run-tests.sh" "$ptmp/mods/core/core.test.ts" "$ptmp/mods/core/show-look.test.ts" "$ptmp/mods/core/entry-worker.test.ts" "$ptmp/mods/core/status-tps.test.ts" "$ptmp/mods/core/"*.test.js
# Nested live tests (pages/, wide/) must not ride the PM entry wrapper; live's own suite runs those.
find "$ptmp/mods/live" "$ptmp/mods/viewer" "$ptmp/mods/roundtable" -type f \( -name '*.test.ts' -o -name '*.test.js' -o -name 'run-tests.sh' \) -delete
rm -f "$ptmp/mods/tux/"*.test.js
prc=0
mods_run_plugin_test "$ptmp" "$@" || prc=$?
rm -rf "$ptmp"
exit "$prc"
