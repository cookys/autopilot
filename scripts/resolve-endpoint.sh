#!/usr/bin/env bash
# resolve-endpoint.sh — resolve a named Anthropic-compatible endpoint's credentials
# to NON-SECRET metadata, for the env-token hetero-dispatch families (MiniMax / GLM /
# any Anthropic-compatible endpoint). Sibling of resolve-doa.sh / resolve-qc-gate.sh.
#
# SECRET HYGIENE — this script NEVER writes a token VALUE to stdout, stderr, or any
# log. It emits only metadata: the base URL (non-secret), the NAME of the env var
# holding the token (token_env), and booleans. Callers read "$token_env" themselves,
# so the secret value never transits this script's captured stdout. As defence in
# depth it also DISABLES xtrace at entry (see below) so an inherited `bash -x` /
# SHELLOPTS=xtrace cannot leak a token value via a traced command substitution.
#
# Usage:
#   scripts/resolve-endpoint.sh <name>      # -> one JSON object
#   scripts/resolve-endpoint.sh --list      # -> JSON array of ready endpoints
#   scripts/resolve-endpoint.sh --help
#
# <name> is [A-Za-z0-9_] (case-insensitive; uppercased into the env-var suffix, e.g. `glm`
# and `GLM` both map to AUTOPILOT_ENDPOINT_GLM_{URL,TOKEN}). Hyphens are NOT allowed — env
# var names can't contain them; use `_` (e.g. `local_llama`, not `local-llama`).
#
# ATOMIC candidate resolution (a candidate = a url+token PAIR; bind BOTH from the
# SAME candidate, never cross-combine a url from one with a token from another):
#   1) published model pool — the fleet.model-pool local_engines row whose ENDPOINT
#      column equals <name>, and only while its base_url is set. Top priority: the
#      list is the operator's published seat. Cloud endpoint names never match
#      (dropped from the list at validation), so a cloud endpoint resolves exactly
#      as it does with no list.
#   2) autopilot-namespace — trigger: EITHER AUTOPILOT_ENDPOINT_<NAME>_URL OR _TOKEN
#      set. Binds both from the namespace; NO fallthrough (partial => ready:false).
#   3) provider-native — trigger: name=="minimax" ONLY. url AUTOPILOT_MINIMAX_BASE_URL
#      else default https://api.minimax.io/anthropic; token MINIMAX_API_KEY.
#   4) generic-compatible — any other name: url ANTHROPIC_COMPATIBLE_BASE_URL,
#      token ANTHROPIC_COMPATIBLE_AUTH_TOKEN.
#
# TRANSPORT POLICY (url_safe). https:// is always acceptable. http:// is acceptable for
# loopback hosts (localhost / 127.0.0.1 / [::1]) — and, ONLY when the endpoint opts in with
#   AUTOPILOT_ENDPOINT_<NAME>_TRANSPORT=plaintext-private
# for an IP LITERAL in a private range: RFC1918 (10/8, 172.16/12, 192.168/16), link-local
# 169.254/16, IPv6 ULA fc00::/7 and link-local fe80::/10. Hostnames are never accepted over
# plaintext (DNS can resolve anywhere), nor are public addresses. The opt-in is per endpoint,
# namespace-candidate only, and is DISCLOSED: the JSON carries transport_security and a
# plaintext_private resolution prints one warning line on stderr. A plaintext LAN endpoint
# sends the bearer AND every prompt (repository contents) in the clear — the flag is for a
# single-operator LAN with a local model, not a substitute for TLS on a shared network.
# Any other _TRANSPORT value => url_unsafe + missing marker transport_value_invalid.
#
# Single-<name> JSON (full object): {name, base_url, base_url_source, token_env,
#        token_present, url_safe, transport_security, ready, missing[], source}.
#        ready = base_url non-empty AND url_safe AND (token_present OR transport_security is
#        loopback / plaintext_private). A public (tls) endpoint always needs the token.
#        transport_security: "tls" | "loopback" | "plaintext_private" | "" (unsafe/none).
#        missing[] markers beyond var names: url_unsafe, transport_optin_required (private
#        http without the opt-in), transport_private_range_required (opt-in set but the host
#        is not a private-range IP literal), transport_value_invalid.
# `--list` JSON (deliberately SLIMMER — a discovery summary, NOT the full object): an
#        ARRAY of only-ready endpoints, each {name, base_url, transport_security, source}.
#        Never token values.
# CREDENTIAL FILE FALLBACK: a var not set in the process env is filled from the authoritative
#        managed file /var/lib/hangar/managed/<account>/endpoints.env when present (regular file,
#        not a symlink, owned by root, group/other not writable, parent dirs not writable by this
#        account), else ${AUTOPILOT_ENDPOINTS_ENV:-$HOME/.autopilot/endpoints.env} (strict: regular
#        file, not a symlink, owned by the current uid, mode exactly 0600). An unqualified managed
#        file is refused (no legacy fallback); drift is reported with key name + value sha256[:8]
#        only. JSON also carries endpoint_source (managed|legacy) and drift (key-name list).
# Exit: 0 ready · 1 not-ready · 2 usage error. Fail-closed.

