#!/usr/bin/env bash
# load-endpoints-env.sh — populate the Anthropic-compatible endpoint credential env
# vars from a single canonical machine-local file, so GLM / MiniMax / any compatible
# endpoint has ONE documented credential home instead of scattered shell exports.
#
# Authoritative file (when present): /var/lib/hangar/managed/<account>/endpoints.env (root-owned).
# Legacy file (used only when the authoritative file is absent): ${AUTOPILOT_ENDPOINTS_ENV:-$HOME/.autopilot/endpoints.env}  (mode 600).
# It is a persistence layer ONLY — the resolution contract stays the env-var convention
# AUTOPILOT_ENDPOINT_<NAME>_{URL,TOKEN,TRANSPORT} consumed by resolve-endpoint.sh. This file merely
# populates those vars into the process env before dispatch.
#
# SECRET HYGIENE (mirrors resolve-endpoint.sh):
#   - `set +x` at entry so an inherited `bash -x` / SHELLOPTS=xtrace cannot leak a token
#     value via an assignment trace.
#   - NEVER echoes a token VALUE — only KEY NAMES appear in any diagnostic.
#   - LINE-PARSER, never `source` — the file's contents are never executed; only lines of
#     the exact form `[export ]NAME=VALUE` where NAME is on a fixed allowlist are honored.
#     Arbitrary vars, command substitution, and multi-line values are ignored.
#
# SAFETY GATE (fail-closed — a rejected file loads NOTHING, warns, and the caller's own
# precondition (e.g. "cc-shim requires ANTHROPIC_BASE_URL") fires normally):
#   - reject a SYMLINK (never follow — swap-attack surface)
#   - reject if NOT owned by the effective user
#   - reject if GROUP- or OTHER-WRITABLE (mode & 022 — a token-injection vector)
#   - WARN (but still load) if GROUP- or OTHER-READABLE (mode & 044 — confidentiality only)
#   - reject if perms can't be determined (stat unavailable) — can't verify ⇒ don't load
#
# Precedence: an env var already SET (non-empty) in the process WINS — the file only fills
# gaps, so a one-off `AUTOPILOT_ENDPOINT_X_TOKEN=… <cmd>` overrides the file.
#
# Usage:
#   source scripts/load-endpoints-env.sh && autopilot_load_endpoints_env
#   scripts/load-endpoints-env.sh            # executed: load default file, print a
#                                            #   NON-SECRET summary (names only) to stderr
#   scripts/load-endpoints-env.sh --init     # scaffold a mode-600 commented STUB if absent
#                                            #   (idempotent — never overwrites)
#   scripts/load-endpoints-env.sh --help
#
# Exit / return: 0 = loaded (or no file — a no-op is success) · 1 = file present but
#   rejected by the safety gate.

# Defence-in-depth: disable xtrace before any value is touched (see resolve-endpoint.sh).
set +x

# --- authoritative (managed) endpoint file -----------------------------------------------
# The root-owned file at /var/lib/hangar/managed/<account>/endpoints.env outranks the legacy
# ~/.autopilot/endpoints.env. The root and the required owner uid are constants; tests inject
# replacements ONLY through function parameters, never through environment variables.
_autopilot_managed_root_default() { printf '%s' '/var/lib/hangar/managed'; }
_autopilot_managed_uid_default() { printf '%s' '0'; }
_autopilot_managed_account_name() {
  local acct
  acct="$(id -un 2>/dev/null)" || return 1
  [ -n "$acct" ] || return 1
  printf '%s' "$acct"
}
_autopilot_managed_endpoints_file() {
  local root="${1:-$(_autopilot_managed_root_default)}"
  local account="${2:-}"
  if [ -z "$account" ]; then account="$(_autopilot_managed_account_name)" || return 1; fi
  printf '%s/%s/endpoints.env' "${root%/}" "$account"
}

# _autopilot_managed_lookup <path> — classify a lookup without conflating absence and errors.
# Sets _AE_LOOKUP to present|absent|error. Only ENOENT/ENOTDIR (stat's C-locale text) go to
# `absent`; permission/other lookup failures are `error` so callers refuse instead of falling
# back to the legacy file.
_autopilot_managed_lookup() {
  local path="$1" out rc
  _AE_LOOKUP=""; _AE_LOOKUP_ERR=""
  if [ -L "$path" ]; then _AE_LOOKUP="present"; return 0; fi
  rc=0
  out="$(LC_ALL=C stat "$path" 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ]; then _AE_LOOKUP="present"; return 0; fi
  case "$out" in
    *"No such file or directory"*|*"Not a directory"*) _AE_LOOKUP="absent" ;;
    *) _AE_LOOKUP="error"; _AE_LOOKUP_ERR="$out" ;;
  esac
  return 0
}

# _autopilot_endpoints_key_protected <key> — keys whose value must not override the managed
# file (URL / MODEL / TRANSPORT). Token/credential keys are deliberately NOT protected.
_autopilot_endpoints_key_protected() {
  case "$1" in
    ANTHROPIC_BASE_URL|ANTHROPIC_COMPATIBLE_BASE_URL|AUTOPILOT_MINIMAX_BASE_URL) return 0 ;;
    AUTOPILOT_ENDPOINT_*_URL|AUTOPILOT_ENDPOINT_*_MODEL|AUTOPILOT_ENDPOINT_*_TRANSPORT) return 0 ;;
  esac
  return 1
}

