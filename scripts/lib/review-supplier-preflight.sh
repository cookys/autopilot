#!/usr/bin/env bash
# review-supplier-preflight.sh — sourceable spend gate for shell review paths.
# review_supplier_preflight_cli <scripts-dir> <model> <endpoint> <base-url> <lane-explicit> <repo-dir>
# Exit 0 when supplier-preflight accepts. Exit 3 sets REVIEW_SUPPLIER_STEP and prints the reason on stderr.
# Lane: --lane value, else $AUTOPILOT_REVIEW_LANE, else laneFromRepo (dispatch-hetero check-lane). Empty lane
# is not an exam lane: the lane step is skipped (--no-exam-lane), operator/family still run. A given lane must be declared.
# REVIEW_SUPPLIER_LANE is the lane actually checked, so the caller can forward it.
review_supplier_preflight_cli() {
  local dir="$1" model="$2" endpoint="$3" base="$4" explicit="$5" repo="$6"
  local lane="${explicit:-}"
  [ -n "$lane" ] || lane="${AUTOPILOT_REVIEW_LANE:-}"
  if [ -z "$lane" ]; then
    lane="$(node -e 'process.stdout.write(require(process.argv[1]).laneFromRepo(process.argv[2])||"")' "$dir/data-class-policy.js" "$repo" 2>/dev/null)" || lane=""
  fi
  REVIEW_SUPPLIER_STEP=""
  # No lane resolved = an ordinary (non-exam) review whose cwd/repo names no lane (e.g. a detached or non-repo
  # cwd): only a real exam lane is passed to supplier-preflight, so the lane step is skipped, never refused.
  # A lane that is given but undeclared is still refused by supplier-preflight.
  REVIEW_SUPPLIER_LANE="$lane"
  export REVIEW_SUPPLIER_LANE
  local -a args=(--model "$model")
  if [ -n "$lane" ]; then args+=(--lane "$lane"); else args+=(--no-exam-lane); fi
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
