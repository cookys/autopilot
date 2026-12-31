#!/usr/bin/env bash
# Configure this checkout and verify the same named local gateway used by dispatch.
set -euo pipefail
umask 077
source "$(dirname "$0")/common.sh"
usage() {
  echo "usage: install.sh --seat ADDRESS --repo PATH --hetero-clone PATH --worktree-root PATH --state-dir PATH --endpoint NAME --quota N [--session ID] [--model MODEL] [--terra-model MODEL] [--reviewers RUNNER:MODEL,...] [--base REF] [--live-pin PATH] [--local-family NAME] [--grok-model MODEL] [--dry-run] [--apply]" >&2
  exit 2
}
SEAT='' REPO='' HETERO_CLONE='' WORKTREE_ROOT='' STATE='' ENDPOINT='' LANE_TARGET=''
DRY_RUN=0 APPLY=0
while (( $# )); do
  case $1 in
    --dry-run) DRY_RUN=1; shift; continue ;;
    --apply) APPLY=1; shift; continue ;;
  esac
  [[ $# -ge 2 && -n $2 ]] || usage
  case $1 in
    --seat) SEAT=$2 ;;
    --repo) REPO=$(realpath -e -- "$2") ;;
    --hetero-clone) HETERO_CLONE=$(realpath -e -- "$2") ;;
    --worktree-root) WORKTREE_ROOT=$(realpath -m -- "$2") ;;
    --state-dir) STATE=$(realpath -m -- "$2") ;;
    --endpoint) ENDPOINT=$2 ;;
    --quota) LANE_TARGET=$2 ;;
    --session) SESSION=$2 ;;
    --base) BASE=$2 ;;
    --live-pin) LIVE_PIN=$(realpath -ms -- "$2") ;;
    --model) MODEL=$2 ;;
    --terra-model) TERRA_MODEL=$2 ;;
    --local-family) LOCAL_FAMILY=$2 ;;
    --grok-model) GROK_MODEL=$2 ;;
    --reviewers) REVIEWERS=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[[ -n $SEAT && -d $REPO && -d $HETERO_CLONE && -n $WORKTREE_ROOT && -n $STATE &&
   $ENDPOINT =~ ^[a-zA-Z0-9_]+$ && $LANE_TARGET =~ ^[1-9][0-9]*$ ]] || usage
lane_pipe_default_model
# A readable model table with no local seat leaves MODEL empty (common.sh); the config must
# never carry an empty MODEL — fail loudly instead of writing it.
[[ -n $MODEL ]] || { echo "install.sh: MODEL is empty (model table lists no local seat); pass --model MODEL" >&2; exit 2; }

# The hetero clone must carry a nonblank git identity (local, global or system)
# for dispatch commits; check both keys before any config is written. Exit
# status alone is not enough: git config returns 0 for an explicitly empty
# value, and a commit then rejects the empty ident name. Whitespace-only
# values pass -n but Git still rejects them, so require at least one
# non-whitespace character per key in addition to a successful lookup.
git_identity_missing=0
git_identity_has_nonblank() {
  local value
  value=$(git -C "$HETERO_CLONE" config "$1" 2>/dev/null) || return 1
  [[ $value =~ [^[:space:]] ]]
}
git_identity_has_nonblank user.name || git_identity_missing=1
git_identity_has_nonblank user.email || git_identity_missing=1
if (( git_identity_missing )); then
  echo "hetero clone 缺 git 身分：git -C $HETERO_CLONE config user.name <name>; git -C $HETERO_CLONE config user.email <email>" >&2
  exit 1
fi
echo "git identity ok"

gateway_ready() (
  source "$AP/scripts/lib/local-sandbox-endpoint.sh" || exit 1
  local_sandbox_endpoint_listed "$ENDPOINT" || exit 1
  source "$AP/scripts/load-endpoints-env.sh" || exit 1
  autopilot_load_endpoints_env || true
  [ -n "${_AE_ERROR:-}" ] && return 2
  source "$AP/scripts/lib/endpoint-probe.sh" || exit 1
  AUTOPILOT_ENDPOINT_PREPROBE=on endpoint_preprobe "$ENDPOINT" "$MODEL" strict
  [[ $PROBE_DECISION == ok ]]
)
failed=0
check() {
  local label=$1
  shift
  if "$@" >/dev/null 2>&1; then echo "$label ok"
  else echo "$label failed"; failed=1; fi
}
check dispatch-hetero.sh test -x "$AP/scripts/dispatch-hetero.sh"
check fleet command -v fleet
check node command -v node
check git command -v git
check gateway gateway_ready
(( failed == 0 )) || exit 1

