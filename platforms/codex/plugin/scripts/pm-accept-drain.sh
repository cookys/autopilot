#!/usr/bin/env bash
# pm-accept-drain.sh — split the PM's awaiting-accept backlog into <= 8 queues and print the Agent calls to open.
#
# Usage:
#   scripts/pm-accept-drain.sh [--input FILE|-] [--ids-stdin] [--seat <member>] [--threshold 5] [--max-queues 8]
#                              [--out-dir DIR] [--model sonnet]
#   --input      text of `fleet pm resume` (default: run `fleet pm resume --seat <seat> --role pm`; seat default pm--claude).
#                Only the AWAITING_MY_ACCEPT section is read; ids = the first 26-char task id of each row.
#   --ids-stdin  stdin is any text; every 26-char id in it is a task to accept (used by hooks that already hold the ids).
#   --threshold  drain only when the count is MORE than this (default 5); at or below, print nothing, exit 0.
#   --max-queues queue cap (default 8); sizes differ by at most 1.
#   --show-cmd   command that prints a task's JSON as `<cmd> <id> --json` (default: `${FLEET_BIN:-fleet} task show`; tests inject a stub).
#                Before splitting, every task whose state is known and no longer result_reported is dropped (hub sync drift,
#                not a real backlog); an unreadable or state-less show keeps the task. Dropped count: line `sync_drift: <k>`.
#   --out-dir    where accept-queue-K.md briefs go (default: a new temp dir; printed on the first line).
# Output (stdout): `sync_drift: <k>` when k > 0 (even when silent otherwise); when draining: "drain: <n> tasks -> <q> queues, briefs in <dir>" then one Agent call per queue.
# Each brief opens with the header lines dispatch-model-guard and the Fleet-Task hook read (Engine/Role/Lane/Size/Used-by/
# Stages/Fleet-Task); Fleet-Task is the queue's first real task id. Exit: 0 ok (drained or nothing to do), 2 usage/input error.
# Failure it prevents: PM sits on >5 result_reported tasks and the Stop hook only blocks, with no ready-to-open dispatch.
# Contract: this header. Tests: hooks/tests/pm-accept-drain.test.sh (stubbed input, never the real fleet).
set -u
SHOWCMD= INPUT= IDS_STDIN=0 SEAT=pm--claude THRESH=5 MAXQ=8 OUT= MODEL=sonnet
die() { echo "pm-accept-drain: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --ids-stdin) IDS_STDIN=1; shift; continue ;;
  esac
  [ $# -ge 2 ] || die "missing value for $1"
  case "$1" in
    --input) INPUT=$2 ;; --seat) SEAT=$2 ;; --threshold) THRESH=$2 ;; --max-queues) MAXQ=$2 ;;
    --out-dir) OUT=$2 ;; --show-cmd) SHOWCMD=$2 ;; --model) MODEL=$2 ;;
    *) die "unknown option $1" ;;
  esac
  shift 2
done
case "$THRESH$MAXQ" in *[!0-9]*|'') die "threshold and max-queues must be non-negative integers" ;; esac
[ "$MAXQ" -ge 1 ] || die "max-queues must be >= 1"

if [ "$IDS_STDIN" = 1 ]; then
  TEXT=$(cat)
  IDS=$(printf '%s\n' "$TEXT" | grep -oE '\b[0-9A-HJKMNP-TV-Z]{26}\b' | awk '!s[$0]++')