set -uo pipefail

# --- secret-hygiene: refuse to run traced (a token value would leak via an assignment
# trace even though we read it through indirect expansion). `set +x` disables xtrace
# AND (bash auto-maintains SHELLOPTS) removes it from SHELLOPTS, so subshells / command
# substitutions inherit the untraced state too — verified to defeat an inherited
# `bash -x` and `SHELLOPTS=xtrace`. Done first, before any env is touched. (Do NOT try to
# assign SHELLOPTS directly — it is readonly and would print a `readonly variable` error.) ---
set +x

ENV_NAME_RE='^[A-Za-z_][A-Za-z0-9_]*$'
NAME_RE='^[A-Za-z0-9_]+$'

usage() { sed -n '2,66p' "$0" | sed 's/^#\{0,1\} \{0,1\}//'; }

# shellcheck source=lib/json-emit.sh
. "$(dirname "${BASH_SOURCE[0]:-$0}")/lib/json-emit.sh"
# shellcheck source=load-endpoints-env.sh
. "$(dirname "${BASH_SOURCE[0]:-$0}")/load-endpoints-env.sh"

# json_array <element>... -> a valid JSON array of the (escaped) string elements.
json_array() {
  local out='[' first=1 item
  for item in "$@"; do
    if [ "$first" -eq 1 ]; then first=0; else out+=','; fi
    out+="\"$(json_escape "$item")\""
  done
  out+=']'
  printf '%s' "$out"
}

# pool_endpoint_base_url <name> -> prints the published base_url when the
# fleet.model-pool feed (or its cache) lists <name> under local_engines[].dispatch,
# else prints nothing. The read goes through scripts/lib/model-pool.js — the ONE
# shared read function; routing-table.js and dispatch-hetero.sh use the same one.
# The match is by the endpoint column only: an endpoint NAME lookup never rides
# an id, model or alias. Any failure (no fleet binary, feed down, no cache) yields
# no candidate and resolution continues exactly as before the pool existed.
pool_endpoint_base_url() {
  local _here
  _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  [ -n "$1" ] || return 1
  node "$_here/lib/model-pool.js" pool-endpoint "$1" --field base_url --endpoint-only 2>/dev/null || true
}

# token_is_present <ENV_VAR_NAME> -> exit 0 if the named var is set and non-empty.
# Reads via indirect expansion; NEVER echoes the value. xtrace already disabled.
token_is_present() {
  local name="$1"
  [[ "$name" =~ $ENV_NAME_RE ]] || return 1
  [ -n "${!name-}" ]
}

# resolve_single <name> -> sets RESULT_* globals; returns 0 iff ready.
RESULT_NAME=""; RESULT_BASE_URL=""; RESULT_BASE_URL_SOURCE=""; RESULT_TOKEN_ENV=""
RESULT_TOKEN_PRESENT="false"; RESULT_URL_SAFE="false"; RESULT_READY="false"
RESULT_SOURCE=""; RESULT_MISSING=(); RESULT_TRANSPORT=""
RESULT_TOKEN_SOURCE=""; RESULT_TOKEN_FILE_ERROR=""; RESULT_REFUSED_SOURCE=""
ENDPOINT_SOURCE="legacy"; ENDPOINT_DRIFT=(); ENDPOINT_LEGACY_ONLY=(); ENDPOINT_REFUSED=0; ENDPOINT_REFUSAL_CODE=""; ENDPOINT_REFUSED_SOURCE=""

# _ipv4_octets_ok <a.b.c.d> -> 0 iff every octet is CANONICAL decimal 0..255. Zero-padded
# octets are REJECTED, not normalized: WHATWG URL parsing (Node, browsers, curl) reads a
# leading zero as OCTAL, so `<private-ip>` reaches public 172.14.0.1 while a decimal reading
# says private <private-ip> (review round 1, gpt-5.6-sol). The literal we validate must be the
# literal the HTTP client dials.
_ipv4_octets_ok() {
  local IFS=. o
  for o in $1; do
    [[ "$o" =~ ^(0|[1-9][0-9]{0,2})$ ]] || return 1
    [ "$((10#$o))" -le 255 ] || return 1
  done
  return 0
}

