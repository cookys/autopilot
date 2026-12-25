#!/usr/bin/env bash
# hook-usage-daily.sh — pull the fleet's hook-usage packs, then print (and snapshot) the hook usage report.
#
#   scripts/hook-usage-daily.sh [fleet-task-id]
#
# The fleet task id comes from the first argument or AUTOPILOT_USAGE_PUSH_TASK (the same task the pushers comment
# their refs to). It runs usage-inbox-pull.js --task <id> (its output passes through), then hook-usage-report.js:
# the report goes to stdout and a copy is saved as <state dir>/usage-inbox/reports/hook-usage-<YYYY-MM-DD>.txt
# (UTC date; overwritten on re-runs). The copy is written to a fixed-name .hook-usage-<date>.partial sibling and
# atomically renamed, so concurrent runs cannot corrupt the report (last mv wins) and no scratch cleanup is needed;
# a failed save only warns on stderr — the printed report and the exit code are unaffected. A failed pull is printed
# on stderr and makes the exit code non-zero, but the
# report still runs on whatever data the inbox already holds. Exit: 0 ok; non-zero = the pull failed or the report
# found no data (the pull's exit code wins). Touches only the state dir; no install step — the systemd templates
# scripts/systemd/hook-usage-daily.{service,timer} are installed by the updater.
set -uo pipefail
umask 077

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
task=${1:-${AUTOPILOT_USAGE_PUSH_TASK:-}}
rc=0

if [ -z "$task" ]; then
  printf '%s\n' 'hook-usage-daily: no fleet task id (pass it as an argument or set AUTOPILOT_USAGE_PUSH_TASK); pulling skipped' >&2
  rc=2
else
  node "$script_dir/usage-inbox-pull.js" --task "$task" || {
    pull_rc=$?
    printf '%s\n' "hook-usage-daily: usage-inbox-pull failed (exit $pull_rc)" >&2
    rc=$pull_rc
  }
fi

if [ -n "${AUTOPILOT_STATE_DIR:-}" ]; then
  state_dir=$AUTOPILOT_STATE_DIR
else
  state_dir=${XDG_STATE_HOME:-"$HOME/.local/state"}/autopilot
fi
report_dir=$state_dir/usage-inbox/reports
today=$(date -u +%F)
report_file=$report_dir/hook-usage-$today.txt
mkdir -p "$report_dir" 2>/dev/null || printf '%s\n' "hook-usage-daily: cannot create $report_dir; report not saved" >&2
if report_out=$(node "$script_dir/hook-usage-report.js"); then report_rc=0; else report_rc=$?; fi
[ -n "$report_out" ] && printf '%s\n' "$report_out"
partial=$report_dir/.hook-usage-$today.partial
if [ -d "$report_dir" ] && printf '%s\n' "$report_out" >"$partial" && mv -f "$partial" "$report_file"; then
  :
else
  printf '%s\n' "hook-usage-daily: could not write $report_file" >&2
fi
[ "$rc" -ne 0 ] && exit "$rc"
exit "$report_rc"