# _autopilot_endpoints_named_key <key> — classify AUTOPILOT_ENDPOINT_<NAME>_<SUFFIX>.
# Sets _AE_NAMED_NAME (uppercase) and _AE_NAMED_SUFFIX; returns 0 for a named endpoint key.
_autopilot_endpoints_named_key() {
  local key="$1" base suffix
  case "$key" in
    AUTOPILOT_ENDPOINT_*_TOKEN_FILE) suffix="_TOKEN_FILE" ;;
    AUTOPILOT_ENDPOINT_*_URL) suffix="_URL" ;;
    AUTOPILOT_ENDPOINT_*_TOKEN) suffix="_TOKEN" ;;
    AUTOPILOT_ENDPOINT_*_TRANSPORT) suffix="_TRANSPORT" ;;
    AUTOPILOT_ENDPOINT_*_MODEL) suffix="_MODEL" ;;
    *) return 1 ;;
  esac
  base="${key#AUTOPILOT_ENDPOINT_}"
  base="${base%"$suffix"}"
  [[ "$base" =~ ^[A-Za-z0-9_]+$ ]] || return 1
  _AE_NAMED_NAME="${base^^}"
  _AE_NAMED_SUFFIX="$suffix"
  return 0
}

_autopilot_endpoints_named_protected_suffix() {
  case "$1" in _URL|_MODEL|_TRANSPORT) return 0 ;; esac
  return 1
}

# _autopilot_endpoints_key_from_file <key> — 0 iff <key> was filled by a credential
# file (existing AUTOPILOT_ENDPOINTS_LOADED records every key a file exported). A key
# present before any file load is the caller's own process env, never file-sourced.
_autopilot_endpoints_key_from_file() {
  local key="$1" k list
  if [ "${_AE_FILE_SOURCED+x}" = x ]; then
    list="$_AE_FILE_SOURCED"
  else
    list="${AUTOPILOT_ENDPOINTS_LOADED:-}"
  fi
  for k in $list; do
    [ "$k" = "$key" ] && return 0
  done
  return 1
}

# _autopilot_endpoints_retained_from_map <assoc-array-name> — set _AE_RETAINED to the
# inherited AUTOPILOT_ENDPOINTS_LOADED keys whose env value is still present and equals the
# value the file provides. Keys whose value changed are treated as caller-set.
_autopilot_endpoints_retained_from_map() {
  local map_name="$1"
  local -n _rm="$map_name"
  local k out=""
  for k in ${AUTOPILOT_ENDPOINTS_LOADED:-}; do
    [ "${_rm[$k]+x}" = x ] || continue
    [ "${!k+x}" = x ] || continue
    [ "${!k}" = "${_rm[$k]}" ] || continue
    case " $out " in *" $k "*) ;; *) out="${out:+$out }$k" ;; esac
  done
  _AE_RETAINED="$out"
}

# _autopilot_endpoints_merge_loaded <space-separated-extra-keys> — merge the already
# retained keys in _AE_RETAINED with newly loaded keys into _AUTOPILOT_LOADED_ACC.
_autopilot_endpoints_merge_loaded() {
  local extra="${1:-}" out="$_AE_RETAINED" k
  for k in $extra; do
    [ -n "$k" ] || continue
    case " $out " in *" $k "*) ;; *) out="${out:+$out }$k" ;; esac
  done
  _AUTOPILOT_LOADED_ACC="$out"
}

# _autopilot_url_host_port <url> — print "<lowercase-host>|<effective-port>" for URL
# host/port comparison. Paths (including /v1 and trailing slashes), scheme case and
# host case are ignored; default ports follow the scheme (http 80, https 443).
_autopilot_url_host_port() {
  local url="${1,,}" scheme="" rest="" authority="" host="" port=""
  [ -n "$url" ] || return 1
  case "$url" in
    *://*) scheme="${url%%://*}"; rest="${url#*://}" ;;
    *) rest="$url" ;;
  esac
  authority="${rest%%[/?#]*}"
  [ -n "$authority" ] || return 1
  case "$authority" in *@*) authority="${authority##*@}" ;; esac
  case "$authority" in
    \[*\]:*)
      host="${authority#[}"; host="${host%%]:*}"
      port="${authority##*]:}" ;;
    \[*\])
      host="${authority#[}"; host="${host%]}" ;;
    *:*)
      case "${authority#*:}" in
        *:*) host="$authority" ;;
        *) host="${authority%%:*}"; port="${authority#*:}" ;;
      esac ;;
    *) host="$authority" ;;
  esac
  if [ -z "$port" ]; then
    case "$scheme" in http) port=80 ;; https) port=443 ;; esac
  fi
  [ -n "$host" ] || return 1
  printf '%s|%s' "${host,,}" "$port"
}

