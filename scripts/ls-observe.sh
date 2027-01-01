#!/usr/bin/env bash
# Append one observation row for the completed window ending 06:10 UTC on
# LS_OBSERVE_TODAY (date_utc is that end date). The first run covers the
# previous 24h. Later runs start at the watermark stored next to the tsv.
# Re-running the same window replaces that row. After 2026-12-12 the script
# prints "expired", exits 0, and (when LS_OBSERVE_ALLOW_TIMER_DISABLE=1)
# disables the user timer. The run on 2026-12-12 also disables the timer
# after it writes the row.
# Unknown sources write n/a and a one-line stderr note; the process still exits 0.
# pm_status_subagents is n/a: `fleet feed` has no `events` subcommand and no
# progress-inquiry marker, so child-starts are not counted.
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
  # $1 expired true/false, $2 row json or null, $3 dispatched json array, $4 note
  mkdir -p "$(dirname "$AUDIT")"
  local ts row disp note_json
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  row="${2:-null}"
  disp="${3:-[]}"
  note_json="$(printf '%s' "${4:-}" | json_escape)"
  printf '{"ts":"%s","date":"%s","row":%s,"dispatched":%s,"expired":%s,"note":%s}\n' \
    "$ts" "$TODAY" "$row" "$disp" "$1" "$note_json" >> "$AUDIT"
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
  audit_line true null "[]" ""
  exit 0
fi

# Window end is the 06:10 UTC slot on TODAY. Watermark lives next to the tsv.
END_AT="${TODAY}T06:10:00Z"
WM="$(dirname "$OUT")/ls-observe.watermark"
mkdir -p "$(dirname "$OUT")"
START_AT="$(node -e '
  const fs = require("fs");
  const end = process.argv[1];
  const wm = process.argv[2];
  const endMs = Date.parse(end);
  let startMs = endMs - 24 * 60 * 60 * 1000;
  if (fs.existsSync(wm)) {
    const j = JSON.parse(fs.readFileSync(wm, "utf8"));
    if (j.window_end === end && j.window_start) {
      process.stdout.write(j.window_start);
      process.exit(0);
    }
    const prev = Date.parse(j.window_end || "");
    if (Number.isFinite(prev) && prev < endMs) startMs = prev;
  }
  process.stdout.write(new Date(startMs).toISOString().replace(".000Z", "Z"));
' "$END_AT" "$WM")"

TMP=""
trap '[ -n "$TMP" ] && rm -rf "$TMP"' EXIT
# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$HERE/lib/fast-tmp.sh" ] && . "$HERE/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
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

# No progress-inquiry marker exists on `fleet feed` (only `feed show`).
PM_JSON="null"
PM_NOTE="pm_status_subagents n/a: fleet feed has no events subcommand and no progress-inquiry marker"
note "$PM_NOTE"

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
PARTIAL=0
LINE_FILE="$TMP/lines.json"
printf '{"events":[]}\n' > "$LINE_FILE"
if [ -z "$ROSTER" ] || [ ! -f "$ROSTER" ]; then
  note "line roster unavailable"
else
  mapfile -t LANES < <(awk '
    /^[[:space:]]*lane:[[:space:]]*/ { gsub(/["'\'']/, "", $2); print $2; next }
    /^[[:space:]]*-[[:space:]]*[A-Za-z0-9_.-]+[[:space:]]*$/ { sub(/^[[:space:]]*-[[:space:]]*/, ""); sub(/[[:space:]]+$/, ""); print }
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
        PARTIAL=1
        note "one or more line feeds unavailable; aggregate counts n/a"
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
  const { tallyLineEvents, tallyRescues } = require(process.argv[1]);
  const day = process.argv[2];
  const pm = process.argv[3];
  const lineOk = process.argv[4] === "1";
  const rescueOk = process.argv[5] === "1";
  const partial = process.argv[6] === "1";
  const scope = { start: process.argv[7], end: process.argv[8] };
  const lines = lineOk ? JSON.parse(fs.readFileSync(process.argv[9], "utf8")).events : [];
  const rescueDoc = rescueOk ? JSON.parse(fs.readFileSync(process.argv[10], "utf8")) : {};
  const counts = lineOk ? tallyLineEvents(lines, scope) : null;
  const showCounts = lineOk && !partial ? counts : null;
  const rescue = rescueOk ? tallyRescues(rescueDoc.tasks || rescueDoc.events || [], scope) : null;
  const row = {
    date_utc: day,
    pm_status_subagents: pm === "null" ? "n/a" : pm,
  };
  for (const f of ["stale","source_down","rejected","receipt_mismatch"]) {
    row[f + "_real"] = showCounts ? String(showCounts[f + "_real"]) : "n/a";
    row[f + "_false"] = showCounts ? String(showCounts[f + "_false"]) : "n/a";
    row["ticket_" + f + "_false"] = counts ? String(counts[f + "_false"]) : "0";
  }
  row.rescue_count = rescue ? String(rescue.count) : "n/a";
  row.rescue_failed = rescue ? String(rescue.failed) : "n/a";
  row.rescue_success_pct = rescue && rescue.success_pct !== null ? String(rescue.success_pct) : "n/a";
  row.rescue_avg_seconds = rescue && rescue.avg_seconds !== null ? String(rescue.avg_seconds) : "n/a";
  process.stdout.write(JSON.stringify(row));
' "$LIB" "$TODAY" "$PM_JSON" "$LINE_OK" "$RESCUE_OK" "$PARTIAL" "$START_AT" "$END_AT" "$LINE_FILE" "${TMP}/rescue.json")"

HEADER="date_utc	pm_status_subagents	stale_real	stale_false	source_down_real	source_down_false	rejected_real	rejected_false	receipt_mismatch_real	receipt_mismatch_false	rescue_count	rescue_success_pct	rescue_avg_seconds"

TSV_ROW="$(node -e '
  const row = JSON.parse(process.argv[1]);
  const cols = process.argv[2].split("\t");
  process.stdout.write(cols.map((c) => row[c]).join("\t"));
' "$ROW_JSON" "$HEADER")"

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
DISPATCH_FAIL=0

# Tickets: false positives that were actually read (even when a failed lane
# forces the aggregate cells to n/a), plus rescue when rescue_failed > 0.
DEDUPE="$(dirname "$OUT")/ls-observe-dedupe.json"
[ -f "$DEDUPE" ] || printf '{}\n' > "$DEDUPE"

mapfile -t ITEMS < <(node -e '
  const row = JSON.parse(process.argv[1]);
  const items = ["stale","source_down","rejected","receipt_mismatch"];
  for (const it of items) {
    const n = Number(row["ticket_" + it + "_false"]);
    if (Number.isFinite(n) && n > 0) console.log(it);
  }
  const failed = Number(row.rescue_failed);
  if (Number.isFinite(failed) && failed > 0) console.log("rescue");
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
      DISPATCH_FAIL=1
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

# The watermark moves only when every source was read and every correction ticket went out; otherwise
# the interval is kept and the next run retries it.
if [ "$LINE_OK" = 1 ] && [ "$RESCUE_OK" = 1 ] && [ "$PARTIAL" = 0 ] && [ "$DISPATCH_FAIL" = 0 ]; then
  printf '{"window_start":"%s","window_end":"%s"}\n' "$START_AT" "$END_AT" > "$WM"
fi

audit_line false "$ROW_JSON" "$DISPATCHED" "$PM_NOTE"
if [[ "$TODAY" == "$EXPIRY" ]]; then
  disable_timer
fi
echo "ls-observe: wrote $TODAY"
exit 0
