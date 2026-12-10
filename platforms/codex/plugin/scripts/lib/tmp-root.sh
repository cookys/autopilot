#!/usr/bin/env bash
# tmp-root.sh — AUTOPILOT_TMP_ROOT for dispatch temp dirs.
#
# When AUTOPILOT_TMP_ROOT is set and names an existing directory, export
# TMPDIR to that directory so later mktemp -t and ${TMPDIR:-/tmp} use it.
# Unset, empty, or not a directory: leave TMPDIR untouched.

apply_tmp_root() {
  if [ -n "${AUTOPILOT_TMP_ROOT:-}" ] && [ -d "${AUTOPILOT_TMP_ROOT}" ]; then
    export TMPDIR="$AUTOPILOT_TMP_ROOT"
  fi
}