# _ipv6_literal_ok <addr-without-brackets> -> 0 iff <addr> is a syntactically valid IPv6
# literal: hex groups of 1-4 digits, at most one `::`, exactly 8 groups without `::` and at
# most 7 with it. No zone ids (`%eth0`), no embedded IPv4, no dotted forms — a private-LAN
# model endpoint does not need them and every accepted shape must be one the client dials
# unambiguously. Prefix admission is done by the caller on the FIRST group.
_ipv6_literal_ok() {
  local a="$1" groups
  [[ "$a" =~ ^[0-9a-f:]+$ ]] || return 1
  case "$a" in *:::*) return 1 ;; esac
  if [[ "$a" == *::* ]]; then
    # exactly one "::"
    local rest="${a/::/}"; case "$rest" in *::*) return 1 ;; esac
    [[ "$a" =~ ^(([0-9a-f]{1,4}:)*[0-9a-f]{1,4})?::(([0-9a-f]{1,4}:)*[0-9a-f]{1,4})?$ ]] || return 1
    # explicit (non-empty) hextets must be <= 7 — the :: stands for at least one group.
    # Count hextets, not colons: `fd00:1:2:3:4:5:6::` has 7 hextets and 7 colons after
    # collapsing, and a colon count rejected it (review round 2, gpt-5.6-sol).
    local -a parts; local part; groups=0
    IFS=: read -r -a parts <<< "$a"
    for part in "${parts[@]}"; do [ -n "$part" ] && groups=$((groups + 1)); done
    [ "$groups" -le 7 ] || return 1
  else
    [[ "$a" =~ ^([0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$ ]] || return 1
  fi
  return 0
}

# _host_is_private_literal <host> -> 0 iff <host> is an IP LITERAL in a private range.
# IPv4: 10/8, 172.16/12, 192.168/16, 169.254/16. IPv6 (bracketed): fc00::/7 (fc.. / fd..),
# fe80::/10. Hostnames — including *.local / *.lan — are NOT accepted: only a literal is
# guaranteed to stay where the operator pointed it.
_host_is_private_literal() {
  local host="${1,,}"
  case "$host" in
    \[*\])
      host="${host#[}"; host="${host%]}"
      _ipv6_literal_ok "$host" || return 1
      local first="${host%%:*}"
      [[ "$first" =~ ^f[cd][0-9a-f]{2}$ ]] && return 0
      [[ "$first" =~ ^fe[89ab][0-9a-f]$ ]] && return 0
      return 1 ;;
  esac
  [[ "$host" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  _ipv4_octets_ok "$host" || return 1
  case "$host" in
    10.*) return 0 ;;
    192.168.*) return 0 ;;
    169.254.*) return 0 ;;
    172.*)
      local second="${host#172.}"; second="${second%%.*}"
      [ "$((10#$second))" -ge 16 ] && [ "$((10#$second))" -le 31 ] && return 0 ;;
  esac
  return 1
}

