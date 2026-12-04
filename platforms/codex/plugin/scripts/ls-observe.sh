#!/usr/bin/env bash
# Append one UTC-day row of line-status observations.
# Re-running the same day replaces that row. After 2026-12-12 the script
# prints "expired", exits 0, and (when LS_OBSERVE_ALLOW_TIMER_DISABLE=1)
# disables the user timer ls-observe.timer.
# Unknown sources write n/a and a one-line stderr note; the process still exits 0.
# Env: LS_OBSERVE_OUT LS_ROSTER LS_PM_ADDR LS_OBSERVE_TODAY LS_OWNER_* AUTOPILOT_FLEET_BIN
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB="$HERE/lib/ls-observe-classify.js"
OWNERS="$HERE/lib/ls-observe-owners.json"
EXPIRY="2026-12-12"

STATE_HOME="${XDG_STATE_HOME:-${HOME}/.local/state}"
OUT="${LS_OBSERVE_OUT:-$STATE_HOME/autopilot/ls-observe.tsv}"
AUDIT="$STATE_HOME/autopilot/ls-observe-audit.jsonl"
FLEET="${AUTOPILOT_FLEET_BIN:-fleet}"
TODAY="${LS_OBSERVE_TODAY:-$(date -u +%F)}"

note() { printf 'ls-observe: %s\n' "$1" >&2; }

json_escape() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>process.stdout.write(JSON.stringify(s)));'
}

audit_line() {
  # $1 expired true/false, $2 row json or null, $3 dispatched json array
  mkdir -p "$(dirname "$AUDIT")"
  local ts row disp
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  row="${2:-null}"
  disp="${3:-[]}"
  printf '{"ts":"%s","date":"%s","row":%s,"dispatched":%s,"expired":%s}\n' \
    "$ts" "$TODAY" "$row" "$disp" "$1" >> "$AUDIT"
}

disable_timer() {
  if [ "${LS_OBSERVE_ALLOW_TIMER_DISABLE:-}" != "1" ]; then
    return 0
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    note "timer disable skipped (systemctl missing)"
    return 0
  fi
  systemctl --user disable --now ls-observe.timer >/dev/null 2>&1 || note "timer disable failed"
}

if [[ "$TODAY" > "$EXPIRY" ]]; then
  echo "expired"
  disable_timer
  audit_line true null "[]"
  exit 0
fi

TMP=""
trap '[ -n "$TMP" ] && rm -rf "$TMP"' EXIT
TMP="$(mktemp -d "${TMPDIR:-/tmp}/ls-observe.XXXXXX")"

run_fleet() {
  # $1 outfile; remaining args are fleet argv. Exit 0 only when stdout is JSON.
  local out="$1"; shift
  if ! command -v "$FLEET" >/dev/null 2>&1 && [ ! -x "$FLEET" ]; then
    return 1
  fi
  if ! "$FLEET" "$@" >"$out" 2>"$out.err"; then
    return 1
  fi
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));' "$out" >/dev/null 2>&1
}

PM_JSON="null"
if run_fleet "$TMP/pm.json" feed events --kind child-start --day "$TODAY" --json; then
  PM_N="$(node -e '
    const {countChildStarts}=require(process.argv[1]);
    const j=JSON.parse(require("fs").readFileSync(process.argv[2],"utf8"));
    const ev=Array.isArray(j)?j:(j.events||j.items||[]);
    process.stdout.write(String(countChildStarts(ev, process.argv[3])));
  ' "$LIB" "$TMP/pm.json" "$TODAY")"
  PM_JSON="$PM_N"
else
  note "pm child-start source unavailable"
fi

ROSTER="${LS_ROSTER:-}"
if [ -z "$ROSTER" ]; then
  fleet_path="$FLEET"
  if [ ! -x "$fleet_path" ]; then
    fleet_path="$(command -v "$FLEET" 2>/dev/null || true)"
  fi
  if [ -n "$fleet_path" ]; then
    ROSTER="$(dirname "$fleet_path")/line-roster.yml"
  fi
fi

