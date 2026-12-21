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
rm -f "$tmp/mods/core/run-tests.sh"

. "$here/../lib/real-claude-env.sh"
mods_run_plugin_test "$tmp" "$@"
