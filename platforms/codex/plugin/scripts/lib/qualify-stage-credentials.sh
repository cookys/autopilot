#!/usr/bin/env bash
#
# Staging helpers for evidence/*/administration/*/run.sh recipes.
# Credential helpers now reseed and detect drift via a source hash stamp so
# rotated OAuth/session/API secrets do not silently remain stale during runs.

qualify_stage_credential() {
  local staged_file=${1-}
  local real_file=${2-}
  local mode=${3-}
  local real_sha=""
  local staged_sha=""

  # A missing source is a no-op before any guard, hash, plan check or copy:
  # API-key-only hosts have no credential files and recipes call this
  # unconditionally, so it must return 0 silently.
  if [ ! -f "$real_file" ]; then
    return 0
  fi

  # Kimi account login (credentials/ or oauth/ under .kimi-code) holds a
  # refreshable credential that rotates on every use; a staged copy can
  # invalidate the original. Refuse in plan and execute alike, with the same
  # reason as cleanroom-launch.sh's copy_runner_credentials. Config/device
  # files under .kimi-code still stage via qualify_stage_identity. The "/"
  # prefix also catches relative paths like .kimi-code/credentials/...
  case "/$real_file" in
    */.kimi-code/credentials/*|*/.kimi-code/oauth/*)
      echo "kimi 帳號登入的副本可能弄失效正本，隔離環境暫不支援（見 docs/dev/login-copies.md）" >&2
      return 1
      ;;
  esac

  real_sha="$(sha256sum -- "$real_file" | awk '{print $1}')"

  if [ -f "${staged_file}.source.sha256" ]; then
    staged_sha="$(cat "${staged_file}.source.sha256")"
  fi

  if [ "$mode" = "plan" ]; then
    # A staged credential with no stamp has no proven match to the live source
    # (legacy copies from before stamping — the exact D7 stale-material case):
    # treat it as drift, not as a pass.
    if [ -f "$staged_file" ] && { [ ! -f "${staged_file}.source.sha256" ] || [ "$staged_sha" != "$real_sha" ]; }; then
      echo "run.sh: staged credential drift: $staged_file" >&2
      return 1
    fi
    return 0
  fi

  if [ ! -f "$staged_file" ] || [ "$staged_sha" != "$real_sha" ]; then
    cp -- "$real_file" "$staged_file"
    chmod 600 "$staged_file" || true
    echo "$real_sha" >"${staged_file}.source.sha256"
  fi

  return 0
}

# qualify_stage_identity <staged> <real>: identity/config files (installation id, device id, config.toml).
# Same source-sha stamp as qualify_stage_credential (<staged>.source.sha256): the staged copy is refreshed only when
# the real file changed since it was staged (or the copy has no stamp), so a change the exam makes to the staged copy
# survives until the source itself changes. A missing real file leaves the staged copy untouched.
qualify_stage_identity() {
  local staged_file=${1-}
  local real_file=${2-}
  local real_sha="" staged_sha="" had_stamp=0

  [ -f "$real_file" ] || return 0

  real_sha="$(sha256sum -- "$real_file" | awk '{print $1}')"
  if [ -f "${staged_file}.source.sha256" ]; then
    had_stamp=1
    staged_sha="$(cat "${staged_file}.source.sha256")"
  fi

  if [ -f "$staged_file" ] && [ "$had_stamp" = 0 ] && ! cmp -s -- "$staged_file" "$real_file"; then
    echo "qualify: staged identity file has no source stamp and differs from the real file, refreshed from source: $staged_file" >&2
  fi

  if [ ! -f "$staged_file" ] || [ "$staged_sha" != "$real_sha" ]; then
    cp -- "$real_file" "$staged_file" || return 0
    echo "$real_sha" >"${staged_file}.source.sha256"
  fi

  return 0
}
