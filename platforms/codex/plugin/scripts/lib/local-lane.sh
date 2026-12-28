#!/usr/bin/env bash
# Shared local gateway lane identity resolution.
# Seat name for x-lane when AUTOPILOT_LANE is unset. fleet whoami's member, then
# only [A-Za-z0-9._-]. The CLI identity fleet-cli is not a seat. Failure stays empty.
_sanitize_lane_name() {
  local clean
  clean="$(printf '%s' "${1:-}" | tr -cd 'A-Za-z0-9._-')"
  case "$clean" in ''|.|..) return 1 ;; esac
  printf '%s' "$clean"
}
# _local_lane_from_seat_env — the bare seat name from the fleet seat env vars,
# through the shared dispatch-lane pick. Empty when no env var names a seat.
_local_lane_from_seat_env() {
  declare -F _dispatch_seat_pick >/dev/null 2>&1 || return 0
  local pick; pick="$(_dispatch_seat_pick)"
  printf '%s' "${pick#* }"
  return 0
}
_local_lane_from_seat() {
  local bin="" raw="" member="" clean="" sid=""
  # Env-named seats win over whoami: the caller already knows who it is, and
  # whoami's CLI identity (fleet-cli) must never shadow a real env seat.
  clean="$(_local_lane_from_seat_env)"
  [ -n "$clean" ] && { printf '%s' "$clean"; return 0; }
  if [ -n "${FLEET_BIN:-}" ] && [ -x "${FLEET_BIN}" ]; then bin="$FLEET_BIN"
  elif [ -n "${AUTOPILOT_FLEET_BIN:-}" ] && [ -x "${AUTOPILOT_FLEET_BIN}" ]; then bin="$AUTOPILOT_FLEET_BIN"
  elif command -v fleet >/dev/null 2>&1; then bin="$(command -v fleet)"
  else return 0
  fi
  sid="${CLAUDE_CODE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}"
  if [ -n "$sid" ]; then
    raw="$(timeout 3 "$bin" whoami --session "$sid" --json 2>/dev/null || true)"
  fi
  if [ -z "$raw" ]; then
    raw="$(timeout 3 "$bin" whoami --json 2>/dev/null || true)"
  fi
  member="$(printf '%s' "$raw" | sed -n 's/.*"member"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$member" ] || member="$(printf '%s\n' "$raw" | sed -n 's/^member:[[:space:]]*//p' | head -n 1)"
  [ -n "$member" ] || return 0
  [ "$member" = "fleet-cli" ] && return 0
  clean="$(_sanitize_lane_name "$member" 2>/dev/null || true)"
  printf '%s' "$clean"
}

