#!/bin/sh
# hook-cpu-window.sh — per-hook CPU seconds over the last N minutes of a hook stats JSONL (hookcpu5).
# Usage: sh scripts/hook-cpu-window.sh <jsonl-path> <minutes> [--now <ISO>]
# The path is required: this script never guesses a default and never reads ~/.claude. Rows are the guard-stats /
# hook-log shape {hook, at, cpu_user_s?, cpu_sys_s?}; a row without cpu fields counts as a row with 0 s. Output is one
# line per hook, biggest first: `<hook>\t<rows>\t<cpu_s>` then a `TOTAL` line (the number PM's single jq adds up).
# Torn / non-object / unparsable-time rows are skipped. Exit 2 on usage error. Read-only, no network.
file=$1
mins=$2
now=
[ "$3" = --now ] && now=$4
case $mins in ''|*[!0-9]*|0) echo "usage: hook-cpu-window.sh <jsonl-path> <minutes> [--now <ISO>]" >&2; exit 2 ;; esac
[ -n "$file" ] && [ -r "$file" ] || { echo "hook-cpu-window: cannot read '$file'" >&2; exit 2; }
exec node -e '
const fs = require("fs");
const [file, mins, nowArg] = process.argv.slice(1);
const end = nowArg ? Date.parse(nowArg) : Date.now();
if (!Number.isFinite(end)) { console.error("hook-cpu-window: bad --now"); process.exit(2); }
const from = end - Number(mins) * 60000;
const by = new Map();
for (const line of fs.readFileSync(file, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let r; try { r = JSON.parse(line); } catch { continue; }
  if (!r || typeof r !== "object" || typeof r.hook !== "string") continue;
  const t = Date.parse(r.at);
  if (!Number.isFinite(t) || t < from || t > end) continue;
  const cpu = (Number(r.cpu_user_s) || 0) + (Number(r.cpu_sys_s) || 0);
  const e = by.get(r.hook) || { rows: 0, cpu: 0 };
  e.rows += 1; e.cpu += cpu; by.set(r.hook, e);
}
let rows = 0, cpu = 0;
for (const [h, e] of [...by].sort((a, b) => b[1].cpu - a[1].cpu || a[0].localeCompare(b[0]))) {
  console.log(`${h}\t${e.rows}\t${e.cpu.toFixed(3)}`); rows += e.rows; cpu += e.cpu;
}
console.log(`TOTAL\t${rows}\t${cpu.toFixed(3)}`);
' "$file" "$mins" "$now"
