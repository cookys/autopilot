#!/usr/bin/env bash
# The shipped lane-launch example config must validate for each engine, and a
# deliberately broken copy must be refused (negative control).
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
EX="$ROOT/docs/examples/lane-launch.autopilot--claude.config.json"
T=""
trap 'rm -rf "${T:-}"' EXIT
T="$(mktemp -d -t test-lane-config-example-XXXXXX)"
fail=0
for e in grok terra; do
  node "$ROOT/scripts/lib/lane-config.js" validate --file "$EX" --engine "$e" >/dev/null 2>&1 \
    && echo "ok   example validates ($e)" || { echo "FAIL example invalid ($e)"; fail=1; }
done
sed 's/"schema": 1/"schema": 2/' "$EX" > "$T/bad.json"
if node "$ROOT/scripts/lib/lane-config.js" validate --file "$T/bad.json" --engine grok >/dev/null 2>&1; then
  echo "FAIL broken config accepted"; fail=1
else echo "ok   broken config refused"; fi
exit $fail
