#!/usr/bin/env bash
# The resident refill-sweep unit templates: the timer re-arms 30 s after the previous run ENDS.
set -uo pipefail
D=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/systemd
T=$D/autopilot-refill-sweep.timer
S=$D/autopilot-refill-sweep.service
fail=0
want() { if grep -qxF -- "$2" "$1" 2>/dev/null; then echo "ok: ${1##*/} $2"; else echo "FAIL: ${1##*/} lacks $2"; fail=1; fi; }
want "$T" '# autopilot:refill-sweep/1'
want "$T" 'Unit=autopilot-refill-sweep.service'
want "$T" 'OnActiveSec=30s'
want "$T" 'OnUnitInactiveSec=30s'
want "$T" 'AccuracySec=5s'
want "$S" 'Type=oneshot'
# The interval is measured from the end of a run only; a start-based trigger would stack slow sweeps.
if grep -qE '^(OnUnitActiveSec|OnCalendar)=' "$T" 2>/dev/null; then echo "FAIL: timer has a start-based trigger"; fail=1; fi
exit "$fail"
