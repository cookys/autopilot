#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PACKAGE="$ROOT/platforms/opencode/plugin"

# opencode_semver_ge ACTUAL MIN — true when ACTUAL >= MIN: same major, and the
# remaining components numerically >= MIN's (missing components count as 0).
# A different major never satisfies the floor; anything non-numeric (incl. "") is false.
opencode_semver_ge() {
  local actual="$1" min="$2"
  [[ "$actual" =~ ^[0-9]+(\.[0-9]+)*$ && "$min" =~ ^[0-9]+(\.[0-9]+)*$ ]] || return 1
  local -a a m
  IFS=. read -r -a a <<<"$actual"
  IFS=. read -r -a m <<<"$min"
  ((a[0] == m[0])) || return 1
  local i n=${#a[@]} ai mi
  ((${#m[@]} > n)) && n=${#m[@]}
  for ((i = 1; i < n; i++)); do
    ai=$((10#${a[i]:-0}))
    mi=$((10#${m[i]:-0}))
    if ((ai > mi)); then return 0; fi
    if ((ai < mi)); then return 1; fi
  done
  return 0
}

command -v opencode >/dev/null 2>&1 || {
  echo "Error: opencode not found on PATH" >&2
  exit 1
}
command -v npm >/dev/null 2>&1 || {
  echo "Error: npm not found on PATH" >&2
  exit 1
}

# Package.json declares a range ("^1.17.15"): the floor is the bare version, and
# semver-major floors mean any 1.x >= 1.17.15 satisfies it. Compare numerically;
# plain string equality never matched ("^1.17.15" != "1.17.15").
EXPECTED_RAW="$(node -p "require('$PACKAGE/package.json').dependencies['@opencode-ai/plugin']")"
EXPECTED="${EXPECTED_RAW#^}"
EXPECTED="${EXPECTED#~}"
ACTUAL="$(opencode --version 2>/dev/null | head -1 | awk '{print $NF}' | sed 's/^v//')"
if ! opencode_semver_ge "$ACTUAL" "$EXPECTED" && [[ "${AUTOPILOT_OPENCODE_ALLOW_VERSION_MISMATCH:-0}" != "1" ]]; then
  echo "Error: OpenCode version mismatch: installed $ACTUAL, extension requires >= $EXPECTED" >&2
  echo "Run the smoke probe and update the extension pin, or set AUTOPILOT_OPENCODE_ALLOW_VERSION_MISMATCH=1 for an explicit local probe." >&2
  exit 1
fi

[[ "${AUTOPILOT_OPENCODE_CHECK_ONLY:-0}" == "1" ]] && exit 0

"$ROOT/scripts/setup-symlinks.sh"
(cd "$PACKAGE" && npm install)
"$ROOT/scripts/sync-opencode-plugin.sh"
ln -s "$PACKAGE/node_modules" "$ROOT/.opencode/plugin-package/node_modules"

echo "Installed Autopilot OpenCode V2 extension"
echo "Package: $PACKAGE"
echo "Project config: $ROOT/.opencode/opencode.json"
echo "Verify: bash $ROOT/hooks/tests/opencode-v2-plugin.test.sh"