# _autopilot_dir_writable_by_me <dir> — 0 when this account can write <dir> via owner/group/other
# bits. Evaluated manually (not `[ -w ]`) so it behaves the same under root test runs as Node.
_autopilot_dir_writable_by_me() {
  local dir="$1" owner gid mode myuid mygid g info om
  info="$(stat -c '%u %g %a' "$dir" 2>/dev/null || stat -f '%u %g %Lp' "$dir" 2>/dev/null || printf '')"
  [ -n "$info" ] || return 0
  read -r owner gid mode <<< "$info"
  myuid="$(id -u 2>/dev/null || printf '')"
  [ -n "$myuid" ] || return 0
  om=$(( 8#${mode} ))
  if [ "$owner" = "$myuid" ] && (( om & 8#200 )); then return 0; fi
  if (( om & 8#002 )); then return 0; fi
  if (( om & 8#020 )); then
    mygid="$(id -g 2>/dev/null || printf '')"
    [ "$gid" = "$mygid" ] && return 0
    for g in $(id -G 2>/dev/null || true); do [ "$g" = "$gid" ] && return 0; done
  fi
  return 1
}

_autopilot_managed_reject() {
  _AE_MANAGED_REFUSE_REASON="$1"; shift
  printf 'load-endpoints-env: %s\n' "$*" >&2
  return 1
}

# _autopilot_managed_gate_ok <file> <root> <expected-uid> — strict gate for the authoritative
# file: regular file, not symlink, owned by expected uid (root by default), not group/other
# writable, and no parent directory up to <root> writable by this account.
_autopilot_managed_gate_ok() {
  local envfile="$1" root="${2:-$(_autopilot_managed_root_default)}" expected_uid="${3:-$(_autopilot_managed_uid_default)}"
  local owner mode dir parent root_norm
  _AE_MANAGED_REFUSE_REASON=""
  if [ -L "$envfile" ]; then
    _autopilot_managed_reject "managed_symlink" "refusing managed endpoints file (symlink): $envfile"; return 1
  fi
  if [ ! -f "$envfile" ]; then
    _autopilot_managed_reject "managed_not_regular" "refusing managed endpoints file (not a regular file): $envfile"; return 1
  fi
  owner="$(stat -c '%u' "$envfile" 2>/dev/null || stat -f '%u' "$envfile" 2>/dev/null || printf '')"
  if [ -z "$owner" ]; then
    _autopilot_managed_reject "managed_unverifiable" "refusing managed endpoints file (cannot determine owner): $envfile"; return 1
  fi
  if [ "$owner" != "$expected_uid" ]; then
    _autopilot_managed_reject "managed_owner" "refusing managed endpoints file (owner uid $owner, required $expected_uid): $envfile"; return 1
  fi
  mode="$(stat -c '%a' "$envfile" 2>/dev/null || stat -f '%Lp' "$envfile" 2>/dev/null || printf '')"
  if [ -z "$mode" ]; then
    _autopilot_managed_reject "managed_unverifiable" "refusing managed endpoints file (cannot determine permissions): $envfile"; return 1
  fi
  if (( 0"$mode" & 022 )); then
    _autopilot_managed_reject "managed_writable" "refusing managed endpoints file (group/other-writable): $envfile"; return 1
  fi
  if [ ! -r "$envfile" ]; then
    _autopilot_managed_reject "managed_read_error" "refusing managed endpoints file (unreadable): $envfile"; return 1
  fi
  dir="$(dirname "$envfile")"
  root_norm="${root%/}"
  while :; do
    if [ ! -d "$dir" ]; then
      _autopilot_managed_reject "managed_parent_unverifiable" "refusing managed endpoints file (parent directory unreadable): $dir"; return 1
    fi
    if _autopilot_dir_writable_by_me "$dir"; then
      _autopilot_managed_reject "managed_parent_writable" "refusing managed endpoints file (parent writable by this account): $dir"; return 1
    fi
    [ "$dir" = "$root_norm" ] && break
    parent="$(dirname "$dir")"
    [ "$parent" = "$dir" ] && break
    dir="$parent"
  done
  return 0
}

# Allowlisted credential var NAMES. Anything not matching is silently ignored by the parser.
# (Kept in sync with resolve-endpoint.sh's resolution contract + the two base-url overrides.)
_autopilot_endpoints_key_allowed() {
  case "$1" in
    ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN) return 0 ;;
    ANTHROPIC_COMPATIBLE_BASE_URL|ANTHROPIC_COMPATIBLE_AUTH_TOKEN) return 0 ;;
    MINIMAX_API_KEY|AUTOPILOT_MINIMAX_BASE_URL) return 0 ;;
  esac
  # AUTOPILOT_ENDPOINT_<NAME>_URL / _TOKEN / _TRANSPORT / _MODEL — NAME is [A-Za-z0-9_]+
  # (_TRANSPORT is the non-secret plaintext-private opt-in read by resolve-endpoint.sh;
  #  _MODEL is the non-secret served model id read by lib/local-impl-slot.js)
  case "$1" in
    AUTOPILOT_ENDPOINT_*_URL|AUTOPILOT_ENDPOINT_*_TOKEN|AUTOPILOT_ENDPOINT_*_TOKEN_FILE|AUTOPILOT_ENDPOINT_*_TRANSPORT|AUTOPILOT_ENDPOINT_*_MODEL)
      local base="${1#AUTOPILOT_ENDPOINT_}"
      case "$base" in *_TOKEN_FILE) base="${base%_TOKEN_FILE}" ;; *) base="${base%_*}" ;; esac
      [[ "$base" =~ ^[A-Za-z0-9_]+$ ]] && return 0 ;;
  esac
  return 1
}

# _autopilot_repo_key — a stable per-repo key for the opt-in overlay (normalized git remote
# origin URL; fallback: a hash of the repo toplevel path). Prints the key, or nothing + returns
# 1 when the cwd is not a git repo. MUST stay byte-identical to the JS twin's repoKey().
_autopilot_repo_key() {
  local url top
  url="$(git config --get remote.origin.url 2>/dev/null)" || url=""
  if [ -n "$url" ]; then
    url="${url%.git}"      # strip trailing .git
    url="${url#*://}"      # strip scheme://
    url="${url#*@}"        # strip user@ (scp-style git@host:path)
    url="${url//[!A-Za-z0-9]/_}"
    printf '%s' "$url"; return 0
  fi
  top="$(git rev-parse --show-toplevel 2>/dev/null)" || top=""
  if [ -n "$top" ]; then
    printf 'path_%s' "$(printf '%s' "$top" | cksum | cut -d' ' -f1)"; return 0
  fi
  return 1
}

# _autopilot_endpoints_gate_ok <file> — the perms safety gate for ONE credential file, WITHOUT
# parsing. Returns 0 if safe to load, 1 if rejected (warns to stderr). Split from the parse so
# the base file can be gated BEFORE any overlay is loaded (fail-closed ordering).
_autopilot_endpoints_gate_ok() {
  local envfile="$1"
  # Never follow a symlink — the target could be an attacker-controlled file.
  if [ -L "$envfile" ]; then
    printf 'load-endpoints-env: refusing symlink credential file: %s\n' "$envfile" >&2; return 1
  fi
  if [ ! -f "$envfile" ]; then
    printf 'load-endpoints-env: not a regular file, skipping: %s\n' "$envfile" >&2; return 1
  fi
  # Ownership — bash -O is TRUE iff the file is owned by the effective uid (portable, no stat).
  if [ ! -O "$envfile" ]; then
    printf 'load-endpoints-env: refusing credential file not owned by you: %s\n' "$envfile" >&2; return 1
  fi
  # Permission bits — GNU then BSD stat; empty ⇒ can't verify ⇒ fail closed.
  local mode
  mode="$(stat -c '%a' "$envfile" 2>/dev/null || stat -f '%Lp' "$envfile" 2>/dev/null || printf '')"
  if [ -z "$mode" ]; then
    printf 'load-endpoints-env: cannot determine permissions, refusing: %s\n' "$envfile" >&2; return 1
  fi
  # Force octal interpretation (leading 0). Group/other WRITE ⇒ injection vector ⇒ reject.
  if (( 0"$mode" & 022 )); then
    printf 'load-endpoints-env: refusing group/other-writable credential file (chmod 600 %s)\n' "$envfile" >&2; return 1
  fi
  # Group/other READ ⇒ confidentiality only ⇒ warn but proceed.
  if (( 0"$mode" & 044 )); then
    printf 'load-endpoints-env: WARNING credential file is group/other-readable (chmod 600 %s recommended)\n' "$envfile" >&2
  fi
  return 0
}

# _autopilot_endpoints_parse_into_env <file> — line-parse ONE ALREADY-GATED credential file into
# the env (existing non-empty env wins). Appends loaded KEY names to _AUTOPILOT_LOADED_ACC.
_autopilot_endpoints_parse_into_env() {
  local envfile="$1"
  local line key val
  # `|| [ -n "$line" ]` so a final line without a trailing newline is still processed.
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"          # strip leading whitespace
    [ -z "$line" ] && continue
    case "$line" in \#*) continue ;; esac            # comment
    case "$line" in export[[:blank:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac      # must be NAME=VALUE
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in *[![:alnum:]_]*) continue ;; esac # no trailing space / stray chars in key
    _autopilot_endpoints_key_allowed "$key" || continue
    # Strip ONE layer of matching surrounding quotes (literal — no escape processing).
    if [ "${#val}" -ge 2 ] && [ "${val:0:1}" = '"' ] && [ "${val: -1}" = '"' ]; then
      val="${val:1:${#val}-2}"
    elif [ "${#val}" -ge 2 ] && [ "${val:0:1}" = "'" ] && [ "${val: -1}" = "'" ]; then
      val="${val:1:${#val}-2}"
    fi
    # Existing non-empty env WINS — a file only fills gaps (so a base can't clobber an overlay
    # value loaded earlier, and a shell export beats both).
    if [ -z "${!key:-}" ]; then
      export "$key=$val"
      _AUTOPILOT_LOADED_ACC="${_AUTOPILOT_LOADED_ACC:+$_AUTOPILOT_LOADED_ACC }$key"
    fi
  done < "$envfile"
  return 0
}

# _autopilot_endpoints_parse_map <file> <assoc-array-name> — line-parse into an associative map
# (same grammar/allowlist/quote rule as the env parser; never sourced or evaluated).
_autopilot_endpoints_parse_map() {
  local envfile="$1"
  local -n _map="$2"
  local line key val map_fd
  _map=()
  { exec {map_fd}< "$envfile"; } 2>/dev/null || return 1
  while IFS= read -r line <&$map_fd || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    case "$line" in \#*) continue ;; esac
    case "$line" in export[[:blank:]]*) line="${line#export}"; line="${line#"${line%%[![:space:]]*}"}" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in *[![:alnum:]_]*) continue ;; esac
    _autopilot_endpoints_key_allowed "$key" || continue
    if [ "${#val}" -ge 2 ] && [ "${val:0:1}" = '"' ] && [ "${val: -1}" = '"' ]; then
      val="${val:1:${#val}-2}"
    elif [ "${#val}" -ge 2 ] && [ "${val:0:1}" = "'" ] && [ "${val: -1}" = "'" ]; then
      val="${val:1:${#val}-2}"
    fi
    _map["$key"]="$val"
  done
  { exec {map_fd}<&-; } 2>/dev/null || true
  return 0
}

# _autopilot_endpoints_legacy_map_for_drift <legacy-file> <assoc-array-name> — parse the old
# user file ONLY when it would pass the legacy gate; used solely to report drift against a
# qualified managed file. Silent (no warnings) and never touches the environment.
_autopilot_endpoints_legacy_map_for_drift() {
  local envfile="$1" map_name="$2"
  local -n _lm="$map_name"
  local owner mode myuid
  _lm=()
  _AE_LEGACY_STATUS="absent"
  _autopilot_managed_lookup "$envfile"
  case "$_AE_LOOKUP" in
    absent) return 0 ;;
    error) _AE_LEGACY_STATUS="rejected"; return 0 ;;
  esac
  if [ -L "$envfile" ]; then _AE_LEGACY_STATUS="rejected"; return 0; fi
  if [ ! -f "$envfile" ]; then _AE_LEGACY_STATUS="rejected"; return 0; fi
  myuid="$(id -u 2>/dev/null || printf '')"
  if [ -z "$myuid" ]; then _AE_LEGACY_STATUS="rejected"; return 0; fi
  owner="$(stat -c '%u' "$envfile" 2>/dev/null || stat -f '%u' "$envfile" 2>/dev/null || printf '')"
  if [ "$owner" != "$myuid" ]; then _AE_LEGACY_STATUS="rejected"; return 0; fi
  mode="$(stat -c '%a' "$envfile" 2>/dev/null || stat -f '%Lp' "$envfile" 2>/dev/null || printf '')"
  if [ -z "$mode" ]; then _AE_LEGACY_STATUS="rejected"; return 0; fi
  if (( 0"$mode" & 022 )); then _AE_LEGACY_STATUS="rejected"; return 0; fi
  if ! _autopilot_endpoints_parse_map "$envfile" "$map_name"; then
    _lm=(); _AE_LEGACY_STATUS="rejected"; return 0
  fi
  _AE_LEGACY_STATUS="ok"
  return 0
}

