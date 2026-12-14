#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_FLEET_LOG"
if [ "$1 $2" = "task show" ]; then cat "$FAKE_SHOW_JSON"; fi
exit 0
