#!/usr/bin/env bash
# Daily courier: use a timer or fleet watch (e.g. fleet watch --pid <pid> --log <log> --task <task-id>).
# Timer installation is owned by hangar. The PM collector must support --summary-tsv:
# stdout is TSV with header gate, count, friction, latency and aggregate rows only.
set -euo pipefail
pm_script=${PM_REPO:-$HOME/projects/pm}/scripts/gate-block-count.py
since=14
to=
dry_run=0
while (($#)); do
  case $1 in
    --pm-script|--since|--to)
      (($# >= 2)) || { echo "missing value for $1" >&2; exit 2; }
      case $1 in --pm-script) pm_script=$2;; --since) since=$2;; --to) to=$2;; esac
      shift 2;;
    --dry-run) dry_run=1; shift;;
    *) echo "unknown option: $1" >&2; exit 2;;
  esac
done
[[ -n $to ]] || to=$(node "$(dirname "${BASH_SOURCE[0]}")/lib/pm-address.js") || exit 2
[[ $since =~ ^[0-9]+$ ]] && ((10#$since > 0)) || { echo 'invalid --since' >&2; exit 2; }
host=$(hostname -s)
[[ $host =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { echo 'invalid hostname' >&2; exit 1; }
day=$(date -u +%F)
out=${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/gate-count/$host-$day.tsv
if ((dry_run)); then
  printf 'python3 %q --since %q --summary-tsv > %q\n' "$pm_script" "$since" "$out"
  printf 'fleet upload %q --summary %q\n' "$out" "gate-count $host $day"
  printf 'fleet send %q %q\n' "$to" "gate-count $host $day rows=<n> ref=<sha256>"
  exit 0
fi
help=$(python3 "$pm_script" --help 2>/dev/null) || { echo 'PM script help unavailable' >&2; exit 1; }
[[ $help == *--summary-tsv* && $help == *--since* ]] || { echo 'PM script needs --since and --summary-tsv' >&2; exit 1; }
umask 077
mkdir -p "$(dirname "$out")"
tmp=""
trap 'rm -f -- "${tmp:-}"' EXIT
tmp=$(mktemp "${out}.XXXXXX")
# Accept only the promised schema and numeric aggregates; never copy extra columns.
python3 "$pm_script" --since "$since" --summary-tsv 2>/dev/null | awk -F '\t' '
  BEGIN { OFS="\t" }
  NR == 1 { if ($1 != "gate" || $2 != "count" || $3 != "friction" || $4 != "latency") exit 1; print $1,$2,$3,$4; next }
  $1 !~ /^[A-Za-z0-9_.-]+$/ || $2 !~ /^[0-9]+$/ || $3 !~ /^[0-9]+([.][0-9]+)?$/ || $4 !~ /^[0-9]+([.][0-9]+)?$/ { exit 1 }
  { print $1,$2,$3,$4 }
  END { if (NR == 0) exit 1 }
' > "$tmp"
mv -f -- "$tmp" "$out"
rows=$(awk 'END { print NR - 1 }' "$out")
ref=$(fleet upload "$out" --summary "gate-count $host $day")
[[ $ref =~ ^[0-9a-fA-F]{64}$ ]] || { echo 'invalid upload reference' >&2; exit 1; }
fleet send "$to" "gate-count $host $day rows=$rows ref=$ref"