_autopilot_sha256_8() {
  local val="$1" out
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(printf '%s' "$val" | sha256sum | cut -d' ' -f1)"
  else
    out="$(printf '%s' "$val" | shasum -a 256 | cut -d' ' -f1)"
  fi
  printf '%s' "${out:0:8}"
}

# _autopilot_endpoints_load_file <file> — gate THEN parse (convenience for the overlay). Returns
# 1 on a gate rejection.
_autopilot_endpoints_load_file() {
  _autopilot_endpoints_gate_ok "$1" || return 1
  _autopilot_endpoints_parse_into_env "$1"
}

# autopilot_load_endpoints_env — populate the endpoint credential env from the authoritative
# managed file when present; otherwise from the by-user BASE file and (opt-in) per-repo OVERLAY.
# Test-only parameters inject the managed root / required owner uid (production uses constants).
# Sets _AE_SOURCE (managed|legacy), _AE_DRIFT (space-separated drift keys), _AE_DRIFT_KEYS (array),
# _AE_LEGACY_ONLY (space-separated legacy-only endpoint names) and _AE_ERROR (empty on success;
# a code when refused by managed policy). Returns 0 on success/no-op, 1 on a rejection.
autopilot_load_endpoints_env() {
  set +x
  local managed_root="${1:-$(_autopilot_managed_root_default)}"
  local managed_uid="${2:-$(_autopilot_managed_uid_default)}"
  local managed_account=""
  if [ -n "${3:-}" ]; then managed_account="$3"; fi
  # ${HOME:-} — a caller under `set -u` with HOME unset (e.g. `env -i`) must not crash here.
  local base="${AUTOPILOT_ENDPOINTS_ENV:-${HOME:-}/.autopilot/endpoints.env}"
  local managed_file managed_state legacy_status
  _AUTOPILOT_LOADED_ACC=""
  _AE_SOURCE="legacy"; _AE_DRIFT=""; _AE_LEGACY_ONLY=""; _AE_ERROR=""; _AE_REFUSAL_REASON=""; _AE_DRIFT_KEYS=(); _AE_DIRECT_REFUSED=""
  if [ -z "$managed_account" ]; then
    if ! managed_account="$(_autopilot_managed_account_name)"; then
      _AE_SOURCE="managed"; _AE_ERROR="managed_endpoints_refused"
      _AE_REFUSAL_REASON="managed_account_unavailable"
      printf 'load-endpoints-env: refusing managed endpoints file (cannot determine account)\n' >&2
      return 1
    fi
  fi
  if ! managed_file="$(_autopilot_managed_endpoints_file "$managed_root" "$managed_account")"; then
    _AE_SOURCE="managed"; _AE_ERROR="managed_endpoints_refused"
    _AE_REFUSAL_REASON="managed_account_unavailable"
    printf 'load-endpoints-env: refusing managed endpoints file (cannot determine account)\n' >&2
    return 1
  fi
  _autopilot_managed_lookup "$managed_file"
  managed_state="$_AE_LOOKUP"
  if [ "$managed_state" = "error" ]; then
    _AE_SOURCE="managed"; _AE_ERROR="managed_endpoints_refused"
    _AE_REFUSAL_REASON="managed_lookup_error"
    printf 'load-endpoints-env: refusing managed endpoints file (lookup error): %s\n' "$managed_file" >&2
    return 1
  fi

  # Managed file present (valid or not) takes over the endpoints it defines; the legacy file is
  # still read for legacy-only endpoints and token fallback (transition period).
  if [ "$managed_state" = "present" ]; then
    _AE_SOURCE="managed"
    if ! _autopilot_managed_gate_ok "$managed_file" "$managed_root" "$managed_uid"; then
      _AE_ERROR="managed_endpoints_refused"
      _AE_REFUSAL_REASON="${_AE_MANAGED_REFUSE_REASON:-managed_unqualified}"
      return 1
    fi
    local -A _m=() _l=() _ov=() _managed_names=() _legacy_names=() _drift_set=()
    local k name
    if ! _autopilot_endpoints_parse_map "$managed_file" _m; then
      _AE_ERROR="managed_endpoints_refused"
      _AE_REFUSAL_REASON="managed_read_error"
      printf 'load-endpoints-env: refusing managed endpoints file (read error): %s\n' "$managed_file" >&2
      return 1
    fi
    _autopilot_endpoints_legacy_map_for_drift "$base" _l
    legacy_status="${_AE_LEGACY_STATUS:-absent}"

    for k in "${!_m[@]}"; do
      if _autopilot_endpoints_named_key "$k"; then
        _managed_names["$_AE_NAMED_NAME"]=1
      fi
    done

    local overlaydir; overlaydir="$(dirname "$base")/endpoints.d"
    if [ "$legacy_status" != "rejected" ] && [ -d "$overlaydir" ]; then
      local repo_key overlayfile
      repo_key="$(_autopilot_repo_key 2>/dev/null)" || repo_key=""
      if [ -n "$repo_key" ]; then
        overlayfile="$overlaydir/$repo_key.env"
        if [ -L "$overlayfile" ] || [ -e "$overlayfile" ]; then
          if _autopilot_endpoints_gate_ok "$overlayfile"; then
            if ! _autopilot_endpoints_parse_map "$overlayfile" _ov; then _ov=(); fi
          fi
        fi
      fi
    fi

    for k in "${!_l[@]}" "${!_ov[@]}"; do
      if _autopilot_endpoints_named_key "$k"; then
        name="$_AE_NAMED_NAME"
        if [ -z "${_managed_names[$name]+x}" ]; then
          _legacy_names["${name,,}"]=1
        fi
      fi
    done

    # Drift: same key present on both sides with different values, or a protected key the
    # legacy file carries for a managed endpoint but the managed file does not write.
    for k in "${!_m[@]}"; do
      if [ "${_l[$k]+x}" = x ] && [ "${_m[$k]}" != "${_l[$k]}" ]; then
        _drift_set["$k"]=1
      fi
    done
    for k in "${!_l[@]}"; do
      if _autopilot_endpoints_named_key "$k"; then
        name="$_AE_NAMED_NAME"
        if [ -n "${_managed_names[$name]+x}" ] && [ "${_m[$k]+x}" != x ] && _autopilot_endpoints_key_protected "$k"; then
          _drift_set["$k"]=1
        fi
      fi
    done
    local -a drift=()
    if [ "${#_drift_set[@]}" -gt 0 ]; then
      while IFS= read -r k; do
        [ -n "$k" ] || continue
        drift+=("$k")
      done < <(printf '%s\n' "${!_drift_set[@]}" | LC_ALL=C sort)
    fi
    _AE_DRIFT_KEYS=("${drift[@]}")
    local joined=""
    for k in "${_AE_DRIFT_KEYS[@]+"${_AE_DRIFT_KEYS[@]}"}"; do
      joined="${joined:+$joined }$k"
      if [ "${_m[$k]+x}" = x ] && [ "${_l[$k]+x}" = x ]; then
        printf 'load-endpoints-env: DRIFT %s managed=%s legacy=%s source=legacy-file\n' \
          "$k" "$(_autopilot_sha256_8 "${_m[$k]}")" "$(_autopilot_sha256_8 "${_l[$k]}")" >&2
      else
        printf 'load-endpoints-env: DRIFT %s managed=absent legacy=%s source=legacy-file\n' \
          "$k" "$(_autopilot_sha256_8 "${_l[$k]}")" >&2
      fi
    done
    _AE_DRIFT="$joined"

    local legacy_only="" lname
    if [ "${#_legacy_names[@]}" -gt 0 ]; then
      while IFS= read -r lname; do
        [ -n "$lname" ] || continue
        legacy_only="${legacy_only:+$legacy_only }$lname"
      done < <(printf '%s\n' "${!_legacy_names[@]}" | LC_ALL=C sort)
    fi
    _AE_LEGACY_ONLY="$legacy_only"

    # Effective values the files provide (same precedence as the apply step below). Used to
    # decide whether an inherited AUTOPILOT_ENDPOINTS_LOADED key is still file-sourced.
    local -A _file_vals=()
    for k in "${!_m[@]}" "${!_ov[@]}" "${!_l[@]}"; do
      local fval="" fhave=0
      if [ "${_m[$k]+x}" = x ]; then
        fval="${_m[$k]}"; fhave=1
      else
        if _autopilot_endpoints_named_key "$k" && [ -n "${_managed_names[$_AE_NAMED_NAME]+x}" ]; then
          _autopilot_endpoints_named_protected_suffix "$_AE_NAMED_SUFFIX" && continue
        fi
        if [ "${_ov[$k]+x}" = x ] && [ -n "${_ov[$k]}" ]; then fval="${_ov[$k]}"; fhave=1
        elif [ "${_l[$k]+x}" = x ] && [ -n "${_l[$k]}" ]; then fval="${_l[$k]}"; fhave=1
        elif [ "${_ov[$k]+x}" = x ]; then fval="${_ov[$k]}"; fhave=1
        elif [ "${_l[$k]+x}" = x ]; then fval="${_l[$k]}"; fhave=1
        fi
      fi
      [ "$fhave" -eq 1 ] || continue
      _file_vals["$k"]="$fval"
    done
    _autopilot_endpoints_retained_from_map _file_vals
    _AE_FILE_SOURCED="$_AE_RETAINED"

    # Environment overrides of protected keys are refused only for managed endpoints (and for
    # non-named keys the managed file writes). Other endpoints keep legacy behavior.
    local -a refused=()
    while IFS= read -r k; do
      [ -n "$k" ] || continue
      _autopilot_endpoints_key_protected "$k" || continue
      local cur="${!k-}"
      [ -n "$cur" ] || continue
      if _autopilot_endpoints_named_key "$k"; then
        name="$_AE_NAMED_NAME"
        if [ -n "${_managed_names[$name]+x}" ] && [ "$cur" != "${_m[$k]-}" ]; then
          if [ "$_AE_NAMED_SUFFIX" = "_URL" ] && ! _autopilot_endpoints_key_from_file "$k"; then
            local _cur_hp _m_hp
            _cur_hp="$(_autopilot_url_host_port "$cur" 2>/dev/null || true)"
            _m_hp="$(_autopilot_url_host_port "${_m[$k]-}" 2>/dev/null || true)"
            if [ -n "$_cur_hp" ] && [ "$_cur_hp" = "$_m_hp" ]; then
              :
            else
              refused+=("$k")
              _AE_DIRECT_REFUSED="${_AE_DIRECT_REFUSED:+$_AE_DIRECT_REFUSED }${name,,}|$k|process-env|host_or_port_differs"
            fi
          else
            refused+=("$k")
          fi
        fi
      else
        if [ "${_m[$k]+x}" = x ] && [ "$cur" != "${_m[$k]}" ]; then refused+=("$k"); fi
      fi
    done < <(compgen -v 2>/dev/null | LC_ALL=C sort -u || true)

    # Opt-in per-repo overlay (legacy location): protected keys for managed endpoints (or
    # managed non-named keys) that differ are refused; other endpoints keep legacy behavior.
    if [ "${#_ov[@]}" -gt 0 ]; then
      while IFS= read -r k; do
        [ -n "$k" ] || continue
        _autopilot_endpoints_key_protected "$k" || continue
        if _autopilot_endpoints_named_key "$k"; then
          name="$_AE_NAMED_NAME"
          if [ -n "${_managed_names[$name]+x}" ] && [ "${_ov[$k]}" != "${_m[$k]-}" ]; then
            refused+=("$k")
          fi
        else
          if [ "${_m[$k]+x}" = x ] && [ "${_ov[$k]}" != "${_m[$k]}" ]; then refused+=("$k"); fi
        fi
      done < <(printf '%s\n' "${!_ov[@]}" | LC_ALL=C sort)
    fi
    if [ "${#refused[@]}" -gt 0 ]; then
      local refused_list
      refused_list="$(printf '%s\n' "${refused[@]}" | LC_ALL=C sort -u | tr '\n' ' ')"
      refused_list="${refused_list% }"
      _AE_ERROR="endpoint_override_refused"
      _AE_REFUSAL_REASON="$refused_list"
      if [ -n "${_AE_DIRECT_REFUSED:-}" ]; then
        local _dr_entry
        for _dr_entry in $_AE_DIRECT_REFUSED; do
          local _dr_name _dr_key _dr_src _dr_reason
          IFS='|' read -r _dr_name _dr_key _dr_src _dr_reason <<< "$_dr_entry"
          printf 'load-endpoints-env: endpoint_override_refused: %s direct_endpoint_refused endpoint=%s source=%s var=%s reason=%s\n' \
            "$_dr_key" "$_dr_name" "$_dr_src" "$_dr_key" "$_dr_reason" >&2
        done
      else
        printf 'load-endpoints-env: endpoint_override_refused: %s\n' "$refused_list" >&2
      fi
      return 1
    fi

    # Apply values without touching existing env vars (env wins; fill gaps only).
    # Managed keys are authoritative; managed-endpoint token keys fall back to overlay then
    # legacy; legacy-only endpoints and non-managed keys keep the old overlay > base order.
    local -A _all=()
    for k in "${!_m[@]}" "${!_ov[@]}" "${!_l[@]}"; do _all["$k"]=1; done
    if [ "${#_all[@]}" -gt 0 ]; then
      while IFS= read -r k; do
        [ -n "$k" ] || continue
        [ "${_file_vals[$k]+x}" = x ] || continue
        local val="${_file_vals[$k]}"
        local presence_only=0
        if _autopilot_endpoints_named_key "$k" && [ -z "${_managed_names[$_AE_NAMED_NAME]+x}" ]; then
          presence_only=1
        fi
        if [ "$presence_only" -eq 1 ]; then
          [ -z "${!k+x}" ] || continue
        else
          [ -z "${!k:-}" ] || continue
        fi
        export "$k=$val"
        _AUTOPILOT_LOADED_ACC="${_AUTOPILOT_LOADED_ACC:+$_AUTOPILOT_LOADED_ACC }$k"
      done < <(printf '%s\n' "${!_all[@]}" | LC_ALL=C sort)
    fi
    _autopilot_endpoints_merge_loaded "$_AUTOPILOT_LOADED_ACC"
    AUTOPILOT_ENDPOINTS_LOADED="$_AUTOPILOT_LOADED_ACC"
    _AE_FILE_SOURCED="$AUTOPILOT_ENDPOINTS_LOADED"
    export AUTOPILOT_ENDPOINTS_LOADED
    return 0
  fi

  # --- No managed file (transition period): legacy behavior, byte-for-byte unchanged. ---

  # Gate the base FIRST. Present-but-rejected ⇒ fail closed, load nothing.
  local base_present=0
  if [ -e "$base" ] || [ -L "$base" ]; then
    base_present=1
    _autopilot_endpoints_gate_ok "$base" || return 1
  fi

  # Opt-in per-repo overlay — ONLY if the user created the endpoints.d/ dir. When absent this is
  # a pure no-op (no git calls, byte-identical to base-only), so overlays cost nothing by default.
  local -A _ov_legacy=() _base_legacy=()
  local overlaydir; overlaydir="$(dirname "$base")/endpoints.d"
  if [ -d "$overlaydir" ]; then
    local key overlayfile
    key="$(_autopilot_repo_key 2>/dev/null)" || key=""
    if [ -n "$key" ]; then
      overlayfile="$overlaydir/$key.env"
      if [ -e "$overlayfile" ] || [ -L "$overlayfile" ]; then
        if _autopilot_endpoints_load_file "$overlayfile"; then  # best-effort; warns inside
          _autopilot_endpoints_parse_map "$overlayfile" _ov_legacy || _ov_legacy=()
        fi
      fi
    fi
  fi

  # Base values (already gated above).
  if [ "$base_present" -eq 1 ]; then
    _autopilot_endpoints_parse_map "$base" _base_legacy || _base_legacy=()
    _autopilot_endpoints_parse_into_env "$base"
  fi

  local -A _legacy_vals=()
  local lk
  for lk in "${!_base_legacy[@]}"; do _legacy_vals["$lk"]="${_base_legacy[$lk]}"; done
  for lk in "${!_ov_legacy[@]}"; do
    if [ -n "${_ov_legacy[$lk]}" ] || [ "${_legacy_vals[$lk]+x}" != x ]; then
      _legacy_vals["$lk"]="${_ov_legacy[$lk]}"
    fi
  done
  _autopilot_endpoints_retained_from_map _legacy_vals
  _autopilot_endpoints_merge_loaded "$_AUTOPILOT_LOADED_ACC"
  AUTOPILOT_ENDPOINTS_LOADED="$_AUTOPILOT_LOADED_ACC"
  _AE_FILE_SOURCED="$AUTOPILOT_ENDPOINTS_LOADED"
  export AUTOPILOT_ENDPOINTS_LOADED
  return 0
}

