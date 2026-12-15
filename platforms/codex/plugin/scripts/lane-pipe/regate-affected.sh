#!/usr/bin/env bash
# regate-affected.sh <worktree> — run the trusted affected-suites gate there.
set -eu
source "$(dirname "$0")/common.sh"
cd "$1"
exec timeout "${REGATE_TIMEOUT_S:-900}" node "$AP/scripts/affected-suites.js" --base origin/develop --fast --run
