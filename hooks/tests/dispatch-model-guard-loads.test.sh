#!/usr/bin/env bash
# Load smoke: dispatch-model-guard.js must start (no MODULE_NOT_FOUND), and every
# hooks/*.js relative './lib/' or '../scripts/lib/' require target must resolve.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

SCRATCH="${TMPDIR:-$REPO_ROOT/.scratch}/dispatch-model-guard-loads.$$"
mkdir -p "$SCRATCH"
trap 'rm -rf "$SCRATCH"' EXIT

export HOME="$SCRATCH/home"
export AUTOPILOT_HOME="$SCRATCH/autopilot-home"
export AUTOPILOT_STATE_DIR="$SCRATCH/state"
export AUTOPILOT_HOOK_LOG=off
export AUTOPILOT_GATE_EVENTS=off
mkdir -p "$HOME" "$AUTOPILOT_HOME" "$AUTOPILOT_STATE_DIR"

PAYLOAD='{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"model":"sonnet","prompt":"hello"}}'
STDERR_FILE="$SCRATCH/stderr"
set +e
printf '%s\n' "$PAYLOAD" | node "$REPO_ROOT/hooks/dispatch-model-guard.js" >"$SCRATCH/stdout" 2>"$STDERR_FILE"
RC=$?
set -e

if [ "$RC" -eq 1 ]; then
  echo "FAIL: dispatch-model-guard.js exited 1" >&2
  cat "$STDERR_FILE" >&2
  exit 1
fi
if grep -q 'MODULE_NOT_FOUND' "$STDERR_FILE"; then
  echo "FAIL: stderr contains MODULE_NOT_FOUND" >&2
  cat "$STDERR_FILE" >&2
  exit 1
fi

node -e '
const fs = require("fs");
const path = require("path");
const dir = path.join(process.cwd(), "hooks");
const re = /require\(\s*["\x27]((?:\.\/lib\/|\.\.\/scripts\/lib\/)[^"\x27]+)["\x27]\s*\)/g;
const missing = [];
for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith(".js")) continue;
  const file = path.join(dir, name);
  if (!fs.statSync(file).isFile()) continue;
  const src = fs.readFileSync(file, "utf8");
  let m;
  while ((m = re.exec(src))) {
    const target = m[1];
    const abs = path.resolve(dir, target);
    try { require.resolve(abs); }
    catch (e) {
      try { require.resolve(abs + ".js"); }
      catch (e2) { missing.push(name + " -> " + target); }
    }
  }
}
if (missing.length) {
  console.error(missing.join("\n"));
  process.exit(1);
}
'

echo "PASS: dispatch-model-guard-loads"
