#!/usr/bin/env bash
# Sourced by lane-pipe entry points. The config is a trusted Bash assignment file.
BIN=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) || exit 1
LANE_PIPE_CONFIG=$(realpath -m -- "${LANE_PIPE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/autopilot/lane-pipe.env}") || exit 1
if [[ ${BASH_SOURCE[1]:-} != */install.sh && ${BASH_SOURCE[1]:-} != install.sh ]]; then
  [[ -f $LANE_PIPE_CONFIG ]] || {
    echo "lane-pipe: config file not found: $LANE_PIPE_CONFIG (create it with scripts/lane-pipe/install.sh, or point LANE_PIPE_CONFIG at an existing file; see scripts/lane-pipe/README.md)" >&2
    exit 1
  }
  source "$LANE_PIPE_CONFIG" || exit 1
  : "${STATE:?missing STATE in lane-pipe config}"
fi
AP=${AP:-$(cd "$BIN/../.." && pwd -P)}
SESSION=${SESSION:-${FLEET_SESSION:-${AUTOPILOT_SESSION:-}}}
BASE=${BASE:-origin/develop}
LANE_TARGET=${LANE_TARGET:-16}
# MODEL from the environment or the config file stands as-is. Otherwise the default local
# seat comes from the model table (model-pool.js local-seat); the literal below is ONLY used
# when the table is unreadable (builtin). A readable table with no local seat leaves MODEL
# empty, and launch.sh / install.sh refuse to dispatch without a model.
# Called by the entry points that need MODEL, never at load: a model-table read asks fleet.
lane_pipe_default_model() {
  if [ -z "${MODEL:-}" ]; then
    _lane_model_seat="$(node "$AP/scripts/lib/model-pool.js" local-seat 2>/dev/null)" || _lane_model_seat="builtin"
    case "$_lane_model_seat" in
      none) MODEL="" ;;
      table*) MODEL="$(printf '%s' "$_lane_model_seat" | awk -F'\t' '{print $2}')" ;;
      *) MODEL="qwen4-a3b" ;; # 只在模型表讀不到時用
    esac
    unset _lane_model_seat
  fi
  export MODEL
}
TERRA_MODEL=${TERRA_MODEL:-gpt-6.1-terra}
REVIEWERS=${REVIEWERS:-codex:$TERRA_MODEL,agy:gemini-4-neon-high}
LIVE_PIN=${LIVE_PIN:-$HOME/.local/share/fleet/current}
LOCAL_FAMILY=${LOCAL_FAMILY:-qwen}
GROK_MODEL=${GROK_MODEL:-grok-4.7}
SWEEP_INTERVAL_S=${SWEEP_INTERVAL_S:-60}
# Scratch directories live outside the worktree by construction; tests that
# unset TMPDIR still get a valid location instead of aborting at startup.
TMPDIR=${TMPDIR:-/tmp}
export TMPDIR
# Candidate isolation. Candidate-controlled code (npm lifecycle scripts and
# pool validation scripts) runs inside the sandbox with the candidate tree
# read-only; trusted gate entry points stay on the host. CANDIDATE_SANDBOX=0
# is an explicit operator opt-out for hosts where the sandbox cannot run; the
# sandbox runner refuses candidate code without it.
CANDIDATE_SANDBOX=${CANDIDATE_SANDBOX:-1}
export CANDIDATE_SANDBOX
export BIN LANE_PIPE_CONFIG AP STATE REPO HETERO_CLONE WORKTREE_ROOT SEAT SESSION BASE
export LANE_TARGET ENDPOINT MODEL TERRA_MODEL REVIEWERS LIVE_PIN LOCAL_FAMILY LIVE_SHA SWEEP_INTERVAL_S
export TICKET_RUN_TEST_GATE_CMD TICKET_RUN_TEST_GATE_TIMEOUT

# next_engine <engine> — the in-pipeline successor for a dead implementation
# engine (Fleet-Task 01MAZZKQ19TJE061YNX5QVBPF2): local -> codex, codex -> none.
# launch.sh only runs local/codex runners, so there is no successor past codex
# (a grok launch path deliberately does not exist).
next_engine() {
  case "${1:-local}" in
    local) echo codex ;;
    *) echo none ;;
  esac
}