# resolve_local_lane — decide LOCAL_LANE for a local gateway seat and validate it.
# Shared by --runner local and by --runner cc-shim on a listed local endpoint:
# both send the same lane identity as x-lane.
resolve_local_lane() {
  # One lane check, before the token-file lookup and the x-lane header.
  # Order: AUTOPILOT_LANE, then a `Lane: <slug>` line in the brief's header block
  # (the lines before the first blank one of --prompt-file), then the seat, then
  # the ACCOUNT name (id -un). A set-but-empty value is refused, as are ".", "..",
  # "/", and any character outside [A-Za-z0-9._-] (CR/LF included).
  # The account fallback exists because a fixed lane name booked every seatless
  # account's gateway usage under one identity (Fleet-Task 01MAMFMJ6FAQAPX0EK9VZ8AKZS).
  # The account name must pass the same validation as every other source; when it
  # cannot, the dispatch is refused with one line instead of sent under a lane that
  # is not ours.
  # The message does not repeat the lane or any file bytes.
  if [ -n "${AUTOPILOT_LANE+x}" ]; then
    LOCAL_LANE="$AUTOPILOT_LANE"
  else
    LOCAL_LANE=""
    _brief_pf="${PROMPT_FILE:-}"
    # Header presence is tracked separately from the value: a `Lane:` line that
    # is set-but-empty must be refused (exit 2), not read as "no header" and
    # silently fall back to the seat or the account name. Only spaces and tabs
    # are trimmed
    # around the value, never [[:space:]]: a CR next to the slug survives
    # trimming and the validation below refuses it (documented CR/LF rule).
    _brief_lane_present=0
    _brief_lane=""
    if [ -n "$_brief_pf" ] && [ -f "$_brief_pf" ] && [ -r "$_brief_pf" ]; then
      # First `Lane:` line of the header block only (up to the first blank line).
      # The raw value goes through the same validation as every other source.
      # One pass keeps the two states apart: a blank line ends the block,
      # `Lane:` at column 0 marks presence even when the value is empty.
      # _brief_read_lf tracks whether read consumed the line's LF terminator.
      # A CRLF brief's line ends with CR: only an LF-consumed line may have
      # that CR stripped — a line that ran into EOF keeps it (the documented
      # CR/LF rule then refuses the value). Normalization runs before the
      # boundary test so a CRLF blank line still ends the header block.
      # The loop is an explicit two-step read: in `read || [ -n ]`, $? is the
      # test's status, not read's, so the read status must be captured
      # before the boundary test can use it.
      while true; do
        if IFS= read -r _brief_line; then
          _brief_read_lf=1
        else
          _brief_read_lf=0
          [ -n "$_brief_line" ] || break
        fi
        _brief_line_norm="$_brief_line"
        if [ "$_brief_read_lf" -eq 1 ] && [ "${_brief_line_norm: -1}" = $'\r' ]; then
          _brief_line_norm="${_brief_line_norm%$'\r'}"
        fi
        case "$_brief_line_norm" in
          '') break ;;                              # first blank line ends the header block
          'Lane:'*)
            _brief_lane_present=1
            _brief_lane="${_brief_line_norm#Lane:}"
            # Trim spaces and tabs only — never [[:space:]]: a CR anywhere
            # else survives to the validation below (documented CR rule).
            while [ -n "$_brief_lane" ]; do
              case "$_brief_lane" in
                ' '*)  _brief_lane="${_brief_lane# }" ;;
                $'\t'*) _brief_lane="${_brief_lane#"$'\t'"}" ;;
                *) break ;;
              esac
            done
            while [ -n "$_brief_lane" ]; do
              case "$_brief_lane" in
                *' ')  _brief_lane="${_brief_lane% }" ;;
                *$'\t') _brief_lane="${_brief_lane%"$'\t'"}" ;;
                *) break ;;
              esac
            done
            break ;;
        esac
      done < "$_brief_pf"
    fi
    if [ "$_brief_lane_present" -eq 1 ]; then
      # Set-but-empty is refused, not silently replaced by the seat or the
      # account-name fallback:
      # skip the fallback so the validation below fires on the empty value.
      LOCAL_LANE="$_brief_lane"
    else
      if [ -z "$LOCAL_LANE" ]; then
        LOCAL_LANE="$(_local_lane_from_seat)"
      fi
      if [ -z "$LOCAL_LANE" ]; then
        # Seatless fallback: the ACCOUNT name (id -un), never a fixed string — a
        # fixed "autopilot" charged other accounts' usage to that seat. The account
        # name is validated like every other source below; an unnameable account is
        # refused here (one line, no dispatch), not silently renamed.
        LOCAL_LANE="$(id -un 2>/dev/null || true)"
        if [ -z "$LOCAL_LANE" ] || [[ ! "$LOCAL_LANE" =~ ^[A-Za-z0-9._-]+$ ]] \
           || [ "$LOCAL_LANE" = "." ] || [ "$LOCAL_LANE" = ".." ]; then
          die_precondition "--runner local found no AUTOPILOT_LANE, no brief Lane line, and no seat, and this account name (id -un) is not a valid lane name; refusing to send x-lane under a borrowed lane"
        fi
      fi
    fi
    unset _brief_pf _brief_lane _brief_lane_present _brief_line _brief_read_lf _brief_line_norm
  fi
  case "$LOCAL_LANE" in
    *$'\n'*|*$'\r'*) die_precondition "--runner local refuses AUTOPILOT_LANE that contains a newline" ;;
  esac
  if [[ ! "$LOCAL_LANE" =~ ^[A-Za-z0-9._-]+$ ]] || [[ "$LOCAL_LANE" == "." ]] || [[ "$LOCAL_LANE" == ".." ]]; then
    die_precondition "--runner local refuses AUTOPILOT_LANE that is empty, '.' or '..', or contains '/' or a character outside [A-Za-z0-9._-]"
  fi
  # Endpoint-configured x-lane header wins over the seat/lane name. The tracked
  # registry carries no lane headers today: the llmgw exam lane (gpu-eval) is set by
  # engine-qualify's exam path (Fleet 01MAEC9WN3); daily dispatch keeps the seat name.
  # The value is a lane name, not a credential.
  if [ -n "${ENDPOINT:-}" ] && declare -F local_sandbox_endpoint_header >/dev/null 2>&1; then
    _ep_lane="$(local_sandbox_endpoint_header "$ENDPOINT" "x-lane" 2>/dev/null || true)"
    if [ -n "$_ep_lane" ]; then
      LOCAL_LANE="$_ep_lane"
    fi
    unset _ep_lane
  fi
  # The gateway rejects an x-lane carrying uppercase with 401 (a lowercase value
  # returns 200), so every source — env, brief, seat/whoami, account, endpoint
  # header — is unified to lowercase here, at the last point before sending.
  LOCAL_LANE="$(printf '%s' "$LOCAL_LANE" | tr 'A-Z' 'a-z')"
}
