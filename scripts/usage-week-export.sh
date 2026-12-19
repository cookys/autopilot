#!/usr/bin/env bash
# Export one closed UTC week. Arguments go to the read-only collector.
set -euo pipefail
address=${AUTOPILOT_USAGE_PUSH_TO:-}
part='[[:alnum:]][[:alnum:]_.-]*'
if [[ ! "$address" =~ ^$part/$part/$part$ ]]; then
  echo 'usage-week-export: set AUTOPILOT_USAGE_PUSH_TO to namespace/courier/member' >&2
  exit 2
fi

umask 077
tmp=''
trap 'rm -rf -- "${tmp:-}"' EXIT
tmp=$(mktemp -d -t usage-week-export.XXXXXX)
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
fleet=${FLEET_BIN:-fleet}
bundle="$tmp/usage-week.json"
ref=''
attempt() {
  if [[ ! -f "$bundle" ]]; then
    node "$script_dir/usage-week-collect.js" "$@" > "$tmp/collecting" || return 1
    # Fleet accepts uploadable files inside a private directory.
    chmod 0644 "$tmp/collecting" && mv "$tmp/collecting" "$bundle" || return 1
  fi
  local summary
  summary=$(node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1])); console.log("[usage-week] "+b.host+" "+b.week)' "$bundle") || return 1
  [[ ! "$summary" =~ [[:xdigit:]]{64} ]] || return 1
  if [[ -z "$ref" ]]; then
    ref=$("$fleet" upload "$bundle" --summary "$summary" 2>/dev/null) || { ref=''; return 1; }
    [[ "$ref" =~ ^[[:xdigit:]]{64}$ ]] || { ref=''; return 1; }
  fi
  "$fleet" send "$address" "$summary" --attach "$ref" >/dev/null 2>&1
}

if attempt "$@"; then exit 0; fi
sleep "${AUTOPILOT_USAGE_RETRY_SECONDS:-1800}"
if attempt "$@"; then exit 0; fi
echo 'usage-week-export: failed after two attempts' >&2
exit 1
