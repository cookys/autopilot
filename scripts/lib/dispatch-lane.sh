#!/usr/bin/env bash
# dispatch-lane.sh - sourceable: which lane a dispatch run belongs to, for the run manifest `lane` field.
#   dispatch_lane_json [prompt-file]  prints a JSON value: "<slug>" or null.
# Source order: $AUTOPILOT_LANE, else the `Lane:` field in the first 8 lines of the prompt file (either
# `Engine: x | Role: y | Lane: slug | Size: S` or one field per line), else null.
# A value that does not match ^[a-z0-9][a-z0-9._-]{0,63}$ is null (never an escaped or invented string).
# Pure bash, no node, never fails the caller.
dispatch_lane_json() {
  local lane="${AUTOPILOT_LANE:-}" pf="${1:-}" line n=0
  if [ -z "$lane" ] && [ -n "$pf" ] && [ -r "$pf" ]; then
    while { IFS= read -r line || [ -n "$line" ]; } && [ "$n" -lt 8 ]; do
      n=$((n + 1))
      line="${line%$'\r'}"
      if [[ "$line" =~ (^|\|)[[:space:]]*Lane:[[:space:]]*([^|[:space:]]*) ]]; then
        lane="${BASH_REMATCH[2]}"
        break
      fi
    done < "$pf"
  fi
  if [[ "$lane" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]]; then printf '"%s"' "$lane"; else printf 'null'; fi
  return 0
}

# dispatch_seat_raw  prints the raw seat value (unvalidated), first non-empty of
# $FLEET_ADDRESS, $AUTOPILOT_FLEET_ADDRESS, $FLEET_MEMBER, $FLEET_SEAT — the same order
# the worktree-registry wiring (AUTOPILOT_WT_REGISTRY_SEAT in dispatch-hetero.sh) uses.
# A full ns/courier/member address stays whole here; deriving the bare seat name from it
# is _local_lane_from_seat's job, never this function's.
dispatch_seat_raw() {
  printf '%s' "${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-${FLEET_MEMBER:-${FLEET_SEAT:-}}}}"
  return 0
}

# dispatch_seat_name <raw>  prints the seat NAME derived from a raw seat value: the
# last `/`-separated segment of a full ns/courier/member address (the member, which
# is the seat name), sanitized to [A-Za-z0-9._-] only. Empty / '.' / '..' prints
# nothing. This is the same derivation _local_lane_from_seat applies to whoami's
# member, so a manifest `seat` and the x-lane derived from the same env value agree.
dispatch_seat_name() {
  local v="${1:-}"
  v="${v##*/}"
  v="$(printf '%s' "$v" | tr -cd 'A-Za-z0-9._-')"
  case "$v" in ''|.|..) ;; *) printf '%s' "$v" ;; esac
  return 0
}

# dispatch_seat_json [prompt-file]  prints a JSON string or null. Source order:
# $FLEET_ADDRESS, $AUTOPILOT_FLEET_ADDRESS, $FLEET_MEMBER, $FLEET_SEAT (each
# through dispatch_seat_name), else the `Lane:` field of the first 8 brief
# lines, else null. An env value that derives to nothing falls through to the
# NEXT env var (not straight to the brief), then to the brief, then to null —
# a seat the shell cannot name is never invented. The brief value keeps
# dispatch_lane_json's strict slug rule; the env-first / brief-fallback split
# keeps an invalid env value from blocking a readable brief lane.
# Pure bash, no node, never fails.
dispatch_seat_json() {
  local name
  for _seat_var in FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; do
    if [ -n "${!_seat_var:-}" ]; then
      name="$(dispatch_seat_name "${!_seat_var}")"
      [ -n "$name" ] && { printf '"%s"' "$name"; return 0; }
    fi
  done
  local lane_json; lane_json="$(dispatch_lane_json "${1:-}")"
  if [ "$lane_json" != "null" ]; then printf '%s' "$lane_json"; else printf 'null'; fi
  return 0
}

