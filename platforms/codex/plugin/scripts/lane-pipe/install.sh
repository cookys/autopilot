#!/usr/bin/env bash
# Configure this checkout and verify the same named local gateway used by dispatch.
set -euo pipefail
umask 077
source "$(dirname "$0")/common.sh"
usage() {
  echo "usage: install.sh --seat ADDRESS --repo PATH --hetero-clone PATH --worktree-root PATH --state-dir PATH --endpoint NAME --quota N [--session ID] [--model MODEL] [--terra-model MODEL] [--reviewers RUNNER:MODEL,...] [--base REF] [--live-pin PATH] [--local-family NAME] [--grok-model MODEL]" >&2
  exit 2
}
SEAT='' REPO='' HETERO_CLONE='' WORKTREE_ROOT='' STATE='' ENDPOINT='' LANE_TARGET=''
while (( $# )); do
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

mkdir -p -- "$(dirname "$LANE_PIPE_CONFIG")" "$WORKTREE_ROOT" "$STATE"/{runs/rbt,briefs,rev}
config=$(printf '%s=%q\n' \
  SEAT "$SEAT" SESSION "$SESSION" REPO "$REPO" HETERO_CLONE "$HETERO_CLONE" \
  WORKTREE_ROOT "$WORKTREE_ROOT" STATE "$STATE" ENDPOINT "$ENDPOINT" MODEL "$MODEL" \
  LOCAL_FAMILY "$LOCAL_FAMILY" BASE "$BASE" LANE_TARGET "$LANE_TARGET" \
  TERRA_MODEL "$TERRA_MODEL" GROK_MODEL "$GROK_MODEL" REVIEWERS "$REVIEWERS" LIVE_PIN "$LIVE_PIN")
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