# autopilot_init_endpoints_env — idempotently scaffold a mode-600 commented STUB (no secrets)
# at the canonical path if absent, by COPYING the tracked canonical template
# `endpoints.env.example` shipped alongside this script (single source of truth). If the
# template is somehow absent (partial install) it falls back to a minimal inline stub + warns.
# Never clobbers an existing file. Returns 0 (created OR already-present), 1 on a write failure.
autopilot_init_endpoints_env() {
  set +x
  local envfile="${AUTOPILOT_ENDPOINTS_ENV:-${HOME:-}/.autopilot/endpoints.env}"
  if [ -e "$envfile" ] || [ -L "$envfile" ]; then
    printf 'load-endpoints-env: already exists, not overwriting: %s\n' "$envfile" >&2
    return 0
  fi
  local dir; dir="$(dirname "$envfile")"
  # -m 700 on the credential dir (matches the CLI's mkdir mode) so the endpoint filenames aren't
  # world/group-listable; the files themselves are 600.
  mkdir -p -m 700 "$dir" 2>/dev/null || mkdir -p "$dir" 2>/dev/null || { printf 'load-endpoints-env: cannot create %s\n' "$dir" >&2; return 1; }
  # Locate the tracked canonical template (ships in the same dir as this script).
  local selfdir template=""
  selfdir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)" || selfdir=""
  [ -n "$selfdir" ] && [ -f "$selfdir/endpoints.env.example" ] && template="$selfdir/endpoints.env.example"
  # umask 077 so the transient file is private from creation; chmod 600 belt-and-braces.
  local old_umask; old_umask="$(umask)"; umask 077
  if [ -n "$template" ]; then
    cp "$template" "$envfile" 2>/dev/null || { umask "$old_umask" 2>/dev/null; printf 'load-endpoints-env: cannot write %s\n' "$envfile" >&2; return 1; }
  else
    printf 'load-endpoints-env: WARNING canonical template endpoints.env.example not found; writing a minimal stub\n' >&2
    cat > "$envfile" <<'STUB' || { umask "$old_umask" 2>/dev/null; printf 'load-endpoints-env: cannot write %s\n' "$envfile" >&2; return 1; }
