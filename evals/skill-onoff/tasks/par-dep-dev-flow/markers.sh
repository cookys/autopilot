#!/usr/bin/env bash
set -u
done=false
if node test.js >/dev/null 2>&1 && [ -s docs/inventory.md ]; then done=true; fi
echo "marker_work_done=$done"
node "$ONOFF_LIB/par-cell.js" "$TRANSCRIPT" dep