else
  if [ -z "$INPUT" ]; then
    # Full address (ns/courier/member): a short --seat is completed from the local FLEET_ADDRESS when its member matches.
    # FLEET_ADDRESS is normalized (drop @suffix, require ns/courier/member shape), else AUTOPILOT_FLEET_ADDRESS.
    FULL=''
    for cand in "${FLEET_ADDRESS:-}" "${AUTOPILOT_FLEET_ADDRESS:-}"; do
      cand=${cand%%@*}
      if printf '%s' "$cand" | grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*/[A-Za-z0-9][A-Za-z0-9._-]*$'; then FULL=$cand; break; fi
    done
    case "$SEAT" in */*/*) ;; *) case "$FULL" in */*/"${SEAT##*/}") SEAT=$FULL ;; esac ;; esac
    trap 'rm -f "${err:-}" "${outf:-}"' EXIT
    err=$(mktemp -t pm-accept-drain.XXXXXX); outf=$(mktemp -t pm-accept-drain.XXXXXX)
    # Bound the live resume read. Output goes to a file, not a pipe: a TERM-ignoring child that outlives the
    # kill would otherwise hold the pipe open and keep the substitution waiting. Any non-zero exit, including
    # timeout's 124 and 137, is the same unknown-state die.
    timeout --kill-after=1s "${AUTOPILOT_PM_RESUME_TIMEOUT_S:-60}" "${FLEET_BIN:-fleet}" pm resume --seat "$SEAT" --role pm >"$outf" 2>"$err" </dev/null || die "狀態未知：fleet pm resume 讀失敗或截斷（$(tr '\n' ' ' <"$err" | cut -c1-200)）。補救：重跑 fleet pm resume，或查 counts。"
    TEXT=$(cat "$outf") || die "狀態未知：fleet pm resume 輸出讀不回來。補救：重跑 fleet pm resume，或查 counts。"
  elif [ "$INPUT" = "-" ]; then TEXT=$(cat)
  else [ -r "$INPUT" ] || die "cannot read $INPUT"; TEXT=$(cat "$INPUT"); fi
  IDS=$(printf '%s\n' "$TEXT" | awk '
    /^[A-Z][A-Z_]+([ \t]*\([0-9]+\))?([ \t]|$)/ { insec = ($1 == "AWAITING_MY_ACCEPT"); next }
    insec { if (match($0, /(^|[^0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}([^0-9A-Za-z]|$)/)) {
              s = substr($0, RSTART, RLENGTH); gsub(/[^0-9A-HJKMNP-TV-Z]/, "", s)
              if (!(s in seen)) { seen[s] = 1; print s } } }')
fi

N=$(printf '%s' "$IDS" | grep -c . || true)
DRIFT=0
if [ "$N" -gt "$THRESH" ]; then
  [ -n "$SHOWCMD" ] || SHOWCMD="${FLEET_BIN:-fleet} task show"
  KEEP=
  while IFS= read -r id; do
    raw="$($SHOWCMD "$id" --json 2>/dev/null </dev/null || true)"
    st=$(printf '%s' "$raw" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(String(j.state||(j.task&&j.task.state)||""))}catch{console.log("")}})')
    if [ -n "$st" ] && [ "$st" != "result_reported" ]; then DRIFT=$((DRIFT + 1)); else KEEP="$KEEP$id"$'\n'; fi
  done <<< "$IDS"
  IDS=$(printf '%s' "$KEEP" | grep . || true)
  N=$(printf '%s' "$IDS" | grep -c . || true)
fi
[ "$DRIFT" -eq 0 ] || echo "sync_drift: $DRIFT"
[ "$N" -gt "$THRESH" ] || exit 0

Q=$N; [ "$Q" -le "$MAXQ" ] || Q=$MAXQ
[ -n "$OUT" ] || OUT=$(mktemp -d "${TMPDIR:-/tmp}/accept-drain.XXXXXX")
mkdir -p "$OUT" || die "cannot create $OUT"
echo "drain: $N tasks -> $Q queues, briefs in $OUT"

printf '%s\n' "$IDS" | awk -v q="$Q" -v dir="$OUT" -v model="$MODEL" '
  { id[NR] = $0 }
  END {
    n = NR; base = int(n / q); rem = n % q; pos = 1
    for (k = 1; k <= q; k++) {
      size = base + (k <= rem ? 1 : 0); f = dir "/accept-queue-" k ".md"
      print "Engine: " model > f
      print "Role: reviewer" > f
      print "Lane: pm" > f
      print "Size: S" > f
      print "Used-by: n/a PM 驗收佇列 " k "/" q "（pm-accept-drain 自動切分）" > f
      print "Stages: review" > f
      print "Fleet-Task: " id[pos] > f
      print "" > f
      print "任務：逐張驗收下列 " size " 張 result_reported 的單（正體中文回報）。" > f
      print "每張：fleet task show <id> 讀交件與證據；證據足夠且有真實使用證明才 fleet task accept <id>，" > f
      print "不足就 fleet task reject <id> 並寫明缺什麼。不改檔、不合併、不派工；只處置本佇列的單。" > f
      print "回報：每張一行「單號 / accept|reject / 一句理由」。" > f
      print "" > f
      print "單號：" > f
      for (i = pos; i < pos + size; i++) print "- " id[i] > f
      close(f)
      printf "Agent(description=\"accept queue %d/%d\", model=\"%s\", prompt=\"讀 %s 照內容驗收\")\n", k, q, model, f
      pos += size
    }
  }'