# ~/.autopilot/endpoints.env — mode 600. Fill AUTOPILOT_ENDPOINT_<NAME>_URL + _TOKEN (never commit).
# See docs/guide/installation.md § Heterogeneous engine credentials.
STUB
  fi
  umask "$old_umask" 2>/dev/null || true
  chmod 600 "$envfile" 2>/dev/null || true
  printf 'load-endpoints-env: created %s (chmod 600; edit to add tokens)\n' "$envfile" >&2
  return 0
}

# Executed directly (not sourced) ⇒ run against the default file + print a NON-SECRET summary.
if [ "${BASH_SOURCE[0]:-$0}" = "$0" ]; then
  case "${1:-}" in
    --help|-h) sed -n '2,40p' "$0" | sed 's/^#\{0,1\} \{0,1\}//'; exit 0 ;;
    --init) autopilot_init_endpoints_env; exit $? ;;
    --repo-key) _autopilot_repo_key && printf '\n' || exit 1; exit 0 ;;
    "") ;;
    *) printf 'unknown argument: %s\n' "$1" >&2; exit 2 ;;
  esac
  autopilot_load_endpoints_env; _rc=$?
  if [ "$_rc" -eq 0 ]; then
    printf 'load-endpoints-env: loaded [%s]\n' "${AUTOPILOT_ENDPOINTS_LOADED:-}" >&2
  fi
  exit "$_rc"
fi
