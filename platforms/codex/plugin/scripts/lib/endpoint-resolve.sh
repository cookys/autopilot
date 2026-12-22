# endpoint-resolve.sh — one shared endpoint-resolution path for the dispatch rails.
#
# Sourceable helper extracted from dispatch-author.sh (01M9K9EM79K96S5PTNVZQ6WQER) so the rails
# never hand-build a resolver call: dispatch-author.sh (cc-shim / anthropic-compatible) and
# dispatch-readback.sh (local checker seat) resolve a NAMED endpoint through this one function.
#
# Usage:
#   . scripts/lib/endpoint-resolve.sh            # defines endpoint_resolve_named (no side effects)
#   endpoint_resolve_named <name> [--with-file-token]
#
#   --with-file-token enables the file-credential step: when the endpoint's
#   AUTOPILOT_ENDPOINT_<NAME>_TOKEN is unset but _TOKEN_FILE is set, the token file is read (this
#   was dispatch-author's original cc-shim-only contract). Without the flag the resolver is called
#   bare, exactly as a rail that never had a token-file story called it before.
#
# What it does, in order:
#   1. Validates the name ([A-Za-z0-9_]+ — resolve-endpoint.sh's own contract).
#   2. Loads the canonical endpoints env (scripts/load-endpoints-env.sh, best-effort: an absent or
#      gate-rejected file is a no-op and the caller's own readiness check still fires).
#   3. File-credential step (only with --with-file-token): reads the token file through
#      lib/load-endpoints-env.js resolveTokenFromFile (strict: regular file, owner, mode <= 0600,
#      no symlink follow). The VALUE goes only into endpoint_resolve_file_token — a shell variable,
#      never stdout, never a log, never exported.
#   4. Calls resolve-endpoint.sh <name>. Readiness = the resolver's EXIT CODE (0=ready), not a
#      stdout grep (spoofable by attacker-controlled field content); the exit code is the
#      authoritative fail-closed signal. With a file token the literal placeholder "present" is
#      injected under AUTOPILOT_ENDPOINT_<NAME>_TOKEN so the resolver marks token_present=true
#      without the real value ever entering the child's environment (dispatch-author's historical
#      contract, byte-preserved).
#
# Return: 0 = the call completed (ready OR not-ready — check endpoint_resolve_rc) · 1 = a
# file-credential failure or an unreadable resolver (endpoint_resolve_error set; the resolver was
# NOT called for a file-credential failure) · 2 = usage/lib error (endpoint_resolve_error set).
# A not-ready resolver result is still return 0: the caller reads endpoint_resolve_json /
# endpoint_resolve_rc / endpoint_resolve_error and decides — dispatch-author historically continued
# on the resolver's rc to run its own token_present checks before dying.
#
# Outputs (globals):
#   endpoint_resolve_json         resolve-endpoint.sh stdout (metadata only, never a token value)
#   endpoint_resolve_rc           resolve-endpoint.sh exit code
#   endpoint_resolve_file_token   the file-token VALUE when step 3 read one (shell-only, never
#                                 printed; the caller may use it as a bearer)
#   endpoint_resolve_error        non-empty reason text when a step failed; every message carries a
#                                 trailing "hint: ..." line naming the ENV VAR NAMES involved,
#                                 never a value
#   endpoint_resolve_error_kind   machine-readable kind, so a caller that must keep its own
#                                 historical message (dispatch-author's 缺權杖 / 權杖檔權限過寬)
#                                 can still append the hint:
#                                 "" | "name_invalid" | "lib_unreadable" | "token_missing" |
#                                 "token_file_perm" | "resolve_failed"
#
# Failure messages: endpoint_resolve_error holds "<context> hint: <var names...>"; callers print or
# embed it as-is. The hint lines are the operator's fix instructions (which var to set), so they
# are part of the contract, not decoration.
#
# SECRET HYGIENE: set +x at entry (an inherited bash -x must not leak a token value through an
# assignment trace); no token VALUE is ever echoed, exported, or handed to the resolver's process
# environment. The file token travels in a shell variable only.

set +x

# endpoint_resolve_self_dir — the scripts/ dir this lib sits in (one level up from lib/).
endpoint_resolve_self_dir() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || here=""
  [ -n "$here" ] && dirname "$here"
}

