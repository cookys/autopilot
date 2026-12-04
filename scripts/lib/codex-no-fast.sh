#!/usr/bin/env bash
# codex-no-fast.sh — autopilot never dispatches Codex Fast mode.
#
# Confirmed against this host's `codex exec --help` (no --fast / --service-tier flag).
# The supported overrides are:
#   --disable fast_mode        # same as -c features.fast_mode=false
#   --disable ultrafast_mode   # same as -c features.ultrafast_mode=false
# Do not pass service_tier. flex is unsupported on some catalog models
# (gpt-6.2-astra returns 400 Unsupported service_tier: flex); the default tier
# is the one the binary already uses. Both features default to on in the Codex
# binary. User config.toml is not a substitute: dispatch must pin the non-fast
# settings on the command line.
#
# No side effects at source time.

# Print a refusal reason, or nothing when this launch is not asking for Fast.
# $1 model id (may be empty).
codex_no_fast_reason() {
  local model="${1:-}" low name val
  low="$(printf '%s' "$model" | tr '[:upper:]' '[:lower:]')"
  case "$low" in
    *-fast|*-ultrafast|*_fast|*:fast|*:priority)
      printf 'model suffix requests Codex Fast mode: %s' "$model"
      return 0
      ;;
  esac
  for name in CODEX_SERVICE_TIER OPENAI_SERVICE_TIER CODEX_FAST CODEX_FAST_MODE; do
    val="${!name-}"
    [ -n "$val" ] || continue
    low="$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')"
    case "$low" in
      fast|ultrafast|priority|1|true|yes|on)
        printf 'environment %s=%s requests Codex Fast mode (service_tier=fast / priority)' "$name" "$val"
        return 0
        ;;
    esac
  done
  return 0
}

# Print a refusal reason for one argv flag, or nothing.
# $1 flag token, $2 value when the flag takes one (may be empty).
codex_no_fast_flag_reason() {
  local tok="${1:-}" val="${2:-}" low vlow
  low="$(printf '%s' "$tok" | tr '[:upper:]' '[:lower:]')"
  case "$low" in
    --fast|--codex-fast|--service-tier=fast|--service-tier=priority|--service-tier=ultrafast)
      printf 'flag %s requests Codex Fast mode. Autopilot dispatches Codex without fast and on the default tier' "$tok"
      return 0
      ;;
    --service-tier)
      vlow="$(printf '%s' "$val" | tr '[:upper:]' '[:lower:]')"
      case "$vlow" in
        fast|ultrafast|priority)
          printf 'flag --service-tier %s requests Codex Fast mode (priority processing). Autopilot does not pass a service_tier (default tier)' "$val"
          ;;
        *)
          printf 'Codex does not take a service_tier override; --service-tier is not accepted (got: %s)' "$val"
          ;;
      esac
      return 0
      ;;
    --service-tier=*)
      vlow="$(printf '%s' "${tok#*=}" | tr '[:upper:]' '[:lower:]')"
      case "$vlow" in
        fast|ultrafast|priority)
          printf 'flag %s requests Codex Fast mode. Autopilot does not pass a service_tier (default tier)' "$tok"
          ;;
        *)
          printf 'Codex does not take a service_tier override; %s is not accepted' "$tok"
          ;;
      esac
      return 0
      ;;
  esac
  return 0
}

# Append the non-fast overrides to the named array.
codex_no_fast_append() {
  local -n _codex_no_fast_arr="$1"
  _codex_no_fast_arr+=(
    --disable fast_mode
    --disable ultrafast_mode
  )
}