# dispatch_seat_source [prompt-file]  prints a JSON string or null naming which
# source dispatch_seat_json would use: "FLEET_ADDRESS" | "AUTOPILOT_FLEET_ADDRESS" |
# "FLEET_MEMBER" | "FLEET_SEAT" | "brief" | null. Same derivation drop as
# dispatch_seat_json: an env value that derives to nothing falls through exactly
# like an unset one.
dispatch_seat_source() {
  local name
  if [ -n "${FLEET_ADDRESS:-}" ]; then
    name="$(dispatch_seat_name "$FLEET_ADDRESS")"
    [ -n "$name" ] && { printf '"FLEET_ADDRESS"'; return 0; }
  fi
  if [ -n "${AUTOPILOT_FLEET_ADDRESS:-}" ]; then
    name="$(dispatch_seat_name "$AUTOPILOT_FLEET_ADDRESS")"
    [ -n "$name" ] && { printf '"AUTOPILOT_FLEET_ADDRESS"'; return 0; }
  fi
  if [ -n "${FLEET_MEMBER:-}" ]; then
    name="$(dispatch_seat_name "$FLEET_MEMBER")"
    [ -n "$name" ] && { printf '"FLEET_MEMBER"'; return 0; }
  fi
  if [ -n "${FLEET_SEAT:-}" ]; then
    name="$(dispatch_seat_name "$FLEET_SEAT")"
    [ -n "$name" ] && { printf '"FLEET_SEAT"'; return 0; }
  fi
  if [ "$(dispatch_lane_json "${1:-}")" != "null" ]; then printf '"brief"'; return 0; fi
  printf 'null'
  return 0
}

# dispatch_fleet_task_json [prompt-file]  prints "<ULID>" or null. Source order: a `Fleet-Task: <ULID>` line (or `| Fleet-Task:`
# header field) in the brief, else $AUTOPILOT_FLEET_TASK, else $AUTOPILOT_UPSTREAM_TASK_ID. Not a ULID -> null.
dispatch_fleet_task_json() {
  local pf="${1:-}" v="" line n=0
  local re='(^|\|)[[:space:]]*Fleet-Task:[[:space:]]*([^|[:space:]]*)'
  if [ -n "$pf" ] && [ -r "$pf" ]; then
    while { IFS= read -r line || [ -n "$line" ]; }; do
      line="${line%$'\r'}"
      if [[ "$line" =~ $re ]]; then v="${BASH_REMATCH[2]}"; break; fi
    done < "$pf"
  fi
  [ -n "$v" ] || v="${AUTOPILOT_FLEET_TASK:-}"
  [ -n "$v" ] || v="${AUTOPILOT_UPSTREAM_TASK_ID:-}"
  if [[ "$v" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]]; then printf '"%s"' "$v"; else printf 'null'; fi
  return 0
}

# dispatch_pool_json <runner> [endpoint]  prints "<pool alias>" or null (lib/event-attribution.js; cached per run).
dispatch_pool_json() {
  if [ -z "${DISPATCH_POOL_JSON_CACHE:-}" ]; then
    local d="${BASH_SOURCE[0]%/*}" out=""
    out="$(node "$d/event-attribution.js" pool --runner "${1:-}" --endpoint "${2:-}" 2>/dev/null)" || out=""
    case "$out" in null|\"*\") ;; *) out=null ;; esac
    DISPATCH_POOL_JSON_CACHE="${out:-null}"
  fi
  printf '%s' "$DISPATCH_POOL_JSON_CACHE"
  return 0
}

# dispatch_brief_header_json [prompt-file]  prints a JSON object {"engine","role","lane","size","used_by"} parsed from the first 8
# lines of the brief (`Engine: x | Role: y | ...` or one field per line); a missing field is null. No file or no field -> null.
# Values are cut at 120 chars and reduced to printable characters without quote or backslash (never an invented string).
dispatch_brief_header_json() {
  local pf="${1:-}" line n=0 key val seg found=0
  local engine="" role="" lane="" size="" used_by=""
  [ -n "$pf" ] && [ -r "$pf" ] || { printf 'null'; return 0; }
  while { IFS= read -r line || [ -n "$line" ]; } && [ "$n" -lt 8 ]; do
    n=$((n + 1))
    line="${line%$'\r'}"
    if [[ "$line" =~ ^[[:space:]]*Used-by:[[:space:]]*(.*)$ ]]; then
      used_by="${BASH_REMATCH[1]}"; found=1; continue
    fi
    while [ -n "$line" ]; do
      seg="${line%%|*}"
      if [ "$seg" = "$line" ]; then line=""; else line="${line#*|}"; fi
      if [[ "$seg" =~ ^[[:space:]]*(Engine|Role|Lane|Size):[[:space:]]*(.*[^[:space:]])?[[:space:]]*$ ]]; then
        key="${BASH_REMATCH[1]}"; val="${BASH_REMATCH[2]}"; found=1
        case "$key" in Engine) engine="$val" ;; Role) role="$val" ;; Lane) lane="$val" ;; Size) size="$val" ;; esac
      fi
    done
  done < "$pf"
  [ "$found" -eq 1 ] || { printf 'null'; return 0; }
  _bh_val() { local v="${1:0:120}"; v="${v//[^[:print:]]/}"; v="${v//\"/}"; v="${v//\\/}"; v="${v%"${v##*[![:space:]]}"}"; if [ -n "$v" ]; then printf '"%s"' "$v"; else printf 'null'; fi; }
  printf '{"engine": %s, "role": %s, "lane": %s, "size": %s, "used_by": %s}' "$(_bh_val "$engine")" "$(_bh_val "$role")" "$(_bh_val "$lane")" "$(_bh_val "$size")" "$(_bh_val "$used_by")"
  unset -f _bh_val
  return 0
}

# dispatch_size_value [prompt-file] [brief-header-json]  prints XS|S|M|L|XL or the empty string. Source order: $AUTOPILOT_DISPATCH_SIZE,
# then $AUTOPILOT_TASK_SIZE, then the brief header Size (from the given header json, else parsed from the file). Anything outside the five
# values is "" (never guessed, no case folding for env; a header size is upper-cased first). A non-empty env always decides: an invalid
# value is "" and does NOT fall through to the brief.
dispatch_size_value() {
  local v="${AUTOPILOT_DISPATCH_SIZE:-}" h="${2:-}"
  [ -n "$v" ] || v="${AUTOPILOT_TASK_SIZE:-}"
  if [ -n "$v" ]; then
    case "$v" in XS|S|M|L|XL) printf '%s' "$v" ;; esac
    return 0
  fi
  [ -n "$h" ] || h="$(dispatch_brief_header_json "${1:-}")"
  # Only the top-level "size" of the outermost header object counts (nested objects are ignored, a duplicated key takes the last, as JSON does);
  # the value is trimmed and upper-cased ("m" -> M). Unparsable json, a non-object or a non-string size gives "" (null), never a guess.
  v="$(node -e 'try{const o=JSON.parse(process.argv[1]);if(o&&typeof o==="object"&&!Array.isArray(o)&&typeof o.size==="string")process.stdout.write(o.size.trim().toUpperCase())}catch(e){}' "$h" 2>/dev/null)"
  case "$v" in XS|S|M|L|XL) printf '%s' "$v" ;; esac
  return 0
}