# Interval comes from the environment, else the existing seat config, else the
# common.sh default. Read it before rewriting the config so a re-run keeps the
# operator's SWEEP_INTERVAL_S.
if [[ -f $LANE_PIPE_CONFIG ]]; then
  _cfg_interval=$(
    SWEEP_INTERVAL_S=
    # shellcheck disable=SC1090
    source "$LANE_PIPE_CONFIG"
    printf '%s' "${SWEEP_INTERVAL_S:-}"
  )
  [[ -n ${_cfg_interval} ]] && SWEEP_INTERVAL_S=$_cfg_interval
  unset _cfg_interval
fi
SWEEP_INTERVAL_S=${SWEEP_INTERVAL_S:-60}
[[ $SWEEP_INTERVAL_S =~ ^[1-9][0-9]*$ ]] || {
  echo "SWEEP_INTERVAL_S must be a positive integer" >&2
  exit 1
}

quote_unit() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//%/%%}
  printf '%s' "$s"
}
SWEEP_SH=$(realpath -e -- "$AP/scripts/refill-sweep.sh")
UNIT_DIR=$(realpath -m -- "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user")
SERVICE_UNIT=$UNIT_DIR/refill-sweep.service
TIMER_UNIT=$UNIT_DIR/refill-sweep.timer
render_service() {
  local quoted
  quoted=$(quote_unit "$SWEEP_SH")
  cat <<UNIT
[Unit]
Description=Lane-pipe periodic refill sweep

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash "$quoted"
UNIT
}
render_timer() {
  cat <<UNIT
[Unit]
Description=Lane-pipe periodic refill sweep timer

[Timer]
OnBootSec=30s
OnActiveSec=30s
OnUnitActiveSec=${SWEEP_INTERVAL_S}s
Persistent=true
Unit=refill-sweep.service

[Install]
WantedBy=timers.target
UNIT
}
service_body=$(render_service)
timer_body=$(render_timer)

if (( DRY_RUN )); then
  printf '%s\n' "$SERVICE_UNIT"
  printf '%s\n' "$service_body"
  printf '%s\n' "$TIMER_UNIT"
  printf '%s\n' "$timer_body"
  exit 0
fi

mkdir -p -- "$(dirname "$LANE_PIPE_CONFIG")" "$WORKTREE_ROOT" "$STATE"/{runs/rbt,briefs,rev}
config=$(printf '%s=%q\n' \
  SEAT "$SEAT" SESSION "$SESSION" REPO "$REPO" HETERO_CLONE "$HETERO_CLONE" \
  WORKTREE_ROOT "$WORKTREE_ROOT" STATE "$STATE" ENDPOINT "$ENDPOINT" MODEL "$MODEL" \
  LOCAL_FAMILY "$LOCAL_FAMILY" BASE "$BASE" LANE_TARGET "$LANE_TARGET" \
  TERRA_MODEL "$TERRA_MODEL" GROK_MODEL "$GROK_MODEL" REVIEWERS "$REVIEWERS" LIVE_PIN "$LIVE_PIN" \
  SWEEP_INTERVAL_S "$SWEEP_INTERVAL_S")
if cmp -s - "$LANE_PIPE_CONFIG" <<< "$config"; then
  echo "unchanged $LANE_PIPE_CONFIG"
else
  tmp=$(mktemp "$LANE_PIPE_CONFIG.XXXXXX")
  trap 'unlink "$tmp"' EXIT
  printf '%s\n' "$config" > "$tmp"
  mv -T -- "$tmp" "$LANE_PIPE_CONFIG"
  trap - EXIT
  echo "configured $LANE_PIPE_CONFIG"
fi

unit_drift=0
check_unit() {
  local path=$1 body=$2
  if [[ ! -e $path ]]; then
    return 1
  fi
  if cmp -s - "$path" <<< "$body"; then
    echo "unchanged $path"
    return 0
  fi
  echo "drift $path"
  unit_drift=1
  return 0
}
write_unit() {
  local path=$1 body=$2
  mkdir -p -- "$UNIT_DIR"
  tmp=
  trap '[[ -n ${tmp:-} ]] && unlink "$tmp"' EXIT
  tmp=$(mktemp "$path.XXXXXX")
  printf '%s\n' "$body" > "$tmp"
  mv -T -- "$tmp" "$path"
  trap - EXIT
  echo "installed $path"
}

units_present=0
[[ -e $SERVICE_UNIT || -e $TIMER_UNIT ]] && units_present=1
if (( units_present )); then
  check_unit "$SERVICE_UNIT" "$service_body" || { echo "drift $SERVICE_UNIT"; unit_drift=1; }
  check_unit "$TIMER_UNIT" "$timer_body" || { echo "drift $TIMER_UNIT"; unit_drift=1; }
  (( unit_drift == 0 )) || exit 1
elif (( APPLY )); then
  write_unit "$SERVICE_UNIT" "$service_body"
  write_unit "$TIMER_UNIT" "$timer_body"
fi