# is_url_safe <url> <transport-value> -> 0 iff the URL is acceptable under the transport
# policy (header). Sets URL_TRANSPORT_CLASS (tls|loopback|plaintext_private|"") and
# URL_UNSAFE_REASON ("" | transport_optin_required | transport_private_range_required |
# transport_value_invalid) for the caller's missing[] disclosure.
URL_TRANSPORT_CLASS=""; URL_UNSAFE_REASON=""
is_url_safe() {
  local url="$1" transport="${2:-}"
  URL_TRANSPORT_CLASS=""; URL_UNSAFE_REASON=""
  [ -n "$url" ] || return 1
  # A real endpoint URL has no whitespace, control chars, double-quotes, or backslashes.
  # Reject them so a crafted value can neither be marked ready nor break the callers'
  # sed/JSON extraction (a `"` would let a ready URL cut the shell-side parse short — R6/R7).
  case "$url" in
    *[[:space:][:cntrl:]]*) return 1 ;;
    *'"'*|*'\'*) return 1 ;;
  esac
  case "$transport" in
    ""|tls|plaintext-private) ;;
    *) URL_UNSAFE_REASON="transport_value_invalid"; return 1 ;;
  esac
  case "$url" in
    https://*) URL_TRANSPORT_CLASS="tls"; return 0 ;;
  esac
  # http:// loopback is always acceptable
  if [[ "$url" =~ ^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/|$) ]]; then
    URL_TRANSPORT_CLASS="loopback"; return 0
  fi
  # http:// non-loopback: private-range IP literal, and ONLY with the explicit opt-in
  if [[ "$url" =~ ^http://(\[[^]/]+\]|[^/:\[]+)(:[0-9]+)?(/|$) ]]; then
    local host="${BASH_REMATCH[1]}"
    if _host_is_private_literal "$host"; then
      if [ "$transport" = "plaintext-private" ]; then
        URL_TRANSPORT_CLASS="plaintext_private"; return 0
      fi
      URL_UNSAFE_REASON="transport_optin_required"; return 1
    fi
    if [ "$transport" = "plaintext-private" ]; then
      URL_UNSAFE_REASON="transport_private_range_required"; return 1
    fi
  fi
  return 1
}

# endpoints_file_fallback — when run standalone (not under a dispatcher that already sourced
# load-endpoints-env.sh) fill AUTOPILOT_ENDPOINT_<NAME>_{URL,TOKEN} gaps from
# ${AUTOPILOT_ENDPOINTS_ENV:-$HOME/.autopilot/endpoints.env}. Strict by design: the file must be
# a regular non-symlink file owned by the current uid with mode exactly 0600, otherwise NOTHING is
# read and one reason line (never content) goes to stderr. Line-parsed, never sourced/evaled; only
# `[export ]KEY=VALUE` with KEY matching the pattern below; a var already SET in the process wins.
ENDPOINT_KEY_RE='^AUTOPILOT_ENDPOINT_[A-Z0-9_]+_(URL|TOKEN|TOKEN_FILE|TRANSPORT)$'
endpoints_file_fallback() {
  local managed_root="${1:-$(_autopilot_managed_root_default)}"
  local managed_uid="${2:-$(_autopilot_managed_uid_default)}"
  local managed_account=""
  if [ -n "${3:-}" ]; then managed_account="$3"; fi
  local managed_file managed_state
  ENDPOINT_SOURCE="legacy"; ENDPOINT_DRIFT=(); ENDPOINT_LEGACY_ONLY=(); ENDPOINT_REFUSED=0; ENDPOINT_REFUSAL_CODE=""; ENDPOINT_REFUSED_SOURCE=""
  if [ -z "$managed_account" ]; then
    if ! managed_account="$(_autopilot_managed_account_name)"; then
      ENDPOINT_SOURCE="managed"; ENDPOINT_REFUSED=1; ENDPOINT_REFUSAL_CODE="managed_endpoints_refused"
      printf 'resolve-endpoint: refusing managed endpoints file (cannot determine account)\n' >&2
      return 1
    fi
  fi
  if ! managed_file="$(_autopilot_managed_endpoints_file "$managed_root" "$managed_account")"; then
    ENDPOINT_SOURCE="managed"; ENDPOINT_REFUSED=1; ENDPOINT_REFUSAL_CODE="managed_endpoints_refused"
    printf 'resolve-endpoint: refusing managed endpoints file (cannot determine account)\n' >&2
    return 1
  fi
  _autopilot_managed_lookup "$managed_file"
  managed_state="$_AE_LOOKUP"
  if [ "$managed_state" != "absent" ]; then
    ENDPOINT_SOURCE="managed"
    if autopilot_load_endpoints_env "$managed_root" "$managed_uid" "$managed_account"; then
      local _drift_keys="${_AE_DRIFT:-}" _legacy_keys="${_AE_LEGACY_ONLY:-}"
      ENDPOINT_DRIFT=()
      if [ -n "$_drift_keys" ]; then
        IFS=' ' read -r -a ENDPOINT_DRIFT <<< "$_drift_keys"
      fi
      ENDPOINT_LEGACY_ONLY=()
      if [ -n "$_legacy_keys" ]; then
        IFS=' ' read -r -a ENDPOINT_LEGACY_ONLY <<< "$_legacy_keys"
      fi
      return 0
    fi
    ENDPOINT_REFUSED=1
    ENDPOINT_REFUSAL_CODE="${_AE_ERROR:-managed_endpoints_refused}"
    ENDPOINT_DRIFT=()
    ENDPOINT_LEGACY_ONLY=()
    return 1
  fi
  local f="${AUTOPILOT_ENDPOINTS_ENV:-${HOME:-}/.autopilot/endpoints.env}"
  if [ -L "$f" ]; then printf 'resolve-endpoint: endpoints.env is a symlink, refusing\n' >&2; return 1; fi
  [ -e "$f" ] || return 0
  if [ ! -f "$f" ]; then printf 'resolve-endpoint: endpoints.env is not a regular file, refusing\n' >&2; return 1; fi
  local owner mode
  owner="$(stat -c '%u' "$f" 2>/dev/null || true)"
  if [ -z "$owner" ] || [ "$owner" != "$(id -u)" ]; then
    printf 'resolve-endpoint: endpoints.env not owned by the current user, refusing\n' >&2; return 1
  fi
  mode="$(stat -c '%a' "$f" 2>/dev/null || true)"
  if [ "$mode" != "600" ]; then
    printf 'resolve-endpoint: endpoints.env mode %04d, expected 0600, refusing\n' "$((10#${mode:-0}))" >&2; return 1
  fi
  local line key val
  local _loaded_new="" _loaded_keys="" _retained="" _k
  local -A _file_vals=()
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    case "$line" in export[[:blank:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"; val="${line#*=}"
    [[ "$key" =~ $ENDPOINT_KEY_RE ]] || continue
    if [ "${#val}" -ge 2 ] && { [ "${val:0:1}${val: -1}" = '""' ] || [ "${val:0:1}${val: -1}" = "''" ]; }; then
      val="${val:1:${#val}-2}"
    fi
    _file_vals["$key"]="$val"
    [ -n "${!key+x}" ] && continue
    export "$key=$val"
    case " $_loaded_new " in *" $key "*) ;; *) _loaded_new="${_loaded_new:+$_loaded_new }$key" ;; esac
  done < "$f"
  for _k in ${AUTOPILOT_ENDPOINTS_LOADED:-}; do
    [ "${_file_vals[$_k]+x}" = x ] || continue
    [ "${!_k+x}" = x ] || continue
    [ "${!_k}" = "${_file_vals[$_k]}" ] || continue
    case " $_retained " in *" $_k "*) ;; *) _retained="${_retained:+$_retained }$_k" ;; esac
  done
  _loaded_keys="$_retained"
  for _k in $_loaded_new; do
    case " $_loaded_keys " in *" $_k "*) ;; *) _loaded_keys="${_loaded_keys:+$_loaded_keys }$_k" ;; esac
  done
  _AE_FILE_SOURCED="$_loaded_keys"
  if [ -n "$_loaded_keys" ]; then
    AUTOPILOT_ENDPOINTS_LOADED="$_loaded_keys"
    export AUTOPILOT_ENDPOINTS_LOADED
  fi
  return 0
}

