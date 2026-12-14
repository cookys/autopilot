#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")/.."
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
export LANE_PIPE_CONFIG=$d/config
printf 'STATE=%q\nLANE_TARGET=1\n' "$d" > "$d/config"
mkdir "$d/runs"
now=$(date +%s)
printf '{"started_epoch":%d}\n{"status":"failed"}\n{ "status": "no_op", "ended_epoch":%d }\nrc=0\n' "$((now-200))" "$((now-150))" > "$d/runs/A.txt"
printf '{"started_epoch":%d,"ended_epoch":%d,"status":"committed"}\n' "$((now-140))" "$((now-80))" > "$d/runs/B.txt"
printf '{"dispatch_pid":%d,"started_epoch":%d}\n' $$ "$((now-60))" > "$d/runs/C.txt"
echo '{"status":"old","ended_epoch":1}' > "$d/runs/D.txt"
echo '{"dispatch_pid":99999999}' > "$d/runs/E.txt"
out=$(./readout.sh --sample)
for line in quota=1 running=1 lane=C committed=1 no_op=1 median_seconds=15; do grep -Fx "$line" <<<"$out"; done
! grep -Eq 'failed|old' <<<"$out" || exit 1
echo '{"status":"failed"}' >> "$d/runs/C.txt"
./readout.sh --sample | grep -Fx running=0
echo '{"at":1,"running":0,"quota":1}' >> "$d/readout-samples.jsonl"
./readout.sh --report 6 | grep -Fx 'at_quota=50% (1/2)'