LINE_OK=0
LINE_FILE="$TMP/lines.json"
printf '{"events":[]}\n' > "$LINE_FILE"
if [ -z "$ROSTER" ] || [ ! -f "$ROSTER" ]; then
  note "line roster unavailable"
else
  mapfile -t LANES < <(awk '
    /^[[:space:]]*lane:[[:space:]]*/ { gsub(/["'\'']/, "", $2); print $2; next }
    /^[[:space:]]*-[[:space:]]*[A-Za-z0-9_.-]+[[:space:]]*$/ { gsub(/^-[[:space:]]*/, ""); print }
  ' "$ROSTER")
  if [ "${#LANES[@]}" -eq 0 ]; then
    note "line roster has no lanes"
  else
    any_fail=0
    any_ok=0
    : > "$TMP/all-events.jsonl"
    for lane in "${LANES[@]}"; do
      [ -n "$lane" ] || continue
      if run_fleet "$TMP/lane.json" feed show "line.${lane}" --json; then
        any_ok=1
        node -e '
          const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
          const ev=Array.isArray(j)?j:(j.events||[]);
          for (const e of ev) process.stdout.write(JSON.stringify(e)+"\n");
        ' "$TMP/lane.json" >> "$TMP/all-events.jsonl"
      else
        any_fail=1
      fi
    done
    if [ "$any_ok" = 1 ]; then
      node -e '
        const fs=require("fs");
        const lines=fs.readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(JSON.parse);
        fs.writeFileSync(process.argv[2], JSON.stringify({events:lines}));
      ' "$TMP/all-events.jsonl" "$LINE_FILE"
      LINE_OK=1
      if [ "$any_fail" = 1 ]; then
        note "one or more line feeds unavailable"
      fi
    else
      note "line feeds unavailable"
    fi
  fi
fi

RESCUE_OK=0
if run_fleet "$TMP/rescue.json" tasks --json; then
  RESCUE_OK=1
else
  note "rescue source unavailable"
fi

ROW_JSON="$(node -e '
  const fs = require("fs");
  const { tallyLineEvents, tallyRescues, fmtNum } = require(process.argv[1]);
  const day = process.argv[2];
  const pm = process.argv[3];
  const lineOk = process.argv[4] === "1";
  const rescueOk = process.argv[5] === "1";
  const lines = lineOk ? JSON.parse(fs.readFileSync(process.argv[6], "utf8")).events : [];
  const rescueDoc = rescueOk ? JSON.parse(fs.readFileSync(process.argv[7], "utf8")) : {};
  const counts = lineOk ? tallyLineEvents(lines, day) : null;
  const rescue = rescueOk ? tallyRescues(rescueDoc.tasks || rescueDoc.events || [], day) : null;
  const cell = (v) => v === null || v === undefined ? "n/a" : fmtNum(v);
  const row = {
    date_utc: day,
    pm_status_subagents: pm === "null" ? "n/a" : pm,
  };
  for (const f of ["stale","source_down","rejected","receipt_mismatch"]) {
    row[f + "_real"] = counts ? String(counts[f + "_real"]) : "n/a";
    row[f + "_false"] = counts ? String(counts[f + "_false"]) : "n/a";
  }
  row.rescue_count = rescue ? String(rescue.count) : "n/a";
  row.rescue_success_pct = rescue && rescue.success_pct !== null ? String(rescue.success_pct) : "n/a";
  row.rescue_avg_seconds = rescue && rescue.avg_seconds !== null ? String(rescue.avg_seconds) : "n/a";
  process.stdout.write(JSON.stringify(row));
' "$LIB" "$TODAY" "$PM_JSON" "$LINE_OK" "$RESCUE_OK" "$LINE_FILE" "${TMP}/rescue.json")"

HEADER="date_utc	pm_status_subagents	stale_real	stale_false	source_down_real	source_down_false	rejected_real	rejected_false	receipt_mismatch_real	receipt_mismatch_false	rescue_count	rescue_success_pct	rescue_avg_seconds"

TSV_ROW="$(node -e '
  const row = JSON.parse(process.argv[1]);
  const cols = process.argv[2].split("\t");
  process.stdout.write(cols.map((c) => row[c]).join("\t"));
' "$ROW_JSON" "$HEADER")"

mkdir -p "$(dirname "$OUT")"
if [ -f "$OUT" ]; then
  node -e '
    const fs = require("fs");
    const [file, day, row] = [process.argv[1], process.argv[2], process.argv[3]];
    const header = process.argv[4];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.length);
    const body = lines.slice(1).filter((l) => l.split("\t")[0] !== day);
    fs.writeFileSync(file, [header, ...body, row].join("\n") + "\n");
  ' "$OUT" "$TODAY" "$TSV_ROW" "$HEADER"
else
  printf '%s\n%s\n' "$HEADER" "$TSV_ROW" > "$OUT"
fi

# Tickets: one per item with a false count, plus rescue when success_pct < 100.
DEDUPE="$(dirname "$OUT")/ls-observe-dedupe.json"
[ -f "$DEDUPE" ] || printf '{}\n' > "$DEDUPE"

mapfile -t ITEMS < <(node -e '
  const row = JSON.parse(process.argv[1]);
  const items = ["stale","source_down","rejected","receipt_mismatch"];
  for (const it of items) {
    const n = Number(row[it + "_false"]);
    if (Number.isFinite(n) && n > 0) console.log(it);
  }
  const pct = Number(row.rescue_success_pct);
  const cnt = Number(row.rescue_count);
  if (Number.isFinite(pct) && Number.isFinite(cnt) && cnt > 0 && pct < 100) console.log("rescue");
' "$ROW_JSON")

DISPATCHED="[]"
if [ "${#ITEMS[@]}" -gt 0 ]; then
  SENT="$(node -e 'process.stdout.write("[]")')"
  for item in "${ITEMS[@]}"; do
    key="${TODAY}|${item}"
    already="$(node -e '
      const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
      process.stdout.write(j[process.argv[2]] ? "1" : "0");
    ' "$DEDUPE" "$key")"
    if [ "$already" = "1" ]; then
      continue
    fi
    upper="$(printf '%s' "$item" | tr '[:lower:]' '[:upper:]')"
    env_name="LS_OWNER_${upper}"
    owner="${!env_name:-}"
    if [ -z "$owner" ]; then
      owner="$(node -e '
        const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
        process.stdout.write(j[process.argv[2]] || "");
      ' "$OWNERS" "$item")"
    fi
    if [ -z "$owner" ]; then
      note "no owner for $item"
      continue
    fi
    if "$FLEET" dispatch --to "$owner" --subject "ls-observe ${item} ${TODAY}" --body "line-status ${item} on ${TODAY} needs a fix"; then
      node -e '
        const fs=require("fs");
        const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
        j[process.argv[2]]=true;
        fs.writeFileSync(process.argv[1], JSON.stringify(j)+"\n");
      ' "$DEDUPE" "$key"
      SENT="$(node -e 'const a=JSON.parse(process.argv[1]); a.push(process.argv[2]); process.stdout.write(JSON.stringify(a));' "$SENT" "$item")"
    else
      note "dispatch failed for $item"
    fi
  done
  fyi_key="${TODAY}|fyi"
  fyi_done="$(node -e '
    const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    process.stdout.write(j[process.argv[2]] ? "1" : "0");
  ' "$DEDUPE" "$fyi_key")"
  if [ "$fyi_done" != "1" ] && [ -n "${LS_PM_ADDR:-}" ] && [ "$SENT" != "[]" ]; then
    if "$FLEET" send --to "$LS_PM_ADDR" --body "ls-observe FYI ${TODAY} ${SENT}"; then
      node -e '
        const fs=require("fs");
        const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
        j[process.argv[2]]=true;
        fs.writeFileSync(process.argv[1], JSON.stringify(j)+"\n");
      ' "$DEDUPE" "$fyi_key"
    else
      note "pm fyi failed"
    fi
  elif [ -z "${LS_PM_ADDR:-}" ] && [ "$SENT" != "[]" ]; then
    note "LS_PM_ADDR unset; fyi skipped"
  fi
  DISPATCHED="$SENT"
fi

audit_line false "$ROW_JSON" "$DISPATCHED"
echo "ls-observe: wrote $TODAY"
exit 0