endpoint_resolve_named() {
  set +x
  endpoint_resolve_json=""; endpoint_resolve_rc=1; endpoint_resolve_file_token=""
  endpoint_resolve_error=""; endpoint_resolve_error_kind=""

  local name="${1:-}" with_file_token=0 managed_root="" managed_uid=""
  shift || true
  while [ $# -gt 0 ]; do
    case "$1" in
      --with-file-token) with_file_token=1; shift ;;
      --managed-root) [ $# -ge 2 ] || { endpoint_resolve_error="endpoint_resolve_named: --managed-root requires a value"; endpoint_resolve_error_kind="name_invalid"; return 2; }; managed_root="$2"; shift 2 ;;
      --managed-uid) [ $# -ge 2 ] || { endpoint_resolve_error="endpoint_resolve_named: --managed-uid requires a value"; endpoint_resolve_error_kind="name_invalid"; return 2; }; managed_uid="$2"; shift 2 ;;
      *) shift ;;
    esac
  done

  if [ -z "$name" ]; then
    endpoint_resolve_error="endpoint_resolve_named: endpoint name required"
    endpoint_resolve_error_kind="name_invalid"
    return 2
  fi
  if ! [[ "$name" =~ ^[A-Za-z0-9_]+$ ]]; then
    # resolve-endpoint.sh rejects the same shape; fail here first so the hint names the right var.
    endpoint_resolve_error="endpoint '$name' is not a valid endpoint name (allowed: [A-Za-z0-9_]+)"
    endpoint_resolve_error_kind="name_invalid"
    return 2
  fi

  local self_dir; self_dir="$(endpoint_resolve_self_dir)"
  if [ -z "$self_dir" ]; then
    endpoint_resolve_error="endpoint_resolve_named: cannot locate the scripts/ dir beside lib/ hint: reinstall the scripts/ tree (lib/endpoint-resolve.sh must sit beside resolve-endpoint.sh)"
    endpoint_resolve_error_kind="lib_unreadable"
    return 2
  fi
  local resolver="$self_dir/resolve-endpoint.sh"
  if [ ! -r "$resolver" ]; then
    endpoint_resolve_error="endpoint_resolve_named: resolver unreadable: $resolver hint: restore scripts/resolve-endpoint.sh beside lib/endpoint-resolve.sh"
    endpoint_resolve_error_kind="lib_unreadable"
    return 1
  fi

  # Step 2 — endpoints env. The managed file outranks the legacy file; a managed refusal is
  # fail-closed and must not be swallowed. A legacy rejection keeps its historical best-effort
  # behavior (resolver then fails readiness normally).
  if [ -r "$self_dir/load-endpoints-env.sh" ]; then
    # shellcheck source=/dev/null
    . "$self_dir/load-endpoints-env.sh"
    local _load_rc=0
    case "${managed_root:+set}" in
      set)
        if [ -n "$managed_uid" ]; then
          autopilot_load_endpoints_env "$managed_root" "$managed_uid" || _load_rc=$?
        else
          autopilot_load_endpoints_env "$managed_root" || _load_rc=$?
        fi
        ;;
      *)
        autopilot_load_endpoints_env || _load_rc=$?
        ;;
    esac
    if [ "$_load_rc" -ne 0 ] && [ -n "${_AE_ERROR:-}" ]; then
      endpoint_resolve_error="endpoint '$name' refused: ${_AE_ERROR} hint: obey the root-managed endpoint policy; remove conflicting URL/model/transport overrides (never print values)"
      endpoint_resolve_error_kind="${_AE_ERROR}"
      return 1
    fi
  fi

  local name_uc="${name^^}"
  local ns_token_var="AUTOPILOT_ENDPOINT_${name_uc}_TOKEN"
  local ns_token_file_var="${ns_token_var}_FILE"

  # Step 3 — file credential (dispatch-author's original condition, verbatim): TOKEN unset +
  # TOKEN_FILE set, and only when the caller asked for the file story.
  if [ "$with_file_token" -eq 1 ] && [ -z "${!ns_token_var-}" ] && [ -n "${!ns_token_file_var-}" ]; then
    if [ ! -r "$self_dir/lib/load-endpoints-env.js" ]; then
      endpoint_resolve_error="endpoint '$name' token file unreadable: lib/load-endpoints-env.js missing hint: set $ns_token_var to the token itself (never print the value)"
      endpoint_resolve_error_kind="token_file_perm"
      return 1
    fi
    # rc 2 = the file is missing or empty; rc 3 = perm too wide / unreadable. Same exits as author.
    local file_token file_rc
    file_token="$(node -e 'const r=require(process.argv[1]).resolveTokenFromFile(process.argv[2],process.env); if(typeof r === "string") process.stdout.write(r); else process.exit(r.error === "missing" ? 2 : 3)' "$self_dir/lib/load-endpoints-env.js" "$name" 2>/dev/null)"
    file_rc=$?
    if [ "$file_rc" -ne 0 ]; then
      if [ "$file_rc" -eq 2 ]; then
        endpoint_resolve_error="endpoint '$name' has no token: the file named by $ns_token_file_var is missing or empty hint: create it with mode 0600, or set $ns_token_var to the token itself (never print the value)"
        endpoint_resolve_error_kind="token_missing"
      else
        endpoint_resolve_error="endpoint '$name' token file is group/other-readable or unreadable hint: chmod 600 the file named by $ns_token_file_var, or set $ns_token_var to the token itself (never print the value)"
        endpoint_resolve_error_kind="token_file_perm"
      fi
      return 1
    fi
    endpoint_resolve_file_token="$file_token"
  fi

  # Step 4 — readiness = the resolver's EXIT CODE (0=ready), not a stdout grep. With a file token
  # the placeholder "present" pins token_present without the real value entering the child env.
  if [ -n "$managed_root" ]; then
    # TEST-ONLY function-parameter injection: run the resolver's sourceable functions with the
    # injected managed root/uid (never an env-var override on the production CLI path).
    local _lib_cmd='dir="$1"; root="$2"; uid="$3"; name="$4"; export RESOLVE_ENDPOINT_FUNCS_ONLY=1; . "$dir/resolve-endpoint.sh"; endpoints_file_fallback "$root" "$uid" || true; resolve_single "$name"; rc=$?; emit_result_json; exit "$rc"'
    if [ -n "$endpoint_resolve_file_token" ]; then
      endpoint_resolve_json="$(env "${ns_token_var}=present" bash -c "$_lib_cmd" _ "$self_dir" "$managed_root" "${managed_uid:-0}" "$name" 2>/dev/null)"
    else
      endpoint_resolve_json="$(bash -c "$_lib_cmd" _ "$self_dir" "$managed_root" "${managed_uid:-0}" "$name" 2>/dev/null)"
    fi
  elif [ -n "$endpoint_resolve_file_token" ]; then
    endpoint_resolve_json="$(env "${ns_token_var}=present" "$resolver" "$name" 2>/dev/null)"
  else
    endpoint_resolve_json="$("$resolver" "$name" 2>/dev/null)"
  fi
  endpoint_resolve_rc=$?

  # A not-ready resolver result is NOT a function failure (return 0): the caller decides, exactly
  # as it did when it called the resolver inline. endpoint_resolve_error still carries the reason
  # (with the hint) for callers that die on rc != 0.
  if [ "$endpoint_resolve_rc" -ne 0 ]; then
    local missing
    missing="$(printf '%s' "$endpoint_resolve_json" | sed -n 's/.*\("missing":\[[^]]*\]\).*/\1/p')"
    if [ -n "$endpoint_resolve_file_token" ]; then
      endpoint_resolve_error="endpoint '$name' did not resolve (rc ${endpoint_resolve_rc})${missing:+ $missing} hint: the token file named by $ns_token_file_var was read but the endpoint still did not resolve; check AUTOPILOT_ENDPOINT_${name_uc}_URL and $ns_token_var (never print token values)"
    else
      endpoint_resolve_error="endpoint '$name' did not resolve (rc ${endpoint_resolve_rc})${missing:+ $missing} hint: set AUTOPILOT_ENDPOINT_${name_uc}_URL and $ns_token_var (or $ns_token_file_var pointing at a mode-0600 file), or fill ~/.autopilot/endpoints.env (never print token values)"
    fi
    endpoint_resolve_error_kind="resolve_failed"
  fi
  return 0
}