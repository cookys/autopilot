#!/usr/bin/env bash
set -eu
source "$(dirname "$0")/common.sh"
exec node "$BIN/runs.js" readout "$@"
