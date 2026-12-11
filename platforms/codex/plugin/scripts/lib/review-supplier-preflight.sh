#!/usr/bin/env bash
# review-supplier-preflight.sh — sourceable spend gate for shell review paths.
# review_supplier_preflight_cli <scripts-dir> <model> <endpoint> <base-url> <lane-explicit> <repo-dir>
# Exit 0 when supplier-preflight accepts. Exit 3 sets REVIEW_SUPPLIER_STEP and prints the reason on stderr.
# Lane: --lane value, else $AUTOPILOT_REVIEW_LANE, else laneFromRepo (dispatch-hetero check-lane). Empty lane
# is undeclared and is refused here so the CLI cannot fall through to the exam-lane default.
# REVIEW_SUPPLIER_LANE is the lane actually checked, so the caller can forward it.
review_supplier_preflight_cli() {
  local dir="$1" model="$2" endpoint="$3" base="$4" explicit="$5" repo="$6"
  local lane="${explicit:-}"
  [ -n "$lane" ] || lane="${AUTOPILOT_REVIEW_LANE:-}"
  if [ -z "$lane" ]; then
    lane="$(node -e 'process.stdout.write(require(process.argv[1]).laneFromRepo(process.argv[2])||"")' "$dir/data-class-policy.js" "$repo" 2>/dev/null)" || lane=""
  fi
  REVIEW_SUPPLIER_STEP=""
  if [ -z "$lane" ]; then
    REVIEW_SUPPLIER_STEP="lane"
    echo 'supplier-preflight: FAIL step=lane: exam lane "(missing)" is not declared, so it would default to private' >&2
    return 3
  fi
  REVIEW_SUPPLIER_LANE="$lane"
  export REVIEW_SUPPLIER_LANE
  local -a args=(--model "$model" --lane "$lane")
  [ -n "$endpoint" ] && args+=(--endpoint "$endpoint")
  [ -n "$base" ] && args+=(--base-url "$base")
  local err="" rc=0
  err="$(node "$dir/supplier-preflight.js" "${args[@]}" 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ]; then return 0; fi
  REVIEW_SUPPLIER_STEP="$(printf '%s\n' "$err" | sed -n 's/^supplier-preflight: FAIL step=\([^:]*\).*/\1/p' | head -1)"
  [ -n "$REVIEW_SUPPLIER_STEP" ] || REVIEW_SUPPLIER_STEP="supplier"
  printf '%s\n' "$err" >&2
  return 3
}