resolve_single() {
  local raw="$1"
  local name_lc="${raw,,}"
  local name_uc="${raw^^}"
  local ns_url_var="AUTOPILOT_ENDPOINT_${name_uc}_URL"
  local ns_token_var="AUTOPILOT_ENDPOINT_${name_uc}_TOKEN"
  local ns_token_file_var="AUTOPILOT_ENDPOINT_${name_uc}_TOKEN_FILE"
  local ns_transport_var="AUTOPILOT_ENDPOINT_${name_uc}_TRANSPORT"
  local transport=""

  local base_url="" base_url_source="none" token_env="" source=""
  local token_present="false" url_safe="false" ready="false" token_source="" token_file_error=""
  local direct_refused=0 refused_source=""
  local -a missing=()

  if [ "${ENDPOINT_REFUSED:-0}" -eq 1 ]; then
    local _ref_missing=() _ref_src=""
    local _ref_entry
    for _ref_entry in ${_AE_DIRECT_REFUSED:-}; do
      case "$_ref_entry" in
        "${name_lc}|"*)
          IFS='|' read -r _ _ref_key _ref_src _ <<< "$_ref_entry"
          _ref_missing+=("direct_endpoint_refused")
          break ;;
      esac
    done
    RESULT_NAME="$name_lc"; RESULT_BASE_URL=""; RESULT_BASE_URL_SOURCE="none"
    RESULT_TOKEN_ENV=""; RESULT_TOKEN_PRESENT="false"; RESULT_URL_SAFE="false"
    RESULT_READY="false"; RESULT_SOURCE=""; RESULT_MISSING=("${_ref_missing[@]}")
    RESULT_TRANSPORT=""; RESULT_TOKEN_SOURCE=""; RESULT_TOKEN_FILE_ERROR=""
    RESULT_REFUSED_SOURCE="$_ref_src"
    return 1
  fi

  # Trigger detection uses PRESENCE (var is SET, even if empty) via ${!name+x} — NOT
  # non-empty. A user who exports AUTOPILOT_ENDPOINT_<NAME>_URL= (set but empty) clearly
  # intends this endpoint; it must trigger the namespace candidate and fail closed, NOT
  # silently fall through to a generic/provider token (gpt-5.5 R2 — set-but-empty
  # fall-through was fail-open).
  local ns_url_set=0 ns_token_set=0
  [ -n "${!ns_url_var+x}" ] && ns_url_set=1
  [ -n "${!ns_token_var+x}" ] && ns_token_set=1
  [ -n "${!ns_token_file_var+x}" ] && ns_token_set=1

  # The published list has the top priority (review round 2): a roster row with a
  # base_url wins over every env/file/in-code candidate; only when the list has no
  # row for this name, or the row carries no base_url, does resolution fall back to
  # the namespace env pair below. A cloud endpoint name never matches here — cloud
  # names are dropped from the list at validation, so a cloud endpoint resolves
  # exactly as it would with no list at all.
  local _pool_url=""
  _pool_url="$(pool_endpoint_base_url "$name_lc")"

  if [ -n "$_pool_url" ]; then
    # candidate 1: published model pool (fleet.model-pool/1 local_engines[].dispatch).
    # One shared read function (scripts/lib/model-pool.js) feeds this, routing-table.js
    # and dispatch-hetero.sh alike. A pool base_url is loopback/private by validation,
    # and publishing it IS the plaintext-LAN consent (this source only).
    source="model-pool"
    token_env="$ns_token_var"
    base_url="$_pool_url"
    base_url_source="model-pool"
    transport="plaintext-private"
    local _env_url="${!ns_url_var-}"
    if [ -n "$_env_url" ]; then
      local _env_hp _pool_hp
      _env_hp="$(_autopilot_url_host_port "$_env_url" 2>/dev/null || true)"
      _pool_hp="$(_autopilot_url_host_port "$_pool_url" 2>/dev/null || true)"
      if [ -z "$_env_hp" ] || [ "$_env_hp" != "$_pool_hp" ]; then
        if _autopilot_endpoints_key_from_file "$ns_url_var"; then
          local _d _have_drift=0
          for _d in ${ENDPOINT_DRIFT[@]+"${ENDPOINT_DRIFT[@]}"}; do
            [ "$_d" = "$ns_url_var" ] && _have_drift=1
          done
          [ "$_have_drift" -eq 1 ] || ENDPOINT_DRIFT+=("$ns_url_var")
          printf 'resolve-endpoint: DRIFT %s endpoint=%s source=legacy-file reason=host_or_port_differs\n' \
            "$ns_url_var" "$name_lc" >&2
        else
          direct_refused=1
          refused_source="process-env"
        fi
      fi
    fi
    if token_is_present "$token_env"; then token_present="true"; token_source="env"; fi
  elif [ "$ns_url_set" -eq 1 ] || [ "$ns_token_set" -eq 1 ]; then
    # candidate 2: autopilot-namespace (atomic — no fallthrough)
    source="autopilot-namespace"
    token_env="$ns_token_var"
    base_url="${!ns_url_var-}"
    if [ -n "$base_url" ]; then base_url_source="env"; else missing+=("$ns_url_var"); fi
    if token_is_present "$token_env"; then
      token_present="true"; token_source="env"
    elif [ -n "${!ns_token_file_var+x}" ]; then
      local token_path="${!ns_token_file_var}" token_mode token_value
      if [ ! -e "$token_path" ]; then token_file_error="missing"
      elif [ ! -f "$token_path" ]; then token_file_error="unreadable"
      else
        token_mode="$(stat -c '%a' -- "$token_path" 2>/dev/null)" || token_mode=""
        if [[ ! "$token_mode" =~ ^[0-7]+$ ]]; then token_file_error="unreadable"
        elif (( (8#$token_mode & 8#7177) != 0 )); then token_file_error="mode_too_open"
        elif (( (8#$token_mode & 8#400) == 0 )) || [ ! -r "$token_path" ] || ! token_value="$(<"$token_path")"; then token_file_error="unreadable"
        elif [ -n "$token_value" ]; then token_present="true"; token_source="file"
        fi
      fi
      unset token_value
      [ "$token_present" = "true" ] || missing+=("$ns_token_var")
    else missing+=("$ns_token_var"); fi
    # transport opt-in is a namespace-candidate property (there is no provider-native or
    # generic-compatible plaintext story — those are always public https).
    transport="${!ns_transport_var-}"
  elif [ "$name_lc" = "minimax" ]; then
    # candidate 2: provider-native (minimax ONLY)
    source="provider-native"
    token_env="MINIMAX_API_KEY"
    if [ -n "${AUTOPILOT_MINIMAX_BASE_URL:-}" ]; then
      base_url="$AUTOPILOT_MINIMAX_BASE_URL"; base_url_source="env"
    else
      base_url="https://api.minimax.io/anthropic"; base_url_source="default"
    fi
    if token_is_present "$token_env"; then token_present="true"; else missing+=("$token_env"); fi
  else
    # candidate 3: generic-compatible
    source="generic-compatible"
    token_env="ANTHROPIC_COMPATIBLE_AUTH_TOKEN"
    base_url="${ANTHROPIC_COMPATIBLE_BASE_URL:-}"
    if [ -n "$base_url" ]; then base_url_source="env"; else missing+=("ANTHROPIC_COMPATIBLE_BASE_URL"); fi
    if token_is_present "$token_env"; then token_present="true"; else missing+=("$token_env"); fi
  fi

  local transport_security=""
  if is_url_safe "$base_url" "$transport"; then
    url_safe="true"; transport_security="$URL_TRANSPORT_CLASS"
  else
    missing+=("url_unsafe")
    [ -n "$URL_UNSAFE_REASON" ] && missing+=("$URL_UNSAFE_REASON")
  fi
  # A pool-published http address is agreed plaintext LAN transport for this source —
  # loopback included — so the class reads plaintext_private either way and tokenless
  # local health probing treats it like any other published local endpoint.
  if [ "$source" = "model-pool" ] && [ "$transport_security" = "loopback" ]; then
    transport_security="plaintext_private"
  fi

  # A token is required only for a public (tls) endpoint. A loopback or plaintext-private
  # endpoint is local to the operator's own machine or LAN, so it is ready without a token
  # (a placeholder token is no longer needed; copying a real token to another account is a red line).
  if [ -n "$base_url" ] && [ "$url_safe" = "true" ]; then
    if [ "$token_present" = "true" ] || [ "$transport_security" = "loopback" ] || [ "$transport_security" = "plaintext_private" ]; then
      ready="true"
    fi
  fi
  if [ "$direct_refused" -eq 1 ]; then
    ready="false"
    missing+=("direct_endpoint_refused")
    printf 'resolve-endpoint: direct_endpoint_refused endpoint=%s source=%s var=%s reason=host_or_port_differs\n' \
      "$name_lc" "$refused_source" "$ns_url_var" >&2
  fi

  RESULT_NAME="$name_lc"; RESULT_BASE_URL="$base_url"; RESULT_BASE_URL_SOURCE="$base_url_source"
  RESULT_TOKEN_ENV="$token_env"; RESULT_TOKEN_PRESENT="$token_present"; RESULT_URL_SAFE="$url_safe"
  RESULT_READY="$ready"; RESULT_SOURCE="$source"; RESULT_MISSING=("${missing[@]}")
  RESULT_TRANSPORT="$transport_security"
  [ "$token_present" = "true" ] && [ -z "$token_source" ] && token_source="env"
  RESULT_TOKEN_SOURCE="$token_source"; RESULT_TOKEN_FILE_ERROR="$token_file_error"
  RESULT_REFUSED_SOURCE="$refused_source"
  # A pool-published base_url IS the plaintext-LAN consent for this source: the
  # operator published the address knowingly, so only the env opt-in warns here.
  if [ "$ready" = "true" ] && [ "$transport_security" = "plaintext_private" ] && [ "$source" != "model-pool" ]; then
    printf 'resolve-endpoint: WARNING endpoint %s is PLAINTEXT to a private-range address (%s): bearer and prompts travel unencrypted on this LAN (AUTOPILOT_ENDPOINT_%s_TRANSPORT=plaintext-private)\n' \
      "$name_lc" "$base_url" "$name_uc" >&2
  fi

  [ "$ready" = "true" ]
}

emit_result_json() {
  local drift_json legacy_only_json="" refused_src_json=""
  drift_json="$(json_array ${ENDPOINT_DRIFT[@]+"${ENDPOINT_DRIFT[@]}"})"
  if [ "$ENDPOINT_SOURCE" = "managed" ]; then
    legacy_only_json=",\"legacy_only\":$(json_array ${ENDPOINT_LEGACY_ONLY[@]+"${ENDPOINT_LEGACY_ONLY[@]}"})"
  fi
  if [ -n "${RESULT_REFUSED_SOURCE:-}" ]; then
    refused_src_json=",\"refused_source\":\"$(json_escape "$RESULT_REFUSED_SOURCE")\""
  fi
  printf '{"name":"%s","base_url":"%s","base_url_source":"%s","token_env":"%s","token_present":%s,"token_source":"%s","token_file_error":"%s","url_safe":%s,"transport_security":"%s","ready":%s,"missing":%s,"source":"%s","endpoint_source":"%s","drift":%s%s%s}\n' \
    "$(json_escape "$RESULT_NAME")" "$(json_escape "$RESULT_BASE_URL")" "$(json_escape "$RESULT_BASE_URL_SOURCE")" \
    "$(json_escape "$RESULT_TOKEN_ENV")" "$RESULT_TOKEN_PRESENT" "$RESULT_TOKEN_SOURCE" "$RESULT_TOKEN_FILE_ERROR" "$RESULT_URL_SAFE" "$(json_escape "$RESULT_TRANSPORT")" "$RESULT_READY" \
    "$(json_array "${RESULT_MISSING[@]}")" "$(json_escape "$RESULT_SOURCE")" \
    "$(json_escape "$ENDPOINT_SOURCE")" "$drift_json" "$legacy_only_json" "$refused_src_json"
}

# Library mode: resolve-review-loop.sh sources the host classifiers and returns
# before the CLI. A direct invocation never sets this.
if [ "${RESOLVE_ENDPOINT_FUNCS_ONLY:-}" = 1 ]; then
  return 0 2>/dev/null || exit 0
fi

# --- arg parse ---
NAME="" LIST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --list) LIST=1; shift ;;
    --*) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
    *)
      if [ -n "$NAME" ]; then printf 'unexpected extra argument: %s\n' "$1" >&2; exit 2; fi
      NAME="$1"; shift ;;
  esac
done

if [ "$LIST" -eq 1 ] && [ -n "$NAME" ]; then
  printf -- '--list cannot be combined with a name argument\n' >&2; exit 2
fi
if [ "$LIST" -eq 0 ] && [ -z "$NAME" ]; then
  printf 'usage: resolve-endpoint.sh <name> | --list | --help\n' >&2; exit 2
fi

endpoints_file_fallback || true

if [ -n "$NAME" ]; then
  if ! [[ "$NAME" =~ $NAME_RE ]]; then
    printf 'invalid endpoint name (allowed: %s): %s\n' "$NAME_RE" "$NAME" >&2; exit 2
  fi
  resolve_single "$NAME"; rc=$?
  emit_result_json
  exit "$rc"
fi

# --- --list: enumerate namespaced endpoints (compgen — never parse env) + canonical minimax ---
declare -A SEEN=()
while IFS= read -r var; do
  case "$var" in
    AUTOPILOT_ENDPOINT_*_URL|AUTOPILOT_ENDPOINT_*_TOKEN|AUTOPILOT_ENDPOINT_*_TOKEN_FILE)
      base="${var#AUTOPILOT_ENDPOINT_}"
      base="${base%_TOKEN_FILE}"; base="${base%_URL}"; base="${base%_TOKEN}"
      [[ "$base" =~ $NAME_RE ]] && SEEN["${base,,}"]=1 ;;
  esac
done < <(compgen -v AUTOPILOT_ENDPOINT_ 2>/dev/null || true)
SEEN["minimax"]=1

declare -a ready_json=()
list_drift_json="$(json_array ${ENDPOINT_DRIFT[@]+"${ENDPOINT_DRIFT[@]}"})"
list_legacy_only_json=""
if [ "$ENDPOINT_SOURCE" = "managed" ]; then
  list_legacy_only_json=",\"legacy_only\":$(json_array ${ENDPOINT_LEGACY_ONLY[@]+"${ENDPOINT_LEGACY_ONLY[@]}"})"
fi
while IFS= read -r nm; do
  [ -z "$nm" ] && continue
  if resolve_single "$nm"; then
    ready_json+=("{\"name\":\"$(json_escape "$RESULT_NAME")\",\"base_url\":\"$(json_escape "$RESULT_BASE_URL")\",\"transport_security\":\"$(json_escape "$RESULT_TRANSPORT")\",\"source\":\"$(json_escape "$RESULT_SOURCE")\",\"endpoint_source\":\"$(json_escape "$ENDPOINT_SOURCE")\",\"drift\":$list_drift_json$list_legacy_only_json}")
  fi
done < <(printf '%s\n' "${!SEEN[@]}" | sort)

out='['; first=1
for obj in "${ready_json[@]:-}"; do
  [ -z "$obj" ] && continue
  if [ "$first" -eq 1 ]; then first=0; else out+=','; fi
  out+="$obj"
done
out+=']'
printf '%s\n' "$out"
exit 0