# dispatch_size_json [prompt-file] [brief-header-json] [resolved-size]  prints "M" (quoted) or null. A 3rd argument that is
# set (even empty) is a size resolved earlier in the run and is used as is, so the manifest and the ledger cannot disagree.
dispatch_size_json() {
  local v
  if [ "$#" -ge 3 ]; then v="$3"; case "$v" in XS|S|M|L|XL) ;; *) v="" ;; esac; else v="$(dispatch_size_value "${1:-}" "${2:-}")"; fi
  if [ -n "$v" ]; then printf '"%s"' "$v"; else printf 'null'; fi
}

# dispatch_attr_fields <prompt-file> <runner> <endpoint> [commit-sha] [brief-header-json] [resolved-size]  prints `, "fleet_task": .., "pool": .., "commit": .., "brief_header": .., "endpoint": ..`
# for the run manifest. commit is only known once the run ended (a 7-64 hex sha), else null.
# endpoint is "<name>" when $3 matches ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$, else null.
dispatch_attr_fields() {
  local commit="null"
  local endpoint="null"
  [[ "${4:-}" =~ ^[0-9a-f]{7,64}$ ]] && commit="\"$4\""
  [[ "${3:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && endpoint="\"$3\""
  local bh="${5:-$(dispatch_brief_header_json "${1:-}")}"
  local sz; if [ "$#" -ge 6 ]; then sz="$(dispatch_size_json "${1:-}" "$bh" "$6")"; else sz="$(dispatch_size_json "${1:-}" "$bh")"; fi
  printf ', "fleet_task": %s, "pool": %s, "commit": %s, "brief_header": %s, "size": %s, "endpoint": %s' "$(dispatch_fleet_task_json "${1:-}")" "$(dispatch_pool_json "${2:-}" "${3:-}")" "$commit" "$bh" "$sz" "$endpoint"
  return 0
}

# dispatch_export_attribution <prompt-file>  hands the resolved lane and Fleet task to the child (its cost-tracker rows carry them).
# A null Fleet task exports AUTOPILOT_FLEET_TASK=none ("resolved, no task") so the child's fromEnv (lib/event-attribution.js, same
# first-non-empty-then-validate rule as dispatch_fleet_task_json; keep the two in agreement) does not fall back to an inherited id;
# AUTOPILOT_UPSTREAM_TASK_ID is left alone (the X-Fleet-Task header uses it). AUTOPILOT_PARENT_RUN_ID (already exported by the rails) is the child's run id.
dispatch_export_attribution() {
  local l t
  l="$(dispatch_lane_json "${1:-}")"; l="${l//\"/}"
  [ "$l" = "null" ] || export AUTOPILOT_LANE="$l"
  t="$(dispatch_fleet_task_json "${1:-}")"; t="${t//\"/}"
  if [ "$t" = "null" ]; then export AUTOPILOT_FLEET_TASK=none; else export AUTOPILOT_FLEET_TASK="$t"; fi
  return 0
}
